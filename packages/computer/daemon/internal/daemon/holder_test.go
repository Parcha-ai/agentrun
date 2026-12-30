package daemon_test

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/daemon"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/proctree"
)

func (c *client) take(holder int64) {
	c.t.Helper()
	var took struct {
		Holder int64 `json:"holder"`
	}
	c.ok("holder.take", map[string]any{"holder": holder}, &took)
	if took.Holder != holder {
		c.t.Fatalf("holder.take %d answered %d", holder, took.Holder)
	}
}

func (c *client) fails(kind, method string, params any) {
	c.t.Helper()
	r := c.call(method, params)
	if r.Error == nil || r.Error.Data.Kind != kind {
		c.t.Fatalf("%s: %+v (%s), want an error of kind %s", method, r.Error, r.Result, kind)
	}
}

func (c *client) start(argv ...string) started {
	c.t.Helper()
	var p started
	c.ok("process.start", map[string]any{"argv": argv}, &p)
	return p
}

// send writes one call and does not wait for its answer.
func (c *client) send(method string, params any) int {
	c.t.Helper()
	c.nextID++
	line, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": c.nextID, "method": method, "params": params})
	if _, err := c.w.Write(append(line, '\n')); err != nil {
		c.t.Fatalf("write %s: %v", method, err)
	}
	return c.nextID
}

// answer waits for the reply to the call id, dropping any before it.
func (c *client) answer(id int) reply {
	c.t.Helper()
	timeout := time.After(2 * patience)
	for {
		select {
		case line, ok := <-c.lines:
			var r reply
			if !ok || json.Unmarshal(line, &r) != nil {
				c.t.Fatalf("no reply to call %d: %q", id, line)
			}
			if r.ID == id {
				return r
			}
		case <-timeout:
			c.t.Fatalf("no reply to call %d", id)
		}
	}
}

// runs says whether pid runs now, with no wait: a zombie has ended.
func runs(pid int) bool {
	started, ok := proctree.Started(pid)
	return ok && proctree.Running(pid, started)
}

// A holder that lost its caller mid-command leaves programs of every kind: one that ends on TERM, one that is deaf to it,
// what a run that ended left behind, a double-forked session of its own, one whose guard is stopped, and an exec.run
// still in flight. All have ended when the next holder's take answers. A service nobody's holder started runs on.
func TestALaterHolderEndsEveryProgramOfTheEarlierOneAndNoOther(t *testing.T) {
	in := startInit(t)
	owner := dial(t, in.socket)
	service := owner.start("sleep", "401")

	a := dial(t, in.socket)
	a.take(1)
	pids := map[string]int{"plain": a.start("sleep", "402").Pid}
	deaf := a.start("sh", "-c", `trap "" TERM; sleep 403 & echo $!; wait`)
	pids["deaf"], pids["deaf's child"] = deaf.Pid, pidsIn(t, a.readUntil(deaf.ID, "\n"), 1)[0]
	var left started
	a.ok("process.start", map[string]any{"argv": []string{"sh", "-c", `sleep 404 >/dev/null 2>&1 & echo $!`}, "orphans": "keep"}, &left)
	pids["left by a run that ended"] = pidsIn(t, a.readUntil(left.ID, "\n"), 1)[0]
	apart := a.start("sh", "-c", `(setsid sh -c 'echo $$; exec sleep 405' &) ; sleep 406`)
	pids["in a session of its own"] = pidsIn(t, a.readUntil(apart.ID, "\n"), 1)[0]
	// The program waits for the test before it stops its guard.
	stop := filepath.Join(t.TempDir(), "stop")
	stopped := a.start("sh", "-c", `while [ ! -f "$0" ]; do sleep 0.01; done; echo $PPID; kill -STOP $PPID; exec sleep 407`, stop)
	if err := os.WriteFile(stop, nil, 0600); err != nil {
		t.Fatal(err)
	}
	pids["under a stopped guard"] = stopped.Pid
	guard := pidsIn(t, a.readUntil(stopped.ID, "\n"), 1)[0]
	pids["the stopped guard"] = guard
	status := fmt.Sprintf("/proc/%d/status", guard)
	for deadline := time.Now().Add(patience); ; time.Sleep(time.Millisecond) {
		data, err := os.ReadFile(status)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(data, []byte("\nState:\tT ")) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("guard %d did not stop", guard)
		}
	}
	file := filepath.Join(t.TempDir(), "pid")
	running := a.send("exec.run", map[string]any{"argv": []string{"sh", "-c", `echo $$ > "$0.part"; mv "$0.part" "$0"; exec sleep 408`, file}, "timeoutMs": 600_000})
	pids["exec.run in flight"] = pidIn(t, file)
	for what, pid := range pids {
		if !runs(pid) {
			t.Fatalf("%s, process %d, does not run before the take", what, pid)
		}
	}

	b := dial(t, in.socket)
	b.take(2)
	for what, pid := range pids {
		if runs(pid) {
			t.Errorf("%s, process %d, still runs once the take answered", what, pid)
		}
	}
	if !runs(service.Pid) {
		t.Error("the service, which no holder started, was ended")
	}
	if r := a.answer(running); r.Error == nil || r.Error.Data.Kind != "refused" {
		t.Errorf("the exec.run in flight answered %+v (%s), want refused", r.Error, r.Result)
	}

	// Its late calls change nothing.
	late := filepath.Join(t.TempDir(), "late")
	a.fails("refused", "files.write", map[string]any{"path": late, "data": []byte("late")})
	a.fails("refused", "process.start", map[string]any{"argv": []string{"touch", late}})
	a.fails("refused", "exec.run", map[string]any{"argv": []string{"touch", late}, "timeoutMs": 5000})
	a.fails("refused", "process.signal", map[string]any{"id": service.ID, "signal": "KILL"})
	a.fails("refused", "holder.take", map[string]any{"holder": 1})
	a.fails("invalid", "holder.take", map[string]any{"holder": 3})
	tooLate := dial(t, in.socket)
	tooLate.fails("refused", "holder.take", map[string]any{"holder": 1})
	tooLate.fails("refused", "exec.run", map[string]any{"argv": []string{"touch", late}, "timeoutMs": 5000})
	if _, err := os.Stat(late); err == nil {
		t.Error("a late call wrote its file")
	}
	a.ok("ping", map[string]any{}, nil)

	// The new holder and the owner work on.
	b.ok("exec.run", map[string]any{"argv": []string{"true"}, "timeoutMs": 5000}, nil)
	owner.ok("exec.run", map[string]any{"argv": []string{"true"}, "timeoutMs": 5000}, nil)
	if !runs(service.Pid) {
		t.Error("the service was ended by a late call")
	}
}

