//go:build linux

package main

import (
	"bytes"
	"io"
	"os"
	"strconv"
	"time"
)

func validTerminalSession(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

// outsidePane keeps the single-terminal gate unless the runner explicitly groups
// terminals. A session names one reservation, never an account shared across runs.
func (p panePolicy) outsidePane(uid int) ([]int, error) {
	for attempt := 0; ; attempt++ {
		others, err := otherProcessesOf(uid, os.Getpid())
		if err != nil || p.terminalSession == "" || len(others) == 0 {
			return others, err
		}
		self, err := os.Stat("/proc/self/exe")
		if err != nil {
			return nil, err
		}
		outside := others[:0]
		for _, pid := range others {
			if !p.terminalProcess(pid, self) {
				outside = append(outside, pid)
			}
		}
		if len(outside) == 0 || attempt == 5 {
			return outside, nil
		}
		// A concurrent launch may be between changing account and exec, or a
		// terminal may have just exited. Require a fresh, complete check.
		time.Sleep(10 * time.Millisecond)
	}
}

// The id is public. Trust only a sibling jail started directly by our verified
// parent, and processes still below that jail. An unreadable chain never matches.
func (p panePolicy) terminalProcess(pid int, self os.FileInfo) bool {
	for depth := 0; depth < 128 && pid > 1; depth++ {
		parent, ok := parentOf(pid)
		if !ok {
			return false
		}
		if parent != p.parent {
			pid = parent
			continue
		}
		dir := "/proc/" + strconv.Itoa(pid)
		exe, err := os.Stat(dir + "/exe")
		if err != nil || !os.SameFile(self, exe) {
			return false
		}
		f, err := os.Open(dir + "/cmdline")
		if err != nil {
			return false
		}
		defer f.Close()
		args, err := io.ReadAll(io.LimitReader(f, 8192))
		_, flags, found := bytes.Cut(args, []byte{0})
		return err == nil && found && bytes.HasPrefix(flags, []byte("pane\x00--terminal-session\x00"+p.terminalSession+"\x00"))
	}
	return false
}
