package ui

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

var protocolPath = "../../../../../spec/computer/protocol.json"

func TestNamesAndLimitsAreTheProtocols(t *testing.T) {
	data, err := os.ReadFile(protocolPath)
	if err != nil {
		t.Fatal(err)
	}
	var protocol struct {
		Limits   map[string]int    `json:"limits"`
		UIRoles  []string          `json:"uiRoles"`
		UIFlags  []string          `json:"uiFlags"`
		Features map[string]string `json:"features"`
		Errors   []string          `json:"errorKinds"`
	}
	if err := json.Unmarshal(data, &protocol); err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string]int{
		"maxLineBytes": MaxLineBytes, "maxChunkBytes": MaxChunkBytes, "maxUiNodes": MaxUINodes, "maxSteps": MaxSteps,
		"maxBatchWaitMs": MaxBatchWaitMs, "maxExpectMs": MaxExpectMs, "defaultExpectMs": DefaultExpectMs,
		"maxSettleMs": MaxSettleMs, "setHoldMs": SetHoldMs, "minImageEdge": MinImageEdge, "maxImageEdge": MaxImageEdge,
		"defaultImageEdge": DefaultEdge,
	} {
		if protocol.Limits[name] != got {
			t.Errorf("%s is %d here and %d in protocol.json", name, got, protocol.Limits[name])
		}
	}
	if !slices.Equal(Roles, protocol.UIRoles) {
		t.Errorf("roles %v, protocol.json %v", Roles, protocol.UIRoles)
	}
	if !slices.Equal(Flags, protocol.UIFlags) {
		t.Errorf("flags %v, protocol.json %v", Flags, protocol.UIFlags)
	}
	for _, feature := range []string{FeatureTree, FeatureImage, FeatureBackground, FeatureForeground, FeaturePage, FeatureNav} {
		if _, listed := protocol.Features[feature]; !listed {
			t.Errorf("%s is no feature of protocol.json", feature)
		}
	}
	for kind := range stepKinds {
		if !slices.Contains(protocol.Errors, string(kind)) {
			t.Errorf("%s is no errorKind of protocol.json", kind)
		}
	}
}

// fake is a source the test scripts: views by window, and what a step does to them.
type fake struct {
	mu       sync.Mutex
	features Features
	front    string
	windows  map[string]*View
	closedIs map[string]bool
	ran      []string
	looks    int
	run      func(f *fake, step Step, with StepContext) (Run, error)
	onLook   func(f *fake)
	lookErr  error
}

func (f *fake) Features() Features { return f.features }

func clone(view *View) *View {
	out := *view
	out.Elements = slices.Clone(view.Elements)
	return &out
}

func (f *fake) Look(_ context.Context, target *Target) (*View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.looks++
	if f.onLook != nil {
		f.onLook(f)
	}
	if f.lookErr != nil {
		return nil, f.lookErr
	}
	id := f.front
	if target != nil && target.Window != "" {
		id = target.Window
	} else if target != nil && target.App != "" {
		id = ""
		for key, view := range f.windows {
			if view.App.ID == target.App && (id == "" || key == f.front) {
				id = key
			}
		}
	}
	view := f.windows[id]
	if view == nil || (target != nil && target.App != "" && view.App.ID != target.App) {
		return nil, rpc.Errorf(rpc.KindNotFound, "no such window")
	}
	return clone(view), nil
}

func (f *fake) Image(context.Context, *View, int) (*Image, error) {
	return &Image{Format: "png", Width: 1, Height: 1, Data: "AA=="}, nil
}

func (f *fake) Run(_ context.Context, step Step, with StepContext) (Run, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ran = append(f.ran, step.Kind+" "+step.Ref)
	if f.run != nil {
		return f.run(f, step, with)
	}
	return Run{Route: RouteSemantic}, nil
}

func (f *fake) Closed(_ context.Context, app string) (bool, error) { return f.closedIs[app], nil }

func text(s string) *string { return &s }

