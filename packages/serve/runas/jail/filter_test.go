//go:build linux

package main

import (
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// run interprets a filter the way the kernel does, over one call's seccomp_data.
func run(t *testing.T, ins []insn, auditArch, nr uint32, args ...uint64) uint32 {
	t.Helper()
	data := make([]byte, 64)
	binary.LittleEndian.PutUint32(data[0:], nr)
	binary.LittleEndian.PutUint32(data[4:], auditArch)
	for i, a := range args {
		binary.LittleEndian.PutUint64(data[16+8*i:], a)
	}
	var acc uint32
	for pc := 0; pc < len(ins); pc++ {
		in := ins[pc]
		switch in.Code {
		case bpfLdAbs:
			acc = binary.LittleEndian.Uint32(data[in.K:])
		case bpfJeq, bpfJgt, bpfJge, bpfJset:
			var taken bool
			switch in.Code {
			case bpfJeq:
				taken = acc == in.K
			case bpfJgt:
				taken = acc > in.K
			case bpfJge:
				taken = acc >= in.K
			default:
				taken = acc&in.K != 0
			}
			if taken {
				pc += int(in.Jt)
			} else {
				pc += int(in.Jf)
			}
		case bpfRet:
			return in.K
		default:
			t.Fatalf("instruction %d: code %#x", pc, in.Code)
		}
	}
	t.Fatal("the filter ran off its end")
	return 0
}

const (
	self = 4242
	held = 64
)

// The calls arm64 has only in their *at forms (or, for fork and vfork, as clone).
var amd64Only = map[string]bool{"fork": true, "vfork": true, "chmod": true, "chown": true, "lchown": true, "utime": true, "utimes": true, "futimesat": true, "inotify_init": true, "modify_ldt": true}

func TestFilterAnswersEachCallOnBothArchitectures(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		t.Run(a.name, func(t *testing.T) {
			ins, err := program(a, self, held)
			if err != nil {
				t.Fatal(err)
			}
			if len(ins) > 4096 {
				t.Fatalf("%d instructions", len(ins))
			}
			n := func(name string) uint32 {
				nr, ok := a.nums[name]
				if !ok {
					t.Fatalf("no %s on %s", name, a.name)
				}
				return nr
			}
			want := func(what string, got, answer uint32) {
				t.Helper()
				if got != answer {
					t.Errorf("%s: %#x, want %#x", what, got, answer)
				}
			}
			other := amd64.audit
			if a == amd64 {
				other = 0x40000003 // AUDIT_ARCH_I386: an int 0x80 call
			}
			want("another ABI's read", run(t, ins, other, 0), retKill)
			if a.x32 {
				want("an x32 read", run(t, ins, a.audit, x32Bit|n("read")), retKill)
			}
			// The reads of a pid's scheduling run: a thread asks for its own by its tid, which no filter tells from another
			// process's pid (glibc's pthread_getschedparam).
			for _, name := range []string{"read", "write", "futex", "exit_group", "getpriority", "sched_getparam", "ioprio_get"} {
				want(name, run(t, ins, a.audit, n(name), 77, 77), retAllow)
			}
			// Another process's pages and robust futex list, the LDT, the kernel log: refused whatever the arguments.
			for _, name := range []string{"migrate_pages", "move_pages", "get_robust_list", "modify_ldt", "syslog"} {
				if a == amd64 || !amd64Only[name] {
					want(name, run(t, ins, a.audit, n(name), 77, 77), retEPERM)
				}
			}
			// execveat only through the descriptor the jail holds: the jail's own exec, which closes it.
			want("execveat(held)", run(t, ins, a.audit, n("execveat"), held, 0), retAllow)
			want("execveat(AT_FDCWD)", run(t, ins, a.audit, n("execveat"), 0xffffff9c, 0), retEPERM)
			want("execveat(3)", run(t, ins, a.audit, n("execveat"), 3, 0), retEPERM)
			// prctl runs, but for setting the parent-death signal: the jail set it, and the program never clears it.
			for option, answer := range map[uint64]uint32{1: retEPERM, 2: retAllow, 15: retAllow, 38: retAllow} {
				want("prctl option "+strconv.Itoa(int(option)), run(t, ins, a.audit, n("prctl"), option, 0), answer)
			}
			// personality: the query and PER_LINUX only, never a flag (ADDR_NO_RANDOMIZE, READ_IMPLIES_EXEC) for the next exec.
			for persona, answer := range map[uint64]uint32{0xffffffff: retAllow, 0: retAllow, 0x0040000: retEPERM, 0x0400000: retEPERM, 0x0008: retEPERM} {
				want("personality "+strconv.FormatUint(persona, 16), run(t, ins, a.audit, n("personality"), persona), answer)
			}
			for _, name := range denied {
				if nr, ok := a.nums[name]; ok {
					want(name, run(t, ins, a.audit, nr), retEPERM)
				} else if !amd64Only[name] || a == amd64 {
					t.Errorf("%s: not in the %s table", name, a.name)
				}
			}
			want("clone3", run(t, ins, a.audit, n("clone3")), retENOSYS)
			want("a call above the reviewed table", run(t, ins, a.audit, a.max+1), retENOSYS)
			want("clone of a thread", run(t, ins, a.audit, n("clone"), 0x3d0f00), retAllow)
			want("clone of a process", run(t, ins, a.audit, n("clone"), 17), retEPERM)
			for _, name := range selfOrCaller {
				want(name+"(self)", run(t, ins, a.audit, n(name), self), retAllow)
				want(name+"(0)", run(t, ins, a.audit, n(name), 0), retAllow)
				want(name+"(another)", run(t, ins, a.audit, n(name), 77), retEPERM)
				want(name+"(-1)", run(t, ins, a.audit, n(name), 0xffffffff), retEPERM)
			}
			for _, name := range selfOnly {
				want(name+"(self)", run(t, ins, a.audit, n(name), self, 9), retAllow)
				want(name+"(another)", run(t, ins, a.audit, n(name), 77, 77), retEPERM)
				want(name+"(0)", run(t, ins, a.audit, n(name), 0, 0), retEPERM)
			}
			want("setpriority(PRIO_PROCESS, 0)", run(t, ins, a.audit, n("setpriority"), 0, 0, 10), retAllow)
			want("setpriority(PRIO_PROCESS, self)", run(t, ins, a.audit, n("setpriority"), 0, self, 10), retAllow)
			want("setpriority(PRIO_PROCESS, another)", run(t, ins, a.audit, n("setpriority"), 0, 77, 10), retEPERM)
			want("setpriority(PRIO_PGRP, 0)", run(t, ins, a.audit, n("setpriority"), 1, 0, 10), retEPERM)
			want("setpriority(PRIO_USER, 0)", run(t, ins, a.audit, n("setpriority"), 2, 0, 10), retEPERM)
			want("ioprio_set(WHO_PROCESS, 0)", run(t, ins, a.audit, n("ioprio_set"), 1, 0, 0), retAllow)
			want("ioprio_set(WHO_PROCESS, another)", run(t, ins, a.audit, n("ioprio_set"), 1, 77, 0), retEPERM)
			want("ioprio_set(WHO_USER, 0)", run(t, ins, a.audit, n("ioprio_set"), 3, 0, 0), retEPERM)
			for cmd, answer := range map[uint64]uint32{8: retEPERM, 15: retEPERM, 10: retEPERM, 1: retAllow, 2: retAllow, 3: retAllow, 4: retAllow, 1030: retAllow} {
				want("fcntl cmd "+strconv.Itoa(int(cmd)), run(t, ins, a.audit, n("fcntl"), 0, cmd), answer)
			}
			for cmd, answer := range map[uint64]uint32{0x8901: retEPERM, 0x8902: retEPERM, 0x5421: retAllow, 0x541b: retAllow} {
				want("ioctl cmd "+strconv.FormatUint(cmd, 16), run(t, ins, a.audit, n("ioctl"), 0, cmd), answer)
			}
			// Every other call the table reaches runs: the filter takes away only what it names.
			named := map[uint32]bool{}
			for _, name := range append(append(append(append([]string{}, denied...), selfOrCaller...), selfOnly...), "setpriority", "ioprio_set", "clone", "clone3", "fcntl", "ioctl", "personality", "prctl", "execveat") {
				if nr, ok := a.nums[name]; ok {
					named[nr] = true
				}
			}
			for nr := uint32(0); nr <= a.max; nr++ {
				if !named[nr] {
					want("call "+strconv.Itoa(int(nr)), run(t, ins, a.audit, nr, 77, 77), retAllow)
				}
			}
		})
	}
}

