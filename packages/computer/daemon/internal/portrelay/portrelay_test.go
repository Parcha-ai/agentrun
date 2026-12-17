package portrelay_test

import (
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/portrelay"
)

// patience bounds every wait in these tests. The host may be loaded: it is never a claim about speed.
const patience = 30 * time.Second

// dir is a fresh directory for a socket and a lock: not under t.TempDir(), whose name holds the test's, since a
// socket's path must fit in 108 bytes.
func dir(t *testing.T) string {
	t.Helper()
	made, err := os.MkdirTemp("", "port-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(made) })
	return made
}

// echo listens on the loopback, a port of its own, and answers each connection with "got:" and all it read once the
// client's side ends: a program of the computer's.
func echo(t *testing.T) uint16 {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0") // key-gate: loopback-rule a test's own program on the test host's loopback
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				read, _ := io.ReadAll(conn)
				_, _ = conn.Write(append([]byte("got:"), read...))
			}()
		}
	}()
	return uint16(l.Addr().(*net.TCPAddr).Port)
}

// quiet is a logger whose lines the test keeps.
func quiet() (*log.Logger, *strings.Builder) {
	var lines strings.Builder
	return log.New(&lines, "", 0), &lines
}

// ask sends what over a TCP connection to address, ends its side, and reads the answer whole.
func ask(t *testing.T, address, what string) (string, error) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", address, patience)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(patience))
	if _, err := conn.Write([]byte(what)); err != nil {
		return "", err
	}
	_ = conn.(*net.TCPConn).CloseWrite()
	read, err := io.ReadAll(conn)
	return string(read), err
}

// relays starts both sides for the program's port: the in side on a socket in d, and the out side on a port of its own
// that hands each connection to that socket once its listener is uid's. It answers the out side's address.
func relays(t *testing.T, d string, port uint16, uid int) string {
	t.Helper()
	logger, _ := quiet()
	socket := filepath.Join(d, "port.sock")
	in, err := portrelay.ListenIn(socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = in.Close() })
	go func() { _ = portrelay.ServeIn(in, port, logger) }()
	out, err := net.Listen("tcp", "127.0.0.1:0") // key-gate: loopback-rule the test host's loopback, where the test's out side listens
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = out.Close() })
	go func() { _ = portrelay.ServeOut(out, socket, uid, logger) }()
	return out.Addr().String()
}

// A connection to the out side reaches the program's port through the socket, both ways, its end passed on.
func TestCarriesToTheProgramsPort(t *testing.T) {
	address := relays(t, dir(t), echo(t), os.Getuid())
	for i := 0; i < 3; i++ {
		got, err := ask(t, address, fmt.Sprintf("hello %d", i))
		if err != nil || got != fmt.Sprintf("got:hello %d", i) {
			t.Fatalf("answer %d: %q, %v", i, got, err)
		}
	}
}

// The out side hands a connection only to a socket whose listener is the computer's user: one of anyone else's (a
// program that put root's socket in the in side's place) reaches nothing, and the connection is closed.
func TestOutRefusesAnotherUsersSocket(t *testing.T) {
	address := relays(t, dir(t), echo(t), os.Getuid()+1)
	got, err := ask(t, address, "hello")
	if got != "" {
		t.Fatalf("a socket of another user was handed the connection: %q, %v", got, err)
	}
}

// The in side refuses a port no program listens on by closing the connection: nothing else is reached.
func TestInClosesWhenNothingListens(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0") // key-gate: loopback-rule a port on the test host's loopback that the test frees at once
	if err != nil {
		t.Fatal(err)
	}
	free := uint16(l.Addr().(*net.TCPAddr).Port)
	_ = l.Close()
	address := relays(t, dir(t), free, os.Getuid())
	got, _ := ask(t, address, "hello")
	if got != "" {
		t.Fatalf("a port nothing listens on answered: %q", got)
	}
}

