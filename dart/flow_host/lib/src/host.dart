// FlowHost: an LLP host whose trust decisions are made by FLOW (SPEC.md sections 6 to 11).
//
// The LLP host (llp.dart) keeps doing what LLP does: fetching layers by hash, sandboxing, staging,
// migrating, atomic swap, rollback. FLOW decides what may reach it: releases must meet the release
// policy of the device's keyring, the keyring changes only under the keyring rules, every layer stays
// within WebAssembly 1.0, and people enrolled on the device may add their own functions in the
// directions the release opened, and undo or remove them at any time.
//
// What the LLP host runs is the EFFECTIVE manifest: the company's manifest plus one slot per running
// function, each fenced into its own keys and the capabilities its direction allows. FLOW composes it
// only after every check passed, and gives the LLP host its own private rising counter as the version.
import 'dart:async';
import 'dart:typed_data';
import 'bytes.dart';
import 'errors.dart';
import 'functions.dart';
import 'keyring.dart';
import 'llp.dart';
import 'meaning.dart';
import 'suites.dart';
import 'wasm1.dart';

const _yearMs = 365 * 24 * 3600 * 1000;

class _Snap {
  final Object? schema;
  final List<MapEntry<String, Object>> keys;
  _Snap(this.schema, this.keys);
}

class _Entry {
  final Fn fn;
  final _Snap before;
  bool consented;
  _Entry(this.fn, this.before, this.consented);
}

class FnRecord {
  final Fn fn;
  bool consented;
  final List<_Entry> history;
  Problem? paused;
  FnRecord(this.fn, this.consented, this.history, this.paused);
}

class _Company {
  final int epoch, version;
  final Map<String, Object?> manifest;
  final Policy policy;
  final List<String> signers;
  _Company(this.epoch, this.version, this.manifest, this.policy, this.signers);
}

/// Called when a function would send personal data off the device: return true only if the person
/// agreed, on the device, just now.
typedef ConsentAsk = FutureOr<bool> Function(Fn fn, Consent consent);

class FlowHost {
  Keyring keyring;
  final String clock;
  final int Function() now;
  final ConsentAsk? onConsent;
  late final LlpHost llp;
  void Function(List<SlotView>)? onRender;
  void Function(LlpLog)? onLog;

  final List<Outcome> refusals = [];
  final List<Map<String, Object?>> ledger = [];
  _Company? _company;
  final Map<String, Person> people = {};
  final Map<String, FnRecord> functions = {};
  final Map<String, ({String owner, int highest})> _seqs = {};
  final Set<String> revoked = {};
  final Map<String, String> _crashed = {};
  final Map<String, ({Object value, int n})> _live = {};
  int _liveN = 0;
  List<SlotView> tree = const [];
  final StreamController<List<SlotView>> _renders = StreamController.broadcast(sync: true);

  /// Every render of the running app, for presenters. The latest one is also in [tree].
  Stream<List<SlotView>> get renders => _renders.stream;
  Future<void> _queue = Future.value();

  FlowHost._(this.keyring, this.clock, this.now, this.onConsent);

  /// A device for the app named by [keyring], its first trusted keyring (an envelope, already
  /// decoded from JSON). [pin] is the SHA-256 of its payload when the keyring came from outside the app.
  static FlowHost create({
    required Object keyring,
    String? pin,
    String clock = 'trusted',
    int Function()? now,
    Map<String, Capability> capabilities = const {},
    LlpLimits limits = const LlpLimits(),
    ConsentAsk? onConsent,
    void Function(List<SlotView>)? onRender,
    void Function(LlpLog)? onLog,
  }) {
    if (clock != 'trusted' && clock != 'untrusted') throw ArgumentError('clock is "trusted" or "untrusted"');
    final kr = trustFirstKeyring(keyring, pin: pin);
    final f = FlowHost._(kr, clock, now ?? () => DateTime.now().millisecondsSinceEpoch, onConsent);
    f.onRender = onRender;
    f.onLog = onLog;
    f.llp = LlpHost(
      app: kr.app,
      limits: limits,
      capabilities: capabilities,
      onRender: (t) {
        f.tree = t;
        f.onRender?.call(t);
        f._renders.add(t);
      },
      onLog: (e) {
        if ((e.kind == 'rollback' || e.kind == 'error') && (e.slot?.startsWith(fnSlots) ?? false)) f._crashed[e.slot!] = e.msg;
        f.onLog?.call(e);
      },
    );
    return f;
  }

