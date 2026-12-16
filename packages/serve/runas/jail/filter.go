//go:build linux

package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

// arch is one architecture's syscall table, as far as the filter names it: every number by its kernel name, pinned
// here and checked by filter_test.go against the tables the Go toolchain vendors (golang.org/x/sys/unix).
type arch struct {
	name  string
	audit uint32 // AUDIT_ARCH_*: a call made under any other ABI (i386 or arm32 compat) kills the process
	x32   bool   // amd64's x32 ABI: numbers with bit 30 set kill the process
	// max is the highest number the filter was written against (mseal, 462, Linux 6.10): a call above it answers
	// ENOSYS, so a syscall a later kernel adds runs only once it is added here.
	max  uint32
	nums map[string]uint32
}

var amd64 = &arch{name: "amd64", audit: 0xc000003e, x32: true, max: 462, nums: map[string]uint32{
	"read": 0, "write": 1, "futex": 202, "execve": 59, "exit_group": 231,
	"socket": 41, "socketpair": 53, "connect": 42, "sendto": 44, "sendmsg": 46, "sendmmsg": 307, "accept": 43, "accept4": 288, "bind": 49, "listen": 50, "setsockopt": 54,
	"io_uring_setup": 425, "io_uring_enter": 426, "io_uring_register": 427,
	"ptrace": 101, "process_vm_readv": 310, "process_vm_writev": 311, "pidfd_open": 434, "pidfd_getfd": 438,
	"pidfd_send_signal": 424, "kcmp": 312, "process_madvise": 440, "process_mrelease": 448,
	"bpf": 321, "perf_event_open": 298, "userfaultfd": 323, "keyctl": 250, "add_key": 248, "request_key": 249,
	"mount": 165, "umount2": 166, "pivot_root": 155, "unshare": 272, "setns": 308, "open_tree": 428, "move_mount": 429,
	"fsopen": 430, "fsconfig": 431, "fsmount": 432, "fspick": 433, "mount_setattr": 442, "open_by_handle_at": 304,
	"fork": 57, "vfork": 58, "clone": 56, "clone3": 435,
	"shmget": 29, "shmat": 30, "shmctl": 31, "semget": 64, "semop": 65, "semtimedop": 220, "semctl": 66,
	"msgget": 68, "msgsnd": 69, "msgrcv": 70, "msgctl": 71, "mq_open": 240, "mq_unlink": 241,
	"kill": 62, "tkill": 200, "tgkill": 234, "rt_sigqueueinfo": 129, "rt_tgsigqueueinfo": 297,
	"prlimit64": 302, "setpriority": 141, "getpriority": 140, "ioprio_set": 251, "ioprio_get": 252,
	"sched_setaffinity": 203, "sched_setscheduler": 144, "sched_setparam": 142, "sched_setattr": 314,
	"sched_getparam": 143,
	"migrate_pages":  256, "move_pages": 279, "get_robust_list": 274, "modify_ldt": 154, "personality": 135, "syslog": 103,
	"prctl": 157, "mmap": 9,
	"fcntl": 72, "ioctl": 16, "chmod": 90, "fchmod": 91, "fchmodat": 268, "fchmodat2": 452, "chown": 92, "fchown": 93,
	"lchown": 94, "fchownat": 260, "utime": 132, "utimes": 235, "futimesat": 261, "utimensat": 280, "setxattr": 188,
	"lsetxattr": 189, "fsetxattr": 190, "removexattr": 197, "lremovexattr": 198, "fremovexattr": 199, "truncate": 76,
	"inotify_init": 253, "inotify_init1": 294, "inotify_add_watch": 254, "fanotify_init": 300, "fanotify_mark": 301,
	"seccomp": 317, "close_range": 436, "landlock_create_ruleset": 444, "landlock_add_rule": 445,
	"landlock_restrict_self": 446,
}}

