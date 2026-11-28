// FlowHost: an LLP LiveHost whose trust decisions are made by FLOW.
//
// FLOW depends on LLP as a library and doesn't change it. The LLP host keeps doing everything it does
// today (fetching layers by hash, sandboxing, staging, migrating, atomic swap, rollback); FLOW decides
// what is allowed to reach it:
//   - releases arrive as FLOW envelopes and must meet the release policy of the device's keyring;
//   - the keyring changes only under the rules in keyring.js;
//   - every layer must stay within WebAssembly 1.0 (option wasm: "any" turns this off);
//   - on a device with no trustworthy clock (clock: "untrusted"), no decision depends on the time;
//   - (B1) a person enrolled on the device may add their own functions in the directions the release
//     opened, checked against the release's data labels; they can undo or remove them at any time.
//
// Bridge: the LLP host verifies an LLP signature on every manifest and fails closed without one. FlowHost
// gives it a key that exists only in this process. What the LLP host runs is the EFFECTIVE manifest:
// the company's manifest plus one slot per running function, each fenced into its own keys and the
// capabilities its direction allows. FLOW signs that with the bridge key only after every check
// passed, so no LLP safety check is switched off and nothing FLOW refused can reach the LLP host.
// The LLP host sees a private, rising counter as the version; FLOW keeps the company's own
// (epoch, version) and applies the same replay rules to it.
import { LiveHost, generatePublisherKey, signManifest } from "live-layer-protocol/host/llp-core.js";
import { FlowError, refuse } from "./errors.js";
import { trustFirstKeyring, nextKeyring, verifyRelease } from "./keyring.js";
import { wasm1Problem } from "./wasm1.js";
import { readPolicy, checkReleaseFlow, verifyFunction, fits, slotOf, ownPrefix, FN_SLOTS } from "./functions.js";
import { b64u } from "./bytes.js";
import { kidOf, implemented, SUITES } from "./suites.js";
import { asTools } from "./present/tools.js";
import { verifySet } from "./sync.js";
import { STATE_FILE, blobName, encodeState, decodeState, encodeEntries, decodeEntries } from "./storage.js";

const YEAR_MS = 365 * 24 * 3600 * 1000;
// Whether a release asks to skip the busy wait. Read before verification only to decide whether to
// wait; the release is verified in full either way, and a false claim only means it didn't wait.
const claimsUrgent = (env) => { try { return JSON.parse(new TextDecoder().decode(b64u.dec(env.payload))).urgent === true; } catch { return false; } };
const under = (prefixes, k) => prefixes.some((p) => k.startsWith(p));

export class FlowHost {
  // storage: where the device keeps its state across a restart (see storage.js). Without it,
  // everything lives in memory, as in B1.
  // busyMaxMs (A2): the longest a release or set waits for the app to stop being busy.
  static async create({ keyring, pin, clock = "trusted", wasm = "1.0", now = () => Date.now(), onRender = null, onLog = null, onConsent = null, storage = null, saveDelayMs = 20, busyMaxMs = 30_000, ...llpOptions }) {
    if (!["trusted", "untrusted"].includes(clock)) throw new Error('clock is "trusted" or "untrusted"');
    if (!["1.0", "any"].includes(wasm)) throw new Error('wasm is "1.0" or "any"');
    const kr = await trustFirstKeyring(keyring, { pin });
    const bridge = await generatePublisherKey();
    const flow = new FlowHost(kr, bridge.privateKey, { clock, wasm, now, onConsent, saveDelayMs, busyMaxMs });
    flow.storage = storage;
    flow.onRender = onRender;
    flow.onLog = onLog;
    flow.llp = new LiveHost({
      ...llpOptions,
      app: kr.app,
      trustedKeys: [bridge.publicJwk],
      // The LLP host sees FLOW's private counter, so its "too far ahead of now" check has nothing to judge.
      maxVersionAheadMs: Number.MAX_SAFE_INTEGER,
      onRender: (t) => { flow.tree = t; flow.onRender?.(t); },
      onLog: (e) => { if ((e.kind === "rollback" || e.kind === "error") && e.slot?.startsWith(FN_SLOTS)) flow.crashed.set(e.slot, e.msg); flow.onLog?.(e); },
    });
    if (storage) await flow.restoreDevice(); else flow.watchKv();
    return flow;
  }

  constructor(kr, bridgeKey, opts) {
    this.keyring = kr;
    this.bridgeKey = bridgeKey;
    this.opts = opts;
    this.refusals = [];
    this.ledger = [];            // every accepted change: what, who signed, who answers for it
    this.company = null;         // { epoch, version, manifest, policy, signers }
    this.people = new Map();     // kid -> { suite, pub, name }: the people enrolled on this device
    this.functions = new Map();  // slot -> { fn, consented, history: [{ fn, before, consented }], paused }
    this.seqs = new Map();       // slot -> { owner, highest }: kept after removal, so an old version can't come back
    this.revoked = new Map();    // grant id -> when the person revoked it
    this.keyringUpdates = [];    // keyring envelopes accepted after the first, in order (B2: replayed on restart)
    this.releaseEnv = null;      // { env, at }: the running release as it arrived (B2)
    this.storage = null;         // B2: set by create()
    this.savedBlobs = new Set(); // layer hashes already in storage
    this.saveQueued = false;
    this.sets = new Map();       // B2: person kid -> { env, seq, at }: the latest "my devices" set from that person
    this.restored = null;        // B2: what restore() found
    this.busyManual = false;     // A2: the embedder says a transaction is in progress
    this.quietWaiters = [];
    this.hold = null;            // A2: { by, at } while the installer holds changes on this device
    this.heldRelease = null;     // A2: { env, at, fetchBlob } the release that arrived during a hold
    this.crashed = new Map();    // function slots whose code failed since the last settle
    this.live = new Map();       // key -> { value, n }: text typed but not yet in stored state
    this.liveN = 0;
    this.tree = [];
    this.queue = Promise.resolve();
  }

