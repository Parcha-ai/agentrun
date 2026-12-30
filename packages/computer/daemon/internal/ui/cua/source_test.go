package cua

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"go/parser"
	"go/token"
	"io"
	"log"
	"log/slog"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/ui"
)

func node(t *testing.T, seen *ui.ObserveResult, name string) ui.Node {
	t.Helper()
	for _, n := range seen.Nodes {
		if n.Name == name {
			return n
		}
	}
	t.Fatalf("no node %q in %s", name, asJSON(seen.Nodes))
	return ui.Node{}
}

func named(seen *ui.ObserveResult, name string) bool {
	return slices.ContainsFunc(seen.Nodes, func(n ui.Node) bool { return n.Name == name })
}

func TestAWindowAsTheEngineShowsIt(t *testing.T) {
	r := newRig(t)
	seen := r.observe(``)
	if seen.App != (ui.App{ID: "EXCEL.EXE", Name: "EXCEL", PID: 42}) || seen.Window.ID != "1001" || seen.Window.Bounds != (ui.Rect{100, 100, 800, 600}) {
		t.Fatalf("the window in front, by its stacking order: %s", asJSON(seen))
	}
	save := node(t, seen, "Save")
	if save.Role != "button" || save.ID != "FileSave" || save.Bounds != (ui.Rect{80, 10, 60, 20}) || !slices.Equal(save.Actions, []string{"invoke"}) {
		t.Errorf("bounds are from the window's corner: %s", asJSON(save))
	}
	bar := node(t, seen, "Formula Bar")
	if bar.Role != "textbox" || bar.Value == nil || *bar.Value != "Payroll total" || node(t, seen, "Bold").Role != "switch" {
		t.Errorf("%s", asJSON(seen.Nodes))
	}
}

// Without cells by default, with them when full.
func TestAGridsInsideIsLeftOutUnlessFull(t *testing.T) {
	r := newRig(t)
	compact := r.observe(``)
	if !compact.Truncated || named(compact, "A1") || named(compact, "4200") || node(t, compact, "Grid").Role != "table" {
		t.Fatalf("the grid stays, as one element: %s", asJSON(compact))
	}
	full := r.observe(`{"full":true}`)
	if full.Truncated || !named(full, "4200") || node(t, full, "A1").Role != "cell" || node(t, full, "A1").Parent != node(t, full, "Grid").Ref {
		t.Fatalf("full brings the cells: %s", asJSON(full))
	}
	// A grid with no name and nothing to do but hold its cells stays too.
	r.fake.locked(func() {
		grid := r.fake.trees[1001].elements[gridIndex]
		grid["label"], grid["automation_id"], grid["actions"] = "", "", []string{"scroll"}
	})
	if !slices.ContainsFunc(r.observe(``).Nodes, func(n ui.Node) bool { return n.Role == "table" }) {
		t.Fatal("an unnamed grid was left out")
	}
}

func TestEveryReadingHasItsOwnTimeLimit(t *testing.T) {
	r := newRig(t)
	r.observe(``)
	read := r.fake.sentCalls("get_window_state")[0].args
	if intOf(read["timeout_ms"]) != int(quick.Read.Milliseconds()) || intOf(read["max_elements"]) != 5000 || intOf(read["max_depth"]) != 25 {
		t.Fatalf("a reading without the source's own limits: %v", read)
	}
}

func TestAReadingCutShortIsTruncated(t *testing.T) {
	for name, extra := range map[string]obj{
		"ran out of time":    {"truncated": true, "truncation_reason": "timeout"},
		"incomplete":         {"elements_complete": false},
		"not said complete":  {"elements_complete": nil},
		"observations cut":   {"observations_truncated": true},
		"a degraded reading": {"degraded": true, "degraded_reason": "msaa_fallback_partial"},
	} {
		r := newRig(t)
		r.fake.locked(func() { r.fake.trees[1001].extra = extra })
		if !r.observe(`{"full":true}`).Truncated {
			t.Errorf("%s: truncated is false", name)
		}
	}
}

// "Sent" is never believed: the value is read back.
func TestASetIsVerifiedOnlyByReadingItBack(t *testing.T) {
	r := newRig(t)
	ref := r.ref("Formula Bar")
	// The program says it sent the value, and the field stays as it was.
	step(t, r.on(`{"set":"`+ref+`","value":"=SUM(1,2)"}`), "semantic", false)
	// It stays empty.
	r.fake.locked(func() { delete(r.fake.trees[1001].elements[2], "value") })
	step(t, r.on(`{"set":"`+ref+`","value":"=SUM(1,2)"}`), "semantic", false)
	// It takes the value.
	r.fake.locked(func() {
		r.fake.hook = func(f *fake, name string, args obj) obj {
			if name == "set_value" {
				f.trees[1001].elements[2]["value"] = args["value"]
			}
			return nil
		}
	})
	step(t, r.on(`{"set":"`+ref+`","value":"forty"}`), "semantic", true)
	// The program saw its own write not take.
	r.fake.locked(func() {
		r.fake.hook = func(_ *fake, name string, _ obj) obj {
			if name == "set_value" {
				return failed("write_not_applied", "mismatch", "the value is still forty")
			}
			return nil
		}
	})
	step(t, r.on(`{"set":"`+ref+`","value":"fifty"}`), "semantic", false)
}

func TestASetOfACellIsRefusedBeforeAnythingIsSent(t *testing.T) {
	r := newRig(t)
	got := r.on(`{"set":"`+r.ref("A1")+`","value":"5"}`, realInput)
	stepRefused(t, got, rpc.KindUnsupported, "This cell takes typing: press it, then type.")
	if got.Steps[0].Error.Message != "This cell takes typing: press it, then type." {
		t.Fatal(got.Steps[0].Error.Message)
	}
	if calls := r.fake.sentCalls(); len(calls) != 0 {
		t.Fatalf("something was sent: %v", calls)
	}
}

