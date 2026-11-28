// npm run build: compiles the company's code and, if anything changed, signs the next release.
import * as L from "./lib.mjs";
const r = await L.build({ note: process.argv[2] ?? "npm run build" });
if (!r.ok) { console.error(r.error); process.exit(1); }
const fns = await L.functions();
for (const f of fns) console.log(`  ${f.error ? "✗" : "✓"} ${f.file}${f.error ? "\n" + f.error : ""}`);
console.log(r.shipped ? `Release ${r.shipped.version} signed -> releases/${String(r.shipped.version).padStart(4, "0")}.json` : `No change since release ${r.release.version}.`);
if (fns.some((f) => f.error)) process.exit(1);