// A second in side on a socket one already serves is ErrServing, and the first keeps serving; a socket left by one that
// ended is taken over; a path that is no socket is refused, and left as it is.
func TestListenInOnce(t *testing.T) {
	d := dir(t)
	socket := filepath.Join(d, "port.sock")
	first, err := portrelay.ListenIn(socket)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := portrelay.ListenIn(socket); !errors.Is(err, portrelay.ErrServing) {
		t.Fatalf("a second listen: %v", err)
	}
	info, err := os.Stat(socket)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the socket is the user's alone: %v, %v", info, err)
	}
	// Closed without its file removed, as a killed relay leaves it.
	first.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = first.Close()
	again, err := portrelay.ListenIn(socket)
	if err != nil {
		t.Fatalf("a stale socket was not taken over: %v", err)
	}
	_ = again.Close()
	plain := filepath.Join(d, "plain")
	if err := os.WriteFile(plain, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := portrelay.ListenIn(plain); err == nil || errors.Is(err, portrelay.ErrServing) {
		t.Fatalf("a file that is no socket: %v", err)
	}
	if kept, _ := os.ReadFile(plain); string(kept) != "mine" {
		t.Fatalf("the file was touched: %q", kept)
	}
}

// CheckIn answers once the in side listens as uid, waiting for it within its time; another user's listener, or none
// within the time, is an error in words.
func TestCheckIn(t *testing.T) {
	d := dir(t)
	socket := filepath.Join(d, "port.sock")
	if err := portrelay.CheckIn(socket, os.Getuid(), 200*time.Millisecond); err == nil {
		t.Fatal("no in side, and the check passed")
	}
	go func() {
		time.Sleep(300 * time.Millisecond)
		if l, err := portrelay.ListenIn(socket); err == nil {
			t.Cleanup(func() { _ = l.Close() })
		}
	}()
	if err := portrelay.CheckIn(socket, os.Getuid(), patience); err != nil {
		t.Fatalf("the in side came up and the check failed: %v", err)
	}
	if err := portrelay.CheckIn(socket, os.Getuid()+1, 200*time.Millisecond); err == nil || !strings.Contains(err.Error(), "uid") {
		t.Fatalf("another user's listener passed the check: %v", err)
	}
}

