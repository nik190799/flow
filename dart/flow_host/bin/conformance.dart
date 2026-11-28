// Runs the FLOW conformance vectors against this Dart host (SPEC.md section 14).
//
// Reads conformance/LEVELS.json, refuses to run if the claim in lib/src/conformance.dart names a spec
// version or level it doesn't define, checks each frozen set against its LOCK.json, then runs every
// vector of every claimed level and fails on any miss.
//
//   dart run bin/conformance.dart [path to the flow repo's conformance/ directory]
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:flow_host/flow_host.dart';
import 'package:crypto/crypto.dart' as c;

const _deviceOps = {'apply', 'enrol', 'function', 'undo', 'remove', 'resume', 'revoke', 'dispatch', 'check'};

Future<List<String>> runVector(Map v, String blobs) async {
  final steps = (v['steps'] as List).cast<Map>();
  final device = v.containsKey('device') || steps.any((s) => _deviceOps.contains(s['op']));
  return device ? _runDevice(v, steps, blobs) : _runVerifier(v, steps);
}

int _now(Map s, Map v) => ((s['now'] ?? v['now']) as num).toInt();

Future<List<String>> _runVerifier(Map v, List<Map> steps) async {
  Keyring? kr;
  final got = <String>[];
  for (final s in steps) {
    var code = 'ok';
    try {
      switch (s['op']) {
        case 'trust':
          kr = trustFirstKeyring(s['doc'], pin: s['pin'] as String?);
        case 'keyring':
          kr = nextKeyring(kr!, s['doc']);
        case 'release':
          verifyRelease(kr!, s['doc'], clock: (s['clock'] as String?) ?? 'trusted', now: _now(s, v));
        default:
          throw StateError('unknown op ${s['op']}');
      }
    } on FlowError catch (e) {
      code = e.code;
    }
    got.add(code);
  }
  return got;
}

String _compare(FlowHost host, Map s) {
  final fns = {for (final f in host.inspect()['functions'] as List) (f as Map)['slot']: f};
  if (s['functions'] != null) {
    final want = (s['functions'] as Map).keys.toList()..sort();
    final have = fns.keys.toList()..sort();
    if (want.join(',') != have.join(',')) return 'functions ${have.isEmpty ? '(none)' : have.join(',')}';
    for (final e in (s['functions'] as Map).entries) {
      final f = fns[e.key] as Map, w = e.value as Map;
      if (w.containsKey('seq') && f['seq'] != w['seq']) return '${e.key} seq ${f['seq']}';
      if (w.containsKey('state') && f['state'] != w['state']) return '${e.key} ${f['state']}';
      final pc = (f['paused'] as Map?)?['code'];
      if (w.containsKey('code') && pc != w['code']) return '${e.key} paused ${pc ?? 'no'}';
    }
  }
  for (final e in ((s['kv'] as Map?) ?? const {}).entries) {
    final have = host.kv.get(e.key as String);
    final same = (have is num && e.value is num) ? have == e.value : have == e.value;
    if (!same) return 'kv ${e.key}=${jsonEncode(have)}';
  }
  if (s.containsKey('release') && host.version != s['release']) return 'release ${host.version}';
  return 'ok';
}

