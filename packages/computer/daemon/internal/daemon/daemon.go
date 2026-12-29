// Package daemon is computerd's two long-lived roles: init, the computer's first process, which holds every process and
// serves each connection on a unix socket; and stdio, a thin bridge from stdin and stdout to that socket.
package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"syscall"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/desktop"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/egress"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/execrun"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/holder"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/isolate"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/lifetime"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/methods"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/process"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/proctree"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/windowmanager"
)

// SocketEnv names the socket's path when it is not DefaultSocket.
const SocketEnv = "AGENTRUN_COMPUTERD_SOCKET"

// DefaultSocket is where init listens, in a directory only the daemon's user may enter.
const DefaultSocket = "/run/agentrun/computerd.sock"

const (
	// sweepEvery is how often init looks for orphans when no SIGCHLD has asked it to.
	sweepEvery = time.Second
	// orphansEnd bounds a holder's take's wait for the orphans init has sent SIGKILL.
	orphansEnd = 5 * time.Second
	// stopSlack is how long past the guards' KillGrace init waits for them on SIGTERM before it kills what is left.
	stopSlack = 3 * time.Second
	// dialFor is how long the bridge waits for init's socket to appear, as it may when a computer has just started.
	dialFor = 3 * time.Second
)

// SocketPath is SocketEnv's value, or DefaultSocket.
func SocketPath() string {
	if path := os.Getenv(SocketEnv); path != "" {
		return path
	}
	return DefaultSocket
}

// Egress is init's relay for a computer whose network is an allowlist: it listens on Listen, the computer's loopback,
// and carries each connection to the egress proxy's Unix socket at Socket. An empty Socket is no relay. Proxy is the pid
// of the proxy this init started itself (egress.StartProxy), its child, which it neither sweeps nor ends: the proxy is
// another user's, and ends once init is gone.
type Egress struct {
	Listen string
	Socket string
	Proxy  int
}

// Init runs as the computer's first process. It is a child subreaper (PID 1 is one anyway), serves every connection on
// socket with one process table and the display DISPLAY names, if any, and sweeps: a child of its own that is not one
// of its guards is an orphan whose guard died, and is killed with everything under it. SIGTERM, SIGINT or the deadline
// ends every process, guards first, and returns 0, which ends the computer. deadline.extend moves the deadline, never
// past the maximum the provider gave, and is refused once init has decided to end the computer. With a relay, init
// refuses to start unless it can listen, and every program it starts is told the relay is its HTTP and HTTPS proxy.
// fence is how init holds its programs off the computer's network (FenceNetwork, FenceUserNetwork; "" none), which hello
// reports. manager, when Become or Unprivileged started one, is the desktop's window manager: init starts it once the
// display answers (windowmanager.Manager.Run), hello says how it goes, and the sweep leaves it to its own waiter.
func Init(version, socket string, deadline *lifetime.Deadline, relay Egress, fence string, manager *windowmanager.Manager, logger *log.Logger) int {
	if err := isolate.BecomeSubreaper(); err != nil {
		logger.Printf("init: cannot become a child subreaper: %v", err)
		return 1
	}
	signals := make(chan os.Signal, 1)
	stop := make(chan os.Signal, 2)
	signal.Notify(signals, syscall.SIGCHLD)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	if relay.Socket != "" {
		relayed, err := egress.Relay(relay.Listen, relay.Socket, logger)
		if err != nil {
			logger.Printf("init refuses to start: %v", err)
			return 1
		}
		defer relayed.Close()
		address := relayed.Addr().String()
		execrun.SetProxyEnv(egress.Env(address))
		logger.Printf("init: the egress relay listens on %s and relays to %s", address, relay.Socket)
	}
	listener, err := listen(socket)
	if err != nil {
		logger.Printf("init: %v", err)
		return 1
	}
	if os.Getpid() != 1 {
		logger.Printf("init: running as pid %d, not 1: orphans outside this process's tree are not reaped", os.Getpid())
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	display := desktop.New(os.Getenv("DISPLAY"))
	defer display.Close()
	table := process.NewTable(process.Options{})
	holders := holder.NewGate(func(int64) error { return sweepAll(relay.Proxy, manager.Pid) }, table.EndLogs)
	server := rpc.NewServer(methods.Handlers(version, table, methods.Options{Display: display, Deadline: deadline, Fence: fence, WindowManager: manager, Holders: holders}), logger)
	go manager.Run(ctx, func() bool { return len(display.Groups()) > 0 })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				served, ended := holders.Connect(ctx, peerOf(conn))
				defer ended()
				if err := server.Serve(served, conn, conn); err != nil {
					logger.Printf("init: a connection failed: %v", err)
				}
				_ = conn.Close()
			}()
		}
	}()
	tick := time.NewTicker(sweepEvery)
	defer tick.Stop()
	end := time.NewTimer(time.Until(deadline.At()))
	defer end.Stop()
	for {
		select {
		case <-deadline.Changed():
			end.Reset(time.Until(deadline.At()))
			logger.Printf("init: the deadline moved to %s", deadline.At().UTC().Format(time.RFC3339Nano))
		case <-signals:
			sweep(relay.Proxy, manager.Pid())
		case <-tick.C:
			sweep(relay.Proxy, manager.Pid())
		case sig := <-stop:
			deadline.Stop(fmt.Sprintf("init was sent %v", sig))
			logger.Printf("init: %v, ending every process", sig)
			_ = listener.Close()
			shutdown(relay.Proxy)
			return 0
		case <-end.C:
			// Decided under the lock deadline.extend takes: an extension either lands first and moves the deadline,
			// or is refused.
			if !deadline.End(time.Now()) {
				// Moved as the old one came.
				end.Reset(time.Until(deadline.At()))
				continue
			}
			logger.Printf("init: the deadline %s has come, ending every process and the computer", deadline.At().UTC().Format(time.RFC3339Nano))
			_ = listener.Close()
			shutdown(relay.Proxy)
			return 0
		}
	}
}

