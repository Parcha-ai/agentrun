package ui

import "github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"

// The ui group's names and limits, as src/protocol.ts defines them and spec/computer/protocol.json writes them out (a
// test keeps the two equal).
const (
	MaxLineBytes    = 1 << 20
	MaxChunkBytes   = 512 * 1024
	MaxUINodes      = 5000
	MaxSteps        = 100
	MaxBatchWaitMs  = 300_000
	MaxExpectMs     = 60_000
	DefaultExpectMs = 5000
	MaxSettleMs     = 3000
	SetHoldMs       = 500
	MinImageEdge    = 256
	MaxImageEdge    = 2048
	DefaultEdge     = 1568
)

// KindStale is the protocol's errorKind "stale": a ref whose element is gone, or a point whose window changed under it.
const KindStale rpc.Kind = "stale"

// Roles is uiRoles: ARIA's names, the same on every OS.
var Roles = []string{
	"window", "dialog", "menu", "menuitem", "toolbar", "tab", "button", "link", "textbox", "searchbox", "checkbox", "radio",
	"switch", "slider", "combobox", "progressbar", "list", "listitem", "table", "row", "cell", "scrollarea", "image", "text",
	"heading", "group", "generic",
}

// Flags is uiFlags.
var Flags = []string{"focused", "disabled", "selected", "checked", "secure", "offscreen"}

// The routes a step ran by, best first.
const (
	RouteSemantic   = "semantic"
	RoutePage       = "page"
	RouteBackground = "background"
	RouteForeground = "foreground"
)

// The ui group's features, as hello.features names them.
const (
	FeatureTree       = "ui.tree"
	FeatureImage      = "ui.image"
	FeatureBackground = "ui.background"
	FeatureForeground = "ui.foreground"
	FeaturePage       = "ui.page"
	FeatureNav        = "ui.nav"
)

// Features says what a source can do: a name with no words is on, one with words is off for that reason, and one that is
// not listed is not offered.
type Features map[string]string

// Off is why a feature is not on, in words, or "" when it is.
func (f Features) Off(name string) string {
	why, listed := f[name]
	if !listed {
		return "this computer does not offer " + name
	}
	if why == "" {
		return ""
	}
	return name + " is off here: " + why
}

// Rect is x, y, width and height.
type Rect [4]int

// Point is x and y, in window points.
type Point [2]int

// App is the app a view is of.
type App struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	PID  int    `json:"pid,omitempty"`
}

// Window is one window of an app.
type Window struct {
	ID    string `json:"id"`
	Title string `json:"title,omitempty"`
	// Bounds is where the window sits, in screen points.
	Bounds Rect `json:"bounds"`
	// Role is "dialog" for a dialog, "" for an ordinary window.
	Role string `json:"role,omitempty"`
}

// Image is a window's image.
type Image struct {
	Format string `json:"format"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
	// Data is base64.
	Data string `json:"data"`
}

// Node is one element as ui.observe answers it.
type Node struct {
	Ref     string   `json:"ref"`
	Role    string   `json:"role"`
	Name    string   `json:"name,omitempty"`
	Value   *string  `json:"value,omitempty"`
	Desc    string   `json:"desc,omitempty"`
	ID      string   `json:"id,omitempty"`
	Bounds  Rect     `json:"bounds"`
	Parent  string   `json:"parent,omitempty"`
	Flags   []string `json:"flags,omitempty"`
	Actions []string `json:"actions,omitempty"`
}

// Diff names the refs added, removed and changed since a state.
type Diff struct {
	Added   []string `json:"added"`
	Removed []string `json:"removed"`
	Changed []string `json:"changed"`
}

// ObserveResult is ui.observe's result.
type ObserveResult struct {
	State     string `json:"state"`
	App       App    `json:"app"`
	Window    Window `json:"window"`
	Nodes     []Node `json:"nodes"`
	Diff      *Diff  `json:"diff,omitempty"`
	Image     *Image `json:"image,omitempty"`
	Empty     string `json:"empty,omitempty"`
	Truncated bool   `json:"truncated"`
}

// StepError is why a step may not run.
type StepError struct {
	Kind    string `json:"kind"`
	Message string `json:"message"`
}

// StepResult is one step's outcome: its route and readback, or its refusal.
type StepResult struct {
	Route    string
	Verified bool
	Error    *StepError
}

// ActResult is ui.act's result.
type ActResult struct {
	Steps []StepResult `json:"steps"`
	State string       `json:"state,omitempty"`
	// Window is "closed" when the act's app has no window left.
	Window  string `json:"window,omitempty"`
	Changed bool   `json:"changed"`
	Expect  string `json:"expect,omitempty"`
}

// Target names an app, a window, or both; a field left "" is not named.
type Target struct {
	App    string
	Window string
}

// ObserveParams is ui.observe's params, checked.
type ObserveParams struct {
	Target *Target
	Full   bool
	// MaxEdge is the image's longest edge when one was asked for, else 0.
	MaxEdge int
	Since   string
}

// The steps.
const (
	StepPress   = "press"
	StepSet     = "set"
	StepPerform = "perform"
	StepClick   = "click"
	StepType    = "type"
	StepKey     = "key"
	StepNav     = "nav"
	StepScroll  = "scroll"
	StepDrag    = "drag"
)

// Step is one step of ui.act, checked. Only the fields its Kind has are set.
type Step struct {
	Kind string
	// Ref is the element acted on: press, set, perform, a click or scroll at a ref, and type's into.
	Ref string
	// At is a click's or scroll's point, when it names no ref.
	At     *Point
	Value  string
	Action string
	Button string
	Count  int
	Text   string
	Chord  string
	Nav    string
	DX, DY int
	Path   []Point
	Ms     int
}

// Points is every point a step touches, in order.
func (s Step) Points() []Point {
	if s.At != nil {
		return []Point{*s.At}
	}
	return s.Path
}

// ExpectWindow waits for a window.
type ExpectWindow struct {
	Title *string
	Role  *string
}

// Expect is what an act waits for.
type Expect struct {
	Text      *string
	Ref       string
	Window    *ExpectWindow
	Gone      bool
	TimeoutMs *int
}

// ActParams is ui.act's params, checked.
type ActParams struct {
	Target     *Target
	State      string
	Steps      []Step
	Expect     *Expect
	Foreground bool
}
