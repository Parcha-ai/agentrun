//go:build linux

// A network-only pane (`agentrun-jail pane --network-only`): for a host that can't give a pane the jail (no Landlock,
// or neither signal tier: a kernel below 6.12 with no uid of the pane's own), where the pane's CLI would otherwise run
// with the runner's whole network. It holds the CLI's network alone, to its own services on loopback, with no Landlock:
//   - TCP sockets: the jail's, held to the loopback device, as in a held pane (pane_sockets.go answerSocket); every
//     other socket kind, bind, listen, accept, TCP Fast Open and io_uring refused by the pane's filter, as in any pane.
//   - connects: the filter hands each connect() to the jail too. The jail reads the address from the CLI's memory once,
//     takes the CLI's socket (pidfd_getfd), checks the address is loopback's (127.0.0.0/8, ::1 or ::ffff:127.0.0.0/8)
//     on one of the --connect ports, and connects the socket itself, to its own copy of that address. The kernel never
//     reads the CLI's memory for the connect, so the CLI can't change the address between the jail's check and the
//     call. Any other address, the cloud's metadata service among them, or another port, answers EACCES at once, as
//     Landlock's port rule does.
//   - the pane's end: SIGKILL to the jail's own descendants (killDescendants), never kill -1, which with no signal tier
//     would reach every process of the runner's uid.
//   - the jail itself: not dumpable, so no process of its uid reads or writes its memory or takes its descriptors.
//   - every other pane layer that needs no Landlock: the kept environment and descriptors, no capabilities, no_new_privs,
//     limits, the session, the subreaper, and the pane's filter.
//
// What it doesn't hold, and a pane with the jail does: files (the CLI reads and writes what the runner's uid may: the
// runner's keys in /proc/<runner>/environ and its files, and code an unconfined process of that uid runs later),
// and signals (it may signal the runner's processes). It stops a CLI told to fetch something, not one working to
// escape: a uid of its own (tier A) closes the rest.
//
// The gate refuses, and nothing runs, where it can't hold the network (no listener: seccomp refused, or a filter above
// with a listener of its own, EBUSY; Yama's ptrace_scope 2 or 3, where the jail can't read a connect's address or take
// its socket; no pidfd_getfd, below Linux 5.6). Its caller then runs the CLI without it and says so. Past the gate it
// fails closed: a connect the jail can't read, check or make is refused to the CLI, and a listener that fails ends the
// pane, as in a held pane.
package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

const (
	// The most connects the jail makes for one pane at once: the next waits, and the pane's calls with it.
	connectsAtOnce = 64
	// SECCOMP_IOCTL_NOTIF_ID_VALID, SECCOMP_IOW(2, __u64): whether a handed-over call's caller still waits on it.
	seccompIoctlNotifIDValid = 0x40082102
	// The longest address connect() takes (sizeof(struct sockaddr_storage)).
	sockaddrMax = 128
	afUnspec    = 0
)

// paneStep is one of a pane's layers: its name on the jail's lines, and what applies it.
type paneStep struct {
	name string
	run  func() (string, error)
}

// runPaneSteps applies `steps` in order and stops at the first that fails, as confinePane does.
func runPaneSteps(steps []paneStep) ([]layer, error) {
	var done []layer
	for _, s := range steps {
		detail, err := s.run()
		if err != nil {
			done = append(done, layer{Layer: s.name, Detail: err.Error()})
			return done, fmt.Errorf("%s: %w", s.name, err)
		}
		done = append(done, layer{Layer: s.name, OK: true, Detail: detail})
	}
	return done, nil
}

