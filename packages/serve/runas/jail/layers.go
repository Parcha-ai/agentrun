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
	data    uint64 // RLIMIT_DATA in bytes
	files   uint64 // RLIMIT_NOFILE
	threads uint64 // RLIMIT_NPROC's headroom over the tasks the uid runs when the jail starts
	// groupLeaderOK (--group-leader-ok): a program its caller started as a process-group leader of its own runs in its
	// caller's session, with no controlling terminal; its filter refuses typing into a terminal (filterOpts.noTTYInput).
	groupLeaderOK bool
	// unixPairs (--unix-pairs): its filter lets socketpair make an AF_UNIX pair (filterOpts.unixPairs).
	unixPairs bool
	// threadsHardOK (--threads-hard-ok): where the uid's tasks plus `threads` pass the hard RLIMIT_NPROC in force, which
	// an unprivileged jail can't raise, the program gets that hard limit (which already bounds the uid) instead of a
	// refusal.
	threadsHardOK bool
	// holdStops (--hold-stops): the program starts with the platform's stop signals blocked (holdStops).
	holdStops bool
}

// The most each limit may be: a limit far above any script's need is no limit (and RLIMIT_CPU's seconds overflow the
// kernel's timer arithmetic long before 2^64).
const (
	maxCPU = 86400
	// Address space: a code-mode host's V8 reserves about 1.35 TiB it never touches (its sandbox), and RLIMIT_DATA
	// bounds what it writes. The default stays defaultMemory.
	maxMemory  = 2 << 40
	maxData    = 64 << 30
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
		{"threads", func() (string, error) { return capThreads(p.threads, p.threadsHardOK) }},
		{"session", func() (string, error) { return newSession(p.groupLeaderOK) }},
		{"descriptors", closeAbove2},
		{"limits", func() (string, error) { return setLimits(p) }},
		{"no_new_privs", noNewPrivs},
		{"landlock", func() (string, error) { return landlock(p.reads) }},
		{"seccomp", func() (string, error) {
			return seccomp(filterOpts{unixPairs: p.unixPairs, noTTYInput: p.groupLeaderOK})
		}},
	}
	for _, s := range steps {
		if err := step(s.name, s.run); err != nil {
			return done, err
		}
	}
	return done, nil
}

// holdStops blocks SIGTERM, SIGINT and SIGHUP on this thread, which the exec that follows keeps. A platform that stops a
// machine may signal every process in it, and a code-mode host ended by that takes the script it runs with it, though its
// runner still has its drain to finish the turn. Codex blocks these for itself, not for the host it starts. The host still
// ends with its caller: on the end of its stdin, and by its parent-death signal, a SIGKILL (dieWithCaller).
func holdStops() error {
	var set uint64
	for _, s := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP} {
		set |= 1 << (uint(s) - 1)
	}
	// SIG_BLOCK is 0; the kernel's signal set is 8 bytes on both architectures.
	if _, _, e := syscall.RawSyscall6(syscall.SYS_RT_SIGPROCMASK, 0, uintptr(unsafe.Pointer(&set)), 0, 8, 0, 0); e != 0 {
		return fmt.Errorf("rt_sigprocmask: %w", e)
	}
	return nil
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
func capThreads(headroom uint64, hardOK bool) (string, error) {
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
	// A limit above the hard one in force can't be set without CAP_SYS_RESOURCE. By default that is a refusal (EPERM
	// below); with `hardOK` the program gets the hard limit, which already bounds the uid, so long as it leaves room above
	// the uid's tasks.
	var now syscall.Rlimit
	if err := syscall.Getrlimit(rlimitNproc, &now); err != nil {
		return "", err
	}
	limit, held := n+headroom, ""
	if hardOK && limit > now.Max {
		if now.Max <= n {
			return "", fmt.Errorf("the hard RLIMIT_NPROC %d leaves no room above the uid's %d tasks", now.Max, n)
		}
		limit, held = now.Max, fmt.Sprintf(", held to the hard limit %d", now.Max)
	}
	if err := syscall.Setrlimit(rlimitNproc, &syscall.Rlimit{Cur: limit, Max: limit}); err != nil {
		return "", err
	}
	return fmt.Sprintf("RLIMIT_NPROC %d (the uid's %d tasks + %d%s)", limit, n, headroom, held), nil
}

