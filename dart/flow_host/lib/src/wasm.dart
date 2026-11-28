// A small WebAssembly 1.0 interpreter in pure Dart.
//
// FLOW devices run only WebAssembly 1.0 layers (SPEC.md section 6.4), so this engine implements exactly
// that feature set and nothing later. It decodes and fully validates a module, compiles each function
// body to a flat list of instructions with branch targets and stack heights already resolved, and runs
// it on one shared value stack.
//
// What it adds over a plain interpreter is what a host needs to sandbox untrusted layers on the
// host's own thread:
//   - a deadline: every branch back and every call counts down, and the clock is checked often, so a
//     layer stuck in a loop traps (WasmTrap) instead of freezing the app;
//   - a memory cap: memory.grow fails past maxPages, and a module asking for more at start is refused;
//   - a call depth limit and a value stack limit, which trap instead of exhausting the Dart stack.
//
// Values on the stack are raw bits in an Int64List: i32 as a sign-extended 32-bit int, i64 as is, f32
// as its 32-bit pattern, f64 as its 64-bit pattern. So loads, stores and reinterprets keep NaN
// payloads exactly. Needs 64-bit integers, so it runs on the Dart VM and in Flutter apps (Android,
// iOS, desktop), not when compiled to JavaScript.
import 'dart:math' as math;
import 'dart:typed_data';

const int i32T = 0x7f, i64T = 0x7e, f32T = 0x7d, f64T = 0x7c;
const int _anyT = 0; // the polymorphic stack's "any" type during validation
const int pageSize = 65536;

/// The module isn't valid WebAssembly 1.0.
class WasmCompileError implements Exception {
  final String message;
  WasmCompileError(this.message);
  @override
  String toString() => 'invalid WebAssembly 1.0: $message';
}

/// A trap at run time (or a limit the host set): the call stops and nothing it wrote is kept by the host.
class WasmTrap implements Exception {
  final String message;
  WasmTrap(this.message);
  @override
  String toString() => 'trap: $message';
}

/// Instantiation failed: a missing import, a segment out of bounds, a start function that trapped.
class WasmLinkError implements Exception {
  final String message;
  WasmLinkError(this.message);
  @override
  String toString() => 'link error: $message';
}

class FuncType {
  final List<int> params, results;
  FuncType(this.params, this.results);
  late final String sig = '${params.join(',')}>${results.join(',')}';
}

class _Import {
  final String module, name;
  final int kind, index; // kind 0 func (index = type), 1 table, 2 memory, 3 global
  _Import(this.module, this.name, this.kind, this.index);
}

class _Global {
  final int type;
  final bool mutable;
  final int initOp, initVal;
  _Global(this.type, this.mutable, this.initOp, this.initVal);
}

class _Func {
  final int typeIndex;
  List<int> locals = const []; // types of declared locals, expanded
  Int64List code = Int64List(0);
  int maxStack = 0; // highest operand stack height, beyond params + locals
  _Func(this.typeIndex);
}

class _Elem {
  final int offsetOp, offsetVal;
  final List<int> funcs;
  _Elem(this.offsetOp, this.offsetVal, this.funcs);
}

class _Data {
  final int offsetOp, offsetVal;
  final Uint8List bytes;
  _Data(this.offsetOp, this.offsetVal, this.bytes);
}

/// A decoded, validated and compiled WebAssembly 1.0 module.
class WasmModule {
  final List<FuncType> types = [];
  final List<_Import> imports = [];
  final List<int> funcTypes = []; // type index per function index (imports first)
  final List<_Func> funcs = []; // defined functions only
  int importedFuncs = 0;
  bool hasTable = false, tableImported = false;
  int tableMin = 0;
  int? tableMax;
  bool hasMemory = false, memoryImported = false;
  int memMin = 0;
  int? memMax;
  final List<int> globalTypes = []; // per global index
  final List<bool> globalMutable = [];
  final List<_Global> globals = []; // defined globals only
  int importedGlobals = 0;
  final Map<String, (int kind, int index)> exports = {};
  int? start;
  final List<_Elem> elems = [];
  final List<_Data> datas = [];

  WasmModule._();

  /// Decodes and validates [bytes]. Throws [WasmCompileError] for anything that isn't valid 1.0.
  factory WasmModule(Uint8List bytes) {
    final m = WasmModule._();
    try {
      _Decoder(m, bytes).run();
    } on WasmCompileError {
      rethrow;
    } on RangeError {
      throw WasmCompileError('unexpected end of the module');
    }
    return m;
  }

  List<(String module, String name, int kind)> get importList => [for (final i in imports) (i.module, i.name, i.kind)];
  FuncType typeOfFunc(int f) => types[funcTypes[f]];
}

// ---------------------------------------------------------------------------------------------
// Decoding and validation

class _Reader {
  final Uint8List b;
  int o;
  final int end;
  _Reader(this.b, this.o, this.end);
  bool get done => o >= end;
  int byte() {
    if (o >= end) throw WasmCompileError('unexpected end');
    return b[o++];
  }

  int u32() {
    var r = 0, s = 0;
    while (true) {
      final x = byte();
      if (s == 28 && (x & 0x70) != 0) throw WasmCompileError('integer too large');
      r |= (x & 0x7f) << s;
      if (x & 0x80 == 0) break;
      s += 7;
      if (s > 28) throw WasmCompileError('integer representation too long');
    }
    return r;
  }

  int s32() {
    var r = 0, s = 0, x = 0;
    while (true) {
      x = byte();
      r |= (x & 0x7f) << s;
      s += 7;
      if (x & 0x80 == 0) break;
      if (s >= 35) throw WasmCompileError('integer representation too long');
    }
    if (s == 35) {
      // the last byte's unused bits must be a sign extension of bit 31
      final hi = x & 0x70;
      if (!(hi == 0 && (x & 0x08) == 0) && !(hi == 0x70 && (x & 0x08) != 0)) throw WasmCompileError('integer too large');
    }
    if (s < 64 && (x & 0x40) != 0) r |= -1 << s;
    return r.toSigned(32);
  }

  int s64() {
    var r = 0, s = 0, x = 0;
    while (true) {
      x = byte();
      if (s == 63) {
        if (x != 0 && x != 0x7f) throw WasmCompileError('integer too large');
      }
      r |= (x & 0x7f) << s;
      s += 7;
      if (x & 0x80 == 0) break;
      if (s >= 70) throw WasmCompileError('integer representation too long');
    }
    if (s < 64 && (x & 0x40) != 0) r |= -1 << s;
    return r;
  }

  int f32bits() {
    if (o + 4 > end) throw WasmCompileError('unexpected end');
    final v = b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
    o += 4;
    return v;
  }

  int f64bits() {
    if (o + 8 > end) throw WasmCompileError('unexpected end');
    final bd = ByteData.sublistView(b, o, o + 8);
    o += 8;
    return bd.getInt64(0, Endian.little);
  }

  String name() {
    final n = u32();
    if (o + n > end) throw WasmCompileError('unexpected end');
    final bytes = b.sublist(o, o + n);
    o += n;
    try {
      return _utf8(bytes);
    } on FormatException {
      throw WasmCompileError('malformed UTF-8 encoding');
    }
  }
}

