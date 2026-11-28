import 'dart:io';
import 'dart:convert';
import 'package:flow_host/src/wasm.dart';

void main() {
  final bytes = File('/tmp/claude-0/proto/wasm/counter.wasm').readAsBytesSync();
  late WasmInstance inst;
  var nodes = 0;
  final kv = <String, double>{};
  String str(int p, int l) => utf8.decode(inst.memory!.bytes.sublist(p, p + l));
  final imports = <String, Object>{
    'env.abort': (List<Object> a) => throw WasmTrap('abort'),
    'llp.ui_begin': (List<Object> a) { nodes++; return null; },
    'llp.ui_attr': (List<Object> a) => null,
    'llp.ui_text': (List<Object> a) { nodes++; return null; },
    'llp.ui_end': (List<Object> a) => null,
    'llp.kv_set_n': (List<Object> a) { kv[str(a[0] as int, a[1] as int)] = a[2] as double; return null; },
    'llp.kv_get_n': (List<Object> a) => kv[str(a[0] as int, a[1] as int)] ?? a[2],
    'llp.ev_id': (List<Object> a) => 0,
  };
  final sw = Stopwatch()..start();
  final m = WasmModule(bytes);
  inst = WasmInstance(m, imports);
  print('instantiate ${sw.elapsedMicroseconds}us');
  sw.reset();
  for (var i = 0; i < 1000; i++) { inst.call('llp_view'); }
  print('1000 views ${sw.elapsedMilliseconds}ms nodes=$nodes');
  final lb = File('/tmp/claude-0/proto/wasm/loop.wasm').readAsBytesSync();
  final li = WasmInstance(WasmModule(lb), {'llp.now': (List<Object> a) => 0.0});
  sw.reset(); print('fib(25)=${li.call('fib', [25])} ${sw.elapsedMilliseconds}ms');
  li.deadlineUs = li.clock.elapsedMicroseconds + 100000;
  sw.reset();
  try { li.call('llp_view'); } on WasmTrap catch (e) { print('loop: $e after ${sw.elapsedMilliseconds}ms'); }
}
