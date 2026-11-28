// Revision B2, part 1: the device keeps everything across a restart, and the disk can't add authority.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, done } from "./lib.mjs";
import { FlowHost, memoryStorage, STATE_FILE } from "../src/index.js";
import { sealFunction, sealGrant } from "../src/author.js";
import { dirStorage } from "../src/storage-node.js";
import { te, td } from "../src/bytes.js";
import { app, H, fetchBlob, textOf, makeKeys, world } from "./b2/world.mjs";

const K = await makeKeys();
const W = world(K);
const keyring = await W.keyring(1);
let now = Date.UTC(2026, 10, 28);
let screen = "";
const net = [];
const mk = (storage, opts = {}) => FlowHost.create({ keyring, storage, now: () => now, onRender: (t) => { screen = t.map((s) => textOf(s.tree)).join(" | "); },
  capabilities: { net: async (a) => { net.push(a); }, haptic: async () => {} }, ...opts });
const noNet = async () => null; // no network: nothing can be fetched

// ---------- a day of use ----------
const disk = memoryStorage();
let host = await mk(disk);
check("R1 a device with empty storage starts fresh", host.restored?.fresh === true && host.version === 0);
await host.apply(await W.release(1), fetchBlob);
const anaKid = host.enrolPerson({ ...K.ana, name: "Ana" });
host.setBound("main", "draft", "Write spec"); await host.dispatch("main", "add");
host.setBound("main", "draft", "Ship demo"); await host.dispatch("main", "add");
await host.dispatch("main", "t:0");
let r = await host.installFunction(await sealFunction(W.fn("streak", 1, H.streak, { reads: ["tasks."], intent: "Show my streak" }), K.ana), fetchBlob);
await host.dispatch("fn.panel.streak", "cheer"); await host.dispatch("fn.panel.streak", "cheer");
r = await host.installFunction(await sealFunction(W.fn("streak", 2, H.streak_v2, { reads: ["tasks."] }), K.ana), fetchBlob);
await host.dispatch("fn.panel.streak", "cheer");
const grant = await sealGrant({ app, agent: K.agent, directions: ["panel"], notAfter: now + 600_000, caps: [] }, K.ana);
r = await host.installFunction(await sealFunction(W.fn("crash", 1, H.crash, { intent: "A helper the agent wrote" }), K.agent, grant), fetchBlob);
check("R2 setup: release, a person, her function updated to v2 (new data format), an agent's function", r.ok && host.kv.get("fn/panel/streak/points") === 30 && host.functions.size === 2);
host.setBound("main", "draft", "half-typed");
await host.flush();
const before = { screen, kv: JSON.stringify([...host.kv.entries()].sort()), ledger: host.ledger.length, inspect: JSON.stringify(host.inspect().functions) };
host.close();

// ---------- the restart: no network at all ----------
host = await mk(disk);
check("R3 after a restart the company's release runs again with no network: its code came from the device's own storage", host.version === 1 && host.running().main === H.tasks && /Tasks/.test(screen));
check("R4 the app's data is all back, including the half-typed draft", JSON.stringify([...host.kv.entries()].sort()) === before.kv && host.kv.get("draft") === "half-typed");
check("R5 Ana's function is back at version 2, on its v2 data, without being migrated again", host.running()["fn.panel.streak"] === H.streak_v2 && host.kv.get("fn/panel/streak/points") === 30 && /Points: 30/.test(screen));
check("R6 the people enrolled, the functions' owners, signers, grants and intents are back", host.people.get(anaKid)?.name === "Ana" && JSON.stringify(host.inspect().functions) === before.inspect);
check("R7 the device's record is back, plus one entry saying it restarted", host.ledger.length === before.ledger + 1 && host.ledger.at(-1).kind === "restart" && host.restored.functions === 2);
r = await host.apply(await W.release(2, { layer: H.tasks_v2 }), noNet);
check("R7b with no network, a release whose code the device doesn't have is refused and the stored one keeps running", !r.ok && r.code === "blob" && host.version === 1);
r = await host.undoFunction("fn.panel.streak");
check("R8 undo still works after the restart: v1 code from storage, and v1 data from the stored history", r.ok && host.running()["fn.panel.streak"] === H.streak && host.kv.get("fn/panel/streak/count") === 2 && host.kv.get("fn/panel/streak/points") === undefined, r.reason);
r = await host.installFunction(await sealFunction(W.fn("streak", 2, H.streak_v2, { reads: ["tasks."] }), K.ana), fetchBlob);
check("R9 replay protection survives the restart: the undone version can't be pushed back", !r.ok && r.code === "stale");
r = await host.apply(await W.release(1), fetchBlob);
check("R10 an old company release is still refused after the restart", !r.ok && r.code === "stale");
host.close();

