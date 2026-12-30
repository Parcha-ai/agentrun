package ui

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/keys"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
)

// The params of ui.observe and ui.act, checked whole before anything is looked at or run.

var stepNames = []string{StepPress, StepSet, StepPerform, StepClick, StepType, StepKey, StepNav, StepScroll, StepDrag}

// stepFields is each step's fields.
var stepFields = map[string][]string{
	StepPress:   {"press"},
	StepSet:     {"set", "value"},
	StepPerform: {"perform", "action"},
	StepClick:   {"click", "button", "count"},
	StepType:    {"type", "into"},
	StepKey:     {"key"},
	StepNav:     {"nav"},
	StepScroll:  {"scroll", "dx", "dy"},
	StepDrag:    {"drag", "ms"},
}

func invalid(format string, args ...any) error { return rpc.Errorf(rpc.KindInvalid, format, args...) }
func limit(format string, args ...any) error   { return rpc.Errorf(rpc.KindLimit, format, args...) }

// show is a value as the caller wrote it, for an error about the params.
func show(value any) string {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return "?"
	}
	return strings.TrimSuffix(out.String(), "\n")
}

// extra is the first field of object, by name, that allowed does not hold, and whether there is one.
func extra(object map[string]any, allowed ...string) (string, bool) {
	var found []string
	for field := range object {
		if !slices.Contains(allowed, field) {
			found = append(found, field)
		}
	}
	if len(found) == 0 {
		return "", false
	}
	return slices.Min(found), true
}

// whole is a JSON number with no fraction, held within what an int32 holds.
func whole(value any) (int, bool) {
	number, ok := value.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(number), 64)
	if err != nil || f != math.Trunc(f) {
		return 0, false
	}
	return int(min(max(f, math.MinInt32), math.MaxInt32)), true
}

func isRef(value any) bool {
	s, ok := value.(string)
	return ok && len(s) > 1 && s[0] == '@'
}

func point(value any) (Point, bool) {
	list, ok := value.([]any)
	if !ok || len(list) != 2 {
		return Point{}, false
	}
	x, xOK := whole(list[0])
	y, yOK := whole(list[1])
	return Point{x, y}, xOK && yOK
}

// ChordKeys is a key chord's names, in order: joined by "+", the last of them may be "+" itself ("+", "shift++").
func ChordKeys(chord string) []string {
	if chord == "+" {
		return []string{"+"}
	}
	if strings.HasSuffix(chord, "++") {
		return append(strings.Split(chord[:len(chord)-2], "+"), "+")
	}
	return strings.Split(chord, "+")
}

func chordWrong(chord string) string {
	for _, name := range ChordKeys(chord) {
		if !keys.IsKey(name) {
			return "key " + show(chord) + `: each name joined by "+" is one of the key table's (protocol.json keys) or one printable character`
		}
	}
	return ""
}

// checkStep reads one step, or says the first way it breaks its shape.
func checkStep(value any, at string) (Step, string) {
	var step Step
	s, ok := value.(map[string]any)
	if !ok {
		return step, at + " is not a step object"
	}
	var names []string
	for _, name := range stepNames {
		if _, has := s[name]; has {
			names = append(names, name)
		}
	}
	if len(names) != 1 {
		what := "no step"
		if len(names) > 1 {
			what = strings.Join(names, " and ")
		}
		return step, at + " names " + what + ": a step is exactly one of " + strings.Join(stepNames, ", ")
	}
	step.Kind = names[0]
	if field, has := extra(s, stepFields[step.Kind]...); has {
		return step, at + ": a " + step.Kind + " step has no field " + show(field)
	}
	ref := func(field string) string {
		if !isRef(s[field]) {
			return at + "." + field + " is " + show(s[field]) + `, not a ref ("@e12")`
		}
		step.Ref = s[field].(string)
		return ""
	}
	text := func(field string, into *string) string {
		v, ok := s[field].(string)
		if !ok {
			return at + "." + field + " is not a string"
		}
		*into = v
		return ""
	}
	refOrPoint := func(field string) string {
		if isRef(s[field]) {
			step.Ref = s[field].(string)
			return ""
		}
		if p, ok := point(s[field]); ok {
			step.At = &p
			return ""
		}
		return at + "." + field + " is " + show(s[field]) + `: a ref ("@e12") or a point [x, y] of whole window points`
	}
	first := func(problems ...string) string {
		for _, p := range problems {
			if p != "" {
				return p
			}
		}
		return ""
	}
	switch step.Kind {
	case StepPress:
		return step, ref("press")
	case StepSet:
		return step, first(ref("set"), text("value", &step.Value))
	case StepPerform:
		return step, first(ref("perform"), text("action", &step.Action))
	case StepClick:
		step.Button, step.Count = "left", 1
		if v, has := s["button"]; has {
			if v != "left" && v != "right" {
				return step, at + ".button is " + show(v) + `: "left" or "right"`
			}
			step.Button = v.(string)
		}
		if v, has := s["count"]; has {
			n, ok := whole(v)
			if !ok || n < 1 || n > 3 {
				return step, at + ".count is " + show(v) + ": 1, 2 or 3"
			}
			step.Count = n
		}
		return step, refOrPoint("click")
	case StepType:
		problem := text("type", &step.Text)
		if _, has := s["into"]; problem == "" && has {
			problem = ref("into")
		}
		return step, problem
	case StepKey:
		if problem := text("key", &step.Chord); problem != "" {
			return step, problem
		}
		return step, chordWrong(step.Chord)
	case StepNav:
		if v := s["nav"]; v == "back" || v == "home" || v == "app_switch" {
			step.Nav = v.(string)
			return step, ""
		}
		return step, at + ".nav is " + show(s["nav"]) + `: "back", "home" or "app_switch"`
	case StepScroll:
		for _, axis := range []struct {
			field string
			into  *int
		}{{"dx", &step.DX}, {"dy", &step.DY}} {
			if v, has := s[axis.field]; has {
				n, ok := whole(v)
				if !ok {
					return step, at + "." + axis.field + " is not a whole number of points"
				}
				*axis.into = n
			}
		}
		return step, refOrPoint("scroll")
	default: // drag
		list, ok := s["drag"].([]any)
		if ok {
			for _, v := range list {
				p, isPoint := point(v)
				if !isPoint {
					ok = false
					break
				}
				step.Path = append(step.Path, p)
			}
		}
		if !ok || len(step.Path) < 2 {
			return step, at + ".drag is not 2 or more points [x, y] of whole window points"
		}
		if v, has := s["ms"]; has {
			n, ok := whole(v)
			if !ok || n < 0 {
				return step, at + ".ms is not a whole number of milliseconds"
			}
			step.Ms = n
		}
		return step, ""
	}
}