var arm64 = &arch{name: "arm64", audit: 0xc00000b7, max: 462, nums: map[string]uint32{
	"read": 63, "write": 64, "futex": 98, "execve": 221, "exit_group": 94,
	"socket": 198, "socketpair": 199, "connect": 203, "sendto": 206, "sendmsg": 211, "sendmmsg": 269, "accept": 202, "accept4": 242, "bind": 200, "listen": 201, "setsockopt": 208,
	"io_uring_setup": 425, "io_uring_enter": 426, "io_uring_register": 427,
	"ptrace": 117, "process_vm_readv": 270, "process_vm_writev": 271, "pidfd_open": 434, "pidfd_getfd": 438,
	"pidfd_send_signal": 424, "kcmp": 272, "process_madvise": 440, "process_mrelease": 448,
	"bpf": 280, "perf_event_open": 241, "userfaultfd": 282, "keyctl": 219, "add_key": 217, "request_key": 218,
	"mount": 40, "umount2": 39, "pivot_root": 41, "unshare": 97, "setns": 268, "open_tree": 428, "move_mount": 429,
	"fsopen": 430, "fsconfig": 431, "fsmount": 432, "fspick": 433, "mount_setattr": 442, "open_by_handle_at": 265,
	"clone": 220, "clone3": 435,
	"shmget": 194, "shmat": 196, "shmctl": 195, "semget": 190, "semop": 193, "semtimedop": 192, "semctl": 191,
	"msgget": 186, "msgsnd": 189, "msgrcv": 188, "msgctl": 187, "mq_open": 180, "mq_unlink": 181,
	"kill": 129, "tkill": 130, "tgkill": 131, "rt_sigqueueinfo": 138, "rt_tgsigqueueinfo": 240,
	"prlimit64": 261, "setpriority": 140, "getpriority": 141, "ioprio_set": 30, "ioprio_get": 31,
	"sched_setaffinity": 122, "sched_setscheduler": 119, "sched_setparam": 118, "sched_setattr": 274,
	"sched_getparam": 121,
	"migrate_pages":  238, "move_pages": 239, "get_robust_list": 100, "personality": 92, "syslog": 116,
	"prctl": 167, "mmap": 222,
	"fcntl": 25, "ioctl": 29, "fchmod": 52, "fchmodat": 53, "fchmodat2": 452, "fchown": 55, "fchownat": 54, "utimensat": 88,
	"setxattr": 5, "lsetxattr": 6, "fsetxattr": 7, "removexattr": 14, "lremovexattr": 15, "fremovexattr": 16,
	"truncate": 45, "inotify_init1": 26, "inotify_add_watch": 27, "fanotify_init": 262, "fanotify_mark": 263,
	"seccomp": 277, "close_range": 436, "landlock_create_ruleset": 444, "landlock_add_rule": 445,
	"landlock_restrict_self": 446,
}}

// denied answer EPERM whatever their arguments: the network and every socket (the script's pipe is its stdio, open
// before the filter), io_uring (which runs calls the filter never sees), every way to read or steer another process,
// the kernel's other attack surface an unprivileged process can reach, mounts and namespaces, new processes, and the
// IPC that crosses process lines by name. A name the architecture lacks (arm64 has no fork, vfork, chmod, chown,
// lchown, utime, utimes, futimesat or inotify_init, only their *at forms, and no modify_ldt) is skipped.
var denied = []string{
	"socket", "socketpair", "connect", "accept", "accept4", "bind", "listen",
	"io_uring_setup", "io_uring_enter", "io_uring_register",
	"ptrace", "process_vm_readv", "process_vm_writev", "pidfd_open", "pidfd_getfd", "pidfd_send_signal", "kcmp",
	"process_madvise", "process_mrelease", "migrate_pages", "move_pages", "get_robust_list",
	"bpf", "perf_event_open", "userfaultfd", "keyctl", "add_key", "request_key", "modify_ldt", "syslog",
	"mount", "umount2", "pivot_root", "unshare", "setns", "open_tree", "move_mount", "fsopen", "fsconfig", "fsmount",
	"fspick", "mount_setattr", "open_by_handle_at",
	"fork", "vfork",
	"shmget", "shmat", "shmctl", "semget", "semop", "semtimedop", "semctl", "msgget", "msgsnd", "msgrcv", "msgctl",
	"mq_open", "mq_unlink",
	// What Landlock does not mediate on a path it otherwise keeps out of reach: a file's mode, owner, times and
	// extended attributes, its truncation by path (mediated only from Landlock ABI 3), and watching it.
	"chmod", "fchmod", "fchmodat", "fchmodat2", "chown", "fchown", "lchown", "fchownat",
	"utime", "utimes", "futimesat", "utimensat",
	"setxattr", "lsetxattr", "fsetxattr", "removexattr", "lremovexattr", "fremovexattr",
	"truncate", "inotify_add_watch", "fanotify_init", "fanotify_mark",
}

