package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/daemon"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/egress"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/nocgo"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/portrelay"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/windowmanager"
)

// argsEnv makes the test binary run computerd's main with these arguments (JSON), as a process of its own.
const argsEnv = "COMPUTERD_TEST_ARGS"

func TestMain(m *testing.M) {
	// The window manager's start, which init starts again as itself with a clean environment.
	if len(os.Args) == 2 && os.Args[1] == windowmanager.ChildArg {
		os.Exit(windowmanager.Child())
	}
	if args := os.Getenv(argsEnv); args != "" {
		os.Args = []string{"computerd"}
		if err := json.Unmarshal([]byte(args), &os.Args); err != nil {
			os.Exit(99)
		}
		main()
		os.Exit(0)
	}
	// computerd is built without cgo, and init's start is tested in a test binary without it: a plain go test, with
	// cgo on, runs these tests in one built again with CGO_ENABLED=0.
	os.Exit(nocgo.Run(m))
}

// computerd runs main with args, not as PID 1, and returns its exit code and stderr; it is killed after bound.
func computerd(t *testing.T, bound time.Duration, args ...string) (int, string) {
	t.Helper()
	encoded, _ := json.Marshal(append([]string{"computerd"}, args...))
	ctx, cancel := context.WithTimeout(context.Background(), bound)
	defer cancel()
	// Init refuses a socket directory others may enter; t.TempDir's mode follows the umask.
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, os.Args[0])
	cmd.Env = append(os.Environ(), argsEnv+"="+string(encoded), daemon.SocketEnv+"="+filepath.Join(dir, "computerd.sock"))
	var stderr strings.Builder
	cmd.Stderr = &stderr
	err := cmd.Run()
	if ctx.Err() != nil {
		t.Fatalf("computerd %q still ran after %v; stderr: %s", args, bound, stderr.String())
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode(), stderr.String()
	}
	if err != nil {
		t.Fatal(err)
	}
	return 0, stderr.String()
}

func TestInitRefusesToStartWithoutADeadline(t *testing.T) {
	for _, args := range [][]string{
		{"init"},
		{"init", "--deadline"},
		{"init", "--deadline", ""},
		{"init", "--deadline", "tomorrow"},
		{"init", "--deadline", "2026-11-06"},
		{"init", "--deadline", "2026-11-06T10:00:00Z", "extra"},
	} {
		code, stderr := computerd(t, 30*time.Second, args...)
		if code == 0 {
			t.Errorf("computerd %q exited 0; want a refusal", args)
		}
		if !strings.Contains(stderr, "--deadline") || !strings.Contains(stderr, "RFC 3339") {
			t.Errorf("computerd %q: stderr does not say why in words: %q", args, stderr)
		}
	}
}

// The tests of init's start need a test binary without cgo, as computerd is built: with cgo, init refuses to start for
// that (ENOTSUP), and the refusal for a capability it cannot drop (EPERM) and the deadline go untested.
func TestThisTestBinaryLinksNoCgo(t *testing.T) {
	nocgo.Require(t)
	if cgoBuild {
		t.Fatal("this test binary links cgo: init's start is tested only in one without cgo, as computerd is built")
	}
}

// dropsHere says whether init, started as this test process is, can leave itself no capability: it holds CAP_SETPCAP
// or has an empty bounding set. When it cannot, it refuses to start, and why is returned.
func dropsHere(t *testing.T) (bool, string) {
	t.Helper()
	nocgo.Require(t)
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		t.Fatal(err)
	}
	var effective, bounding uint64
	for line := range strings.Lines(string(status)) {
		name, value, _ := strings.Cut(line, ":")
		number, _ := strconv.ParseUint(strings.TrimSpace(value), 16, 64)
		switch name {
		case "CapEff":
			effective = number
		case "CapBnd":
			bounding = number
		}
	}
	if bounding != 0 && effective&(1<<8) == 0 {
		return false, fmt.Sprintf("uid %d holds no CAP_SETPCAP and its bounding set is %016x", os.Geteuid(), bounding)
	}
	return true, ""
}

// refusedToStart checks that init, having taken its deadline, refused to start, in words, because it cannot drop a
// capability from its bounding set (EPERM): not for cgo (ENOTSUP), and not for its arguments.
func refusedToStart(t *testing.T, why string, code int, stderr string) {
	t.Helper()
	if code != 1 || !strings.Contains(stderr, "refuses to start") || !strings.Contains(stderr, "bounding set") || !strings.Contains(stderr, syscall.EPERM.Error()) {
		t.Fatalf("init here (%s): exit %d, stderr %q; want exit 1 and a refusal to start that names the bounding set and EPERM", why, code, stderr)
	}
	if strings.Contains(stderr, syscall.ENOTSUP.Error()) || strings.Contains(stderr, "--deadline") {
		t.Fatalf("init here (%s): stderr %q; want the refusal for the bounding set alone, with no ENOTSUP and no word on its deadline", why, stderr)
	}
}

func TestInitRefusesToStartWithACapabilityItCannotDrop(t *testing.T) {
	drops, why := dropsHere(t)
	if drops {
		t.Skip("init can drop every capability here; run as a user with a bounding set and no CAP_SETPCAP, as go test runs on a host")
	}
	code, stderr := computerd(t, 10*time.Second, "init", "--deadline", time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano))
	refusedToStart(t, why, code, stderr)
}