// A program can kill its own guard, since they share a user, and what the guard kept together is then handed to init. That
// has ended too when the next holder's take answers.
func TestWhatAKilledGuardLeftHasEndedWhenTheTakeAnswers(t *testing.T) {
	in := startInit(t)
	for holder := int64(1); holder <= 9; holder += 2 {
		a := dial(t, in.socket)
		a.take(holder)
		p := a.start("sh", "-c", `i=0; while [ $i -lt 150 ]; do sleep 409 & i=$((i+1)); done; echo up; wait`)
		a.readUntil(p.ID, "up")
		guard, ok := proctree.Parent(p.Pid)
		if !ok {
			t.Fatal("the program ended by itself")
		}
		pids := proctree.Descendants(guard)
		if len(pids) < 151 {
			t.Fatalf("%d processes under the guard, want 151", len(pids))
		}
		b := dial(t, in.socket)
		if err := syscall.Kill(guard, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		b.take(holder + 1)
		var left []int
		for _, pid := range pids {
			if runs(pid) {
				left = append(left, pid)
			}
		}
		if len(left) > 0 {
			t.Fatalf("holder %d: %d processes of the holder before still run once the take answered: %v", holder+1, len(left), left)
		}
	}
}

// firstThreadEndsArg runs this test binary as firstThreadEnds (see TestMain).
const firstThreadEndsArg = "first-thread-ends"

// firstThreadEnds ends the process's first thread and leaves the others: /proc then shows the process as a zombie, though
// it runs on and can't be reaped.
func firstThreadEnds() {
	for {
		go func() {
			runtime.LockOSThread()
			if syscall.Gettid() == syscall.Getpid() {
				_, _, _ = syscall.Syscall(syscall.SYS_EXIT, 0, 0, 0)
			}
			select {}
		}()
		time.Sleep(time.Millisecond)
		if proctree.Zombie(os.Getpid()) {
			time.Sleep(10 * time.Minute)
		}
	}
}

func TestSweepAllAnswersOnceEveryOrphanHasEnded(t *testing.T) {
	var pids []int
	child := func(argv ...string) int {
		cmd := exec.Command(argv[0], argv[1:]...)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		})
		pids = append(pids, cmd.Process.Pid)
		return cmd.Process.Pid
	}
	for range 20 {
		child("sleep", "410")
	}
	threads := child(os.Args[0], firstThreadEndsArg)
	for deadline := time.Now().Add(patience); !proctree.Zombie(threads); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the program's first thread did not end")
		}
	}
	spared, manager := child("sleep", "411"), child("sleep", "412")
	if err := daemon.SweepAll(spared, func() int { return manager }); err != nil {
		t.Fatal(err)
	}
	for _, pid := range pids {
		_, there := proctree.Started(pid)
		if kept := pid == spared || pid == manager; there != kept {
			t.Errorf("process %d is there: %v, want %v", pid, there, kept)
		}
	}
}