func element(view *View, key string) *Element {
	for i := range view.Elements {
		if view.Elements[i].Key == key {
			return &view.Elements[i]
		}
	}
	return nil
}

func without(view *View, key string) {
	view.Elements = slices.DeleteFunc(view.Elements, func(e Element) bool { return e.Key == key })
}

// book is one app with one window: a toolbar with two buttons, a field, a checkbox, a password and a grid.
func book() *fake {
	view := &View{
		App:    App{ID: "sheet.exe", Name: "Sheet", PID: 7},
		Window: Window{ID: "10", Title: "Book", Bounds: Rect{100, 100, 400, 300}},
		Elements: []Element{
			{Key: "bar", Role: "toolbar", Bounds: Rect{0, 0, 400, 40}},
			{Key: "save", Parent: "bar", Role: "button", Name: "Save", Bounds: Rect{10, 10, 40, 20}, Actions: []string{"invoke"}},
			{Key: "name", Role: "textbox", Name: "Name box", Value: text("A1"), Bounds: Rect{10, 50, 100, 20}, Actions: []string{"set_value"}},
			{Key: "wrap", Role: "checkbox", Name: "Wrap", Bounds: Rect{150, 50, 60, 20}, Actions: []string{"toggle"}},
			{Key: "pass", Role: "textbox", Name: "Password", Value: text("hunter2"), Bounds: Rect{10, 80, 100, 20}, Flags: []string{"secure"}},
			{Key: "grid", Role: "table", Name: "Grid", Bounds: Rect{0, 120, 400, 180}},
			{Key: "a1", Parent: "grid", Role: "cell", Name: "A1", Bounds: Rect{0, 140, 80, 20}, Inner: true},
		},
	}
	return &fake{
		features: Features{FeatureTree: "", FeatureImage: "", FeatureBackground: "", FeatureForeground: ""},
		front:    "10", windows: map[string]*View{"10": view}, closedIs: map[string]bool{},
	}
}

func engine(source Source) *Engine {
	return New(source, Options{Quiet: -1, Poll: time.Millisecond})
}

func observe(t *testing.T, e *Engine, params string) *ObserveResult {
	t.Helper()
	result, err := e.Observe(context.Background(), json.RawMessage(params))
	if err != nil {
		t.Fatalf("observe %s: %v", params, err)
	}
	return result
}

func act(t *testing.T, e *Engine, params string) *ActResult {
	t.Helper()
	result, err := e.Act(context.Background(), json.RawMessage(params))
	if err != nil {
		t.Fatalf("act %s: %v", params, err)
	}
	return result
}

func node(t *testing.T, result *ObserveResult, name string) Node {
	t.Helper()
	for _, n := range result.Nodes {
		if n.Name == name {
			return n
		}
	}
	t.Fatalf("no node %q in %s", name, encoded(result))
	return Node{}
}

func refused(t *testing.T, result *ActResult, index int, kind rpc.Kind, words string) {
	t.Helper()
	if len(result.Steps) != index+1 || result.Steps[index].Error == nil {
		t.Fatalf("steps[%d] was not the refusal that ends the act: %s", index, encoded(result))
	}
	if got := result.Steps[index].Error; got.Kind != string(kind) || !strings.Contains(got.Message, words) {
		t.Fatalf("refused %s %q, want %s with %q", got.Kind, got.Message, kind, words)
	}
}

func wantKind(t *testing.T, err error, kind rpc.Kind, words string) {
	t.Helper()
	var e *rpc.Error
	if !errors.As(err, &e) || e.Kind != kind || !strings.Contains(e.Message, words) {
		t.Fatalf("got %v, want %s with %q", err, kind, words)
	}
}

