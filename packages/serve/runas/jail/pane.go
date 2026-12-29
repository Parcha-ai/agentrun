//go:build linux

// No descriptor of the runtime's own: Go 1.25 and later keep the cgroup's cpu.max open from before main, to re-read
// GOMAXPROCS, and a --keep-fd naming that number would find it open and hand it to the CLI. The jail starts with only
// what its caller gave it (TestAPaneRefusesAKeptDescriptorNotOpenBeforeItsGate).
//
//go:debug containermaxprocs=0

// The pane mode: a coding CLI (a terminal program that runs for hours) confined on the runner.
//
//	agentrun-jail pane [--terminal-session ID] [--require-loopback] --parent PID [--pane-uid UID] [--listen N] [--read PATH]... [--write PATH]... [--connect PORT]... [--keep-env NAME]...
//	    [--keep-fd FD]... [--cpu SECONDS] [--memory BYTES] [--files N] [--threads N] [--fsize BYTES] -- PROGRAM [ARGS...]
//
// The jail applies a script's layers (layers.go), each set for a program that starts its own processes, writes its own
// folders and reaches its own services, then stays as the pane's reaper: it starts PROGRAM as its child, in a Landlock
// domain nested in its own and under the pane's filter (paneFilter), and when PROGRAM ends, or the jail is told to end
// (SIGTERM, SIGHUP, or its caller going), it kills every process the pane left and exits with PROGRAM's status.
//
// What a pane has that a script doesn't, and what holds each:
//   - processes: fork, vfork and clone, never with a namespace flag, CLONE_PARENT or CLONE_NEWTIME. Every descendant
//     stays the jail's (it is their subreaper). A terminal in a group kills only its descendants. A single terminal
//     can kill the pane's whole signal domain (kill -1). A process may set its parent-death signal
//     (Codex sets one on every child it spawns); clearing it holds nothing back, as a forked child has none anyway.
//   - files: read and execute beneath --read; read, write, make, remove, rename (REFER) and truncate beneath --write,
//     never execute (a speed bump, not a boundary: a program it wrote runs from a memfd, or under an interpreter in
//     its read set, still inside every layer here); the few devices a terminal program opens, and the /dev/pts tree
//     only under a uid of its own (each other pane is another uid's, and its mode keeps the pane out). Under its
//     caller's uid, its own terminal alone, and no new terminal: openpty and forkpty fail (TIOCGPTPEER opens the
//     other end through the same Landlock check as a path), so Codex's tty sessions, node-pty and `script` need tier
//     A, or no tty. FSIZE is capped, not zero.
//     Path forms of chmod, chown, utime and xattr stay refused (Landlock doesn't mediate them); fchmod and futimens
//     (utimensat with no path) run on a file it opened.
//   - network: TCP connect to the --connect ports alone (Landlock ABI 4): so never a port below 1024 (the cloud's
//     metadata service, the web). Each TCP socket is the jail's, made for the CLI and held to the loopback device
//     (pane_sockets.go), so those ports are loopback's alone: no other host, and none of the runner's own addresses
//     but loopback. The hold is the binding and the bind refusal below together (a bind can move an IPv6 socket's
//     device). A host without the hold (listenerGate) can run a pane without listeners by port alone. A pane with
//     listeners needs the hold. A hold that fails during a run ends the pane.
//     socket() takes TCP alone, socketpair() AF_UNIX alone; UDP, raw, netlink,
//     SCTP, MPTCP, a pathname or abstract UNIX socket, bind, listen, accept and TCP Fast Open (a connect past Landlock's
//     check) are refused. With --listen the jail supplies private loopback listeners (pane_listen.go).
//     No DNS: a pane's URLs are IP literals.
//   - signals: to the pane's own processes, confined by the kernel, never by this filter (signalGate): the pane runs
//     under a uid of its own (none of its caller's three uids is any of its own, and the kernel refuses a signal to
//     another uid), or Landlock scopes signals to its domain (ABI 6, Linux 6.12). Neither: no pane. A uid of its own
//     means one pane per slot, nothing else started in it, and the slot reaped after (agentrun-runas reap). Only
//     --terminal-session admits other terminals of that pane, all launched by the same caller (terminal.go).
//   - environment: the --keep-env names alone, their values from the caller's environment (a value on argv shows in
//     /proc/<pid>/cmdline).
//   - descriptors: stdio and the --keep-fd ones.
//   - its terminal: the one its caller made outside it, on stdio (forkpty then exec, as node-pty starts a program). The
//     jail leads a session with it as the session's terminal (paneSession: kept when the caller started the jail as its
//     session leader, taken by TIOCSCTTY when no session holds it), and the CLI runs in the jail's foreground group: so
//     /dev/tty opens, and resizes and the person's ^C reach the CLI, under either tier. The jail takes ^C, ^\ and ^Z
//     and does nothing. A terminal it can't take (another session's: that session reads what the person types) refuses
//     the pane. That is its one terminal: a pty master anywhere, or any other terminal among its stdio and kept
//     descriptors (the server's own, inherited), refuses it too, by the kernel's answer (TIOCGPTN, TIOCGSID).
//
// It refuses, in words and with exit 126, when any layer or gate fails: no pane runs half-confined.
//
// With --network-only, for a CLI its caller would otherwise run without the jail (pane_network.go): no file rule and no
// signal tier, so no --read or --write, and its network held as here, TCP to its --connect ports on loopback alone. Its
// gate refuses where it can't hold that. With --hold-stops too, for a CLI that must live until its caller ends it (Codex,
// whose turn its runner finishes while the platform stops the machine): a SIGTERM or SIGHUP ends the jail only once its
// caller has gone. The CLI's own signals are its caller's to block (env --block-signal in front of it). With --serve FD,
// for a CLI that is a server to its caller (OpenCode): one loopback listener, which that caller alone reaches (pane_serve.go).
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// panePolicy is what the caller gives the jail for one pane's CLI.
type panePolicy struct {
	parent  int
	reads   []string
	writes  []string
	connect []uint16
	keepEnv []string
	keepFds []int
	cpu     uint64
	memory  uint64
	files   uint64
	threads uint64
	fsize   uint64
	// networkOnly: no file rule and no signal tier, the pane's network alone held (--network-only).
	networkOnly bool
	// A shared pane may never downgrade to the port rule, including on a later start.
	requireLoopback bool
	// The assigned uid to verify before exec. Zero leaves account selection to the existing signal gate.
	paneUID         int
	terminalSession string
	// listens: how many listening sockets the jail makes for a pane's CLI (--listen N, pane_listen.go).
	listens int
	// holdStops (--hold-stops, a network-only pane's): a stop signal ends the jail only once its caller has gone (firstEnd).
	holdStops bool
	// door (--serve FD, a network-only pane's): the CLI's one listener, and its caller's connections to it (pane_serve.go).
	door *callerDoor
}

