package cua

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/ui"
)

const (
	// part is the most characters one call types, so the window in front is read again between the parts of a longer text.
	part = 200
	// pointsPerLine is how many points of a scroll step are one of the program's lines, of which it takes maxLines.
	pointsPerLine = 40
	maxLines      = 50
)

const (
	background = "background"
	foreground = "foreground"
)

func refused(format string, args ...any) error { return rpc.Errorf(rpc.KindRefused, format, args...) }
func unsupported(format string, args ...any) error {
	return rpc.Errorf(rpc.KindUnsupported, format, args...)
}

func needsForeground(what string) error {
	return rpc.Errorf(rpc.KindDenied, "%s is real input, which takes the call's foreground: true", what)
}

// outcome is what one input call did.
type outcome struct {
	route string
	// notApplied is a write the program saw not take.
	notApplied bool
}

// code is the program's short name for an error, held to what such a name is made of: its words can quote a window's
// content, so none of them is passed on.
func code(structured json.RawMessage) (name, effect string) {
	var said struct {
		Code    string `json:"code"`
		Effect  string `json:"effect"`
		Refusal struct {
			Code string `json:"code"`
		} `json:"refusal"`
		Error json.RawMessage `json:"error"`
	}
	_ = json.Unmarshal(structured, &said)
	var nested struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(said.Error, &nested)
	for _, candidate := range []string{said.Code, said.Refusal.Code, nested.Code} {
		if candidate != "" && len(candidate) <= 40 && strings.Trim(candidate, "abcdefghijklmnopqrstuvwxyz0123456789_") == "" {
			return candidate, said.Effect
		}
	}
	return "", said.Effect
}

// refusal is an input call's error as a step's. The second result says the program refused for want of real input, and
// sent nothing.
func refusal(structured json.RawMessage) (error, bool) {
	name, effect := code(structured)
	switch name {
	case "element_disabled":
		return refused("the element is disabled"), false
	case "stale_element_token", "window_target_mismatch", "window_target_not_found":
		return rpc.Errorf(ui.KindStale, "the window or the element changed before the step: observe again"), false
	case "background_unavailable", "foreground_required":
		if effect == "refused" {
			return needsForeground("this"), true
		}
		return refused("the program could not do it in the background, and it is not known whether part of it ran: observe before you do it again"), false
	case "background_uipi_blocked":
		return refused("the window runs with more rights than the program has, so it takes no input from it"), false
	case "foreground_unavailable":
		return refused("the window could not be brought to take real input"), false
	case "foreground_changed", "input_delivery_stalled", "text_delivery_stalled":
		return refused("another window came in front, or the app stopped taking input: part of it may have been sent, so observe before you do it again"), false
	case "window_minimized":
		return refused("the window is minimized"), false
	case "element_not_visible":
		return refused("the element is not on screen"), false
	case "app_unresponsive":
		return rpc.Errorf(rpc.KindTimeout, "the app does not respond"), false
	case "option_not_found":
		return refused("the element has no such option"), false
	case "permission_denied":
		return rpc.Errorf(rpc.KindDenied, "the program is not allowed to do that"), false
	}
	if name != "" {
		name = " (" + name + ")"
	}
	return refused("the program answered with an error%s, and it is not known whether the step ran: observe before you do it again", name), false
}

// input makes one input call on the window and reads what it did.
func (s *Source) input(ctx context.Context, tool string, native *reading, args map[string]any, delivery string) (outcome, bool, error) {
	call := map[string]any{"pid": native.pid, "window_id": native.window, "session": session}
	for name, value := range args {
		call[name] = value
	}
	if delivery != "" {
		call["delivery_mode"] = delivery
	}
	out, err := s.call(ctx, tool, call, s.options.Call)
	if err != nil {
		return outcome{}, false, err
	}
	var said struct {
		Effect string `json:"effect"`
		Route  string `json:"route"`
	}
	_ = json.Unmarshal(out.Structured, &said)
	if out.IsError {
		if name, _ := code(out.Structured); name == "write_not_applied" {
			return outcome{route: ui.RouteSemantic, notApplied: true}, false, nil
		}
		err, wantsForeground := refusal(out.Structured)
		return outcome{}, wantsForeground, err
	}
	if said.Effect == "refused" {
		return outcome{}, false, refused("the program refused the step")
	}
	route := ui.RouteBackground
	switch {
	case delivery == foreground:
		route = ui.RouteForeground
	case said.Route == "accessibility":
		route = ui.RouteSemantic
	}
	return outcome{route: route}, false, nil
}

