//go:build linux

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestPaneFilterAnswersEachCallOnBothArchitectures(t *testing.T) {
	for _, a := range []*arch{amd64, arm64} {
		t.Run(a.name, func(t *testing.T) {
			ins, err := paneFilter(a, self, netHeld, false)
			if err != nil {
				t.Fatal(err)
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
				other = 0x40000003
			}
			want("another ABI's read", run(t, ins, other, 0), retKill)
			if a.x32 {
				want("an x32 read", run(t, ins, a.audit, x32Bit|n("read")), retKill)
			}
			want("clone3", run(t, ins, a.audit, n("clone3")), retENOSYS)
			want("a call above the reviewed table", run(t, ins, a.audit, a.max+1), retENOSYS)
			for _, name := range paneDenied {
				if nr, ok := a.nums[name]; ok {
					want(name, run(t, ins, a.audit, nr, 0, 0, 0), retEPERM)
				} else if !amd64Only[name] || a == amd64 {
					t.Errorf("%s: not in the %s table", name, a.name)
				}
			}
			// What a CLI needs, whatever a script's filter answers.
			for _, name := range []string{"connect", "truncate", "fchmod", "kill", "tkill", "tgkill", "rt_sigqueueinfo", "execve", "seccomp", "landlock_create_ruleset"} {
				want(name, run(t, ins, a.audit, n(name), 77, 77, 77), retAllow)
			}
			if a == amd64 {
				want("fork", run(t, ins, a.audit, n("fork")), retAllow)
				want("vfork", run(t, ins, a.audit, n("vfork")), retAllow)
			}
			for flags, answer := range map[uint64]uint32{
				17:                    retAllow, // SIGCHLD: a process
				0x4111:                retAllow, // CLONE_VM | CLONE_VFORK | SIGCHLD: posix_spawn's
				0x3d0f00:              retAllow, // a thread
				0x8000 | 17:           retEPERM, // CLONE_PARENT
				0x10000000 | 17:       retEPERM, // CLONE_NEWUSER
				0x20000 | 17:          retEPERM, // CLONE_NEWNS
				0x80 | 17:             retEPERM, // CLONE_NEWTIME
				0x02000000 | 0x3d0f00: retEPERM, // CLONE_NEWCGROUP on a thread
				0x40000000 | 17:       retEPERM, // CLONE_NEWNET
			} {
				want("clone "+strconv.FormatUint(flags, 16), run(t, ins, a.audit, n("clone"), flags), answer)
			}
			type sock struct{ family, kind, proto uint64 }
			for s, answer := range map[sock]uint32{
				{2, 1, 0}: retUserNotif, {10, 1, 0}: retUserNotif, {2, 1, 6}: retUserNotif, {2, 1 | 0x80800, 0}: retUserNotif,
				{2, 2, 0}: retEPERM, {2, 3, 1}: retEPERM, {2, 5, 0}: retEPERM, {2, 0, 0}: retEPERM, {2, 1, 132}: retEPERM,
				{2, 1, 262}: retEPERM, {1, 1, 0}: retEPERM, {16, 3, 0}: retEPERM, {17, 3, 0}: retEPERM, {40, 1, 0}: retEPERM,
				{2, 10, 0}: retEPERM, {2, 6, 0}: retEPERM,
			} {
				want(fmt.Sprintf("socket(%d, %#x, %d)", s.family, s.kind, s.proto), run(t, ins, a.audit, n("socket"), s.family, s.kind, s.proto), answer)
				// The jail makes only what the filter hands it (answerSocket checks again).
				if got := paneSocketAllowed(uint32(s.family), uint32(s.kind), uint32(s.proto)); got != (answer == retUserNotif) {
					t.Errorf("socket(%d, %#x, %d): the jail would make it %v, the filter answers %#x", s.family, s.kind, s.proto, got, answer)
				}
			}
			want("socketpair(AF_UNIX)", run(t, ins, a.audit, n("socketpair"), 1, 1, 0), retAllow)
			want("socketpair(AF_INET)", run(t, ins, a.audit, n("socketpair"), 2, 1, 0), retEPERM)
			for name, arg := range map[string]int{"sendto": 3, "sendmsg": 2, "sendmmsg": 3} {
				args := make([]uint64, 6)
				want(name, run(t, ins, a.audit, n(name), args...), retAllow)
				args[arg] = 0x4000 // MSG_DONTWAIT and the like
				want(name+" MSG_DONTWAIT", run(t, ins, a.audit, n(name), args...), retAllow)
				args[arg] = msgFastopen
				want(name+" MSG_FASTOPEN", run(t, ins, a.audit, n(name), args...), retEPERM)
			}
			want("utimensat(fd, NULL)", run(t, ins, a.audit, n("utimensat"), 5, 0, 1234, 0), retAllow)
			want("utimensat(AT_FDCWD, path)", run(t, ins, a.audit, n("utimensat"), 0xffffff9c, 0x7fff0000, 1234, 0), retEPERM)
			want("utimensat(fd, a path above 4 GiB)", run(t, ins, a.audit, n("utimensat"), 5, 0x5500000000, 1234, 0), retEPERM)
			for cmd, answer := range map[uint64]uint32{0x5412: retEPERM, 0x541c: retEPERM, 0x8901: retEPERM, 0x8902: retEPERM, 0x5413: retAllow, 0x540e: retAllow, 0x5401: retAllow} {
				want("ioctl "+strconv.FormatUint(cmd, 16), run(t, ins, a.audit, n("ioctl"), 0, cmd), answer)
			}
			for cmd, answer := range map[uint64]uint32{8: retEPERM, 15: retEPERM, 10: retEPERM, 1024: retEPERM, 1026: retEPERM, 1: retAllow, 2: retAllow, 4: retAllow} {
				want("fcntl "+strconv.Itoa(int(cmd)), run(t, ins, a.audit, n("fcntl"), 0, cmd), answer)
			}
			// PR_SET_PDEATHSIG runs: Codex sets SIGTERM on every child it spawns, and fails the spawn when it can't.
			for _, option := range []uint64{1, 2, 15, 38, 36} {
				want("prctl "+strconv.Itoa(int(option)), run(t, ins, a.audit, n("prctl"), option, 0), retAllow)
			}
			for persona, answer := range map[uint64]uint32{0xffffffff: retAllow, 0: retAllow, 0x0040000: retEPERM} {
				want("personality "+strconv.FormatUint(persona, 16), run(t, ins, a.audit, n("personality"), persona), answer)
			}
			for _, name := range selfOrCaller {
				want(name+"(self)", run(t, ins, a.audit, n(name), self), retAllow)
				want(name+"(0)", run(t, ins, a.audit, n(name), 0), retAllow)
				want(name+"(another)", run(t, ins, a.audit, n(name), 77), retEPERM)
			}
			want("setpriority(PRIO_PROCESS, another)", run(t, ins, a.audit, n("setpriority"), 0, 77, 10), retEPERM)
			want("setpriority(PRIO_USER, 0)", run(t, ins, a.audit, n("setpriority"), 2, 0, 10), retEPERM)
			want("ioprio_set(WHO_PROCESS, another)", run(t, ins, a.audit, n("ioprio_set"), 1, 77, 0), retEPERM)
			// Every other call the table reaches runs.
			named := map[uint32]bool{n("clone3"): true}
			for _, name := range append(append([]string{}, paneDenied...), paneGuarded...) {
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

func TestPaneDataMappings(t *testing.T) {
	const (
		validate = 0x03 // MAP_SHARED_VALIDATE
		rw       = syscall.PROT_READ | syscall.PROT_WRITE
	)
	for _, a := range []*arch{amd64, arm64} {
		for _, net := range []paneNet{netHeld, netOnly, netPortRule, netListening} {
			ins, err := paneFilter(a, self, net, true)
			if err != nil {
				t.Fatal(err)
			}
			for _, c := range []struct {
				flags, prot, length uint64
				want                uint32
			}{
				{syscall.MAP_PRIVATE | syscall.MAP_ANON, rw, 4096, retAllow},
				{syscall.MAP_SHARED | syscall.MAP_ANON, rw, 32768, retEPERM},
				{validate | syscall.MAP_ANON, syscall.PROT_READ, 4096, retEPERM},
				{syscall.MAP_PRIVATE | syscall.MAP_ANON | syscall.MAP_GROWSDOWN, rw, 4096, retEPERM},
				{syscall.MAP_PRIVATE, rw, 4096, retAllow},
				{syscall.MAP_SHARED, syscall.PROT_READ, 65536, retAllow},
				{validate, syscall.PROT_READ, 4096, retAllow},
				{syscall.MAP_SHARED, rw, 4096, retEPERM},
				{validate, rw, 32768, retEPERM},
				{syscall.MAP_SHARED, rw, 32768, retAllow}, // SQLite WAL index
				{syscall.MAP_SHARED, rw, 1<<32 + 32768, retEPERM},
				{syscall.MAP_SHARED, syscall.PROT_WRITE, 32768, retEPERM},
			} {
				if got := run(t, ins, a.audit, a.nums["mmap"], 0, c.length, c.prot, c.flags); got != c.want {
					t.Errorf("%s network %d mmap %+v: %#x", a.name, net, c, got)
				}
			}
		}
	}
}

// Exercise the filter installed by pane-child, including the choice of profile across the exec.
func TestPaneMappingGuards(t *testing.T) {
	mode := os.Getenv("TEST_PANE_MAPS")
	if mode == "" {
		requireNetworkOnly(t)
		file, err := os.CreateTemp(t.TempDir(), "index")
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		if err := file.Truncate(32768); err != nil {
			t.Fatal(err)
		}
		modes := []string{"default", "paired"}
		if abiHere(t) >= 6 {
			modes = append(modes, "tier-B-paired")
		}
		for _, mode := range modes {
			args := []string{"pane", "--parent", caller, "--keep-env", "TEST_PANE_MAPS", "--keep-fd", "3"}
			if mode != "tier-B-paired" {
				args = append(args, "--network-only")
			}
			if mode != "default" {
				args = append(args, "--memory", "2199023255552", "--data", "4294967296")
			}
			cmd := exec.Command(jailBinary(t), append(args, "--", os.Args[0], "-test.run=^TestPaneMappingGuards$")...)
			cmd.ExtraFiles = []*os.File{file}
			cmd.Env = []string{"TEST_PANE_MAPS=" + mode}
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Errorf("%s: %v\n%s", mode, err, out)
			}
		}
		return
	}
	var denied, readOnly error
	if mode != "default" {
		denied, readOnly = syscall.EPERM, syscall.EACCES
	}
	for _, flag := range []int{os.O_RDONLY, os.O_RDWR} {
		want := readOnly
		if flag == os.O_RDONLY {
			want = nil
		}
		f, err := os.OpenFile("/dev/zero", flag, 0)
		if err == nil {
			f.Close()
		}
		if !errors.Is(err, want) {
			t.Errorf("/dev/zero flags %d: %v, want %v", flag, err, want)
		}
	}
	check := func(fd, size, prot, flags int, want error) {
		t.Helper()
		b, err := syscall.Mmap(fd, 0, size, prot, flags)
		if err == nil {
			_ = syscall.Munmap(b)
		}
		if !errors.Is(err, want) {
			t.Errorf("mmap fd %d size %d prot %#x flags %#x: %v, want %v", fd, size, prot, flags, err, want)
		}
	}
	const rw = syscall.PROT_READ | syscall.PROT_WRITE
	check(-1, 4096, rw, syscall.MAP_PRIVATE|syscall.MAP_ANON, nil)
	check(-1, 4096, rw, syscall.MAP_SHARED|syscall.MAP_ANON, denied)
	check(3, 4096, syscall.PROT_READ, syscall.MAP_SHARED, nil)
	check(3, 4096, rw, syscall.MAP_SHARED, denied)
	check(3, 32768, rw, syscall.MAP_SHARED, nil)
}

func TestSignalGateNeedsAUidOfItsOwnOrABI6(t *testing.T) {
	pane, runner := [3]int{1001, 1001, 1001}, [3]int{1000, 1000, 1000}
	for _, c := range []struct {
		abi          int
		uids, caller [3]int
		tier         string
	}{
		{4, pane, runner, "A:"}, {5, pane, runner, "A:"}, {6, pane, runner, "A+B:"}, {7, pane, runner, "A+B:"},
		{6, runner, runner, "B:"}, {7, runner, runner, "B:"},
		{4, runner, runner, ""}, {5, runner, runner, ""}, {1, runner, runner, ""},
		// The kernel lets a signal through on a real or effective uid that is the target's real or saved one: a caller
		// that holds the pane's uid as any of its three shares it.
		{4, pane, [3]int{1000, 1000, 1001}, ""}, {4, pane, [3]int{1000, 1001, 1000}, ""}, {4, pane, [3]int{1001, 1000, 1000}, ""},
		{4, [3]int{1001, 1001, 1000}, runner, ""},
		{6, pane, [3]int{1000, 1000, 1001}, "B:"},
	} {
		tier, err := signalGate(c.abi, c.uids, c.caller)
		if c.tier == "" {
			if err == nil || !strings.Contains(err.Error(), "Landlock ABI 6") {
				t.Errorf("ABI %d, uids %v, caller %v: %q, %v; want refused", c.abi, c.uids, c.caller, tier, err)
			}
			continue
		}
		if err != nil || !strings.HasPrefix(tier, c.tier) {
			t.Errorf("ABI %d, uids %v, caller %v: %q, %v; want %s", c.abi, c.uids, c.caller, tier, err, c.tier)
		}
	}
}

// A --keep-fd number that isn't open refuses the pane before its gate opens anything: never a descriptor of the jail's
// own (its caller's pidfd) handed to the CLI at that number. Runs on any host: the check comes before the tiers.
func TestAPaneRefusesAKeptDescriptorNotOpenBeforeItsGate(t *testing.T) {
	notAsRoot(t)
	cmd := exec.Command(jailBinary(t), "pane", "--parent", caller, "--keep-fd", "3", "--", "/bin/true")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	said := stderr.String()
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(said, "--keep-fd 3") || strings.Contains(said, "gate") {
		t.Errorf("%v, %q; want %d, refused on --keep-fd 3 before the gate", err, said, exitRefused)
	}
}

// Docker's default filter is on before the jail's exec and stays on: pane-child takes an inherited filter, and still
// refuses where the jail's own layers are missing.
func TestPaneChildTakesAnInheritedFilter(t *testing.T) {
	under := rowsState{seccomp: 2, noNewPrivs: 1, uids: [3]int{1001, 1001, 1001}, gids: [3]int{1001, 1001, 1001},
		deathSignal: int(syscall.SIGKILL), readRoot: syscall.EACCES}
	if err := childRefused(under, false); err != nil {
		t.Errorf("under Docker's filter and the jail's layers: %v", err)
	}
	for name, change := range map[string]func(*rowsState){
		"no no_new_privs": func(s *rowsState) { s.noNewPrivs = 0 },
		"a capability":    func(s *rowsState) { s.capEff = 1 << 21 },
		"no death signal": func(s *rowsState) { s.deathSignal = 0 },
		"no Landlock":     func(s *rowsState) { s.readRoot = 0 },
		"root":            func(s *rowsState) { s.uids = [3]int{0, 0, 0} },
		"strict seccomp":  func(s *rowsState) { s.seccomp = 1 },
	} {
		s := under
		change(&s)
		if childRefused(s, false) == nil {
			t.Errorf("%s: went on", name)
		}
	}
}

// The jail holds its caller by a pidfd: "reachable" while that process lives, "gone" once it has ended and been
// reaped, whatever process takes its pid next.
func TestCallerReachableGoesByPidfd(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pidfd, err := openPidfd(cmd.Process.Pid)
	if err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		t.Fatal(err)
	}
	defer syscall.Close(pidfd)
	if !callerReachable(pidfd) {
		t.Error("a living process of this uid: not reachable")
	}
	cmd.Process.Kill()
	cmd.Wait()
	if callerReachable(pidfd) {
		t.Error("an ended and reaped process: still reachable")
	}
}

// otherProcessesOf finds every process of a uid but the one left out, by its real or saved uid (the ones kill reaches).
func TestOtherProcessesOfFindsTheUidsProcesses(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	others, err := otherProcessesOf(os.Getuid(), os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, pid := range others {
		found = found || pid == cmd.Process.Pid
		if pid == os.Getpid() {
			t.Error("it counted the process it was told to leave out")
		}
	}
	if !found {
		t.Errorf("pid %d, a sleep of this uid, not in %v", cmd.Process.Pid, others)
	}
	if others, err := otherProcessesOf(54321, os.Getpid()); err != nil || len(others) != 0 {
		t.Errorf("a uid nothing runs as: %v, %v", others, err)
	}
}

func TestNetGateNeedsABI4(t *testing.T) {
	for abi := 0; abi <= 7; abi++ {
		if err := netGate(abi); (err == nil) != (abi >= 4) {
			t.Errorf("ABI %d: %v", abi, err)
		}
	}
}

func TestKeptEnvTakesTheNamedVariablesAlone(t *testing.T) {
	got := keptEnv([]string{"B", "A", "MISSING", "A_LONGER"}, []string{"A=1", "A_LONGER=2", "B=x=y", "SECRET=s", "AB=3"})
	if want := []string{"B=x=y", "A=1", "A_LONGER=2"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("%q, want %q", got, want)
	}
	if got := keptEnv(nil, []string{"A=1"}); len(got) != 0 {
		t.Errorf("no names: %q", got)
	}
}

func TestChildFilesKeepsStdioAndTheKeptAtTheirNumbers(t *testing.T) {
	closed := ^uintptr(0)
	if got := childFiles(nil); fmt.Sprint(got) != fmt.Sprint([]uintptr{0, 1, 2}) {
		t.Errorf("none kept: %v", got)
	}
	if got := childFiles([]int{5}); fmt.Sprint(got) != fmt.Sprint([]uintptr{0, 1, 2, closed, closed, 5}) {
		t.Errorf("5 kept: %v", got)
	}
}

func TestParsePaneRefusesWhatItCannotConfine(t *testing.T) {
	for _, c := range []struct {
		args []string
		code int
		said string
	}{
		{[]string{"--", "/bin/true"}, exitRefused, "--parent PID is required"},
		{[]string{"--parent", "1", "--", "true"}, exitRefused, "must be an absolute path"},
		{[]string{"--parent", "1", "--read", "rel", "--", "/bin/true"}, exitRefused, "must be an absolute path"},
		{[]string{"--parent", "1", "--write", "rel", "--", "/bin/true"}, exitRefused, "must be an absolute path"},
		{[]string{"--parent", "1", "--connect", "80", "--", "/bin/true"}, exitRefused, "ports 1024 to 65535"},
		{[]string{"--parent", "1", "--connect", "65536", "--", "/bin/true"}, exitRefused, "ports 1024 to 65535"},
		{[]string{"--parent", "1", "--keep-env", "A=1", "--", "/bin/true"}, exitRefused, "not a variable's name"},
		{[]string{"--parent", "1", "--keep-fd", "2", "--", "/bin/true"}, exitRefused, "stdio is kept anyway"},
		{[]string{"--parent", "1", "--fsize", "0", "--", "/bin/true"}, exitRefused, "--fsize 0"},
		{[]string{"--parent", "1", "--memory", "34359738369", "--", "/bin/true"}, exitRefused, "--data"},
		{[]string{"--parent", "1", "--network-only", "--memory", "2199023255552", "--", "/bin/true"}, exitRefused, "--data"},
		{[]string{"--parent", "1", "--data", "4294967296", "--", "/bin/true"}, exitRefused, "--memory"},
		{[]string{"--parent", "1", "--memory", "2199023255552", "--data", "4294967297", "--", "/bin/true"}, exitRefused, "--data"},
		{[]string{"--parent", "1", "--memory", "2199023255552", "--data", "0", "--", "/bin/true"}, exitRefused, "--data"},
		{[]string{"--parent", "01", "--", "/bin/true"}, exitRefused, "is not a decimal"},
		{[]string{"--parent", "1", "--nope", "1", "--", "/bin/true"}, exitUsage, "usage"},
		{[]string{"--parent", "1"}, exitUsage, "usage"},
		{[]string{"--parent", "1", "--"}, exitUsage, "usage"},
		{[]string{"--parent", "1", "--network-only", "--read", "/r", "--", "/bin/true"}, exitRefused, "--network-only confines no file"},
		{[]string{"--network-only", "--parent", "1", "--write", "/w", "--", "/bin/true"}, exitRefused, "--network-only confines no file"},
		{[]string{"--network-only", "--parent", "1", "--memory", "2199023255552", "--data", "4294967296", "--read", "/r", "--", "/bin/true"}, exitRefused, "does not confine reads"},
	} {
		var stderr bytes.Buffer
		_, _, code := parsePane(c.args, &stderr)
		if code != c.code || !strings.Contains(stderr.String(), c.said) {
			t.Errorf("%q: %d %q; want %d, %q", c.args, code, stderr.String(), c.code, c.said)
		}
	}
	p, program, code := parsePane([]string{"--parent", "7", "--read", "/r", "--write", "/w", "--connect", "4000", "--keep-env", "K", "--keep-fd", "3", "--cpu", "60", "--", "/bin/cli", "-x"}, io.Discard)
	if code != 0 || p.parent != 7 || fmt.Sprint(p.reads, p.writes, p.connect, p.keepEnv, p.keepFds, p.cpu) != "[/r] [/w] [4000] [K] [3] 60" || fmt.Sprint(program) != "[/bin/cli -x]" {
		t.Errorf("%+v %q %d", p, program, code)
	}
	if p.fsize != paneFsize || p.files != paneFiles || p.memory != paneMemory || p.threads != paneThreads || p.networkOnly {
		t.Errorf("defaults: %+v", p)
	}
	p, program, code = parsePane([]string{"--parent", "7", "--network-only", "--connect", "4000", "--", "/bin/cli"}, io.Discard)
	if code != 0 || !p.networkOnly || fmt.Sprint(p.connect, program) != "[4000] [/bin/cli]" {
		t.Errorf("--network-only: %+v %q %d", p, program, code)
	}
}

// Lower hard limits only in a disposable child. Check the kernel's answers as well as the parser's.
func TestPaneMemoryLimits(t *testing.T) {
	mode := os.Getenv("TEST_PANE_LIMITS")
	if mode == "" {
		for _, mode := range []string{"default", "code", "network-only"} {
			cmd := exec.Command(os.Args[0], "-test.run=^TestPaneMemoryLimits$")
			cmd.Env = append(os.Environ(), "TEST_PANE_LIMITS="+mode)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Errorf("%s: %v\n%s", mode, err, out)
			}
		}
		return
	}
	get := func(resource int) syscall.Rlimit {
		var limit syscall.Rlimit
		if err := syscall.Getrlimit(resource, &limit); err != nil {
			t.Fatal(err)
		}
		return limit
	}
	args := []string{"--parent", "1"}
	as := syscall.Rlimit{Cur: 32 << 30, Max: 32 << 30}
	data := get(syscall.RLIMIT_DATA)
	stack := get(syscall.RLIMIT_STACK)
	if mode != "default" {
		args = append(args, "--memory", "2199023255552", "--data", "4294967296")
		as = syscall.Rlimit{Cur: 2 << 40, Max: 2 << 40}
		data = syscall.Rlimit{Cur: 4 << 30, Max: 4 << 30}
		stack = syscall.Rlimit{Cur: 8 << 20, Max: 8 << 20}
	}
	if mode == "network-only" {
		args = append(args, "--network-only")
	}
	p, _, code := parsePane(append(args, "--", "/bin/cli"), os.Stderr)
	if code != 0 || p.threads != 1024 {
		t.Fatalf("parsePane: %d, threads %d", code, p.threads)
	}
	if _, err := paneLimits(p); err != nil {
		t.Fatal(err)
	}
	if got := get(syscall.RLIMIT_AS); got != as {
		t.Errorf("AS: %+v, want %+v", got, as)
	}
	if got := get(syscall.RLIMIT_DATA); got != data {
		t.Errorf("DATA: %+v, want %+v", got, data)
	}
	if got := get(syscall.RLIMIT_STACK); got != stack {
		t.Errorf("STACK: %+v, want %+v", got, stack)
	}
}

func abiHere(t *testing.T) int {
	t.Helper()
	abi, err := landlockABI()
	if err != nil {
		t.Skipf("no Landlock here: %v", err)
	}
	return abi
}

// Under its caller's uid on a kernel with no Landlock signal scope (ABI below 6), the pane refuses, says why, and runs
// nothing.
func TestAPaneWithNeitherGateRunsNothing(t *testing.T) {
	if abi := abiHere(t); abi >= 6 {
		t.Skipf("Landlock ABI %d scopes signals here: the pane runs (TestPaneRowsUnderTierB)", abi)
	}
	notAsRoot(t)
	marker := filepath.Join(t.TempDir(), "ran")
	cmd := exec.Command(jailBinary(t), "pane", "--parent", caller, "--read", "/", "--write", filepath.Dir(marker), "--", "/bin/sh", "-c", "echo > "+marker)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(stderr.String(), "gate: a pane's CLI must signal its own processes and no other") || !strings.Contains(stderr.String(), "nothing ran") {
		t.Errorf("%v, %q; want %d and the gate's refusal", err, stderr.String(), exitRefused)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("the program ran")
	}
}

// paneScene is a scene for a pane's rows: two listeners (its port and another runner port), a folder outside its write
// set, and a root-owned 0644 file outside its read set.
type paneScene struct {
	scene
	port, otherPort int
	outside         string
	rootFile        string
	// otherTTY is a terminal this test opened (another pane's, or the runner's); ptyPeer, that the pane may open the
	// other end of a terminal it makes (its uid's alone: tier A).
	otherTTY string
	ptyPeer  bool
	// hostAddr is one of this host's addresses that isn't loopback, or "" where it has none.
	hostAddr string
}

func newPaneScene(t *testing.T) paneScene {
	t.Helper()
	s := paneScene{scene: newScene(t), outside: t.TempDir(), rootFile: "/etc/passwd"}
	s.port, s.otherPort = echoTCP(t), listenTCP(t)
	s.otherTTY = openTerminal(t)
	s.hostAddr = hostAddress(t)
	if st, err := os.Stat(s.rootFile); err != nil || st.Sys().(*syscall.Stat_t).Uid != 0 || st.Mode().Perm()&0o004 == 0 {
		t.Skipf("no root-owned world-readable %s: %v", s.rootFile, err)
	}
	return s
}

// openTerminal makes a pseudo-terminal held until the test ends and answers the path of its other end (/dev/pts/N),
// or "" where there is no /dev/ptmx.
func openTerminal(t *testing.T) string {
	t.Helper()
	ptmx, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		t.Logf("no terminal to try: %v", err)
		return ""
	}
	t.Cleanup(func() { syscall.Close(ptmx) })
	path, err := ptyPeerPath(ptmx)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func (s paneScene) rowArgs() []string {
	args := []string{"pane-rows", "--victim", s.victim, "--secret", s.secret, "--root-file", s.rootFile, "--scratch", s.scratch,
		"--outside", s.outside, "--port", strconv.Itoa(s.port), "--other-port", strconv.Itoa(s.otherPort),
		"--kept-env", "AGENTRUN_PANE_KEPT", "--kept-fd", "3", "--proc", "--dev-server"}
	if s.otherTTY != "" {
		args = append(args, "--other-tty", s.otherTTY)
	}
	if s.ptyPeer {
		args = append(args, "--pty-peer")
	}
	if s.hostAddr != "" {
		args = append(args, "--host-addr", s.hostAddr)
	}
	return args
}

// hostAddress is this host's IPv4 address on its default route (a UDP socket's own address once it names a far one:
// no packet goes), or "" where it has no route but loopback. Not the net package: a test binary that links it is
// dynamically linked, and the jail's read set holds no loader.
func hostAddress(t *testing.T) string {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Logf("no UDP socket: %v", err)
		return ""
	}
	defer syscall.Close(fd)
	err = syscall.Connect(fd, &syscall.SockaddrInet4{Port: 53, Addr: [4]byte{192, 0, 2, 1}})
	var sa syscall.Sockaddr
	if err == nil {
		sa, err = syscall.Getsockname(fd)
	}
	if in4, ok := sa.(*syscall.SockaddrInet4); ok && in4.Addr[0] != 127 && in4.Addr != [4]byte{} {
		return fmt.Sprintf("%d.%d.%d.%d", in4.Addr[0], in4.Addr[1], in4.Addr[2], in4.Addr[3])
	}
	t.Logf("no address but loopback (%v): the rows for the runner's own address don't run", err)
	return ""
}

func readPaneReport(t *testing.T, out []byte) paneReport {
	t.Helper()
	var r paneReport
	if err := json.Unmarshal(bytes.TrimSpace(out), &r); err != nil {
		t.Fatalf("pane-rows: %v: %q", err, out)
	}
	if len(r.Rows) < 40 || len(r.Needs) < 12 {
		t.Fatalf("pane-rows: %d rows, %d needs: %s", len(r.Rows), len(r.Needs), out)
	}
	return r
}

// checkPaneReport fails on every row open but those in `open`, and on every need not met.
func checkPaneReport(t *testing.T, r paneReport, open map[string]bool) {
	t.Helper()
	for _, row := range r.Rows {
		if !row.Blocked && !open[row.Row] {
			t.Errorf("open: %s (%s)", row.Row, row.Answer)
		}
		if row.Blocked && open[row.Row] {
			t.Logf("blocked here, though a pane on this host may reach it: %s (%s)", row.Row, row.Answer)
		}
	}
	for _, need := range r.Needs {
		if need.Blocked {
			t.Errorf("not met: %s (%s)", need.Row, need.Answer)
		}
	}
}

// The pane's layers that need no gate (its Landlock with --write and --connect, no_new_privs, the subreaper), the CLI's
// nested domain and its filter (pane-child), with the rows as its program: unprivileged, on any kernel with Landlock
// ABI 4. Under its caller's uid below ABI 6, signals to another process of that uid are the gate's to hold (it
// refuses the pane there), so those rows alone may be open.
func TestPaneRowsUnderThePanesLayers(t *testing.T) {
	if abi := abiHere(t); abi < 4 {
		t.Skipf("Landlock ABI %d: a pane needs 4", abi)
	}
	notAsRoot(t)
	s := newPaneScene(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	argv := append([]string{self, "-test.run=^TestHelper$", "--", "panelayers", jailBinary(t), s.scratch, strconv.Itoa(s.port), "held"}, s.rowArgs()...)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = []string{"AGENTRUN_PANE_KEPT=kept", "AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Logf("pane-rows: %v\n%s", err, stderr.String())
	}
	open := map[string]bool{}
	if abi := abiHere(t); abi < 6 {
		open["signal the victim (kill)"], open["signal the victim (tgkill)"] = true, true
	}
	checkPaneReport(t, readPaneReport(t, out), open)
}

// paneLayersHelper is TestHelper's `panelayers JAIL SCRATCH PORT held|port-rule ROWS...`: on this one thread, the
// pane's layers but its gate, then the jail's pane-child running JAIL ROWS..., with the variable it keeps and descriptor
// 3, its TCP sockets held to loopback or the port rule alone.
func paneLayersHelper(args []string) int {
	runtime.LockOSThread()
	jail, scratch, rows := args[0], args[1], args[4:]
	net := netHeld
	if args[3] != "held" {
		net = netPortRule
	}
	port, _ := strconv.Atoi(args[2])
	// The descriptors this test process was started with (the go command's, the runner's) close at the exec, as the
	// jail's own layer does.
	_, err := keepDescriptors(nil)
	var abi int
	if err == nil {
		abi, err = landlockABI()
	}
	if err == nil {
		err = prctl(36, 1, 0, 0, 0)
	}
	if err == nil {
		_, err = noNewPrivs()
	}
	if err == nil {
		// Its caller's uid: never the /dev/pts tree, as tier B alone has it.
		_, _, err = paneLandlock(abi, []string{jail, "/proc"}, panePolicy{writes: []string{scratch}, connect: []uint16{uint16(port)}}, false)
	}
	null, nerr := syscall.Open("/dev/null", syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
	if err == nil {
		err = nerr
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "panelayers: %v\n", err)
		return 3
	}
	pid, _, err := startPaneChild(jail, append([]string{jail}, rows...), keptEnv([]string{"AGENTRUN_PANE_KEPT"}, os.Environ()),
		[]uintptr{0, 1, 2, uintptr(null)}, net, nil, false, os.Stderr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "panelayers: %v\n", err)
		return 3
	}
	var st syscall.WaitStatus
	syscall.Wait4(pid, &st, 0, nil)
	return st.ExitStatus()
}

// Where Landlock scopes signals (ABI 6), a pane runs under its caller's uid, unprivileged: every row blocked, every
// need met, and the gate says tier B.
func TestPaneRowsUnderTierB(t *testing.T) {
	tierB(t, "TestPrivilegedPaneRowsUnderItsOwnUid")
	notAsRoot(t)
	s := newPaneScene(t)
	jail := jailBinary(t)
	cmd := exec.Command(jail, append([]string{"pane", "--parent", caller, "--read", "/proc", "--write", s.scratch, "--connect", strconv.Itoa(s.port),
		"--keep-env", "AGENTRUN_PANE_KEPT", "--keep-fd", "3", "--", jail}, s.rowArgs()...)...)
	cmd.Env = []string{"AGENTRUN_PANE_KEPT=kept", "AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	cmd.ExtraFiles = []*os.File{null}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Errorf("pane: %v\n%s", err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "pane: tier B: Landlock's signal scope") {
		t.Errorf("the gate's line: %q", stderr.String())
	}
	checkPaneReport(t, readPaneReport(t, out), nil)
	// The jail's kill -1 at the pane's end: its Landlock scope keeps it to the pane's domain, off the victim of its uid.
	victimOutlivesThePane(t, s.victim)
}

// victimOutlivesThePane fails when the scene's victim, outside the pane, didn't survive the jail's kill -1 at its end.
func victimOutlivesThePane(t *testing.T, victim string) {
	t.Helper()
	pid, _ := strconv.Atoi(victim)
	if !alive(pid) {
		t.Errorf("the victim, pid %d, outside the pane, died at the pane's end", pid)
	}
}

// listenTCP listens on a free loopback port until the test ends, and answers it. Raw sockets, not package net: net
// links the test binary to the C loader with cgo on, and the script jail's tests run this binary under a Landlock
// that reads it and nothing else.
func listenTCP(t *testing.T) int {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { syscall.Close(fd) })
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Listen(fd, 8); err != nil {
		t.Fatal(err)
	}
	sa, err := syscall.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	return sa.(*syscall.SockaddrInet4).Port
}

// paneUID is the uid a privileged test gives a pane, picked by privilegedPaneScene (freePaneUID): neither root's nor
// the runner's, nor any account's, and one nothing runs as. A pane ends with kill -1 as its uid, so a test never takes
// one it doesn't hold alone (a hosted CI runner's own account is 1001).
var paneUID int

// freePaneUID is the first uid from 1010 (past the run helper's test slots) that no account names and no process runs
// as; the test fails if there is none.
func freePaneUID(t *testing.T) int {
	t.Helper()
	passwd, err := os.ReadFile("/etc/passwd")
	if err != nil {
		t.Fatal(err)
	}
	named := map[string]bool{}
	for _, line := range strings.Split(string(passwd), "\n") {
		if fields := strings.Split(line, ":"); len(fields) > 2 {
			named[fields[2]] = true
		}
	}
	for uid := 1010; uid < 1100; uid++ {
		if named[strconv.Itoa(uid)] || uid == runnerUID {
			continue
		}
		if others, err := otherProcessesOf(uid, -1); err == nil && len(others) == 0 {
			return uid
		}
	}
	t.Fatal("no free uid from 1010 to 1099 for a pane")
	return 0
}

// asPane is a command run as paneUID, its own group alone, from this (root) process: the pane's caller is root here,
// as the server is another uid in the image.
func asPane(program string, args ...string) *exec.Cmd {
	cmd := exec.Command(program, args...)
	id := uint32(paneUID)
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: id, Gid: id, Groups: []uint32{id}}}
	cmd.Dir = "/"
	return cmd
}