// ---------- time passes; trust changes ----------
host = await mk(disk);
now += 3_600_000; // the agent's grant is long over
host.close();
host = await mk(disk);
check("R11 a function installed under a grant that has since expired still comes back (it was valid when the device accepted it)", host.functions.has("fn.panel.crash"));
r = await host.installFunction(await sealFunction(W.fn("crash", 2, H.crash), K.agent, grant), fetchBlob);
check("R12 but the expired grant can't be used for anything new", !r.ok && r.code === "expired");
// Rotate the company's release key, then restart: the old key must stay untrusted.
r = await host.updateKeyring(await W.keyring(2, [K.rel2]));
check("R13 setup: the keyring moves to 2 with a new release key", r.ok && host.keyring.keyring === 2);
r = await host.apply(await W.release(3, { signer: K.rel2 }), fetchBlob);
host.close();
host = await mk(disk);
check("R14 after a restart the device still holds keyring 2, not the keyring it shipped with", host.keyring.keyring === 2 && host.version === 3);
r = await host.apply(await W.release(4, { signer: K.rel }), fetchBlob);
check("R15 so a release signed by the retired key stays refused", !r.ok && r.code === "untrusted");
// A revoked grant stays revoked.
const g2 = await sealGrant({ app, agent: K.agent, directions: ["panel"], notAfter: now + 600_000, caps: [] }, K.ana);
await host.installFunction(await sealFunction(W.fn("helper", 1, H.crash), K.agent, g2), fetchBlob);
const gid = host.inspect().functions.find((f) => f.id === "helper").grant;
await host.revokeGrant(gid);
host.close();
host = await mk(disk);
r = await host.installFunction(await sealFunction(W.fn("helper", 2, H.crash), K.agent, g2), fetchBlob);
check("R16 a grant the person revoked stays revoked after a restart, while the function installed before the revoke stays", !r.ok && /revoked/.test(r.reason) && host.functions.has("fn.panel.helper"));
// A function paused because its direction closed stays paused, data kept, and comes back when it reopens.
r = await host.apply(await W.release(5, { signer: K.rel2, directions: {} }), fetchBlob);
host.close();
host = await mk(disk);
const st = host.inspect().functions.find((f) => f.id === "streak");
check("R17 a paused function is still paused after a restart, with its data kept", st?.state === "paused" && host.kv.get("fn/panel/streak/count") === 2 && !host.llp.slots.has("fn.panel.streak"));
r = await host.apply(await W.release(6, { signer: K.rel2 }), fetchBlob);
check("R18 and it runs again when the direction reopens", r.ok && host.inspect().functions.find((f) => f.id === "streak").state === "running");
// Consent given on the device survives.
host.kv.set("tasks.0.text", "Write spec");
r = await host.installFunction(await sealFunction(W.fn("sender", 1, H.leak, { reads: ["tasks."], caps: ["net"] }), K.ana), fetchBlob, { consent: true });
host.close();
host = await mk(disk);
check("R19 a function the person agreed may send personal data out is still agreed after a restart (not asked again, not paused)", r.ok && host.inspect().functions.find((f) => f.id === "sender")?.state === "running");
// Forgetting a person is remembered.
await host.forgetPerson(anaKid);
await host.flush();
host.close();
host = await mk(disk);
check("R20 a person forgotten on the device stays forgotten, with their functions and data gone", !host.people.has(anaKid) && host.functions.size === 0 && ![...host.kv.keys()].some((k) => k.startsWith("fn/panel/streak/")));
check("R21 layers nothing refers to any more are dropped from storage", ![...disk.files.keys()].some((n) => n.endsWith(H.streak_v2)) && [...disk.files.keys()].some((n) => n.endsWith(H.tasks)));
host.close();

