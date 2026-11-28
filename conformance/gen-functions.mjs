// Writes the functions-0.1 conformance vectors: a whole FLOW device (SPEC.md sections 7 to 11) checked
// step by step. Each step states its expected outcome on its own; nothing is written unless the
// JavaScript reference host already agrees with every step.
//
//   node conformance/gen-functions.mjs            writes a scratch set to conformance/scratch-functions/
//   node conformance/gen-functions.mjs --freeze   writes the frozen set conformance/functions-0.1/ + LOCK.json
//                                                 (refuses if it already exists: a frozen set never changes)
//
// Keys are generated fresh and thrown away; vectors hold only public keys and signatures. Layer bytes
// go in blobs/<sha256>.wasm next to the vectors, so a host in any language can read them.
import { writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync, copyFileSync, rmSync } from "node:fs";
import { generateKey, seal, kidOf } from "../src/index.js";
import { keyringDoc, sealKeyring, sealRelease, sealFunction, sealGrant } from "../src/author.js";
import { sha256hex, b64u, te } from "../src/bytes.js";
import { runVector } from "./runner.mjs";

const freeze = process.argv.includes("--freeze");
const SET = freeze ? "functions-0.1" : "scratch-functions";
const outDir = new URL(`./${SET}/`, import.meta.url);
if (freeze && existsSync(outDir) && readdirSync(outDir).some((f) => f.endsWith(".json"))) {
  console.error(`${SET} already exists and must never change. Add new vectors to a new set instead.`); process.exit(1);
}
rmSync(new URL("./.gen-blobs/", import.meta.url), { recursive: true, force: true });
const blobDir = new URL("./.gen-blobs/", import.meta.url);
mkdirSync(blobDir, { recursive: true });

// ---------- layers ----------
const H = {}, used = new Set();
const layer = (name, path) => {
  const bytes = readFileSync(new URL(path, import.meta.url));
  H[name] = sha256hex(new Uint8Array(bytes));
  copyFileSync(new URL(path, import.meta.url), new URL(`${H[name]}.wasm`, blobDir));
};
for (const n of ["tasks", "tasks_v2", "streak", "streak_v2", "crash", "share", "leak"]) layer(n, `../layers/${n}.wasm`);
layer("modern", "../node_modules/live-layer-protocol/build/tasks.wasm"); // built with bulk memory: not WebAssembly 1.0
const MISSING = sha256hex(te.encode("a layer nobody has"));

// ---------- keys ----------
const gen = (suite, n) => Promise.all(Array.from({ length: n }, () => generateKey(suite)));
const app = "demo.tasks";
const NOW = Date.UTC(2026, 10, 28);
const [r1, rel, ana, ben, agent, stranger] = await gen("p256", 6);
const [q1, spare] = await gen("slh-dsa-sha2-128s", 2);
const k1 = await sealKeyring(keyringDoc({ keyring: 1, app, spare, roles: { root: [{ keys: [r1] }, { keys: [q1] }], release: [{ keys: [rel] }] } }), [r1, q1]);
const trust = { op: "trust", doc: k1, expect: "ok" };
const enrol = (who, name) => ({ op: "enrol", suite: who.suite, pub: who.pub, name, expect: "ok" });

// ---------- the company's release ----------
const KEYS = { main: { own: ["tasks.", "draft", "migrated.", "catalog.", "vault.", "notes."] } };
const DATA = { "tasks.": "personal", "draft": "personal", "catalog.": "public", "vault.": "secret" };
const CAPS = { haptic: { egress: false }, net: { egress: true } };
const PANEL = { read: ["tasks.", "catalog."], caps: ["net", "haptic"], egress: "public", max: 2, after: "main" };
const releaseDoc = (version, { layer: l = H.tasks, directions = { panel: PANEL }, manifest = {}, ...extra } = {}) =>
  ({ app, manifest: { app, version, layers: { main: l }, order: ["main"], keys: KEYS, caps: { main: ["haptic"] }, ...manifest }, data: DATA, capabilities: CAPS, core: ["main"], directions, ...extra });
