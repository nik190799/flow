// WebAssembly 1.0 check (SPEC.md section 6.4): a whitelist walk over every section and instruction
// that names the first post-1.0 feature it finds, followed by full validation in the interpreter.
// Returns null for a valid 1.0 module, or a sentence saying why not.
import 'dart:typed_data';
import 'wasm.dart';

const _names = {
  0xc0: 'sign extension (i32.extend8_s)', 0xc1: 'sign extension (i32.extend16_s)', 0xc2: 'sign extension (i64.extend8_s)',
  0xc3: 'sign extension (i64.extend16_s)', 0xc4: 'sign extension (i64.extend32_s)', 0xfc: 'bulk memory or non-trapping float-to-int (0xFC prefix)',
  0xfd: 'SIMD (0xFD prefix)', 0xfe: 'threads (0xFE prefix)', 0x1c: 'reference types (typed select)', 0x25: 'reference types (table.get)',
  0x26: 'reference types (table.set)', 0xd0: 'reference types (ref.null)', 0xd1: 'reference types (ref.is_null)', 0xd2: 'reference types (ref.func)',
  0x12: 'tail calls (return_call)', 0x13: 'tail calls (return_call_indirect)', 0x06: 'exceptions (try)', 0x08: 'exceptions (throw)', 0x1f: 'exceptions (try_table)',
};
const _valtypes = {0x7f, 0x7e, 0x7d, 0x7c};

class _NotV1 implements Exception {
  final String what;
  _NotV1(this.what);
}

Never _no(String what) => throw _NotV1(what);

class _R {
  final Uint8List b;
  int o;
  final int end;
  _R(this.b, this.o, this.end);
  int byte() {
    if (o >= end) throw const FormatException('unexpected end');
    return b[o++];
  }

  int u32() {
    var r = 0, s = 0, x = 0;
    do {
      x = byte();
      r += (x & 0x7f) * (1 << s);
      s += 7;
      if (s > 35) throw const FormatException('LEB too long');
    } while (x & 0x80 != 0);
    return r;
  }

  void sleb(int max) {
    var s = 0, x = 0;
    do {
      x = byte();
      s += 7;
      if (s > max + 7) throw const FormatException('LEB too long');
    } while (x & 0x80 != 0);
  }

  void skip(int n) {
    if (o + n > end) throw const FormatException('unexpected end');
    o += n;
  }

  void name() => skip(u32());
  int vec(void Function(int) f) {
    final n = u32();
    for (var i = 0; i < n; i++) {
      f(i);
    }
    return n;
  }
}

void _limits(_R r) {
  final f = r.byte();
  if (f > 1) _no(f & 2 != 0 ? 'threads (shared memory)' : 'memory64 or unknown limits');
  r.u32();
  if (f == 1) r.u32();
}

void _valtype(_R r) {
  final t = r.byte();
  if (!_valtypes.contains(t)) _no(t == 0x7b ? 'SIMD (v128 type)' : 'reference types (non-number value type)');
}

void _initExpr(_R r) {
  final op = r.byte();
  if (op == 0x41) {
    r.sleb(32);
  } else if (op == 0x42) {
    r.sleb(64);
  } else if (op == 0x43) {
    r.skip(4);
  } else if (op == 0x44) {
    r.skip(8);
  } else if (op == 0x23) {
    r.u32();
  } else {
    _no(_names[op] ?? 'extended constant expressions (opcode 0x${op.toRadixString(16)})');
  }
  if (r.byte() != 0x0b) _no('extended constant expressions');
}

void _blocktype(_R r) {
  final t = r.b[r.o];
  if (t == 0x40 || _valtypes.contains(t)) {
    r.o++;
    return;
  }
  _no('multi-value (block with a type index)');
}

void _code(_R r) {
  var depth = 1;
  while (depth > 0) {
    final op = r.byte();
    if (op == 0x02 || op == 0x03 || op == 0x04) {
      _blocktype(r);
      depth++;
    } else if (op == 0x0b) {
      depth--;
    } else if (op == 0x00 || op == 0x01 || op == 0x05 || op == 0x0f || op == 0x1a || op == 0x1b) {
    } else if (op == 0x0c || op == 0x0d || op == 0x10 || (op >= 0x20 && op <= 0x24)) {
      r.u32();
    } else if (op == 0x0e) {
      r.vec((_) => r.u32());
      r.u32();
    } else if (op == 0x11) {
      r.u32();
      if (r.byte() != 0x00) _no('reference types (call_indirect on a table other than 0)');
    } else if (op >= 0x28 && op <= 0x3e) {
      r.u32();
      r.u32();
    } else if (op == 0x3f || op == 0x40) {
      if (r.byte() != 0x00) _no('multi-memory');
    } else if (op == 0x41) {
      r.sleb(32);
    } else if (op == 0x42) {
      r.sleb(64);
    } else if (op == 0x43) {
      r.skip(4);
    } else if (op == 0x44) {
      r.skip(8);
    } else if (op >= 0x45 && op <= 0xbf) {
    } else {
      _no(_names[op] ?? 'opcode 0x${op.toRadixString(16)}');
    }
  }
}