  Outcome _refused(FlowError e) {
    final r = Outcome.refused(e.code, e.message);
    refusals.add(r);
    return r;
  }

  Future<T> _serial<T>(Future<T> Function() fn) {
    final r = _queue.then((_) => fn());
    _queue = r.then((_) {}, onError: (_) {});
    return r;
  }

  void _record(Map<String, Object?> entry) => ledger.add({'at': now(), ...entry});
  Map<String, Object?> who(String kid) => {'kid': kid, 'name': people[kid]?.name};

  // ---------- trust ----------

  Future<Outcome> updateKeyring(Object env) => _serial(() async {
        try {
          final next = nextKeyring(keyring, env);
          keyring = next;
          return Outcome.ok({'keyring': next.number, 'revealedSpare': next.revealedSpare});
        } on FlowError catch (e) {
          return _refused(e);
        }
      });

  void _checkVersion(Map m) {
    final v = m['version'], e = m.containsKey('epoch') ? m['epoch'] : 0;
    if (!isSafeInt(v) || (v as num) < 1) refuse('bad_version', 'version must be a positive safe integer, got $v');
    if (!isSafeInt(e) || (e as num) < 0) refuse('bad_version', 'epoch must be a non-negative safe integer, got $e');
    final vi = asInt(v), ei = asInt(e);
    if (ei > keyring.number) refuse('bad_version', 'epoch $ei is beyond the trusted keyring (${keyring.number})');
    final ce = _company?.epoch ?? 0, cv = _company?.version ?? 0;
    if (ei < ce) refuse('stale', 'stale epoch $ei < $ce');
    if (ei == ce && vi <= cv) refuse('stale', 'stale version $vi ≤ $cv');
    if (clock == 'trusted') {
      final t = now();
      final base = (ei == ce ? cv : 0) > t ? (ei == ce ? cv : 0) : t;
      if (vi > base + _yearMs) refuse('bad_version', 'version $vi is too far ahead (limit ${base + _yearMs}); it would block every later release');
    }
  }

  // ---------- what the LLP host is given ----------

  Map<String, Object?> _compose(Map<String, Object?> manifest, Policy policy, List<FnRecord> recs) {
    final m = _deepCopy(manifest) as Map<String, Object?>;
    m.remove('epoch');
    m['version'] = llp.version + 1;
    if (recs.isEmpty) return m;
    final layers = m['layers'] as Map<String, Object?>;
    final order = <String>[...((m['order'] as List?)?.cast<String>() ?? (layers.keys.toList()..sort()))];
    final keys = m['keys'] as Map<String, Object?>, caps = m['caps'] as Map<String, Object?>;
    for (final rec in recs) {
      final fn = rec.fn, slot = fn.slot, d = policy.directions[fn.direction]!;
      layers[slot] = fn.layer;
      keys[slot] = {
        'own': [fn.ownPrefix],
        'read': [...fn.reads],
      };
      caps[slot] = [...fn.caps];
      var at = d.after != null ? order.indexOf(d.after!) + 1 : order.length;
      while (at < order.length && order[at].startsWith('$fnSlots${fn.direction}.')) {
        at++;
      }
      order.insert(at, slot);
    }
    m['order'] = order;
    return m;
  }

