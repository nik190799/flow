// Shared by the scripts: reads flow.config.mjs, compiles layers, signs releases and keeps the history.
//
//   keys/        the owner's private keys (never commit, never ship)
//   keyring/     the signed trust list devices start from (public, commit it)
//   releases/    every signed release, numbered 0001.json, 0002.json, ... (commit it: this is your history)
//   blobs/       compiled layers, named by their SHA-256 (commit it, so any release can be re-run)
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateKey } from "flow-architecture/src/suites.js";
import { keyringDoc, sealKeyring, sealRelease } from "flow-architecture/src/author.js";
import { sha256hex } from "flow-architecture/src/bytes.js";
import { wasm1Problem } from "flow-architecture/src/wasm1.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const at = (...p) => join(ROOT, ...p);
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const write = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, typeof v === "string" || v instanceof Uint8Array ? v : JSON.stringify(v, null, 2) + "\n"); };

export async function config() {
  const url = pathToFileURL(at("flow.config.mjs")).href + "?t=" + Date.now();
  return (await import(url)).default;
}

// ---------- keys and the keyring ----------

const KEYS = ["root-p256", "root-slh-dsa", "spare-slh-dsa", "release-p256"];
export const hasKeys = () => KEYS.every((k) => existsSync(at("keys", `${k}.json`)));
export const ownerKey = (name) => json(at("keys", `${name}.json`));

// The owner's keys: two root keys (one classic, one quantum-safe, both must sign a trust change),
// a quantum-safe spare kept offline for a lost root key, and the key that signs everyday releases.
export async function makeKeys() {
  const cfg = await config();
  const [rootP, release] = await Promise.all([generateKey("p256"), generateKey("p256")]);
  const [rootQ, spare] = [await generateKey("slh-dsa-sha2-128s"), await generateKey("slh-dsa-sha2-128s")];
  const all = { "root-p256": rootP, "root-slh-dsa": rootQ, "spare-slh-dsa": spare, "release-p256": release };
  for (const [name, k] of Object.entries(all)) { write(at("keys", `${name}.json`), k); }
  const ring = await sealKeyring(keyringDoc({ keyring: 1, app: cfg.app, spare, roles: { root: [{ keys: [rootP] }, { keys: [rootQ] }], release: [{ keys: [release] }] } }), [rootP, rootQ]);
  write(at("keyring", "0001.json"), ring);
  return { keyring: ring, kids: Object.fromEntries(Object.entries(all).map(([n, k]) => [n, k.kid])) };
}
export const keyring = () => json(at("keyring", "0001.json"));

// ---------- compiling ----------

const ASC = at("node_modules", ".bin", process.platform === "win32" ? "asc.cmd" : "asc");
// WebAssembly 1.0 only, so the oldest engines in the field still run every layer.
const FLAGS = ["-O3", "--disable", "mutable-globals,sign-extension,nontrapping-f2i,bulk-memory"];

export function compile(source) {
  const out = at("build", basename(source).replace(/\.ts$/, "") + "-" + process.pid + ".wasm");
  mkdirSync(at("build"), { recursive: true });
  const p = spawnSync(ASC, [at(source), "-o", out, ...FLAGS], { encoding: "utf8", shell: process.platform === "win32" });
  if (p.status !== 0) { rmSync(out, { force: true }); return { ok: false, error: (p.stderr || p.stdout || "asc failed").trim() }; }
  const bytes = new Uint8Array(readFileSync(out));
  rmSync(out, { force: true });
  const problem = wasm1Problem(bytes);
  if (problem) return { ok: false, error: `${source}: ${problem}` };
  const hash = sha256hex(bytes);
  if (!existsSync(at("blobs", hash + ".wasm"))) write(at("blobs", hash + ".wasm"), bytes);
  return { ok: true, hash, bytes: bytes.length };
}

export const blob = (hash) => /^[0-9a-f]{64}$/.test(hash) && existsSync(at("blobs", hash + ".wasm")) ? new Uint8Array(readFileSync(at("blobs", hash + ".wasm"))) : null;

// ---------- releases: the history ----------

export function releases() {
  if (!existsSync(at("releases"))) return [];
  return readdirSync(at("releases")).filter((f) => /^\d{4,}\.json$/.test(f)).sort().map((f) => json(at("releases", f)));
}
export const latest = () => releases().at(-1) ?? null;

// The release document: the company's code plus what FLOW needs to decide who may change what.
export function releaseDoc(cfg, version, layers) {
  const order = Object.keys(cfg.core);
  return {
    app: cfg.app,
    manifest: {
      app: cfg.app, version, layers, order,
      keys: Object.fromEntries(order.map((s) => [s, { own: cfg.owns[s] ?? [] }])),
      caps: Object.fromEntries(order.map((s) => [s, cfg.caps?.[s] ?? []])),
    },
    data: cfg.data, capabilities: cfg.capabilities, core: order, directions: cfg.directions,
  };
}

// Signs and records release N+1. Every release, rollbacks included, moves the number up: a device
// refuses any number it has already passed, so an old release can't be replayed at it.
export async function ship(layers, note, cfg = null) {
  cfg ??= await config();
  const prev = latest(), version = (prev?.version ?? 0) + 1;
  const doc = releaseDoc(cfg, version, layers);
  const envelope = await sealRelease(doc, [ownerKey("release-p256")]);
  const rec = { version, at: new Date().toISOString(), note, layers, signer: ownerKey("release-p256").kid, envelope };
  write(at("releases", String(version).padStart(4, "0") + ".json"), rec);
  return rec;
}

// Signs a release without recording it (used only to show that a device refuses swapped code).
export async function signOnly(version, layers) { return sealRelease(releaseDoc(await config(), version, layers), [ownerKey("release-p256")]); }

// Builds the company's code and, if anything changed since the last release, ships the next one.
export async function build({ note = "build" } = {}) {
  const cfg = await config();
  const layers = {};
  for (const [slot, src] of Object.entries(cfg.core)) {
    const r = compile(src);
    if (!r.ok) return { ok: false, error: r.error };
    layers[slot] = r.hash;
  }
  const prev = latest();
  // Nothing to ship if the code and the release's rules are exactly what the last release says.
  if (prev && JSON.stringify(signedDoc(prev)) === JSON.stringify(releaseDoc(cfg, prev.version, layers))) return { ok: true, shipped: null, release: prev };
  return { ok: true, shipped: await ship(layers, note, cfg) };
}
export const signedDoc = (rec) => JSON.parse(Buffer.from(rec.envelope.payload, "base64url").toString("utf8"));

// A rollback is a new, higher release that runs an older release's code.
export async function rollback(to) {
  const target = releases().find((r) => r.version === Number(to));
  if (!target) throw new Error(`there is no release ${to}; see npm run releases`);
  return ship(target.layers, `rollback to ${target.version}`);
}

// People's functions for the open spots: compiled here, signed on the device by the person.
export async function functions() {
  const cfg = await config();
  const out = [];
  for (const [id, f] of Object.entries(cfg.functions ?? {})) {
    const r = compile(f.file);
    out.push({ id, ...f, layer: r.ok ? r.hash : null, error: r.ok ? null : r.error });
  }
  return out;
}