// listen listens on a socket only the daemon's user may use, in a directory that must already be there, the daemon's
// user's alone (0700) and writable by it: a non-root init cannot make one under /run, so the provider mounts it. A
// socket left by an init that is gone is replaced; a live one is refused.
func listen(socket string) (net.Listener, error) {
	dir := filepath.Dir(socket)
	info, err := os.Stat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("the socket's directory %s is missing; the computer's provider must make it, 0700 and owned by uid %d (Docker: --tmpfs %s:uid=%d,gid=%d,mode=0700), or %s must name a socket in one", dir, os.Geteuid(), dir, os.Geteuid(), os.Getegid(), SocketEnv)
	}
	if err != nil {
		return nil, fmt.Errorf("cannot read the socket's directory %s: %w", dir, err)
	}
	if st, ok := info.Sys().(*syscall.Stat_t); !info.IsDir() || !ok || int(st.Uid) != os.Geteuid() || info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("the socket's directory %s must be a directory of the daemon's user, uid %d, alone (mode 0700), not %v", dir, os.Geteuid(), info.Mode())
	}
	if err := syscall.Access(dir, 0o3); err != nil {
		return nil, fmt.Errorf("the socket's directory %s is not writable by the daemon's user, uid %d (mode %v): %w", dir, os.Geteuid(), info.Mode().Perm(), err)
	}
	if conn, err := net.Dial("unix", socket); err == nil {
		_ = conn.Close()
		return nil, fmt.Errorf("another daemon already listens on %s", socket)
	}
	if info, err := os.Lstat(socket); err == nil && info.Mode()&os.ModeSocket != 0 {
		_ = os.Remove(socket)
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return nil, fmt.Errorf("cannot listen on %s: %w", socket, err)
	}
	listener.(*net.UnixListener).SetUnlinkOnClose(true)
	if err := os.Chmod(socket, 0o600); err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("cannot make %s private: %w", socket, err)
	}
	return listener, nil
}

// peerOf is the pid of the process that opened conn, as the kernel gives it (SO_PEERCRED), or -1 where it gives none.
func peerOf(conn net.Conn) int {
	raw, err := conn.(*net.UnixConn).SyscallConn()
	if err != nil {
		return -1
	}
	var cred *syscall.Ucred
	_ = raw.Control(func(fd uintptr) {
		cred, _ = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	})
	if cred == nil {
		return -1
	}
	return int(cred.Pid)
}

