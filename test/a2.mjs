// Step A2: element identity, lists and sliders, the busy flag, the installer's hold, and the
// "what is this?" and "my changes" surfaces, on the reference host.
import { readFileSync } from "node:fs";
import { check, done } from "./lib.mjs";
import { FlowHost, memoryStorage, meaning, items, asText, asSpeech, asTools, sealSet } from "../src/index.js";
import { sealFunction, sealGrant, sealRelease } from "../src/author.js";
import { sha256hex } from "../src/bytes.js";
import { app, H, L, blobs, fetchBlob, textOf, makeKeys, world, KEYS, DATA, CAPS, PANEL } from "./b2/world.mjs";

for (const n of ["board", "board_v2"]) { L[n] = new Uint8Array(readFileSync(new URL(`../layers/${n}.wasm`, import.meta.url))); H[n] = sha256hex(L[n]); blobs.set(H[n], L[n]); }
const K = await makeKeys();
const W = world(K);
const keyring = await W.keyring(1);
const t = (s) => ({ k: "text", t: s });

// ---------- elements ----------
const tree = { k: "col", a: {}, c: [
  { k: "slider", a: { key: "lv", label: "Level", bind: "level", min: "0", max: "10", step: "2" }, c: [] },
  { k: "list", a: { label: "Rows" }, c: [{ k: "row", a: { key: "a" }, c: [{ k: "label", a: {}, c: [t("Alpha")] }] }, { k: "row", a: { key: "b" }, c: [{ k: "label", a: {}, c: [t("Beta")] }] }] },
] };
check("A1 a slider's meaning: its label, the state key it is bound to, and its range", JSON.stringify(meaning(tree.c[0])) === '{"role":"slider","name":"Level","field":"level","min":0,"max":10,"step":2,"key":"lv"}');
check("A2 a list's meaning: its label and how many items it has; its items follow it in reading order", JSON.stringify(items(tree).map((m) => m.role)) === '["slider","list","text","text"]' && meaning(tree.c[1]).count === 2);
check("A3 terminal text and speech present both", asText(tree, () => "4") === "Level: 4 (0 to 10)\nRows (2 items):\nAlpha\nBeta" && asSpeech(tree, () => "4") === "Slider: Level, 4, from 0 to 10. List, Rows, 2 items. Alpha. Beta.", asSpeech(tree, () => "4"));
const st = asTools("main", tree);
check("A4 an AI agent gets the slider as a tool that sets one number inside its range", st.length === 1 && st[0].action === "set:level" && st[0].fields[0].max === 10);
check("A5 a bad range is made safe (min above max, a zero step)", JSON.stringify(meaning({ k: "slider", a: { min: "5", max: "1", step: "0" }, c: [] })) === '{"role":"slider","name":"","field":"","min":5,"max":5,"step":1}');

// ---------- the busy flag ----------
const BKEYS = { main: { own: ["draft", "level", "notes.", "checkout."] } };
const board = (version, { layer = H.board, extra = {}, signer = K.rel } = {}) => sealRelease({ app, manifest: { app, version, layers: { main: layer }, order: ["main"], keys: BKEYS, caps: { main: [] } },
  data: { "notes.": "personal", "draft": "personal" }, capabilities: {}, core: ["main"], directions: { panel: { read: ["notes."], caps: [], after: "main" } }, busy: "checkout.active", ...extra }, [signer]);
let host = await FlowHost.create({ keyring, busyMaxMs: 400 });
let r = await host.apply(await board(1), fetchBlob);
check("A6 a release names its busy key: a state key its own core code owns", r.ok && host.company.busy === "checkout.active");
r = await host.apply(await sealRelease({ app, manifest: { app, version: 2, layers: { main: H.board }, order: ["main"], keys: BKEYS, caps: { main: [] } }, core: ["main"], busy: "vault.x" }, [K.rel]), fetchBlob);
check("A7 a busy key the company's core doesn't own is refused", !r.ok && r.code === "malformed");
host.kv.set("checkout.active", 1);
let t0 = Date.now();
let pending = host.apply(await board(3, { layer: H.board_v2 }), fetchBlob);
await new Promise((s) => setTimeout(s, 100));
const midway = host.running().main;
host.setBound("main", "draft", "typed while busy");
await host.dispatch("main", "add");
const actedWhileBusy = host.kv.get("notes.0") === "typed while busy";
host.kv.set("checkout.active", 0);
r = await pending;
check("A8 while the app is busy (a checkout in progress) a release waits: the screen doesn't change mid-transaction", midway === H.board && r.ok && host.running().main === H.board_v2, `${Date.now() - t0} ms`);
check("A9 the person can keep using the app while the release waits", actedWhileBusy);
host.kv.set("checkout.active", 1); t0 = Date.now();
r = await host.apply(await board(4), fetchBlob);
check("A10 a busy flag left on can't block releases for ever: after busyMaxMs the release goes ahead", r.ok && Date.now() - t0 >= 380, `${Date.now() - t0} ms`);
t0 = Date.now();
r = await host.apply(await board(5, { layer: H.board_v2, extra: { urgent: true } }), fetchBlob);
check("A11 a release marked urgent (a security fix) doesn't wait", r.ok && Date.now() - t0 < 200, `${Date.now() - t0} ms`);
const fake = await board(6, { layer: H.board, extra: { urgent: true }, signer: K.stranger });
r = await host.apply(fake, fetchBlob);
check("A12 claiming urgent buys nothing without the signature: a stranger's 'urgent' release is still refused", !r.ok && r.code === "untrusted");
host.kv.set("checkout.active", 0);
host.setBusy(true); t0 = Date.now();
pending = host.apply(await board(7), fetchBlob);
setTimeout(() => host.setBusy(false), 120);
r = await pending;
check("A13 the embedder can raise the busy flag too", r.ok && Date.now() - t0 >= 100);
host.close();

