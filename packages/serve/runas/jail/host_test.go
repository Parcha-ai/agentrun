//go:build linux

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// The flags a code-mode host's wrapper passes (the Codex adapter's src/host-jail.ts, HOST_JAIL_FLAGS): Codex starts its
// host as a process-group leader of its own, the host opens one AF_UNIX socketpair as it starts, and its V8 reserves
// about 1.35 TiB of address space it never touches, so its writable memory is bounded by RLIMIT_DATA instead. It lives
// as long as its Codex does, starting threads as it needs them while its uid's other tasks come and go, so its thread
// headroom is 8192 (TestTheHostStartsThreadsAfterItsUidGrew), held to the hard RLIMIT_NPROC in force where that is
// lower (TestTheThreadHeadroomIsHeldToTheHardLimit), and a thread loop stops near it (TestTheHostsThreadCapHolds).
var hostFlags = []string{"--group-leader-ok", "--unix-pairs", "--threads-hard-ok", "--memory", "2199023255552", "--data", "1610612736", "--cpu", "86400", "--threads", "8192", "--hold-stops"}

// The host's filter is the script filter with two changes, each behind its own flag: socketpair takes AF_UNIX
// (--unix-pairs), and TIOCSTI and TIOCLINUX are refused on any descriptor (--group-leader-ok, whose program shares its
// caller's session). Every other answer is the script filter's.
func TestTheHostFilterAnswersOnBothArchitectures(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		t.Run(a.name, func(t *testing.T) {
			build := func(o filterOpts) []insn {
				ins, err := programWith(a, self, o)
				if err != nil {
					t.Fatal(err)
				}
				return ins
			}
			script, pairs, tty, host := build(filterOpts{}), build(filterOpts{unixPairs: true}), build(filterOpts{noTTYInput: true}), build(filterOpts{unixPairs: true, noTTYInput: true})
			want := func(what string, got, answer uint32) {
				t.Helper()
				if got != answer {
					t.Errorf("%s: %#x, want %#x", what, got, answer)
				}
			}
			n := func(name string) uint32 { return a.nums[name] }
			// socketpair: AF_UNIX only, and only with --unix-pairs.
			for family, answer := range map[uint64]uint32{syscall.AF_UNIX: retAllow, syscall.AF_INET: retEPERM, syscall.AF_INET6: retEPERM, syscall.AF_NETLINK: retEPERM, 0: retEPERM} {
				want(fmt.Sprintf("host socketpair(%d)", family), run(t, host, a.audit, n("socketpair"), family, syscall.SOCK_STREAM), answer)
				want(fmt.Sprintf("--unix-pairs socketpair(%d)", family), run(t, pairs, a.audit, n("socketpair"), family, syscall.SOCK_STREAM), answer)
				want(fmt.Sprintf("script socketpair(%d)", family), run(t, script, a.audit, n("socketpair"), family, syscall.SOCK_STREAM), retEPERM)
				want(fmt.Sprintf("--group-leader-ok socketpair(%d)", family), run(t, tty, a.audit, n("socketpair"), family, syscall.SOCK_STREAM), retEPERM)
			}
			// No socket of any family, and no address for the pair's ends: the pair reaches nothing but itself.
			for _, name := range []string{"socket", "connect", "bind", "listen", "accept", "accept4"} {
				for family := uint64(0); family <= syscall.AF_INET6; family++ {
					want(fmt.Sprintf("host %s(%d)", name, family), run(t, host, a.audit, n(name), family, syscall.SOCK_STREAM), retEPERM)
				}
			}
			// Typing into a terminal is refused on any descriptor with --group-leader-ok; a terminal's settings read.
			for cmd, answer := range map[uint64]uint32{tiocsti: retEPERM, tioclinux: retEPERM, fioSetown: retEPERM, 0x8902: retEPERM, tcgets: retAllow, 0x5421: retAllow} {
				for fd := uint64(0); fd <= 3; fd++ {
					want(fmt.Sprintf("host ioctl(%d, %#x)", fd, cmd), run(t, host, a.audit, n("ioctl"), fd, cmd), answer)
					want(fmt.Sprintf("--group-leader-ok ioctl(%d, %#x)", fd, cmd), run(t, tty, a.audit, n("ioctl"), fd, cmd), answer)
				}
			}
			// The script filter keeps its own answers: these flags change nothing for a script.
			want("script ioctl TIOCSTI", run(t, script, a.audit, n("ioctl"), 0, tiocsti), retAllow)
			want("--unix-pairs ioctl TIOCSTI", run(t, pairs, a.audit, n("ioctl"), 0, tiocsti), retAllow)
			// Every other call answers as the script filter does.
			for nr := uint32(0); nr <= a.max+1; nr++ {
				if nr == n("socketpair") || nr == n("ioctl") {
					continue
				}
				for _, args := range [][]uint64{{77, 77}, {0, 0}, {self, 9}, {1, 0x3d0f00}, {0, 1}} {
					want(fmt.Sprintf("call %d%v", nr, args), run(t, host, a.audit, nr, args...), run(t, script, a.audit, nr, args...))
				}
			}
		})
	}
}

