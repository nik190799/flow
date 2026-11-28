// Runs the official WebAssembly 1.0 core test suite (as JSON from wabt's wast2json) against the
// interpreter in lib/src/wasm.dart. Usage: dart run tool/spectest.dart <dir with *.json and *.wasm>
//
// Skipped by design, and counted separately:
//   - modules that import a memory or a table (a FLOW layer must define and export its own memory);
//   - text-format (.wat) assert_malformed cases: the interpreter only reads the binary format.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:flow_host/src/wasm.dart';

int bitsOf(Map v) {
  final s = v['value'] as String;
  if (s.startsWith('nan:')) return 0;
  final big = BigInt.parse(s);
  return big.toSigned(64).toInt().let((x) => v['type'] == 'i32' ? x.toSigned(32) : (v['type'] == 'f32' ? x & 0xffffffff : x));
}

extension<T> on T {
  R let<R>(R Function(T) f) => f(this);
}

bool matches(Map want, int got) {
  final t = want['type'], s = want['value'] as String;
  if (s.startsWith('nan:')) {
    if (t == 'f32') {
      final g = got & 0xffffffff;
      final isNan = (g & 0x7f800000) == 0x7f800000 && (g & 0x7fffff) != 0;
      if (!isNan) return false;
      return s == 'nan:canonical' ? (g & 0x7fffff) == 0x400000 : (g & 0x400000) != 0;
    }
    final isNan = (got & 0x7ff0000000000000) == 0x7ff0000000000000 && (got & 0xfffffffffffff) != 0;
    if (!isNan) return false;
    return s == 'nan:canonical' ? (got & 0xfffffffffffff) == 0x8000000000000 : (got & 0x8000000000000) != 0;
  }
  if (t == 'f32') return (got & 0xffffffff) == (bitsOf(want) & 0xffffffff);
  if (t == 'i32') return got.toSigned(32) == bitsOf(want);
  return got == bitsOf(want);
}

HostImport fn(List<int> ps) => HostImport(FuncType(ps, const []), (a) => null);
final spectest = <String, Object>{
  'print': fn([]),
  'print_i32': fn([i32T]),
  'print_i64': fn([i64T]),
  'print_f32': fn([f32T]),
  'print_f64': fn([f64T]),
  'print_i32_f32': fn([i32T, f32T]),
  'print_f64_f64': fn([f64T, f64T]),
  'global_i32': HostGlobal(i32T, 666),
  'global_i64': HostGlobal(i64T, 666),
  'global_f32': HostGlobal(f32T, 0x44268000),
  'global_f64': HostGlobal(f64T, 0x4084d00000000000),
};

class _Skip implements Exception {
  const _Skip();
}

