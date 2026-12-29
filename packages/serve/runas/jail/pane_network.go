//go:build linux

// A network-only pane (`agentrun-jail pane --network-only`): for a CLI its caller would otherwise run without the jail,
// because the host gives neither signal tier (no uid of the pane's own, Landlock below ABI 6), or because the CLI needs
// what the jail refuses (Claude Code reads its own /proc/self, which a pane gets only with a uid of its own). Such a CLI
// would have the runner's whole network. This holds its network alone, as a held pane's is:
//   - TCP sockets: the jail's, held to the loopback device (pane_sockets.go); every other socket kind, bind, listen,
//     accept, TCP Fast Open and io_uring refused by the pane's filter, as in any pane.
//   - connects: Landlock's TCP rule, to the --connect ports alone (ABI 4, Linux 6.7), handled with no file right, so the
//     CLI reads and writes what its uid may. Together with the hold: its own ports on loopback, and nothing else (the
//     cloud's metadata service, another host, the runner's other addresses, another runner port on loopback). The
//     kernel checks each connect: the jail reads nothing of the CLI, so a CLI no process of its uid may read (one the
//     kernel started non-dumpable, an exec-only program) is held the same.
//   - processes: the CLI's own Landlock domain, nested in the jail's (pane-child), so a ptrace-mode read of a process
//     outside it (the runner's /proc/<pid>/environ, its memory) is refused, and at ABI 6 its signals reach its own
//     domain alone.
//   - the pane's end: SIGKILL to the jail's own descendants (killDescendants), never kill -1: the jail's own domain
//     scopes no signal, so kill -1 would reach every process of the runner's uid.
//   - its caller's way in, for a CLI that is a server to it (--serve FD, pane_serve.go): one listener, which that caller
//     alone can connect to.
//   - every other pane layer: the kept environment and descriptors, no capabilities, no_new_privs, limits, the session,
//     the subreaper, and the pane's filter.
//
// What it doesn't hold, and the jail does: files. The CLI reads and writes what the runner's uid may, the runner's own
// files among them (its keys there, and code an unconfined process of that uid runs later). Below ABI 6 it may also
// signal the runner's processes. It stops a CLI told to fetch something, not one working to escape: a uid of its own
// (tier A) closes the rest.
//
// Its gate refuses, and nothing runs, where it can't hold the network: Landlock below ABI 4, or no listener for the
// hold (seccomp refused, or a filter above with a listener of its own, EBUSY). Its caller then runs the CLI without it
// and says so. Past the gate it fails closed, as a held pane does.
package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// paneStep is one of a pane's layers: its name on the jail's lines, and what applies it.
type paneStep struct {
	name string
	run  func() (string, error)
}

// runPaneSteps applies each layer in order and stops at the first failure.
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

