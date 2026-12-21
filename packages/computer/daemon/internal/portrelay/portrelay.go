// Package portrelay carries a port of a remote computer's programs out to the machine's own network, where the vendor's
// tunnel (a Modal connect token, a Daytona preview link, an E2B host) ends. The programs run in a network of their own
// whose loopback alone is up (init --own-network), so nothing in the machine's network reaches them; two relays meet at
// a Unix socket, which both networks see:
//   - port-in, one of the computer's programs (its user, in its network, started through process.start): listens on the
//     socket, the user's alone, and carries each connection to the port on the programs' own loopback.
//   - port-out, root in the machine's network, from the vendor's exec: listens on the port (loopback alone for an SSH tunnel) and carries
//     each connection to the socket, once that socket's listener is the computer's user (SO_PEERCRED). A program that
//     put another socket in port-in's place (root's own, the egress proxy's) is handed nothing.
//
// The relays carry bytes and decide nothing: who may reach the port is the vendor tunnel's guard. A connection either
// relay cannot pass on is closed and logged. On an inner refusal an HTTP caller also gets the port number.
package portrelay

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/probe"
)

// LockDir is where port-out keeps each port's lock, its relay's mark and its log: root's alone (0700).
const LockDir = "/run/agentrun-ports"

// ErrServing is a listen or a claim where a relay of ours for that port serves already: a port opened twice.
var ErrServing = errors.New("a relay serves this port already")

// errHeld is a lock another holds: an open of the port at work, or its relay.
var errHeld = errors.New("the port's lock is held")

// claimPause is how often Claim looks again at a lock another open holds.
const claimPause = 50 * time.Millisecond

// dialFor bounds each connection to the other side.
const dialFor = 5 * time.Second

// acceptPause is how long a relay waits after an accept fails for another reason than its close (too many files).
const acceptPause = 50 * time.Millisecond

// loopbacks are where port-in reaches a program's port: the programs' own loopback, IPv4 first.
var loopbacks = []string{"127.0.0.1", "::1"} // key-gate: loopback-rule the loopback of the computer's programs, where port-in reaches the port it carries

// PortOf reads a port: a whole number from 1 to 65535, written plainly.
func PortOf(text string) (uint16, error) {
	n, err := strconv.ParseUint(text, 10, 16)
	if err != nil || n == 0 || strconv.FormatUint(n, 10) != text {
		return 0, fmt.Errorf("%q is not a port: a whole number from 1 to 65535", text)
	}
	return uint16(n), nil
}

// ListenIn listens on the Unix socket at socket, 0600: the user's alone (root reaches it all the same). Where a relay
// answers there already, ErrServing. A socket nothing answers on (one a killed relay left) is taken over; a path that is
// no socket is refused and left as it is.
func ListenIn(socket string) (net.Listener, error) {
	if info, err := os.Lstat(socket); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("%s is there and is no socket, so port-in does not listen there", socket)
		}
		if conn, err := net.DialTimeout("unix", socket, dialFor); err == nil {
			_ = conn.Close()
			return nil, ErrServing
		}
		if err := os.Remove(socket); err != nil {
			return nil, fmt.Errorf("the socket a relay left at %s could not be removed: %w", socket, err)
		}
	}
	old := syscall.Umask(0o177)
	l, err := net.Listen("unix", socket)
	syscall.Umask(old)
	if err != nil {
		return nil, fmt.Errorf("cannot listen on %s for port-in: %w", socket, err)
	}
	return l, nil
}

// Listening checks only the requested port in the programs' network. The relay can reach a listener bound
// to either of its loopbacks or to all interfaces. A bound UDP socket or an established connection is no listener.
func Listening(proc string, port uint16) (bool, error) {
	found := probe.PortListeners(proc, int(port))
	for _, socket := range found.Listeners {
		if socket.Protocol != "tcp" && socket.Protocol != "tcp6" {
			continue
		}
		if net.ParseIP(socket.Address).IsUnspecified() || socket.Address == loopbacks[0] || socket.Address == loopbacks[1] {
			return true, nil
		}
	}
	if len(found.Incomplete) != 0 {
		return false, fmt.Errorf("cannot verify listeners on port %d: %s", port, strings.Join(found.Incomplete, ", "))
	}
	return false, nil
}