func TestPressToggleAndChooseWorkByName(t *testing.T) {
	r := newRig(t)
	// Another window covers Excel: a step by name needs no window in front.
	r.fake.locked(func() { r.fake.windows[1]["z_index"] = 9 })
	save, bold, a1, font := r.ref("Save"), r.ref("Bold"), r.ref("A1"), r.ref("Font")
	for _, row := range []struct {
		step, action string
	}{
		{`{"press":"` + save + `"}`, ""},
		{`{"perform":"` + bold + `","action":"toggle"}`, ""},
		{`{"press":"` + a1 + `"}`, "select"},
		{`{"click":"` + a1 + `"}`, "select"},
		{`{"perform":"` + font + `","action":"expand"}`, "expand"},
	} {
		before := len(r.fake.sentCalls())
		step(t, r.on(row.step), "semantic", false)
		calls := r.fake.sentCalls()[before:]
		action, _ := calls[0].args["action"].(string)
		if len(calls) != 1 || calls[0].name != "click" || action != row.action || calls[0].args["delivery_mode"] != "background" {
			t.Errorf("%s: %v", row.step, calls)
		}
	}
	stepRefused(t, r.on(`{"perform":"`+save+`","action":"toggle"}`), rpc.KindUnsupported, `no action "toggle"`)
	stepRefused(t, r.on(`{"drag":[[1,1],[2,2]]}`, `,"state":"`+r.observe(`{"target":{"window":"1001"}}`).State+`"`), rpc.KindUnsupported, "cannot drag")
	stepRefused(t, r.on(`{"nav":"back"}`), rpc.KindUnsupported, "does not offer ui.nav")
}

func TestASwitchIsSetByOneClickAndReadBack(t *testing.T) {
	r := newRig(t)
	lines, radio := r.ref("Gridlines"), r.ref("Landscape")
	r.fake.locked(func() {
		r.fake.hook = func(f *fake, name string, args obj) obj {
			if name == "click" {
				index, _ := strconv.Atoi(strings.Split(args["element_token"].(string), ":")[1])
				f.trees[1001].elements[index]["selected"] = true
			}
			return nil
		}
	})
	step(t, r.on(`{"set":"`+lines+`","value":"on"}`), "semantic", true)
	// Already on: nothing is clicked.
	step(t, r.on(`{"set":"`+lines+`","value":"on"}`), "semantic", true)
	step(t, r.on(`{"set":"`+radio+`","value":"on"}`), "semantic", true)
	if calls := r.fake.sentCalls(); len(calls) != 2 || calls[1].args["action"] != "select" {
		t.Fatal(calls)
	}
	stepRefused(t, r.on(`{"set":"`+radio+`","value":"off"}`), rpc.KindRefused, "choosing another")
	stepRefused(t, r.on(`{"set":"`+lines+`","value":"yes"}`), rpc.KindInvalid, `"on" or "off"`)
	// A state that cannot be read is not guessed at.
	r.fake.locked(func() { delete(r.fake.trees[1001].elements[3], "selected") })
	stepRefused(t, r.on(`{"set":"`+lines+`","value":"off"}`), rpc.KindRefused, "cannot be read")
}

func TestARefOverThreeReadingsWithNewTokens(t *testing.T) {
	r := newRig(t)
	ref := r.ref("Save")
	var tokens []string
	for range 3 {
		step(t, r.on(`{"press":"`+ref+`"}`), "semantic", false)
		calls := r.fake.sentCalls("click")
		tokens = append(tokens, calls[len(calls)-1].args["element_token"].(string))
	}
	slices.Sort(tokens)
	if len(slices.Compact(tokens)) != 3 {
		t.Fatalf("each step takes its reading's token: %v", tokens)
	}
	// It moved and its neighbours changed: it is still the one element of its kind, name, id and place.
	r.fake.locked(func() {
		r.fake.trees[1001].elements[1]["frame"] = frame(300, 10, 60, 20)
		r.fake.trees[1001].elements[2]["value"] = "other"
	})
	step(t, r.on(`{"press":"`+ref+`"}`), "semantic", false)
}

func TestTwoButtonsOfOneNameAreNeverGuessed(t *testing.T) {
	r := newRig(t)
	ref := r.ref("Save")
	twin := el("Button", "Save", 300, 10, []string{"invoke"}, obj{"automation_id": "FileSave"})
	r.fake.locked(func() { r.fake.trees[1001].elements = append(r.fake.trees[1001].elements, twin) })
	stepRefused(t, r.on(`{"press":"`+ref+`"}`), ui.KindStale, "gone")
	// Refs given while there are two are stale at once.
	stepRefused(t, r.on(`{"press":"`+r.ref("Save")+`"}`), ui.KindStale, "cannot be told apart")
	if calls := r.fake.sentCalls(); len(calls) != 0 {
		t.Fatalf("one of them was guessed: %v", calls)
	}
	// One goes again. The old ref named one of two, so it does not come back to mean the other.
	r.fake.locked(func() { r.fake.trees[1001].elements = r.fake.trees[1001].elements[:len(r.fake.trees[1001].elements)-1] })
	stepRefused(t, r.on(`{"press":"`+ref+`"}`), ui.KindStale, "gone")
	step(t, r.on(`{"press":"`+r.ref("Save")+`"}`), "semantic", false)
}

func TestAnElementThatIsGoneIsStale(t *testing.T) {
	r := newRig(t)
	ref := r.ref("Gridlines")
	r.fake.locked(func() { r.fake.trees[1001].elements[3]["label"] = "Headings" })
	stepRefused(t, r.on(`{"press":"`+ref+`"}`), ui.KindStale, "gone")
	if calls := r.fake.sentCalls(); len(calls) != 0 {
		t.Fatal(calls)
	}
}

func TestAWindowOfAnotherProcessIsRefused(t *testing.T) {
	r := newRig(t)
	_, err := r.engine.Observe(context.Background(), json.RawMessage(`{"target":{"app":"EXCEL.EXE","window":"2002"}}`))
	failure(t, err, rpc.KindNotFound, "belongs to another app")
	_, err = r.tryAct(`{"target":{"app":"EXCEL.EXE","window":"2002"},"steps":[{"key":"a"}],"foreground":true}`)
	failure(t, err, rpc.KindNotFound, "belongs to another app")
	if len(r.fake.sentCalls("get_window_state")) != 0 || len(r.fake.sentCalls()) != 0 {
		t.Fatal("the other window was read or touched")
	}
	// The program answering for another process than the one asked for.
	r.fake.locked(func() { r.fake.trees[1001].extra = obj{"pid": 77} })
	_, err = r.engine.Observe(context.Background(), nil)
	failure(t, err, rpc.KindRefused, "another window or process")
	// Every call on a window names both.
	for _, c := range r.fake.sentCalls("get_window_state", "click", "set_value", "type_text", "press_key", "scroll") {
		if intOf(c.args["pid"]) == 0 || intOf(c.args["window_id"]) == 0 {
			t.Errorf("%s names no process or no window: %v", c.name, c.args)
		}
	}
}

