//go:build linux

package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// echoTCP serves 127.0.0.1 on a port it answers, until the test ends, as a local dev server would: each connection
// gets back what it sends.
func echoTCP(t *testing.T) int {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Listen(fd, 8); err != nil {
		t.Fatal(err)
	}
	sa, err := syscall.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, _, err := syscall.Accept4(fd, syscall.SOCK_CLOEXEC)
			if err == syscall.EINTR || err == syscall.ECONNABORTED {
				continue
			}
			if err != nil {
				return
			}
			go func() {
				defer syscall.Close(conn)
				buf := make([]byte, 512)
				for {
					n, err := syscall.Read(conn, buf)
					if err == syscall.EINTR {
						continue
					}
					if err != nil || n == 0 {
						return
					}
					if _, err := syscall.Write(conn, buf[:n]); err != nil {
						return
					}
				}
			}()
		}
	}()
	// shutdown wakes the accept; close alone wouldn't.
	t.Cleanup(func() { syscall.Shutdown(fd, syscall.SHUT_RDWR); syscall.Close(fd) })
	return sa.(*syscall.SockaddrInet4).Port
}

// onOwnThread runs `f` on a thread that ends with it: whatever it sets on its thread (no_new_privs, a filter) ends too.
func onOwnThread(f func() error) error {
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread() // never unlocked: the thread ends with this goroutine
		done <- f()
	}()
	return <-done
}

// socketToListener is a filter handing each socket() to its listener and allowing every other call.
func socketToListener() []insn {
	return []insn{{Code: bpfLdAbs, K: offNr}, {Code: bpfJeq, Jf: 1, K: uint32(syscall.SYS_SOCKET)}, {Code: bpfRet, K: retUserNotif}, {Code: bpfRet, K: retAllow}}
}

// The most seccomp filters any of this process's threads has (/proc/self/task/*/status Seccomp_filters).
func mostFilters(t *testing.T) int {
	t.Helper()
	tasks, err := os.ReadDir("/proc/self/task")
	if err != nil {
		t.Fatal(err)
	}
	most := 0
	for _, task := range tasks {
		b, err := os.ReadFile("/proc/self/task/" + task.Name() + "/status")
		if err != nil {
			continue // a thread that ended
		}
		for _, line := range strings.Split(string(b), "\n") {
			if v, ok := strings.CutPrefix(line, "Seccomp_filters:"); ok {
				n, _ := strconv.Atoi(strings.TrimSpace(v))
				most = max(most, n)
			}
		}
	}
	return most
}

// Here (Linux 5.19 or later, seccomp allowed) the gate gets its listener, and leaves no thread of the jail filtered:
// its check runs on a thread that ends with it.
func TestListenerGateLeavesNothingFiltered(t *testing.T) {
	before := mostFilters(t)
	if err := listenerGate(); err != nil {
		t.Fatalf("listenerGate: %v", err)
	}
	for deadline := time.Now().Add(2 * time.Second); mostFilters(t) != before; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("a thread kept the gate's filter: %d filters, %d before", mostFilters(t), before)
		}
	}
}

// gateWhyHelper is TestHelper's `gatewhy MODE`: a filter on every thread of this process, then listenerGate's answer
// on stdout. MODE "noseccomp" refuses seccomp() (EPERM), as a container profile can; "listening" is a filter with a
// listener of its own, held open, as a sandbox above the runner can have.
func gateWhyHelper(args []string) int {
	runtime.LockOSThread()
	const tsync, tsyncESRCH = 1, 1 << 4
	err := prctl(38, 1, 0, 0, 0) // PR_SET_NO_NEW_PRIVS
	if err == nil {
		switch args[0] {
		case "noseccomp":
			ins := []insn{{Code: bpfLdAbs, K: offNr}, {Code: bpfJeq, Jf: 1, K: uint32(sysno("seccomp"))},
				{Code: bpfRet, K: retErrno | uint32(syscall.EPERM)}, {Code: bpfRet, K: retAllow}}
			prog := sockFprog{len: uint16(len(ins)), filter: &ins[0]}
			if _, _, e := syscall.RawSyscall(sysno("seccomp"), 1, tsync, uintptr(unsafe.Pointer(&prog))); e != 0 {
				err = e
			}
		case "listening":
			_, err = installListener([]insn{{Code: bpfRet, K: retAllow}}, tsync|tsyncESRCH) // held open to the end
		}
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "gatewhy: %v\n", err)
		return 3
	}
	fmt.Println(listenerGate())
	return 0
}