// httpRefusal handles a server that stopped after the port opened. Look at a bounded request line only on
// refusal. A live stream, a silent relay check, TLS and other protocols get no synthetic HTTP bytes.
func httpRefusal(conn net.Conn, port uint16) {
	if err := conn.SetDeadline(time.Now().Add(time.Second)); err != nil {
		return
	}
	line, err := bufio.NewReaderSize(conn, 8192).ReadSlice('\n')
	if err != nil || !strings.HasSuffix(string(line), "\r\n") {
		return
	}
	method, rest, ok := strings.Cut(string(line[:len(line)-2]), " ")
	target, version, valid := strings.Cut(rest, " ")
	if !ok || !valid || target == "" || (version != "HTTP/1.1" && version != "HTTP/1.0") {
		return
	}
	switch method {
	case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE":
	default:
		return
	}
	body := fmt.Sprintf("Nothing is listening on port %d. Start the server first.\n", port)
	length := len(body)
	if method == "HEAD" {
		body = ""
	}
	_, _ = fmt.Fprintf(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: %d\r\n\r\n%s", length, body)
}

// ServeIn carries each connection on l to port on the programs' loopback, until l is closed.
func ServeIn(l net.Listener, port uint16, logger *log.Logger) error {
	return serve(l, logger, func(conn net.Conn) {
		upstream, err := dialLoopback(port)
		if err != nil {
			if errors.Is(err, syscall.ECONNREFUSED) {
				httpRefusal(conn, port)
			}
			logger.Printf("port-in: nothing answers on port %d, so the connection is closed: %v", port, err)
			_ = conn.Close()
			return
		}
		carry(conn, upstream)
	})
}

// dialLoopback dials port on each loopback in turn: the first that answers.
func dialLoopback(port uint16) (net.Conn, error) {
	var last error
	for _, host := range loopbacks {
		conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(int(port))), dialFor)
		if err == nil {
			return conn, nil
		}
		// A kernel without IPv6 can report the missing address family after IPv4 already refused.
		if !errors.Is(last, syscall.ECONNREFUSED) {
			last = err
		}
	}
	return nil, last
}

// PeerUID is the uid of the process that made the listener conn is connected to (SO_PEERCRED).
func PeerUID(conn *net.UnixConn) (int, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *syscall.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return 0, err
	}
	if credErr != nil {
		return 0, credErr
	}
	return int(cred.Uid), nil
}

// dialIn dials port-in's socket and answers the connection once its listener is uid's; anyone else's is closed and
// refused in words.
func dialIn(socket string, uid int) (net.Conn, error) {
	conn, err := net.DialTimeout("unix", socket, dialFor)
	if err != nil {
		return nil, err
	}
	peer, err := PeerUID(conn.(*net.UnixConn))
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("the listener on %s could not be read: %w", socket, err)
	}
	if peer != uid {
		_ = conn.Close()
		return nil, fmt.Errorf("the listener on %s is uid %d's, not the computer's user's (uid %d)", socket, peer, uid)
	}
	return conn, nil
}

// CheckIn waits up to within for port-in to listen on socket as uid: nil once it does, else why not, in words.
func CheckIn(socket string, uid int, within time.Duration) error {
	until := time.Now().Add(within)
	for {
		conn, err := dialIn(socket, uid)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		if time.Now().After(until) {
			return fmt.Errorf("port-in does not serve %s: %w", socket, err)
		}
		time.Sleep(acceptPause)
	}
}

// servingMark is the path of port's mark in dir: written once its relay passed every check and serves (MarkServing).
func servingMark(dir string, port uint16) string {
	return filepath.Join(dir, strconv.Itoa(int(port))+".serving")
}

