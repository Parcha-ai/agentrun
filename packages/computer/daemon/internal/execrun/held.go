package execrun

import (
	"context"
	"os"
	"sync"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/proctree"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

type holderKey struct{}

// WithHolder is ctx for a call of the holder numbered holder (package holder): every program started with it is that
// holder's, until a later holder ends it (EndHeld).
func WithHolder(ctx context.Context, holder int64) context.Context {
	return context.WithValue(ctx, holderKey{}, holder)
}

func holderOf(ctx context.Context) int64 {
	holder, _ := ctx.Value(holderKey{}).(int64)
	return holder
}

// EndHeld ends every program of a holder numbered below holder, with everything it started, all at once: SIGTERM, then
// SIGKILL KillGrace later. A program that no holder started is left alone. It returns once each has ended, or an error
// when one has not. Its caller first sees that no earlier holder starts another (holder.Gate).
func EndHeld(holder int64) error {
	guards.Lock()
	var held []*Guarded
	for _, g := range guards.pids {
		if g.holder > 0 && g.holder < holder {
			held = append(held, g)
		}
	}
	guards.Unlock()
	failed := make(chan error, len(held))
	var ending sync.WaitGroup
	for _, g := range held {
		ending.Go(func() {
			if err := stopGuard(g); err != nil {
				failed <- err
			}
		})
	}
	ending.Wait()
	if n := len(failed); n > 0 {
		return rpc.Errorf(rpc.KindTimeout, "%d of an earlier holder's programs have not ended: %v", n, <-failed)
	}
	return nil
}

// Origin is where a process that connected to this one came from.
type Origin int

const (
	// FromOutside: this process did not start it.
	FromOutside Origin = iota
	// FromProgram: it is a program this process runs, or one that program started.
	FromProgram
	// FromUnknown: it ended before its parents were read, or it is what a program left whose guard has ended.
	FromUnknown
)

// OriginOf says where the process pid came from and, for a program this process runs, the number of the holder that
// started it, 0 for none. The kernel gives 0 as the pid of a process outside this one's pid namespace: FromOutside.
func OriginOf(pid int) (Origin, int64) {
	if pid == 0 {
		return FromOutside, 0
	}
	if pid < 0 {
		return FromUnknown, 0
	}
	// A parent that ends while its child is looked up breaks the walk, and the child then has another parent.
	for range 5 {
		if origin, holder, ok := walkUp(pid); ok {
			return origin, holder
		}
	}
	return FromUnknown, 0
}

func walkUp(pid int) (origin Origin, holder int64, ok bool) {
	guards.Lock()
	defer guards.Unlock()
	for {
		if g := guards.pids[pid]; g != nil {
			return FromProgram, g.holder, true
		}
		if pid == os.Getpid() {
			return FromUnknown, 0, true
		}
		if pid <= 1 {
			return FromOutside, 0, true
		}
		if pid, ok = proctree.Parent(pid); !ok {
			return FromUnknown, 0, false
		}
	}
}
