//go:build linux

// Command agentrun-jail starts a codemode script's host confined, on the runner, with no keys, no network and no way
// to reach another process:
//
//	agentrun-jail exec --parent PID [--read PATH]... [--cpu SECONDS] [--memory BYTES] [--data BYTES] [--files N] [--threads N] [--group-leader-ok] [--unix-pairs] [--threads-hard-ok] [--hold-stops] -- PROGRAM [ARGS...]
//
// On one locked thread it refuses uid 0 and mixed ids, has the kernel kill it when its caller goes (--parent, the
// caller's own pid: if that is no longer its parent, the caller is gone and nothing runs), drops every capability, caps
// the uid's tasks (RLIMIT_NPROC at the kernel's count plus --threads, 1 to 65536), starts a session of its own, marks
// every descriptor above 2 close-on-exec, sets its limits (CPU time always: --cpu, 900 s by default, 1 to 86400; no
// core, file writes, locked memory, real-time or raised priority, or POSIX message queues), sets no_new_privs, confines
// the file system with Landlock (read and execute beneath the --read paths, nothing else), loads a seccomp filter
// (filter.go), and then execs PROGRAM with an empty environment. It refuses, in words and with exit 126, when any layer
// fails: nothing runs half-confined. What stays reachable: a path's metadata (stat: names, sizes and times, never
// contents), and the program's own stdio. The parent-death signal holds for a program inside its engine; one past it
// can drop it (an exec from another thread), and its CPU limit then ends it if it loops.
//
// Four flags fit it to a program its caller can't start as a script host is started, a code-mode host (the Codex
// adapter's wrapper, which passes all four): --group-leader-ok runs a program its caller made a process-group leader
// of its own (setsid then answers EPERM) in its caller's session, only with no controlling terminal, its filter
// refusing TIOCSTI and TIOCLINUX; --unix-pairs lets its filter make an AF_UNIX socketpair, and no socket of any other
// kind; --threads-hard-ok holds RLIMIT_NPROC to the hard limit in force where the uid's tasks plus --threads pass it
// (which an unprivileged jail can't raise), where without it the jail refuses; --hold-stops starts it with SIGTERM,
// SIGINT and SIGHUP blocked (holdStops). A probe takes that flag and changes nothing for it.
//
//	agentrun-jail probe [--victim PID] [--secret PATH] [--scratch DIR] [exec's limits and flags]
//
// applies the same layers to itself (with exec's limits and flags as given, and rows for --group-leader-ok, --unix-pairs
// and the host's memory), execs itself as exec execs a program, tries each reach a script must not have
// (rows.go) against the victim (by default its parent: the server that asks), and prints what held as JSON; it exits
// 0 only if every layer held, every reach was blocked, and its report was written (to a pipe or a terminal).
//
//	agentrun-jail pane --parent PID [--pane-uid UID] [--read PATH]... [--write PATH]... [--connect PORT]... -- PROGRAM [ARGS...]
//
// confines a coding CLI that runs for hours, starts its own processes, writes its folders and reaches its own ports:
// pane.go. pane-rows is its probe, run as the program of a pane; pane-tty, its probe of a terminal made outside it.
//
// Unlike agentrun-runas beside it, this binary has no file capabilities and every uid may run it: a run's process
// starts it, whatever uid that run has. Build with CGO_ENABLED=0.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"unsafe"
)

const (
	exitRefused = 126
	exitUsage   = 2

	// Memory, by RLIMIT_DATA (--data): the program's private writable mappings, counted as they are mapped or made
	// writable (Linux 4.7 on), so V8's PROT_NONE reservations (a WebAssembly memory's whole range, the heap's and the
	// pointer cage's) count nothing until pages in them are made writable, while what the program writes to does. An
	// isolate's code range counts whole (V8 maps it read-write-execute): 0.51 GiB per isolate on Node 24 and 26 alike.
	// The engines' own limits end a script's memory first (256 MiB of WebAssembly memory, meta-tools.ts
	// CODEMODE_MEMORY_BYTES), in their own words; this is the bound on the rest of the host. Measured, the script host
	// holds (VmData) 0.61 GiB with JavaScript (QuickJS inline) and 1.75-1.77 GiB with Python (Monty and its one pool
	// Worker: three isolates), on Node 24 and 26 alike, and needs at most 1.875 GiB to start; its resident peak is 0.17
	// GiB. 4 GiB leaves Python more than 2 GiB, four more isolates. Under a limit the host's start or a script reaches,
	// V8 aborts the host or its Worker instead of failing a call, so the limit sits well above both.
	defaultData = 4 << 30
	// Address space, a sanity cap: V8 reserves far more than it touches (each WebAssembly memory's whole range, 4 GiB
	// for Monty's; each isolate's code range and cages), and Node 26 reserves 256 MiB more per isolate than Node 24 and
	// does not shrink a reservation to fit, so a host under too little dies before it is ready. The script host
	// reserves at most 5.46 GiB (JavaScript) and 7.41 GiB (Python, Node 26); 1 GiB does not start Node.
	defaultMemory  = 16 << 30
	defaultFiles   = 64
	defaultThreads = 64
	// CPU seconds, a backstop: the caller's own deadline ends a script first (the runner's is 600 s of wall clock).
	defaultCPU = 900
	// The kernel's largest pid (PID_MAX_LIMIT less one).
	maxPid = 1<<22 - 1
)