const (
	// A CLI runs for hours, mostly idle: a day of CPU per process ends an orphan that loops.
	paneCPU = maxCPU
	// Node reserves address space per WebAssembly memory (a TUI's layout engine, a parser): measured per CLI.
	paneMemory = 32 << 30
	paneFiles  = 4096
	// Headroom over the uid's tasks at the start: a backstop against a fork bomb, not a count of what it runs.
	paneThreads = 1024
	// A runaway write stops here, never at the runner's disk.
	paneFsize = 16 << 30
	// The lowest port a pane may connect to: the runner's own services listen on ephemeral ports.
	paneLowestPort = 1024
)

// paneDevices are the device files a terminal program opens, each with whether it takes ioctls and is a folder. The
// /dev/pts tree is granted only under a uid of its own (ptsTree).
var paneDevices = []struct {
	path   string
	ioctl  bool
	isTree bool
}{
	{"/dev/null", false, false}, {"/dev/zero", false, false}, {"/dev/full", false, false},
	{"/dev/random", false, false}, {"/dev/urandom", false, false},
	{"/dev/tty", true, false}, {"/dev/ptmx", true, false}, {"/dev/pts", true, true},
}

const ptsTree = "/dev/pts"

func parsePane(args []string, stderr io.Writer) (panePolicy, []string, int) {
	p := panePolicy{cpu: paneCPU, memory: paneMemory, files: paneFiles, threads: paneThreads, fsize: paneFsize}
	refuse := func(format string, a ...any) (panePolicy, []string, int) {
		say(stderr, format+"; nothing ran", a...)
		return p, nil, exitRefused
	}
	// The leading pair is also how another terminal of this pane recognizes this jail.
	if len(args) >= 2 && args[0] == "--terminal-session" {
		if !validTerminalSession(args[1]) {
			return refuse("invalid --terminal-session")
		}
		p.terminalSession, args = args[1], args[2:]
	}
	for {
		if len(args) == 0 {
			return p, nil, usage(stderr)
		}
		if args[0] == "--" {
			args = args[1:]
			break
		}
		if args[0] == "--require-loopback" {
			p.requireLoopback = true
			args = args[1:]
			continue
		}
		if args[0] == "--network-only" {
			p.networkOnly = true
			args = args[1:]
			continue
		}
		if args[0] == "--hold-stops" {
			p.holdStops = true
			args = args[1:]
			continue
		}
		if len(args) < 2 {
			return p, nil, usage(stderr)
		}
		flag, value := args[0], args[1]
		args = args[2:]
		switch flag {
		case "--terminal-session":
			return refuse("--terminal-session must appear once at the start")
		case "--read", "--write":
			if !filepath.IsAbs(value) {
				return refuse("%s %q must be an absolute path", flag, value)
			}
			if flag == "--read" {
				p.reads = append(p.reads, value)
			} else {
				p.writes = append(p.writes, value)
			}
			continue
		case "--keep-env":
			if value == "" || strings.ContainsAny(value, "=\x00") {
				return refuse("--keep-env %q is not a variable's name", value)
			}
			p.keepEnv = append(p.keepEnv, value)
			continue
		}
		n, err := number(flag, value)
		if err != nil {
			return refuse("%v", err)
		}
		switch flag {
		case "--pane-uid":
			if p.paneUID != 0 || n == 0 || n >= 1<<32-1 {
				return refuse("--pane-uid needs one nonzero uid")
			}
			p.paneUID = int(n)
		case "--parent":
			if n == 0 || n > maxPid {
				return refuse("--parent %q is not a pid", value)
			}
			p.parent = int(n)
		case "--connect":
			if n < paneLowestPort || n > 65535 {
				return refuse("--connect %d: a pane connects only to ports %d to 65535", n, paneLowestPort)
			}
			p.connect = append(p.connect, uint16(n))
		case "--keep-fd":
			if n < 3 || n > 1<<16 {
				return refuse("--keep-fd %d: stdio is kept anyway; a kept descriptor is 3 to 65536", n)
			}
			p.keepFds = append(p.keepFds, int(n))
		case "--serve":
			if p.door != nil || n < 3 || n > 1<<16 {
				return refuse("--serve %d: one descriptor of its caller's, 3 to 65536", n)
			}
			p.door = &callerDoor{fd: int(n)}
		case "--cpu":
			p.cpu = n
		case "--memory":
			p.memory = n
		case "--files":
			p.files = n
		case "--threads":
			p.threads = n
		case "--fsize":
			p.fsize = n
		case "--listen":
			if n < 1 || n > paneMostListens {
				return refuse("--listen %d: a pane listens on 1 to %d sockets", n, paneMostListens)
			}
			p.listens = int(n)
		default:
			return p, nil, usage(stderr)
		}
	}
	if len(args) == 0 {
		return p, nil, usage(stderr)
	}
	if p.parent == 0 {
		return refuse("--parent PID is required")
	}
	if !filepath.IsAbs(args[0]) {
		return refuse("program %q must be an absolute path", args[0])
	}
	if p.fsize == 0 {
		return refuse("--fsize 0 leaves the CLI no file to write")
	}
	if p.terminalSession != "" && p.paneUID == 0 {
		return refuse("--terminal-session requires --pane-uid")
	}
	if p.holdStops && !p.networkOnly {
		return refuse("--hold-stops needs --network-only: a terminal's pane ends on its hangup")
	}
	if p.door != nil && (!p.networkOnly || p.listens > 0) {
		return refuse("--serve needs --network-only, and takes the place of --listen: its CLI has one listener")
	}
	if p.door != nil && slices.Contains(p.keepFds, p.door.fd) {
		return refuse("--serve %d is the jail's: --keep-fd would hand it to the CLI", p.door.fd)
	}
	if p.networkOnly && p.paneUID != 0 {
		return refuse("--pane-uid requires a tiered pane")
	}
	if p.networkOnly && len(p.reads)+len(p.writes) > 0 {
		return refuse("--network-only confines no file: --read and --write would name a confinement it doesn't give")
	}
	return p, args, 0
}

// The signals that end a pane: its caller's SIGTERM, its terminal's hangup, and SIGTERM again as its parent-death
// signal. A terminal's own (^C, ^\, ^Z and the background reads and writes) are the CLI's, in the same foreground
// group: the jail takes them and does nothing.
var (
	paneEnd    = []os.Signal{syscall.SIGTERM, syscall.SIGHUP}
	paneIgnore = []os.Signal{syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTSTP, syscall.SIGTTIN, syscall.SIGTTOU}
)

