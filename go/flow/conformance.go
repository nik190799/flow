package flow

// SpecVersion is the FLOW specification version this package implements (SPEC.md).
const SpecVersion = "0.1"

// Conforms is what this host claims. The conformance runner (cmd/flow-conformance) runs every vector
// set of every claimed level, as listed in conformance/LEVELS.json, and fails if any vector fails.
// This package verifies documents but doesn't run an app, so it claims the verifier level only.
var Conforms = struct {
	Host   string
	Spec   string
	Levels []string
}{Host: "flow-go", Spec: SpecVersion, Levels: []string{"verifier"}}