// confineNetworkOnly is confinePane for a network-only pane: every layer but the file rules and the signal tier, and a
// gate that asks only what holding its network needs. It never runs one without the hold.
func confineNetworkOnly(p panePolicy) (callerFd int, net paneNet, listening []int, done []layer, err error) {
	callerFd, net = -1, netOnly
	if p.listens > 0 || p.door != nil {
		net = netListening
	}
	var abi int
	steps := []paneStep{
		{"user", refuseRoot},
		{"kept", func() (string, error) { return "", keptOpen(p.keepFds) }},
		{"parent", func() (string, error) { return endWithCaller(p.parent) }},
		{"gate", func() (string, error) {
			var err error
			if abi, err = landlockABI(); err == nil {
				err = netGate(abi)
			}
			if err == nil {
				err = listenerGate()
			}
			if err == nil && net.listening() {
				err = listenGate()
			}
			if err != nil {
				return "", fmt.Errorf("a network-only pane's network can't be held here: %w", err)
			}
			if callerFd, err = openPidfd(p.parent); err != nil {
				return "", fmt.Errorf("its caller: %w", err)
			}
			if now := os.Getppid(); now != p.parent {
				return "", fmt.Errorf("its caller, pid %d, went before the gate", p.parent)
			}
			if p.door != nil {
				if err := p.door.check(p.parent); err != nil {
					return "", err
				}
			}
			nnp, _, _ := syscall.RawSyscall(syscall.SYS_PRCTL, 39, 0, 0) // PR_GET_NO_NEW_PRIVS
			listens := ""
			if p.door != nil {
				listens = fmt.Sprintf("; listening: 1 socket the jail made, on loopback, which its caller alone can connect to, through descriptor %d", p.door.fd)
			}
			if p.listens > 0 {
				sockets := "sockets"
				if p.listens == 1 {
					sockets = "socket"
				}
				listens = fmt.Sprintf("; listening: %d %s the jail made, on loopback, which no peer can connect to", p.listens, sockets)
			}
			return fmt.Sprintf("network only: no file rule and no signal tier, its caller's uid; Landlock ABI %d; kernel %s; no_new_privs at start %d; network: TCP held to loopback, connect to ports %v alone%s",
				abi, kernelRelease(), nnp, p.connect, listens), nil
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
	listening, done, err = runPaneLayers(steps, p.listeners(), func() (string, error) { return networkLandlock(abi, p.connect) })
	return callerFd, net, listening, done, err
}

// listeners is what makes the pane's listeners, or nil for a pane with none.
func (p panePolicy) listeners() func() ([]int, string, error) {
	switch {
	case p.door != nil:
		return p.door.listener
	case p.listens > 0:
		return func() ([]int, string, error) { return paneListeners(p.listens) }
	}
	return nil
}

// Both modes create listeners after descriptor cleanup and before Landlock denies bind.
// The caller supplies the Landlock policy for its mode. A failed layer leaves no listeners.
func runPaneLayers(steps []paneStep, listeners func() ([]int, string, error), landlock func() (string, error)) (listening []int, done []layer, err error) {
	if listeners != nil {
		steps = append(steps, paneStep{"listeners", func() (string, error) {
			var said string
			var err error
			listening, said, err = listeners()
			return said, err
		}})
	}
	steps = append(steps, paneStep{"landlock", landlock})
	done, err = runPaneSteps(steps)
	if err != nil {
		for _, fd := range listening {
			syscall.Close(fd)
		}
		listening = nil
	}
	return listening, done, err
}

// networkLandlock is a network-only pane's Landlock: it handles TCP bind and connect, and grants back TCP connect to
// `ports`. Of the file rights it handles REFER alone, granted beneath /: a domain refuses every rename or link across
// folders unless it grants REFER (as nestDomain's does), so a domain that handled no file right would still take that.
func networkLandlock(abi int, ports []uint16) (string, error) {
	attr := struct{ fs, net uint64 }{fs: llRefer, net: llNetAll}
	rs, _, e := syscall.RawSyscall(sysno("landlock_create_ruleset"), uintptr(unsafe.Pointer(&attr)), unsafe.Sizeof(attr), 0)
	if e != 0 {
		return "", fmt.Errorf("landlock_create_ruleset: %w", e)
	}
	defer syscall.Close(int(rs))
	root, err := syscall.Open("/", oPath|syscall.O_CLOEXEC, 0)
	if err != nil {
		return "", fmt.Errorf("/: %w", err)
	}
	defer syscall.Close(root)
	refer := struct {
		allowed uint64
		fd      int32
	}{llRefer, int32(root)}
	if _, _, e := syscall.RawSyscall6(sysno("landlock_add_rule"), rs, llPathRule, uintptr(unsafe.Pointer(&refer)), 0, 0, 0); e != 0 {
		return "", fmt.Errorf("landlock_add_rule /: %w", e)
	}
	for _, port := range ports {
		rule := struct{ allowed, port uint64 }{llConnectTCP, uint64(port)}
		if _, _, e := syscall.RawSyscall6(sysno("landlock_add_rule"), rs, llNetRule, uintptr(unsafe.Pointer(&rule)), 0, 0, 0); e != 0 {
			return "", fmt.Errorf("landlock_add_rule port %d: %w", port, e)
		}
	}
	if _, _, e := syscall.RawSyscall(sysno("landlock_restrict_self"), rs, 0, 0); e != 0 {
		return "", fmt.Errorf("landlock_restrict_self: %w", e)
	}
	return fmt.Sprintf("ABI %d: TCP connect to %v alone; of the file rights, renames across folders, granted beneath /", abi, ports), nil
}

// killDescendants sends SIGKILL to each child of the jail: the pane's processes, and every orphan of theirs it took in
// as their subreaper. Each is held by a pidfd and checked still the jail's child before the signal, so a pid that
// another process took after a child ended is never signaled. A grandchild becomes the jail's child once its parent is
// killed: reapPane calls this until no child is left.
func killDescendants() error {
	// Only the main thread runs under the pane's file rules. Inspect /proc on another
	// thread so a terminal needs no extra read grant. Signal only on the confined thread.
	children := make(chan int)
	go childHandles(children)
	for fd := range children {
		syscall.RawSyscall6(sysno("pidfd_send_signal"), uintptr(fd), uintptr(syscall.SIGKILL), 0, 0, 0, 0)
		syscall.Close(fd)
	}
	return nil
}

func childHandles(children chan<- int) {
	defer close(children)
	self := os.Getpid()
	for _, pid := range childrenOfSelf("/proc/self/task") {
		fd, err := openPidfd(pid)
		if err != nil {
			continue // ended
		}
		if parent, ok := parentOf(pid); ok && parent == self {
			children <- fd
		} else {
			syscall.Close(fd)
		}
	}
}

// Each thread has its own children list, including any orphans it adopted.
// Kernels without CONFIG_PROC_CHILDREN omit these lists.
func childrenOfSelf(tasksDir string) []int {
	tasks, err := os.ReadDir(tasksDir)
	if err != nil {
		return childrenByParent()
	}
	var pids []int
	for _, task := range tasks {
		list, err := os.ReadFile(tasksDir + "/" + task.Name() + "/children")
		if err != nil {
			return childrenByParent()
		}
		for _, field := range strings.Fields(string(list)) {
			if n, err := strconv.Atoi(field); err == nil {
				pids = append(pids, n)
			}
		}
	}
	return pids
}

// childHandles checks parentage again after opening each pidfd.
func childrenByParent() []int {
	self := os.Getpid()
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var children []int
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		if parent, ok := parentOf(pid); ok && parent == self {
			children = append(children, pid)
		}
	}
	return children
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