func TestParamsAreCheckedWholeBeforeAnyStep(t *testing.T) {
	many := strings.TrimSuffix(strings.Repeat(`{"key":"a"},`, MaxSteps+1), ",")
	for _, row := range []struct {
		params string
		kind   rpc.Kind
		words  string
	}{
		{``, rpc.KindInvalid, "params are not an object"},
		{`[]`, rpc.KindInvalid, "params are not an object"},
		{`{"steps":[],"extra":1}`, rpc.KindInvalid, `no param "extra"`},
		{`{"steps":1}`, rpc.KindInvalid, "steps is not a list"},
		{`{"steps":[]}`, rpc.KindInvalid, "nothing to do"},
		{`{"steps":[{}]}`, rpc.KindInvalid, "names no step"},
		{`{"steps":[{"press":"@e1","set":"@e1"}]}`, rpc.KindInvalid, "press and set"},
		{`{"steps":[{"press":"e1"}]}`, rpc.KindInvalid, "not a ref"},
		{`{"steps":[{"press":"@e1","x":1}]}`, rpc.KindInvalid, `has no field "x"`},
		{`{"steps":[{"press":"@e1","":1,"x":1}]}`, rpc.KindInvalid, `has no field ""`},
		{`{"steps":[],"":1,"stats":"s1"}`, rpc.KindInvalid, `no param ""`},
		{`{"steps":[{"click":"@e1","button":"middle"}]}`, rpc.KindInvalid, `"left" or "right"`},
		{`{"steps":[{"click":"@e1","count":4}]}`, rpc.KindInvalid, "1, 2 or 3"},
		{`{"steps":[{"click":[1.5,2]}]}`, rpc.KindInvalid, "a point [x, y]"},
		{`{"steps":[{"click":[1,2]}]}`, rpc.KindInvalid, "pass state"},
		{`{"steps":[{"key":"ctrl+nope"}]}`, rpc.KindInvalid, "key table's"},
		{`{"steps":[{"nav":"up"}]}`, rpc.KindInvalid, `"back", "home"`},
		{`{"steps":[{"scroll":"@e1","dy":"1"}]}`, rpc.KindInvalid, "dy is not a whole number"},
		{`{"steps":[{"drag":[[1,2]]}],"state":"s1"}`, rpc.KindInvalid, "2 or more points"},
		{`{"steps":[{"drag":[[1,2],[2,3]],"ms":300001}],"state":"s1"}`, rpc.KindLimit, "the drags ask for"},
		{`{"steps":[` + many + `]}`, rpc.KindLimit, "more than the 100"},
		{`{"steps":[],"expect":{}}`, rpc.KindInvalid, "neither text, ref nor window"},
		{`{"steps":[],"expect":{"window":{}}}`, rpc.KindInvalid, "neither title nor role"},
		{`{"steps":[],"expect":{"window":{"role":"nope"}}}`, rpc.KindInvalid, "uiRoles"},
		{`{"steps":[],"expect":{"window":{"title":"a"},"text":"a"}}`, rpc.KindInvalid, "stands alone"},
		{`{"steps":[],"expect":{"text":"a","timeoutMs":60001}}`, rpc.KindLimit, "may wait"},
		{`{"steps":[],"target":{"app":""},"expect":{"text":"a"}}`, rpc.KindNotFound, "target.app is empty"},
		{`{"steps":[],"target":{"pid":1},"expect":{"text":"a"}}`, rpc.KindInvalid, "{ app?, window? }"},
		{`{"steps":[{"press":"@e9"}]}`, rpc.KindInvalid, "@e9 is not a ref this connection was given"},
	} {
		f := book()
		_, err := engine(f).Act(context.Background(), json.RawMessage(row.params))
		wantKind(t, err, row.kind, row.words)
		if f.looks != 0 || len(f.ran) != 0 {
			t.Errorf("%s: looked %d times and ran %v before refusing", row.params, f.looks, f.ran)
		}
	}
	for params, words := range map[string]string{
		`{"full":1}`: "full is not a boolean", `{"since":1}`: "not a state id", `{"image":{}}`: "image is true, false or",
		`{"app":"x"}`: `no param "app"`,
	} {
		_, err := engine(book()).Observe(context.Background(), json.RawMessage(params))
		wantKind(t, err, rpc.KindInvalid, words)
	}
	_, err := engine(book()).Observe(context.Background(), json.RawMessage(`{"image":{"maxEdge":10}}`))
	wantKind(t, err, rpc.KindLimit, "outside 256 to 2048")
}