// kernelTasks finds how many tasks the kernel counts against this uid's RLIMIT_NPROC: one less than the lowest soft
// limit under which one more process starts, found by halving (about 22 forks). /proc can't say: in a container with
// no user namespace of its own, it shows this pid namespace's tasks, while the kernel counts the uid's in every
// container (measured: 2 shown, about 14,000 counted).
//
// The halving runs in a child of this process (countInChild), never here. It lowers the soft limit at each step, and
// RLIMIT_NPROC holds every thread of the process it is set on: here, a thread the Go runtime starts on its own (a GC
// worker, the hand-off after a preemption) would fail under it and, past the runtime's retries, end the process. The
// child holds only the thread that forked it, so no thread of the runtime lives there to need starting, and this
// process's limit never goes down. Its soft limit goes up to its hard one first, so the fork of that child isn't held to
// a soft limit the uid's other tasks have passed.
func kernelTasks() (uint64, error) {
	var was rlimit
	if e := prlimit(nil, &was); e != 0 {
		return 0, fmt.Errorf("RLIMIT_NPROC: %w", e)
	}
	if was.cur < was.max {
		// The fork of the child that counts is held to this soft limit: the uid's other processes can carry its tasks
		// past it, under the hard one. Raise it, never lower it; capThreads sets both next.
		if e := prlimit(&rlimit{was.max, was.max}, nil); e != 0 {
			return 0, fmt.Errorf("RLIMIT_NPROC: raising the soft limit to the hard one: %w", e)
		}
	}
	top := min(was.max, 1<<22) // the kernel's highest pid_max
	found, err := countInChild(top, was.max)
	if err != nil {
		return 0, err
	}
	return tasksBesides(found, top, was.max)
}

// counted is what the count's child found: the lowest soft limit in [1, top] under which it started one more process,
// and whether one started under it (below top, one always did).
type counted struct{ lowest, started uint64 }

// tasksBesides turns what the count's child found into the uid's tasks besides that child, or says why there is no
// count. 0 says the kernel is not holding this uid to RLIMIT_NPROC: a process started under a limit of 1, or under 2
// with the child alone counted.
func tasksBesides(found counted, top, max uint64) (uint64, error) {
	switch {
	case found.lowest == 0 || found.lowest > top || found.started > 1:
		return 0, fmt.Errorf("RLIMIT_NPROC: the count answered %d, %d, outside 1..%d", found.lowest, found.started, top)
	case found.started == 0:
		return 0, fmt.Errorf("this uid is at its hard RLIMIT_NPROC (%d): no process starts", max)
	case found.lowest <= 2:
		return 0, nil
	}
	// lowest-1 tasks were counted, the child that counted among them.
	return found.lowest - 2, nil
}

// countInChild forks the count's child, reads what it found off a pipe and reaps it. A child that ends without saying
// all of it, or not with 0, is no count.
func countInChild(top, max uint64) (counted, error) {
	var fds [2]int32
	if _, _, e := syscall.RawSyscall(syscall.SYS_PIPE2, uintptr(unsafe.Pointer(&fds)), syscall.O_CLOEXEC, 0); e != 0 {
		return counted{}, fmt.Errorf("RLIMIT_NPROC: pipe2: %w", e)
	}
	pid, e := forkToCount(top, max, uintptr(fds[1]))
	syscall.RawSyscall(syscall.SYS_CLOSE, uintptr(fds[1]), 0, 0)
	defer syscall.RawSyscall(syscall.SYS_CLOSE, uintptr(fds[0]), 0, 0)
	if e != 0 {
		return counted{}, fmt.Errorf("RLIMIT_NPROC: starting the count: %w", e)
	}
	var found counted
	got, _, re := syscall.RawSyscall(syscall.SYS_READ, uintptr(fds[0]), uintptr(unsafe.Pointer(&found)), unsafe.Sizeof(found))
	var status int32
	syscall.RawSyscall6(syscall.SYS_WAIT4, pid, uintptr(unsafe.Pointer(&status)), 0, 0, 0, 0)
	if re != 0 || got != unsafe.Sizeof(found) || status != 0 {
		return counted{}, fmt.Errorf("RLIMIT_NPROC: the count ended with no answer (%d bytes, %v, status %#x)", got, re, status)
	}
	return found, nil
}

