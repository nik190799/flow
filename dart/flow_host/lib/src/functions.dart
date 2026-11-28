// Directions, data labels, people's functions and grants (SPEC.md sections 8, 9 and 11).
// Everything here is a pure check; FlowHost (host.dart) holds the state and applies the result.
import 'dart:typed_data';
import 'bytes.dart';
import 'envelope.dart';
import 'errors.dart';
import 'json.dart';
import 'keyring.dart';
import 'suites.dart';

const functionType = 'flow/function';
const grantType = 'flow/grant';
const fnKeys = 'fn/';
const fnSlots = 'fn.';
const _level = {'none': 0, 'public': 1, 'personal': 2, 'secret': 3};
const _levelNames = ['none', 'public', 'personal', 'secret'];
final idRe = RegExp(r'^[a-z0-9][a-z0-9-]{0,31}$');
final hashRe = RegExp(r'^[0-9a-f]{64}$');

bool _overlaps(String a, String b) => a.startsWith(b) || b.startsWith(a);

List<String> _prefixes(Object? v, String what, bool present) {
  if (!present) return const [];
  if (v is! List || v.length > 64 || !v.every((p) => p is String && p.isNotEmpty && p.length <= 256)) refuse('malformed', '$what must be a list of up to 64 key prefixes');
  return v.cast<String>();
}

List<String> _names(Object? v, String what, bool present) {
  if (!present) return const [];
  if (v is! List || v.length > 64 || !v.every((p) => p is String && p.isNotEmpty && p.length <= 64)) refuse('malformed', '$what must be a list of up to 64 names');
  return v.cast<String>();
}

class CapabilityInfo {
  final bool egress;
  final String returns;
  CapabilityInfo(this.egress, this.returns);
}

class Direction {
  final List<String> read, caps;
  final String egress;
  final int max;
  final String? after;
  Direction(this.read, this.caps, this.egress, this.max, this.after);
  Map<String, Object?> toJson() => {'read': read, 'caps': caps, 'egress': egress, 'max': max, 'after': after};
}

class Policy {
  Map<String, String>? data;
  final Map<String, CapabilityInfo> capabilities = {};
  Set<String>? core;
  final Map<String, Direction> directions = {};
}

Policy readPolicy(Map<String, Object?> doc) {
  final policy = Policy();
  if (doc.containsKey('data')) {
    final d = doc['data'];
    if (d is! Map) refuse('malformed', 'data must be an object of key prefix -> label');
    policy.data = {};
    for (final e in d.entries) {
      final p = e.key as String, label = e.value;
      if (p.isEmpty || !['public', 'personal', 'secret'].contains(label)) refuse('malformed', 'data.$p must be public, personal or secret');
      if (_overlaps(p, fnKeys)) refuse('malformed', "data.$p: keys under $fnKeys belong to people's functions and can't be relabelled");
      policy.data![p] = label as String;
    }
  }
  if (doc.containsKey('capabilities')) {
    final cs = doc['capabilities'];
    if (cs is! Map) refuse('malformed', 'capabilities must be an object of name -> { egress, returns }');
    for (final e in cs.entries) {
      final c = e.value;
      if (c is! Map || (c.containsKey('egress') && c['egress'] is! bool) || (c.containsKey('returns') && !_level.containsKey(c['returns']))) {
        refuse('malformed', 'capabilities.${e.key} must be { egress: true | false, returns: none | public | personal | secret }');
      }
      policy.capabilities[e.key as String] = CapabilityInfo(c['egress'] == true, (c['returns'] as String?) ?? 'none');
    }
  }
  if (doc.containsKey('core')) policy.core = _names(doc['core'], 'core', true).toSet();
  if (doc.containsKey('directions')) {
    final ds = doc['directions'];
    if (ds is! Map) refuse('malformed', 'directions must be an object');
    final m = doc['manifest'] as Map;
    if (ds.isNotEmpty && (m['keys'] is! Map || m['caps'] is! Map)) {
      refuse('malformed', 'a release that opens directions must declare keys and caps for its own slots, so functions are kept apart from them');
    }
    for (final e in ds.entries) {
      final name = e.key as String, d = e.value;
      if (!idRe.hasMatch(name) || d is! Map) refuse('malformed', 'directions.$name is badly formed');
      final read = _prefixes(d['read'], 'directions.$name.read', d.containsKey('read'));
      final caps = _names(d['caps'], 'directions.$name.caps', d.containsKey('caps'));
      final egress = d['egress'] ?? 'none';
      if (!['none', 'public', 'personal'].contains(egress)) refuse('malformed', 'directions.$name.egress must be none, public or personal');
      final max = d['max'] ?? 8;
      if (!isSafeInt(max) || (max as num) < 1 || max > 64) refuse('malformed', 'directions.$name.max must be between 1 and 64');
      final layers = m['layers'] is Map ? m['layers'] as Map : const {};
      if (d.containsKey('after') && !(d['after'] is String && layers.containsKey(d['after']))) refuse('malformed', "directions.$name.after names a slot the release doesn't have");
      for (final p in read) {
        if (labelOf(policy, p) == 'secret') refuse('malformed', 'directions.$name offers "$p", which is labelled secret');
      }
      for (final c in caps) {
        if (_gives(policy, c) == 'secret') refuse('malformed', 'directions.$name offers the $c capability, which returns secret data');
      }
      policy.directions[name] = Direction(read, caps, egress as String, asInt(max), d['after'] as String?);
    }
  }
  return policy;
}