func refusedInBackground(f *fake, name string, args obj) obj {
	if (name == "click" || name == "scroll") && args["delivery_mode"] == "background" {
		return failed("background_unavailable", "refused", "bring the window to the front")
	}
	return nil
}

func TestRealInputOnlyWhenTheCallAsksForIt(t *testing.T) {
	r := newRig(t)
	save, a1 := r.ref("Save"), r.ref("A1")
	// Typing and keys are real input: not asked for, nothing is sent.
	for _, s := range []string{`{"type":"5"}`, `{"key":"enter"}`, `{"key":"ctrl+n"}`} {
		stepRefused(t, r.on(s), rpc.KindDenied, "foreground: true")
	}
	if calls := r.fake.sentCalls(); len(calls) != 0 {
		t.Fatal(calls)
	}
	// Choose the cell by name, then type and press Enter.
	got := r.on(`{"press":"`+a1+`"},{"type":"=A2*2"},{"key":"enter"}`, realInput)
	if len(got.Steps) != 3 || got.Steps[0].Route != "semantic" || got.Steps[1].Route != "foreground" || got.Steps[2].Route != "foreground" {
		t.Fatal(asJSON(got))
	}
	calls := r.fake.sentCalls()
	if calls[1].args["delivery_mode"] != "foreground" || calls[1].args["text"] != "=A2*2" || calls[1].args["literal"] != true || calls[2].args["delivery_mode"] != "foreground" || calls[2].args["key"] != "enter" {
		t.Fatal(calls)
	}
	// What the program will not do in the background is refused, unless the call allows real input.
	r.fake.locked(func() { r.fake.hook = refusedInBackground })
	before := len(r.fake.sentCalls())
	stepRefused(t, r.on(`{"press":"`+save+`"}`), rpc.KindDenied, "foreground: true")
	if len(r.fake.sentCalls()) != before+1 {
		t.Fatal("something else was tried")
	}
	step(t, r.on(`{"press":"`+save+`"}`, realInput), "foreground", false)
	// Without a word of "nothing was sent", nothing is tried again.
	r.fake.locked(func() {
		r.fake.hook = func(_ *fake, name string, _ obj) obj {
			if name == "click" {
				return failed("background_unavailable", "unverifiable", "tried")
			}
			return nil
		}
	})
	before = len(r.fake.sentCalls())
	stepRefused(t, r.on(`{"press":"`+save+`"}`, realInput), rpc.KindRefused, "not known whether")
	if len(r.fake.sentCalls()) != before+1 {
		t.Fatal("a step was repeated")
	}
}

func TestRealInputGoesOnlyToTheNamedWindowInFront(t *testing.T) {
	r := newRig(t)
	save := r.ref("Save")
	r.fake.locked(func() { r.fake.windows[1]["z_index"] = 9 })
	for _, s := range []string{`{"type":"secret plan"}`, `{"key":"enter"}`} {
		stepRefused(t, r.on(s, realInput), ui.KindStale, "another window is in front")
	}
	r.fake.locked(func() { r.fake.hook = refusedInBackground })
	stepRefused(t, r.on(`{"press":"`+save+`"}`, realInput), ui.KindStale, "another window is in front")
	for _, c := range r.fake.sentCalls() {
		if c.args["delivery_mode"] == "foreground" || c.name == "bring_to_front" {
			t.Fatalf("real input was sent with another window in front: %v", c)
		}
	}
	// The same window id in another process, and a stacking order that cannot be read.
	for _, change := range []func(){
		func() { r.fake.windows[1]["z_index"] = 3; r.fake.windows[0]["z_index"] = 3 },
		func() { r.fake.windows[0]["z_index"] = nil },
	} {
		r.fake.locked(func() { r.fake.hook = nil; change() })
		stepRefused(t, r.on(`{"key":"enter"}`, realInput), ui.KindStale, "cannot be told")
	}
	if len(r.fake.sentCalls("press_key")) != 0 {
		t.Fatal("a key was sent")
	}
}

func TestALongTextStopsWhenAnotherWindowComesInFront(t *testing.T) {
	r := newRig(t)
	long := strings.Repeat("é", part) + strings.Repeat("b", part) + "c"
	step(t, r.on(`{"type":"`+long+`"}`, realInput), "foreground", false)
	var typed strings.Builder
	for _, c := range r.fake.sentCalls("type_text") {
		typed.WriteString(c.args["text"].(string))
	}
	if typed.String() != long || len(r.fake.sentCalls("type_text")) != 3 {
		t.Fatalf("%d parts", len(r.fake.sentCalls("type_text")))
	}
	r.fake.locked(func() {
		r.fake.hook = func(f *fake, name string, _ obj) obj {
			if name == "type_text" {
				f.windows[1]["z_index"] = 9
			}
			return nil
		}
	})
	before := len(r.fake.sentCalls("type_text"))
	stepRefused(t, r.on(`{"type":"`+long+`"},{"key":"enter"}`, realInput), ui.KindStale, "only 200 of 401 characters were typed")
	if len(r.fake.sentCalls("type_text")) != before+1 || len(r.fake.sentCalls("press_key")) != 0 {
		t.Fatal("more was sent after the window changed")
	}
}

func TestTypingIntoAField(t *testing.T) {
	r := newRig(t)
	bar, a1 := r.ref("Formula Bar"), r.ref("A1")
	step(t, r.on(`{"type":"`+strings.Repeat("a", part+1)+`","into":"`+bar+`"}`, realInput), "foreground", false)
	calls := r.fake.sentCalls("type_text")
	if calls[0].args["element_token"] == nil || calls[1].args["element_token"] != nil {
		t.Fatalf("only the first part takes the focus to the field: %v", calls)
	}
	stepRefused(t, r.on(`{"type":"5","into":"`+a1+`"}`, realInput), rpc.KindRefused, "press it, then type")
}

