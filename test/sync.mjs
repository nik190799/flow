// Revision B2, part 2: change path C. A person's functions follow them to their other devices
// through a backend that relays and stores, but can't sign.
import { check, done } from "./lib.mjs";
import { FlowHost, memoryStorage, sealSet, publishSet, followPerson, relayBlobs } from "../src/index.js";
import { sealFunction, sealGrant } from "../src/author.js";
import { startRelay } from "../src/relay.js";
import { seal } from "../src/envelope.js";
import { b64u, te } from "../src/bytes.js";
import { app, L, H, fetchBlob, textOf, makeKeys, world } from "./b2/world.mjs";

const K = await makeKeys();
const W = world(K);
const keyring = await W.keyring(1);
const relay = await startRelay();
const screens = {};
const mk = (name, opts = {}) => FlowHost.create({ keyring, onRender: (t) => { screens[name] = t.map((s) => textOf(s.tree)).join(" | "); }, capabilities: { net: async () => {}, haptic: async () => {} }, ...opts });
const until = async (cond, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) return false; await new Promise((s) => setTimeout(s, 5)); } return Date.now() - t0; };
const slot = "fn.panel.streak";

// Ana's phone (where she asks for changes), Ana's laptop, and a shared device where only Ben is enrolled.
const phone = await mk("phone"), laptopDisk = memoryStorage();
let laptop = await mk("laptop", { storage: laptopDisk });
const shared = await mk("shared");
for (const h of [phone, laptop, shared]) await h.apply(await W.release(1), fetchBlob);
const anaKid = phone.enrolPerson({ ...K.ana, name: "Ana" });
laptop.enrolPerson({ ...K.ana, name: "Ana" });
shared.enrolPerson({ ...K.ben, name: "Ben" });
for (const h of [phone, laptop]) { h.setBound("main", "draft", "Write spec"); await h.dispatch("main", "add"); }

// The laptop follows Ana's set on the relay (long poll, no busy polling).
const seen = [];
let follow = followPerson(laptop, { relay: relay.url, person: anaKid, waitS: 5, onResult: (r) => seen.push(r) });
const followShared = [];
const fShared = followPerson(shared, { relay: relay.url, person: anaKid, waitS: 5, onResult: (r) => followShared.push(r), onError: () => {} });

// Ana's tool: install on the phone, then sign the list of "my devices" functions and send it to the relay.
let setSeq = 0;
const mine = async (...envs) => publishSet(relay.url, await sealSet({ app, seq: ++setSeq, functions: envs }, K.ana), [L.streak, L.streak_v2, L.crash, L.leak]);
const v1 = await sealFunction(W.fn("streak", 1, H.streak, { reads: ["tasks."], intent: "Show my streak" }), K.ana);
let r = await phone.installFunction(v1, fetchBlob);
let t0 = Date.now();
await mine(v1);
let ms = await until(() => laptop.functions.has(slot));
check("S1 Ana's function, installed on her phone, appears on her laptop through the relay with no restart", ms !== false && laptop.running()[slot] === H.streak && /My streak/.test(screens.laptop), `${Date.now() - t0} ms from publish to running`);
const li = laptop.inspect().functions[0];
check("S2 on the laptop it is marked as one of Ana's 'my devices' functions, signed and answered for by Ana", li.scope === "my devices" && li.person.name === "Ana" && li.signer === K.ana.kid && laptop.ledger.some((e) => e.kind === "set" && e.person.name === "Ana"));
check("S3 the company's app on the laptop wasn't restarted or changed", laptop.version === 1 && laptop.running().main === H.tasks);
await until(() => followShared.length > 0 || shared.refusals.length > 0, 1500);
check("S4 a device where Ana isn't enrolled refuses her set: the relay can't put her functions on other people's devices", !shared.functions.size && shared.refusals.some((x) => x.code === "untrusted"));

// Each device keeps its own data for the function; the laptop's counter is its own.
await laptop.dispatch(slot, "cheer"); await laptop.dispatch(slot, "cheer");
await phone.dispatch(slot, "cheer");
const v2 = await sealFunction(W.fn("streak", 2, H.streak_v2, { reads: ["tasks."], intent: "Points instead of cheers" }), K.ana);
await phone.installFunction(v2, fetchBlob);
await mine(v2);
ms = await until(() => laptop.functions.get(slot)?.fn.seq === 2);
check("S5 Ana updates it on her phone; the laptop runs the update and moves its own data to the new format", ms !== false && laptop.kv.get("fn/panel/streak/points") === 20 && laptop.kv.get("fn/panel/streak/count") === -1, `${ms} ms`);

// Undo for all her devices: her tool signs the older code again under a newer seq.
const back = await sealFunction(W.fn("streak", 3, H.streak, { reads: ["tasks."], intent: "Back to cheers" }), K.ana);
await phone.undoFunction(slot);
await mine(back);
ms = await until(() => laptop.sets.get(anaKid)?.seq === 3 && laptop.ledger.at(-1)?.kind === "undo");
check("S6 Ana undoes it for all her devices: the laptop goes back to the old code AND its own old data, across the format change", ms !== false && laptop.kv.get("fn/panel/streak/count") === 2 && laptop.kv.get("fn/panel/streak/points") === undefined && laptop.ledger.some((e) => e.kind === "undo" && e.fromSet), `${ms} ms`);
r = await laptop.installFunction(v2, fetchBlob);
check("S7 the undone version can't be pushed back to the laptop afterwards", !r.ok && r.code === "stale");

