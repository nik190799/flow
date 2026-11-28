// Times a full render of a real layer (the tasks app, with 7 tasks) through the whole host:
// WebAssembly view call, UI tree, key and capability fences.
//   dart run bin/bench.dart                (JIT)
//   dart compile exe bin/bench.dart -o /tmp/bench && /tmp/bench ../flow_flutter/test/fixtures   (AOT)
import 'dart:convert';
import 'dart:io';
import 'package:flow_host/flow_host.dart';

Future<void> main(List<String> args) async {
  final fx = args.isNotEmpty ? args[0] : '${File.fromUri(Platform.script).parent.parent.parent.path}/flow_flutter/test/fixtures';
  Object doc(String n) => jsonDecode(File('$fx/$n').readAsStringSync()) as Object;
  final host = FlowHost.create(keyring: doc('keyring.json'));
  final r = await installBundle(host, release: doc('release-1.json'), blob: (h) async => File('$fx/blobs/$h').readAsBytesSync());
  if (!r.ok) throw StateError(r.reason);
  for (var i = 0; i < 7; i++) {
    host.setBound('main', 'draft', 'Task $i');
    await host.dispatch('main', 'add');
  }
  for (var i = 0; i < 200; i++) {
    await host.render();
  }
  const n = 2000;
  final sw = Stopwatch()..start();
  for (var i = 0; i < n; i++) {
    await host.render();
  }
  sw.stop();
  print('${(sw.elapsedMicroseconds / n / 1000).toStringAsFixed(3)} ms per render ($n renders)');
  host.close();
}