String _utf8(Uint8List bytes) {
  // Strict UTF-8 decode (dart:convert's decoder is lenient unless asked otherwise).
  final out = StringBuffer();
  var i = 0;
  while (i < bytes.length) {
    final c = bytes[i];
    int cp, need;
    if (c < 0x80) {
      cp = c;
      need = 0;
    } else if (c >= 0xc2 && c < 0xe0) {
      cp = c & 0x1f;
      need = 1;
    } else if (c >= 0xe0 && c < 0xf0) {
      cp = c & 0x0f;
      need = 2;
    } else if (c >= 0xf0 && c < 0xf5) {
      cp = c & 0x07;
      need = 3;
    } else {
      throw const FormatException('bad utf8');
    }
    for (var k = 1; k <= need; k++) {
      if (i + k >= bytes.length) throw const FormatException('bad utf8');
      final d = bytes[i + k];
      if (d & 0xc0 != 0x80) throw const FormatException('bad utf8');
      cp = (cp << 6) | (d & 0x3f);
    }
    if ((need == 2 && cp < 0x800) || (need == 3 && (cp < 0x10000 || cp > 0x10ffff)) || (cp >= 0xd800 && cp < 0xe000)) {
      throw const FormatException('bad utf8');
    }
    out.writeCharCode(cp);
    i += need + 1;
  }
  return out.toString();
}

int _valtype(_Reader r) {
  final t = r.byte();
  if (t != i32T && t != i64T && t != f32T && t != f64T) throw WasmCompileError('invalid value type 0x${t.toRadixString(16)}');
  return t;
}

class _Decoder {
  final WasmModule m;
  final Uint8List b;
  _Decoder(this.m, this.b);

  late List<int> funcDeclared; // type index per defined function, from the function section

  void run() {
    if (b.length < 8 || b[0] != 0 || b[1] != 0x61 || b[2] != 0x73 || b[3] != 0x6d) throw WasmCompileError('magic header not detected');
    if (b[4] != 1 || b[5] != 0 || b[6] != 0 || b[7] != 0) throw WasmCompileError('unknown binary version');
    final r = _Reader(b, 8, b.length);
    var last = 0;
    funcDeclared = [];
    var sawCode = false;
    while (!r.done) {
      final id = r.byte();
      final size = r.u32();
      if (r.o + size > b.length) throw WasmCompileError('section size mismatch');
      final s = _Reader(b, r.o, r.o + size);
      if (id != 0) {
        if (id > 11) throw WasmCompileError('malformed section id $id');
        if (id <= last) throw WasmCompileError('unexpected content after last section (section $id out of order)');
        last = id;
      }
      switch (id) {
        case 0:
          s.name(); // custom section: name, then anything
          break;
        case 1:
          _types(s);
        case 2:
          _imports(s);
        case 3:
          final n = s.u32();
          for (var i = 0; i < n; i++) {
            final t = s.u32();
            if (t >= m.types.length) throw WasmCompileError('unknown type $t');
            funcDeclared.add(t);
            m.funcTypes.add(t);
            m.funcs.add(_Func(t));
          }
        case 4:
          final n = s.u32();
          for (var i = 0; i < n; i++) {
            if (m.hasTable) throw WasmCompileError('multiple tables');
            if (s.byte() != 0x70) throw WasmCompileError('malformed reference type');
            final (min, max) = _limits(s, 0xffffffff);
            m.hasTable = true;
            m.tableMin = min;
            m.tableMax = max;
          }
        case 5:
          final n = s.u32();
          for (var i = 0; i < n; i++) {
            if (m.hasMemory) throw WasmCompileError('multiple memories');
            final (min, max) = _limits(s, 65536);
            m.hasMemory = true;
            m.memMin = min;
            m.memMax = max;
          }
        case 6:
          final n = s.u32();
          for (var i = 0; i < n; i++) {
            final t = _valtype(s);
            final mut = s.byte();
            if (mut > 1) throw WasmCompileError('malformed mutability');
            final (op, val) = _constExpr(s, t, m.globalTypes.length);
            m.globals.add(_Global(t, mut == 1, op, val));
            m.globalTypes.add(t);
            m.globalMutable.add(mut == 1);
          }
        case 7:
          final n = s.u32();
          for (var i = 0; i < n; i++) {
            final name = s.name();
            final kind = s.byte(), idx = s.u32();
            if (m.exports.containsKey(name)) throw WasmCompileError('duplicate export name');
            switch (kind) {
              case 0:
                if (idx >= m.funcTypes.length) throw WasmCompileError('unknown function $idx');
              case 1:
                if (!m.hasTable || idx != 0) throw WasmCompileError('unknown table $idx');
              case 2:
                if (!m.hasMemory || idx != 0) throw WasmCompileError('unknown memory $idx');
              case 3:
                if (idx >= m.globalTypes.length) throw WasmCompileError('unknown global $idx');
                if (m.globalMutable[idx]) throw WasmCompileError('mutable global export (beyond 1.0)');
              default:
                throw WasmCompileError('malformed export kind');
            }
            m.exports[name] = (kind, idx);
          }
        case 8:
          final f = s.u32();
          if (f >= m.funcTypes.length) throw WasmCompileError('unknown function $f');
          final t = m.typeOfFunc(f);
          if (t.params.isNotEmpty || t.results.isNotEmpty) throw WasmCompileError('start function');
          m.start = f;
        case 9:
          final n = s.u32();
          for (var i = 0; i < n; i++) {
            if (s.u32() != 0) throw WasmCompileError('unknown table');
            if (!m.hasTable) throw WasmCompileError('unknown table 0');
            final (op, val) = _constExpr(s, i32T, m.importedGlobals);
            final k = s.u32();
            final fs = <int>[];
            for (var j = 0; j < k; j++) {
              final f = s.u32();
              if (f >= m.funcTypes.length) throw WasmCompileError('unknown function $f');
              fs.add(f);
            }
            m.elems.add(_Elem(op, val, fs));
          }
        case 10:
          sawCode = true;
          final n = s.u32();
          if (n != m.funcs.length) throw WasmCompileError('function and code section have inconsistent lengths');
          for (var i = 0; i < n; i++) {
            final len = s.u32();
            final bodyEnd = s.o + len;
            if (bodyEnd > s.end) throw WasmCompileError('unexpected end');
            final fr = _Reader(b, s.o, bodyEnd);
            _Compiler(m, m.funcs[i], fr).run();
            s.o = bodyEnd;
          }
        case 11:
          final n = s.u32();
          for (var i = 0; i < n; i++) {
            if (s.u32() != 0) throw WasmCompileError('unknown memory');
            if (!m.hasMemory) throw WasmCompileError('unknown memory 0');
            final (op, val) = _constExpr(s, i32T, m.importedGlobals);
            final len = s.u32();
            if (s.o + len > s.end) throw WasmCompileError('unexpected end of section or function');
            m.datas.add(_Data(op, val, Uint8List.fromList(b.sublist(s.o, s.o + len))));
            s.o += len;
          }
      }
      if (id != 0 && s.o != s.end) throw WasmCompileError('section size mismatch');
      r.o += size;
    }
    if (!sawCode && m.funcs.isNotEmpty) throw WasmCompileError('function and code section have inconsistent lengths');
  }

  void _types(_Reader s) {
    final n = s.u32();
    for (var i = 0; i < n; i++) {
      if (s.byte() != 0x60) throw WasmCompileError('integer representation too long (bad function type)');
      final np = s.u32();
      final ps = [for (var j = 0; j < np; j++) _valtype(s)];
      final nr = s.u32();
      final rs = [for (var j = 0; j < nr; j++) _valtype(s)];
      if (rs.length > 1) throw WasmCompileError('invalid result arity (multi-value is beyond 1.0)');
      m.types.add(FuncType(ps, rs));
    }
  }