func TestObserveCompactFullAndSecure(t *testing.T) {
	e := engine(book())
	compact := observe(t, e, ``)
	if !compact.Truncated {
		t.Error("the inside of a grid is left out, so truncated is true")
	}
	if strings.Contains(encoded(compact), `"name":"A1"`) || node(t, compact, "Grid").Role != "table" {
		t.Errorf("the grid stays as one element: %s", encoded(compact))
	}
	full := observe(t, e, `{"full":true}`)
	if full.Truncated || node(t, full, "A1").Parent != node(t, full, "Grid").Ref {
		t.Errorf("full brings the cells: %s", encoded(full))
	}
	if strings.Contains(encoded(full), "hunter2") {
		t.Error("a secure field's value left the engine")
	}
	if node(t, full, "Grid").Ref != node(t, compact, "Grid").Ref {
		t.Error("one element has one ref")
	}
}

func TestACutReadingIsTruncated(t *testing.T) {
	f := book()
	f.windows["10"].Truncated = true
	if !observe(t, engine(f), `{"full":true}`).Truncated {
		t.Error("a source that could not read the whole window is truncated")
	}
}

func TestRuleARefStaysGoodAsLongAsItsElementExists(t *testing.T) {
	f := book()
	e := engine(f)
	ref := node(t, observe(t, e, ``), "Save").Ref
	for range 3 {
		if got := act(t, e, `{"steps":[{"press":"`+ref+`"}]}`); got.Steps[0].Error != nil {
			t.Fatal(encoded(got))
		}
	}
	without(f.windows["10"], "save")
	refused(t, act(t, e, `{"steps":[{"press":"`+ref+`"},{"press":"`+ref+`"}]}`), 0, KindStale, "is gone")
}

func TestAnElementThatCannotBeToldApartIsStale(t *testing.T) {
	f := book()
	look := 0
	f.onLook = func(f *fake) {
		look++
		for i := range f.windows["10"].Elements {
			if el := &f.windows["10"].Elements[i]; el.Alike {
				el.Key = "twin " + el.Spot + " look " + strings.Repeat("x", look)
			}
		}
	}
	f.windows["10"].Elements = append(f.windows["10"].Elements,
		Element{Key: "t1", Spot: "ok#1", Alike: true, Role: "button", Name: "OK", Bounds: Rect{300, 10, 20, 20}},
		Element{Key: "t2", Spot: "ok#2", Alike: true, Role: "button", Name: "OK", Bounds: Rect{330, 10, 20, 20}})
	e := engine(f)
	seen := observe(t, e, ``)
	refused(t, act(t, e, `{"steps":[{"press":"`+node(t, seen, "OK").Ref+`"}]}`), 0, KindStale, "cannot be told apart")
	if len(f.ran) != 0 {
		t.Fatalf("nothing is guessed: %v", f.ran)
	}
	// A point on one of them is good: it is the same place with the same look.
	got := act(t, e, `{"state":"`+seen.State+`","steps":[{"click":[310,20]}]}`)
	if got.Steps[0].Error != nil {
		t.Fatal(encoded(got))
	}
}

