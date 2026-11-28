# FLOW in Dart

Two packages that run FLOW in Flutter apps and on the Dart VM:

| Package | What it is |
|---|---|
| [`flow_host`](flow_host/) | A FLOW 0.1 device host in pure Dart, with no native code: envelopes, keyrings, releases, people's functions, grants, undo and pausing, and the LLP host underneath (manifest checks, key and capability fences, schema migration, health check, atomic swap and rollback). It claims levels `verifier` and `device` and passes all 122 conformance checks. |
| [`flow_flutter`](flow_flutter/) | Shows a FLOW app's views as Flutter widgets, in the surrounding app's own Theme. When the code behind a view is swapped while it runs, every control that is still there keeps its widget, so the text, focus and caret of a field being typed in survive the swap. |

```sh
cd dart/flow_host && dart pub get
dart test                                   # signature, sandbox and number-format tests
dart run bin/conformance.dart ../../conformance   # FLOW 0.1, verifier + device: 122 checks

cd ../flow_flutter && flutter pub get
flutter test                                # a live swap under a field being typed in; a forged release
```

To use them from an app, depend on the repo by path or by git:

```yaml
dependencies:
  flow_flutter:
    git: { url: https://github.com/nik190799/flow, path: dart/flow_flutter, ref: <commit> }
```

```dart
final host = FlowHost.create(keyring: firstKeyring, capabilities: {'haptic': (arg, slot) async => null});
await installBundle(host, release: releaseEnvelope, blob: (hash) => loadBlob(hash));
// ...
FlowView(host: host)                        // or FlowView(host: host, show: (slot) => slot == 'pulse')
```

## Why its own WebAssembly interpreter

Layers are WebAssembly 1.0. A Flutter app can't count on a native engine being available on every platform it ships to, and a layer must be stoppable when it runs too long. Two options were measured on the same layer (a full `llp_view` render), on the same machine:

| | Render time (JIT) | Render time (AOT) | Stops a stuck loop |
|---|---|---|---|
| [`wasd`](https://pub.dev/packages/wasd) 0.6.2, pure Dart | 18 ms | 0.84 ms | No: no fuel or deadline, so a loop blocks the thread |
| This interpreter (`flow_host/lib/src/wasm.dart`) | 0.25 ms | not measured | Yes: stops an infinite loop at its 100 ms limit, and caps memory pages |

Those two numbers are the interpreter alone, on a small counter layer. Through the whole host (view call, UI tree, fences), a render of the tasks app with 7 tasks takes about 1.3 ms under JIT and 1.7 ms under AOT on the same machine (`dart run bin/bench.dart`), well inside a 16 ms frame.

So `flow_host` carries its own interpreter, about 1,500 lines. It decodes and validates the whole module first, compiles each function to a flat instruction array, and checks the deadline every 2,000 backward branches or calls.

It passes the official WebAssembly 1.0 core test suite (WebAssembly/spec, tag `wg-1.0`, converted with wabt 1.0.36 `wast2json`): 18,702 assertions passed, 0 failed. 619 are skipped by design: text-format-only cases, modules that import memories or tables, and mutable global imports and exports, none of which a FLOW layer may use. To re-run it:

```sh
for f in spec/test/core/*.wast; do wast2json "$f" -o "<dir>/$(basename "$f" .wast).json"; done
dart run tool/spectest.dart <dir>
```

The interpreter uses 64-bit integers, so it runs on the Dart VM and in Flutter on Android, iOS and desktop. It does not run in Flutter on the web, where Dart integers are JavaScript numbers. A web page can use the JavaScript host instead.

## Cryptography

P-256 comes from [`pointycastle`](https://pub.dev/packages/pointycastle) and SLH-DSA-SHA2-128s from [`pqcrypto`](https://pub.dev/packages/pqcrypto) 0.4.5 (pinned), both pure Dart. A P-256 signature made in Dart verifies in the JavaScript host, and the JavaScript conformance keyrings verify in Dart.

The shared conformance vectors never present a known key with a bad signature, so a host whose verify always said yes would still pass them. `flow_host/test/host_test.dart` covers that gap: it flips one bit in each signature of a real keyring, in both suites, and expects each to fail.
