// The Live Layer Protocol host, in Dart: what FlowHost hands every checked release to.
//
// It does what the LLP reference host does (SPEC.md of live-layer-protocol, sections 6 to 9): fetches
// layers by hash, stages every changed slot against a copy-on-write shadow of state, migrates, health
// checks each layer by rendering it on real state, swaps atomically, keeps previous versions for
// revert, fences each slot into its own keys and capabilities, and enforces the sandbox limits.
//
// Isolation: layers run in this package's WebAssembly 1.0 interpreter on the host's own thread. The
// interpreter checks a deadline as it runs, so a layer stuck in a loop is cut off at its time limit
// (100 ms a call, 1 s for an instance's first call, 2 s to load) and treated like a trap. Memory is
// capped in the engine. Nothing a layer does can reach the host's memory: the engine is plain Dart.
//
// Signatures are FLOW's job: this host is only ever handed manifests that FlowHost composed after every
// FLOW check passed, inside the same process, so there is no bridge key to verify.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'bytes.dart';
import 'wasm.dart';

class LlpLimits {
  final int callMs, firstCallMs, loadMs, memoryMb, uiNodes, blobMb, maxKeys, maxValueKb;
  const LlpLimits({
    this.callMs = 100,
    this.firstCallMs = 1000,
    this.loadMs = 2000,
    this.memoryMb = 32,
    this.uiNodes = 10000,
    this.blobMb = 16,
    this.maxKeys = 2000000,
    this.maxValueKb = 256,
  });
}

class LayerError implements Exception {
  final String message;
  LayerError(this.message);
  @override
  String toString() => message;
}

/// State that survives every swap. Values are numbers (double) or strings.
class Store {
  final Map<String, Object> map;
  Store([Map<String, Object>? init]) : map = init ?? {};
  Object? get(String k) => map[k];
  bool has(String k) => map.containsKey(k);
  void set(String k, Object v) => map[k] = v;
  void delete(String k) => map.remove(k);
  int get size => map.length;
  Iterable<String> get keys => map.keys;
  Iterable<MapEntry<String, Object>> get entries => map.entries;
  Overlay fork() => Overlay(this);
}

const _gone = Object();

/// Copy-on-write view used to stage a swap: writes stay here until commit().
class Overlay {
  final Store parent;
  final Map<String, Object> writes = {};
  Overlay(this.parent);
  Object? get(String k) {
    final v = writes[k];
    if (v != null) return identical(v, _gone) ? null : v;
    return parent.get(k);
  }

  bool has(String k) => writes.containsKey(k) ? !identical(writes[k], _gone) : parent.has(k);
  void set(String k, Object v) => writes[k] = v;
  void delete(String k) => writes[k] = _gone;
  int get size => parent.size;
  void commit() {
    for (final e in writes.entries) {
      identical(e.value, _gone) ? parent.delete(e.key) : parent.set(e.key, e.value);
    }
  }
}

/// What a slot may read and own (manifest.keys).
class KeyRule {
  final List<String> own, read;
  KeyRule(this.own, this.read);
}

bool under(List<String> prefixes, String k) => prefixes.any((p) => k.startsWith(p));
const hostKeys = '__schema.';

Map<String, KeyRule>? keyRules(Map manifest) {
  if (!manifest.containsKey('keys')) return null;
  final decl = manifest['keys'];
  if (decl is! Map) throw LayerError('keys must be an object of { slot: { own, read } }');
  final rules = <String, KeyRule>{};
  final owners = <(String, String)>[];
  List<String> list(String slot, String name, Map d) {
    if (!d.containsKey(name)) return const [];
    final v = d[name];
    if (v is! List || v.length > 64 || !v.every((p) => p is String && p.isNotEmpty && p.length <= 256)) {
      throw LayerError('keys.$slot.$name must be a list of up to 64 non-empty prefixes');
    }
    final l = v.cast<String>();
    if (l.any((p) => p.startsWith(hostKeys) || hostKeys.startsWith(p))) throw LayerError('keys.$slot.$name: $hostKeys* keys belong to the host');
    return l;
  }

  for (final slot in (manifest['layers'] as Map).keys.cast<String>()) {
    final d = decl[slot];
    if (d is! Map) throw LayerError('keys: slot $slot declares no keys (every slot needs an entry once a manifest declares keys)');
    final own = list(slot, 'own', d), read = list(slot, 'read', d);
    for (final p in own) {
      for (final (q, other) in owners) {
        if (p.startsWith(q) || q.startsWith(p)) throw LayerError('keys: "$p" ($slot) overlaps "$q" ($other); a key has one owner');
      }
    }
    for (final p in own) {
      owners.add((p, slot));
    }
    rules[slot] = KeyRule(own, read);
  }
  return rules;
}