// inFront reads, right before real input, that the window in front is still the named one of the named process: real
// input goes where the focus is, not where a call says.
func (s *Source) inFront(ctx context.Context, native *reading) error {
	windows, err := s.windows(ctx, true)
	if err != nil {
		return err
	}
	if w := front(windows); w == nil || w.ID != native.window || w.PID != native.pid {
		return rpc.Errorf(ui.KindStale, "another window is in front of this one, or which one is cannot be told, so nothing was sent")
	}
	return nil
}

// act makes an input call in the background, and as real input only when the program refused to do it there without
// having sent anything and the call allows the foreground.
func (s *Source) act(ctx context.Context, tool string, native *reading, args map[string]any, allowForeground bool) (outcome, error) {
	done, wantsForeground, err := s.input(ctx, tool, native, args, background)
	if err == nil || !wantsForeground || !allowForeground {
		return done, err
	}
	if err := s.inFront(ctx, native); err != nil {
		return outcome{}, err
	}
	done, _, err = s.input(ctx, tool, native, args, foreground)
	return done, err
}

// Run runs one step. A step it cannot run by the way asked is refused: it takes no other way.
func (s *Source) Run(ctx context.Context, step ui.Step, with ui.StepContext) (ui.Run, error) {
	native, ok := with.View.Native.(*reading)
	if !ok {
		return ui.Run{}, rpc.Errorf(rpc.KindInvalid, "that look is not this source's")
	}
	var target *known
	if with.Element != nil {
		target = native.elements[with.Element.Key]
		if target == nil {
			return ui.Run{}, rpc.Errorf(ui.KindStale, "the element is gone: observe again")
		}
		if slices.Contains(with.Element.Flags, "disabled") {
			return ui.Run{}, refused("the element is disabled")
		}
	}
	switch step.Kind {
	case ui.StepPress:
		return s.press(ctx, native, target, with.Foreground)
	case ui.StepSet:
		return s.set(ctx, step, native, with.Element, target, with.Foreground)
	case ui.StepPerform:
		return s.perform(ctx, step, native, target, with.Foreground)
	case ui.StepClick:
		return s.click(ctx, step, native, target, with.Foreground)
	case ui.StepScroll:
		return s.scroll(ctx, step, native, target, with.Foreground)
	case ui.StepType:
		return s.typeText(ctx, step, native, with.Element, target, with.Foreground)
	case ui.StepKey:
		return s.key(ctx, step, native, with.Foreground)
	case ui.StepDrag:
		return ui.Run{}, unsupported("this computer cannot drag")
	}
	return ui.Run{}, unsupported("this computer does not run a %s step", step.Kind)
}

func ran(done outcome, err error) (ui.Run, error) {
	if err != nil {
		return ui.Run{}, err
	}
	return ui.Run{Route: done.route}, nil
}

// tokenOf is an element's, or a refusal for a row that takes no step.
func tokenOf(target *known) (string, error) {
	if target == nil || target.token == "" {
		return "", unsupported("this element takes no step by its ref: it is only shown")
	}
	return target.token, nil
}

// press is a click by name. A cell is chosen, which is what a press on it does.
func (s *Source) press(ctx context.Context, native *reading, target *known, allowForeground bool) (ui.Run, error) {
	element, err := tokenOf(target)
	if err != nil {
		return ui.Run{}, err
	}
	args := map[string]any{"element_token": element}
	if target.control == "DataItem" {
		args["action"] = "select"
	}
	return ran(s.act(ctx, toolClick, native, args, allowForeground))
}