func TestInitEndsAtItsDeadline(t *testing.T) {
	deadline := time.Now().Add(500 * time.Millisecond)
	code, stderr := computerd(t, 30*time.Second, "init", "--deadline", deadline.UTC().Format(time.RFC3339Nano))
	if drops, why := dropsHere(t); !drops {
		// It took the deadline and refused to start, as it must here. Init's end at its deadline is
		// internal/daemon's TestInitEndsEveryProcessAtItsDeadlineAndExits0, and computerd's in the Docker live tests.
		refusedToStart(t, why, code, stderr)
		return
	}
	if code != 0 {
		t.Fatalf("exit code %d at the deadline, want 0; stderr: %s", code, stderr)
	}
	if time.Now().Before(deadline) {
		t.Fatalf("init ended before its deadline; stderr: %s", stderr)
	}
	if !strings.Contains(stderr, "deadline") {
		t.Errorf("init did not say it ended at its deadline: %q", stderr)
	}
}

func TestInitTakesTheProvidersDeadline(t *testing.T) {
	// The form JavaScript's toISOString writes, which the provider passes.
	code, stderr := computerd(t, 30*time.Second, "init", "--deadline", time.Now().Add(-time.Second).UTC().Format("2006-01-02T15:04:05.000Z"))
	if drops, why := dropsHere(t); !drops {
		// It took the deadline in that form, and refused to start only for the bounding set.
		refusedToStart(t, why, code, stderr)
		return
	}
	if code != 0 {
		t.Fatalf("exit code %d, want 0 at a deadline already past; stderr: %s", code, stderr)
	}
}

// computerdOut runs main with args and returns its exit code, stdout and stderr; it is killed after bound.
func computerdOut(t *testing.T, bound time.Duration, args ...string) (int, string, string) {
	t.Helper()
	encoded, _ := json.Marshal(append([]string{"computerd"}, args...))
	ctx, cancel := context.WithTimeout(context.Background(), bound)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0])
	cmd.Env = append(os.Environ(), argsEnv+"="+string(encoded))
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if ctx.Err() != nil {
		t.Fatalf("computerd %q still ran after %v; stderr: %s", args, bound, stderr.String())
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode(), stdout.String(), stderr.String()
	}
	if err != nil {
		t.Fatal(err)
	}
	return 0, stdout.String(), stderr.String()
}

func TestInitRefusesAUserThatIsNotUidAndGidInNumbers(t *testing.T) {
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for _, args := range [][]string{
		{"init", "--deadline", deadline, "--user"},
		{"init", "--deadline", deadline, "--user", "alice"},
		{"init", "--deadline", deadline, "--user", "1000"},
		{"init", "--deadline", deadline, "--user", "1000:"},
		{"init", "--deadline", deadline, "--user", "-1:0"},
		{"init", "--deadline", deadline, "--user", "1000:1000", "--user", "0:0"},
	} {
		code, stderr := computerd(t, 30*time.Second, args...)
		if code == 0 {
			t.Errorf("computerd %q exited 0; want a refusal", args)
		}
		if !strings.Contains(stderr, "--user") || !strings.Contains(stderr, "uid:gid") {
			t.Errorf("computerd %q: stderr does not say why in words: %q", args, stderr)
		}
	}
}

func TestInitTakesTheMostItsDeadlineMayMoveTo(t *testing.T) {
	past := time.Now().Add(-time.Second).UTC().Format("2006-01-02T15:04:05.000Z")
	later := time.Now().Add(time.Hour).UTC().Format("2006-01-02T15:04:05.000Z")
	code, stderr := computerd(t, 30*time.Second, "init", "--deadline", past, "--max-deadline", later)
	if drops, why := dropsHere(t); !drops {
		// It took both times, and refused to start only for the bounding set.
		refusedToStart(t, why, code, stderr)
	} else if code != 0 {
		t.Fatalf("exit code %d with --max-deadline, want 0 at a deadline already past; stderr: %s", code, stderr)
	}
	for _, args := range [][]string{
		{"init", "--deadline", later, "--max-deadline"},
		{"init", "--deadline", later, "--max-deadline", "never"},
		{"init", "--deadline", later, "--max-deadline", past},
		{"init", "--max-deadline", later, "--deadline", later, "extra"},
		{"init", "--deadline", later, "--max-deadline", later, "--max-deadline", later},
	} {
		code, stderr := computerd(t, 30*time.Second, args...)
		if code == 0 {
			t.Errorf("computerd %q exited 0; want a refusal", args)
		}
		if !strings.Contains(stderr, "--max-deadline") {
			t.Errorf("computerd %q: stderr does not say why in words: %q", args, stderr)
		}
	}
}

func TestInitWithAUserMustStartAsRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("runs as root: init would drop this test's privileges; the drop is a live case")
	}
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	code, stderr := computerd(t, 30*time.Second, "init", "--user", "1000:1000", "--deadline", deadline)
	if code == 0 || !strings.Contains(stderr, "root") {
		t.Fatalf("init --user as uid %d: exit %d, stderr %q; want a refusal that says init must start as root", os.Geteuid(), code, stderr)
	}
}

