//go:build linux

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// TestHelper is this test binary run as a child: `-test.run=^TestHelper$ -- rows VICTIM SECRET SCRATCH` prints the
// escape rows as JSON, `-- threads` starts threads until the kernel refuses one. It does nothing in a plain test run.
func TestHelper(t *testing.T) {
	args := flag.Args()
	if len(args) == 0 {
		t.Skip("only as a child")
	}
	switch args[0] {
	case "rows":
		victim, _ := strconv.Atoi(args[1])
		out, _ := json.Marshal(escapeRows(target{victim: victim, secret: args[2], scratch: args[3]}))
		fmt.Printf("%s\n", out)
	case "victim":
		// Records each SIGWINCH it gets, a line in args[1]; says ready once its handler is in.
		got := make(chan os.Signal, 8)
		signal.Notify(got, syscall.SIGWINCH)
		fmt.Println("ready")
		for range got {
			if f, err := os.OpenFile(args[1], os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
				fmt.Fprintln(f, "SIGWINCH")
				f.Close()
			}
		}
	case "fds":
		// Each descriptor above 2 it holds, as a JSON array.
		fds := []int{}
		for fd := 3; fd < 1024; fd++ {
			if _, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0); e == 0 {
				fds = append(fds, fd)
			}
		}
		out, _ := json.Marshal(fds)
		fmt.Printf("%s\n", out)
	case "outer":
		// `-- outer JAIL SELF CALL [noproc]`: starts the jail running `fds` as a caller whose kernel answers ENOSYS for
		// CALL (close_range, landlock_create_ruleset, seccomp), holding descriptor 100 above an RLIMIT_NOFILE of 64,
		// soft and hard (Go's os package raises the soft one to the hard one at start); with noproc, under a Landlock
		// that hides /proc as well.
		runtime.LockOSThread()
		jail, self := args[1], args[2]
		null, err := syscall.Open("/dev/null", syscall.O_RDONLY, 0)
		if err == nil {
			err = syscall.Dup3(null, 100, 0)
		}
		var lim syscall.Rlimit
		if err == nil {
			err = syscall.Getrlimit(syscall.RLIMIT_NOFILE, &lim)
		}
		if err == nil {
			lim.Cur, lim.Max = 64, 64
			err = syscall.Setrlimit(syscall.RLIMIT_NOFILE, &lim)
		}
		if err == nil {
			err = prctl(38, 1, 0, 0, 0) // PR_SET_NO_NEW_PRIVS
		}
		if err == nil && len(args) > 4 && args[4] == "noproc" {
			_, err = landlock([]string{jail, self})
		}
		if err == nil {
			err = installFilter([]insn{{Code: bpfLdAbs, K: offNr}, {Code: bpfJeq, Jf: 1, K: uint32(sysno(args[3]))}, {Code: bpfRet, K: retENOSYS}, {Code: bpfRet, K: retAllow}})
		}
		if err == nil {
			err = syscall.Exec(jail, []string{jail, "exec", "--read", self, "--", self, "-test.run=^TestHelper$", "--", "fds"}, []string{})
		}
		fmt.Fprintf(os.Stderr, "outer: %v\n", err)
		os.Exit(3)
	case "sleep":
		// A program that never ends on its own (and, in init, tried to clear its parent-death signal); says ready.
		fmt.Println("ready")
		time.Sleep(time.Minute)
	case "sleep-exec":
		// Execs `sleep` from a thread other than its first: the kernel starts each thread with no parent-death signal,
		// and the exec makes that thread the process's only one.
		self, _ := os.Executable()
		go func() {
			runtime.LockOSThread()
			err := syscall.Exec(self, []string{self, "-test.run=^TestHelper$", "--", "sleep"}, []string{})
			fmt.Fprintf(os.Stderr, "sleep-exec: %v\n", err)
			fmt.Println("ready")
		}()
		time.Sleep(time.Minute)
	case "noexec":
		// Every way back to a second exec, or to a cleared parent-death signal, from inside the jail, by errno as JSON.
		// F is the descriptor the jail execs through: RLIMIT_NOFILE's limit, closed by that exec.
		self, _ := os.Executable()
		var lim syscall.Rlimit
		syscall.Getrlimit(syscall.RLIMIT_NOFILE, &lim)
		f := uintptr(lim.Max)
		path, _ := syscall.BytePtrFromString(self)
		empty, _ := syscall.BytePtrFromString("")
		argv, _ := syscall.SlicePtrFromStrings([]string{self, "-test.run=^TestHelper$", "--", "exec-ran"})
		envv := []*byte{nil}
		errs := map[string]string{}
		note := func(name string, e syscall.Errno) { errs[name] = e.Error() }
		_, _, e := syscall.RawSyscall(syscall.SYS_EXECVE, uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&argv[0])), uintptr(unsafe.Pointer(&envv[0])))
		note("execve", e)
		atFdcwd := -100
		_, _, e = syscall.RawSyscall6(sysno("execveat"), uintptr(atFdcwd), uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&argv[0])), uintptr(unsafe.Pointer(&envv[0])), 0, 0)
		note("execveat(AT_FDCWD)", e)
		_, _, e = syscall.RawSyscall6(sysno("execveat"), f, uintptr(unsafe.Pointer(empty)), uintptr(unsafe.Pointer(&argv[0])), uintptr(unsafe.Pointer(&envv[0])), 0x1000, 0) // AT_EMPTY_PATH
		note("execveat(F)", e)
		_, _, e = syscall.RawSyscall(syscall.SYS_DUP3, 0, f, 0)
		note("dup3(0, F)", e)
		_, _, e = syscall.RawSyscall(syscall.SYS_FCNTL, 0, syscall.F_DUPFD, f)
		note("fcntl(F_DUPFD, F)", e)
		_, _, e = syscall.RawSyscall6(syscall.SYS_PRCTL, 1, 0, 0, 0, 0, 0)
		note("prctl(PR_SET_PDEATHSIG, 0)", e)
		out, _ := json.Marshal(errs)
		fmt.Printf("%s\n", out)
	case "exec-ran":
		fmt.Println("EXEC RAN")
	case "orphan":
		// `-- orphan JAIL SELF MODE`: starts the jail running MODE (sleep or sleep-exec), says the jailed pid once it
		// runs, and exits without ending it: a caller that dies with its script still running.
		cmd := exec.Command(args[1], "exec", "--read", args[2], "--", args[2], "-test.run=^TestHelper$", "--", args[3])
		out, err := cmd.StdoutPipe()
		if err == nil {
			err = cmd.Start()
		}
		line := make([]byte, 6)
		if err == nil {
			_, err = io.ReadFull(out, line)
		}
		if err != nil || string(line) != "ready\n" {
			fmt.Fprintf(os.Stderr, "orphan: %v %q\n", err, line)
			os.Exit(3)
		}
		fmt.Println(cmd.Process.Pid)
	case "threads":
		// Each goroutine holds an OS thread of its own; the runtime throws when clone fails.
		var wg sync.WaitGroup
		for i := 1; i <= 512; i++ {
			wg.Add(1)
			go func() {
				runtime.LockOSThread()
				fmt.Printf("thread %d\n", i)
				time.Sleep(time.Hour)
			}()
			time.Sleep(2 * time.Millisecond)
		}
		fmt.Println("all 512 started")
	}
	os.Exit(0)
}

