// Install from files, with no network (SPEC.md section 13). A bundle is keyring envelopes, one
// release envelope and layer bytes named by their SHA-256. Nothing in it is trusted for being there:
// keyrings and the release go through the same checks as over a network, and blobs are checked
// against their hash.
import 'dart:typed_data';
import 'errors.dart';
import 'host.dart';

final _hash = RegExp(r'^[0-9a-f]{64}$');

/// Applies [keyrings] in order, then [release]. [blob] returns the bytes named by a hash, or null.
/// Stops at the first refusal.
Future<Outcome> installBundle(FlowHost host, {List<Object> keyrings = const [], required Object release, required Future<Uint8List?> Function(String hash) blob}) async {
  for (final k in keyrings) {
    final r = await host.updateKeyring(k);
    if (!r.ok) return r;
  }
  return host.apply(release, (h) async => _hash.hasMatch(h) ? blob(h) : null);
}