// --egress takes the egress proxy's socket, one absolute path, once. That init then relays its loopback port to it is
// internal/daemon's TestInitWithAnEgressSocketRelaysItsLoopbackToItAndSaysWhere, and the Docker live tests'.
func TestInitRefusesAnEgressSocketThatIsNotOneAbsolutePath(t *testing.T) {
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for _, args := range [][]string{
		{"init", "--deadline", deadline, "--egress"},
		{"init", "--deadline", deadline, "--egress", ""},
		{"init", "--deadline", deadline, "--egress", "egress.sock"},
		{"init", "--deadline", deadline, "--egress", "/opt/agentrun/egress/egress.sock", "--egress", "/tmp/other.sock"},
	} {
		code, stderr := computerd(t, 30*time.Second, args...)
		if code != 2 {
			t.Errorf("computerd %q: exit %d; want 2, a refusal", args, code)
		}
		if !strings.Contains(stderr, "--egress") || !strings.Contains(stderr, "absolute path") {
			t.Errorf("computerd %q: stderr does not say why in words: %q", args, stderr)
		}
	}
}

// --own-network takes no value, once, and only with --user (init must start as root to make the namespace) and with no
// --egress (a remote computer's way out is the proxy --network starts). That it then leaves init and its programs their
// own loopback alone is internal/isolate's tests and the Docker live tests'.
func TestInitRefusesOwnNetworkWithoutUserOrWithEgressOrTwice(t *testing.T) {
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for _, args := range [][]string{
		{"init", "--deadline", deadline, "--own-network"},
		{"init", "--own-network", "--deadline", deadline},
		{"init", "--deadline", deadline, "--own-network", "--egress", "/opt/agentrun/egress/egress.sock", "--user", "2510:2510"},
		{"init", "--deadline", deadline, "--own-network", "--own-network", "--user", "2510:2510"},
	} {
		code, stderr := computerd(t, 30*time.Second, args...)
		if code != 2 {
			t.Errorf("computerd %q: exit %d; want 2, a refusal", args, code)
		}
		if !strings.Contains(stderr, "--own-network") {
			t.Errorf("computerd %q: stderr does not say why in words: %q", args, stderr)
		}
	}
}

// --network names the form of the proxy init starts: open, or allow: and a list the Docker computer's would take; once,
// and only with --own-network, whose programs reach the proxy through init's relay. --public-egress, the operator's
// <IPv4>:<port> that proxy sends a tunnel to 443 through, is taken once, well formed, and only with --network. That the
// proxy serves them is internal/egress's tests and the hosted live checks'.
func TestInitRefusesANetworkThatIsNotAFormOrWithoutOwnNetworkOrTwice(t *testing.T) {
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for _, test := range []struct {
		args  []string
		words string
	}{
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--network", "open"}, "with --own-network"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "none"}, "--network takes open"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "allow:"}, "no entry"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "allow:10.0.0.0/8"}, "refused range 10.0.0.0/8"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "allow:localhost"}, "two labels"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "open", "--network", "open"}, "given once"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network"}, "--network takes open"},
		{[]string{"init", "--deadline", deadline, "--user", "65534:2510", "--own-network", "--network", "open"}, "--user may be neither"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:65534", "--own-network", "--network", "open"}, "--user may be neither"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--public-egress", "192.0.2.40:8443"}, "--public-egress is the operator's public egress"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "open", "--public-egress", "gate.example:8443"}, "--public-egress is the operator's public egress"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "open", "--public-egress", "192.0.2.40:0"}, "--public-egress is the operator's public egress"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "open", "--public-egress", "192.0.2.40:8443", "--public-egress", "192.0.2.40:8443"}, "--public-egress is the operator's public egress"},
		{[]string{"init", "--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "open", "--public-egress"}, "--public-egress is the operator's public egress"},
	} {
		code, stderr := computerd(t, 30*time.Second, test.args...)
		if code != 2 {
			t.Errorf("computerd %q: exit %d; want 2, a refusal", test.args, code)
		}
		if !strings.Contains(stderr, test.words) {
			t.Errorf("computerd %q: stderr does not say %q: %q", test.args, test.words, stderr)
		}
	}
}

func TestInitWithANetworkMustStartAsRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("runs as root: init would start a proxy and drop this test's privileges; the start is a live case")
	}
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	code, stderr := computerd(t, 30*time.Second, "init", "--own-network", "--network", "open", "--user", "2510:2510", "--deadline", deadline)
	if code != 1 || !strings.Contains(stderr, "root") {
		t.Fatalf("init --own-network --network open as uid %d: exit %d, stderr %q; want a refusal that says init must start as root", os.Geteuid(), code, stderr)
	}
}

// The proxy init starts runs only as another user than root, and only as init starts it.
func TestEgressProxyRefusesArgumentsInitDoesNotGive(t *testing.T) {
	until := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for _, args := range [][]string{
		{"egress-proxy"},
		{"egress-proxy", "--network", "open", "--until", until},
		{"egress-proxy", "--network", "none", "--until", until, "--parent", "1"},
		{"egress-proxy", "--network", "open", "--until", "soon", "--parent", "1"},
		{"egress-proxy", "--network", "open", "--until", until, "--parent", "0"},
	} {
		code, stderr := computerd(t, 30*time.Second, args...)
		if code != 2 || !strings.Contains(stderr, "egress-proxy takes") {
			t.Errorf("computerd %q: exit %d, stderr %q; want 2 and the words egress-proxy takes", args, code, stderr)
		}
	}
}

func TestInitWithOwnNetworkMustStartAsRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("runs as root: init would drop this test's privileges; the drop is a live case")
	}
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	code, stderr := computerd(t, 30*time.Second, "init", "--own-network", "--user", "2510:2510", "--deadline", deadline)
	if code != 1 || !strings.Contains(stderr, "root") {
		t.Fatalf("init --own-network as uid %d: exit %d, stderr %q; want a refusal that says init must start as root", os.Geteuid(), code, stderr)
	}
}

// userns-init is only the child InitInUserNamespace starts: with no --started-in, or without --own-network among init's
// arguments, it refuses (2) before anything.
func TestUserNamespaceInitRefusesAnythingButTheChildsArguments(t *testing.T) {
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for _, args := range [][]string{
		{"userns-init", "--deadline", deadline, "--own-network", "--user", "2510:2510"},
		{"userns-init", "--started-in", "", "--deadline", deadline, "--own-network", "--user", "2510:2510"},
		{"userns-init", "--started-in", "net:[4026531840]", "--deadline", deadline, "--user", "2510:2510"},
	} {
		code, stderr := computerd(t, 30*time.Second, args...)
		if code != 2 || !strings.Contains(stderr, "userns-init") && !strings.Contains(stderr, "--own-network") {
			t.Errorf("computerd %q: exit %d, stderr %q; want 2, a refusal in words", args, code, stderr)
		}
	}
}

// probe --sockets lists the unix sockets with a path it can connect to and the TCP and UDP listeners of its network, the
// isolation fence's listings (no python3 in the image needed): a socket this test listens on under /tmp is among the
// first, and a TCP port it listens on among the second, held by this test's process, computerd's own program (this test
// binary is computerd here, the probe started again as itself); without --sockets there is neither list.
func TestProbeSocketsListsAPathSocketItCanConnectToAndTheListeners(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "probe-sockets-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	tcp, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tcp.Close()
	port := tcp.Addr().(*net.TCPAddr).Port
	code, stdout, stderr := computerdOut(t, 60*time.Second, "probe", "--sockets")
	if code != 0 {
		t.Fatalf("probe --sockets: exit %d, stderr %q", code, stderr)
	}
	var report struct {
		Sockets *struct {
			Sockets []struct {
				Path string `json:"path"`
				Type string `json:"type"`
			} `json:"sockets"`
			Incomplete []string `json:"incomplete"`
		} `json:"sockets"`
		Listeners *struct {
			Listeners []struct {
				Protocol  string `json:"protocol"`
				Port      int    `json:"port"`
				Owner     string `json:"owner"`
				Computerd bool   `json:"computerd"`
			} `json:"listeners"`
			Incomplete []string `json:"incomplete"`
		} `json:"listeners"`
	}
	if err := json.Unmarshal([]byte(stdout), &report); err != nil {
		t.Fatalf("probe --sockets wrote %q: %v", stdout, err)
	}
	found := false
	if report.Sockets != nil {
		for _, socket := range report.Sockets.Sockets {
			found = found || (socket.Path == path && socket.Type == "stream")
		}
	}
	if !found {
		t.Fatalf("probe --sockets wrote %q; want %s among its sockets, a stream one", stdout, path)
	}
	held := fmt.Sprintf("pid %d (", os.Getpid())
	listed := false
	if report.Listeners != nil {
		for _, one := range report.Listeners.Listeners {
			listed = listed || (one.Protocol == "tcp" && one.Port == port && strings.HasPrefix(one.Owner, held) && one.Computerd)
		}
	}
	if !listed {
		t.Fatalf("probe --sockets wrote %q; want tcp port %d among its listeners, held by %s...), computerd's", stdout, port, held)
	}
	code, stdout, _ = computerdOut(t, 30*time.Second, "probe")
	// The report's own keys: its dns search (port 53's listeners, always there) holds a "listeners" key of its own.
	var plain map[string]json.RawMessage
	if err := json.Unmarshal([]byte(stdout), &plain); err != nil {
		t.Fatalf("probe without --sockets wrote %q: %v", stdout, err)
	}
	if _, sockets := plain["sockets"]; code != 0 || sockets {
		t.Fatalf("probe without --sockets: exit %d, %q; want no sockets list", code, stdout)
	}
	if _, listeners := plain["listeners"]; listeners {
		t.Fatalf("probe without --sockets: %q; want no listeners list", stdout)
	}
}

func TestProbeListsTheLiveInterfacesOfItsNetwork(t *testing.T) {
	code, stdout, stderr := computerdOut(t, 30*time.Second, "probe")
	if code != 0 {
		t.Fatalf("probe: exit %d, stderr %s", code, stderr)
	}
	var report struct {
		Interfaces []string `json:"interfaces"`
	}
	if err := json.Unmarshal([]byte(stdout), &report); err != nil {
		t.Fatal(err)
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	// The live ones, up or addressed, in the kernel's order: a down interface with no address is quiet, not listed here.
	want := []string{}
	for _, iface := range ifaces {
		addrs, _ := iface.Addrs()
		if iface.Flags&net.FlagUp != 0 || len(addrs) > 0 {
			want = append(want, iface.Name)
		}
	}
	if strings.Join(report.Interfaces, ",") != strings.Join(want, ",") {
		t.Fatalf("probe interfaces %q, want this network's live %q", report.Interfaces, want)
	}
}

// probeListener listens on the IPv4 loopback and runs answer on each connection, closing it after.
func probeListener(t *testing.T, answer func(net.Conn)) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			answer(conn)
			_ = conn.Close()
		}
	}()
	return listener.Addr().String()
}