Map<String, Set<String>>? capRules(Map manifest) {
  if (!manifest.containsKey('caps')) return null;
  final decl = manifest['caps'];
  if (decl is! Map) throw LayerError('caps must be an object of { slot: [names] }');
  final layers = manifest['layers'] as Map;
  final rules = <String, Set<String>>{};
  for (final e in decl.entries) {
    if (!layers.containsKey(e.key)) throw LayerError('caps: no slot named ${e.key}');
    final names = e.value;
    if (names is! List || names.length > 64 || !names.every((n) => n is String && n.isNotEmpty && n.length <= 64)) {
      throw LayerError('caps.${e.key} must be a list of up to 64 capability names');
    }
    rules[e.key as String] = names.cast<String>().toSet();
  }
  for (final slot in layers.keys) {
    rules.putIfAbsent(slot as String, () => <String>{});
  }
  return rules;
}

const llpVersion = 1;
const manifestFields = {'llp', 'app', 'version', 'epoch', 'layers', 'order', 'hosts', 'keys', 'caps', 'private', 'personal', 'channel', 'rollout', 'overlap'};

String? protocolProblem(Map m) {
  if (!m.containsKey('llp')) return null;
  final v = m['llp'];
  if (!isSafeInt(v) || (v as num) < 1) return 'llp must be a positive integer, got ${jsonEncode(v)}';
  if (v > llpVersion) return 'manifest needs LLP $v; this host implements up to $llpVersion';
  final unknown = m.keys.where((k) => !manifestFields.contains(k) && !(k as String).startsWith('x-')).toList();
  if (unknown.isNotEmpty) return 'unknown field${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} in an LLP $v manifest (prefix optional fields with x-)';
  if (!m.containsKey('keys')) return 'an LLP $v manifest must declare keys for every slot';
  if (!m.containsKey('caps')) return 'an LLP $v manifest must declare caps (use {} for none)';
  return null;
}

/// ECMAScript Number::toString, so a number read as a string looks the same on every host.
String jsNumber(double v) {
  if (v.isNaN) return 'NaN';
  if (v.isInfinite) return v > 0 ? 'Infinity' : '-Infinity';
  if (v == 0) return '0';
  if (v == v.truncateToDouble() && v.abs() < 1e21) {
    final t = v.toString(); // shortest round-trip digits, as ECMAScript uses
    return t.endsWith('.0') ? t.substring(0, t.length - 2) : t;
  }
  var s = v.toString();
  if (s.contains('e')) {
    final i = s.indexOf('e');
    var mant = s.substring(0, i), exp = s.substring(i + 1);
    if (mant.endsWith('.0')) mant = mant.substring(0, mant.length - 2);
    if (!exp.startsWith('-') && !exp.startsWith('+')) exp = '+$exp';
    s = '${mant}e$exp';
  }
  return s;
}

/// One element of a layer's view: {"k": kind, "a": {attrs}, "c": [children]} or {"k": "text", "t": text}.
typedef UiNode = Map<String, Object?>;

class CallResult {
  final UiNode? tree;
  final List<({String name, String arg})> effects;
  final List<MapEntry<String, Object?>> writes; // value null: deleted (never produced by layers)
  CallResult(this.tree, this.effects, this.writes);
}

class _Ctx {
  final List<UiNode> stack;
  final ({String id, String value})? event;
  final List<({String name, String arg})> effects = [];
  final Map<String, Object> writes = {};
  int nodes = 0;
  final Object? Function(String) read;
  _Ctx(this.stack, this.event, this.read);
}

/// One loaded layer: a WebAssembly instance and the LLP ABI around it.
class Layer {
  final String hash;
  late final WasmInstance inst;
  final LlpLimits limits;
  KeyRule? rule;
  int schema = 0;
  bool hasMigrate = false, hasView = false, hasEvent = false;
  int calls = 0;
  bool dead = false;
  _Ctx? _ctx;
  final List<String> logs = [];

