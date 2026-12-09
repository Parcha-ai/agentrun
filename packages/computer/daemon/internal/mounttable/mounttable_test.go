package mounttable

import (
	"os"
	"path/filepath"
	"testing"
)

// Each mount point by its real path, its octal escapes undone, with the type of the mount on top there; nil when the
// table can't be read.
func TestReadNamesEachMountPointWithTheTypeOnTop(t *testing.T) {
	table := filepath.Join(t.TempDir(), "mountinfo")
	lines := "" +
		"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n" +
		"25 22 0:21 / /run rw,nosuid,nodev shared:5 - tmpfs tmpfs rw,mode=755\n" +
		"90 25 0:50 / /run/user/1000 rw,nosuid,nodev shared:40 - tmpfs tmpfs rw,mode=700\n" +
		"91 25 0:51 / /run/agentrun\\040view/disk rw,nosuid,nodev - fuse.archil archil rw\n" +
		"92 25 0:52 / /run/over rw shared:41 - tmpfs tmpfs rw\n" +
		"93 92 0:53 / /run/over rw shared:42 - fuse.sshfs host:/ rw\n"
	if err := os.WriteFile(table, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	got := Read(table)
	want := map[string]string{"/": "ext4", "/run": "tmpfs", "/run/user/1000": "tmpfs", "/run/agentrun view/disk": "fuse.archil", "/run/over": "fuse.sshfs"}
	if len(got) != len(want) {
		t.Fatalf("Read: %v; want %v", got, want)
	}
	for point, kind := range want {
		if got[point] != kind {
			t.Errorf("%s: %q; want %q", point, got[point], kind)
		}
	}
	if Read(filepath.Join(t.TempDir(), "none")) != nil {
		t.Error("an unreadable table is nil")
	}
}
