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
	"strconv"
	"strings"
	"sync"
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

// paneTtyHelper is TestHelper's `panetty JAIL [FD...]`: on this one thread, the jail's session step and the pane's layers but
// its gate, the terminal's signals taken as the jail takes them, then the jail's pane-child running JAIL pane-tty.
func paneTtyHelper(args []string) int {
	runtime.LockOSThread()
	jail := args[0]
	var keep []int
	for _, a := range args[1:] {
		fd, _ := strconv.Atoi(a)
		keep = append(keep, fd)
	}
	sigs := make(chan os.Signal, 16)
	signal.Notify(sigs, paneIgnore...)
	_, err := paneSession(keep)
	if err == nil {
		_, err = keepDescriptors(keep)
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
		Files: childFiles(keep),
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

// newTerminal makes a pseudo-terminal held until the test ends: its master, its other end (opened as no process's
// controlling terminal), and what came out of it so far.
func newTerminal(t *testing.T) (*os.File, func() string) {
	t.Helper()
	ptmx, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Skipf("no terminal to make: %v", err)
	}
	path, err := ptyPeerPath(int(ptmx.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	slave, err := os.OpenFile(path, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var out bytes.Buffer
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := ptmx.Read(buf)
			mu.Lock()
			out.Write(buf[:n])
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	t.Cleanup(func() { slave.Close(); ptmx.Close() })
	return slave, func() string {
		mu.Lock()
		defer mu.Unlock()
		return out.String()
	}
}

// strayTerminals are the ways a pane could be handed a terminal that isn't its session's: the server's own terminal
// on fd 2 (a driver that inherits the server's stdio, the server started in a person's terminal), a second terminal
// on fd 1 beside the session's, and a kept descriptor that is another terminal. Each answers its command's stdio and
// kept files, whether it starts the command as the session leader of its stdin's terminal, the kept fds' flags, the
// fd the refusal must name, and where the refusal is written.
func strayTerminals(t *testing.T) map[string]func() (files []*os.File, leader bool, keep []string, fd string, said func() string) {
	t.Helper()
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { null.Close() })
	return map[string]func() ([]*os.File, bool, []string, string, func() string){
		"the server's terminal on fd 2": func() ([]*os.File, bool, []string, string, func() string) {
			server, said := newTerminal(t)
			return []*os.File{null, null, server}, false, nil, "fd 2", said
		},
		"a second terminal on fd 1": func() ([]*os.File, bool, []string, string, func() string) {
			own, said := newTerminal(t)
			other, _ := newTerminal(t)
			return []*os.File{own, other, own}, true, nil, "fd 1", said
		},
		"another terminal on a kept fd": func() ([]*os.File, bool, []string, string, func() string) {
			own, said := newTerminal(t)
			other, _ := newTerminal(t)
			return []*os.File{own, own, own, other}, true, []string{"3"}, "fd 3", said
		},
		// TIOCSCTTY on a master takes its other end as the session's terminal, and the CLI would type into whatever
		// runs there by writing to stdin.
		"a pty master on fd 0": func() ([]*os.File, bool, []string, string, func() string) {
			out, said := pipeOut(t)
			return []*os.File{ptyMaster(t), out, out}, false, nil, "fd 0", said
		},
		// Every master has the one device number, so a check by st_rdev would pass this beside a master on stdin.
		"a pty master on fd 1": func() ([]*os.File, bool, []string, string, func() string) {
			own, said := newTerminal(t)
			return []*os.File{own, ptyMaster(t), own}, true, nil, "fd 1", said
		},
	}
}

// startStray runs cmd on the files a stray-terminal case gives, and answers how it ended.
func startStray(t *testing.T, cmd *exec.Cmd, files []*os.File, leader bool) error {
	t.Helper()
	cmd.Stdin, cmd.Stdout, cmd.Stderr = files[0], files[1], files[2]
	cmd.ExtraFiles = files[3:]
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	if leader {
		cmd.SysProcAttr.Setsid, cmd.SysProcAttr.Setctty, cmd.SysProcAttr.Ctty = true, true, 0
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err
	case <-time.After(60 * time.Second):
		cmd.Process.Kill()
		<-done
		t.Fatal("ran past 60 s")
		return nil
	}
}

// checkStray fails unless the pane was refused with 126, nothing run, in words naming the stray terminal's fd.
func checkStray(t *testing.T, err error, fd string, said func() string) {
	t.Helper()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused {
		t.Errorf("%v; want %d, nothing run\n%s", err, exitRefused, said())
	}
	// The refusal reaches the terminal it was written on a moment after the exit.
	deadline := time.Now().Add(2 * time.Second)
	for !strings.Contains(said(), fd+" is a terminal") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if out := said(); !strings.Contains(out, fd+" is a terminal") || !strings.Contains(out, "nothing ran") || strings.Contains(out, ttyReady) {
		t.Errorf("want a refusal naming %s, nothing run: %q", fd, out)
	}
}

// Under the pane's layers here: a pane gets a terminal only as its session's own, on stdin. Any other terminal among
// its stdio and kept descriptors refuses it, the server's own terminal on fd 2 first: a descriptor on the person's
// terminal reads what they type and sets its echo.
func TestAPaneRefusesATerminalNotItsSessionsUnderItsLayers(t *testing.T) {
	if abi := abiHere(t); abi < 4 {
		t.Skipf("Landlock ABI %d: a pane needs 4", abi)
	}
	notAsRoot(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	jail := jailBinary(t)
	for name, stray := range strayTerminals(t) {
		t.Run(name, func(t *testing.T) {
			files, leader, keep, fd, said := stray()
			cmd := exec.Command(self, append([]string{"-test.run=^TestHelper$", "--", "panetty", jail}, keep...)...)
			cmd.Env = []string{}
			checkStray(t, startStray(t, cmd, files, leader), fd, said)
		})
	}
}

// Tier B, the real `pane`: the same terminals refuse it.
func TestAPaneRefusesATerminalNotItsSessionsUnderTierB(t *testing.T) {
	tierB(t, "TestAPaneRefusesATerminalNotItsSessionsUnderItsLayers")
	notAsRoot(t)
	jail := jailBinary(t)
	for name, stray := range strayTerminals(t) {
		t.Run(name, func(t *testing.T) {
			files, leader, keep, fd, said := stray()
			args := []string{"pane", "--parent", caller, "--read", "/proc"}
			for _, k := range keep {
				args = append(args, "--keep-fd", k)
			}
			cmd := exec.Command(jail, append(args, "--", jail, "pane-tty")...)
			cmd.Env = []string{}
			checkStray(t, startStray(t, cmd, files, leader), fd, said)
		})
	}
}

// ptyMaster makes a pseudo-terminal held until the test ends, its other end open, and answers its master.
func ptyMaster(t *testing.T) *os.File {
	t.Helper()
	ptmx, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Skipf("no terminal to make: %v", err)
	}
	path, err := ptyPeerPath(int(ptmx.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	slave, err := os.OpenFile(path, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { slave.Close(); ptmx.Close() })
	return ptmx
}

// pipeOut is a pipe's write end held until the test ends, and what came out of its read end so far.
func pipeOut(t *testing.T) (*os.File, func() string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var out bytes.Buffer
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := r.Read(buf)
			mu.Lock()
			out.Write(buf[:n])
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	t.Cleanup(func() { w.Close(); r.Close() })
	return w, func() string {
		mu.Lock()
		defer mu.Unlock()
		return out.String()
	}
}

// viaDevTty is a shell that opens its terminal through /dev/tty as fd 3, then execs the rest: the same terminal as
// the session's, on a descriptor whose device number is /dev/tty's (5:0), not the terminal's own.
func viaDevTty(argv ...string) *exec.Cmd {
	return exec.Command("/bin/sh", append([]string{"-c", `exec 3<>/dev/tty; exec "$@"`, "sh"}, argv...)...)
}

// A descriptor on the session's own terminal, opened through /dev/tty and kept, is the session's: the pane runs.
func TestAPaneKeepsItsTerminalOpenedThroughDevTtyUnderItsLayers(t *testing.T) {
	if abi := abiHere(t); abi < 4 {
		t.Skipf("Landlock ABI %d: a pane needs 4", abi)
	}
	notAsRoot(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := viaDevTty(self, "-test.run=^TestHelper$", "--", "panetty", jailBinary(t), "3")
	cmd.Env = []string{}
	out, err := onTerminal(t, cmd, ttyLeader)
	checkTerminal(t, out, err)
}

// Tier B, the real `pane`: the same.
func TestAPaneKeepsItsTerminalOpenedThroughDevTtyUnderTierB(t *testing.T) {
	tierB(t, "TestAPaneKeepsItsTerminalOpenedThroughDevTtyUnderItsLayers")
	notAsRoot(t)
	jail := jailBinary(t)
	cmd := viaDevTty(jail, "pane", "--parent", caller, "--read", "/proc", "--keep-fd", "3", "--", jail, "pane-tty")
	cmd.Env = []string{}
	out, err := onTerminal(t, cmd, ttyLeader)
	if !strings.Contains(out, "pane: tier B") {
		t.Errorf("the gate's line: %q", out)
	}
	checkTerminal(t, out, err)
}
