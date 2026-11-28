# Changelog

All notable changes to FLOW. Versions follow [VERSIONING.md](VERSIONING.md): `0.x` until the spec is stable, patch bumps for small changes.

## [Unreleased]

### Added (step A2)
- Element identity by `key`, and two element kinds, `list` and `slider` (draft for FLOW 0.2, SPEC.md section 20). The page presenter keeps keyed elements as the same nodes, keeps scroll positions, and doesn't fight a slider being dragged. Text, speech and agent presenters know both kinds; an agent's slider tool sets one number inside the range.
- Busy: a release names a state key its core code owns (`busy`); releases and sets wait while it is set, up to `busyMaxMs`, unless `urgent`. `host.setBusy()` for the embedder.
- The installer's hold: `host.setHold(on, { by })`. Releases and sets are kept, new functions refused with `held`, undo and remove still work; turning it off applies what was kept. Survives a restart.
- "What is this?" and "my changes": `host.inspectSlot()`, `host.myChanges()`, and in the page presenter `present(host, root, { inspect: true })` and `presentChanges(host, root, person)`.
- Proof 4 of the plan: `bar/a2-soak.mjs` swaps the app once a second while Chromium types, scrolls a 300-row list and drags a slider (`npm run proof:a2` runs it for ten minutes); `test/a2.mjs` (30 checks).

### Added
- `create-flow-live` (in `create/`): start a new app on FLOW in one command, `npm create flow-live my-app` once published, or `npx github:nik190799/flow create my-app` (new `flow create` command). The app has a live dev loop (save, sign, swap in place with typed text kept), an owner-opened spot with example functions signed by a person and by an AI agent under a grant, numbered signed releases with rollback, and its own `npm run bar`. `npm run test:create` runs it end to end and a `create` CI job runs that.
- Conformance: new frozen set `conformance/signatures-0.1` (20 vectors) in both FLOW 0.1 levels. Signatures by known keys that don't verify (one flipped bit, truncated, zeroed, or valid over other bytes), for P-256 and SLH-DSA, on first keyrings, keyring changes and releases. No earlier vector had one, so a host whose signature check always said "valid" passed all 122 checks; it now fails 17 of these 20. Found by the Dart host's mutation testing.
- Restart-safe storage (draft for FLOW 0.2, SPEC.md section 18). `FlowHost.create({ storage })` keeps trust, the release, people, functions with their undo history, replay counters, grants, sets, the record, the app's state and layer code. Every kept document is checked by its signatures again on start; a state file that doesn't check out stops the host with `storage`. Storage for a directory (`src/storage-node.js`, atomic replace with fsync), IndexedDB and memory (`src/storage.js`).
- A person's functions on all their devices, change path C (draft for FLOW 0.2, SPEC.md section 19): the signed `flow/set` document, `host.syncSet()`, `host.resync()`, undo and remove that reach every device, a reference relay (`src/relay.js`, `npm run relay`) and `followPerson()` to follow a person's set with a long poll.
- Tests: `test/restart.mjs`, `test/sync.mjs`, and `test/crash.mjs`, which kills a running host with SIGKILL at random moments and checks nothing it reported as saved is lost (`npm run test:crash` for 40 rounds).

## [0.1.0] - 2026-11-28

First numbered release. Spec: FLOW 0.1. Tested with LLP at commit `d14ebf9`.

### Spec
- SPEC.md: the whole normative spec as one text, version 0.1. Merges revisions A1 and B1, writes down the company's version rules (section 6.2), and adds conformance levels (section 14) and spec versioning (section 16). SPEC-A1.md and SPEC-B1.md stay as design notes.

### Conformance
- New frozen vector set `conformance/functions-0.1`: 80 device vectors with their layers, covering releases with labels and directions, version numbers, WebAssembly 1.0, people's functions, undo and remove, pausing, consent and grants.
- `conformance/LEVELS.json`: the levels a host may claim (`verifier`, `device`) and the sets that prove each.
- Each host declares the spec version and levels it passes (`src/conformance.js`, `go/flow/conformance.go`); both runners run exactly the claimed levels and check every frozen set against its `LOCK.json`.

### Versioning
- VERSIONING.md, this changelog, `tools/check-versions.mjs` (part of `npm test`) and a `release` workflow that tags and publishes a GitHub Release when a new version reaches main.

### Earlier work in this release
- Revision A1 (#1): signed envelope, keyring with quantum-safe root keys, tolerance rules, offline install, no-clock mode, WebAssembly 1.0 check, Go verifier, frozen `capsule-a1` vectors.
- The bar (#2): seven checks against an ordinary web app and against FLOW.
- Revision B1 (#3): directions, data labels, people's functions, grants, undo and remove, pausing, element meanings and four presenters, the work-orders reference app.
- README, diagrams and citation (#4, #6), the FLOW paper and its benchmarks (#5), tidy-ups (#7).

[Unreleased]: https://github.com/nik190799/flow/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/nik190799/flow/releases/tag/v0.1.0