  Layer._(this.hash, this.limits, this.rule);

  static Layer load(String hash, Uint8List bytes, LlpLimits limits, KeyRule? rule) {
    final l = Layer._(hash, limits, rule);
    final sw = Stopwatch()..start();
    try {
      final module = WasmModule(bytes);
      final pages = limits.memoryMb * 1024 * 1024 ~/ pageSize;
      l.inst = WasmInstance(module, l._imports(), limits: WasmLimits(maxPages: pages));
      if (!l.inst.hasExport('memory', 2)) throw LayerError('layer must export memory');
      l.hasView = l.inst.hasExport('llp_view');
      if (!l.hasView) throw LayerError('layer must export llp_view');
      l.hasMigrate = l.inst.hasExport('llp_migrate');
      l.hasEvent = l.inst.hasExport('llp_event');
      if (l.inst.hasExport('llp_schema')) {
        l.inst.deadlineUs = l.inst.clock.elapsedMicroseconds + limits.loadMs * 1000 - sw.elapsedMicroseconds;
        l.schema = (l.inst.call('llp_schema') as int?) ?? 0;
      }
      if (sw.elapsedMilliseconds > limits.loadMs) throw LayerError('ran past its ${limits.loadMs} ms load limit');
      return l;
    } on WasmCompileError catch (e) {
      throw LayerError(e.toString());
    } on WasmLinkError catch (e) {
      throw LayerError(e.toString());
    } on WasmTrap catch (e) {
      throw LayerError(e.toString());
    }
  }

  _Ctx _c() => _ctx ?? (throw WasmTrap('host call outside a host-initiated call'));
  Uint8List get _mem => inst.memory!.bytes;
  Uint8List _bytes(int p, int l) {
    final m = _mem;
    final a = p & 0xffffffff, n = l & 0xffffffff;
    if (a + n > m.length) throw WasmTrap('string outside the layer memory');
    return Uint8List.sublistView(m, a, a + n);
  }

  String _str(int p, int l) => utf8.decode(_bytes(p, l), allowMalformed: true);
  int _put(String s, int p, int cap) {
    final b = utf8.encode(s);
    final n = b.length < (cap & 0xffffffff) ? b.length : (cap & 0xffffffff);
    _bytes(p, n).setRange(0, n, b);
    return b.length;
  }

  void _node(UiNode n) {
    final x = _c();
    if (++x.nodes > limits.uiNodes) throw WasmTrap('UI exceeded ${limits.uiNodes} nodes');
    (x.stack.last['c'] as List).add(n);
  }

  Object? _read(String k) {
    final x = _c();
    return x.writes.containsKey(k) ? x.writes[k] : x.read(k);
  }

  Map<String, Object> _imports() {
    int i(Object o) => o as int;
    return {
      'llp.ui_begin': (List<Object> a) {
        final n = <String, Object?>{'k': _str(i(a[0]), i(a[1])), 'a': <String, String>{}, 'c': <Object?>[]};
        _node(n);
        _c().stack.add(n);
        return null;
      },
      'llp.ui_attr': (List<Object> a) {
        (_c().stack.last['a'] as Map)[_str(i(a[0]), i(a[1]))] = _str(i(a[2]), i(a[3]));
        return null;
      },
      'llp.ui_text': (List<Object> a) {
        _node({'k': 'text', 't': _str(i(a[0]), i(a[1]))});
        return null;
      },
      'llp.ui_end': (List<Object> a) {
        final s = _c().stack;
        if (s.length <= 1) throw WasmTrap('ui_end without ui_begin');
        s.removeLast();
        return null;
      },
      'llp.kv_get_n': (List<Object> a) {
        final v = _read(_str(i(a[0]), i(a[1])));
        return v is double ? v : a[2];
      },
      'llp.kv_set_n': (List<Object> a) {
        _c().writes[_str(i(a[0]), i(a[1]))] = a[2] as double;
        return null;
      },
      'llp.kv_get_s': (List<Object> a) {
        final v = _read(_str(i(a[0]), i(a[1])));
        return _put(v == null ? '' : (v is double ? jsNumber(v) : v.toString()), i(a[2]), i(a[3]));
      },
      'llp.kv_set_s': (List<Object> a) {
        _c().writes[_str(i(a[0]), i(a[1]))] = _str(i(a[2]), i(a[3]));
        return null;
      },
      'llp.ev_id': (List<Object> a) => _put(_c().event?.id ?? '', i(a[0]), i(a[1])),
      'llp.ev_val': (List<Object> a) => _put(_c().event?.value ?? '', i(a[0]), i(a[1])),
      'llp.cap': (List<Object> a) {
        final x = _c();
        x.effects.add((name: _str(i(a[0]), i(a[1])), arg: _str(i(a[2]), i(a[3]))));
        return x.effects.length;
      },
      'llp.log': (List<Object> a) {
        if (logs.length < 100) logs.add(_str(i(a[0]), i(a[1])));
        return null;
      },
      'llp.now': (List<Object> a) => DateTime.now().millisecondsSinceEpoch.toDouble(),
      'env.abort': (List<Object> a) => throw WasmTrap('layer aborted'),
      'env.seed': (List<Object> a) => (DateTime.now().microsecondsSinceEpoch % 4294967296).toDouble(),
    };
  }

