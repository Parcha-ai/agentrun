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

// secure is whether a row's value must not be read: it says it is a password, or it takes text and does not say it is
// not one. The program (0.87.0) sends is_password when it is true, and when it is false only for an Edit control: of every
// other type, a combo box or a custom field that is no password says nothing, so each counts as one. A Document and a
// grid's cell (DataItem) say nothing either, and are read: see takesText.
func (r *row) secure() bool {
	if r.Password != nil {
		return *r.Password
	}
	return r.takesText()
}

// takesText is whether a row is a field that counts as a password unless it says it is none. A Document is left out, or no
// text could be read in a word processor, and a DataItem, or no cell could be read in a spreadsheet: each of the two is
// one only when it says so. That is the row alone, so the Edit a cell opens while it is typed into is judged as any Edit.
// Left out too are the types whose value is a state, a number or an address, and the ones that only show words.
func (r *row) takesText() bool {
	switch r.Role {
	case "Edit", "ComboBox":
		return true
	case "Document", "DataItem", "CheckBox", "RadioButton", "Slider", "Spinner", "ScrollBar", "ProgressBar", "Button", "SplitButton",
		"Hyperlink", "Image", "Text", "ToolTip":
		return false
	case "Custom":
		return r.Value != nil || slices.Contains(r.Actions, "set_value") || slices.Contains(r.Actions, "text")
	}
	// The text pattern alone is how words are read, not how they are taken.
	return slices.Contains(r.Actions, "set_value")
}

// shut is a password field nothing inside of which is read: one that says it is a password, or an Edit that does not say.
func (r *row) shut() bool { return r.secure() && (r.Password != nil || r.Role == "Edit") }

// reached is whether a row inside a field only taken for a password is still shown: what can be pressed or chosen, what
// takes text itself (and is judged by the same rule), and the lists that hold the choices. Words are not.
func (r *row) reached() bool {
	switch {
	case r.Index == nil || r.Role == "Text" || r.Role == "ToolTip":
		return false
	case r.Role == "List" || r.Role == "Tree" || r.Role == "Menu" || r.takesText():
		return true
	}
	return slices.ContainsFunc(r.Actions, func(action string) bool { return slices.Contains(performable, action) })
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
	// The row's identity and label, which tell a field that was set to its own name.
	identity, label string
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
	children []*branch
	// identity is what a later reading finds the element by: its kind, id, name and place under its parents.
	identity string
}

// cover takes out what must not be read from inside password fields: everything in one that is shut, and the words in one
// only taken for a password. What a row taken out held goes where it was.
func cover(nodes []*branch, inside bool) []*branch {
	var out []*branch
	for _, n := range nodes {
		if n.row.shut() {
			n.children = nil
		} else {
			n.children = cover(n.children, inside || n.row.secure())
		}
		if inside && !n.row.reached() {
			out = append(out, n.children...)
		} else {
			out = append(out, n)
		}
	}
	return out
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

// identity is a row called named under its parent: never by its value, which changes while it is the same element.
func identity(r *row, parent, named string) string {
	if named == r.AutomationID {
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

	top = cover(top, false)

	// Each element's identity, and how often each is there. A label that is also the value is the name all the same in
	// the one field a set here gave its own name, where the reading before had none with no name in that place.
	count := map[string]int{}
	before, now, kept := s.seen[windowID], map[string]bool{}, false
	var identify func(nodes []*branch, parent string)
	identify = func(nodes []*branch, parent string) {
		for _, n := range nodes {
			n.identity = identity(n.row, parent, name(n.row))
			if n.row.Value != nil && n.row.Label == *n.row.Value {
				if labelled := identity(n.row, parent, n.row.Label); labelled == s.ownName[windowID] && !before[n.identity] {
					n.identity, kept = labelled, true
				}
			}
			now[n.identity] = true
			count[n.identity]++
			identify(n.children, n.identity)
		}
	}
	identify(top, "")
	s.seen[windowID] = now
	if !kept {
		delete(s.ownName, windowID)
	}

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
			native.elements[e.Key] = &known{token: n.row.Token, control: n.row.Role, actions: n.row.Actions, identity: n.identity, label: n.row.Label}
			walk(n.children, e.Key, e.Inner || n.row.Role == "DataGrid" || n.row.Role == "Table", e.Alike)
		}
	}
	walk(top, "", false, false)
	return out
}