func cmdPane(args []string, stderr io.Writer) int {
	p, program, code := parsePane(args, stderr)
	if code != 0 {
		return code
	}
	self, err := os.Executable()
	if err != nil {
		say(stderr, "pane: %v; nothing ran", err)
		return exitRefused
	}
	// Handled, not ignored: an ignored signal stays ignored across the CLI's exec; a handled one doesn't.
	sigs := make(chan os.Signal, 16)
	signal.Notify(sigs, append(append([]os.Signal{}, paneEnd...), paneIgnore...)...)
	env := keptEnv(p.keepEnv, os.Environ())
	var callerFd int
	var net paneNet
	var listening []int
	var layers []layer
	var warnings []string
	if p.networkOnly {
		callerFd, net, listening, layers, err = confineNetworkOnly(p)
	} else {
		callerFd, net, listening, layers, warnings, err = confinePane(p, append([]string{program[0], self}, p.reads...))
	}
	for _, l := range layers {
		if l.Layer == "gate" && l.OK {
			say(stderr, "pane: %s", l.Detail)
		}
	}
	for _, w := range warnings {
		say(stderr, "pane: %s", w)
	}
	if err != nil {
		say(stderr, "%v; nothing ran", err)
		return exitRefused
	}
	// On this thread, which every layer holds: the child starts inside them, with SIGKILL when this thread ends.
	child, died, err := startPaneChild(self, program, env, childFiles(p.keepFds), net, listening, stderr)
	if err != nil {
		say(stderr, "pane: starting %s: %v", program[0], err)
		return exitRefused
	}
	if p.door != nil {
		go p.door.serve(stderr)
	}
	kill := func() error { return killPane(callerFd) }
	if net.networkOnly() || p.terminalSession != "" {
		// A uid-wide signal would also reach the runner or the other terminals of this pane.
		kill = killDescendants
	}
	holds := func() bool { return false }
	if p.holdStops {
		// The kernel gives a process its new parent before it sends the parent-death signal, so the parent says whether the
		// caller has gone. Its pidfd doesn't: it takes signal 0 until the caller is reaped.
		holds = func() bool { return os.Getppid() == p.parent }
	}
	return reapPane(child, kill, sigs, holds, died, stderr)
}

// childFiles is the child's descriptor table: stdio, and each kept descriptor at its own number; every other closed.
func childFiles(keep []int) []uintptr {
	top := 2
	for _, fd := range keep {
		top = max(top, fd)
	}
	files := make([]uintptr, top+1)
	for i := range files {
		files[i] = ^uintptr(0)
	}
	for _, fd := range append([]int{0, 1, 2}, keep...) {
		files[fd] = uintptr(fd)
	}
	return files
}

// reapPane waits for the CLI to end, for a signal that ends the pane, or for its sockets' listener to fail (`died`),
// then kills what the pane left and reaps it all. It answers firstEnd's code.
func reapPane(cli int, kill func() error, sigs chan os.Signal, holds func() bool, died <-chan struct{}, stderr io.Writer) int {
	exited := make(chan syscall.WaitStatus, 1)
	gone := make(chan struct{})
	// Any thread reaps: wait4 takes the children of every thread of the process, the orphans it adopts included.
	go func() {
		for {
			var st syscall.WaitStatus
			pid, err := syscall.Wait4(-1, &st, 0, nil)
			if err == syscall.EINTR {
				continue
			}
			if err != nil { // ECHILD: no child left, so no descendant (each living one has a living parent chain to here)
				close(gone)
				return
			}
			if pid == cli {
				exited <- st
			}
		}
	}()
	code := firstEnd(exited, sigs, holds, died)
	// On the main goroutine, so on the main thread: the one the layers hold (kill -1 from another thread would reach
	// past the pane).
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		if err := kill(); err != nil {
			say(stderr, "pane: %v", err)
			return exitRefused
		}
		select {
		case <-gone:
			return code
		case <-tick.C:
		}
	}
}

// firstEnd waits for the first end of a pane: its CLI's exit (its status, 128 + its signal), a signal that ends it
// (128 + that signal), or its sockets' listener failing (exitRefused: a pane whose sockets the jail no longer holds
// to loopback doesn't run on). A signal that comes while the pane `holds` its stops ends nothing.
func firstEnd(exited <-chan syscall.WaitStatus, sigs <-chan os.Signal, holds func() bool, died <-chan struct{}) int {
	for {
		select {
		case st := <-exited:
			return exitCode(st)
		case s := <-sigs:
			if (s == syscall.SIGTERM || s == syscall.SIGHUP) && !holds() {
				return 128 + int(s.(syscall.Signal))
			}
		case <-died:
			return exitRefused
		}
	}
}

func exitCode(st syscall.WaitStatus) int {
	if st.Signaled() {
		return 128 + int(st.Signal())
	}
	return st.ExitStatus()
}

// killPane sends SIGKILL to every process this thread may signal: past the gate, the pane's own (its uid's alone, or
// its Landlock domain's). Checked first on its caller, held by `callerFd` (a pidfd, so never a process that took its
// pid after it ended), which it must never reach: a caller it could signal stops it (one gone, ESRCH, or out of reach,
// EPERM, lets it go on).
func killPane(callerFd int) error {
	if callerReachable(callerFd) {
		return errors.New("its caller takes its signals: no kill of the pane's processes from here")
	}
	syscall.RawSyscall(syscall.SYS_KILL, ^uintptr(0), uintptr(syscall.SIGKILL), 0)
	return nil
}

// openPidfd holds process `pid` by a pidfd (close-on-exec, as pidfd_open makes every one).
func openPidfd(pid int) (int, error) {
	fd, _, e := syscall.RawSyscall(sysno("pidfd_open"), uintptr(pid), 0, 0)
	if e != 0 {
		return -1, fmt.Errorf("pidfd_open %d: %w", pid, e)
	}
	return int(fd), nil
}

// callerReachable says whether this thread may signal the process `pidfd` holds: signal 0, which checks and sends
// nothing. Once that process has ended, ESRCH, whatever now has its pid.
func callerReachable(pidfd int) bool {
	_, _, e := syscall.RawSyscall6(sysno("pidfd_send_signal"), uintptr(pidfd), 0, 0, 0, 0, 0)
	return e == 0
}

// cmdPaneChild is the pane's CLI between its fork and its exec: it nests a Landlock domain in the jail's, so the CLI
// reads nothing of its reaper (/proc/<pid>/environ and the like are ptrace-mode reads, which Landlock refuses into an
// enclosing domain) and (ABI 6) signals nothing outside its own; then loads the pane's filter, hands the jail that filter's listener (on --sockets
// FD: the jail makes the CLI's TCP sockets, pane_sockets.go), and execs the CLI. It
// only ever adds layers, and runs only inside the jail's (no_new_privs, Landlock on, SIGKILL as its parent-death
// signal), as the jail starts it. A filter already on is the host's (Docker's default stays on across every exec):
// the pane's stacks on it, and the stricter answer of the two wins.
func cmdPaneChild(args []string, stderr io.Writer) int {
	handover, net, program, ok := childHandover(args)
	if !ok || len(program) == 0 || !filepath.IsAbs(program[0]) {
		return usage(stderr)
	}
	s, err := rowsStateNow()
	if err == nil {
		err = childRefused(s, net.networkOnly())
	}
	if err != nil {
		say(stderr, "pane-child runs only under pane: %v", err)
		return exitUsage
	}
	// Nested in the jail's domain, a network-only pane's too: so the CLI reads nothing of its jail's (a ptrace-mode read)
	// and, at ABI 6, signals nothing outside its own domain.
	var abi int
	if abi, err = landlockABI(); err == nil {
		err = nestDomain(abi)
	}
	listener := -1
	if err == nil {
		listener, err = paneSeccomp(net)
	}
	if err == nil && handover >= 0 {
		err = sendListener(handover, listener)
	}
	if err != nil {
		say(stderr, "pane: %v; nothing ran", err)
		return exitRefused
	}
	err = syscall.Exec(program[0], program, os.Environ())
	say(stderr, "exec %s: %v", program[0], err)
	return exitRefused
}