// set writes a value. Its Verified asks the engine to read the value back: the program's words never verify a set. A
// cell of a grid is refused, since the program answers such a set "sent" and the cell stays as it was.
func (s *Source) set(ctx context.Context, step ui.Step, native *reading, element *ui.Element, target *known, allowForeground bool) (ui.Run, error) {
	if target == nil {
		return ui.Run{}, unsupported("a set takes a ref")
	}
	if target.control == "DataItem" {
		return ui.Run{}, unsupported("This cell takes typing: press it, then type.")
	}
	handle, err := tokenOf(target)
	if err != nil {
		return ui.Run{}, err
	}
	secure := slices.Contains(element.Flags, "secure")
	switch element.Role {
	case "checkbox", "switch":
		if step.Value != "on" && step.Value != "off" {
			return ui.Run{}, rpc.Errorf(rpc.KindInvalid, `a %s is set to "on" or "off"`, element.Role)
		}
		if element.Unread {
			return ui.Run{}, refused("whether it is on cannot be read, so it is not clicked")
		}
		if (step.Value == "on") == slices.Contains(element.Flags, "checked") {
			return ui.Run{Route: ui.RouteSemantic, Verified: true}, nil
		}
		done, err := s.act(ctx, toolClick, native, map[string]any{"element_token": handle}, allowForeground)
		if err != nil {
			return ui.Run{}, err
		}
		return ui.Run{Route: done.route, Verified: true}, nil
	case "radio":
		if step.Value != "on" {
			return ui.Run{}, refused(`a radio button is turned off by choosing another: set it to "on" or press the other`)
		}
		done, err := s.act(ctx, toolClick, native, map[string]any{"element_token": handle, "action": "select"}, allowForeground)
		if err != nil {
			return ui.Run{}, err
		}
		return ui.Run{Route: done.route, Verified: true}, nil
	}
	if !slices.Contains(target.actions, "set_value") {
		return ui.Run{}, unsupported("this element takes no value by its ref")
	}
	window := strconv.FormatUint(native.window, 10)
	delete(s.ownName, window)
	done, wantsForeground, err := s.input(ctx, toolSetValue, native, map[string]any{"element_token": handle, "value": step.Value}, "")
	if wantsForeground {
		// A value is never written as real input.
		return ui.Run{}, unsupported("this element cannot be set by its ref here: press it, then type")
	}
	if err != nil {
		return ui.Run{}, err
	}
	if step.Value == target.label && !done.notApplied {
		s.ownName[window] = target.identity
	}
	// A password is never read back, so its set is never verified.
	return ui.Run{Route: done.route, Verified: !secure && !done.notApplied}, nil
}

func (s *Source) perform(ctx context.Context, step ui.Step, native *reading, target *known, allowForeground bool) (ui.Run, error) {
	element, err := tokenOf(target)
	if err != nil {
		return ui.Run{}, err
	}
	if !slices.Contains(performable, step.Action) || !slices.Contains(target.actions, step.Action) {
		return ui.Run{}, unsupported("this element offers no action %q", step.Action)
	}
	args := map[string]any{"element_token": element}
	switch step.Action {
	case "select", "expand", "collapse":
		args["action"] = step.Action
	case "toggle":
		// The program's plain click invokes first, so it cannot toggle what it can also invoke.
		if slices.Contains(target.actions, "invoke") {
			return ui.Run{}, unsupported("this element cannot be toggled apart from pressing it")
		}
	}
	return ran(s.act(ctx, toolClick, native, args, allowForeground))
}

func (s *Source) click(ctx context.Context, step ui.Step, native *reading, target *known, allowForeground bool) (ui.Run, error) {
	args := map[string]any{}
	if step.At != nil {
		args["x"], args["y"] = step.At[0], step.At[1]
	} else {
		if step.Button == "left" && step.Count == 1 {
			return s.press(ctx, native, target, allowForeground)
		}
		element, err := tokenOf(target)
		if err != nil {
			return ui.Run{}, err
		}
		args["element_token"] = element
	}
	if step.Button != "left" {
		args["button"] = step.Button
	}
	if step.Count != 1 {
		args["count"] = step.Count
	}
	return ran(s.act(ctx, toolClick, native, args, allowForeground))
}

// scroll turns a step's points into the program's lines, one axis a call.
func (s *Source) scroll(ctx context.Context, step ui.Step, native *reading, target *known, allowForeground bool) (ui.Run, error) {
	if step.DX == 0 && step.DY == 0 {
		return ui.Run{}, rpc.Errorf(rpc.KindInvalid, "a scroll takes dx or dy")
	}
	where := map[string]any{}
	if step.At != nil {
		where["x"], where["y"] = step.At[0], step.At[1]
	} else {
		element, err := tokenOf(target)
		if err != nil {
			return ui.Run{}, err
		}
		where["element_token"] = element
	}
	var out ui.Run
	for index, axis := range []struct {
		points      int
		more, fewer string
	}{{step.DY, "down", "up"}, {step.DX, "right", "left"}} {
		if axis.points == 0 {
			continue
		}
		direction, points := axis.more, axis.points
		if points < 0 {
			direction, points = axis.fewer, -points
		}
		args := map[string]any{"direction": direction, "by": "line", "amount": max(1, min(maxLines, (points+pointsPerLine-1)/pointsPerLine))}
		for name, value := range where {
			args[name] = value
		}
		done, err := s.act(ctx, toolScroll, native, args, allowForeground)
		if err != nil {
			// The first axis has already scrolled.
			if index > 0 && step.DY != 0 {
				var lost *ui.Lost
				var said *rpc.Error
				switch {
				case errors.As(err, &lost):
					lost.Sent = true
				case errors.As(err, &said) && said.Kind != rpc.KindAborted:
					return ui.Run{}, rpc.Errorf(said.Kind, "it scrolled up or down but not sideways: %s", said.Message)
				}
			}
			return ui.Run{}, err
		}
		out.Route = done.route
	}
	return out, nil
}