  /// Runs one entry point. Reads see [read] (already fenced to what the slot may read) plus the
  /// call's own writes. Throws LayerError on a trap or overrun; nothing it wrote is returned then.
  CallResult call(String fn, Object? Function(String) read, {({String id, String value})? event, List<Object> args = const []}) {
    if (dead) throw LayerError('layer is dead');
    final ms = calls++ == 0 ? (limits.callMs > limits.firstCallMs ? limits.callMs : limits.firstCallMs) : limits.callMs;
    final root = <String, Object?>{'k': 'root', 'a': <String, String>{}, 'c': <Object?>[]};
    _ctx = _Ctx([root], event, rule == null ? read : (k) => (under(rule!.own, k) || under(rule!.read, k)) ? read(k) : null);
    try {
      if (inst.hasExport(fn)) {
        inst.deadlineUs = inst.clock.elapsedMicroseconds + ms * 1000;
        inst.call(fn, args);
      }
      final x = _ctx!;
      if (x.stack.length != 1) throw LayerError('unbalanced UI in $fn');
      final c = root['c'] as List;
      return CallResult(c.length == 1 ? c[0] as UiNode : root, x.effects, [for (final e in x.writes.entries) MapEntry(e.key, e.value)]);
    } on WasmTrap catch (e) {
      dead = true;
      final used = inst.memory?.bytes.length ?? 0, cap = limits.memoryMb * 1024 * 1024;
      final more = used >= cap * 0.9 ? ' (layer memory at ${used >> 20} of ${cap >> 20} MB limit)' : '';
      throw LayerError('${e.message}$more');
    } on StackOverflowError {
      dead = true;
      throw LayerError('call stack exhausted');
    } finally {
      _ctx = null;
    }
  }
}

class LlpSlot {
  final String hash;
  final Layer layer;
  final List<String> prev;
  LlpSlot(this.hash, this.layer, this.prev);
}

class LlpLog {
  final String kind, msg;
  final String? slot;
  LlpLog(this.kind, this.msg, [this.slot]);
  @override
  String toString() => '$kind${slot == null ? '' : ' $slot'}: $msg';
}

typedef Capability = Future<String?> Function(String arg, String slot);
typedef BlobFetch = FutureOr<Uint8List?> Function(String hash);

/// What a render produced for one slot: its view, or the error that kept it from rendering.
class SlotView {
  final String slot;
  final UiNode? tree;
  final String? error;
  SlotView(this.slot, this.tree, this.error);
}

class ApplyResult {
  final bool ok;
  final String code, reason;
  final double ms;
  final List<String> swapped;
  ApplyResult.ok(this.ms, this.swapped)
      : ok = true,
        code = 'ok',
        reason = '';
  ApplyResult.refused(this.code, this.reason)
      : ok = false,
        ms = 0,
        swapped = const [];
}