// childRefused is why pane-child won't go on: only past the jail's own layers. A filter may be on (the host's), never
// strict mode (seccomp 1), where no filter loads. A network-only pane's Landlock handles no file (`networkOnly`).
func childRefused(s rowsState, networkOnly bool) error {
	switch {
	case s.seccomp == 1:
		return errors.New("seccomp's strict mode is on")
	case s.noNewPrivs != 1:
		return errors.New("no no_new_privs")
	case s.capEff != 0:
		return fmt.Errorf("effective capabilities %#x", s.capEff)
	case s.deathSignal != int(syscall.SIGKILL):
		return fmt.Errorf("no parent-death signal SIGKILL (%d)", s.deathSignal)
	case !networkOnly && s.readRoot != syscall.EACCES:
		return fmt.Errorf("the jail's Landlock is not on: reading / answered %s", errText(s.readRoot))
	}
	return idsRefused(s.uids, s.gids, s.groups)
}

// llMakeChar is Landlock's right to make a character device: what the nested domain handles (with no rule: only root
// makes one anyway), so the domain exists and takes nothing a CLI uses. It handles REFER too, granted beneath /: a
// layer that doesn't handle REFER refuses every rename or link across folders (Landlock's first ABI had none), and the
// jail's layer is the one that holds them.
const llMakeChar = 1 << 6

func nestDomain(abi int) error {
	attr := struct{ fs, net, scoped uint64 }{fs: llMakeChar | llRefer}
	size := uintptr(8)
	if abi >= 6 {
		attr.scoped, size = llScopedAll, 24
	}
	rs, _, e := syscall.RawSyscall(sysno("landlock_create_ruleset"), uintptr(unsafe.Pointer(&attr)), size, 0)
	if e != 0 {
		return fmt.Errorf("the CLI's own domain: landlock_create_ruleset: %w", e)
	}
	defer syscall.Close(int(rs))
	root, err := syscall.Open("/", oPath|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("the CLI's own domain: /: %w", err)
	}
	defer syscall.Close(root)
	rule := struct {
		allowed uint64
		fd      int32
	}{llRefer, int32(root)}
	if _, _, e := syscall.RawSyscall6(sysno("landlock_add_rule"), rs, llPathRule, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); e != 0 {
		return fmt.Errorf("the CLI's own domain: landlock_add_rule /: %w", e)
	}
	if _, _, e := syscall.RawSyscall(sysno("landlock_restrict_self"), rs, 0, 0); e != 0 {
		return fmt.Errorf("the CLI's own domain: landlock_restrict_self: %w", e)
	}
	return nil
}

// keptEnv is `environ` reduced to the variables `names` name, in the order named; a name not set is left out.
func keptEnv(names, environ []string) []string {
	out := []string{}
	for _, name := range names {
		for _, kv := range environ {
			if strings.HasPrefix(kv, name+"=") {
				out = append(out, kv)
				break
			}
		}
	}
	return out
}

// signalGate decides how a pane's signals are confined, from the Landlock ABI and the uids (real, effective, saved):
// by the kernel's uid check (none of the pane's uids is any of its caller's, nor its own three different), by
// Landlock's signal scope (ABI 6), or both. Neither: an error, and no pane.
func signalGate(abi int, uids, caller [3]int, expectedUID int) (string, error) {
	ownUID, scoped := uids[0] == uids[1] && uids[1] == uids[2], abi >= 6
	for _, c := range caller {
		ownUID = ownUID && c != uids[0]
	}
	// An assigned account must match all three ids and be distinct from the caller,
	// even on a host that also supports Landlock signal scope.
	if expectedUID != 0 && (!ownUID || uids[0] != expectedUID) {
		return "", fmt.Errorf("the pane is not running as its assigned user")
	}
	switch {
	case ownUID && scoped:
		return fmt.Sprintf("A+B: a uid of its own (%d) and Landlock's signal scope", uids[0]), nil
	case ownUID:
		return fmt.Sprintf("A: a uid of its own (%d, its caller's %v)", uids[0], caller), nil
	case scoped:
		return fmt.Sprintf("B: Landlock's signal scope (ABI %d)", abi), nil
	}
	return "", fmt.Errorf("a pane's CLI must signal its own processes and no other: that needs a uid of its own (agentrun-runas) or Landlock ABI 6 (Linux 6.12), and here it runs as uids %v beside its caller's %v on Landlock ABI %d", uids, caller, abi)
}

// otherProcessesOf answers every process but `self` whose real or saved uid is `uid`: the ones a signal from that uid
// reaches, as the run helper's own check reads them (an ended one, a zombie, is no longer reached).
func otherProcessesOf(uid, self int) ([]int, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var pids []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == self {
			continue
		}
		st, err := procStatus(pid)
		if err != nil {
			continue // ended since the listing
		}
		if st.state != 'Z' && st.state != 'X' && (st.uids[0] == uid || st.uids[2] == uid) {
			pids = append(pids, pid)
		}
	}
	return pids, nil
}

// netGate refuses a kernel whose Landlock can't hold a pane's TCP to its own ports (ABI 4, Linux 6.7), which also
// holds its renames (REFER, ABI 2) and truncations (ABI 3).
func netGate(abi int) error {
	if abi < 4 {
		return fmt.Errorf("a pane's network is held by Landlock's TCP rules, which need ABI 4 (Linux 6.7); this kernel's Landlock is ABI %d", abi)
	}
	return nil
}

// landlockABI is this kernel's Landlock ABI, or an error when it has none.
func landlockABI() (int, error) {
	abi, _, e := syscall.RawSyscall(sysno("landlock_create_ruleset"), 0, 0, 1) // LANDLOCK_CREATE_RULESET_VERSION
	if e != 0 {
		return 0, fmt.Errorf("Landlock is not available here: %w", e)
	}
	return int(abi), nil
}

// paneProc is what the gate reads of a process's /proc status: its state and its uids (real, effective, saved).
type paneProc struct {
	state byte
	uids  [3]int
}

func procStatus(pid int) (paneProc, error) {
	var p paneProc
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/status")
	if err != nil {
		return p, err
	}
	seen := 0
	for _, line := range strings.Split(string(data), "\n") {
		if rest, ok := strings.CutPrefix(line, "State:"); ok {
			if rest = strings.TrimSpace(rest); rest != "" {
				p.state = rest[0]
				seen++
			}
		}
		if rest, ok := strings.CutPrefix(line, "Uid:"); ok {
			fields := strings.Fields(rest)
			if len(fields) < 3 {
				return p, fmt.Errorf("/proc/%d/status: Uid %q", pid, rest)
			}
			for i := range p.uids {
				if p.uids[i], err = strconv.Atoi(fields[i]); err != nil {
					return p, fmt.Errorf("/proc/%d/status: Uid %q", pid, rest)
				}
			}
			seen++
		}
	}
	if seen != 2 {
		return p, fmt.Errorf("/proc/%d/status: no State or Uid line", pid)
	}
	return p, nil
}

