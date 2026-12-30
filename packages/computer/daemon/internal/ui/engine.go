package ui

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

// StatesKept is how many states an engine keeps for since and for points; an older one is refused as stale.
const StatesKept = 32

// replyRoom is what a reply keeps for everything but its nodes and image: the envelope and the other fields.
const replyRoom = 16 * 1024

// actionable is the roles a compact observe keeps even without a name: the ones a person acts on.
var actionable = map[string]bool{
	"button": true, "link": true, "textbox": true, "searchbox": true, "checkbox": true, "radio": true, "switch": true,
	"slider": true, "combobox": true, "menuitem": true, "tab": true, "listitem": true, "scrollarea": true,
}

// Options are an engine's waits. A zero takes the default.
type Options struct {
	// Quiet is how long a window must stay the same to count as settled: 150 ms, or none when negative (a source whose
	// every look is settled).
	Quiet time.Duration
	// Poll is how often an expect looks again: 50 ms.
	Poll time.Duration
	// Settle is the longest an act waits to settle: MaxSettleMs, and never more.
	Settle time.Duration
}

// Engine is the ui group over one source, for one connection: its refs and states are this connection's own. Calls run
// one at a time in arrival order, so one act's steps never interleave with another's.
type Engine struct {
	source              Source
	quiet, poll, settle time.Duration

	// Only the call whose turn it is touches these.
	refOf     map[string]string
	keyOf     map[string]string
	alike     map[string]bool
	states    map[string]*View
	stateIDs  []string
	nextRef   int
	nextState int

	mu   sync.Mutex
	tail chan struct{}
}

// New is an engine over source.
func New(source Source, options Options) *Engine {
	e := &Engine{
		source: source, quiet: options.Quiet, poll: options.Poll, settle: options.Settle,
		refOf: map[string]string{}, keyOf: map[string]string{}, alike: map[string]bool{}, states: map[string]*View{},
		nextRef: 1, nextState: 1,
	}
	if e.quiet == 0 {
		e.quiet = 150 * time.Millisecond
	}
	if e.poll <= 0 {
		e.poll = 50 * time.Millisecond
	}
	if longest := MaxSettleMs * time.Millisecond; e.settle <= 0 || e.settle > longest {
		e.settle = longest
	}
	return e
}

// Features is hello.features, as the source offers them now.
func (e *Engine) Features() Features { return e.source.Features() }

// turn waits for the calls before this one, and returns what ends this one's.
func (e *Engine) turn() func() {
	done := make(chan struct{})
	e.mu.Lock()
	before := e.tail
	e.tail = done
	e.mu.Unlock()
	if before != nil {
		<-before
	}
	return func() { close(done) }
}

func aborted(method string) error { return rpc.Errorf(rpc.KindAborted, "%s was cancelled", method) }