const release = (version, opts) => sealRelease(releaseDoc(version, opts), [rel]);
const apply = async (version, opts, expect = "ok", more = {}) => ({ op: "apply", doc: await release(version, opts), expect, ...more });
const applyDoc = async (doc, expect) => ({ op: "apply", doc: await sealRelease(doc, [rel]), expect });
const base = async () => [trust, await apply(1), enrol(ana, "Ana")];

// ---------- functions ----------
const fnDoc = (id, seq, l, more = {}) => ({ app, direction: "panel", id, seq, layer: l, ...more });
const fn = async (doc, signer, expect, more = {}, grant = null) => ({ op: "function", doc: await sealFunction(doc, signer, grant), expect, ...more });
const streak = (seq = 1, l = H.streak) => fnDoc("streak", seq, l, { reads: ["tasks."] });
const check = (functions, more = {}) => ({ op: "check", functions, ...more, expect: "ok" });
const grantFor = (more = {}, by = ana) => sealGrant({ app, agent, directions: ["panel"], notAfter: NOW + 600_000, caps: [], ...more }, by);
const grantId = (g) => kidOf("grant", b64u.dec(g.payload));

const V = [];
const add = (name, about, steps, device = {}) => V.push({ name, about, now: NOW, device: { capabilities: ["net", "haptic"], ...device }, steps });

// ===== Releases with directions, labels and capabilities (section 8) =====
add("release-b1-ok", "A release that labels data, describes capabilities and opens a direction is accepted.", [trust, await apply(1)]);
add("release-a1-only", "A release with none of the section 8 fields behaves as a plain release.", [trust,
  await applyDoc({ app, manifest: { app, version: 1, layers: { main: H.tasks } } }, "ok")]);
const helper = (caps, reads = ["tasks."], extra = {}) => ({ manifest: { layers: { main: H.tasks, helper: H.leak }, order: ["main", "helper"], keys: { ...KEYS, helper: { read: reads } }, caps: { main: ["haptic"], helper: caps } }, ...extra });
add("release-leaky-slot", "A non-core slot that reads personal data and holds a capability that leaves the device.", [trust, await apply(1, helper(["net"]), "would_leak")]);
add("release-core-may-leak", "The same slot named in core is the company's own code and is not judged.", [trust, await apply(1, { ...helper(["net"]), core: ["main", "helper"] })]);
add("release-quiet-slot", "A non-core slot reading personal data with a capability that stays on the device is fine.", [trust, await apply(1, helper(["haptic"]))]);
add("release-unlabelled-is-personal", "Data nobody labelled counts as personal.", [trust, await apply(1, helper(["net"], ["notes."]), "would_leak")]);
add("release-undescribed-cap", "A capability the release doesn't describe is assumed to leave the device and return personal data.", [trust,
  await apply(1, { ...helper(["mystery"], ["catalog."]) }, "would_leak")], { capabilities: ["net", "haptic", "mystery"] });
add("release-offers-secret", "A direction may not offer data labelled secret.", [trust, await apply(1, { directions: { panel: { ...PANEL, read: ["vault."] } } }, "malformed")]);
add("release-offers-secret-overlap", "Offering a wider prefix that overlaps secret data is offering secret data.", [trust, await apply(1, { directions: { panel: { ...PANEL, read: ["v"] } } }, "malformed")]);
add("release-offers-secret-cap", "A direction may not offer a capability that returns secret data.", [trust,
  await apply(1, { capabilities: { ...CAPS, keystore: { egress: false, returns: "secret" } }, directions: { panel: { ...PANEL, caps: ["keystore"] } } }, "malformed")]);
add("release-claims-fn-keys", "A release slot may not own keys under fn/.", [trust, await apply(1, { manifest: { keys: { main: { own: ["tasks.", "fn/"] } } } }, "malformed")]);
add("release-fn-slot-name", "Slot names starting fn. are kept for people's functions.", [trust,
  await apply(1, { manifest: { layers: { main: H.tasks, "fn.x": H.tasks }, order: ["main", "fn.x"], keys: { ...KEYS, "fn.x": { own: ["x."] } }, caps: { main: ["haptic"], "fn.x": [] } } }, "malformed")]);