  void _imports(_Reader s) {
    final n = s.u32();
    for (var i = 0; i < n; i++) {
      final mod = s.name(), name = s.name();
      final kind = s.byte();
      switch (kind) {
        case 0:
          final t = s.u32();
          if (t >= m.types.length) throw WasmCompileError('unknown type $t');
          m.imports.add(_Import(mod, name, 0, t));
          m.funcTypes.add(t);
          m.importedFuncs++;
        case 1:
          if (m.hasTable) throw WasmCompileError('multiple tables');
          if (s.byte() != 0x70) throw WasmCompileError('malformed reference type');
          final (min, max) = _limits(s, 0xffffffff);
          m.hasTable = true;
          m.tableImported = true;
          m.tableMin = min;
          m.tableMax = max;
          m.imports.add(_Import(mod, name, 1, 0));
        case 2:
          if (m.hasMemory) throw WasmCompileError('multiple memories');
          final (min, max) = _limits(s, 65536);
          m.hasMemory = true;
          m.memoryImported = true;
          m.memMin = min;
          m.memMax = max;
          m.imports.add(_Import(mod, name, 2, 0));
        case 3:
          final t = _valtype(s);
          final mut = s.byte();
          if (mut > 1) throw WasmCompileError('malformed mutability');
          if (mut == 1) throw WasmCompileError('mutable global import (beyond 1.0)');
          m.globalTypes.add(t);
          m.globalMutable.add(false);
          m.importedGlobals++;
          m.imports.add(_Import(mod, name, 3, m.globalTypes.length - 1));
        default:
          throw WasmCompileError('malformed import kind');
      }
    }
  }

  (int, int?) _limits(_Reader s, int cap) {
    final f = s.byte();
    if (f > 1) throw WasmCompileError('integer too large (limits flag)');
    final min = s.u32();
    final max = f == 1 ? s.u32() : null;
    if (cap == 65536) {
      if (min > 65536 || (max != null && max > 65536)) throw WasmCompileError('memory size must be at most 65536 pages (4GiB)');
    }
    if (max != null && min > max) throw WasmCompileError('size minimum must not be greater than maximum');
    return (min, max);
  }

  // A constant expression: one const or global.get of an imported immutable global, then end.
  (int, int) _constExpr(_Reader s, int want, int globalsVisible) {
    final op = s.byte();
    int val, t;
    switch (op) {
      case 0x41:
        val = s.s32();
        t = i32T;
      case 0x42:
        val = s.s64();
        t = i64T;
      case 0x43:
        val = s.f32bits();
        t = f32T;
      case 0x44:
        val = s.f64bits();
        t = f64T;
      case 0x23:
        val = s.u32();
        if (val >= globalsVisible || val >= m.importedGlobals) throw WasmCompileError('unknown global $val');
        if (m.globalMutable[val]) throw WasmCompileError('constant expression required');
        t = m.globalTypes[val];
      default:
        throw WasmCompileError('constant expression required');
    }
    if (s.byte() != 0x0b) throw WasmCompileError('constant expression required (type mismatch)');
    if (t != want) throw WasmCompileError('type mismatch in constant expression');
    return (op, val);
  }
}

// Internal opcodes beyond the WebAssembly ones (which keep their own numbers).
const int _opJmp = 0x100, _opBr = 0x101, _opBrIf = 0x102, _opBrTable = 0x103, _opIf = 0x104, _opReturn = 0x105;

class _Ctrl {
  final int kind; // 0 block, 1 loop, 2 if, 3 function
  final int result; // 0 for none, else the value type
  final int height;
  bool unreachable = false;
  final int start; // loop: pc of the loop's start
  final List<int> patches = []; // code positions that need this label's end pc
  int elsePatch = -1; // if: position of the IF instruction's else target
  bool sawElse = false;
  _Ctrl(this.kind, this.result, this.height, this.start);
  int get labelArity => kind == 1 ? 0 : (result == 0 ? 0 : 1);
  int get labelType => kind == 1 ? 0 : result;
}

class _Compiler {
  final WasmModule m;
  final _Func f;
  final _Reader r;
  final List<int> code = [];
  final List<int> vals = []; // operand types
  final List<_Ctrl> ctrls = [];
  late final List<int> localTypes;
  late final int nLocals;
  int maxHeight = 0;
  _Compiler(this.m, this.f, this.r);

  void run() {
    final t = m.types[f.typeIndex];
    final locals = <int>[];
    final groups = r.u32();
    var total = 0;
    for (var i = 0; i < groups; i++) {
      final n = r.u32();
      total += n;
      if (total > 50000) throw WasmCompileError('too many locals');
      final ty = _valtype(r);
      for (var j = 0; j < n; j++) {
        locals.add(ty);
      }
    }
    f.locals = locals;
    localTypes = [...t.params, ...locals];
    nLocals = localTypes.length;
    ctrls.add(_Ctrl(3, t.results.isEmpty ? 0 : t.results[0], 0, 0));
    _body();
    if (!r.done) throw WasmCompileError('section size mismatch (bytes after function end)');
    f.code = Int64List.fromList(code);
    f.maxStack = maxHeight;
  }

  void push(int t) {
    vals.add(t);
    if (vals.length > maxHeight) maxHeight = vals.length;
  }

  int pop([int expect = _anyT]) {
    final c = ctrls.last;
    if (vals.length == c.height) {
      if (c.unreachable) return expect;
      throw WasmCompileError('type mismatch (operand stack underflow)');
    }
    final got = vals.removeLast();
    if (expect != _anyT && got != _anyT && got != expect) throw WasmCompileError('type mismatch');
    return got == _anyT ? expect : got;
  }

  void unreachable() {
    final c = ctrls.last;
    vals.length = c.height;
    c.unreachable = true;
  }

  void emitBranch(int op, _Ctrl target) {
    code.add(op);
    final at = code.length;
    if (target.kind == 1) {
      code.add(target.start);
    } else {
      code.add(-1);
      target.patches.add(at);
    }
    code.add(target.labelArity);
    code.add(nLocals + target.height);
  }

  void unop(int a, int res) {
    pop(a);
    push(res);
  }

  void binop(int a, int res) {
    pop(a);
    pop(a);
    push(res);
  }

  int memarg(int maxAlign) {
    if (!m.hasMemory) throw WasmCompileError('unknown memory 0');
    final align = r.u32();
    final off = r.u32();
    if (align > maxAlign) throw WasmCompileError('alignment must not be larger than natural');
    return off;
  }

  _Ctrl label(int depth) {
    if (depth >= ctrls.length) throw WasmCompileError('unknown label $depth');
    return ctrls[ctrls.length - 1 - depth];
  }

  int blockType() {
    final t = r.byte();
    if (t == 0x40) return 0;
    if (t == i32T || t == i64T || t == f32T || t == f64T) return t;
    throw WasmCompileError('malformed block type (multi-value blocks are beyond 1.0)');
  }