func kernelRelease() string {
	var u syscall.Utsname
	if syscall.Uname(&u) != nil {
		return "unknown"
	}
	var b []byte
	for _, c := range u.Release {
		if c == 0 {
			break
		}
		b = append(b, byte(c))
	}
	return string(b)
}

// confinePane applies the pane's layers to this thread, in order, and stops at the first that fails. `reads` are the
// paths it reads and runs (its program and the jail first). It answers its caller held by a pidfd, for the check before
// the pane's end (killPane), and what the caller should hear but that stops nothing: a --read path the pane's own uid
// owns (its mode and times stay the CLI's to change by descriptor). `net` is how its network is held: its sockets held to
// loopback (listenerGate), or the port rule alone for a CLI that needs no listeners.
func confinePane(p panePolicy, reads []string) (callerFd int, net paneNet, listening []int, done []layer, warnings []string, err error) {
	var abi int
	var network string
	callerFd, ownUID := -1, false
	steps := []paneStep{
		{"user", refuseRoot},
		// Before anything here opens a descriptor (the gate's pidfd): a kept number not open would otherwise be the
		// jail's own, handed to the CLI.
		{"kept", func() (string, error) { return "", keptOpen(p.keepFds) }},
		{"parent", func() (string, error) { return endWithCaller(p.parent) }},
		{"gate", func() (string, error) {
			var err error
			if abi, err = landlockABI(); err != nil {
				return "", err
			}
			if err := netGate(abi); err != nil {
				return "", err
			}
			// Held by a pidfd from here, then checked still its parent: the pidfd is that process, never a later one.
			if callerFd, err = openPidfd(p.parent); err != nil {
				return "", fmt.Errorf("its caller: %w", err)
			}
			if now := os.Getppid(); now != p.parent {
				return "", fmt.Errorf("its caller, pid %d, went before the gate", p.parent)
			}
			caller, err := procStatus(p.parent)
			if err != nil {
				return "", fmt.Errorf("its caller's uids: %w", err)
			}
			uids, _, _, err := ids()
			if err != nil {
				return "", err
			}
			tier, err := signalGate(abi, uids, caller.uids, p.paneUID)
			if err != nil {
				return "", err
			}
			// A dedicated uid belongs to this pane alone.
			if ownUID = strings.HasPrefix(tier, "A"); ownUID {
				others, err := p.outsidePane(uids[0])
				if err != nil {
					return "", fmt.Errorf("the processes of uid %d: %w", uids[0], err)
				}
				if len(others) > 0 {
					return "", fmt.Errorf("uid %d is not the pane's alone: pids %v run as it (one pane per slot, nothing else in it, the slot reaped after)", uids[0], others)
				}
			}
			// Only a pane without listeners can use the port rule alone.
			network = "network: TCP held to loopback"
			if why := listenerGate(); why != nil {
				if p.listens > 0 {
					return "", fmt.Errorf("listening sockets require loopback confinement: %w", why)
				}
				if p.requireLoopback {
					return "", fmt.Errorf("pane requires loopback confinement: %w", why)
				}
				network = "network: TCP by port, any address: " + why.Error()
				net = netPortRule
			} else if p.listens > 0 {
				if err := listenGate(); err != nil {
					return "", err
				}
				net = netHeldListening
				network += fmt.Sprintf("; listening sockets: %d", p.listens)
			}
			nnp, _, _ := syscall.RawSyscall(syscall.SYS_PRCTL, 39, 0, 0) // PR_GET_NO_NEW_PRIVS
			return fmt.Sprintf("tier %s; Landlock ABI %d; kernel %s; no_new_privs at start %d; %s", tier, abi, kernelRelease(), nnp, network), nil
		}},
		{"capabilities", dropCaps},
		{"threads", func() (string, error) { return capThreads(p.threads, false) }},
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
	}
	listening, done, err = runPaneLayers(steps, p.listeners(), func() (string, error) {
		said, owned, err := paneLandlock(abi, reads, p.writes, p.connect, ownUID)
		for _, path := range owned {
			warnings = append(warnings, fmt.Sprintf("--read %s is the pane's own uid's: its CLI can change its mode and times, never its contents", path))
		}
		return said, err
	})
	return callerFd, net, listening, done, warnings, err
}

// endWithCaller is dieWithCaller with SIGTERM, which the jail handles: when its caller goes, it ends the pane as at
// any other end, killing what the pane left. The CLI itself still dies by SIGKILL when the jail does.
func endWithCaller(parent int) (string, error) {
	if err := prctl(1, uintptr(syscall.SIGTERM), 0, 0, 0); err != nil { // PR_SET_PDEATHSIG
		return "", err
	}
	if now := os.Getppid(); now != parent {
		return "", fmt.Errorf("its caller, pid %d, is not its parent (pid %d): gone, or never it", parent, now)
	}
	return "SIGTERM when pid " + strconv.Itoa(parent) + " goes, and the pane ends", nil
}

// keepDescriptors marks every descriptor above 2 close-on-exec, as a script's jail does, and checks the ones the
// caller keeps are open: the child gets them at their own numbers (childFiles).
func keepDescriptors(keep []int) (string, error) {
	said, err := closeAbove2()
	if err != nil {
		return "", err
	}
	if err := keptOpen(keep); err != nil {
		return "", err
	}
	if len(keep) == 0 {
		return said, nil
	}
	return fmt.Sprintf("%s; %v kept", said, keep), nil
}

// keptOpen refuses a --keep-fd number that isn't an open descriptor.
func keptOpen(keep []int) error {
	for _, fd := range keep {
		if _, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0); e != 0 {
			return fmt.Errorf("--keep-fd %d: %w", fd, e)
		}
	}
	return nil
}

func paneLimits(p panePolicy) (string, error) {
	for _, c := range []struct {
		flag       string
		value, max uint64
	}{{"--cpu", p.cpu, maxCPU}, {"--memory", p.memory, maxMemory}, {"--files", p.files, maxFiles}} {
		if c.value == 0 {
			return "", fmt.Errorf("%s 0 would leave it unbounded or unusable", c.flag)
		}
		if c.value > c.max {
			return "", fmt.Errorf("%s %d is above %d, the most the jail allows", c.flag, c.value, c.max)
		}
	}
	limits := []struct {
		name     string
		resource int
		value    uint64
	}{
		{"AS", syscall.RLIMIT_AS, p.memory},
		{"CORE", syscall.RLIMIT_CORE, 0},
		{"FSIZE", syscall.RLIMIT_FSIZE, p.fsize},
		{"NOFILE", syscall.RLIMIT_NOFILE, p.files},
		{"MEMLOCK", rlimitMemlock, 0},
		{"RTPRIO", rlimitRtprio, 0},
		{"NICE", rlimitNice, 0},
		{"MSGQUEUE", rlimitMsgqueue, 0},
		{"CPU", syscall.RLIMIT_CPU, p.cpu},
	}
	var said []string
	for _, l := range limits {
		if err := syscall.Setrlimit(l.resource, &syscall.Rlimit{Cur: l.value, Max: l.value}); err != nil {
			return "", fmt.Errorf("RLIMIT_%s: %w", l.name, err)
		}
		said = append(said, fmt.Sprintf("%s %d", l.name, l.value))
	}
	return strings.Join(said, ", "), nil
}

