// Revision B2: keeping the device's state across a restart.
//
// A FlowHost given `storage` writes everything it would otherwise lose on a restart: the trust it has
// learned (keyring updates), the running release, the people enrolled, each person's functions with
// their undo history, the replay counters, revoked grants, the installer's hold, the record, the app's
// state, and the code itself (by hash), so a restarted device comes back with no network.
//
// Storage is a tiny interface so a host can run on a file system, IndexedDB or flash:
//   read(name)         -> Uint8Array | null
//   write(name, bytes) -> replaces the whole file atomically: after a crash the old bytes or the new
//                         bytes are there, never a mix
//   remove(name)       -> optional
// The device writes one state file ("state.json") and one file per layer ("blobs/<sha256>").
// Layer files are content addressed and checked by hash when read, so only the state file has to be
// written atomically.
//
// Restoring does NOT trust the disk for authority: every keyring update, release and function is
// checked again by its signatures before anything runs, so a file edited on disk can't add code or
// trust. Time limits (a release's expiry, a grant's notAfter) are judged as at the moment the device
// first accepted the document, which is the decision the device made then. What the disk CAN do is
// roll itself back to an older copy; a device that must resist that needs a hardware counter, which
// is outside this revision.
import { te, td, b64u } from "./bytes.js";

export const STATE_FILE = "state.json";
export const STATE_FORMAT = "flow/device-state";
export const STATE_VERSION = 1;
export const blobName = (hash) => `blobs/${hash}`;

// Kept in memory: for tests, and to model a restart in one process (pass the same object to a new host).
export function memoryStorage() {
  const files = new Map();
  return {
    files,
    async read(name) { const b = files.get(name); return b ? new Uint8Array(b) : null; },
    async write(name, bytes) { files.set(name, new Uint8Array(bytes)); },
    async remove(name) { files.delete(name); },
  };
}

// Values in the app's state are what layers write: strings, numbers, booleans, null. Bytes are
// written tagged so they round-trip.
const enc = (v) => (v instanceof Uint8Array ? { $b: b64u.enc(v) } : v);
const dec = (v) => (v && typeof v === "object" && typeof v.$b === "string" ? b64u.dec(v.$b) : v);
export const encodeEntries = (entries) => [...entries].map(([k, v]) => [k, enc(v)]);
export const decodeEntries = (list) => (list ?? []).map(([k, v]) => [k, dec(v)]);

export function encodeState(state) {
  return te.encode(JSON.stringify({ format: STATE_FORMAT, v: STATE_VERSION, ...state }));
}
export function decodeState(bytes) {
  let s;
  try { s = JSON.parse(td.decode(bytes)); } catch (e) { throw new Error(`the device's state file can't be read: ${e.message}`); }
  if (!s || s.format !== STATE_FORMAT) throw new Error("the device's state file isn't a FLOW state file");
  if (s.v > STATE_VERSION) throw new Error(`the device's state file is format ${s.v}; this host reads format ${STATE_VERSION}. Update the host.`);
  return s;
}

// IndexedDB, for a host running in a browser. One object store, one record per file name. A single
// put() is atomic, which is all the state file needs.
export function indexedDbStorage(name = "flow-device") {
  const open = () => new Promise((ok, no) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("files");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  let db = null;
  const tx = async (mode, f) => {
    db ??= await open();
    return new Promise((ok, no) => {
      const t = db.transaction("files", mode), s = t.objectStore("files");
      const req = f(s);
      t.oncomplete = () => ok(req?.result);
      t.onerror = () => no(t.error);
      t.onabort = () => no(t.error);
    });
  };
  return {
    async read(n) { const v = await tx("readonly", (s) => s.get(n)); return v ? new Uint8Array(v) : null; },
    async write(n, bytes) { await tx("readwrite", (s) => s.put(new Uint8Array(bytes), n)); },
    async remove(n) { await tx("readwrite", (s) => s.delete(n)); },
  };
}