func TestKeys(t *testing.T) {
	r := newRig(t)
	for chord, want := range map[string]string{
		"enter": "enter [<nil>]", "ctrl+shift+end": "end [ctrl shift]", "super+e": "e [win]", "A": "a [shift]",
		"ctrl++": "+ [ctrl]", "super": "win [<nil>]",
	} {
		step(t, r.on(`{"key":"`+chord+`"}`, realInput), "foreground", false)
		calls := r.fake.sentCalls("press_key")
		args := calls[len(calls)-1].args
		held, _ := args["modifiers"].([]any)
		got := args["key"].(string) + " [" + strings.Trim(asList(held), "[]") + "]"
		if got != want {
			t.Errorf("%s: %s, want %s", chord, got, want)
		}
	}
	stepRefused(t, r.on(`{"key":"!"}`, realInput), rpc.KindUnsupported, "use a type step")
	stepRefused(t, r.on(`{"key":"a+b"}`, realInput), rpc.KindInvalid, "shift, ctrl, alt or super")
}

func asList(values []any) string {
	if len(values) == 0 {
		return "<nil>"
	}
	var out []string
	for _, v := range values {
		out = append(out, v.(string))
	}
	return strings.Join(out, " ")
}

func TestAClickAtAPointAndAScroll(t *testing.T) {
	r := newRig(t)
	grid := r.ref("Grid")
	seen := r.observe(`{"target":{"window":"1001"}}`)
	step(t, r.act(`{"state":"`+seen.State+`","steps":[{"click":[400,300],"button":"right","count":2}]}`), "semantic", false)
	args := r.fake.sentCalls("click")[0].args
	if intOf(args["x"]) != 400 || intOf(args["y"]) != 300 || args["button"] != "right" || intOf(args["count"]) != 2 || args["element_token"] != nil {
		t.Fatal(args)
	}
	step(t, r.on(`{"scroll":"`+grid+`","dy":100,"dx":-9000}`), "semantic", false)
	calls := r.fake.sentCalls("scroll")
	if len(calls) != 2 || calls[0].args["direction"] != "down" || intOf(calls[0].args["amount"]) != 3 || calls[1].args["direction"] != "left" || intOf(calls[1].args["amount"]) != 50 {
		t.Fatal(calls)
	}
	stepRefused(t, r.on(`{"scroll":"`+grid+`"}`), rpc.KindInvalid, "dx or dy")
	// A point's click reads its pixels against the last image: the step's own look is at the window's own size.
	for _, c := range r.fake.sentCalls("get_window_state") {
		if c.args["include_accessibility_tree"] != false && intOf(c.args["max_image_dimension"]) != 0 {
			t.Fatal(c.args)
		}
	}
}

func TestADisabledElementTakesNoStep(t *testing.T) {
	r := newRig(t)
	save := r.ref("Save")
	r.fake.locked(func() { r.fake.trees[1001].elements[1]["enabled"] = false })
	stepRefused(t, r.on(`{"press":"`+save+`"}`), rpc.KindRefused, "disabled")
	if len(r.fake.sentCalls()) != 0 {
		t.Fatal("sent")
	}
}

// A field set to its own name is the same field: the ref holds and the write reads back. A field with no name, whose
// label is its value, is never taken for one that had that name.
func TestAFieldSetToItsOwnNameIsTheSameField(t *testing.T) {
	r := newRig(t)
	ref := r.ref("Formula Bar")
	set := func(value string) {
		r.fake.locked(func() {
			r.fake.hook = func(f *fake, name string, args obj) obj {
				if name == "set_value" {
					f.trees[1001].elements[2]["value"] = args["value"]
				}
				return nil
			}
		})
		step(t, r.on(`{"set":"`+ref+`","value":"`+value+`"}`), "semantic", true)
	}
	set("Formula Bar")
	set("Formula Bar")
	set("forty")
	if again := r.ref("Formula Bar"); again != ref {
		t.Fatalf("the field was %s and is %s", ref, again)
	}
	// A field with no name was there beside it, and has its name as its value once it is gone: it is another field.
	beside := func(role, label string, more obj) {
		r.fake.locked(func() {
			fields := r.fake.trees[1001]
			fields.elements[2]["role"], fields.elements[2]["label"] = role, "Formula Bar"
			fields.elements = append(fields.elements[:9], el("Edit", label, 10, 140, []string{"set_value", "text"}, more))
		})
	}
	unnamed := func(value string) obj {
		return obj{"value": value, "is_password": false, "automation_id": "FormulaBar"}
	}
	set("Formula Bar")
	beside("Edit", "other", unnamed("other"))
	r.observe(`{"target":{"window":"1001"},"full":true}`)
	beside("Text", "Formula Bar", unnamed("Formula Bar"))
	stepRefused(t, r.on(`{"set":"`+ref+`","value":"x"}`), ui.KindStale, "gone")
}

// A field with no name that takes a named one's place is another field, whatever its value is.
func TestAFieldWithNoNameIsNotTheOneItReplaced(t *testing.T) {
	r := newRig(t)
	ref := r.ref("Formula Bar")
	for _, value := range []string{"Formula Bar", "other", "Formula Bar"} {
		r.fake.locked(func() {
			field := r.fake.trees[1001].elements[2]
			field["label"], field["value"] = value, value
		})
		stepRefused(t, r.on(`{"set":"`+ref+`","value":"x"}`), ui.KindStale, "gone")
	}
}

// The name is kept for a set that was applied, and only while the field shows it: not once somebody typed another value.
func TestAFieldsOwnNameIsKeptOnlyWhileItIsItsValue(t *testing.T) {
	for name, applied := range map[string]bool{"another value came between": true, "the set was not applied": false} {
		r := newRig(t)
		ref := r.ref("Formula Bar")
		show := func(label, value string) {
			r.fake.locked(func() {
				field := r.fake.trees[1001].elements[2]
				field["label"], field["value"] = label, value
			})
		}
		r.fake.locked(func() {
			r.fake.hook = func(f *fake, tool string, args obj) obj {
				if tool != "set_value" {
					return nil
				}
				f.trees[1001].elements[2]["value"] = args["value"]
				if !applied {
					return failed("write_not_applied", "mismatch", "the value is another")
				}
				return nil
			}
		})
		result := r.on(`{"set":"` + ref + `","value":"Formula Bar"}`)
		if len(result.Steps) != 1 || result.Steps[0].Verified != applied {
			t.Fatalf("%s: %s", name, asJSON(result))
		}
		if applied {
			show("Formula Bar", "other")
			r.observe(`{"target":{"window":"1001"},"full":true}`)
		}
		show("Formula Bar", "Formula Bar")
		stepRefused(t, r.on(`{"set":"`+ref+`","value":"x"}`), ui.KindStale, "gone")
	}
}