// The pinned numbers are the kernel's: each is checked against golang.org/x/sys/unix's generated table, as the Go
// toolchain that builds this vendors it, for both architectures on any host.
func TestTablesAreTheToolchainsNumbers(t *testing.T) {
	out, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		t.Fatalf("go env GOROOT: %v", err)
	}
	root := strings.TrimSpace(string(out))
	line := regexp.MustCompile(`(?m)^\s+SYS_([A-Z0-9_]+)\s+=\s+(\d+)\s*$`)
	for _, a := range []*arch{amd64, arm64} {
		path := filepath.Join(root, "src", "cmd", "vendor", "golang.org", "x", "sys", "unix", "zsysnum_linux_"+a.name+".go")
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("%s: %v", a.name, err)
		}
		table := map[string]uint32{}
		for _, m := range line.FindAllStringSubmatch(string(b), -1) {
			nr, _ := strconv.ParseUint(m[2], 10, 32)
			table[strings.ToLower(m[1])] = uint32(nr)
		}
		for name, nr := range a.nums {
			got, ok := table[name]
			if !ok {
				t.Errorf("%s: %s is not in %s", a.name, name, path)
			} else if got != nr {
				t.Errorf("%s: %s is %d, the table says %d", a.name, name, nr, got)
			}
		}
		for name := range amd64Only {
			if _, ok := table[name]; ok != (a == amd64) {
				t.Errorf("%s: %s in the table: %v", a.name, name, ok)
			}
		}
	}
}
