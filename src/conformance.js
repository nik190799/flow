// What this host claims to implement. The conformance runner (conformance/run-js.mjs) runs every
// vector set of every claimed level and fails if any vector fails, so this claim is proven on each
// `npm test`, not just stated. Levels and their sets are listed in conformance/LEVELS.json.
export const SPEC_VERSION = "0.1";
export const CONFORMS = Object.freeze({ host: "flow-js (reference)", spec: SPEC_VERSION, levels: Object.freeze(["verifier", "device"]) });
