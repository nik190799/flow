// The FLOW envelope (SPEC.md section 2): one wrapper for every signed document.
//   { "flow": 1, "type": "<kind>", "payload": "<base64url bytes>", "sigs": [{ "kid", "sig" }] }
// Signatures cover "FLOWv1" SP len(type) SP type SP len(payload) SP payload, never re-serialised JSON.
// Verify first, parse second.
import 'dart:convert';
import 'dart:typed_data';
import 'bytes.dart';
import 'errors.dart';
import 'suites.dart';

const envelopeVersion = 1;
const maxPayload = 1 << 20;
const maxSigs = 64;
final _typeRe = RegExp(r'^[a-z0-9][a-z0-9./-]{0,63}$');
final kidRe = RegExp(r'^sha256:[0-9a-f]{64}$');

Uint8List pae(String type, List<int> payload) {
  final t = utf8Bytes(type);
  return concat([utf8Bytes('FLOWv1 ${t.length} '), t, utf8Bytes(' ${payload.length} '), payload]);
}

class SigEntry {
  final String kid;
  final Uint8List sig;
  final Uint8List? pub;
  SigEntry(this.kid, this.sig, this.pub);
}

class Unwrapped {
  final String type;
  final Uint8List payload;
  final List<SigEntry> sigs;
  Unwrapped(this.type, this.payload, this.sigs);
}

/// Reads the wrapper, or refuses.
Unwrapped unwrap(Object? env, String? expectType) {
  if (env is! Map) refuse('malformed', 'envelope must be a JSON object');
  final f = env['flow'];
  if (!(f is num && f == envelopeVersion)) {
    if (isSafeInt(f) && (f as num) > envelopeVersion) refuse('host_too_old', 'envelope format $f; this host reads format $envelopeVersion');
    refuse('malformed', 'envelope must say flow: 1');
  }
  final type = env['type'];
  if (type is! String || !_typeRe.hasMatch(type)) refuse('malformed', 'envelope type is missing or badly formed');
  if (expectType != null && type != expectType) refuse('wrong_type', 'expected a $expectType document, got $type');
  Uint8List payload;
  try {
    payload = B64u.dec(env['payload']);
  } on FormatException {
    refuse('malformed', 'payload is not base64url');
  }
  if (payload.length > maxPayload) refuse('malformed', 'payload is over $maxPayload bytes');
  final sigs = env['sigs'];
  if (sigs is! List || sigs.length > maxSigs) refuse('malformed', 'sigs must be a list of at most $maxSigs');
  final out = <SigEntry>[];
  for (var i = 0; i < sigs.length; i++) {
    final s = sigs[i];
    if (s is! Map || s['kid'] is! String || !kidRe.hasMatch(s['kid'] as String)) refuse('malformed', 'sigs[$i] needs a kid of the form sha256:<hex>');
    Uint8List sig;
    Uint8List? pub;
    try {
      sig = B64u.dec(s['sig']);
    } on FormatException {
      refuse('malformed', 'sigs[$i].sig is not base64url');
    }
    if (s.containsKey('pub')) {
      try {
        pub = B64u.dec(s['pub']);
      } on FormatException {
        refuse('malformed', 'sigs[$i].pub is not base64url');
      }
    }
    out.add(SigEntry(s['kid'] as String, sig, pub));
  }
  return Unwrapped(type, payload, out);
}

class PubKey {
  final String suite;
  final Uint8List pub;
  PubKey(this.suite, this.pub);
}

/// The kids whose signature over (type, payload) is valid, each with its suite. Signatures by
/// unknown kids or unimplemented suites are ignored: whether they were needed is the policy's question.
Map<String, String> validSigners(Unwrapped u, PubKey? Function(String kid) lookup, [Map<String, String> extra = const {}]) {
  final msg = pae(u.type, u.payload);
  final ok = <String, String>{};
  for (final s in u.sigs) {
    if (ok.containsKey(s.kid)) continue;
    var key = lookup(s.kid);
    if (key == null && extra.containsKey(s.kid) && s.pub != null) {
      final suite = extra[s.kid]!;
      if (kidOf(suite, s.pub!) == s.kid) key = PubKey(suite, s.pub!);
    }
    if (key == null || !implemented(key.suite)) continue;
    if (suites[key.suite]!.verify(s.sig, msg, key.pub)) ok[s.kid] = key.suite;
  }
  return ok;
}

/// Wraps and signs a payload with keys held on this device (a person's own functions and grants).
Map<String, Object?> seal(String type, Object payload, List<P256Key> keys) {
  final bytes = payload is String ? utf8Bytes(payload) : (payload is List<int> ? Uint8List.fromList(payload) : utf8Bytes(jsonEncode(payload)));
  final msg = pae(type, bytes);
  return {
    'flow': envelopeVersion,
    'type': type,
    'payload': B64u.enc(bytes),
    'sigs': [
      for (final k in keys) {'kid': k.kid, 'sig': B64u.enc(k.sign(msg))},
    ],
  };
}
