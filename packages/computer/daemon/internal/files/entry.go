// Copyright 2023 FoundryLabs, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// From e2b-dev/infra@ff3922213f02 packages/shared/pkg/filesystem/entry.go (GetEntryInfoWithResolver, getEntryType,
// getBase), packages/envd/internal/services/filesystem/utils.go (entryInfo) and dir.go (ListDir, followSymlink,
// checkIfDirectory, walkDir). Changed for the open platform: a symlink is reported as one, with its target as written,
// unless the caller follows it; the mode keeps setuid, setgid and sticky; uid and gid are numbers, not looked-up
// names; no xattr metadata; a listing has an offset and stops at an entry and byte cap, saying it was cut.

package files

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

// Entry is what files.stat answers, and each row of files.list (with the path).
type Entry struct {
	Path    string  `json:"path,omitempty"`
	Type    string  `json:"type"`
	Size    int64   `json:"size"`
	Mode    uint32  `json:"mode"`
	MtimeMs int64   `json:"mtimeMs"`
	CtimeMs float64 `json:"ctimeMs,omitempty"`
	UID     uint32  `json:"uid"`
	GID     uint32  `json:"gid"`
	Target  string  `json:"target,omitempty"`
}

type StatParams struct {
	Path   string `json:"path"`
	Follow bool   `json:"follow,omitempty"`
}

type ListParams struct {
	Path   string `json:"path"`
	Depth  *int   `json:"depth,omitempty"`
	Offset int    `json:"offset,omitempty"`
	After  string `json:"after,omitempty"`
}

type ListResult struct {
	Entries   []Entry `json:"entries"`
	Truncated bool    `json:"truncated"`
	Missed    *Missed `json:"missed,omitempty"`
}

// Missed is what a listing could not read between its entries: the first by name, the rest counted. Each is on one page
// alone, but a directory a page ended inside may be on the next one too. What was gone by the time it was read is none of it.
type Missed struct {
	Entries []MissedEntry `json:"entries"`
	More    int           `json:"more,omitempty"`
}

// MissedEntry is an entry that could not be read, so it is not listed, or a directory whose names could not all be read,
// listed or not; Path is as an Entry's.
type MissedEntry struct {
	Path string `json:"path"`
	Dir  bool   `json:"dir"`
	Why  string `json:"why"`
}

// Why an entry is missed: this user may not read it, its path is longer than the system takes, or anything else, such as
// an input or output error, or a mount whose server is gone.
const (
	missedDenied  = "denied"
	missedTooLong = "too_long"
	missedFault   = "fault"
)

const (
	// maxMissed is how many missed entries one files.list names.
	maxMissed = 20
	// maxMissedBytes keeps their names, in JSON, inside a line beside maxListBytes.
	maxMissedBytes = 64 << 10
)

// missedWhy says why err kept an entry from being read; "" where the entry is gone.
func missedWhy(err error) string {
	switch {
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		return ""
	case errors.Is(err, fs.ErrPermission):
		return missedDenied
	case errors.Is(err, syscall.ENAMETOOLONG):
		return missedTooLong
	}
	return missedFault
}

func (missed *Missed) add(entry MissedEntry, budget *int) {
	data, _ := json.Marshal(entry)
	if len(missed.Entries) == maxMissed || len(data)+1 > *budget {
		missed.More++
		return
	}
	*budget -= len(data) + 1
	missed.Entries = append(missed.Entries, entry)
}

// entryOf describes info, found at path. A symlink's target is read from path.
func entryOf(path string, info fs.FileInfo) Entry {
	entry := Entry{Type: typeOf(info.Mode()), Size: info.Size(), Mode: uint32(info.Mode().Perm()), MtimeMs: info.ModTime().UnixMilli()}
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		entry.Mode = st.Mode & 0o7777
		entry.UID = st.Uid
		entry.CtimeMs = float64(st.Ctim.Sec)*1000 + float64(st.Ctim.Nsec)/1e6
		entry.GID = st.Gid
	}
	if entry.Type == "symlink" {
		entry.Target, _ = os.Readlink(path)
	}
	return entry
}

func typeOf(mode fs.FileMode) string {
	switch {
	case mode.IsRegular():
		return "file"
	case mode.IsDir():
		return "dir"
	case mode&fs.ModeSymlink != 0:
		return "symlink"
	default:
		return "other"
	}
}

// Stat describes path; a symlink at path is followed only when follow is set.
func Stat(params StatParams) (Entry, error) {
	path, err := cleanPath("path", params.Path)
	if err != nil {
		return Entry{}, err
	}
	stat := os.Lstat
	if params.Follow {
		stat = os.Stat
	}
	info, err := stat(path)
	if err != nil {
		return Entry{}, fsError(err)
	}
	return entryOf(path, info), nil
}

var errListFull = errors.New("the listing is full")

