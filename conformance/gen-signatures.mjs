// Writes the signatures-0.1 conformance vectors: signatures by keys the keyring knows that don't
// verify. capsule-a1 never presents one, so a host whose signature check always says "valid" passed
// it; every vector here fails on such a host. Nothing is written unless the JS verifier agrees.
//
//   node conformance/gen-signatures.mjs            writes a scratch set to conformance/scratch-signatures/
//   node conformance/gen-signatures.mjs --freeze   writes the frozen set conformance/signatures-0.1/ + LOCK.json
import { writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs";
import { generateKey } from "../src/index.js";
import { keyringDoc, sealKeyring, sealRelease } from "../src/author.js";
import { sha256hex, b64u, te } from "../src/bytes.js";
import { runVector } from "./runner.mjs";

const freeze = process.argv.includes("--freeze");
const SET = freeze ? "signatures-0.1" : "scratch-signatures";
const outDir = new URL(`./${SET}/`, import.meta.url);
if (freeze && existsSync(outDir) && readdirSync(outDir).some((f) => f.endsWith(".json"))) {
  console.error(`${SET} already exists and must never change. Add new vectors to a new set instead.`); process.exit(1);
}

const gen = (suite, n) => Promise.all(Array.from({ length: n }, () => generateKey(suite)));
const app = "demo.tasks";
const NOW = Date.UTC(2026, 10, 28);
const [r1, r2, r3, r4, relP] = await gen("p256", 5);
const [q1, q2, spare, relQ] = await gen("slh-dsa-sha2-128s", 4);

const k1doc = keyringDoc({ keyring: 1, app, spare, roles: { root: [{ keys: [r1, r2, r3], threshold: 2 }, { keys: [q1, q2], threshold: 1 }], release: [{ keys: [relP] }, { keys: [relQ] }] } });
const k1 = await sealKeyring(k1doc, [r1, r2, q1]);
const trust = { op: "trust", doc: k1, expect: "ok" };
const manifest = { app, version: 1, layers: {} };
const rel = await sealRelease({ app, manifest }, [relP, relQ]);
const k2 = await sealKeyring({ ...k1doc, keyring: 2 }, [r1, r2, q1]);

// Changes one signature entry of an envelope. f gets the signature bytes and returns new bytes.
const alter = (env, kid, f) => ({ ...env, sigs: env.sigs.map((s) => (s.kid === kid ? { ...s, sig: b64u.enc(f(b64u.dec(s.sig))) } : s)) });
const flip = (at) => (b) => { const c = b.slice(); c[at(c.length)] ^= 0x01; return c; };
const first = () => 0, middle = (n) => n >> 1, last = (n) => n - 1;
// Swaps in a signature by the same key over different bytes: valid, but not for this document.
const borrow = (env, other, kid) => ({ ...env, sigs: env.sigs.map((s) => (s.kid === kid ? { ...other.sigs.find((o) => o.kid === kid) } : s)) });

const V = [];
const add = (name, about, steps) => V.push({ name, about, now: NOW, steps });

// First keyring: the root needs 2 of {r1, r2, r3} and 1 of {q1, q2}.
add("trust-p256-bit-flipped", "First keyring: one of the two required P-256 root signatures has one bit flipped.", [{ op: "trust", doc: alter(k1, r2.kid, flip(middle)), expect: "untrusted" }]);
add("trust-p256-first-byte", "First keyring: a P-256 root signature with its first byte changed.", [{ op: "trust", doc: alter(k1, r1.kid, flip(first)), expect: "untrusted" }]);
add("trust-p256-last-byte", "First keyring: a P-256 root signature with its last byte changed.", [{ op: "trust", doc: alter(k1, r1.kid, flip(last)), expect: "untrusted" }]);
add("trust-slh-bit-flipped", "First keyring: the only SLH-DSA root signature has one bit flipped.", [{ op: "trust", doc: alter(k1, q1.kid, flip(middle)), expect: "untrusted" }]);
add("trust-slh-last-byte", "First keyring: the SLH-DSA root signature with its last byte changed.", [{ op: "trust", doc: alter(k1, q1.kid, flip(last)), expect: "untrusted" }]);
add("trust-p256-zeroed", "First keyring: a P-256 root signature of 64 zero bytes.", [{ op: "trust", doc: alter(k1, r2.kid, (b) => new Uint8Array(b.length)), expect: "untrusted" }]);
add("trust-p256-truncated", "First keyring: a P-256 root signature one byte short.", [{ op: "trust", doc: alter(k1, r2.kid, (b) => b.slice(0, -1)), expect: "untrusted" }]);
add("trust-slh-truncated", "First keyring: the SLH-DSA root signature one byte short.", [{ op: "trust", doc: alter(k1, q1.kid, (b) => b.slice(0, -1)), expect: "untrusted" }]);
add("trust-borrowed-signature", "First keyring: a valid signature by the same root key over another document.", [{ op: "trust", doc: borrow(k1, k2, r2.kid), expect: "untrusted" }]);
const k1three = await sealKeyring(k1doc, [r1, r2, r3, q1]);
add("trust-bad-signature-not-needed", "A bad signature from a known key counts as missing, not as fatal: with r1, r3 and q1 good, a broken r2 doesn't matter.", [{ op: "trust", doc: alter(k1three, r2.kid, flip(middle)), expect: "ok" }]);

// Releases: both release signatures are required.
add("release-p256-bit-flipped", "Release: the P-256 release signature has one bit flipped.", [trust, { op: "release", doc: alter(rel, relP.kid, flip(middle)), expect: "untrusted" }]);
add("release-slh-bit-flipped", "Release: the SLH-DSA release signature has one bit flipped.", [trust, { op: "release", doc: alter(rel, relQ.kid, flip(middle)), expect: "untrusted" }]);
add("release-both-flipped", "Release: both release signatures broken.", [trust, { op: "release", doc: alter(alter(rel, relP.kid, flip(first)), relQ.kid, flip(first)), expect: "untrusted" }]);
const rel2 = await sealRelease({ app, manifest: { ...manifest, version: 2 } }, [relP, relQ]);
add("release-borrowed-signature", "Release: a valid P-256 signature by the release key, but over release 2.", [trust, { op: "release", doc: borrow(rel, rel2, relP.kid), expect: "untrusted" }]);
add("release-ok-control", "Release: the unaltered release still verifies (control for this set).", [trust, { op: "release", doc: rel, expect: "ok" }]);

// Keyring changes: signed under the full root policy of both N and M (here the same keys).
add("rotate-p256-bit-flipped", "Keyring change: a required P-256 root signature has one bit flipped.", [trust, { op: "keyring", doc: alter(k2, r1.kid, flip(middle)), expect: "untrusted" }]);
add("rotate-slh-bit-flipped", "Keyring change: the SLH-DSA root signature has one bit flipped.", [trust, { op: "keyring", doc: alter(k2, q1.kid, flip(middle)), expect: "untrusted" }]);
add("rotate-borrowed-signature", "Keyring change: a valid root signature taken from keyring 1.", [trust, { op: "keyring", doc: borrow(k2, k1, q1.kid), expect: "untrusted" }]);
const k3doc = keyringDoc({ keyring: 2, app, spare, roles: { root: [{ keys: [r1, r2, r4], threshold: 2 }, { keys: [q1, q2], threshold: 1 }], release: [{ keys: [relP] }, { keys: [relQ] }] } });
const k3 = await sealKeyring(k3doc, [r1, r2, r4, q1]);
add("rotate-new-root-bit-flipped", "Keyring change adding r4: r1 and r2 meet both the old and the new policy, so a broken r4 signature is ignored.", [trust, { op: "keyring", doc: alter(k3, r4.kid, flip(middle)), expect: "ok" }]);
const k3min = await sealKeyring(k3doc, [r1, r4, q1, r3]);
add("rotate-new-policy-needs-good-signature", "Keyring change: the new policy needs 2 of {r1, r2, r4}; r1 is good and r4 is broken, so it isn't met.", [trust, { op: "keyring", doc: alter(k3min, r4.kid, flip(middle)), expect: "untrusted" }]);

let bad = 0;
for (const v of V) {
  const got = await runVector(v), want = v.steps.map((s) => s.expect);
  if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.error(`MISMATCH ${v.name}: want ${want} got ${got}`); }
}
if (bad) { console.error(`${bad} of ${V.length} vectors disagree with the JS verifier; nothing written.`); process.exit(1); }
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const lock = {};
V.forEach((v, i) => {
  const f = `${String(i + 1).padStart(2, "0")}-${v.name}.json`;
  const text = JSON.stringify(v, null, 1) + "\n";
  writeFileSync(new URL(f, outDir), text);
  lock[f] = sha256hex(te.encode(text));
});
if (freeze) writeFileSync(new URL("LOCK.json", outDir), JSON.stringify(lock, null, 2) + "\n");
console.log(`wrote ${V.length} vectors to ${outDir.pathname}`);
