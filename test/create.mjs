// The one-command starter, end to end: pack this checkout of FLOW and the creator, run the creator
// into an empty folder exactly as `npm create flow-live` would, then run the new app's own bar.
//   node test/create.mjs
// Line 1 of the bar drives a real browser; without Playwright it is reported and skipped here.
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const repo = new URL("..", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "flow-create-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// The new app finds Playwright through NODE_PATH when it is installed here rather than in the app.
const env = { ...process.env, NODE_PATH: [join(repo, "node_modules"), process.env.NODE_PATH].filter(Boolean).join(process.platform === "win32" ? ";" : ":") };
const sh = (cmd, args, cwd) => { const p = spawnSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }); return { ...p, out: p.stdout ?? "" }; };
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };

try {
  const flowTgz = sh(npm, ["pack", "--silent", "--pack-destination", tmp], repo).out.trim().split("\n").at(-1);
  const createTgz = sh(npm, ["pack", "--silent", "--pack-destination", tmp], join(repo, "create")).out.trim().split("\n").at(-1);
  const work = join(tmp, "work");
  spawnSync("mkdir", ["-p", work]);
  const t0 = Date.now();
  const made = sh(npm, ["exec", "--yes", `--package=${join(tmp, createTgz)}`, "--", "create-flow-live", "trail-app", "--flow", `file:${join(tmp, flowTgz)}`], work);
  const app = join(work, "trail-app");
  check("C1 the creator makes a new app in one command", made.status === 0 && /is ready/.test(made.out), `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const files = (d) => { try { return readdirSync(join(app, d)); } catch { return []; } };
  check("C2 it has owner keys, a signed keyring 1 and a signed release 1", files("keys").length === 4 && files("keyring").includes("0001.json") && files("releases").includes("0001.json"));
  const ignored = sh("git", ["check-ignore", "keys/release-p256.json"], app);
  check("C3 the private keys are ignored by git", ignored.status === 0);

  const bar = sh(process.execPath, ["scripts/bar.mjs"], app);
  process.stdout.write(bar.out.split("\n").map((l) => "    " + l).join("\n") + "\n");
  const res = JSON.parse(readFileSync(join(app, "bar-results.json"), "utf8")).results;
  let browser = true;
  try { createRequire(join(app, "package.json"))("playwright"); } catch { try { createRequire(import.meta.url)("playwright"); } catch { browser = false; } }
  for (const r of res) {
    if (r.line === 1 && !browser) { console.log("SKIP  C4.1 needs Playwright for a real browser"); continue; }
    check(`C4.${r.line} the new app passes bar line ${r.line}: ${r.title}`, r.ok);
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }
console.log(`\ncreate: ${failed ? failed + " failed" : "all passed"}`);
if (failed) process.exitCode = 1;