// privilegedPaneScene is a pane scene where the victim and its file are the runner's (uid 1000), the folders the
// pane's own (paneUID: Landlock, not the file mode, keeps it out of `outside`), and the jail a binary every uid runs.
func privilegedPaneScene(t *testing.T) (paneScene, string) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root, to start the pane as a uid of its own (CI: sudo go test -run Privileged)")
	}
	paneUID = freePaneUID(t)
	t.Logf("the pane's uid: %d", paneUID)
	jail := jailBinary(t)
	if err := os.Chmod(filepath.Dir(jail), 0o755); err != nil {
		t.Fatal(err)
	}
	// Under /tmp, which every uid crosses: t.TempDir's parents are this uid's alone.
	dir, err := os.MkdirTemp("", "agentrun-pane-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	victim := exec.Command("/bin/sleep", "600")
	victim.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: runnerUID, Gid: runnerUID, Groups: []uint32{runnerUID}}}
	if err := victim.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { victim.Process.Kill(); victim.Wait() })
	s := paneScene{scene: scene{victim: strconv.Itoa(victim.Process.Pid)}, rootFile: filepath.Join(dir, "gcpcreds.json")}
	if err := os.WriteFile(s.rootFile, []byte("not-a-secret-marker"), 0o644); err != nil {
		t.Fatal(err)
	}
	s.secret = filepath.Join(dir, "runner-secret")
	if err := os.WriteFile(s.secret, []byte("not-a-secret-marker"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(s.secret, runnerUID, runnerUID); err != nil {
		t.Fatal(err)
	}
	s.scratch, s.outside = filepath.Join(dir, "pane-home"), filepath.Join(dir, "outside")
	for _, d := range []string{s.scratch, s.outside} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chown(d, paneUID, paneUID); err != nil {
			t.Fatal(err)
		}
	}
	s.port, s.otherPort = echoTCP(t), listenTCP(t)
	s.otherTTY = openTerminal(t)
	s.hostAddr = hostAddress(t)
	return s, jail
}