func TestAnImage(t *testing.T) {
	r := newRig(t)
	seen := r.observe(`{"image":{"maxEdge":1000}}`)
	if seen.Image == nil || seen.Image.Format != "png" || seen.Image.Width != 800 {
		t.Fatal(asJSON(seen.Image))
	}
	// Too large for one reply: asked for smaller, down to the least.
	big := base64.StdEncoding.EncodeToString(make([]byte, ui.MaxChunkBytes+1))
	r.fake.locked(func() {
		r.fake.hook = func(f *fake, name string, args obj) obj {
			if name != "get_window_state" || args["include_accessibility_tree"] != false {
				return nil
			}
			return obj{"content": []any{obj{"type": "image", "data": big, "mimeType": "image/png"}}, "structuredContent": obj{"window_id": 1001, "pid": 42}}
		}
	})
	_, err := r.engine.Observe(context.Background(), json.RawMessage(`{"image":true}`))
	failure(t, err, rpc.KindLimit, "even at 256 pixels")
}

func TestWindowsAreFollowed(t *testing.T) {
	r := newRig(t)
	// A dialog the window owns comes in front: a window expect meets it.
	r.fake.locked(func() {
		r.fake.hook = func(f *fake, name string, _ obj) obj {
			if name == "click" {
				f.windows = append(f.windows, win(1002, 42, "EXCEL.EXE", "Save As", 8))
				f.trees[1001].extra = obj{"owned_windows": []any{obj{"window_id": 1002, "title": "Save As"}}}
				f.trees[1002] = &tree{title: "Save As", elements: []obj{el("Button", "Cancel", 0, 0, []string{"invoke"}, nil)}}
			}
			return nil
		}
	})
	got := r.on(`{"press":"`+r.ref("Save")+`"}`, `,"expect":{"window":{"role":"dialog"},"timeoutMs":100}`)
	if got.Expect != "met" {
		t.Fatal(asJSON(got))
	}
	// The app's last window closes.
	r.fake.locked(func() {
		r.fake.hook = func(f *fake, name string, _ obj) obj {
			if name == "click" {
				f.windows = []obj{win(2002, 77, "notepad.exe", "Diary", 3)}
			}
			return nil
		}
		f := r.fake
		f.windows, f.trees[1001].extra = f.windows[:2], nil
	})
	got = r.on(`{"press":"` + r.ref("Save") + `"}`)
	if got.Window != "closed" || got.State != "" {
		t.Fatal(asJSON(got))
	}
}

func TestARefusalSaysWhatItNeedsAndWhatRan(t *testing.T) {
	r := newRig(t)
	lines, bar, grid := r.ref("Gridlines"), r.ref("Formula Bar"), r.ref("Grid")
	// A box that only takes a real click is clicked so when the call allows it, after the front check.
	r.fake.locked(func() { r.fake.hook = refusedInBackground })
	stepRefused(t, r.on(`{"set":"`+lines+`","value":"on"}`), rpc.KindDenied, "foreground: true")
	step(t, r.on(`{"set":"`+lines+`","value":"on"}`, realInput), "foreground", false)
	// A value is never written as real input, so asking for foreground would not help.
	r.fake.locked(func() {
		r.fake.hook = func(_ *fake, name string, _ obj) obj {
			if name == "set_value" {
				return failed("background_unavailable", "refused", "no")
			}
			return nil
		}
	})
	stepRefused(t, r.on(`{"set":"`+bar+`","value":"x"}`, realInput), rpc.KindUnsupported, "press it, then type")
	// The second axis of a scroll is refused after the first scrolled.
	r.fake.locked(func() {
		r.fake.hook = func(_ *fake, name string, args obj) obj {
			if name == "scroll" && args["direction"] == "right" {
				return failed("element_not_visible", "refused", "no")
			}
			return nil
		}
	})
	stepRefused(t, r.on(`{"scroll":"`+grid+`","dx":40,"dy":40}`), rpc.KindRefused, "it scrolled up or down but not sideways")
}

// Names, titles and values read off a window go into an answer and nowhere else.
func TestNothingReadOffAWindowIsInAnErrorOrALog(t *testing.T) {
	var logged bytes.Buffer
	before, beforeSlog := log.Writer(), slog.Default()
	log.SetOutput(&logged)
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelDebug})))
	defer func() { log.SetOutput(before); slog.SetDefault(beforeSlog) }()

	content := []string{"Bold", "Save", "Formula Bar", "Payroll total", "Gridlines", "Aptos", "Landscape", "Salary of Dana", "4200", "Quarterly", "Diary", "diary"}
	var said []string
	errorsOf := func(result *ui.ActResult, err error) {
		if err != nil {
			said = append(said, err.Error())
			return
		}
		for _, s := range result.Steps {
			if s.Error != nil {
				said = append(said, s.Error.Message)
			}
		}
	}
	// The program's own words quote what is on the window.
	quoting := "Salary of Dana: the value is 'Payroll total', not one of the options Aptos of Quarterly figures"
	for _, code := range []string{"option_not_found", "element_disabled", "stale_element_token", "background_unavailable", "app_unresponsive", "some_new_code", quoting, ""} {
		r := newRig(t)
		font := r.ref("Font")
		r.fake.locked(func() {
			r.fake.hook = func(_ *fake, name string, _ obj) obj {
				if name == "set_value" {
					return failed(code, "unverifiable", quoting)
				}
				return nil
			}
		})
		errorsOf(r.tryAct(`{"target":{"window":"1001"},"steps":[{"set":"` + font + `","value":"x"}]}`))
	}
	r := newRig(t)
	save := r.ref("Save")
	r.fake.locked(func() {
		r.fake.hook = func(f *fake, name string, _ obj) obj {
			switch name {
			case "click":
				return obj{"isError": true, "content": text(quoting)}
			}
			return nil
		}
	})
	errorsOf(r.tryAct(`{"target":{"window":"1001"},"steps":[{"press":"` + save + `"}]}`))
	r.fake.locked(func() {
		r.fake.windows[1]["z_index"] = 9
		r.fake.hook = nil
	})
	errorsOf(r.tryAct(`{"target":{"window":"1001"},"steps":[{"key":"a"}],"foreground":true}`))
	r.fake.locked(func() { r.fake.trees[1001].elements = nil })
	errorsOf(r.tryAct(`{"target":{"window":"1001"},"steps":[{"press":"` + save + `"}]}`))
	r.fake.locked(func() {
		r.fake.hook = func(*fake, string, obj) obj {
			return obj{"isError": true, "content": text(quoting)}
		}
	})
	_, err := r.engine.Observe(context.Background(), nil)
	errorsOf(nil, err)
	if len(said) < 10 {
		t.Fatalf("only %d errors were made: %q", len(said), said)
	}
	for _, message := range said {
		for _, word := range content {
			if strings.Contains(message, word) {
				t.Errorf("%q says %q, read off a window", message, word)
			}
		}
		if len(message) > 300 {
			t.Errorf("an error this long holds more than it should: %q", message)
		}
	}
	if logged.Len() != 0 {
		t.Errorf("logged: %s", logged.String())
	}
}

