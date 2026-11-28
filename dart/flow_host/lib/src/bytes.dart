// Byte helpers shared by every module: strict base64url, SHA-256, strict UTF-8.
import 'dart:convert';
import 'dart:typed_data';
import 'package:crypto/crypto.dart' as c;

const _alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
final _val = () {
  final v = Int8List(128)..fillRange(0, 128, -1);
  for (var i = 0; i < 64; i++) {
    v[_alpha.codeUnitAt(i)] = i;
  }
  return v;
}();
final _b64uRe = RegExp(r'^[A-Za-z0-9_-]*$');

/// Unpadded base64url. Decoding is strict: one value has exactly one spelling.
class B64u {
  static String enc(List<int> bytes) {
    final s = StringBuffer();
    for (var i = 0; i < bytes.length; i += 3) {
      final a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, cc = i + 2 < bytes.length ? bytes[i + 2] : 0;
      s.write(_alpha[a >> 2]);
      s.write(_alpha[((a & 3) << 4) | (b >> 4)]);
      if (i + 1 < bytes.length) s.write(_alpha[((b & 15) << 2) | (cc >> 6)]);
      if (i + 2 < bytes.length) s.write(_alpha[cc & 63]);
    }
    return s.toString();
  }

  static Uint8List dec(Object? s) {
    if (s is! String || !_b64uRe.hasMatch(s) || s.length % 4 == 1) throw const FormatException('not base64url');
    final out = Uint8List((s.length * 3) ~/ 4);
    var o = 0;
    for (var i = 0; i < s.length; i += 4) {
      final a = _val[s.codeUnitAt(i)], b = _val[s.codeUnitAt(i + 1)];
      final cc = i + 2 < s.length ? _val[s.codeUnitAt(i + 2)] : 0, d = i + 3 < s.length ? _val[s.codeUnitAt(i + 3)] : 0;
      out[o++] = ((a << 2) | (b >> 4)) & 0xff;
      if (i + 2 < s.length) out[o++] = (((b & 15) << 4) | (cc >> 2)) & 0xff;
      if (i + 3 < s.length) out[o++] = (((cc & 3) << 6) | d) & 0xff;
    }
    if (enc(out) != s) throw const FormatException('non-canonical base64url');
    return out;
  }
}

String hex(List<int> bytes) {
  final s = StringBuffer();
  for (final b in bytes) {
    s.write(b.toRadixString(16).padLeft(2, '0'));
  }
  return s.toString();
}

String sha256hex(List<int> bytes) => hex(c.sha256.convert(bytes).bytes);
Uint8List sha256bytes(List<int> bytes) => Uint8List.fromList(c.sha256.convert(bytes).bytes);

Uint8List concat(List<List<int>> parts) {
  final out = Uint8List(parts.fold(0, (n, p) => n + p.length));
  var o = 0;
  for (final p in parts) {
    out.setRange(o, o + p.length, p);
    o += p.length;
  }
  return out;
}

Uint8List utf8Bytes(String s) => Uint8List.fromList(utf8.encode(s));

/// Strict UTF-8: throws FormatException on any invalid sequence.
String utf8Strict(List<int> bytes) => const Utf8Decoder(allowMalformed: false).convert(bytes);

/// Is v a whole number within ±(2^53 − 1)? JSON numbers may arrive as int or double.
bool isSafeInt(Object? v) {
  if (v is int) return v.abs() <= 9007199254740991;
  if (v is double) return v.isFinite && v == v.truncateToDouble() && v.abs() <= 9007199254740991;
  return false;
}

int asInt(Object? v) => (v as num).toInt();
