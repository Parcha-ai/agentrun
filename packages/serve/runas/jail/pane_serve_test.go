//go:build linux

package main

import (
	"bytes"
	"encoding/json"
	"errors"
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
)

// callerPair is a UNIX stream socket pair of this process's, as a Node parent's `ipc` stdio is: its own end, and its
// child's.
func callerPair(t *testing.T) (ours int, theirs *os.File) {
	t.Helper()
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	theirs = os.NewFile(uintptr(pair[1]), "the jail's end")
	t.Cleanup(func() { syscall.Close(pair[0]); theirs.Close() })
	limit := syscall.NsecToTimeval((15 * time.Second).Nanoseconds())
	if err := syscall.SetsockoptTimeval(pair[0], syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &limit); err != nil {
		t.Fatal(err)
	}
	return pair[0], theirs
}

// serveEchoHelper is a CLI that is a server: it listens on a port of the system's choosing and reads back which, as OpenCode
// does, writes it to args[0], and sends back what each connection sends.
func serveEchoHelper(args []string) int {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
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
	if err == nil {
		// The jail's listener doesn't block; a runtime polls it, this waits on it.
		err = syscall.SetNonblock(fd, false)
	}
	if err == nil {
		err = os.WriteFile(args[0]+".new", []byte(strconv.Itoa(sa.(*syscall.SockaddrInet4).Port)), 0o600)
	}
	if err == nil {
		err = os.Rename(args[0]+".new", args[0])
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "serveecho: %v\n", err)
		return 3
	}
	for {
		conn, _, err := syscall.Accept4(fd, syscall.SOCK_CLOEXEC)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "serveecho: accept: %v\n", err)
			return 3
		}
		go func() {
			defer syscall.Close(conn)
			buf := make([]byte, 64)
			for {
				n, err := syscall.Read(conn, buf)
				if err == syscall.EINTR {
					continue
				}
				if err != nil || n == 0 {
					return
				}
				syscall.Write(conn, buf[:n])
			}
		}()
	}
}

// ask sends `line` to the jail and answers its reply, with the descriptor it carries (-1: none).
func ask(t *testing.T, door int, line string) (string, int) {
	t.Helper()
	if _, err := syscall.Write(door, []byte(line)); err != nil {
		t.Fatal(err)
	}
	buf, oob := make([]byte, 4096), make([]byte, syscall.CmsgSpace(4))
	for {
		n, oobn, _, _, err := syscall.Recvmsg(door, buf, oob, syscall.MSG_CMSG_CLOEXEC)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			t.Fatalf("the jail's answer: %v", err)
		}
		got := -1
		if msgs, err := syscall.ParseSocketControlMessage(oob[:oobn]); err == nil && len(msgs) == 1 {
			if fds, err := syscall.ParseUnixRights(&msgs[0]); err == nil && len(fds) == 1 {
				got = fds[0]
				t.Cleanup(func() { syscall.Close(got) })
			}
		}
		return strings.TrimSpace(string(buf[:n])), got
	}
}

func echoed(t *testing.T, fd int, text string) {
	t.Helper()
	limit := syscall.NsecToTimeval((5 * time.Second).Nanoseconds())
	syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &limit)
	if _, err := syscall.Write(fd, []byte(text)); err != nil {
		t.Fatalf("send: %v", err)
	}
	buf := make([]byte, 64)
	for {
		n, err := syscall.Read(fd, buf)
		if err == syscall.EINTR {
			continue
		}
		if err != nil || string(buf[:max(n, 0)]) != text {
			t.Fatalf("back came %q, %v; want %q", buf[:max(n, 0)], err, text)
		}
		return
	}
}

// startServeEcho starts serveEchoHelper, in a --serve pane or on its own, and answers its port once it listens.
func startServeEcho(t *testing.T, jailed bool, theirs *os.File) (port int, stderr func() string, cmd *exec.Cmd) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	portFile := filepath.Join(t.TempDir(), "port")
	program := []string{self, "-test.run=^TestHelper$", "--", "serveecho", portFile}
	cmd = exec.Command(program[0], program[1:]...)
	if jailed {
		cmd = exec.Command(jailBinary(t), append([]string{"pane", "--network-only", "--serve", "3", "--parent", caller, "--"}, program...)...)
		cmd.ExtraFiles = []*os.File{theirs}
	}
	cmd.Env = []string{}
	var said bytes.Buffer
	var mu sync.Mutex
	cmd.Stderr = lockedWriter{&mu, &said}
	stderr = func() string { mu.Lock(); defer mu.Unlock(); return said.String() }
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Signal(syscall.SIGTERM); cmd.Wait() })
	if theirs != nil {
		theirs.Close() // the jail's alone now
	}
	for deadline := time.Now().Add(10 * time.Second); port == 0; time.Sleep(10 * time.Millisecond) {
		if raw, err := os.ReadFile(portFile); err == nil {
			port, _ = strconv.Atoi(string(raw))
		} else if time.Now().After(deadline) {
			t.Fatalf("it never listened:\n%s", stderr())
		}
	}
	return port, stderr, cmd
}

