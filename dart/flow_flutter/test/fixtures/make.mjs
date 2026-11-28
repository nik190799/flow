// Writes the fixtures the widget tests use: a first keyring, and two releases of the same app whose
// main layer differs (tasks, then tasks_v2), so a test can swap code under a field being typed in.
// Keys are generated fresh and thrown away; the fixtures hold only public keys and signatures.
//   node dart/flow_flutter/test/fixtures/make.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { generateKey } from "../../../../src/index.js";
import { keyringDoc, sealKeyring, sealRelease } from "../../../../src/author.js";
import { sha256hex } from "../../../../src/bytes.js";

const here = new URL("./", import.meta.url);
const read = (rel) => new Uint8Array(readFileSync(new URL(rel, here)));
const tasks = read("../../../../layers/tasks.wasm"), v2 = read("../../../../layers/tasks_v2.wasm");
const app = "demo.tasks";
const [root, rel] = await Promise.all([generateKey("p256"), generateKey("p256")]);
const [q, spare] = await Promise.all([generateKey("slh-dsa-sha2-128s"), generateKey("slh-dsa-sha2-128s")]);
const keyring = await sealKeyring(keyringDoc({ keyring: 1, app, spare, roles: { root: [{ keys: [root] }, { keys: [q] }], release: [{ keys: [rel] }] } }), [root, q]);
const release = (version, layer) => sealRelease({ app, manifest: { app, version, layers: { main: sha256hex(layer) }, order: ["main"], keys: { main: { own: ["tasks.", "draft", "migrated."] } }, caps: { main: ["haptic"] } },
  data: { "tasks.": "personal", "draft": "personal", "migrated.": "personal" }, capabilities: { haptic: { egress: false } }, core: ["main"] }, [rel]);
mkdirSync(new URL("blobs/", here), { recursive: true });
writeFileSync(new URL("keyring.json", here), JSON.stringify(keyring));
writeFileSync(new URL("release-1.json", here), JSON.stringify(await release(1, tasks)));
writeFileSync(new URL("release-2.json", here), JSON.stringify(await release(2, v2)));
for (const b of [tasks, v2]) writeFileSync(new URL(`blobs/${sha256hex(b)}`, here), b);
console.log("wrote keyring.json, release-1.json, release-2.json and 2 blobs");
