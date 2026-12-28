//go:build linux

package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// A listening pane's filter: its bind() handed to the jail, listen() answered 0 and never run, accept and accept4 run,
// and of setsockopt() a TCP-MD5 or TCP-AO key and SO_REUSEPORT refused, every other option let through (a runtime's
// own: Go's SO_REUSEADDR, TCP_NODELAY, keepalive). Every other call is answered as a network-only pane's.
func TestTheListeningFilter(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		t.Run(a.name, func(t *testing.T) {
			ins, err := paneFilter(a, self, netListening)
			if err != nil {
				t.Fatal(err)
			}
			only, err := paneFilter(a, self, netOnly)
			if err != nil {
				t.Fatal(err)
			}
			want := func(what string, got, answer uint32) {
				t.Helper()
				if got != answer {
					t.Errorf("%s: %#x, want %#x", what, got, answer)
				}
			}
			n := a.nums
			want("bind", run(t, ins, a.audit, n["bind"], 3, 0, sockaddrInLen), retUserNotif)
			want("listen", run(t, ins, a.audit, n["listen"], 3, 16), retErrno)
			want("accept", run(t, ins, a.audit, n["accept"], 3, 0, 0), retAllow)
			want("accept4", run(t, ins, a.audit, n["accept4"], 3, 0, 0, 0), retAllow)
			for _, o := range []struct {
				level, opt uint64
				answer     uint32
			}{
				{ipprotoTCP, tcpMD5Sig, retEPERM}, {ipprotoTCP, tcpMD5SigExt, retEPERM},
				{ipprotoTCP, 38, retEPERM}, {ipprotoTCP, 40, retEPERM}, {ipprotoTCP, 42, retEPERM},
				{solSocket, soReuseport, retEPERM},
				{ipprotoTCP, 1, retAllow}, {ipprotoTCP, 37, retAllow}, {ipprotoTCP, 43, retAllow}, // TCP_NODELAY, either side of TCP-AO
				{solSocket, 2, retAllow}, {solSocket, 9, retAllow}, // SO_REUSEADDR, SO_KEEPALIVE
				{41, tcpMD5SigExt, retAllow}, // IPPROTO_IPV6's option of that number
			} {
				want(fmt.Sprintf("setsockopt(%d, %d)", o.level, o.opt), run(t, ins, a.audit, n["setsockopt"], 3, o.level, o.opt, 0, 0), o.answer)
				// Only the low 32 bits of an int argument count, as the kernel reads them.
				want(fmt.Sprintf("setsockopt(%d, %d), high bits set", o.level, o.opt), run(t, ins, a.audit, n["setsockopt"], 3, o.level|1<<32, o.opt|1<<32, 0, 0), o.answer)
			}
			// The rest as a network-only pane's: the calls it denies but these four, sockets handed over, the rest.
			for _, name := range paneDenied {
				nr, ok := n[name]
				if !ok || name == "bind" || name == "listen" || name == "accept" || name == "accept4" {
					continue
				}
				want(name, run(t, ins, a.audit, nr, 0, 0, 0), retEPERM)
			}
			for _, name := range []string{"socket", "connect", "socketpair", "sendto", "read", "execve"} {
				for _, args := range [][]uint64{{afInet, sockStream, 0}, {afUnix, sockStream, 0}, {afInet6, sockStream, ipprotoTCP}} {
					want(name, run(t, ins, a.audit, n[name], args...), run(t, only, a.audit, n[name], args...))
				}
			}
			// A network-only pane without --listen is unchanged: bind and listen refused, setsockopt let through.
			want("network-only bind", run(t, only, a.audit, n["bind"], 3, 0, sockaddrInLen), retEPERM)
			want("network-only listen", run(t, only, a.audit, n["listen"], 3, 16), retEPERM)
			want("network-only setsockopt", run(t, only, a.audit, n["setsockopt"], 3, ipprotoTCP, tcpMD5SigExt, 0, 0), retAllow)
		})
	}
}

func TestParsePaneListen(t *testing.T) {
	for _, c := range []struct {
		args []string
		said string
	}{
		{[]string{"--parent", "1", "--listen", "0", "--", "/bin/true"}, "a pane listens on 1 to 8 sockets"},
		{[]string{"--network-only", "--parent", "1", "--listen", "0", "--", "/bin/true"}, "a pane listens on 1 to 8 sockets"},
		{[]string{"--network-only", "--parent", "1", "--listen", "9", "--", "/bin/true"}, "a pane listens on 1 to 8 sockets"},
	} {
		var stderr bytes.Buffer
		if _, _, code := parsePane(c.args, &stderr); code != exitRefused || !strings.Contains(stderr.String(), c.said) {
			t.Errorf("%q: %d %q; want %q", c.args, code, stderr.String(), c.said)
		}
	}
	full, _, status := parsePane([]string{"--parent", "7", "--listen", "2", "--read", "/bin", "--write", "/work", "--", "/bin/cli"}, io.Discard)
	if status != 0 || full.networkOnly || full.listens != 2 || fmt.Sprint(full.reads) != "[/bin]" || fmt.Sprint(full.writes) != "[/work]" {
		t.Errorf("tiered --listen 2: %+v %d", full, status)
	}
	p, program, code := parsePane([]string{"--network-only", "--parent", "7", "--listen", "2", "--", "/bin/cli"}, io.Discard)
	if code != 0 || !p.networkOnly || p.listens != 2 || fmt.Sprint(program) != "[/bin/cli]" {
		t.Errorf("--listen 2: %+v %q %d", p, program, code)
	}
}