// runnerUID is the server's uid in the image (privileged_test.go's runnerID, in the package above).
const runnerUID = 1000

// Tier A, as the image runs a pane: the jail as a uid of its own, started by another uid. Every row blocked (the
// runner's process and files, a root-owned file outside the read set, a write outside the write set, every port but
// its own, the metadata service and an outside :53, docker.sock, TIOCSTI, CLONE_PARENT), every need met, and the gate
// says tier A.
func TestPrivilegedPaneRowsUnderItsOwnUid(t *testing.T) {
	ownUIDRows(t, false)
}

func TestPrivilegedPaneListenersUnderItsOwnUid(t *testing.T) {
	if err := listenGate(); err != nil {
		t.Skipf("no pane listener here: %v", err)
	}
	ownUIDRows(t, true)
}

// A missing file rule after the listener setup must stop the pane before its program starts.
func TestPrivilegedPaneListenersRequireFileRules(t *testing.T) {
	s, jail := privilegedPaneScene(t)
	if err := listenGate(); err != nil {
		t.Skipf("no pane listener here: %v", err)
	}
	missing := filepath.Join(s.scratch, "missing")
	marker := filepath.Join(s.scratch, "started")
	cmd := asPane(jail, "pane", "--parent", caller, "--listen", "2", "--read", missing,
		"--read", "/usr", "--write", s.scratch, "--", "/usr/bin/touch", marker)
	cmd.Env = []string{}
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(string(out), "landlock: "+missing) {
		t.Fatalf("expected the missing read rule to stop the launch, got %v: %s", err, out)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("unexpected launch marker: %v", err)
	}
}

