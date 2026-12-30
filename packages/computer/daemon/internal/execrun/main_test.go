package execrun_test

import (
	"os"
	"os/exec"
	"testing"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/execrun"
)

// TestMain runs the guard when Run starts this test binary as one, as computerd does, a guard that stalls when a test
// asks for one, or a program that runs a job in a group of its own.
func TestMain(m *testing.M) {
	// Wait for the program before reporting anything, so it always gets the first turn.
	if len(os.Args) >= 4 && os.Args[1] == execrun.GuardCommand && os.Args[2] == "wait-for-program" {
		_ = exec.Command(os.Args[3], os.Args[4:]...).Run()
		os.Exit(125)
	}
	if len(os.Args) == 4 && os.Args[1] == execrun.GuardCommand && os.Args[2] == stallArg {
		os.Exit(stallingGuard(os.Args[3]))
	}
	if len(os.Args) == 2 && os.Args[1] == groupJobArg {
		os.Exit(groupJob())
	}
	if len(os.Args) == 2 && os.Args[1] == execrun.GuardCommand {
		os.Exit(execrun.Guard())
	}
	os.Exit(m.Run())
}