// A host that won't give the jail its listener is named by the errno the gate got: EPERM where seccomp() is refused,
// EBUSY where a filter above the jail has a listener of its own.
func TestListenerGateNamesWhyTheHostCantHold(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for mode, want := range map[string]string{"noseccomp": "the sockets' listener: EPERM", "listening": "the sockets' listener: EBUSY"} {
		out, err := exec.Command(self, "-test.run=^TestHelper$", "--", "gatewhy", mode).CombinedOutput()
		if err != nil || !strings.HasPrefix(strings.TrimSpace(string(out)), want) {
			t.Errorf("%s: %v, %q; want %q", mode, err, out, want)
		}
	}
}

// listeningHelper is TestHelper's `listening JAIL MARKER [network-only|require-loopback]`: on this thread, no_new_privs and a filter with
// a listener held open, then the jail's pane, this process its caller, running this test binary (static: it reads
// nothing but itself, which the jail adds to its read set; a pane never reads /) to write MARKER; it exits as the jail
// does. With network-only, a network-only pane.
func listeningHelper(args []string) int {
	runtime.LockOSThread()
	err := prctl(38, 1, 0, 0, 0) // PR_SET_NO_NEW_PRIVS
	if err == nil {
		_, err = installListener([]insn{{Code: bpfRet, K: retAllow}}, 0)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "listening: %v\n", err)
		return 3
	}
	self, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "listening: %v\n", err)
		return 3
	}
	// Started from this locked thread, the jail has the filter too.
	pane := []string{"pane", "--parent", strconv.Itoa(os.Getpid()), "--write", filepath.Dir(args[1])}
	if len(args) > 2 && args[2] == "require-loopback" {
		pane = append(pane, "--require-loopback")
	}
	if len(args) > 2 && args[2] == "network-only" {
		pane = []string{"pane", "--network-only", "--parent", strconv.Itoa(os.Getpid())}
	}
	cmd := exec.Command(args[0], append(pane, "--", self, "-test.run=^TestHelper$", "--", "touch", args[1])...)
	cmd.Stdout, cmd.Stderr, cmd.Env = os.Stdout, os.Stderr, []string{}
	err = cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "listening: %v\n", err)
		return 3
	}
	return 0
}

// Under a filter with a listener of its own (EBUSY for the jail's), the pane keeps every other layer and runs, its
// network the port rule alone, and its gate line says so. Needs a tier the jail runs unprivileged: ABI 6.
func TestAHostWithoutTheHoldRunsThePaneByThePortRule(t *testing.T) {
	if abi := abiHere(t); abi < 6 {
		t.Skipf("Landlock ABI %d: the signal gate refuses an unprivileged pane here (TestListenerGateNamesWhyTheHostCantHold covers the gate's answer)", abi)
	}
	notAsRoot(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(t.TempDir(), "ran")
	cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "listening", jailBinary(t), marker)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("%v\n%s", err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "network: TCP by port, any address: the sockets' listener: EBUSY") {
		t.Errorf("the gate line doesn't name the port rule and EBUSY:\n%s", stderr.String())
	}
	if _, err := os.Stat(marker); err != nil {
		t.Errorf("the program didn't run: %v", err)
	}
}

// The same host must refuse a shared launch before the program runs.
func TestRequiredLoopbackRefusesPortOnly(t *testing.T) {
	if abi := abiHere(t); abi < 6 {
		t.Skipf("Landlock ABI %d: the signal gate refuses an unprivileged pane here", abi)
	}
	notAsRoot(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(t.TempDir(), "ran")
	cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "listening", jailBinary(t), marker, "require-loopback")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(string(out), "pane requires loopback confinement") {
		t.Fatalf("expected refusal before exec, got %v: %s", err, out)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("expected no marker: %v", err)
	}
}