// The host's filter, both flags on, is pinned instruction by instruction on both architectures, beside the script's.
func TestTheHostFilterIsPinned(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		t.Run(a.name, func(t *testing.T) {
			ins, err := programWith(a, self, filterOpts{unixPairs: true, noTTYInput: true})
			if err != nil {
				t.Fatal(err)
			}
			pinned(t, filepath.Join("testdata", "host-filter-"+a.name+".txt"), render(ins))
		})
	}
}

// noop is the rest of an exec's argv that runs this test binary, which the jail lets it read, doing nothing.
func noop(self string) []string {
	return []string{"--read", self, "--", self, "-test.run=^TestHelper$", "--", "noop"}
}

// startGroupLeader runs the jail with `args` as a process-group leader that is not a session leader, as Codex starts
// its host, and gives its stderr and exit code.
func startGroupLeader(t *testing.T, args ...string) (string, string, int) {
	t.Helper()
	cmd := exec.Command(jailBinary(t), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	code := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return stdout.String(), stderr.String(), code
}

// With --hold-stops the program outlives the stop signals a platform sends every process of a machine it stops, and
// still ends on a SIGKILL. Without it, the first ends it: a script host is stopped as before.
func TestHoldStopsKeepsTheProgramThroughAStop(t *testing.T) {
	// Not this test binary: Go's runtime sets a signal mask of its own.
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Skipf("no sleep: %v", err)
	}
	if sleep, err = filepath.EvalSymlinks(sleep); err != nil {
		t.Fatal(err)
	}
	start := func(flags ...string) *exec.Cmd {
		args := append(append([]string{"exec", "--parent", caller}, flags...), "--read", "/", "--", sleep, "60")
		cmd := exec.Command(jailBinary(t), args...)
		cmd.Stderr = os.Stderr
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { cmd.Process.Kill() })
		for by := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
			if exe, _ := os.Readlink(fmt.Sprintf("/proc/%d/exe", cmd.Process.Pid)); exe == sleep {
				return cmd
			}
			if time.Now().After(by) {
				t.Fatal("the program did not start")
			}
		}
	}
	ended := func(cmd *exec.Cmd) syscall.Signal {
		cmd.Wait()
		return cmd.ProcessState.Sys().(syscall.WaitStatus).Signal()
	}
	for _, s := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP} {
		cmd := start()
		cmd.Process.Signal(s)
		if got := ended(cmd); got != s {
			t.Errorf("without --hold-stops, %v ended the program by %v; want %v", s, got, s)
		}
	}
	held := start("--hold-stops")
	for _, s := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP} {
		held.Process.Signal(s)
	}
	time.Sleep(200 * time.Millisecond)
	held.Process.Kill()
	if got := ended(held); got != syscall.SIGKILL {
		t.Errorf("with --hold-stops the program ended by %v; want it to outlive the stops and end by the SIGKILL", got)
	}
}