add("release-labels-fn-keys", "fn/ may not be relabelled in data.", [trust, await apply(1, { data: { ...DATA, "fn/": "public" } }, "malformed")]);
add("release-directions-need-keys", "A release that opens a direction must declare keys and caps.", [trust,
  await applyDoc({ app, manifest: { app, version: 1, layers: { main: H.tasks } }, directions: { panel: PANEL } }, "malformed")]);
add("release-labels-need-keys", "A release that labels data must declare keys and caps.", [trust,
  await applyDoc({ app, manifest: { app, version: 1, layers: { main: H.tasks, helper: H.leak } }, data: DATA, core: ["main"] }, "malformed")]);
add("release-bad-direction-name", "Direction names are lowercase letters, digits and dashes.", [trust, await apply(1, { directions: { Panel: PANEL } }, "malformed")]);
add("release-direction-max", "A direction holds 1 to 64 functions.", [trust, await apply(1, { directions: { panel: { ...PANEL, max: 65 } } }, "malformed")]);
add("release-direction-after", "after must name a slot of the release.", [trust, await apply(1, { directions: { panel: { ...PANEL, after: "nowhere" } } }, "malformed")]);
add("release-direction-egress", "A direction's egress is none, public or personal.", [trust, await apply(1, { directions: { panel: { ...PANEL, egress: "secret" } } }, "malformed")]);
add("release-bad-label", "Labels are public, personal or secret.", [trust, await apply(1, { data: { ...DATA, "tasks.": "private" } }, "malformed")]);
add("release-bad-capability", "egress is a boolean.", [trust, await apply(1, { capabilities: { ...CAPS, net: { egress: "yes" } } }, "malformed")]);

// ===== The company's version numbers (section 6.2) =====
add("release-replay", "Replay protection covers the company's own (epoch, version).", [trust, await apply(1), await apply(2), await apply(1, {}, "stale"), await apply(2, {}, "stale"), await apply(3)]);
add("release-epoch-beyond-keyring", "An epoch beyond the trusted keyring number.", [trust, await apply(1, { manifest: { epoch: 2 } }, "bad_version")]);
add("release-epoch-moves-on", "A higher epoch resets the version count; a lower epoch is stale.", [trust,
  await apply(5), await apply(1, { manifest: { epoch: 1 } }), await apply(9, {}, "stale")]);
add("release-version-not-integer", "Versions are positive safe integers.", [trust, await apply(1.5, {}, "bad_version")]);
add("release-version-zero", "Version 0 is not usable.", [trust, await apply(0, {}, "bad_version")]);
const FAR = NOW + 2 * 365 * 24 * 3600 * 1000;
add("release-version-far-ahead", "With a trusted clock, a version more than a year ahead of now is refused.", [trust, await apply(FAR, {}, "bad_version")]);
add("release-version-far-ahead-no-clock", "With no trusted clock, the time-based limit isn't judged.", [trust, await apply(FAR)], { clock: "untrusted" });

// ===== Layers (sections 6.3 and 12) =====
add("release-not-wasm-1", "A layer using a feature beyond WebAssembly 1.0 is refused.", [trust, await apply(1, { layer: H.modern }, "not_wasm_1"), await apply(1)]);
add("release-missing-blob", "A layer the device can't get is refused with LLP's blob code; nothing changes.", [trust, await apply(1, { layer: MISSING }, "blob"), check({}, { release: 0 })]);

// ===== Functions (section 9) =====
add("function-ok", "A person enrolled on the device installs a function in an open direction, with no company signature.", [...await base(),
  await fn(streak(), ana, "ok"), check({ "fn.panel.streak": { seq: 1, state: "running" } })]);