  Future<Outcome> _push(Map<String, Object?> manifest, Policy policy, List<FnRecord> recs, BlobFetch? fetchBlob) async {
    final m = _compose(manifest, policy, recs);
    String? tooNew;
    Future<Uint8List?> fetch(String hash) async {
      final bytes = await fetchBlob?.call(hash);
      if (bytes != null) {
        final p = wasm1Problem(bytes);
        if (p != null) {
          tooNew = 'layer ${hash.substring(0, 8)} $p';
          return null;
        }
      }
      return bytes;
    }

    final r = await llp.apply(m, fetch);
    if (!r.ok && tooNew != null) return _refused(FlowError('not_wasm_1', tooNew!));
    if (!r.ok) return Outcome.refused(r.code, r.reason);
    return Outcome.ok({'ms': r.ms, 'swapped': r.swapped});
  }

  List<FnRecord> _running() => [for (final r in functions.values) if (r.paused == null) r];

  // ---------- the company's releases ----------

  /// A release. [fetchBlob] returns layer bytes by SHA-256, from the network or from files.
  Future<Outcome> apply(Object env, BlobFetch fetchBlob) => _serial(() async {
        Release rel;
        Policy policy;
        try {
          rel = verifyRelease(keyring, env, clock: clock, now: now());
          policy = readPolicy(rel.doc);
          checkReleaseFlow(rel.doc, policy);
          _checkVersion(rel.manifest);
        } on FlowError catch (e) {
          return _refused(e);
        }
        // A release can't break a person's function, and a function can't block a release.
        final verdict = <String, Problem?>{for (final e in functions.entries) e.key: _judge(policy, e.value)};
        final recs = [for (final e in functions.entries) if (verdict[e.key] == null) e.value];
        final r = await _push(rel.manifest, policy, recs, fetchBlob);
        if (!r.ok) return r;
        final epoch = rel.manifest.containsKey('epoch') ? asInt(rel.manifest['epoch']) : 0;
        _company = _Company(epoch, asInt(rel.manifest['version']), rel.manifest, policy, rel.signers);
        final paused = <Map<String, String>>[];
        for (final e in functions.entries) {
          final rec = e.value, was = rec.paused;
          rec.paused = verdict[e.key];
          if (rec.paused != null) paused.add({'slot': e.key, 'code': rec.paused!.code});
          if (rec.paused != null && was == null) _record({'kind': 'paused', 'slot': e.key, 'code': rec.paused!.code, 'reason': rec.paused!.reason});
          if (rec.paused == null && was != null) _record({'kind': 'resumed', 'slot': e.key});
        }
        _record({'kind': 'release', 'version': _company!.version, 'epoch': epoch, 'keyring': keyring.number, 'signers': rel.signers, 'layers': Map.of(rel.manifest['layers'] as Map)});
        await _settleNow();
        return Outcome.ok({...r.info, 'version': _company!.version, 'signers': rel.signers, 'paused': paused});
      });

  Problem? _judge(Policy policy, FnRecord rec) {
    final f = fits(policy, rec.fn);
    if (f.problem != null) return f.problem;
    if (f.consent != null && !rec.consented) {
      return Problem('needs_consent', "it could now send ${f.consent!.sensitivity} data out through ${f.consent!.caps.join(', ')}; the person hasn't agreed to that");
    }
    return rec.paused?.code == 'layer_failed' ? rec.paused : null;
  }

  // ---------- people ----------

  /// Enrols a person (a local act; how the device knows it is really them is the app's job).
  String enrolPerson({required String suite, required Uint8List pub, String? name}) {
    if (!implemented(suite)) throw ArgumentError('unknown suite $suite');
    if (pub.length != suites[suite]!.pubBytes) throw ArgumentError('public key has the wrong length');
    final kid = kidOf(suite, pub);
    people[kid] = Person(suite, pub, name);
    _record({'kind': 'enrol', 'person': {'kid': kid, 'name': name}});
    return kid;
  }

  /// Forgetting a person removes their functions and the data those functions stored.
  Future<bool> forgetPerson(String kid) async {
    for (final e in [...functions.entries]) {
      if (e.value.fn.owner == kid) await removeFunction(e.key);
    }
    _record({'kind': 'forget', 'person': who(kid)});
    return people.remove(kid) != null;
  }

