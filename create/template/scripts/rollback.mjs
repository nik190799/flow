// npm run rollback -- <n>: ships release n's code again as a new, higher release.
// Open devices (npm run dev) swap to it in place. Devices never accept a lower number, so a
// rollback is always a step forward in the history that runs older code.
import * as L from "./lib.mjs";
const to = process.argv[2];
if (!to) { console.error("Which release? npm run rollback -- <n>   (see npm run releases)"); process.exit(1); }
const r = await L.rollback(to);
console.log(`Release ${r.version} signed: it runs the code of release ${to}.`);