add("function-before-release", "With no release running, nothing is open.", [trust, enrol(ana, "Ana"), await fn(streak(), ana, "not_open")]);
add("function-not-enrolled", "A key that isn't enrolled on the device.", [trust, await apply(1), await fn(streak(), ana, "untrusted")]);
add("function-wrong-app", "A function signed for another app.", [...await base(), await fn({ ...streak(), app: "other.app" }, ana, "wrong_app")]);
add("function-direction-closed", "A direction the release didn't open.", [...await base(), await fn({ ...streak(), direction: "sidebar" }, ana, "not_open")]);
add("function-exceeds-read", "Reading data the direction doesn't offer.", [...await base(), await fn(fnDoc("x", 1, H.streak, { reads: ["vault."] }), ana, "exceeds_direction")]);
add("function-exceeds-read-wider", "A wider prefix than the direction offers is not offered.", [...await base(), await fn(fnDoc("x", 1, H.streak, { reads: ["task"] }), ana, "exceeds_direction")]);
add("function-exceeds-cap", "A capability the direction doesn't offer.", [...await base(), await fn(fnDoc("x", 1, H.streak, { caps: ["camera"] }), ana, "exceeds_direction")]);
add("function-would-leak", "Personal data and a way out, in a direction that lets only public data out.", [...await base(),
  await fn(fnDoc("leak", 1, H.leak, { reads: ["tasks."], caps: ["net"] }), ana, "would_leak"), check({})]);
add("function-public-out", "Public data may leave through a direction whose egress is public.", [...await base(),
  await fn(fnDoc("share", 1, H.share, { reads: ["catalog."], caps: ["net"] }), ana, "ok")]);
add("function-quiet", "Personal data with no way out is fine.", [...await base(), await fn(fnDoc("leak", 1, H.leak, { reads: ["tasks."], caps: ["haptic"] }), ana, "ok")]);
add("function-max", "A full direction refuses a new function but still takes updates.", [...await base(),
  await fn(streak(), ana, "ok"), await fn(fnDoc("crash", 1, H.crash), ana, "ok"), await fn(fnDoc("share", 1, H.share, { reads: ["catalog."] }), ana, "not_open"),
  await fn(streak(2, H.streak_v2), ana, "ok"), await fn(fnDoc("crash", 2, H.crash), ana, "ok"),
  check({ "fn.panel.streak": { seq: 2 }, "fn.panel.crash": { seq: 2 } })]);
const personalPanel = { directions: { panel: { ...PANEL, egress: "personal" } } };
add("function-needs-consent", "Where personal data may leave, the person must still agree on the device.", [trust, await apply(1, personalPanel), enrol(ana, "Ana"),
  await fn(fnDoc("leak", 1, H.leak, { reads: ["tasks."], caps: ["net"] }), ana, "needs_consent"),
  await fn(fnDoc("leak", 1, H.leak, { reads: ["tasks."], caps: ["net"] }), ana, "ok", { consent: true })]);
add("function-stale-seq", "An update must carry a higher seq.", [...await base(),
  await fn(streak(2), ana, "ok"), await fn(streak(2, H.streak_v2), ana, "stale"), await fn(streak(1, H.streak_v2), ana, "stale"), await fn(streak(3, H.streak_v2), ana, "ok")]);
add("function-other-person", "Another person can't replace someone's function.", [...await base(), enrol(ben, "Ben"),
  await fn(streak(1), ana, "ok"), await fn(streak(2, H.streak_v2), ben, "untrusted"), check({ "fn.panel.streak": { seq: 1 } })]);
add("function-other-person-after-remove", "A removed function's name still belongs to the person who first used it.", [...await base(), enrol(ben, "Ben"),
  await fn(streak(1), ana, "ok"), { op: "remove", slot: "fn.panel.streak", expect: "ok" }, await fn(streak(5), ben, "untrusted")]);
add("function-bad-id", "Function ids are lowercase letters, digits and dashes.", [...await base(), await fn(fnDoc("Streak", 1, H.streak), ana, "malformed")]);
add("function-seq-zero", "seq is a positive integer.", [...await base(), await fn(fnDoc("x", 0, H.streak), ana, "malformed")]);
add("function-bad-layer", "layer is a lowercase hex SHA-256.", [...await base(), await fn(fnDoc("x", 1, H.streak.toUpperCase()), ana, "malformed")]);
add("function-long-intent", "intent is at most 2000 characters.", [...await base(), await fn(fnDoc("x", 1, H.streak, { intent: "x".repeat(2001) }), ana, "malformed")]);
add("function-requires-unknown", "A function requiring a feature this host lacks.", [...await base(), await fn(fnDoc("x", 1, H.streak, { requires: ["fn-budgets-v1"] }), ana, "host_too_old")]);
add("function-invented-fields", "Unknown fields are ignored.", [...await base(), await fn(fnDoc("x", 1, H.streak, { mood: "sunny", "x-ui": { pin: true } }), ana, "ok")]);
add("function-duplicate-key", "A payload repeating a key.", [...await base(),
  { op: "function", doc: await seal("flow/function", JSON.stringify(fnDoc("x", 1, H.streak)).replace('"seq":1', '"seq":1,"seq":2'), [ana]), expect: "malformed" }]);
