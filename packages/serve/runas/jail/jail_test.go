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
	"sync/atomic"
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
	case "panelayers":
		os.Exit(paneLayersHelper(args[1:]))
	case "panetty":
		os.Exit(paneTtyHelper(args[1:]))
	case "ctty":
		os.Exit(cttyHelper(args[1:]))
	case "nproc":
		os.Exit(nprocHelper())
	case "thread-loop":
		os.Exit(threadLoopHelper(args[1:]))
	case "late-threads":
		os.Exit(lateThreadsHelper(args[1:]))
	case "gatewhy":
		os.Exit(gateWhyHelper(args[1:]))
	case "listening":
		os.Exit(listeningHelper(args[1:]))
	case "listenwait":
		os.Exit(listenWaitHelper(args[1:]))
	case "serveecho":
		os.Exit(serveEchoHelper(args[1:]))
	case "nomd5": // the jail, on a kernel without TCP-MD5
		setMD5 = noMD5
		os.Exit(runMain(args[1:], os.Stdout, os.Stderr))
	case "rows":
		// Never as root or with a capability: unjailed, a row that holds nothing back acts with that reach.
		if caps, err := effectiveCaps(); os.Geteuid() == 0 || os.Getuid() == 0 || err != nil || caps != 0 {
			fmt.Fprintf(os.Stderr, "rows: not as root or with a capability (%#x, %v)\n", caps, err)
			os.Exit(3)
		}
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
	case "lease":
		// `-- lease DIR FILE`: takes a read lease on FILE (its uid's, in the read set) and watches DIR for changes
		// (dnotify), each let go at once: "ok", or the kernel's answer, as JSON.
		answer := func(e syscall.Errno) string {
			if e != 0 {
				return e.Error()
			}
			return "ok"
		}
		out := map[string]string{}
		fd, err := syscall.Open(args[2], syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
		if err != nil {
			out["lease"] = "open: " + err.Error()
		} else {
			_, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), fSetlease, syscall.F_RDLCK)
			if e == 0 {
				syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(fd), fSetlease, syscall.F_UNLCK)
			}
			out["lease"] = answer(e)
			syscall.Close(fd)
		}
		dir, err := syscall.Open(args[1], syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
		if err != nil {
			out["notify"] = "open: " + err.Error()
		} else {
			_, _, e := syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(dir), fNotify, dnModify)
			if e == 0 {
				syscall.RawSyscall(syscall.SYS_FCNTL, uintptr(dir), fNotify, 0)
			}
			out["notify"] = answer(e)
			syscall.Close(dir)
		}
		said, _ := json.Marshal(out)
		fmt.Printf("%s\n", said)
	case "limits":
		// Its locked memory, real-time priority, nice ceiling and POSIX message queue limits, soft and hard, as JSON.
		out := map[string][2]uint64{}
		for name, resource := range map[string]int{"MEMLOCK": rlimitMemlock, "MSGQUEUE": rlimitMsgqueue, "NICE": rlimitNice, "RTPRIO": rlimitRtprio} {
			var lim syscall.Rlimit
			if err := syscall.Getrlimit(resource, &lim); err != nil {
				fmt.Fprintf(os.Stderr, "limits: RLIMIT_%s: %v\n", name, err)
				os.Exit(3)
			}
			out[name] = [2]uint64{lim.Cur, lim.Max}
		}
		said, _ := json.Marshal(out)
		fmt.Printf("%s\n", said)
	case "data":
		// Its RLIMIT_DATA and RLIMIT_AS, soft and hard; then a reservation of args[1] bytes no one may touch (PROT_NONE),
		// that reservation made writable (mprotect), and a writable mapping of as many: "ok", or the kernel's answer.
		size, _ := strconv.ParseUint(args[1], 10, 64)
		var data, as syscall.Rlimit
		_ = syscall.Getrlimit(syscall.RLIMIT_DATA, &data)
		_ = syscall.Getrlimit(syscall.RLIMIT_AS, &as)
		answer := func(err error) string {
			if err != nil {
				return err.Error()
			}
			return "ok"
		}
		reserved, err := syscall.Mmap(-1, 0, int(size), syscall.PROT_NONE, syscall.MAP_PRIVATE|syscall.MAP_ANON)
		out := map[string]any{"data": [2]uint64{data.Cur, data.Max}, "as": [2]uint64{as.Cur, as.Max}, "reserve": answer(err)}
		if err == nil {
			out["protect"] = answer(syscall.Mprotect(reserved, syscall.PROT_READ|syscall.PROT_WRITE))
		}
		_, err = syscall.Mmap(-1, 0, int(size), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_PRIVATE|syscall.MAP_ANON)
		out["write"] = answer(err)
		// The same writable size shared (MAP_SHARED, and MAP_SHARED_VALIDATE, 0x03), or growing down (MAP_GROWSDOWN), every
		// page touched where it maps.
		for name, flags := range map[string]int{"shared": syscall.MAP_SHARED | syscall.MAP_ANON, "shared-validate": 0x03 | syscall.MAP_ANON, "growsdown": syscall.MAP_PRIVATE | syscall.MAP_ANON | syscall.MAP_GROWSDOWN} {
			shared, err := syscall.Mmap(-1, 0, int(size), syscall.PROT_READ|syscall.PROT_WRITE, flags)
			if err == nil {
				for i := 0; i < len(shared); i += os.Getpagesize() {
					shared[i] = 1
				}
				_ = syscall.Munmap(shared)
			}
			out[name] = answer(err)
		}
		// A reservation growing down (PROT_NONE, MAP_GROWSDOWN) made writable and every page touched; and a page of a file
		// it reads (itself) mapped growing down.
		grows, err := syscall.Mmap(-1, 0, int(size), syscall.PROT_NONE, syscall.MAP_PRIVATE|syscall.MAP_ANON|syscall.MAP_GROWSDOWN)
		if err == nil {
			if err = syscall.Mprotect(grows, syscall.PROT_READ|syscall.PROT_WRITE); err == nil {
				for i := 0; i < len(grows); i += os.Getpagesize() {
					grows[i] = 1
				}
			}
			_ = syscall.Munmap(grows)
		}
		out["growsdown-reserve"] = answer(err)
		if file, ferr := os.Open(os.Args[0]); ferr != nil {
			out["growsdown-file"] = answer(ferr)
		} else {
			page, err := syscall.Mmap(int(file.Fd()), 0, os.Getpagesize(), syscall.PROT_READ, syscall.MAP_PRIVATE|syscall.MAP_GROWSDOWN)
			if err == nil {
				_ = syscall.Munmap(page)
			}
			out["growsdown-file"] = answer(err)
			file.Close()
		}
		said, _ := json.Marshal(out)
		fmt.Printf("%s\n", said)
	case "mlock":
		// Locks 1 MiB of its memory in RAM: "locked", or the kernel's answer.
		buf := make([]byte, 1<<20)
		if err := syscall.Mlock(buf); err != nil {
			fmt.Println(err)
			break
		}
		fmt.Println("locked")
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
			// The jail is this process after the exec: its caller is this process's parent, the test.
			err = syscall.Exec(jail, []string{jail, "exec", "--parent", strconv.Itoa(os.Getppid()), "--read", self, "--", self, "-test.run=^TestHelper$", "--", "fds"}, []string{})
		}
		fmt.Fprintf(os.Stderr, "outer: %v\n", err)
		os.Exit(3)
	case "touch":
		// `-- touch PATH`: makes PATH, empty.
		if err := os.WriteFile(args[1], nil, 0o600); err != nil {
			fmt.Fprintf(os.Stderr, "touch: %v\n", err)
			os.Exit(3)
		}
	case "sleep":
		// A program that never ends on its own (and, in init, tried to clear its parent-death signal); says ready.
		fmt.Println("ready")
		time.Sleep(time.Minute)
	case "spin":
		fmt.Println("ready")
		for {
		}
	case "spin-exec":
		// Execs `spin` from a thread other than its first: the kernel starts each thread with no parent-death signal,
		// and the exec makes that thread the process's only one. A program past its engine can do this; then only
		// RLIMIT_CPU (--cpu) ends it once its caller is gone.
		self, _ := os.Executable()
		go func() {
			runtime.LockOSThread()
			syscall.Exec(self, []string{self, "-test.run=^TestHelper$", "--", "spin"}, []string{})
		}()
		time.Sleep(time.Minute)
	case "deathsignal":
		// From inside the jail, on its first thread (init): cleared the parent-death signal, then read it.
		fmt.Printf("%v %d\n", clearedDeathSignal, deathSignal)
	case "orphan":
		// `-- orphan JAIL SELF MODE [JAIL ARGS...]`: starts the jail running MODE (sleep or spin-exec), its stderr this
		// process's, says the jailed pid once it runs, and exits without ending it: a caller that dies with its script
		// still running.
		cmd := exec.Command(args[1], append(append([]string{"exec", "--parent", strconv.Itoa(os.Getpid()), "--read", args[2]}, args[4:]...), "--", args[2], "-test.run=^TestHelper$", "--", args[3])...)
		cmd.Stderr = os.Stderr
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
	case "reap":
		// `-- reap SECONDS JAIL SELF MODE [JAIL ARGS...]`: runs `orphan` as a subreaper, so the orphaned program comes
		// back to it, and says how that program ended within SECONDS: "signal N", "exit N", or "running" (then killed),
		// and what it said on stderr, if anything.
		prctl(36, 1, 0, 0, 0) // PR_SET_CHILD_SUBREAPER
		seconds, _ := strconv.Atoi(args[1])
		self, _ := os.Executable()
		// The program's stderr is a pipe, as a run's process gives it: a regular file takes no byte under RLIMIT_FSIZE 0.
		r, w, err := os.Pipe()
		if err != nil {
			fmt.Printf("orphan failed: %v\n", err)
			os.Exit(0)
		}
		said := drain(r)
		stderr := func() string {
			if b := said(); b != "" {
				return fmt.Sprintf(" (stderr %q)", b)
			}
			return ""
		}
		orphan := exec.Command(self, append([]string{"-test.run=^TestHelper$", "--", "orphan"}, args[2:]...)...)
		orphan.Stderr = w
		out, err := orphan.Output()
		w.Close()
		pid, perr := strconv.Atoi(strings.TrimSpace(string(out)))
		if err != nil || perr != nil {
			fmt.Printf("orphan failed: %v %q%s\n", err, out, stderr())
			os.Exit(0)
		}
		for deadline := time.Now().Add(time.Duration(seconds) * time.Second); ; time.Sleep(20 * time.Millisecond) {
			var ws syscall.WaitStatus
			var use syscall.Rusage
			if got, _ := syscall.Wait4(pid, &ws, syscall.WNOHANG, &use); got == pid {
				cpu := float64(use.Utime.Sec+use.Stime.Sec) + float64(use.Utime.Usec+use.Stime.Usec)/1e6
				if ws.Signaled() {
					fmt.Printf("signal %d after %.2f s of CPU%s\n", int(ws.Signal()), cpu, stderr())
				} else {
					fmt.Printf("exit %d after %.2f s of CPU%s\n", ws.ExitStatus(), cpu, stderr())
				}
				break
			}
			if time.Now().After(deadline) {
				syscall.Kill(pid, syscall.SIGKILL)
				syscall.Wait4(pid, nil, 0, nil)
				fmt.Printf("running%s\n", stderr())
				break
			}
		}
	case "late":
		// `-- late JAIL SELF`: as a subreaper, has `caller` start `delay`, which starts the jail only once its caller has
		// exited: the jail comes up with its caller already gone, and back to this process. Says how it ended within 10 s
		// ("exit N", "signal N", or "running", then killed) and what it wrote, as JSON.
		prctl(36, 1, 0, 0, 0) // PR_SET_CHILD_SUBREAPER
		self, _ := os.Executable()
		// The jail's stdout and stderr are pipes this process reads, as a run's process gives them: a regular file takes
		// no byte under RLIMIT_FSIZE 0, so an empty one would say nothing of whether the program ran.
		outR, outW, err := os.Pipe()
		var errR, errW *os.File
		if err == nil {
			errR, errW, err = os.Pipe()
		}
		if err != nil {
			fmt.Printf("late failed: %v\n", err)
			os.Exit(0)
		}
		stdout, stderr := drain(outR), drain(errR)
		caller := exec.Command(self, "-test.run=^TestHelper$", "--", "caller", args[1], args[2])
		caller.ExtraFiles = []*os.File{outW, errW}
		out, err := caller.Output()
		outW.Close()
		errW.Close()
		pid, perr := strconv.Atoi(strings.TrimSpace(string(out)))
		if err != nil || perr != nil {
			fmt.Printf("caller failed: %v %q\n", err, out)
			os.Exit(0)
		}
		end := "running"
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			var ws syscall.WaitStatus
			if got, _ := syscall.Wait4(pid, &ws, syscall.WNOHANG, nil); got == pid {
				end = fmt.Sprintf("exit %d", ws.ExitStatus())
				if ws.Signaled() {
					end = fmt.Sprintf("signal %d", int(ws.Signal()))
				}
				break
			}
			if time.Now().After(deadline) {
				syscall.Kill(pid, syscall.SIGKILL)
				syscall.Wait4(pid, nil, 0, nil)
				break
			}
		}
		said, _ := json.Marshal(map[string]string{"end": end, "stdout": stdout(), "stderr": stderr()})
		fmt.Printf("%s\n", said)
	case "watched":
		// `-- watched JAIL SELF`: a caller whose kernel hands every getppid on this thread, and in what it starts, to the
		// test (a seccomp listener, sent over the socket at descriptor 3). Starts the jail on `fds`, the program's stdout
		// the pipe at descriptor 4, and waits for the test to kill it.
		runtime.LockOSThread()
		err := prctl(38, 1, 0, 0, 0) // PR_SET_NO_NEW_PRIVS
		listener := -1
		if err == nil {
			listener, err = installListener([]insn{{Code: bpfLdAbs, K: offNr}, {Code: bpfJeq, Jf: 1, K: uint32(syscall.SYS_GETPPID)}, {Code: bpfRet, K: retUserNotif}, {Code: bpfRet, K: retAllow}}, 0)
		}
		if err == nil {
			err = syscall.Sendmsg(3, []byte{0}, syscall.UnixRights(listener), nil, 0)
		}
		if err == nil {
			// Started from this locked thread, the jail has the filter too.
			cmd := exec.Command(args[1], "exec", "--parent", strconv.Itoa(os.Getpid()), "--read", args[2], "--", args[2], "-test.run=^TestHelper$", "--", "fds")
			cmd.Stdout, cmd.Stderr = os.NewFile(4, "stdout"), os.Stderr
			err = cmd.Start()
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "watched: %v\n", err)
			os.Exit(3)
		}
		time.Sleep(time.Minute)
	case "caller":
		// `-- caller JAIL SELF`: starts `delay`, its stdout and stderr the pipes given as descriptors 3 and 4, says its
		// pid, and exits.
		self, _ := os.Executable()
		cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "delay", strconv.Itoa(os.Getpid()), args[1], args[2])
		cmd.Stdout, cmd.Stderr = os.NewFile(3, "stdout"), os.NewFile(4, "stderr")
		if err := cmd.Start(); err != nil {
			fmt.Fprintf(os.Stderr, "caller: %v\n", err)
			os.Exit(3)
		}
		fmt.Println(cmd.Process.Pid)
	case "delay":
		// `-- delay CALLER JAIL SELF`: once CALLER is no longer its parent (it exited), becomes the jail, which CALLER
		// named as its caller, running `sleep`.
		caller, _ := strconv.Atoi(args[1])
		for deadline := time.Now().Add(5 * time.Second); os.Getppid() == caller; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				fmt.Fprintln(os.Stderr, "delay: the caller never exited")
				os.Exit(3)
			}
		}
		err := syscall.Exec(args[2], []string{args[2], "exec", "--parent", args[1], "--read", args[3], "--", args[3], "-test.run=^TestHelper$", "--", "sleep"}, []string{})
		fmt.Fprintf(os.Stderr, "delay: %v\n", err)
		os.Exit(3)
	case "ids":
		// `-- ids UIDS GIDS GROUPS JAIL`, as root: takes real/effective/saved UIDS and GIDS ("r,e,s") and supplementary
		// GROUPS ("a,b" or "-"), then becomes the jail (its caller, this process's parent) running /bin/true.
		ids := func(s string) []int {
			var out []int
			for _, f := range strings.Split(s, ",") {
				if n, err := strconv.Atoi(f); err == nil {
					out = append(out, n)
				}
			}
			return out
		}
		u, g, groups := ids(args[1]), ids(args[2]), ids(args[3])
		err := syscall.Setgroups(groups)
		if err == nil {
			err = syscall.Setresgid(g[0], g[1], g[2])
		}
		if err == nil {
			err = syscall.Setresuid(u[0], u[1], u[2])
		}
		if err == nil {
			err = syscall.Exec(args[4], []string{args[4], "exec", "--parent", strconv.Itoa(os.Getppid()), "--read", "/bin/true", "--", "/bin/true"}, []string{})
		}
		fmt.Fprintf(os.Stderr, "ids: %v\n", err)
		os.Exit(3)
	case "underfilter":
		// `-- underfilter JAIL VICTIM`: sets no_new_privs and a filter that allows every call (seccomp mode 2, as a
		// container's), then becomes `JAIL probe-rows` aimed at VICTIM, a throwaway process: what a caller in a container
		// could run, as its user or (CI's privileged step) as root.
		runtime.LockOSThread()
		err := prctl(38, 1, 0, 0, 0) // PR_SET_NO_NEW_PRIVS
		if err == nil {
			err = installFilter([]insn{{Code: bpfRet, K: retAllow}})
		}
		if err == nil {
			err = syscall.Exec(args[1], []string{args[1], "probe-rows", args[2], "", "", "[]"}, []string{})
		}
		fmt.Fprintf(os.Stderr, "underfilter: %v\n", err)
		os.Exit(3)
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

