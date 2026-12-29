//go:build linux

// A CLI that is a server to its caller (`agentrun-jail pane --network-only --serve FD`): one that takes its work over HTTP
// on a loopback port (OpenCode's `serve`), from the process that started the jail and from no other.
//
// The CLI gets one listener, made and answered to its first bind() as a --listen one is (pane_listen.go): on 127.0.0.1,
// held to the loopback device, at a port the kernel picks, and requiring a TCP-MD5 signature of every peer. Here the jail
// keeps that listener's random key, in its own memory, and is the one process that signs with it. FD is its caller's: one
// end of a UNIX socket pair the caller made (the kernel says who made it, SO_PEERCRED) and the CLI never gets. For each
// connection the caller asks for on it, the jail opens a socket, signs it, connects it to the listener, and hands the
// connected socket over (SCM_RIGHTS). The jail reads and relays nothing of what goes over it.
//
// So what keeps every other process of the machine off that port is the kernel: it drops a SYN with no signature, or
// another key's, before any handshake, whatever the uid of its sender, and the CLI never hears of it. What can still get
// in is what can already read the caller: a process that may ptrace it or the jail (its own uid, unconfined, or root).
// The CLI can't: it holds neither FD nor the key, may not connect to its own port (Landlock), and the filter refuses it a
// key of its own (setsockopt). A server's own password is a second lock, and its caller's to keep.
//
// FD speaks what a Node parent's `ipc` stdio does (child_process: a JSON message a line), so a Node caller asks with
// child.send({connect: N}) and gets a net.Socket with the message {connect: N}; or, where no connection could be made,
// the message {connect: N, error: WHY} alone.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"syscall"
	"time"
)

// callerDoor is a --serve pane's one way in.
type callerDoor struct {
	fd   int // its caller's requests
	port int // the CLI's listener, once made
	key  md5Key
}

const (
	// The longest a connection to the CLI's listener takes: its queue full, with a CLI that accepts none.
	serveConnectWait = 10 * time.Second
	// The longest request line: a request is a short one.
	serveLongestLine = 4096
	soDomain         = 39 // SO_DOMAIN
)

// check refuses an FD that isn't an end of a stream socket pair `caller` made: the kernel keeps, for each end of a pair,
// the process that made it.
func (d *callerDoor) check(caller int) error {
	domain, err := syscall.GetsockoptInt(d.fd, syscall.SOL_SOCKET, soDomain)
	if err != nil {
		return fmt.Errorf("--serve %d: %s", d.fd, errnoName(err))
	}
	kind, err := syscall.GetsockoptInt(d.fd, syscall.SOL_SOCKET, syscall.SO_TYPE)
	if err != nil || domain != syscall.AF_UNIX || kind != syscall.SOCK_STREAM {
		return fmt.Errorf("--serve %d is not a UNIX stream socket", d.fd)
	}
	peer, err := syscall.GetsockoptUcred(d.fd, syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	if err != nil {
		return fmt.Errorf("--serve %d: whose it is: %s", d.fd, errnoName(err))
	}
	if int(peer.Pid) != caller {
		return fmt.Errorf("--serve %d is not a socket pair of the caller's: pid %d made it, not %d", d.fd, peer.Pid, caller)
	}
	return syscall.SetNonblock(d.fd, false)
}

// listener makes the CLI's one listener, under the key the jail keeps.
func (d *callerDoor) listener() ([]int, string, error) {
	if err := d.key.fill(); err != nil {
		return nil, "", err
	}
	fd, port, err := paneListener(&d.key)
	if err != nil {
		return nil, "", err
	}
	d.port = port
	return []int{fd}, fmt.Sprintf("1 on 127.0.0.1, port %d, held to loopback, taking a connection from its caller alone (a TCP-MD5 key the jail keeps)", port), nil
}

// open connects a signed socket to the CLI's listener. Only on a thread outside the pane's Landlock, which grants the
// port to nobody: any goroutine's but main's.
func (d *callerDoor) open() (int, error) {
	fd, err := loopbackSocket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		return -1, err
	}
	if err = d.key.sign(fd); err == nil {
		err = connectWithin(fd, d.port, serveConnectWait)
	}
	if err != nil {
		syscall.Close(fd)
		return -1, err
	}
	return fd, nil
}

func connectWithin(fd, port int, wait time.Duration) error {
	limit, none := syscall.NsecToTimeval(wait.Nanoseconds()), syscall.Timeval{}
	if err := syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_SNDTIMEO, &limit); err != nil {
		return err
	}
	for {
		err := syscall.Connect(fd, &syscall.SockaddrInet4{Port: port, Addr: [4]byte{127, 0, 0, 1}})
		if err == syscall.EINTR { // the handshake goes on: asked again, connect waits for it
			continue
		}
		if err == syscall.EINPROGRESS || err == syscall.EALREADY { // the wait ran out
			return syscall.ETIMEDOUT
		}
		if err != nil {
			return err
		}
		return syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_SNDTIMEO, &none)
	}
}

// serve answers its caller's requests, one at a time, until the caller closes its end or says what is no message. The
// pane goes on without it: no other connection is made then.
func (d *callerDoor) serve(stderr io.Writer) {
	defer syscall.Close(d.fd)
	lines := bufio.NewScanner(fdReader(d.fd))
	lines.Buffer(nil, serveLongestLine)
	for lines.Scan() {
		var asked struct {
			Connect *uint64 `json:"connect"`
		}
		if err := json.Unmarshal(lines.Bytes(), &asked); err != nil {
			say(stderr, "pane: --serve %d: what its caller sent is not a message: no connection is made from here on", d.fd)
			return
		}
		if asked.Connect == nil { // Node's own word that it took the last socket
			continue
		}
		if err := d.answer(*asked.Connect); err != nil {
			say(stderr, "pane: --serve %d: a connection was not handed over (%v): none is made from here on", d.fd, err)
			return
		}
	}
	if err := lines.Err(); err != nil {
		say(stderr, "pane: --serve %d: %v: no connection is made from here on", d.fd, err)
	}
}

// answer sends one request its connection, or why there is none.
func (d *callerDoor) answer(id uint64) error {
	type reply struct {
		Connect uint64 `json:"connect"`
		Error   string `json:"error,omitempty"`
	}
	fd, err := d.open()
	if err != nil {
		return sendLine(d.fd, reply{id, errnoName(err)}, -1)
	}
	defer syscall.Close(fd)
	return sendLine(d.fd, struct {
		Cmd  string `json:"cmd"`
		Type string `json:"type"`
		Msg  reply  `json:"msg"`
	}{"NODE_HANDLE", "net.Socket", reply{Connect: id}}, fd)
}

// sendLine writes `message` as one line to `to`, with descriptor `pass` (-1: none) on its first byte.
func sendLine(to int, message any, pass int) error {
	line, err := json.Marshal(message)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	var rights []byte
	if pass >= 0 {
		rights = syscall.UnixRights(pass)
	}
	for len(line) > 0 {
		n, err := syscall.SendmsgN(to, line, rights, nil, syscall.MSG_NOSIGNAL)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return errors.New(errnoName(err))
		}
		line, rights = line[n:], nil
	}
	return nil
}

// fdReader reads a blocking descriptor.
type fdReader int

func (r fdReader) Read(p []byte) (int, error) {
	for {
		n, err := syscall.Read(int(r), p)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return 0, err
		}
		if n == 0 && len(p) > 0 {
			return 0, io.EOF
		}
		return n, nil
	}
}