const usageLine = "usage: agentrun-jail exec --parent PID [--read PATH]... [--cpu SECONDS] [--memory BYTES] [--data BYTES] [--files N] [--threads N]" +
	" [--group-leader-ok] [--unix-pairs] [--threads-hard-ok] [--hold-stops] -- <program> [args...] | probe [--victim PID] [--secret PATH] [--scratch DIR] [--cpu SECONDS]" +
	" [--memory BYTES] [--data BYTES] [--files N] [--threads N] [--group-leader-ok] [--unix-pairs] [--threads-hard-ok] [--hold-stops]" +
	" | pane [--network-only [--hold-stops] [--serve FD] | [--terminal-session ID] --pane-uid UID] [--require-loopback] [--listen N] --parent PID [--read PATH]... [--write PATH]... [--connect PORT]... [--keep-env NAME]... [--keep-fd FD]..." +
	" [--cpu SECONDS] [--memory BYTES] [--files N] [--threads N] [--fsize BYTES] -- <program> [args...]"

// Every layer is per thread until the exec: everything runs on the main thread.
func init() { runtime.LockOSThread() }

func main() { os.Exit(runMain(os.Args[1:], os.Stdout, os.Stderr)) }

func say(w io.Writer, format string, a ...any) { fmt.Fprintf(w, "agentrun-jail: "+format+"\n", a...) }

func usage(w io.Writer) int {
	say(w, "%s", usageLine)
	return exitUsage
}

func runMain(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		return usage(stderr)
	}
	switch args[0] {
	case "exec":
		return cmdExec(args[1:], stderr)
	case "probe":
		return cmdProbe(args[1:], stdout, stderr)
	case "probe-rows":
		return cmdProbeRows(args[1:], stdout, stderr)
	case "pane":
		return cmdPane(args[1:], stderr)
	case "pane-child":
		return cmdPaneChild(args[1:], stderr)
	case "pane-rows":
		return cmdPaneRows(args[1:], stdout, stderr)
	case "pane-tty":
		return cmdPaneTty(args[1:], stdout, stderr)
	}
	return usage(stderr)
}

// number parses a plain decimal: no sign, no spaces, no leading zeros.
func number(flag, s string) (uint64, error) {
	if s == "" || len(s) > 19 || (len(s) > 1 && s[0] == '0') {
		return 0, fmt.Errorf("%s %q is not a decimal", flag, s)
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, fmt.Errorf("%s %q is not a decimal", flag, s)
		}
	}
	return strconv.ParseUint(s, 10, 64)
}

// policySwitch sets the flag `flag` names, if it is one of the policy's two switches, and says whether it was.
func policySwitch(p *policy, flag string) bool {
	switch flag {
	case "--group-leader-ok":
		p.groupLeaderOK = true
	case "--unix-pairs":
		p.unixPairs = true
	case "--threads-hard-ok":
		p.threadsHardOK = true
	case "--hold-stops":
		p.holdStops = true
	default:
		return false
	}
	return true
}

// policyLimit sets the limit `flag` names to `value`: known false when `flag` names no limit, err when `value` is no
// decimal. Its bounds are setLimits' and capThreads' to check.
func policyLimit(p *policy, flag, value string) (known bool, err error) {
	var target *uint64
	switch flag {
	case "--cpu":
		target = &p.cpu
	case "--memory":
		target = &p.memory
	case "--data":
		target = &p.data
	case "--files":
		target = &p.files
	case "--threads":
		target = &p.threads
	default:
		return false, nil
	}
	n, err := number(flag, value)
	if err != nil {
		return true, err
	}
	*target = n
	return true, nil
}