// The daemon writes a program's log for as long as anything holds the program's output open, which may be a process that is
// not the holder's, as a service handed the pipe is. Nothing reaches the log once the next holder's take answered.
func TestNoLogOfTheEarlierHolderIsWrittenOnceTheTakeAnswers(t *testing.T) {
	in := startInit(t)
	path := filepath.Join(t.TempDir(), "output.log")
	a := dial(t, in.socket)
	a.take(1)
	var p started
	a.ok("process.start", map[string]any{"argv": []string{"sh", "-c", "echo up; exec sleep 413"}, "log": path}, &p)
	a.readUntil(p.ID, "up")
	pipe, err := os.OpenFile("/proc/"+strconv.Itoa(p.Pid)+"/fd/1", os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer pipe.Close()
	dial(t, in.socket).take(2)
	if _, err := pipe.WriteString("late"); !errors.Is(err, syscall.EPIPE) {
		t.Errorf("a late write to the program's output: %v, want EPIPE", err)
	}
	time.Sleep(50 * time.Millisecond)
	if data, err := os.ReadFile(path); err != nil || string(data) != "up\n" {
		t.Errorf("the log: %q %v", data, err)
	}
}

// A push the earlier holder had half sent is written by the daemon itself, not by a call or a program. It ends with the
// take: the old connection's end, however late, touches nothing the new holder made meanwhile.
func TestAHalfSentPushEndsWithTheTakeAndNeverTouchesTheNewHoldersFile(t *testing.T) {
	in := startInit(t)
	dir := t.TempDir()
	var archive bytes.Buffer
	w := tar.NewWriter(&archive)
	body := bytes.Repeat([]byte("old "), 64<<10)
	if err := w.WriteHeader(&tar.Header{Name: "file", Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(body))}); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(body); err != nil {
		t.Fatal(err)
	}
	a := dial(t, in.socket)
	a.take(1)
	var push struct {
		ID string `json:"id"`
	}
	a.ok("tar.push.begin", map[string]any{"path": dir}, &push)
	a.ok("tar.push.write", map[string]any{"id": push.ID, "data": archive.Bytes()[:100<<10]}, nil)

	b := dial(t, in.socket)
	b.take(2)
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("the folder once the take answered: %v %v, want nothing of the push", entries, err)
	}
	b.ok("files.write", map[string]any{"path": filepath.Join(dir, "file"), "data": []byte("new")}, nil)
	a.fails("refused", "tar.push.write", map[string]any{"id": push.ID, "data": archive.Bytes()[100<<10:]})
	_ = a.w.Close()
	for range a.lines {
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("the folder once the old connection ended: %v %v", entries, err)
	}
	if data, err := os.ReadFile(filepath.Join(dir, "file")); err != nil || string(data) != "new" {
		t.Fatalf("the new holder's file: %q %v", data, err)
	}
}

func pidIn(t *testing.T, file string) int {
	t.Helper()
	for deadline := time.Now().Add(patience); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if data, err := os.ReadFile(file); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
				return pid
			}
		}
	}
	t.Fatalf("no pid came in %s", file)
	return 0
}

// A holder whose connection broke connects again with its own number, or adds a second connection: nothing of its own
// is ended.
func TestTheSameHolderConnectsAgainAndKeepsItsPrograms(t *testing.T) {
	in := startInit(t)
	a := dial(t, in.socket)
	a.take(7)
	p := a.start("sh", "-c", "echo up; exec sleep 411")
	a.readUntil(p.ID, "up")
	a.take(7)
	_ = a.w.Close()
	again := dial(t, in.socket)
	again.take(7)
	if !runs(p.Pid) {
		t.Fatal("the holder's own program was ended")
	}
	again.readUntil(p.ID, "up")
	again.ok("process.signal", map[string]any{"id": p.ID, "signal": "KILL"}, nil)
}