// confineNetworkOnly is confinePane for a network-only pane: every layer but Landlock, and a gate that asks only what
// holding its network needs. It never runs one without the hold.
func confineNetworkOnly(p panePolicy) (callerFd int, net paneNet, done []layer, warnings []string, err error) {
	callerFd, net = -1, netOnly
	done, err = runPaneSteps([]paneStep{
		{"user", refuseRoot},
		{"kept", func() (string, error) { return "", keptOpen(p.keepFds) }},
		{"parent", func() (string, error) { return endWithCaller(p.parent) }},
		{"gate", func() (string, error) {
			if why := listenerGate(); why != nil {
				return "", fmt.Errorf("a network-only pane's network can't be held here: %w", why)
			}
			if why := connectGate(); why != nil {
				return "", fmt.Errorf("a network-only pane's network can't be held here: %w", why)
			}
			var err error
			if callerFd, err = openPidfd(p.parent); err != nil {
				return "", fmt.Errorf("its caller: %w", err)
			}
			if now := os.Getppid(); now != p.parent {
				return "", fmt.Errorf("its caller, pid %d, went before the gate", p.parent)
			}
			abi := "none"
			if n, err := landlockABI(); err == nil {
				abi = strconv.Itoa(n)
			}
			nnp, _, _ := syscall.RawSyscall(syscall.SYS_PRCTL, 39, 0, 0) // PR_GET_NO_NEW_PRIVS
			return fmt.Sprintf("network only: no file or signal confinement (Landlock ABI %s unused, its caller's uid); kernel %s; no_new_privs at start %d; network: TCP held to loopback, connects to ports %v alone",
				abi, kernelRelease(), nnp, p.connect), nil
		}},
		{"dumpable", notDumpable},
		{"capabilities", dropCaps},
		{"threads", func() (string, error) { return capThreads(p.threads) }},
		{"session", func() (string, error) { return paneSession(p.keepFds) }},
		{"subreaper", func() (string, error) {
			if err := prctl(36, 1, 0, 0, 0); err != nil { // PR_SET_CHILD_SUBREAPER
				return "", err
			}
			return "the reaper of every process the pane starts", nil
		}},
		{"descriptors", func() (string, error) { return keepDescriptors(p.keepFds) }},
		{"limits", func() (string, error) { return paneLimits(p) }},
		{"no_new_privs", noNewPrivs},
	})
	return callerFd, net, done, nil, err
}

// connectGate answers why the jail can't make a pane's connects on this host, or nil where it can: it reads each
// connect's address from the CLI's memory (process_vm_readv) and takes its socket (pidfd_getfd), both of which Yama's
// ptrace_scope 2 and 3 refuse even to the CLI's own ancestor, and pidfd_getfd needs Linux 5.6.
func connectGate() error {
	if b, err := os.ReadFile("/proc/sys/kernel/yama/ptrace_scope"); err == nil {
		if n, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil && n >= 2 {
			return fmt.Errorf("Yama's ptrace_scope is %d: the jail can't read a pane's connects", n)
		}
	}
	self, err := openPidfd(os.Getpid())
	if err != nil {
		return fmt.Errorf("pidfd_open: %s", errnoName(err))
	}
	defer syscall.Close(self)
	fd, _, e := syscall.RawSyscall(sysno("pidfd_getfd"), uintptr(self), uintptr(self), 0)
	if e != 0 {
		return fmt.Errorf("pidfd_getfd: %s", errnoName(e))
	}
	syscall.Close(int(fd))
	return nil
}

// notDumpable makes the jail not dumpable: no process of its uid (the CLI's) may then read or write its memory
// (/proc/<pid>/mem) or take its descriptors, whatever Yama allows.
func notDumpable() (string, error) {
	if err := prctl(4, 0, 0, 0, 0); err != nil { // PR_SET_DUMPABLE
		return "", err
	}
	return "not dumpable", nil
}

// killDescendants sends SIGKILL to each child of the jail: the pane's processes, and every orphan of theirs it took in
// as their subreaper. Each is held by a pidfd and checked still the jail's child before the signal, so a pid that
// another process took after a child ended is never signaled. A grandchild becomes the jail's child once its parent is
// killed: reapPane calls this until no child is left.
func killDescendants() error {
	self := os.Getpid()
	for _, pid := range childrenOf(self) {
		fd, err := openPidfd(pid)
		if err != nil {
			continue // ended
		}
		if parent, ok := parentOf(pid); ok && parent == self {
			syscall.RawSyscall6(sysno("pidfd_send_signal"), uintptr(fd), uintptr(syscall.SIGKILL), 0, 0, 0, 0)
		}
		syscall.Close(fd)
	}
	return nil
}