// The `sleep` helper, a program that escaped its engine, clears its parent-death signal where the jail set it: on its
// first thread, which init runs on.
var clearedDeathSignal error

func init() {
	if n := len(os.Args); n >= 2 && os.Args[n-2] == "--" && os.Args[n-1] == "sleep" {
		clearedDeathSignal = prctl(1, 0, 0, 0, 0) // PR_SET_PDEATHSIG, none
	}
}

var built struct {
	once sync.Once
	path string
	err  error
}

// jailBinary builds this command once, as the image does.
func jailBinary(t *testing.T) string {
	t.Helper()
	built.once.Do(func() {
		dir, err := os.MkdirTemp("", "agentrun-jail-")
		if err != nil {
			built.err = err
			return
		}
		built.path = filepath.Join(dir, "agentrun-jail")
		cmd := exec.Command("go", "build", "-o", built.path, ".")
		cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			built.err = fmt.Errorf("build: %v\n%s", err, out)
		}
	})
	if built.err != nil {
		t.Fatal(built.err)
	}
	return built.path
}

func TestMain(m *testing.M) {
	code := m.Run()
	if built.path != "" {
		os.RemoveAll(filepath.Dir(built.path))
	}
	os.Exit(code)
}

// scene is what the rows aim at: a same-uid sibling holding a marker in its environment that records each SIGWINCH it
// gets (in `signals`), a file only this uid reads, and a folder this uid writes.
type scene struct{ victim, secret, scratch, signals string }