  // ---------- a person's functions ----------

  DeviceContext _ctx() => DeviceContext(keyring.app, people, _company?.policy, clock, now(), revoked);

  _Snap _snapshot(Fn fn) {
    final p = fn.ownPrefix;
    return _Snap(llp.kv.get('__schema.${fn.slot}'), [for (final e in llp.kv.entries) if (e.key.startsWith(p)) MapEntry(e.key, e.value)]);
  }

  Future<void> _restore(Fn fn, _Snap? snap) => llp.exclusive(() {
        final p = fn.ownPrefix, s = '__schema.${fn.slot}';
        for (final k in [...llp.kv.keys]) {
          if (k.startsWith(p)) llp.kv.delete(k);
        }
        for (final e in snap?.keys ?? const <MapEntry<String, Object>>[]) {
          llp.kv.set(e.key, e.value);
        }
        if (snap?.schema == null) {
          llp.kv.delete(s);
        } else {
          llp.kv.set(s, snap!.schema!);
        }
      });

  List<FnRecord> _withSlot(String slot, FnRecord? rec) {
    final out = <FnRecord>[];
    var placed = false;
    for (final e in functions.entries) {
      if (e.key == slot) {
        if (rec != null) out.add(rec);
        placed = true;
      } else if (e.value.paused == null) {
        out.add(e.value);
      }
    }
    if (rec != null && !placed) out.add(rec);
    return out;
  }

  /// Installs or updates a function signed by an enrolled person, or by an agent under their grant.
  /// [consent] true means the device has just asked the person and they agreed to this function
  /// sending personal data out.
  Future<Outcome> installFunction(Object env, BlobFetch fetchBlob, {bool consent = false}) => _serial(() async {
        VerifiedFn v;
        Fn fn;
        FnRecord? rec;
        try {
          if (_company == null) refuse('not_open', 'no release is running on this device yet');
          v = verifyFunction(env, _ctx());
          if (v.fits.problem != null) refuse(v.fits.problem!.code, v.fits.problem!.reason);
          fn = v.fn;
          rec = functions[fn.slot];
          final seen = _seqs[fn.slot];
          if (seen != null && seen.owner != fn.owner) refuse('untrusted', '${fn.direction}/${fn.id} belongs to another person on this device');
          if (seen != null && fn.seq <= seen.highest) refuse('stale', "seq ${fn.seq} isn't newer than ${seen.highest}");
          final d = _company!.policy.directions[fn.direction]!;
          if (rec == null && functions.values.where((r) => r.fn.direction == fn.direction).length >= d.max) {
            refuse('not_open', '${fn.direction} already holds its limit of ${d.max} functions');
          }
          final c = v.fits.consent;
          if (c != null) {
            final yes = consent || (await onConsent?.call(fn, c)) == true;
            if (!yes) {
              refuse('needs_consent', "it reads ${c.sensitivity} data and uses ${c.caps.join(', ')}, which leaves the device; the person must agree to that on the device first");
            }
          }
        } on FlowError catch (e) {
          return _refused(e);
        }
        final entry = _Entry(fn, _snapshot(fn), v.fits.consent != null);
        final next = FnRecord(fn, entry.consented, [...?rec?.history, entry], null);
        final r = await _push(_company!.manifest, _company!.policy, _withSlot(fn.slot, next), fetchBlob);
        if (!r.ok) return Outcome.refused(r.code, r.reason);
        functions[fn.slot] = next;
        _seqs[fn.slot] = (owner: fn.owner, highest: fn.seq);
        final grant = v.grant == null ? null : {'id': v.grant!.id, 'notAfter': v.grant!.notAfter};
        _record({'kind': 'function', 'slot': fn.slot, 'seq': fn.seq, 'layer': fn.layer, 'signers': [fn.signer], 'person': who(fn.owner), 'grant': grant, 'intent': fn.intent, 'reads': fn.reads, 'caps': fn.caps});
        await _settleNow();
        return Outcome.ok({'ms': r.info['ms'], 'slot': fn.slot, 'seq': fn.seq, 'signer': fn.signer, 'person': who(fn.owner), 'grant': grant});
      });