// childrenOf is the children of process `pid` now, from each of its threads' children lists (a process's children are
// its threads'; an orphan it reaps is the child of one of them).
func childrenOf(pid int) []int {
	dir := "/proc/" + strconv.Itoa(pid) + "/task"
	tasks, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var pids []int
	for _, task := range tasks {
		list, err := os.ReadFile(dir + "/" + task.Name() + "/children")
		if err != nil {
			continue
		}
		for _, field := range strings.Fields(string(list)) {
			if n, err := strconv.Atoi(field); err == nil {
				pids = append(pids, n)
			}
		}
	}
	return pids
}

// parentOf is process `pid`'s parent, from /proc/<pid>/stat (read after the command's last ")"), or false once it is
// gone.
func parentOf(pid int) (int, bool) {
	stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, false
	}
	at := strings.LastIndexByte(string(stat), ')')
	if at < 0 {
		return 0, false
	}
	fields := strings.Fields(string(stat[at+1:]))
	if len(fields) < 2 {
		return 0, false
	}
	parent, err := strconv.Atoi(fields[1])
	return parent, err == nil
}

// groupOf is thread `tid`'s process (its thread group's leader), from /proc/<tid>/status.
func groupOf(tid int) (int, error) {
	status, err := os.ReadFile("/proc/" + strconv.Itoa(tid) + "/status")
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(status), "\n") {
		if rest, ok := strings.CutPrefix(line, "Tgid:"); ok {
			return strconv.Atoi(strings.TrimSpace(rest))
		}
	}
	return 0, fmt.Errorf("/proc/%d/status: no Tgid line", tid)
}

// answerConnect answers one connect() a network-only pane's filter handed the jail: the jail's own connect of the CLI's
// socket, to the jail's copy of the address, or the refusal. Nothing, when the caller went.
func answerConnect(listener int, n seccompNotif, ports []uint16, stderr io.Writer) {
	e, gone := connectFor(listener, n, ports, stderr)
	if gone {
		return
	}
	sendAnswer(listener, seccompNotifResp{id: n.id, errno: -int32(e)}, stderr)
}

// connectFor makes the connect a handed-over call asks for, when connectAllowed lets it, and answers its errno (0 when
// it connected); `gone` when its caller no longer waits on it.
func connectFor(listener int, n seccompNotif, ports []uint16, stderr io.Writer) (e syscall.Errno, gone bool) {
	if n.data.arch != native.audit || uint32(n.data.nr) != native.nums["connect"] {
		return syscall.EPERM, false
	}
	// connect(int fd, const struct sockaddr *addr, socklen_t addrlen): the kernel reads fd and addrlen as ints.
	fd, ptr, size := int32(n.data.args[0]), uintptr(n.data.args[1]), int32(n.data.args[2])
	if size < 2 || size > sockaddrMax {
		return syscall.EINVAL, false
	}
	addr := make([]byte, size)
	if e := readCaller(int(n.pid), ptr, addr); e != 0 {
		if e == syscall.ESRCH {
			return 0, true
		}
		if e != syscall.EFAULT {
			say(stderr, "pane: a connect's address could not be read (%v): refused", e)
			e = syscall.EPERM
		}
		return e, false
	}
	// Read from the caller, which still waits: its pid was never another process's.
	if !notifValid(listener, n.id) {
		return 0, true
	}
	if e := connectAllowed(addr, ports); e != 0 {
		return e, false
	}
	sock, e := callerSocket(listener, n, int(fd))
	if e != 0 {
		if e == syscall.ESRCH {
			return 0, true
		}
		if e != syscall.EBADF && e != syscall.ENOTSOCK {
			say(stderr, "pane: a connect's socket could not be taken (%v): refused", e)
		}
		return e, false
	}
	defer syscall.Close(sock)
	if e := heldTCP(sock); e != 0 {
		return e, false
	}
	_, _, e = syscall.Syscall(syscall.SYS_CONNECT, uintptr(sock), uintptr(unsafe.Pointer(&addr[0])), uintptr(size))
	return e, false
}

// readCaller fills `into` from process `pid`'s memory at `at`: EFAULT for an address it can't read whole, as connect
// itself answers.
func readCaller(pid int, at uintptr, into []byte) syscall.Errno {
	local := [2]uintptr{uintptr(unsafe.Pointer(&into[0])), uintptr(len(into))}
	remote := [2]uintptr{at, uintptr(len(into))}
	got, _, e := syscall.RawSyscall6(sysno("process_vm_readv"), uintptr(pid), uintptr(unsafe.Pointer(&local)), 1,
		uintptr(unsafe.Pointer(&remote)), 1, 0)
	if e != 0 {
		return e
	}
	if int(got) != len(into) {
		return syscall.EFAULT
	}
	return 0
}