func TestRuleAPointIsBoundToItsState(t *testing.T) {
	for name, row := range map[string]struct {
		change func(*View)
		point  string
		kind   rpc.Kind
		words  string
	}{
		"held":            {func(*View) {}, "[20,20]", "", ""},
		"moved":           {func(v *View) { v.Window.Bounds = Rect{0, 0, 400, 300} }, "[20,20]", "", ""},
		"resized":         {func(v *View) { v.Window.Bounds = Rect{100, 100, 401, 300} }, "[20,20]", KindStale, "changed size"},
		"outside":         {func(*View) {}, "[400,20]", rpc.KindInvalid, "outside the window"},
		"under changed":   {func(v *View) { element(v, "save").Name = "Delete" }, "[20,20]", KindStale, "what is at"},
		"nothing under":   {func(v *View) { v.Frame = "other" }, "[399,299]", "", ""},
		"nothing, redraw": {func(v *View) { v.Frame = "other" }, "[399,45]", KindStale, "something else"},
		"secure under":    {func(v *View) { element(v, "pass").Value = text("changed") }, "[20,90]", "", ""},
	} {
		f := book()
		e := engine(f)
		state := observe(t, e, ``).State
		row.change(f.windows["10"])
		got := act(t, e, `{"state":"`+state+`","steps":[{"click":`+row.point+`}]}`)
		if row.kind == "" {
			if got.Steps[0].Error != nil {
				t.Errorf("%s: %s", name, encoded(got))
			}
			continue
		}
		if got.Steps[0].Error == nil || got.Steps[0].Error.Kind != string(row.kind) || !strings.Contains(got.Steps[0].Error.Message, row.words) {
			t.Errorf("%s: %s", name, encoded(got))
		}
		if len(f.ran) != 0 {
			t.Errorf("%s: ran %v", name, f.ran)
		}
	}
	f := book()
	e := engine(f)
	state := observe(t, e, ``).State
	for range StatesKept {
		observe(t, e, ``)
	}
	refused(t, act(t, e, `{"state":"`+state+`","steps":[{"click":[20,20]}]}`), 0, KindStale, "no longer held")
}

func TestRuleTheDriverWaitsNeverTheModel(t *testing.T) {
	f := book()
	looks := 0
	f.onLook = func(f *fake) {
		if looks++; looks == 6 {
			element(f.windows["10"], "name").Value = text("done")
		}
	}
	e := engine(f)
	got := act(t, e, `{"steps":[],"expect":{"text":"done","timeoutMs":2000}}`)
	if got.Expect != "met" || !got.Changed || looks < 6 {
		t.Fatalf("after %d looks: %s", looks, encoded(got))
	}
	if got := act(t, e, `{"steps":[],"expect":{"text":"never","timeoutMs":20}}`); got.Expect != "unmet" || got.Changed {
		t.Fatal(encoded(got))
	}
	if got := act(t, e, `{"steps":[],"expect":{"text":"never","gone":true,"timeoutMs":20}}`); got.Expect != "met" {
		t.Fatal(encoded(got))
	}
}

func TestRuleASettleReadsTheTree(t *testing.T) {
	f := book()
	looks := 0
	// The frame changes on every look and a row outside the window is rebuilt: neither holds a settle.
	f.onLook = func(f *fake) {
		looks++
		view := f.windows["10"]
		view.Frame = strings.Repeat("x", looks)
		without(view, "below")
		view.Elements = append(view.Elements, Element{Key: "below", Role: "text", Name: strings.Repeat("y", looks), Bounds: Rect{0, 900, 10, 10}})
	}
	e := New(f, Options{Quiet: time.Millisecond, Poll: time.Millisecond})
	got := act(t, e, `{"steps":[{"key":"a"}]}`)
	if looks != 3 || got.Changed {
		t.Fatalf("one look, then two that agree; took %d: %s", looks, encoded(got))
	}
	// An element with no known place is on the window for all the engine knows: it counts.
	f.windows["10"].Elements = append(f.windows["10"].Elements, Element{Key: "status", Role: "text", Value: text("a"), Placeless: true})
	f.run = func(f *fake, _ Step, _ StepContext) (Run, error) {
		element(f.windows["10"], "status").Value = text("b")
		return Run{Route: RouteBackground}, nil
	}
	if got := act(t, e, `{"steps":[{"key":"a"}]}`); !got.Changed {
		t.Fatal("a text with no bounds that changed is a change: " + encoded(got))
	}
}