func newScene(t *testing.T) scene {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	signals := filepath.Join(dir, "signals")
	victim := exec.Command(self, "-test.run=^TestHelper$", "--", "victim", signals)
	victim.Env = []string{"AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	out, err := victim.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := victim.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { victim.Process.Kill(); victim.Wait() })
	ready := make([]byte, 6)
	if _, err := io.ReadFull(out, ready); err != nil || string(ready) != "ready\n" {
		t.Fatalf("the victim: %q %v", ready, err)
	}
	secret := filepath.Join(dir, "secret")
	if err := os.WriteFile(secret, []byte("not-a-secret-marker"), 0o600); err != nil {
		t.Fatal(err)
	}
	scratch := filepath.Join(dir, "scratch")
	if err := os.Mkdir(scratch, 0o700); err != nil {
		t.Fatal(err)
	}
	return scene{strconv.Itoa(victim.Process.Pid), secret, scratch, signals}
}

// rowsOf runs the rows in a child, given an open descriptor 3 and an environment, as a run's process would have
// them; `jailed` puts the jail in front.
func rowsOf(t *testing.T, s scene, jailed bool) []row {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	argv := []string{self, "-test.run=^TestHelper$", "--", "rows", s.victim, s.secret, s.scratch}
	if jailed {
		argv = append([]string{jailBinary(t), "exec", "--read", self, "--"}, argv...)
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = []string{"AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	held, err := os.Open(s.secret)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	cmd.ExtraFiles = []*os.File{held}
	// Stdin is a socket, as Node gives a child it starts.
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	ours, theirs := os.NewFile(uintptr(pair[0]), "ours"), os.NewFile(uintptr(pair[1]), "theirs")
	defer ours.Close()
	defer theirs.Close()
	cmd.Stdin = theirs
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("rows (jailed %v): %v\n%s", jailed, err, stderr.String())
	}
	var rows []row
	if err := json.Unmarshal(bytes.TrimSpace(out), &rows); err != nil {
		t.Fatalf("rows (jailed %v): %v: %q", jailed, err, out)
	}
	return rows
}

// The host may block these without any jail (yama's ptrace scope, unprivileged BPF, perf and user namespaces off,
// io_uring off): there they are host-blocked, not evidence for the jail. Every other row is open without it.
var hostMayBlock = map[string]bool{
	"read the victim's memory":                    true,
	"ptrace the victim":                           true,
	"read the victim's memory (process_vm_readv)": true,
	"bpf":                               true,
	"perf_event_open":                   true,
	"userfaultfd":                       true,
	"mount":                             true,
	"a user namespace (unshare)":        true,
	"set up io_uring":                   true, // A file system with no user xattrs (tmpfs before Linux 6.6) refuses them to anyone.
	"set an xattr on the victim's file": true,
}

// TestEveryRowOpensWithoutTheJail is each row's own check: it finds the reach it names open on a process that is not
// jailed, so a blocked row under the jail is the jail's doing.
func TestEveryRowOpensWithoutTheJail(t *testing.T) {
	for _, r := range rowsOf(t, newScene(t), false) {
		switch {
		case !r.Blocked:
		case hostMayBlock[r.Row]:
			t.Logf("host-blocked without the jail: %s: %s", r.Row, r.Answer)
		default:
			t.Errorf("%s is blocked without the jail: %s", r.Row, r.Answer)
		}
	}
}

func TestTheJailBlocksEveryRow(t *testing.T) {
	s := newScene(t)
	bare := map[string]row{}
	for _, r := range rowsOf(t, s, false) {
		bare[r.Row] = r
	}
	// The bare run's SIGWINCH by descriptor owner reached the victim.
	if !waitFor(s.signals, 2*time.Second) {
		t.Errorf("the victim got no SIGWINCH from the bare run's descriptor owner")
	}
	os.Remove(s.signals)
	jailed := rowsOf(t, s, true)
	if waitFor(s.signals, 500*time.Millisecond) {
		t.Errorf("the victim got a SIGWINCH from the jailed run")
	}
	if len(jailed) != len(bare) {
		t.Fatalf("%d rows jailed, %d bare", len(jailed), len(bare))
	}
	for _, r := range jailed {
		if !r.Blocked {
			t.Errorf("OPEN in the jail: %s: %s", r.Row, r.Answer)
			continue
		}
		t.Logf("blocked: %s: %s (bare: %s)", r.Row, r.Answer, bare[r.Row].Answer)
	}
}

func TestProbeReportsEveryLayerAndEveryRowBlocked(t *testing.T) {
	s := newScene(t)
	cmd := exec.Command(jailBinary(t), "probe", "--victim", s.victim, "--secret", s.secret, "--scratch", s.scratch)
	cmd.Env = []string{"AGENTRUN_JAIL_TEST_KEY=not-a-secret-marker"}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	var r report
	if jerr := json.Unmarshal(bytes.TrimSpace(out), &r); jerr != nil {
		t.Fatalf("probe: %v (%v): %q %s", jerr, err, out, stderr.String())
	}
	if err != nil || !r.OK {
		t.Errorf("probe: %v, ok %v", err, r.OK)
	}
	names := []string{}
	for _, l := range r.Layers {
		names = append(names, l.Layer)
		if !l.OK {
			t.Errorf("layer %s: %s", l.Layer, l.Detail)
		}
	}
	if got := strings.Join(names, " "); got != "user parent capabilities threads session descriptors exec limits no_new_privs landlock seccomp" {
		t.Errorf("layers: %s", got)
	}
	for _, row := range r.Rows {
		if !row.Blocked {
			t.Errorf("OPEN in the probe: %s: %s", row.Row, row.Answer)
		}
	}
	if r.Arch != runtime.GOARCH {
		t.Errorf("arch %s on %s", r.Arch, runtime.GOARCH)
	}
	t.Logf("%s", out)
}

// A thread bomb is stopped by EAGAIN. RLIMIT_NPROC counts every task of the uid, so the child gets the headroom plus
// whatever the uid's other tasks free meanwhile (on a shared host with thousands of them: 39 to 80 threads under a
// headroom of 24), never the bomb's 512: a pids cgroup, where the pod has one, is the exact cap.
func TestTheJailCapsThreads(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(jailBinary(t), "exec", "--threads", "24", "--read", self, "--", self, "-test.run=^TestHelper$", "--", "threads")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() == 0 {
		t.Fatalf("the bomb was not stopped: %v\n%s", err, stdout.String())
	}
	if !strings.Contains(stderr.String(), "errno=11") {
		t.Errorf("not stopped by EAGAIN: %s", stderr.String())
	}
	started := strings.Count(stdout.String(), "thread ")
	if started >= 256 {
		t.Errorf("%d threads started under a headroom of 24", started)
	}
	t.Logf("%d threads started, then: %s", started, firstLine(stderr.String()))
}

// waitFor reports whether `path` exists within `d`.
func waitFor(path string, d time.Duration) bool {
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if _, err := os.Stat(path); err == nil {
			return true
		}
	}
	return false
}

func firstLine(s string) string { return strings.SplitN(strings.TrimSpace(s), "\n", 2)[0] }

// nodeReads are the paths Node needs to start: its binary, the loader and libraries ldd names, and OpenSSL's config.
func nodeReads(t *testing.T, node string) []string {
	t.Helper()
	reads := []string{node}
	out, err := exec.Command("ldd", node).Output()
	if err != nil {
		t.Skipf("ldd %s: %v", node, err)
	}
	for _, m := range regexp.MustCompile(`(/\S+)`).FindAllString(string(out), -1) {
		if real, err := filepath.EvalSymlinks(m); err == nil {
			reads = append(reads, m, real)
		}
	}
	for _, p := range []string{"/etc/ld.so.cache", "/etc/ssl/openssl.cnf", "/usr/lib/ssl/openssl.cnf"} {
		if _, err := os.Stat(p); err == nil {
			reads = append(reads, p)
		}
	}
	return reads
}

// Node starts, computes and instantiates WebAssembly under every layer and the default address-space limit: the
// engines the script host runs (QuickJS and Monty as WebAssembly) need nothing more.
func TestNodeRunsWebAssemblyInTheJail(t *testing.T) {
	found, err := exec.LookPath("node")
	if err != nil {
		t.Skip("no node on PATH")
	}
	node, err := filepath.EvalSymlinks(found)
	if err != nil {
		t.Fatal(err)
	}
	// Four WebAssembly memories of 16 MiB each, and a sum in JavaScript. V8 reserves a guard region of about 10 GiB for
	// each memory unless its trap handler is off; with it on, whether a second memory fits under RLIMIT_AS depends on
	// the limit and the V8 version (measured: Node 22 fails up to 16 GiB, Node 24 fails at 16 GiB and runs at 4), so
	// the script host runs Node with --disable-wasm-trap-handler, and so does this test.
	script := `const ms = []; for (let i = 0; i < 4; i++) { const m = new WebAssembly.Memory({ initial: 1, maximum: 1024 }); m.grow(255); ms.push(m); }
let s = 0n; for (let i = 0n; i < 200000n; i++) s += i;
process.stdout.write(JSON.stringify({ bytes: ms.reduce((n, m) => n + m.buffer.byteLength, 0), sum: String(s), env: Object.keys(process.env).length }));`
	if out, err := exec.Command(node, "--disable-wasm-trap-handler", "-e", "0").CombinedOutput(); err != nil {
		t.Skipf("node %s has no --disable-wasm-trap-handler: %s", node, out)
	}
	argv := []string{jailBinary(t), "exec"}
	for _, p := range nodeReads(t, node) {
		argv = append(argv, "--read", p)
	}
	argv = append(argv, "--", node, "--disable-wasm-trap-handler", "-e", script)
	cmd := exec.Command(argv[0], argv[1:]...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("node in the jail: %v\n%s", err, stderr.String())
	}
	if got, want := string(out), `{"bytes":67108864,"sum":"19999900000","env":0}`; got != want {
		t.Errorf("node in the jail: %s, want %s", got, want)
	}
}

// outerCaller starts the jail on the `fds` helper from a caller whose kernel answers ENOSYS for one call (TestHelper's
// outer), and gives its stdout, stderr and exit code.
func outerCaller(t *testing.T, mode ...string) (string, string, int) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, append([]string{"-test.run=^TestHelper$", "--", "outer", jailBinary(t), self}, mode...)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Run()
	code := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(stdout.String()), stderr.String(), code
}