// A function that is only for the laptop (path D) is left alone by her sets.
const local = await sealFunction(W.fn("only-here", 1, H.crash, { intent: "Just on this laptop" }), K.ana);
r = await laptop.installFunction(local, fetchBlob);
await mine(back);
await until(() => seen.length >= 4);
check("S8 a function Ana put on the laptop alone stays when a set without it arrives", laptop.functions.has("fn.panel.only-here") && laptop.inspect().functions.find((f) => f.id === "only-here").scope === "this device");

// An agent's function, under Ana's grant, follows her too.
const grant = await sealGrant({ app, agent: K.agent, directions: ["panel"], notAfter: Date.now() + 600_000, caps: [] }, K.ana);
const helper = await sealFunction(W.fn("helper", 1, H.crash, { intent: "The agent's helper" }), K.agent, grant);
await mine(back, helper);
ms = await until(() => laptop.functions.has("fn.panel.helper"));
check("S9 a function Ana's AI agent signed under her grant follows her too, with Ana recorded as accountable", ms !== false && laptop.inspect().functions.find((f) => f.id === "helper").person.name === "Ana");

// Consent is asked on each device.
const sender = await sealFunction(W.fn("sender", 1, H.leak, { reads: ["tasks."], caps: ["net"] }), K.ana);
const res = [];
follow.stop(); follow = followPerson(laptop, { relay: relay.url, person: anaKid, waitS: 5, onResult: (x) => res.push(x) });
await mine(back, helper, sender);
await until(() => res.some((x) => x.results.some((y) => y.slot === "fn.panel.sender")));
const wait = res.flatMap((x) => x.results).find((y) => y.slot === "fn.panel.sender");
check("S10 a function that would send Ana's personal data out doesn't start on the laptop until Ana agrees there", wait && !wait.ok && wait.code === "needs_consent" && wait.waiting && !laptop.functions.has("fn.panel.sender"));
r = await laptop.resync(anaKid, relayBlobs(relay.url), { consent: ["fn.panel.sender"] });
check("S11 once she agrees on the laptop, it installs from the set she already sent", r.ok && laptop.functions.get("fn.panel.sender")?.consented === true);

// Remove from all devices.
await mine(back, helper);
ms = await until(() => !laptop.functions.has("fn.panel.sender"));
check("S12 Ana takes a function off all her devices: the laptop removes it and what it stored", ms !== false && !laptop.functions.has("fn.panel.sender"));

// ---------- the relay turns hostile ----------
follow.stop(); fShared.stop();
const latest = laptop.sets.get(anaKid).env;
const p = JSON.parse(Buffer.from(latest.payload, "base64url").toString());
p.functions[0] = await sealFunction(W.fn("streak", 9, H.leak, { reads: ["tasks."], caps: ["net"] }), K.stranger);
r = await laptop.syncSet({ ...latest, payload: b64u.enc(te.encode(JSON.stringify({ ...p, seq: 99 }))) }, fetchBlob);
check("S13 a relay that edits a set (swaps in its own function, raises the number) is refused: the set's signature no longer holds", !r.ok && r.code === "untrusted");
r = await laptop.syncSet(await sealSet({ app, seq: 100, functions: [] }, K.stranger), fetchBlob);
check("S14 a set the relay signs itself, or anyone else signs, is refused", !r.ok && r.code === "untrusted");
const old = await sealSet({ app, seq: 1, functions: [v1] }, K.ana);
r = await laptop.syncSet(old, fetchBlob);
check("S15 a relay that replays an older set of Ana's can't roll the laptop back", !r.ok && r.code === "stale");
const smuggle = await sealSet({ app, seq: setSeq + 1, functions: [back, helper, await sealFunction(W.fn("ben-fn", 1, H.crash), K.ben)] }, K.ana);
laptop.enrolPerson({ ...K.ben, name: "Ben" });
r = await laptop.syncSet(smuggle, fetchBlob);
check("S16 a set can only carry its own person's functions, even when the other person is enrolled here", r.ok && !laptop.functions.has("fn.panel.ben-fn") && r.results.some((x) => x.slot === "fn.panel.ben-fn" && x.code === "untrusted"));
const v4 = await sealFunction(W.fn("streak", 4, H.tasks_v2, { reads: ["tasks."] }), K.ana); // code the laptop has never fetched
const before = laptop.running()[slot];
r = await laptop.syncSet(await sealSet({ app, seq: setSeq + 2, functions: [v4, helper] }, K.ana), async () => L.leak);
check("S17 a relay that serves the wrong code for a layer changes nothing: the hash check fails and the old version keeps running", r.ok && r.results.find((x) => x.slot === slot)?.code === "blob" && laptop.running()[slot] === before);
setSeq += 2;

// ---------- a device on an older release ----------
const tablet = await mk("tablet");
await tablet.apply(await W.release(1, { directions: {} }), fetchBlob);
tablet.enrolPerson({ ...K.ana, name: "Ana" });
r = await tablet.syncSet(laptop.sets.get(anaKid).env, relayBlobs(relay.url));
check("S18 on a device whose release doesn't open the direction yet, her functions wait instead of failing", r.ok && r.results.every((x) => !x.ok && x.waiting) && !tablet.functions.size);
r = await tablet.apply(await W.release(2), fetchBlob);
check("S19 when that device gets a release that opens the direction, they come in by themselves", r.ok && tablet.functions.has("fn.panel.helper"));

// ---------- restart ----------
laptop.close();
laptop = await mk("laptop", { storage: laptopDisk });
check("S20 after a restart the laptop still holds Ana's latest set and knows which functions are 'my devices'", laptop.sets.get(anaKid)?.seq === setSeq && laptop.inspect().functions.find((f) => f.id === "helper")?.scope === "my devices");
r = await laptop.syncSet(old, fetchBlob);
check("S21 and an old set is still refused after the restart", !r.ok && r.code === "stale");

for (const h of [phone, laptop, shared, tablet]) h.close();
await relay.close();
done("sync");