class LlpHost {
  final String app;
  final LlpLimits limits;
  final Map<String, Capability> capabilities;
  void Function(List<SlotView>)? onRender;
  void Function(LlpLog)? onLog;
  final int maxPrev;
  Store kv = Store();
  final Map<String, Uint8List> blobs = {};
  final Map<String, LlpSlot> slots = {};
  int version = 0;
  Map? manifest;
  List<String> order = const [];
  Map<String, KeyRule>? keyRulesNow;
  Map<String, Set<String>>? capRulesNow;
  final List<LlpLog> history = [];
  Future<void> _queue = Future.value();
  int pending = 0;
  final Map<String, ({Object value, int n})> _live = {};
  int _liveSeq = 0;

  LlpHost({required this.app, this.limits = const LlpLimits(), this.capabilities = const {}, this.onRender, this.onLog, this.maxPrev = 5});

  void log(String kind, String msg, [String? slot]) {
    final e = LlpLog(kind, msg, slot);
    history.add(e);
    if (history.length > 5000) history.removeRange(0, 1000);
    onLog?.call(e);
  }

  /// Runs [fn] after everything already queued: applies, renders and events happen one at a time.
  Future<T> exclusive<T>(FutureOr<T> Function() fn) {
    pending++;
    final r = _queue.then((_) => fn()).whenComplete(() => pending--);
    _queue = r.then((_) {}, onError: (_) {});
    return r;
  }

  Map<String, String> running() => {for (final e in slots.entries) e.key: e.value.hash};
  KeyRule? ruleFor(String slot) => keyRulesNow?[slot];
  bool capAllowed(String slot, String name) => capRulesNow == null || (capRulesNow![slot]?.contains(name) ?? false);

  Layer _load(String slot, String hash, KeyRule? rule) {
    try {
      final l = Layer.load(hash, blobs[hash]!, limits, rule);
      _flush(slot, l.logs);
      return l;
    } on LayerError {
      rethrow;
    }
  }

  void _flush(String slot, List<String> logs) {
    for (final l in logs) {
      log('layer', l, slot);
    }
    logs.clear();
  }

  // One guest entry point against a view of state; with apply the writes land only if it finished.
  CallResult _call(String slot, Layer layer, String fn, Object kvView, {({String id, String value})? event, List<Object> args = const [], bool apply = true}) {
    Object? read(String k) => kvView is Overlay ? kvView.get(k) : (kvView as Store).get(k);
    try {
      final r = layer.call(fn, read, event: event, args: args);
      _flush(slot, layer.logs);
      final writes = r.writes.where((e) {
        if (e.key.startsWith('shared/')) {
          log('error', '$slot: wrote shared/ keys on a client; dropped (shared/ is owned by the server host)', slot);
          return false;
        }
        return true;
      }).toList();
      _checkWrites(slot, layer.rule, writes);
      _checkQuota(slot, kvView, writes);
      if (apply) {
        for (final w in writes) {
          kvView is Overlay ? kvView.set(w.key, w.value!) : (kvView as Store).set(w.key, w.value!);
        }
      }
      return CallResult(r.tree, r.effects, writes);
    } on LayerError catch (e) {
      _flush(slot, layer.logs);
      throw LayerError('$fn: ${e.message}');
    }
  }

  void _checkWrites(String slot, KeyRule? rule, List<MapEntry<String, Object?>> writes) {
    for (final w in writes) {
      if (w.key.startsWith(hostKeys)) throw LayerError('$slot wrote "${w.key}": $hostKeys* keys belong to the host');
      if (rule != null && !under(rule.own, w.key)) throw LayerError('$slot wrote "${w.key}", outside the keys it owns');
    }
  }

  void _checkQuota(String slot, Object kvView, List<MapEntry<String, Object?>> writes) {
    var added = 0;
    bool has(String k) => kvView is Overlay ? kvView.has(k) : (kvView as Store).has(k);
    for (final w in writes) {
      final v = w.value;
      if (v is String && v.length > limits.maxValueKb * 1024) throw LayerError('$slot wrote ${(v.length / 1024).ceil()} KB to "${w.key}"; the limit is ${limits.maxValueKb} KB per value');
      if (w.key.length > 1024) throw LayerError('$slot wrote a key longer than 1024 characters');
      if (!has(w.key)) added++;
    }
    final size = kvView is Overlay ? kvView.size : (kvView as Store).size;
    if (added > 0 && size + added > limits.maxKeys) throw LayerError('$slot would grow state to ${size + added} keys; the limit is ${limits.maxKeys}');
  }