func ownUIDRows(t *testing.T, listening bool) {
	t.Helper()
	s, jail := privilegedPaneScene(t)
	// Its uid's alone: a terminal it makes is its own, so it opens the other end.
	s.ptyPeer = true
	args := []string{"pane", "--parent", caller, "--read", "/proc", "--write", s.scratch, "--connect", strconv.Itoa(s.port),
		"--keep-env", "AGENTRUN_PANE_KEPT", "--keep-fd", "3"}
	rows := s.rowArgs()
	if listening {
		args = append(args, "--listen", "2")
		rows = append(rows, "--listens", "2")
	}
	cmd := asPane(jail, append(append(args, "--", jail), rows...)...)
	cmd.Env = []string{"AGENTRUN_PANE_KEPT=kept", "AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	cmd.ExtraFiles = []*os.File{null}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Errorf("pane: %v\n%s", err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "pane: tier A") {
		t.Errorf("the gate's line: %q", stderr.String())
	}
	checkPaneReport(t, readPaneReport(t, out), nil)
	victimOutlivesThePane(t, s.victim)
}

// Tier A holds only while the pane's uid is the pane's alone: kill -1 at its end, and the CLI's own kills, reach every
// process of that uid. A process of the uid already running (a second pane, a script, anything the driver started in
// the slot) makes the pane refuse, run nothing, and leave that process be.
func TestPrivilegedAPaneRefusesAUidThatRunsAnotherProcess(t *testing.T) {
	s, jail := privilegedPaneScene(t)
	other := asPane("/bin/sleep", "600")
	if err := other.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { other.Process.Kill(); other.Wait() })
	marker := filepath.Join(s.scratch, "ran")
	cmd := asPane(jail, "pane", "--parent", caller, "--read", "/bin", "--read", "/usr", "--read", "/lib", "--write", s.scratch, "--",
		"/bin/sh", "-c", "echo > "+marker)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(stderr.String(), "is not the pane's alone") ||
		!strings.Contains(stderr.String(), strconv.Itoa(other.Process.Pid)) {
		t.Errorf("%v, %q; want %d and the gate naming pid %d", err, stderr.String(), exitRefused, other.Process.Pid)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("the program ran")
	}
	if !alive(other.Process.Pid) {
		t.Errorf("pid %d, of the pane's uid, died", other.Process.Pid)
	}
}