// sweep reaps every child that has ended and is no guard, and kills every other child that is no guard, with all under
// it: such a child is an orphan handed to init because the guard above it died. The egress proxy init started (spare;
// 0 is none) is reaped once it has ended, and never killed. The window manager's start (manager; 0 is none) is neither:
// its own waiter reaps it. It returns how many orphans it found, ended or not.
func sweep(spare, manager int) (found int) {
	execrun.WithGuards(func(isGuard func(int) bool) {
		self := os.Getpid()
		children := proctree.Children()
		for _, child := range children[self] {
			if isGuard(child) || (manager != 0 && child == manager) {
				continue
			}
			if proctree.Zombie(child) {
				// 0: its first thread has ended and another runs on, so it is no more over than any other child.
				if reaped, _ := syscall.Wait4(child, nil, syscall.WNOHANG, nil); reaped != 0 {
					found++
					continue
				}
			}
			if child == spare {
				continue
			}
			found++
			for _, d := range proctree.Descendants(child) {
				_ = syscall.Kill(d, syscall.SIGKILL)
			}
			_ = syscall.Kill(child, syscall.SIGKILL)
		}
	})
	return found
}

// sweepAll sweeps until a sweep finds no orphan: SIGKILL lands a moment after it is sent, and what a killed orphan had
// started is init's child only then. Only init reaps an orphan, so none can end between two sweeps and leave a child
// that neither sees. Which program an orphan came from is not known, and need not be: init ends every one.
func sweepAll(spare int, manager func() int) error {
	deadline := time.Now().Add(orphansEnd)
	for pause := time.Millisecond; ; pause = min(2*pause, 50*time.Millisecond) {
		left := sweep(spare, manager())
		if left == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return rpc.Errorf(rpc.KindTimeout, "%d processes whose guard has ended still run %v after SIGKILL", left, orphansEnd)
		}
		time.Sleep(pause)
	}
}

// shutdown asks every guard to end its program (SIGTERM, then the guard's SIGKILL KillGrace later), waits for them,
// then kills whatever is left under init and reaps it: all but the egress proxy init started (spare), another user's,
// which ends once init is gone.
func shutdown(spare int) {
	execrun.EndAll(stopSlack)
	deadline := time.Now().Add(stopSlack)
	for time.Now().Before(deadline) {
		left := slices.DeleteFunc(proctree.Descendants(os.Getpid()), func(pid int) bool { return pid == spare })
		for _, pid := range left {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		for {
			pid, err := syscall.Wait4(-1, nil, syscall.WNOHANG, nil)
			if pid <= 0 && !errors.Is(err, syscall.EINTR) {
				break
			}
		}
		if len(left) == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// afterHalfClose is nil outside tests: it runs right after the bridge half-closes the connection.
var afterHalfClose func()

// Bridge copies in to the daemon at socket and the daemon's replies to out, until either side ends. With no daemon to
// reach it says so on errOut and returns 1; it returns 0 when its input ended first.
func Bridge(socket string, in io.Reader, out io.Writer, errOut io.Writer) int {
	conn, err := Dial(socket)
	if err != nil {
		fmt.Fprintf(errOut, "computerd stdio: no daemon listens at %s (%v); the computer's first process must be `computerd init`, and %s names another socket\n", socket, err, SocketEnv)
		return 1
	}
	defer conn.Close()
	if Carry(conn, in, out) {
		return 0
	}
	fmt.Fprintln(errOut, "computerd stdio: the daemon closed the connection")
	return 1
}

// Carry copies in to conn, a connection to the daemon, and its replies to out, until either side ends: true when in
// ended first (conn is then half-closed and the daemon's answers to what was sent are carried), false when the daemon
// closed first. Its goroutine reading in may outlive it.
func Carry(conn *net.UnixConn, in io.Reader, out io.Writer) bool {
	// Read once here: the goroutine below may outlive this call.
	halfClosed := afterHalfClose
	inputEnded := make(chan struct{})
	replies := make(chan struct{})
	go func() {
		_, _ = io.Copy(conn, in)
		// Marked before the half-close: the daemon's answering close can only come after it.
		close(inputEnded)
		_ = conn.CloseWrite()
		if halfClosed != nil {
			halfClosed()
		}
	}()
	go func() {
		_, _ = io.Copy(out, conn)
		close(replies)
	}()
	select {
	case <-inputEnded:
		// The daemon answers what was sent, then closes its end.
		<-replies
		return true
	case <-replies:
		select {
		case <-inputEnded:
			return true
		default:
			return false
		}
	}
}

// Dial connects to init's socket, waiting up to dialFor while it is missing or not yet listening.
func Dial(socket string) (*net.UnixConn, error) {
	deadline := time.Now().Add(dialFor)
	for {
		conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: socket, Net: "unix"})
		if err == nil {
			return conn, nil
		}
		retry := errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED)
		if !retry || time.Now().After(deadline) {
			return nil, err
		}
		time.Sleep(50 * time.Millisecond)
	}
}