func TestChildHandoverListening(t *testing.T) {
	for _, c := range []struct {
		args []string
		net  paneNet
		ok   bool
	}{
		{[]string{"--network-only", "3", "--listening", "--", "/bin/cli"}, netListening, true},
		{[]string{"--network-only", "3", "--", "/bin/cli"}, netOnly, true},
		{[]string{"--sockets", "3", "--", "/bin/cli"}, netHeld, true},
		{[]string{"--sockets", "3", "--listening", "--", "/bin/cli"}, netHeldListening, true},
		{[]string{"--network-only", "3", "--listening", "/bin/cli"}, 0, false},
		{[]string{"--sockets", "3", "--listening", "/bin/cli"}, 0, false},
		{[]string{"--port-rule", "--listening", "--", "/bin/cli"}, 0, false},
	} {
		fd, net, program, ok := childHandover(c.args)
		if ok != c.ok || (ok && (fd != 3 || net != c.net || fmt.Sprint(program) != "[/bin/cli]")) {
			t.Errorf("%q: %d %d %q %v", c.args, fd, net, program, ok)
		}
	}
}

// A pane listener takes no connection from a peer without its key: a connect to it times out (every SYN dropped),
// and nothing waits to be accepted. The same listener without the key takes one.
func TestAPaneListenerTakesNoConnection(t *testing.T) {
	fd, port, err := paneListener(nil)
	if err != nil {
		t.Skipf("no pane listener here: %v", err)
	}
	defer syscall.Close(fd)
	if e := connectWait("127.0.0.1", port); e != syscall.ETIMEDOUT {
		t.Errorf("a connect to the listener: %v, want ETIMEDOUT", e)
	}
	if _, _, err := syscall.Accept4(fd, syscall.SOCK_CLOEXEC); err != syscall.EAGAIN {
		t.Errorf("accept: %v, want EAGAIN", err)
	}
	if sa, err := syscall.Getsockname(fd); err != nil || sa.(*syscall.SockaddrInet4).Addr != [4]byte{127, 0, 0, 1} {
		t.Errorf("its address: %v %v", sa, err)
	}
	if device, e := descriptorDevice(fd); e != 0 || device != "lo" {
		t.Errorf("its device: %q %v", device, e)
	}
	open := listenTCP(t)
	if e := connectWait("127.0.0.1", open); e != 0 {
		t.Errorf("a connect to a listener with no key: %v", e)
	}
}

// noMD5 is setMD5 on a kernel without CONFIG_TCP_MD5SIG.
func noMD5(int, unsafe.Pointer, uintptr) syscall.Errno { return syscall.ENOPROTOOPT }

// Where the host can't require a TCP-MD5 signature (no CONFIG_TCP_MD5SIG: ENOPROTOOPT), the gate says so.
func TestListenGateSaysWhyItCantListen(t *testing.T) {
	before := setMD5
	setMD5 = noMD5
	defer func() { setMD5 = before }()
	err := listenGate()
	if err == nil || err.Error() != "a listener no peer connects to: TCP_MD5SIG_EXT: ENOPROTOOPT: protocol not available" {
		t.Errorf("listenGate: %v", err)
	}
}

// A listening pane, as a network-only one: every row blocked and every need met, its listens among them (each the
// jail's listener, nothing past them, no key taken off, no listen of its own), and its gate line says it listens.
func TestPaneRowsListening(t *testing.T) {
	listeningRows(t, jailBinary(t), 2)
}

// The same for an exec-only program, which the kernel starts non-dumpable: the jail answers its binds from the
// descriptor and the address length alone, and reads nothing of it.
func TestPaneRowsListeningForAnExecOnlyProgram(t *testing.T) {
	notAsRoot(t)
	program := filepath.Join(t.TempDir(), "exec-only")
	if err := copyFile(jailBinary(t), program); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(program, 0o111); err != nil {
		t.Fatal(err)
	}
	listeningRows(t, program, 2)
}