  refused(e) {
    if (!(e instanceof FlowError)) throw e;
    const r = { ok: false, code: e.code, reason: e.message };
    this.refusals.push(r);
    return r;
  }
  // Changes to what runs happen one at a time.
  serial(fn) { const r = this.queue.then(fn); this.queue = r.catch(() => {}); return r; }
  // The screen was drawn while a change was being made; presenters that also show who runs what
  // ("what is this?") are told again once the device's records match the screen.
  notify() { if (this.tree?.length) this.onRender?.(this.tree); }
  record(entry) { this.ledger.push({ at: this.opts.now(), ...entry }); this.persistSoon(); }
  who(kid) { return { kid, name: this.people.get(kid)?.name ?? null }; }

  // ---------- trust ----------

  // A new trust policy. Refusals leave the current keyring in place.
  updateKeyring(env) {
    return this.serial(async () => {
      try {
        const next = await nextKeyring(this.keyring, env);
        this.keyring = next;
        this.keyringUpdates.push(env);
        await this.saveNow();
        return { ok: true, keyring: next.keyring, revealedSpare: next.revealedSpare };
      } catch (e) { return this.refused(e); }
    });
  }

  // The same replay rules the LLP host applies, here applied to the company's own numbers.
  checkVersion(m) {
    const v = m.version, e = m.epoch ?? 0;
    if (!Number.isSafeInteger(v) || v < 1) refuse("bad_version", `version must be a positive safe integer, got ${JSON.stringify(v)}`);
    if (!Number.isSafeInteger(e) || e < 0) refuse("bad_version", `epoch must be a non-negative safe integer, got ${JSON.stringify(e)}`);
    if (e > this.keyring.keyring) refuse("bad_version", `epoch ${e} is beyond the trusted keyring (${this.keyring.keyring})`);
    const ce = this.company?.epoch ?? 0, cv = this.company?.version ?? 0;
    if (e < ce) refuse("stale", `stale epoch ${e} < ${ce}`);
    if (e === ce && v <= cv) refuse("stale", `stale version ${v} ≤ ${cv}`);
    if (this.opts.clock === "trusted") {
      const base = Math.max(e === ce ? cv : 0, this.opts.now());
      if (v > base + YEAR_MS) refuse("bad_version", `version ${v} is too far ahead (limit ${base + YEAR_MS}); it would block every later release`);
    }
  }

  // ---------- what the LLP host is given ----------

  // The company's manifest plus one fenced slot per running function.
  compose(manifest, policy, recs) {
    const m = structuredClone(manifest);
    delete m.epoch;
    m.version = this.llp.version + 1;
    if (!recs.length) return m;
    const order = [...(m.order ?? Object.keys(m.layers).sort())];
    for (const { fn } of recs) {
      const slot = slotOf(fn), d = policy.directions.get(fn.direction);
      m.layers[slot] = fn.layer;
      m.keys[slot] = { own: [ownPrefix(fn)], read: [...fn.reads] };
      m.caps[slot] = [...fn.caps];
      // A direction's functions appear after its anchor slot, in the order they were installed.
      let at = d.after ? order.indexOf(d.after) + 1 : order.length;
      while (at < order.length && order[at].startsWith(`${FN_SLOTS}${fn.direction}.`)) at++;
      order.splice(at, 0, slot);
    }
    m.order = order;
    return m;
  }

  async push(manifest, policy, recs, fetchBlob) {
    const m = this.compose(manifest, policy, recs);
    let tooNew = null;
    const fetch = async (hash) => {
      const bytes = (await fetchBlob?.(hash)) ?? (await this.readBlob(hash));
      if (bytes && this.opts.wasm === "1.0") {
        const p = wasm1Problem(bytes);
        if (p) { tooNew = `layer ${hash.slice(0, 8)} ${p}`; return null; }
      }
      return bytes;
    };
    const r = await this.llp.apply(m, await signManifest(m, this.bridgeKey), fetch);
    if (!r.ok && tooNew) return this.refused(new FlowError("not_wasm_1", tooNew));
    return r;
  }

  running_() { return [...this.functions.values()].filter((r) => !r.paused); }

  // ---------- the company's releases ----------

