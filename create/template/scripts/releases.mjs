// npm run releases: the history of every signed release, newest first.
import * as L from "./lib.mjs";
const all = L.releases();
if (!all.length) console.log("No releases yet. Run npm run build or npm run dev.");
for (const r of all.reverse()) console.log(`  ${String(r.version).padStart(4)}  ${r.at.replace("T", " ").slice(0, 19)}  core ${Object.values(r.layers)[0].slice(0, 12)}  ${r.note}`);