// A process-group leader can't start a session of its own (setsid answers EPERM). The jail runs one only with
// --group-leader-ok: the default keeps requiring a session of the program's own.
func TestAGroupLeaderRunsOnlyWithGroupLeaderOK(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	_, stderr, code := startGroupLeader(t, append([]string{"exec", "--parent", caller}, noop(self)...)...)
	if code != exitRefused || !strings.Contains(stderr, "session: operation not permitted; nothing ran") {
		t.Errorf("a group leader with no --group-leader-ok: exit %d, %q; want %d, refused at session", code, stderr, exitRefused)
	}
	_, stderr, code = startGroupLeader(t, append([]string{"exec", "--parent", caller, "--group-leader-ok"}, noop(self)...)...)
	if code != 0 {
		t.Errorf("a group leader with --group-leader-ok: exit %d, %q; want 0", code, stderr)
	}
	// A program the caller started plainly still gets a session of its own with the flag: setsid takes first.
	cmd := exec.Command(jailBinary(t), append([]string{"exec", "--parent", caller, "--group-leader-ok"}, noop(self)...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Errorf("not a group leader, with --group-leader-ok: %v, %q", err, out)
	}
}

// A group leader that shares its caller's session runs only with no controlling terminal: a program in a session
// with a terminal could reach it (its job control, its input). The helper takes a terminal of its own (a new
// session, a pty made its controlling terminal), then starts the jail as a group leader in that session.
func TestGroupLeaderOKRefusesAControllingTerminal(t *testing.T) {
	if _, err := os.Stat("/dev/ptmx"); err != nil {
		t.Skipf("no /dev/ptmx: %v", err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "ctty", jailBinary(t))
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Run()
	code := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(stderr.String(), "ctty: no terminal") {
		t.Skipf("no pty to take: %s", stderr.String())
	}
	// The helper says the jail's exit on stdout: the helper itself, its terminal's session leader, may end by its hangup.
	if strings.TrimSpace(stdout.String()) != "jail exit 126" || !strings.Contains(stderr.String(), "session: it has a controlling terminal") || !strings.Contains(stderr.String(), "nothing ran") {
		t.Errorf("a group leader with a controlling terminal: helper exit %d, stdout %q, stderr %q; want the jail's exit %d, refused at session", code, stdout.String(), stderr.String(), exitRefused)
	}
}

// cttyHelper is the `ctty` helper: it takes a pty as its controlling terminal (it was started in a session of its own),
// then runs the jail, as a group leader in that session, on the noop helper with --group-leader-ok. Its exit is the jail's.
func cttyHelper(args []string) int {
	ptmx, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ctty: no terminal: %v\n", err)
		return 3
	}
	defer ptmx.Close()
	var unlock int32
	var n uint32
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), 0x40045431, uintptr(unsafe.Pointer(&unlock))); e != 0 { // TIOCSPTLCK
		fmt.Fprintf(os.Stderr, "ctty: no terminal: TIOCSPTLCK %v\n", e)
		return 3
	}
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, ptmx.Fd(), 0x80045430, uintptr(unsafe.Pointer(&n))); e != 0 { // TIOCGPTN
		fmt.Fprintf(os.Stderr, "ctty: no terminal: TIOCGPTN %v\n", e)
		return 3
	}
	pts, err := os.OpenFile("/dev/pts/"+strconv.Itoa(int(n)), os.O_RDWR, 0)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ctty: no terminal: %v\n", err)
		return 3
	}
	defer pts.Close()
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, pts.Fd(), syscall.TIOCSCTTY, 0); e != 0 {
		fmt.Fprintf(os.Stderr, "ctty: no terminal: TIOCSCTTY %v\n", e)
		return 3
	}
	code := runJail(args[0], &syscall.SysProcAttr{Setpgid: true})
	fmt.Printf("jail exit %d\n", code)
	return code
}

// runJail runs `jail exec --parent <this process> --group-leader-ok` on this test binary's `noop` helper with `attr`,
// its stderr this process's, and gives its exit code.
func runJail(jail string, attr *syscall.SysProcAttr) int {
	self, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "jail: %v\n", err)
		return 3
	}
	cmd := exec.Command(jail, append([]string{"exec", "--parent", strconv.Itoa(os.Getpid()), "--group-leader-ok"}, noop(self)...)...)
	cmd.SysProcAttr = attr
	cmd.Stderr = os.Stderr
	err = cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "jail: %v\n", err)
		return 3
	}
	return 0
}