  // A release. fetchBlob(hash) returns layer bytes, from the network or from files.
  // A2: unless the release says urgent, it waits (up to busyMaxMs) while the app is busy, and while the
  // installer holds changes it is kept and applied when the hold ends.
  apply(env, fetchBlob) {
    return this.whenQuietThen(claimsUrgent(env), () => this.applyNow(env, fetchBlob));
  }
  async applyNow(env, fetchBlob) {
    {
      let rel, policy;
      try {
        rel = await verifyRelease(this.keyring, env, { clock: this.opts.clock, now: this.opts.now() });
        policy = readPolicy(rel.doc);
        checkReleaseFlow(rel.doc, policy);
        this.checkVersion(rel.manifest);
        if (rel.doc.busy !== undefined && (typeof rel.doc.busy !== "string" || !rel.doc.busy || !(rel.manifest.keys ? Object.entries(rel.manifest.keys).some(([sl, k]) => (rel.doc.core ?? []).includes(sl) && (k.own ?? []).some((p) => rel.doc.busy.startsWith(p))) : false))) refuse("malformed", "busy must name a state key that one of the release's core slots owns");
        if (this.hold) {
          this.heldRelease = { env, at: this.opts.now(), fetchBlob };
          this.record({ kind: "held", what: "release", version: rel.manifest.version });
          await this.saveNow();
          refuse("held", `changes are on hold on this device (by ${this.hold.by}); release ${rel.manifest.version} is kept and will be applied when the hold ends`);
        }
      } catch (e) { return this.refused(e); }
      // A release can't break a person's function, and a function can't block a release: each
      // function is checked against the new directions, and one that no longer fits is paused with
      // its data kept, while the release goes ahead.
      const verdict = new Map();
      for (const [slot, rec] of this.functions) verdict.set(slot, this.judge(policy, rec));
      const recs = [...this.functions].filter(([slot]) => !verdict.get(slot)).map(([, rec]) => rec);
      const r = await this.push(rel.manifest, policy, recs, fetchBlob);
      if (!r.ok) return { ...r, version: rel.manifest.version };
      this.company = { epoch: rel.manifest.epoch ?? 0, version: rel.manifest.version, manifest: rel.manifest, policy, signers: rel.signers, busy: rel.doc.busy ?? null, core: rel.doc.core ?? [] };
      this.releaseEnv = { env, at: this.opts.now() };
      this.heldRelease = null;
      this.notify();
      const paused = [];
      for (const [slot, rec] of this.functions) {
        const was = rec.paused; rec.paused = verdict.get(slot);
        if (rec.paused) paused.push({ slot, ...rec.paused });
        if (rec.paused && !was) this.record({ kind: "paused", slot, code: rec.paused.code, reason: rec.paused.reason });
        if (!rec.paused && was) this.record({ kind: "resumed", slot });
      }
      this.record({ kind: "release", version: rel.manifest.version, epoch: this.company.epoch, keyring: this.keyring.keyring, signers: rel.signers, layers: { ...rel.manifest.layers } });
      await this.settleNow();
      // A function from a person's set that was waiting for a direction this release opens comes in now.
      for (const kid of this.sets.keys()) await this.reconcile(kid, fetchBlob);
      await this.saveNow();
      return { ...r, version: rel.manifest.version, swapped: r.swapped, signers: rel.signers, paused };
    }
  }

  // Why a function can't run under a policy, or null. A function that crashed stays paused until the
  // person resumes, updates or undoes it.
  judge(policy, rec) {
    const f = fits(policy, rec.fn);
    if (f.problem) return f.problem;
    if (f.consent && !rec.consented) return { code: "needs_consent", reason: `it could now send ${f.consent.sensitivity} data out through ${f.consent.caps.join(", ")}; the person hasn't agreed to that` };
    return rec.paused?.code === "layer_failed" ? rec.paused : null;
  }

  // ---------- people ----------

  // Enrolment is a local act on the device (how the device knows it is really this person, a
  // passkey or a PIN, is the embedder's job). It lets that person's key sign functions and grants here.
  enrolPerson({ suite, pub, name = null }) {
    if (!implemented(suite)) throw new Error(`unknown suite ${suite}`);
    const bytes = typeof pub === "string" ? b64u.dec(pub) : pub;
    if (bytes.length !== SUITES[suite].pubBytes) throw new Error("public key has the wrong length");
    const kid = kidOf(suite, bytes);
    this.people.set(kid, { suite, pub: bytes, name });
    this.record({ kind: "enrol", person: { kid, name } });
    return kid;
  }
  // Forgetting a person removes their functions and the data those functions stored.
  async forgetPerson(kid) {
    for (const [slot, rec] of [...this.functions]) if (rec.fn.owner === kid) await this.removeFunction(slot);
    this.sets.delete(kid);
    this.record({ kind: "forget", person: this.who(kid) });
    return this.people.delete(kid);
  }

  // ---------- a person's functions ----------

  ctx() { return { app: this.keyring.app, people: this.people, policy: this.company.policy, clock: this.opts.clock, now: this.opts.now(), revoked: this.revoked }; }

  // The function's own state: its keys and the schema number the LLP host keeps for its slot.
  snapshot(fn) {
    const p = ownPrefix(fn), kv = this.llp.kv;
    return { schema: kv.get(`__schema.${slotOf(fn)}`), keys: [...kv.entries()].filter(([k]) => k.startsWith(p)) };
  }
  restore(fn, snap) {
    return this.llp.exclusive(() => {
      const p = ownPrefix(fn), kv = this.llp.kv, s = `__schema.${slotOf(fn)}`;
      for (const k of [...kv.keys()]) if (k.startsWith(p)) kv.delete(k);
      for (const [k, v] of snap?.keys ?? []) kv.set(k, v);
      if (snap?.schema === undefined) kv.delete(s); else kv.set(s, snap.schema);
    });
  }
  // The running set with one slot replaced (or, with rec null, left out), order kept.
  withSlot(slot, rec) {
    const out = []; let placed = false;
    for (const [s, r] of this.functions) {
      if (s === slot) { if (rec) out.push(rec); placed = true; }
      else if (!r.paused) out.push(r);
    }
    if (rec && !placed) out.push(rec);
    return out;
  }

