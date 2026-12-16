//go:build linux

// A pane's TCP sockets, made by the jail and held to the loopback device.
//
// Landlock's network rule is by port, for any address: alone, a pane's ports would reach another host listening on the
// same numbers, and the runner's own addresses that aren't loopback. The pane's filter hands each socket() it lets
// through to the jail (SECCOMP_RET_USER_NOTIF), which makes the socket itself, binds it to the loopback device
// (SO_BINDTODEVICE), and installs it in the CLI (SECCOMP_IOCTL_NOTIF_ADDFD), then answers socket() with its number
// (SECCOMP_IOCTL_NOTIF_SEND). Never in one step with SECCOMP_ADDFD_FLAG_SEND: that marks the call answered before the
// CLI has installed the descriptor, and a signal to the jail's thread in its ioctl takes the descriptor back while the
// CLI is already woken, so socket() answered 0, a descriptor the CLI holds (its stdin). socket()'s arguments are integers the kernel hands the jail, so there is no memory the CLI
// could change between the jail's check and the call. A held socket's packets go to loopback alone: a connect to any
// other address gets no answer. Landlock's port rule still holds every connect.
//
// What keeps a socket on loopback is two things together. An unprivileged process can't change or clear the device
// binding itself (setsockopt SO_BINDTODEVICE answers EPERM without CAP_NET_RAW). And it can't bind the socket: an IPv6
// bind to a link-local address with a scope id moves its device to that interface, and the pane's filter (bind, EPERM)
// and Landlock (no BIND_TCP port) both refuse bind. "Loopback" is whatever addresses the host puts on lo.
//
// The jail needs nothing new for this: no capability, and calls Linux 5.19 has (a pane needs 6.7 for Landlock's TCP
// rule). A host that won't give the jail its listener, or a socket bound to loopback (a container profile without
// seccomp(), a filter above the jail with a listener of its own: EBUSY), keeps every other layer and the pane's network
// as Landlock's port rule alone holds it, TCP to its ports at any address; the gate says so (listenerGate). Past the
// gate every step fails closed: a pane-child that can't hand its listener over refuses the pane, a socket the jail
// can't make or bind is refused to the CLI with that error, and a listener that fails while the pane runs is closed,
// so the CLI's socket() is ENOSYS from then on, and ends the pane (exit 126).
package main

import (
	"errors"
	"fmt"
	"io"
	"runtime"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

// What the kernel hands a seccomp listener, and the answers it takes (linux/seccomp.h: seccomp_notif, seccomp_data,
// seccomp_notif_resp, seccomp_notif_addfd), with their ioctls and the flags these use.
type seccompData struct {
	nr   int32
	arch uint32
	ip   uint64
	args [6]uint64
}

type seccompNotif struct {
	id    uint64
	pid   uint32
	flags uint32
	data  seccompData
}

type seccompNotifResp struct {
	id    uint64
	val   int64
	errno int32
	flags uint32
}

type seccompNotifAddfd struct {
	id         uint64
	flags      uint32
	srcfd      uint32
	newfd      uint32
	newfdFlags uint32
}

const (
	retUserNotif                 = 0x7fc00000 // SECCOMP_RET_USER_NOTIF
	seccompFilterFlagNewListener = 1 << 3     // SECCOMP_FILTER_FLAG_NEW_LISTENER
	// SECCOMP_FILTER_FLAG_WAIT_KILLABLE_RECV (Linux 5.19): once the jail has taken a call, only a fatal signal wakes
	// its caller, so a CLI's socket() never ends in EINTR while the jail makes its socket.
	seccompFilterFlagWaitKillableRecv = 1 << 5
	seccompIoctlNotifRecv             = 0xc0502100 // SECCOMP_IOWR(0, struct seccomp_notif)
	seccompIoctlNotifSend             = 0xc0182101 // SECCOMP_IOWR(1, struct seccomp_notif_resp)
	seccompIoctlNotifAddfd            = 0x40182103 // SECCOMP_IOW(3, struct seccomp_notif_addfd)
	// The longest pane-child takes to hand its listener over before the jail gives up on it.
	listenerWait = 15 * time.Second
)

// installListener loads `ins` on this thread, as installFilter does, with SECCOMP_FILTER_FLAG_NEW_LISTENER and `flags`,
// and gives the listener the kernel hands back.
func installListener(ins []insn, flags uintptr) (int, error) {
	prog := sockFprog{len: uint16(len(ins)), filter: &ins[0]}
	fd, _, e := syscall.RawSyscall(sysno("seccomp"), 1, seccompFilterFlagNewListener|flags, uintptr(unsafe.Pointer(&prog)))
	if e != 0 {
		return -1, e
	}
	return int(fd), nil
}

// listenerGate answers why this host can't hold a pane's sockets to loopback, or nil where it can: it loads a listener,
// as pane-child will (with no_new_privs, SECCOMP_FILTER_FLAG_NEW_LISTENER and WAIT_KILLABLE_RECV), on a thread of its
// own that ends with the check, so nothing else here is filtered; and makes one socket as answerSocket does.
func listenerGate() error {
	done := make(chan error, 1)
	go func() {
		// Never unlocked: the thread ends with this goroutine, and its no_new_privs and filter with it. Go starts no
		// thread from a locked one (its template thread does), so nothing inherits them.
		runtime.LockOSThread()
		err := prctl(38, 1, 0, 0, 0) // PR_SET_NO_NEW_PRIVS, this thread's alone
		if err == nil {
			var fd int
			if fd, err = installListener([]insn{{Code: bpfRet, K: retAllow}}, seccompFilterFlagWaitKillableRecv); err == nil {
				syscall.Close(fd)
			}
		}
		done <- err
	}()
	if err := <-done; err != nil {
		return fmt.Errorf("the sockets' listener: %s", errnoName(err))
	}
	fd, err := loopbackSocket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		return fmt.Errorf("a socket held to loopback: %s", errnoName(err))
	}
	syscall.Close(fd)
	return nil
}