  /// Undo, by the person, on the device: the version before comes back with its data.
  Future<Outcome> undoFunction(String slot) => _serial(() async {
        final rec = functions[slot];
        if (rec == null) return Outcome.refused('not_open', 'no function called $slot on this device');
        final top = rec.history.last, rest = rec.history.sublist(0, rec.history.length - 1), nowSnap = _snapshot(rec.fn);
        FnRecord? next;
        if (rest.isNotEmpty) {
          final back = rest.last;
          next = FnRecord(back.fn, back.consented, rest, null);
          next.paused = _judge(_company!.policy, next);
        }
        await _restore(rec.fn, top.before);
        final r = await _push(_company!.manifest, _company!.policy, _withSlot(slot, next?.paused != null ? null : next), null);
        if (!r.ok) {
          await _restore(rec.fn, nowSnap);
          return Outcome.refused(r.code, r.reason);
        }
        if (next != null) {
          functions[slot] = next;
        } else {
          functions.remove(slot);
        }
        _crashed.remove(slot);
        _record({'kind': 'undo', 'slot': slot, 'from': rec.fn.seq, 'to': next?.fn.seq, 'person': who(rec.fn.owner)});
        return Outcome.ok({'ms': r.info['ms'], 'slot': slot, 'seq': next?.fn.seq, 'paused': next?.paused?.code});
      });

  /// Removes a function and everything it stored.
  Future<Outcome> removeFunction(String slot) => _serial(() async {
        final rec = functions[slot];
        if (rec == null) return Outcome.refused('not_open', 'no function called $slot on this device');
        if (rec.paused == null) {
          final r = await _push(_company!.manifest, _company!.policy, _withSlot(slot, null), null);
          if (!r.ok) return r;
        }
        await _restore(rec.fn, null);
        functions.remove(slot);
        _crashed.remove(slot);
        _record({'kind': 'remove', 'slot': slot, 'person': who(rec.fn.owner)});
        return Outcome.ok({'slot': slot});
      });

  /// Starts a paused function again, if it fits the running release.
  Future<Outcome> resumeFunction(String slot, {bool consent = false}) => _serial(() async {
        final rec = functions[slot];
        if (rec == null) return Outcome.refused('not_open', 'no function called $slot on this device');
        if (rec.paused == null) return Outcome.ok({'slot': slot});
        final f = fits(_company!.policy, rec.fn);
        if (f.problem != null) return Outcome.refused(f.problem!.code, f.problem!.reason);
        if (f.consent != null && !rec.consented && !consent) {
          return Outcome.refused('needs_consent', "it reads ${f.consent!.sensitivity} data and uses ${f.consent!.caps.join(', ')}, which leaves the device");
        }
        final next = FnRecord(rec.fn, rec.consented || f.consent != null, rec.history, null);
        final r = await _push(_company!.manifest, _company!.policy, _withSlot(slot, next), null);
        if (!r.ok) return r;
        next.history.last.consented = next.consented;
        functions[slot] = next;
        _record({'kind': 'resumed', 'slot': slot});
        await _settleNow();
        return Outcome.ok({'slot': slot});
      });

  /// Ends a grant early. Functions already installed under it stay unless [remove] is true.
  Future<List<String>> revokeGrant(String id, {bool remove = false}) async {
    revoked.add(id);
    _record({'kind': 'revoke', 'grant': id});
    final slots = [for (final e in functions.entries) if (e.value.fn.grant == id) e.key];
    if (remove) {
      for (final s in slots) {
        await removeFunction(s);
      }
    }
    return slots;
  }

