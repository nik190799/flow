// Checks the conformance vectors can't see: the vectors never present a known key with a bad
// signature, so a host whose verify() always said yes would still pass them. These tests make sure
// both suites really verify, and that the sandbox limits hold.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:flow_host/flow_host.dart';
import 'package:flow_host/src/envelope.dart';
import 'package:flow_host/src/llp.dart';
import 'package:test/test.dart';

final conf = '${Directory.current.parent.parent.path}/conformance';
Map vector(String set, String name) => jsonDecode(File('$conf/$set/$name.json').readAsStringSync()) as Map;

Map<String, Object?> tamper(Map doc, String kid) {
  final d = jsonDecode(jsonEncode(doc)) as Map<String, Object?>;
  for (final s in (d['sigs'] as List).cast<Map>()) {
    if (s['kid'] == kid) {
      final b = B64u.dec(s['sig']);
      b[b.length ~/ 2] ^= 1;
      s['sig'] = B64u.enc(b);
    }
  }
  return d;
}

void main() {
  final trustOk = vector('capsule-a1', '01-trust-ok');
  final doc = (trustOk['steps'] as List).first['doc'] as Map;
  final u = unwrap(doc, keyringType);
  final payload = jsonDecode(utf8.decode(u.payload)) as Map;
  final keys = (payload['keys'] as Map).cast<String, Map>();
  PubKey? lookup(String kid) => keys[kid] == null ? null : PubKey(keys[kid]!['suite'] as String, B64u.dec(keys[kid]!['pub']));

  test('every signature on a real keyring verifies, in both suites', () {
    final ok = validSigners(u, lookup);
    expect(ok.values.toSet(), {'p256', 'slh-dsa-sha2-128s'});
    expect(ok.length, u.sigs.length);
  });

  test('one flipped bit in any signature makes it invalid, in both suites', () {
    for (final s in u.sigs) {
      final bad = unwrap(tamper(doc, s.kid), keyringType);
      expect(validSigners(bad, lookup).containsKey(s.kid), isFalse, reason: '${keys[s.kid]!['suite']} accepted a tampered signature');
    }
  });

  test('a keyring whose quantum-safe root signature is tampered is refused', () {
    final slh = u.sigs.firstWhere((s) => keys[s.kid]!['suite'] == 'slh-dsa-sha2-128s');
    expect(() => trustFirstKeyring(tamper(doc, slh.kid)), throwsA(isA<FlowError>().having((e) => e.code, 'code', 'untrusted')));
    expect(trustFirstKeyring(doc).app, isNotEmpty);
  });

  test('a person key held on the device signs functions that verify, and only those', () {
    final k = P256Key.generate();
    final env = seal('flow/function', {'app': 'x'}, [k]);
    final w = unwrap(env, 'flow/function');
    PubKey? me(String kid) => kid == k.kid ? PubKey('p256', k.pub) : null;
    expect(validSigners(w, me).keys, [k.kid]);
    final other = P256Key.generate();
    PubKey? them(String kid) => kid == k.kid ? PubKey('p256', other.pub) : null;
    expect(validSigners(w, them), isEmpty);
    expect(P256Key.fromSecret(k.secret).pub, k.pub);
  });

  group('sandbox', () {
    // (module (import "llp" "ui_begin" ...)) built by hand: memory, and a view that loops forever.
    Uint8List module(List<int> viewBody, {int memPages = 1}) {
      List<int> sec(int id, List<int> c) => [id, ...leb(c.length), ...c];
      List<int> str(String s) => [...leb(s.length), ...utf8.encode(s)];
      final type = sec(1, [1, 0x60, 0, 0]);
      final func = sec(3, [1, 0]);
      final mem = sec(5, [1, 0, ...leb(memPages)]);
      final exp = sec(7, [2, ...str('memory'), 2, 0, ...str('llp_view'), 0, 0]);
      final body = [0, ...viewBody, 0x0b];
      final code = sec(10, [1, ...leb(body.length), ...body]);
      return Uint8List.fromList([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...type, ...func, ...mem, ...exp, ...code]);
    }

    test('a layer stuck in a loop is cut off at its time limit', () {
      final stuck = module([0x03, 0x40, 0x0c, 0x00, 0x0b]); // loop br 0 end
      final l = Layer.load('x', stuck, const LlpLimits(callMs: 50, firstCallMs: 50), null);
      final sw = Stopwatch()..start();
      expect(() => l.call('llp_view', (_) => null), throwsA(isA<LayerError>().having((e) => e.message, 'message', contains('time limit'))));
      expect(sw.elapsedMilliseconds, lessThan(500));
    });

    test('a layer may not grow memory past its cap, nor start above it', () {
      // memory.grow 600 pages from a 1-page memory: refused (-1), the layer keeps running.
      final grow = module([0x41, ...sleb(600), 0x40, 0x00, 0x1a]);
      final l = Layer.load('x', grow, const LlpLimits(memoryMb: 32), null);
      l.call('llp_view', (_) => null);
      expect(l.inst.memory!.pages, 1);
      expect(() => Layer.load('x', module([], memPages: 1000), const LlpLimits(memoryMb: 32), null), throwsA(isA<LayerError>()));
    });

    test('post-1.0 features are refused by name', () {
      final signExt = module([0x41, 0x01, 0xc0, 0x1a]); // i32.extend8_s
      expect(wasm1Problem(signExt), contains('sign extension'));
      expect(wasm1Problem(module([0x01])), isNull);
    });

    test('numbers read as strings look the same as in JavaScript', () {
      expect([jsNumber(1.0), jsNumber(0.5), jsNumber(1e21), jsNumber(-0.0), jsNumber(1.5e-7), jsNumber(123456789012345680000.0)], ['1', '0.5', '1e+21', '0', '1.5e-7', '123456789012345680000']);
    });
  });
}

List<int> leb(int n) {
  final out = <int>[];
  do {
    var b = n & 0x7f;
    n >>= 7;
    if (n != 0) b |= 0x80;
    out.add(b);
  } while (n != 0);
  return out;
}

List<int> sleb(int n) {
  final out = <int>[];
  while (true) {
    final b = n & 0x7f;
    n >>= 7;
    if ((n == 0 && b & 0x40 == 0) || (n == -1 && b & 0x40 != 0)) {
      out.add(b);
      return out;
    }
    out.add(b | 0x80);
  }
}
