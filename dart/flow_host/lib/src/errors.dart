// Every refusal carries a stable code an agent or a tool can act on, plus a sentence for people
// (SPEC.md section 15). Codes from the LLP stage pass through unchanged.
const flowCodes = <String>{
  'malformed',
  'wrong_type',
  'untrusted',
  'host_too_old',
  'weak_root',
  'stale',
  'wrong_app',
  'expired',
  'not_wasm_1',
  'not_open',
  'exceeds_direction',
  'would_leak',
  'needs_consent',
  'bad_version',
  'layer_failed',
};

class FlowError implements Exception {
  final String code;
  final String message;
  FlowError(this.code, this.message) {
    if (!flowCodes.contains(code)) throw ArgumentError('unknown FLOW error code $code');
  }
  @override
  String toString() => '$code: $message';
}

Never refuse(String code, String message) => throw FlowError(code, message);

/// The outcome of a change on the device: ok, or a refusal code and a sentence for people.
class Outcome {
  final bool ok;
  final String code;
  final String reason;
  final Map<String, Object?> info;
  const Outcome.ok([this.info = const {}])
      : ok = true,
        code = 'ok',
        reason = '';
  const Outcome.refused(this.code, this.reason)
      : ok = false,
        info = const {};
  @override
  String toString() => ok ? 'ok' : '$code: $reason';
}
