package cua

import (
	"slices"
	"strconv"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/ui"
)

// row is one element or, without an index and a token, one row of the program's observations.
type row struct {
	Index        *int     `json:"element_index"`
	Role         string   `json:"role"`
	Depth        int      `json:"depth"`
	Token        string   `json:"element_token"`
	AutomationID string   `json:"automation_id"`
	Label        string   `json:"label"`
	Value        *string  `json:"value"`
	Help         string   `json:"help"`
	Enabled      *bool    `json:"enabled"`
	Selected     *bool    `json:"selected"`
	Password     *bool    `json:"is_password"`
	Actions      []string `json:"actions"`
	Parent       *int     `json:"parent_index"`
	Frame        *struct {
		X float64 `json:"x"`
		Y float64 `json:"y"`
		W float64 `json:"w"`
		H float64 `json:"h"`
	} `json:"frame"`
}

// secure is whether a row's value must not be read: it says it is a password, or it is a text field that does not say it
// is not one. The program says "not a password" only of Edit controls.
func (r *row) secure() bool {
	if r.Password != nil {
		return *r.Password
	}
	return r.Role == "Edit"
}

// reading is what a step needs of the look it runs against.
type reading struct {
	pid    int
	window uint64
	// elements is by ui.Element key.
	elements map[string]*known
}

type known struct {
	// token holds for this reading alone; "" for a row that takes no step.
	token   string
	control string
	actions []string
}

// roles is UI Automation's control types in the protocol's roles. One not listed is generic.
var roles = map[string]string{
	"AppBar": "toolbar", "Button": "button", "Calendar": "table", "CheckBox": "checkbox", "ComboBox": "combobox",
	"DataGrid": "table", "DataItem": "cell", "Edit": "textbox", "Group": "group", "Header": "group", "HeaderItem": "button",
	"Hyperlink": "link", "Image": "image", "List": "list", "ListItem": "listitem", "Menu": "menu", "MenuBar": "menu",
	"MenuItem": "menuitem", "Pane": "group", "ProgressBar": "progressbar", "RadioButton": "radio", "Slider": "slider",
	"Spinner": "slider", "SplitButton": "button", "StatusBar": "group", "Tab": "group", "TabItem": "tab", "Table": "table",
	"Text": "text", "TitleBar": "toolbar", "ToolBar": "toolbar", "ToolTip": "text", "Tree": "list", "TreeItem": "listitem",
	"Window": "window",
}

// performable is the program's actions that a perform step can ask for; a node names no other.
var performable = []string{"invoke", "toggle", "select", "expand", "collapse"}

func role(r *row) string {
	switch {
	case r.Role == "Button" && slices.Contains(r.Actions, "toggle"):
		return "switch"
	case r.Role == "Document" && slices.Contains(r.Actions, "set_value"):
		return "textbox"
	case r.Role == "Document":
		return "group"
	}
	if name, ok := roles[r.Role]; ok {
		return name
	}
	return "generic"
}

// branch is one row on the way to becoming an element.
type branch struct {
	row      *row
	element  ui.Element
	children []*branch
	// identity is what a later reading finds the element by: its kind, id, name and place under its parents.
	identity string
	dropped  bool
}

// name is a row's name. The program's label falls back to the value, the automation id and the help text: the value is
// not a name, and repeating it as one could say a password.
func name(r *row) string {
	if r.Value != nil && r.Label == *r.Value {
		return ""
	}
	if r.Label == r.Help {
		return ""
	}
	return r.Label
}

// element is a row as the engine's element, its bounds from the window's origin.
func element(r *row, window rect) ui.Element {
	e := ui.Element{Role: role(r), Name: name(r), Desc: r.Help, ID: r.AutomationID}
	secure := r.secure()
	if !secure {
		e.Value = r.Value
	}
	if r.Frame == nil {
		e.Placeless = true
	} else {
		e.Bounds = ui.Rect{round(r.Frame.X - window.X), round(r.Frame.Y - window.Y), round(r.Frame.W), round(r.Frame.H)}
	}
	if r.Enabled != nil && !*r.Enabled {
		e.Flags = append(e.Flags, "disabled")
	}
	checks := e.Role == "checkbox" || e.Role == "radio" || e.Role == "switch"
	switch {
	case r.Selected != nil && *r.Selected && checks:
		e.Flags = append(e.Flags, "checked")
	case r.Selected != nil && *r.Selected:
		e.Flags = append(e.Flags, "selected")
	case r.Selected == nil && checks:
		e.Unread = true
	}
	if secure {
		e.Flags = append(e.Flags, "secure")
	}
	if !e.Placeless && (e.Bounds[0] >= round(window.Width) || e.Bounds[0]+e.Bounds[2] <= 0 || e.Bounds[1] >= round(window.Height) || e.Bounds[1]+e.Bounds[3] <= 0) {
		e.Flags = append(e.Flags, "offscreen")
	}
	for _, action := range r.Actions {
		if slices.Contains(performable, action) {
			e.Actions = append(e.Actions, action)
		}
	}
	return e
}