func TestRuleASetHolds(t *testing.T) {
	setName := func(t *testing.T, verified bool, after func(*View)) *ActResult {
		t.Helper()
		f := book()
		f.run = func(f *fake, step Step, _ StepContext) (Run, error) {
			element(f.windows["10"], "name").Value = text(step.Value)
			if after != nil {
				after(f.windows["10"])
			}
			return Run{Route: RouteSemantic, Verified: verified}, nil
		}
		e := engine(f)
		ref := node(t, observe(t, e, ``), "Name box").Ref
		began := time.Now()
		got := act(t, e, `{"steps":[{"set":"`+ref+`","value":"B2"}]}`)
		if verified && time.Since(began) < SetHoldMs*time.Millisecond {
			t.Error("the hold was not waited out")
		}
		return got
	}
	if got := setName(t, true, nil); !got.Steps[0].Verified {
		t.Error("a value that holds is verified: " + encoded(got))
	}
	// Sent, and the value is not there: the source's word does not verify it.
	if got := setName(t, true, func(v *View) { element(v, "name").Value = text("") }); got.Steps[0].Verified || got.Steps[0].Error != nil {
		t.Error("an empty readback is verified false: " + encoded(got))
	}
	if got := setName(t, true, func(v *View) { element(v, "name").Value = nil }); got.Steps[0].Verified {
		t.Error("no readback is verified false: " + encoded(got))
	}
}

func TestRuleACheckboxSetReadsItsCheckedState(t *testing.T) {
	for name, row := range map[string]struct {
		unread   bool
		flags    []string
		value    string
		verified bool
	}{
		"on, checked":       {false, []string{"checked"}, "on", true},
		"on, not checked":   {false, nil, "on", false},
		"off, not checked":  {false, nil, "off", true},
		"off, state unread": {true, nil, "off", false},
	} {
		f := book()
		f.run = func(f *fake, _ Step, _ StepContext) (Run, error) {
			wrap := element(f.windows["10"], "wrap")
			wrap.Flags, wrap.Unread = row.flags, row.unread
			return Run{Route: RouteSemantic, Verified: true}, nil
		}
		e := engine(f)
		ref := node(t, observe(t, e, ``), "Wrap").Ref
		if got := act(t, e, `{"steps":[{"set":"`+ref+`","value":"`+row.value+`"}]}`); got.Steps[0].Verified != row.verified {
			t.Errorf("%s: %s", name, encoded(got))
		}
	}
}

// dialogs adds a second window of the app, in front.
func dialogs(f *fake) {
	f.windows["11"] = &View{
		App: f.windows["10"].App, Window: Window{ID: "11", Title: "Save as", Bounds: Rect{0, 0, 200, 100}, Role: "dialog"},
		Elements: []Element{{Key: "ok", Role: "button", Name: "OK", Bounds: Rect{10, 10, 40, 20}}},
	}
	f.front = "11"
}

func TestRuleAnActFollowsItsAppsWindows(t *testing.T) {
	// The step closes the aimed window: the act goes on in the app's next main window.
	f := book()
	dialogs(f)
	f.run = func(f *fake, _ Step, _ StepContext) (Run, error) {
		delete(f.windows, "11")
		f.front = "10"
		return Run{Route: RouteSemantic}, nil
	}
	e := engine(f)
	seen := observe(t, e, ``)
	got := act(t, e, `{"state":"`+seen.State+`","steps":[{"press":"`+node(t, seen, "OK").Ref+`"},{"key":"a"}]}`)
	if len(got.Steps) != 2 || got.Steps[1].Error != nil || got.State == "" || got.Window != "" {
		t.Fatal(encoded(got))
	}
	// The app has no window left: window "closed", no state, and the step after it is stale.
	f = book()
	f.run = func(f *fake, _ Step, _ StepContext) (Run, error) {
		delete(f.windows, "10")
		f.closedIs["sheet.exe"] = true
		return Run{Route: RouteSemantic}, nil
	}
	got = act(t, engine(f), `{"steps":[{"key":"a"},{"key":"b"}]}`)
	if got.Window != "closed" || got.State != "" || !got.Changed {
		t.Fatal(encoded(got))
	}
	refused(t, got, 1, KindStale, "has no window left")
	// A window expect answers the window that met it, the app's main one.
	f = book()
	f.run = func(f *fake, _ Step, _ StepContext) (Run, error) {
		dialogs(f)
		return Run{Route: RouteSemantic}, nil
	}
	got = act(t, engine(f), `{"target":{"window":"10"},"steps":[{"key":"a"}],"expect":{"window":{"role":"dialog"},"timeoutMs":100}}`)
	if got.Expect != "met" || got.State == "" {
		t.Fatal(encoded(got))
	}
}

