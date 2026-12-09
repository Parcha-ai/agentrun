// Package mounttable reads the kernel's mount table (/proc/self/mountinfo) without going into any mount: what is mounted
// where, and of what type, so a walk can tell a mount point it should not cross (a FUSE or network disk, the kernel's
// own views) from its path alone, never calling into a filesystem that might not answer.
package mounttable

import (
	"os"
	"strings"
)

// Read is the mount table at path (/proc/self/mountinfo's form): each mount point, by its path, with the type of
// the mount on top there. nil when it cannot be read: then no folder is skipped.
func Read(path string) map[string]string {
	text, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	mounts := map[string]string{}
	for _, line := range strings.Split(string(text), "\n") {
		fields := strings.Fields(line)
		for i := 6; i+1 < len(fields); i++ {
			if fields[i] == "-" && len(fields) > 4 {
				mounts[unescape(fields[4])] = fields[i+1] // a later line is mounted over an earlier one
				break
			}
		}
	}
	return mounts
}

// unescape undoes the kernel's octal escapes of a mount point (\040 a space, \011 a tab, \012 a newline, \134 a
// backslash).
func unescape(path string) string {
	for _, pair := range [][2]string{{`\040`, " "}, {`\011`, "\t"}, {`\012`, "\n"}, {`\134`, `\`}} {
		path = strings.ReplaceAll(path, pair[0], pair[1])
	}
	return path
}
