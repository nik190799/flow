// Revision B2, part 2: a person's functions follow them to their other devices (change path C).
//
// A person's "my devices" functions are listed in one document they sign: a SET.
//   envelope type "flow/set"
//   payload { app, person: { suite, pub }, seq, functions: [ <flow/function envelope>, ... ] }
// Every function in it is an ordinary function envelope, signed by the same person or by an agent
// under that person's grant, and is checked on each device exactly as if it had been installed there.
//
// The backend (relay) stores the latest set for each person and the layers by hash, and hands them
// to the person's devices. It can't sign anything, so it can't add, change or widen a function, and
// it can't move a device back to an older set (seq must rise). What it can do is withhold: a device
// only learns what the relay passes on. That is stated in SPEC-B2 and shown in "my changes".
//
// Each device decides for itself: a function that needs the person's yes to send personal data out
// waits for that yes on this device; one for a direction this device's release doesn't open waits
// for a release that opens it; one the person removed or undid on this device alone stays that way
// until a newer version arrives.
import { refuse } from "./errors.js";
import { parseStrict } from "./json.js";
import { unwrap, validSigners, seal } from "./envelope.js";
import { checkRequires } from "./keyring.js";
import { b64u, td, sha256hex } from "./bytes.js";
import { kidOf, implemented, SUITES } from "./suites.js";

export const SET = "flow/set";
export const MAX_SET = 256;

// Checks a set's signature and shape. `people` is the device's map of enrolled people. Returns
// { person (kid), seq, functions: [envelope...] }. The functions inside are checked one by one later.
export async function verifySet(env, { app, people }) {
  const u = unwrap(env, SET);
  const ok = await validSigners(u, (kid) => people.get(kid) ?? null);
  const person = [...ok.keys()][0];
  if (!person) refuse("untrusted", "this set isn't signed by a person enrolled on this device");
  const doc = parseStrict(u.payload, "set");
  checkRequires(doc, "set");
  if (doc.app !== app) refuse("wrong_app", `set is for ${doc.app}`);
  if (!doc.person || typeof doc.person.suite !== "string" || typeof doc.person.pub !== "string") refuse("malformed", "set.person must be { suite, pub }");
  let pub;
  try { pub = b64u.dec(doc.person.pub); } catch { refuse("malformed", "set.person.pub is not base64url"); }
  if (!implemented(doc.person.suite) || kidOf(doc.person.suite, pub) !== person) refuse("untrusted", "set.person is not the key that signed the set");
  if (!Number.isSafeInteger(doc.seq) || doc.seq < 1) refuse("malformed", "set.seq must be a positive integer");
  if (!Array.isArray(doc.functions) || doc.functions.length > MAX_SET) refuse("malformed", `set.functions must be a list of at most ${MAX_SET} function documents`);
  return { person, seq: doc.seq, functions: doc.functions };
}

// For the person's own tool (their phone, or their agent's host): signs the list of functions that
// should be on all of the person's devices.
export const sealSet = ({ app, seq, functions }, person) =>
  seal(SET, { app, person: { suite: person.suite, pub: person.pub }, seq, functions }, [person]);

// Reads the person's key id from a set without trusting it (for a relay to file it under).
export function setPerson(env) {
  const u = unwrap(env, SET);
  const doc = JSON.parse(td.decode(u.payload));
  const pub = b64u.dec(doc.person.pub);
  if (!SUITES[doc.person.suite]) refuse("host_too_old", `unknown suite ${doc.person.suite}`);
  return { kid: kidOf(doc.person.suite, pub), suite: doc.person.suite, pub, seq: doc.seq, app: doc.app };
}

// ---------- talking to a relay over HTTP ----------

// relay: base URL of a relay (see relay.js). Uploads the layers first, then the set.
export async function publishSet(relay, env, layers = []) {
  for (const bytes of layers) {
    const r = await fetch(`${relay}/v1/blobs/${sha256hex(bytes)}`, { method: "PUT", body: bytes });
    if (!r.ok) throw new Error(`relay refused a layer: ${r.status} ${await r.text()}`);
  }
  const { kid, app } = setPerson(env);
  const r = await fetch(`${relay}/v1/${app}/sets/${encodeURIComponent(kid)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
  if (!r.ok) throw new Error(`relay refused the set: ${r.status} ${await r.text()}`);
  return r.json();
}

export const relayBlobs = (relay) => async (hash) => {
  const r = await fetch(`${relay}/v1/blobs/${hash}`);
  return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
};

// Keeps one device following one person's set on a relay: asks for anything newer than what the
// device holds, waits on the relay (long poll) until there is something, and hands it to the host.
// Returns { stop(), once() }. onResult gets each sync result.
export function followPerson(host, { relay, person, waitS = 20, onResult = () => {}, onError = () => {} }) {
  let stopped = false, ctl = null;
  const blobs = relayBlobs(relay);
  const once = async (wait = 0) => {
    const after = host.sets.get(person)?.seq ?? 0;
    ctl = new AbortController();
    const r = await fetch(`${relay}/v1/${host.keyring.app}/sets/${encodeURIComponent(person)}?after=${after}&wait=${wait}`, { signal: ctl.signal });
    if (r.status === 204 || r.status === 404) return null;
    if (!r.ok) throw new Error(`relay: ${r.status}`);
    const res = await host.syncSet(await r.json(), blobs);
    onResult(res);
    return res;
  };
  (async () => {
    while (!stopped) {
      try { await once(waitS); } catch (e) { if (stopped) break; onError(e); await new Promise((s) => setTimeout(s, 1000)); }
    }
  })();
  return { once, stop() { stopped = true; ctl?.abort(); } };
}
