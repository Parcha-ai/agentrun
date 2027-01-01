package files

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// deepTree makes n nested directories in dir, each name long, a file f in each, by relative paths: past the longest path
// the system takes, as a tool that copies a folder into itself does.
func deepTree(t *testing.T, dir string, n int) {
	t.Helper()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	name := strings.Repeat("x", 250)
	for i := 0; i < n; i++ {
		if err := root.Mkdir(name, 0o755); err != nil {
			t.Fatal(err)
		}
		next, err := root.OpenRoot(name)
		if err != nil {
			t.Fatal(err)
		}
		_ = root.Close()
		root = next
		file, err := root.Create("f")
		if err != nil {
			t.Fatal(err)
		}
		_ = file.Close()
	}
	_ = root.Close()
}

// missedAll reads dir's listing to its end, by after, or by offset, and gives what every page missed.
func missedAll(t *testing.T, dir string, byOffset bool) (missed []MissedEntry, more int) {
	t.Helper()
	depth, read := MaxListDepth, []string{}
	for {
		params := ListParams{Path: dir, Depth: &depth}
		if byOffset {
			params.Offset = len(read)
		} else if len(read) > 0 {
			params.After = read[len(read)-1]
		}
		page, err := List(params)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range page.Entries {
			read = append(read, entry.Path)
		}
		if page.Missed != nil {
			missed = append(missed, page.Missed.Entries...)
			more += page.Missed.More
		}
		if !page.Truncated {
			return missed, more
		}
	}
}

func TestListNamesAnEntryWhosePathIsTooLong(t *testing.T) {
	dir := t.TempDir()
	deepTree(t, dir, 17)
	depth, at := MaxListDepth, dir
	for i := 0; i < 15; i++ {
		at = filepath.Join(at, strings.Repeat("x", 250))
	}
	page, err := List(ListParams{Path: at, Depth: &depth})
	if err != nil {
		t.Fatal(err)
	}
	if page.Missed == nil || len(page.Missed.Entries) == 0 {
		t.Fatalf("nothing missed among %d entries", len(page.Entries))
	}
	for _, one := range page.Missed.Entries {
		if one.Why != missedTooLong || len(one.Path) < 4096 || !strings.HasPrefix(one.Path, at+"/") {
			t.Fatalf("missed %d bytes, why %s", len(one.Path), one.Why)
		}
	}
	write(t, filepath.Join(dir, "short", "a"))
	if page, err = List(ListParams{Path: filepath.Join(dir, "short")}); err != nil || page.Missed != nil {
		t.Fatalf("a folder read whole missed %v, %v", page.Missed, err)
	}
}

// A directory read on one page and shut before the next, which starts inside it, is missed on that one: what it still
// holds is on no page. So is what holds it, where that is shut.
func TestListMissesADirectoryShutBetweenTwoPages(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads every directory")
	}
	for _, shut := range []struct {
		at, missed string
		mode       os.FileMode
	}{{"d", "d", 0}, {"d", "d/in", 0o600}, {"d/in", "d/in", 0}} {
		dir := t.TempDir()
		for i := 0; i < MaxListEntries+10; i++ {
			write(t, filepath.Join(dir, "d", "in", fmt.Sprintf("f%05d", i)))
		}
		write(t, filepath.Join(dir, "e"))
		depth := MaxListDepth
		page, err := List(ListParams{Path: dir, Depth: &depth})
		if err != nil || !page.Truncated || page.Missed != nil {
			t.Fatalf("the first page: %v, missed %+v", err, page.Missed)
		}
		at := filepath.Join(dir, shut.at)
		if err := os.Chmod(at, shut.mode); err != nil {
			t.Fatal(err)
		}
		next, err := List(ListParams{Path: dir, Depth: &depth, After: page.Entries[len(page.Entries)-1].Path})
		_ = os.Chmod(at, 0o755)
		if err != nil || next.Truncated || len(next.Entries) != 1 {
			t.Fatalf("the second page: %d entries, %v", len(next.Entries), err)
		}
		want := MissedEntry{Path: filepath.Join(dir, shut.missed), Dir: true, Why: missedDenied}
		if next.Missed == nil || len(next.Missed.Entries) != 1 || next.Missed.Entries[0] != want {
			t.Fatalf("%s shut: missed %+v, not %+v", shut.at, next.Missed, want)
		}
	}
}

// Wherever a page ends, each directory that can't be read is missed on one page alone: the first are named, the rest counted.
func TestListMissesEachUnreadableDirectoryOnce(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads every directory")
	}
	dir := t.TempDir()
	want := 0
	for i := 0; i < 2*MaxListEntries+100; i++ {
		at := filepath.Join(dir, string([]byte{'a' + byte(i/676), 'a' + byte(i/26%26), 'a' + byte(i%26)}))
		if err := os.Mkdir(at, 0o755); err != nil {
			t.Fatal(err)
		}
		// Both sides of each page's end.
		if i%MaxListEntries < 2 || i%MaxListEntries > MaxListEntries-3 {
			if err := os.Chmod(at, 0); err != nil {
				t.Fatal(err)
			}
			want++
		}
	}
	for _, byOffset := range []bool{false, true} {
		missed, more := missedAll(t, dir, byOffset)
		seen := map[string]bool{}
		for _, one := range missed {
			if seen[one.Path] || one.Why != missedDenied || !one.Dir {
				t.Fatalf("by offset %v: %+v", byOffset, one)
			}
			seen[one.Path] = true
		}
		if len(missed) != want || more != 0 {
			t.Fatalf("by offset %v: %d missed and %d more, not %d", byOffset, len(missed), more, want)
		}
	}
	for i := 0; i < 30; i++ {
		if err := os.Mkdir(filepath.Join(dir, "aaa-"+string(rune('a'+i%26))+string(rune('a'+i/26))), 0); err != nil {
			t.Fatal(err)
		}
	}
	depth := MaxListDepth
	page, err := List(ListParams{Path: dir, Depth: &depth})
	if err != nil || page.Missed == nil || len(page.Missed.Entries) != maxMissed || page.Missed.More == 0 {
		t.Fatalf("missed %+v, %v", page.Missed, err)
	}
}