  // Installs or updates a function. The envelope is signed by an enrolled person, or by an agent
  // whose grant from such a person rides along. consent: true means the device has just asked the
  // person and they agreed to this function sending personal data out (see needs_consent).
  installFunction(env, fetchBlob, { consent = false } = {}) {
    return this.serial(async () => {
      if (this.hold) return this.refused(new FlowError("held", `changes are on hold on this device (by ${this.hold.by}); undo and remove still work`));
      const r = await this.installNow(env, fetchBlob, { consent, origin: "device" });
      if (r.ok) await this.saveNow();
      return r;
    });
  }
  // origin: "device" (installed here, for this device only) or "mine" (from the person's set, for all
  // of their devices). Runs inside serial().
  async installNow(env, fetchBlob, { consent = false, origin = "device" } = {}) {
    {
      let v, fn, slot, rec;
      try {
        if (!this.company) refuse("not_open", "no release is running on this device yet");
        v = await verifyFunction(env, this.ctx());
        if (v.problem) refuse(v.problem.code, v.problem.reason);
        fn = v.fn; slot = slotOf(fn); rec = this.functions.get(slot);
        const seen = this.seqs.get(slot);
        if (seen && seen.owner !== fn.owner) refuse("untrusted", `${fn.direction}/${fn.id} belongs to another person on this device`);
        if (seen && fn.seq <= seen.highest) refuse("stale", `seq ${fn.seq} isn't newer than ${seen.highest}`);
        const d = this.company.policy.directions.get(fn.direction);
        if (!rec && [...this.functions.values()].filter((r) => r.fn.direction === fn.direction).length >= d.max) refuse("not_open", `${fn.direction} already holds its limit of ${d.max} functions`);
        if (v.consent) {
          const yes = consent === true || (await this.opts.onConsent?.({ fn, ...v.consent, person: this.who(fn.owner) })) === true;
          if (!yes) refuse("needs_consent", `it reads ${v.consent.sensitivity} data and uses ${v.consent.caps.join(", ")}, which leaves the device; the person must agree to that on the device first`);
        }
      } catch (e) { return this.refused(e); }
      const entry = { fn, env, at: this.opts.now(), before: this.snapshot(fn), consented: !!v.consent };
      const next = { fn, consented: entry.consented, history: [...(rec?.history ?? []), entry], paused: null, origin };
      const r = await this.push(this.company.manifest, this.company.policy, this.withSlot(slot, next), fetchBlob);
      if (!r.ok) return { ok: false, code: r.code, reason: r.reason };
      this.functions.set(slot, next);
      this.seqs.set(slot, { owner: fn.owner, highest: fn.seq });
      this.notify();
      const grant = v.grant ? { id: v.grant.id, notAfter: v.grant.notAfter } : null;
      this.record({ kind: "function", slot, seq: fn.seq, layer: fn.layer, signers: [fn.signer], person: this.who(fn.owner), grant, intent: fn.intent, reads: fn.reads, caps: fn.caps });
      await this.settleNow();
      return { ok: true, ms: r.ms, slot, seq: fn.seq, signer: fn.signer, person: this.who(fn.owner), grant };
    }
  }

  // ---------- B2: a person's functions on all of their devices (path C) ----------

  // A set signed by a person, usually passed on by the backend. The device checks it, keeps it, and
  // brings its own copy of that person's "my devices" functions in line with it. fetchBlob fetches
  // layers (usually from the same backend). consent: slots the person has just agreed, on this device,
  // may send personal data out. Returns what happened to each function.
  syncSet(env, fetchBlob, { consent = [] } = {}) {
    return this.whenQuietThen(false, async () => {
      let v;
      try {
        v = await verifySet(env, { app: this.keyring.app, people: this.people });
        const cur = this.sets.get(v.person);
        if (cur && v.seq <= cur.seq) refuse("stale", `set ${v.seq} isn't newer than ${cur.seq}, which this device already holds`);
      } catch (e) { return this.refused(e); }
      this.sets.set(v.person, { env, seq: v.seq, at: this.opts.now() });
      this.record({ kind: "set", seq: v.seq, person: this.who(v.person), functions: v.functions.length });
      // During the installer's hold the set is kept and nothing changes; it is carried out when the hold ends.
      if (this.hold) this.record({ kind: "held", what: "set", seq: v.seq, person: this.who(v.person) });
      const results = this.company && !this.hold ? await this.reconcile(v.person, fetchBlob, new Set(consent)) : [];
      await this.saveNow();
      return { ok: true, seq: v.seq, person: this.who(v.person), results, ...(this.hold ? { held: true } : {}) };
    });
  }

  // Brings this device's copy of a person's "my devices" functions in line with their latest set.
  // Runs inside serial(). Each function is checked exactly as a local install would be.
  async reconcile(kid, fetchBlob, consent = new Set()) {
    const set = this.sets.get(kid);
    if (!set || !this.company) return [];
    const out = [], listed = new Set();
    for (const fenv of JSON.parse(new TextDecoder().decode(b64u.dec(set.env.payload))).functions) {
      let v;
      try { v = await verifyFunction(fenv, this.ctx()); } catch (e) { if (!(e instanceof FlowError)) throw e; out.push({ ok: false, code: e.code, reason: e.message }); continue; }
      const fn = v.fn, slot = slotOf(fn);
      if (fn.owner !== kid) { out.push({ ok: false, slot, code: "untrusted", reason: "a set may only carry its own person's functions" }); continue; }
      listed.add(slot);
      const rec = this.functions.get(slot), seen = this.seqs.get(slot);
      if (seen && seen.owner === kid && fn.seq <= seen.highest) {
        // Already here (or undone or removed on this device alone, which stays until a newer version comes).
        if (rec && rec.origin !== "mine" && rec.fn.seq === fn.seq) rec.origin = "mine";
        out.push({ ok: true, slot, seq: fn.seq, state: rec ? "here" : "removed on this device" });
        continue;
      }
      // An undo made on another device arrives as a newer version of older code. When that code is the
      // version this device ran just before, it is undone here the same way, data and all.
      const back = rec?.history.at(-2);
      if (back && back.fn.layer === fn.layer && JSON.stringify(back.fn.reads) === JSON.stringify(fn.reads) && JSON.stringify(back.fn.caps) === JSON.stringify(fn.caps)) {
        const r = await this.undoNow(slot, { as: { fn, env: fenv } });
        out.push({ ...r, slot, seq: fn.seq, undone: true });
        continue;
      }
      const r = await this.installNow(fenv, fetchBlob, { consent: consent.has(slot), origin: "mine" });
      out.push(r.ok ? { ok: true, slot, seq: fn.seq, state: "installed" } : { ...r, slot, seq: fn.seq, waiting: ["needs_consent", "not_open", "exceeds_direction", "would_leak"].includes(r.code) });
    }
    // A function the person took off all of their devices.
    for (const [slot, rec] of [...this.functions]) {
      if (rec.fn.owner === kid && rec.origin === "mine" && !listed.has(slot)) {
        const r = await this.removeNow(slot);
        out.push({ ...r, slot, state: "removed by the set" });
      }
    }
    return out;
  }