// identity names a row under its parent: never by its value, which changes while it is the same element.
func identity(r *row, parent string) string {
	named := name(r)
	if r.Label == r.AutomationID {
		named = ""
	}
	return parent + "/" + strconv.Quote(r.Role) + strconv.Quote(r.AutomationID) + strconv.Quote(named) + strconv.Itoa(r.Depth)
}

// elements is a reading's rows as the engine's elements, each after its parent: an element, the program's observations
// under it, then its elements. An element's parent is the nearest one above it that takes actions, which is all the
// program tells.
func (s *Source) elements(windowID string, read state, window rect, native *reading) []ui.Element {
	var top []*branch
	byIndex := map[int]*branch{}
	for i := range read.Elements {
		if index := read.Elements[i].Index; index != nil {
			byIndex[*index] = &branch{row: &read.Elements[i]}
		}
	}
	parentOf := func(r *row) *branch {
		if r.Parent == nil {
			return nil
		}
		return byIndex[*r.Parent]
	}
	attach := func(n *branch) {
		if parent := parentOf(n.row); parent != nil && parent != n {
			parent.children = append(parent.children, n)
		} else {
			top = append(top, n)
		}
	}
	// Observations first, so they come before the elements under the same parent. Their order is the walk's, so what is
	// deeper than a password field, right after it, is inside it.
	inSecret := -1
	for i := range read.Observations {
		r := &read.Observations[i]
		if inSecret >= 0 && r.Depth > inSecret {
			continue
		}
		inSecret = -1
		if r.secure() {
			inSecret = r.Depth
		}
		attach(&branch{row: r})
	}
	for i := range read.Elements {
		if index := read.Elements[i].Index; index != nil {
			attach(byIndex[*index])
		}
	}

	// Each element's identity, and how often each is there.
	count := map[string]int{}
	var identify func(nodes []*branch, parent string)
	identify = func(nodes []*branch, parent string) {
		for _, n := range nodes {
			n.identity = identity(n.row, parent)
			count[n.identity]++
			// Nothing inside a password field is read.
			if !n.row.secure() {
				identify(n.children, n.identity)
			}
		}
	}
	identify(top, "")

	var out []ui.Element
	ordinal := map[string]int{}
	var walk func(nodes []*branch, parent string, grid, alike bool)
	walk = func(nodes []*branch, parent string, grid, alike bool) {
		for _, n := range nodes {
			e := element(n.row, window)
			scope := windowID + n.identity
			ordinal[n.identity]++
			nth := "#" + strconv.Itoa(ordinal[n.identity])
			e.Alike = alike || count[n.identity] > 1
			if e.Alike {
				s.twins[scope]++
				// A key of this reading alone: no later one finds it by ref.
				e.Key = n.identity + nth + "@" + strconv.Itoa(s.readings)
				e.Spot = n.identity + nth
			} else {
				e.Key = n.identity
				// What was once one of two is never taken for the one an old ref named.
				if seen := s.twins[scope]; seen > 0 {
					e.Key += "~" + strconv.Itoa(seen)
				}
			}
			e.Parent = parent
			e.Inner = grid || n.row.Role == "DataItem"
			out = append(out, e)
			native.elements[e.Key] = &known{token: n.row.Token, control: n.row.Role, actions: n.row.Actions}
			if !n.row.secure() {
				walk(n.children, e.Key, e.Inner || n.row.Role == "DataGrid" || n.row.Role == "Table", e.Alike)
			}
		}
	}
	walk(top, "", false, false)
	return out
}