// checkTarget reads a target. The error names a target nothing answers to; the words are a params' first broken shape.
func checkTarget(value any) (*Target, string, error) {
	target, ok := value.(map[string]any)
	if !ok {
		return nil, "target is not an object", nil
	}
	if field, has := extra(target, "app", "window"); has {
		return nil, "target has no field " + show(field) + ": it is { app?, window? }", nil
	}
	out := &Target{}
	var missing error
	for _, f := range []struct {
		field string
		into  *string
	}{{"app", &out.App}, {"window", &out.Window}} {
		if v, has := target[f.field]; has {
			s, ok := v.(string)
			if !ok {
				return nil, "target." + f.field + " is not a string", nil
			}
			// Nothing is named "", and it must not read as no name, which aims at whatever is in front.
			if s == "" {
				missing = rpc.Errorf(rpc.KindNotFound, "target.%s is empty: no %s has that name", f.field, f.field)
			}
			*f.into = s
		}
	}
	return out, "", missing
}

func checkExpect(value any) (*Expect, string) {
	expect, ok := value.(map[string]any)
	if !ok {
		return nil, "expect is not an object"
	}
	if field, has := extra(expect, "text", "ref", "window", "gone", "timeoutMs"); has {
		return nil, "expect has no field " + show(field)
	}
	out := &Expect{}
	textValue, hasText := expect["text"]
	refValue, hasRef := expect["ref"]
	if wanted, has := expect["window"]; has {
		if hasText || hasRef {
			return nil, "expect.window stands alone: an expect waits for a window, or for text or a ref in the act's window, not both"
		}
		window, ok := wanted.(map[string]any)
		if !ok {
			return nil, "expect.window is not an object: it is { title?, role? }"
		}
		if field, has := extra(window, "title", "role"); has {
			return nil, "expect.window has no field " + show(field) + ": it is { title?, role? }"
		}
		title, hasTitle := window["title"]
		role, hasRole := window["role"]
		if !hasTitle && !hasRole {
			return nil, "expect.window names neither title nor role: it needs at least one"
		}
		out.Window = &ExpectWindow{}
		if hasTitle {
			s, ok := title.(string)
			if !ok {
				return nil, "expect.window.title is not a string"
			}
			out.Window.Title = &s
		}
		if hasRole {
			s, ok := role.(string)
			if !ok || !slices.Contains(Roles, s) {
				return nil, "expect.window.role is " + show(role) + ", not one of the protocol's roles (uiRoles)"
			}
			out.Window.Role = &s
		}
	} else if !hasText && !hasRef {
		return nil, "expect names neither text, ref nor window: it needs one"
	}
	if hasText {
		s, ok := textValue.(string)
		if !ok {
			return nil, "expect.text is not a string"
		}
		out.Text = &s
	}
	if hasRef {
		if !isRef(refValue) {
			return nil, "expect.ref is " + show(refValue) + `, not a ref ("@e12")`
		}
		out.Ref = refValue.(string)
	}
	if v, has := expect["gone"]; has {
		gone, ok := v.(bool)
		if !ok {
			return nil, "expect.gone is not a boolean"
		}
		out.Gone = gone
	}
	if v, has := expect["timeoutMs"]; has {
		n, ok := whole(v)
		if !ok || n < 0 {
			return nil, "expect.timeoutMs is not a whole number of milliseconds"
		}
		out.TimeoutMs = &n
	}
	return out, ""
}

