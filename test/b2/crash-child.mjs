// Child process for test/crash.mjs: uses the app as fast as it can until it is killed with SIGKILL.
// Prints "durable <tasks> <seq>" after each change that FlowHost has reported as saved.
import { readFileSync } from "node:fs";
import { FlowHost } from "../../src/index.js";
import { sealFunction } from "../../src/author.js";
import { dirStorage } from "../../src/storage-node.js";
import { H, fetchBlob, world } from "./world.mjs";

const [dir, keyFile] = process.argv.slice(2);
const K = JSON.parse(readFileSync(keyFile, "utf8"));
const W = world(K);
const host = await FlowHost.create({ keyring: await W.keyring(1), storage: dirStorage(dir), saveDelayMs: 1, capabilities: { net: async () => {}, haptic: async () => {} } });
if (!host.version) { await host.apply(await W.release(1), fetchBlob); host.enrolPerson({ ...K.ana, name: "Ana" }); await host.flush(); }
let seq = host.seqs.get("fn.panel.streak")?.highest ?? 0;
for (let i = 0; ; i++) {
  host.setBound("main", "draft", `task ${i} from pid ${process.pid}`);
  await host.dispatch("main", "add");
  if (i % 3 === 0) {
    const r = await host.installFunction(await sealFunction(W.fn("streak", ++seq, host.functions.has("fn.panel.streak") ? H.streak_v2 : H.streak, { reads: ["tasks."] }), K.ana), fetchBlob);
    if (!r.ok) { console.error("install failed", r); process.exit(2); }
    await host.dispatch("fn.panel.streak", "cheer");
  } else if (i % 7 === 0 && host.functions.has("fn.panel.streak")) {
    await host.undoFunction("fn.panel.streak");
  }
  process.stdout.write(`durable ${host.kv.get("tasks.n")} ${seq}\n`);
}
