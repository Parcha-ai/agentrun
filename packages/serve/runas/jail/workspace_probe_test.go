package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The workspace probe answers in one line, yes or the step the host refused with its errno, exits 0 either way (it never
// fails a pane), and leaves no folder behind. On a host that gives the namespaces, the child's working folder is
// /workspace with the folder's own file in it.
func TestProbeWorkspaceAnswersOneLineAndLeavesNothing(t *testing.T) {
	jail := jailBinary(t)
	tmp := t.TempDir()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "marker"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(jail, "probe-workspace", dir)
	cmd.Env = []string{"TMPDIR=" + tmp}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("probe-workspace exited %v: %s", err, out)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	answer := regexp.MustCompile(`^agentrun-jail: workspace namespace: (yes|no \((user and mount namespace|private mounts|tmpfs root|root folders|bind at /workspace|pivot_root|chdir /workspace|detach the old root|getcwd): [^)]+\))$`)
	if len(lines) != 1 || !answer.MatchString(lines[0]) {
		t.Fatalf("one answer line, yes or no (step: errno): %q", out)
	}
	left, _ := os.ReadDir(tmp)
	if len(left) != 0 {
		t.Fatalf("the probe's root folder is removed: %v", left)
	}
	t.Logf("this host: %s", lines[0])
}

// The child, in namespaces of its own, sees the folder at /workspace as its working folder: run where the host gives
// them (skipped where it refuses, which the test above covers).
func TestProbeWorkspaceChildSeesTheFolderAtWorkspace(t *testing.T) {
	jail := jailBinary(t)
	probe := exec.Command(jail, "probe-workspace", t.TempDir())
	probe.Env = []string{"TMPDIR=" + t.TempDir()}
	out, _ := probe.CombinedOutput()
	if !strings.Contains(string(out), "workspace namespace: yes") {
		t.Skipf("this host refuses the namespaces: %s", strings.TrimSpace(string(out)))
	}
	if !strings.HasSuffix(strings.TrimSpace(string(out)), "yes") {
		t.Fatalf("yes and nothing after it: %q", out)
	}
}

func TestProbeWorkspaceRefusesARelativeOrMissingFolder(t *testing.T) {
	jail := jailBinary(t)
	for _, args := range [][]string{{"probe-workspace"}, {"probe-workspace", "relative"}, {"probe-workspace", filepath.Join(t.TempDir(), "missing")}} {
		err := exec.Command(jail, args...).Run()
		if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != exitUsage {
			t.Fatalf("%v: exit %v, want %d", args, err, exitUsage)
		}
	}
}