  // Runs a person's set again on this device, for example once they have agreed here that a function
  // from it may send personal data out (consent: [slots]).
  resync(kid, fetchBlob, { consent = [] } = {}) {
    return this.serial(async () => {
      const results = await this.reconcile(kid, fetchBlob, new Set(consent));
      await this.saveNow();
      return { ok: true, results };
    });
  }

  // Envelopes of one person's functions on this device, for their own tool to put in a set.
  functionsOf(kid) { return [...this.functions].filter(([, r]) => r.fn.owner === kid).map(([slot, r]) => ({ slot, env: r.history.at(-1).env, origin: r.origin })); }

  // Undo, by the person, on the device: the function goes back to the version before, and its data
  // goes back to what it was just before that update. Undoing the first version removes it.
  // No signature is needed and nothing is asked of the company.
  undoFunction(slot) {
    return this.serial(async () => {
      const r = await this.undoNow(slot);
      if (r.ok) await this.saveNow();
      return r;
    });
  }
  // as: when the undo arrives from the person's set, the newer document that names the older code; it
  // becomes the current version, so the replay counter keeps rising.
  async undoNow(slot, { as = null } = {}) {
    {
      const rec = this.functions.get(slot);
      if (!rec) return { ok: false, code: "not_open", reason: `no function called ${slot} on this device` };
      const top = rec.history.at(-1), rest = rec.history.slice(0, -1), now = this.snapshot(rec.fn);
      let next = null;
      if (rest.length) {
        const back = as ? { ...rest.at(-1), fn: as.fn, env: as.env } : rest.at(-1);
        const hist = as ? [...rest.slice(0, -1), back] : rest;
        next = { fn: back.fn, consented: back.consented, history: hist, paused: null, origin: as ? "mine" : rec.origin };
        next.paused = this.judge(this.company.policy, next);
      }
      await this.restore(rec.fn, top.before);
      const r = await this.push(this.company.manifest, this.company.policy, this.withSlot(slot, next?.paused ? null : next), null);
      if (!r.ok) { await this.restore(rec.fn, now); return { ok: false, code: r.code, reason: r.reason }; }
      if (next) this.functions.set(slot, next); else this.functions.delete(slot);
      if (as) this.seqs.set(slot, { owner: as.fn.owner, highest: as.fn.seq });
      this.crashed.delete(slot);
      this.notify();
      this.record({ kind: "undo", slot, from: rec.fn.seq, to: next?.fn.seq ?? null, person: this.who(rec.fn.owner), ...(as ? { fromSet: true } : {}) });
      return { ok: true, ms: r.ms, slot, seq: next?.fn.seq ?? null, paused: next?.paused ?? null };
    }
  }

  // Removes a function and everything it stored.
  removeFunction(slot) {
    return this.serial(async () => {
      const r = await this.removeNow(slot);
      if (r.ok) await this.saveNow();
      return r;
    });
  }
  async removeNow(slot) {
    {
      const rec = this.functions.get(slot);
      if (!rec) return { ok: false, code: "not_open", reason: `no function called ${slot} on this device` };
      if (!rec.paused) {
        const r = await this.push(this.company.manifest, this.company.policy, this.withSlot(slot, null), null);
        if (!r.ok) return { ok: false, code: r.code, reason: r.reason };
      }
      await this.restore(rec.fn, null);
      this.functions.delete(slot);
      this.crashed.delete(slot);
      this.record({ kind: "remove", slot, person: this.who(rec.fn.owner) });
      return { ok: true, slot };
    }
  }

  // Starts a paused function again, if it fits the running release.
  resumeFunction(slot, { consent = false } = {}) {
    return this.serial(async () => {
      const rec = this.functions.get(slot);
      if (!rec) return { ok: false, code: "not_open", reason: `no function called ${slot} on this device` };
      if (!rec.paused) return { ok: true, slot };
      const f = fits(this.company.policy, rec.fn);
      if (f.problem) return { ok: false, ...f.problem };
      if (f.consent && !rec.consented && consent !== true) return { ok: false, code: "needs_consent", reason: `it reads ${f.consent.sensitivity} data and uses ${f.consent.caps.join(", ")}, which leaves the device` };
      const next = { ...rec, consented: rec.consented || !!f.consent, paused: null };
      const r = await this.push(this.company.manifest, this.company.policy, this.withSlot(slot, next), null);
      if (!r.ok) return { ok: false, code: r.code, reason: r.reason };
      next.history.at(-1).consented = next.consented;
      this.functions.set(slot, next);
      this.record({ kind: "resumed", slot });
      await this.settleNow();
      await this.saveNow();
      return { ok: true, slot };
    });
  }

  // Ends a grant early. Functions already installed under it stay unless remove is true.
  async revokeGrant(id, { remove = false } = {}) {
    this.revoked.set(id, this.opts.now());
    this.record({ kind: "revoke", grant: id });
    const slots = [...this.functions].filter(([, rec]) => rec.fn.grant === id).map(([slot]) => slot);
    if (remove) for (const slot of slots) await this.removeFunction(slot);
    await this.flush();
    return { ok: true, functions: slots, removed: remove };
  }

  // A function whose code failed is paused: the app carries on without it, and its data is kept.
  async settleNow() {
    if (!this.crashed.size) return;
    const hit = [...this.crashed]; this.crashed.clear();
    let changed = false;
    for (const [slot, msg] of hit) {
      const rec = this.functions.get(slot);
      if (!rec || rec.paused) continue;
      rec.paused = { code: "layer_failed", reason: msg };
      this.record({ kind: "paused", slot, code: "layer_failed", reason: msg });
      changed = true;
    }
    if (changed) { await this.push(this.company.manifest, this.company.policy, this.running_(), null); await this.saveNow(); }
  }
  settle() { return this.crashed.size ? this.serial(() => this.settleNow()) : Promise.resolve(); }

