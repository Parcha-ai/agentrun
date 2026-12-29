package holder

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

func kindOf(t *testing.T, err error) rpc.Kind {
	t.Helper()
	var e *rpc.Error
	if !errors.As(err, &e) {
		t.Fatalf("not a protocol error: %v", err)
	}
	return e.Kind
}

// from is a connection opened from outside the computer: the kernel gives its peer as 0.
func from(g *Gate) context.Context { return connect(g, 0) }

func connect(g *Gate, peer int) context.Context {
	ctx, _ := g.Connect(context.Background(), peer)
	return ctx
}

// A call that does not end when it is cancelled, as a read of a disk that hangs: the take over it fails, and until one
// succeeds the new holder's calls are refused, never run beside the old one's.
func TestATakeThatCouldNotEndAnEarlierCallLetsNothingRunUntilOneDoes(t *testing.T) {
	was := callsEnd
	callsEnd = 50 * time.Millisecond
	t.Cleanup(func() { callsEnd = was })
	g := NewGate()
	entered, hangs := make(chan struct{}), make(chan struct{})
	stuck := g.Wrap("files.read", func(context.Context, json.RawMessage) (any, error) {
		close(entered)
		<-hangs
		return "read", nil
	})
	ran := 0
	quick := g.Wrap("files.write", func(context.Context, json.RawMessage) (any, error) { ran++; return nil, nil })

	a, b := from(g), from(g)
	if _, err := g.Take(a, Params{Holder: 1}); err != nil {
		t.Fatal(err)
	}
	answered := make(chan any, 1)
	go func() {
		result, _ := stuck(a, nil)
		answered <- result
	}()
	<-entered
	for range 2 {
		if _, err := g.Take(b, Params{Holder: 2}); kindOf(t, err) != rpc.KindTimeout {
			t.Fatalf("a take while an earlier call hangs: %v", err)
		}
		if _, err := quick(b, nil); kindOf(t, err) != rpc.KindDenied {
			t.Fatalf("the new holder's call before its take succeeded: %v", err)
		}
	}
	if _, err := quick(a, nil); kindOf(t, err) != rpc.KindRefused {
		t.Fatalf("the earlier holder's call: %v", err)
	}
	close(hangs)
	if result := <-answered; result != "read" {
		t.Fatalf("a call that finished all the same answered %v", result)
	}
	if _, err := g.Take(b, Params{Holder: 2}); err != nil {
		t.Fatalf("the take made again: %v", err)
	}
	if _, err := quick(b, nil); err != nil || ran != 1 {
		t.Fatalf("the holder's call: %v, %d ran", err, ran)
	}
}

// Each of the gate's ends is called with the number taken, in turn, and one that fails fails the take: the holder's calls
// are refused until a take has seen every one of them end.
func TestATakeFailsWhileSomethingAnEarlierHolderLeftHasNotEnded(t *testing.T) {
	left := rpc.Errorf(rpc.KindTimeout, "something still runs")
	var called []int64
	g := NewGate(
		func(holder int64) error { called = append(called, holder); return nil },
		func(holder int64) error {
			called = append(called, -holder)
			if left != nil {
				return left
			}
			return nil
		},
	)
	call := g.Wrap("files.write", func(context.Context, json.RawMessage) (any, error) { return nil, nil })
	a := from(g)
	if _, err := g.Take(a, Params{Holder: 3}); kindOf(t, err) != rpc.KindTimeout {
		t.Fatalf("the take: %v", err)
	}
	if _, err := call(a, nil); kindOf(t, err) != rpc.KindDenied {
		t.Fatalf("a call after it: %v", err)
	}
	left = nil
	if _, err := g.Take(a, Params{Holder: 3}); err != nil {
		t.Fatalf("the take made again: %v", err)
	}
	if _, err := call(a, nil); err != nil {
		t.Fatalf("a call once it succeeded: %v", err)
	}
	if want := []int64{3, -3, 3, -3}; !slices.Equal(called, want) {
		t.Fatalf("called with %v, want %v", called, want)
	}
}

// Two that take at once: the higher number has the computer, and the lower hears it whichever came first.
func TestOfTwoTakesAtOnceTheHigherNumberHolds(t *testing.T) {
	for range 200 {
		g := NewGate()
		low, high := from(g), from(g)
		lowTook := make(chan error, 1)
		go func() {
			_, err := g.Take(low, Params{Holder: 1})
			lowTook <- err
		}()
		if _, err := g.Take(high, Params{Holder: 2}); err != nil {
			t.Fatalf("the higher take: %v", err)
		}
		if err := <-lowTook; err != nil && kindOf(t, err) != rpc.KindRefused {
			t.Fatalf("the lower take: %v", err)
		}
		call := g.Wrap("files.write", func(context.Context, json.RawMessage) (any, error) { return nil, nil })
		if _, err := call(low, nil); kindOf(t, err) != rpc.KindRefused {
			t.Fatalf("the lower holder's call: %v", err)
		}
		if _, err := call(high, nil); err != nil {
			t.Fatalf("the higher holder's call: %v", err)
		}
	}
}

// A connection whose peer can't be told, once the computer has a holder, counts as that holder's own.
func TestAConnectionThatCannotBeTracedIsTheHoldersOwn(t *testing.T) {
	g := NewGate()
	if _, err := g.Take(connect(g, -1), Params{Holder: 1}); kindOf(t, err) != rpc.KindDenied {
		t.Fatalf("a take from a peer that can't be told: %v", err)
	}
	if _, err := g.Take(from(g), Params{Holder: 1}); err != nil {
		t.Fatal(err)
	}
	untraced := connect(g, -1)
	call := g.Wrap("files.write", func(context.Context, json.RawMessage) (any, error) { return nil, nil })
	if _, err := call(untraced, nil); err != nil {
		t.Fatalf("its call under that holder: %v", err)
	}
	if _, err := g.Take(from(g), Params{Holder: 2}); err != nil {
		t.Fatal(err)
	}
	if _, err := call(untraced, nil); kindOf(t, err) != rpc.KindRefused {
		t.Fatalf("its call after a later take: %v", err)
	}
}
