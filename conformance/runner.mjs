// Runs one conformance vector against the JavaScript reference host and returns each step's outcome.
//
// Two kinds of vector:
//   - verifier vectors (sets core-*: the frozen capsule-a1): ops trust, keyring, release. They need
//     only the envelope, suites and keyring rules (SPEC.md sections 2 to 5).
//   - device vectors (sets functions-*): a whole FLOW device. Ops trust, keyring, apply, enrol,
//     function, undo, remove, resume, revoke, dispatch, check. They run on FlowHost, with layer bytes
//     read from the set's blobs/ directory by SHA-256.
import { readFileSync, existsSync } from "node:fs";
import { trustFirstKeyring, nextKeyring, verifyRelease, FlowHost } from "../src/index.js";

const DEVICE_OPS = new Set(["apply", "enrol", "function", "undo", "remove", "resume", "revoke", "dispatch", "check"]);
export const isDeviceVector = (v) => v.device !== undefined || v.steps.some((s) => DEVICE_OPS.has(s.op));

export async function runVector(v, { blobs } = {}) {
  return isDeviceVector(v) ? runDevice(v, blobs) : runVerifier(v);
}

async function runVerifier(v) {
  let kr = null;
  const got = [];
  for (const s of v.steps) {
    let code = "ok";
    try {
      if (s.op === "trust") kr = await trustFirstKeyring(s.doc, { pin: s.pin });
      else if (s.op === "keyring") kr = await nextKeyring(kr, s.doc);
      else if (s.op === "release") await verifyRelease(kr, s.doc, { clock: s.clock ?? "trusted", now: s.now ?? v.now });
      else throw new Error(`unknown op ${s.op}`);
    } catch (e) {
      if (!e.code) throw e;
      code = e.code;
    }
    got.push(code);
  }
  return got;
}

// Compares what the device reports with a check step. Returns "ok" or a short description of the difference.
function compare(host, s) {
  const fns = Object.fromEntries(host.inspect().functions.map((f) => [f.slot, f]));
  if (s.functions) {
    const want = Object.keys(s.functions).sort(), have = Object.keys(fns).sort();
    if (want.join() !== have.join()) return `functions ${have.join(",") || "(none)"}`;
    for (const [slot, w] of Object.entries(s.functions)) {
      const f = fns[slot];
      if (w.seq !== undefined && f.seq !== w.seq) return `${slot} seq ${f.seq}`;
      if (w.state !== undefined && f.state !== w.state) return `${slot} ${f.state}`;
      if (w.code !== undefined && (f.paused?.code ?? null) !== w.code) return `${slot} paused ${f.paused?.code ?? "no"}`;
    }
  }
  for (const [k, want] of Object.entries(s.kv ?? {})) {
    const have = host.kv.get(k) ?? null;
    if (JSON.stringify(have) !== JSON.stringify(want)) return `kv ${k}=${JSON.stringify(have)}`;
  }
  if (s.release !== undefined && host.version !== s.release) return `release ${host.version}`;
  return "ok";
}

async function runDevice(v, blobs) {
  if (!blobs) throw new Error(`${v.name}: a device vector needs the set's blobs directory`);
  const fetchBlob = async (h) => {
    if (!/^[0-9a-f]{64}$/.test(h)) return null;
    const f = new URL(`${h}.wasm`, blobs);
    return existsSync(f) ? new Uint8Array(readFileSync(f)) : null;
  };
  let now = v.now, host = null;
  const dev = v.device ?? {};
  const make = (doc, pin) => FlowHost.create({
    keyring: doc, pin, clock: dev.clock ?? "trusted", now: () => now,
    // Every capability a vector names exists and does nothing: the vectors test what may be called, not what it does.
    capabilities: Object.fromEntries((dev.capabilities ?? []).map((c) => [c, async () => ""])),
  });
  const got = [];
  try {
    for (const s of v.steps) {
      now = s.now ?? v.now;
      let code = "ok";
      try {
        if (s.op === "trust") host = await make(s.doc, s.pin);
        else if (s.op === "keyring") ({ code } = norm(await host.updateKeyring(s.doc)));
        else if (s.op === "apply") {
          const r = await host.apply(s.doc, fetchBlob);
          code = norm(r).code;
          if (code === "ok" && s.paused !== undefined) {
            const p = (r.paused ?? []).map((x) => `${x.slot}:${x.code}`).sort().join(",");
            const w = s.paused.map((x) => `${x.slot}:${x.code}`).sort().join(",");
            if (p !== w) code = `paused ${p || "(none)"}`;
          }
        }
        else if (s.op === "enrol") host.enrolPerson({ suite: s.suite, pub: s.pub, name: s.name ?? null });
        else if (s.op === "function") ({ code } = norm(await host.installFunction(s.doc, fetchBlob, { consent: s.consent === true })));
        else if (s.op === "undo") ({ code } = norm(await host.undoFunction(s.slot)));
        else if (s.op === "remove") ({ code } = norm(await host.removeFunction(s.slot)));
        else if (s.op === "resume") ({ code } = norm(await host.resumeFunction(s.slot, { consent: s.consent === true })));
        else if (s.op === "revoke") await host.revokeGrant(s.grant);
        else if (s.op === "dispatch") await host.dispatch(s.slot, s.action, s.value ?? "");
        else if (s.op === "check") code = compare(host, s);
        else throw new Error(`unknown op ${s.op}`);
      } catch (e) {
        if (!e.code) throw e;
        code = e.code;
      }
      got.push(code);
    }
  } finally {
    await host?.close();
  }
  return got;
}
const norm = (r) => ({ code: r.ok ? "ok" : r.code });