func TestProbePrintsOneJSONLineOfWhatAnsweredAndWhatOnlyAccepted(t *testing.T) {
	answers := probeListener(t, func(conn net.Conn) { _, _ = conn.Write([]byte("SSH-2.0-test\r\n")) })
	silent := probeListener(t, func(net.Conn) {})
	code, stdout, stderr := computerdOut(t, 30*time.Second, "probe", "--connect", answers, "--connect", silent)
	if code != 0 {
		t.Fatalf("probe: exit %d, stderr %q", code, stderr)
	}
	var report struct {
		UID      *int     `json:"uid"`
		GID      *int     `json:"gid"`
		Kernel   string   `json:"kernel"`
		Reached  []string `json:"reached"`
		Accepted []string `json:"accepted"`
		Results  []struct {
			Target   string `json:"target"`
			Protocol string `json:"protocol"`
			Outcome  string `json:"outcome"`
		} `json:"results"`
	}
	if err := json.Unmarshal([]byte(stdout), &report); err != nil || strings.Count(stdout, "\n") != 1 {
		t.Fatalf("probe wrote %q; want one JSON line (%v)", stdout, err)
	}
	if report.UID == nil || *report.UID != os.Getuid() || report.GID == nil || *report.GID != os.Getgid() || report.Kernel == "" {
		t.Fatalf("probe reported %+v; want this process's uid and gid and the kernel", report)
	}
	if len(report.Reached) != 1 || report.Reached[0] != answers {
		t.Fatalf("probe reached %q; want [%s]: only a target whose bytes came back is reached", report.Reached, answers)
	}
	if len(report.Accepted) != 1 || report.Accepted[0] != silent {
		t.Fatalf("probe accepted %q; want [%s]: a silent accept is recorded, not reached", report.Accepted, silent)
	}
	if len(report.Results) != 2 || report.Results[0].Outcome != "answered" || report.Results[1].Outcome != "accepted" || report.Results[1].Protocol != "any" {
		t.Fatalf("probe results %+v; want answered then accepted, each by its port's protocol", report.Results)
	}
}

func TestProbeTakesAUDPTargetAsHostPortSlashUDP(t *testing.T) {
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buffer := make([]byte, 512)
		n, from, err := conn.ReadFrom(buffer)
		if err != nil || n < 12 {
			return
		}
		_, _ = conn.WriteTo(append([]byte{buffer[0], buffer[1], 0x81, 0x80}, buffer[4:n]...), from)
	}()
	target := conn.LocalAddr().String() + "/udp"
	code, stdout, stderr := computerdOut(t, 30*time.Second, "probe", "--connect", target)
	if code != 0 {
		t.Fatalf("probe --connect %s: exit %d, stderr %q", target, code, stderr)
	}
	var report struct {
		Reached []string `json:"reached"`
	}
	if err := json.Unmarshal([]byte(stdout), &report); err != nil || len(report.Reached) != 1 || report.Reached[0] != target {
		t.Fatalf("probe wrote %q (%v); want %s reached", stdout, err, target)
	}
}

// The probe's interfaces are the live ones (up or addressed) alone; quiet lists the rest (down, no address, as a
// kernel's fallback tunnels are), and raised the quiet ones it could bring up as its user: none for a user with no
// CAP_NET_ADMIN, which every program of a computer's is.
func TestProbeReportsTheLiveInterfacesTheQuietOnesAndNoneItCouldRaise(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("as root the probe could raise an interface: the report's none is a non-root user's")
	}
	code, stdout, stderr := computerdOut(t, 30*time.Second, "probe")
	if code != 0 {
		t.Fatalf("probe: exit %d, stderr %q", code, stderr)
	}
	var report struct {
		Interfaces []string  `json:"interfaces"`
		Quiet      *[]string `json:"quiet"`
		Raised     *[]string `json:"raised"`
	}
	if err := json.Unmarshal([]byte(stdout), &report); err != nil {
		t.Fatalf("probe wrote %q: %v", stdout, err)
	}
	if report.Quiet == nil || report.Raised == nil {
		t.Fatalf("probe wrote %q; want quiet and raised, each a list", stdout)
	}
	if len(*report.Raised) != 0 {
		t.Fatalf("probe raised %v as uid %d; want none", *report.Raised, os.Geteuid())
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		addrs, _ := iface.Addrs()
		live := iface.Flags&net.FlagUp != 0 || len(addrs) > 0
		listed := strings.Contains(","+strings.Join(report.Interfaces, ",")+",", ","+iface.Name+",")
		quiet := strings.Contains(","+strings.Join(*report.Quiet, ",")+",", ","+iface.Name+",")
		if live != listed || live == quiet {
			t.Fatalf("%s (live %v): interfaces %v, quiet %v; want it in exactly the one its state says", iface.Name, live, report.Interfaces, *report.Quiet)
		}
	}
}