// notifValid answers whether a handed-over call's caller still waits on it.
func notifValid(listener int, id uint64) bool {
	return ioctlPtr(listener, seccompIoctlNotifIDValid, unsafe.Pointer(&id)) == nil
}

// callerSocket takes descriptor `fd` of the caller of call `n` into the jail (the same open socket): ESRCH when the
// caller went.
func callerSocket(listener int, n seccompNotif, fd int) (int, syscall.Errno) {
	group, err := groupOf(int(n.pid))
	if err != nil {
		return -1, syscall.ESRCH
	}
	pidfd, err := openPidfd(group)
	if err != nil {
		return -1, syscall.ESRCH
	}
	defer syscall.Close(pidfd)
	// The caller still waits, so its thread group is the one read above and the pidfd holds it.
	if !notifValid(listener, n.id) {
		return -1, syscall.ESRCH
	}
	sock, _, e := syscall.RawSyscall(sysno("pidfd_getfd"), uintptr(pidfd), uintptr(fd), 0)
	if e != 0 {
		return -1, e
	}
	return int(sock), 0
}

// heldTCP refuses (EPERM) a socket that isn't a TCP socket the jail made: AF_INET or AF_INET6, a stream, TCP, bound to
// the loopback device. ENOTSOCK for a descriptor that is no socket, as connect answers.
func heldTCP(sock int) syscall.Errno {
	domain, err := syscall.GetsockoptInt(sock, syscall.SOL_SOCKET, syscall.SO_DOMAIN)
	if err != nil {
		return errnoOf(err)
	}
	kind, err := syscall.GetsockoptInt(sock, syscall.SOL_SOCKET, syscall.SO_TYPE)
	if err != nil {
		return errnoOf(err)
	}
	proto, err := syscall.GetsockoptInt(sock, syscall.SOL_SOCKET, syscall.SO_PROTOCOL)
	if err != nil {
		return errnoOf(err)
	}
	if (domain != afInet && domain != afInet6) || kind != syscall.SOCK_STREAM || proto != ipprotoTCP {
		return syscall.EPERM
	}
	var name [16]byte
	size := uint32(len(name))
	if _, _, e := syscall.RawSyscall6(syscall.SYS_GETSOCKOPT, uintptr(sock), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE,
		uintptr(unsafe.Pointer(&name[0])), uintptr(unsafe.Pointer(&size)), 0); e != 0 {
		return syscall.EPERM
	}
	if strings.TrimRight(string(name[:min(int(size), len(name))]), "\x00") != "lo" {
		return syscall.EPERM
	}
	return 0
}

// connectAllowed answers whether a network-only pane may connect to `addr` (a struct sockaddr as the CLI gave it): 0
// for loopback (127.0.0.0/8, ::1, or ::ffff: then 127.0.0.0/8) on one of `ports`, and for AF_UNSPEC (which only ends a
// socket's association); EACCES for any other address or port, as Landlock's port rule answers; EINVAL for an address
// too short for its family and EAFNOSUPPORT for another family, as connect itself answers.
func connectAllowed(addr []byte, ports []uint16) syscall.Errno {
	if len(addr) < 2 {
		return syscall.EINVAL
	}
	var ip netip.Addr
	switch binary.NativeEndian.Uint16(addr) {
	case afUnspec:
		return 0
	case afInet:
		if len(addr) < 16 { // sizeof(struct sockaddr_in)
			return syscall.EINVAL
		}
		ip = netip.AddrFrom4([4]byte(addr[4:8]))
	case afInet6:
		if len(addr) < 24 { // SIN6_LEN_RFC2133: struct sockaddr_in6 without its scope id
			return syscall.EINVAL
		}
		ip = netip.AddrFrom16([16]byte(addr[8:24])).Unmap()
	default:
		return syscall.EAFNOSUPPORT
	}
	if !ip.IsLoopback() {
		return syscall.EACCES
	}
	port := binary.BigEndian.Uint16(addr[2:4])
	for _, p := range ports {
		if p == port {
			return 0
		}
	}
	return syscall.EACCES
}
