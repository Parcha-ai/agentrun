// Package holder lets one caller at a time use a computer that several callers may reach, one after another. A caller
// takes a number for its connection (holder.take). A higher number takes the computer over: the calls and programs of
// every lower one are ended, and its later calls are refused, so a caller that lost the computer without knowing it can
// change nothing any more. A connection that takes no number is outside all of this: it is never refused, and its
// programs are never ended here.
package holder

import (
	"context"
	"encoding/json"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/execrun"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

// Max is the highest number: the largest integer every JSON reader keeps exactly.
const Max = 1<<53 - 1

// callsEnd bounds a take's wait for the calls it cancelled. A cancelled exec.run ends its program within execrun's own
// bounds, well under this. A test shortens it.
var callsEnd = 20 * time.Second

// Gate is one computer's holder. It is kept in memory: init's end ends every program and connection with it.
type Gate struct {
	mu sync.Mutex
	// current is the highest number taken, 0 for none. cleared: what earlier holders left has ended, so its calls run.
	current int64
	cleared bool
	calls   map[*call]struct{}
	open    map[*connection]struct{}
	ends    []func(holder int64) error
}

// NewGate is a computer's gate. A take ends the programs of the holders below its own number, then calls each of ends in
// turn with that number: each returns once one more thing such a holder's program can leave has ended.
func NewGate(ends ...func(holder int64) error) *Gate {
	return &Gate{calls: map[*call]struct{}{}, open: map[*connection]struct{}{}, ends: ends}
}

// call is one call of a holder's in flight.
type call struct {
	method string
	holder int64
	cancel context.CancelFunc
	// lost: a later holder's take cancelled it.
	lost bool
	done chan struct{}
}

// connection is what the gate knows of one connection.
type connection struct {
	// peer is the pid of the process that connected, as the kernel gives it.
	peer int
	// holder is its number, 0 for none; it is set under the gate's lock.
	holder atomic.Int64
	// fromProgram: a program on this computer opened it, so its number is that program's holder's.
	fromProgram bool
	// closeKept ends what the connection keeps between its calls, such as a tar push half sent, which the daemon goes on
	// writing; nil until its first call as a holder. The gate's lock is held to set or read it.
	closeKept func()
}

type connectionKey struct{}

// Connect is ctx for the calls of one connection, opened by the process peer, and what its end calls. Programs run as the daemon's own user, so
// one may open the daemon's socket itself: while the computer has a holder, a connection a holder's program opens has
// that holder's number, so what it starts is ended with the rest. One that can't be traced has the current holder's.
func (g *Gate) Connect(ctx context.Context, peer int) (connected context.Context, ended func()) {
	c := &connection{peer: peer}
	g.mu.Lock()
	current := g.current
	g.open[c] = struct{}{}
	g.mu.Unlock()
	if current > 0 {
		switch origin, holder := execrun.OriginOf(peer); origin {
		case execrun.FromProgram:
			c.fromProgram = true
			c.holder.Store(holder)
		case execrun.FromUnknown:
			c.fromProgram = true
			c.holder.Store(current)
		}
	}
	return context.WithValue(ctx, connectionKey{}, c), func() {
		g.mu.Lock()
		delete(g.open, c)
		g.mu.Unlock()
	}
}

// Params and Result are holder.take's.
type Params struct {
	Holder int64 `json:"holder"`
}

type Result struct {
	Holder int64 `json:"holder"`
}

// Take gives the connection of ctx the number params names, and answers once no call and no program of a lower one is
// left, nor anything a lower one's connection kept. The same number may be taken again, on this connection or another: a take that failed or whose answer was lost
// is made again. Until one has succeeded, the holder's own calls are refused, so none runs beside what is still there.
func (g *Gate) Take(ctx context.Context, params Params) (Result, error) {
	number := params.Holder
	if number < 1 || number > Max {
		return Result{}, rpc.Errorf(rpc.KindInvalid, "holder is a whole number from 1 to %d", int64(Max))
	}
	c, _ := ctx.Value(connectionKey{}).(*connection)
	if c == nil {
		return Result{}, rpc.Errorf(rpc.KindUnsupported, "this connection cannot hold the computer")
	}
	if origin, _ := execrun.OriginOf(c.peer); c.fromProgram || origin != execrun.FromOutside {
		return Result{}, rpc.Errorf(rpc.KindDenied, "a program on this computer cannot take a holder's number")
	}
	g.mu.Lock()
	if has := c.holder.Load(); has != 0 && has != number {
		g.mu.Unlock()
		return Result{}, rpc.Errorf(rpc.KindInvalid, "this connection has number %d already: a new number takes a new connection", has)
	}
	// The connection's from here on, even when the take is refused: a holder that came too late is no caller with no number.
	c.holder.Store(number)
	if number < g.current {
		g.mu.Unlock()
		return Result{}, lost()
	}
	if number > g.current {
		g.current, g.cleared = number, false
	}
	var earlier []*call
	for one := range g.calls {
		if one.holder < number {
			one.lost = true
			one.cancel()
			earlier = append(earlier, one)
		}
	}
	var kept []func()
	for other := range g.open {
		if has := other.holder.Load(); has > 0 && has < number && other.closeKept != nil {
			kept = append(kept, other.closeKept)
		}
	}
	g.mu.Unlock()
	timer := time.NewTimer(callsEnd)
	defer timer.Stop()
	for _, one := range earlier {
		select {
		case <-one.done:
		case <-timer.C:
			return Result{}, rpc.Errorf(rpc.KindTimeout, "an earlier holder's %s has not ended %v after it was cancelled", one.method, callsEnd)
		}
	}
	// No earlier holder's call is left to keep or start anything, and none is let in: what there is now is all there is.
	for _, closeKept := range kept {
		closed := make(chan struct{})
		go func() {
			closeKept()
			close(closed)
		}()
		select {
		case <-closed:
		case <-timer.C:
			return Result{}, rpc.Errorf(rpc.KindTimeout, "an earlier holder's transfer has not ended %v after it was cut", callsEnd)
		}
	}
	if err := execrun.EndHeld(number); err != nil {
		return Result{}, err
	}
	for _, end := range g.ends {
		if err := end(number); err != nil {
			return Result{}, err
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.current != number {
		return Result{}, lost()
	}
	g.cleared = true
	return Result{Holder: number}, nil
}

// Wrap is handler, the method's, behind the gate. A connection with no number calls it as it is.
func (g *Gate) Wrap(method string, handler rpc.Handler) rpc.Handler {
	return func(ctx context.Context, params json.RawMessage) (any, error) {
		c, _ := ctx.Value(connectionKey{}).(*connection)
		if c == nil || c.holder.Load() == 0 {
			return handler(ctx, params)
		}
		one, held, err := g.enter(ctx, method, c)
		if err != nil {
			return nil, err
		}
		defer g.leave(one)
		result, err := handler(held, params)
		if err != nil && g.wasLost(one) {
			return nil, lost()
		}
		return result, err
	}
}

func (g *Gate) enter(ctx context.Context, method string, c *connection) (*call, context.Context, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	holder := c.holder.Load()
	if holder < g.current {
		return nil, nil, lost()
	}
	if !g.cleared {
		return nil, nil, rpc.Errorf(rpc.KindDenied, "this connection's holder.take has not succeeded, so an earlier holder's programs may still run: call it again")
	}
	held, cancel := context.WithCancel(execrun.WithHolder(ctx, holder))
	one := &call{method: method, holder: holder, cancel: cancel, done: make(chan struct{})}
	g.calls[one] = struct{}{}
	if c.closeKept == nil {
		c.closeKept = rpc.CloseKept(ctx)
	}
	return one, held, nil
}

func (g *Gate) leave(one *call) {
	g.mu.Lock()
	delete(g.calls, one)
	g.mu.Unlock()
	one.cancel()
	close(one.done)
}

func (g *Gate) wasLost(one *call) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return one.lost
}

// lost is what a holder hears once a later one has the computer: refused, a kind the daemon gives for nothing else, so
// its caller tells it from any other failure.
func lost() error {
	return rpc.Errorf(rpc.KindRefused, "a later holder has this computer")
}
