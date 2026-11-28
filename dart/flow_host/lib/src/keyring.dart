// The trust policy (SPEC.md section 4) and releases (section 5).
import 'dart:typed_data';
import 'bytes.dart';
import 'envelope.dart';
import 'errors.dart';
import 'json.dart';
import 'suites.dart';

const keyringType = 'flow/keyring';
const releaseType = 'flow/release';

/// Features this host implements that a document may list in `requires`. FLOW 0.1 defines none.
const Set<String> features = {};

class Group {
  final String suite;
  final List<String> keys;
  final int threshold;
  Group(this.suite, this.keys, this.threshold);
}

class Keyring {
  final int number;
  final String app;
  final Map<String, PubKey> keys;
  final Map<String, List<Group>> roles;
  final String spareSuite, spareKid;
  final bool revealedSpare;
  Keyring(this.number, this.app, this.keys, this.roles, this.spareSuite, this.spareKid, {this.revealedSpare = false});
  Keyring withRevealed(bool r) => Keyring(number, app, keys, roles, spareSuite, spareKid, revealedSpare: r);
}

List<Object?> checkRequires(Map doc, String what) {
  final r = doc['requires'];
  if (!doc.containsKey('requires')) return const [];
  if (r is! List || !r.every((x) => x is String)) refuse('malformed', '$what: requires must be a list of feature names');
  final missing = r.where((x) => !features.contains(x)).toList();
  if (missing.isNotEmpty) refuse('host_too_old', "$what requires ${missing.join(', ')}, which this host doesn't implement");
  return r;
}

Keyring readKeyring(Map doc) {
  checkRequires(doc, 'keyring');
  final n = doc['keyring'];
  if (!isSafeInt(n) || (n as num) < 1) refuse('malformed', 'keyring must be a positive integer');
  final app = doc['app'];
  if (app is! String || app.isEmpty) refuse('malformed', 'keyring must name its app');
  final dk = doc['keys'];
  if (dk is! Map) refuse('malformed', 'keyring.keys must be an object of kid -> { suite, pub }');
  final keys = <String, PubKey>{};
  for (final e in dk.entries) {
    final kid = e.key as String, k = e.value;
    if (!kidRe.hasMatch(kid) || k is! Map || k['suite'] is! String) refuse('malformed', 'keys.$kid is badly formed');
    Uint8List pub;
    try {
      pub = B64u.dec(k['pub']);
    } on FormatException {
      refuse('malformed', 'keys.$kid.pub is not base64url');
    }
    final suite = k['suite'] as String;
    if (kidOf(suite, pub) != kid) refuse('malformed', "keys.$kid doesn't match its suite and public key");
    if (implemented(suite) && pub.length != suites[suite]!.pubBytes) refuse('malformed', 'keys.$kid has the wrong length for $suite');
    keys[kid] = PubKey(suite, pub);
  }
  final dr = doc['roles'];
  if (dr is! Map) refuse('malformed', 'keyring.roles must be an object');
  final roles = <String, List<Group>>{};
  for (final e in dr.entries) {
    final role = e.key as String, groups = e.value;
    if (groups is! List || groups.isEmpty) refuse('malformed', 'roles.$role must be a non-empty list of groups');
    final out = <Group>[];
    for (var i = 0; i < groups.length; i++) {
      final g = groups[i];
      final at = 'roles.$role[$i]';
      if (g is! Map || g['suite'] is! String || g['keys'] is! List || (g['keys'] as List).isEmpty) refuse('malformed', '$at must be { suite, keys, threshold }');
      final gk = g['keys'] as List;
      if (gk.toSet().length != gk.length) refuse('malformed', '$at lists a key twice');
      for (final kid in gk) {
        if (kid is! String || !keys.containsKey(kid)) refuse('malformed', "$at names $kid, which isn't in keys");
        if (keys[kid]!.suite != g['suite']) refuse('malformed', '$at is a ${g['suite']} group but $kid is ${keys[kid]!.suite}');
      }
      final t = g['threshold'];
      if (!isSafeInt(t) || (t as num) < 1 || t > gk.length) refuse('malformed', '$at.threshold must be between 1 and ${gk.length}');
      out.add(Group(g['suite'] as String, gk.cast<String>(), asInt(t)));
    }
    roles[role] = out;
  }
  for (final r in ['root', 'release']) {
    if (!roles.containsKey(r)) refuse('malformed', 'keyring must define the $r role');
  }
  final sp = doc['spare'];
  if (sp is! Map || sp['suite'] is! String || sp['kid'] is! String || !kidRe.hasMatch(sp['kid'] as String)) {
    refuse('malformed', 'keyring must commit to a spare root key: spare { suite, kid }');
  }
  if (keys.containsKey(sp['kid'])) refuse('malformed', 'the spare root key must not be an active key');
  for (final e in roles.entries) {
    for (final g in e.value) {
      if (!implemented(g.suite) && (e.key == 'root' || e.key == 'release')) refuse('host_too_old', "roles.${e.key} uses the ${g.suite} suite, which this host doesn't implement");
    }
  }
  if (!roles['root']!.any((g) => suites[g.suite]!.quantumSafe)) refuse('weak_root', 'the root role must include a quantum-safe group');
  return Keyring(asInt(n), app, keys, roles, sp['suite'] as String, sp['kid'] as String);
}

