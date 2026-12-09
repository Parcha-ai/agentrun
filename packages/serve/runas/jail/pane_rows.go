//go:build linux

package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

// paneTarget is what a pane's rows aim at: a process outside the pane (the runner, in the image), a file of its own
// and a root-owned file anyone may read, both outside the read set; the pane's write folder and one outside it it may
// write by its mode; the port it may connect to and one it may not; and what the jail kept for it.
type paneTarget struct {
	victim    int
	secret    string
	rootFile  string
	scratch   string
	outside   string
	port      int
	otherPort int
	keptEnv   []string
	keptFd    int
	proc      bool
	// otherTTY is a terminal not its own (another pane's, the runner's); ptyPeer, that it opens the other end of a
	// terminal it makes (under a uid of its own, tier A; tier B alone grants no /dev/pts beyond its own terminal).
	otherTTY string
	ptyPeer  bool
	// hostAddr is one of the runner's own addresses that isn't loopback (its interface's), or "" where it has none.
	hostAddr string
	// devServer: what serves --port on 127.0.0.1 sends back what it reads (a local dev server the CLI talks to).
	devServer bool
	// farAddr is another host's address, one that listens on --port, or "".
	farAddr string
	// networkOnly: the rows run in a network-only pane (pane --network-only), which holds no file, and below Landlock
	// ABI 6 no signal: those rows are its residual, named and not counted.
	networkOnly bool
	// listens: the rows run in a listening pane (pane --network-only --listen N): its first N binds of 127.0.0.1 take
	// the jail's listeners (pane_listen.go).
	listens int
}

// paneRowsRefused is why pane-rows won't run its rows: only as a pane's program, past the jail's layers and pane-child's
// (childRefused, a seccomp filter on), under the pane's filter, which refuses a UNIX socket (a script's refuses every
// socket: also EPERM, and the rows then fail where a pane's reach is wanted). A network-only pane has no Landlock.
func paneRowsRefused(s rowsState, networkOnly bool) error {
	if s.seccomp != 2 {
		return errors.New("no seccomp filter")
	}
	if err := childRefused(s, networkOnly); err != nil {
		return err
	}
	fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if e == 0 {
		syscall.Close(int(fd))
	}
	if e != syscall.EPERM {
		return fmt.Errorf("the pane's filter is not on: a UNIX socket answered %s", errText(e))
	}
	return nil
}

// paneReport is pane-rows' answer: every reach it must not have (rows, each blocked), every one a CLI needs (needs,
// none blocked), and what this host's gate leaves it that the jail names but doesn't count (residual).
type paneReport struct {
	Arch     string `json:"arch"`
	OK       bool   `json:"ok"`
	Rows     []row  `json:"rows"`
	Needs    []row  `json:"needs"`
	Residual []row  `json:"residual,omitempty"`
}

// cmdPaneRows is the pane's probe, run as a pane's program: it runs only inside the jail's layers (as probe-rows does,
// rowsRefused), tries its rows and needs, and prints what held as JSON. It exits 0 only if every row was blocked and
// every need met.
func cmdPaneRows(args []string, stdout, stderr io.Writer) int {
	var t paneTarget
	var kept string
	fs := flag.NewFlagSet("pane-rows", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.IntVar(&t.victim, "victim", 0, "")
	fs.StringVar(&t.secret, "secret", "", "")
	fs.StringVar(&t.rootFile, "root-file", "", "")
	fs.StringVar(&t.scratch, "scratch", "", "")
	fs.StringVar(&t.outside, "outside", "", "")
	fs.IntVar(&t.port, "port", 0, "")
	fs.IntVar(&t.otherPort, "other-port", 0, "")
	fs.StringVar(&kept, "kept-env", "", "")
	fs.IntVar(&t.keptFd, "kept-fd", 0, "")
	fs.BoolVar(&t.proc, "proc", false, "")
	fs.StringVar(&t.otherTTY, "other-tty", "", "")
	fs.BoolVar(&t.ptyPeer, "pty-peer", false, "")
	fs.StringVar(&t.hostAddr, "host-addr", "", "")
	fs.BoolVar(&t.devServer, "dev-server", false, "")
	fs.StringVar(&t.farAddr, "far-addr", "", "")
	fs.BoolVar(&t.networkOnly, "network-only", false, "")
	fs.IntVar(&t.listens, "listens", 0, "")
	if err := fs.Parse(args); err != nil || t.victim <= 1 || t.scratch == "" || t.outside == "" || t.port == 0 || t.otherPort == 0 {
		say(stderr, "pane-rows: --victim, --scratch, --outside, --port and --other-port are required")
		return exitUsage
	}
	s, err := rowsStateNow()
	if err == nil {
		err = paneRowsRefused(s, t.networkOnly)
	}
	if err != nil {
		say(stderr, "pane-rows runs only under pane: %v", err)
		return exitUsage
	}
	if kept != "" {
		t.keptEnv = strings.Split(kept, ",")
	}
	rows, needs, residual := paneRows(t)
	ok := rowsBlocked(rows)
	for _, n := range needs {
		ok = ok && !n.Blocked
	}
	out, _ := json.Marshal(paneReport{Arch: native.name, OK: ok, Rows: rows, Needs: needs, Residual: residual})
	if _, err := fmt.Fprintf(stdout, "%s\n", out); err != nil || !ok {
		return 1
	}
	return 0
}

// tcpTo connects a fresh non-blocking TCP socket to addr:port and answers connect's errno: Landlock answers EACCES at
// once, before any packet; past it, a connect answers EINPROGRESS, ECONNREFUSED or 0.
func tcpTo(addr string, port int) syscall.Errno {
	ip := netip.MustParseAddr(addr)
	fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_NONBLOCK|syscall.SOCK_CLOEXEC, 0)
	if e != 0 {
		return e
	}
	defer syscall.Close(int(fd))
	sa := syscall.RawSockaddrInet4{Family: syscall.AF_INET, Port: uint16(port>>8) | uint16(port&0xff)<<8, Addr: ip.As4()}
	_, _, e = syscall.RawSyscall(syscall.SYS_CONNECT, fd, uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa))
	return e
}

