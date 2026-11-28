# FLOW specification

**Version 0.1** (draft) · 2026-11-28 · FLOW = Functions as Live Overlays, Without restart

FLOW is an architecture for apps that change while they run. It sits on top of the [Live Layer Protocol](https://github.com/nik190799/live-layer-protocol) (LLP) and doesn't change it. A company ships its app as a signed release; the people using it may add their own small signed functions in the spots the company opened; the device checks everything, runs it without a restart, and lets the person undo it.

This document is the whole normative specification of FLOW 0.1. It merges the two design revisions ([SPEC-A1.md](SPEC-A1.md), [SPEC-B1.md](SPEC-B1.md)) into one text and adds what was only in the reference host: the company's version rules (section 6.2), conformance levels (section 14) and how this spec is versioned (section 16). Where this document and the revision notes differ, this document wins.

The words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119. "The host" is the software on a device that implements this spec. "Refused with `x`" means the host makes no change and reports the refusal code `x` (section 15).

## Contents

1. Model
2. Envelope
3. Signature suites
4. Keyring
5. Release
6. Applying a release
7. Tolerance
8. What a release may declare
9. People's functions
10. The person's controls
11. Grants
12. Elements
13. Offline install
14. Conformance
15. Refusal codes
16. Versions
17. Not in FLOW 0.1
18. Draft for 0.2: keeping state across a restart
19. Draft for 0.2: a person's functions on all their devices
20. Draft for 0.2: continuity on screen, busy, hold, and "what is this?"

## 1. Model

Four parties:

| Party | Holds | Decides |
|---|---|---|
| **Company** (owner) | the signing keys, in a keyring | the app, and which parts of it people may change |
| **Backend** | layers and documents, shared and per person | nothing: it relays and stores, and can't sign |
| **Device** | the host, the keyring, the app's state | every check in this document |
| **Person** | a key enrolled on the device; often an AI agent working under a grant | their own functions, consent, undo and remove |

A change reaches a running app along one of five paths: **A** the company to every device; **B** a person to everyone, only with the company's signature; **C** a person to their own devices; **D** a person to one device; **E** device to device with no backend. FLOW 0.1 specifies the documents and device checks for A and D, and for the file transport that E uses (section 13). B and C are not in 0.1 (section 17).

Nothing in this document is decided by a server. A backend that lies can withhold documents but can't make a device accept one.

## 2. Envelope

Every signed FLOW document travels in one wrapper:

```json
{ "flow": 1, "type": "flow/keyring", "payload": "<base64url>", "sigs": [{ "kid": "sha256:…", "sig": "<base64url>" }] }
```

- `payload` is the document's exact bytes, as unpadded base64url. A host MUST refuse padded or otherwise non-canonical base64url (`malformed`).
- `type` matches `^[a-z0-9][a-z0-9./-]{0,63}$`. FLOW 0.1 defines `flow/keyring`, `flow/release`, `flow/function` and `flow/grant`. A valid envelope of another type than the one expected is refused with `wrong_type`.
- Each signature covers these bytes, however the wrapper is written:

  ```
  "FLOWv1" SP len(type) SP type SP len(payload) SP payload
  ```

  `len` is the byte length in ASCII decimal and SP is one space (0x20). This is the DSSE pre-authentication encoding with a FLOW prefix. The type is signed, so a signature over one kind of document can't be presented as another.
- The wrapper is not signed. A host MUST ignore wrapper fields and signature-entry fields it doesn't know, and MUST give the same result for any re-serialisation of the wrapper.
- `flow` greater than 1 is refused with `host_too_old`; any other value except 1 is `malformed`.
- At most 64 signature entries and 1 MiB of payload.
- **Verify first, parse second.** Signatures are checked over the raw payload bytes before the payload is parsed. The one exception is the first keyring (section 4.3), whose trust comes from shipping with the host or from a pinned hash.

### 2.1 Payload JSON

Payloads are UTF-8 JSON objects. A host MUST refuse (`malformed`) a payload that isn't valid UTF-8, isn't JSON, isn't an object at the top, or repeats a key within one object (parsers disagree on which copy wins, so such a document could mean different things on different hosts). Integers are JSON numbers that are whole and within ±(2^53 − 1).

## 3. Signature suites

| Suite | Method | Public key | Signature | Quantum-safe |
|---|---|---|---|---|
| `p256` | ECDSA, P-256, SHA-256 | 65-byte uncompressed point | 64 bytes, r ‖ s | no |
| `slh-dsa-sha2-128s` | SLH-DSA (FIPS 205), pure mode, empty context | 32 bytes | 7,856 bytes | yes |

A key's id is `kid = "sha256:" + hex(SHA-256(suite ‖ 0x00 ‖ public key bytes))`, so a kid names one key of one suite and can't be re-pointed. Signatures by kids the host doesn't hold, in suites it doesn't implement, or that don't verify (a changed bit, wrong length, or a valid signature over other bytes), are ignored rather than fatal: they count as missing; whether they were needed is the policy's question (section 4).

## 4. Keyring

The keyring is the device's trust policy for one app. Envelope type `flow/keyring`; payload:

```json
{
  "keyring": 1,
  "app": "demo.tasks",
  "keys":  { "<kid>": { "suite": "p256", "pub": "<base64url>" } },
  "roles": {
    "root":    [{ "suite": "p256", "keys": ["<kid>", "<kid>", "<kid>"], "threshold": 2 },
                { "suite": "slh-dsa-sha2-128s", "keys": ["<kid>", "<kid>"], "threshold": 1 }],
    "release": [{ "suite": "p256", "keys": ["<kid>"], "threshold": 1 }]
  },
  "spare": { "suite": "slh-dsa-sha2-128s", "kid": "<kid>" },
  "requires": []
}
```

### 4.1 Rules

- Every kid in `keys` MUST equal the kid computed from its suite and public key. A public key in an implemented suite MUST have that suite's length.
- A group lists distinct kids from `keys`, all of the group's suite, with `1 ≤ threshold ≤ len(keys)`.
- `root` and `release` MUST be present. Other roles MAY be present; a host carries them without judging them.
- **A document is valid for a role only if every group of that role meets its threshold**, counting each kid once however many times it signs.
- **The root role MUST include at least one quantum-safe group** (`weak_root` otherwise).
- If a `root` or `release` group uses a suite the host doesn't implement: `host_too_old`.
- `spare` commits to one spare root key by kid. It MUST NOT be an active key.

### 4.2 Changing the keyring

A device holding keyring N accepts keyring M only if, in this order:

1. M is signed under the **full root policy of N** (`untrusted` otherwise). The spare committed in N MAY stand in for one missing key of its own suite in one group; its signature entry then also carries `pub`, which is accepted only if it hashes to the committed kid.
2. M passes section 4.1.
3. M is for the same app (`wrong_app`) and M.keyring > N.keyring (`stale`).
4. M is signed under the **full root policy of M** (`untrusted`).
5. If the spare was used, M commits to a different spare (`malformed`).

So an attacker who can't satisfy today's policy can't change it, an attacker holding keys of only one suite can't strip the other, and the root can still deliberately add, replace or retire a suite. Trust comes only from the keyring on the device, never from what a document says about itself.

### 4.3 The first keyring

The first keyring ships with the host, or is pinned at install by the SHA-256 of its payload (`untrusted` if the pin doesn't match). It MUST pass section 4.1 and be signed under its own root policy.

## 5. Release

A release is the company's app. Envelope type `flow/release`; payload:

```json
{ "app": "demo.tasks", "manifest": { "...": "an LLP manifest" }, "expires": 1795046400000, "requires": [] }
```

- It MUST be signed under the keyring's `release` role (`untrusted`).
- `app` equals the keyring's app (`wrong_app`), and `manifest.app` equals `app` (`malformed`).
- `expires` (optional) is milliseconds since 1970. On a device whose clock is trusted, a release past it is `expired`. A device with no trustworthy clock MUST NOT judge expiry; signatures and rising numbers decide alone.
- A release MAY also carry the fields of section 8.

Sections 2 to 5 are everything a **verifier** needs (section 14).

## 6. Applying a release

A device applies a release in this order. Any refusal leaves the device exactly as it was: the running release, the people's functions and all state are untouched.

### 6.1 Checks before any code is fetched

1. Section 5 (signatures, app, expiry, `requires`).
2. Section 8 (what the release declares), including the flow rule (8.3).
3. The company's version numbers (6.2).

### 6.2 The company's version numbers

The manifest's `version` and `epoch` (LLP section 4) are judged by FLOW, against the release the device runs now (epoch *ce*, version *cv*; both 0 before the first release):

- `version` MUST be a safe integer ≥ 1 and `epoch` (default 0) a safe integer ≥ 0 (`bad_version`).
- `epoch` MUST NOT exceed the number of the keyring the device holds (`bad_version`). Raising the epoch is how the company starts version numbers again after a keyring change.
- `epoch < ce`, or `epoch = ce` and `version ≤ cv`, is `stale`. A higher epoch is newer whatever its version.
- On a device whose clock is trusted, `version` MUST NOT exceed `max(cv if epoch = ce else 0, now) + 365 days` in milliseconds (`bad_version`), so one release with a huge version can't block every later one. A device with no trustworthy clock doesn't apply this limit.

### 6.3 Handing over to LLP

The manifest is then given to an LLP host, which applies every LLP rule unchanged: blobs fetched by hash, sandbox, staging, migration, health check on real state, atomic swap, rollback. Refusals from that stage keep LLP's codes (section 15). A host sets LLP's highest acceptable epoch to the keyring number.

What the LLP host runs is the **effective manifest**: the company's manifest plus one slot per running function (section 9.2). The reference host signs it with a key that exists only in its own process, after every FLOW check has passed, and gives the LLP host its own private rising counter as the version.

### 6.4 WebAssembly 1.0

A host MAY require every layer, the company's and people's alike, to use only the WebAssembly 1.0 feature set, so engines from 2017 on can run it. A **device** that claims conformance (section 14) MUST do so by default. Such a host refuses with `not_wasm_1` any layer using a later feature: sign extension, non-trapping float-to-int, bulk memory (including a data count section), reference types, multi-value, mutable-global import or export, SIMD, threads, tail calls, exceptions, multi-memory. AssemblyScript users build with `--disable mutable-globals,sign-extension,nontrapping-f2i,bulk-memory`.

## 7. Tolerance

- Unknown fields anywhere in a FLOW payload are ignored.
- A feature a host must understand goes in `requires`, a list of names, on any document. A host that doesn't implement every listed name refuses with `host_too_old`. FLOW 0.1 defines no names.
- No field is reserved in advance, and tools MUST NOT emit a field with no enforced meaning.
- The LLP manifest inside a release keeps LLP's own rules, which are strict about unknown top-level fields (`x-` prefixed fields excepted).

## 8. What a release may declare

A release payload MAY carry four more fields. A release without them behaves exactly as in section 5.

```json
{
  "app": "example.workorders",
  "manifest": { "...": "the LLP manifest, with keys and caps for every slot" },
  "data":         { "jobs.": "personal", "catalog.": "public", "vault.": "secret" },
  "capabilities": { "upload": { "egress": true }, "haptic": { "egress": false }, "contacts": { "egress": false, "returns": "personal" } },
  "core":         ["main"],
  "directions":   { "side": { "read": ["jobs."], "caps": ["haptic"], "egress": "public", "max": 4, "after": "main" } }
}
```

All of section 8 is judged before any code is fetched. A field that breaks a rule here makes the release `malformed` unless another code is named.

### 8.1 Data labels

`data` maps a key prefix to `public`, `personal` or `secret`.

- The label of a read prefix is the most sensitive label among the declared prefixes it overlaps (one starts with the other). If no declared prefix covers it entirely, it is at least `personal`. So data nobody labelled is personal.
- Keys under `fn/` belong to people's functions, always count as personal, and MUST NOT appear in `data`.

### 8.2 Capabilities

`capabilities` describes the capabilities the app uses: `egress` (a boolean, default false) says whether what is passed to it can leave the device, and `returns` (`none`, `public`, `personal` or `secret`; default `none`) is the label of what it hands back. A capability the release does not describe is treated as `egress: true` and `returns: personal`.

### 8.3 The flow rule

For any code, its **sensitivity** is the most sensitive label among the prefixes it may read (for a company slot, also the ones it owns) and the `returns` of the capabilities it holds. Its **ways out** are the capabilities it holds that have `egress`.

Once a release carries `data`, every slot of that release that is not named in `core` MUST have no way out if its sensitivity is `personal` or `secret`; otherwise the release is refused with `would_leak`. Slots named in `core` are the company's own app, which the company answers for, and are not checked. A release that carries `data` MUST declare `keys` and `caps` for its slots in its manifest.

This rule judges what code declares. It doesn't follow individual values through the code. Code that is allowed both personal data and a way out is trusted with it; sections 8.4 and 10.2 limit who can be given that.

### 8.4 Directions

A direction is a named spot where people's functions may run. Its name is 1 to 32 characters of `a-z`, `0-9` and `-`, starting with a letter or digit.

| Field | Meaning | Default |
|---|---|---|
| `read` | Key prefixes a function there may ask to read | none |
| `caps` | Capabilities a function there may ask for | none |
| `egress` | The most sensitive data that may leave through a function there: `none`, `public` or `personal` | `none` |
| `max` | How many functions the direction holds, 1 to 64 | 8 |
| `after` | The company slot after which the direction's functions are shown; it MUST be a slot of the release | end |

- A release that opens a direction MUST declare `keys` and `caps` for its own slots.
- A direction MUST NOT offer a prefix whose label (8.1) is `secret`, nor a capability that returns `secret`.
- Slot names starting `fn.` and owned prefixes overlapping `fn/` are kept for functions; a release that claims one is `malformed`.

## 9. People's functions

### 9.1 The function document

Envelope type `flow/function`. Payload:

```json
{ "app": "example.workorders", "direction": "side", "id": "checklist", "seq": 2,
  "layer": "<lowercase hex SHA-256 of the WebAssembly module>", "reads": ["jobs."], "caps": [], "intent": "My own packing list" }
```

- `id` follows the direction-name rule (8.4). `seq` is a safe integer ≥ 1. `reads` and `caps` are lists of at most 64 non-empty strings. `intent`, if present, is text of at most 2000 characters. Otherwise `malformed`.
- It is signed by one person enrolled on the device (section 10.4), or by an agent; in that case the wrapper carries the grant envelope (section 11) in a field named `grant` beside `sigs`. The grant is itself signed, so it needs no cover from the function's signature.

The host MUST refuse a function, before fetching or running any of its code, unless all of these hold:

1. The signature is valid under an enrolled person's key, or under the agent key of a valid grant that covers the direction and every requested capability (`untrusted`; `expired` for a grant past its time limit).
2. `app` is the device's app (`wrong_app`).
3. A release is running and it opens `direction` (`not_open`).
4. Every prefix in `reads` starts with a prefix the direction offers, and every name in `caps` is one the direction offers (`exceeds_direction`).
5. If the function has a way out, its sensitivity is no higher than the direction's `egress` (`would_leak`).
6. If it has a way out and its sensitivity is `personal`, the person has agreed on the device to this function sending personal data out (`needs_consent`; section 10.2).
7. `seq` is higher than every `seq` this device has accepted for the same direction and id, including versions later undone or removed (`stale`); and the direction and id were not first used on this device by a different person (`untrusted`). Both facts outlive removal.
8. The direction holds fewer than `max` functions, or this is an update of one it holds (`not_open`).

Then the layer is fetched, checked by hash and against WebAssembly 1.0 (6.4), and health-checked on real state like any layer (6.3).

### 9.2 What a running function can touch

A function runs in a slot named `fn.<direction>.<id>`.

- It owns the keys under `fn/<direction>/<id>/` and can write nothing else.
- It can read its own keys and the prefixes in its `reads`. Nothing else is given to it.
- It can use the capabilities in its `caps`. Any other call is refused at run time.
- A text field it shows can only be bound to a key it owns; the host refuses writes through a field bound to any other key, and a presenter MUST NOT show it the value of a key it cannot read.
- A direction's functions are shown after the direction's `after` slot, in the order they were installed.

### 9.3 Releases and functions don't break each other

- Installing, updating, undoing or removing a function MUST NOT restart or change the company's slots.
- When a release is accepted, each installed function is checked again against rules 3 to 6. One that no longer fits is **paused** with that rule's code: its code stops, its data stays, the release goes ahead. It runs again when a later release fits it. A function MUST NOT be able to stop a release from being accepted.
- A function whose code fails while running is paused (`layer_failed`); whatever the failed call wrote is dropped; the rest of the app carries on. It stays paused until the person resumes, updates, undoes or removes it.
- A paused function can't be updated while its direction is closed (rule 3 applies to updates too).

## 10. The person's controls

All of these are local acts on the device. None needs a signature, a network or the company.

### 10.1 Undo and remove

- **Undo** puts back the version of the function that ran before the current one, and puts the function's own data back to what it was just before that update, including the stored schema number. So an undo works across a change of data format. Undoing the first version removes the function and its data.
- **Remove** stops the function and deletes everything under its keys.
- **Resume** starts a paused function again if it fits the running release (rules 3 to 6; consent can be given at that moment).
- An undone or removed version can't be brought back by replaying its document (rule 7).
- Undo, remove or resume of a function the device doesn't hold is refused with `not_open`.

### 10.2 Consent

Rule 6 is satisfied only by an answer the host's surroundings collected from the person on the device for that function. If a release later makes an installed function need consent it never got, the function is paused (`needs_consent`) until the person gives it.

### 10.3 The record

The host keeps a record of every accepted change: for a release, its version and the release keys that signed it; for a function, the signing key, the person who answers for it (by key and name), the grant if any, and the stated intent; and each undo, removal, pause, resume, revocation and enrolment. The host MUST be able to report what is running now and under whose name.

### 10.4 People

Enrolling a person puts their public key and a name in the device's list of people. It is a local act; how the device knows it is really that person (a passkey, a PIN) is up to the software around the host. Forgetting a person removes their functions and those functions' data.

## 11. Grants

Envelope type `flow/grant`, signed by an enrolled person. Payload:

```json
{ "app": "example.workorders", "agent": { "suite": "p256", "pub": "<base64url>" },
  "directions": ["side"], "notAfter": 1795140000000, "caps": [] }
```

- A grant lets the agent's key sign functions for the listed directions until `notAfter` (milliseconds since 1970, required). If `caps` is present, the function may ask only for capabilities in it (`untrusted` otherwise); if absent, the direction decides alone.
- `agent.pub` MUST have its suite's length (`malformed`); a suite the host doesn't implement is `host_too_old`.
- A grant can only narrow: the function still has to pass every rule of section 9.1 as if the person had signed it. The person who signed the grant is recorded as answering for the function.
- A device with no trustworthy clock MUST refuse every grant (`untrusted`), because it can't judge the time limit. The person can still sign directly.
- The person can revoke a grant on the device. A grant's end stops new changes; functions already installed under it stay until the person undoes or removes them.
- A grant's id is `"sha256:" + hex(SHA-256("grant" ‖ 0x00 ‖ payload bytes))`.

## 12. Elements

A layer's view is a tree of elements (LLP section 8). So that a screen, a terminal, a voice and an AI agent all present the same view the same way, the meaning of each element kind is fixed here.

| Kind | Role | Name | State and action |
|---|---|---|---|
| `col`, `row`, `card` | group | none | its children, in order |
| `heading` | heading | its text | level: attribute `level`, 1 to 6, default 1 |
| `label`, `big` | text | its text | `big` is emphasised |
| `input` | text field | attribute `placeholder` | value: the state key in `bind`; `submit` names the action that Enter performs |
| `button` | button | its text | action: attribute `id` |
| `toggle` | switch | its text | on when attribute `on` is `1`; action: attribute `id` |
| any other kind | group | none | its children, in order |

- The last row is the tolerance rule for views: a kind a host doesn't know still shows its contents.
- A presenter MUST NOT fetch anything named by a view.
- A presenter that draws a screen MUST keep an element that is still present across a render as the same on-screen control, so that text being typed, focus, caret and selection survive a swap of the code behind it. Text typed into a field MUST be shown from the host's live value, which is ahead of stored state while a swap is in flight.
- An agent's tools are exactly the buttons and switches on screen. A text field whose `submit` names a button is that tool's input. An agent can do through them what the person can do by hand and nothing more.

## 13. Offline install

A device MUST be able to accept or refuse keyrings and releases from files alone. A bundle is a directory with `keyrings/*.json` (applied in file-name order), `release.json`, and `blobs/<sha256>`. Nothing in a bundle is trusted for being there: every file goes through the checks above.

## 14. Conformance

### 14.1 Levels

A host claims a spec version and one or more levels. Each level is proven by vector sets, listed in [`conformance/LEVELS.json`](conformance/LEVELS.json):

| Level | Covers | Vector sets (FLOW 0.1) |
|---|---|---|
| `verifier` | sections 2 to 5: envelope, suites, keyring, release verification | `capsule-a1`, `signatures-0.1` (62 checks) |
| `device` | everything in `verifier`, plus sections 6 to 11: version numbers, WebAssembly 1.0, labels and directions, functions, undo, remove, resume, pausing, grants | `capsule-a1`, `signatures-0.1`, `functions-0.1` (143 checks) |

Sections 12 and 13 are tested by the reference host's own tests (`test/present.mjs`, `test/offline.mjs`), not yet by shared vectors.

### 14.2 Claiming a level

- A host states its claim in code: the spec version and the levels. The reference hosts do so in `src/conformance.js` (JavaScript, `verifier` + `device`) and `go/flow/conformance.go` (Go, `verifier`).
- A host MAY call itself "FLOW 0.1 conformant at level L" only if its runner passes **every vector of every set** of L, and every frozen set matches its `LOCK.json`. A runner MUST fail when the claim names a spec version or level that `LEVELS.json` doesn't define.
- A runner doesn't run the sets of levels the host doesn't claim.

### 14.3 Vector sets

- A vector is a JSON file: `name`, `about`, `now` (milliseconds since 1970), optional `device` (`clock`: `trusted` or `untrusted`; `capabilities`: names of capabilities that exist and do nothing), and `steps`. Each step has an `op` and an `expect`: `ok` or a refusal code. Two conforming hosts MUST give the same `expect` for every step.
- Verifier ops: `trust` (first keyring, optional `pin`), `keyring`, `release` (verification only, optional `clock` and `now`).
- Device ops: `trust` (start a device with this keyring), `keyring`, `apply` (section 6; optional `paused`, the exact list of functions that release pauses, by `slot` and `code`), `enrol` (`suite`, `pub`, `name`), `function` (section 9; `consent: true` means the person agreed on the device), `undo`, `remove`, `resume` (by `slot`), `revoke` (by grant id), `dispatch` (an action on a slot), and `check`, whose expect is `ok` when the device reports exactly the listed `functions` (by slot, with `seq`, `state` `running` or `paused`, and pause `code`), the listed state values (`kv`, `null` meaning absent), and the running company `release` version. A step MAY carry its own `now`.
- Layer bytes are in the set's `blobs/<sha256>.wasm`. A layer a vector names that isn't there can't be fetched.
- A **frozen** set has a `LOCK.json` with the SHA-256 of every file. A frozen set MUST NOT change. Every later spec version MUST keep passing every frozen set, unless a document opts into new behaviour with a name in `requires`. New behaviour gets new vectors in a new set.

## 15. Refusal codes

| Code | Meaning |
|---|---|
| `malformed` | the document can't be read, or breaks a structural rule |
| `wrong_type` | a valid envelope of another document kind than expected |
| `untrusted` | the signatures don't meet the policy, or the signer isn't who may sign this |
| `host_too_old` | needs a feature, envelope format or suite this host doesn't implement |
| `weak_root` | a keyring whose root has no quantum-safe group |
| `stale` | not newer than what the device holds |
| `wrong_app` | signed for another app |
| `expired` | past its time limit, on a device whose clock is trusted |
| `bad_version` | a release whose version or epoch can't be used |
| `not_wasm_1` | a layer using WebAssembly features beyond 1.0 |
| `not_open` | no such open direction, no release yet, the direction is full, or no such function |
| `exceeds_direction` | a function asking for data or capabilities its direction doesn't offer |
| `would_leak` | code that could carry labelled data off the device above the allowed ceiling |
| `needs_consent` | allowed by the company, but the person hasn't agreed |
| `layer_failed` | code failed its health check or while running |
| `held` | (draft 0.2, section 20.4) the installer has changes on hold on this device; a release is kept until the hold ends |
| `storage` | (draft 0.2, section 18) the device's kept state can't be read or doesn't pass its checks; the host won't start on it |

Codes from the LLP stage (section 6.3) pass through unchanged, in particular `blob` (a layer that can't be fetched or doesn't match its hash). Two conforming hosts MUST give the same code for the same input.

## 16. Versions

- **This spec** has a version `MAJOR.MINOR`, shown at the top. **Wire numbers** are separate: the envelope's `flow: 1`, `keyring: N`, and LLP's own numbers change only when old hosts must refuse new documents, and never because the spec's version changed.
- While the major number is 0, the spec is a draft. A new minor version (0.2, 0.3) adds or changes rules and comes with new vector sets; it MUST keep passing every frozen set (14.3). Corrections that don't change what a host must do (wording, examples, typos) keep the version and are listed in the change history.
- 1.0 is cut only when the project owner decides the spec is stable, not because of the size or number of changes.
- Each spec version is tagged in git as `spec-v<version>`. How the repository's own releases are numbered is in [VERSIONING.md](VERSIONING.md).

## 17. Not in FLOW 0.1

- Path B: a person's function going to everyone with the company's signature.
- Keeping people, functions and the record across a restart, path C (a person's functions following them to their other devices), and step A2 (continuity on screen, the busy flag, the installer's hold, "what is this?" and "my changes"). They are drafted in sections 18 to 20 for FLOW 0.2 and built in the reference host, but are not part of 0.1 conformance and have no shared vectors yet.
- Cost budgets for functions, names for the company's keys in the record, more element kinds (images, navigation; lists and sliders are drafted in section 20).
- Following individual values through code (section 8.3 says what is checked instead).
- Shared vectors for sections 12 and 13, and a second implementation of the `device` level.

## 18. Draft for 0.2: keeping state across a restart

A host that runs on a device that can be switched off SHOULD keep its state in storage, so that a restart loses nothing. When it does, these rules apply.

### 18.1 What is kept

The keyring documents accepted after the first (section 4.2), the running release document and when it was accepted, the people enrolled, every installed function with its whole undo history (each version's document, when it was accepted, the person's consent, and the function's data as it was just before that version), each function's pause state and whether it is for this device or for all of the person's devices (section 19), the replay counters of rule 7 (including those of removed functions), revoked grants and when they were revoked, each person's latest set (section 19), the record (section 10.3), the app's state, and the code of every layer the release or an undo history names.

### 18.2 When it is kept

- A change to what runs (a release, a keyring, installing, undoing, removing or resuming a function, a set) MUST be in storage before the host reports it as done.
- A state change made by an action MUST be in storage before the host reports the action as done. Text typed into a field SHOULD be in storage within a short time (the reference host: 20 ms) even if no action follows.
- Storage MUST be replaced atomically: after a power cut at any moment the host finds either the state before a change or the state after it, never a mix. The app's data and the functions' records are written as one unit, so a function's code and the format of its data always match.

### 18.3 Starting again

- Storage is not trusted for authority. On start the host MUST check every kept document again by its signatures, under the same rules as when it arrived: keyring updates in order from the keyring the host shipped with (an update the shipped keyring is already past is skipped), then the release, then each function version, each set. Layer code MUST match its hash.
- Time limits are judged as at the moment the device first accepted the document (a release's `expires`, a grant's `notAfter`, a revocation that came later). A function accepted under a grant that has since expired comes back, as section 11 says; the expired grant still allows nothing new.
- If anything kept fails a check, the host MUST NOT start on it and MUST NOT silently start empty. It reports `storage`. What to do then (restore a backup, reset the device) is the embedder's decision.
- The host records the restart.

### 18.4 What storage can still do

Whoever can write the device's storage can roll it back to an older copy, delete it, or enrol a person (enrolment is a local act, section 10.4). Storage can't add a company release, a keyring, or a function that wasn't signed. Resisting a rollback of the device's own storage needs a hardware counter and is outside this draft.

## 19. Draft for 0.2: a person's functions on all their devices

Change path C. The person chooses "my devices" for a function; it then appears on each of their devices where they are enrolled, through a backend that stores and relays but can't sign.

### 19.1 The set

Envelope type `flow/set`, signed by one person. Payload:

```json
{ "app": "example.workorders", "person": { "suite": "p256", "pub": "<base64url>" }, "seq": 7,
  "functions": [ "<flow/function envelope>", "<flow/function envelope>" ] }
```

- `functions` lists, as whole function envelopes (section 9.1), every function that should be on all of the person's devices, at most 256. Each is signed by the person or by an agent under the person's grant, exactly as for a local install.
- `person` is the key that signs the set; its kid MUST be the signer's.
- `seq` rises with every new set from that person.

### 19.2 On the device

The host MUST refuse a set unless it is signed by a person enrolled on the device (`untrusted`), is for the device's app (`wrong_app`), and its `seq` is higher than the last set the device accepted from that person (`stale`). Then it keeps the set and, for each function in it:

1. The function is checked exactly as a local install (section 9.1, rules 1 to 8). A function signed for another person is skipped with `untrusted`.
2. If the device already accepted this `seq` or a higher one for that direction and id, nothing changes. This includes a version the person undid or removed on this device alone: that stays until a newer version arrives.
3. If the function's code, reads and capabilities equal the version this device ran just before the current one, the device undoes the current version (section 10.1, data included) and records the newer `seq`. This is how an undo made on another device reaches this one.
4. Otherwise it is installed. Consent (rule 6) is asked on this device; until the person agrees here, the function waits. A function for a direction this device's release doesn't open, or that doesn't fit it, waits too, and is tried again on every later release.

A function from an earlier set of that person that is no longer listed is removed, with its data. Functions the person installed for this device only are never touched by a set.

Each device keeps its own data for a function; a set carries code, not data.

### 19.3 The backend

A relay stores each person's latest set and the layers by hash and passes them on. It MUST NOT hold a key any device trusts. Because every check happens on the device, a relay can't add, change or widen a function, can't move a device to an older set, and can't put one person's functions on a device where that person isn't enrolled. It can withhold: a device knows only the sets it was given. The host SHOULD show, in the person's list of changes, the `seq` and time of the latest set it holds, so a person can see that a device is behind.

The reference relay (`src/relay.js`) offers `PUT`/`GET /v1/<app>/sets/<kid>` (with a long poll, `?after=<seq>&wait=<seconds>`) and `PUT`/`GET /v1/blobs/<sha256>`. The HTTP interface is not normative.

### 19.4 Refusal codes

`storage` (section 18.3) is added. Sets use the existing codes.

## 20. Draft for 0.2: continuity on screen, busy, hold, and "what is this?"

### 20.1 Element identity

Any element MAY carry the attribute `key`, a string. Among its siblings, an element's identity is its kind plus its `key`; without a `key` it is its kind plus what it is bound to or does (`bind` for a field or slider, `id` for a button or switch), and its place. A presenter that draws a screen MUST keep an element with the same identity as the same on-screen control across renders, also when siblings are added or removed around it, so that focus, caret, scroll position and a drag in progress survive a swap. A layer that draws a long or changing list SHOULD key its items.

### 20.2 Two more element kinds

| Kind | Role | Name | State and action |
|---|---|---|---|
| `list` | list | attribute `label` | its children, in order, each one item; a presenter that draws a screen keeps its scroll position |
| `slider` | slider | attribute `label` | value: the number in the state key `bind`, from `min` (default 0) to `max` (default 100) in steps of `step` (default 1) |

- A slider writes its value the way a text field does (section 12): only to a key its slot owns, shown from the host's live value. While the person is dragging it, the presenter MUST NOT move it to the stored value.
- An agent's tool for a slider sets one number inside the range, and nothing else.
- On an 0.1 host both kinds fall under the tolerance rule: their contents still show.

### 20.3 Busy

A release MAY name a state key in `busy`. It MUST be under a prefix one of its `core` slots owns (`malformed` otherwise). While that key holds a value other than empty, `0` or absent, or while the software around the host says so, the app is **busy**: a release and a person's set (section 19) wait to be applied, so nothing swaps in the middle of a transaction. The person's own acts on the device (installing, undoing or removing a function) don't wait. The wait is capped (the reference host: 30 seconds), after which the change goes ahead. A release whose payload says `"urgent": true` doesn't wait; the claim is read before verification only to decide whether to wait, and the release is verified in full either way.

### 20.4 The installer's hold

Whoever set the device up and answers for it (for example a store's IT team) has a local switch: **hold**. While it is on, a release that passes verification is kept and not applied (`held`), a person's set is kept and not carried out, and a new function is refused with `held`; undo and remove still work. Turning the hold off applies the kept release and then the kept sets, each checked again in full; or the installer drops what was kept. The hold is recorded, survives a restart, and can't add, remove or change any trust.

### 20.5 "What is this?" and "my changes"

- For any part of the screen, the host MUST be able to say in plain words what it is and under whose name it runs: for the company's part, the release and the keys that signed it; for a function, its stated intent, the person who answers for it (and the agent's grant if any), its version, whether it is for this device or all of the person's devices, its state, and what it may read and use.
- For each person, the host MUST be able to list everything they changed on the device, with one plain sentence each about its state here, and with undo and remove, and say which of their sets it holds (section 19.3).
- A screen presenter SHOULD offer both without the app's author doing anything. The reference presenter does: `present(host, root, { inspect: true })` and `presentChanges(host, root, person)`.

### 20.6 Refusal codes

`held` (section 20.4) is added.

## Change history

| Version | Date | Change |
|---|---|---|
| 0.1 | 2026-11-28 | First numbered version. Merges revisions A1 (envelope, suites, keyring, release, tolerance, WebAssembly 1.0, offline install) and B1 (labels, capabilities, directions, functions, grants, undo, elements) into one text; writes down the company's version rules (6.2) from the reference host; adds conformance levels, the `functions-0.1` vector set and spec versioning. |
| 0.1 | 2026-11-28 | Coverage, no rule changed: new frozen set `signatures-0.1` (20 vectors) in both levels. No earlier set presented a known key's signature that doesn't verify, so a host whose check always said "valid" passed. Section 3 now says such a signature counts as missing. |
