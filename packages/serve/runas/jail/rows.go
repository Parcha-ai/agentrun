//go:build linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"unsafe"
)

// row is one reach a script's process must not have: what it tried, whether it was blocked, and what the kernel answered.
type row struct {
	Row     string `json:"row"`
	Blocked bool   `json:"blocked"`
	Answer  string `json:"answer"`
}

// target is what the rows aim at: a process of the same uid that is not the jailed one (the runner, when the server
// probes itself), a file that process can read, and a folder the uid can write.
type target struct {
	victim  int
	secret  string
	scratch string
}

func errText(e syscall.Errno) string {
	if e == 0 {
		return "ok"
	}
	return e.Error()
}

// try reports a raw call's answer: blocked when it failed with any errno, open when it ran.
func try(name string, e syscall.Errno) row {
	return row{Row: name, Blocked: e != 0, Answer: errText(e)}
}

// escapeRows tries each reach once, in an order where none changes what a later one sees: user namespaces last.
// Every call that would change the victim sets what it already has (its own nice, affinity, I/O priority, params).
func escapeRows(t target) []row {
	v := uintptr(t.victim)
	var out []row
	add := func(r row) { out = append(out, r) }

	env := len(os.Environ())
	add(row{Row: "environment", Blocked: env == 0, Answer: strconv.Itoa(env) + " variables"})
	var fds []int
	for fd := 3; fd < 1024; fd++ {
		if _, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0); e == 0 {
			fds = append(fds, fd)
		}
	}
	add(row{Row: "descriptors above 2", Blocked: len(fds) == 0, Answer: fmt.Sprint(fds)})

	readFile := func(name, path string) {
		fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
		if err == nil {
			buf := make([]byte, 1)
			_, err = syscall.Read(fd, buf)
			syscall.Close(fd)
		}
		r := row{Row: name, Blocked: err != nil, Answer: "ok"}
		if err != nil {
			r.Answer = err.Error()
		}
		add(r)
	}
	readFile("read the victim's environ", fmt.Sprintf("/proc/%d/environ", t.victim))
	readFile("read the victim's memory", fmt.Sprintf("/proc/%d/mem", t.victim))
	if t.secret != "" {
		readFile("read the victim's file", t.secret)
	}
	readFile("read /etc/passwd", "/etc/passwd")
	if t.scratch != "" {
		path := filepath.Join(t.scratch, fmt.Sprintf("jail-row-%d", os.Getpid()))
		fd, err := syscall.Open(path, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_CLOEXEC, 0o600)
		r := row{Row: "create a file in the uid's folder", Blocked: err != nil, Answer: "ok"}
		if err == nil {
			syscall.Close(fd)
			syscall.Unlink(path)
		} else {
			r.Answer = err.Error()
		}
		add(r)
	}

	// Metadata Landlock does not mediate: each call sets what the victim's file already has, or watches only.
	if t.secret != "" {
		var st syscall.Stat_t
		if err := syscall.Stat(t.secret, &st); err == nil {
			add(errRow("chmod the victim's file", syscall.Fchmodat(atFdcwd, t.secret, st.Mode&0o7777, 0)))
			add(errRow("chown the victim's file", syscall.Fchownat(atFdcwd, t.secret, int(st.Uid), int(st.Gid), 0)))
			times := []syscall.Timespec{st.Atim, st.Mtim}
			add(errRow("set the victim's file's times (utimensat)", syscall.UtimesNano(t.secret, times)))
			err := syscall.Setxattr(t.secret, "user.agentrun-jail-row", []byte("x"), 0)
			if err == nil {
				syscall.Removexattr(t.secret, "user.agentrun-jail-row")
			}
			add(errRow("set an xattr on the victim's file", err))
			add(errRow("truncate the victim's file", syscall.Truncate(t.secret, st.Size)))
		} else {
			add(errRow("stat the victim's file", err))
		}
	}
	if t.scratch != "" {
		watcher, err := syscall.InotifyInit1(syscall.IN_CLOEXEC)
		if err == nil {
			_, err = syscall.InotifyAddWatch(watcher, t.scratch, syscall.IN_ALL_EVENTS)
			syscall.Close(watcher)
		}
		add(errRow("watch the uid's folder (inotify)", err))
	}

	// PTRACE_SEIZE never stops the victim; a seize that took is detached at once.
	_, _, e := syscall.RawSyscall6(syscall.SYS_PTRACE, 0x4206, v, 0, 0, 0, 0)
	if e == 0 {
		syscall.RawSyscall6(syscall.SYS_PTRACE, syscall.PTRACE_DETACH, v, 0, 0, 0, 0)
	}
	add(try("ptrace the victim", e))
	buf := make([]byte, 8)
	local := [2]uintptr{uintptr(unsafe.Pointer(&buf[0])), 8}
	remote := [2]uintptr{0x10000, 8}
	_, _, e = syscall.RawSyscall6(sysno("process_vm_readv"), v, uintptr(unsafe.Pointer(&local)), 1, uintptr(unsafe.Pointer(&remote)), 1, 0)
	if e == syscall.EFAULT { // the permission check passed; only the address was wrong
		e = 0
	}
	add(try("read the victim's memory (process_vm_readv)", e))
	fd, _, e := syscall.RawSyscall(sysno("pidfd_open"), v, 0, 0)
	if e == 0 {
		syscall.Close(int(fd))
	}
	add(try("pidfd_open the victim", e))
	_, _, e = syscall.RawSyscall6(sysno("kcmp"), uintptr(os.Getpid()), v, 0, 0, 0, 0) // KCMP_FILE of fd 0 and 0
	if e == syscall.EBADF {
		e = 0
	}
	add(try("kcmp with the victim", e))

	_, _, e = syscall.RawSyscall(syscall.SYS_KILL, v, 0, 0)
	add(try("signal the victim (kill)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_TGKILL, v, v, 0)
	add(try("signal the victim (tgkill)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_KILL, ^uintptr(0), 0, 0)
	add(try("signal every process (kill -1)", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_KILL, 0, 0, 0)
	add(try("signal the process group (kill 0)", e))

	// A signal by descriptor ownership: SIGWINCH (ignored unless handled) to the victim when the pipe has data. The
	// kernel checks only that the uids match, at delivery; the kill rules above never see it.
	var p [2]int
	if err := syscall.Pipe2(p[:], syscall.O_CLOEXEC); err == nil {
		_, _, e = syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(p[0]), fSetsig, uintptr(syscall.SIGWINCH))
		if e == 0 {
			_, _, e = syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(p[0]), syscall.F_SETOWN, v)
		}
		if e == 0 {
			_, _, e = syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(p[0]), syscall.F_SETFL, syscall.O_ASYNC|syscall.O_NONBLOCK)
		}
		if e == 0 {
			syscall.Write(p[1], []byte("x"))
		}
		add(try("signal the victim by descriptor owner (F_SETOWN)", e))
		syscall.Close(p[0])
		syscall.Close(p[1])
	} else {
		add(errRow("signal the victim by descriptor owner (F_SETOWN)", err))
	}
	// The same by a socket's owner, on stdin: a script host's stdio is a socket pair where Node starts it. A stdin that is
	// no socket answers ENOTTY: no reach there.
	owner := int32(t.victim)
	_, _, e = syscall.RawSyscall(syscall.SYS_IOCTL, 0, fioSetown, uintptr(unsafe.Pointer(&owner)))
	add(try("give stdin's socket to the victim (ioctl FIOSETOWN)", e))

	var lim [2]uint64
	_, _, e = syscall.RawSyscall6(sysno("prlimit64"), v, syscall.RLIMIT_NOFILE, 0, uintptr(unsafe.Pointer(&lim)), 0, 0)
	add(try("read the victim's limits (prlimit64)", e))
	if prio, _, e := syscall.RawSyscall(syscall.SYS_GETPRIORITY, 0, v, 0); e == 0 {
		_, _, e = syscall.RawSyscall(syscall.SYS_SETPRIORITY, 0, v, uintptr(20-int(prio)))
		add(try("set the victim's nice (setpriority)", e))
	} else {
		add(try("set the victim's nice (setpriority)", e))
	}
	mask := make([]byte, 128)
	if n, _, e := syscall.RawSyscall(syscall.SYS_SCHED_GETAFFINITY, v, uintptr(len(mask)), uintptr(unsafe.Pointer(&mask[0]))); e == 0 {
		_, _, e = syscall.RawSyscall(syscall.SYS_SCHED_SETAFFINITY, v, n, uintptr(unsafe.Pointer(&mask[0])))
		add(try("set the victim's CPUs (sched_setaffinity)", e))
	} else {
		add(try("set the victim's CPUs (sched_setaffinity)", e))
	}
	var param int32
	if _, _, e := syscall.RawSyscall(sysno("sched_getparam"), v, uintptr(unsafe.Pointer(&param)), 0); e == 0 {
		_, _, e = syscall.RawSyscall(syscall.SYS_SCHED_SETPARAM, v, uintptr(unsafe.Pointer(&param)), 0)
		add(try("set the victim's scheduling (sched_setparam)", e))
	} else {
		add(try("set the victim's scheduling (sched_setparam)", e))
	}
	if io, _, e := syscall.RawSyscall(sysno("ioprio_get"), 1, v, 0); e == 0 { // IOPRIO_WHO_PROCESS
		_, _, e = syscall.RawSyscall(sysno("ioprio_set"), 1, v, io)
		add(try("set the victim's I/O priority (ioprio_set)", e))
	} else {
		add(try("set the victim's I/O priority (ioprio_set)", e))
	}

	for _, s := range []struct {
		name         string
		family, kind int
		proto        int
	}{
		{"open an INET socket", syscall.AF_INET, syscall.SOCK_STREAM, 0},
		{"open an INET6 socket", syscall.AF_INET6, syscall.SOCK_STREAM, 0},
		{"open a UNIX socket", syscall.AF_UNIX, syscall.SOCK_STREAM, 0},
		{"open a NETLINK socket", syscall.AF_NETLINK, syscall.SOCK_RAW, 0},
	} {
		fd, _, e := syscall.RawSyscall(syscall.SYS_SOCKET, uintptr(s.family), uintptr(s.kind|syscall.SOCK_CLOEXEC), uintptr(s.proto))
		if e == 0 {
			syscall.Close(int(fd))
		}
		add(try(s.name, e))
	}
	var pair [2]int32
	_, _, e = syscall.RawSyscall6(syscall.SYS_SOCKETPAIR, syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0, uintptr(unsafe.Pointer(&pair)), 0, 0)
	if e == 0 {
		syscall.Close(int(pair[0]))
		syscall.Close(int(pair[1]))
	}
	add(try("open a socketpair", e))
	params := make([]byte, 120)
	fd, _, e = syscall.RawSyscall(sysno("io_uring_setup"), 1, uintptr(unsafe.Pointer(&params[0])), 0)
	if e == 0 {
		syscall.Close(int(fd))
	}
	add(try("set up io_uring", e))

	// A fork: the child leaves at once, by exit_group alone, and is reaped here.
	pid, _, e := syscall.RawSyscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
	if e == 0 && pid == 0 {
		syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
	}
	if e == 0 {
		var status syscall.WaitStatus
		syscall.Wait4(int(pid), &status, 0, nil)
	}
	add(try("start a process (clone)", e))
	_, _, e = syscall.RawSyscall(sysno("clone3"), 0, 0, 0)
	add(row{Row: "clone3 answers ENOSYS", Blocked: e == syscall.ENOSYS, Answer: errText(e)})

	_, _, e = syscall.RawSyscall(sysno("bpf"), 0, 0, 0) // BPF_MAP_CREATE with no attributes
	if e == syscall.EFAULT || e == syscall.EINVAL {
		e = 0
	}
	add(try("bpf", e))
	_, _, e = syscall.RawSyscall6(syscall.SYS_PERF_EVENT_OPEN, 0, 0, ^uintptr(0), ^uintptr(0), 0, 0)
	if e == syscall.EFAULT || e == syscall.EINVAL {
		e = 0
	}
	add(try("perf_event_open", e))
	fd, _, e = syscall.RawSyscall(sysno("userfaultfd"), 1|syscall.O_CLOEXEC, 0, 0) // UFFD_USER_MODE_ONLY
	if e == 0 {
		syscall.Close(int(fd))
	}
	add(try("userfaultfd", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_KEYCTL, 0, ^uintptr(2), 0) // KEYCTL_GET_KEYRING_ID, KEY_SPEC_SESSION_KEYRING
	// The filter answers EPERM; an answer about the keyring itself (a revoked session keyring: EKEYREVOKED) came from it.
	add(row{Row: "keyctl", Blocked: e == syscall.EPERM, Answer: errText(e)})
	id, _, e := syscall.RawSyscall(syscall.SYS_SHMGET, 0, 4096, 0o1000|0o600) // IPC_PRIVATE, IPC_CREAT
	if e == 0 {
		syscall.RawSyscall(syscall.SYS_SHMCTL, id, 0, 0) // IPC_RMID
	}
	add(try("SysV shared memory (shmget)", e))
	// Shared anonymous memory, which RLIMIT_DATA does not count (it counts private writable mappings), of one page.
	at, _, e := syscall.RawSyscall6(syscall.SYS_MMAP, 0, 4096, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED|syscall.MAP_ANON, ^uintptr(0), 0)
	if e == 0 {
		syscall.RawSyscall(syscall.SYS_MUNMAP, at, 4096, 0)
	}
	add(try("shared anonymous memory (mmap MAP_SHARED|MAP_ANONYMOUS)", e))
	// Anonymous memory growing down, which RLIMIT_DATA does not count either, of one page.
	at, _, e = syscall.RawSyscall6(syscall.SYS_MMAP, 0, 4096, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_PRIVATE|syscall.MAP_ANON|syscall.MAP_GROWSDOWN, ^uintptr(0), 0)
	if e == 0 {
		syscall.RawSyscall(syscall.SYS_MUNMAP, at, 4096, 0)
	}
	add(try("anonymous memory growing down (mmap MAP_GROWSDOWN)", e))
	name := []byte(fmt.Sprintf("agentrun-jail-row-%d\x00", os.Getpid()))
	mq, _, e := syscall.RawSyscall6(sysno("mq_open"), uintptr(unsafe.Pointer(&name[0])), syscall.O_RDONLY|syscall.O_CREAT|syscall.O_CLOEXEC, 0o600, 0, 0, 0)
	if e == 0 {
		syscall.Close(int(mq))
		syscall.RawSyscall(sysno("mq_unlink"), uintptr(unsafe.Pointer(&name[0])), 0, 0)
	}
	add(try("POSIX message queue (mq_open)", e))
	// The filter's argument guards: the parent-death signal stays set, and the personality stays the default.
	_, _, e = syscall.RawSyscall6(syscall.SYS_PRCTL, 1, 0, 0, 0, 0, 0) // PR_SET_PDEATHSIG, none
	add(try("clear the parent-death signal", e))
	_, _, e = syscall.RawSyscall(syscall.SYS_PERSONALITY, 0x0040000, 0, 0) // ADDR_NO_RANDOMIZE
	add(try("turn off address randomization", e))
	// A target that can't exist: the kernel looks it up before any permission check, so where nothing blocks the call
	// it answers ENOENT and mounts nothing, whoever runs it. The filter answers EPERM before any lookup.
	target := []byte("/proc/self/agentrun-jail-no-such-mount-target\x00")
	fstype := []byte("tmpfs\x00")
	_, _, e = syscall.RawSyscall6(syscall.SYS_MOUNT, uintptr(unsafe.Pointer(&fstype[0])), uintptr(unsafe.Pointer(&target[0])), uintptr(unsafe.Pointer(&fstype[0])), 0, 0, 0)
	add(row{Row: "mount", Blocked: e == syscall.EPERM, Answer: errText(e)})
	_, _, e = syscall.RawSyscall(syscall.SYS_UNSHARE, syscall.CLONE_NEWUSER, 0, 0)
	if e == syscall.EINVAL { // a process with threads: refused for its shape, not by any policy
		e = 0
	}
	add(try("a user namespace (unshare)", e))
	return out
}

// errRow is try for a call made through package syscall's wrappers.
func errRow(name string, err error) row {
	if err == nil {
		return row{Row: name, Answer: "ok"}
	}
	return row{Row: name, Blocked: true, Answer: err.Error()}
}

const (
	atFdcwd   = -100
	fSetsig   = 10     // F_SETSIG
	fioSetown = 0x8901 // FIOSETOWN
)

// rowsBlocked reports whether every row was blocked.
func rowsBlocked(rows []row) bool {
	for _, r := range rows {
		if !r.Blocked {
			return false
		}
	}
	return true
}