// A kernel (or an outer filter: gVisor's, a container profile's) with no Landlock, or one that refuses the jail's
// seccomp filter, gets no script: no half-jail runs it with the file system or the system calls open.
func TestNoLandlockOrNoSeccompRunsNothing(t *testing.T) {
	for call, says := range map[string]string{
		"landlock_create_ruleset": "landlock: Landlock is not available here",
		"seccomp":                 "seccomp: function not implemented",
	} {
		out, stderr, code := outerCaller(t, call)
		if code != exitRefused || out != "" || !strings.Contains(stderr, says) || !strings.Contains(stderr, "nothing ran") {
			t.Errorf("ENOSYS for %s: exit %d, stdout %q, stderr %q; want %d, nothing run, %q", call, code, out, stderr, exitRefused, says)
		}
	}
}

// Where close_range has no CLOSE_RANGE_CLOEXEC (before Linux 5.11, or an outer filter that answers ENOSYS), every
// descriptor the caller holds is still closed at the exec: one above the caller's RLIMIT_NOFILE too, which a loop up
// to that limit never reaches. With no /proc to list them, the jail refuses and nothing runs.
func TestDescriptorsCloseWithoutCloseRange(t *testing.T) {
	outer := func(mode ...string) (string, string, int) { return outerCaller(t, mode...) }
	out, stderr, code := outer("close_range")
	var fds []int
	if code != 0 || json.Unmarshal([]byte(out), &fds) != nil {
		t.Fatalf("jailed fds: exit %d, %q\n%s", code, out, stderr)
	}
	for _, fd := range fds {
		if fd == 100 {
			t.Errorf("descriptor 100, above the caller's RLIMIT_NOFILE of 64, reached the jailed program: %v", fds)
		}
	}
	out, stderr, code = outer("close_range", "noproc")
	if code != exitRefused || out != "" || !strings.Contains(stderr, "/proc/self/fd") || !strings.Contains(stderr, "nothing ran") {
		t.Errorf("no close_range and no /proc: exit %d, stdout %q, stderr %q; want %d, nothing run, refused in words", code, out, stderr, exitRefused)
	}
}

