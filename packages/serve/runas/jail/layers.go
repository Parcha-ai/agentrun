//go:build linux

package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// policy is what the caller gives the jail for one child: who the caller is, the paths its program may read and run,
// and its limits.
type policy struct {
	parent  int // the caller's pid (--parent): the jail runs its program only while that process is its parent
	reads   []string
	cpu     uint64 // RLIMIT_CPU in seconds, soft and hard alike: the kernel kills at it (the caller's deadline comes first)
	memory  uint64 // RLIMIT_AS in bytes
	files   uint64 // RLIMIT_NOFILE
	threads uint64 // RLIMIT_NPROC's headroom over the tasks the uid runs when the jail starts
}

// The most each limit may be: a limit far above any script's need is no limit (and RLIMIT_CPU's seconds overflow the
// kernel's timer arithmetic long before 2^64).
const (
	maxCPU     = 86400
	maxMemory  = 64 << 30
	maxFiles   = 1 << 16
	maxThreads = 1 << 16
)

// layer is one step of the confinement as it went: its name, whether it holds, and what it set or why it failed.
type layer struct {
	Layer  string `json:"layer"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
}

// confine applies every layer to this thread, in order, and stops at the first that fails: the caller then runs
// nothing. Each holds across the exec that follows on this same thread (runtime.LockOSThread in init), and no step
// needs a capability.
func confine(p policy) ([]layer, error) {
	var done []layer
	step := func(name string, run func() (string, error)) error {
		detail, err := run()
		if err != nil {
			done = append(done, layer{Layer: name, Detail: err.Error()})
			return fmt.Errorf("%s: %w", name, err)
		}
		done = append(done, layer{Layer: name, OK: true, Detail: detail})
		return nil
	}
	steps := []struct {
		name string
		run  func() (string, error)
	}{
		{"user", refuseRoot},
		{"parent", func() (string, error) { return dieWithCaller(p.parent) }},
		// First: CAP_SYS_RESOURCE or CAP_SYS_ADMIN would exempt the count below from RLIMIT_NPROC.
		{"capabilities", dropCaps},
		{"threads", func() (string, error) { return capThreads(p.threads) }},
		{"session", newSession},
		{"descriptors", closeAbove2},
		{"limits", func() (string, error) { return setLimits(p) }},
		{"no_new_privs", noNewPrivs},
		{"landlock", func() (string, error) { return landlock(p.reads) }},
		{"seccomp", func() (string, error) { return seccomp() }},
	}
	for _, s := range steps {
		if err := step(s.name, s.run); err != nil {
			return done, err
		}
	}
	return done, nil
}

// refuseRoot runs the program only as one plain uid and gid, neither root's: RLIMIT_NPROC does not hold for uid 0, root
// owns the files the rest keep out of reach, and a real or saved id other than the effective one is one the program
// could switch to (setresuid is not filtered), which resets the parent-death signal.
func refuseRoot() (string, error) {
	uids, gids, groups, err := ids()
	if err != nil {
		return "", err
	}
	if err := idsRefused(uids, gids, groups); err != nil {
		return "", err
	}
	return fmt.Sprintf("uid %d, gid %d", uids[0], gids[0]), nil
}

// ids are this process's real, effective and saved uids and gids, and its supplementary groups.
func ids() (uids, gids [3]int, groups []int, err error) {
	var u, g [3]uint32
	if _, _, e := syscall.RawSyscall(syscall.SYS_GETRESUID, uintptr(unsafe.Pointer(&u[0])), uintptr(unsafe.Pointer(&u[1])), uintptr(unsafe.Pointer(&u[2]))); e != 0 {
		return uids, gids, nil, fmt.Errorf("getresuid: %w", e)
	}
	if _, _, e := syscall.RawSyscall(syscall.SYS_GETRESGID, uintptr(unsafe.Pointer(&g[0])), uintptr(unsafe.Pointer(&g[1])), uintptr(unsafe.Pointer(&g[2]))); e != 0 {
		return uids, gids, nil, fmt.Errorf("getresgid: %w", e)
	}
	if groups, err = syscall.Getgroups(); err != nil {
		return uids, gids, nil, fmt.Errorf("getgroups: %w", err)
	}
	return [3]int{int(u[0]), int(u[1]), int(u[2])}, [3]int{int(g[0]), int(g[1]), int(g[2])}, groups, nil
}

// effectiveCaps is this thread's effective capability set (capget, version 3: two 32-bit words).
func effectiveCaps() (uint64, error) {
	hdr := struct {
		version uint32
		pid     int32
	}{0x20080522, 0} // _LINUX_CAPABILITY_VERSION_3, this thread
	var data [2]struct{ effective, permitted, inheritable uint32 }
	if _, _, e := syscall.RawSyscall(syscall.SYS_CAPGET, uintptr(unsafe.Pointer(&hdr)), uintptr(unsafe.Pointer(&data[0])), 0); e != 0 {
		return 0, fmt.Errorf("capget: %w", e)
	}
	return uint64(data[0].effective) | uint64(data[1].effective)<<32, nil
}

// idsRefused is why the jail won't run as real, effective and saved `uids` and `gids` with supplementary `groups`.
func idsRefused(uids, gids [3]int, groups []int) error {
	for _, id := range uids {
		if id == 0 {
			return errors.New("refusing to run as uid 0")
		}
	}
	if uids[0] != uids[1] || uids[1] != uids[2] {
		return fmt.Errorf("uids %d/%d/%d (real/effective/saved) differ", uids[0], uids[1], uids[2])
	}
	for _, id := range gids {
		if id == 0 {
			return errors.New("refusing to run as gid 0")
		}
	}
	if gids[0] != gids[1] || gids[1] != gids[2] {
		return fmt.Errorf("gids %d/%d/%d (real/effective/saved) differ", gids[0], gids[1], gids[2])
	}
	for _, id := range groups {
		if id == 0 {
			return errors.New("refusing to run in group 0")
		}
	}
	return nil
}

// dieWithCaller has the kernel SIGKILL the program when its caller goes, so a script that never ends on its own
// doesn't outlive the run that started it: the parent-death signal, which the exec keeps (the program is no setuid
// binary, and no_new_privs makes none one), and which the filter keeps it from clearing. Set first, then checked: the
// caller names itself (--parent), and a jail whose parent is not that pid (the caller went before the signal was set,
// and the jail is a reaper's now) runs nothing. The kernel sends the signal when the caller's thread that started the
// jail ends, so a caller starts it from its main thread, never from a worker thread that may end first. A program past
// its engine can still drop it, by an exec from another thread (the kernel starts every thread without it); the CPU
// limit (setLimits) then ends one that loops, and the caller's group kill one that doesn't.
func dieWithCaller(parent int) (string, error) {
	if err := prctl(1, uintptr(syscall.SIGKILL), 0, 0, 0); err != nil { // PR_SET_PDEATHSIG
		return "", err
	}
	if now := os.Getppid(); now != parent {
		return "", fmt.Errorf("its caller, pid %d, is not its parent (pid %d): gone, or never it", parent, now)
	}
	return "SIGKILL when pid " + strconv.Itoa(parent) + " goes", nil
}

// capThreads sets RLIMIT_NPROC to the tasks the kernel counts against this uid now plus `headroom`. The kernel counts
// every task of the real uid in its user namespace at each clone, so the child can start about `headroom` threads,
// more as the uid's other tasks end and fewer as they start: never a bomb. A pids cgroup, where the pod has one, is
// the exact cap and the caller's to add; a script host starts its threads before it says it is ready, so a later
// burst of the uid's tasks can't leave it short of them.
func capThreads(headroom uint64) (string, error) {
	if headroom == 0 {
		// No caller turns a layer off: a script runs with every layer or not at all.
		return "", errors.New("--threads 0 would leave the uid's tasks uncapped")
	}
	if headroom > maxThreads {
		return "", fmt.Errorf("--threads %d is above %d, the most the jail allows", headroom, maxThreads)
	}
	n, err := kernelTasks()
	if err != nil {
		return "", err
	}
	if n == 0 {
		// A process started under a limit of 1, beside this one: the kernel is not holding this uid to RLIMIT_NPROC.
		return "", errors.New("RLIMIT_NPROC is not enforced here: a process starts under a limit of 1")
	}
	limit := n + headroom
	if err := syscall.Setrlimit(rlimitNproc, &syscall.Rlimit{Cur: limit, Max: limit}); err != nil {
		return "", err
	}
	return fmt.Sprintf("RLIMIT_NPROC %d (the uid's %d tasks + %d)", limit, n, headroom), nil
}

// kernelTasks finds how many tasks the kernel counts against this uid's RLIMIT_NPROC: one less than the lowest soft
// limit under which one more process starts, found by halving (about 22 forks). /proc can't say: in a container with
// no user namespace of its own, it shows this pid namespace's tasks, while the kernel counts the uid's in every
// container (measured: 2 shown, about 14,000 counted). While the soft limit is below the count no new thread can
// start, so every call here is raw: the Go runtime is never asked for one.
func kernelTasks() (uint64, error) {
	var was rlimit
	if e := prlimit(nil, &was); e != 0 {
		return 0, fmt.Errorf("RLIMIT_NPROC: %w", e)
	}
	defer prlimit(&was, nil)
	hi := min(was.max, 1<<22) // the kernel's highest pid_max
	lo := uint64(1)
	for lo < hi {
		mid := lo + (hi-lo)/2
		if forksUnder(mid, was.max) {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	// At the top, no limit the hard one allows lets a process start. Anywhere below it, the boundary found is the count,
	// give or take what the uid's other tasks did during the search.
	if lo == min(was.max, 1<<22) && !forksUnder(lo, was.max) {
		return 0, fmt.Errorf("this uid is at its hard RLIMIT_NPROC (%d): no process starts", was.max)
	}
	return lo - 1, nil
}

type rlimit struct{ cur, max uint64 }

func prlimit(set, old *rlimit) syscall.Errno {
	_, _, e := syscall.RawSyscall6(sysno("prlimit64"), 0, rlimitNproc, uintptr(unsafe.Pointer(set)), uintptr(unsafe.Pointer(old)), 0, 0)
	return e
}

// forksUnder reports whether a process starts under a soft RLIMIT_NPROC of `limit`.
func forksUnder(limit, max uint64) bool {
	if e := prlimit(&rlimit{limit, max}, nil); e != 0 {
		return false
	}
	pid, e := forkAndExit()
	if e != 0 {
		return false
	}
	var status int32
	syscall.RawSyscall6(syscall.SYS_WAIT4, pid, uintptr(unsafe.Pointer(&status)), 0, 0, 0, 0)
	return true
}

// forkAndExit starts a process that leaves at once, by exit_group alone, before running any Go.
//
//go:nosplit
func forkAndExit() (uintptr, syscall.Errno) {
	pid, _, e := syscall.RawSyscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
	if e == 0 && pid == 0 {
		syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
	}
	return pid, e
}

// newSession makes the child a session and process-group leader, so its caller ends it and anything it left by
// killing the group. A child its caller already started in a session of its own (detached) is one.
func newSession() (string, error) {
	if _, err := syscall.Setsid(); err != nil {
		if sid, _, e := syscall.RawSyscall(syscall.SYS_GETSID, 0, 0, 0); e != 0 || int(sid) != os.Getpid() {
			return "", err
		}
	}
	return "session and group " + strconv.Itoa(os.Getpid()), nil
}

// closeAbove2 marks every descriptor above stdio close-on-exec: the run's keys (fd 3) and channel (fd 4) never reach
// the program. Marked, not closed: the Go runtime's own descriptors (its poller's) keep working until the exec.
func closeAbove2() (string, error) {
	_, _, e := syscall.RawSyscall(sysno("close_range"), 3, ^uintptr(0), closeRangeCloexec)
	if e == 0 {
		return "close-on-exec above 2 (close_range)", nil
	}
	if e != syscall.ENOSYS && e != syscall.EINVAL {
		return "", e
	}
	// Without it, each descriptor /proc/self/fd lists, whatever its number: a caller may hold one above the
	// RLIMIT_NOFILE it then lowered, which a loop up to that limit never reaches. No /proc to list them: no jail.
	n, err := markListed()
	if err != nil {
		return "", fmt.Errorf("close_range has no CLOSE_RANGE_CLOEXEC here, and /proc/self/fd: %w", err)
	}
	return fmt.Sprintf("close-on-exec on the %d descriptors above 2 /proc/self/fd lists (no CLOSE_RANGE_CLOEXEC)", n), nil
}

// markListed marks close-on-exec each descriptor above 2 that /proc/self/fd lists, and says how many.
func markListed() (int, error) {
	dir, err := syscall.Open("/proc/self/fd", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return 0, err
	}
	defer syscall.Close(dir)
	buf := make([]byte, 8192)
	marked := 0
	for {
		n, err := syscall.Getdents(dir, buf)
		if err != nil {
			return 0, err
		}
		if n == 0 {
			return marked, nil
		}
		// struct linux_dirent64: d_ino 8, d_off 8, d_reclen 2, d_type 1, then the name, NUL-terminated.
		for off := 0; off+19 <= n; {
			reclen := int(binary.LittleEndian.Uint16(buf[off+16:]))
			if reclen < 19 || off+reclen > n {
				return 0, fmt.Errorf("a directory entry of %d bytes", reclen)
			}
			name := buf[off+19 : off+reclen]
			off += reclen
			if i := bytes.IndexByte(name, 0); i >= 0 {
				name = name[:i]
			}
			fd, err := strconv.Atoi(string(name))
			if err != nil || fd <= 2 || fd == dir {
				continue
			}
			if _, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_SETFD, syscall.FD_CLOEXEC); e != 0 && e != syscall.EBADF {
				return 0, fmt.Errorf("descriptor %d: %w", fd, e)
			}
			marked++
		}
	}
}

// CLOSE_RANGE_CLOEXEC (Linux 5.11).
const closeRangeCloexec = 4

func setLimits(p policy) (string, error) {
	type lim struct {
		name     string
		resource int
		value    uint64
	}
	limits := []lim{
		{"AS", syscall.RLIMIT_AS, p.memory},
		{"CORE", syscall.RLIMIT_CORE, 0},
		{"FSIZE", syscall.RLIMIT_FSIZE, 0},
		{"NOFILE", syscall.RLIMIT_NOFILE, p.files},
	}
	// Always a CPU limit: the end of a program that dropped its parent-death signal (dieWithCaller) and loops.
	if p.cpu == 0 {
		return "", errors.New("--cpu 0 would leave the program's CPU time unbounded")
	}
	for _, c := range []struct {
		flag       string
		value, max uint64
	}{{"--cpu", p.cpu, maxCPU}, {"--memory", p.memory, maxMemory}, {"--files", p.files, maxFiles}} {
		if c.value > c.max {
			return "", fmt.Errorf("%s %d is above %d, the most the jail allows", c.flag, c.value, c.max)
		}
	}
	limits = append(limits, lim{"CPU", syscall.RLIMIT_CPU, p.cpu})
	var said []string
	for _, l := range limits {
		if err := syscall.Setrlimit(l.resource, &syscall.Rlimit{Cur: l.value, Max: l.value}); err != nil {
			return "", fmt.Errorf("RLIMIT_%s: %w", l.name, err)
		}
		said = append(said, fmt.Sprintf("%s %d", l.name, l.value))
	}
	return strings.Join(said, ", "), nil
}

func prctl(op, a2, a3, a4, a5 uintptr) error {
	if _, _, e := syscall.RawSyscall6(syscall.SYS_PRCTL, op, a2, a3, a4, a5, 0); e != 0 {
		return e
	}
	return nil
}

// dropCaps empties this thread's ambient, effective, permitted and inheritable sets. The jail binary has no file
// capabilities, but a caller may hold some where no_new_privs is off.
func dropCaps() (string, error) {
	if err := prctl(47, 4, 0, 0, 0); err != nil && !errors.Is(err, syscall.EINVAL) { // PR_CAP_AMBIENT, CLEAR_ALL
		return "", fmt.Errorf("clear ambient: %w", err)
	}
	hdr := struct {
		version uint32
		pid     int32
	}{0x20080522, 0} // _LINUX_CAPABILITY_VERSION_3, this thread
	var data [2]struct{ effective, permitted, inheritable uint32 }
	if _, _, e := syscall.RawSyscall(syscall.SYS_CAPSET, uintptr(unsafe.Pointer(&hdr)), uintptr(unsafe.Pointer(&data[0])), 0); e != 0 {
		return "", fmt.Errorf("capset: %w", e)
	}
	return "none held", nil
}

func noNewPrivs() (string, error) {
	if err := prctl(38, 1, 0, 0, 0); err != nil { // PR_SET_NO_NEW_PRIVS
		return "", err
	}
	return "set", nil
}

// RLIMIT_NPROC, the same on amd64 and arm64 (asm-generic/resource.h); package syscall does not name it.
const rlimitNproc = 6

// Landlock's rights, as linux/landlock.h numbers them.
const (
	llExecute   = 1 << 0
	llReadFile  = 1 << 2
	llReadDir   = 1 << 3
	llFsABI1    = 1<<13 - 1
	llRefer     = 1 << 13 // ABI 2
	llTruncate  = 1 << 14 // ABI 3
	llIoctlDev  = 1 << 15 // ABI 5
	llNetAll    = 1<<0 | 1<<1
	llScopedAll = 1<<0 | 1<<1 // abstract UNIX sockets, signals: ABI 6
	llPathRule  = 1
	oPath       = 0x200000
)

// landlock handles every file right this kernel's Landlock knows (and, where it has them, TCP and the scopes), and
// grants back only read and execute beneath `reads`: nothing else on any file system, /proc included, is reachable.
func landlock(reads []string) (string, error) {
	abi, _, e := syscall.RawSyscall(sysno("landlock_create_ruleset"), 0, 0, 1) // LANDLOCK_CREATE_RULESET_VERSION
	if e != 0 {
		return "", fmt.Errorf("Landlock is not available here: %w", e)
	}
	fs := uint64(llFsABI1)
	if abi >= 2 {
		fs |= llRefer
	}
	if abi >= 3 {
		fs |= llTruncate
	}
	if abi >= 5 {
		fs |= llIoctlDev
	}
	attr := struct{ fs, net, scoped uint64 }{fs: fs}
	size := uintptr(8)
	if abi >= 4 {
		attr.net, size = llNetAll, 16
	}
	if abi >= 6 {
		attr.scoped, size = llScopedAll, 24
	}
	rs, _, e := syscall.RawSyscall(sysno("landlock_create_ruleset"), uintptr(unsafe.Pointer(&attr)), size, 0)
	if e != 0 {
		return "", fmt.Errorf("landlock_create_ruleset: %w", e)
	}
	defer syscall.Close(int(rs))
	for _, path := range reads {
		fd, err := syscall.Open(path, oPath|syscall.O_CLOEXEC, 0)
		if err != nil {
			return "", fmt.Errorf("%s: %w", path, err)
		}
		var st syscall.Stat_t
		err = syscall.Fstat(fd, &st)
		if err != nil {
			syscall.Close(fd)
			return "", fmt.Errorf("%s: %w", path, err)
		}
		allowed := uint64(llExecute | llReadFile)
		if st.Mode&syscall.S_IFMT == syscall.S_IFDIR {
			allowed |= llReadDir
		}
		rule := struct {
			allowed uint64
			fd      int32
		}{allowed, int32(fd)}
		_, _, e := syscall.RawSyscall6(sysno("landlock_add_rule"), rs, llPathRule, uintptr(unsafe.Pointer(&rule)), 0, 0, 0)
		syscall.Close(fd)
		if e != 0 {
			return "", fmt.Errorf("landlock_add_rule %s: %w", path, e)
		}
	}
	if _, _, e := syscall.RawSyscall(sysno("landlock_restrict_self"), rs, 0, 0); e != 0 {
		return "", fmt.Errorf("landlock_restrict_self: %w", e)
	}
	return fmt.Sprintf("ABI %d, read and execute beneath %d paths", abi, len(reads)), nil
}

// seccomp loads the filter for this process: its pid is the one the program keeps after the exec.
func seccomp() (string, error) {
	ins, err := program(native, uint32(os.Getpid()))
	if err != nil {
		return "", err
	}
	if err := installFilter(ins); err != nil {
		return "", err
	}
	return fmt.Sprintf("%s filter, %d instructions", native.name, len(ins)), nil
}
