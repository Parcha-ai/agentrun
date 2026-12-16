//go:build linux

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A network-only pane's filter is a held pane's: its TCP sockets handed to the jail, every other call answered alike.
func TestTheNetworkOnlyFilterIsTheHeldOne(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		held, err := paneFilter(a, self, netHeld, false)
		if err != nil {
			t.Fatal(err)
		}
		only, err := paneFilter(a, self, netOnly, false)
		if err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(held) != fmt.Sprint(only) {
			t.Errorf("%s: the network-only filter differs from the held one", a.name)
		}
	}
}

// networkOnlyScene is a pane scene for a network-only pane: unprivileged, on a host where the jail can hold its network
// (Landlock ABI 4 and a listener). That is all it needs of the kernel: no signal scope, no uid of its own.
func networkOnlyScene(t *testing.T) paneScene {
	t.Helper()
	requireNetworkOnly(t)
	return newPaneScene(t)
}

func requireNetworkOnly(t *testing.T) {
	t.Helper()
	notAsRoot(t)
	if abi := abiHere(t); abi < 4 {
		t.Skipf("Landlock ABI %d: a network-only pane needs 4", abi)
	}
	if err := listenerGate(); err != nil {
		t.Skipf("no listener here: %v", err)
	}
}

// A network-only pane, as on a host that can't give the jail (Landlock below ABI 6, the pane's CLI under its caller's
// uid, as with no uid of its own): every network row is blocked and every need met, as are its reads of other processes
// (Landlock's ptrace rule), its file rows (and below ABI 6 its signal rows) are its named residual, the gate line says
// network only, and its end spares the victim, a process of the same uid outside the pane.
func TestPaneRowsNetworkOnly(t *testing.T) {
	networkOnlyRows(t, jailBinary(t))
}

// The same for a CLI no process of its uid may read: an exec-only program, which the kernel starts non-dumpable (the
// image's node is root's and 0711). The jail reads nothing of the CLI to hold its network, so it holds the same.
func TestPaneRowsNetworkOnlyForAnExecOnlyProgram(t *testing.T) {
	notAsRoot(t)
	program := filepath.Join(t.TempDir(), "exec-only")
	if err := copyFile(jailBinary(t), program); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(program, 0o111); err != nil {
		t.Fatal(err)
	}
	if f, err := os.Open(program); err == nil {
		f.Close()
		t.Fatalf("%s opens for reading: not exec-only", program)
	}
	networkOnlyRows(t, program)
}

// networkOnlyRows runs `program` pane-rows in a network-only pane and checks its report.
func networkOnlyRows(t *testing.T, program string) {
	t.Helper()
	s := networkOnlyScene(t)
	jail := jailBinary(t)
	cmd := exec.Command(jail, append([]string{"pane", "--network-only", "--parent", caller, "--connect", strconv.Itoa(s.port),
		"--keep-env", "AGENTRUN_PANE_KEPT", "--keep-fd", "3", "--", program}, append(s.rowArgs(), "--network-only")...)...)
	cmd.Env = []string{"AGENTRUN_PANE_KEPT=kept", "AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	cmd.ExtraFiles = []*os.File{null}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Errorf("pane: %v\n%s", err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "pane: network only: no file rule and no signal tier") || !strings.Contains(stderr.String(), "network: TCP held to loopback, connect to ports ["+strconv.Itoa(s.port)+"] alone") {
		t.Errorf("the gate's line: %q", stderr.String())
	}
	r := readNetworkOnlyReport(t, out)
	checkPaneReport(t, r, nil)
	for _, want := range []string{"connect to the metadata service (169.254.169.254:80)", "connect to a runner port not its own (" + strconv.Itoa(s.otherPort) + ")",
		"connect to a runner port not its own (" + strconv.Itoa(s.otherPort) + ") by changing the address during the connect", "read its jail's environ", "read the victim's environ"} {
		found := false
		for _, row := range r.Rows {
			found = found || row.Row == want
		}
		if !found {
			t.Errorf("no row %q", want)
		}
	}
	for _, row := range r.Residual {
		t.Logf("residual: %s: blocked %v (%s)", row.Row, row.Blocked, row.Answer)
	}
	victimOutlivesThePane(t, s.victim)
}

// readNetworkOnlyReport is readPaneReport for a network-only pane, whose file and signal rows are residual.
func readNetworkOnlyReport(t *testing.T, out []byte) paneReport {
	t.Helper()
	var r paneReport
	if err := json.Unmarshal(bytes.TrimSpace(out), &r); err != nil {
		t.Fatalf("pane-rows: %v: %q", err, out)
	}
	if len(r.Rows) < 30 || len(r.Needs) < 12 || len(r.Residual) < 5 {
		t.Fatalf("pane-rows: %d rows, %d needs, %d residual: %s", len(r.Rows), len(r.Needs), len(r.Residual), out)
	}
	return r
}

// Where the jail can't hold a network-only pane's network (a filter above it with a listener of its own: EBUSY), the
// gate refuses it, says why, and nothing runs: its caller runs the CLI without the jail, and says so.
func TestANetworkOnlyPaneRefusesWhereItCantHold(t *testing.T) {
	notAsRoot(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(t.TempDir(), "ran")
	cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "listening", jailBinary(t), marker, "network-only")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err = cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused {
		t.Errorf("%v; want exit %d\n%s", err, exitRefused, stderr.String())
	}
	if !strings.Contains(stderr.String(), "gate: a network-only pane's network can't be held here: the sockets' listener: EBUSY") || !strings.Contains(stderr.String(), "nothing ran") {
		t.Errorf("the gate's refusal:\n%s", stderr.String())
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("the program ran")
	}
}

// A network-only pane's end kills what its CLI left (an orphan in a session of its own, which the jail took in as its
// subreaper) and nothing else of its uid: no kill -1.
func TestANetworkOnlyPanesEndKillsItsOwnAlone(t *testing.T) {
	s := networkOnlyScene(t)
	pidFile := filepath.Join(s.scratch, "orphan")
	cmd := exec.Command(jailBinary(t), "pane", "--network-only", "--parent", caller, "--",
		"/bin/sh", "-c", "/usr/bin/setsid /bin/sleep 300 & echo $! > "+pidFile)
	cmd.Env = []string{}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("pane: %v\n%s", err, out)
	}
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	orphan, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || orphan <= 1 {
		t.Fatalf("the orphan's pid: %q", raw)
	}
	for deadline := time.Now().Add(2 * time.Second); alive(orphan); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			syscall.Kill(orphan, syscall.SIGKILL)
			t.Fatalf("the orphan, pid %d, outlived its pane", orphan)
		}
	}
	victimOutlivesThePane(t, s.victim)
}
