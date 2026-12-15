//go:build linux

package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var updateGolden = flag.Bool("update-golden", false, "rewrite testdata/*-filter-*.txt from the filters as built")

// render is a filter as text, one instruction a line: code, jump if true, jump if false, constant.
func render(ins []insn) string {
	var b strings.Builder
	for _, in := range ins {
		fmt.Fprintf(&b, "%04x %3d %3d %08x\n", in.Code, in.Jt, in.Jf, in.K)
	}
	return b.String()
}

// The script filter (exec and probe) is pinned instruction by instruction, on both architectures: a change to the jail
// that is not meant to change what a script may call leaves it byte-identical. A change that is meant to rewrites the
// pinned files (go test -run TestTheScriptFilterIsPinned -update-golden) and shows up whole in review.
func TestTheScriptFilterIsPinned(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		t.Run(a.name, func(t *testing.T) {
			ins, err := program(a, self)
			if err != nil {
				t.Fatal(err)
			}
			pinned(t, filepath.Join("testdata", "script-filter-"+a.name+".txt"), render(ins))
		})
	}
}

// pinned compares `got` with the file at `path`, rewriting it first with -update-golden.
func pinned(t *testing.T, path, got string) {
	t.Helper()
	if *updateGolden {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		gotLines, wantLines := strings.Split(got, "\n"), strings.Split(string(want), "\n")
		for i := 0; i < len(gotLines) || i < len(wantLines); i++ {
			var g, w string
			if i < len(gotLines) {
				g = gotLines[i]
			}
			if i < len(wantLines) {
				w = wantLines[i]
			}
			if g != w {
				t.Fatalf("the filter pinned in %s changed at instruction %d: %q, pinned %q (%d instructions, pinned %d)", path, i, g, w, len(gotLines)-1, len(wantLines)-1)
			}
		}
	}
}