add("function-wrong-type", "A release presented as a function.", [...await base(), { op: "function", doc: await release(2), expect: "wrong_type" }]);
add("function-not-wasm-1", "A function's code is checked against WebAssembly 1.0 like any layer.", [...await base(), await fn(fnDoc("x", 1, H.modern), ana, "not_wasm_1"), check({})]);
add("function-missing-blob", "A function whose code can't be fetched.", [...await base(), await fn(fnDoc("x", 1, MISSING), ana, "blob"), check({})]);

// ===== Undo and remove (section 10) =====
add("undo-restores-code-and-data", "Undo puts back the old code and its data, across a change of data format.", [...await base(),
  await fn(streak(1), ana, "ok"),
  { op: "dispatch", slot: "fn.panel.streak", action: "cheer", expect: "ok" }, { op: "dispatch", slot: "fn.panel.streak", action: "cheer", expect: "ok" },
  check({ "fn.panel.streak": { seq: 1 } }, { kv: { "fn/panel/streak/count": 2 } }),
  await fn(streak(2, H.streak_v2), ana, "ok"), { op: "dispatch", slot: "fn.panel.streak", action: "cheer", expect: "ok" },
  check({ "fn.panel.streak": { seq: 2 } }, { kv: { "fn/panel/streak/points": 30 } }),
  { op: "undo", slot: "fn.panel.streak", expect: "ok" },
  check({ "fn.panel.streak": { seq: 1, state: "running" } }, { kv: { "fn/panel/streak/count": 2, "fn/panel/streak/points": null } }),
  await fn(streak(2, H.streak_v2), ana, "stale"), await fn(streak(3, H.streak_v2), ana, "ok")]);
add("undo-first-removes", "Undoing the first version removes the function and its data.", [...await base(),
  await fn(streak(1), ana, "ok"), { op: "dispatch", slot: "fn.panel.streak", action: "cheer", expect: "ok" },
  { op: "undo", slot: "fn.panel.streak", expect: "ok" }, check({}, { kv: { "fn/panel/streak/count": null } }), await fn(streak(1), ana, "stale")]);
add("remove-deletes-data", "Remove stops the function and deletes its keys; its old document can't come back.", [...await base(),
  await fn(streak(1), ana, "ok"), { op: "dispatch", slot: "fn.panel.streak", action: "cheer", expect: "ok" },
  { op: "remove", slot: "fn.panel.streak", expect: "ok" }, check({}, { kv: { "fn/panel/streak/count": null } }),
  await fn(streak(1), ana, "stale"), await fn(streak(2), ana, "ok")]);
add("undo-unknown", "Undo or remove of a function that isn't there.", [...await base(), { op: "undo", slot: "fn.panel.nope", expect: "not_open" }, { op: "remove", slot: "fn.panel.nope", expect: "not_open" }]);
add("function-fails-paused", "A function whose code fails is paused, its failed write dropped; undo then removes it.", [...await base(),
  await fn(streak(1), ana, "ok"), await fn(fnDoc("crash", 1, H.crash), ana, "ok"),
  { op: "dispatch", slot: "fn.panel.crash", action: "boom", expect: "ok" },
  check({ "fn.panel.streak": { state: "running" }, "fn.panel.crash": { state: "paused", code: "layer_failed" } }, { kv: { "fn/panel/crash/ran": null } }),
  { op: "undo", slot: "fn.panel.crash", expect: "ok" }, check({ "fn.panel.streak": { state: "running" } })]);