  // What is running and under whose name: the company's release, the open directions, and each
  // function with its owner, signer, declared reach and state.
  inspect() {
    const c = this.company;
    return {
      app: this.keyring.app,
      keyring: this.keyring.keyring,
      release: c ? { version: c.version, epoch: c.epoch, signers: c.signers } : null,
      directions: c ? Object.fromEntries([...c.policy.directions].map(([n, d]) => [n, { ...d }])) : {},
      people: [...this.people].map(([kid, p]) => ({ kid, name: p.name })),
      sets: [...this.sets].map(([kid, x]) => ({ person: this.who(kid), seq: x.seq, at: x.at })),
      functions: [...this.functions].map(([slot, { fn, paused, history, origin }]) => ({
        slot, direction: fn.direction, id: fn.id, seq: fn.seq, layer: fn.layer, intent: fn.intent, reads: fn.reads, caps: fn.caps,
        person: this.who(fn.owner), signer: fn.signer, grant: fn.grant, versions: history.length, scope: origin === "mine" ? "my devices" : "this device", state: paused ? "paused" : "running", ...(paused ? { paused } : {}),
      })),
    };
  }
  // The changes made under one person's name (their own and their agents'), newest first.
  changesBy(kid) { return this.ledger.filter((e) => e.person?.kid === kid).reverse(); }

  // ---------- using the app ----------

  render() { return this.llp.render(); }
  // When dispatch returns, what the action wrote is on disk (with storage).
  async dispatch(slot, id, value = "") { await this.llp.dispatch(slot, id, value); await this.settle(); await this.flush(); }

  // Text typed into a field bound to state. A slot's field can only write keys that slot owns.
  // The text is visible through bound() at once, even while a swap is in flight and the write to
  // stored state is waiting behind it, so a presenter never shows the person older text than they typed.
  setBound(slot, key, value) {
    const rule = this.llp.keyRules?.get(slot);
    if (!this.llp.slots.has(slot) || (rule && !under(rule.own, key))) return false;
    const n = ++this.liveN;
    this.live.set(key, { value, n });
    this.llp.setBound(key, value);
    const landed = () => { if (this.live.get(key)?.n === n) this.live.delete(key); };
    if (this.llp.pending) this.llp.exclusive(landed); else landed();
    return true;
  }
  // The current text of a bound field, for a presenter. A slot's field shows only keys that slot may read.
  bound(slot, key) {
    const rule = this.llp.keyRules?.get(slot);
    if (rule && !under(rule.own, key) && !under(rule.read, key)) return "";
    const v = this.live.get(key)?.value ?? this.llp.kv.get(key);
    return v === undefined || v === null ? "" : String(v);
  }

  // The actions on screen, as tools for an AI agent, and a way to call one. An agent can do through
  // these exactly what the person can do by hand.
  tools() { return (this.tree ?? []).flatMap((s) => (s.tree ? asTools(s.slot, s.tree) : [])); }
  async act(slot, action, fields = {}) {
    const t = this.tools().find((x) => x.slot === slot && x.action === action);
    if (!t) return { ok: false, code: "not_open", reason: `no action ${action} on ${slot} right now` };
    if (t.set) {
      // A slider: one number, inside its range, exactly as dragging it by hand would set it.
      const f = t.fields[0], v = Number(fields[f.field]);
      if (Object.keys(fields).some((k) => k !== f.field) || !Number.isFinite(v) || v < f.min || v > f.max) return { ok: false, code: "exceeds_direction", reason: `${action} takes ${f.field}, a number from ${f.min} to ${f.max}` };
      this.setBound(slot, f.field, String(v));
      await this.flush();
      return { ok: true };
    }
    for (const [k, v] of Object.entries(fields)) {
      if (!t.fields.some((f) => f.field === k) || !this.setBound(slot, k, String(v))) return { ok: false, code: "exceeds_direction", reason: `${action} takes no field called ${k}` };
    }
    await this.dispatch(slot, action);
    return { ok: true };
  }

  // ---------- B2: keeping state across a restart ----------

  // Everything a restart would otherwise lose, as one document. Built synchronously, so it is taken
  // at one moment: changes to what runs go through serial(), and every save is either inside one of
  // those (at its end) or queued behind them, so the app's data and the functions' records always match.
  stateDoc() {
    const snap = (b) => (b ? { schema: b.schema ?? null, keys: encodeEntries(b.keys) } : null);
    return {
      app: this.keyring.app,
      keyrings: this.keyringUpdates,
      release: this.releaseEnv,
      people: [...this.people].map(([kid, p]) => ({ kid, suite: p.suite, pub: b64u.enc(p.pub), name: p.name })),
      sets: [...this.sets].map(([kid, x]) => ({ kid, ...x })),
      functions: [...this.functions].map(([slot, r]) => ({ slot, origin: r.origin ?? "device", consented: r.consented, paused: r.paused, history: r.history.map((h) => ({ env: h.env, at: h.at, consented: h.consented, before: snap(h.before) })) })),
      seqs: [...this.seqs],
      revoked: [...this.revoked],
      ledger: this.ledger,
      kv: encodeEntries(this.llp.kv.entries()),
      blobs: [...this.wantedBlobs()],
      hold: this.hold,
      heldRelease: this.heldRelease ? { env: this.heldRelease.env, at: this.heldRelease.at } : null,
    };
  }
  // Layer hashes the device may need again: the release's, and every version in each function's undo history.
  wantedBlobs() {
    const w = new Set(Object.values(this.company?.manifest.layers ?? {}));
    for (const r of this.functions.values()) for (const h of r.history) w.add(h.fn.layer);
    return w;
  }
  async readBlob(hash) { return this.storage && this.savedBlobs.has(hash) ? this.storage.read(blobName(hash)) : null; }