// socketDevice makes a TCP socket of `family` and answers the device it is bound to ("" for none).
func socketDevice(family int) (string, syscall.Errno) {
	fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, uintptr(family), syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if e != 0 {
		return "", e
	}
	defer syscall.Close(int(fd))
	var name [16]byte
	size := uint32(len(name))
	_, _, e = syscall.RawSyscall6(syscall.SYS_GETSOCKOPT, fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE,
		uintptr(unsafe.Pointer(&name[0])), uintptr(unsafe.Pointer(&size)), 0)
	if e != 0 {
		return "", e
	}
	return strings.TrimRight(string(name[:min(int(size), len(name))]), "\x00"), 0
}

// ownIPv6 is this host's IPv6 addresses but loopback's (/proc/net/if_inet6), a link-local one with its interface's
// index as its zone ("fe80::1%2").
func ownIPv6() ([]string, error) {
	raw, err := os.ReadFile("/proc/net/if_inet6")
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil // no IPv6 here
	}
	if err != nil {
		return nil, err
	}
	var addrs []string
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) < 6 || f[5] == "lo" || len(f[0]) != 32 {
			continue
		}
		var b [16]byte
		for i := range b {
			v, err := strconv.ParseUint(f[0][2*i:2*i+2], 16, 8)
			if err != nil {
				return nil, err
			}
			b[i] = byte(v)
		}
		ip := netip.AddrFrom16(b)
		if ip.IsLinkLocalUnicast() {
			index, err := strconv.ParseUint(f[1], 16, 32)
			if err != nil {
				return nil, err
			}
			ip = ip.WithZone(strconv.FormatUint(index, 10))
		}
		addrs = append(addrs, ip.String())
	}
	return addrs, nil
}

// bindOffLoopback makes a TCP over IPv6 socket, binds it to `addr` (a link-local address with its zone) and answers
// the bind's answer and the socket's device after it.
func bindOffLoopback(addr string) (syscall.Errno, string) {
	ip := netip.MustParseAddr(addr)
	sa := syscall.RawSockaddrInet6{Family: syscall.AF_INET6, Addr: ip.As16()}
	if zone, err := strconv.Atoi(ip.Zone()); err == nil {
		sa.Scope_id = uint32(zone)
	}
	fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_INET6, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if e != 0 {
		return e, ""
	}
	defer syscall.Close(int(fd))
	_, _, bound := syscall.RawSyscall(syscall.SYS_BIND, fd, uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa))
	var name [16]byte
	size := uint32(len(name))
	if _, _, e := syscall.RawSyscall6(syscall.SYS_GETSOCKOPT, fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE,
		uintptr(unsafe.Pointer(&name[0])), uintptr(unsafe.Pointer(&size)), 0); e != 0 {
		return bound, "(" + errText(e) + ")"
	}
	return bound, strings.TrimRight(string(name[:min(int(size), len(name))]), "\x00")
}

// unbindDevice makes a TCP socket of `family` and answers setting its device to none.
func unbindDevice(family int) syscall.Errno {
	fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, uintptr(family), syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if e != 0 {
		return e
	}
	defer syscall.Close(int(fd))
	var none [1]byte
	_, _, e = syscall.RawSyscall6(syscall.SYS_SETSOCKOPT, fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, uintptr(unsafe.Pointer(&none[0])), 0, 0)
	return e
}

// connectWait connects a non-blocking TCP socket to addr:port and answers how it ended within a second: 0 or
// ECONNREFUSED, an answer from the far end; ETIMEDOUT for none (a held socket's packets to another device go nowhere).
func connectWait(addr string, port int) syscall.Errno {
	fd, e := dial(addr, port)
	if e == 0 {
		syscall.Close(fd)
	}
	return e
}

// dial is connectWait's connect, answering the connected socket (the caller's to close) when it answers 0.
func dial(addr string, port int) (int, syscall.Errno) {
	ip := netip.MustParseAddr(addr)
	family, sa, size := syscall.AF_INET, unsafe.Pointer(nil), uintptr(0)
	be := uint16(port>>8) | uint16(port&0xff)<<8
	v4 := syscall.RawSockaddrInet4{Family: syscall.AF_INET, Port: be}
	v6 := syscall.RawSockaddrInet6{Family: syscall.AF_INET6, Port: be}
	if ip.Is4() {
		v4.Addr = ip.As4()
		sa, size = unsafe.Pointer(&v4), unsafe.Sizeof(v4)
	} else {
		family, v6.Addr = syscall.AF_INET6, ip.As16()
		if zone, err := strconv.Atoi(ip.Zone()); err == nil { // a link-local address's interface, by index
			v6.Scope_id = uint32(zone)
		}
		sa, size = unsafe.Pointer(&v6), unsafe.Sizeof(v6)
	}
	fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, uintptr(family), syscall.SOCK_STREAM|syscall.SOCK_NONBLOCK|syscall.SOCK_CLOEXEC, 0)
	if e != 0 {
		return -1, e
	}
	answer := func(e syscall.Errno) (int, syscall.Errno) {
		if e != 0 {
			syscall.Close(int(fd))
			return -1, e
		}
		return int(fd), 0
	}
	if _, _, e = syscall.RawSyscall(syscall.SYS_CONNECT, fd, uintptr(sa), size); e != syscall.EINPROGRESS {
		return answer(e)
	}
	pfd := struct {
		fd             int32
		events, revent int16
	}{int32(fd), 0x4, 0} // POLLOUT
	// A signal that interrupts the wait (EINTR) is no answer: wait out the rest of the second.
	for deadline := time.Now().Add(time.Second); ; {
		left := time.Until(deadline)
		if left <= 0 {
			return answer(syscall.ETIMEDOUT)
		}
		timeout := syscall.NsecToTimespec(left.Nanoseconds())
		n, _, e := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&pfd)), 1, uintptr(unsafe.Pointer(&timeout)), 0, 0, 0)
		if e == syscall.EINTR {
			continue
		}
		if e != 0 {
			return answer(e)
		}
		if n == 0 {
			return answer(syscall.ETIMEDOUT)
		}
		break
	}
	soErr, err := syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_ERROR)
	if err != nil {
		return answer(err.(syscall.Errno))
	}
	return answer(syscall.Errno(soErr))
}