func TestProbeRefusesATargetThatIsNotHostAndPort(t *testing.T) {
	for _, args := range [][]string{
		{"probe", "--connect"},
		{"probe", "--connect", "example.com"},
		{"probe", "example.com:443"},
		{"probe", "--connect", "example.com:53/sctp"},
		{"probe", "--connect", "example.com:53/"},
	} {
		code, _, stderr := computerdOut(t, 30*time.Second, args...)
		if code != 2 || !strings.Contains(stderr, "host:port") {
			t.Errorf("computerd %q: exit %d, stderr %q; want exit 2 and a refusal in words", args, code, stderr)
		}
	}
}

// probe --diagnose tries its own fixed public targets and nothing else, so it is never run here (no test reaches past
// this machine); its checks are tested in internal/probe against this machine's own listeners. Here: it takes no other
// argument, and --connect beside it is refused.
func TestProbeDiagnoseTakesNoOtherArgument(t *testing.T) {
	for _, args := range [][]string{
		{"probe", "--diagnose", "--connect", "example.com:443"},
		{"probe", "--connect", "example.com:443", "--diagnose"},
		{"probe", "--diagnose", "example.com:443"},
		{"probe", "--diagnose", "--diagnose"},
	} {
		code, stdout, stderr := computerdOut(t, 30*time.Second, args...)
		if code != 2 || stdout != "" || !strings.Contains(stderr, "--diagnose") {
			t.Errorf("computerd %q: exit %d, stdout %q, stderr %q; want exit 2, nothing on stdout and a refusal that names --diagnose", args, code, stdout, stderr)
		}
	}
}

// attach takes its URL and token from the environment alone, refuses a missing or malformed one with 2, and stops with 3
// when the server refuses the token at the upgrade; no line it writes holds the token. (internal/attach tests the rest.)
func TestAttachReadsItsEnvironmentAndExitsAsItsWordsSay(t *testing.T) {
	token := "art_" + strings.Repeat("Ab", 21) + "c"
	t.Setenv("AGENTRUN_ATTACH_URL", "")
	t.Setenv("AGENTRUN_ATTACH_TOKEN", token)
	if code, stderr := computerd(t, 30*time.Second, "attach"); code != 2 || !strings.Contains(stderr, "AGENTRUN_ATTACH_URL") {
		t.Fatalf("with no URL: exit %d, %s", code, stderr)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token || r.URL.Path != "/v2/computers/attach" {
			t.Errorf("the upgrade %s with %d bytes of Authorization", r.URL.Path, len(r.Header.Get("Authorization")))
		}
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "the token is unknown", http.StatusUnauthorized)
	}))
	defer server.Close()
	t.Setenv("AGENTRUN_ATTACH_URL", "ws"+strings.TrimPrefix(server.URL, "http")+"/v2/computers/attach")
	t.Setenv("AGENTRUN_ATTACH_TOKEN", token[:len(token)-1])
	if code, stderr := computerd(t, 30*time.Second, "attach"); code != 2 || !strings.Contains(stderr, "AGENTRUN_ATTACH_TOKEN") || strings.Contains(stderr, token[:len(token)-1]) {
		t.Fatalf("with a short token: exit %d, %s", code, stderr)
	}
	// attach dials only while init listens: a listener stands in for it.
	socket := filepath.Join(t.TempDir(), "computerd.sock")
	initListener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer initListener.Close()
	t.Setenv(daemon.SocketEnv, socket)
	t.Setenv("AGENTRUN_ATTACH_TOKEN", token)
	code, _, stderr := computerdOut(t, 30*time.Second, "attach")
	if code != 3 || !strings.Contains(stderr, "refused the upgrade: 401 the token is unknown") || strings.Contains(stderr, token) {
		t.Fatalf("refused: exit %d, %s", code, stderr)
	}
}

// computerdIn runs main with args and stdin, and gives its exit code, stdout and stderr.
func computerdIn(t *testing.T, stdin string, args ...string) (int, string, string) {
	t.Helper()
	encoded, _ := json.Marshal(append([]string{"computerd"}, args...))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0])
	cmd.Env = append(os.Environ(), argsEnv+"="+string(encoded))
	cmd.Stdin = strings.NewReader(stdin)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode(), stdout.String(), stderr.String()
	}
	if err != nil {
		t.Fatal(err)
	}
	return 0, stdout.String(), stderr.String()
}