// Starts sent as fast as they go while another holder takes over: each either failed or was ended.
func TestNoProgramStartedDuringATakeoverOutlivesIt(t *testing.T) {
	in := startInit(t)
	owner := dial(t, in.socket)
	service := owner.start("sleep", "421")
	for holder := int64(1); holder <= 8; holder++ {
		old := dial(t, in.socket)
		old.take(holder * 10)
		for range 20 {
			old.send("process.start", map[string]any{"argv": []string{"sleep", "422"}, "orphans": "keep"})
		}
		time.Sleep(time.Duration(holder) * 3 * time.Millisecond)
		next := dial(t, in.socket)
		next.take(holder*10 + 1)
		var list listResult
		next.ok("process.list", map[string]any{}, &list)
		for _, p := range list.Processes {
			if p.Pid != service.Pid && runs(p.Pid) {
				t.Fatalf("round %d: process %d of the holder before still runs", holder, p.Pid)
			}
		}
	}
	if !runs(service.Pid) {
		t.Fatal("the service was ended")
	}
}

// Programs run as the daemon's own user, so one can open the daemon's socket. What it starts there is its holder's too,
// and it takes no number itself.
func TestAProgramThatOpensTheDaemonsSocketStaysItsHolders(t *testing.T) {
	in := startInit(t)
	owner := dial(t, in.socket)
	through := func(c *client) (send func(method string, params any) reply) {
		var bridge started
		c.ok("process.start", map[string]any{"argv": []string{os.Args[0], "stdio"}, "stdin": true, "env": map[string]string{daemon.SocketEnv: in.socket}}, &bridge)
		id, read := 0, ""
		return func(method string, params any) reply {
			t.Helper()
			id++
			line, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
			c.ok("process.write", map[string]any{"id": bridge.ID, "data": append(line, '\n')}, nil)
			all := c.readUntil(bridge.ID, fmt.Sprintf(`"id":%d,`, id))
			for !strings.HasSuffix(all, "\n") || all == read {
				all = c.readUntil(bridge.ID, "\n")
			}
			read = all
			lines := strings.Split(strings.TrimSpace(all), "\n")
			var r reply
			if err := json.Unmarshal([]byte(lines[len(lines)-1]), &r); err != nil || r.ID != id {
				t.Fatalf("the bridge's reply to %s: %q", method, lines[len(lines)-1])
			}
			return r
		}
	}
	a := dial(t, in.socket)
	a.take(1)
	bridged := through(a)
	if r := bridged("holder.take", map[string]any{"holder": 99}); r.Error == nil || r.Error.Data.Kind != "denied" {
		t.Fatalf("a program took a number: %+v (%s)", r.Error, r.Result)
	}
	var p started
	if r := bridged("process.start", map[string]any{"argv": []string{"sleep", "431"}}); r.Error != nil || json.Unmarshal(r.Result, &p) != nil || !runs(p.Pid) {
		t.Fatalf("process.start from a program: %+v (%s)", r.Error, r.Result)
	}
	// The owner's own service on the socket is no holder's, whoever holds the computer.
	service := through(owner)
	var kept started
	if r := service("process.start", map[string]any{"argv": []string{"sleep", "432"}}); r.Error != nil || json.Unmarshal(r.Result, &kept) != nil {
		t.Fatalf("process.start from a service: %+v", r.Error)
	}
	if r := service("holder.take", map[string]any{"holder": 99}); r.Error == nil || r.Error.Data.Kind != "denied" {
		t.Fatalf("a service took a number: %+v (%s)", r.Error, r.Result)
	}
	dial(t, in.socket).take(2)
	if runs(p.Pid) {
		t.Error("what the earlier holder's program started through the socket still runs")
	}
	if !runs(kept.Pid) {
		t.Error("what the service started was ended")
	}
}