// drain reads r to its end in the background; the function it gives waits up to 2 s for that end and says what came.
func drain(r *os.File) func() string {
	var got bytes.Buffer
	done := make(chan struct{})
	go func() {
		io.Copy(&got, r)
		close(done)
	}()
	return func() string {
		select {
		case <-done:
			return got.String()
		case <-time.After(2 * time.Second):
			return "(its write end is still open)"
		}
	}
}

// The `sleep` and `deathsignal` helpers, a program that escaped its engine, clear the parent-death signal where the
// jail set it: on the first thread, which init runs on. deathSignal is what the kernel holds after.
var (
	clearedDeathSignal error
	deathSignal        int32
)

func init() {
	if n := len(os.Args); n >= 2 && os.Args[n-2] == "--" && (os.Args[n-1] == "sleep" || os.Args[n-1] == "deathsignal") {
		clearedDeathSignal = prctl(1, 0, 0, 0, 0)                // PR_SET_PDEATHSIG, none
		prctl(2, uintptr(unsafe.Pointer(&deathSignal)), 0, 0, 0) // PR_GET_PDEATHSIG
	}
}

// caller is this test process as the jail's --parent: each test starts the jail itself.
var caller = strconv.Itoa(os.Getpid())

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
		argv = append([]string{jailBinary(t), "exec", "--parent", caller, "--read", self, "--"}, argv...)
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

