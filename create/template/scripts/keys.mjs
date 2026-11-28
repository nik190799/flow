// npm run keys: makes the owner's keys and signs the first keyring. Run once per app.
import * as L from "./lib.mjs";
if (L.hasKeys()) { console.log("keys/ already holds this app's owner keys. Nothing changed."); process.exit(0); }
const t = Date.now();
const r = await L.makeKeys();
console.log(`Owner keys written to keys/ (keep them secret, never commit them):`);
for (const [n, kid] of Object.entries(r.kids)) console.log(`  ${n.padEnd(14)} ${kid.slice(0, 23)}…`);
console.log(`Keyring 1 signed by both root keys (one quantum-safe) in ${Date.now() - t} ms -> keyring/0001.json`);