class Meets {
  final bool ok;
  final List<String> short;
  final bool spareUsed;
  Meets(this.ok, this.short, this.spareUsed);
}

Meets meets(List<Group> groups, Map<String, String> signers, [({String suite, String kid})? spare]) {
  var spareUsed = false;
  final short = <String>[];
  for (final g in groups) {
    var n = g.keys.where((kid) => signers[kid] == g.suite).length;
    if (n < g.threshold && spare != null && !spareUsed && spare.suite == g.suite && signers[spare.kid] == g.suite) {
      n++;
      spareUsed = true;
    }
    if (n < g.threshold) short.add('${g.suite} $n/${g.threshold}');
  }
  return Meets(short.isEmpty, short, spareUsed);
}

PubKey? Function(String) _lookupIn(Keyring kr) => (kid) => kr.keys[kid];

/// The first keyring a device trusts: shipped with the host or pinned by the SHA-256 of its payload.
Keyring trustFirstKeyring(Object? env, {String? pin}) {
  final u = unwrap(env, keyringType);
  if (pin != null && sha256hex(u.payload) != pin) refuse('untrusted', "this keyring doesn't match the pinned hash");
  final kr = readKeyring(parseStrict(u.payload, 'keyring'));
  final m = meets(kr.roles['root']!, validSigners(u, _lookupIn(kr)));
  if (!m.ok) refuse('untrusted', "keyring ${kr.number} isn't signed under its own root policy (${m.short.join(', ')})");
  return kr;
}

/// Moves from the keyring the device holds to the next one, or refuses.
Keyring nextKeyring(Keyring cur, Object? env) {
  final u = unwrap(env, keyringType);
  final old = meets(cur.roles['root']!, validSigners(u, _lookupIn(cur), {cur.spareKid: cur.spareSuite}), (suite: cur.spareSuite, kid: cur.spareKid));
  if (!old.ok) refuse('untrusted', 'not signed under the current root policy (keyring ${cur.number}: ${old.short.join(', ')})');
  final next = readKeyring(parseStrict(u.payload, 'keyring'));
  if (next.app != cur.app) refuse('wrong_app', 'keyring is for ${next.app}, this device runs ${cur.app}');
  if (next.number <= cur.number) refuse('stale', "keyring ${next.number} isn't newer than ${cur.number}");
  final fresh = meets(next.roles['root']!, validSigners(u, _lookupIn(next)));
  if (!fresh.ok) refuse('untrusted', 'not signed under its own new root policy (${fresh.short.join(', ')})');
  if (old.spareUsed && next.spareKid == cur.spareKid) refuse('malformed', 'the spare was revealed, so the next keyring must commit to a new spare');
  return next.withRevealed(old.spareUsed);
}

class Release {
  final String app;
  final Map<String, Object?> manifest;
  final Map<String, Object?> doc;
  final int? expires;
  final List<String> signers;
  Release(this.app, this.manifest, this.doc, this.expires, this.signers);
}

Release verifyRelease(Keyring kr, Object? env, {String clock = 'trusted', required int now}) {
  final u = unwrap(env, releaseType);
  final valid = validSigners(u, _lookupIn(kr));
  final m = meets(kr.roles['release']!, valid);
  if (!m.ok) refuse('untrusted', "release isn't signed under the release policy of keyring ${kr.number} (${m.short.join(', ')})");
  final doc = parseStrict(u.payload, 'release');
  checkRequires(doc, 'release');
  if (doc['app'] != kr.app) refuse('wrong_app', 'release is for ${doc['app']}, this device runs ${kr.app}');
  final man = doc['manifest'];
  if (man is! Map<String, Object?> || man['app'] != doc['app']) refuse('malformed', 'release.manifest must be an LLP manifest for the same app');
  int? expires;
  if (doc.containsKey('expires')) {
    if (!isSafeInt(doc['expires'])) refuse('malformed', 'expires must be milliseconds since 1970');
    expires = asInt(doc['expires']);
    if (clock == 'trusted' && now > expires) refuse('expired', 'release expired at ${DateTime.fromMillisecondsSinceEpoch(expires, isUtc: true).toIso8601String()}');
  }
  final releaseKids = {for (final g in kr.roles['release']!) ...g.keys};
  return Release(doc['app'] as String, man, doc, expires, [for (final k in valid.keys) if (releaseKids.contains(k)) k]);
}