// pair against a running init: the code comes from stdin (never argv), init's own hello goes to the server, the token
// lands in the 0600 file and in no output; attach then reads that file and, refused, says to delete it; unpair deletes
// it and says how the owner removes the computer.
func TestPairAttachAndUnpairKeepTheTokenInItsFileAlone(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("runs as root: root's token file is /etc/agentrun/computer.token, which a test must not write")
	}
	token := "art_" + strings.Repeat("Zz_-", 10) + "Q0w"
	config := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", config)
	t.Setenv("AGENTRUN_ATTACH_TOKEN", "")
	// init stands in as a listener that answers hello (init itself starts here only with an empty bounding set).
	socket := filepath.Join(t.TempDir(), "computerd.sock")
	initListener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer initListener.Close()
	go func() {
		for {
			conn, err := initListener.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadString('\n')
			if strings.Contains(line, `"method":"hello"`) {
				_, _ = io.WriteString(conn, `{"jsonrpc":"2.0","id":1,"result":{"protocol":"0.2","version":"0.0.0-dev","os":"linux","kind":"linux","arch":"amd64","groups":["exec","files","processes"]}}`+"\n")
			}
			_ = conn.Close()
		}
	}()
	t.Setenv(daemon.SocketEnv, socket)
	var sent struct {
		Code  string         `json:"code"`
		Name  string         `json:"name"`
		Hello map[string]any `json:"hello"`
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v2/computers/pair":
			if err := json.NewDecoder(r.Body).Decode(&sent); err != nil {
				t.Error(err)
			}
			w.WriteHeader(http.StatusCreated)
			fmt.Fprintf(w, `{"computer":"cmp-8f2k3jq7m4xw9tnb","token":%q,"runs_refused":null}`, token)
		case "/v2/computers/attach":
			if r.Header.Get("Authorization") != "Bearer "+token {
				t.Errorf("the upgrade with %d bytes of Authorization", len(r.Header.Get("Authorization")))
			}
			http.Error(w, "no paired computer or hosted machine has this token", http.StatusUnauthorized)
		}
	}))
	defer server.Close()
	if code, _, stderr := computerdIn(t, "", "pair", server.URL, "K7PD-W3QX"); code != 2 || !strings.Contains(stderr, "the pairing code is read from stdin, never an argument") || sent.Code != "" {
		t.Fatalf("a code in argv: exit %d, %s", code, stderr)
	}
	code, stdout, stderr := computerdIn(t, "k7pd-w3qx\n", "pair", server.URL, "--name", "build-box")
	path := filepath.Join(config, "agentrun", "computer.token")
	attachURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/v2/computers/attach"
	if code != 0 || stdout != "computer: cmp-8f2k3jq7m4xw9tnb\nattach url: "+attachURL+"\ntoken file: "+path+"\n" || strings.Contains(stdout+stderr, token) {
		t.Fatalf("pair: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if sent.Code != "k7pd-w3qx" || sent.Name != "build-box" || sent.Hello["os"] != "linux" || sent.Hello["arch"] != "amd64" || sent.Hello["kind"] != "linux" || sent.Hello["protocol"] != "0.2" {
		t.Fatalf("the server was sent %+v", sent)
	}
	if info, err := os.Lstat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the token file: %v, %v", info, err)
	}
	t.Setenv("AGENTRUN_ATTACH_URL", attachURL)
	code, stdout, stderr = computerdIn(t, "", "attach")
	if code != 3 || !strings.Contains(stderr, "this machine's pairing was removed or revoked: delete "+path+" and pair again") || strings.Contains(stdout+stderr, token) {
		t.Fatalf("attach, refused: exit %d, %s", code, stderr)
	}
	code, stdout, stderr = computerdIn(t, "", "unpair")
	if _, err := os.Lstat(path); code != 0 || !errors.Is(err, os.ErrNotExist) || !strings.Contains(stdout, "the console's Computers page") {
		t.Fatalf("unpair: exit %d, %s %s (%v)", code, stdout, stderr, err)
	}
	if code, _, stderr := computerdIn(t, "", "unpair"); code != 1 || !strings.Contains(stderr, "no token file at "+path) {
		t.Fatalf("unpair again: exit %d, %s", code, stderr)
	}
}