  Future<void> _settleNow() async {
    if (_crashed.isEmpty) return;
    final hit = [..._crashed.entries];
    _crashed.clear();
    var changed = false;
    for (final e in hit) {
      final rec = functions[e.key];
      if (rec == null || rec.paused != null) continue;
      rec.paused = Problem('layer_failed', e.value);
      _record({'kind': 'paused', 'slot': e.key, 'code': 'layer_failed', 'reason': e.value});
      changed = true;
    }
    if (changed) await _push(_company!.manifest, _company!.policy, _running(), null);
  }

  Future<void> settle() => _crashed.isEmpty ? Future.value() : _serial(_settleNow);

  /// What is running and under whose name.
  Map<String, Object?> inspect() {
    final c = _company;
    return {
      'app': keyring.app,
      'keyring': keyring.number,
      'release': c == null ? null : {'version': c.version, 'epoch': c.epoch, 'signers': c.signers},
      'directions': c == null ? {} : {for (final e in c.policy.directions.entries) e.key: e.value.toJson()},
      'people': [for (final e in people.entries) {'kid': e.key, 'name': e.value.name}],
      'functions': [
        for (final e in functions.entries)
          {
            'slot': e.key,
            'direction': e.value.fn.direction,
            'id': e.value.fn.id,
            'seq': e.value.fn.seq,
            'layer': e.value.fn.layer,
            'intent': e.value.fn.intent,
            'reads': e.value.fn.reads,
            'caps': e.value.fn.caps,
            'person': who(e.value.fn.owner),
            'signer': e.value.fn.signer,
            'grant': e.value.fn.grant,
            'versions': e.value.history.length,
            'state': e.value.paused == null ? 'running' : 'paused',
            if (e.value.paused != null) 'paused': {'code': e.value.paused!.code, 'reason': e.value.paused!.reason},
          },
      ],
    };
  }

  List<Map<String, Object?>> changesBy(String kid) => [for (final e in ledger.reversed) if ((e['person'] as Map?)?['kid'] == kid) e];

  // ---------- using the app ----------

  Future<List<SlotView>> render() => llp.render();

  Future<void> dispatch(String slot, String id, [String value = '']) async {
    await llp.dispatch(slot, id, value);
    await settle();
  }

  /// Text typed into a field bound to state. A slot's field can only write keys that slot owns.
  bool setBound(String slot, String key, String value) {
    final rule = llp.keyRulesNow?[slot];
    if (!llp.slots.containsKey(slot) || (rule != null && !under(rule.own, key))) return false;
    final n = ++_liveN;
    _live[key] = (value: value, n: n);
    llp.setBound(key, value);
    void landed() {
      if (_live[key]?.n == n) _live.remove(key);
    }

    if (llp.pending > 0) {
      llp.exclusive(landed);
    } else {
      landed();
    }
    return true;
  }

  /// The current text of a bound field, for a presenter. A slot's field shows only keys it may read.
  String bound(String slot, String key) {
    final rule = llp.keyRulesNow?[slot];
    if (rule != null && !under(rule.own, key) && !under(rule.read, key)) return '';
    final v = _live[key]?.value ?? llp.kv.get(key);
    if (v == null) return '';
    return v is double ? jsNumber(v) : v.toString();
  }

  Store get kv => llp.kv;
  int get version => _company?.version ?? 0;
  Map<String, String> running() => llp.running();
  void close() {
    llp.close();
    _renders.close();
  }

  /// The hash of the code each slot is running now.
  String? runningHash(String slot) => llp.slots[slot]?.hash;

  /// The actions on screen, as tools for an AI agent.
  List<({String slot, String action, String description, List<({String field, String hint})> fields})> tools() => [
        for (final s in tree)
          if (s.tree != null) ...asTools(s.slot, s.tree!),
      ];
}

Object? _deepCopy(Object? v) {
  if (v is Map) return <String, Object?>{for (final e in v.entries) e.key as String: _deepCopy(e.value)};
  if (v is List) return [for (final x in v) _deepCopy(x)];
  return v;
}