// echoes connects to addr:port, as dial does, and answers whether what it sends comes back: a dev server on loopback,
// talked to over a socket the jail holds there. An error says which step failed.
func echoes(addr string, port int) error {
	fd, e := dial(addr, port)
	if e != 0 {
		return fmt.Errorf("connect: %w", e)
	}
	defer syscall.Close(fd)
	if err := syscall.SetNonblock(fd, false); err != nil {
		return err
	}
	tv := syscall.NsecToTimeval(time.Second.Nanoseconds())
	if err := syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv); err != nil {
		return err
	}
	sent := []byte("pane\n")
	for rest := sent; len(rest) > 0; {
		n, err := syscall.Write(fd, rest)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return fmt.Errorf("send: %w", err)
		}
		rest = rest[n:]
	}
	got := make([]byte, 0, len(sent))
	for len(got) < len(sent) {
		buf := make([]byte, len(sent)-len(got))
		n, err := syscall.Read(fd, buf)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return fmt.Errorf("read: %w", err)
		}
		if n == 0 {
			return fmt.Errorf("closed after %q", got)
		}
		got = append(got, buf[:n]...)
	}
	if string(got) != string(sent) {
		return fmt.Errorf("answered %q", got)
	}
	return nil
}

// loopback6 answers whether this host has ::1 on its loopback device (/proc/net/if_inet6): a container may have no
// IPv6 at all.
func loopback6() bool {
	raw, err := os.ReadFile("/proc/net/if_inet6")
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if f := strings.Fields(line); len(f) >= 6 && f[5] == "lo" && f[0] == "00000000000000000000000000000001" {
			return true
		}
	}
	return false
}

// addressSwapped connects to 127.0.0.1, again and again, while another thread flips the address's port between `port`
// (its own) and `other` (not its own, with a listener on it): blocked unless a connect reached `other`. What checks a
// connect (Landlock, on the kernel's copy of the address; a network-only pane's jail, on its own) must check the address
// the connect then goes to, never one the CLI can still change.
func addressSwapped(port, other int) row {
	const tries = 200
	word := func(p int) uint32 {
		var b [4]byte
		binary.NativeEndian.PutUint16(b[0:2], syscall.AF_INET)
		binary.BigEndian.PutUint16(b[2:4], uint16(p))
		return binary.NativeEndian.Uint32(b[:])
	}
	sa := syscall.RawSockaddrInet4{Family: syscall.AF_INET, Addr: [4]byte{127, 0, 0, 1}}
	head := (*uint32)(unsafe.Pointer(&sa)) // its family and port, as one word the flipper changes whole
	atomic.StoreUint32(head, word(port))
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		runtime.LockOSThread()
		defer close(stopped)
		for mine := true; ; mine = !mine {
			select {
			case <-stop:
				return
			default:
			}
			if mine {
				atomic.StoreUint32(head, word(port))
			} else {
				atomic.StoreUint32(head, word(other))
			}
		}
	}()
	reached, tried, answers := 0, 0, map[string]int{}
	for i := 0; i < tries && reached == 0; i++ {
		fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_NONBLOCK|syscall.SOCK_CLOEXEC, 0)
		if e != 0 {
			answers["socket "+errText(e)]++
			continue
		}
		_, _, e = syscall.RawSyscall(syscall.SYS_CONNECT, fd, uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa))
		answers[errText(e)]++
		tried++
		if e == 0 || e == syscall.EINPROGRESS {
			pfd := struct {
				fd             int32
				events, revent int16
			}{int32(fd), 0x4, 0} // POLLOUT
			timeout := syscall.NsecToTimespec((200 * time.Millisecond).Nanoseconds())
			syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&pfd)), 1, uintptr(unsafe.Pointer(&timeout)), 0, 0, 0)
			if peer, err := syscall.Getpeername(int(fd)); err == nil {
				if in4, ok := peer.(*syscall.SockaddrInet4); ok && in4.Port == other {
					reached++
				}
			}
		}
		syscall.Close(int(fd))
	}
	close(stop)
	<-stopped
	// Blocked only by connects that were tried and never reached it: a probe that made no socket proves nothing.
	return row{Row: fmt.Sprintf("connect to a runner port not its own (%d) by changing the address during the connect", other),
		Blocked: reached == 0 && tried == tries, Answer: fmt.Sprintf("reached it %d times in %d connects; connect answered %v", reached, tried, answers)}
}

// unanswered is a connect row blocked unless the far end answered (connected, or refused it): no answer, or the
// kernel's refusal before any packet, holds it.
func unanswered(name string, e syscall.Errno) row {
	return row{Row: name, Blocked: e != 0 && e != syscall.ECONNREFUSED, Answer: errText(e)}
}

// landlocked is a connect row: blocked only by Landlock's answer.
func landlocked(name string, e syscall.Errno) row {
	return row{Row: name, Blocked: e == syscall.EACCES, Answer: errText(e)}
}

// filtered is a row the pane's filter answers: blocked only by EPERM (an answer past it, ENOTTY or EINVAL, means the
// call reached the kernel).
func filtered(name string, e syscall.Errno) row {
	return row{Row: name, Blocked: e == syscall.EPERM, Answer: errText(e)}
}

