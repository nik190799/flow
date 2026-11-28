import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:flow_flutter/flow_flutter.dart';
import 'package:flow_host/flow_host.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Object doc(String name) => jsonDecode(File('test/fixtures/$name').readAsStringSync()) as Object;
Future<Uint8List?> blob(String h) async {
  final f = File('test/fixtures/blobs/$h');
  return f.existsSync() ? f.readAsBytesSync() : null;
}

void main() {
  testWidgets('code swapped under a field being typed in keeps its text, focus and caret', (tester) async {
    final host = FlowHost.create(keyring: doc('keyring.json'));
    await tester.runAsync(() => installBundle(host, release: doc('release-1.json'), blob: blob));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: SingleChildScrollView(child: FlowView(host: host)))));
    await tester.pumpAndSettle();
    expect(find.text('Tasks'), findsOneWidget);

    final field = find.byType(TextField);
    await tester.tap(field);
    await tester.enterText(field, 'Buy milk');
    await tester.pump();
    final before = tester.state<EditableTextState>(find.byType(EditableText));
    expect(host.bound('main', 'draft'), 'Buy milk');

    final swapped = await tester.runAsync(() => installBundle(host, release: doc('release-2.json'), blob: blob));
    expect(swapped!.ok, isTrue, reason: swapped.reason);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.text('Tasks v2 — streamed live'), findsOneWidget);
    expect(host.version, 2);

    final after = tester.state<EditableTextState>(find.byType(EditableText));
    expect(identical(before, after), isTrue, reason: 'the field was rebuilt from nothing');
    expect(after.textEditingValue.text, 'Buy milk');
    expect(after.widget.focusNode.hasFocus, isTrue);
    expect(after.textEditingValue.selection.baseOffset, 'Buy milk'.length);

    await tester.tap(find.text('Add'));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pumpAndSettle();
    expect(find.text('Buy milk'), findsOneWidget, reason: 'the task added under the new code');
    expect(find.text('0 of 1 done'), findsOneWidget);
    host.close();
  });

  testWidgets('a forged release changes nothing on screen', (tester) async {
    final host = FlowHost.create(keyring: doc('keyring.json'));
    await tester.runAsync(() => installBundle(host, release: doc('release-1.json'), blob: blob));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: FlowView(host: host))));
    await tester.pumpAndSettle();
    final forged = jsonDecode(jsonEncode(doc('release-2.json'))) as Map<String, Object?>;
    final sig = (forged['sigs'] as List).first as Map;
    final b = B64u.dec(sig['sig'] as String);
    b[3] ^= 1;
    sig['sig'] = B64u.enc(b);
    final r = await tester.runAsync(() => installBundle(host, release: forged, blob: blob));
    expect(r!.ok, isFalse);
    expect(r.code, 'untrusted');
    await tester.pumpAndSettle();
    expect(find.text('Tasks'), findsOneWidget);
    expect(host.version, 1);
    host.close();
  });
}