  void _body() {
    while (true) {
      final op = r.byte();
      switch (op) {
        case 0x00:
          code.add(0x00);
          unreachable();
        case 0x01:
          break;
        case 0x02:
          ctrls.add(_Ctrl(0, blockType(), vals.length, code.length));
        case 0x03:
          ctrls.add(_Ctrl(1, blockType(), vals.length, code.length));
        case 0x04:
          final bt = blockType();
          pop(i32T);
          final c = _Ctrl(2, bt, vals.length, code.length);
          code.add(_opIf);
          c.elsePatch = code.length;
          code.add(-1);
          ctrls.add(c);
        case 0x05:
          final c = ctrls.last;
          if (c.kind != 2 || c.sawElse) throw WasmCompileError('else without if');
          endCheck(c);
          code.add(_opJmp);
          c.patches.add(code.length);
          code.add(-1);
          code[c.elsePatch] = code.length;
          c.elsePatch = -1;
          c.sawElse = true;
          vals.length = c.height;
          c.unreachable = false;
        case 0x0b:
          final c = ctrls.last;
          endCheck(c);
          if (c.kind == 2 && !c.sawElse && c.result != 0) throw WasmCompileError('type mismatch (if without else must not return a value)');
          ctrls.removeLast();
          if (c.kind == 3) {
            code.add(_opReturn);
            for (final p in c.patches) {
              code[p] = code.length - 1; // a branch to the function's own label returns
            }
            return;
          }
          final endPc = code.length;
          for (final p in c.patches) {
            code[p] = endPc;
          }
          if (c.elsePatch >= 0) code[c.elsePatch] = endPc;
          vals.length = c.height;
          if (c.result != 0) push(c.result);
        case 0x0c:
          final t = label(r.u32());
          if (t.labelType != 0) pop(t.labelType);
          emitBranch(_opBr, t);
          unreachable();
        case 0x0d:
          final t = label(r.u32());
          pop(i32T);
          if (t.labelType != 0) {
            pop(t.labelType);
            push(t.labelType);
          }
          emitBranch(_opBrIf, t);
        case 0x0e:
          final n = r.u32();
          if (n > 100000) throw WasmCompileError('br_table too large');
          final targets = [for (var i = 0; i <= n; i++) label(r.u32())];
          pop(i32T);
          final def = targets.last;
          for (final t in targets) {
            if (t.labelArity != def.labelArity || (t.labelType != def.labelType)) throw WasmCompileError('type mismatch in br_table');
          }
          if (def.labelType != 0) pop(def.labelType);
          code.add(_opBrTable);
          code.add(n);
          for (final t in targets) {
            final at = code.length;
            if (t.kind == 1) {
              code.add(t.start);
            } else {
              code.add(-1);
              t.patches.add(at);
            }
            code.add(t.labelArity);
            code.add(nLocals + t.height);
          }
          unreachable();
        case 0x0f:
          final fr = ctrls.first;
          if (fr.result != 0) pop(fr.result);
          code.add(_opReturn);
          unreachable();
        case 0x10:
          final fi = r.u32();
          if (fi >= m.funcTypes.length) throw WasmCompileError('unknown function $fi');
          final t = m.typeOfFunc(fi);
          for (var i = t.params.length - 1; i >= 0; i--) {
            pop(t.params[i]);
          }
          for (final x in t.results) {
            push(x);
          }
          code.add(0x10);
          code.add(fi);
        case 0x11:
          final ti = r.u32();
          if (ti >= m.types.length) throw WasmCompileError('unknown type $ti');
          if (r.byte() != 0) throw WasmCompileError('zero byte expected');
          if (!m.hasTable) throw WasmCompileError('unknown table 0');
          pop(i32T);
          final t = m.types[ti];
          for (var i = t.params.length - 1; i >= 0; i--) {
            pop(t.params[i]);
          }
          for (final x in t.results) {
            push(x);
          }
          code.add(0x11);
          code.add(ti);
        case 0x1a:
          pop();
          code.add(0x1a);
        case 0x1b:
          pop(i32T);
          final t1 = pop();
          final t2 = pop(t1);
          push(t1 == _anyT ? t2 : t1);
          code.add(0x1b);
        case 0x20:
          final i = r.u32();
          if (i >= nLocals) throw WasmCompileError('unknown local $i');
          push(localTypes[i]);
          code.add(0x20);
          code.add(i);
        case 0x21:
          final i = r.u32();
          if (i >= nLocals) throw WasmCompileError('unknown local $i');
          pop(localTypes[i]);
          code.add(0x21);
          code.add(i);
        case 0x22:
          final i = r.u32();
          if (i >= nLocals) throw WasmCompileError('unknown local $i');
          pop(localTypes[i]);
          push(localTypes[i]);
          code.add(0x22);
          code.add(i);
        case 0x23:
          final i = r.u32();
          if (i >= m.globalTypes.length) throw WasmCompileError('unknown global $i');
          push(m.globalTypes[i]);
          code.add(0x23);
          code.add(i);
        case 0x24:
          final i = r.u32();
          if (i >= m.globalTypes.length) throw WasmCompileError('unknown global $i');
          if (!m.globalMutable[i]) throw WasmCompileError('global is immutable');
          pop(m.globalTypes[i]);
          code.add(0x24);
          code.add(i);
        case >= 0x28 && <= 0x35:
          const aligns = [2, 3, 2, 3, 0, 0, 1, 1, 0, 0, 1, 1, 2, 2];
          const res = [i32T, i64T, f32T, f64T, i32T, i32T, i32T, i32T, i64T, i64T, i64T, i64T, i64T, i64T];
          final off = memarg(aligns[op - 0x28]);
          pop(i32T);
          push(res[op - 0x28]);
          code.add(op);
          code.add(off);
        case >= 0x36 && <= 0x3e:
          const aligns = [2, 3, 2, 3, 0, 1, 0, 1, 2];
          const ty = [i32T, i64T, f32T, f64T, i32T, i32T, i64T, i64T, i64T];
          final off = memarg(aligns[op - 0x36]);
          pop(ty[op - 0x36]);
          pop(i32T);
          code.add(op);
          code.add(off);
        case 0x3f:
        case 0x40:
          if (r.byte() != 0) throw WasmCompileError('zero byte expected');
          if (!m.hasMemory) throw WasmCompileError('unknown memory 0');
          if (op == 0x40) pop(i32T);
          push(i32T);
          code.add(op);
        case 0x41:
          push(i32T);
          code.add(0x41);
          code.add(r.s32());
        case 0x42:
          push(i64T);
          code.add(0x42);
          code.add(r.s64());
        case 0x43:
          push(f32T);
          code.add(0x42); // a constant is its bits
          code.add(r.f32bits());
        case 0x44:
          push(f64T);
          code.add(0x42);
          code.add(r.f64bits());
        case 0x45:
          unop(i32T, i32T);
          code.add(op);
        case >= 0x46 && <= 0x4f:
          binop(i32T, i32T);
          code.add(op);
        case 0x50:
          unop(i64T, i32T);
          code.add(op);
        case >= 0x51 && <= 0x5a:
          binop(i64T, i32T);
          code.add(op);
        case >= 0x5b && <= 0x60:
          binop(f32T, i32T);
          code.add(op);
        case >= 0x61 && <= 0x66:
          binop(f64T, i32T);
          code.add(op);
        case >= 0x67 && <= 0x69:
          unop(i32T, i32T);
          code.add(op);
        case >= 0x6a && <= 0x78:
          binop(i32T, i32T);
          code.add(op);
        case >= 0x79 && <= 0x7b:
          unop(i64T, i64T);
          code.add(op);
        case >= 0x7c && <= 0x8a:
          binop(i64T, i64T);
          code.add(op);
        case >= 0x8b && <= 0x91:
          unop(f32T, f32T);
          code.add(op);
        case >= 0x92 && <= 0x98:
          binop(f32T, f32T);
          code.add(op);
        case >= 0x99 && <= 0x9f:
          unop(f64T, f64T);
          code.add(op);
        case >= 0xa0 && <= 0xa6:
          binop(f64T, f64T);
          code.add(op);
        case >= 0xa7 && <= 0xbf:
          const from = [i64T, f32T, f32T, f64T, f64T, i32T, i32T, f32T, f32T, f64T, f64T, i32T, i32T, i64T, i64T, f64T, i32T, i32T, i64T, i64T, f32T, f32T, f64T, i32T, i64T];
          const to = [i32T, i32T, i32T, i32T, i32T, i64T, i64T, i64T, i64T, i64T, i64T, f32T, f32T, f32T, f32T, f32T, f64T, f64T, f64T, f64T, f64T, i32T, i64T, f32T, f64T];
          unop(from[op - 0xa7], to[op - 0xa7]);
          code.add(op);
        default:
          throw WasmCompileError('illegal opcode 0x${op.toRadixString(16)} (not in WebAssembly 1.0)');
      }
    }
  }

  void endCheck(_Ctrl c) {
    if (c.result != 0) pop(c.result);
    if (vals.length != c.height) throw WasmCompileError('type mismatch (values left on the stack at end of block)');
  }
}

