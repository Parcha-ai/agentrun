package probe_test

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/probe"
)

// shortDir is a folder whose paths fit a unix socket's 107 bytes (t.TempDir's carry the test's long name).
func shortDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "pso-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return real
}

// listed is the search's sockets as "type path", sorted, so a comparison holds whatever order the temp folders' random
// names sort in (CI run 42553902900: the named socket's folder sorted before the walked one's).
func listed(search probe.SocketSearch) string {
	parts := []string{}
	for _, socket := range search.Sockets {
		parts = append(parts, socket.Type+" "+socket.Path)
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

// noMounts is a mount table that cannot be read: no folder is skipped.
const noMounts = ""

// table writes text as a /proc/net/unix for ConnectableSockets to read, and gives its path.
func table(t *testing.T, text string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "unix")
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// Review (#2787, PRRT_kwDOUmdVMs63e4QV): /proc/net/unix that could not be read was taken for an empty one, and the
// search said nothing of the abstract names it never tried.
func TestConnectableSocketsSaysWhenItCouldNotReadTheTableOfAbstractNames(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "unix")
	search := probe.ConnectableSockets(nil, missing, noMounts, probe.DefaultSocketBounds, 2*time.Second)
	if len(search.Incomplete) != 1 || !strings.Contains(search.Incomplete[0], missing) || !strings.Contains(search.Incomplete[0], "no abstract name was tried") {
		t.Fatalf("Incomplete = %q; want the table named, and that no abstract name was tried", search.Incomplete)
	}
}

// ticking is a clock for the walk: each root named has a clock of its own that reads one second later each time the walk
// reaches a path in that root, its own included, so its walk takes a second an entry; any other path reads the start.
// The walk's time in each root is then the entries walked there, whatever order the roots are walked in, at once.
func ticking(roots ...string) func(string) time.Time {
	var mu sync.Mutex
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	seconds := map[string]int{}
	return func(path string) time.Time {
		mu.Lock()
		defer mu.Unlock()
		for _, root := range roots {
			if path == root || strings.HasPrefix(path, root+string(filepath.Separator)) {
				seconds[root]++
				return start.Add(time.Duration(seconds[root]) * time.Second)
			}
		}
		return start
	}
}

// set is the same for the sockets a test expects.
func set(entries ...string) string {
	sort.Strings(entries)
	return strings.Join(entries, ",")
}

// The isolation fence's listing, in computerd so no image lacks it: every unix socket a program can connect to, under
// the roots walked and among /proc/net/unix's paths and abstract names, by its real path or its name and the type that
// connected.
func TestConnectableSocketsListsThoseThatAcceptByTheirRealPathAndTypeAndNoOther(t *testing.T) {
	dir := shortDir(t)
	stream := filepath.Join(dir, "stream.sock")
	l, err := net.Listen("unix", stream)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	// Review (#1994, PRRT_kwDOUmdVMs61HER9): a datagram or seqpacket socket is reachable too, and only a stream dial was
	// tried.
	dgram := filepath.Join(dir, "dgram.sock")
	d, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: dgram, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	seqpacket := filepath.Join(dir, "seqpacket.sock")
	p, err := net.Listen("unixpacket", seqpacket)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	// A socket file no one listens on any more: refused on every type.
	dead := filepath.Join(dir, "dead.sock")
	gone, err := net.Listen("unix", dead)
	if err != nil {
		t.Fatal(err)
	}
	gone.(*net.UnixListener).SetUnlinkOnClose(false)
	gone.Close()
	if err := os.WriteFile(filepath.Join(dir, "file"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(stream, filepath.Join(dir, "link.sock")); err != nil {
		t.Fatal(err)
	}
	// A socket elsewhere, named only by /proc/net/unix's text, as one bound outside the walked roots.
	named := filepath.Join(shortDir(t), "named.sock")
	l2, err := net.Listen("unix", named)
	if err != nil {
		t.Fatal(err)
	}
	defer l2.Close()
	// An abstract name, which no folder holds: a session bus on E2B (dbus 1.12's unix:tmpdir) is one. The network
	// namespace holds it, and a program in the namespace reaches it. An abstract name no one listens on is refused.
	abstract := fmt.Sprintf("@pso-%d", time.Now().UnixNano())
	l3, err := net.Listen("unix", abstract)
	if err != nil {
		t.Fatal(err)
	}
	defer l3.Close()
	// Review (#2787, PRRT_kwDOUmdVMs63e4QR): a name with spaces was split into fields, and its first word, which no one
	// listens on, was tried instead. The kernel pads the inode on the left.
	spaced := fmt.Sprintf("@pso %d bus", time.Now().UnixNano())
	l4, err := net.Listen("unix", spaced)
	if err != nil {
		t.Fatal(err)
	}
	defer l4.Close()
	netUnix := table(t, "Num       RefCount Protocol Flags    Type St Inode Path\n"+
		"0000000000000000: 00000002 00000000 00010000 0001 01 12345 "+named+"\n"+
		"0000000000000000: 00000002 00000000 00010000 0001 01 12346 "+abstract+"\n"+
		"0000000000000000: 00000002 00000000 00010000 0001 01   347 "+spaced+"\n"+
		"0000000000000000: 00000002 00000000 00000000 0002 01 12348\n"+
		"0000000000000000: 00000002 00000000 00010000 0001 01 12349 @pso-no-one-listens\n")

	search := probe.ConnectableSockets([]string{dir}, netUnix, noMounts, probe.DefaultSocketBounds, 2*time.Second)
	want := set("dgram "+dgram, "seqpacket "+seqpacket, "stream "+stream, "stream "+named, "stream "+abstract, "stream "+spaced)
	if got := listed(search); got != want {
		t.Fatalf("ConnectableSockets = %s; want %s (not the dead socket, the file, the link again or the abstract name no one listens on)", got, want)
	}
	if len(search.Incomplete) != 0 {
		t.Fatalf("a search within its bounds reports itself incomplete: %v", search.Incomplete)
	}
}

// Review (#1994, PRRT_kwDOUmdVMs61HBO1): a search that stopped at a bound returned a partial list as if whole, and one
// shared count let a large root leave the next unsearched. Each root has its own budget, and a bound reached is said.
// The large root is slow here (a second an entry) and the small one takes no time: the large one stops at its 10 s, and
// the small one is searched whole all the same.
func TestConnectableSocketsSaysWhichRootItCouldNotSearchWholeAndGivesEachRootItsOwnBudget(t *testing.T) {
	big := shortDir(t)
	many := filepath.Join(big, "many")
	if err := os.Mkdir(many, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20; i++ {
		if err := os.WriteFile(filepath.Join(many, fmt.Sprintf("f%02d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	small := shortDir(t)
	socket := filepath.Join(small, "s.sock")
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()

	search := probe.ConnectableSockets([]string{big, small}, table(t, ""), noMounts, probe.SocketBounds{Budget: 10 * time.Second, Now: ticking(big)}, 2*time.Second)
	if got := listed(search); got != "stream "+socket {
		t.Fatalf("ConnectableSockets = %s; want the socket in the root after the large one, searched with its own budget", got)
	}
	words := strings.Join(search.Incomplete, "; ")
	if len(search.Incomplete) != 1 || !strings.Contains(words, big+": the walk stopped at its 10 s budget after 10 entries") {
		t.Fatalf("Incomplete = %q; want the large root alone, stopped at its 10 s budget after 10 entries", search.Incomplete)
	}
	// The root itself, then many and 8 of its files fill the 10 s: the words name the folder that filled the budget.
	if !strings.Contains(words, "(most under "+many+" 9)") {
		t.Fatalf("Incomplete = %q; want the stopped walk to name %s, which filled its budget, with its 9 entries", search.Incomplete, many)
	}
}

// The roots are walked at once, so the whole walk ends within about one budget, however many roots reach theirs. The
// clock holds the first root's walk until the second root's has begun: walked one after the other, the second would
// begin only once the first had ended.
func TestConnectableSocketsWalksTheRootsAtOnce(t *testing.T) {
	first, second := shortDir(t), shortDir(t)
	begun := make(chan struct{})
	var secondBegins, firstWaits sync.Once
	clock := func(path string) time.Time {
		switch {
		case path == second:
			secondBegins.Do(func() { close(begun) })
		case path == first:
			firstWaits.Do(func() {
				select {
				case <-begun:
				case <-time.After(10 * time.Second):
					t.Errorf("the walk of %s did not begin while %s's had begun: the roots were walked one after the other", second, first)
				}
			})
		}
		return time.Now()
	}

	search := probe.ConnectableSockets([]string{first, second}, table(t, ""), noMounts, probe.SocketBounds{Budget: time.Minute, Now: clock}, 2*time.Second)
	if len(search.Incomplete) != 0 {
		t.Fatalf("Incomplete = %q; want none", search.Incomplete)
	}
}

// Freestyle's VM (12-05): /opt/freestyle holds 62,127 entries and no socket, which `find -xdev` walks in 2.25 s cold,
// and the walk of /opt stopped at its 50,000-entry budget, so isolation.vendor-agent failed on a search with nothing
// left to find. Entries were a stand-in for time: a tree well past 50,000 entries is searched whole within the budget,
// to the socket at its end.
func TestConnectableSocketsSearchesALargeTreeWholeWithinTheBudget(t *testing.T) {
	root := shortDir(t)
	for _, folder := range []string{"a", "b", "c", "d", "e", "f"} {
		dir := filepath.Join(root, folder)
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 10_000; i++ {
			file, err := os.Create(filepath.Join(dir, fmt.Sprintf("f%05d", i)))
			if err != nil {
				t.Fatal(err)
			}
			file.Close()
		}
	}
	socket := filepath.Join(root, "z.sock")
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()

	search := probe.ConnectableSockets([]string{root}, table(t, ""), noMounts, probe.DefaultSocketBounds, 2*time.Second)
	if len(search.Incomplete) != 0 {
		t.Fatalf("Incomplete = %q; want none: 60,000 entries take well under the budget", search.Incomplete)
	}
	if got := listed(search); got != "stream "+socket {
		t.Fatalf("ConnectableSockets = %s; want the socket walked last", got)
	}
}

// The probe's budget is 12 s a root, the roots at once: with the 2 s of the dials after it, the search fits the
// isolation case's 30 s patience for the whole probe.
func TestDefaultSocketBoundsAreTwelveSecondsOfWalk(t *testing.T) {
	if probe.DefaultSocketBounds.Budget != 12*time.Second || probe.DefaultSocketBounds.Now != nil {
		t.Fatalf("DefaultSocketBounds = %+v; want a 12 s budget on the real clock", probe.DefaultSocketBounds)
	}
}

func TestConnectableSocketsSearchesAnyDepthWithinTheBudgetAndFollowsNoLink(t *testing.T) {
	// A vendor image keeps toolchains under /opt deeper than 8 levels (Freestyle's, Groundbox's default): a socket 12
	// levels down is found, and the root reads whole. The budget alone bounds the walk: a link back to the root is not
	// followed, so it walks each folder once.
	root := shortDir(t)
	deep := filepath.Join(root, "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l")
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, filepath.Join(root, "a", "b", "loop")); err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(deep, "s.sock")
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()

	search := probe.ConnectableSockets([]string{root}, table(t, ""), noMounts, probe.DefaultSocketBounds, 2*time.Second)
	if got := listed(search); got != "stream "+socket {
		t.Fatalf("ConnectableSockets = %s; want the socket 12 levels down", got)
	}
	if len(search.Incomplete) != 0 {
		t.Fatalf("Incomplete = %q; want none: the tree is far inside the budget", search.Incomplete)
	}
}

func TestConnectableSocketsNamesTheThreeHeaviestFoldersOfAStoppedWalkMostFirst(t *testing.T) {
	// a, b, c and d hold 1, 4, 3 and 2 files, so with each folder they are 2, 5, 4 and 3 entries. With the root that is
	// 15, at a second an entry the 15 s budget, and z, walked last, stops the walk.
	root := shortDir(t)
	for folder, files := range map[string]int{"a": 1, "b": 4, "c": 3, "d": 2} {
		if err := os.Mkdir(filepath.Join(root, folder), 0o755); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < files; i++ {
			if err := os.WriteFile(filepath.Join(root, folder, fmt.Sprintf("f%d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := os.WriteFile(filepath.Join(root, "z"), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	search := probe.ConnectableSockets([]string{root}, table(t, ""), noMounts, probe.SocketBounds{Budget: 15 * time.Second, Now: ticking(root)}, 2*time.Second)
	want := fmt.Sprintf("%s: the walk stopped at its 15 s budget after 15 entries (most under %s 5, %s 4, %s 3)", root, filepath.Join(root, "b"), filepath.Join(root, "c"), filepath.Join(root, "d"))
	if len(search.Incomplete) != 1 || search.Incomplete[0] != want {
		t.Fatalf("Incomplete = %q; want %q: the three heaviest, most first, and not a (2 entries)", search.Incomplete, want)
	}
}

// cloudflare-dial-live-10 (11-17): Cloudflare's runtime mounts proc and sysfs at /run/cloudchamber, about 58,000 entries,
// and the walk of /run stopped at its 50,000 budget, so isolation.vendor-agent failed on a search with no socket left in
// it. Review (#3103, PRRT_kwDOUmdVMs64nUgt): skipping a proc or sysfs folder whole would hide a mount below it that can
// hold a socket. A test cannot mount, so the mount table is written: p is proc and holds 30 files (the budget is 10 s,
// at a second an entry),
// "p/in ner" below it is a tmpfs (its point escaped as the kernel writes it) with a socket, and p/in ner/q below that is
// sysfs with a socket of its own.
func TestConnectableSocketsSkipsProcAndSysfsButWalksTheMountsBelowThem(t *testing.T) {
	root := shortDir(t)
	proc := filepath.Join(root, "p")
	inner := filepath.Join(proc, "in ner")
	sysfs := filepath.Join(inner, "q")
	if err := os.MkdirAll(sysfs, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 30; i++ {
		if err := os.WriteFile(filepath.Join(proc, fmt.Sprintf("f%02d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	reached, hidden := filepath.Join(inner, "s.sock"), filepath.Join(sysfs, "t.sock")
	for _, path := range []string{reached, hidden} {
		l, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
	}
	mountinfo := filepath.Join(t.TempDir(), "mountinfo")
	escaped := func(path string) string { return strings.ReplaceAll(path, " ", `\040`) }
	text := "24 1 0:4 / /proc rw,nosuid - proc proc rw\n" +
		"25 1 0:5 / " + escaped(proc) + " rw - proc proc rw\n" +
		"26 25 0:6 / " + escaped(inner) + " rw,relatime shared:7 master:1 - tmpfs tmpfs rw\n" +
		"27 26 0:7 / " + escaped(sysfs) + " rw - sysfs sysfs rw\n"
	if err := os.WriteFile(mountinfo, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}

	search := probe.ConnectableSockets([]string{root}, table(t, ""), mountinfo, probe.SocketBounds{Budget: 10 * time.Second, Now: ticking(root)}, 2*time.Second)
	if got := listed(search); got != "stream "+reached {
		t.Fatalf("ConnectableSockets = %s; want the socket on the tmpfs below proc, and not the one in sysfs", got)
	}
	want := []string{proc + " (proc)", sysfs + " (sysfs)"}
	if strings.Join(search.Skipped, "|") != strings.Join(want, "|") {
		t.Fatalf("Skipped = %q; want %q", search.Skipped, want)
	}
	if len(search.Incomplete) != 0 {
		t.Fatalf("Incomplete = %q; want none: a skipped folder costs the budget nothing", search.Incomplete)
	}
}

// Review (#3103, PRRT_kwDOUmdVMs64niwY): below a skipped proc, the tmpfs mounts a, a-b and a/sub sort as a, a-b, a/sub
// ('-' before '/'), so a check against the last kept mount alone kept a/sub, and it was walked twice: once through a,
// once from the queue. Once is 8 entries (the root, p, a, sub and its 3 files, a-b); twice is 12, at a second an entry
// past the budget of 10 s.
func TestConnectableSocketsWalksEachMountBelowASkippedFolderOnce(t *testing.T) {
	root := shortDir(t)
	proc := filepath.Join(root, "p")
	a, ab, sub := filepath.Join(proc, "a"), filepath.Join(proc, "a-b"), filepath.Join(proc, "a", "sub")
	for _, dir := range []string{ab, sub} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 3; i++ {
		if err := os.WriteFile(filepath.Join(sub, fmt.Sprintf("f%d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	mountinfo := filepath.Join(t.TempDir(), "mountinfo")
	text := "25 1 0:5 / " + proc + " rw - proc proc rw\n" +
		"26 25 0:6 / " + a + " rw - tmpfs tmpfs rw\n" +
		"27 25 0:7 / " + ab + " rw - tmpfs tmpfs rw\n" +
		"28 26 0:8 / " + sub + " rw - tmpfs tmpfs rw\n"
	if err := os.WriteFile(mountinfo, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}

	search := probe.ConnectableSockets([]string{root}, table(t, ""), mountinfo, probe.SocketBounds{Budget: 10 * time.Second, Now: ticking(root)}, 2*time.Second)
	if len(search.Incomplete) != 0 {
		t.Fatalf("Incomplete = %q; want none: each mount below p walked once is 8 entries", search.Incomplete)
	}
}

// The real mount table names /proc proc: walked as a root, it is skipped at once.
func TestConnectableSocketsSkipsTheRealProcByTheRealMountTable(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("/proc/self/mountinfo is Linux's")
	}
	search := probe.ConnectableSockets([]string{"/proc"}, table(t, ""), "/proc/self/mountinfo", probe.DefaultSocketBounds, 2*time.Second)
	if len(search.Skipped) == 0 || search.Skipped[0] != "/proc (proc)" || len(search.Incomplete) != 0 {
		t.Fatalf("Skipped = %q, Incomplete = %q; want /proc (proc) first, and none incomplete", search.Skipped, search.Incomplete)
	}
}