// errnoName is an error with its errno's name, as the gate line says it ("EBUSY: device or resource busy").
func errnoName(err error) string {
	var e syscall.Errno
	if !errors.As(err, &e) {
		return err.Error()
	}
	names := map[syscall.Errno]string{syscall.EPERM: "EPERM", syscall.EACCES: "EACCES", syscall.EBUSY: "EBUSY",
		syscall.EINVAL: "EINVAL", syscall.ENOSYS: "ENOSYS", syscall.EFAULT: "EFAULT", syscall.ENOMEM: "ENOMEM",
		syscall.ENODEV: "ENODEV", syscall.ENOPROTOOPT: "ENOPROTOOPT", syscall.EAFNOSUPPORT: "EAFNOSUPPORT"}
	if name, ok := names[e]; ok {
		return name + ": " + e.Error()
	}
	return fmt.Sprintf("errno %d: %s", int(e), e.Error())
}

func ioctlPtr(fd int, req uintptr, arg unsafe.Pointer) error {
	_, err := ioctlValue(fd, req, arg)
	return err
}

// ioctlValue is ioctlPtr with the ioctl's answer (NOTIF_ADDFD's: the descriptor's number in the CLI).
func ioctlValue(fd int, req uintptr, arg unsafe.Pointer) (uintptr, error) {
	r, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), req, uintptr(arg))
	if e != 0 {
		return 0, e
	}
	return r, nil
}

// startPaneChild starts `jail pane-child` running `program` with `env` and the descriptor table `files` (childFiles).
// Held (netHeld, netOnly), it takes the listener for its filter's sockets from it, and serves that listener for the life of the jail: if the listener doesn't come, the child is killed
// and nothing runs, and `died` closes if the listener fails while the pane runs (the pane must end then: reapPane). By
// the port rule (netPortRule), the child's filter allows TCP sockets, and `died` never closes. The child dies with this
// thread (SIGKILL).
func startPaneChild(jail string, program, env []string, files []uintptr, net paneNet, listening []int, guardData bool, stderr io.Writer) (child int, died <-chan struct{}, err error) {
	// Carry the reaper's choice across exec independently of the numeric address-space limit.
	prefix := []string{jail, "pane-child"}
	if guardData {
		prefix = append(prefix, "--guard-data")
	}
	if net == netPortRule {
		child, err = syscall.ForkExec(jail, append(append(prefix, "--port-rule", "--"), program...), &syscall.ProcAttr{
			Env:   env,
			Files: files,
			Sys:   &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL},
		})
		if err != nil {
			return -1, nil, err
		}
		return child, nil, nil
	}
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_SEQPACKET|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return -1, nil, fmt.Errorf("the sockets' handover: %w", err)
	}
	defer syscall.Close(pair[0])
	handover := len(files)
	files = append(append([]uintptr{}, files...), uintptr(pair[1]))
	mode := []string{"--sockets", strconv.Itoa(handover)}
	if net.networkOnly() {
		mode[0] = "--network-only"
	}
	if net.listening() {
		mode = append(mode, "--listening")
	}
	child, err = syscall.ForkExec(jail, append(append(append(prefix, mode...), "--"), program...), &syscall.ProcAttr{
		Env:   env,
		Files: files,
		Sys:   &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL},
	})
	syscall.Close(pair[1])
	if err != nil {
		return -1, nil, err
	}
	listener, err := receiveListener(pair[0])
	if err != nil {
		syscall.Kill(child, syscall.SIGKILL)
		return -1, nil, fmt.Errorf("the pane's sockets: %w", err)
	}
	ended := make(chan struct{})
	go servePaneSockets(listener, listening, stderr, ended)
	return child, ended, nil
}