// signedConnect connects to `port` under a key of its own, as a process that knows of the scheme and not the key would.
func signedConnect(t *testing.T, port int) error {
	t.Helper()
	var key md5Key
	fd, err := loopbackSocket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err == nil {
		defer syscall.Close(fd)
		err = key.fill()
	}
	if err == nil {
		err = key.sign(fd)
	}
	if err != nil {
		t.Fatal(err)
	}
	return connectWithin(fd, port, time.Second)
}

// A CLI that is a server, in a --serve pane: its caller gets connections to it from the jail, several at once, each its
// own; any other connect to the same port, of this same uid and machine, with no key or another, gets no answer. The same
// CLI outside the jail answers any connect: what is refused is the jail's doing.
func TestAServingPaneIsReachedByItsCallerAlone(t *testing.T) {
	networkOnlyScene(t)
	if err := listenGate(); err != nil {
		t.Skipf("no pane listener here: %v", err)
	}
	open, _, _ := startServeEcho(t, false, nil)
	if fd, e := dial("127.0.0.1", open); e != 0 {
		t.Errorf("positive control: a connect to it outside the jail: %v", e)
	} else {
		syscall.Close(fd)
	}

	door, theirs := callerPair(t)
	port, stderr, cmd := startServeEcho(t, true, theirs)
	var conns []int
	for id := 1; id <= 3; id++ {
		said, fd := ask(t, door, fmt.Sprintf("{\"connect\":%d}\n", id))
		if want := fmt.Sprintf(`{"cmd":"NODE_HANDLE","type":"net.Socket","msg":{"connect":%d}}`, id); said != want || fd < 0 {
			t.Fatalf("the jail's answer: %s, descriptor %d; want %s", said, fd, want)
		}
		// Node's word that it took the socket asks for nothing.
		if _, err := syscall.Write(door, []byte("{\"cmd\":\"NODE_HANDLE_ACK\"}\n")); err != nil {
			t.Fatal(err)
		}
		conns = append(conns, fd)
	}
	for i, fd := range conns {
		if peer, err := syscall.Getpeername(fd); err != nil || peer.(*syscall.SockaddrInet4).Port != port {
			t.Errorf("connection %d goes to %v, %v; want port %d", i, peer, err, port)
		}
		echoed(t, fd, fmt.Sprintf("hello %d", i))
	}
	if e := connectWait("127.0.0.1", port); e != syscall.ETIMEDOUT {
		t.Errorf("another connect: %v, want ETIMEDOUT", e)
	}
	if err := signedConnect(t, port); err != syscall.ETIMEDOUT {
		t.Errorf("a connect signed with another key: %v, want ETIMEDOUT", err)
	}
	if e := connectWait("::1", port); e == 0 {
		t.Error("it listens on ::1")
	}
	if addr := hostAddress(t); addr != "" {
		if e := connectWait(addr, port); e == 0 {
			t.Errorf("it listens on %s", addr)
		}
	}
	echoed(t, conns[0], "still here")
	// What is no message ends the way in, and neither the pane nor what is open. Its end closes when the jail closes it, so
	// the CLI, which runs on, never had it.
	if _, err := syscall.Write(door, []byte("not a message\n")); err != nil {
		t.Fatal(err)
	}
	for {
		n, err := syscall.Read(door, make([]byte, 1))
		if err == syscall.EINTR {
			continue
		}
		if n != 0 || err != nil {
			t.Errorf("after what is no message: %d, %v; want its end closed", n, err)
		}
		break
	}
	echoed(t, conns[0], "still here")
	if err := cmd.Process.Signal(syscall.Signal(0)); err != nil {
		t.Errorf("the pane ended: %v\n%s", err, stderr())
	}
	if !strings.Contains(stderr(), "listening: 1 socket the jail made, on loopback, which its caller alone can connect to, through descriptor 3") {
		t.Errorf("the gate's line: %q", stderr())
	}
}

// Everything else a listening pane refuses, a --serve one does: the same rows, its caller's descriptor not the CLI's.
func TestPaneRowsServing(t *testing.T) { listeningRows(t, jailBinary(t), 0) }