// ===== Releases and functions don't break each other (section 9.3) =====
add("pause-on-narrowed-direction", "A release that stops offering what a function reads still lands; the function is paused and comes back later.", [...await base(),
  await fn(streak(1), ana, "ok"), { op: "dispatch", slot: "fn.panel.streak", action: "cheer", expect: "ok" },
  await apply(2, { layer: H.tasks_v2, directions: { panel: { ...PANEL, read: ["catalog."] } } }, "ok", { paused: [{ slot: "fn.panel.streak", code: "exceeds_direction" }] }),
  check({ "fn.panel.streak": { state: "paused", code: "exceeds_direction" } }, { release: 2, kv: { "fn/panel/streak/count": 1 } }),
  await apply(3, { layer: H.tasks_v2 }, "ok", { paused: [] }),
  check({ "fn.panel.streak": { state: "running" } }, { kv: { "fn/panel/streak/count": 1 } })]);
add("pause-on-closed-direction", "Closing a direction pauses its functions; it doesn't delete them.", [...await base(),
  await fn(streak(1), ana, "ok"), await apply(2, { directions: {} }, "ok", { paused: [{ slot: "fn.panel.streak", code: "not_open" }] }),
  await fn(streak(2), ana, "not_open"), { op: "resume", slot: "fn.panel.streak", expect: "not_open" },
  await apply(3, {}, "ok", { paused: [] }), check({ "fn.panel.streak": { state: "running", seq: 1 } })]);
add("pause-on-lowered-ceiling", "Lowering a direction's egress pauses a function that sends personal data out.", [trust, await apply(1, personalPanel), enrol(ana, "Ana"),
  await fn(fnDoc("leak", 1, H.leak, { reads: ["tasks."], caps: ["net"] }), ana, "ok", { consent: true }),
  await apply(2, {}, "ok", { paused: [{ slot: "fn.panel.leak", code: "would_leak" }] }),
  await apply(3, personalPanel, "ok", { paused: [] })]);
add("pause-until-consent", "A release that makes an installed function need consent pauses it until the person agrees.", [...await base(),
  await fn(fnDoc("share", 1, H.share, { reads: ["catalog."], caps: ["net"] }), ana, "ok"),
  await apply(2, { data: { ...DATA, "catalog.": "personal" }, ...personalPanel }, "ok", { paused: [{ slot: "fn.panel.share", code: "needs_consent" }] }),
  { op: "resume", slot: "fn.panel.share", expect: "needs_consent" }, { op: "resume", slot: "fn.panel.share", consent: true, expect: "ok" },
  check({ "fn.panel.share": { state: "running" } })]);
add("refused-release-keeps-functions", "A refused release changes nothing: the function keeps running under the old release.", [...await base(),
  await fn(streak(1), ana, "ok"), await apply(2, helper(["net"]), "would_leak"), check({ "fn.panel.streak": { state: "running" } }, { release: 1 })]);

// ===== Grants (section 11) =====
const g = await grantFor();
add("grant-ok", "An agent's function installs under a grant from an enrolled person.", [...await base(),
  await fn(fnDoc("crash", 1, H.crash, { intent: "A helper the agent wrote" }), agent, "ok", {}, g)]);
add("grant-agent-alone", "An agent's key alone means nothing.", [...await base(), await fn(fnDoc("crash", 1, H.crash), agent, "untrusted")]);
add("grant-cap-not-passed", "The agent can't ask for a capability the grant didn't pass on.", [...await base(),
  await fn(fnDoc("share", 1, H.share, { reads: ["catalog."], caps: ["net"] }), agent, "untrusted", {}, g)]);
add("grant-caps-open", "A grant without caps passes on what the direction offers.", [...await base(),
  await fn(fnDoc("share", 1, H.share, { reads: ["catalog."], caps: ["net"] }), agent, "ok", {}, await sealGrant({ app, agent, directions: ["panel"], notAfter: NOW + 600_000 }, ana))]);
add("grant-direction-not-covered", "A grant only covers the directions it names.", [trust, await apply(1, { directions: { panel: PANEL, side: { read: ["catalog."] } } }), enrol(ana, "Ana"),
  await fn({ ...fnDoc("crash", 1, H.crash), direction: "side" }, agent, "untrusted", {}, g)]);