/// The label of everything a read prefix could reach. Data nobody labelled counts as personal.
String labelOf(Policy policy, String prefix) {
  var level = 0;
  var covered = false;
  for (final e in (policy.data ?? const <String, String>{}).entries) {
    if (!_overlaps(prefix, e.key)) continue;
    level = level > _level[e.value]! ? level : _level[e.value]!;
    if (prefix.startsWith(e.key)) covered = true;
  }
  if (!covered && level < 2) level = 2;
  return _levelNames[level];
}

bool _leaves(Policy p, String cap) => p.capabilities[cap]?.egress ?? true;
String _gives(Policy p, String cap) => p.capabilities[cap]?.returns ?? 'personal';

({String sensitivity, List<String> egress}) flowOf(Policy policy, List<String> reads, List<String> caps) {
  var sens = 0;
  for (final p in reads) {
    final l = _level[labelOf(policy, p)]!;
    if (l > sens) sens = l;
  }
  for (final c in caps) {
    final l = _level[_gives(policy, c)]!;
    if (l > sens) sens = l;
  }
  return (sensitivity: _levelNames[sens], egress: [for (final c in caps) if (_leaves(policy, c)) c]);
}

void checkReleaseFlow(Map<String, Object?> doc, Policy policy) {
  final m = doc['manifest'] as Map;
  final layers = m['layers'] is Map ? (m['layers'] as Map).keys.cast<String>().toList() : <String>[];
  final keys = m['keys'];
  for (final slot in layers) {
    if (slot.startsWith(fnSlots)) refuse('malformed', 'slot $slot: names starting "$fnSlots" are kept for people\'s functions');
    final own = (keys is Map && keys[slot] is Map && (keys[slot] as Map)['own'] is List) ? (keys[slot] as Map)['own'] as List : const [];
    for (final p in own) {
      if (p is String && _overlaps(p, fnKeys)) refuse('malformed', 'slot $slot claims "$p": keys under $fnKeys belong to people\'s functions');
    }
  }
  if (policy.data == null) return;
  for (final slot in layers) {
    if (policy.core?.contains(slot) ?? false) continue;
    if (keys is! Map) refuse('malformed', 'a release that labels data must declare keys for its slots');
    final k = (keys[slot] as Map?) ?? const {};
    final reads = <String>[...((k['own'] as List?) ?? const []).cast<String>(), ...((k['read'] as List?) ?? const []).cast<String>()];
    final mc = m['caps'];
    if (mc is! Map) refuse('malformed', 'a release that labels data must declare caps for its slots');
    final caps = ((mc[slot] as List?) ?? const []).cast<String>();
    final f = flowOf(policy, reads, caps);
    if (f.egress.isNotEmpty && _level[f.sensitivity]! >= 2) {
      refuse('would_leak', "slot $slot can read ${f.sensitivity} data and use ${f.egress.join(', ')}, which leaves the device; name it in core if that is the company's own code");
    }
  }
}