Future<List<String>> _runDevice(Map v, List<Map> steps, String blobs) async {
  Future<Uint8List?> fetchBlob(String h) async {
    if (!RegExp(r'^[0-9a-f]{64}$').hasMatch(h)) return null;
    final f = File('$blobs/$h.wasm');
    return f.existsSync() ? f.readAsBytesSync() : null;
  }

  var now = (v['now'] as num).toInt();
  FlowHost? host;
  final dev = (v['device'] as Map?) ?? const {};
  final got = <String>[];
  try {
    for (final s in steps) {
      now = _now(s, v);
      var code = 'ok';
      try {
        switch (s['op']) {
          case 'trust':
            host = FlowHost.create(
              keyring: s['doc'] as Object,
              pin: s['pin'] as String?,
              clock: (dev['clock'] as String?) ?? 'trusted',
              now: () => now,
              capabilities: {for (final c in (dev['capabilities'] as List?) ?? const []) c as String: (arg, slot) async => ''},
            );
          case 'keyring':
            code = (await host!.updateKeyring(s['doc'] as Object)).code;
          case 'apply':
            final r = await host!.apply(s['doc'] as Object, fetchBlob);
            code = r.code;
            if (r.ok && s.containsKey('paused')) {
              final p = [for (final x in r.info['paused'] as List) '${(x as Map)['slot']}:${x['code']}']..sort();
              final w = [for (final x in s['paused'] as List) '${(x as Map)['slot']}:${x['code']}']..sort();
              if (p.join(',') != w.join(',')) code = 'paused ${p.isEmpty ? '(none)' : p.join(',')}';
            }
          case 'enrol':
            host!.enrolPerson(suite: s['suite'] as String, pub: B64u.dec(s['pub']), name: s['name'] as String?);
          case 'function':
            code = (await host!.installFunction(s['doc'] as Object, fetchBlob, consent: s['consent'] == true)).code;
          case 'undo':
            code = (await host!.undoFunction(s['slot'] as String)).code;
          case 'remove':
            code = (await host!.removeFunction(s['slot'] as String)).code;
          case 'resume':
            code = (await host!.resumeFunction(s['slot'] as String, consent: s['consent'] == true)).code;
          case 'revoke':
            await host!.revokeGrant(s['grant'] as String);
          case 'dispatch':
            await host!.dispatch(s['slot'] as String, s['action'] as String, (s['value'] as String?) ?? '');
          case 'check':
            code = _compare(host!, s);
          default:
            throw StateError('unknown op ${s['op']}');
        }
      } on FlowError catch (e) {
        code = e.code;
      }
      got.add(code);
    }
  } finally {
    host?.close();
  }
  return got;
}

Future<void> main(List<String> argv) async {
  final root = argv.isNotEmpty ? argv[0] : '${File(Platform.script.toFilePath()).parent.parent.parent.parent.path}/conformance';
  final levels = jsonDecode(File('$root/LEVELS.json').readAsStringSync()) as Map;
  if (levels['spec'] != conforms.spec) {
    stderr.writeln('the host claims FLOW ${conforms.spec} but the vectors are for FLOW ${levels['spec']}');
    exit(1);
  }
  for (final l in conforms.levels) {
    if ((levels['levels'] as Map)[l] == null) {
      stderr.writeln('the host claims level "$l", which FLOW ${levels['spec']} doesn\'t define');
      exit(1);
    }
  }
  final sets = <String>{for (final l in conforms.levels) ...(((levels['levels'] as Map)[l] as Map)['sets'] as List).cast<String>()};
  var pass = 0, fail = 0;
  final sw = Stopwatch()..start();
  for (final set in sets) {
    final dir = Directory('$root/$set');
    if (!dir.existsSync()) {
      print('FAIL  $set: missing');
      fail++;
      continue;
    }
    final lockFile = File('${dir.path}/LOCK.json');
    final names = (dir.listSync().whereType<File>().map((f) => f.uri.pathSegments.last).where((f) => f.endsWith('.json') && f != 'LOCK.json').toList())..sort();
    if (lockFile.existsSync()) {
      final lock = (jsonDecode(lockFile.readAsStringSync()) as Map).cast<String, String>();
      final blobDir = Directory('${dir.path}/blobs');
      final blobs = blobDir.existsSync() ? [for (final f in blobDir.listSync().whereType<File>()) 'blobs/${f.uri.pathSegments.last}'] : <String>[];
      final files = [...names, ...blobs]..sort();
      final keys = lock.keys.toList()..sort();
      final ok = files.join(',') == keys.join(',') && files.every((f) => c.sha256.convert(File('${dir.path}/$f').readAsBytesSync()).toString() == lock[f]);
      ok ? pass++ : fail++;
      print('${ok ? 'PASS' : 'FAIL'}  $set: every file matches LOCK.json');
    }
    for (final f in names) {
      final v = jsonDecode(File('${dir.path}/$f').readAsStringSync()) as Map;
      final want = [for (final s in v['steps'] as List) (s as Map)['expect'] as String];
      List<String> got;
      try {
        got = await runVector(v, '${dir.path}/blobs');
      } catch (e) {
        got = ['threw $e'];
      }
      final ok = got.join(',') == want.join(',');
      ok ? pass++ : fail++;
      print('${ok ? 'PASS' : 'FAIL'}  $set/${v['name']}${ok ? '' : '  (want ${want.join(',')} got ${got.join(',')})'}');
    }
  }
  print('\nconformance (dart): ${conforms.host} claims FLOW ${conforms.spec}, levels ${conforms.levels.join(' + ')}: $pass/${pass + fail} checks passed in ${sw.elapsedMilliseconds} ms');
  exit(fail > 0 || pass == 0 ? 1 : 0);
}