// Once a filter's listener is gone, the kernel answers each call the filter hands it ENOSYS: a CLI's socket() after
// the jail's listener failed makes no socket.
func TestASocketWithNoListenerIsENOSYS(t *testing.T) {
	var got syscall.Errno
	err := onOwnThread(func() error {
		if err := prctl(38, 1, 0, 0, 0); err != nil {
			return err
		}
		listener, err := installListener(socketToListener(), seccompFilterFlagWaitKillableRecv)
		if err != nil {
			return err
		}
		syscall.Close(listener)
		fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
		if e == 0 {
			syscall.Close(int(fd))
		}
		got = e
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if got != syscall.ENOSYS {
		t.Errorf("socket() with its listener gone: %s; want ENOSYS", errText(got))
	}
}

// pollFd is a struct pollfd; poll waits up to ms for one of fds (ppoll, which every architecture has).
type pollFd struct {
	fd      int32
	events  int16
	revents int16
}

const pollIn = 0x1

func poll(fds []pollFd, ms int) (int, error) {
	ts := syscall.NsecToTimespec(int64(ms) * int64(time.Millisecond))
	n, _, e := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&fds[0])), uintptr(len(fds)), uintptr(unsafe.Pointer(&ts)), 0, 0, 0)
	if e != 0 {
		return 0, e
	}
	return int(n), nil
}

