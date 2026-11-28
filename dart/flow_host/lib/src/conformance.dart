// What this host claims to implement (SPEC.md section 14.2). bin/conformance.dart runs every vector
// set of every claimed level and fails if any vector fails, so the claim is proven, not just stated.
const specVersion = '0.1';
const conforms = (host: 'flow-dart', spec: specVersion, levels: ['verifier', 'device']);