class Grant {
  final String id, person;
  final PubKey agent;
  final String agentKid;
  final List<String> directions;
  final List<String>? caps;
  final int notAfter;
  Grant(this.id, this.person, this.agent, this.agentKid, this.directions, this.caps, this.notAfter);
}

class DeviceContext {
  final String app;
  final Map<String, Person> people;
  final Policy? policy;
  final String clock;
  final int now;
  final Set<String> revoked;
  DeviceContext(this.app, this.people, this.policy, this.clock, this.now, this.revoked);
}

class Person {
  final String suite;
  final Uint8List pub;
  final String? name;
  Person(this.suite, this.pub, this.name);
}

Grant verifyGrant(Object? env, DeviceContext ctx) {
  final u = unwrap(env, grantType);
  final ok = validSigners(u, (kid) => ctx.people[kid] == null ? null : PubKey(ctx.people[kid]!.suite, ctx.people[kid]!.pub));
  if (ok.isEmpty) refuse('untrusted', "this grant isn't signed by a person enrolled on this device");
  final person = ok.keys.first;
  final doc = parseStrict(u.payload, 'grant');
  checkRequires(doc, 'grant');
  if (doc['app'] != ctx.app) refuse('wrong_app', 'grant is for ${doc['app']}');
  final agent = doc['agent'];
  if (agent is! Map || agent['suite'] is! String) refuse('malformed', 'grant.agent must be { suite, pub }');
  Uint8List pub;
  try {
    pub = B64u.dec(agent['pub']);
  } on FormatException {
    refuse('malformed', 'grant.agent.pub is not base64url');
  }
  final suite = agent['suite'] as String;
  if (!implemented(suite)) refuse('host_too_old', "grant names an agent key in the $suite suite, which this host doesn't implement");
  if (pub.length != suites[suite]!.pubBytes) refuse('malformed', 'grant.agent.pub has the wrong length');
  final directions = _names(doc['directions'], 'grant.directions', doc.containsKey('directions'));
  if (!isSafeInt(doc['notAfter'])) refuse('malformed', 'a grant must carry notAfter, in milliseconds since 1970');
  if (ctx.clock != 'trusted') refuse('untrusted', "this device has no trusted clock, so it can't check a grant's time limit; the person must sign directly");
  final notAfter = asInt(doc['notAfter']);
  if (ctx.now > notAfter) refuse('expired', 'the grant expired at ${DateTime.fromMillisecondsSinceEpoch(notAfter, isUtc: true).toIso8601String()}');
  final id = kidOf('grant', u.payload);
  if (ctx.revoked.contains(id)) refuse('untrusted', 'this grant was revoked on this device');
  return Grant(id, person, PubKey(suite, pub), kidOf(suite, pub), directions,
      doc.containsKey('caps') ? _names(doc['caps'], 'grant.caps', true) : null, notAfter);
}

class Fn {
  final String direction, id, layer;
  final int seq;
  final List<String> reads, caps;
  final String? intent;
  final String owner, signer;
  final String? grant;
  Fn(this.direction, this.id, this.seq, this.layer, this.reads, this.caps, this.intent, this.owner, this.signer, this.grant);
  String get slot => 'fn.$direction.$id';
  String get ownPrefix => 'fn/$direction/$id/';
}

class Problem {
  final String code, reason;
  Problem(this.code, this.reason);
}

class Consent {
  final List<String> caps;
  final String sensitivity;
  Consent(this.caps, this.sensitivity);
}

class Fits {
  final Problem? problem;
  final Consent? consent;
  Fits(this.problem, this.consent);
}

