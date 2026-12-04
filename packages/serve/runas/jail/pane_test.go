//go:build linux

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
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
			ins, err := paneFilter(a, self)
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
				{2, 1, 0}: retAllow, {10, 1, 0}: retAllow, {2, 1, 6}: retAllow, {2, 1 | 0x80800, 0}: retAllow,
				{2, 2, 0}: retEPERM, {2, 3, 1}: retEPERM, {2, 5, 0}: retEPERM, {2, 0, 0}: retEPERM, {2, 1, 132}: retEPERM,
				{2, 1, 262}: retEPERM, {1, 1, 0}: retEPERM, {16, 3, 0}: retEPERM, {17, 3, 0}: retEPERM, {40, 1, 0}: retEPERM,
				{2, 10, 0}: retEPERM, {2, 6, 0}: retEPERM,
			} {
				want(fmt.Sprintf("socket(%d, %#x, %d)", s.family, s.kind, s.proto), run(t, ins, a.audit, n("socket"), s.family, s.kind, s.proto), answer)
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
			for option, answer := range map[uint64]uint32{1: retEPERM, 2: retAllow, 15: retAllow, 38: retAllow, 36: retAllow} {
				want("prctl "+strconv.Itoa(int(option)), run(t, ins, a.audit, n("prctl"), option), answer)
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

func TestSignalGateNeedsAUidOfItsOwnOrABI6(t *testing.T) {
	for _, c := range []struct {
		abi, uid, caller int
		tier             string
	}{
		{4, 1001, 1000, "A:"}, {5, 1001, 1000, "A:"}, {6, 1001, 1000, "A+B:"}, {7, 1001, 1000, "A+B:"},
		{6, 1000, 1000, "B:"}, {7, 1000, 1000, "B:"},
		{4, 1000, 1000, ""}, {5, 1000, 1000, ""}, {1, 1000, 1000, ""},
	} {
		tier, err := signalGate(c.abi, c.uid, c.caller)
		if c.tier == "" {
			if err == nil || !strings.Contains(err.Error(), "Landlock ABI 6") {
				t.Errorf("ABI %d, uid %d, caller %d: %q, %v; want refused", c.abi, c.uid, c.caller, tier, err)
			}
			continue
		}
		if err != nil || !strings.HasPrefix(tier, c.tier) {
			t.Errorf("ABI %d, uid %d, caller %d: %q, %v; want %s", c.abi, c.uid, c.caller, tier, err, c.tier)
		}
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
		{[]string{"--parent", "01", "--", "/bin/true"}, exitRefused, "is not a decimal"},
		{[]string{"--parent", "1", "--nope", "1", "--", "/bin/true"}, exitUsage, "usage"},
		{[]string{"--parent", "1"}, exitUsage, "usage"},
		{[]string{"--parent", "1", "--"}, exitUsage, "usage"},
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
	if p.fsize != paneFsize || p.files != paneFiles || p.memory != paneMemory || p.threads != paneThreads {
		t.Errorf("defaults: %+v", p)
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
}

func newPaneScene(t *testing.T) paneScene {
	t.Helper()
	s := paneScene{scene: newScene(t), outside: t.TempDir(), rootFile: "/etc/passwd"}
	for _, port := range []*int{&s.port, &s.otherPort} {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		*port = l.Addr().(*net.TCPAddr).Port
	}
	if st, err := os.Stat(s.rootFile); err != nil || st.Sys().(*syscall.Stat_t).Uid != 0 || st.Mode().Perm()&0o004 == 0 {
		t.Skipf("no root-owned world-readable %s: %v", s.rootFile, err)
	}
	return s
}

func (s paneScene) rowArgs() []string {
	return []string{"pane-rows", "--victim", s.victim, "--secret", s.secret, "--root-file", s.rootFile, "--scratch", s.scratch,
		"--outside", s.outside, "--port", strconv.Itoa(s.port), "--other-port", strconv.Itoa(s.otherPort),
		"--kept-env", "AGENTRUN_PANE_KEPT", "--kept-fd", "3", "--proc"}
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
	argv := append([]string{self, "-test.run=^TestHelper$", "--", "panelayers", jailBinary(t), s.scratch, strconv.Itoa(s.port)}, s.rowArgs()...)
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

// paneLayersHelper is TestHelper's `panelayers JAIL SCRATCH PORT ROWS...`: on this one thread, the pane's layers but its
// gate, then the jail's pane-child running JAIL ROWS..., with the variable it keeps and descriptor 3.
func paneLayersHelper(args []string) int {
	runtime.LockOSThread()
	jail, scratch, rows := args[0], args[1], args[3:]
	port, _ := strconv.Atoi(args[2])
	abi, err := landlockABI()
	if err == nil {
		err = prctl(36, 1, 0, 0, 0)
	}
	if err == nil {
		_, err = noNewPrivs()
	}
	if err == nil {
		_, _, err = paneLandlock(abi, []string{jail, "/proc"}, []string{scratch}, []uint16{uint16(port)})
	}
	null, nerr := syscall.Open("/dev/null", syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
	if err == nil {
		err = nerr
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "panelayers: %v\n", err)
		return 3
	}
	pid, err := syscall.ForkExec(jail, append([]string{jail, "pane-child", "--", jail}, rows...), &syscall.ProcAttr{
		Env:   keptEnv([]string{"AGENTRUN_PANE_KEPT"}, os.Environ()),
		Files: []uintptr{0, 1, 2, uintptr(null)},
		Sys:   &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL},
	})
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
	if abi := abiHere(t); abi < 6 {
		t.Skipf("Landlock ABI %d: tier B needs 6 (TestPrivilegedPaneRowsUnderItsOwnUid covers tier A)", abi)
	}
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
}

// paneUID is the uid a privileged test gives a pane: neither root's nor the runner's.
const paneUID = 1001

// asPane is a command run as paneUID, its own group alone, from this (root) process: the pane's caller is root here,
// as the server is another uid in the image.
func asPane(program string, args ...string) *exec.Cmd {
	cmd := exec.Command(program, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: paneUID, Gid: paneUID, Groups: []uint32{paneUID}}}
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
	for _, port := range []*int{&s.port, &s.otherPort} {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		*port = l.Addr().(*net.TCPAddr).Port
	}
	return s, jail
}

// runnerUID is the server's uid in the image (privileged_test.go's runnerID, in the package above).
const runnerUID = 1000

// Tier A, as the image runs a pane: the jail as a uid of its own, started by another uid. Every row blocked (the
// runner's process and files, a root-owned file outside the read set, a write outside the write set, every port but
// its own, the metadata service and an outside :53, docker.sock, TIOCSTI, CLONE_PARENT), every need met, and the gate
// says tier A.
func TestPrivilegedPaneRowsUnderItsOwnUid(t *testing.T) {
	s, jail := privilegedPaneScene(t)
	cmd := asPane(jail, append([]string{"pane", "--parent", caller, "--read", "/proc", "--write", s.scratch, "--connect", strconv.Itoa(s.port),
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
	if !strings.Contains(stderr.String(), "pane: tier A") {
		t.Errorf("the gate's line: %q", stderr.String())
	}
	checkPaneReport(t, readPaneReport(t, out), nil)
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