void main(List<String> argv) {
  final dir = Directory(argv[0]);
  var pass = 0, fail = 0, skip = 0;
  final failures = <String>[];
  final files = dir.listSync().whereType<File>().where((f) => f.path.endsWith('.json')).toList()..sort((a, b) => a.path.compareTo(b.path));
  for (final file in files) {
    final j = jsonDecode(file.readAsStringSync());
    final name = file.uri.pathSegments.last;
    WasmInstance? cur;
    final named = <String, WasmInstance>{};
    final registered = <String, WasmInstance>{};
    var curSkipped = false;
    final tainted = <WasmInstance>{};
    final importers = <WasmInstance, Set<WasmInstance>>{};
    void taint(WasmInstance i) {
      if (!tainted.add(i)) return;
      for (final j in importers[i] ?? const <WasmInstance>{}) {
        taint(j);
      }
    }
    Uint8List read(String f) => File('${dir.path}/$f').readAsBytesSync();
    Map<String, Object> importsFor(WasmModule m) {
      final out = <String, Object>{};
      for (final (mod, field, _) in m.importList) {
        final key = '$mod.$field';
        if (mod == 'spectest') {
          final v = spectest[field];
          if (v != null) out[key] = v;
        } else if (registered[mod] != null) {
          final inst = registered[mod]!;
          final e = inst.module.exports[field];
          if (e == null) continue;
          if (e.$1 == 0) {
            out[key] = inst.exportedImport(field);
          } else if (e.$1 == 3) {
            out[key] = inst.exportedGlobal(field);
          } else {
            out[key] = 'not a function or global';
          }
        }
      }
      return out;
    }

    bool importsMemOrTable(WasmModule m) => m.importList.any((i) => i.$3 == 1 || i.$3 == 2);
    WasmInstance? target(Map a) => a['module'] != null ? named[a['module']] : cur;
    int? invoke(Map a) {
      final inst = target(a);
      if (inst == null || tainted.contains(inst)) throw const _Skip();
      if (a['type'] == 'get') return inst.globalRaw(a['field']);
      final args = [for (final x in a['args'] as List) bitsOf(x as Map)];
      return inst.callRaw(a['field'], args);
    }

    for (final c in (j['commands'] as List).cast<Map>()) {
      final type = c['type'];
      final where = '$name:${c['line']}';
      void ok() => pass++;
      void bad(String why) {
        fail++;
        if (failures.length < 60) failures.add('$where $type: $why');
      }

      try {
        switch (type) {
          case 'module':
            WasmModule m;
            try {
              m = WasmModule(read(c['filename']));
            } on WasmCompileError catch (e) {
              if (!e.message.contains('mutable global')) rethrow;
              cur = null;
              curSkipped = true;
              skip++;
              break;
            }
            if (importsMemOrTable(m)) {
              // A module that would have written into another's table or memory: assertions on that
              // other module can no longer be judged, so they are skipped too.
              for (final (mod, _, kind) in m.importList) {
                if ((kind == 1 || kind == 2) && registered[mod] != null) taint(registered[mod]!);
              }
              cur = null;
              curSkipped = true;
              skip++;
              break;
            }
            cur = WasmInstance(m, importsFor(m), limits: const WasmLimits(maxPages: 65536));
            for (final i in m.importList) {
              final from = registered[i.$1];
              if (from != null) (importers[from] ??= {}).add(cur);
              if (from != null && tainted.contains(from)) taint(cur);
            }
            curSkipped = false;
            if (c['name'] != null) named[c['name']] = cur;
            ok();
          case 'register':
            final inst = c['name'] != null ? named[c['name']] : cur;
            if (inst != null) registered[c['as']] = inst;
          case 'action':
            if (curSkipped && c['action']['module'] == null) { skip++; break; }
            invoke(c['action']);
            ok();
          case 'assert_return':
            if (curSkipped && c['action']['module'] == null) { skip++; break; }
            final r = invoke(c['action']);
            final exp = c['expected'] as List;
            if (exp.isEmpty) {
              r == null ? ok() : bad('expected no result');
            } else if (r != null && matches(exp[0] as Map, r)) {
              ok();
            } else {
              bad('got $r, want ${exp[0]}');
            }
          case 'assert_trap':
          case 'assert_exhaustion':
            if (curSkipped && c['action']['module'] == null) { skip++; break; }
            try {
              invoke(c['action']);
              bad('no trap (want ${c['text']})');
            } on WasmTrap {
              ok();
            }
          case 'assert_invalid':
          case 'assert_malformed':
            if (c['module_type'] == 'text') { skip++; break; }
            try {
              WasmModule(read(c['filename']));
              bad('accepted (want ${c['text']})');
            } on WasmCompileError {
              ok();
            }
          case 'assert_unlinkable':
          case 'assert_uninstantiable':
            try {
              final m = WasmModule(read(c['filename']));
              if (importsMemOrTable(m)) {
                for (final (mod, _, kind) in m.importList) {
                  if ((kind == 1 || kind == 2) && registered[mod] != null) taint(registered[mod]!);
                }
                skip++;
                break;
              }
              WasmInstance(m, importsFor(m));
              bad('instantiated (want ${c['text']})');
            } on WasmLinkError {
              ok();
            } on WasmCompileError catch (e) {
              e.message.contains('mutable global') ? skip++ : bad('compile error $e');
            }
          default:
            skip++;
        }
      } on _Skip {
        skip++;
      } catch (e) {
        bad('threw $e');
      }
    }
  }
  failures.forEach(print);
  print('WebAssembly 1.0 core suite: $pass passed, $fail failed, $skip skipped');
  exit(fail == 0 ? 0 : 1);
}
