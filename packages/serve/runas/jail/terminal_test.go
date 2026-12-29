//go:build linux

package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestTerminalSessionNeedsAnAssignedAccount(t *testing.T) {
	for _, id := range []string{"session-1", "", "not valid", strings.Repeat("a", 65)} {
		args := []string{"--terminal-session", id, "--parent", caller, "--pane-uid", "1001", "--", "/bin/true"}
		var out bytes.Buffer
		p, _, code := parsePane(args, &out)
		if id == "session-1" {
			if code != 0 || p.terminalSession != id || p.paneUID != 1001 {
				t.Fatalf("assigned terminal: %d %s", code, out.String())
			}
		} else if code != exitRefused {
			t.Errorf("invalid session %q: %d", id, code)
		}
	}
	for _, extra := range [][]string{nil, {"--network-only"}, {"--network-only", "--pane-uid", "1001"}, {"--pane-uid", "1001", "--terminal-session", "second"}} {
		args := append([]string{"--terminal-session", "first", "--parent", caller}, extra...)
		var out bytes.Buffer
		if _, _, code := parsePane(append(args, "--", "/bin/true"), &out); code != exitRefused {
			t.Errorf("%v: %d %s", args, code, out.String())
		}
	}
}

func TestTerminalChildrenWithoutKernelLists(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "1"), 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	children := childrenOfSelf(dir)
	if !slices.Contains(children, cmd.Process.Pid) || slices.Contains(children, os.Getpid()) {
		t.Fatalf("children without per-thread lists: %v, want child %d", children, cmd.Process.Pid)
	}
}

func TestPrivilegedTerminalSession(t *testing.T) {
	s, jail := privilegedPaneScene(t)
	start := func(session, script string) (*exec.Cmd, *bytes.Buffer) {
		t.Helper()
		args := []string{"pane", "--terminal-session", session, "--parent", caller, "--pane-uid", strconv.Itoa(paneUID), "--write", s.scratch, "--read", "/usr", "--read", "/bin", "--read", "/lib", "--read", "/etc"}
		if _, err := os.Stat("/lib64"); err == nil {
			args = append(args, "--read", "/lib64")
		}
		cmd := asPane(jail, append(args, "--", "/bin/sh", "-c", script)...)
		var out bytes.Buffer
		cmd.Stderr = &out
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if cmd.ProcessState == nil {
				cmd.Process.Kill()
				cmd.Wait()
			}
		})
		return cmd, &out
	}
	ready := filepath.Join(s.scratch, "ready")
	first, one := start("first", "echo $$ > "+ready+"; exec sleep 60")
	var pid int
	for range 200 {
		data, _ := os.ReadFile(ready)
		pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		if pid > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pid <= 0 {
		first.Process.Kill()
		first.Wait()
		t.Fatalf("no terminal: %s", one)
	}
	var exit *exec.ExitError
	refused := func(session string) {
		t.Helper()
		other, denied := start(session, "exit 0")
		if err := other.Wait(); !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(denied.String(), "not the pane's alone") {
			t.Fatalf("expected refusal for %s: %v %s", session, err, denied)
		}
	}
	refused("fir") // Even a prefix names a different session.
	unrelated := asPane("/bin/sleep", "60")
	if err := unrelated.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if unrelated.ProcessState == nil {
			unrelated.Process.Kill()
			unrelated.Wait()
		}
	})
	refused("first")
	if !alive(unrelated.Process.Pid) {
		t.Fatal("an unrelated process was stopped")
	}
	unrelated.Process.Kill()
	unrelated.Wait()
	// Two terminals can start together while the original conversation stays open.
	a, logA := start("first", "sleep 0.1")
	b, logB := start("first", "sleep 0.1")
	if errA, errB := a.Wait(), b.Wait(); errA != nil || errB != nil {
		t.Fatalf("concurrent starts: %v %s, %v %s", errA, logA, errB, logB)
	}
	left := filepath.Join(s.scratch, "left")
	second, two := start("first", "setsid /bin/sh -c 'echo $$ > "+left+"; exec sleep 60' & while [ ! -s "+left+" ]; do sleep 0.05; done; exit 7")
	if err := second.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 7 {
		t.Fatalf("second terminal: %v %s", err, two)
	}
	data, _ := os.ReadFile(left)
	orphan, _ := strconv.Atoi(strings.TrimSpace(string(data)))
	if orphan <= 0 || alive(orphan) {
		t.Errorf("terminal child %d was not reaped", orphan)
	}
	if !alive(pid) {
		t.Fatal("the first conversation ended with the second")
	}
	if err := first.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := first.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 143 || alive(pid) {
		t.Fatalf("session stop: %v %s", err, one)
	}
}
