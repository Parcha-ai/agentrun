//go:build linux

// A pane's listening sockets (`agentrun-jail pane --listen N`): for a CLI that won't start
// without listening on loopback (agy's language server binds 127.0.0.1 port 0, listens, and reads its port back), and
// that nothing connects to while it runs.
//
// The CLI never binds. Before it starts, the jail makes N listeners of its own: TCP on 127.0.0.1, held to the loopback
// device as every pane socket is (SO_BINDTODEVICE), each at a port the kernel picks, already listening. Each takes a
// connection from no peer: it requires a TCP-MD5 signature (RFC 2385, TCP_MD5SIG_EXT) from every address, under a
// random key the jail drops at once, so the kernel drops every SYN that reaches it, and no handshake completes. Nothing
// on the runner can connect to them: not the runner, not another pane, not any process of the runner's uid or another.
//
// The pane's filter hands the CLI's bind() to the jail, which answers the k-th bind of an IPv4 address (its address
// length: 16, an argument the kernel hands the jail) by putting its k-th listener at the descriptor bind() named
// (SECCOMP_ADDFD_FLAG_SETFD), in place of the CLI's socket, and answers 0. The jail reads nothing of the CLI: neither
// the address it asked for (a CLI the kernel started non-dumpable, an exec-only program, can't be read) nor anything
// else. A CLI that asks for port 0 and reads its port back (getsockname, which the kernel answers) can't tell. Every
// other bind (IPv6, whose link-local addresses would move a socket off the loopback device; past N) is EACCES, and
// Landlock handles TCP bind with no port granted besides. listen() answers 0 and never runs, so no socket the jail made
// for a connect ever listens; accept() and accept4() run as the kernel answers them, on a listener nothing reaches.
// setsockopt() refuses a TCP-MD5 or TCP-AO key (taking the listener's off would open it) and SO_REUSEPORT.
//
// The gate checks the host makes such a listener (CONFIG_TCP_MD5SIG); where it can't, it refuses with why, nothing
// runs, and the caller receives a setup error.
package main

import (
	"crypto/rand"
	"fmt"
	"io"
	"syscall"
	"unsafe"
)

const (
	// The most listening sockets a pane takes.
	paneMostListens = 8
	solSocket       = 1  // SOL_SOCKET
	soReuseport     = 15 // SO_REUSEPORT
	tcpMD5Sig       = 14 // TCP_MD5SIG
	tcpMD5SigExt    = 32 // TCP_MD5SIG_EXT
	// TCP_AO_ADD_KEY to TCP_AO_REPAIR (Linux 6.7): a TCP-AO key, which also signs a socket's segments.
	tcpAOFirst = 38
	tcpAOLast  = 42
	// TCP_MD5SIG_FLAG_PREFIX: the key covers tcpm_prefixlen bits of tcpm_addr (0: every address).
	tcpMD5SigFlagPrefix = 1
	tcpMD5SigMaxKeyLen  = 80
	// SECCOMP_ADDFD_FLAG_SETFD: install at the descriptor named, in place of what is there (as dup2).
	seccompAddfdFlagSetfd = 1
	// sizeof(struct sockaddr_in): the address length of an IPv4 bind.
	sockaddrInLen = 16
)

// tcpMD5Sig is struct tcp_md5sig (linux/tcp.h).
type tcpMD5SigOpt struct {
	addr      [128]byte // struct sockaddr_storage: its family alone, for a prefix of 0
	flags     uint8
	prefixlen uint8
	keylen    uint16
	ifindex   int32
	key       md5Key
}

// setMD5 sets a socket's TCP_MD5SIG_EXT: a variable so a test can answer as a kernel without CONFIG_TCP_MD5SIG does.
var setMD5 = func(fd int, opt unsafe.Pointer, size uintptr) syscall.Errno {
	_, _, e := syscall.RawSyscall6(syscall.SYS_SETSOCKOPT, uintptr(fd), syscall.IPPROTO_TCP, tcpMD5SigExt, uintptr(opt), size, 0)
	return e
}

// md5Key is a TCP-MD5 key.
type md5Key [tcpMD5SigMaxKeyLen]byte

func (k *md5Key) fill() error {
	_, err := rand.Read(k[:])
	return err
}

