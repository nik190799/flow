// flow-conformance runs every FLOW conformance vector against the Go verifier.
// Usage: go run ./cmd/flow-conformance ../conformance
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/nik190799/flow/go/flow"
)

type step struct {
	Op     string         `json:"op"`
	Doc    map[string]any `json:"doc"`
	Pin    string         `json:"pin"`
	Clock  string         `json:"clock"`
	Now    *int64         `json:"now"`
	Expect string         `json:"expect"`
}
type vector struct {
	Name  string `json:"name"`
	Now   int64  `json:"now"`
	Steps []step `json:"steps"`
}

func code(err error) string {
	if err == nil {
		return "ok"
	}
	var fe *flow.Error
	if errors.As(err, &fe) {
		return fe.Code
	}
	panic(err)
}

func run(v vector) []string {
	var kr *flow.Keyring
	var got []string
	for _, s := range v.Steps {
		var err error
		switch s.Op {
		case "trust":
			var k *flow.Keyring
			if k, err = flow.TrustFirstKeyring(s.Doc, s.Pin); err == nil {
				kr = k
			}
		case "keyring":
			var k *flow.Keyring
			if k, err = flow.NextKeyring(kr, s.Doc); err == nil {
				kr = k
			}
		case "release":
			now := v.Now
			if s.Now != nil {
				now = *s.Now
			}
			_, err = flow.VerifyRelease(kr, s.Doc, s.Clock != "untrusted", now)
		default:
			panic("unknown op " + s.Op)
		}
		got = append(got, code(err))
	}
	return got
}

type levels struct {
	Spec   string `json:"spec"`
	Levels map[string]struct {
		Sets []string `json:"sets"`
	} `json:"levels"`
}

func readJSON(path string, into any) {
	b, err := os.ReadFile(path)
	if err != nil {
		panic(err)
	}
	if err := json.Unmarshal(b, into); err != nil {
		panic(fmt.Sprintf("%s: %v", path, err))
	}
}

// lockOK checks that a frozen set is exactly the files its LOCK.json lists, byte for byte.
func lockOK(dir string) bool {
	var lock map[string]string
	readJSON(filepath.Join(dir, "LOCK.json"), &lock)
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	blobs, _ := filepath.Glob(filepath.Join(dir, "blobs", "*"))
	n := 0
	for _, f := range append(files, blobs...) {
		rel, _ := filepath.Rel(dir, f)
		rel = filepath.ToSlash(rel)
		if rel == "LOCK.json" {
			continue
		}
		n++
		b, err := os.ReadFile(f)
		if err != nil {
			return false
		}
		sum := sha256.Sum256(b)
		if lock[rel] != hex.EncodeToString(sum[:]) {
			return false
		}
	}
	return n == len(lock)
}

func main() {
	root := "../conformance"
	if len(os.Args) > 1 {
		root = os.Args[1]
	}
	var lv levels
	readJSON(filepath.Join(root, "LEVELS.json"), &lv)
	c := flow.Conforms
	if lv.Spec != c.Spec {
		fmt.Printf("the host claims FLOW %s but the vectors are for FLOW %s\n", c.Spec, lv.Spec)
		os.Exit(1)
	}
	var sets []string
	seen := map[string]bool{}
	for _, l := range c.Levels {
		def, ok := lv.Levels[l]
		if !ok {
			fmt.Printf("the host claims level %q, which FLOW %s doesn't define\n", l, lv.Spec)
			os.Exit(1)
		}
		for _, s := range def.Sets {
			if !seen[s] {
				seen[s] = true
				sets = append(sets, s)
			}
		}
	}
	pass, fail := 0, 0
	for _, set := range sets {
		dir := filepath.Join(root, set)
		if _, err := os.Stat(filepath.Join(dir, "LOCK.json")); err == nil {
			if lockOK(dir) {
				pass++
				fmt.Printf("PASS  %s: every file matches LOCK.json\n", set)
			} else {
				fail++
				fmt.Printf("FAIL  %s: files differ from LOCK.json\n", set)
			}
		}
		files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
		sort.Strings(files)
		for _, f := range files {
			if filepath.Base(f) == "LOCK.json" {
				continue
			}
			var v vector
			readJSON(f, &v)
			var want []string
			for _, s := range v.Steps {
				want = append(want, s.Expect)
			}
			got := run(v)
			if strings.Join(got, ",") == strings.Join(want, ",") {
				pass++
				fmt.Printf("PASS  %s/%s\n", set, v.Name)
			} else {
				fail++
				fmt.Printf("FAIL  %s/%s  — want %s got %s\n", set, v.Name, strings.Join(want, ","), strings.Join(got, ","))
			}
		}
	}
	var unclaimed []string
	for name := range lv.Levels {
		claimed := false
		for _, l := range c.Levels {
			claimed = claimed || l == name
		}
		if !claimed {
			unclaimed = append(unclaimed, name)
		}
	}
	sort.Strings(unclaimed)
	fmt.Printf("\nconformance (go): %s claims FLOW %s, levels %s: %d/%d checks passed", c.Host, c.Spec, strings.Join(c.Levels, " + "), pass, pass+fail)
	if len(unclaimed) > 0 {
		fmt.Printf(" (not claimed, not run: %s)", strings.Join(unclaimed, ", "))
	}
	fmt.Println()
	if fail > 0 || pass == 0 {
		os.Exit(1)
	}
}
