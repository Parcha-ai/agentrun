package process_test

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/execrun"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/process"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

func startAs(t *testing.T, tbl *process.Table, holder int64, params process.StartParams) process.StartResult {
	t.Helper()
	p, err := tbl.Start(execrun.WithHolder(context.Background(), holder), params)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// holdLogWrites stops every log write until release, and closes writing at the first.
func holdLogWrites(t *testing.T) (writing <-chan struct{}, release func()) {
	began, let := make(chan struct{}), make(chan struct{})
	var first, last sync.Once
	restore := process.SetLogWriteAt(func(f *os.File, p []byte, off int64) (int, error) {
		first.Do(func() { close(began) })
		<-let
		return f.WriteAt(p, off)
	})
	release = func() { last.Do(func() { close(let) }) }
	t.Cleanup(func() {
		release()
		restore()
	})
	return began, release
}

// The daemon writes a program's last output after the program has ended. A later holder may own the file by then, so
// EndLogs waits for that write, and for nothing of the holder's own.
func TestEndLogsWaitsForWhatAnEndedProgramOfALowerHolderWroteLast(t *testing.T) {
	writing, release := holdLogWrites(t)
	tbl := table(t, process.Options{})
	path := filepath.Join(t.TempDir(), "output.log")
	p := startAs(t, tbl, 1, process.StartParams{Argv: []string{"echo", "last words"}, Log: path})
	<-writing
	gone(t, p.Pid)
	if err := tbl.EndLogs(1); err != nil {
		t.Fatalf("for the holder itself: %v", err)
	}
	ended := make(chan error, 1)
	go func() { ended <- tbl.EndLogs(2) }()
	select {
	case err := <-ended:
		t.Fatalf("it answered %v while the log was being written", err)
	case <-time.After(100 * time.Millisecond):
	}
	release()
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "last words\n" {
		t.Fatalf("the log once it answered: %q %v", data, err)
	}
}

// A write that hangs is said, not waited for without end; asked again once it is over, EndLogs answers.
func TestEndLogsSaysWhenALogIsStillWritten(t *testing.T) {
	process.SetLogWaits(t, 20*time.Millisecond, 20*time.Millisecond)
	writing, release := holdLogWrites(t)
	tbl := table(t, process.Options{})
	startAs(t, tbl, 1, process.StartParams{Argv: []string{"echo", "stuck"}, Log: filepath.Join(t.TempDir(), "output.log")})
	<-writing
	if err := tbl.EndLogs(2); kindOf(t, err) != rpc.KindTimeout {
		t.Fatalf("while a write hangs: %v", err)
	}
	release()
	process.SetLogWaits(t, 20*time.Millisecond, patience)
	if err := tbl.EndLogs(2); err != nil {
		t.Fatalf("once the write is over: %v", err)
	}
}