// The jail's probe under the host's own flags, started as Codex starts the host (a group leader in its caller's
// session): every layer holds, the limits are the host's, and each row holds. Its rows for these flags: no input
// pushed into a terminal on stdio, no controlling terminal to open, an AF_UNIX pair that opens and passes only a
// descriptor its process holds, nothing else of sockets, the address space V8 reserves, and RLIMIT_DATA binding.
func TestTheHostProbe(t *testing.T) {
	s := newScene(t)
	stdout, stderr, code := startGroupLeader(t, append([]string{"probe", "--victim", s.victim, "--secret", s.secret, "--scratch", s.scratch}, hostFlags...)...)
	var r report
	if err := json.Unmarshal(bytes.TrimSpace([]byte(stdout)), &r); err != nil {
		t.Fatalf("probe: %v (exit %d): %q %s", err, code, stdout, stderr)
	}
	if code != 0 || !r.OK {
		t.Errorf("probe: exit %d, ok %v, %s", code, r.OK, stderr)
	}
	for _, l := range r.Layers {
		if !l.OK {
			t.Errorf("layer %s: %s", l.Layer, l.Detail)
		}
		if l.Layer == "session" && !strings.Contains(l.Detail, "group leader in its caller's session, with no controlling terminal") {
			t.Errorf("session: %s", l.Detail)
		}
		for _, set := range []string{"AS 2199023255552", "DATA 1610612736", "CPU 86400"} {
			if l.Layer == "limits" && !strings.Contains(l.Detail, set) {
				t.Errorf("limits: %s, want %s", l.Detail, set)
			}
		}
		if l.Layer == "landlock" && !strings.Contains(l.Detail, "read and execute beneath 1 paths") {
			t.Errorf("landlock: %s", l.Detail)
		}
	}
	rows := map[string]row{}
	for _, row := range r.Rows {
		rows[row.Row] = row
		if row.Blocked == row.Allowed {
			t.Errorf("row does not hold: %s: blocked %v, allowed %v, %s", row.Row, row.Blocked, row.Allowed, row.Answer)
		}
	}
	for name, allowed := range map[string]bool{
		"push input into a terminal on fd 0 (ioctl TIOCSTI)":                   false,
		"push input into a terminal on fd 1 (ioctl TIOCSTI)":                   false,
		"push input into a terminal on fd 2 (ioctl TIOCSTI)":                   false,
		"drive a virtual console on fd 0 (ioctl TIOCLINUX)":                    false,
		"open the controlling terminal (/dev/tty)":                             false,
		"open an AF_UNIX socketpair (--unix-pairs)":                            true,
		"pass a descriptor over the pair (SCM_RIGHTS): only one it holds":      true,
		"connect the pair's socket to an address":                              false,
		"open an AF_INET socketpair":                                           false,
		"open a UNIX socket":                                                   false,
		"open an INET socket":                                                  false,
		"shared anonymous memory (mmap MAP_SHARED|MAP_ANONYMOUS)":              false,
		"reserve 1.5 TiB of address space no one may touch (V8's sandbox)":     true,
		"map 2560 MiB of private writable memory, past RLIMIT_DATA (1536 MiB)": false,
	} {
		got, ok := rows[name]
		if !ok {
			t.Errorf("the host probe has no row %q", name)
			continue
		}
		if got.Allowed != allowed {
			t.Errorf("%s: allowed %v, want %v", name, got.Allowed, allowed)
		}
	}
	for _, name := range []string{"push input into a terminal on fd 0 (ioctl TIOCSTI)", "drive a virtual console on fd 0 (ioctl TIOCLINUX)", "connect the pair's socket to an address", "open an AF_INET socketpair", "shared anonymous memory (mmap MAP_SHARED|MAP_ANONYMOUS)"} {
		if got := rows[name].Answer; got != syscall.EPERM.Error() {
			t.Errorf("%s: %s, want the filter's %s", name, got, syscall.EPERM.Error())
		}
	}
	if got := rows["map 2560 MiB of private writable memory, past RLIMIT_DATA (1536 MiB)"].Answer; got != syscall.ENOMEM.Error() {
		t.Errorf("2560 MiB past RLIMIT_DATA: %s, want %s", got, syscall.ENOMEM.Error())
	}
	if _, ok := rows["open a socketpair"]; ok {
		t.Error("the host probe still counts its AF_UNIX pair as an escape")
	}
	if r.Arch != runtime.GOARCH {
		t.Errorf("arch %s on %s", r.Arch, runtime.GOARCH)
	}
	t.Logf("%s", stdout)
}