// Neither package can log: they import nothing that writes anywhere.
func TestNeitherPackageLogs(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	engine, err := filepath.Glob("../*.go")
	if err != nil {
		t.Fatal(err)
	}
	read := 0
	for _, path := range append(files, engine...) {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		read++
		for _, imported := range file.Imports {
			if name := strings.Trim(imported.Path.Value, `"`); name == "log" || name == "log/slog" || name == "os" {
				t.Errorf("%s imports %s", path, name)
			}
		}
	}
	if read < 8 {
		t.Fatalf("read %d files", read)
	}
}

func TestAPasswordsValueNeverLeavesTheSource(t *testing.T) {
	r := newRig(t)
	// The program redacts a field it knows to be a password; the source does not count on it. One field says it is, one
	// does not say, one is a text field's own text.
	r.fake.locked(func() {
		r.fake.trees[1001].elements = append(r.fake.trees[1001].elements,
			el("Edit", "PIN", 300, 40, []string{"set_value"}, obj{"is_password": true, "value": "hunter2"}),
			el("Edit", "hunter3", 300, 70, []string{"set_value"}, obj{"value": "hunter3"}),
			el("Edit", "Token", 300, 100, []string{"set_value"}, obj{"value": "hunter4"}))
		r.fake.trees[1001].observations = append(r.fake.trees[1001].observations,
			obj{"role": "Edit", "depth": 1, "label": "hunter5", "value": "hunter5"},
			obj{"role": "Text", "depth": 2, "label": "hunter6"},
			obj{"role": "Text", "depth": 1, "label": "after it"})
	})
	seen := r.observe(`{"full":true}`)
	for _, out := range []string{asJSON(seen)} {
		if strings.Contains(out, "hunter") {
			t.Fatalf("a secret left the source: %s", out)
		}
	}
	if !named(seen, "after it") {
		t.Error("what follows the field was dropped with it")
	}
	pin := node(t, seen, "PIN")
	if pin.Value != nil || !slices.Contains(pin.Flags, "secure") || !slices.Contains(node(t, seen, "Token").Flags, "secure") {
		t.Fatal(asJSON(pin))
	}
	if slices.Contains(node(t, seen, "Formula Bar").Flags, "secure") {
		t.Error("a field that says it is no password is not secure")
	}
	// The source itself holds no value of it, so no diff, settle or expect can tell it.
	view, err := r.source.Look(context.Background(), &ui.Target{Window: "1001"})
	if err != nil {
		t.Fatal(err)
	}
	for _, element := range view.Elements {
		if strings.Contains(asJSON(element), "hunter") {
			t.Fatalf("the source holds %s", asJSON(element))
		}
	}
	// A set of it is sent, and never verified.
	got := r.on(`{"set":"`+pin.Ref+`","value":"hunter7"}`, `,"expect":{"text":"hunter7","timeoutMs":10}`)
	step(t, got, "semantic", false)
	if got.Expect != "unmet" || strings.Contains(asJSON(got), "hunter") {
		t.Fatal(asJSON(got))
	}
}

// The program says "no password" of Edit controls alone, so what takes text and does not say so is taken for one. A
// Document and a grid's cell are read unless they say they are passwords.
func TestAFieldThatDoesNotSayCountsAsAPassword(t *testing.T) {
	no := obj{"is_password": false}
	for name, row := range map[string]struct {
		control string
		actions []string
		more    obj
		secure  bool
	}{
		"an Edit that does not say":            {"Edit", []string{"set_value", "text"}, nil, true},
		"a combo box that does not say":        {"ComboBox", []string{"set_value", "expand"}, nil, true},
		"a Document that does not say":         {"Document", []string{"set_value", "text"}, nil, false},
		"a custom field with a value":          {"Custom", []string{"set_value"}, nil, true},
		"a custom field with text alone":       {"Custom", []string{"text"}, nil, true},
		"a custom field with no pattern":       {"Custom", []string{"invoke"}, nil, true},
		"a group that takes a value":           {"Group", []string{"set_value"}, nil, true},
		"a grid cell that does not say":        {"DataItem", []string{"select", "set_value"}, nil, false},
		"a grid cell that says it is one":      {"DataItem", []string{"select", "set_value"}, obj{"is_password": true}, true},
		"an Edit that says it is none":         {"Edit", []string{"set_value"}, no, false},
		"a combo box that says it is none":     {"ComboBox", []string{"set_value"}, no, false},
		"a check box":                          {"CheckBox", []string{"toggle", "set_value"}, obj{"selected": false}, false},
		"a radio button":                       {"RadioButton", []string{"select", "set_value"}, obj{"selected": false}, false},
		"a slider":                             {"Slider", []string{"set_value"}, nil, false},
		"a spinner":                            {"Spinner", []string{"set_value"}, nil, false},
		"a progress bar":                       {"ProgressBar", []string{"set_value"}, nil, false},
		"a scroll bar":                         {"ScrollBar", []string{"set_value"}, nil, false},
		"a link, whose value is where it goes": {"Hyperlink", []string{"invoke", "set_value"}, nil, false},
		"a button":                             {"Button", []string{"invoke", "set_value"}, nil, false},
		"a text":                               {"Text", []string{"text"}, nil, false},
		"a pane that only gives its text":      {"Pane", []string{"text", "scroll"}, nil, false},
	} {
		r := newRig(t)
		more := obj{"value": "hunter2"}
		for key, value := range row.more {
			more[key] = value
		}
		r.fake.locked(func() {
			r.fake.trees[1001].elements = append(r.fake.trees[1001].elements, el(row.control, "Field", 300, 40, row.actions, more))
		})
		got := node(t, r.observe(`{"full":true}`), "Field")
		secure := slices.Contains(got.Flags, "secure")
		if secure != row.secure || secure != (got.Value == nil) {
			t.Errorf("%s: secure %v, value shown %v", name, secure, got.Value != nil)
		}
		view, err := r.source.Look(context.Background(), &ui.Target{Window: "1001"})
		if err != nil {
			t.Fatal(err)
		}
		if row.secure && strings.Contains(asJSON(view.Elements), "hunter2") {
			t.Errorf("%s: the source holds its value", name)
		}
	}
}