// ---------- the disk can't add authority ----------
async function tampered(edit) {
  const d = memoryStorage();
  let h = await mk(d);
  await h.apply(await W.release(1), fetchBlob);
  h.enrolPerson({ ...K.ana, name: "Ana" });
  await h.installFunction(await sealFunction(W.fn("streak", 1, H.streak, { reads: ["tasks."] }), K.ana), fetchBlob);
  h.close();
  const s = JSON.parse(td.decode(await d.read(STATE_FILE)));
  edit(s, d);
  await d.write(STATE_FILE, te.encode(JSON.stringify(s)));
  try { h = await mk(d); h.close(); return { ok: true, host: h }; } catch (e) { return { ok: false, code: e.code, reason: e.message }; }
}
const b64j = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const unb64j = (s) => JSON.parse(Buffer.from(s, "base64url").toString());
r = await tampered((s) => { const env = s.functions[0].history[0].env; const p = unb64j(env.payload); p.reads = ["tasks.", "catalog."]; env.payload = b64j(p); });
check("R22 a function edited on disk (its reach widened) stops the host from starting, instead of running", !r.ok && r.code === "storage", r.reason);
r = await tampered((s) => { s.people.push({ kid: K.stranger.kid, suite: "p256", pub: K.stranger.pub, name: "Mallory" }); s.functions[0].history[0].env = s.functions[0].history[0].env; });
check("R23 a person added on disk doesn't change who answers for what is already installed (limit: whoever can write the disk can enrol, like someone holding the device)", r.ok && r.host.people.size === 2 && r.host.inspect().functions[0].person.name === "Ana");
r = await tampered((s) => { const env = s.release.env; const p = unb64j(env.payload); p.manifest.layers.main = H.tasks_v2; env.payload = b64j(p); });
check("R24 a release edited on disk stops the host from starting", !r.ok && r.code === "storage", r.reason);
r = await tampered((s) => { s.keyrings.push({ flow: 1, type: "flow/keyring", payload: "e30", sigs: [] }); });
check("R25 trust added on disk (an unsigned keyring) stops the host from starting", !r.ok && r.code === "storage");
r = await tampered((s, d) => { d.files.set(`blobs/${H.tasks}`, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); });
check("R26 layer code swapped on disk fails its hash check, and the host doesn't start on it", !r.ok && r.code === "storage", r.reason);
const garbage = memoryStorage(); await garbage.write(STATE_FILE, te.encode("{\"format\":\"flow/device-state\",\"v\":1,"));
r = await mk(garbage).then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code }));
check("R27 an unreadable state file is reported, not silently replaced by an empty device", !r.ok && r.code === "storage");

// ---------- the same on a real file system ----------
const dir = mkdtempSync(join(tmpdir(), "flow-b2-"));
host = await mk(dirStorage(dir));
await host.apply(await W.release(1), fetchBlob);
host.setBound("main", "draft", "on disk"); await host.dispatch("main", "add");
host.close();
host = await mk(dirStorage(dir));
check("R28 a directory on disk works the same way (atomic replace of one state file, one file per layer)", host.version === 1 && host.kv.get("tasks.0.text") === "on disk");
host.close();
rmSync(dir, { recursive: true, force: true });

// ---------- typing is saved without waiting for an action ----------
const d2 = memoryStorage();
host = await mk(d2, { saveDelayMs: 5 });
await host.apply(await W.release(1), fetchBlob);
host.setBound("main", "draft", "typed, no button pressed");
await new Promise((s) => setTimeout(s, 60));
host.close();
host = await mk(d2);
check("R29 text typed but never submitted is saved within a few milliseconds", host.kv.get("draft") === "typed, no button pressed");
host.close();

done("restart");