func sleep(ctx context.Context, d time.Duration) {
	if d <= 0 {
		return
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
}

// Observe answers ui.observe.
func (e *Engine) Observe(ctx context.Context, params json.RawMessage) (*ObserveResult, error) {
	defer e.turn()()
	result, err := e.observe(ctx, params)
	var lost *Lost
	if errors.As(err, &lost) {
		return nil, rpc.Errorf(lost.Kind, "ui.observe: %s", lost.Why)
	}
	return result, err
}

func scoped(view *View, key string) string { return view.Window.ID + "\n" + key }

// spot is what two looks' elements are compared by under a point.
func spot(element *Element) string {
	if element.Spot != "" {
		return element.Spot
	}
	return element.Key
}

// ref is the ref of a view's element, given once per window and key.
func (e *Engine) ref(view *View, element *Element) string {
	key := scoped(view, element.Key)
	if ref, ok := e.refOf[key]; ok {
		return ref
	}
	ref := "@e" + strconv.Itoa(e.nextRef)
	e.nextRef++
	e.refOf[key] = ref
	e.keyOf[ref] = key
	if element.Alike {
		e.alike[ref] = true
	}
	return ref
}

// elementOf is the view's element a ref stands for: nil when it is gone, or of another window.
func (e *Engine) elementOf(view *View, ref string) *Element {
	key, known := e.keyOf[ref]
	if !known {
		return nil
	}
	for i := range view.Elements {
		if scoped(view, view.Elements[i].Key) == key {
			return &view.Elements[i]
		}
	}
	return nil
}

func (e *Engine) remember(view *View) string {
	state := "s" + strconv.Itoa(e.nextState)
	e.nextState++
	e.states[state] = view
	e.stateIDs = append(e.stateIDs, state)
	for len(e.stateIDs) > StatesKept {
		delete(e.states, e.stateIDs[0])
		e.stateIDs = e.stateIDs[1:]
	}
	return state
}

func (e *Engine) observe(ctx context.Context, raw json.RawMessage) (*ObserveResult, error) {
	params, err := CheckObserve(raw)
	if err != nil {
		return nil, err
	}
	features := e.source.Features()
	imageOff := features.Off(FeatureImage)
	// With the tree off, the image is the whole observation: it comes asked for or not, and with no image either, there is
	// nothing to see.
	treeOff := features.Off(FeatureTree)
	if treeOff != "" && imageOff != "" {
		return nil, rpc.Errorf(rpc.KindDenied, "ui.observe: %s, and %s: there is nothing to see", treeOff, imageOff)
	}
	wantsImage := treeOff != "" || params.MaxEdge > 0
	if wantsImage && imageOff != "" {
		return nil, rpc.Errorf(rpc.KindUnsupported, "ui.observe: %s", imageOff)
	}
	if ctx.Err() != nil {
		return nil, aborted("ui.observe")
	}
	view, err := e.see(ctx, params.Target)
	if err != nil {
		return nil, err
	}
	var image *Image
	if wantsImage {
		edge := params.MaxEdge
		if edge == 0 {
			edge = DefaultEdge
		}
		if image, err = e.source.Image(ctx, view, edge); err != nil {
			return nil, err
		}
	}
	if ctx.Err() != nil {
		return nil, aborted("ui.observe")
	}
	nodes, truncated := e.nodes(view, params.Full)
	// Keep the reply within the line limit: everything but the nodes (the image, the diff) is whole, so nodes give way.
	result := &ObserveResult{App: view.App, Window: view.Window, Nodes: []Node{}, Image: image, Empty: treeOff}
	if since := e.states[params.Since]; since != nil {
		result.Diff = e.diff(since, view, params.Full)
	}
	room := MaxLineBytes - replyRoom - len(encoded(result))
	if room < 0 {
		since := params.Since
		if since == "" {
			since = "no state"
		}
		return nil, limit("ui.observe: the image and the diff since %s are more than one reply holds: observe with a smaller image, or without since", since)
	}
	for len(nodes) > 0 && len(encoded(nodes)) > room {
		nodes = nodes[:len(nodes)*9/10]
		truncated = true
	}
	result.State = e.remember(view)
	result.Nodes = nodes
	result.Truncated = truncated || view.Truncated
	return result, nil
}

// see is a look at the target, with no elements while the tree is off: a source never shows what the feature hides.
func (e *Engine) see(ctx context.Context, target *Target) (*View, error) {
	view, err := e.source.Look(ctx, target)
	if err != nil || e.source.Features().Off(FeatureTree) == "" {
		return view, err
	}
	hidden := *view
	hidden.Elements = nil
	return &hidden, nil
}

// valueOf is the value the engine may read: none for a secure field. Every read of a value goes through it (the nodes,
// the diff, the stale checks, the settle, an expect), so no answer tells a password, not even by telling whether it
// changed.
func valueOf(element *Element) *string {
	if slices.Contains(element.Flags, "secure") {
		return nil
	}
	return element.Value
}

// insideWindow is an element's bounds held inside its window of width by height points.
func insideWindow(r Rect, width, height int) Rect {
	clamp := func(value, most int) int { return min(most, max(0, value)) }
	left, top := clamp(r[0], width), clamp(r[1], height)
	return Rect{left, top, clamp(r[0]+r[2], width) - left, clamp(r[1]+r[3], height) - top}
}

// nodes is the view's nodes, compact or full, at most MaxUINodes. A compact node's parent is its nearest kept ancestor,
// and the inside of a grid is left out of it.
func (e *Engine) nodes(view *View, full bool) ([]Node, bool) {
	byKey := map[string]*Element{}
	for i := range view.Elements {
		byKey[view.Elements[i].Key] = &view.Elements[i]
	}
	kept := map[string]bool{}
	truncated := false
	for i := range view.Elements {
		element := &view.Elements[i]
		if !full && element.Inner {
			truncated = true
			// What holds it stays, as one element.
			above := byKey[element.Parent]
			for above != nil && above.Inner {
				above = byKey[above.Parent]
			}
			for ; above != nil && !kept[above.Key]; above = byKey[above.Parent] {
				kept[above.Key] = true
			}
			continue
		}
		if !full && element.Name == "" && valueOf(element) == nil && element.Desc == "" && len(element.Actions) == 0 && !actionable[element.Role] {
			continue
		}
		// The element, and every element above it, so each node's parent is in the list.
		for at := element; at != nil && !kept[at.Key]; at = byKey[at.Parent] {
			kept[at.Key] = true
		}
	}
	nodes := []Node{}
	for i := range view.Elements {
		element := &view.Elements[i]
		if !kept[element.Key] {
			continue
		}
		if len(nodes) >= MaxUINodes {
			truncated = true
			break
		}
		parent := byKey[element.Parent]
		for parent != nil && !kept[parent.Key] {
			parent = byKey[parent.Parent]
		}
		node := Node{
			Ref: e.ref(view, element), Role: element.Role, Name: element.Name, Value: valueOf(element), Desc: element.Desc,
			ID: element.ID, Flags: element.Flags, Actions: element.Actions,
		}
		if !element.Placeless {
			node.Bounds = insideWindow(element.Bounds, view.Window.Bounds[2], view.Window.Bounds[3])
		}
		if parent != nil {
			node.Parent = e.ref(view, parent)
		}
		nodes = append(nodes, node)
	}
	return nodes, truncated
}

// looksOf is what a person would see of an element.
func looksOf(element *Element, bounds Rect) string {
	return encoded([]any{element.Role, element.Name, valueOf(element), element.Desc, bounds, element.Flags})
}

// onWindow is whether the bounds (window points) reach into the window.
func onWindow(view *View, r Rect) bool {
	return r[0] < view.Window.Bounds[2] && 0 < r[0]+r[2] && r[1] < view.Window.Bounds[3] && 0 < r[1]+r[3]
}

// fingerprint is what a person would see of a view, for the settle and an act's changed: the window, and its elements
// when it has any. Only what is on the window counts, with its bounds held inside it, and not which element each is. The
// frame counts only with no elements. An element the source cannot place counts, since it may well be on the window.
func fingerprint(view *View) string {
	looks := []string{view.Window.ID, encoded(view.Window.Bounds)}
	if len(view.Elements) == 0 {
		return encoded(append(looks, view.Frame))
	}
	for i := range view.Elements {
		element := &view.Elements[i]
		switch {
		case element.Placeless:
			looks = append(looks, looksOf(element, Rect{}))
		case onWindow(view, element.Bounds):
			looks = append(looks, looksOf(element, insideWindow(element.Bounds, view.Window.Bounds[2], view.Window.Bounds[3])))
		}
	}
	return encoded(looks)
}

func (e *Engine) diff(before, after *View, full bool) *Diff {
	// Keys are each window's own: across two windows every element is added or removed.
	was := map[string]string{}
	for i := range before.Elements {
		element := &before.Elements[i]
		was[scoped(before, element.Key)] = looksOf(element, element.Bounds)
	}
	now := map[string]bool{}
	for i := range after.Elements {
		now[scoped(after, after.Elements[i].Key)] = true
	}
	diff := &Diff{Added: []string{}, Removed: []string{}, Changed: []string{}}
	for i := range after.Elements {
		element := &after.Elements[i]
		if element.Inner && !full {
			continue
		}
		looked, had := was[scoped(after, element.Key)]
		switch {
		case !had:
			diff.Added = append(diff.Added, e.ref(after, element))
		case looked != looksOf(element, element.Bounds):
			diff.Changed = append(diff.Changed, e.ref(after, element))
		}
	}
	for i := range before.Elements {
		element := &before.Elements[i]
		if _, given := e.refOf[scoped(before, element.Key)]; given && !now[scoped(before, element.Key)] {
			diff.Removed = append(diff.Removed, e.ref(before, element))
		}
	}
	return diff
}

// Where a look after a step ends up when the aimed window is not found.
const (
	followed = iota
	closed
	gone
)

// actRun is one ui.act as it runs.
type actRun struct {
	e      *Engine
	ctx    context.Context
	params ActParams
	steps  []StepResult
	// aim is where the looks after a step go; nil is the window in front.
	aim    *Target
	closed bool
	// windowless is a window wait that began with no window.
	windowless   bool
	waitsForWind bool
	// sent is the last step the program was sent, or -1.
	sent int
}

// Act answers ui.act.
func (e *Engine) Act(ctx context.Context, params json.RawMessage) (*ActResult, error) {
	defer e.turn()()
	a := &actRun{e: e, ctx: ctx, steps: []StepResult{}, sent: -1}
	result, err := a.run(params)
	var lost *Lost
	if errors.As(err, &lost) {
		return nil, a.lostError(lost)
	}
	return result, err
}

// lostError ends an act whose program is gone, saying what is not known.
func (a *actRun) lostError(lost *Lost) error {
	if a.sent < 0 {
		return rpc.Errorf(lost.Kind, "ui.act: %s. No step was sent", lost.Why)
	}
	return rpc.Errorf(lost.Kind, "ui.act: %s. It is not known whether the last step ran (steps[%d]), and nothing is tried again: observe before you do it again", lost.Why, a.sent)
}

// reaim is where the act goes once its aimed window is not found: the app's next main window, closed, or gone.
func (a *actRun) reaim() (int, error) {
	var app string
	if a.aim != nil {
		app = a.aim.App
	}
	if app != "" && a.aim.Window != "" {
		_, err := a.e.see(a.ctx, &Target{App: app})
		if err == nil {
			a.aim = &Target{App: app}
			return followed, nil
		}
		if !isKind(err, rpc.KindNotFound) {
			return 0, err
		}
	}
	if closer, ok := a.e.source.(Closer); ok && app != "" {
		isClosed, err := closer.Closed(a.ctx, app)
		if err != nil {
			return 0, err
		}
		if isClosed {
			return closed, nil
		}
	}
	a.aim = nil
	return gone, nil
}

// after is the look after a step. With no view and no error, where says whether the aimed window is closed or gone.
func (a *actRun) after() (view *View, where int, err error) {
	view, err = a.e.see(a.ctx, a.aim)
	if err == nil || !isKind(err, rpc.KindNotFound) || a.aim == nil {
		return view, followed, err
	}
	if where, err = a.reaim(); err != nil {
		return nil, 0, err
	}
	if where != followed {
		return nil, where, nil
	}
	view, err = a.e.see(a.ctx, a.aim)
	return view, followed, err
}

func (a *actRun) refuse(kind rpc.Kind, message string) {
	a.steps = append(a.steps, StepResult{Error: &StepError{Kind: string(kind), Message: message}})
}

func (a *actRun) ranAny() bool {
	return slices.ContainsFunc(a.steps, func(s StepResult) bool { return s.Error == nil })
}

// settleAim is the act's window, settled: the aimed one, or the app's next main window once it closed; nil when none is
// left.
func (a *actRun) settleAim() (*View, error) {
	if a.closed {
		return nil, nil
	}
	view, err := a.e.settled(a.ctx, a.aim)
	// A wait that began with no window keeps its app: it never follows the foreground and never ends as closed.
	if err != nil && isKind(err, rpc.KindNotFound) && a.aim != nil && !a.windowless {
		where, reaimErr := a.reaim()
		if reaimErr != nil {
			return nil, reaimErr
		}
		if where == closed {
			a.closed = true
			return nil, nil
		}
		if where == followed || a.ranAny() {
			view, err = a.e.settled(a.ctx, a.aim)
		}
	}
	if err != nil && a.windowless && isKind(err, rpc.KindNotFound) {
		return nil, nil
	}
	return view, err
}

// frontOf is where a window expect looks: the app's main window, whichever it is now, never the window the act was aimed
// at.
func (a *actRun) frontOf() *Target {
	if a.aim == nil || a.aim.App == "" {
		return nil
	}
	return &Target{App: a.aim.App}
}

// seen is the act's final view: its window, and for a window expect the app's main window.
type seen struct{ view, front *View }

// final is read after the act's last settle. Every verdict of the act reads this one view: a set's hold, the expect, and
// the state it answers. A poll's look only says when to read it again.
func (a *actRun) final() (seen, error) {
	view, err := a.settleAim()
	if err != nil {
		return seen{}, err
	}
	if !a.waitsForWind || a.closed || a.aim == nil || a.aim.Window == "" {
		return seen{view, view}, nil
	}
	front, err := a.e.settled(a.ctx, a.frontOf())
	if err != nil && !isKind(err, rpc.KindNotFound) {
		return seen{}, err
	}
	return seen{view, front}, nil
}

func (a *actRun) run(raw json.RawMessage) (*ActResult, error) {
	e, ctx := a.e, a.ctx
	params, err := CheckAct(raw)
	if err != nil {
		return nil, err
	}
	a.params = params
	refs := []string{}
	for _, step := range params.Steps {
		refs = append(refs, step.Ref)
	}
	if params.Expect != nil {
		refs = append(refs, params.Expect.Ref)
	}
	for _, ref := range refs {
		if _, known := e.keyOf[ref]; ref != "" && !known {
			return nil, invalid("ui.act: %s is not a ref this connection was given: observe first", ref)
		}
	}
	held := e.states[params.State]
	target := params.Target
	if target == nil && held != nil {
		target = &Target{App: held.App.ID, Window: held.Window.ID}
	}
	features := e.source.Features()
	treeOff := features.Off(FeatureTree)
	a.waitsForWind = params.Expect != nil && params.Expect.Window != nil
	// A window expect reads only the window's title and role, which a source gives with the tree off too.
	if treeOff != "" && params.Expect != nil && !a.waitsForWind {
		return nil, rpc.Errorf(rpc.KindUnsupported, "ui.act: an expect reads the window's elements, and %s", treeOff)
	}
	if ctx.Err() != nil {
		return nil, aborted("ui.act")
	}
	first, err := e.see(ctx, target)
	// A wait for a window may begin with none: its app's window not there yet is what it waits for, never not_found.
	a.windowless = err != nil && isKind(err, rpc.KindNotFound) && a.waitsForWind && len(params.Steps) == 0
	if err != nil && !a.windowless {
		return nil, err
	}
	if a.windowless {
		first = nil
	}
	view := first
	// An act with neither target nor state is bound to the app it began on, so a step that opens another app never lets a
	// later step reach that one: only a nav hands the act on. A target that names only a window is bound to its app.
	switch {
	case target == nil && view != nil:
		a.aim = &Target{App: view.App.ID}
	case target != nil && target.App == "" && view != nil:
		a.aim = &Target{App: view.App.ID, Window: target.Window}
	default:
		a.aim = target
	}
	appName := "the app"
	if view != nil {
		appName = view.App.Name
	} else if a.aim != nil && a.aim.App != "" {
		appName = a.aim.App
	}

	for index, step := range params.Steps {
		if ctx.Err() != nil {
			return nil, aborted("ui.act")
		}
		if index > 0 {
			looked, where, err := a.after()
			if err != nil {
				return nil, err
			}
			if where == gone {
				a.refuse(rpc.KindStale, "the window this act aimed at is gone since the step before (it went to another app): observe again")
				break
			}
			if where == closed {
				a.closed = true
				a.refuse(rpc.KindStale, appName+" has no window left: the step before closed its last one, so this step has nothing to act on")
				break
			}
			view = looked
		}
		if view == nil {
			break
		}
		if kind, why := e.check(step, view, params.State, held, features); why != "" {
			a.refuse(kind, why)
			break
		}
		var element *Element
		if step.Ref != "" {
			element = e.elementOf(view, step.Ref)
		}
		ran, err := e.source.Run(ctx, step, StepContext{Element: element, View: view, Foreground: params.Foreground})
		if err != nil {
			var lost *Lost
			if errors.As(err, &lost) {
				if lost.Sent {
					a.sent = index
				}
				return nil, err
			}
			var refusal *rpc.Error
			if !errors.As(err, &refusal) || !stepKinds[refusal.Kind] {
				return nil, err
			}
			a.refuse(refusal.Kind, refusal.Message)
			break
		}
		a.sent = index
		a.steps = append(a.steps, StepResult{Route: ran.Route, Verified: ran.Verified})
		if step.Kind == StepNav {
			a.aim = nil
		}
	}

	read, err := a.final()
	if err != nil {
		return nil, err
	}
	// A set holds: the final view is read no sooner than SetHoldMs after the first settle, where an app that took the
	// value back answers false. The hold is waited out even when the window closed: a value that cannot be read after it
	// is not verified.
	var sets []int
	for index, step := range params.Steps {
		if step.Kind == StepSet && index < len(a.steps) && a.steps[index].Error == nil && a.steps[index].Verified {
			sets = append(sets, index)
		}
	}
	if len(sets) > 0 {
		// Waited out on the clock: a timer may fire a millisecond early, and the hold is a floor.
		until := time.Now().Add(SetHoldMs * time.Millisecond)
		for left := time.Until(until); left > 0 && ctx.Err() == nil; left = time.Until(until) {
			sleep(ctx, left)
		}
		if ctx.Err() != nil {
			return nil, aborted("ui.act")
		}
		if read, err = a.final(); err != nil {
			return nil, err
		}
	}
	met := ""
	refused := slices.ContainsFunc(a.steps, func(s StepResult) bool { return s.Error != nil })
	if expect := params.Expect; expect != nil && !refused {
		// What the expect reads: a window expect the app's main window, any other the act's window.
		judged := func(s seen) bool {
			if a.waitsForWind {
				return e.holds(expect, s.front)
			}
			return e.holds(expect, s.view)
		}
		// A quick look between final reads, the same window judged reads; nil when there is none.
		peek := func() (*View, error) {
			if a.waitsForWind {
				looked, err := e.see(ctx, a.frontOf())
				if err != nil && isKind(err, rpc.KindNotFound) {
					return nil, nil
				}
				return looked, err
			}
			looked, where, err := a.after()
			if where == closed {
				a.closed = true
			}
			return looked, err
		}
		timeout := DefaultExpectMs
		if expect.TimeoutMs != nil {
			timeout = *expect.TimeoutMs
		}
		until := time.Now().Add(time.Duration(timeout) * time.Millisecond)
		for met == "" {
			if judged(read) {
				met = "met"
				break
			}
			// A window that closed shows nothing again: what it held is gone, and what it did not hold never comes.
			if a.closed || !time.Now().Before(until) {
				met = "unmet"
				break
			}
			// Poll with quick looks until one holds, the window closes or the time is up; then read the final view again,
			// so a look caught mid-transition never decides the act.
			for {
				sleep(ctx, min(e.poll, max(0, time.Until(until))))
				if ctx.Err() != nil {
					return nil, aborted("ui.act")
				}
				looked, err := peek()
				if err != nil {
					return nil, err
				}
				if a.closed || !time.Now().Before(until) || e.holds(expect, looked) {
					break
				}
			}
			if read, err = a.final(); err != nil {
				return nil, err
			}
		}
	}
	own := read.view
	for _, index := range sets {
		if own == nil || !e.setHolds(params.Steps[index], own) {
			a.steps[index].Verified = false
		}
	}
	// A met window expect answers the window that met it; every other act answers its own window.
	answered := own
	if a.waitsForWind && met == "met" {
		answered = read.front
	}
	if a.closed || answered == nil {
		return &ActResult{Steps: a.steps, Window: "closed", Changed: true, Expect: met}, nil
	}
	state := e.remember(answered)
	return &ActResult{Steps: a.steps, State: state, Changed: first == nil || fingerprint(first) != fingerprint(answered), Expect: met}, nil
}

// setHolds is whether a set's value is still what it set: a switch's or checkbox's checked flag, else the value.
func (e *Engine) setHolds(step Step, view *View) bool {
	element := e.elementOf(view, step.Ref)
	if element == nil {
		return false
	}
	// A secure field's value is never read (valueOf): its set stands as the source verified it.
	if slices.Contains(element.Flags, "secure") {
		return true
	}
	switch element.Role {
	case "switch", "checkbox", "radio":
		return !element.Unread && (step.Value == "on") == slices.Contains(element.Flags, "checked")
	}
	value := valueOf(element)
	return value != nil && *value == step.Value
}

func contains(r Rect, p Point) bool {
	return p[0] >= r[0] && p[1] >= r[1] && p[0] < r[0]+r[2] && p[1] < r[1]+r[3]
}

// under is the deepest element under a point: the last in order whose bounds hold it.
func under(view *View, p Point) *Element {
	for i := len(view.Elements) - 1; i >= 0; i-- {
		if !view.Elements[i].Placeless && contains(view.Elements[i].Bounds, p) {
			return &view.Elements[i]
		}
	}
	return nil
}

// check is why a step may not run against this look, or "".
func (e *Engine) check(step Step, view *View, stateID string, held *View, features Features) (rpc.Kind, string) {
	if step.Kind == StepNav {
		if off := features.Off(FeatureNav); off != "" {
			return rpc.KindUnsupported, "nav " + step.Nav + ": " + off
		}
	}
	if step.Ref != "" && e.elementOf(view, step.Ref) == nil {
		if e.alike[step.Ref] {
			return rpc.KindStale, step.Ref + " cannot be told apart from another element of the same kind, name and place, so it is not found again: click a point of it instead"
		}
		return rpc.KindStale, step.Ref + " is gone: its element is no longer in the window. Observe again for fresh refs"
	}
	points := step.Points()
	if len(points) == 0 {
		return "", ""
	}
	if held == nil {
		return rpc.KindStale, "state " + stateID + " is no longer held: observe again, and read the point from the new state"
	}
	if held.Window.ID != view.Window.ID {
		return rpc.KindStale, "the window of state " + stateID + " is no longer the one in front: observe again"
	}
	for _, p := range points {
		at := "(" + strconv.Itoa(p[0]) + ", " + strconv.Itoa(p[1]) + ")"
		width, height := view.Window.Bounds[2], view.Window.Bounds[3]
		if held.Window.Bounds[2] != width || held.Window.Bounds[3] != height {
			return rpc.KindStale, "the window changed size since state " + stateID + ", so " + at + " may not land on what it showed: observe again"
		}
		if !contains(Rect{0, 0, width, height}, p) {
			return rpc.KindInvalid, at + " is outside the window, which is " + strconv.Itoa(width) + " by " + strconv.Itoa(height) + " points"
		}
		then, now := under(held, p), under(view, p)
		changed := (then == nil) != (now == nil)
		if then != nil && now != nil {
			changed = spot(then) != spot(now) || then.Bounds != now.Bounds || looksOf(then, then.Bounds) != looksOf(now, now.Bounds)
		}
		if changed {
			return rpc.KindStale, "what is at " + at + " changed since state " + stateID + ": observe again"
		}
		// With no element under the point (always so with ui.tree off), only the frame can say the window still shows what
		// the state did.
		if then == nil && held.Frame != view.Frame {
			return rpc.KindStale, "the window shows something else than at state " + stateID + ", so " + at + " may not land on what it showed: observe again"
		}
	}
	return "", ""
}

// holdsText is whether an element says text, in its name, value or desc.
func holdsText(element *Element, text string) bool {
	if element.Name != "" && strings.Contains(element.Name, text) {
		return true
	}
	if value := valueOf(element); value != nil && strings.Contains(*value, text) {
		return true
	}
	return element.Desc != "" && strings.Contains(element.Desc, text)
}

// holds is whether the expect holds on a look; no look (no window) shows nothing, so only a gone expect holds there.
func (e *Engine) holds(expect *Expect, view *View) bool {
	found := false
	switch {
	case view == nil:
	case expect.Window != nil:
		title, role := expect.Window.Title, expect.Window.Role
		found = true
		if title != nil && (view.Window.Title == "" || !strings.Contains(view.Window.Title, *title)) {
			found = false
		}
		is := view.Window.Role
		if is == "" {
			is = "window"
		}
		if role != nil && is != *role {
			found = false
		}
	case expect.Ref != "":
		element := e.elementOf(view, expect.Ref)
		found = element != nil && (expect.Text == nil || holdsText(element, *expect.Text))
	default:
		for i := range view.Elements {
			if holdsText(&view.Elements[i], *expect.Text) {
				found = true
				break
			}
		}
	}
	return found != expect.Gone
}

// settled looks until two looks Quiet apart are the same, or Settle passes: the settled look.
func (e *Engine) settled(ctx context.Context, target *Target) (*View, error) {
	until := time.Now().Add(e.settle)
	last, err := e.see(ctx, target)
	if err != nil {
		return nil, err
	}
	for e.quiet > 0 && time.Now().Before(until) {
		sleep(ctx, min(e.quiet, max(0, time.Until(until))))
		if ctx.Err() != nil {
			return nil, aborted("ui.act")
		}
		next, err := e.see(ctx, target)
		if err != nil {
			return nil, err
		}
		quiet := fingerprint(next) == fingerprint(last)
		last = next
		if quiet {
			break
		}
	}
	return last, nil
}

// MarshalJSON writes a step's result as the protocol has it: a refusal alone, or a route and its readback.
func (s StepResult) MarshalJSON() ([]byte, error) {
	if s.Error != nil {
		return json.Marshal(struct {
			Error *StepError `json:"error"`
		}{s.Error})
	}
	return json.Marshal(struct {
		Route    string `json:"route"`
		Verified bool   `json:"verified"`
	}{s.Route, s.Verified})
}
