# FLOW conformance vectors

Language-neutral JSON vectors that any FLOW host can run to prove it matches [SPEC.md](../SPEC.md). The format is specified in SPEC.md section 14; this page is the practical guide.

## What is here

| Path | What |
|---|---|
| `LEVELS.json` | The spec version (0.1), the levels a host may claim, and the vector sets of each level |
| `capsule-a1/` | Frozen. 40 verifier vectors: envelope, suites, keyring, release |
| `signatures-0.1/` | Frozen. 20 verifier vectors: signatures by known keys that don't verify (a flipped bit, a truncated or zeroed signature, a valid signature over other bytes), in both suites, on keyrings and releases |
| `functions-0.1/` | Frozen. 80 device vectors, and the layers they use in `blobs/<sha256>.wasm` |
| `runner.mjs`, `run-js.mjs` | The JavaScript runner (`npm run conformance`) |
| `../go/cmd/flow-conformance` | The Go runner (`npm run test:go`) |
| `gen.mjs`, `gen-signatures.mjs`, `gen-functions.mjs` | The generators. Without `--freeze` they write scratch sets (`vectors/`, `scratch-signatures/`, `scratch-functions/`) that are not committed |

A frozen set has a `LOCK.json` with the SHA-256 of every file in it. A frozen set never changes; new behaviour gets a new set, and every later spec version still passes the old ones.

## Writing a runner for a new host

1. State your claim in code: spec `0.1` and the levels you implement (`verifier`, or `verifier` + `device`).
2. Read `LEVELS.json`. Refuse to run if your spec version isn't the one it names, or you claim a level it doesn't define.
3. For each set of each claimed level: check every file against `LOCK.json` (same files, same hashes), then run every vector.
4. A vector passes when every step's outcome equals its `expect`: `ok`, or the refusal code from SPEC.md section 15.
5. Report `<host> claims FLOW 0.1, levels ...: N/N checks passed` and fail on any miss.

Verifier vectors use three ops: `trust`, `keyring`, `release`. Device vectors start a device with `trust` and then use `keyring`, `apply`, `enrol`, `function`, `undo`, `remove`, `resume`, `revoke`, `dispatch` and `check` (SPEC.md section 14.3). For device vectors, `device.capabilities` lists capabilities that exist on the device and do nothing; `device.clock` is `trusted` (default) or `untrusted`.

The two runners here are short: `runner.mjs` for JavaScript and `go/cmd/flow-conformance/main.go` for Go. Start from whichever is closer to your language.
