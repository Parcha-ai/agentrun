// Package ui is the ui group (ui.observe and ui.act) over a Source: what a driver can see of one app's window, and what
// it can do to it. It is the Go port of src/ui-engine.ts, and the Engine keeps the rules every driver keeps
// (spec/computer/wire.md, "The ui group"): a ref stays good while its element exists; a point is bound to the state it
// was read from; every act settles before it answers; an expect is polled on the computer; a feature that is off is
// refused with its reason.
//
// Names, titles and values read off a window are the person's content. They go into an answer and nowhere else: this
// package logs nothing, and none of them is in an error's words.
package ui

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

// Element is one element as a source sees it. Bounds are in window points.
type Element struct {
	// Key is the source's own identity for the element in its window: the same in every look while the element exists,
	// never reused for another. The engine scopes it to the window, so two windows' elements of one key are two refs.
	Key string
	// Spot is what a point compares when it is not Key: an element that cannot be told apart from another has a Key of
	// this look alone, and a Spot that is the same while it sits where it did.
	Spot  string
	Role  string
	Name  string
	Value *string
	Desc  string
	ID    string
	// Bounds is meaningless when Placeless.
	Bounds Rect
	// Parent is the key of the element above it. An element comes after its parent.
	Parent  string
	Flags   []string
	Actions []string
	// Inner is inside a grid: left out of an observe that is not full.
	Inner bool
	// Placeless is an element the source cannot place in the window. It still counts for the settle.
	Placeless bool
	// Alike is an element that cannot be told apart from another one by what it is: no later look finds it by ref.
	Alike bool
	// Unread is a checkbox, radio button or switch whose checked state cannot be read: no set of it is verified.
	Unread bool
}

// View is one look at a window.
type View struct {
	App      App
	Window   Window
	Elements []Element
	// Frame is whatever else a person would see change (a hash of the window's pixels). A point with no element under it
	// stays good only while the frame is the same.
	Frame string
	// Truncated says the source could not read the whole window.
	Truncated bool
	// Native is the source's own, handed back to it with a step.
	Native any
}

// Run is how a step ran.
type Run struct {
	Route    string
	Verified bool
}

// StepContext is what a step is run with: the element its ref names (for type, its into), and the look it was checked
// against.
type StepContext struct {
	Element *Element
	View    *View
	// Foreground says the call allows the foreground route.
	Foreground bool
}

// Source is what a driver can see and do. A method answers a refusal as an *rpc.Error, and *Lost when the program behind
// it is gone.
type Source interface {
	// Features is hello.features, as this source offers them now.
	Features() Features
	// Look is a look at the target's window; with no target, the app in front and its main window.
	Look(ctx context.Context, target *Target) (*View, error)
	// Image is the window's image, its longest edge at most maxEdge, whole in at most MaxChunkBytes.
	Image(ctx context.Context, view *View, maxEdge int) (*Image, error)
	// Run runs one step, by the best route the call allows. A step it cannot run is refused, in words.
	Run(ctx context.Context, step Step, with StepContext) (Run, error)
}

// Closer is a source whose apps can run with no window left.
type Closer interface {
	// Closed is whether the app is running with no window left, which Look answers not_found for.
	Closed(ctx context.Context, app string) (bool, error)
}

// Lost is a source whose program ended, hangs or answers nonsense. The call ends with it, and nothing is tried again.
type Lost struct {
	Kind rpc.Kind
	Why  string
	// Sent says the step being run had been sent to the program, so it may have run.
	Sent bool
}

func (l *Lost) Error() string { return l.Why }

// The kinds a step's refusal carries; any other failure of a source fails the whole call.
var stepKinds = map[rpc.Kind]bool{
	rpc.KindNotFound: true, rpc.KindInvalid: true, rpc.KindTimeout: true, rpc.KindDenied: true, rpc.KindLimit: true,
	rpc.KindUnsupported: true, rpc.KindStale: true, rpc.KindRefused: true,
}

func isKind(err error, kind rpc.Kind) bool {
	var e *rpc.Error
	return errors.As(err, &e) && e.Kind == kind
}

func encoded(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	return string(data)
}