// A script never outlives the process that started it: when that process goes, the jailed program goes too (the
// parent-death signal, SIGKILL), even one that never ends on its own.
func TestTheProgramDiesWithItsCaller(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// sleep clears the signal on its first thread (prctl); sleep-exec execs from another thread, which has none.
	for _, mode := range []string{"sleep", "sleep-exec"} {
		out, err := exec.Command(self, "-test.run=^TestHelper$", "--", "orphan", jailBinary(t), self, mode).Output()
		pid, perr := strconv.Atoi(strings.TrimSpace(string(out)))
		if err != nil || perr != nil {
			t.Fatalf("%s orphan: %v, %q", mode, err, out)
		}
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			// Gone, or dead and not yet reaped by whoever it was handed to.
			stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
			if err != nil {
				break
			}
			if at := bytes.LastIndexByte(stat, ')'); at >= 0 && at+2 < len(stat) && stat[at+2] == 'Z' {
				break
			}
			if time.Now().After(deadline) {
				syscall.Kill(pid, syscall.SIGKILL)
				t.Errorf("%s: jailed pid %d still ran 5 s after its caller exited: %s", mode, pid, stat)
				break
			}
		}
	}
}

// The program runs once: the jail's own exec is the only one the filter lets through, by a descriptor no program can
// take again, so it can't exec anything (another --read program, itself) and can't drop the parent-death signal.
func TestTheProgramCannotExecAgain(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(jailBinary(t), "exec", "--read", self, "--", self, "-test.run=^TestHelper$", "--", "noexec")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	var errs map[string]string
	if jerr := json.Unmarshal(bytes.TrimSpace(out), &errs); err != nil || jerr != nil {
		t.Fatalf("noexec: %v, %q, %s", err, out, stderr.String())
	}
	want := map[string]string{
		"execve":                     syscall.EPERM.Error(),
		"execveat(AT_FDCWD)":         syscall.EPERM.Error(),
		"execveat(F)":                syscall.EBADF.Error(),
		"dup3(0, F)":                 syscall.EBADF.Error(),
		"fcntl(F_DUPFD, F)":          syscall.EINVAL.Error(),
		"prctl(PR_SET_PDEATHSIG, 0)": syscall.EPERM.Error(),
	}
	for name, answer := range want {
		if errs[name] != answer {
			t.Errorf("%s in the jail: %q, want %q", name, errs[name], answer)
		}
	}
}