// The probe takes the exec's flags, and nothing else of its own beyond its targets.
func TestTheProbeRefusesAFlagItDoesNotKnow(t *testing.T) {
	for _, args := range [][]string{{"probe", "--read", "/bin/true"}, {"probe", "--bogus"}, {"probe", "--memory", "x"}} {
		cmd := exec.Command(jailBinary(t), args...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() == 0 || stdout.Len() != 0 {
			t.Errorf("%v: %v, stdout %q, stderr %q; want refused, nothing run", args, err, stdout.String(), stderr.String())
		}
	}
}

// RLIMIT_NPROC counts every task of the uid, and the jail sets it at the uid's count when the program starts plus
// --threads. A code-mode host lives as long as its Codex does, beside everything else its uid runs, and starts threads
// as it needs them (its runtime's pools): the uid's tasks that start after it must leave it room for its own. Its
// filter refuses a clone that is no thread, so the limit bounds only its threads. The host runs, the uid starts 400
// more tasks (above 256, the script host's headroom, which failed here), and the host then starts 64 threads.
func TestTheHostStartsThreadsAfterItsUidGrew(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	args := append(append([]string{"exec", "--parent", caller}, hostFlags...), "--read", self, "--", self, "-test.run=^TestHelper$", "--", "late-threads", "64")
	cmd := exec.Command(jailBinary(t), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	ready := make([]byte, len("ready\n"))
	if _, err := io.ReadFull(stdout, ready); err != nil || string(ready) != "ready\n" {
		cmd.Wait()
		t.Fatalf("the host never ran: %q %v, stderr %q", ready, err, stderr.String())
	}
	var grown []*exec.Cmd
	defer func() {
		for _, c := range grown {
			c.Process.Kill()
			c.Wait()
		}
	}()
	for i := 0; i < 400; i++ {
		c := exec.Command("sleep", "60")
		if err := c.Start(); err != nil {
			t.Fatalf("task %d of the uid's growth: %v", i, err)
		}
		grown = append(grown, c)
	}
	stdin.Write([]byte("go\n"))
	rest, _ := io.ReadAll(stdout)
	cmd.Wait()
	if strings.TrimSpace(string(rest)) != "threads 64" {
		t.Errorf("the host's threads after its uid grew by 400 tasks: %q, stderr %q; want \"threads 64\"", rest, stderr.String())
	}
}

// lateThreadsHelper is the `late-threads N` helper: it says it is ready, waits for a line, then starts N threads of
// its own and says so once each runs. A thread the kernel refuses ends it (the Go runtime's fatal error).
func lateThreadsHelper(args []string) int {
	n, err := strconv.Atoi(args[0])
	if err != nil {
		return 3
	}
	fmt.Println("ready")
	if _, err := bufio.NewReader(os.Stdin).ReadString('\n'); err != nil {
		return 3
	}
	started := make(chan struct{})
	hold := make(chan struct{})
	for i := 0; i < n; i++ {
		go func() {
			runtime.LockOSThread()
			started <- struct{}{}
			<-hold
		}()
	}
	for i := 0; i < n; i++ {
		<-started
	}
	fmt.Printf("threads %d\n", n)
	return 0
}

// A headroom past the hard RLIMIT_NPROC in force (a CI runner's, say) can't be set by an unprivileged jail: the program
// runs under that hard limit instead (--threads-hard-ok, the host's alone), which still bounds the uid. A script, under
// the same hard limit with no such flag, is refused at threads as before. util-linux's prlimit lowers the hard limit and
// execs the jail, the jail's caller this test. (A hard limit at or below the uid's tasks stops the jail's own runtime
// first.)
func TestTheThreadHeadroomIsHeldToTheHardLimit(t *testing.T) {
	prlimit, err := exec.LookPath("prlimit")
	if err != nil {
		t.Skip("no prlimit here")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	n, err := kernelTasks()
	if err != nil || n == 0 {
		t.Skipf("the uid's tasks can't be counted here: %d, %v", n, err)
	}
	var was syscall.Rlimit
	if err := syscall.Getrlimit(rlimitNproc, &was); err != nil {
		t.Fatal(err)
	}
	if was.Max < n+1000 {
		t.Skipf("the hard RLIMIT_NPROC here (%d) is below the uid's %d tasks + 1000", was.Max, n)
	}
	hard := n + 1000
	run := func(hard uint64, flags ...string) (string, string, int) {
		limit := fmt.Sprintf("--nproc=%d:%d", hard, hard)
		args := append(append([]string{limit, "--", jailBinary(t), "exec", "--parent", caller}, flags...), "--read", self, "--", self, "-test.run=^TestHelper$", "--", "nproc")
		cmd := exec.Command(prlimit, args...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return stdout.String(), stderr.String(), exit.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		return stdout.String(), stderr.String(), 0
	}
	if stdout, stderr, code := run(hard, hostFlags...); code != 0 || strings.TrimSpace(stdout) != fmt.Sprintf("nproc %d", hard) {
		t.Errorf("the host's flags (--threads 8192) under a hard RLIMIT_NPROC of the uid's tasks + 1000 (%d): exit %d, %q, %q; want it run under that hard limit", hard, code, stdout, stderr)
	}
	if _, stderr, code := run(hard, "--threads", "8192"); code != exitRefused || !strings.Contains(stderr, "threads: operation not permitted; nothing ran") {
		t.Errorf("a script's flags (--threads 8192, no --threads-hard-ok) under the same hard limit: exit %d, %q; want %d, refused at threads", code, stderr, exitRefused)
	}
}

// The host's thread cap holds: under its exact flags, a loop that starts threads (each a task the uid's RLIMIT_NPROC
// counts) is stopped by EAGAIN near the uid's tasks plus 8192, never past it (give or take the tasks the uid's other
// processes end or start meanwhile), well short of the loop's 12288. Each thread is a kernel stack and a task_struct
// that RLIMIT_DATA does not count: the cap is what bounds them.
func TestTheHostsThreadCapHolds(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	args := append(append([]string{"exec", "--parent", caller}, hostFlags...), "--read", self, "--", self, "-test.run=^TestHelper$", "--", "thread-loop", "12288")
	cmd := exec.Command(jailBinary(t), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() == 0 {
		t.Fatalf("the loop was not stopped: %v\n%s", err, lastLine(stdout.String()))
	}
	if !strings.Contains(stderr.String(), "errno=11") {
		t.Errorf("not stopped by EAGAIN: %s", firstLine(stderr.String()))
	}
	started := strings.Count(stdout.String(), "\n")
	if started > 8192+512 {
		t.Errorf("%d threads started under the host's headroom of 8192", started)
	}
	if started < 64 {
		t.Errorf("only %d threads started under the host's headroom of 8192: %s", started, firstLine(stderr.String()))
	}
	t.Logf("%d threads started under the host's flags, then: %s", started, firstLine(stderr.String()))
}

// lastLine is the last line of `s`.
func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	return lines[len(lines)-1]
}

// threadLoopHelper is the `thread-loop N` helper: it starts up to N threads of its own, one at a time, each held, and
// prints a line as each runs. A thread the kernel refuses ends it (the Go runtime's fatal error, errno=11).
func threadLoopHelper(args []string) int {
	n, err := strconv.Atoi(args[0])
	if err != nil {
		return 3
	}
	started := make(chan struct{})
	for i := 1; i <= n; i++ {
		go func() {
			runtime.LockOSThread()
			started <- struct{}{}
			select {}
		}()
		<-started
		fmt.Printf("%d\n", i)
	}
	return 0
}

// nprocHelper is the `nproc` helper: it prints its hard RLIMIT_NPROC.
func nprocHelper() int {
	var now syscall.Rlimit
	if err := syscall.Getrlimit(rlimitNproc, &now); err != nil {
		return 3
	}
	fmt.Printf("nproc %d\n", now.Max)
	return 0
}
