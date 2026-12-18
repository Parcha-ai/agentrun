//go:build linux

package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"
	"unsafe"
)

// The terminal's ioctls pane-tty tries: its foreground group (TIOCGPGRP) and its size (TIOCGWINSZ, TIOCSWINSZ).
const (
	tiocgpgrp  = 0x540f
	tiocgwinsz = 0x5413
	tiocswinsz = 0x5414
)

// ttyReady is what pane-tty prints on its terminal when it waits for the ^C its test types.
const ttyReady = "pane-tty: ready for ^C"

// ttyWait is how long pane-tty waits for a signal its terminal sends.
const ttyWait = 5 * time.Second

// cmdPaneTty is a pane's terminal probe, run as a pane's program on a terminal made outside the jail (a pane host's, a
// test's): it checks what a CLI drawing on its terminal needs, and prints them as JSON on that terminal. Its own
// terminal is its session's, it is the terminal's foreground group, /dev/tty opens, it reads and sets its size, a
// resize reaches it (SIGWINCH), and the ^C its caller types reaches it (SIGINT), with the jail living on. It exits 0
// only if every need was met.
func cmdPaneTty(args []string, stdout, stderr io.Writer) int {
	s, err := rowsStateNow()
	if err == nil {
		err = paneRowsRefused(s, false)
	}
	if err != nil {
		say(stderr, "pane-tty runs only under pane: %v", err)
		return exitUsage
	}
	if len(args) != 0 {
		say(stderr, "pane-tty takes no arguments")
		return exitUsage
	}
	sigs := make(chan os.Signal, 4)
	signal.Notify(sigs, syscall.SIGWINCH, syscall.SIGINT)
	var needs []row
	ioctl := func(req uintptr, arg unsafe.Pointer) syscall.Errno {
		_, _, e := syscall.Syscall(syscall.SYS_IOCTL, 0, req, uintptr(arg))
		return e
	}

	var termios [64]byte
	needs = append(needs, try("its stdin is a terminal", ioctl(tcgets, unsafe.Pointer(&termios[0]))))
	var sid int32
	e := ioctl(tiocgsid, unsafe.Pointer(&sid))
	own, _, _ := syscall.RawSyscall(syscall.SYS_GETSID, 0, 0, 0)
	if e == 0 && int(sid) != int(own) {
		e = syscall.EPERM
	}
	needs = append(needs, row{Row: "its terminal is its session's (TIOCGSID)", Blocked: e != 0, Answer: errText(e)})
	var pgrp int32
	e = ioctl(tiocgpgrp, unsafe.Pointer(&pgrp))
	if e == 0 && int(pgrp) != syscall.Getpgrp() {
		e = syscall.EPERM
	}
	needs = append(needs, row{Row: "it is its terminal's foreground group (TIOCGPGRP)", Blocked: e != 0, Answer: errText(e)})
	tty, err := syscall.Open("/dev/tty", syscall.O_RDWR|syscall.O_CLOEXEC, 0)
	if err == nil {
		syscall.Close(tty)
	}
	needs = append(needs, errRow("open /dev/tty", err))

	var size [4]uint16
	e = ioctl(tiocgwinsz, unsafe.Pointer(&size[0]))
	needs = append(needs, try("read its size (TIOCGWINSZ)", e))
	resized := row{Row: "a resize reaches it (SIGWINCH)", Blocked: true, Answer: "no SIGWINCH"}
	if e == 0 {
		bigger := size
		bigger[0]++
		if e := ioctl(tiocswinsz, unsafe.Pointer(&bigger[0])); e != 0 {
			resized.Answer = "TIOCSWINSZ: " + errText(e)
		} else if signalWithin(sigs, syscall.SIGWINCH) {
			resized = row{Row: resized.Row, Answer: "ok"}
		}
		ioctl(tiocswinsz, unsafe.Pointer(&size[0]))
		drainSignals(sigs)
	}
	needs = append(needs, resized)

	interrupted := row{Row: "the ^C typed on its terminal reaches it (SIGINT)", Blocked: true, Answer: "no SIGINT"}
	fmt.Fprintf(stdout, "%s\n", ttyReady)
	if signalWithin(sigs, syscall.SIGINT) {
		interrupted = row{Row: interrupted.Row, Answer: "ok"}
	}
	needs = append(needs, interrupted)

	ok := true
	for _, n := range needs {
		ok = ok && !n.Blocked
	}
	out, _ := json.Marshal(paneReport{Arch: native.name, OK: ok, Needs: needs})
	if _, err := fmt.Fprintf(stdout, "%s\n", out); err != nil || !ok {
		return 1
	}
	return 0
}

// signalWithin answers whether `want` arrives on sigs within ttyWait, past any other.
func signalWithin(sigs <-chan os.Signal, want os.Signal) bool {
	deadline := time.After(ttyWait)
	for {
		select {
		case got := <-sigs:
			if got == want {
				return true
			}
		case <-deadline:
			return false
		}
	}
}

// drainSignals empties sigs of what arrived already.
func drainSignals(sigs <-chan os.Signal) {
	for {
		select {
		case <-sigs:
		default:
			return
		}
	}
}