// List walks the directory at path (following it if it is a symlink) down to depth levels (default 1), in walk order: each
// directory's entries by name, a directory before what it holds. Symlinks below it are listed, never entered. It skips
// offset entries, or every entry up to and with after (the path of the last entry read), and stops at MaxListEntries or
// maxListBytes with Truncated set. A page by after enters no directory that comes before it, so a folder read page by page
// costs its entries once; one by offset walks all it skips again. What it can't read it goes on without, and names (Missed).
func List(params ListParams) (ListResult, error) {
	path, err := cleanPath("path", params.Path)
	if err != nil {
		return ListResult{}, err
	}
	depth, offset := 1, params.Offset
	if params.Depth != nil {
		depth = *params.Depth
	}
	if depth < 1 || depth > MaxListDepth {
		return ListResult{}, rpc.Errorf(rpc.KindInvalid, "depth must be from 1 to %d", MaxListDepth)
	}
	if offset < 0 {
		return ListResult{}, rpc.Errorf(rpc.KindInvalid, "offset must be 0 or more")
	}
	after := ""
	if params.After != "" {
		full, err := cleanPath("after", params.After)
		if err != nil {
			return ListResult{}, err
		}
		if after, err = filepath.Rel(path, full); err != nil || after == "." || after == ".." || strings.HasPrefix(after, "../") {
			return ListResult{}, rpc.Errorf(rpc.KindInvalid, "after must be a path below %s", path)
		}
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ListResult{}, fsError(err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return ListResult{}, fsError(err)
	}
	if !info.IsDir() {
		return ListResult{}, rpc.Errorf(rpc.KindNotDir, "%s is not a directory", path)
	}
	result := ListResult{Entries: []Entry{}}
	skipped, budget := 0, maxListBytes
	missed, missedBudget := Missed{Entries: []MissedEntry{}}, maxMissedBytes
	// What was missed since the last entry of this page: a page that ends there leaves it to the next, which comes to it
	// again.
	var since []MissedEntry
	flush := func() {
		for _, one := range since {
			missed.add(one, &missedBudget)
		}
		since = nil
	}
	// last is the entry met last, and listed whether its own fault is this page's to name: it is on this page, or it holds
	// after below it, so what it holds past after can be read on no other page.
	last, listed := "", after == "" && offset == 0
	miss := func(rel string, d fs.DirEntry, err error) {
		why := missedWhy(err)
		if why == "" {
			return
		}
		one := MissedEntry{Path: filepath.Join(path, rel), Dir: d.IsDir(), Why: why}
		if rel != last {
			since = append(since, one)
		} else if listed {
			missed.add(one, &missedBudget)
		}
	}
	err = filepath.WalkDir(resolved, func(p string, d fs.DirEntry, walkErr error) error {
		if p == resolved {
			return walkErr
		}
		rel, err := filepath.Rel(resolved, p)
		if err != nil {
			return err
		}
		if walkErr != nil {
			miss(rel, d, walkErr)
			return nil // An unreadable directory stays listed, without what it holds.
		}
		read, holds := false, false
		if after != "" {
			read, holds = readBefore(rel, after)
		}
		if read && d.IsDir() && !holds {
			return filepath.SkipDir
		}
		info, err := d.Info()
		if err != nil {
			// Gone since its directory was read, or missed: nothing below it can be read either.
			if !read || (holds && rel != after) {
				miss(rel, d, err)
			}
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if read {
			// Listed on a page before this one; what it holds may still be to come.
			last, listed = rel, holds && rel != after
		} else if skipped < offset {
			skipped++
			last, listed, since = rel, false, nil
		} else {
			entry := entryOf(p, info)
			entry.Path = filepath.Join(path, rel)
			data, _ := json.Marshal(entry)
			if len(result.Entries) == MaxListEntries || len(data)+1 > budget {
				return errListFull
			}
			budget -= len(data) + 1
			result.Entries = append(result.Entries, entry)
			flush()
			last, listed = rel, true
		}
		if d.IsDir() && strings.Count(rel, string(filepath.Separator))+1 >= depth {
			return filepath.SkipDir
		}
		return nil
	})
	if errors.Is(err, errListFull) {
		result.Truncated = true
		since, err = nil, nil
	}
	if err != nil {
		return ListResult{}, fsError(err)
	}
	flush()
	if len(missed.Entries) > 0 || missed.More > 0 {
		result.Missed = &missed
	}
	return result, nil
}

// readBefore says whether the walk meets rel no later than after, both below the listed directory, and, where it does,
// whether rel is after or holds it, so entries past after may be under it.
func readBefore(rel, after string) (read, holds bool) {
	if rel == after || strings.HasPrefix(after, rel+"/") {
		return true, true
	}
	a, b := strings.Split(rel, "/"), strings.Split(after, "/")
	for i := 0; i < len(a) && i < len(b); i++ {
		if a[i] != b[i] {
			return a[i] < b[i], false
		}
	}
	return false, false // Below after.
}