// none is params that were not sent, or sent as null.
func none(params json.RawMessage) bool {
	trimmed := bytes.TrimSpace(params)
	return len(trimmed) == 0 || string(trimmed) == "null"
}

// object reads params as a JSON object with its numbers kept as written.
func object(method string, params json.RawMessage) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(params))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, invalid("%s's params are not JSON", method)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, invalid("%s's params are not one JSON value", method)
	}
	p, ok := value.(map[string]any)
	if !ok {
		return nil, invalid("%s's params are not an object", method)
	}
	return p, nil
}

// CheckObserve is ui.observe's params checked whole.
func CheckObserve(params json.RawMessage) (ObserveParams, error) {
	var out ObserveParams
	// ui.observe needs no params.
	if none(params) {
		return out, nil
	}
	p, err := object("ui.observe", params)
	if err != nil {
		return out, err
	}
	if field, has := extra(p, "target", "full", "image", "since"); has {
		return out, invalid("ui.observe has no param %s", show(field))
	}
	if v, has := p["target"]; has {
		target, problem, err := checkTarget(v)
		if problem != "" {
			return out, invalid("ui.observe: %s", problem)
		}
		if err != nil {
			return out, err
		}
		out.Target = target
	}
	if v, has := p["full"]; has {
		full, ok := v.(bool)
		if !ok {
			return out, invalid("ui.observe: full is not a boolean")
		}
		out.Full = full
	}
	if v, has := p["since"]; has {
		since, ok := v.(string)
		if !ok {
			return out, invalid("ui.observe: since is not a state id")
		}
		out.Since = since
	}
	if v, has := p["image"]; has {
		switch image := v.(type) {
		case bool:
			if image {
				out.MaxEdge = DefaultEdge
			}
		case map[string]any:
			edge, ok := whole(image["maxEdge"])
			if _, has := extra(image, "maxEdge"); !ok || has {
				return out, invalid("ui.observe: image is true, false or { maxEdge }")
			}
			if edge < MinImageEdge || edge > MaxImageEdge {
				return out, limit("ui.observe: image.maxEdge %d is outside %d to %d pixels", edge, MinImageEdge, MaxImageEdge)
			}
			out.MaxEdge = edge
		default:
			return out, invalid("ui.observe: image is true, false or { maxEdge }")
		}
	}
	return out, nil
}

// CheckAct is ui.act's params checked whole, before any step runs.
func CheckAct(params json.RawMessage) (ActParams, error) {
	var out ActParams
	if none(params) {
		return out, invalid("ui.act's params are not an object")
	}
	p, err := object("ui.act", params)
	if err != nil {
		return out, err
	}
	if field, has := extra(p, "target", "state", "steps", "expect", "foreground"); has {
		return out, invalid("ui.act has no param %s", show(field))
	}
	if v, has := p["target"]; has {
		target, problem, err := checkTarget(v)
		if problem != "" {
			return out, invalid("ui.act: %s", problem)
		}
		if err != nil {
			return out, err
		}
		out.Target = target
	}
	stateValue, hasState := p["state"]
	if hasState {
		state, ok := stateValue.(string)
		if !ok {
			return out, invalid("ui.act: state is not a state id")
		}
		out.State = state
	}
	if v, has := p["foreground"]; has {
		foreground, ok := v.(bool)
		if !ok {
			return out, invalid("ui.act: foreground is not a boolean")
		}
		out.Foreground = foreground
	}
	steps, ok := p["steps"].([]any)
	if !ok {
		return out, invalid("ui.act: steps is not a list")
	}
	if len(steps) > MaxSteps {
		return out, limit("ui.act: %d steps, more than the %d one act holds", len(steps), MaxSteps)
	}
	dragMs, atPoint := 0, -1
	for index, value := range steps {
		step, problem := checkStep(value, "steps["+strconv.Itoa(index)+"]")
		if problem != "" {
			return out, invalid("ui.act: %s", problem)
		}
		out.Steps = append(out.Steps, step)
		dragMs += step.Ms
		if atPoint < 0 && len(step.Points()) > 0 {
			atPoint = index
		}
	}
	if dragMs > MaxBatchWaitMs {
		return out, limit("ui.act: the drags ask for %d ms, more than the %d ms one act may", dragMs, MaxBatchWaitMs)
	}
	if !hasState && atPoint >= 0 {
		return out, invalid("ui.act: steps[%d] is at a point, and a point needs the state it was read from: pass state", atPoint)
	}
	if v, has := p["expect"]; has {
		expect, problem := checkExpect(v)
		if problem != "" {
			return out, invalid("ui.act: %s", problem)
		}
		out.Expect = expect
		if t := expect.TimeoutMs; t != nil && *t > MaxExpectMs {
			return out, limit("ui.act: expect.timeoutMs %d is more than the %d ms an expect may wait", *t, MaxExpectMs)
		}
	}
	if len(out.Steps) == 0 && out.Expect == nil {
		return out, invalid("ui.act has no steps and no expect: nothing to do")
	}
	return out, nil
}