func cmdExec(args []string, stderr io.Writer) int {
	p := policy{cpu: defaultCPU, memory: defaultMemory, data: defaultData, files: defaultFiles, threads: defaultThreads}
	for {
		if len(args) == 0 {
			return usage(stderr)
		}
		if args[0] == "--" {
			args = args[1:]
			break
		}
		if policySwitch(&p, args[0]) {
			args = args[1:]
			continue
		}
		if len(args) < 2 {
			return usage(stderr)
		}
		flag, value := args[0], args[1]
		args = args[2:]
		if flag == "--read" {
			if !filepath.IsAbs(value) {
				say(stderr, "--read %q must be an absolute path; nothing ran", value)
				return exitRefused
			}
			p.reads = append(p.reads, value)
			continue
		}
		if flag == "--parent" {
			n, err := number(flag, value)
			if err != nil || n == 0 || n > maxPid {
				say(stderr, "--parent %q is not a pid; nothing ran", value)
				return exitRefused
			}
			p.parent = int(n)
			continue
		}
		known, err := policyLimit(&p, flag, value)
		if !known {
			return usage(stderr)
		}
		if err != nil {
			say(stderr, "%v; nothing ran", err)
			return exitRefused
		}
	}
	if len(args) == 0 {
		return usage(stderr)
	}
	if p.parent == 0 {
		// The jail can't read its caller off itself: one gone before the jail starts has left it a reaper's child.
		say(stderr, "--parent PID is required; nothing ran")
		return exitRefused
	}
	program := args[0]
	if !filepath.IsAbs(program) {
		say(stderr, "program %q must be an absolute path; nothing ran", program)
		return exitRefused
	}
	if _, err := confine(p); err != nil {
		say(stderr, "%v; nothing ran", err)
		return exitRefused
	}
	if p.holdStops {
		if err := holdStops(); err != nil {
			say(stderr, "hold-stops: %v; nothing ran", err)
			return exitRefused
		}
	}
	err := syscall.Exec(program, args, []string{})
	say(stderr, "exec %s: %v", program, err)
	return exitRefused
}

// report is the probe's answer.
type report struct {
	Arch   string  `json:"arch"`
	OK     bool    `json:"ok"`
	Layers []layer `json:"layers"`
	Rows   []row   `json:"rows"`
}

func cmdProbe(args []string, stdout, stderr io.Writer) int {
	// Its caller, read once: the default victim and the parent its layers check.
	caller := os.Getppid()
	t := target{victim: caller}
	p := policy{parent: caller, cpu: defaultCPU, memory: defaultMemory, data: defaultData, files: defaultFiles, threads: defaultThreads}
	for len(args) > 0 {
		if policySwitch(&p, args[0]) {
			args = args[1:]
			continue
		}
		if len(args) < 2 {
			return usage(stderr)
		}
		flag, value := args[0], args[1]
		args = args[2:]
		switch flag {
		case "--victim":
			n, err := number(flag, value)
			if err != nil || n > maxPid {
				say(stderr, "--victim %q is not a pid", value)
				return exitUsage
			}
			t.victim = int(n)
		case "--secret", "--scratch":
			if !filepath.IsAbs(value) {
				say(stderr, "%s %q must be an absolute path", flag, value)
				return exitUsage
			}
			if flag == "--secret" {
				t.secret = value
			} else {
				t.scratch = value
			}
		default:
			known, err := policyLimit(&p, flag, value)
			if !known {
				return usage(stderr)
			}
			if err != nil {
				say(stderr, "%v", err)
				return exitUsage
			}
		}
	}
	// A victim of 0 or 1 (the probe as a container's first process, whose parent is outside it), or the probe itself,
	// is no other process: kill(0) reaches the probe's own group, so its rows would read open for nothing.
	if t.victim <= 1 || t.victim == os.Getpid() {
		say(stderr, "no process to aim at (victim %d): give --victim PID", t.victim)
		return exitUsage
	}
	// The probe confines itself as exec confines a program, then execs itself (the one path it reads), so the rows
	// run where a script would: past the exec, with an empty environment and no descriptor but stdio.
	self, err := os.Executable()
	if err != nil {
		say(stderr, "probe: %v", err)
		return 1
	}
	// It runs no script: its caller is its parent as it starts.
	p.reads = []string{self}
	layers, err := confine(p)
	said, _ := json.Marshal(layers)
	if err != nil {
		return printReport(stdout, stderr, report{Arch: native.name, Layers: layers})
	}
	flags, _ := json.Marshal(rowFlags{GroupLeaderOK: p.groupLeaderOK, UnixPairs: p.unixPairs, HostMemory: p.memory >= hostReserve})
	err = syscall.Exec(self, []string{self, "probe-rows", strconv.Itoa(t.victim), t.secret, t.scratch, string(said), string(flags)}, []string{})
	say(stderr, "probe: exec %s: %v", self, err)
	return 1
}

// rowsState is what probe-rows finds of itself before it runs a row.
type rowsState struct {
	seccomp, noNewPrivs int
	uids, gids          [3]int
	groups              []int
	capEff              uint64
	deathSignal         int           // PR_GET_PDEATHSIG
	setDeathSignal      syscall.Errno // PR_SET_PDEATHSIG to what it is: the jail's filter answers EPERM
	readRoot            syscall.Errno // open("/") to read: the jail's Landlock answers EACCES
}