// Calls that name a process take only the jailed process itself (or 0, the caller, where 0 means the caller alone):
// signals to another process (kill(0) would reach the whole process group, so kill takes the process alone), and
// another process's limits, nice, CPUs, scheduling and I/O priority, which the same uid could otherwise change.
var (
	selfOrCaller = []string{"prlimit64", "sched_setaffinity", "sched_setscheduler", "sched_setparam", "sched_setattr"}
	selfOnly     = []string{"kill", "tkill", "tgkill", "rt_sigqueueinfo", "rt_tgsigqueueinfo"}
)

// A descriptor's owner is who the kernel signals when it is ready (SIGIO, SIGURG or F_SETSIG's), checked only by uid at
// delivery: fcntl's F_SETOWN, F_SETOWN_EX and F_SETSIG and a socket's FIOSETOWN and SIOCSPGRP are refused. So are a
// lease on a file the uid owns (F_SETLEASE: a read lease holds back another process that opens the file to write, for
// up to the kernel's lease-break time) and watching a folder through dnotify (F_NOTIFY, as inotify is refused above).
// Every other fcntl and ioctl runs.
var (
	fcntlRefused = []uint32{8, 15, 10, fSetlease, fNotify} // F_SETOWN, F_SETOWN_EX, F_SETSIG, F_SETLEASE, F_NOTIFY
	ioctlRefused = []uint32{0x8901, 0x8902}                // FIOSETOWN, SIOCSPGRP
)

const (
	fSetlease = 1024 // F_SETLEASE
	fNotify   = 1026 // F_NOTIFY
	dnModify  = 0x2  // DN_MODIFY
)

// mmap of anonymous memory takes MAP_PRIVATE alone, and no mapping grows down: RLIMIT_DATA, the jail's bound on the
// program's writable memory, counts private writable mappings that are no stack, never shared ones nor one growing down
// (MAP_GROWSDOWN, which the kernel counts as a stack and bounds by RLIMIT_STACK only as it grows, never as it is
// mapped), so a shared anonymous mapping (MAP_SHARED, or MAP_SHARED_VALIDATE) is refused, and so is MAP_GROWSDOWN on
// any mapping (the kernel refuses it on a file's already). Thread stacks take MAP_STACK, which is counted. Every other
// file mapping runs: a shared writable one needs a descriptor open to write, which Landlock refuses outside the
// program's own reads.
const (
	mapAnonymous = 0x20  // MAP_ANONYMOUS, on amd64 and arm64 alike
	mapGrowsDown = 0x100 // MAP_GROWSDOWN, on amd64 and arm64 alike
	mapType      = 0x03  // MAP_SHARED | MAP_PRIVATE: MAP_SHARED_VALIDATE is both
	mapPrivate   = 0x02
)

// prctl's PR_SET_PDEATHSIG is refused: the jail sets the parent-death signal (layers.go), and a program that cleared it
// would outlive its caller. Every other option runs.
const prSetPdeathsig = 1