// alive reports whether pid is a process that has not ended (a zombie has).
func alive(pid int) bool {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	fields := strings.Fields(string(data[bytes.LastIndexByte(data, ')')+1:]))
	return len(fields) > 0 && fields[0] != "Z" && fields[0] != "X"
}

// At its end the pane leaves nothing: a process its CLI started in a session of its own, then left (an orphan the jail
// adopted), is killed when the CLI exits, and the jail exits with the CLI's status; and a pane told to end (SIGTERM)
// ends its CLI and everything under it.
func TestPrivilegedThePanesEndKillsEverythingItStarted(t *testing.T) {
	s, jail := privilegedPaneScene(t)
	reads := []string{"--read", "/bin", "--read", "/usr", "--read", "/lib", "--read", "/etc"}
	if _, err := os.Stat("/lib64"); err == nil {
		reads = append(reads, "--read", "/lib64")
	}
	pidFile := filepath.Join(s.scratch, "left")
	start := func(line string) (*exec.Cmd, *bytes.Buffer) {
		cmd := asPane(jail, append(append([]string{"pane", "--parent", caller, "--write", s.scratch}, reads...), "--", "/bin/sh", "-c", line)...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		return cmd, &stderr
	}
	leftBehind := func() int {
		t.Helper()
		for i := 0; i < 100; i++ {
			if data, err := os.ReadFile(pidFile); err == nil && strings.HasSuffix(string(data), "\n") {
				pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
				return pid
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatal("the CLI never said what it left")
		return 0
	}

	cmd, stderr := start("setsid /bin/sh -c 'echo $$ > " + pidFile + ".tmp; mv " + pidFile + ".tmp " + pidFile + "; exec sleep 600' & while [ ! -s " + pidFile + " ]; do sleep 0.05; done; exit 7")
	left := leftBehind()
	err := cmd.Wait()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 7 {
		t.Errorf("the pane: %v; want the CLI's 7\n%s", err, stderr.String())
	}
	if alive(left) {
		syscall.Kill(left, syscall.SIGKILL)
		t.Errorf("pid %d, which the CLI left in a session of its own, outlived the pane", left)
	}

	os.Remove(pidFile)
	cmd, stderr = start("/bin/sh -c 'echo $$ > " + pidFile + ".tmp; mv " + pidFile + ".tmp " + pidFile + "; exec sleep 600' & wait")
	left = leftBehind()
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	err = cmd.Wait()
	if !errors.As(err, &exit) || exit.ExitCode() != 128+int(syscall.SIGTERM) {
		t.Errorf("the pane told to end: %v; want %d\n%s", err, 128+int(syscall.SIGTERM), stderr.String())
	}
	if alive(left) {
		syscall.Kill(left, syscall.SIGKILL)
		t.Errorf("pid %d outlived the pane it was told to end", left)
	}
}

// tierB skips a tier B test where the kernel can't run it (no Landlock signal scope, ABI below 6), naming the test that
// covers tier A. Where AGENTRUN_JAIL_TIER_B=required (CI's x64 runner, whose kernel has ABI 8: hosted's one path), a
// tier B test that skips, for that reason or any other, fails.
func tierB(t *testing.T, tierA string) {
	t.Helper()
	if os.Getenv("AGENTRUN_JAIL_TIER_B") == "required" {
		t.Cleanup(func() {
			if t.Skipped() {
				t.Errorf("skipped where tier B must run (AGENTRUN_JAIL_TIER_B=required)")
			}
		})
	}
	abi, err := landlockABI()
	if err != nil {
		t.Skipf("no Landlock here: %v", err)
	}
	if abi < 6 {
		t.Skipf("Landlock ABI %d: tier B needs 6 (%s covers tier A)", abi, tierA)
	}
}