// Landlock's rights past the ones layers.go names (linux/landlock.h).
const (
	llWriteFile  = 1 << 1
	llRemoveDir  = 1 << 4
	llRemoveFile = 1 << 5
	llMakeDir    = 1 << 7
	llMakeReg    = 1 << 8
	llMakeSock   = 1 << 9
	llMakeFifo   = 1 << 10
	llMakeSym    = 1 << 12
	llConnectTCP = 1 << 1
	llNetRule    = 2
)

// The rights a pane has: beneath a --read path, read and execute; beneath a --write path, all a folder's owner does but
// execute (a socket file it makes is one nothing in the pane can connect to: socket(AF_UNIX) is refused); on a device,
// read and write, and its ioctls where it is a terminal's.
const (
	paneRead     = llExecute | llReadFile
	paneWriteDir = llWriteFile | llReadFile | llReadDir | llRemoveDir | llRemoveFile | llMakeDir | llMakeReg |
		llMakeSock | llMakeFifo | llMakeSym | llRefer | llTruncate
	paneWriteFile = llWriteFile | llReadFile | llTruncate
)

// paneLandlock handles every file right this kernel's Landlock knows, TCP bind and connect, and (ABI 6) its scopes,
// then grants back the pane's rights and TCP connect to `ports`. The /dev/pts tree only with `ownUID` (each terminal
// in it not the pane's is another uid's, and its 0620 mode keeps the pane out); else only the terminal its stdio is,
// and no terminal it makes opens its other end (by path or TIOCGPTPEER).
// It answers the --read paths the pane's uid owns.
func paneLandlock(abi int, reads, writes []string, ports []uint16, ownUID bool) (string, []string, error) {
	fs := uint64(llFsABI1) | llRefer | llTruncate
	if abi >= 5 {
		fs |= llIoctlDev
	}
	attr := struct{ fs, net, scoped uint64 }{fs: fs, net: llNetAll}
	size := uintptr(16)
	if abi >= 6 {
		attr.scoped, size = llScopedAll, 24
	}
	rs, _, e := syscall.RawSyscall(sysno("landlock_create_ruleset"), uintptr(unsafe.Pointer(&attr)), size, 0)
	if e != 0 {
		return "", nil, fmt.Errorf("landlock_create_ruleset: %w", e)
	}
	defer syscall.Close(int(rs))
	var owned []string
	add := func(path string, dir, file uint64, optional bool) error {
		fd, err := syscall.Open(path, oPath|syscall.O_CLOEXEC, 0)
		if err != nil {
			if optional && errors.Is(err, syscall.ENOENT) {
				return nil
			}
			return fmt.Errorf("%s: %w", path, err)
		}
		defer syscall.Close(fd)
		var st syscall.Stat_t
		if err := syscall.Fstat(fd, &st); err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		allowed := file
		if st.Mode&syscall.S_IFMT == syscall.S_IFDIR {
			allowed = dir
		}
		if allowed&fs == 0 {
			return nil
		}
		rule := struct {
			allowed uint64
			fd      int32
		}{allowed & fs, int32(fd)}
		if _, _, e := syscall.RawSyscall6(sysno("landlock_add_rule"), rs, llPathRule, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); e != 0 {
			return fmt.Errorf("landlock_add_rule %s: %w", path, e)
		}
		if int(st.Uid) == os.Getuid() && file == paneRead {
			owned = append(owned, path)
		}
		return nil
	}
	for _, path := range reads {
		if err := add(path, paneRead|llReadDir, paneRead, false); err != nil {
			return "", nil, err
		}
	}
	for _, path := range writes {
		if err := add(path, paneWriteDir, paneWriteFile, false); err != nil {
			return "", nil, err
		}
	}
	terminal := uint64(llReadFile | llWriteFile | llIoctlDev)
	for _, d := range paneDevices {
		if d.path == ptsTree && !ownUID {
			continue
		}
		rights := uint64(llReadFile | llWriteFile)
		if d.ioctl {
			rights = terminal
		}
		dir := uint64(0)
		if d.isTree {
			dir = rights | llReadDir
		}
		if err := add(d.path, dir, rights, true); err != nil {
			return "", nil, err
		}
	}
	if !ownUID {
		for fd := 0; fd <= 2; fd++ {
			if path, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(fd)); err == nil && strings.HasPrefix(path, ptsTree+"/") {
				if err := add(path, 0, terminal, true); err != nil {
					return "", nil, err
				}
			}
		}
	}
	for _, port := range ports {
		rule := struct{ allowed, port uint64 }{llConnectTCP, uint64(port)}
		if _, _, e := syscall.RawSyscall6(sysno("landlock_add_rule"), rs, llNetRule, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); e != 0 {
			return "", nil, fmt.Errorf("landlock_add_rule port %d: %w", port, e)
		}
	}
	if _, _, e := syscall.RawSyscall(sysno("landlock_restrict_self"), rs, 0, 0); e != 0 {
		return "", nil, fmt.Errorf("landlock_restrict_self: %w", e)
	}
	scope := "no scopes (ABI below 6)"
	if abi >= 6 {
		scope = "signals and abstract sockets scoped"
	}
	return fmt.Sprintf("ABI %d: read and execute beneath %d paths, write beneath %d, TCP connect to %v, %s", abi, len(reads), len(writes), ports, scope), owned, nil
}

// paneNet is how a pane's network is held: its TCP sockets the jail's, held to loopback, and Landlock's port rule
// (netHeld); the port rule alone, where the host can't give the jail its listener (netPortRule); held as in netHeld
// in a network-only pane (netOnly, pane_network.go). Either held mode can also have private listening sockets
// (netHeldListening and netListening respectively, pane_listen.go).
type paneNet int

const (
	netHeld paneNet = iota
	netPortRule
	netOnly
	netListening
	netHeldListening
)

// networkOnly says whether `n` is a network-only pane's: no file rule and no signal tier.
func (n paneNet) networkOnly() bool { return n == netOnly || n == netListening }

func (n paneNet) listening() bool { return n == netListening || n == netHeldListening }

// paneSeccomp loads the pane's filter on this thread. Held (netHeld, netOnly), it answers the listener the jail serves
// the pane's calls from; by the port rule, the filter allows TCP sockets and there is none (-1).
func paneSeccomp(net paneNet) (int, error) {
	ins, err := paneFilter(native, uint32(os.Getpid()), net)
	if err != nil {
		return -1, err
	}
	if net == netPortRule {
		if err := installFilter(ins); err != nil {
			return -1, fmt.Errorf("the pane's filter: %w", err)
		}
		return -1, nil
	}
	listener, err := installListener(ins, seccompFilterFlagWaitKillableRecv)
	if err != nil {
		return -1, fmt.Errorf("the pane's filter: %w", err)
	}
	return listener, nil
}