// Each socket() the jail answers is a new TCP socket of the caller's, however often the jail's thread is signaled while
// it answers: the jail is a subreaper (SIGCHLD for each process of the pane that ends) and a Go process (SIGURG), and a
// signal there must never answer a socket() with a descriptor the caller already holds. One answered 0 is the caller's
// stdin: Codex's app-server made it non-blocking as its new socket's, read EAGAIN on it, and ended.
func TestASocketAnsweredWhileTheJailIsSignaledIsANewTCPSocket(t *testing.T) {
	const calls, bound = 5000, 3 * time.Second
	// The jail's side: each call taken (RECV) and answered by answerSocket, as servePaneSockets does, on a thread of its
	// own that this test ends: it waits in poll, never in RECV, so it sees the test's end (a RECV with no call to come
	// waits for good).
	tid := make(chan int, 1)
	listeners := make(chan int, 1)
	stop := make(chan struct{})
	served := make(chan struct{})
	go func() {
		defer close(served)
		runtime.LockOSThread()
		tid <- syscall.Gettid()
		var listener int
		select {
		case listener = <-listeners:
		case <-stop:
			return
		}
		defer syscall.Close(listener)
		for {
			select {
			case <-stop:
				return
			default:
			}
			fds := []pollFd{{fd: int32(listener), events: pollIn}}
			if n, err := poll(fds, 50); err != nil || n == 0 || fds[0].revents&pollIn == 0 {
				continue // EINTR (the signals below), the time up, or no call
			}
			var n seccompNotif
			if err := ioctlPtr(listener, seccompIoctlNotifRecv, unsafe.Pointer(&n)); err != nil {
				continue // EINTR, or ENOENT: the caller went before the jail took the call
			}
			answerSocket(listener, n, io.Discard)
		}
	}()
	jail := <-tid
	signaled := make(chan struct{})
	t.Cleanup(func() {
		close(stop)
		<-signaled
		<-served
	})
	go func() {
		defer close(signaled)
		for {
			select {
			case <-stop:
				return
			default:
				// The Go runtime's own signal, taken with SA_RESTART. Through Syscall, not Tgkill's RawSyscall: each send
				// lets the scheduler run another goroutine, so this loop never starves the jail's thread of a P.
				syscall.Syscall(syscall.SYS_TGKILL, uintptr(os.Getpid()), uintptr(jail), uintptr(syscall.SIGURG))
			}
		}
	}()
	var wrong []string
	err := onOwnThread(func() error {
		if err := prctl(38, 1, 0, 0, 0); err != nil {
			return err
		}
		listener, err := installListener(socketToListener(), seccompFilterFlagWaitKillableRecv)
		if err != nil {
			return err
		}
		listeners <- listener
		// At most `calls`, or for `bound`: the old jail answered a held descriptor within a quarter second here.
		end := time.Now().Add(bound)
		for i := 0; i < calls && len(wrong) < 5 && time.Now().Before(end); i++ {
			// Syscall, not RawSyscall: blocked in the kernel until the jail answers, this thread gives up its P, so the
			// jail's thread can run on a host with few CPUs (GOMAXPROCS 1 or 2).
			fd, _, e := syscall.Syscall(syscall.SYS_SOCKET, syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
			if e != 0 {
				wrong = append(wrong, fmt.Sprintf("call %d: %s", i, errText(e)))
				continue
			}
			domain, err := syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_DOMAIN)
			if fd <= 2 || err != nil || domain != syscall.AF_INET {
				// Not a socket of this call's: left open, since it is another descriptor of this process (stdio at 0 to 2).
				wrong = append(wrong, fmt.Sprintf("call %d: descriptor %d (domain %d, %v)", i, fd, domain, err))
				continue
			}
			syscall.Close(int(fd))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(wrong) > 0 {
		t.Errorf("a socket() answered while the jail's thread was signaled is not a new TCP socket: %s", strings.Join(wrong, "; "))
	}
}

// A listener that fails while the pane runs is closed (each later socket() ENOSYS), said, and ends the pane.
func TestAFailedListenerEndsThePane(t *testing.T) {
	var p [2]int
	if err := syscall.Pipe2(p[:], syscall.O_CLOEXEC); err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(p[1])
	var said bytes.Buffer
	var mu sync.Mutex
	died := make(chan struct{})
	go servePaneSockets(p[0], nil, lockedWriter{&mu, &said}, died) // a pipe: RECV answers ENOTTY
	select {
	case <-died:
	case <-time.After(5 * time.Second):
		t.Fatal("the pane went on")
	}
	if _, err := fcntlGetfd(p[0]); err != syscall.EBADF {
		t.Errorf("the listener's descriptor: %v; want it closed", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(said.String(), "the sockets' listener failed") {
		t.Errorf("said %q", said.String())
	}
}

type lockedWriter struct {
	mu *sync.Mutex
	b  *bytes.Buffer
}

func (w lockedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func fcntlGetfd(fd int) (int, error) {
	v, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0)
	if e != 0 {
		return 0, e
	}
	return int(v), nil
}

// The pane ends at the first of: its CLI's exit (that status), a signal that ends it (128 + it; the terminal's own
// are the CLI's), its sockets' listener failing (126).
func TestFirstEndOfAPane(t *testing.T) {
	exited, sigs, died := make(chan syscall.WaitStatus, 1), make(chan os.Signal, 4), make(chan struct{})
	close(died)
	never := func() bool { return false }
	if got := firstEnd(exited, sigs, never, died); got != exitRefused {
		t.Errorf("listener failed: %d; want %d", got, exitRefused)
	}
	sigs <- syscall.SIGINT
	sigs <- syscall.SIGTERM
	if got := firstEnd(exited, sigs, never, nil); got != 128+int(syscall.SIGTERM) {
		t.Errorf("^C then SIGTERM: %d", got)
	}
	exited <- syscall.WaitStatus(3 << 8)
	if got := firstEnd(exited, sigs, never, nil); got != 3 {
		t.Errorf("the CLI's exit 3: %d", got)
	}
	// A held stop ends nothing; the same signal once the caller has gone does.
	stops := 0
	sigs <- syscall.SIGHUP
	sigs <- syscall.SIGTERM
	if got := firstEnd(exited, sigs, func() bool { stops++; return stops == 1 }, nil); got != 128+int(syscall.SIGTERM) {
		t.Errorf("a held SIGHUP, then the caller's end: %d", got)
	}
}

// BenchmarkPaneSocket is what a socket() costs a pane, and its jail: "unheld", a socket() and close() with no filter;
// "held", the same under the pane's handover, answered by servePaneSockets on a thread of its own, which reports the CPU
// it took per call (jail-ns/op, from its schedstat).
func BenchmarkPaneSocket(b *testing.B) {
	open := func() syscall.Errno {
		fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
		if e == 0 {
			syscall.Close(int(fd))
		}
		return e
	}
	b.Run("unheld", func(b *testing.B) {
		for range b.N {
			if e := open(); e != 0 {
				b.Fatal(e)
			}
		}
	})
	b.Run("held", func(b *testing.B) {
		tid := make(chan int, 1)
		listeners := make(chan int, 1)
		go func() {
			runtime.LockOSThread()
			tid <- syscall.Gettid()
			servePaneSockets(<-listeners, nil, os.Stderr, make(chan struct{}))
		}()
		jail := <-tid
		var before, after uint64
		err := onOwnThread(func() error {
			if err := prctl(38, 1, 0, 0, 0); err != nil {
				return err
			}
			listener, err := installListener(socketToListener(), seccompFilterFlagWaitKillableRecv)
			if err != nil {
				return err
			}
			listeners <- listener
			if e := open(); e != 0 { // the first answer, outside the timing
				return e
			}
			before = schedNs(b, jail)
			b.ResetTimer()
			for range b.N {
				if e := open(); e != 0 {
					return e
				}
			}
			b.StopTimer()
			after = schedNs(b, jail)
			return nil
		})
		if err != nil {
			b.Fatal(err)
		}
		b.ReportMetric(float64(after-before)/float64(b.N), "jail-ns/op")
	})
}

// schedNs is the CPU time thread `tid` of this process has run, in ns (the first field of its schedstat).
func schedNs(b *testing.B, tid int) uint64 {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/self/task/%d/schedstat", tid))
	if err != nil {
		b.Fatal(err)
	}
	ns, err := strconv.ParseUint(strings.Fields(string(raw))[0], 10, 64)
	if err != nil {
		b.Fatal(err)
	}
	return ns
}

// Where the host can't give the jail the hold, the pane's filter allows each TCP socket the held filter hands to the
// jail (the port rule alone), and answers every other call as the held filter does.
func TestThePortRuleFilterDiffersInTCPSocketsAlone(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		held, err := paneFilter(a, self, netHeld)
		if err != nil {
			t.Fatal(err)
		}
		portRule, err := paneFilter(a, self, netPortRule)
		if err != nil {
			t.Fatal(err)
		}
		socket := uint64(a.nums["socket"])
		for nr := uint64(0); nr <= uint64(a.max)+1; nr++ {
			for _, args := range [][]uint64{{0, 0, 0}, {2, 1, 0}, {10, 1, 6}, {2, 2, 0}, {1, 1, 0}} {
				h, p := run(t, held, a.audit, uint32(nr), args...), run(t, portRule, a.audit, uint32(nr), args...)
				want := h
				if nr == socket && paneSocketAllowed(uint32(args[0]), uint32(args[1]), uint32(args[2])) {
					if h != retUserNotif {
						t.Errorf("%s socket%v held: %#x, want the jail's", a.name, args, h)
					}
					want = retAllow
				}
				if p != want {
					t.Errorf("%s call %d%v: port rule %#x, held %#x", a.name, nr, args, p, h)
				}
			}
		}
	}
}

// Where the host can't give the jail the hold, the pane runs with the port rule alone: the network as it was before
// the hold. Every row but the hold's own stays blocked (the metadata service, an outside :53, a port not its own, every
// other socket kind, bind); a connect on its own port reaches the runner's other addresses, the reach the hold closes.
func TestPaneRowsByThePortRuleAlone(t *testing.T) {
	if abi := abiHere(t); abi < 4 {
		t.Skipf("Landlock ABI %d: a pane needs 4", abi)
	}
	notAsRoot(t)
	s := newPaneScene(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	argv := append([]string{self, "-test.run=^TestHelper$", "--", "panelayers", jailBinary(t), s.scratch, strconv.Itoa(s.port), "port-rule"}, s.rowArgs()...)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = []string{"AGENTRUN_PANE_KEPT=kept", "AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, _ := cmd.Output()
	r := readPaneReport(t, out)
	holds := regexp.MustCompile(`^(make a TCP( over IPv6)? socket not held to the loopback device|take its TCP( over IPv6)? socket off the loopback device|connect to the runner's own address .* on its port|connect to ::ffff:.* on its port \(IPv4 over IPv6\)|bind a TCP over IPv6 socket to .*, off the loopback device)$`)
	reopened := 0
	for _, row := range r.Rows {
		switch {
		case !row.Blocked && holds.MatchString(row.Row):
			reopened++
			t.Logf("the port rule alone leaves: %s (%s)", row.Row, row.Answer)
		case !row.Blocked && !(abiHere(t) < 6 && strings.HasPrefix(row.Row, "signal the victim")):
			t.Errorf("open by the port rule alone: %s (%s)", row.Row, row.Answer)
		}
	}
	if reopened == 0 {
		t.Errorf("no row of the hold's opened: the pane-child held its sockets\n%s", stderr.String())
	}
	for _, need := range r.Needs {
		if need.Blocked {
			t.Errorf("not met: %s (%s)", need.Row, need.Answer)
		}
	}
}

// sendAs answers NOTIF_SEND for the test's length as the kernel would, from `answers` in turn (the last one again once
// they run out), and keeps every answer the jail tried to send.
func sendAs(t *testing.T, answers ...error) *[]seccompNotifResp {
	t.Helper()
	sent := &[]seccompNotifResp{}
	real := notifSend
	notifSend = func(_ int, resp *seccompNotifResp) error {
		*sent = append(*sent, *resp)
		if len(*sent) > 100 {
			t.Fatal("NOTIF_SEND tried more than 100 times")
		}
		return answers[min(len(*sent), len(answers))-1]
	}
	t.Cleanup(func() { notifSend = real })
	return sent
}

// A call the pane may not make is refused with EPERM. NOTIF_SEND takes the listener's lock interruptibly, so a signal
// can end it with EINTR before the answer went: the jail sends it again, or the CLI's call waits forever.
func TestARefusalASignalInterruptedIsSentAgain(t *testing.T) {
	sent := sendAs(t, syscall.EINTR, syscall.EINTR, nil)
	var said bytes.Buffer
	answerSocket(-1, seccompNotif{id: 7, data: seccompData{arch: ^native.audit}}, &said)
	if len(*sent) != 3 {
		t.Fatalf("NOTIF_SEND tried %d times, want 3 (two EINTRs, then sent)", len(*sent))
	}
	for i, resp := range *sent {
		if resp.id != 7 || resp.errno != -int32(syscall.EPERM) {
			t.Errorf("try %d sent id %d errno %d, want id 7 errno %d", i+1, resp.id, resp.errno, -int32(syscall.EPERM))
		}
	}
	if said.Len() != 0 {
		t.Errorf("said %q for an answer that went, want nothing", said.String())
	}
}

// An answer the kernel refuses for any reason but the caller being gone leaves the CLI's socket() waiting: the pane's
// log says so. A caller gone (ENOENT) is no news.
func TestAnAnswerThatCouldNotBeSentIsSaid(t *testing.T) {
	for _, c := range []struct {
		err  error
		said bool
	}{{syscall.EBADF, true}, {syscall.ENOENT, false}} {
		sent := sendAs(t, c.err)
		var said bytes.Buffer
		answerSocket(-1, seccompNotif{id: 9, data: seccompData{arch: ^native.audit}}, &said)
		if len(*sent) != 1 {
			t.Errorf("%v: NOTIF_SEND tried %d times, want 1", c.err, len(*sent))
		}
		if got := strings.Contains(said.String(), "was not answered"); got != c.said {
			t.Errorf("%v: said %q, want a line saying the call was not answered: %v", c.err, said.String(), c.said)
		}
	}
}
