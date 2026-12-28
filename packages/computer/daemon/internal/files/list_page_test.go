package files

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// listAll reads dir's whole listing page by page, each asked for as next says from what was read so far.
func listAll(t *testing.T, dir string, next func(read []string) ListParams) []string {
	t.Helper()
	depth, read := MaxListDepth, []string{}
	for pages := 0; pages < 50; pages++ {
		params := ListParams{}
		if len(read) > 0 {
			params = next(read)
		}
		params.Path, params.Depth = dir, &depth
		page, err := List(params)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range page.Entries {
			read = append(read, entry.Path)
		}
		if !page.Truncated {
			return read
		}
	}
	t.Fatal("the listing had no last page")
	return nil
}

func write(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func byAfter(read []string) ListParams { return ListParams{After: read[len(read)-1]} }

// A listing paged by after gives what one paged by offset gives, in its order, wherever a page ends: names that sort
// around the separator ("a", "a-b", "a.b" beside what "a" holds) included.
func TestListPagedByAfterIsTheListingPagedByOffset(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 700; i++ {
		for _, at := range []string{"a/%03d.txt", "a-b/%03d/deep.txt", "a.b/%03d.txt", "a/a/%03d", "z%03d"} {
			write(t, filepath.Join(dir, fmt.Sprintf(at, i)))
		}
	}
	byOffset := listAll(t, dir, func(read []string) ListParams { return ListParams{Offset: len(read)} })
	if len(byOffset) != 700*6+4 {
		t.Fatalf("%d entries by offset", len(byOffset))
	}
	if got := listAll(t, dir, byAfter); !reflect.DeepEqual(got, byOffset) {
		t.Fatalf("%d entries by after, %d by offset", len(got), len(byOffset))
	}
	// Each entry as the last one read: a page starts at the one after it.
	for i := 0; i < len(byOffset)-1; i += 37 {
		depth := MaxListDepth
		page, err := List(ListParams{Path: dir, Depth: &depth, After: byOffset[i]})
		if err != nil || len(page.Entries) == 0 || page.Entries[0].Path != byOffset[i+1] {
			t.Fatalf("after %s: %v, %v; want %s first", byOffset[i], page.Entries[:min(1, len(page.Entries))], err, byOffset[i+1])
		}
	}
}

// The last entry read, gone before the next page is asked for, loses nothing that is still there.
func TestListAfterAnEntryThatIsGone(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 2500; i++ {
		write(t, filepath.Join(dir, fmt.Sprintf("d%02d/%04d", i/100, i)))
	}
	whole := listAll(t, dir, byAfter)
	got := listAll(t, dir, func(read []string) ListParams {
		last := read[len(read)-1]
		if err := os.RemoveAll(last); err != nil {
			t.Fatal(err)
		}
		return ListParams{After: last}
	})
	if !reflect.DeepEqual(got, whole) {
		t.Fatalf("%d entries, want %d", len(got), len(whole))
	}
}

// after names an entry below the listed directory, or the call is refused.
func TestListAfterRefusesAPathOutsideTheDirectory(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "in/a"))
	for _, after := range []string{dir, filepath.Dir(dir), dir + "-beside/a", "in/a"} {
		if _, err := List(ListParams{Path: filepath.Join(dir), After: after}); err == nil {
			t.Errorf("after %q was taken", after)
		}
	}
}

// Reading a folder page by page costs its entries once: the walk opens no directory again that a page before finished.
func BenchmarkListPages(b *testing.B) {
	for _, files := range []int{20_000, 100_000, 200_000} {
		dir := b.TempDir()
		for i := 0; i < files; i++ {
			at := filepath.Join(dir, fmt.Sprintf("node_modules/p%05d/lib", i/20))
			if i%20 == 0 {
				_ = os.MkdirAll(at, 0o755)
			}
			_ = os.WriteFile(filepath.Join(at, fmt.Sprintf("%02d.js", i%20)), []byte("x"), 0o644)
		}
		b.Run(fmt.Sprint(files), func(b *testing.B) {
			for range b.N {
				depth, after := MaxListDepth, ""
				for {
					page, err := List(ListParams{Path: dir, Depth: &depth, After: after})
					if err != nil {
						b.Fatal(err)
					}
					if !page.Truncated {
						break
					}
					after = page.Entries[len(page.Entries)-1].Path
				}
			}
		})
	}
}