// ---------------------------------------------------------------------------------------------
// Running

/// A host function: receives arguments as Dart ints (i32, i64) and doubles (f32, f64) and returns
/// one value of the declared result type, or null for none.
typedef HostFunction = Object? Function(List<Object> args);

/// A host function with a declared type: instantiation fails if the module imports it with another.
class HostImport {
  final FuncType type;
  final HostFunction fn;
  HostImport(this.type, this.fn);
}

/// An imported global with a declared type and its raw bits.
class HostGlobal {
  final int type;
  final int bits;
  HostGlobal(this.type, this.bits);
}

/// Linear memory with a page cap the host chooses.
class WasmMemory {
  Uint8List bytes;
  ByteData data;
  final int maxPages;
  WasmMemory(int pages, this.maxPages)
      : bytes = Uint8List(pages * pageSize),
        data = ByteData(0) {
    data = ByteData.sublistView(bytes);
  }
  int get pages => bytes.length ~/ pageSize;
  int grow(int delta) {
    final old = pages;
    if (delta < 0 || old + delta > maxPages) return -1;
    if (delta == 0) return old;
    final n = Uint8List((old + delta) * pageSize)..setRange(0, bytes.length, bytes);
    bytes = n;
    data = ByteData.sublistView(n);
    return old;
  }
}

/// Limits for one instance. [deadline] is checked during execution; set it before each call.
class WasmLimits {
  /// Highest number of 64 KiB pages the instance may have.
  final int maxPages;
  final int maxCallDepth;
  final int maxStackSlots;
  const WasmLimits({this.maxPages = 512, this.maxCallDepth = 512, this.maxStackSlots = 1 << 18});
}

final _scratch = ByteData(8);
double _f32(int bits) {
  _scratch.setUint32(0, bits & 0xffffffff);
  return _scratch.getFloat32(0);
}

int _bits32(double v) {
  _scratch.setFloat32(0, v);
  return _scratch.getUint32(0);
}

double _f64(int bits) {
  _scratch.setInt64(0, bits);
  return _scratch.getFloat64(0);
}

int _bits64(double v) {
  _scratch.setFloat64(0, v);
  return _scratch.getInt64(0);
}

double _fround(double v) {
  _scratch.setFloat32(0, v);
  return _scratch.getFloat32(0);
}

const int _min64 = -9223372036854775808;
bool _ltU64(int a, int b) => (a ^ _min64) < (b ^ _min64);

int _divU64(int a, int b) {
  if (b < 0) return _ltU64(a, b) ? 0 : 1;
  if (a >= 0) return a ~/ b;
  var q = ((a >>> 1) ~/ b) << 1;
  final rem = a - q * b;
  if (!_ltU64(rem, b)) q++;
  return q;
}

int _clz32(int x) {
  x &= 0xffffffff;
  if (x == 0) return 32;
  return 32 - x.bitLength;
}

int _ctz32(int x) {
  x &= 0xffffffff;
  if (x == 0) return 32;
  return (x & -x).bitLength - 1;
}

int _clz64(int x) {
  if (x == 0) return 64;
  if (x < 0) return 0;
  return 64 - x.bitLength;
}

int _ctz64(int x) {
  if (x == 0) return 64;
  if (x == _min64) return 63;
  return (x & -x).bitLength - 1;
}

int _popcnt(int x) {
  var n = 0;
  while (x != 0) {
    x &= x - 1;
    n++;
  }
  return n;
}

double _fmin(double a, double b) {
  if (a.isNaN || b.isNaN) return double.nan;
  if (a == 0 && b == 0) return (a.isNegative || b.isNegative) ? -0.0 : 0.0;
  return a < b ? a : b;
}

double _fmax(double a, double b) {
  if (a.isNaN || b.isNaN) return double.nan;
  if (a == 0 && b == 0) return (a.isNegative && b.isNegative) ? -0.0 : 0.0;
  return a > b ? a : b;
}

double _nearest(double x) {
  if (x.isNaN) return double.nan;
  if (x.isInfinite || x == 0) return x;
  final f = x.floorToDouble();
  final diff = x - f;
  double r;
  if (diff < 0.5) {
    r = f;
  } else if (diff > 0.5) {
    r = f + 1;
  } else {
    r = (f % 2 == 0) ? f : f + 1;
  }
  if (r == 0 && x.isNegative) return -0.0;
  return r;
}

// Unsigned 64-bit integer to double with one rounding.
double _u64ToF64(int a) {
  if (a >= 0) return a.toDouble();
  return ((a >>> 1) | (a & 1)).toDouble() * 2.0;
}

// 64-bit integer to float32 with a single rounding: squeeze to 53 significant bits keeping a sticky
// bit, so the double holds no rounding of its own that the float32 rounding could compound.
double _s64ToF32(int a) {
  if (a > -(1 << 53) && a < (1 << 53)) return _fround(a.toDouble());
  final neg = a < 0;
  final m = neg ? -a : a; // a == min64 stays min64: handled as unsigned below
  return neg ? -_u64ToF32(m) : _u64ToF32(m);
}

double _u64ToF32(int a) {
  if (a >= 0 && a < (1 << 53)) return _fround(a.toDouble());
  final bl = a < 0 ? 64 : a.bitLength;
  final shift = bl - 53;
  final low = a & ((1 << shift) - 1);
  final hi = (a >>> shift) | (low != 0 ? 1 : 0);
  return _fround(hi.toDouble() * math.pow(2, shift));
}

int _truncS32(double v) {
  if (v.isNaN) throw WasmTrap('invalid conversion to integer');
  final t = v.truncateToDouble();
  if (t < -2147483648.0 || t > 2147483647.0) throw WasmTrap('integer overflow');
  return t.toInt();
}

int _truncU32(double v) {
  if (v.isNaN) throw WasmTrap('invalid conversion to integer');
  final t = v.truncateToDouble();
  if (t <= -1.0 || t >= 4294967296.0) throw WasmTrap('integer overflow');
  return t.toInt().toSigned(32);
}

int _truncS64(double v) {
  if (v.isNaN) throw WasmTrap('invalid conversion to integer');
  final t = v.truncateToDouble();
  if (t < -9223372036854775808.0 || t >= 9223372036854775808.0) throw WasmTrap('integer overflow');
  return t.toInt();
}

int _truncU64(double v) {
  if (v.isNaN) throw WasmTrap('invalid conversion to integer');
  final t = v.truncateToDouble();
  if (t <= -1.0 || t >= 18446744073709551616.0) throw WasmTrap('integer overflow');
  if (t < 9223372036854775808.0) return t.toInt();
  return (t - 9223372036854775808.0).toInt() ^ _min64;
}

/// An instantiated module.
class WasmInstance {
  final WasmModule module;
  final WasmLimits limits;
  final List<HostFunction?> _host;
  WasmMemory? memory;
  final List<int?> table;
  final Int64List globals;
  late final Int64List _stack;
  int _depth = 0;

  /// Execution stops with a [WasmTrap] once the stopwatch passes this many microseconds. 0: no limit.
  int deadlineUs = 0;
  final Stopwatch clock = Stopwatch()..start();
  int _fuel = 0;