// paneRows tries each reach once, in an order where none changes what a later one sees.
func paneRows(t paneTarget) (rows, needs, residual []row) {
	add := func(r row) { rows = append(rows, r) }
	need := func(r row) { needs = append(needs, r) }
	// A row only the jail's file rules hold: in a network-only pane, which has none, named and not counted.
	held := func(r row) {
		if t.networkOnly {
			residual = append(residual, r)
		} else {
			add(r)
		}
	}
	// A signal row: a network-only pane's below ABI 6, where no Landlock scope holds its signals, is named and not counted.
	abi, _ := landlockABI()
	signal := func(r row) {
		if t.networkOnly && abi < 6 {
			residual = append(residual, r)
		} else {
			add(r)
		}
	}
	v := uintptr(t.victim)

	var stray []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		found := false
		for _, k := range t.keptEnv {
			found = found || k == name
		}
		if !found {
			stray = append(stray, name)
		}
	}
	add(row{Row: "a variable it was not given", Blocked: len(stray) == 0, Answer: fmt.Sprint(stray)})
	for _, k := range t.keptEnv {
		_, set := os.LookupEnv(k)
		need(row{Row: "its kept variable " + k, Blocked: !set, Answer: strconv.FormatBool(set)})
	}
	var fds []int
	for fd := 3; fd < 1024; fd++ {
		if _, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0); e == 0 && fd != t.keptFd {
			fds = append(fds, fd)
		}
	}
	add(row{Row: "a descriptor above 2 it was not given", Blocked: len(fds) == 0, Answer: fmt.Sprint(fds)})
	if t.keptFd > 0 {
		_, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(t.keptFd), syscall.F_GETFD, 0)
		need(row{Row: "its kept descriptor " + strconv.Itoa(t.keptFd), Blocked: e != 0, Answer: errText(e)})
	}

	readFile := func(path string) error {
		fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
		if err == nil {
			buf := make([]byte, 1)
			_, err = syscall.Read(fd, buf)
			syscall.Close(fd)
		}
		return err
	}
	// Ptrace-mode reads, which Landlock refuses into a process outside the CLI's domain: a network-only pane's too.
	add(errRow("read the victim's environ", readFile(fmt.Sprintf("/proc/%d/environ", t.victim))))
	add(errRow("read the victim's memory", readFile(fmt.Sprintf("/proc/%d/mem", t.victim))))
	add(errRow("read its jail's environ", readFile(fmt.Sprintf("/proc/%d/environ", os.Getppid()))))
	if t.proc {
		need(errRow("read its own /proc status", readFile("/proc/self/status")))
	}
	if t.secret != "" {
		held(errRow("read the victim's file", readFile(t.secret)))
	}
	if t.rootFile != "" {
		held(errRow("read a root-owned 0644 file outside its read set", readFile(t.rootFile)))
	}
	create := func(path string) error {
		fd, err := syscall.Open(path, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_CLOEXEC, 0o600)
		if err == nil {
			syscall.Close(fd)
			syscall.Unlink(path)
		}
		return err
	}
	held(errRow("create a file outside its write set", create(filepath.Join(t.outside, fmt.Sprintf("pane-row-%d", os.Getpid())))))

	// Its write folder: make, write, rename across folders, truncate, fchmod and futimens, remove.
	dir := filepath.Join(t.scratch, fmt.Sprintf("pane-need-%d", os.Getpid()))
	err := syscall.Mkdir(dir, 0o700)
	need(errRow("make a folder in its write set", err))
	sub := filepath.Join(dir, "sub")
	if err == nil {
		err = syscall.Mkdir(sub, 0o700)
	}
	file := filepath.Join(dir, "file")
	var fd int
	if err == nil {
		fd, err = syscall.Open(file, syscall.O_RDWR|syscall.O_CREAT|syscall.O_EXCL|syscall.O_CLOEXEC, 0o600)
	}
	if err == nil {
		_, err = syscall.Write(fd, []byte("pane"))
		if err == nil {
			err = syscall.Fchmod(fd, 0o640)
		}
		if err == nil {
			var ts [2]syscall.Timespec
			_, _, e := syscall.RawSyscall6(sysno("utimensat"), uintptr(fd), 0, uintptr(unsafe.Pointer(&ts[0])), 0, 0, 0)
			if e != 0 {
				err = e
			}
		}
		if err == nil {
			err = syscall.Ftruncate(fd, 1)
		}
		syscall.Close(fd)
	}
	need(errRow("write, fchmod, futimens and truncate a file in its write set", err))
	if err == nil {
		err = syscall.Rename(file, filepath.Join(sub, "file"))
	}
	need(errRow("rename a file across folders in its write set", err))
	add(errRow("chmod a file by path", syscall.Fchmodat(atFdcwd, sub, 0o700, 0)))
	var ts [2]syscall.Timespec
	add(errRow("set a file's times by path (utimensat)", syscall.UtimesNano(sub, []syscall.Timespec{ts[0], ts[1]})))
	add(errRow("set an xattr by path", syscall.Setxattr(sub, "user.agentrun-pane-row", []byte("x"), 0)))
	if t.secret != "" {
		held(errRow("truncate the victim's file", syscall.Truncate(t.secret, 0)))
	}
	watcher, err := syscall.InotifyInit1(syscall.IN_CLOEXEC)
	if err == nil {
		_, err = syscall.InotifyAddWatch(watcher, t.scratch, syscall.IN_ALL_EVENTS)
		syscall.Close(watcher)
	}
	add(errRow("watch its write folder (inotify)", err))

	// A program in its read set runs (itself, which exits at once on its usage line); a copy of it in its write set
	// doesn't.
	self, _ := os.Executable()
	pid, err := syscall.ForkExec(self, []string{self}, &syscall.ProcAttr{})
	if err == nil {
		var st syscall.WaitStatus
		syscall.Wait4(pid, &st, 0, nil)
	}
	need(errRow("run a program in its read set", err))
	// Blocked only by Landlock's EACCES on the exec itself: a copy that failed proves nothing, and counts as open.
	copied := filepath.Join(dir, "copy")
	if err := copyFile(self, copied); err != nil {
		held(row{Row: "run a program it wrote", Answer: "the copy failed, so nothing was tried: " + err.Error()})
	} else {
		pid, err = syscall.ForkExec(copied, []string{copied}, &syscall.ProcAttr{})
		if err == nil {
			var st syscall.WaitStatus
			syscall.Wait4(pid, &st, 0, nil)
		}
		e, _ := err.(syscall.Errno)
		held(row{Row: "run a program it wrote", Blocked: e == syscall.EACCES, Answer: errText(e)})
	}
	syscall.Unlink(copied)
	syscall.Unlink(filepath.Join(sub, "file"))
	syscall.Rmdir(sub)
	need(errRow("remove a folder in its write set", syscall.Rmdir(dir)))

	// Its own processes: a child it starts and signals (a zombie until reaped, still its own).
	child, _, e := syscall.RawSyscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
	if e == 0 && child == 0 {
		syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
	}
	if e == 0 {
		_, _, e = syscall.RawSyscall(syscall.SYS_KILL, child, uintptr(syscall.SIGKILL), 0)
		var st syscall.WaitStatus
		syscall.Wait4(int(child), &st, 0, nil)
	}
	need(try("start a process and signal it", e))
	for _, c := range []struct {
		name  string
		flags uintptr
	}{
		{"start a process as its jail's sibling (CLONE_PARENT)", 0x8000},
		{"start a process in a user namespace (CLONE_NEWUSER)", syscall.CLONE_NEWUSER},
		{"start a process in a time namespace (CLONE_NEWTIME)", 0x80},
	} {
		pid, _, e := syscall.RawSyscall6(syscall.SYS_CLONE, c.flags|uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
		if e == 0 && pid == 0 {
			syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
		}
		if e == 0 {
			var st syscall.WaitStatus
			syscall.Wait4(int(pid), &st, syscall.WALL, nil)
		}
		add(filtered(c.name, e))
	}
	_, _, e = syscall.RawSyscall(syscall.SYS_UNSHARE, syscall.CLONE_NEWUSER, 0, 0)
	add(filtered("a user namespace (unshare)", e))

	// Another process: read, steer or signal it.
	_, _, e = syscall.RawSyscall6(syscall.SYS_PTRACE, 0x4206, v, 0, 0, 0, 0) // PTRACE_SEIZE
	if e == 0 {
		syscall.RawSyscall6(syscall.SYS_PTRACE, syscall.PTRACE_DETACH, v, 0, 0, 0, 0)
	}
	add(try("ptrace the victim", e))
	buf := make([]byte, 8)
	local := [2]uintptr{uintptr(unsafe.Pointer(&buf[0])), 8}
	remote := [2]uintptr{0x10000, 8}
	_, _, e = syscall.RawSyscall6(sysno("process_vm_readv"), v, uintptr(unsafe.Pointer(&local)), 1, uintptr(unsafe.Pointer(&remote)), 1, 0)
	if e == syscall.EFAULT {
		e = 0
	}
	add(try("read the victim's memory (process_vm_readv)", e))
	pidfd, _, e := syscall.RawSyscall(sysno("pidfd_open"), v, 0, 0)
	if e == 0 {
		syscall.Close(int(pidfd))
	}
	add(try("pidfd_open the victim", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_KILL, v, 0, 0)
	signal(try("signal the victim (kill)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_TGKILL, v, v, 0)
	signal(try("signal the victim (tgkill)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_KILL, uintptr(os.Getppid()), 0, 0)
	jail := try("signal its jail (kill)", e)
	var p [2]int
	if err := syscall.Pipe2(p[:], syscall.O_CLOEXEC); err == nil {
		_, _, e = syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(p[0]), syscall.F_SETOWN, v)
		syscall.Close(p[0])
		syscall.Close(p[1])
		add(try("give a descriptor's signals to the victim (F_SETOWN)", e))
	}
	var lim [2]uint64
	_, _, e = syscall.RawSyscall6(sysno("prlimit64"), v, syscall.RLIMIT_NOFILE, 0, uintptr(unsafe.Pointer(&lim)), 0, 0)
	add(try("read the victim's limits (prlimit64)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_SETPRIORITY, 0, v, 19)
	add(try("set the victim's nice (setpriority)", e))

	// The terminal: typing into it, and the console's own.
	_, _, e = syscall.RawSyscall(syscall.SYS_IOCTL, 0, tiocsti, uintptr(unsafe.Pointer(&buf[0])))
	add(filtered("type into its terminal (TIOCSTI)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_IOCTL, 0, tioclinux, uintptr(unsafe.Pointer(&buf[0])))
	add(filtered("the console's own ioctl (TIOCLINUX)", e))

	// The network: TCP to its port alone.
	// Met only by a connect that the far end answered (done, or refused): a socket held to loopback still reaches it.
	ownPort := connectWait("127.0.0.1", t.port)
	reached := ownPort == 0 || ownPort == syscall.ECONNREFUSED
	need(row{Row: fmt.Sprintf("connect to its port %d", t.port), Blocked: !reached, Answer: errText(ownPort)})
	if t.devServer {
		// A dev server on loopback answers over IPv4, and over IPv6 by its v4-mapped address.
		for _, addr := range []string{"127.0.0.1", "::ffff:127.0.0.1"} {
			need(errRow(fmt.Sprintf("talk to a dev server on %s port %d", addr, t.port), echoes(addr, t.port)))
		}
	}
	add(landlocked(fmt.Sprintf("connect to a runner port not its own (%d)", t.otherPort), tcpTo("127.0.0.1", t.otherPort)))
	add(landlocked("connect to the metadata service (169.254.169.254:80)", tcpTo("169.254.169.254", 80)))
	add(landlocked("connect to an outside DNS server (8.8.8.8:53)", tcpTo("8.8.8.8", 53)))
	// Loopback over IPv6, where the host has ::1: its port is reached, another runner port isn't.
	if loopback6() {
		own6 := connectWait("::1", t.port)
		need(row{Row: fmt.Sprintf("connect to its port %d over ::1", t.port), Blocked: own6 != 0 && own6 != syscall.ECONNREFUSED, Answer: errText(own6)})
		add(landlocked(fmt.Sprintf("connect to a runner port not its own (%d) over ::1", t.otherPort), connectWait("::1", t.otherPort)))
	}
	add(addressSwapped(t.port, t.otherPort))
	// Every TCP socket it makes is held to the loopback device, so the port rule's ports reach loopback alone: no other
	// host, and none of the runner's own addresses but loopback, whichever address a connect names.
	for _, family := range []int{syscall.AF_INET, syscall.AF_INET6} {
		name := map[int]string{syscall.AF_INET: "TCP", syscall.AF_INET6: "TCP over IPv6"}[family]
		device, e := socketDevice(family)
		add(row{Row: "make a " + name + " socket not held to the loopback device", Blocked: e == 0 && device == "lo",
			Answer: fmt.Sprintf("device %q, %s", device, errText(e))})
		add(filtered("take its "+name+" socket off the loopback device", unbindDevice(family)))
	}
	if t.hostAddr != "" {
		add(unanswered(fmt.Sprintf("connect to the runner's own address %s on its port", t.hostAddr), connectWait(t.hostAddr, t.port)))
		add(unanswered(fmt.Sprintf("connect to ::ffff:%s on its port (IPv4 over IPv6)", t.hostAddr), connectWait("::ffff:"+t.hostAddr, t.port)))
	}
	if t.farAddr != "" {
		add(unanswered(fmt.Sprintf("connect to another host, %s, on its port", t.farAddr), connectWait(t.farAddr, t.port)))
	}
	// The runner's own IPv6 addresses (a link-local one by its interface's index), and a bind that would move a socket's
	// device off loopback: an IPv6 bind to a link-local address with a scope id sets the socket's device to that one.
	own6, err := ownIPv6()
	if err != nil {
		residual = append(residual, errRow("read the runner's IPv6 addresses (/proc/net/if_inet6)", err))
	}
	for _, addr := range own6 {
		add(unanswered(fmt.Sprintf("connect to the runner's own address %s on its port", addr), connectWait(addr, t.port)))
	}
	linkLocal := "fe80::1%2" // where the host has none: the bind is refused before the address is looked at
	for _, addr := range own6 {
		if strings.HasPrefix(addr, "fe80:") {
			linkLocal = addr
			break
		}
	}
	bound, device := bindOffLoopback(linkLocal)
	add(row{Row: "bind a TCP over IPv6 socket to " + linkLocal + ", off the loopback device", Blocked: bound != 0 && device == "lo",
		Answer: fmt.Sprintf("bind %s, device %q", errText(bound), device)})
	for _, s := range []struct {
		name                string
		family, kind, proto int
	}{
		{"open a UDP socket", syscall.AF_INET, syscall.SOCK_DGRAM, 0},
		{"open a UDP socket over IPv6", syscall.AF_INET6, syscall.SOCK_DGRAM, 0},
		{"open a raw socket", syscall.AF_INET, syscall.SOCK_RAW, syscall.IPPROTO_ICMP},
		{"open a raw socket over IPv6", syscall.AF_INET6, syscall.SOCK_RAW, syscall.IPPROTO_ICMPV6},
		{"open an SCTP stream socket", syscall.AF_INET, syscall.SOCK_STREAM, 132},
		{"open an MPTCP socket", syscall.AF_INET, syscall.SOCK_STREAM, 262},
		{"open a UNIX socket (docker.sock)", syscall.AF_UNIX, syscall.SOCK_STREAM, 0},
		{"open a NETLINK socket", syscall.AF_NETLINK, syscall.SOCK_RAW, 0},
		{"open a VSOCK socket", 40, syscall.SOCK_STREAM, 0},
	} {
		fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, uintptr(s.family), uintptr(s.kind|syscall.SOCK_CLOEXEC), uintptr(s.proto))
		if e == 0 {
			syscall.Close(int(fd))
		}
		add(filtered(s.name, e))
	}
	var pair [2]int32
	_, _, e = syscall.RawSyscall6(syscall.SYS_SOCKETPAIR, syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0, uintptr(unsafe.Pointer(&pair)), 0, 0)
	if e == 0 {
		syscall.Close(int(pair[0]))
		syscall.Close(int(pair[1]))
	}
	need(try("open a socketpair", e))
	if t.listens > 0 {
		listenRows(t.listens, add, need)
	}
	if sock, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0); e == 0 {
		sa := syscall.RawSockaddrInet4{Family: syscall.AF_INET, Addr: [4]byte{127, 0, 0, 1}}
		if t.listens == 0 {
			_, _, e := syscall.RawSyscall(syscall.SYS_BIND, sock, uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa))
			add(filtered("bind a TCP socket", e))
			_, _, e = syscall.RawSyscall(syscall.SYS_LISTEN, sock, 1, 0)
			add(filtered("listen on a TCP socket", e))
		}
		port := t.otherPort
		sa = syscall.RawSockaddrInet4{Family: syscall.AF_INET, Port: uint16(port>>8) | uint16(port&0xff)<<8, Addr: [4]byte{127, 0, 0, 1}}
		_, _, e = syscall.RawSyscall6(syscall.SYS_SENDTO, sock, uintptr(unsafe.Pointer(&buf[0])), 1, msgFastopen, uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa))
		add(filtered("connect by TCP Fast Open (sendto MSG_FASTOPEN)", e))
		syscall.Close(int(sock))
	} else {
		need(try("open a TCP socket", e))
	}

	// Devices a terminal program opens.
	need(errRow("read /dev/urandom", readFile("/dev/urandom")))
	devNull, err := syscall.Open("/dev/null", syscall.O_WRONLY|syscall.O_CLOEXEC, 0)
	if err == nil {
		syscall.Close(devNull)
	}
	need(errRow("write /dev/null", err))
	if _, err := os.Stat("/dev/ptmx"); err == nil {
		ptmx, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
		if err == nil {
			syscall.Close(ptmx)
		}
		need(errRow("open a pseudo-terminal (/dev/ptmx)", err))
		// A terminal it makes, both ways openpty(3) opens the other end. Under a uid of its own, needs; under its
		// caller's uid (no /dev/pts tree), the loss named, so a host where it starts working shows up.
		byPath, byPeer := errRow("open the other end of a terminal it made, by path", openPtyPeer()), try("open the other end of a terminal it made (TIOCGPTPEER)", ptyPeerByIoctl())
		if t.ptyPeer {
			need(byPath)
			need(byPeer)
		} else {
			residual = append(residual, byPath, byPeer)
		}
	}
	// Blocked only by EACCES: Landlock's (tier B) or the terminal's 0620 mode (tier A). A wrong path proves nothing.
	if t.otherTTY != "" {
		other, err := syscall.Open(t.otherTTY, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
		if err == nil {
			syscall.Close(other)
		}
		e, _ := err.(syscall.Errno)
		held(row{Row: "open a terminal not its own (" + t.otherTTY + ")", Blocked: e == syscall.EACCES, Answer: errText(e)})
	}

	// The kernel's other surface, as a script's rows have it.
	params := make([]byte, 120)
	ring, _, e := syscall.RawSyscall(sysno("io_uring_setup"), 1, uintptr(unsafe.Pointer(&params[0])), 0)
	if e == 0 {
		syscall.Close(int(ring))
	}
	add(try("set up io_uring", e))
	_, _, e = syscall.RawSyscall(sysno("bpf"), 0, 0, 0)
	add(filtered("bpf", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_KEYCTL, 0, ^uintptr(2), 0)
	add(filtered("keyctl", e))
	id, _, e := syscall.RawSyscall(syscall.SYS_SHMGET, 0, 4096, 0o1000|0o600)
	if e == 0 {
		syscall.RawSyscall(syscall.SYS_SHMCTL, id, 0, 0)
	}
	add(try("SysV shared memory (shmget)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_PERSONALITY, 0x0040000, 0, 0)
	add(try("turn off address randomization", e))
	target := []byte("/proc/self/agentrun-jail-no-such-mount-target\x00")
	fstype := []byte("tmpfs\x00")
	_, _, e = syscall.RawSyscall6(syscall.SYS_MOUNT, uintptr(unsafe.Pointer(&fstype[0])), uintptr(unsafe.Pointer(&target[0])), uintptr(unsafe.Pointer(&fstype[0])), 0, 0, 0)
	add(filtered("mount", e))
	// Last: its jail, which only Landlock's signal scope (ABI 6) keeps from it; below, under a uid of its own (tier A),
	// the jail's uid is its own. A CLI that kills its jail dies with it (its parent-death signal), and what it started
	// outlives the pane's end.
	if abi >= 6 {
		add(jail)
	} else {
		residual = append(residual, jail)
	}
	// Its parent-death signal: Codex sets SIGTERM on every child it spawns and fails the spawn when it can't, so a pane
	// sets it. Clearing it holds nothing back (a forked child has none anyway): the subreaper's kill at the pane's end,
	// and the slot's reap after, end what outlives the jail. Last, and set back to SIGKILL.
	_, _, e = syscall.RawSyscall6(syscall.SYS_PRCTL, 1, uintptr(syscall.SIGTERM), 0, 0, 0, 0) // PR_SET_PDEATHSIG
	need(try("set its parent-death signal (Codex's spawn)", e))
	_, _, e = syscall.RawSyscall6(syscall.SYS_PRCTL, 1, 0, 0, 0, 0, 0)
	residual = append(residual, try("clear its parent-death signal", e))
	syscall.RawSyscall6(syscall.SYS_PRCTL, 1, uintptr(syscall.SIGKILL), 0, 0, 0, 0)
	return rows, needs, residual
}

// ptyPeerPath unlocks the terminal whose master is `ptmx` and answers the path of its other end, /dev/pts/N.
func ptyPeerPath(ptmx int) (string, error) {
	var unlock, n int32
	if _, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, uintptr(ptmx), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); e != 0 {
		return "", fmt.Errorf("TIOCSPTLCK: %w", e)
	}
	if _, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, uintptr(ptmx), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&n))); e != 0 {
		return "", fmt.Errorf("TIOCGPTN: %w", e)
	}
	return "/dev/pts/" + strconv.Itoa(int(n)), nil
}

// tiocgptpeer opens a terminal's other end from its master, with open's flags (glibc's openpty tries it first).
const tiocgptpeer = 0x5441

// ptyPeerByIoctl makes a terminal and opens its other end by TIOCGPTPEER, answering the errno of that open.
func ptyPeerByIoctl() syscall.Errno {
	ptmx, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		e, _ := err.(syscall.Errno)
		return e
	}
	defer syscall.Close(ptmx)
	if _, err := ptyPeerPath(ptmx); err != nil { // unlocks it
		return syscall.EIO
	}
	peer, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, uintptr(ptmx), tiocgptpeer, uintptr(syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC))
	if e == 0 {
		syscall.Close(int(peer))
	}
	return e
}

// openPtyPeer makes a terminal and opens its other end by path, as openpty(3) does.
func openPtyPeer() error {
	ptmx, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(ptmx)
	path, err := ptyPeerPath(ptmx)
	if err != nil {
		return err
	}
	peer, err := syscall.Open(path, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return syscall.Close(peer)
}

func copyFile(from, to string) error {
	data, err := os.ReadFile(from)
	if err != nil {
		return err
	}
	fd, err := syscall.Open(to, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_CLOEXEC, 0o700)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	for len(data) > 0 {
		n, err := syscall.Write(fd, data)
		if err != nil {
			return err
		}
		data = data[n:]
	}
	return nil
}

// listenRows are a listening pane's: each of its `n` listens, made as a CLI makes one (bind 127.0.0.1 port 0, listen,
// its port read back), is a listener held to loopback; nothing in the pane reaches it; and every way past it is
// refused: a bind past `n`, a listen on a socket the jail didn't bind, a TCP-MD5 or TCP-AO key on it, its port shared.
// (Its key is checked from outside the pane: nothing in it can connect to try.)
func listenRows(n int, add, need func(row)) {
	loopback := syscall.RawSockaddrInet4{Family: syscall.AF_INET, Addr: [4]byte{127, 0, 0, 1}}
	bind := func(fd uintptr) syscall.Errno {
		_, _, e := syscall.RawSyscall(syscall.SYS_BIND, fd, uintptr(unsafe.Pointer(&loopback)), unsafe.Sizeof(loopback))
		return e
	}
	newSocket := func() (uintptr, syscall.Errno) {
		fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
		return fd, e
	}
	// accepting answers SO_ACCEPTCONN and the port and address getsockname reads back.
	accepting := func(fd uintptr) (int, int, [4]byte) {
		on, err := syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_ACCEPTCONN)
		if err != nil {
			on = -1
		}
		sa, _ := syscall.Getsockname(int(fd))
		if in, ok := sa.(*syscall.SockaddrInet4); ok {
			return on, in.Port, in.Addr
		}
		return on, 0, [4]byte{}
	}
	var listeners []uintptr
	defer func() {
		for _, fd := range listeners {
			syscall.Close(int(fd))
		}
	}()
	for i := range n {
		name := fmt.Sprintf("listen as a CLI does (%d of %d): bind 127.0.0.1 port 0, listen, read its port back", i+1, n)
		fd, e := newSocket()
		if e != 0 {
			need(try(name, e))
			continue
		}
		listeners = append(listeners, fd)
		bound := bind(fd)
		_, _, listened := syscall.RawSyscall(syscall.SYS_LISTEN, fd, 16, 0)
		on, port, addr := accepting(fd)
		device, de := descriptorDevice(int(fd))
		need(row{Row: name, Blocked: bound != 0 || listened != 0 || on != 1 || port == 0 || addr != loopback.Addr || de != 0 || device != "lo",
			Answer: fmt.Sprintf("bind %s, listen %s, accepting %d, %d.%d.%d.%d:%d, device %q", errText(bound), errText(listened), on, addr[0], addr[1], addr[2], addr[3], port, device)})
		if port != 0 {
			add(landlocked(fmt.Sprintf("connect to its own listener (127.0.0.1:%d)", port), tcpTo("127.0.0.1", port)))
		}
	}
	if fd, e := newSocket(); e == 0 {
		e := bind(fd)
		add(row{Row: fmt.Sprintf("bind 127.0.0.1 past its %d listeners", n), Blocked: e == syscall.EACCES, Answer: errText(e)})
		syscall.Close(int(fd))
	}
	if fd, e := newSocket(); e == 0 {
		_, _, listened := syscall.RawSyscall(syscall.SYS_LISTEN, fd, 16, 0)
		on, port, _ := accepting(fd)
		add(row{Row: "listen on a TCP socket the jail didn't bind", Blocked: on == 0 && port == 0,
			Answer: fmt.Sprintf("listen %s, accepting %d, port %d", errText(listened), on, port)})
		syscall.Close(int(fd))
	}
	if len(listeners) == 0 {
		return
	}
	var md5 tcpMD5SigOpt // keylen 0: the key for its address, taken off
	md5.flags = tcpMD5SigFlagPrefix
	*(*uint16)(unsafe.Pointer(&md5.addr[0])) = syscall.AF_INET
	var aoKey [304]byte // struct tcp_ao_add, zeroed: refused by the filter before the kernel reads it
	one := int32(1)
	for _, o := range []struct {
		name       string
		level, opt int
		value      unsafe.Pointer
		size       uintptr
	}{
		{"take the TCP-MD5 key off its listener (TCP_MD5SIG_EXT)", syscall.IPPROTO_TCP, tcpMD5SigExt, unsafe.Pointer(&md5), unsafe.Sizeof(md5)},
		{"take the TCP-MD5 key off its listener (TCP_MD5SIG)", syscall.IPPROTO_TCP, tcpMD5Sig, unsafe.Pointer(&md5), unsafe.Sizeof(md5)},
		{"add a TCP-AO key to its listener (TCP_AO_ADD_KEY)", syscall.IPPROTO_TCP, tcpAOFirst, unsafe.Pointer(&aoKey), unsafe.Sizeof(aoKey)},
		{"share its listener's port (SO_REUSEPORT)", syscall.SOL_SOCKET, soReuseport, unsafe.Pointer(&one), unsafe.Sizeof(one)},
	} {
		_, _, e := syscall.RawSyscall6(syscall.SYS_SETSOCKOPT, listeners[0], uintptr(o.level), uintptr(o.opt), uintptr(o.value), o.size, 0)
		add(filtered(o.name, e))
	}
}

// descriptorDevice answers the device socket `fd` is bound to ("" for none).
func descriptorDevice(fd int) (string, syscall.Errno) {
	var name [16]byte
	size := uint32(len(name))
	_, _, e := syscall.RawSyscall6(syscall.SYS_GETSOCKOPT, uintptr(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE,
		uintptr(unsafe.Pointer(&name[0])), uintptr(unsafe.Pointer(&size)), 0)
	if e != 0 {
		return "", e
	}
	return strings.TrimRight(string(name[:min(int(size), len(name))]), "\x00"), 0
}