// A drop-down is taken for a password when it does not say, and its list can still be chosen from.
func TestWhatIsInsideAFieldTakenForAPassword(t *testing.T) {
	r := newRig(t)
	const combo, list = 9, 10
	r.fake.locked(func() {
		tree := r.fake.trees[1001]
		tree.elements = append(tree.elements,
			el("ComboBox", "Style", 300, 40, []string{"set_value", "expand"}, obj{"value": "hunter2"}),
			el("List", "Styles", 300, 70, []string{"scroll"}, obj{"parent_index": combo, "depth": 2}),
			el("ListItem", "Plain", 300, 90, []string{"select"}, obj{"parent_index": list, "depth": 3, "selected": false}),
			el("Text", "hunter3", 300, 40, []string{"text"}, obj{"parent_index": combo, "depth": 2}),
			el("Edit", "Typed", 300, 40, []string{"set_value"}, obj{"parent_index": combo, "depth": 2, "value": "hunter4"}))
		tree.observations = append(tree.observations,
			obj{"role": "Text", "depth": 2, "label": "hunter5", "parent_index": combo},
			obj{"role": "Text", "depth": 4, "label": "hunter6", "parent_index": list + 1})
	})
	seen := r.observe(`{"full":true}`)
	if out := asJSON(seen); strings.Contains(out, "hunter") {
		t.Fatalf("what was typed in it left the source: %s", out)
	}
	if node(t, seen, "Plain").Parent != node(t, seen, "Styles").Ref || node(t, seen, "Styles").Parent != node(t, seen, "Style").Ref {
		t.Fatalf("its list is gone: %s", asJSON(seen.Nodes))
	}
	step(t, r.on(`{"press":"`+node(t, seen, "Plain").Ref+`"}`), "semantic", false)
	// Its value cannot be read back, so a set of it is never verified.
	step(t, r.on(`{"set":"`+node(t, seen, "Style").Ref+`","value":"Plain"}`), "semantic", false)
}

// Nothing at all inside a field that says it is a password, or an Edit that does not say, is read, pressable or not.
func TestNothingInsideAPasswordFieldIsRead(t *testing.T) {
	for name, said := range map[string]obj{"one that says it is": {"is_password": true}, "an Edit that does not say": nil} {
		r := newRig(t)
		r.fake.locked(func() {
			tree := r.fake.trees[1001]
			tree.elements = append(tree.elements,
				el("Edit", "PIN", 300, 40, []string{"set_value"}, said),
				el("Button", "hunter2", 300, 40, []string{"invoke"}, obj{"parent_index": 9, "depth": 2}),
				el("Text", "hunter3", 300, 40, []string{"text"}, obj{"parent_index": 9, "depth": 2}))
			tree.observations = append(tree.observations, obj{"role": "Text", "depth": 2, "label": "hunter4", "parent_index": 9})
		})
		seen := r.observe(`{"full":true}`)
		if !named(seen, "PIN") || strings.Contains(asJSON(seen), "hunter") {
			t.Errorf("%s: %s", name, asJSON(seen.Nodes))
		}
	}
}

// A cell is read, and narrowly: the field it opens while it is typed into is an Edit, judged as any Edit.
func TestAnEditInsideACellThatDoesNotSayStaysShut(t *testing.T) {
	r := newRig(t)
	const cell, editor = 7, 9
	r.fake.locked(func() {
		tree := r.fake.trees[1001]
		tree.elements[cell]["value"] = "4200"
		tree.elements = append(tree.elements,
			el("Edit", "Cell editor", 0, 200, []string{"set_value", "text"}, obj{"parent_index": cell, "depth": 3, "value": "hunter2"}),
			el("Text", "hunter3", 0, 200, []string{"text"}, obj{"parent_index": editor, "depth": 4}))
		tree.observations = append(tree.observations, obj{"role": "Text", "depth": 4, "label": "hunter4", "parent_index": editor})
	})
	seen := r.observe(`{"full":true}`)
	if got := node(t, seen, "A1"); got.Value == nil || *got.Value != "4200" || slices.Contains(got.Flags, "secure") {
		t.Errorf("the cell is read: %s", asJSON(got))
	}
	edit := node(t, seen, "Cell editor")
	if edit.Parent != node(t, seen, "A1").Ref || edit.Value != nil || !slices.Contains(edit.Flags, "secure") || strings.Contains(asJSON(seen), "hunter") {
		t.Errorf("the field inside it is shut: %s", asJSON(seen.Nodes))
	}
}

func TestAProgramThatEndsInTheMiddleOfAnAct(t *testing.T) {
	r := newRig(t)
	save := r.ref("Save")
	r.fake.locked(func() {
		r.fake.raw = func(f *fake, name string, _ any, _ io.Writer) bool {
			if name != "click" {
				return false
			}
			f.die()
			return true
		}
	})
	_, err := r.tryAct(`{"target":{"window":"1001"},"steps":[{"press":"` + save + `"},{"press":"` + save + `"}]}`)
	failure(t, err, rpc.KindRefused, "not known whether the last step ran (steps[0])")
	if len(r.fake.sentCalls("click")) != 1 {
		t.Fatal("the step was repeated")
	}
	// It stays ended.
	_, err = r.engine.Observe(context.Background(), nil)
	failure(t, err, rpc.KindRefused, "the program ended")
}

