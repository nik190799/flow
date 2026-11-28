# Versioning

Three things in this repository carry a version. They move separately.

| What | Form | Where it lives | Git tag |
|---|---|---|---|
| The code (JS package and Go module) | `MAJOR.MINOR.PATCH`, e.g. `0.1.0` | `package.json` `version` | `v0.1.0` and, for the Go module, `go/v0.1.0` |
| The specification | `MAJOR.MINOR`, e.g. `0.1` | top of [SPEC.md](SPEC.md), `conformance/LEVELS.json`, each host's claim | `spec-v0.1` |
| Wire numbers | integers | inside documents: envelope `flow: 1`, `keyring: N` | none |

Wire numbers change only when old hosts must refuse new documents. They never change because a version above did.

## The rules

1. **Stay on 0.x.** 1.0 is cut only when the maintainer decides the spec is stable. No amount or size of changes moves a version to 1.0 on its own.
2. **Small changes are patch bumps.** A bug fix, a small improvement, docs, tests, tooling, a refactor: `0.1.0` → `0.1.1`. This is the normal case.
3. **Minor bumps are rare.** `0.1.x` → `0.2.0` only when a new spec version ships (new rules, new vector set) or when code built on this package must change to keep working.
4. **Not every pull request is a release.** Changes collect under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md). A release is cut when an iteration is worth pinning.
5. **The spec has its own number.** Wording fixes keep it. New or changed rules make it `0.2`, which comes with a new frozen vector set; every earlier frozen set must still pass.
6. **A host states the spec version and levels it passes, and the conformance runner proves it** (SPEC.md section 14). Today: the JavaScript host passes FLOW 0.1 at `verifier` + `device`; the Go host passes FLOW 0.1 at `verifier`.

## Cutting a release

1. Move the `Unreleased` notes in CHANGELOG.md under a new heading `## [0.1.1] - YYYY-MM-DD`.
2. `npm version patch --no-git-tag-version` (or `minor`, rarely) to set the same number in `package.json` and `package-lock.json`.
3. Open a pull request; `npm test` checks that the version, the changelog and the spec numbers agree (`tools/check-versions.mjs`).
4. Merge. The `release` workflow sees a version with no tag yet, tags the merge commit `v0.1.1` and `go/v0.1.1`, tags `spec-v<spec>` if that spec version is new, and publishes a GitHub Release whose notes are that version's changelog section.

## Going back to an iteration

```
git checkout v0.1.0
npm ci && npm test
```

Every release is a tag, so any past iteration can be checked out and run again. The FLOW 0.1 vectors stay in the tree for good, so a host written later can still prove it passes 0.1.

## The Live Layer Protocol

FLOW pins LLP by commit in `package.json`. LLP has its own version and tags (`v0.1.0`, ...) and its own [VERSIONING.md](https://github.com/nik190799/live-layer-protocol/blob/main/VERSIONING.md) with the same rules. Each FLOW changelog entry says which LLP it was tested with.