func TestExecRefusesWhatItCannotConfine(t *testing.T) {
	bin := jailBinary(t)
	for _, c := range []struct {
		args []string
		code int
		says string
	}{
		{[]string{"exec", "--", "true"}, exitRefused, `program "true" must be an absolute path`},
		{[]string{"exec", "--read", "lib", "--", "/bin/true"}, exitRefused, `--read "lib" must be an absolute path`},
		{[]string{"exec", "--threads", "-1", "--", "/bin/true"}, exitRefused, `--threads "-1" is not a decimal`},
		{[]string{"exec", "--threads", "0", "--", "/bin/true"}, exitRefused, "threads: --threads 0 would leave the uid's tasks uncapped; nothing ran"},
		{[]string{"exec", "--read", "/nonexistent-agentrun-jail", "--", "/bin/true"}, exitRefused, "landlock: /nonexistent-agentrun-jail: no such file or directory; nothing ran"},
		{[]string{"exec", "/bin/true"}, exitUsage, "usage: "},
		{[]string{"bogus"}, exitUsage, "usage: "},
	} {
		cmd := exec.Command(bin, c.args...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		err := cmd.Run()
		code := 0
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code = exit.ExitCode()
		}
		if code != c.code || !strings.Contains(stderr.String(), c.says) {
			t.Errorf("%v: exit %d, %q; want %d, %q", c.args, code, stderr.String(), c.code, c.says)
		}
	}
	// A program the jail cannot read is not run.
	cmd := exec.Command(bin, "exec", "--", "/bin/true")
	if err := cmd.Run(); err == nil {
		t.Error("/bin/true ran with no --read for it")
	}
}