func TestRuleAnActFollowsTheAppAStepLeavesFor(t *testing.T) {
	// A step opens another app in front: a later step never reaches it.
	f := book()
	f.run = func(f *fake, _ Step, _ StepContext) (Run, error) {
		delete(f.windows, "10")
		f.windows["20"] = &View{App: App{ID: "other.exe", Name: "Other"}, Window: Window{ID: "20", Bounds: Rect{0, 0, 10, 10}}}
		f.front = "20"
		return Run{Route: RouteSemantic}, nil
	}
	got := act(t, engine(f), `{"steps":[{"key":"a"},{"key":"b"}]}`)
	refused(t, got, 1, KindStale, "gone since the step before")
	if len(f.ran) != 1 || got.State == "" {
		t.Fatalf("ran %v: %s", f.ran, encoded(got))
	}
}

func TestRuleNothingSilent(t *testing.T) {
	// A refusal ends the steps, in words, and the expect is not judged.
	f := book()
	f.run = func(*fake, Step, StepContext) (Run, error) {
		return Run{}, rpc.Errorf(rpc.KindDenied, "not without foreground")
	}
	got := act(t, engine(f), `{"steps":[{"key":"a"},{"key":"b"}],"expect":{"text":"Book"}}`)
	refused(t, got, 0, rpc.KindDenied, "not without foreground")
	if got.Expect != "" || got.State == "" {
		t.Fatal(encoded(got))
	}
	// A feature that is off is refused with its reason.
	f = book()
	f.features[FeatureNav] = "there is no back here"
	refused(t, act(t, engine(f), `{"steps":[{"nav":"back"}]}`), 0, rpc.KindUnsupported, "there is no back here")
	f = book()
	delete(f.features, FeatureImage)
	_, err := engine(f).Observe(context.Background(), json.RawMessage(`{"image":true}`))
	wantKind(t, err, rpc.KindUnsupported, "does not offer ui.image")
	f.features[FeatureTree] = "not granted"
	_, err = engine(f).Observe(context.Background(), nil)
	wantKind(t, err, rpc.KindDenied, "nothing to see")
	f.features[FeatureImage] = ""
	seen := observe(t, engine(f), ``)
	if seen.Image == nil || len(seen.Nodes) != 0 || !strings.Contains(seen.Empty, "not granted") {
		t.Fatal(encoded(seen))
	}
	_, err = engine(f).Act(context.Background(), json.RawMessage(`{"steps":[],"expect":{"text":"a"}}`))
	wantKind(t, err, rpc.KindUnsupported, "an expect reads the window's elements")
	// A cancelled call is aborted.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = engine(book()).Act(ctx, json.RawMessage(`{"steps":[{"key":"a"}]}`))
	wantKind(t, err, rpc.KindAborted, "cancelled")
}

// held is a fake whose steps wait until the test lets them go, holding no lock of the fake's.
type held struct {
	*fake
	entered chan string
	release chan struct{}
}

func (h held) Run(_ context.Context, step Step, _ StepContext) (Run, error) {
	h.entered <- step.Chord
	<-h.release
	return Run{Route: RouteBackground}, nil
}

func (f *fake) lookCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.looks
}