// parts cuts a text into pieces of at most part characters, never between the two of a "\r\n".
func parts(text string) []string {
	var out []string
	for text != "" {
		end, count := 0, 0
		for end < len(text) && count < part {
			_, size := utf8.DecodeRuneInString(text[end:])
			end += size
			count++
		}
		if end < len(text) && text[end-1] == '\r' && text[end] == '\n' {
			end++
		}
		out = append(out, text[:end])
		text = text[end:]
	}
	return out
}

// typeText types as real input, part by part, reading the window in front before each.
func (s *Source) typeText(ctx context.Context, step ui.Step, native *reading, element *ui.Element, target *known, allowForeground bool) (ui.Run, error) {
	if !allowForeground {
		return ui.Run{}, needsForeground("typing")
	}
	var into string
	if target != nil {
		field := element.Role == "textbox" || element.Role == "searchbox" || (element.Role == "combobox" && slices.Contains(target.actions, "set_value"))
		if !field {
			return ui.Run{}, refused("that element takes no typing by its ref: a cell takes it after a press, so press it, then type")
		}
		handle, err := tokenOf(target)
		if err != nil {
			return ui.Run{}, err
		}
		into = handle
	}
	total, typed := utf8.RuneCountInString(step.Text), 0
	stopped := func(err error) error {
		var lost *ui.Lost
		if errors.As(err, &lost) {
			lost.Sent = lost.Sent || typed > 0
			return err
		}
		var said *rpc.Error
		if typed == 0 || !errors.As(err, &said) || said.Kind == rpc.KindAborted {
			return err
		}
		return rpc.Errorf(said.Kind, "only %d of %d characters were typed: %s", typed, total, said.Message)
	}
	for _, text := range parts(step.Text) {
		if err := s.inFront(ctx, native); err != nil {
			return ui.Run{}, stopped(err)
		}
		args := map[string]any{"text": text, "literal": true}
		// The first part puts the focus in the field; a later one goes where it is, so it does not select what is there.
		if typed == 0 && into != "" {
			args["element_token"] = into
		}
		if _, _, err := s.input(ctx, toolTypeText, native, args, foreground); err != nil {
			return ui.Run{}, stopped(err)
		}
		typed += utf8.RuneCountInString(text)
	}
	return ui.Run{Route: ui.RouteForeground}, nil
}

var modifiers = map[string]string{"shift": "shift", "ctrl": "ctrl", "alt": "alt", "super": "win"}

// key presses a chord as real input.
func (s *Source) key(ctx context.Context, step ui.Step, native *reading, allowForeground bool) (ui.Run, error) {
	if !allowForeground {
		return ui.Run{}, needsForeground("a key")
	}
	names := ui.ChordKeys(step.Chord)
	held := []string{}
	for _, name := range names[:len(names)-1] {
		modifier, ok := modifiers[name]
		if !ok {
			return ui.Run{}, rpc.Errorf(rpc.KindInvalid, "key %q: a chord's names before the last are shift, ctrl, alt or super", step.Chord)
		}
		held = append(held, modifier)
	}
	key := names[len(names)-1]
	if key == "super" {
		key = "win"
	}
	// The program presses a character's key without the shift it may need.
	if len(key) == 1 {
		switch c := rune(key[0]); {
		case unicode.IsUpper(c):
			key = strings.ToLower(key)
			if !slices.Contains(held, "shift") {
				held = append(held, "shift")
			}
		case !unicode.IsLower(c) && !unicode.IsDigit(c) && len(held) == 0:
			return ui.Run{}, unsupported("the key %q cannot be pressed alone here: use a type step", key)
		}
	}
	if err := s.inFront(ctx, native); err != nil {
		return ui.Run{}, err
	}
	args := map[string]any{"key": key}
	if len(held) > 0 {
		args["modifiers"] = held
	}
	done, _, err := s.input(ctx, toolPressKey, native, args, foreground)
	return ran(done, err)
}