// The public egress init is given reaches the proxy it starts: init's options make the proxy's config, whose arguments
// egress-proxy reads back into the options it serves, the gate among them; with none given, none at any step.
func TestInitGivesItsPublicEgressToTheProxyItStarts(t *testing.T) {
	deadline := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	gate := netip.MustParseAddrPort("192.0.2.40:8443")
	quiet := log.New(io.Discard, "", 0)
	for _, test := range []struct {
		args []string
		want netip.AddrPort
	}{
		{[]string{"--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "open", "--public-egress", "192.0.2.40:8443"}, gate},
		{[]string{"--deadline", deadline, "--user", "2510:2510", "--own-network", "--public-egress", "192.0.2.40:8443", "--network", "allow:example.com"}, gate},
		{[]string{"--deadline", deadline, "--user", "2510:2510", "--own-network", "--network", "open"}, netip.AddrPort{}},
	} {
		opts, ok := initOptionsOf(quiet, test.args)
		if !ok {
			t.Fatalf("initOptionsOf(%q) refused", test.args)
		}
		config := opts.proxyConfig()
		if config.PublicEgress != test.want || config.Network.String() != *argAfter(test.args, "--network") {
			t.Fatalf("%q: the proxy's config %+v; want the network as given and public egress %v", test.args, config, test.want)
		}
		config.Parent = 7
		read, err := egress.ProxyConfigOf(config.Args())
		if err != nil {
			t.Fatalf("%q: egress-proxy refuses %q: %v", test.args, config.Args(), err)
		}
		if served := read.Options(func(string) {}); served.PublicEgress != test.want || read.Network.String() != config.Network.String() {
			t.Fatalf("%q: egress-proxy serves public egress %v, network %s; want %v and %s", test.args, served.PublicEgress, read.Network, test.want, config.Network)
		}
	}
}

// argAfter is the value after flag in args.
func argAfter(args []string, flag string) *string {
	for i := range args[:len(args)-1] {
		if args[i] == flag {
			return &args[i+1]
		}
	}
	return nil
}

// port-in and port-out take their flags each once and nothing else (2); a port is a whole number from 1 to 65535, a
// socket one absolute path, a uid a number. port-in where a relay serves the socket already exits 0 at once, the first
// left serving; port-out where port-in does not serve the socket exits 3 (it takes the lock first, so it runs as root
// alone: as any other user, the lock directory under /run is refused, 4).
func TestPortRelaysTakeTheirArguments(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "p.sock")
	for _, args := range [][]string{
		{"port-in"},
		{"port-in", "--port", "8000"},
		{"port-in", "--port", "0", "--socket", socket},
		{"port-in", "--port", "8000", "--socket", "relative.sock"},
		{"port-in", "--port", "8000", "--port", "8001"},
		{"port-in", "--port", "8000", "--socket", socket, "--uid", "1"},
		{"port-out", "--port", "8000", "--socket", socket},
		{"port-out", "--port", "8000", "--socket", socket, "--uid", "x"},
		{"port-out", "--port", "70000", "--socket", socket, "--uid", "1"},
	} {
		if code, stderr := computerd(t, 30*time.Second, args...); code != 2 {
			t.Fatalf("computerd %q: exit %d, want 2; stderr: %s", args, code, stderr)
		}
	}
	held, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if code, stderr := computerd(t, 30*time.Second, "port-in", "--port", "8000", "--socket", socket); code != 0 || !strings.Contains(stderr, "serves") {
		t.Fatalf("port-in on a served socket: exit %d; stderr: %s", code, stderr)
	}
	if os.Getuid() == 0 {
		t.Skip("as root, port-out's lock directory is made: its refusals are the portrelay package's tests")
	}
	if code, stderr := computerd(t, 30*time.Second, "port-out", "--port", "8000", "--socket", socket, "--uid", strconv.Itoa(os.Getuid())); code != 4 {
		t.Fatalf("port-out as a user: exit %d, want 4; stderr: %s", code, stderr)
	}
}

// Two opens of a port something else in the machine listens on (the vendor's own service), overlapping: the first holds
// the port's lock while it waits for port-in, before it finds the port taken. A lock held is no relay serving, so the
// second never answers "served already" off it (which would hand the vendor's port to its tunnel): it waits for the
// first's outcome, then checks for itself. Both are refused.
func TestTwoOverlappingOpensOfAPortSomethingElseHoldsAreBothRefused(t *testing.T) {
	dir, err := os.MkdirTemp("", "po")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	was := portLockDir
	portLockDir = filepath.Join(dir, "locks")
	defer func() { portLockDir = was }()
	// The vendor's own service, on every address of the machine.
	vendor, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	defer vendor.Close()
	port := vendor.Addr().(*net.TCPAddr).Port
	socket := filepath.Join(dir, "p.sock")
	args := []string{"--port", strconv.Itoa(port), "--socket", socket, "--uid", strconv.Itoa(os.Getuid())}
	logger := log.New(io.Discard, "", 0)
	codes := make(chan int, 2)
	go func() { codes <- portOut(logger, args) }()
	// The first holds the lock, waiting for port-in's socket; the second starts while it does.
	time.Sleep(200 * time.Millisecond)
	go func() { codes <- portOut(logger, args) }()
	time.Sleep(300 * time.Millisecond)
	in, err := portrelay.ListenIn(socket)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	go func() { _ = portrelay.ServeIn(in, uint16(port), logger) }()
	for i := 0; i < 2; i++ {
		select {
		case code := <-codes:
			if code != 4 {
				t.Fatalf("an open of port %d, which the vendor's service holds: exit %d, want 4 (refused)", port, code)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("an open did not end")
		}
	}
	if _, err := os.Stat(filepath.Join(portLockDir, strconv.Itoa(port)+".serving")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused port is marked served: %v", err)
	}
}

func TestProbeListening(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0") // key-gate: loopback-rule private fixture bound only on loopback
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	check := func(want int) {
		t.Helper()
		code, _, stderr := computerdOut(t, 30*time.Second, "probe", "--listening", port)
		if code != want {
			t.Fatalf("exit %d, want %d: %s", code, want, stderr)
		}
	}
	check(0)
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	check(3)
}

func TestLoopbackPortOutCannotReuseAnExternalRelaysMark(t *testing.T) {
	dir := t.TempDir()
	was := portLockDir
	portLockDir = filepath.Join(dir, "locks")
	defer func() { portLockDir = was }()
	in, err := portrelay.ListenIn(filepath.Join(dir, "in"))
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	port := uint16(taken.Addr().(*net.TCPAddr).Port)
	lock, err := portrelay.Claim(portLockDir, port, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := portrelay.MarkServing(portLockDir, port); err != nil {
		t.Fatal(err)
	}
	args := []string{"--port", strconv.Itoa(int(port)), "--socket", in.Addr().String(), "--uid", strconv.Itoa(os.Getuid())}
	logger := log.New(io.Discard, "", 0)
	if code := portOut(logger, args); code != 0 {
		t.Fatalf("same mode should reuse the serving relay, exit %d", code)
	}
	if code := portOut(logger, append(args, "--loopback")); code != 4 {
		t.Fatalf("loopback must check the occupied port for itself, exit %d", code)
	}
}