// ---------- the installer's hold ----------
const disk = memoryStorage();
host = await FlowHost.create({ keyring, storage: disk });
await host.apply(await W.release(1), fetchBlob);
const ana = host.enrolPerson({ ...K.ana, name: "Ana" });
await host.installFunction(await sealFunction(W.fn("streak", 1, H.streak, { reads: ["tasks."], intent: "Show my streak" }), K.ana), fetchBlob);
r = await host.setHold(true, { by: "Store IT" });
check("A14 the installer turns the hold on", r.ok && host.hold.by === "Store IT");
r = await host.apply(await W.release(2, { layer: H.tasks_v2 }), fetchBlob);
check("A15 during the hold a genuine release is kept, not applied", !r.ok && r.code === "held" && host.version === 1 && host.heldRelease);
r = await host.apply(await W.release(3, { signer: K.stranger }), fetchBlob);
check("A16 the hold doesn't change trust: a forged release is still refused as untrusted, not kept", !r.ok && r.code === "untrusted");
r = await host.installFunction(await sealFunction(W.fn("other", 1, H.crash), K.ana), fetchBlob);
check("A17 a new function waits too", !r.ok && r.code === "held");
r = await host.syncSet(await sealSet({ app, seq: 1, functions: [await sealFunction(W.fn("synced", 1, H.crash), K.ana)] }, K.ana), fetchBlob);
check("A18 a person's set is kept during the hold, and changes nothing yet", r.ok && r.held && !host.functions.has("fn.panel.synced"));
r = await host.undoFunction("fn.panel.streak");
check("A19 undo still works during the hold: going back is always possible", r.ok && !host.functions.has("fn.panel.streak"));
host.close();
host = await FlowHost.create({ keyring, storage: disk });
check("A20 the hold survives a restart, with what it kept", host.hold?.by === "Store IT" && host.heldRelease);
r = await host.setHold(false, { fetchBlob });
check("A21 ending the hold applies the kept release, and the kept set after it", r.ok && r.release?.ok && host.version === 2 && host.functions.has("fn.panel.synced"));
check("A22 the record shows who held changes and when it ended", host.ledger.filter((e) => e.kind === "hold").map((e) => e.on).join() === "true,false" && host.ledger.some((e) => e.kind === "held" && e.what === "release"));
await host.setHold(true);
await host.apply(await W.release(4), fetchBlob);
r = await host.setHold(false, { drop: true });
check("A23 the installer can refuse what was kept instead", r.ok && host.version === 2 && !host.heldRelease);

// ---------- what is this? and my changes ----------
await host.installFunction(await sealFunction(W.fn("streak", 2, H.streak, { reads: ["tasks."], intent: "Show my streak" }), K.ana), fetchBlob);
await host.installFunction(await sealFunction(W.fn("streak", 3, H.streak_v2, { reads: ["tasks."], intent: "Show my streak" }), K.ana), fetchBlob);
const grant = await sealGrant({ app, agent: K.agent, directions: ["panel"], notAfter: Date.now() + 600_000, caps: [] }, K.ana);
await host.installFunction(await sealFunction(W.fn("helper", 1, H.crash, { intent: "Next job, written by my agent" }), K.agent, grant), fetchBlob);
const core = host.inspectSlot("main"), mine = host.inspectSlot("fn.panel.streak"), agentFn = host.inspectSlot("fn.panel.helper");
check("A24 'what is this?' on the company's part names the release and the company's key", core.title === "The company's app" && /Release 2, signed by the company/.test(core.sentence));
check("A25 on a person's function: its intent, who added it, the version, where it applies, and what it may read and use", mine.title === "Show my streak" && /^Added by Ana\. Version 2, for this device only\. Running\.$/.test(mine.sentence) && mine.reads === "tasks." && mine.uses === "nothing that leaves the device", mine.sentence);
check("A26 on an agent's function: it says Ana answers for it through her grant to an AI agent", /Added by Ana, through Ana's grant to an AI agent/.test(agentFn.sentence));
check("A27 a part that isn't on this device has no answer", host.inspectSlot("fn.panel.nope") === null);
const mc = host.myChanges(ana);
check("A28 'my changes' lists each of Ana's functions with one plain sentence, including where it applies", mc.items.length === 3 && mc.items.find((i) => i.slot === "fn.panel.streak").sentence === "Running on this device only. Version 2; undo goes back to version 1." && mc.items.find((i) => i.slot === "fn.panel.synced").scope === "my devices", JSON.stringify(mc.items.map((i) => i.sentence)));
check("A29 and says which version of her devices list this device holds", /Your devices list, version 1/.test(mc.sync));

// An agent sets the slider exactly as a hand would, and no further.
host.close();
host = await FlowHost.create({ keyring });
await host.apply(await board(1), fetchBlob);
r = await host.act("main", "set:level", { level: 40 });
const over = await host.act("main", "set:level", { level: 400 });
await host.render();
check("A30 an agent can set the slider inside its range, and is refused outside it", r.ok && host.kv.get("level") === "40" && !over.ok && over.code === "exceeds_direction" && /Level: 40/.test(textOf(host.tree[0].tree)));
host.close();
done("a2");