// sign makes socket `fd` sign what it sends any IPv4 peer under the key, and require the same of the peer: the kernel
// drops every segment that reaches it unsigned or signed under another key.
func (k *md5Key) sign(fd int) error {
	opt := tcpMD5SigOpt{flags: tcpMD5SigFlagPrefix, prefixlen: 0, keylen: tcpMD5SigMaxKeyLen, key: *k}
	*(*uint16)(unsafe.Pointer(&opt.addr[0])) = syscall.AF_INET
	e := setMD5(fd, unsafe.Pointer(&opt), unsafe.Sizeof(opt))
	opt.key = md5Key{}
	if e != 0 {
		return e
	}
	return nil
}

// paneListener makes one of a pane's listeners: TCP on 127.0.0.1 at a port the kernel picks, held to the loopback
// device, taking a connection only from a peer that signs with `key` (none: a random key dropped at once, so from no
// peer), listening, non-blocking and close-on-exec. It answers the descriptor and its port.
func paneListener(key *md5Key) (int, int, error) {
	if key == nil {
		key = new(md5Key)
		if err := key.fill(); err != nil {
			return -1, 0, err
		}
		defer func() { *key = md5Key{} }()
	}
	fd, err := loopbackSocket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_NONBLOCK, 0)
	if err != nil {
		return -1, 0, err
	}
	if err := key.sign(fd); err != nil {
		syscall.Close(fd)
		return -1, 0, fmt.Errorf("TCP_MD5SIG_EXT: %s", errnoName(err))
	}
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		syscall.Close(fd)
		return -1, 0, fmt.Errorf("bind 127.0.0.1: %s", errnoName(err))
	}
	if err := syscall.Listen(fd, syscall.SOMAXCONN); err != nil {
		syscall.Close(fd)
		return -1, 0, fmt.Errorf("listen: %s", errnoName(err))
	}
	sa, err := syscall.Getsockname(fd)
	in, ok := sa.(*syscall.SockaddrInet4)
	if err != nil || !ok {
		syscall.Close(fd)
		return -1, 0, fmt.Errorf("getsockname: %v", err)
	}
	return fd, in.Port, nil
}

// listenGate answers why this host can't make a pane's listeners, or nil where it can: it makes one, as the pane will.
func listenGate() error {
	fd, _, err := paneListener(nil)
	if err != nil {
		return fmt.Errorf("a listener no peer connects to: %w", err)
	}
	syscall.Close(fd)
	return nil
}

// paneListeners makes the pane's `n` listeners, on the jail's thread before its Landlock, which grants no bind. It
// answers them, and what the gate's step says.
func paneListeners(n int) ([]int, string, error) {
	var fds, ports []int
	for range n {
		fd, port, err := paneListener(nil)
		if err != nil {
			for _, made := range fds {
				syscall.Close(made)
			}
			return nil, "", err
		}
		fds, ports = append(fds, fd), append(ports, port)
	}
	return fds, fmt.Sprintf("%d on 127.0.0.1, ports %v, held to loopback, each taking a connection from no peer (a TCP-MD5 key nobody holds)", n, ports), nil
}

// answerBind answers a listening pane's bind(): the k-th of an IPv4 address takes the jail's k-th listener, put at the
// descriptor it named in place of the CLI's socket, and answers 0; any other bind is EACCES. `listening` is what is
// left of the jail's listeners: one is taken once it is in the CLI's table.
func answerBind(listener int, n seccompNotif, listening *[]int, stderr io.Writer) {
	// bind() takes an int descriptor and a socklen_t: the kernel reads each one's low 32 bits.
	fd, size := int32(n.data.args[0]), uint32(n.data.args[2])
	if n.data.arch != native.audit || uint32(n.data.nr) != native.nums["bind"] || fd < 0 || size != sockaddrInLen || len(*listening) == 0 {
		refuseCall(listener, n.id, syscall.EACCES, stderr)
		return
	}
	src := (*listening)[0]
	// The CLI's socket made close-on-exec by socket()'s flags, as a CLI's runtime asks (Go's, Node's): its listener is.
	add := seccompNotifAddfd{id: n.id, flags: seccompAddfdFlagSetfd, srcfd: uint32(src), newfd: uint32(fd), newfdFlags: syscall.O_CLOEXEC}
	var err error
	for {
		_, err = ioctlValue(listener, seccompIoctlNotifAddfd, unsafe.Pointer(&add))
		if err != syscall.EINTR {
			break
		}
	}
	if err == syscall.ENOENT { // the call is gone: the listener stays the jail's, for the next bind
		return
	}
	if err != nil {
		refuseCall(listener, n.id, errnoOf(err), stderr)
		return
	}
	syscall.Close(src)
	*listening = (*listening)[1:]
	sendAnswer(listener, seccompNotifResp{id: n.id, val: 0}, stderr)
}
