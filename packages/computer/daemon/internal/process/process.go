// Package process keeps programs running across calls and connections: the daemon's process.* methods.
package process

const (
	// RingBytes is how much of each stream a process keeps: the last 8 MiB.
	RingBytes = 8 << 20
	// MaxEntries is how many processes the table holds, running or ended.
	MaxEntries = 256
	// RetainedBytes is how much output the table's rings, live and ended, hold together: 256 MiB, where 256 entries'
	// full rings would be 4 GiB. Past it, the rings of the processes that ended first are let go, then the live rings
	// are limited to an equal share of it.
	RetainedBytes = 256 << 20
	// RingFloorBytes is the least a live ring is limited to: 256 entries' two rings at the floor are 32 MiB.
	RingFloorBytes = 64 << 10
	// MaxRead is the most bytes one process.read returns: in base64, it fits a line.
	MaxRead = 512 << 10
	// MaxWaitMs bounds a read's long poll.
	MaxWaitMs = 30_000
	// LogBytes is how much of a process's output its log file keeps: the first 16 MiB.
	LogBytes = 16 << 20
)

// Options size a table; zero values are the defaults.
type Options struct {
	RingBytes  int
	MaxEntries int
	// RetainedBytes bounds the output every ring in the table, live or ended, holds together.
	RetainedBytes int64
	// LogBytes is how much a log file keeps.
	LogBytes int64
}

type Size struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

type StartParams struct {
	Argv  []string          `json:"argv"`
	Cwd   string            `json:"cwd,omitempty"`
	Env   map[string]string `json:"env,omitempty"`
	User  string            `json:"user,omitempty"`
	Pty   *Size             `json:"pty,omitempty"`
	Stdin bool              `json:"stdin,omitempty"`
	// Log is an absolute path for a new file the daemon writes the first LogBytes of the output to (logFile).
	Log string `json:"log,omitempty"`
	// WaitGroup: the process runs until its program and every process left in its group (with a pty, its session)
	// have ended, and reports the program's own exit.
	WaitGroup bool `json:"waitGroup,omitempty"`
	// Orphans "keep": what the process started outside it runs on when it ends, to the computer's end.
	Orphans string `json:"orphans,omitempty"`
	// WaitMs: the answer waits up to this long for the program's end (at most MaxWaitMs). One that ended in it is
	// answered whole (Ended), so a short program is one call.
	WaitMs int `json:"waitMs,omitempty"`
}

type StartResult struct {
	ID  string `json:"id"`
	Pid int    `json:"pid"`
	// Ended: the program ended within the start's WaitMs. Absent, it still runs, or the start did not wait.
	Ended *Ended `json:"ended,omitempty"`
}

// Ended is a program that ended within its start's wait: its exit, and each stream's first page from offset 0, as a
// read gives it. A page that does not say exited is read on from its nextOffset.
type Ended struct {
	Exit   WaitResult            `json:"exit"`
	Output map[string]ReadResult `json:"output"`
}

type ReadParams struct {
	ID       string `json:"id"`
	Stream   string `json:"stream"`
	Offset   *int64 `json:"offset"`
	MaxBytes *int   `json:"maxBytes,omitempty"`
	WaitMs   int    `json:"waitMs,omitempty"`
}

type ReadResult struct {
	Data       []byte `json:"data"`
	NextOffset int64  `json:"nextOffset"`
	Dropped    int64  `json:"dropped"`
	Exited     bool   `json:"exited"`
	// Size is the stream's bytes so far: every byte since the process started, kept in the ring or dropped. For the log,
	// the bytes the log holds.
	Size int64 `json:"size"`
	// Capped is the log's alone: output came past its LogBytes and was not written to it.
	Capped bool `json:"capped,omitempty"`
	// LogError is the log's alone: a write failed or wrote short, so the log stopped there for good and holds only the
	// output before it; why.
	LogError string `json:"logError,omitempty"`
}

type WriteParams struct {
	ID    string `json:"id"`
	Data  []byte `json:"data,omitempty"`
	Close bool   `json:"close,omitempty"`
}

type SignalParams struct {
	ID     string `json:"id"`
	Signal string `json:"signal"`
}

// SignalResult is empty but for INT on a terminal with no foreground group, which went to the program's own group, and
// INT on a terminal whose foreground group had no process left in the program's session when the guard came to signal
// it, which was not sent.
type SignalResult struct {
	Note string `json:"note,omitempty"`
}

type ResizeParams struct {
	ID   string `json:"id"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
}

// ListParams pages a listing: From is the Next of the page before, 0 for the first page.
type ListParams struct {
	From *int64 `json:"from,omitempty"`
}

type ListResult struct {
	Processes []Info `json:"processes"`
	Truncated bool   `json:"truncated"`
	// Next is where the page after this one starts: list again with from set to it.
	Next int64 `json:"next"`
}

type WaitParams struct {
	ID        string `json:"id"`
	TimeoutMs *int64 `json:"timeoutMs"`
}

type WaitResult struct {
	Running  bool    `json:"running"`
	ExitCode *int    `json:"exitCode"`
	Signal   *string `json:"signal"`
}

// Info is one process as process.list reports it. Times are milliseconds since the epoch.
type Info struct {
	ID   string   `json:"id"`
	Pid  int      `json:"pid"`
	Argv []string `json:"argv"`
	// ArgvClipped says argv was cut to its first arguments to keep a listing small.
	ArgvClipped bool    `json:"argvClipped"`
	Pty         bool    `json:"pty"`
	Running     bool    `json:"running"`
	ExitCode    *int    `json:"exitCode"`
	Signal      *string `json:"signal"`
	StartedAt   int64   `json:"startedAt"`
	EndedAt     *int64  `json:"endedAt"`
}

type Empty struct{}
