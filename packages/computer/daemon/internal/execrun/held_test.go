package execrun_test

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/execrun"
)

func TestOriginOfTellsAHoldersProgramFromAProcessOutside(t *testing.T) {
	file := t.TempDir() + "/pid"
	g, err := execrun.Start(execrun.WithHolder(context.Background(), 4), execrun.Program{Argv: []string{"sh", "-c", `setsid sh -c 'echo $$ > "$0.part"; mv "$0.part" "$0"; exec sleep 461' "$0" & wait`, file}}, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { g.Close(); <-g.Done() })
	child := 0
	for deadline := time.Now().Add(20 * time.Second); child == 0 && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if data, err := os.ReadFile(file); err == nil {
			child = pidOf(t, data)
		}
	}
	for what, pid := range map[string]int{"the program": g.Pid, "its child, in a session of its own": child} {
		if origin, holder := execrun.OriginOf(pid); origin != execrun.FromProgram || holder != 4 {
			t.Errorf("%s: %v, holder %d", what, origin, holder)
		}
	}
	for what, pid := range map[string]int{"this process's parent": os.Getppid(), "a process in another pid namespace": 0} {
		if origin, holder := execrun.OriginOf(pid); origin != execrun.FromOutside || holder != 0 {
			t.Errorf("%s: %v, holder %d", what, origin, holder)
		}
	}
	// A child of this process under no guard, as what a program leaves once its guard is killed; and one that ended.
	orphan := exec.Command("sleep", "462")
	if err := orphan.Start(); err != nil {
		t.Fatal(err)
	}
	if origin, _ := execrun.OriginOf(orphan.Process.Pid); origin != execrun.FromUnknown {
		t.Errorf("a child under no guard: %v", origin)
	}
	_ = orphan.Process.Kill()
	_ = orphan.Wait()
	if origin, _ := execrun.OriginOf(orphan.Process.Pid); origin != execrun.FromUnknown {
		t.Errorf("process %s, which ended: %v", strconv.Itoa(orphan.Process.Pid), origin)
	}
}