class VerifiedFn {
  final Fn fn;
  final Grant? grant;
  final Fits fits;
  VerifiedFn(this.fn, this.grant, this.fits);
}

VerifiedFn verifyFunction(Object? env, DeviceContext ctx) {
  final u = unwrap(env, functionType);
  Grant? grant;
  String signer, owner;
  final e = env as Map;
  if (e.containsKey('grant')) {
    grant = verifyGrant(e['grant'], ctx);
    final g = grant;
    final ok = validSigners(u, (kid) => kid == g.agentKid ? g.agent : null);
    if (!ok.containsKey(g.agentKid)) refuse('untrusted', "this function isn't signed by the agent its grant names");
    signer = g.agentKid;
    owner = g.person;
  } else {
    final ok = validSigners(u, (kid) => ctx.people[kid] == null ? null : PubKey(ctx.people[kid]!.suite, ctx.people[kid]!.pub));
    if (ok.isEmpty) refuse('untrusted', "this function isn't signed by a person enrolled on this device");
    signer = owner = ok.keys.first;
  }
  final doc = parseStrict(u.payload, 'function');
  checkRequires(doc, 'function');
  if (doc['app'] != ctx.app) refuse('wrong_app', 'function is for ${doc['app']}');
  final id = doc['id'];
  if (doc['direction'] is! String || !(id is String && idRe.hasMatch(id))) refuse('malformed', 'a function needs a direction and an id (lowercase letters, digits, dashes)');
  if (!isSafeInt(doc['seq']) || (doc['seq'] as num) < 1) refuse('malformed', 'seq must be a positive integer');
  if (doc['layer'] is! String || !hashRe.hasMatch(doc['layer'] as String)) refuse('malformed', 'layer must be a lowercase hex SHA-256');
  final reads = _prefixes(doc['reads'], 'reads', doc.containsKey('reads'));
  final caps = _names(doc['caps'], 'caps', doc.containsKey('caps'));
  if (doc.containsKey('intent') && (doc['intent'] is! String || (doc['intent'] as String).length > 2000)) refuse('malformed', 'intent must be text of at most 2000 characters');
  final direction = doc['direction'] as String;
  if (grant != null) {
    if (!grant.directions.contains(direction)) refuse('untrusted', "the grant doesn't cover the $direction direction");
    if (grant.caps != null && !caps.every((c) => grant!.caps!.contains(c))) refuse('untrusted', "the function asks for a capability its grant doesn't pass on");
  }
  final fn = Fn(direction, id, asInt(doc['seq']), doc['layer'] as String, reads, caps, doc['intent'] as String?, owner, signer, grant?.id);
  return VerifiedFn(fn, grant, fits(ctx.policy, fn));
}

/// Does a function fit the directions of a release? Used at install and on every release.
Fits fits(Policy? policy, Fn fn) {
  final d = policy?.directions[fn.direction];
  if (d == null) return Fits(Problem('not_open', 'the app has no open direction called ${fn.direction}'), null);
  for (final p in fn.reads) {
    if (!d.read.any((q) => p.startsWith(q))) return Fits(Problem('exceeds_direction', '${fn.direction} doesn\'t offer "$p"'), null);
  }
  for (final c in fn.caps) {
    if (!d.caps.contains(c)) return Fits(Problem('exceeds_direction', "${fn.direction} doesn't offer the $c capability"), null);
  }
  final f = flowOf(policy!, fn.reads, fn.caps);
  if (f.egress.isNotEmpty && _level[f.sensitivity]! > _level[d.egress]!) {
    return Fits(
        Problem('would_leak',
            "it reads ${f.sensitivity} data and uses ${f.egress.join(', ')}, which leaves the device; ${fn.direction} allows ${d.egress == 'none' ? 'nothing' : 'only ${d.egress} data'} to leave"),
        null);
  }
  final consent = f.egress.isNotEmpty && _level[f.sensitivity]! >= 2 ? Consent(f.egress, f.sensitivity) : null;
  return Fits(null, consent);
}