// Claim takes port's lock in dir for one open of it, the open that checks the port and starts its relay. A lock another
// holds is not yet a relay serving: that open may still be waiting for port-in, or about to find the port taken (the
// vendor's own service) and refuse it. So Claim waits, up to within, until the holder marks its relay serving
// (MarkServing), which is ErrServing, or lets the lock go, when Claim takes it and the port is checked again. A mark
// with no lock behind it is a relay that ended: removed as the lock is taken. The lock lasts as long as its file stays
// open, in this process or one it is handed to.
func Claim(dir string, port uint16, within time.Duration) (*os.File, error) {
	until := time.Now().Add(within)
	for {
		file, err := lock(dir, port)
		if err == nil {
			if err := os.Remove(servingMark(dir, port)); err != nil && !errors.Is(err, os.ErrNotExist) {
				_ = file.Close()
				return nil, fmt.Errorf("the mark an ended relay left for port %d: %w", port, err)
			}
			return file, nil
		}
		if !errors.Is(err, errHeld) {
			return nil, err
		}
		if _, err := os.Lstat(servingMark(dir, port)); err == nil {
			return nil, ErrServing
		}
		if time.Now().After(until) {
			return nil, fmt.Errorf("another open of port %d held its lock for %s, and its relay neither served nor ended", port, within)
		}
		time.Sleep(claimPause)
	}
}

// MarkServing marks port's relay serving, for the claims after (Claim): written by the open that holds the lock, once
// its relay passed every check and was started with the lock.
func MarkServing(dir string, port uint16) error {
	file, err := os.OpenFile(servingMark(dir, port), os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("the mark of port %d's relay: %w", port, err)
	}
	return file.Close()
}

// lock takes port's lock in dir (root's, made 0700 where it is not there), or errHeld where another holds it.
func lock(dir string, port uint16) (*os.File, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("the lock directory %s: %w", dir, err)
	}
	path := filepath.Join(dir, strconv.Itoa(int(port))+".lock")
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, fmt.Errorf("the lock %s: %w", path, err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = file.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errHeld
		}
		return nil, fmt.Errorf("the lock %s: %w", path, err)
	}
	return file, nil
}

// ListenOut binds the same IPv4 loopback address that SSH forwards to for a tunnel ending inside the
// machine. External tunnels still need every address. A port something else listens on is refused in words:
// only a claim's mark says a relay of ours serves a port (Claim), so a vendor's own service there is never handed a
// tunnel.
func ListenOut(port uint16, loopback bool) (net.Listener, error) {
	host := ""
	if loopback {
		host = loopbacks[0]
	}
	l, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(int(port))))
	if err == nil {
		return l, nil
	}
	if errors.Is(err, syscall.EADDRINUSE) {
		return nil, fmt.Errorf("something else listens on port %d in the machine (the vendor's own service), so it is not opened", port)
	}
	return nil, fmt.Errorf("cannot listen on port %d: %w", port, err)
}

// ServeOut carries each connection on l to port-in's socket, once that socket's listener is uid's, until l is closed.
func ServeOut(l net.Listener, socket string, uid int, logger *log.Logger) error {
	return serve(l, logger, func(conn net.Conn) {
		upstream, err := dialIn(socket, uid)
		if err != nil {
			logger.Printf("port-out: the connection is closed: %v", err)
			_ = conn.Close()
			return
		}
		carry(conn, upstream)
	})
}

// serve hands each connection l accepts to each, until l is closed.
func serve(l net.Listener, logger *log.Logger, each func(net.Conn)) error {
	for {
		conn, err := l.Accept()
		if errors.Is(err, net.ErrClosed) {
			return nil
		}
		if err != nil {
			logger.Printf("accept: %v", err)
			time.Sleep(acceptPause)
			continue
		}
		go each(conn)
	}
}

// carry relays client and upstream both ways until each side has ended. An end on either side is passed on as a
// half-close; a failure on either side ends both.
func carry(client, upstream net.Conn) {
	defer client.Close()
	defer upstream.Close()
	done := make(chan error, 2)
	pass := func(to, from net.Conn) {
		_, err := io.Copy(to, from)
		if half, ok := to.(interface{ CloseWrite() error }); ok && err == nil {
			_ = half.CloseWrite()
		}
		done <- err
	}
	go pass(upstream, client)
	go pass(client, upstream)
	if err := <-done; err != nil {
		_ = client.Close()
		_ = upstream.Close()
	}
	<-done
}