// personality takes only the query (0xffffffff) and PER_LINUX (0): no flag for the next exec (ADDR_NO_RANDOMIZE,
// READ_IMPLIES_EXEC, MMAP_PAGE_ZERO) and no other persona. The kernel reads its argument as an unsigned int, the low
// 32 bits the filter reads.
var personalities = []uint32{0xffffffff, 0}

const (
	bpfLdAbs = 0x20 // BPF_LD | BPF_W | BPF_ABS
	bpfJeq   = 0x15 // BPF_JMP | BPF_JEQ | BPF_K
	bpfJgt   = 0x25
	bpfJge   = 0x35
	bpfJset  = 0x45
	bpfRet   = 0x06 // BPF_RET | BPF_K
	bpfAndK  = 0x54 // BPF_ALU | BPF_AND | BPF_K

	retAllow = 0x7fff0000
	retKill  = 0x80000000 // SECCOMP_RET_KILL_PROCESS
	retErrno = 0x00050000
	retEPERM = retErrno | uint32(syscall.EPERM)
	// clone3 answers ENOSYS, so a libc falls back to clone, whose flags the filter can read.
	retENOSYS = retErrno | uint32(syscall.ENOSYS)

	offNr   = 0
	offArch = 4
	// args[i]'s low 32 bits on a little-endian machine: every pid, which and flag the filter reads is an int.
	offArg0 = 16

	cloneThread  = 0x10000
	prioProcess  = 0 // setpriority's PRIO_PROCESS
	ioprioWhoPid = 1 // ioprio_set's IOPRIO_WHO_PROCESS
	x32Bit       = 0x40000000
)

type insn struct {
	Code   uint16
	Jt, Jf uint8
	K      uint32
}

// asm lays out a filter whose jumps name labels; every jump is forward.
type asm struct {
	ins    []insn
	fix    map[int][2]string
	labels map[string]int
}

func (a *asm) emit(code uint16, k uint32, jt, jf string) {
	if jt != "" || jf != "" {
		if a.fix == nil {
			a.fix = map[int][2]string{}
		}
		a.fix[len(a.ins)] = [2]string{jt, jf}
	}
	a.ins = append(a.ins, insn{Code: code, K: k})
}

func (a *asm) label(name string) {
	if a.labels == nil {
		a.labels = map[string]int{}
	}
	if _, ok := a.labels[name]; ok {
		panic("filter: label " + name + " twice")
	}
	a.labels[name] = len(a.ins)
}

// Apply the same anonymous and stack rules wherever RLIMIT_DATA bounds private writable memory.
// For a file, jump to the caller's rule with the flags still loaded.
func (p *asm) checkDataMappings(file string) {
	p.label("check mmap")
	p.emit(bpfLdAbs, offArg0+24, "", "") // flags, args[3]
	p.emit(bpfJset, mapGrowsDown, "eperm", "")
	p.emit(bpfJset, mapAnonymous, "", file)
	p.emit(bpfAndK, mapType, "", "")
	p.emit(bpfJeq, mapPrivate, "allow", "eperm")
}

func (a *asm) resolve() ([]insn, error) {
	for at, f := range a.fix {
		for i, name := range f {
			if name == "" {
				continue
			}
			to, ok := a.labels[name]
			if !ok {
				return nil, fmt.Errorf("filter: no label %s", name)
			}
			off := to - at - 1
			if off < 0 || off > 255 {
				return nil, fmt.Errorf("filter: jump to %s is %d", name, off)
			}
			if i == 0 {
				a.ins[at].Jt = uint8(off)
			} else {
				a.ins[at].Jf = uint8(off)
			}
		}
	}
	return a.ins, nil
}

