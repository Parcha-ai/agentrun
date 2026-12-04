//go:build linux

package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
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

// hostCant is the runner's reading of the jail's refusals that say what the host can't give a pane (agentrun#4860's
// HOST_CANT, the network one): it runs such a pane without the jail, and logs why. The listener gate's refusal is one.
var hostCant = regexp.MustCompile(`^gate: a pane's network is held by Landlock's TCP rules\b`)

// A host that refuses the jail the listener (here, a filter above the jail that refuses seccomp(), as a container's
// profile can) is refused at the gate, before anything runs, in the network gate's words: a host that can't hold a
// pane's network, which the runner reads as none, never as a failed pane.
func TestAHostThatRefusesTheListenerIsRefusedAtTheGate(t *testing.T) {
	if abi := abiHere(t); abi < 4 {
		t.Skipf("Landlock ABI %d: netGate refuses first", abi)
	}
	notAsRoot(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	marker := t.TempDir() + "/ran"
	cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "noseccomp", jailBinary(t), caller, marker)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err = cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused {
		t.Fatalf("%v, %q; want %d", err, stderr.String(), exitRefused)
	}
	var refusal string
	for _, line := range strings.Split(stderr.String(), "\n") {
		if strings.HasPrefix(line, "agentrun-jail:") && strings.HasSuffix(line, "nothing ran") {
			refusal = strings.TrimSpace(strings.TrimPrefix(line, "agentrun-jail:"))
		}
	}
	if !hostCant.MatchString(refusal) || !strings.Contains(refusal, "seccomp listener") {
		t.Errorf("refusal %q; want the network gate's, naming the listener\n%s", refusal, stderr.String())
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("the program ran")
	}
}

// noSeccompHelper is TestHelper's `noseccomp JAIL CALLER MARKER`: on this thread, no_new_privs and a filter that refuses
// seccomp() (EPERM), then the jail's pane in its place, CALLER its caller, a program that writes MARKER.
func noSeccompHelper(args []string) int {
	runtime.LockOSThread()
	err := prctl(38, 1, 0, 0, 0) // PR_SET_NO_NEW_PRIVS
	if err == nil {
		err = installFilter([]insn{{Code: bpfLdAbs, K: offNr}, {Code: bpfJeq, Jf: 1, K: uint32(sysno("seccomp"))},
			{Code: bpfRet, K: retErrno | uint32(syscall.EPERM)}, {Code: bpfRet, K: retAllow}})
	}
	if err == nil {
		err = syscall.Exec(args[0], []string{args[0], "pane", "--parent", args[1], "--read", "/", "--write", args[2][:strings.LastIndex(args[2], "/")],
			"--", "/bin/sh", "-c", "echo > " + args[2]}, []string{})
	}
	fmt.Fprintf(os.Stderr, "noseccomp: %v\n", err)
	return 3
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
	go servePaneSockets(p[0], lockedWriter{&mu, &said}, died) // a pipe: RECV answers ENOTTY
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
	if got := firstEnd(exited, sigs, died); got != exitRefused {
		t.Errorf("listener failed: %d; want %d", got, exitRefused)
	}
	sigs <- syscall.SIGINT
	sigs <- syscall.SIGTERM
	if got := firstEnd(exited, sigs, nil); got != 128+int(syscall.SIGTERM) {
		t.Errorf("^C then SIGTERM: %d", got)
	}
	exited <- syscall.WaitStatus(3 << 8)
	if got := firstEnd(exited, sigs, nil); got != 3 {
		t.Errorf("the CLI's exit 3: %d", got)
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
			servePaneSockets(<-listeners, os.Stderr, make(chan struct{}))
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
