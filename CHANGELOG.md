# Changelog

All notable changes to FLOW. Versions follow [VERSIONING.md](VERSIONING.md): `0.x` until the spec is stable, patch bumps for small changes.

## [Unreleased]

### Added
- `create-flow-live` (in `create/`): start a new app on FLOW in one command, `npm create flow-live my-app` once published, or `npx github:nik190799/flow create my-app` (new `flow create` command). The app has a live dev loop (save, sign, swap in place with typed text kept), an owner-opened spot with example functions signed by a person and by an AI agent under a grant, numbered signed releases with rollback, and its own `npm run bar`. `npm run test:create` runs it end to end and a `create` CI job runs that.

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
