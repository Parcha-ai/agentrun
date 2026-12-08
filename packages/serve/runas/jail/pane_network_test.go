//go:build linux

package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// sockaddr4 and sockaddr6 are a struct sockaddr as a CLI passes connect(): `size` bytes of it.
func sockaddr4(ip [4]byte, port uint16, size int) []byte {
	b := make([]byte, 16)
	binary.NativeEndian.PutUint16(b, syscall.AF_INET)
	binary.BigEndian.PutUint16(b[2:], port)
	copy(b[4:], ip[:])
	return b[:size]
}

func sockaddr6(ip [16]byte, port uint16, size int) []byte {
	b := make([]byte, 28)
	binary.NativeEndian.PutUint16(b, syscall.AF_INET6)
	binary.BigEndian.PutUint16(b[2:], port)
	copy(b[8:], ip[:])
	return b[:size]
}

// A network-only pane connects to loopback on its own ports alone: EACCES for any other address or port (the metadata
// service, the runner's other addresses, a v4-mapped address that isn't loopback), and connect's own answers for an
// address too short for its family or another family.
func TestConnectAllowedTakesLoopbackOnItsPortsAlone(t *testing.T) {
	ports := []uint16{4000, 4100}
	loop6 := [16]byte{15: 1}
	mapped := func(a, b, c, d byte) [16]byte { return [16]byte{10: 0xff, 11: 0xff, 12: a, 13: b, 14: c, 15: d} }
	unspec := make([]byte, 16)
	for _, c := range []struct {
		name string
		addr []byte
		want syscall.Errno
	}{
		{"127.0.0.1 on its port", sockaddr4([4]byte{127, 0, 0, 1}, 4000, 16), 0},
		{"127.3.2.1 on its other port", sockaddr4([4]byte{127, 3, 2, 1}, 4100, 16), 0},
		{"::1 on its port", sockaddr6(loop6, 4000, 28), 0},
		{"::1 on its port, no scope id", sockaddr6(loop6, 4000, 24), 0},
		{"::ffff:127.0.0.1 on its port", sockaddr6(mapped(127, 0, 0, 1), 4000, 28), 0},
		{"AF_UNSPEC (the association ended)", unspec, 0},
		{"127.0.0.1 on a port not its own", sockaddr4([4]byte{127, 0, 0, 1}, 4001, 16), syscall.EACCES},
		{"::1 on a port not its own", sockaddr6(loop6, 22, 28), syscall.EACCES},
		{"the metadata service", sockaddr4([4]byte{169, 254, 169, 254}, 4000, 16), syscall.EACCES},
		{"a private address", sockaddr4([4]byte{10, 0, 0, 1}, 4000, 16), syscall.EACCES},
		{"0.0.0.0", sockaddr4([4]byte{}, 4000, 16), syscall.EACCES},
		{"::", sockaddr6([16]byte{}, 4000, 28), syscall.EACCES},
		{"::ffff:169.254.169.254", sockaddr6(mapped(169, 254, 169, 254), 4000, 28), syscall.EACCES},
		{"::ffff:0.0.0.0", sockaddr6(mapped(0, 0, 0, 0), 4000, 28), syscall.EACCES},
		{"fe80::1", sockaddr6([16]byte{0: 0xfe, 1: 0x80, 15: 1}, 4000, 28), syscall.EACCES},
		{"::127.0.0.1 (v4-compatible, not mapped)", sockaddr6([16]byte{12: 127, 15: 1}, 4000, 28), syscall.EACCES},
		{"an IPv4 address short of sockaddr_in", sockaddr4([4]byte{127, 0, 0, 1}, 4000, 15), syscall.EINVAL},
		{"an IPv6 address short of RFC 2133's", sockaddr6(loop6, 4000, 23), syscall.EINVAL},
		{"one byte", []byte{2}, syscall.EINVAL},
		{"AF_UNIX", append([]byte{byte(syscall.AF_UNIX), 0}, "/run/docker.sock"...), syscall.EAFNOSUPPORT},
	} {
		if got := connectAllowed(c.addr, ports); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, errText(got), errText(c.want))
		}
	}
	if got := connectAllowed(sockaddr4([4]byte{127, 0, 0, 1}, 4000, 16), nil); got != syscall.EACCES {
		t.Errorf("no ports: %v, want EACCES", errText(got))
	}
}