// forkToCount forks the count's child and returns its pid. The child is this thread alone: it runs nothing but the
// nosplit functions below and raw calls (no stack check, so no preemption and no scheduler; no allocation), with every
// signal blocked. It halves for the lowest soft limit under which it starts one more process, writes what it found to
// `out`, and leaves.
//
//go:nosplit
func forkToCount(top, max uint64, out uintptr) (uintptr, syscall.Errno) {
	pid, _, e := syscall.RawSyscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
	if e != 0 || pid != 0 {
		return pid, e
	}
	all := ^uint64(0)
	syscall.RawSyscall6(syscall.SYS_RT_SIGPROCMASK, sigSetmask, uintptr(unsafe.Pointer(&all)), 0, 8, 0, 0)
	found := counted{lowest: halve(top, max)}
	if found.lowest < top || startsUnder(found.lowest, max) {
		found.started = 1
	}
	syscall.RawSyscall(syscall.SYS_WRITE, out, uintptr(unsafe.Pointer(&found)), unsafe.Sizeof(found))
	syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
	return 0, 0
}

// halve finds the lowest soft limit in [1, top] under which this process starts one more (top where none below does).
//
//go:nosplit
func halve(top, max uint64) uint64 {
	lo, hi := uint64(1), top
	for lo < hi {
		mid := lo + (hi-lo)/2
		if startsUnder(mid, max) {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	return lo
}

// startsUnder sets this process's soft RLIMIT_NPROC to `limit` and reports whether a process starts under it: one that
// leaves at once by exit_group, with no signal at its end. Only the count's child calls it, and the tests, from a child
// of their own: in the jail itself a lowered limit is the hazard kernelTasks keeps out.
//
//go:nosplit
func startsUnder(limit, max uint64) bool {
	lim := rlimit{limit, max}
	if _, _, e := syscall.RawSyscall6(nrPrlimit64, 0, rlimitNproc, uintptr(unsafe.Pointer(&lim)), 0, 0, 0); e != 0 {
		return false
	}
	pid, _, e := syscall.RawSyscall6(syscall.SYS_CLONE, 0, 0, 0, 0, 0, 0)
	if e != 0 {
		return false
	}
	if pid == 0 {
		syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
	}
	var status int32
	syscall.RawSyscall6(syscall.SYS_WAIT4, pid, uintptr(unsafe.Pointer(&status)), waitAll, 0, 0, 0)
	return true
}

const (
	sigSetmask = 2          // SIG_SETMASK
	waitAll    = 0x40000000 // __WALL: wait4 for a child whose end sends no signal
)

// nrPrlimit64 is resolved before any fork: the count's child makes no map lookup.
var nrPrlimit64 = sysno("prlimit64")

type rlimit struct{ cur, max uint64 }

func prlimit(set, old *rlimit) syscall.Errno {
	_, _, e := syscall.RawSyscall6(nrPrlimit64, 0, rlimitNproc, uintptr(unsafe.Pointer(set)), uintptr(unsafe.Pointer(old)), 0, 0)
	return e
}

// newSession makes the child a session and process-group leader, so its caller ends it and anything it left by
// killing the group. A child its caller already started in a session of its own (detached) is one. With
// `groupLeaderOK`, a child its caller started as a process-group leader of its own (where setsid answers EPERM) stays
// that group's leader in its caller's session, the kill of its group as sure: it runs only with no controlling
// terminal, which a program in a session with one could reach (and its filter refuses typing into a terminal).
func newSession(groupLeaderOK bool) (string, error) {
	pid := os.Getpid()
	_, err := syscall.Setsid()
	if err == nil {
		return "session and group " + strconv.Itoa(pid), nil
	}
	if sid, _, e := syscall.RawSyscall(syscall.SYS_GETSID, 0, 0, 0); e == 0 && int(sid) == pid {
		return "session and group " + strconv.Itoa(pid), nil
	}
	if pgid, _, e := syscall.RawSyscall(syscall.SYS_GETPGID, 0, 0, 0); !groupLeaderOK || e != 0 || int(pgid) != pid {
		return "", err
	}
	tty, terr := controllingTerminal()
	if terr != nil {
		return "", terr
	}
	if tty != 0 {
		return "", fmt.Errorf("it has a controlling terminal (tty_nr %d), and it would share its caller's session", tty)
	}
	return "group " + strconv.Itoa(pid) + ": a group leader in its caller's session, with no controlling terminal", nil
}

// controllingTerminal is this process's controlling terminal's device number (/proc/self/stat's tty_nr), 0 for none.
func controllingTerminal() (uint64, error) {
	b, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		return 0, fmt.Errorf("its controlling terminal can't be read: %w", err)
	}
	// pid (comm) state ppid pgrp session tty_nr ...: comm may hold spaces and parentheses, so from its last ')'.
	end := bytes.LastIndexByte(b, ')')
	fields := strings.Fields(string(b[end+1:]))
	if end < 0 || len(fields) < 5 {
		return 0, fmt.Errorf("its controlling terminal can't be read: /proc/self/stat is %q", b)
	}
	tty, err := strconv.ParseInt(fields[4], 10, 64)
	if err != nil {
		return 0, fmt.Errorf("its controlling terminal can't be read: tty_nr %q", fields[4])
	}
	return uint64(tty), nil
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
	// None of the caller's room to lock memory (a host's RLIMIT_MEMLOCK can be far above RLIMIT_AS, and the filter lets
	// mlock through, so an inherited one lets a script pin its address space in RAM), to take a real-time policy or a
	// higher priority (the filter lets sched_setscheduler and setpriority through on the program itself), or to queue
	// POSIX messages (mq_open is refused too).
	limits := []lim{
		{"AS", syscall.RLIMIT_AS, p.memory},
		{"DATA", syscall.RLIMIT_DATA, p.data},
		{"CORE", syscall.RLIMIT_CORE, 0},
		{"FSIZE", syscall.RLIMIT_FSIZE, 0},
		{"NOFILE", syscall.RLIMIT_NOFILE, p.files},
		{"MEMLOCK", rlimitMemlock, 0},
		{"RTPRIO", rlimitRtprio, 0},
		{"NICE", rlimitNice, 0},
		{"MSGQUEUE", rlimitMsgqueue, 0},
	}
	// Always a CPU limit: the end of a program that dropped its parent-death signal (dieWithCaller) and loops.
	if p.cpu == 0 {
		return "", errors.New("--cpu 0 would leave the program's CPU time unbounded")
	}
	for _, c := range []struct {
		flag       string
		value, max uint64
	}{{"--cpu", p.cpu, maxCPU}, {"--memory", p.memory, maxMemory}, {"--data", p.data, maxData}, {"--files", p.files, maxFiles}} {
		if c.value > c.max {
			return "", fmt.Errorf("%s %d is above %d, the most the jail allows", c.flag, c.value, c.max)
		}
	}
	// Always a memory limit: a policy that set none would leave the program's writable memory to the host's.
	if p.data == 0 {
		return "", errors.New("--data 0 would leave the program no writable memory")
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

// The limits package syscall does not name, the same on amd64 and arm64 (asm-generic/resource.h).
const (
	rlimitNproc    = 6
	rlimitMemlock  = 8
	rlimitMsgqueue = 12
	rlimitNice     = 13
	rlimitRtprio   = 14
)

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

// seccomp loads the filter for this process, with what `o` changes: its pid is the one the program keeps after the exec.
func seccomp(o filterOpts) (string, error) {
	ins, err := programWith(native, uint32(os.Getpid()), o)
	if err != nil {
		return "", err
	}
	if err := installFilter(ins); err != nil {
		return "", err
	}
	return fmt.Sprintf("%s filter, %d instructions", native.name, len(ins)), nil
}