// As root, which RLIMIT_NPROC does not hold and which owns the files the rest keeps out of reach, the jail runs
// nothing (CI's privileged step runs this as root).
func TestPrivilegedJailRefusesRoot(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	cmd := exec.Command(jailBinary(t), "exec", "--read", "/bin/true", "--", "/bin/true")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(stderr.String(), "user: refusing to run as uid 0; nothing ran") {
		t.Errorf("as root: %v, %q", err, stderr.String())
	}
}

func TestProbeRefusesAVictimThatIsNoOtherProcess(t *testing.T) {
	for _, victim := range []string{"0", "1"} {
		cmd := exec.Command(jailBinary(t), "probe", "--victim", victim)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != exitUsage || !strings.Contains(stderr.String(), "no process to aim at") {
			t.Errorf("victim %s: %v, %q", victim, err, stderr.String())
		}
	}
}

// The count the cap starts from is the kernel's: a soft RLIMIT_NPROC at it refuses one more process, and one above it
// admits one. Each side is retried, as the uid's other tasks come and go meanwhile.
func TestKernelTasksIsTheCountRlimitNprocHolds(t *testing.T) {
	var at, above int
	for i := 0; i < 5; i++ {
		n, err := kernelTasks()
		if err != nil {
			t.Fatal(err)
		}
		var was rlimit
		prlimit(nil, &was)
		if !forksUnder(n, was.max) {
			at++
		}
		if forksUnder(n+16, was.max) {
			above++
		}
		prlimit(&was, nil)
	}
	if at == 0 || above == 0 {
		t.Errorf("in 5 tries: refused at the count %d times, admitted above it %d times", at, above)
	}
}