// A caller that never sends a number, as every client made before there was one, hears byte for byte what it heard with
// nobody holding the computer, and its programs run on through every take.
func TestACallerWithNoNumberIsAnsweredTheSameWhoeverHoldsTheComputer(t *testing.T) {
	dir := t.TempDir()
	script := func(c *client) (said []string, pid int) {
		say := func(method string, params any) {
			id := c.send(method, params)
			select {
			case line := <-c.lines:
				said = append(said, method+" "+string(line))
			case <-time.After(patience):
				t.Fatalf("no reply to %s (call %d)", method, id)
			}
		}
		file := filepath.Join(dir, "file")
		say("hello", map[string]any{"client": "older"})
		say("ping", map[string]any{})
		say("exec.run", map[string]any{"argv": []string{"sh", "-c", "echo out; echo err >&2; exit 3"}, "timeoutMs": 20_000})
		say("exec.run", map[string]any{"argv": []string{"sleep", "30"}, "timeoutMs": 50})
		say("exec.run", map[string]any{"argv": []string{}, "timeoutMs": 50})
		say("files.write", map[string]any{"path": file, "data": []byte("text")})
		say("files.read", map[string]any{"path": file, "offset": 0, "length": 10})
		say("files.remove", map[string]any{"path": file})
		say("files.read", map[string]any{"path": file, "offset": 0, "length": 10})
		say("process.wait", map[string]any{"id": "none", "timeoutMs": 0})
		say("mount.sync", map[string]any{"unknown": true})
		say("no.method", map[string]any{})
		return said, c.start("sleep", "441").Pid
	}
	quiet := startInit(t)
	want, _ := script(dial(t, quiet.socket))

	held := startInit(t)
	early := dial(t, held.socket)
	before, first := script(early)
	dial(t, held.socket).take(5)
	during, second := script(early)
	fresh, third := script(dial(t, held.socket))
	dial(t, held.socket).take(6)
	for who, said := range map[string][]string{"before a take": before, "on a connection open since before it": during, "on a connection opened after it": fresh} {
		if len(said) != len(want) {
			t.Fatalf("%s: %d replies, want %d", who, len(said), len(want))
		}
		for i := range said {
			if noID(said[i]) != noID(want[i]) {
				t.Errorf("%s:\n got %s\nwant %s", who, said[i], want[i])
			}
		}
	}
	for _, pid := range []int{first, second, third} {
		if !runs(pid) {
			t.Errorf("process %d, which no holder started, was ended", pid)
		}
	}
}

// noID is a reply line without its id, the caller's own.
func noID(line string) string {
	head, rest, _ := strings.Cut(line, `"id":`)
	_, rest, _ = strings.Cut(rest, ",")
	return head + rest
}

func TestHolderTakeRefusesBadNumbers(t *testing.T) {
	in := startInit(t)
	c := dial(t, in.socket)
	for _, params := range []any{map[string]any{}, map[string]any{"holder": 0}, map[string]any{"holder": -1}, map[string]any{"holder": 1.5}, map[string]any{"holder": "1"}, map[string]any{"holder": int64(1) << 53}, map[string]any{"holder": 1, "run": "x"}} {
		c.fails("invalid", "holder.take", params)
	}
	c.take(1<<53 - 1)
}

// A vendor may set variables of its own in every command it runs on a machine, the daemon's start among them, the
// machine's id for one: no program is given any.
func TestNoProgramIsGivenTheVendorsVariables(t *testing.T) {
	in := startInitEnv(t, time.Now().Add(time.Hour), time.Time{}, "VENDOR_MACHINE_ID=vendor-value", "VENDOR_REGION=vendor-value")
	c := dial(t, in.socket)
	var ran struct {
		Stdout []byte `json:"stdout"`
	}
	c.ok("exec.run", map[string]any{"argv": []string{"env"}, "timeoutMs": 20_000}, &ran)
	p := c.start("sh", "-c", "env; echo; echo done; exec sleep 451")
	for how, printed := range map[string]string{"exec.run": string(ran.Stdout), "process.start": c.readUntil(p.ID, "\ndone\n")} {
		if !strings.Contains(printed, "PATH=") {
			t.Fatalf("%s printed no environment: %q", how, printed)
		}
		if strings.Contains(printed, "VENDOR_") || strings.Contains(printed, "vendor-value") {
			t.Errorf("%s gave its program the vendor's variables:\n%s", how, printed)
		}
	}
	// The guard's own environment, which the program could read (they share a user), is empty.
	parent, ok := proctree.Parent(p.Pid)
	guard, err := os.ReadFile("/proc/" + strconv.Itoa(parent) + "/environ")
	if !ok || err != nil || len(guard) != 0 {
		t.Errorf("the guard's environment: %q %v", guard, err)
	}
	_ = syscall.Kill(p.Pid, syscall.SIGKILL)
}
