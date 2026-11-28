// npm run bar: the seven things an ordinary app can't do, checked against THIS app.
// It runs in a scratch copy of the project, so your files, keys and history are never touched.
//   1 Changed while in use, nothing lost        5 A function can only touch what it declared
//   2 Each person's copy differs, still yours   6 It works with no network
//   3 The device has the last word              7 One function, many surfaces
//   4 Every change has a named signer and a working undo
import { cpSync, mkdtempSync, symlinkSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { FlowHost } from "flow-architecture/src/host.js";
import { generateKey } from "flow-architecture/src/suites.js";
import { sealRelease, sealFunction, sealGrant } from "flow-architecture/src/author.js";
import { writeBundle } from "flow-architecture/src/bundle.js";
import { asText } from "flow-architecture/src/present/text.js";
import { asSpeech } from "flow-architecture/src/present/speech.js";
import { ROOT } from "./lib.mjs";

// ---------- a scratch copy of the project ----------
const TMP = mkdtempSync(join(tmpdir(), "flow-bar-"));
cpSync(ROOT, TMP, { recursive: true, filter: (src) => !/[\\/](node_modules|build|\.git)$/.test(src) });
symlinkSync(join(ROOT, "node_modules"), join(TMP, "node_modules"), "junction");
const L = await import(pathToFileURL(join(TMP, "scripts", "lib.mjs")).href);
const { startDev } = await import(pathToFileURL(join(TMP, "scripts", "dev.mjs")).href);
const cfg = await L.config();
if (!L.latest()) await L.build({ note: "bar: first build" });

const results = [];
const line = (n, title, checks, detail) => {
  const ok = checks.every((c) => c.ok);
  results.push({ line: n, title, ok, checks, detail });
  console.log(`\n${n}. ${title}   ${ok ? "PASS" : "FAIL"}`);
  for (const c of checks) console.log(`   ${c.ok ? "yes" : "no "}  ${c.name}`);
  if (detail) console.log(`   ${detail}`);
};
const textOf = (n) => !n ? "" : n.k === "text" ? n.t : (n.c || []).map(textOf).join(" ");
const data = Object.entries(JSON.parse(readFileSync(join(TMP, "data", "today.json"), "utf8"))).filter(([k]) => k !== "_");
const fetchBlob = async (h) => L.blob(h);
const fnOf = Object.fromEntries((await L.functions()).map((f) => [f.id, f]));
const keyring = L.keyring();
const editSource = (rel, fn) => { const p = join(TMP, rel); writeFileSync(p, fn(readFileSync(p, "utf8"))); };
const marker = (n) => `\nexport function flow_bar_${n}(): i32 { return ${n}; }\n`;

// A device: a host with the backend's data in place, the latest release, and one enrolled person.
async function device(opts = {}) {
  let tree = [];
  const shared = [];
  const host = await FlowHost.create({ keyring, onRender: (t) => { tree = t; }, capabilities: { haptic: async () => "ok", share: async (a) => { shared.push(a); return "ok"; } }, ...opts });
  for (const [k, v] of data) host.kv.set(k, v);
  const first = await host.apply(L.latest().envelope, fetchBlob);
  if (!first.ok) throw new Error(`the latest release doesn't install: ${first.code} ${first.reason}`);
  const person = await generateKey("p256");
  host.enrolPerson({ ...person, name: "Ana" });
  return { host, person, shared, screen: () => tree.filter((s) => s.tree).map((s) => textOf(s.tree)).join(" | "), tree: () => tree };
}
const fnDoc = (f, seq, more = {}) => ({ app: cfg.app, direction: f.direction, id: f.id, seq, layer: f.layer, reads: f.reads, caps: f.caps, intent: f.intent, ...more });
const slot = (f) => `fn.${f.direction}.${f.id}`;
const own = (f) => `fn/${f.direction}/${f.id}/`;
const signedDoc = (rec) => JSON.parse(Buffer.from(rec.envelope.payload, "base64url").toString("utf8"));

try {
  // ---------- 1. Changed while in use, nothing lost (real Chromium, real dev server, real save) ----------
  let chromium = null;
  try { ({ chromium } = createRequire(join(ROOT, "package.json"))("playwright")); } catch { try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch {} }
  if (!chromium) line(1, "Changed while in use, nothing lost", [{ name: "Playwright is installed, so this can be checked in a real browser", ok: false }], "Install it with: npm i -D playwright && npx playwright install chromium");
  else {
    const dev = await startDev({ port: 0, quiet: true });
    const browser = await chromium.launch();
    try {
      const p = await browser.newPage();
      const errors = []; p.on("pageerror", (e) => errors.push(e.message));
      await p.goto(dev.url);
      await p.waitForFunction(() => window.__ready, null, { timeout: 60000 });
      const field = 'input[data-bind="note"]';
      await p.click(field);
      await p.evaluate((s) => { window.__field = document.querySelector(s); window.__noReload = true; }, field);
      const runs = [];
      for (let i = 1; i <= 3; i++) {
        const before = await p.evaluate(() => window.flowDevice.host.version);
        await p.keyboard.type(`Run ${i} `);
        const t0 = Date.now();
        editSource("core/app.ts", (s) => s + marker(i));
        await p.keyboard.type("felt smooth", { delay: 40 });
        await p.waitForFunction((v) => window.flowDevice.host.version > v, before, { timeout: 30000 });
        const ms = Date.now() - t0;
        await p.keyboard.type(". ");
        runs.push({ ms, ...(await p.evaluate((s) => ({ version: window.flowDevice.host.version, value: document.querySelector(s).value, same: window.__field === document.querySelector(s), focused: document.activeElement === window.__field, noReload: window.__noReload === true }), field)) });
      }
      const last = runs.at(-1), want = "Run 1 felt smooth. Run 2 felt smooth. Run 3 felt smooth. ";
      await p.keyboard.type("Done");
      line(1, "Changed while in use, nothing lost", [
        { name: "saving core/app.ts shipped a signed release that reached the open page, three times", ok: runs.every((r, i) => i === 0 || r.version > runs[i - 1].version) && runs.length === 3 },
        { name: "the page never reloaded", ok: last.noReload },
        { name: "every letter typed before, during and after each swap is there", ok: last.value === want },
        { name: "focus stayed in the very same field", ok: runs.every((r) => r.same && r.focused) },
        { name: "no script errors on the page", ok: errors.length === 0 },
      ], `Save to live in ${runs.map((r) => r.ms).join(", ")} ms (compile + sign + verify + swap). The field reads "${last.value.trim()}".`);
    } finally { await browser.close(); dev.close(); }
  }

  // ---------- 2. Each person's copy is different, and it stays the company's app ----------
  {
    const a = await device(), b = await device();
    const pace = fnOf.pace;
    const unsigned = await a.host.installFunction(await sealFunction(fnDoc(pace, 1), await generateKey("p256")), fetchBlob);
    const mine = await a.host.installFunction(await sealFunction(fnDoc(pace, 1), a.person), fetchBlob);
    a.host.setBound(slot(pace), own(pace) + "goal", "45:00"); await a.host.dispatch(slot(pace), "set");
    const differ = /4:30 \/km/.test(a.screen()) && !/race pace/i.test(b.screen());
    const onB = await b.host.installFunction(await sealFunction(fnDoc(pace, 1), a.person), fetchBlob);
    const wrongSpot = await a.host.installFunction(await sealFunction({ ...fnDoc(pace, 2), direction: "checkout" }, a.person), fetchBlob);
    // The company ships a new release while Ana's function runs.
    editSource("core/app.ts", (s) => s + marker(10));
    const shipped = (await L.build({ note: "bar: company update" })).shipped;
    const upd = await a.host.apply(shipped.envelope, fetchBlob);
    const carriedOn = upd.ok && /4:30 \/km/.test(a.screen());
    // The company closes the spot, then opens it again.
    const doc = signedDoc(shipped);
    const closed = await a.host.apply(await sealRelease({ ...doc, manifest: { ...doc.manifest, version: doc.manifest.version + 1 }, directions: {} }, [L.ownerKey("release-p256")]), fetchBlob);
    const paused = closed.ok && closed.paused[0]?.code === "not_open" && !/race pace/i.test(a.screen()) && a.host.kv.get(own(pace) + "secs") === 2700;
    const reopened = await a.host.apply(await sealRelease({ ...doc, manifest: { ...doc.manifest, version: doc.manifest.version + 2 } }, [L.ownerKey("release-p256")]), fetchBlob);
    const back = reopened.ok && /4:30 \/km/.test(a.screen());
    a.host.close(); b.host.close();
    line(2, "Each person's copy is different, and it stays the company's app", [
      { name: `the release opens ${Object.keys(cfg.directions).join(", ")} for people's functions, and a function for any other spot is refused`, ok: !wrongSpot.ok && wrongSpot.code === "not_open" },
      { name: "Ana's own function installs, signed by her key, with no owner signature", ok: !unsigned.ok && unsigned.code === "untrusted" && mine.ok },
      { name: "two people on the same release see different apps", ok: differ },
      { name: "Ana's function means nothing on Ben's device", ok: !onB.ok && onB.code === "untrusted" },
      { name: "a company release lands and Ana's function carries on with its data", ok: carriedOn },
      { name: "the company can close the spot (function paused, data kept) and reopen it (function back)", ok: paused && back },
    ]);
  }

  // ---------- 3. The device has the last word ----------
  {
    const d = await device();
    const top = L.latest(), doc = signedDoc(top), v = d.host.version;
    const stranger = await generateKey("p256");
    const next = (layers = doc.manifest.layers) => ({ ...doc, manifest: { ...doc.manifest, version: v + 1, layers } });
    const forged = await d.host.apply(await sealRelease(next(), [stranger]), fetchBlob);
    const other = fnOf.leak.layer;
    const swapped = await d.host.apply(await sealRelease(next({ main: fnOf.next.layer }), [L.ownerKey("release-p256")]), async () => L.blob(other));
    const env = await sealRelease(next(), [L.ownerKey("release-p256")]);
    const tampered = await d.host.apply({ ...env, payload: Buffer.from(Buffer.from(env.payload, "base64url").toString("utf8").replace('"version":' + (v + 1), '"version":' + (v + 2))).toString("base64url") }, fetchBlob);
    const replay = await d.host.apply(L.releases()[0].envelope, fetchBlob);
    const still = d.host.version === v && /plan|blocks/i.test(d.screen());
    d.host.close();
    line(3, "The device has the last word", [
      { name: "a release signed by a key the device doesn't trust is refused", ok: !forged.ok && forged.code === "untrusted" },
      { name: "a genuine release served with the wrong code bytes is refused", ok: !swapped.ok },
      { name: "a genuine release edited after signing is refused", ok: !tampered.ok },
      { name: "an old genuine release replayed later is refused", ok: !replay.ok && replay.code === "stale" },
      { name: "the app kept running the last good release throughout", ok: still },
    ], `Refusals: ${[forged.code, swapped.code, tampered.code, replay.code].join(", ")}.`);
  }

  // ---------- 4. Every change has a named, accountable signer and a working undo ----------
  {
    let now = Date.now();
    const d = await device({ now: () => now });
    const pace = fnOf.pace, nx = fnOf.next;
    // The company rolls back: release N+1 runs an older release's code, data kept.
    const first = L.releases()[0], before = d.host.running().main;
    d.host.setBound("main", "note", "Felt strong"); await d.host.dispatch("main", "send");
    const rb = await L.rollback(first.version);
    const rolled = await d.host.apply(rb.envelope, fetchBlob);
    const ownerUndo = rolled.ok && d.host.running().main === first.layers.main && before !== first.layers.main && /Sent: Felt strong/.test(d.screen());
    // Ana updates her function, changes her data, then undoes the update.
    await d.host.installFunction(await sealFunction(fnDoc(pace, 1), d.person), fetchBlob);
    d.host.setBound(slot(pace), own(pace) + "goal", "50:00"); await d.host.dispatch(slot(pace), "set");
    editSource(pace.file, (s) => s + marker(20));
    const v2 = L.compile(pace.file);
    await d.host.installFunction(await sealFunction({ ...fnDoc(pace, 2), layer: v2.hash }, d.person), fetchBlob);
    d.host.setBound(slot(pace), own(pace) + "goal", "40:00"); await d.host.dispatch(slot(pace), "set");
    const changed = d.host.running()[slot(pace)] === v2.hash && d.host.kv.get(own(pace) + "secs") === 2400;
    const undo = await d.host.undoFunction(slot(pace));
    const personUndo = changed && undo.ok && d.host.running()[slot(pace)] === pace.layer && d.host.kv.get(own(pace) + "secs") === 3000 && /5:00 \/km/.test(d.screen());
    // An AI agent works for Ana under a ten-minute grant.
    const agent = await generateKey("p256");
    const alone = await d.host.installFunction(await sealFunction(fnDoc(nx, 1), agent), fetchBlob);
    const grant = await sealGrant({ app: cfg.app, agent, directions: [nx.direction], notAfter: now + 600_000 }, d.person);
    const viaGrant = await d.host.installFunction(await sealFunction(fnDoc(nx, 1), agent, grant), fetchBlob);
    const entry = d.host.ledger.at(-1);
    now += 601_000;
    const late = await d.host.installFunction(await sealFunction(fnDoc(nx, 2), agent, grant), fetchBlob);
    const releasesSigned = d.host.ledger.filter((e) => e.kind === "release").every((e) => e.signers[0] === L.ownerKey("release-p256").kid);
    d.host.close();
    line(4, "Every change has a named, accountable signer and a working undo", [
      { name: "every release on the device is recorded with the owner key that signed it", ok: releasesSigned },
      { name: `the company rolls back (release ${rb.version} runs release ${first.version}'s code) with the person's data kept`, ok: ownerUndo },
      { name: "Ana undoes her own update on the device: the old code and her old data are back", ok: personUndo },
      { name: "an AI agent can't add anything on its own", ok: !alone.ok && alone.code === "untrusted" },
      { name: "under Ana's grant it can, and the device records Ana as the one who answers for it", ok: viaGrant.ok && entry.signers[0] === agent.kid && entry.person?.name === "Ana" },
      { name: "after ten minutes the grant is dead", ok: !late.ok && late.code === "expired" },
    ]);
  }

  // ---------- 5. A function can only touch what it declared ----------
  {
    const d = await device();
    const leak = await d.host.installFunction(await sealFunction(fnDoc(fnOf.leak, 1), d.person), fetchBlob);
    const snoop = await d.host.installFunction(await sealFunction({ ...fnDoc(fnOf.pace, 1), reads: ["note"] }, d.person), fetchBlob);
    const inv = fnOf.invite;
    const invite = await d.host.installFunction(await sealFunction(fnDoc(inv, 1), d.person), fetchBlob);
    await d.host.dispatch(slot(inv), "invite"); await new Promise((r) => setTimeout(r, 30));
    const onlyPublic = d.shared.length === 1 && d.shared[0].includes(String(data.find(([k]) => k === "club.name")?.[1])) && !d.shared.some((s) => /Threshold|Legs/.test(s));
    // A function declares it reads the plan, but it can't write it: the company's slot owns those keys.
    const pace = fnOf.pace;
    await d.host.installFunction(await sealFunction(fnDoc(pace, 1), d.person), fetchBlob);
    const wrote = d.host.setBound(slot(pace), "plan.title", "hijacked");
    d.host.close();
    line(5, "A function can only touch what it declared", [
      { name: "a function that would send personal training data off the device is refused before its code is fetched", ok: !leak.ok && leak.code === "would_leak" },
      { name: "a function that asks for data the spot doesn't offer is refused", ok: !snoop.ok && snoop.code === "exceeds_direction" },
      { name: "a function that shares only public data is allowed, and only that data left", ok: invite.ok && onlyPublic },
      { name: "a function can't write the company's data, even data it may read", ok: !wrote && d.host.kv.get("plan.title") !== "hijacked" },
    ], `Refusals: ${leak.code} (${leak.reason}); ${snoop.code}.`);
  }

  // ---------- 6. It works with no network ----------
  {
    const dir = join(TMP, "offline");
    const top = L.latest();
    writeBundle(join(dir, "bundle"), { release: top.envelope, blobs: Object.values(top.layers).map(L.blob) });
    const cli = join(ROOT, "node_modules", "flow-architecture", "bin", "flow.mjs");
    const probe = spawnSync("unshare", ["-rn", "node", "-e", "require('node:net').connect(443,'1.1.1.1').on('error',e=>{console.log(e.code);process.exit(0)}).on('connect',()=>{console.log('CONNECTED');process.exit(0)})"], { encoding: "utf8" });
    const isolated = probe.status === 0 && !probe.stdout.includes("CONNECTED");
    const run = (args) => spawnSync(isolated ? "unshare" : process.execPath, isolated ? ["-rn", process.execPath, cli, ...args] : [cli, ...args], { encoding: "utf8" });
    const ok = run(["install", join(dir, "bundle"), "--first", join(TMP, "keyring", "0001.json")]);
    const out = ok.stdout ? JSON.parse(ok.stdout) : {};
    writeFileSync(join(dir, "bundle", "blobs", top.layers.main), new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const bad = run(["install", join(dir, "bundle"), "--first", join(TMP, "keyring", "0001.json")]);
    const badOut = bad.stdout ? JSON.parse(bad.stdout) : {};
    line(6, "It works with no network", [
      { name: "the check runs with the network really gone (Linux network namespace)", ok: isolated },
      { name: `release ${top.version} installs from a folder of files and the app renders`, ok: ok.status === 0 && out.ok && out.version === top.version && out.screen.length > 0 },
      { name: "a tampered code file in the folder is refused the same way as online", ok: bad.status !== 0 && badOut.steps?.at(-1)?.code === "blob" },
    ], isolated ? "" : "This system can't remove the network from a process (unshare is Linux-only), so the install ran with the network present; it still read nothing but files.");
  }

  // ---------- 7. One function, many surfaces ----------
  {
    const d = await device();
    const t = d.tree().find((s) => s.slot === "main").tree;
    const term = asText(t), speech = asSpeech(t), tools = d.host.tools();
    const acted = await d.host.act("main", "send", { note: "Sent by an agent" });
    const outside = await d.host.act("main", "send", { "plan.title": "x" });
    const sent = d.host.kv.get("sent.0") === "Sent by an agent";
    d.host.close();
    line(7, "One function, many surfaces", [
      { name: "terminal text", ok: term.includes("== ") && /\[[ x]\]/.test(term) },
      { name: "read aloud", ok: speech.includes("Heading:") && speech.includes("Switch,") },
      { name: `an AI agent sees the same actions a person has (${tools.length}) and uses one`, ok: tools.length > 0 && acted.ok && sent },
      { name: "an agent can't write a field the action doesn't take", ok: !outside.ok },
    ], `Spoken: "${speech.slice(0, 90)}…"`);
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${cfg.name} on FLOW: ${passed} of 7 lines pass.`);
writeFileSync(join(ROOT, "bar-results.json"), JSON.stringify({ app: cfg.app, at: new Date().toISOString(), results }, null, 1) + "\n");
process.exitCode = passed === 7 ? 0 : 1;