  ApplyResult _reject(Map m, String reason, String code) {
    log('reject', 'v${m['version']} rejected: $reason');
    return ApplyResult.refused(code, reason);
  }

  Future<ApplyResult> apply(Map manifest, BlobFetch fetchBlob) => exclusive(() => _applyNow(manifest, fetchBlob));

  Future<ApplyResult> _applyNow(Map manifest, BlobFetch fetchBlob) async {
    final sw = Stopwatch()..start();
    if (manifest['layers'] is! Map) return _reject(manifest, 'malformed manifest', 'malformed');
    if (manifest['app'] != app) return _reject(manifest, 'different app', 'wrong_app');
    final pp = protocolProblem(manifest);
    if (pp != null) return _reject(manifest, pp, 'protocol');
    final v = manifest['version'];
    if (!isSafeInt(v) || (v as num) < 1) return _reject(manifest, 'version must be a positive safe integer', 'bad_version');
    if (v <= version) return _reject(manifest, 'stale version $v ≤ $version', 'stale');
    final layers = (manifest['layers'] as Map).cast<String, Object?>();
    Map<String, KeyRule>? rules;
    Map<String, Set<String>>? caps;
    try {
      for (final e in layers.entries) {
        if (e.value is! String || !RegExp(r'^[0-9a-f]{64}$').hasMatch(e.value as String)) throw LayerError('layers.${e.key} must be a lowercase hex SHA-256');
      }
      if (manifest.containsKey('order')) {
        final o = manifest['order'];
        if (o is! List || !o.every((s) => s is String && layers.containsKey(s))) throw LayerError('order must be a list of slot names from layers');
      }
      rules = keyRules(manifest);
      caps = capRules(manifest);
    } on LayerError catch (e) {
      return _reject(manifest, e.message, 'malformed');
    }
    // Slots are staged in sorted order: what runs first must not depend on the order keys arrived in.
    final mine = layers.keys.toList()..sort();
    for (final h in {for (final s in mine) layers[s] as String}) {
      if (blobs.containsKey(h)) continue;
      final bytes = await fetchBlob(h);
      if (bytes == null || bytes.length > limits.blobMb * 1024 * 1024) {
        return _reject(manifest, 'blob ${h.substring(0, 8)} is ${bytes == null ? 'missing' : 'over the ${limits.blobMb} MB limit'}', 'blob');
      }
      if (sha256hex(bytes) != h) return _reject(manifest, 'blob ${h.substring(0, 8)} failed integrity check', 'blob');
      blobs[h] = bytes;
    }
    final shadow = kv.fork();
    final staged = <(String, String, Layer)>[];
    try {
      for (final slot in mine) {
        final hash = layers[slot] as String;
        if (slots[slot]?.hash == hash) continue;
        final layer = _load(slot, hash, rules?[slot]);
        staged.add((slot, hash, layer));
        final want = layer.schema;
        final storedSchema = shadow.get('$hostKeys$slot');
        final have = storedSchema is num ? storedSchema.toInt() : want;
        if (want != have) {
          if (!layer.hasMigrate) throw LayerError('$slot: schema $have→$want but no llp_migrate');
          _call(slot, layer, 'llp_migrate', shadow, args: [have]);
        }
        shadow.set('$hostKeys$slot', want.toDouble());
        _call(slot, layer, 'llp_view', shadow);
      }
    } on LayerError catch (e) {
      return _reject(manifest, e.message, 'layer_failed');
    }
    shadow.commit();
    for (final (slot, hash, layer) in staged) {
      final cur = slots[slot];
      slots[slot] = LlpSlot(hash, layer, cur == null ? [] : [cur.hash, ...cur.prev].take(maxPrev).toList());
    }
    keyRulesNow = rules;
    capRulesNow = caps;
    for (final e in slots.entries) {
      e.value.layer.rule = ruleFor(e.key);
    }
    final keep = mine.toSet();
    slots.removeWhere((s, _) => !keep.contains(s));
    order = ((manifest['order'] as List?)?.cast<String>() ?? mine).where(keep.contains).toList();
    version = asInt(v);
    this.manifest = manifest;
    final ms = sw.elapsedMicroseconds / 1000;
    log('swap', 'v$version live: ${staged.length} layer(s) swapped in ${ms.toStringAsFixed(1)} ms');
    _renderNow();
    return ApplyResult.ok(ms, [for (final s in staged) s.$1]);
  }