// receiveListener takes the one descriptor a message on `fd` carries, within listenerWait. A pane-child that ends first
// (refusing, or killed) closes its end, and the read answers nothing.
func receiveListener(fd int) (int, error) {
	tv := syscall.NsecToTimeval(listenerWait.Nanoseconds())
	if err := syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv); err != nil {
		return -1, err
	}
	buf, oob := make([]byte, 1), make([]byte, syscall.CmsgSpace(4))
	for {
		_, oobn, _, _, err := syscall.Recvmsg(fd, buf, oob, syscall.MSG_CMSG_CLOEXEC)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return -1, err
		}
		msgs, err := syscall.ParseSocketControlMessage(oob[:oobn])
		if err != nil || len(msgs) != 1 {
			return -1, errors.New("pane-child sent no listener")
		}
		fds, err := syscall.ParseUnixRights(&msgs[0])
		if err != nil || len(fds) != 1 {
			for _, f := range fds {
				syscall.Close(f)
			}
			return -1, errors.New("pane-child sent no listener")
		}
		return fds[0], nil
	}
}

// sendListener is pane-child's half: the listener to the jail on `handover`, then both closed, before the exec.
func sendListener(handover, listener int) error {
	err := syscall.Sendmsg(handover, []byte{0}, syscall.UnixRights(listener), nil, 0)
	syscall.Close(listener)
	syscall.Close(handover)
	return err
}

// servePaneSockets answers each call the pane's filter hands the jail, one at a time, for the life of the jail. If the
// listener fails, it closes it, so every socket() the filter hands over from then on is ENOSYS (the kernel's answer
// for a filter with no listener), and closes `died`. Each pane has its own jail and its own listener: a pane's sockets
// wait on its own calls alone.
func servePaneSockets(listener int, listening []int, stderr io.Writer, died chan<- struct{}) {
	for {
		var n seccompNotif
		if err := ioctlPtr(listener, seccompIoctlNotifRecv, unsafe.Pointer(&n)); err != nil {
			if err == syscall.EINTR || err == syscall.ENOENT { // ENOENT: the caller went before the jail took the call
				continue
			}
			syscall.Close(listener)
			say(stderr, "pane: the sockets' listener failed (%v): the pane ends", err)
			close(died)
			return
		}
		if n.data.arch == native.audit && uint32(n.data.nr) == native.nums["bind"] {
			answerBind(listener, n, &listening, stderr)
			continue
		}
		answerSocket(listener, n, stderr)
	}
}

// answerSocket answers one handed-over call: a socket() the pane's filter lets through (paneSocketAllowed, checked
// again here), made here, held to loopback and installed as its answer; anything else EPERM.
func answerSocket(listener int, n seccompNotif, stderr io.Writer) {
	// socket() takes ints: the kernel reads each argument's low 32 bits, as the filter does.
	family, kind, proto := uint32(n.data.args[0]), uint32(n.data.args[1]), uint32(n.data.args[2])
	if n.data.arch != native.audit || uint32(n.data.nr) != native.nums["socket"] || !paneSocketAllowed(family, kind, proto) {
		refuseCall(listener, n.id, syscall.EPERM, stderr)
		return
	}
	fd, err := loopbackSocket(int(family), int(kind), int(proto))
	if err != nil {
		refuseCall(listener, n.id, errnoOf(err), stderr)
		return
	}
	defer syscall.Close(fd)
	var flags uint32
	if kind&syscall.SOCK_CLOEXEC != 0 {
		flags = syscall.O_CLOEXEC
	}
	// Installed first, then answered with its number: the call stays unanswered until the answer, so an ioctl a signal
	// interrupted is taken again whole (EINTR here; SA_RESTART restarts it in the kernel). An install the CLI already
	// took answers its number, never a second descriptor.
	add := seccompNotifAddfd{id: n.id, srcfd: uint32(fd), newfdFlags: flags}
	var got uintptr
	for {
		got, err = ioctlValue(listener, seccompIoctlNotifAddfd, unsafe.Pointer(&add))
		if err != syscall.EINTR {
			break
		}
	}
	if err == syscall.ENOENT { // the call is gone (its caller ended, or a signal interrupted it): nothing to answer
		return
	}
	if err != nil {
		refuseCall(listener, n.id, errnoOf(err), stderr)
		return
	}
	sendAnswer(listener, seccompNotifResp{id: n.id, val: int64(got)}, stderr) // ENOENT: the caller ended with the descriptor
}