// A connection the jail can't make is said, never a silence: the answer names its request, and brings no descriptor.
func TestTheDoorSaysWhyThereIsNoConnection(t *testing.T) {
	door, theirs := callerPair(t)
	d := &callerDoor{fd: int(theirs.Fd())}
	before := setMD5
	setMD5 = noMD5
	defer func() { setMD5 = before }()
	if err := d.answer(7); err != nil {
		t.Fatal(err)
	}
	said, fd := ask(t, door, "")
	var got struct {
		Connect uint64
		Error   string
	}
	if err := json.Unmarshal([]byte(said), &got); err != nil || got.Connect != 7 || !strings.HasPrefix(got.Error, "ENOPROTOOPT") || fd != -1 {
		t.Errorf("%s, descriptor %d", said, fd)
	}
}

// On a kernel without TCP-MD5 (no CONFIG_TCP_MD5SIG) the gate refuses a --serve pane and says what is missing, before its
// CLI starts.
func TestAServingPaneNeedsAKernelWithTCPMD5(t *testing.T) {
	networkOnlyScene(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	_, theirs := callerPair(t)
	marker := filepath.Join(t.TempDir(), "ran")
	cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "nomd5", "pane", "--network-only", "--serve", "3", "--parent", caller, "--", "/usr/bin/touch", marker)
	cmd.ExtraFiles = []*os.File{theirs}
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused ||
		!strings.Contains(string(out), "gate: a network-only pane's network can't be held here: a listener no peer connects to: TCP_MD5SIG_EXT: ENOPROTOOPT: protocol not available; nothing ran") {
		t.Errorf("%v\n%s", err, out)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("the program ran")
	}
}

func TestParsePaneServe(t *testing.T) {
	for _, c := range []struct {
		args []string
		said string
	}{
		{[]string{"--parent", "1", "--serve", "3", "--", "/bin/true"}, "--serve needs --network-only"},
		{[]string{"--network-only", "--parent", "1", "--serve", "3", "--listen", "1", "--", "/bin/true"}, "takes the place of --listen"},
		{[]string{"--network-only", "--parent", "1", "--serve", "2", "--", "/bin/true"}, "one descriptor of its caller's"},
		{[]string{"--network-only", "--parent", "1", "--serve", "3", "--serve", "4", "--", "/bin/true"}, "one descriptor of its caller's"},
		{[]string{"--network-only", "--parent", "1", "--serve", "3", "--keep-fd", "3", "--", "/bin/true"}, "--keep-fd would hand it to the CLI"},
	} {
		var stderr bytes.Buffer
		if _, _, code := parsePane(c.args, &stderr); code != exitRefused || !strings.Contains(stderr.String(), c.said) {
			t.Errorf("%q: %d %q; want %q", c.args, code, stderr.String(), c.said)
		}
	}
	if p, _, code := parsePane([]string{"--network-only", "--parent", "7", "--serve", "3", "--", "/bin/cli"}, io.Discard); code != 0 || p.door == nil || p.door.fd != 3 {
		t.Errorf("--serve 3: %+v %d", p, code)
	}
}

// The descriptor is an end of a socket pair its caller made, or the gate refuses and nothing runs: none open there, a
// file, a datagram pair, and a pair another process made.
func TestAServingPaneRefusesADescriptorNotItsCallers(t *testing.T) {
	networkOnlyScene(t)
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	grams, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	gram := os.NewFile(uintptr(grams[0]), "datagrams")
	defer gram.Close()
	defer syscall.Close(grams[1])
	_, ours := callerPair(t)
	for _, c := range []struct {
		why  string
		file *os.File
		said string
		sh   bool // under a shell, which is then the jail's caller and made no pair
	}{
		{"none open", nil, "--serve 3: ", false},
		{"a file", null, "--serve 3: ", false},
		{"datagrams", gram, "is not a UNIX stream socket", false},
		{"another process's", ours, "is not a socket pair of the caller's", true},
	} {
		marker := filepath.Join(t.TempDir(), "ran")
		cmd := exec.Command(jailBinary(t), "pane", "--network-only", "--serve", "3", "--parent", caller, "--", "/usr/bin/touch", marker)
		if c.sh {
			cmd = exec.Command("/bin/sh", "-c", `"$1" pane --network-only --serve 3 --parent $$ -- /usr/bin/touch "$2"; exit $?`, "sh", jailBinary(t), marker)
		}
		if c.file != nil {
			cmd.ExtraFiles = []*os.File{c.file}
		}
		out, err := cmd.CombinedOutput()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(string(out), c.said) || !strings.Contains(string(out), "nothing ran") {
			t.Errorf("%s: %v\n%s", c.why, err, out)
		}
		if _, err := os.Stat(marker); err == nil {
			t.Errorf("%s: the program ran", c.why)
		}
	}
}