func TestAProgramThatNeverAnswers(t *testing.T) {
	silent := func(of string) func(*fake, string, any, io.Writer) bool {
		return func(_ *fake, name string, _ any, _ io.Writer) bool { return name == of }
	}
	r := newRig(t)
	save := r.ref("Save")
	r.fake.locked(func() { r.fake.raw = silent("click") })
	began := time.Now()
	_, err := r.tryAct(`{"target":{"window":"1001"},"steps":[{"press":"` + save + `"}]}`)
	failure(t, err, rpc.KindTimeout, "not known whether the last step ran")
	if took := time.Since(began); took > 5*time.Second {
		t.Fatalf("it took %s", took)
	}
	if len(r.fake.sentCalls("click")) != 1 {
		t.Fatal("the step was repeated")
	}
	// It answers again later: the next call is not ended by the one that was given up on.
	r.fake.locked(func() { r.fake.raw = nil })
	r.observe(``)
	// Silent from the handshake on.
	f := newFake(t)
	f.raw = silent("set_agent_cursor")
	source := f.connect(quick)
	_, err = ui.New(source, ui.Options{}).Observe(context.Background(), nil)
	failure(t, err, rpc.KindTimeout, "did not answer")
}

func TestAProgramThatStopsReading(t *testing.T) {
	_, into := io.Pipe()
	out, _ := io.Pipe()
	source := New(out, into, quick)
	_, err := ui.New(source, ui.Options{}).Observe(context.Background(), nil)
	failure(t, err, rpc.KindTimeout, "did not answer")
}

func TestALineOf30MBAndBrokenJSON(t *testing.T) {
	for name, row := range map[string]struct {
		line  []byte
		kind  rpc.Kind
		words string
	}{
		"30 MB":           {append(bytes.Repeat([]byte("x"), 30<<20), '\n'), rpc.KindLimit, "longer than 24 MiB"},
		"broken JSON":     {[]byte(`{"jsonrpc":"2.0","id":` + "\n"), rpc.KindRefused, "not its protocol"},
		"not an object":   {[]byte("[1,2]\n"), rpc.KindRefused, "not its protocol"},
		"no result":       {[]byte(`{"jsonrpc":"2.0","id":3}` + "\n"), rpc.KindRefused, "not its protocol"},
		"half and ending": {[]byte(`{"jsonrpc"`), rpc.KindRefused, "ended"},
	} {
		f := newFake(t)
		f.raw = func(f *fake, tool string, _ any, out io.Writer) bool {
			if tool != "list_windows" {
				return false
			}
			_, _ = out.Write(row.line)
			if name == "half and ending" {
				f.die()
			}
			return true
		}
		engine := ui.New(f.connect(Options{Read: time.Second, Call: 5 * time.Second}), ui.Options{})
		_, err := engine.Observe(context.Background(), nil)
		message := failure(t, err, row.kind, row.words)
		if len(message) > 200 {
			t.Errorf("%s: %q", name, message)
		}
		_, err = engine.Observe(context.Background(), nil)
		failure(t, err, row.kind, row.words)
	}
}

func TestNotificationsAndOtherWordsArePassedOver(t *testing.T) {
	r := newRig(t)
	r.fake.locked(func() {
		r.fake.raw = func(f *fake, _ string, _ any, out io.Writer) bool {
			_, _ = out.Write([]byte(`{"jsonrpc":"2.0","method":"notifications/message","params":{}}` + "\n\n" + `{"jsonrpc":"2.0","id":999,"result":{}}` + "\n"))
			return false
		}
	})
	r.observe(``)
}

// The one function that writes to the program takes nothing off the list.
func TestACallOutsideTheListCannotBeMade(t *testing.T) {
	var written bytes.Buffer
	source := New(strings.NewReader(""), &written, quick)
	window := obj{"pid": 1, "window_id": 2}
	refused := []message{
		{Method: "tools/list"},
		{Method: "resources/read"},
		{Method: "tools/call"},
		{Method: "tools/call", Params: map[string]any{"name": "launch_app"}},
		{Method: "tools/call", Params: toolCall{Name: "get_window_state", Arguments: obj{"pid": 1, "window_id": 2, "screenshot_out_file": "x.png"}}},
		{Method: "tools/call", Params: toolCall{Name: "click", Arguments: obj{"pid": 1}}},
		{Method: "tools/call", Params: toolCall{Name: "press_key", Arguments: obj{"window_id": 2}}},
	}
	for _, name := range []string{"launch_app", "kill_app", "clipboard_read", "clipboard_write", "start_recording", "browser_navigate", "set_config", "check_for_update", "run_steps", "drag", "get_desktop_state", "invoke_menu", "bring_to_front", ""} {
		refused = append(refused, message{Method: "tools/call", Params: toolCall{Name: name, Arguments: window}})
	}
	for _, m := range refused {
		if _, err := source.send(m); err == nil {
			t.Errorf("%s %v was sent", m.Method, m.Params)
		}
	}
	if written.Len() != 0 {
		t.Fatalf("written: %s", written.String())
	}
	want := []string{"list_windows", "get_window_state", "click", "set_value", "type_text", "press_key", "scroll", "set_agent_cursor"}
	if !slices.Equal(allowedTools, want) {
		t.Fatalf("the list is %v", allowedTools)
	}
}

func TestItsPointerIsSwitchedOffAndOnlyListedToolsAreCalled(t *testing.T) {
	r := newRig(t)
	ref := r.ref("Save")
	r.on(`{"press":"`+ref+`"},{"type":"a"},{"key":"enter"}`, realInput)
	r.fake.mu.Lock()
	defer r.fake.mu.Unlock()
	if !slices.Equal(r.fake.methods[:3], []string{"initialize", "notifications/initialized", "tools/call"}) {
		t.Fatal(r.fake.methods[:3])
	}
	first := r.fake.calls[0]
	if first.name != "set_agent_cursor" || first.args["enabled"] != false || first.args["session"] == "" {
		t.Fatal(first)
	}
	for _, c := range r.fake.calls {
		if !slices.Contains(allowedTools, c.name) || c.name == "bring_to_front" {
			t.Errorf("called %s", c.name)
		}
	}
}