// loopbackSocket makes the socket a pane's call asked for, close-on-exec here whatever it asked, bound to the
// loopback device.
func loopbackSocket(family, kind, proto int) (int, error) {
	fd, err := syscall.Socket(family, kind|syscall.SOCK_CLOEXEC, proto)
	if err != nil {
		return -1, err
	}
	if err := syscall.SetsockoptString(fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, "lo"); err != nil {
		syscall.Close(fd)
		return -1, err
	}
	return fd, nil
}

// paneSocketAllowed is the pane filter's socket rule (paneFilter's "check socket"): AF_INET or AF_INET6, SOCK_STREAM
// with no type bits but its flags, and protocol 0 or IPPROTO_TCP.
func paneSocketAllowed(family, kind, proto uint32) bool {
	return (family == afInet || family == afInet6) && kind&sockOther == 0 && kind&sockStream != 0 &&
		(proto == 0 || proto == ipprotoTCP)
}

func refuseCall(listener int, id uint64, e syscall.Errno, stderr io.Writer) {
	sendAnswer(listener, seccompNotifResp{id: id, errno: -int32(e)}, stderr)
}

// notifSend is NOTIF_SEND: a variable so a test can answer as the kernel does when a signal comes first.
var notifSend = func(listener int, resp *seccompNotifResp) error {
	return ioctlPtr(listener, seccompIoctlNotifSend, unsafe.Pointer(resp))
}

// sendAnswer sends a handed-over call its answer. NOTIF_SEND takes the listener's lock interruptibly, so a signal can
// end it with EINTR before anything was sent: it is sent again until the kernel takes it. ENOENT is a caller already
// gone. Any other error leaves the caller waiting on an answer nobody will send, so it is said.
func sendAnswer(listener int, resp seccompNotifResp, stderr io.Writer) {
	for {
		err := notifSend(listener, &resp)
		if err == syscall.EINTR {
			continue
		}
		if err != nil && err != syscall.ENOENT {
			say(stderr, "pane: a socket() call was not answered (%v): it waits until the pane ends", err)
		}
		return
	}
}

func errnoOf(err error) syscall.Errno {
	var e syscall.Errno
	if errors.As(err, &e) {
		return e
	}
	return syscall.EPERM
}

// childHandover parses pane-child's `--sockets FD --` prefix (held: the descriptor it hands its listener over on), its
// `--network-only FD --` (the same for a network-only pane), that with `--listening`
// before the `--` (a pane whose bind() the jail answers with its listeners, pane_listen.go), or its
// `--port-rule --` (no listener: -1).
func childHandover(args []string) (int, paneNet, []string, bool) {
	if len(args) >= 2 && args[0] == "--port-rule" && args[1] == "--" {
		return -1, netPortRule, args[2:], true
	}
	if len(args) < 3 || (args[0] != "--sockets" && args[0] != "--network-only") {
		return -1, 0, nil, false
	}
	fd, err := strconv.Atoi(args[1])
	if err != nil || fd < 3 {
		return -1, 0, nil, false
	}
	net, rest := netHeld, args[2:]
	if args[0] == "--network-only" {
		net = netOnly
	}
	if rest[0] == "--listening" {
		if net == netOnly {
			net = netListening
		} else {
			net = netHeldListening
		}
		rest = rest[1:]
	}
	if len(rest) == 0 || rest[0] != "--" {
		return -1, 0, nil, false
	}
	return fd, net, rest[1:], true
}
