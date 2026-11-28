// Revision B2, part 2: pull the plug. A child process uses the app (adds tasks, updates and undoes a
// person's function) on a real directory and is killed with SIGKILL at a random moment, many times.
// After every kill the device must start again from what is on disk, with nothing it reported as
// saved missing, and with the function's code and data still matching each other.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { check, done } from "./lib.mjs";
import { FlowHost } from "../src/index.js";
import { dirStorage } from "../src/storage-node.js";
import { makeKeys, world } from "./b2/world.mjs";

const ROUNDS = Number(process.env.CRASH_ROUNDS ?? 12);
const dir = mkdtempSync(join(tmpdir(), "flow-crash-"));
const keyFile = join(dir, "..", `${dir.split("/").pop()}-keys.json`);
const K = await makeKeys();
writeFileSync(keyFile, JSON.stringify(K));
const W = world(K);

function runAndKill(ms) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [new URL("./b2/crash-child.mjs", import.meta.url).pathname, dir, keyFile], { stdio: ["ignore", "pipe", "pipe"] });
    let last = null, buf = "", err = "", timer = null;
    child.stdout.on("data", (d) => {
      buf += d; const lines = buf.split("\n"); buf = lines.pop();
      for (const l of lines) { const m = /^durable (\d+) (\d+)$/.exec(l); if (m) last = { tasks: +m[1], seq: +m[2] }; }
      // Start the clock once the app is up, then kill at a random moment mid-use.
      if (last && !timer) timer = setTimeout(() => child.kill("SIGKILL"), ms);
    });
    child.stderr.on("data", (d) => { err += d; });
    child.on("exit", (code, signal) => resolve({ last, signal, code, err }));
  });
}

let ok = 0, lost = 0, startFail = 0, mismatch = 0, totalTasks = 0, killedMid = 0;
const problems = [];
for (let round = 0; round < ROUNDS; round++) {
  const run = await runAndKill(30 + Math.floor(Math.random() * 400));
  if (run.signal !== "SIGKILL") { problems.push(`round ${round}: child ended by itself (${run.code}) ${run.err.slice(0, 200)}`); continue; }
  killedMid++;
  let host;
  try { host = await FlowHost.create({ keyring: await W.keyring(1), storage: dirStorage(dir), capabilities: { net: async () => {}, haptic: async () => {} } }); }
  catch (e) { startFail++; problems.push(`round ${round}: didn't start: ${e.message}`); continue; }
  const n = host.kv.get("tasks.n") ?? 0;
  const seen = host.seqs.get("fn.panel.streak")?.highest ?? 0;
  if (run.last && (n < run.last.tasks || seen < run.last.seq)) { lost++; problems.push(`round ${round}: reported saved ${JSON.stringify(run.last)}, found tasks ${n} seq ${seen}`); }
  let tasksOk = true;
  for (let i = 0; i < n; i++) if (typeof host.kv.get(`tasks.${i}.text`) !== "string") tasksOk = false;
  const f = host.inspect().functions.find((x) => x.id === "streak");
  const schema = host.kv.get("__schema.fn.panel.streak");
  // The running code and the stored data format must match: LLP refuses to start code on data of
  // another schema without a migration, so "it started and rendered" is the check, plus no error view.
  const tree = await host.render();
  const errors = tree.filter((s) => s.error);
  if (!tasksOk || errors.length || (f && f.state !== "running")) { mismatch++; problems.push(`round ${round}: tasksOk=${tasksOk} errors=${JSON.stringify(errors)} fn=${f?.state} schema=${schema}`); }
  else ok++;
  totalTasks = n;
  host.close();
}
for (const p of problems) console.log("   ", p);
check(`C1 killed with SIGKILL mid-use ${killedMid} times; the device started again every time`, killedMid === ROUNDS && startFail === 0);
check("C2 nothing the host reported as saved was missing after a kill", lost === 0, `${totalTasks} tasks on disk at the end`);
check("C3 after every kill the app rendered, every task was whole, and the person's function ran on data in its own format", mismatch === 0 && ok === killedMid);
rmSync(dir, { recursive: true, force: true }); rmSync(keyFile, { force: true });
done("crash");