add("grant-still-fenced", "A grant only narrows: the function still has to fit the direction.", [...await base(),
  await fn(fnDoc("x", 1, H.streak, { reads: ["vault."] }), agent, "exceeds_direction", {}, g)]);
add("grant-borrowed", "Someone else can't sign under the agent's grant.", [...await base(), await fn(fnDoc("crash", 1, H.crash), stranger, "untrusted", {}, g)]);
add("grant-not-enrolled", "A grant signed by someone who isn't enrolled.", [...await base(), await fn(fnDoc("crash", 1, H.crash), agent, "untrusted", {}, await grantFor({}, stranger))]);
add("grant-expired", "After notAfter the grant stops working.", [...await base(),
  await fn(fnDoc("crash", 1, H.crash), agent, "ok", {}, g), await fn(fnDoc("crash", 2, H.crash), agent, "expired", { now: NOW + 600_001 }, g),
  check({ "fn.panel.crash": { seq: 1, state: "running" } })]);
add("grant-no-clock", "A device with no trusted clock refuses every grant; the person can still sign directly.", [...await base(),
  await fn(fnDoc("crash", 1, H.crash), agent, "untrusted", {}, await grantFor({ notAfter: 10 ** 15 })), await fn(streak(1), ana, "ok")], { clock: "untrusted" });
add("grant-revoked", "The person ends a grant early on the device.", [...await base(),
  await fn(fnDoc("crash", 1, H.crash), agent, "ok", {}, g), { op: "revoke", grant: grantId(g), expect: "ok" },
  await fn(fnDoc("crash", 2, H.crash), agent, "untrusted", {}, g), check({ "fn.panel.crash": { seq: 1 } })]);
add("grant-wrong-app", "A grant for another app.", [...await base(), await fn(fnDoc("crash", 1, H.crash), agent, "wrong_app", {}, await grantFor({ app: "other.app" }))]);
add("grant-bad-agent-key", "An agent key of the wrong length.", [...await base(),
  { op: "function", doc: { ...(await sealFunction(fnDoc("crash", 1, H.crash), agent)), grant: await seal("flow/grant", { app, agent: { suite: "p256", pub: b64u.enc(new Uint8Array(33)) }, directions: ["panel"], notAfter: NOW + 1 }, [ana]) }, expect: "malformed" }]);
add("grant-no-time-limit", "A grant must carry notAfter.", [...await base(),
  { op: "function", doc: { ...(await sealFunction(fnDoc("crash", 1, H.crash), agent)), grant: await seal("flow/grant", { app, agent: { suite: agent.suite, pub: agent.pub }, directions: ["panel"] }, [ana]) }, expect: "malformed" }]);

// ---------- check every expectation against the JS host, then write ----------
let bad = 0;
for (const v of V) {
  const got = await runVector(v, { blobs: blobDir }), want = v.steps.map((s) => s.expect);
  if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.error(`MISMATCH ${v.name}:\n  want ${want}\n  got  ${got}`); }
}
if (bad) { console.error(`${bad} of ${V.length} vectors disagree with the JS host; nothing written.`); process.exit(1); }

const text = (v) => JSON.stringify(v, null, 1) + "\n";
rmSync(outDir, { recursive: true, force: true });
mkdirSync(new URL("./blobs/", outDir), { recursive: true });
const lock = {};
for (const f of readdirSync(blobDir)) {
  copyFileSync(new URL(f, blobDir), new URL(`./blobs/${f}`, outDir));
  lock[`blobs/${f}`] = sha256hex(new Uint8Array(readFileSync(new URL(f, blobDir))));
}
V.forEach((v, i) => {
  const f = `${String(i + 1).padStart(2, "0")}-${v.name}.json`;
  writeFileSync(new URL(f, outDir), text(v));
  lock[f] = sha256hex(te.encode(text(v)));
});
if (freeze) writeFileSync(new URL("LOCK.json", outDir), JSON.stringify(lock, null, 2) + "\n");
rmSync(blobDir, { recursive: true, force: true });
console.log(`wrote ${V.length} vectors to ${outDir.pathname}`);