// paneDenied answer EPERM whatever their arguments: a script's list (filter.go denied) less what a CLI needs and
// something else holds (fork and vfork; fchmod and truncate, on files Landlock let it open or reach; socket,
// socketpair and connect, guarded below and by Landlock's TCP rules).
var paneDenied = []string{
	"accept", "accept4", "bind", "listen",
	"io_uring_setup", "io_uring_enter", "io_uring_register",
	"ptrace", "process_vm_readv", "process_vm_writev", "pidfd_open", "pidfd_getfd", "pidfd_send_signal", "kcmp",
	"process_madvise", "process_mrelease", "migrate_pages", "move_pages", "get_robust_list",
	"bpf", "perf_event_open", "userfaultfd", "keyctl", "add_key", "request_key", "modify_ldt", "syslog",
	"mount", "umount2", "pivot_root", "unshare", "setns", "open_tree", "move_mount", "fsopen", "fsconfig", "fsmount",
	"fspick", "mount_setattr", "open_by_handle_at",
	"shmget", "shmat", "shmctl", "semget", "semop", "semtimedop", "semctl", "msgget", "msgsnd", "msgrcv", "msgctl",
	"mq_open", "mq_unlink",
	"chmod", "fchmodat", "fchmodat2", "chown", "fchown", "lchown", "fchownat",
	"utime", "utimes", "futimesat",
	"setxattr", "lsetxattr", "fsetxattr", "removexattr", "lremovexattr", "fremovexattr",
	"inotify_add_watch", "fanotify_init", "fanotify_mark",
}

const (
	afUnix  = 1
	afInet  = 2
	afInet6 = 10
	// socket()'s type: SOCK_STREAM in its low four bits, its flags (SOCK_NONBLOCK, SOCK_CLOEXEC) above.
	sockStream = 1
	sockOther  = 0xe
	ipprotoTCP = 6
	// MSG_FASTOPEN: a sendto or sendmsg that connects a TCP socket without connect(), past Landlock's check.
	msgFastopen = 0x20000000
	// clone's flags no pane process takes: every namespace, CLONE_PARENT (a child of the jail's caller, outside the
	// pane's tree) and CLONE_NEWTIME (its bit is in the exit signal's byte, where no signal number reaches it).
	cloneRefused = 0x7e020000 | 0x8000 | 0x80
	tiocsti      = 0x5412
	tioclinux    = 0x541c
)

// paneIoctlRefused is a script's list and the terminal's two that act as someone else: typing into it (TIOCSTI) and
// the console's own (TIOCLINUX).
var paneIoctlRefused = append(append([]uint32{}, ioctlRefused...), tiocsti, tioclinux)

// paneGuarded are the calls paneFilter checks the arguments of.
var paneGuarded = append(append([]string{}, selfOrCaller...), "setpriority", "ioprio_set", "clone", "socket",
	"socketpair", "sendto", "sendmsg", "sendmmsg", "utimensat", "fcntl", "ioctl", "personality")

// paneFilter is the pane's filter for `self`, the CLI's pid, on architecture `a`: a script's checks (its architecture,
// clone3's ENOSYS, another process's limits, scheduling and priority, fcntl and personality), with the pane's own lists
// and guards. Not a script's death-signal check: a pane's processes set their own (Codex's spawn does, and fails
// without), and clearing one holds nothing back (a forked child starts with none).
func paneFilter(a *arch, self uint32, net paneNet) ([]insn, error) {
	sockets := "notify" // each TCP socket the jail's, held to loopback (pane_sockets.go)
	if net == netPortRule {
		sockets = "allow" // the port rule alone
	}
	var p asm
	p.emit(bpfLdAbs, offArch, "", "")
	p.emit(bpfJeq, a.audit, "arch ok", "")
	p.emit(bpfRet, retKill, "", "")
	p.label("arch ok")
	p.emit(bpfLdAbs, offNr, "", "")
	if a.x32 {
		p.emit(bpfJge, x32Bit, "kill", "")
	}
	p.emit(bpfJgt, a.max, "enosys", "")
	p.emit(bpfJeq, a.nums["clone3"], "enosys", "")
	listening := net.listening()
	if listening {
		// A listening pane (pane_listen.go): its bind() handed to the jail, which answers it with a listener of its own;
		// listen() answered 0 and never run, so no socket listens but the jail's; accept on them as the kernel answers.
		p.emit(bpfJeq, a.nums["bind"], "notify", "")
		p.emit(bpfJeq, a.nums["listen"], "zero", "")
		p.emit(bpfJeq, a.nums["accept"], "allow", "")
		p.emit(bpfJeq, a.nums["accept4"], "allow", "")
		p.emit(bpfJeq, a.nums["setsockopt"], "check setsockopt", "")
	}
	for _, name := range paneDenied {
		if nr, ok := a.nums[name]; ok {
			p.emit(bpfJeq, nr, "eperm", "")
		}
	}
	for _, name := range paneGuarded {
		p.emit(bpfJeq, a.nums[name], "check "+name, "")
	}
	p.emit(bpfRet, retAllow, "", "")

	if listening {
		// setsockopt: never a TCP-MD5 or TCP-AO key (taking its listener's key off would let any peer connect), nor
		// SO_REUSEPORT (another socket on its listener's port).
		p.label("check setsockopt")
		p.emit(bpfLdAbs, offArg0+8, "", "")
		p.emit(bpfJeq, ipprotoTCP, "setsockopt tcp", "")
		p.emit(bpfJeq, solSocket, "", "allow")
		p.emit(bpfLdAbs, offArg0+16, "", "")
		p.emit(bpfJeq, soReuseport, "eperm", "allow")
		p.label("setsockopt tcp")
		p.emit(bpfLdAbs, offArg0+16, "", "")
		p.emit(bpfJeq, tcpMD5Sig, "eperm", "")
		p.emit(bpfJeq, tcpMD5SigExt, "eperm", "")
		p.emit(bpfJge, tcpAOFirst, "", "allow")
		p.emit(bpfJgt, tcpAOLast, "allow", "eperm")
	}

	for _, name := range selfOrCaller {
		p.label("check " + name)
		p.emit(bpfLdAbs, offArg0, "", "")
		p.emit(bpfJeq, 0, "allow", "")
		p.emit(bpfJeq, self, "allow", "eperm")
	}
	for _, c := range []struct {
		name  string
		which uint32
	}{{"setpriority", prioProcess}, {"ioprio_set", ioprioWhoPid}} {
		p.label("check " + c.name)
		p.emit(bpfLdAbs, offArg0, "", "")
		p.emit(bpfJeq, c.which, "", "eperm")
		p.emit(bpfLdAbs, offArg0+8, "", "")
		p.emit(bpfJeq, 0, "allow", "")
		p.emit(bpfJeq, self, "allow", "eperm")
	}
	p.label("check clone")
	p.emit(bpfLdAbs, offArg0, "", "")
	p.emit(bpfJset, cloneRefused, "eperm", "allow")
	// socket: AF_INET or AF_INET6, SOCK_STREAM, TCP (0 or IPPROTO_TCP: never SCTP's or MPTCP's stream, which Landlock's
	// TCP rules don't hold), handed to the jail, which makes it held to loopback (pane_sockets.go); or, where the host
	// can't give the jail that hold, allowed. Landlock then holds the port it connects to.
	p.label("check socket")
	p.emit(bpfLdAbs, offArg0, "", "")
	p.emit(bpfJeq, afInet, "socket type", "")
	p.emit(bpfJeq, afInet6, "socket type", "eperm")
	p.label("socket type")
	p.emit(bpfLdAbs, offArg0+8, "", "")
	p.emit(bpfJset, sockOther, "eperm", "")
	p.emit(bpfJset, sockStream, "", "eperm")
	p.emit(bpfLdAbs, offArg0+16, "", "")
	p.emit(bpfJeq, 0, sockets, "")
	p.emit(bpfJeq, ipprotoTCP, sockets, "eperm")
	// socketpair: AF_UNIX alone, a pair that reaches nothing else.
	p.label("check socketpair")
	p.emit(bpfLdAbs, offArg0, "", "")
	p.emit(bpfJeq, afUnix, "allow", "eperm")
	// sendto, sendmsg and sendmmsg: never MSG_FASTOPEN (flags: sendto's and sendmmsg's fourth argument, sendmsg's third).
	for _, c := range []struct {
		name string
		arg  uint32
	}{{"sendto", 3}, {"sendmsg", 2}, {"sendmmsg", 3}} {
		p.label("check " + c.name)
		p.emit(bpfLdAbs, offArg0+8*c.arg, "", "")
		p.emit(bpfJset, msgFastopen, "eperm", "allow")
	}
	// utimensat with no path (futimens): a file it opened. Both halves of the pointer.
	p.label("check utimensat")
	p.emit(bpfLdAbs, offArg0+8, "", "")
	p.emit(bpfJeq, 0, "", "eperm")
	p.emit(bpfLdAbs, offArg0+12, "", "")
	p.emit(bpfJeq, 0, "allow", "eperm")
	for _, c := range []struct {
		name    string
		refused []uint32
	}{{"fcntl", fcntlRefused}, {"ioctl", paneIoctlRefused}} {
		p.label("check " + c.name)
		p.emit(bpfLdAbs, offArg0+8, "", "")
		for _, cmd := range c.refused {
			p.emit(bpfJeq, cmd, "eperm", "")
		}
		p.emit(bpfRet, retAllow, "", "")
	}
	p.label("check personality")
	p.emit(bpfLdAbs, offArg0, "", "")
	for _, persona := range personalities {
		p.emit(bpfJeq, persona, "allow", "")
	}
	p.emit(bpfRet, retEPERM, "", "")

	p.label("allow")
	p.emit(bpfRet, retAllow, "", "")
	p.label("notify")
	p.emit(bpfRet, retUserNotif, "", "")
	if listening {
		p.label("zero")
		p.emit(bpfRet, retErrno, "", "") // errno 0: the call answers 0 and never runs
	}
	p.label("eperm")
	p.emit(bpfRet, retEPERM, "", "")
	p.label("enosys")
	p.emit(bpfRet, retENOSYS, "", "")
	p.label("kill")
	p.emit(bpfRet, retKill, "", "")
	return p.resolve()
}