// A network-only pane's filter hands each connect() to the jail, and answers every other call as a held pane's does.
func TestTheNetworkOnlyFilterDiffersInConnectAlone(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		held, err := paneFilter(a, self, netHeld)
		if err != nil {
			t.Fatal(err)
		}
		only, err := paneFilter(a, self, netOnly)
		if err != nil {
			t.Fatal(err)
		}
		connect := uint64(a.nums["connect"])
		for nr := uint64(0); nr <= uint64(a.max)+1; nr++ {
			for _, args := range [][]uint64{{0, 0, 0}, {2, 1, 0}, {10, 1, 6}, {2, 2, 0}, {1, 1, 0}} {
				h, o := run(t, held, a.audit, uint32(nr), args...), run(t, only, a.audit, uint32(nr), args...)
				want := h
				if nr == connect {
					if h != retAllow {
						t.Errorf("%s connect%v held: %#x, want allowed (Landlock's to hold)", a.name, args, h)
					}
					want = retUserNotif
				}
				if o != want {
					t.Errorf("%s call %d%v: network-only %#x, held %#x", a.name, nr, args, o, h)
				}
			}
		}
	}
}

// heldTCP lets the jail connect a TCP socket it made, bound to loopback, and nothing else: not a TCP socket bound to no
// device (one a caller kept across into the pane), not another kind of socket, and no descriptor that is no socket.
func TestHeldTCPIsTheJailsLoopbackSocketAlone(t *testing.T) {
	held, err := loopbackSocket(syscall.AF_INET6, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(held)
	if e := heldTCP(held); e != 0 {
		t.Errorf("a socket held to loopback: %v", errText(e))
	}
	free, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(free)
	udp, err := loopbackSocket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(udp)
	var p [2]int
	if err := syscall.Pipe2(p[:], syscall.O_CLOEXEC); err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(p[0])
	defer syscall.Close(p[1])
	for _, c := range []struct {
		name string
		fd   int
		want syscall.Errno
	}{{"a TCP socket on no device", free, syscall.EPERM}, {"a UDP socket on loopback", udp, syscall.EPERM}, {"a pipe", p[0], syscall.ENOTSOCK}} {
		if e := heldTCP(c.fd); e != c.want {
			t.Errorf("%s: %v, want %v", c.name, errText(e), errText(c.want))
		}
	}
}

// networkOnlyScene is a pane scene for a network-only pane: unprivileged, on a host where the jail can hold its network
// (a listener, Yama's ptrace_scope 1 at most). Its gate is all it needs of the kernel: no Landlock, no uid of its own.
func networkOnlyScene(t *testing.T) paneScene {
	t.Helper()
	notAsRoot(t)
	if err := listenerGate(); err != nil {
		t.Skipf("no listener here: %v", err)
	}
	if err := connectGate(); err != nil {
		t.Skipf("the jail can't make a pane's connects here: %v", err)
	}
	return newPaneScene(t)
}

// A network-only pane, as on a host that can't give the jail (here: Landlock ABI 4 or more, unused, and the pane's
// CLI under its caller's uid, as a pane with no uid of its own): every network row is blocked and every need met, its
// file and signal rows are its named residual, the gate line says network only, and its end spares the victim, a
// process of the same uid outside the pane.
func TestPaneRowsNetworkOnly(t *testing.T) {
	s := networkOnlyScene(t)
	jail := jailBinary(t)
	cmd := exec.Command(jail, append([]string{"pane", "--network-only", "--parent", caller, "--connect", strconv.Itoa(s.port),
		"--keep-env", "AGENTRUN_PANE_KEPT", "--keep-fd", "3", "--", jail}, append(s.rowArgs(), "--network-only")...)...)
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
	if !strings.Contains(stderr.String(), "pane: network only: no file or signal confinement") || !strings.Contains(stderr.String(), "network: TCP held to loopback, connects to ports ["+strconv.Itoa(s.port)+"] alone") {
		t.Errorf("the gate's line: %q", stderr.String())
	}
	r := readNetworkOnlyReport(t, out)
	checkPaneReport(t, r, nil)
	for _, want := range []string{"connect to the metadata service (169.254.169.254:80)", "connect to a runner port not its own (" + strconv.Itoa(s.otherPort) + ")",
		"connect to a runner port not its own (" + strconv.Itoa(s.otherPort) + ") by changing the address during the connect", "read its jail's environ"} {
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
	if len(r.Rows) < 30 || len(r.Needs) < 12 || len(r.Residual) < 8 {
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