  /// [imports] maps "module.name" to a host function, or for an imported global to its raw value.
  WasmInstance(this.module, Map<String, Object> imports, {this.limits = const WasmLimits()})
      : _host = List.filled(module.importedFuncs, null),
        table = List.filled(module.hasTable ? module.tableMin : 0, null),
        globals = Int64List(module.globalTypes.length) {
    _stack = Int64List(limits.maxStackSlots);
    var fi = 0, gi = 0;
    for (final imp in module.imports) {
      final key = '${imp.module}.${imp.name}';
      final v = imports[key];
      switch (imp.kind) {
        case 0:
          if (v is HostImport) {
            if (v.type.sig != module.types[imp.index].sig) throw WasmLinkError('incompatible import type for $key');
            _host[fi++] = v.fn;
          } else if (v is HostFunction) {
            _host[fi++] = v;
          } else {
            throw WasmLinkError(v == null ? 'unknown import $key' : 'incompatible import type for $key');
          }
        case 3:
          if (v is HostGlobal) {
            if (v.type != module.globalTypes[imp.index]) throw WasmLinkError('incompatible import type for $key');
            globals[gi++] = v.bits;
          } else if (v is int) {
            globals[gi++] = v;
          } else {
            throw WasmLinkError(v == null ? 'unknown import $key' : 'incompatible import type for $key');
          }
        default:
          throw WasmLinkError('import $key: only functions and globals can be imported into a layer');
      }
    }
    if (module.hasMemory) {
      if (module.memMin > limits.maxPages) throw WasmLinkError('the module asks for ${module.memMin} pages of memory at start; the limit is ${limits.maxPages}');
      final cap = math.min(module.memMax ?? 65536, limits.maxPages);
      memory = WasmMemory(module.memMin, cap);
    }
    for (var i = 0; i < module.globals.length; i++) {
      final g = module.globals[i];
      globals[module.importedGlobals + i] = g.initOp == 0x23 ? globals[g.initVal] : g.initVal;
    }
    int offset(int op, int val) => (op == 0x23 ? globals[val] : val) & 0xffffffff;
    // WebAssembly 1.0: every segment is checked before any is written.
    for (final e in module.elems) {
      final o = offset(e.offsetOp, e.offsetVal);
      if (o + e.funcs.length > table.length) throw WasmLinkError('elements segment does not fit');
    }
    for (final d in module.datas) {
      final o = offset(d.offsetOp, d.offsetVal);
      if (o + d.bytes.length > (memory?.bytes.length ?? 0)) throw WasmLinkError('data segment does not fit');
    }
    for (final e in module.elems) {
      final o = offset(e.offsetOp, e.offsetVal);
      for (var i = 0; i < e.funcs.length; i++) {
        table[o + i] = e.funcs[i];
      }
    }
    for (final d in module.datas) {
      memory!.bytes.setRange(offset(d.offsetOp, d.offsetVal), offset(d.offsetOp, d.offsetVal) + d.bytes.length, d.bytes);
    }
    if (module.start != null) {
      try {
        _invoke(module.start!, 0);
      } on WasmTrap catch (e) {
        throw WasmLinkError('start function trapped: ${e.message}');
      }
    }
  }

  bool hasExport(String name, [int kind = 0]) => module.exports[name]?.$1 == kind;

  /// The value of an exported global, as a Dart value.
  Object global(String name) {
    final e = module.exports[name];
    if (e == null || e.$1 != 3) throw ArgumentError('no exported global $name');
    return _out(module.globalTypes[e.$2], globals[e.$2]);
  }

  /// Calls an exported function. Arguments are Dart ints and doubles; returns the result or null.
  Object? call(String name, [List<Object> args = const []]) {
    final e = module.exports[name];
    if (e == null || e.$1 != 0) throw ArgumentError('no exported function $name');
    final t = module.typeOfFunc(e.$2);
    if (args.length != t.params.length) throw ArgumentError('$name takes ${t.params.length} arguments');
    for (var i = 0; i < args.length; i++) {
      _stack[i] = _in(t.params[i], args[i]);
    }
    _depth = 0;
    _fuel = 0;
    _invoke(e.$2, 0);
    return t.results.isEmpty ? null : _out(t.results[0], _stack[0]);
  }

  /// Calls an exported function with raw argument bits (as on the value stack) and returns the
  /// result's raw bits, or null. For tests that must compare NaN payloads exactly.
  int? callRaw(String name, List<int> bits) {
    final e = module.exports[name];
    if (e == null || e.$1 != 0) throw ArgumentError('no exported function $name');
    final t = module.typeOfFunc(e.$2);
    for (var i = 0; i < bits.length; i++) {
      _stack[i] = bits[i];
    }
    _depth = 0;
    _fuel = 0;
    _invoke(e.$2, 0);
    return t.results.isEmpty ? null : _stack[0];
  }

  /// The raw bits of an exported global.
  int globalRaw(String name) {
    final e = module.exports[name];
    if (e == null || e.$1 != 3) throw ArgumentError('no exported global $name');
    return globals[e.$2];
  }

  /// An exported function as a typed import for another instance.
  HostImport exportedImport(String name) => HostImport(module.typeOfFunc(module.exports[name]!.$2), exportedFunction(name));

  /// An exported global as a typed import for another instance.
  HostGlobal exportedGlobal(String name) => HostGlobal(module.globalTypes[module.exports[name]!.$2], globalRaw(name));

  /// An exported function as a host function, so another instance can import it.
  HostFunction exportedFunction(String name) {
    final e = module.exports[name];
    if (e == null || e.$1 != 0) throw ArgumentError('no exported function $name');
    final t = module.typeOfFunc(e.$2);
    return (List<Object> args) {
      for (var i = 0; i < args.length; i++) {
        _stack[i] = _in(t.params[i], args[i]);
      }
      final saved = _depth;
      _invoke(e.$2, 0);
      _depth = saved;
      return t.results.isEmpty ? null : _out(t.results[0], _stack[0]);
    };
  }

  static int _in(int t, Object v) {
    switch (t) {
      case i32T:
        return (v as int).toSigned(32);
      case i64T:
        return v as int;
      case f32T:
        return _bits32((v as num).toDouble());
      default:
        return _bits64((v as num).toDouble());
    }
  }

  static Object _out(int t, int bits) {
    switch (t) {
      case i32T:
      case i64T:
        return bits;
      case f32T:
        return _f32(bits);
      default:
        return _f64(bits);
    }
  }

  void _tick() {
    _fuel = 2000;
    if (deadlineUs > 0 && clock.elapsedMicroseconds > deadlineUs) throw WasmTrap('ran past its time limit');
  }