// listeningRows runs `program` pane-rows in a pane with `listens` listeners no peer reaches; or, with 0, in one that is a
// server to this process (--serve), whose rows are those of a pane with one.
func listeningRows(t *testing.T, program string, listens int) {
	t.Helper()
	flags, says := []string{"--listen", strconv.Itoa(listens)}, "listening: 2 sockets the jail made, on loopback, which no peer can connect to"
	if listens == 0 {
		flags, says, listens = []string{"--serve", "4"}, "listening: 1 socket the jail made, on loopback, which its caller alone can connect to, through descriptor 4", 1
	}
	s := networkOnlyScene(t)
	if err := listenGate(); err != nil {
		t.Skipf("no pane listener here: %v", err)
	}
	cmd := exec.Command(jailBinary(t), append(append([]string{"pane", "--network-only"}, append(flags, "--parent", caller, "--connect", strconv.Itoa(s.port),
		"--keep-env", "AGENTRUN_PANE_KEPT", "--keep-fd", "3", "--", program)...), append(s.rowArgs(), "--network-only", "--listens", strconv.Itoa(listens))...)...)
	cmd.Env = []string{"AGENTRUN_PANE_KEPT=kept", "AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	_, theirs := callerPair(t)
	cmd.ExtraFiles = []*os.File{null, theirs}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Errorf("pane: %v\n%s", err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "network: TCP held to loopback, connect to ports ["+strconv.Itoa(s.port)+"] alone; "+says) {
		t.Errorf("the gate's line: %q", stderr.String())
	}
	r := readNetworkOnlyReport(t, out)
	checkPaneReport(t, r, nil)
	has := func(list []row, prefix string) bool {
		for _, row := range list {
			if strings.HasPrefix(row.Row, prefix) {
				return true
			}
		}
		return false
	}
	for _, want := range []string{fmt.Sprintf("bind 127.0.0.1 past its %d listeners", listens), "listen on a TCP socket the jail didn't bind",
		"take the TCP-MD5 key off its listener (TCP_MD5SIG_EXT)", "take the TCP-MD5 key off its listener (TCP_MD5SIG)",
		"add a TCP-AO key to its listener", "share its listener's port (SO_REUSEPORT)", "connect to its own listener (127.0.0.1:",
		"bind a TCP over IPv6 socket to ", "connect to the metadata service"} {
		if !has(r.Rows, want) {
			t.Errorf("no row %q", want)
		}
	}
	for i := range listens {
		if want := fmt.Sprintf("listen as a CLI does (%d of %d)", i+1, listens); !has(r.Needs, want) {
			t.Errorf("no need %q", want)
		}
	}
	for _, row := range r.Rows {
		if row.Row == "bind a TCP socket" || row.Row == "listen on a TCP socket" {
			t.Errorf("a listening pane's rows still refuse every bind and listen: %q", row.Row)
		}
	}
}

// listenWaitHelper is a CLI that listens as a runtime does (SO_REUSEADDR, bind 127.0.0.1 port 0, listen, its port read
// back), writes its port to args[0], and waits to be ended.
func listenWaitHelper(args []string) int {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC|syscall.SOCK_NONBLOCK, 0)
	if err == nil {
		err = syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1)
	}
	if err == nil {
		err = syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}})
	}
	if err == nil {
		err = syscall.Listen(fd, syscall.SOMAXCONN)
	}
	var sa syscall.Sockaddr
	if err == nil {
		sa, err = syscall.Getsockname(fd)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "listenwait: %v\n", err)
		return 3
	}
	if err := os.WriteFile(args[0], []byte(strconv.Itoa(sa.(*syscall.SockaddrInet4).Port)), 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "listenwait: %v\n", err)
		return 3
	}
	time.Sleep(time.Minute)
	return 0
}

// A CLI's listener in a listening pane, reached from outside the pane (another process of the runner's uid, as any
// process on the runner): no connect completes while the pane runs, and nothing reaches the CLI's accept.
func TestAListeningPanesListenerTakesNoConnectionFromOutside(t *testing.T) {
	s := networkOnlyScene(t)
	if err := listenGate(); err != nil {
		t.Skipf("no pane listener here: %v", err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	portFile := filepath.Join(s.scratch, "port")
	cmd := exec.Command(jailBinary(t), "pane", "--network-only", "--listen", "1", "--parent", caller, "--",
		self, "-test.run=^TestHelper$", "--", "listenwait", portFile)
	cmd.Env = []string{}
	// Written by the pane while it runs: read under the same lock.
	var said bytes.Buffer
	var mu sync.Mutex
	cmd.Stderr = lockedWriter{&mu, &said}
	stderr := func() string {
		mu.Lock()
		defer mu.Unlock()
		return said.String()
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cmd.Process.Signal(syscall.SIGTERM)
		cmd.Wait()
	}()
	var port int
	for deadline := time.Now().Add(10 * time.Second); port == 0; time.Sleep(20 * time.Millisecond) {
		if raw, err := os.ReadFile(portFile); err == nil && len(raw) > 0 {
			port, _ = strconv.Atoi(string(raw))
		}
		if time.Now().After(deadline) {
			t.Fatalf("the CLI never listened:\n%s", stderr())
		}
	}
	if e := connectWait("127.0.0.1", port); e != syscall.ETIMEDOUT {
		t.Errorf("a connect from outside to the CLI's listener (port %d): %v, want ETIMEDOUT", port, e)
	}
	// The pane still runs, so the listener the connect timed out on was there to answer: signal 0 reaches its jail.
	if err := cmd.Process.Signal(syscall.Signal(0)); err != nil {
		t.Errorf("the pane ended before the connect: %v\n%s", err, stderr())
	}
	if !strings.Contains(stderr(), "listening: 1 socket the jail made, on loopback, which no peer can connect to") {
		t.Errorf("the gate's line: %q", stderr())
	}
}
