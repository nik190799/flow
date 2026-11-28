// One small world for the B2 tests (restart and sync): a company, people, an agent, layers.
// Keys can be written to a file and read back, so a second process can play the same world.
import { readFileSync } from "node:fs";
import { generateKey } from "../../src/index.js";
import { keyringDoc, sealKeyring, sealRelease } from "../../src/author.js";
import { sha256hex } from "../../src/bytes.js";

export const app = "demo.tasks";
export const L = {}, H = {};
export const blobs = new Map();
for (const n of ["tasks", "tasks_v2", "streak", "streak_v2", "crash", "share", "leak"]) {
  L[n] = new Uint8Array(readFileSync(new URL(`../../layers/${n}.wasm`, import.meta.url)));
  H[n] = sha256hex(L[n]); blobs.set(H[n], L[n]);
}
export const fetchBlob = async (h) => blobs.get(h);
export const textOf = (n) => !n ? "" : n.k === "text" ? n.t : (n.c || []).map(textOf).join(" ");

export async function makeKeys() {
  const p = await Promise.all(["r1", "rel", "rel2", "ana", "ben", "agent", "stranger"].map(async (n) => [n, await generateKey("p256")]));
  const q = await Promise.all(["q1", "spare"].map(async (n) => [n, await generateKey("slh-dsa-sha2-128s")]));
  return Object.fromEntries([...p, ...q]);
}

export const KEYS = { main: { own: ["tasks.", "draft", "migrated.", "catalog.", "vault."] } };
export const DATA = { "tasks.": "personal", "draft": "personal", "catalog.": "public", "vault.": "secret" };
export const CAPS = { haptic: { egress: false }, net: { egress: true } };
export const PANEL = { read: ["tasks.", "catalog."], caps: ["net", "haptic"], egress: "personal", max: 8, after: "main" };

export function world(K) {
  const keyring = (n = 1, release = [K.rel], signers = [K.r1, K.q1]) =>
    sealKeyring(keyringDoc({ keyring: n, app, spare: K.spare, roles: { root: [{ keys: [K.r1] }, { keys: [K.q1] }], release: [{ keys: release }] } }), signers);
  const release = (version, { layer = H.tasks, directions = { panel: PANEL }, signer = K.rel, extra = {} } = {}) =>
    sealRelease({ app, manifest: { app, version, layers: { main: layer }, order: ["main"], keys: KEYS, caps: { main: ["haptic"] } }, data: DATA, capabilities: CAPS, core: ["main"], directions, ...extra }, [signer]);
  const fn = (id, seq, layer, more = {}) => ({ app, direction: "panel", id, seq, layer, ...more });
  return { keyring, release, fn };
}
