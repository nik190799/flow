// Signature suites (SPEC.md section 3).
//   p256               ECDSA over P-256 with SHA-256. Public key: the 65-byte uncompressed point.
//                      Signature: 64 bytes, r || s.
//   slh-dsa-sha2-128s  SLH-DSA (FIPS 205), pure mode with an empty context. Quantum-safe.
//                      Public key 32 bytes, signature 7,856 bytes.
import 'dart:math';
import 'dart:typed_data';
import 'package:pointycastle/export.dart' as pc;
import 'package:pqcrypto/pqcrypto.dart' as pq;
import 'bytes.dart';

abstract class Suite {
  bool get quantumSafe;
  int get pubBytes;
  int get sigBytes;
  bool verify(Uint8List sig, Uint8List msg, Uint8List pub);
}

class _P256 implements Suite {
  @override
  final bool quantumSafe = false;
  @override
  final int pubBytes = 65;
  @override
  final int sigBytes = 64;
  static final _domain = pc.ECDomainParameters('prime256v1');

  @override
  bool verify(Uint8List sig, Uint8List msg, Uint8List pub) {
    if (sig.length != 64 || pub.length != 65 || pub[0] != 4) return false;
    try {
      final q = _domain.curve.decodePoint(pub);
      if (q == null || q.isInfinity) return false;
      final r = _big(sig.sublist(0, 32)), s = _big(sig.sublist(32));
      if (r == BigInt.zero || s == BigInt.zero || r >= _domain.n || s >= _domain.n) return false;
      final v = pc.ECDSASigner(pc.SHA256Digest())..init(false, pc.PublicKeyParameter(pc.ECPublicKey(q, _domain)));
      return v.verifySignature(msg, pc.ECSignature(r, s));
    } catch (_) {
      return false;
    }
  }
}

class _SlhDsa implements Suite {
  @override
  final bool quantumSafe = true;
  @override
  final int pubBytes = 32;
  @override
  final int sigBytes = 7856;
  @override
  bool verify(Uint8List sig, Uint8List msg, Uint8List pub) {
    if (sig.length != 7856 || pub.length != 32) return false;
    try {
      return pq.SlhDsa.verify(pub, msg, sig, pq.SlhDsaParams.sha2128s);
    } catch (_) {
      return false;
    }
  }
}

BigInt _big(List<int> b) => BigInt.parse(hex(b), radix: 16);
Uint8List _bytes32(BigInt v) {
  final h = v.toRadixString(16).padLeft(64, '0');
  return Uint8List.fromList([for (var i = 0; i < 64; i += 2) int.parse(h.substring(i, i + 2), radix: 16)]);
}

final Map<String, Suite> suites = {'p256': _P256(), 'slh-dsa-sha2-128s': _SlhDsa()};
bool implemented(String suite) => suites.containsKey(suite);

/// kid = "sha256:" + hex(SHA-256(suite || 0x00 || public key bytes))
String kidOf(String suite, List<int> pub) => 'sha256:${sha256hex(concat([utf8Bytes(suite), [0], pub]))}';

/// A P-256 key a person holds on this device, so their own functions can be signed here (path D).
class P256Key {
  final Uint8List secret; // 32-byte scalar
  final Uint8List pub; // 65-byte uncompressed point
  P256Key._(this.secret, this.pub);

  static final _domain = pc.ECDomainParameters('prime256v1');

  factory P256Key.generate([Random? random]) {
    final rnd = random ?? Random.secure();
    final seed = Uint8List.fromList(List.generate(32, (_) => rnd.nextInt(256)));
    final fr = pc.FortunaRandom()..seed(pc.KeyParameter(seed));
    final gen = pc.ECKeyGenerator()..init(pc.ParametersWithRandom(pc.ECKeyGeneratorParameters(_domain), fr));
    final kp = gen.generateKeyPair();
    final priv = kp.privateKey, pubk = kp.publicKey;
    return P256Key._(_bytes32(priv.d!), Uint8List.fromList(pubk.Q!.getEncoded(false)));
  }

  factory P256Key.fromSecret(Uint8List secret) {
    final d = _big(secret);
    final q = (_domain.G * d)!;
    return P256Key._(Uint8List.fromList(secret), Uint8List.fromList(q.getEncoded(false)));
  }

  String get kid => kidOf('p256', pub);

  Uint8List sign(Uint8List msg) {
    final seed = Uint8List.fromList(List.generate(32, (_) => Random.secure().nextInt(256)));
    final fr = pc.FortunaRandom()..seed(pc.KeyParameter(seed));
    final s = pc.ECDSASigner(pc.SHA256Digest())
      ..init(true, pc.ParametersWithRandom(pc.PrivateKeyParameter(pc.ECPrivateKey(_big(secret), _domain)), fr));
    final sig = s.generateSignature(msg) as pc.ECSignature;
    return concat([_bytes32(sig.r), _bytes32(sig.s)]);
  }
}