// A terminal's ioctls the jail's session step uses: is it one (TCGETS), whose session it is (TIOCGSID), and taking it
// as the session's own (TIOCSCTTY).
const (
	tcgets    = 0x5401
	tiocsctty = 0x540e
	tiocgsid  = 0x5429
)

// paneSession is the script jail's session, with the terminal its caller gave it kept as the session's. The jail leads
// a session either way. Started as its terminal's session leader (forkpty or node-pty, then exec, as agentrun-runas
// run execs), it keeps that session and terminal. When stdin is a terminal that isn't its session's (setsid has just
// made a new session, or its caller made one and gave it none), it takes it (TIOCSCTTY, never from another session):
// /dev/tty then opens, and the CLI, in the jail's foreground group, gets the terminal's resizes and its ^C. A terminal
// it can't take (another session holds it, or stdin is open write-only) refuses the pane: that session reads what the
// person types and sets the terminal's modes (its echo), and the pane would race it for each key with no resize and
// no ^C. A shell that forks the jail, not execs it, leaves it there.
//
// That is the pane's one terminal (onlyItsTerminal): a pty master anywhere, or any other terminal among its stdio and
// kept descriptors, refuses the pane.
func paneSession(keep []int) (string, error) {
	said, err := newSession(false)
	if err != nil {
		return "", err
	}
	if isTerminal(0) {
		// Before TIOCSCTTY, which on a master takes that master's other end as the session's terminal.
		if err := notAMaster(0); err != nil {
			return "", err
		}
		var sid int32
		if _, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, 0, tiocgsid, uintptr(unsafe.Pointer(&sid))); e == 0 && int(sid) == os.Getpid() {
			said += "; stdin its terminal"
		} else if _, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, 0, tiocsctty, 0); e != 0 {
			return "", fmt.Errorf("stdin is a terminal it can't take as its session's (%s): another session holds it, or it is open write-only; exec the jail as its terminal's session leader (forkpty, then exec; a shell that forks it leaves it in the shell's session)", errText(e))
		} else {
			said += "; stdin's terminal taken as its own"
		}
	}
	if err := onlyItsTerminal(keep); err != nil {
		return "", err
	}
	return said, nil
}

// onlyItsTerminal refuses, among stdio and the kept descriptors, every terminal that isn't the session's own, by the
// kernel's answer: TIOCGSID names this session only on its controlling terminal (through /dev/tty too, and in any
// devpts). A pty master is refused outright: writing to it types into whatever runs on its other end (TIOCSTI by
// another name). With no terminal on stdin the session has none, so any terminal at all refuses. A descriptor on
// another terminal (the server's own, inherited from a person's shell) reads what they type and sets its echo.
func onlyItsTerminal(keep []int) error {
	for _, fd := range append([]int{0, 1, 2}, keep...) {
		if !isTerminal(fd) {
			continue
		}
		if err := notAMaster(fd); err != nil {
			return err
		}
		var sid int32
		if _, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, uintptr(fd), tiocgsid, uintptr(unsafe.Pointer(&sid))); e != 0 || int(sid) != os.Getpid() {
			return fmt.Errorf("fd %d is a terminal, not its session's: a pane's one terminal is its session's, on stdin; give it pipes or /dev/null, never the server's own stdio", fd)
		}
	}
	return nil
}

// isTerminal answers whether fd is a terminal: TCGETS answers on one.
func isTerminal(fd int) bool {
	var termios [64]byte
	_, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, uintptr(fd), tcgets, uintptr(unsafe.Pointer(&termios[0])))
	return e == 0
}

// notAMaster refuses a terminal's master end: a Unix 98 one (TIOCGPTN answers on a master alone) or a legacy BSD one
// (device major 2; a kernel with none configured has none to open).
func notAMaster(fd int) error {
	var n uint32
	if _, _, e := syscall.RawSyscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&n))); e == 0 {
		return fmt.Errorf("fd %d is a terminal's pty master: writing to it types into what runs on its other end", fd)
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return fmt.Errorf("fd %d is a terminal it can't stat: %w", fd, err)
	}
	if dev := uint64(st.Rdev); (dev>>8)&0xfff|(dev>>32)&^0xfff == 2 {
		return fmt.Errorf("fd %d is a terminal's legacy pty master: writing to it types into what runs on its other end", fd)
	}
	return nil
}