// A port is claimed once: a claim while another holds the lock unmarked is no relay serving, so it waits and, still held
// at its end, refuses in words, never ErrServing; once the holder marks its relay serving, a claim is ErrServing; once
// the lock is let go, the next claim takes it and clears the mark the ended relay left.
func TestClaimOnce(t *testing.T) {
	d := dir(t)
	held, err := portrelay.Claim(d, 8000, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := portrelay.Claim(d, 8000, 200*time.Millisecond); err == nil || errors.Is(err, portrelay.ErrServing) || !strings.Contains(err.Error(), "neither served nor ended") {
		t.Fatalf("a claim while another open is at work: %v", err)
	}
	other, err := portrelay.Claim(d, 8001, time.Second)
	if err != nil {
		t.Fatalf("another port's claim: %v", err)
	}
	_ = other.Close()
	if err := portrelay.MarkServing(d, 8000); err != nil {
		t.Fatal(err)
	}
	if _, err := portrelay.Claim(d, 8000, time.Second); !errors.Is(err, portrelay.ErrServing) {
		t.Fatalf("a claim of a port whose relay serves: %v", err)
	}
	_ = held.Close()
	again, err := portrelay.Claim(d, 8000, time.Second)
	if err != nil {
		t.Fatalf("the released lock was not claimed again: %v", err)
	}
	defer again.Close()
	if _, err := os.Stat(filepath.Join(d, "8000.serving")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the ended relay's mark outlived it: %v", err)
	}
}

// A claim waiting on another open's lock takes it once that open lets it go (it refused the port): then this one checks.
func TestClaimWaitsForAnOpenAtWork(t *testing.T) {
	d := dir(t)
	held, err := portrelay.Claim(d, 8000, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(150*time.Millisecond, func() { _ = held.Close() })
	taken, err := portrelay.Claim(d, 8000, 5*time.Second)
	if err != nil {
		t.Fatalf("the claim did not take the lock let go: %v", err)
	}
	_ = taken.Close()
}

func TestListenOutBindsOnlyTheRequestedInterface(t *testing.T) {
	for _, loopback := range []bool{true, false} {
		l, err := portrelay.ListenOut(0, loopback)
		if err != nil {
			t.Fatal(err)
		}
		ip := l.Addr().(*net.TCPAddr).IP
		_ = l.Close()
		if (loopback && !ip.Equal(net.IPv4(127, 0, 0, 1))) || (!loopback && !ip.IsUnspecified()) {
			t.Fatalf("loopback=%t: bound %s", loopback, ip)
		}
	}
}

// ListenOut on a port something else listens on refuses in words, never ErrServing: only the lock says a relay of ours
// serves there, so a vendor's own service on that port is never handed a tunnel.
func TestListenOutRefusesAPortInUse(t *testing.T) {
	l, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	port := uint16(l.Addr().(*net.TCPAddr).Port)
	if _, err := portrelay.ListenOut(port, false); err == nil || errors.Is(err, portrelay.ErrServing) || !strings.Contains(err.Error(), fmt.Sprint(port)) {
		t.Fatalf("a port in use: %v", err)
	}
}

// PortOf reads a port: a whole number from 1 to 65535, in words otherwise.
func TestPortOf(t *testing.T) {
	for _, good := range []string{"1", "8000", "65535"} {
		if _, err := portrelay.PortOf(good); err != nil {
			t.Fatalf("%s: %v", good, err)
		}
	}
	for _, bad := range []string{"", "0", "65536", "-1", "80a", " 80"} {
		if _, err := portrelay.PortOf(bad); err == nil {
			t.Fatalf("%q was taken as a port", bad)
		}
	}
}

func TestInNamesTheClosedPortOnlyForHTTP(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0") // key-gate: loopback-rule test listener freed after opening the relays
	if err != nil {
		t.Fatal(err)
	}
	port := uint16(l.Addr().(*net.TCPAddr).Port)
	address := relays(t, dir(t), port, os.Getuid())
	_ = l.Close()
	for _, method := range []string{"GET", "HEAD"} {
		got, err := ask(t, address, method+" /frame.png HTTP/1.1\r\nHost: example.test\r\n\r\n")
		if err != nil {
			t.Fatal(err)
		}
		head, body, ok := strings.Cut(got, "\r\n\r\n")
		if !ok || !strings.HasPrefix(head, "HTTP/1.1 502 ") || !strings.Contains(head, "Cache-Control: no-store") {
			t.Fatalf("missing gateway refusal: %q", got)
		}
		want := fmt.Sprintf("Nothing is listening on port %d. Start the server first.\n", port)
		if !strings.Contains(head, fmt.Sprintf("Content-Length: %d", len(want))) {
			t.Fatalf("wrong length: %q", head)
		}
		if method == "HEAD" {
			want = ""
		}
		if body != want {
			t.Fatalf("got %q, want %q", body, want)
		}
	}
	for _, input := range []string{"", "non-http\r\n", "GETTING", "GET / nope\r\n", "\x16\x03\x01\x00"} {
		if got, _ := ask(t, address, input); got != "" {
			t.Fatalf("unexpected HTTP reply: %q", got)
		}
	}
}

func TestListeningOnlyWhereTheRelayCanConnect(t *testing.T) {
	for _, tc := range []struct {
		name, table, addr, state string
		port                     int
		want                     bool
	}{
		{"wildcard", "tcp", "00000000", "0A", 8080, true},
		{"v4 loopback", "tcp", "0100007F", "0A", 8080, true},
		{"v6 wildcard", "tcp6", strings.Repeat("0", 32), "0A", 8080, true},
		{"v6 loopback", "tcp6", strings.Repeat("0", 24) + "01000000", "0A", 8080, true},
		{"other address", "tcp", "0200007F", "0A", 8080, false},
		{"other port", "tcp", "00000000", "0A", 8081, false},
		{"established", "tcp", "0100007F", "01", 8080, false},
		{"datagram", "udp", "00000000", "07", 8080, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			proc := t.TempDir()
			dir := filepath.Join(proc, "net")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			for _, table := range []string{"tcp", "tcp6", "udp"} {
				text := "sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode\n"
				if table == tc.table {
					text += fmt.Sprintf("0: %s:%04X 00000000:0000 %s 0:0 00:0 0 1000 0 11\n", tc.addr, tc.port, tc.state)
				}
				if err := os.WriteFile(filepath.Join(dir, table), []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := portrelay.Listening(proc, 8080); err != nil || got != tc.want {
				t.Fatalf("listening = %v, %v, want %v", got, err, tc.want)
			}
		})
	}
	if up, err := portrelay.Listening(t.TempDir(), 8080); up || err == nil {
		t.Fatal("missing tables should fail verification")
	}
}