// program is the filter for `self`, the pid the jailed program keeps across its exec, on architecture `a`.
// filterOpts are what two of exec's flags change in the script filter, for a program that needs them (a code-mode host,
// started by its harness as a process-group leader of its own, that opens one socketpair as it starts):
//   - unixPairs (--unix-pairs): socketpair takes AF_UNIX, and no other family. A pair is connected to itself when it is
//     made and has no address, so it reaches no other process; socket, connect, bind, listen and accept stay refused,
//     and a descriptor passed over it (SCM_RIGHTS) is one the program already holds.
//   - noTTYInput (--group-leader-ok): the program shares its caller's session, so the two ioctls that act on a terminal
//     as someone else, typing into it (TIOCSTI) and the console's own (TIOCLINUX), are refused on any descriptor, as in
//     a pane (paneIoctlRefused).
//
// With neither, the filter is the script filter, instruction for instruction (testdata/script-filter-*.txt).
type filterOpts struct {
	unixPairs  bool
	noTTYInput bool
}

// program is the script filter: a script host's, and the probe's.
func program(a *arch, self uint32) ([]insn, error) { return programWith(a, self, filterOpts{}) }

// programWith is the script filter with what `o` changes.
func programWith(a *arch, self uint32, o filterOpts) ([]insn, error) {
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
	for _, name := range denied {
		if name == "socketpair" && o.unixPairs {
			continue
		}
		if nr, ok := a.nums[name]; ok {
			p.emit(bpfJeq, nr, "eperm", "")
		}
	}
	// Each guarded call: a jump on its number to its own check, which ends in allow or EPERM.
	guard := func(name string) { p.emit(bpfJeq, a.nums[name], "check "+name, "") }
	for _, name := range selfOrCaller {
		guard(name)
	}
	for _, name := range selfOnly {
		guard(name)
	}
	guard("setpriority")
	guard("ioprio_set")
	guard("clone")
	guard("fcntl")
	guard("ioctl")
	guard("personality")
	guard("prctl")
	guard("mmap")
	if o.unixPairs {
		guard("socketpair")
	}
	p.emit(bpfRet, retAllow, "", "")

	for _, name := range selfOrCaller {
		p.label("check " + name)
		p.emit(bpfLdAbs, offArg0, "", "")
		p.emit(bpfJeq, 0, "allow", "")
		p.emit(bpfJeq, self, "allow", "eperm")
	}
	for _, name := range selfOnly {
		p.label("check " + name)
		p.emit(bpfLdAbs, offArg0, "", "")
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
	ioctls := ioctlRefused
	if o.noTTYInput {
		ioctls = paneIoctlRefused
	}
	for _, c := range []struct {
		name    string
		refused []uint32
	}{{"fcntl", fcntlRefused}, {"ioctl", ioctls}} {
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
	p.label("check prctl")
	p.emit(bpfLdAbs, offArg0, "", "")
	p.emit(bpfJeq, prSetPdeathsig, "eperm", "allow")
	p.checkDataMappings("allow")
	p.label("check clone")
	p.emit(bpfLdAbs, offArg0, "", "")
	p.emit(bpfJset, cloneThread, "allow", "eperm")
	if o.unixPairs {
		p.label("check socketpair")
		p.emit(bpfLdAbs, offArg0, "", "")
		p.emit(bpfJeq, afUnix, "allow", "eperm")
	}

	p.label("allow")
	p.emit(bpfRet, retAllow, "", "")
	p.label("eperm")
	p.emit(bpfRet, retEPERM, "", "")
	p.label("enosys")
	p.emit(bpfRet, retENOSYS, "", "")
	p.label("kill")
	p.emit(bpfRet, retKill, "", "")
	return p.resolve()
}

// sysno is this machine's number for a call the filter names.
func sysno(name string) uintptr {
	nr, ok := native.nums[name]
	if !ok {
		panic("jail: no syscall " + name + " on " + native.name)
	}
	return uintptr(nr)
}

type sockFprog struct {
	len    uint16
	filter *insn
}

// installFilter loads `ins` on this thread: SECCOMP_SET_MODE_FILTER, no flags. no_new_privs is already set.
func installFilter(ins []insn) error {
	prog := sockFprog{len: uint16(len(ins)), filter: &ins[0]}
	if _, _, e := syscall.RawSyscall(sysno("seccomp"), 1, 0, uintptr(unsafe.Pointer(&prog))); e != 0 {
		return e
	}
	return nil
}