  Future<List<SlotView>> render() => exclusive(_renderNow);

  List<SlotView> _renderNow() {
    final out = <SlotView>[];
    final writes = <MapEntry<String, Object?>>[];
    for (final slot in order) {
      while (true) {
        final s = slots[slot];
        if (s == null) break;
        try {
          final r = _call(slot, s.layer, 'llp_view', kv, apply: false);
          writes.addAll(r.writes);
          out.add(SlotView(slot, r.tree, null));
          break;
        } on LayerError catch (e) {
          if (!_revert(slot, e)) {
            out.add(SlotView(slot, null, e.message));
            break;
          }
        }
      }
    }
    for (final w in writes) {
      kv.set(w.key, w.value!);
    }
    onRender?.call(out);
    return out;
  }

  /// An event on a slot. Its writes apply only if it finishes; a trap or overrun keeps nothing and
  /// reverts the slot.
  Future<void> dispatch(String slot, String id, [String value = '']) async {
    final effects = await exclusive(() {
      final s = slots[slot];
      if (s == null) return const <({String name, String arg})>[];
      try {
        final r = _call(slot, s.layer, 'llp_event', kv, event: (id: id, value: value));
        _renderNow();
        return r.effects;
      } on LayerError catch (e) {
        _revert(slot, e);
        _renderNow();
        return const <({String name, String arg})>[];
      }
    });
    for (final fx in effects) {
      unawaited(_runCapability(slot, fx.name, fx.arg));
    }
  }

  Future<void> _runCapability(String slot, String name, String arg) async {
    if (!capAllowed(slot, name)) {
      log('cap', 'capability "$name" is not declared for $slot in this release; refused', slot);
      return dispatch(slot, 'cap:$name', 'error: not granted');
    }
    final impl = capabilities[name];
    if (impl == null) {
      log('cap', 'capability "$name" not granted', slot);
      return dispatch(slot, 'cap:$name', 'error: not granted');
    }
    try {
      final result = await impl(arg, slot);
      if (result != null) await dispatch(slot, 'cap:$name', result);
    } catch (e) {
      await dispatch(slot, 'cap:$name', 'error: $e');
    }
  }

  bool _revert(String slot, LayerError err) {
    final s = slots[slot];
    if (s == null) return false;
    s.layer.dead = true;
    var prev = s.prev;
    final stored = kv.get('$hostKeys$slot');
    while (prev.isNotEmpty) {
      final back = prev.first, rest = prev.sublist(1);
      try {
        final l = _load(slot, back, ruleFor(slot));
        if (stored is num && l.schema != stored.toInt()) {
          log('error', '$slot: not reverting to ${back.substring(0, 8)}: it expects schema ${l.schema}, but the data is on schema ${stored.toInt()}', slot);
          prev = rest;
          continue;
        }
        slots[slot] = LlpSlot(back, l, rest);
        log('rollback', '$slot failed (${err.message}); reverted to ${back.substring(0, 8)}', slot);
        return true;
      } on LayerError {
        prev = rest;
      }
    }
    var l = s.layer;
    try {
      l = _load(slot, s.hash, ruleFor(slot));
    } on LayerError {
      // keep the dead one: its next call fails again
    }
    slots[slot] = LlpSlot(s.hash, l, const []);
    log('error', '$slot: ${err.message} (no previous version to revert to)', slot);
    return false;
  }

  /// Text typed into a field bound to state. While calls are queued it waits its turn, and bound()
  /// shows it at once.
  void setBound(String key, Object value) {
    if (key.startsWith('shared/')) {
      log('error', 'input bound to $key: shared/ is owned by the server host; dropped');
      return;
    }
    if (pending == 0) {
      kv.set(key, value);
      return;
    }
    final n = ++_liveSeq;
    _live[key] = (value: value, n: n);
    exclusive(() {
      kv.set(key, value);
      if (_live[key]?.n == n) _live.remove(key);
    });
  }

  Object? bound(String key) => _live[key]?.value ?? kv.get(key);

  void close() {
    for (final s in slots.values) {
      s.layer.dead = true;
    }
  }
}