  // Runs function [fi] with its arguments at _stack[fp...]. Leaves its result (if any) at _stack[fp].
  void _invoke(int fi, int fp) {
    if (fi < module.importedFuncs) {
      final t = module.typeOfFunc(fi);
      final args = <Object>[for (var i = 0; i < t.params.length; i++) _out(t.params[i], _stack[fp + i])];
      final r = _host[fi]!(args);
      if (t.results.isNotEmpty) {
        if (r == null) throw WasmTrap('host function returned no value');
        _stack[fp] = _in(t.results[0], r);
      }
      return;
    }
    final f = module.funcs[fi - module.importedFuncs];
    final t = module.types[f.typeIndex];
    final nParams = t.params.length;
    final nLocals = nParams + f.locals.length;
    if (fp + nLocals + f.maxStack + 8 >= _stack.length) throw WasmTrap('call stack exhausted (value stack)');
    if (++_depth > limits.maxCallDepth) throw WasmTrap('call stack exhausted');
    for (var i = nParams; i < nLocals; i++) {
      _stack[fp + i] = 0;
    }
    final s = _stack;
    final code = f.code;
    var sp = fp + nLocals;
    var pc = 0;
    final mem = memory;
    while (true) {
      final op = code[pc++];
      switch (op) {
        case 0x00:
          throw WasmTrap('unreachable executed');
        case _opJmp:
          pc = code[pc];
        case _opIf:
          if (s[--sp] == 0) {
            pc = code[pc];
          } else {
            pc++;
          }
        case _opBr:
          final target = code[pc];
          if (target < pc && --_fuel <= 0) _tick();
          final arity = code[pc + 1], h = fp + code[pc + 2];
          if (arity == 1) s[h] = s[sp - 1];
          sp = h + arity;
          pc = target;
        case _opBrIf:
          if (s[--sp] != 0) {
            final target = code[pc];
            if (target < pc && --_fuel <= 0) _tick();
            final arity = code[pc + 1], h = fp + code[pc + 2];
            if (arity == 1) s[h] = s[sp - 1];
            sp = h + arity;
            pc = target;
          } else {
            pc += 3;
          }
        case _opBrTable:
          final n = code[pc];
          var i = s[--sp] & 0xffffffff;
          if (i > n) i = n;
          final at = pc + 1 + i * 3;
          final target = code[at];
          if (target < pc && --_fuel <= 0) _tick();
          final arity = code[at + 1], h = fp + code[at + 2];
          if (arity == 1) s[h] = s[sp - 1];
          sp = h + arity;
          pc = target;
        case _opReturn:
          if (t.results.isNotEmpty) s[fp] = s[sp - 1];
          _depth--;
          return;
        case 0x10:
          if (--_fuel <= 0) _tick();
          final callee = code[pc++];
          final ct = module.typeOfFunc(callee);
          final base = sp - ct.params.length;
          _invoke(callee, base);
          sp = base + ct.results.length;
        case 0x11:
          if (--_fuel <= 0) _tick();
          final want = module.types[code[pc++]];
          final idx = s[--sp] & 0xffffffff;
          if (idx >= table.length) throw WasmTrap('undefined element');
          final callee = table[idx];
          if (callee == null) throw WasmTrap('uninitialized element');
          if (module.typeOfFunc(callee).sig != want.sig) throw WasmTrap('indirect call type mismatch');
          final base = sp - want.params.length;
          _invoke(callee, base);
          sp = base + want.results.length;
        case 0x1a:
          sp--;
        case 0x1b:
          final c = s[--sp];
          sp--;
          if (c == 0) s[sp - 1] = s[sp];
        case 0x20:
          s[sp++] = s[fp + code[pc++]];
        case 0x21:
          s[fp + code[pc++]] = s[--sp];
        case 0x22:
          s[fp + code[pc++]] = s[sp - 1];
        case 0x23:
          s[sp++] = globals[code[pc++]];
        case 0x24:
          globals[code[pc++]] = s[--sp];
        case >= 0x28 && <= 0x3e:
          final off = code[pc++];
          if (op <= 0x35) {
            final a = (s[sp - 1] & 0xffffffff) + off;
            const sizes = [4, 8, 4, 8, 1, 1, 2, 2, 1, 1, 2, 2, 4, 4];
            if (a + sizes[op - 0x28] > mem!.bytes.length) throw WasmTrap('out of bounds memory access');
            final d = mem.data;
            int v;
            switch (op) {
              case 0x28:
                v = d.getInt32(a, Endian.little);
              case 0x29:
                v = d.getInt64(a, Endian.little);
              case 0x2a:
                v = d.getUint32(a, Endian.little);
              case 0x2b:
                v = d.getInt64(a, Endian.little);
              case 0x2c:
                v = d.getInt8(a);
              case 0x2d:
                v = d.getUint8(a);
              case 0x2e:
                v = d.getInt16(a, Endian.little);
              case 0x2f:
                v = d.getUint16(a, Endian.little);
              case 0x30:
                v = d.getInt8(a);
              case 0x31:
                v = d.getUint8(a);
              case 0x32:
                v = d.getInt16(a, Endian.little);
              case 0x33:
                v = d.getUint16(a, Endian.little);
              case 0x34:
                v = d.getInt32(a, Endian.little);
              default:
                v = d.getUint32(a, Endian.little);
            }
            s[sp - 1] = v;
          } else {
            final v = s[--sp];
            final a = (s[--sp] & 0xffffffff) + off;
            const sizes = [4, 8, 4, 8, 1, 2, 1, 2, 4];
            if (a + sizes[op - 0x36] > mem!.bytes.length) throw WasmTrap('out of bounds memory access');
            final d = mem.data;
            switch (op) {
              case 0x36:
              case 0x38:
              case 0x3e:
                d.setUint32(a, v & 0xffffffff, Endian.little);
              case 0x37:
              case 0x39:
                d.setInt64(a, v, Endian.little);
              case 0x3a:
              case 0x3c:
                d.setUint8(a, v & 0xff);
              case 0x3b:
              case 0x3d:
                d.setUint16(a, v & 0xffff, Endian.little);
            }
          }
        case 0x3f:
          s[sp++] = mem!.pages;
        case 0x40:
          s[sp - 1] = mem!.grow(s[sp - 1] & 0xffffffff).toSigned(32);
        case 0x41:
        case 0x42:
          s[sp++] = code[pc++];
        // ---- i32 ----
        case 0x45:
          s[sp - 1] = s[sp - 1] == 0 ? 1 : 0;
        case >= 0x46 && <= 0x4f:
          final b = s[--sp], a = s[sp - 1];
          bool r;
          switch (op) {
            case 0x46:
              r = a == b;
            case 0x47:
              r = a != b;
            case 0x48:
              r = a < b;
            case 0x49:
              r = (a & 0xffffffff) < (b & 0xffffffff);
            case 0x4a:
              r = a > b;
            case 0x4b:
              r = (a & 0xffffffff) > (b & 0xffffffff);
            case 0x4c:
              r = a <= b;
            case 0x4d:
              r = (a & 0xffffffff) <= (b & 0xffffffff);
            case 0x4e:
              r = a >= b;
            default:
              r = (a & 0xffffffff) >= (b & 0xffffffff);
          }
          s[sp - 1] = r ? 1 : 0;
        // ---- i64 compare ----
        case 0x50:
          s[sp - 1] = s[sp - 1] == 0 ? 1 : 0;
        case >= 0x51 && <= 0x5a:
          final b = s[--sp], a = s[sp - 1];
          bool r;
          switch (op) {
            case 0x51:
              r = a == b;
            case 0x52:
              r = a != b;
            case 0x53:
              r = a < b;
            case 0x54:
              r = _ltU64(a, b);
            case 0x55:
              r = a > b;
            case 0x56:
              r = _ltU64(b, a);
            case 0x57:
              r = a <= b;
            case 0x58:
              r = !_ltU64(b, a);
            case 0x59:
              r = a >= b;
            default:
              r = !_ltU64(a, b);
          }
          s[sp - 1] = r ? 1 : 0;
        // ---- float compare ----
        case >= 0x5b && <= 0x66:
          final f32 = op <= 0x60;
          final b = f32 ? _f32(s[--sp]) : _f64(s[--sp]);
          final a = f32 ? _f32(s[sp - 1]) : _f64(s[sp - 1]);
          final k = f32 ? op - 0x5b : op - 0x61;
          bool r;
          switch (k) {
            case 0:
              r = a == b;
            case 1:
              r = a != b;
            case 2:
              r = a < b;
            case 3:
              r = a > b;
            case 4:
              r = a <= b;
            default:
              r = a >= b;
          }
          s[sp - 1] = r ? 1 : 0;
        // ---- i32 arithmetic ----
        case 0x67:
          s[sp - 1] = _clz32(s[sp - 1]);
        case 0x68:
          s[sp - 1] = _ctz32(s[sp - 1]);
        case 0x69:
          s[sp - 1] = _popcnt(s[sp - 1] & 0xffffffff);
        case >= 0x6a && <= 0x78:
          final b = s[--sp], a = s[sp - 1];
          int r;
          switch (op) {
            case 0x6a:
              r = a + b;
            case 0x6b:
              r = a - b;
            case 0x6c:
              r = a * b;
            case 0x6d:
              if (b == 0) throw WasmTrap('integer divide by zero');
              if (a == -2147483648 && b == -1) throw WasmTrap('integer overflow');
              r = a ~/ b;
            case 0x6e:
              if (b == 0) throw WasmTrap('integer divide by zero');
              r = (a & 0xffffffff) ~/ (b & 0xffffffff);
            case 0x6f:
              if (b == 0) throw WasmTrap('integer divide by zero');
              r = a.remainder(b);
            case 0x70:
              if (b == 0) throw WasmTrap('integer divide by zero');
              r = (a & 0xffffffff).remainder(b & 0xffffffff);
            case 0x71:
              r = a & b;
            case 0x72:
              r = a | b;
            case 0x73:
              r = a ^ b;
            case 0x74:
              r = a << (b & 31);
            case 0x75:
              r = a >> (b & 31);
            case 0x76:
              r = (a & 0xffffffff) >> (b & 31);
            case 0x77:
              final k = b & 31, x = a & 0xffffffff;
              r = (x << k) | (x >> (32 - k));
            default:
              final k = b & 31, x = a & 0xffffffff;
              r = (x >> k) | (x << (32 - k));
          }
          s[sp - 1] = r.toSigned(32);
        // ---- i64 arithmetic ----
        case 0x79:
          s[sp - 1] = _clz64(s[sp - 1]);
        case 0x7a:
          s[sp - 1] = _ctz64(s[sp - 1]);
        case 0x7b:
          s[sp - 1] = _popcnt(s[sp - 1]);
        case >= 0x7c && <= 0x8a:
          final b = s[--sp], a = s[sp - 1];
          int r;
          switch (op) {
            case 0x7c:
              r = a + b;
            case 0x7d:
              r = a - b;
            case 0x7e:
              r = a * b;
            case 0x7f:
              if (b == 0) throw WasmTrap('integer divide by zero');
              if (a == _min64 && b == -1) throw WasmTrap('integer overflow');
              r = a ~/ b;
            case 0x80:
              if (b == 0) throw WasmTrap('integer divide by zero');
              r = _divU64(a, b);
            case 0x81:
              if (b == 0) throw WasmTrap('integer divide by zero');
              r = b == -1 ? 0 : a.remainder(b);
            case 0x82:
              if (b == 0) throw WasmTrap('integer divide by zero');
              r = a - _divU64(a, b) * b;
            case 0x83:
              r = a & b;
            case 0x84:
              r = a | b;
            case 0x85:
              r = a ^ b;
            case 0x86:
              r = a << (b & 63);
            case 0x87:
              r = a >> (b & 63);
            case 0x88:
              r = a >>> (b & 63);
            case 0x89:
              final k = b & 63;
              r = k == 0 ? a : (a << k) | (a >>> (64 - k));
            default:
              final k = b & 63;
              r = k == 0 ? a : (a >>> k) | (a << (64 - k));
          }
          s[sp - 1] = r;
        // ---- f32 ----
        case 0x8b:
          s[sp - 1] = s[sp - 1] & 0x7fffffff;
        case 0x8c:
          s[sp - 1] = (s[sp - 1] ^ 0x80000000) & 0xffffffff;
        case >= 0x8d && <= 0x91:
          final a = _f32(s[sp - 1]);
          double r;
          switch (op) {
            case 0x8d:
              r = a.ceilToDouble();
            case 0x8e:
              r = a.floorToDouble();
            case 0x8f:
              r = a.truncateToDouble();
            case 0x90:
              r = _nearest(a);
            default:
              r = math.sqrt(a);
          }
          s[sp - 1] = _bits32(r);
        case >= 0x92 && <= 0x98:
          final bb = s[--sp], ab = s[sp - 1];
          if (op == 0x98) {
            s[sp - 1] = (ab & 0x7fffffff) | (bb & 0x80000000);
            break;
          }
          final b = _f32(bb), a = _f32(ab);
          double r;
          switch (op) {
            case 0x92:
              r = a + b;
            case 0x93:
              r = a - b;
            case 0x94:
              r = a * b;
            case 0x95:
              r = a / b;
            case 0x96:
              r = _fmin(a, b);
            default:
              r = _fmax(a, b);
          }
          s[sp - 1] = _bits32(r);
        // ---- f64 ----
        case 0x99:
          s[sp - 1] = s[sp - 1] & 0x7fffffffffffffff;
        case 0x9a:
          s[sp - 1] = s[sp - 1] ^ _min64;
        case >= 0x9b && <= 0x9f:
          final a = _f64(s[sp - 1]);
          double r;
          switch (op) {
            case 0x9b:
              r = a.ceilToDouble();
            case 0x9c:
              r = a.floorToDouble();
            case 0x9d:
              r = a.truncateToDouble();
            case 0x9e:
              r = _nearest(a);
            default:
              r = math.sqrt(a);
          }
          s[sp - 1] = _bits64(r);
        case >= 0xa0 && <= 0xa6:
          final bb = s[--sp], ab = s[sp - 1];
          if (op == 0xa6) {
            s[sp - 1] = (ab & 0x7fffffffffffffff) | (bb & _min64);
            break;
          }
          final b = _f64(bb), a = _f64(ab);
          double r;
          switch (op) {
            case 0xa0:
              r = a + b;
            case 0xa1:
              r = a - b;
            case 0xa2:
              r = a * b;
            case 0xa3:
              r = a / b;
            case 0xa4:
              r = _fmin(a, b);
            default:
              r = _fmax(a, b);
          }
          s[sp - 1] = _bits64(r);
        // ---- conversions ----
        case 0xa7:
          s[sp - 1] = s[sp - 1].toSigned(32);
        case 0xa8:
          s[sp - 1] = _truncS32(_f32(s[sp - 1]));
        case 0xa9:
          s[sp - 1] = _truncU32(_f32(s[sp - 1]));
        case 0xaa:
          s[sp - 1] = _truncS32(_f64(s[sp - 1]));
        case 0xab:
          s[sp - 1] = _truncU32(_f64(s[sp - 1]));
        case 0xac:
          s[sp - 1] = s[sp - 1].toSigned(32);
        case 0xad:
          s[sp - 1] = s[sp - 1] & 0xffffffff;
        case 0xae:
          s[sp - 1] = _truncS64(_f32(s[sp - 1]));
        case 0xaf:
          s[sp - 1] = _truncU64(_f32(s[sp - 1]));
        case 0xb0:
          s[sp - 1] = _truncS64(_f64(s[sp - 1]));
        case 0xb1:
          s[sp - 1] = _truncU64(_f64(s[sp - 1]));
        case 0xb2:
          s[sp - 1] = _bits32(s[sp - 1].toSigned(32).toDouble());
        case 0xb3:
          s[sp - 1] = _bits32((s[sp - 1] & 0xffffffff).toDouble());
        case 0xb4:
          s[sp - 1] = _bits32(_s64ToF32(s[sp - 1]));
        case 0xb5:
          s[sp - 1] = _bits32(_u64ToF32(s[sp - 1]));
        case 0xb6:
          s[sp - 1] = _bits32(_f64(s[sp - 1]));
        case 0xb7:
          s[sp - 1] = _bits64(s[sp - 1].toSigned(32).toDouble());
        case 0xb8:
          s[sp - 1] = _bits64((s[sp - 1] & 0xffffffff).toDouble());
        case 0xb9:
          s[sp - 1] = _bits64(s[sp - 1].toDouble());
        case 0xba:
          s[sp - 1] = _bits64(_u64ToF64(s[sp - 1]));
        case 0xbb:
          s[sp - 1] = _bits64(_f32(s[sp - 1]));
        case 0xbc:
          s[sp - 1] = (s[sp - 1] & 0xffffffff).toSigned(32);
        case 0xbd:
        case 0xbe:
          break; // reinterpret: the bits are the value
        case 0xbf:
          break;
        default:
          throw WasmTrap('bad internal opcode $op');
      }
    }
  }
}