// rowsRefused is why probe-rows won't run its rows: they run only inside the jail, as probe leaves them (a filter,
// no_new_privs, no root id and no capability, and the marks only the jail leaves: the parent-death signal SIGKILL, which
// its filter won't let be set again, and a Landlock that won't let / be read), never with root's reach or a capability's,
// nor under some other filter.
func rowsRefused(s rowsState) error {
	if s.seccomp != 2 {
		return errors.New("no seccomp filter")
	}
	if s.noNewPrivs != 1 {
		return errors.New("no no_new_privs")
	}
	if err := idsRefused(s.uids, s.gids, s.groups); err != nil {
		return err
	}
	if s.capEff != 0 {
		return fmt.Errorf("effective capabilities %#x", s.capEff)
	}
	if s.deathSignal != int(syscall.SIGKILL) {
		return fmt.Errorf("no parent-death signal SIGKILL (%d)", s.deathSignal)
	}
	if s.setDeathSignal != syscall.EPERM {
		return fmt.Errorf("the jail's filter is not on: setting the parent-death signal answered %s", errText(s.setDeathSignal))
	}
	if s.readRoot != syscall.EACCES {
		return fmt.Errorf("the jail's Landlock is not on: reading / answered %s", errText(s.readRoot))
	}
	return nil
}

// rowsStateNow reads rowsState off this process.
func rowsStateNow() (rowsState, error) {
	var s rowsState
	mode, _, _ := syscall.RawSyscall(syscall.SYS_PRCTL, 21, 0, 0) // PR_GET_SECCOMP
	nnp, _, _ := syscall.RawSyscall(syscall.SYS_PRCTL, 39, 0, 0)  // PR_GET_NO_NEW_PRIVS
	s.seccomp, s.noNewPrivs = int(mode), int(nnp)
	var err error
	if s.uids, s.gids, s.groups, err = ids(); err != nil {
		return s, err
	}
	if s.capEff, err = effectiveCaps(); err != nil {
		return s, err
	}
	var signal int32
	if err := prctl(2, uintptr(unsafe.Pointer(&signal)), 0, 0, 0); err != nil { // PR_GET_PDEATHSIG
		return s, fmt.Errorf("PR_GET_PDEATHSIG: %w", err)
	}
	s.deathSignal = int(signal)
	// Set only to what it already is, so it changes nothing where the filter lets it through.
	if s.deathSignal == int(syscall.SIGKILL) {
		_, _, s.setDeathSignal = syscall.RawSyscall6(syscall.SYS_PRCTL, 1, uintptr(syscall.SIGKILL), 0, 0, 0, 0) // PR_SET_PDEATHSIG
	}
	fd, err := syscall.Open("/", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err == nil {
		syscall.Close(fd)
	}
	s.readRoot, _ = err.(syscall.Errno)
	return s, nil
}

// cmdProbeRows is the probe past its exec: it runs its rows only inside the jail its probe set up (rowsRefused).
func cmdProbeRows(args []string, stdout, stderr io.Writer) int {
	s, err := rowsStateNow()
	if err == nil {
		err = rowsRefused(s)
	}
	if err != nil || len(args) != 4 && len(args) != 5 {
		say(stderr, "probe-rows runs only under probe: %v", err)
		return exitUsage
	}
	victim, _ := strconv.Atoi(args[0])
	var layers []layer
	if err := json.Unmarshal([]byte(args[3]), &layers); err != nil {
		say(stderr, "probe-rows: %v", err)
		return exitUsage
	}
	var flags rowFlags
	if len(args) == 5 {
		if err := json.Unmarshal([]byte(args[4]), &flags); err != nil {
			say(stderr, "probe-rows: %v", err)
			return exitUsage
		}
	}
	rows := escapeRows(target{victim: victim, secret: args[1], scratch: args[2], flags: flags})
	ok := rowsHeld(rows)
	for _, l := range layers {
		ok = ok && l.OK
	}
	return printReport(stdout, stderr, report{Arch: native.name, OK: ok, Layers: layers, Rows: rows})
}

func printReport(stdout, stderr io.Writer, r report) int {
	out, _ := json.Marshal(r)
	// A report not written is a failed probe: its status is what a caller that reads none of it goes by. Past the
	// jail's layers, stdout takes it only as a pipe or a terminal (a regular file can't grow under RLIMIT_FSIZE 0).
	if _, err := fmt.Fprintf(stdout, "%s\n", out); err != nil {
		say(stderr, "probe: its report was not written (%v): give it a pipe", err)
		return 1
	}
	if !r.OK {
		return 1
	}
	return 0
}