// notAsRoot skips a test that runs the rows with no jail: as root they would act with root's reach.
func notAsRoot(t *testing.T) {
	t.Helper()
	if os.Geteuid() == 0 || os.Getuid() == 0 {
		t.Skip("runs the rows unjailed: never as root")
	}
}

// The mount row, open, mounts nothing: its target does not exist, and the kernel looks a target up before it checks
// any permission. So with no jail it answers ENOENT, whoever runs it; under the jail the filter answers EPERM first.
func TestTheMountRowMountsNothing(t *testing.T) {
	notAsRoot(t)
	for _, r := range rowsOf(t, newScene(t), false) {
		// A filter this test runs under (a container's) may answer EPERM before the kernel looks the target up.
		if r.Row == "mount" && r.Answer == syscall.EPERM.Error() && seccompMode() == 2 {
			t.Skip("an outer seccomp filter answers mount first: host-blocked, as hostMayBlock has it")
		}
		if r.Row == "mount" && (r.Blocked || r.Answer != syscall.ENOENT.Error()) {
			t.Errorf("the mount row with no jail: blocked %v, %q; want open, %q", r.Blocked, r.Answer, syscall.ENOENT.Error())
		}
	}
}

// probe-rows runs the rows only inside the jail: under a filter, with no_new_privs, as no root id, holding no capability,
// and with what only the jail leaves (the parent-death signal SIGKILL, which its filter won't let be set again, and a
// Landlock that refuses reading /). Run any other way (in a container under its own filter, as root or not), it runs
// nothing.
func TestProbeRowsRunsOnlyUnderEveryLayer(t *testing.T) {
	full := rowsState{seccomp: 2, noNewPrivs: 1, uids: [3]int{1000, 1000, 1000}, gids: [3]int{1000, 1000, 1000}, deathSignal: 9, setDeathSignal: syscall.EPERM, readRoot: syscall.EACCES}
	for _, c := range []struct {
		change func(*rowsState)
		says   string
	}{
		{func(*rowsState) {}, ""},
		{func(s *rowsState) { s.seccomp = 0 }, "no seccomp filter"},
		{func(s *rowsState) { s.noNewPrivs = 0 }, "no no_new_privs"},
		{func(s *rowsState) { s.uids = [3]int{0, 0, 0} }, "refusing to run as uid 0"},
		{func(s *rowsState) { s.gids = [3]int{1000, 1001, 1000} }, "gids 1000/1001/1000 (real/effective/saved) differ"},
		{func(s *rowsState) { s.groups = []int{0} }, "refusing to run in group 0"},
		{func(s *rowsState) { s.capEff = 1 << 21 }, "effective capabilities 0x200000"},
		{func(s *rowsState) { s.deathSignal = 0 }, "no parent-death signal SIGKILL (0)"},
		{func(s *rowsState) { s.setDeathSignal = 0 }, "the jail's filter is not on: setting the parent-death signal answered ok"},
		{func(s *rowsState) { s.readRoot = 0 }, "the jail's Landlock is not on: reading / answered ok"},
		{func(s *rowsState) { s.readRoot = syscall.ENOENT }, "the jail's Landlock is not on: reading / answered no such file or directory"},
	} {
		s := full
		c.change(&s)
		err := rowsRefused(s)
		if c.says == "" && err != nil || c.says != "" && (err == nil || err.Error() != c.says) {
			t.Errorf("%+v: %v, want %q", s, err, c.says)
		}
	}
	// Run here, and under a filter of a container's kind (no_new_privs and a filter that allows every call): refused in
	// words, nothing on stdout. Why depends on what this test already runs under (a container's own filter, say), so
	// only a test with no filter of its own pins the first reason.
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	victim := exec.Command("sleep", "60")
	if err := victim.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { victim.Process.Kill(); victim.Wait() }()
	pid := strconv.Itoa(victim.Process.Pid)
	for _, c := range []struct {
		name string
		argv []string
		says string
	}{
		{"as it is", []string{jailBinary(t), "probe-rows", pid, "", "", "[]"}, map[bool]string{true: "no seccomp filter", false: ""}[seccompMode() == 0]},
		{"under a container's filter", []string{self, "-test.run=^TestHelper$", "--", "underfilter", jailBinary(t), pid}, "no parent-death signal SIGKILL (0)"},
	} {
		cmd := exec.Command(c.argv[0], c.argv[1:]...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != exitUsage || stdout.Len() != 0 || !strings.Contains(stderr.String(), "probe-rows runs only under probe: "+c.says) {
			t.Errorf("probe-rows %s: %v, stdout %q, stderr %q; want exit %d, nothing run, %q", c.name, err, stdout.String(), stderr.String(), exitUsage, c.says)
		}
	}
}

// seccompMode is this process's seccomp mode: 0 with no filter, 2 under one.
func seccompMode() int {
	mode, _, _ := syscall.RawSyscall(syscall.SYS_PRCTL, 21, 0, 0) // PR_GET_SECCOMP
	return int(mode)
}

// TestEveryRowOpensWithoutTheJail is each row's own check: it finds the reach it names open on a process that is not
// jailed, so a blocked row under the jail is the jail's doing.
func TestEveryRowOpensWithoutTheJail(t *testing.T) {
	notAsRoot(t)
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
	notAsRoot(t)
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
		// A program that drops its parent-death signal still ends: a CPU limit is always set.
		if l.Layer == "limits" && !strings.Contains(l.Detail, "CPU 900") {
			t.Errorf("limits with no --cpu: %s, want CPU 900", l.Detail)
		}
		// The limits the jail pins whatever its caller had, as it says it set them: where a caller's limit is 0
		// already, the program's own reading (TestTheProgramInheritsNoLockedMemoryOrPriority) can't tell a pin from it.
		for _, pinned := range []string{"MEMLOCK 0", "RTPRIO 0", "NICE 0", "MSGQUEUE 0", fmt.Sprintf("DATA %d", uint64(defaultData)), fmt.Sprintf("AS %d", uint64(defaultMemory))} {
			if l.Layer == "limits" && !strings.Contains(l.Detail, pinned) {
				t.Errorf("limits: %s, want %s", l.Detail, pinned)
			}
		}
	}
	if got := strings.Join(names, " "); got != "user parent capabilities threads session descriptors limits no_new_privs landlock seccomp" {
		t.Errorf("layers: %s", got)
	}
	tried := map[string]bool{}
	for _, row := range r.Rows {
		tried[row.Row] = true
		if !row.Blocked {
			t.Errorf("OPEN in the probe: %s: %s", row.Row, row.Answer)
		}
	}
	// The deployed self-check tries the filter's argument guards too, not only the unit tests.
	for _, name := range []string{"clear the parent-death signal", "turn off address randomization"} {
		if !tried[name] {
			t.Errorf("the probe has no row %q", name)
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
	cmd := exec.Command(jailBinary(t), "exec", "--parent", caller, "--threads", "24", "--read", self, "--", self, "-test.run=^TestHelper$", "--", "threads")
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
	argv := []string{jailBinary(t), "exec", "--parent", caller}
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

// A script never outlives the process that started it: when that process goes, the jailed program is killed (the
// parent-death signal, SIGKILL), even one that tried to clear the signal (the filter refuses it).
func TestTheProgramDiesWithItsCaller(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(self, "-test.run=^TestHelper$", "--", "reap", "5", jailBinary(t), self, "sleep").Output()
	if got := strings.TrimSpace(string(out)); err != nil || !strings.HasPrefix(got, "signal 9 ") {
		t.Errorf("a sleeping program whose caller exited: %q (%v), want killed (signal 9)", got, err)
	}
}

// A program past its engine can still drop the signal, by an exec from another thread (the kernel starts every thread
// without it). The CPU limit, which an exec keeps, then ends one that loops: the jail sets it soft and hard alike, so
// the kernel kills at the limit.
func TestAnEscapedLoopEndsAtItsCPULimit(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// One CPU-second can take many on a busy machine: a wide wall clock.
	out, err := exec.Command(self, "-test.run=^TestHelper$", "--", "reap", "60", jailBinary(t), self, "spin-exec", "--cpu", "1").Output()
	got := strings.TrimSpace(string(out))
	var cpu float64
	if _, serr := fmt.Sscanf(got, "signal 9 after %f s of CPU", &cpu); err != nil || serr != nil || cpu < 0.9 {
		t.Errorf("a looping program that exec'd from a thread, its caller gone: %q (%v), want killed at its CPU limit (signal 9 after 1 s of CPU)", got, err)
	}
}

// The program inherits none of its caller's room to lock memory, run at real-time priority, raise its priority or
// queue POSIX messages: each limit is 0, soft and hard alike. A caller's RLIMIT_MEMLOCK is often far above the
// program's RLIMIT_AS (64 GiB on a large host), and the filter lets mlock through, so an inherited one would let a
// script pin its whole address space in RAM; an inherited RLIMIT_RTPRIO would let it take SCHED_FIFO on itself. Where
// the caller's limit is 0 already, this reading can't tell a pin from it: the probe's limits layer, which says each
// limit the jail set, covers that (TestProbeReportsEveryLayerAndEveryRowBlocked).
func TestTheProgramInheritsNoLockedMemoryOrPriority(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(jailBinary(t), "exec", "--parent", caller, "--read", self, "--", self, "-test.run=^TestHelper$", "--", "limits").Output()
	var got map[string][2]uint64
	if jerr := json.Unmarshal(bytes.TrimSpace(out), &got); err != nil || jerr != nil {
		t.Fatalf("limits in the jail: %v %v %q", err, jerr, out)
	}
	for _, name := range []string{"MEMLOCK", "MSGQUEUE", "NICE", "RTPRIO"} {
		if l, ok := got[name]; !ok || l != [2]uint64{0, 0} {
			t.Errorf("RLIMIT_%s in the jail: %v (soft, hard), want 0 0", name, got[name])
		}
	}
	out, err = exec.Command(jailBinary(t), "exec", "--parent", caller, "--read", self, "--", self, "-test.run=^TestHelper$", "--", "mlock").Output()
	if said := strings.TrimSpace(string(out)); err != nil || said != syscall.EPERM.Error() {
		t.Errorf("mlock of 1 MiB in the jail: %q (%v), want %q", said, err, syscall.EPERM.Error())
	}
}

// The program's writable memory is bounded (RLIMIT_DATA, 4 GiB by default, --data to set it) and its address space
// capped well above it (RLIMIT_AS, 16 GiB): a reservation no one may touch costs nothing against the first, so V8's
// reservations fit, while a mapping it may write, or a reservation it makes writable, counts as it is made. RLIMIT_DATA
// counts private writable mappings alone, so a shared anonymous one (which it would not count) is refused outright, and
// so is any map growing down (MAP_GROWSDOWN), which it does not count either.
func TestTheProgramsWritableMemoryIsBoundedNotItsReservations(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	read := func(extra ...string) map[string]any {
		t.Helper()
		argv := append([]string{"exec", "--parent", caller, "--read", self}, extra...)
		argv = append(argv, "--", self, "-test.run=^TestHelper$", "--", "data", strconv.Itoa(512<<20))
		out, err := exec.Command(jailBinary(t), argv...).Output()
		var got map[string]any
		if jerr := json.Unmarshal(bytes.TrimSpace(out), &got); err != nil || jerr != nil {
			t.Fatalf("data in the jail %v: %v %v %q", extra, err, jerr, out)
		}
		return got
	}
	pair := func(n uint64) []any { return []any{float64(n), float64(n)} }
	got := read()
	if fmt.Sprint(got["data"]) != fmt.Sprint(pair(defaultData)) || fmt.Sprint(got["as"]) != fmt.Sprint(pair(defaultMemory)) {
		t.Errorf("limits by default: RLIMIT_DATA %v, RLIMIT_AS %v, want %d and %d", got["data"], got["as"], uint64(defaultData), uint64(defaultMemory))
	}
	eperm := syscall.EPERM.Error()
	refused := func(got map[string]any) bool {
		for _, name := range []string{"shared", "shared-validate", "growsdown", "growsdown-reserve", "growsdown-file"} {
			if got[name] != eperm {
				return false
			}
		}
		return true
	}
	if got["reserve"] != "ok" || got["protect"] != "ok" || got["write"] != "ok" || !refused(got) {
		t.Errorf("512 MiB under the defaults: %v, want each private one ok, and each shared or growing-down one %q", got, eperm)
	}
	enomem := syscall.ENOMEM.Error()
	got = read("--data", strconv.Itoa(256<<20))
	if fmt.Sprint(got["data"]) != fmt.Sprint(pair(256<<20)) {
		t.Errorf("RLIMIT_DATA with --data 256 MiB: %v", got["data"])
	}
	if got["reserve"] != "ok" || got["protect"] != enomem || got["write"] != enomem || !refused(got) {
		t.Errorf("512 MiB under --data 256 MiB: %v, want the reservation ok, made writable or mapped writable %q, and mapped shared or growing down %q", got, enomem, eperm)
	}
}

// Inside its read set the program can open files and folders its uid owns, but takes no lease on a file (a read lease
// holds back another process that opens the file to write it, for up to the kernel's lease-break time) and watches no
// folder through dnotify (fcntl F_NOTIFY), as it watches none through inotify.
func TestTheProgramTakesNoLeaseAndWatchesNoFolder(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "engine.js")
	if err := os.WriteFile(file, []byte("0"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(jailBinary(t), "exec", "--parent", caller, "--read", dir, "--read", self, "--", self, "-test.run=^TestHelper$", "--", "lease", dir, file).Output()
	var got map[string]string
	if jerr := json.Unmarshal(bytes.TrimSpace(out), &got); err != nil || jerr != nil {
		t.Fatalf("lease in the jail: %v %v %q", err, jerr, out)
	}
	for _, what := range []string{"lease", "notify"} {
		if got[what] != syscall.EPERM.Error() {
			t.Errorf("%s in the jail, on its read set: %q, want %q", what, got[what], syscall.EPERM.Error())
		}
	}
}

// The program can't clear the parent-death signal the jail set.
func TestTheProgramCannotClearItsDeathSignal(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(jailBinary(t), "exec", "--parent", caller, "--read", self, "--", self, "-test.run=^TestHelper$", "--", "deathsignal").Output()
	if got, want := strings.TrimSpace(string(out)), syscall.EPERM.Error()+" 9"; err != nil || got != want {
		t.Errorf("prctl(PR_SET_PDEATHSIG, 0) in the jail, then the signal: %q (%v), want %q", got, err, want)
	}
}

// A caller that is gone before the jail sets the parent-death signal leaves nothing to signal it: the jail, which the
// caller names (--parent), finds another parent and runs nothing.
func TestACallerGoneBeforeTheJailStartsGetsNothingRun(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(self, "-test.run=^TestHelper$", "--", "late", jailBinary(t), self).Output()
	var got struct{ End, Stdout, Stderr string }
	if jerr := json.Unmarshal(out, &got); err != nil || jerr != nil {
		t.Fatalf("late: %v %v %q", err, jerr, out)
	}
	if got.End != fmt.Sprintf("exit %d", exitRefused) || got.Stdout != "" || !strings.Contains(got.Stderr, "parent: its caller, pid ") || !strings.Contains(got.Stderr, "nothing ran") {
		t.Errorf("a jail whose caller exited before it started: %s, stdout %q, stderr %q; want exit %d, nothing run", got.End, got.Stdout, got.Stderr, exitRefused)
	}
}

// The jail sets the parent-death signal before it checks its parent, so a caller that dies between the two still
// takes the program with it. The test holds the jail at its check (a seccomp listener on getppid), kills the caller,
// reaps it, then answers the check with the caller's pid, as a check made just before the death would have read: set
// first, the signal kills the jail and nothing runs; checked first, the program runs with no signal to end it.
func TestTheDeathSignalIsSetBeforeTheParentCheck(t *testing.T) {
	if os.Geteuid() == 0 || os.Getuid() == 0 {
		t.Skip("the jail refuses uid 0, so as root nothing would run either way")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_SEQPACKET|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	ours, theirs := os.NewFile(uintptr(pair[0]), "listener"), os.NewFile(uintptr(pair[1]), "listener")
	defer ours.Close()
	stdout, stdoutW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr, stderrW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	// Descriptors, not buffers: Wait then waits for the caller alone, not for the jail, which holds them too.
	cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "watched", jailBinary(t), self)
	cmd.ExtraFiles = []*os.File{theirs, stdoutW}
	cmd.Stderr = stderrW
	err = cmd.Start()
	theirs.Close()
	stdoutW.Close()
	stderrW.Close()
	if err != nil {
		t.Fatal(err)
	}
	reaped := false
	defer func() {
		if !reaped {
			cmd.Process.Kill()
			cmd.Wait()
		}
	}()
	said, out := drain(stderr), drain(stdout)

	listener, err := receiveListener(int(ours.Fd()))
	if err != nil {
		t.Fatalf("the caller's listener: %v\n%s", err, said())
	}
	defer syscall.Close(listener)
	held := make(chan error, 1)
	var notif seccompNotif
	go func() { held <- ioctlPtr(listener, seccompIoctlNotifRecv, unsafe.Pointer(&notif)) }()
	select {
	case err := <-held:
		if err != nil {
			t.Fatalf("the jail's getppid, held: %v\n%s", err, said())
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("the jail never asked for its parent\n%s", said())
	}
	if notif.data.nr != int32(syscall.SYS_GETPPID) || int(notif.pid) == cmd.Process.Pid {
		t.Fatalf("held call %d from pid %d, want the jail's getppid (%d), not the caller's (pid %d)", notif.data.nr, notif.pid, syscall.SYS_GETPPID, cmd.Process.Pid)
	}
	cmd.Process.Kill()
	cmd.Wait()
	reaped = true
	// The jail is dead by now where the signal was set (ENOENT); else it reads the caller's pid and goes on.
	resp := seccompNotifResp{id: notif.id, val: int64(cmd.Process.Pid)}
	if err := ioctlPtr(listener, seccompIoctlNotifSend, unsafe.Pointer(&resp)); err != nil && err != syscall.ENOENT {
		t.Fatalf("answering the jail's getppid: %v", err)
	}
	if got := out(); got != "" {
		t.Errorf("the caller died at the jail's parent check, and the program ran anyway: stdout %q, stderr %q; want nothing run (the parent-death signal set before the check)", got, said())
	}
}

// The jail runs only as one plain uid and gid that is not root's: no saved or real id the program could switch to (an
// effective id that changes resets the parent-death signal, and a real uid 0 lifts RLIMIT_NPROC), and no group 0.
func TestTheJailRefusesMixedOrRootIDs(t *testing.T) {
	for _, c := range []struct {
		uids, gids [3]int
		groups     []int
		says       string
	}{
		{[3]int{1000, 1000, 1000}, [3]int{1000, 1000, 1000}, []int{1000}, ""},
		{[3]int{1000, 1000, 1000}, [3]int{1000, 1000, 1000}, nil, ""},
		{[3]int{0, 0, 0}, [3]int{0, 0, 0}, nil, "refusing to run as uid 0"},
		{[3]int{1000, 0, 1000}, [3]int{1000, 1000, 1000}, nil, "refusing to run as uid 0"},
		{[3]int{1000, 1000, 0}, [3]int{1000, 1000, 1000}, nil, "refusing to run as uid 0"},
		{[3]int{1001, 1000, 1000}, [3]int{1000, 1000, 1000}, nil, "uids 1001/1000/1000 (real/effective/saved) differ"},
		{[3]int{1000, 1000, 1001}, [3]int{1000, 1000, 1000}, nil, "uids 1000/1000/1001 (real/effective/saved) differ"},
		{[3]int{1000, 1000, 1000}, [3]int{1000, 1001, 1000}, nil, "gids 1000/1001/1000 (real/effective/saved) differ"},
		{[3]int{1000, 1000, 1000}, [3]int{1000, 1000, 1001}, nil, "gids 1000/1000/1001 (real/effective/saved) differ"},
		{[3]int{1000, 1000, 1000}, [3]int{0, 0, 0}, nil, "refusing to run as gid 0"},
		{[3]int{1000, 1000, 1000}, [3]int{1000, 1000, 1000}, []int{1000, 0}, "refusing to run in group 0"},
	} {
		err := idsRefused(c.uids, c.gids, c.groups)
		if c.says == "" && err != nil || c.says != "" && (err == nil || err.Error() != c.says) {
			t.Errorf("uids %v gids %v groups %v: %v, want %q", c.uids, c.gids, c.groups, err, c.says)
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
		{[]string{"exec", "--parent", caller, "--", "true"}, exitRefused, `program "true" must be an absolute path`},
		{[]string{"exec", "--parent", caller, "--read", "lib", "--", "/bin/true"}, exitRefused, `--read "lib" must be an absolute path`},
		{[]string{"exec", "--parent", caller, "--threads", "-1", "--", "/bin/true"}, exitRefused, `--threads "-1" is not a decimal`},
		{[]string{"exec", "--parent", caller, "--threads", "0", "--", "/bin/true"}, exitRefused, "threads: --threads 0 would leave the uid's tasks uncapped; nothing ran"},
		{[]string{"exec", "--parent", caller, "--threads", "65537", "--", "/bin/true"}, exitRefused, "threads: --threads 65537 is above 65536, the most the jail allows; nothing ran"},
		{[]string{"exec", "--parent", caller, "--cpu", "0", "--", "/bin/true"}, exitRefused, "limits: --cpu 0 would leave the program's CPU time unbounded; nothing ran"},
		{[]string{"exec", "--parent", caller, "--cpu", "86401", "--", "/bin/true"}, exitRefused, "limits: --cpu 86401 is above 86400, the most the jail allows; nothing ran"},
		{[]string{"exec", "--parent", caller, "--cpu", "9999999999999999999", "--", "/bin/true"}, exitRefused, "limits: --cpu 9999999999999999999 is above 86400, the most the jail allows; nothing ran"},
		{[]string{"exec", "--parent", caller, "--memory", "2199023255553", "--", "/bin/true"}, exitRefused, "limits: --memory 2199023255553 is above 2199023255552, the most the jail allows; nothing ran"},
		{[]string{"exec", "--parent", caller, "--data", "68719476737", "--", "/bin/true"}, exitRefused, "limits: --data 68719476737 is above 68719476736, the most the jail allows; nothing ran"},
		{[]string{"exec", "--parent", caller, "--data", "0", "--", "/bin/true"}, exitRefused, "limits: --data 0 would leave the program no writable memory; nothing ran"},
		{[]string{"exec", "--parent", caller, "--files", "65537", "--", "/bin/true"}, exitRefused, "limits: --files 65537 is above 65536, the most the jail allows; nothing ran"},
		{[]string{"exec", "--parent", caller, "--read", "/nonexistent-agentrun-jail", "--", "/bin/true"}, exitRefused, "landlock: /nonexistent-agentrun-jail: no such file or directory; nothing ran"},
		// The caller names itself: a jail that can't tell its caller is still there runs nothing.
		{[]string{"exec", "--read", "/bin/true", "--", "/bin/true"}, exitRefused, "--parent PID is required; nothing ran"},
		{[]string{"exec", "--parent", "0", "--read", "/bin/true", "--", "/bin/true"}, exitRefused, `--parent "0" is not a pid; nothing ran`},
		{[]string{"exec", "--parent", "4194304", "--read", "/bin/true", "--", "/bin/true"}, exitRefused, `--parent "4194304" is not a pid; nothing ran`},
		{[]string{"exec", "--parent", "1", "--read", "/bin/true", "--", "/bin/true"}, exitRefused, "parent: its caller, pid 1, is not its parent (pid " + caller + "): gone, or never it; nothing ran"},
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
	cmd := exec.Command(bin, "exec", "--parent", caller, "--", "/bin/true")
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
	cmd := exec.Command(jailBinary(t), "exec", "--parent", caller, "--read", "/bin/true", "--", "/bin/true")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(stderr.String(), "user: refusing to run as uid 0; nothing ran") {
		t.Errorf("as root: %v, %q", err, stderr.String())
	}
	// Ids the program could switch between, or group 0, as a caller that set them would start it (an exec makes the
	// saved uid and gid the effective ones, so a real one is what differs).
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Dir(jailBinary(t)), 0o755); err != nil {
		t.Fatal(err)
	}
	// probe-rows run directly by root under a filter (a privileged container's caller): no row runs.
	victim := exec.Command("sleep", "60")
	if err := victim.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { victim.Process.Kill(); victim.Wait() }()
	rows := exec.Command(self, "-test.run=^TestHelper$", "--", "underfilter", jailBinary(t), strconv.Itoa(victim.Process.Pid))
	var rowsOut, rowsErr bytes.Buffer
	rows.Stdout, rows.Stderr = &rowsOut, &rowsErr
	err = rows.Run()
	if !errors.As(err, &exit) || exit.ExitCode() != exitUsage || rowsOut.Len() != 0 || !strings.Contains(rowsErr.String(), "probe-rows runs only under probe: refusing to run as uid 0") {
		t.Errorf("probe-rows as root under a filter: %v, stdout %q, stderr %q; want %d, nothing run", err, rowsOut.String(), rowsErr.String(), exitUsage)
	}
	for _, c := range [][4]string{
		{"1001,1000,1000", "1000,1000,1000", "-", "user: uids 1001/1000/1000 (real/effective/saved) differ; nothing ran"},
		{"1000,1000,1000", "1001,1000,1000", "-", "user: gids 1001/1000/1000 (real/effective/saved) differ; nothing ran"},
		{"1000,1000,1000", "1000,1000,1000", "1000,0", "user: refusing to run in group 0; nothing ran"},
	} {
		cmd := exec.Command(self, "-test.run=^TestHelper$", "--", "ids", c[0], c[1], c[2], jailBinary(t))
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		err := cmd.Run()
		if !errors.As(err, &exit) || exit.ExitCode() != exitRefused || !strings.Contains(stderr.String(), c[3]) {
			t.Errorf("uids %s gids %s groups %s: %v, %q; want %d, %q", c[0], c[1], c[2], err, stderr.String(), exitRefused, c[3])
		}
	}
}

// A probe whose report it can't write fails: it never exits 0 with nothing said, as it would read to a caller that
// trusts its status. Its report goes to stdout, which the jail leaves a pipe or a terminal: a regular file there can't
// grow past the jail's RLIMIT_FSIZE of 0, and /dev/full takes nothing.
func TestAProbeWhoseReportIsNotWrittenFails(t *testing.T) {
	file, err := os.Create(filepath.Join(t.TempDir(), "report.json"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
	if err != nil {
		t.Skipf("no /dev/full: %v", err)
	}
	defer full.Close()
	for name, out := range map[string]*os.File{"a regular file": file, "/dev/full": full} {
		s := newScene(t)
		cmd := exec.Command(jailBinary(t), "probe", "--victim", s.victim, "--secret", s.secret, "--scratch", s.scratch)
		cmd.Stdout = out
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() == 0 || !strings.Contains(stderr.String(), "its report was not written") {
			t.Errorf("report to %s: %v, %q; want a failure that says its report was not written", name, err, stderr.String())
		}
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

// Counting the uid's tasks never lowers this process's RLIMIT_NPROC: the Go runtime starts threads of its own when it
// likes (a GC worker, a hand-off after a preemption), and one it can't start, after its retries, ends the process. A
// goroutine on another thread watches the limit the whole time.
func TestCountingTheUidsTasksNeverLowersThisProcesssLimit(t *testing.T) {
	var was rlimit
	if e := prlimit(nil, &was); e != 0 {
		t.Fatal(e)
	}
	var lowest atomic.Uint64
	lowest.Store(was.cur)
	stop, watched := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(watched)
		for {
			select {
			case <-stop:
				return
			default:
			}
			var now rlimit
			if prlimit(nil, &now) == 0 && now.cur < lowest.Load() {
				lowest.Store(now.cur)
			}
		}
	}()
	halt := sync.OnceFunc(func() {
		close(stop)
		<-watched
	})
	t.Cleanup(halt)
	for i := 0; i < 10; i++ {
		if _, err := kernelTasks(); err != nil {
			t.Fatal(err)
		}
	}
	halt()
	if low := lowest.Load(); low < was.cur {
		t.Fatalf("while it counted, this process's soft RLIMIT_NPROC went down to %d from %d: a thread the runtime starts then fails", low, was.cur)
	}
}

// The child that counts starts under this process's hard RLIMIT_NPROC, not the soft one it inherited: the uid's other
// processes can carry its task count past a soft limit below the hard one, and the fork of that child, checked against
// the soft limit, would then fail and the jail refuse a script its hard limit allows. The count raises the soft limit to
// the hard one first, and never lowers it. Here the soft limit goes down only to far above the uid's tasks, so no
// thread of this test fails under it.
func TestTheCountStartsItsChildUnderTheHardLimit(t *testing.T) {
	var was rlimit
	if e := prlimit(nil, &was); e != 0 {
		t.Fatal(e)
	}
	n, err := kernelTasks()
	if err != nil {
		t.Fatal(err)
	}
	soft := n + 4096
	if soft >= was.max {
		t.Skipf("the hard RLIMIT_NPROC (%d) leaves no room for a soft one below it above the uid's %d tasks", was.max, n)
	}
	if e := prlimit(&rlimit{soft, was.max}, nil); e != 0 {
		t.Fatal(e)
	}
	t.Cleanup(func() { prlimit(&rlimit{max(was.cur, soft), was.max}, nil) })
	if _, err := kernelTasks(); err != nil {
		t.Fatal(err)
	}
	var now rlimit
	if e := prlimit(nil, &now); e != 0 {
		t.Fatal(e)
	}
	if now.cur != was.max {
		t.Fatalf("after the count, the soft RLIMIT_NPROC is %d, not the hard one (%d)", now.cur, was.max)
	}
}

// The count the cap starts from is the kernel's: a soft RLIMIT_NPROC at it refuses one more process, and one above it
// admits one. Each side is asked of a raw child of this test, as the count asks it, so the test's own limit never moves;
// that child is one more task, so "at" the count is one above it. Each side is retried, as the uid's other tasks come
// and go meanwhile.
func TestKernelTasksIsTheCountRlimitNprocHolds(t *testing.T) {
	var at, above int
	for i := 0; i < 5; i++ {
		n, err := kernelTasks()
		if err != nil {
			t.Fatal(err)
		}
		var was rlimit
		prlimit(nil, &was)
		if !startsUnderInChild(t, n+1, was.max) {
			at++
		}
		if startsUnderInChild(t, n+16, was.max) {
			above++
		}
	}
	if at == 0 || above == 0 {
		t.Errorf("in 5 tries: refused at the count %d times, admitted above it %d times", at, above)
	}
}

// What the count's child found becomes the uid's tasks besides that child, and each answer that is no count is refused
// or read as no cap held: never a cap from an answer outside the range.
func TestTasksBesidesTheCountsChild(t *testing.T) {
	const top, max = uint64(1 << 22), uint64(1 << 40)
	for _, c := range []struct {
		found counted
		want  uint64
		err   string
	}{
		{counted{8053, 1}, 8051, ""},
		{counted{3, 1}, 1, ""},
		{counted{top, 1}, top - 2, ""},
		{counted{2, 1}, 0, ""}, // the child alone counted: no cap held
		{counted{1, 1}, 0, ""}, // a process started under a limit of 1: no cap held
		{counted{top, 0}, 0, "at its hard RLIMIT_NPROC (1099511627776)"},
		{counted{0, 1}, 0, "outside 1..4194304"},
		{counted{top + 1, 1}, 0, "outside 1..4194304"},
		{counted{5, 2}, 0, "outside 1..4194304"},
	} {
		got, err := tasksBesides(c.found, top, max)
		if c.err == "" && (err != nil || got != c.want) || c.err != "" && (err == nil || !strings.Contains(err.Error(), c.err) || got != 0) {
			t.Errorf("%+v: %d, %v; want %d, %q", c.found, got, err, c.want, c.err)
		}
	}
}

// startsUnderInChild reports whether a process starts under a soft RLIMIT_NPROC of `limit`, asked of a raw child.
func startsUnderInChild(t *testing.T, limit, max uint64) bool {
	t.Helper()
	var fds [2]int32
	if _, _, e := syscall.RawSyscall(syscall.SYS_PIPE2, uintptr(unsafe.Pointer(&fds)), syscall.O_CLOEXEC, 0); e != 0 {
		t.Fatal(e)
	}
	pid, e := forkToAsk(limit, max, uintptr(fds[1]))
	syscall.Close(int(fds[1]))
	defer syscall.Close(int(fds[0]))
	if e != 0 {
		t.Fatal(e)
	}
	var said [1]byte
	got, _, re := syscall.RawSyscall(syscall.SYS_READ, uintptr(fds[0]), uintptr(unsafe.Pointer(&said)), 1)
	var status int32
	syscall.RawSyscall6(syscall.SYS_WAIT4, pid, uintptr(unsafe.Pointer(&status)), 0, 0, 0, 0)
	if re != 0 || got != 1 || status != 0 {
		t.Fatalf("the asking child said nothing (%d bytes, %v, status %#x)", got, re, status)
	}
	return said[0] == 1
}

// forkToAsk is forkToCount's shape for one question: this thread alone, signals blocked, nosplit and raw calls only.
//
//go:nosplit
func forkToAsk(limit, max uint64, out uintptr) (uintptr, syscall.Errno) {
	pid, _, e := syscall.RawSyscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
	if e != 0 || pid != 0 {
		return pid, e
	}
	all := ^uint64(0)
	syscall.RawSyscall6(syscall.SYS_RT_SIGPROCMASK, sigSetmask, uintptr(unsafe.Pointer(&all)), 0, 8, 0, 0)
	var said byte
	if startsUnder(limit, max) {
		said = 1
	}
	syscall.RawSyscall(syscall.SYS_WRITE, out, uintptr(unsafe.Pointer(&said)), 1)
	syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
	return 0, 0
}
