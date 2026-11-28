// Runs the FLOW conformance vectors against the JavaScript reference host.
//
// The host's claim (src/conformance.js) names a spec version and levels. For every claimed level this
// runs every vector set the level lists in LEVELS.json, checks each frozen set against its LOCK.json,
// and fails if anything fails. Sets of levels the host doesn't claim are not run.
//
//   node conformance/run-js.mjs            the claimed levels
//   node conformance/run-js.mjs --scratch  also the unfrozen scratch sets the generators write
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { runVector } from "./runner.mjs";
import { CONFORMS } from "../src/index.js";

const here = (p) => new URL(p, import.meta.url);
const LEVELS = JSON.parse(readFileSync(here("./LEVELS.json"), "utf8"));
if (LEVELS.spec !== CONFORMS.spec) { console.error(`the host claims FLOW ${CONFORMS.spec} but the vectors are for FLOW ${LEVELS.spec}`); process.exit(1); }
for (const l of CONFORMS.levels) if (!LEVELS.levels[l]) { console.error(`the host claims level "${l}", which FLOW ${LEVELS.spec} doesn't define`); process.exit(1); }

const sets = [...new Set(CONFORMS.levels.flatMap((l) => LEVELS.levels[l].sets))];
if (process.argv.includes("--scratch")) sets.push(...["vectors", "scratch-signatures", "scratch-functions"].filter((d) => existsSync(here(`./${d}/`))));
const sha = (b) => createHash("sha256").update(b).digest("hex");

let pass = 0, fail = 0;
for (const set of sets) {
  const dir = here(`./${set}/`);
  if (!existsSync(dir)) { console.log(`FAIL  ${set}: missing`); fail++; continue; }
  // A frozen set never changes: every file must match its lock, and nothing may be added or removed.
  if (existsSync(new URL("LOCK.json", dir))) {
    const lock = JSON.parse(readFileSync(new URL("LOCK.json", dir), "utf8"));
    const blobs = existsSync(new URL("blobs/", dir)) ? readdirSync(new URL("blobs/", dir)).map((f) => `blobs/${f}`) : [];
    const files = [...readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "LOCK.json"), ...blobs].sort();
    const ok = files.join() === Object.keys(lock).sort().join() && files.every((f) => sha(readFileSync(new URL(f, dir))) === lock[f]);
    ok ? pass++ : fail++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${set}: every file matches LOCK.json`);
  }
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "LOCK.json").sort()) {
    const v = JSON.parse(readFileSync(new URL(f, dir), "utf8"));
    const got = await runVector(v, { blobs: new URL("blobs/", dir) });
    const want = v.steps.map((s) => s.expect);
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${set}/${v.name}${ok ? "" : `  — want ${want.join(",")} got ${got.join(",")}`}`);
  }
}
console.log(`\nconformance (js): ${CONFORMS.host} claims FLOW ${CONFORMS.spec}, levels ${CONFORMS.levels.join(" + ")}: ${pass}/${pass + fail} checks passed`);
if (fail || pass === 0) process.exitCode = 1;