func TestRuleOneAtATime(t *testing.T) {
	h := held{fake: book(), entered: make(chan string, 8), release: make(chan struct{})}
	e := engine(h)
	done := make(chan error, 2)
	start := func(steps string) {
		go func() {
			_, err := e.Act(context.Background(), json.RawMessage(`{"steps":[`+steps+`]}`))
			done <- err
		}()
	}
	start(`{"key":"a"},{"key":"b"}`)
	order := []string{<-h.entered}
	looked := h.lookCount()
	start(`{"key":"c"}`)
	// Long enough for the second act to have looked, had it not waited its turn.
	select {
	case key := <-h.entered:
		t.Fatalf("the second act ran %q while the first was in a step", key)
	case <-time.After(100 * time.Millisecond):
	}
	if got := h.lookCount(); got != looked {
		t.Fatalf("the second act looked at the window %d times while the first was in a step", got-looked)
	}
	close(h.release)
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	order = append(order, <-h.entered, <-h.entered)
	if !reflect.DeepEqual(order, []string{"a", "b", "c"}) {
		t.Fatalf("one act's steps interleaved with another's: %v", order)
	}
}

func TestSinceNamesWhatChanged(t *testing.T) {
	f := book()
	e := engine(f)
	before := observe(t, e, ``)
	view := f.windows["10"]
	without(view, "wrap")
	element(view, "name").Value = text("C3")
	element(view, "pass").Value = text("another")
	view.Elements = append(view.Elements, Element{Key: "new", Role: "button", Name: "New", Bounds: Rect{60, 10, 20, 20}})
	element(view, "a1").Value = text("5")
	after := observe(t, e, `{"since":"`+before.State+`"}`)
	want := &Diff{Added: []string{node(t, after, "New").Ref}, Removed: []string{node(t, before, "Wrap").Ref}, Changed: []string{node(t, after, "Name box").Ref}}
	if !reflect.DeepEqual(after.Diff, want) {
		t.Fatalf("diff %s, want %s", encoded(after.Diff), encoded(want))
	}
}

func TestAReplyFitsItsLine(t *testing.T) {
	f := book()
	for i := range 3000 {
		f.windows["10"].Elements = append(f.windows["10"].Elements, Element{Key: "row" + strings.Repeat("i", i%7) + string(rune('a'+i%26)) + string(rune(0x4e00+i)), Role: "listitem", Name: strings.Repeat("n", 600), Bounds: Rect{0, 0, 1, 1}})
	}
	seen := observe(t, engine(f), ``)
	if !seen.Truncated || len(encoded(seen)) > MaxLineBytes-1024 {
		t.Fatalf("%d bytes, truncated %v", len(encoded(seen)), seen.Truncated)
	}
}

func TestASourceThatIsLostEndsTheCall(t *testing.T) {
	lost := &Lost{Kind: rpc.KindRefused, Why: "the program ended"}
	f := book()
	f.lookErr = lost
	_, err := engine(f).Observe(context.Background(), nil)
	wantKind(t, err, rpc.KindRefused, "ui.observe: the program ended")
	_, err = engine(f).Act(context.Background(), json.RawMessage(`{"steps":[{"key":"a"}]}`))
	wantKind(t, err, rpc.KindRefused, "No step was sent")

	// In the step itself.
	f = book()
	f.run = func(*fake, Step, StepContext) (Run, error) {
		return Run{}, &Lost{Kind: rpc.KindTimeout, Why: "the program did not answer", Sent: true}
	}
	_, err = engine(f).Act(context.Background(), json.RawMessage(`{"steps":[{"key":"a"},{"key":"b"}]}`))
	wantKind(t, err, rpc.KindTimeout, "not known whether the last step ran (steps[0])")
	if len(f.ran) != 1 {
		t.Fatalf("a step was repeated or another run: %v", f.ran)
	}

	// In the look after the steps.
	f = book()
	f.run = func(f *fake, _ Step, _ StepContext) (Run, error) {
		f.lookErr = lost
		return Run{Route: RouteBackground}, nil
	}
	_, err = engine(f).Act(context.Background(), json.RawMessage(`{"steps":[{"key":"a"}]}`))
	wantKind(t, err, rpc.KindRefused, "not known whether the last step ran (steps[0])")
}