  // Writes the state now. Layer files go first, so the state file never names a layer that isn't there.
  async saveNow() {
    if (!this.storage) return;
    const doc = this.stateDoc();
    for (const h of doc.blobs) {
      if (this.savedBlobs.has(h)) continue;
      const b = this.llp.blobs.get(h);
      if (!b) continue;
      await this.storage.write(blobName(h), b);
      this.savedBlobs.add(h);
    }
    const keep = new Set(doc.blobs);
    doc.blobs = [...this.savedBlobs].filter((h) => keep.has(h));
    await this.storage.write(STATE_FILE, encodeState(doc));
    // Layers nothing refers to any more are dropped from storage (they stay in memory until the restart).
    if (this.storage.remove) for (const h of [...this.savedBlobs]) if (!keep.has(h)) { this.savedBlobs.delete(h); await this.storage.remove(blobName(h)); }
  }
  // Saves soon, behind whatever change is in progress. Typing and other writes to state land here.
  persistSoon() {
    if (!this.storage || this.saveQueued || this.restoring) return;
    this.saveQueued = true;
    setTimeout(() => this.serial(async () => { this.saveQueued = false; await this.saveNow(); }), this.opts.saveDelayMs);
  }
  // Resolves when everything changed so far is on disk.
  flush() { return this.storage ? this.serial(() => this.saveNow()) : Promise.resolve(); }

  // Brings back the state written by saveNow. Every document is checked by its signatures again; a
  // state file that doesn't check out stops the host from starting instead of running something unchecked.
  async restoreDevice() {
    const bytes = await this.storage.read(STATE_FILE);
    if (!bytes) { this.restored = { ok: true, fresh: true }; this.watchKv(); return; }
    this.restoring = true;
    try {
      const s = decodeState(bytes);
      if (s.app !== this.keyring.app) throw new Error(`the stored state is for ${s.app}, this device runs ${this.keyring.app}`);
      // Trust: replay the keyring updates the device accepted, under the same rules as when they arrived.
      // One the shipped keyring is already past is skipped.
      for (const env of s.keyrings ?? []) {
        try { this.keyring = await nextKeyring(this.keyring, env); this.keyringUpdates.push(env); }
        catch (e) { if (e.code !== "stale") throw e; }
      }
      for (const p of s.people ?? []) {
        const pub = b64u.dec(p.pub);
        if (!implemented(p.suite) || kidOf(p.suite, pub) !== p.kid) throw new Error("a stored person's key doesn't match its id");
        this.people.set(p.kid, { suite: p.suite, pub, name: p.name ?? null });
      }
      this.revoked = new Map(s.revoked ?? []);
      this.seqs = new Map(s.seqs ?? []);
      this.ledger = s.ledger ?? [];
      this.hold = s.hold ?? null;
      this.heldRelease = s.heldRelease ?? null; // checked again in full when the hold ends
      for (const x of s.sets ?? []) {
        const v = await verifySet(x.env, { app: this.keyring.app, people: this.people });
        if (v.person !== x.kid || v.seq !== x.seq) throw new Error("a stored set doesn't match its record");
        this.sets.set(x.kid, { env: x.env, seq: x.seq, at: x.at });
      }
      for (const h of s.blobs ?? []) this.savedBlobs.add(h);
      this.llp.kv = new Map(decodeEntries(s.kv));
      if (s.release) {
        const { env, at } = s.release;
        const rel = await verifyRelease(this.keyring, env, { clock: this.opts.clock, now: at });
        const policy = readPolicy(rel.doc);
        checkReleaseFlow(rel.doc, policy);
        const ctxAt = (t) => ({ app: this.keyring.app, people: this.people, policy, clock: this.opts.clock, now: t, revoked: new Map([...this.revoked].filter(([, when]) => when < t)) });
        for (const f of s.functions ?? []) {
          const history = [];
          for (const h of f.history) {
            const v = await verifyFunction(h.env, ctxAt(h.at));
            if (slotOf(v.fn) !== f.slot) throw new Error(`a stored function doesn't match its slot ${f.slot}`);
            history.push({ fn: v.fn, env: h.env, at: h.at, consented: h.consented, before: h.before ? { schema: h.before.schema ?? undefined, keys: decodeEntries(h.before.keys) } : null });
          }
          this.functions.set(f.slot, { fn: history.at(-1).fn, consented: f.consented, history, paused: f.paused ?? null, origin: f.origin ?? "device" });
        }
        for (const rec of this.functions.values()) rec.paused = this.judge(policy, rec);
        const r = await this.push(rel.manifest, policy, this.running_(), null);
        if (!r.ok) throw new Error(`the stored release didn't start again (${r.code}): ${r.reason}`);
        this.company = { epoch: rel.manifest.epoch ?? 0, version: rel.manifest.version, manifest: rel.manifest, policy, signers: rel.signers, busy: rel.doc.busy ?? null, core: rel.doc.core ?? [] };
        this.releaseEnv = s.release;
      }
      this.restored = { ok: true, fresh: false, release: this.company?.version ?? null, functions: this.functions.size, people: this.people.size, keys: this.llp.kv.size };
    } catch (e) {
      this.restoring = false;
      this.close();
      throw new FlowError("storage", `the device's stored state can't be used: ${e.message}`);
    }
    this.restoring = false;
    this.record({ kind: "restart", release: this.company?.version ?? null, functions: this.functions.size });
    this.watchKv();
    await this.flush();
  }
  // Writes to the app's state (typing, actions, capabilities) are saved soon after they happen.
  watchKv() { this.llp.kv.onChange = () => { this.persistSoon(); if (this.quietWaiters.length) this.checkQuiet(); }; }