String? wasm1Problem(Uint8List b) {
  try {
    final r = _R(b, 0, b.length);
    if (r.byte() != 0 || r.byte() != 0x61 || r.byte() != 0x73 || r.byte() != 0x6d) _no('bad magic');
    if (r.byte() != 1 || r.byte() != 0 || r.byte() != 0 || r.byte() != 0) _no('a binary version other than 1');
    final mutGlobals = <bool>[];
    var tables = 0, mems = 0, last = 0;
    while (r.o < r.end) {
      final id = r.byte(), size = r.u32(), end = r.o + size;
      if (end > r.end) _no('truncated section');
      final s = _R(b, r.o, end);
      if (id > 11) _no(id == 12 ? 'bulk memory (data count section)' : id == 13 ? 'exceptions (tag section)' : 'unknown section $id');
      if (id != 0) {
        if (id <= last) _no('sections out of order');
        last = id;
      }
      switch (id) {
        case 0:
          break;
        case 1:
          s.vec((_) {
            if (s.byte() != 0x60) _no('non-function type');
            s.vec((_) => _valtype(s));
            if (s.vec((_) => _valtype(s)) > 1) _no('multi-value (function with more than one result)');
          });
        case 2:
          s.vec((_) {
            s.name();
            s.name();
            final kind = s.byte();
            if (kind == 0) {
              s.u32();
            } else if (kind == 1) {
              if (s.byte() != 0x70) _no('reference types (non-funcref table)');
              _limits(s);
              tables++;
            } else if (kind == 2) {
              _limits(s);
              mems++;
            } else if (kind == 3) {
              _valtype(s);
              if (s.byte() != 0) _no('mutable global import');
              mutGlobals.add(false);
            } else {
              _no(kind == 4 ? 'exceptions (tag import)' : 'import kind $kind');
            }
          });
        case 3:
          s.vec((_) => s.u32());
        case 4:
          s.vec((_) {
            if (s.byte() != 0x70) _no('reference types (non-funcref table)');
            _limits(s);
            tables++;
          });
        case 5:
          s.vec((_) {
            _limits(s);
            mems++;
          });
        case 6:
          s.vec((_) {
            _valtype(s);
            final m = s.byte();
            if (m > 1) _no('bad global mutability');
            _initExpr(s);
            mutGlobals.add(m == 1);
          });
        case 7:
          s.vec((_) {
            s.name();
            final kind = s.byte(), idx = s.u32();
            if (kind > 3) _no('export kind $kind');
            if (kind == 3 && idx < mutGlobals.length && mutGlobals[idx]) _no('mutable global export');
          });
        case 8:
          s.u32();
        case 9:
          s.vec((_) {
            if (s.u32() != 0) _no('bulk memory or reference types (element segment flags)');
            _initExpr(s);
            s.vec((_) => s.u32());
          });
        case 10:
          s.vec((_) {
            final len = s.u32(), bodyEnd = s.o + len;
            final c = _R(b, s.o, bodyEnd);
            c.vec((_) {
              c.u32();
              _valtype(c);
            });
            _code(c);
            if (c.o != bodyEnd) _no('function body has bytes after its end');
            s.o = bodyEnd;
          });
        case 11:
          s.vec((_) {
            if (s.u32() != 0) _no('bulk memory (passive or explicit-index data segment)');
            _initExpr(s);
            s.skip(s.u32());
          });
      }
      if (id != 0 && s.o != end) _no('section $id has trailing bytes');
      r.o = end;
    }
    if (tables > 1) _no('reference types (more than one table)');
    if (mems > 1) _no('multi-memory');
  } on _NotV1 catch (e) {
    return 'uses ${e.what}, which is beyond WebAssembly 1.0';
  } catch (e) {
    return 'could not be read as WebAssembly 1.0: $e';
  }
  try {
    WasmModule(b);
  } on WasmCompileError catch (e) {
    return 'is not a valid WebAssembly module (${e.message})';
  }
  return null;
}
