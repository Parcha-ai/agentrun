//go:build linux

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// ttyStart is how the test starts a pane on a terminal it made: as that terminal's session leader (forkpty's shape, as
// node-pty starts a program), in the test's own session with a terminal no session holds, or with the terminal
// held already by another session.
type ttyStart int

const (
	ttyLeader ttyStart = iota
	ttyNoSession
	ttyHeld
)

// onTerminal runs cmd with a terminal this test made outside it as its stdio, types ^C when pane-tty says it waits for
// one, and answers what came out of the terminal and how cmd ended.
func onTerminal(t *testing.T, cmd *exec.Cmd, start ttyStart) (string, error) {
	t.Helper()
	ptmx, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Skipf("no terminal to make: %v", err)
	}
	defer ptmx.Close()
	path, err := ptyPeerPath(int(ptmx.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	slave, err := os.OpenFile(path, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Every uid's to read and write by its descriptor: a pane as a uid of its own gets it from this one.
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	// The other session holding the terminal, ended once the pane is: then the terminal's last other end closes, and
	// its reader sees the end.
	var holder *exec.Cmd
	endHolder := func() {
		if holder != nil {
			holder.Process.Kill()
			holder.Wait()
			holder = nil
		}
	}
	switch start {
	case ttyLeader:
		cmd.SysProcAttr.Setsid, cmd.SysProcAttr.Setctty, cmd.SysProcAttr.Ctty = true, true, 0
	case ttyHeld:
		holder = exec.Command("/bin/sleep", "600")
		holder.Stdin = slave
		holder.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
		if err := holder.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(endHolder)
	}
	if err := cmd.Start(); err != nil {
		slave.Close()
		t.Fatal(err)
	}
	slave.Close()
	var out bytes.Buffer
	read := make(chan struct{})
	go func() {
		defer close(read)
		buf := make([]byte, 4096)
		typed := false
		for {
			n, err := ptmx.Read(buf)
			out.Write(buf[:n])
			if !typed && strings.Contains(out.String(), ttyReady) {
				typed = true
				ptmx.Write([]byte{3})
			}
			if err != nil {
				return
			}
		}
	}()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var waitErr error
	select {
	case waitErr = <-done:
	case <-time.After(60 * time.Second):
		cmd.Process.Kill()
		waitErr = <-done
		t.Errorf("the pane ran past 60 s")
	}
	endHolder()
	select {
	case <-read:
	case <-time.After(5 * time.Second):
	}
	return out.String(), waitErr
}

// ttyReport is pane-tty's report in what the terminal showed.
func ttyReport(t *testing.T, out string) paneReport {
	t.Helper()
	for _, line := range strings.Split(out, "\n") {
		// After the ^C the terminal echoed, on the same line.
		at := strings.Index(line, `{"arch"`)
		if at < 0 {
			continue
		}
		line = strings.TrimSpace(line[at:])
		var r paneReport
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("pane-tty: %v: %q", err, line)
		}
		if len(r.Needs) < 7 {
			t.Fatalf("pane-tty: %d needs: %s", len(r.Needs), line)
		}
		return r
	}
	t.Fatalf("no report on the terminal: %q", out)
	return paneReport{}
}

// checkTerminal fails on every need of pane-tty's not met, and when the pane didn't end with pane-tty's 0: a jail a
// ^C ended has no status of its own.
func checkTerminal(t *testing.T, out string, err error) {
	t.Helper()
	r := ttyReport(t, out)
	for _, n := range r.Needs {
		if n.Blocked {
			t.Errorf("need not met: %s: %s", n.Row, n.Answer)
		}
	}
	if err != nil {
		t.Errorf("the pane: %v\n%s", err, out)
	}
}

// Under the pane's layers here (Landlock ABI 4 and up, no gate): the session step, as the jail runs it, keeps its
// terminal for the CLI however its caller started it, as its session leader or not, and refuses one another session
// holds.
func TestATerminalMadeOutsideIsThePanesUnderItsLayers(t *testing.T) {
	if abi := abiHere(t); abi < 4 {
		t.Skipf("Landlock ABI %d: a pane needs 4", abi)
	}
	notAsRoot(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	jail := jailBinary(t)
	run := func(t *testing.T, start ttyStart) (string, error) {
		cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "panetty", jail)
		cmd.Env = []string{}
		return onTerminal(t, cmd, start)
	}
	for name, start := range map[string]ttyStart{"its session leader": ttyLeader, "no session's terminal": ttyNoSession} {
		t.Run(name, func(t *testing.T) {
			out, err := run(t, start)
			checkTerminal(t, out, err)
		})
	}
	t.Run("another session's terminal", func(t *testing.T) {
		out, err := run(t, ttyHeld)
		checkHeld(t, out, err)
	})
}

// checkHeld fails unless the jail refused a terminal another session holds, in words and with exit 126, and ran
// nothing: that session could read what the person types and set the terminal's modes, and the pane would race it.
func checkHeld(t *testing.T, out string, err error) {
	t.Helper()
	if !strings.Contains(out, "stdin is a terminal it can't take as its session's") || !strings.Contains(out, "nothing ran") {
		t.Errorf("no refusal: %q", out)
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused {
		t.Errorf("%v; want %d, nothing run\n%s", err, exitRefused, out)
	}
	if strings.Contains(out, ttyReady) {
		t.Errorf("pane-tty ran: %q", out)
	}
}

// paneTtyHelper is TestHelper's `panetty JAIL`: on this one thread, the jail's session step and the pane's layers but
// its gate, the terminal's signals taken as the jail takes them, then the jail's pane-child running JAIL pane-tty.
func paneTtyHelper(args []string) int {
	runtime.LockOSThread()
	jail := args[0]
	sigs := make(chan os.Signal, 16)
	signal.Notify(sigs, paneIgnore...)
	_, err := paneSession()
	if err == nil {
		_, err = keepDescriptors(nil)
	}
	var abi int
	if err == nil {
		abi, err = landlockABI()
	}
	if err == nil {
		err = prctl(36, 1, 0, 0, 0)
	}
	if err == nil {
		_, err = noNewPrivs()
	}
	if err == nil {
		_, _, err = paneLandlock(abi, []string{jail}, nil, nil, false)
	}
	if err != nil {
		os.Stderr.WriteString("panetty: " + err.Error() + "; nothing ran\n")
		return exitRefused
	}
	pid, err := syscall.ForkExec(jail, []string{jail, "pane-child", "--", jail, "pane-tty"}, &syscall.ProcAttr{
		Env:   []string{},
		Files: []uintptr{0, 1, 2},
		Sys:   &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL},
	})
	if err != nil {
		os.Stderr.WriteString("panetty: " + err.Error() + "\n")
		return 3
	}
	var st syscall.WaitStatus
	syscall.Wait4(pid, &st, 0, nil)
	return st.ExitStatus()
}

// tierBTerminal runs `pane ... -- JAIL pane-tty` under its caller's uid on a terminal this test made.
func tierBTerminal(t *testing.T, start ttyStart) (string, error) {
	t.Helper()
	tierB(t, "TestPrivilegedATerminalMadeOutsideIsThePanesUnderItsOwnUid")
	notAsRoot(t)
	jail := jailBinary(t)
	cmd := exec.Command(jail, "pane", "--parent", caller, "--read", "/proc", "--", jail, "pane-tty")
	cmd.Env = []string{}
	return onTerminal(t, cmd, start)
}

// Tier B, as a pane host starts Claude's or agy's pane: the terminal made outside the jail (node-pty's forkpty: a session,
// its terminal, then exec), every terminal need met inside it with no /dev/pts of its own, and the ^C the person types
// reaching the CLI while the jail lives on to end with its status.
func TestATerminalMadeOutsideIsThePanesUnderTierB(t *testing.T) {
	for name, start := range map[string]ttyStart{"its session leader": ttyLeader, "no session's terminal": ttyNoSession} {
		t.Run(name, func(t *testing.T) {
			out, err := tierBTerminal(t, start)
			if !strings.Contains(out, "pane: tier B") {
				t.Errorf("the gate's line: %q", out)
			}
			checkTerminal(t, out, err)
		})
	}
}

// A terminal another session holds is refused: that session reads what the person types and sets its modes, and the
// pane would get no resize and no ^C. A shell wrapper that forks the jail, not execs it, starts it there.
func TestAPaneRefusesATerminalAnotherSessionHolds(t *testing.T) {
	out, err := tierBTerminal(t, ttyHeld)
	checkHeld(t, out, err)
}

// Tier A, as the image runs a pane: the same terminal, made by root outside the jail, as a uid of its own.
func TestPrivilegedATerminalMadeOutsideIsThePanesUnderItsOwnUid(t *testing.T) {
	_, jail := privilegedPaneScene(t)
	for name, start := range map[string]ttyStart{"its session leader": ttyLeader, "no session's terminal": ttyNoSession} {
		t.Run(name, func(t *testing.T) {
			cmd := asPane(jail, "pane", "--parent", caller, "--read", "/proc", "--", jail, "pane-tty")
			cmd.Env = []string{}
			out, err := onTerminal(t, cmd, start)
			if !strings.Contains(out, "pane: tier A") {
				t.Errorf("the gate's line: %q", out)
			}
			checkTerminal(t, out, err)
		})
	}
}