  // ---------- A2: busy, the installer's hold, and what is this? ----------

  // The app is busy while the running release's busy key holds a truthy value (the company's own code
  // sets it during a transaction, such as a checkout) or the embedder has called setBusy(true).
  isBusy() { const k = this.company?.busy; return this.busyManual || (!!k && !!this.llp.kv.get(k) && this.llp.kv.get(k) !== "0"); }
  setBusy(on) { this.busyManual = !!on; this.checkQuiet(); }
  checkQuiet() { if (this.isBusy()) return; const w = this.quietWaiters.splice(0); for (const f of w) f(); }
  whenQuiet(deadline) {
    if (!this.isBusy() || Date.now() >= deadline) return Promise.resolve();
    return new Promise((ok) => {
      const t = setTimeout(() => { this.quietWaiters = this.quietWaiters.filter((f) => f !== done); ok(); }, deadline - Date.now());
      const done = () => { clearTimeout(t); ok(); };
      this.quietWaiters.push(done);
    });
  }
  // Runs fn in turn once the app isn't busy (or busyMaxMs has passed, or urgent). Waiting happens
  // outside the queue, so saving and the person's own actions carry on meanwhile.
  async whenQuietThen(urgent, fn) {
    const deadline = Date.now() + this.opts.busyMaxMs;
    for (;;) {
      if (!urgent) await this.whenQuiet(deadline);
      const r = await this.serial(async () => (urgent || !this.isBusy() || Date.now() >= deadline ? { v: await fn() } : null));
      if (r) return r.v;
    }
  }

  // The installer's local hold switch (whoever set the device up and answers for it, such as a store's
  // IT team). While it is on, releases, sets and new functions are kept, not applied; undo and remove
  // still work. Turning it off applies what was kept. It can't add or remove any trust.
  setHold(on, { by = "the installer", fetchBlob = null, drop = false } = {}) {
    return this.serial(async () => {
      if (on) {
        if (!this.hold) { this.hold = { by, at: this.opts.now() }; this.record({ kind: "hold", on: true, by }); }
        await this.saveNow();
        return { ok: true, hold: this.hold };
      }
      if (!this.hold) return { ok: true, hold: null };
      const was = this.hold; this.hold = null;
      this.record({ kind: "hold", on: false, by: was.by, dropped: drop });
      const out = { ok: true, hold: null, release: null, sets: [] };
      const held = this.heldRelease; this.heldRelease = null;
      if (held && !drop) out.release = await this.applyNow(held.env, fetchBlob ?? held.fetchBlob);
      else if (!out.release && this.company) for (const kid of this.sets.keys()) out.sets.push(...await this.reconcile(kid, fetchBlob));
      await this.saveNow();
      return out;
    });
  }

  // What one part of the screen is and under whose name it runs, in plain words.
  inspectSlot(slot) {
    const c = this.company;
    if (!c) return null;
    const short = (kid) => (kid ? kid.slice(7, 15) : "?");
    const rec = this.functions.get(slot);
    if (!rec) {
      if (!(slot in (c.manifest.layers ?? {}))) return null;
      const caps = c.manifest.caps?.[slot] ?? [];
      return { slot, kind: "company", title: "The company's app", sentence: `Release ${c.version}, signed by the company (key ${c.signers.map(short).join(", ")}).`,
        reads: "its own data", uses: caps.length ? caps.join(", ") : "nothing outside the app", history: `${this.ledger.filter((e) => e.kind === "release").length} releases recorded on this device.`, person: null };
    }
    const { fn, history, paused, origin } = rec, who = this.who(fn.owner).name ?? `person ${short(fn.owner)}`;
    const via = fn.grant ? `, through ${who}'s grant to an AI agent (key ${short(fn.signer)})` : "";
    const state = paused ? `Paused: ${paused.reason}.` : "Running.";
    return { slot, kind: "function", title: fn.intent ?? fn.id, sentence: `Added by ${who}${via}. Version ${history.length}, for ${origin === "mine" ? "all of their devices" : "this device only"}. ${state}`,
      reads: fn.reads.length ? fn.reads.join(", ") : "only its own data", uses: fn.caps.length ? fn.caps.join(", ") : "nothing that leaves the device", history: `${this.ledger.filter((e) => e.slot === slot).length} changes recorded on this device.`, person: this.who(fn.owner) };
  }

  // "My changes": everything one person changed on this device, with one plain sentence each.
  myChanges(kid) {
    const set = this.sets.get(kid);
    const items = [...this.functions].filter(([, r]) => r.fn.owner === kid).map(([slot, r]) => {
      const where = r.origin === "mine" ? "on this device and set to follow you to your other devices" : "on this device only";
      const sentence = r.paused ? `Paused ${where}: ${r.paused.reason}.` : `Running ${where}. Version ${r.history.length}${r.history.length > 1 ? "; undo goes back to version " + (r.history.length - 1) : ""}.`;
      return { slot, title: r.fn.intent ?? r.fn.id, sentence, state: r.paused ? "paused" : "running", versions: r.history.length, scope: r.origin === "mine" ? "my devices" : "this device", agent: !!r.fn.grant };
    });
    const sync = set ? `Your devices list, version ${set.seq}, reached this device at ${new Date(set.at).toLocaleString()}.${this.hold ? " Changes are on hold here." : ""}` : `Nothing here is set to follow you to other devices.${this.hold ? " Changes are on hold here." : ""}`;
    return { person: this.who(kid), items, sync };
  }

  get kv() { return this.llp.kv; }
  get version() { return this.company?.version ?? 0; }
  running() { return this.llp.running(); }
  close() { return this.llp.close(); }
}
