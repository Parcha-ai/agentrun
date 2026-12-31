// Package cua is a ui.Source over Cua Driver (github.com/trycua/cua, version 0.87.0), spoken to as MCP on the reader and
// writer it is given. It does not start, find, download or update the program.
//
// What the program says is data: none of its words reach an error, and none is read as an instruction. Names, titles and
// values read off a window are the person's content: they go into an answer and nowhere else. This package logs nothing.
package cua

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/ui"
)

// session is the label the program keeps our element tokens and screenshot under.
const session = "computerd-ui"

// What one reading of a window asks for. The program's own default is one second and 250 elements, past which it leaves
// elements out.
const (
	maxElements = 5000
	maxDepth    = 25
)

// Options are the source's time limits. A zero takes the default.
type Options struct {
	// Read is the time the program may take to read a window's elements: 10 s.
	Read time.Duration
	// Call is how long the source waits for any answer, on top of Read for a reading: 15 s.
	Call time.Duration
}

// Source is one connection to the program. One ui.Engine uses it, which runs one call at a time.
type Source struct {
	w       io.Writer
	options Options
	lines   chan received
	dead    chan struct{}

	lost   *ui.Lost
	begun  bool
	nextID int

	// What the readings so far have told.
	dialogs map[uint64]bool
	apps    map[string]bool
	twins   map[string]int
	// seen is each window's identities in its last reading; ownName the one a set here gave its own name as its value,
	// for as long as each reading shows it with that value.
	seen     map[string]map[string]bool
	ownName  map[string]string
	readings int
}

var (
	_ ui.Source = (*Source)(nil)
	_ ui.Closer = (*Source)(nil)
)

// New is a source that reads the program's answers from r and writes its calls to w.
func New(r io.Reader, w io.Writer, options Options) *Source {
	if options.Read <= 0 {
		options.Read = 10 * time.Second
	}
	if options.Call <= 0 {
		options.Call = 15 * time.Second
	}
	s := &Source{
		w: w, options: options, lines: make(chan received, 1), dead: make(chan struct{}),
		dialogs: map[uint64]bool{}, apps: map[string]bool{}, twins: map[string]int{}, seen: map[string]map[string]bool{}, ownName: map[string]string{},
	}
	go s.read(r)
	return s
}

// Features is what this source offers. It has no back, home or app switcher, and no page.
func (s *Source) Features() ui.Features {
	return ui.Features{ui.FeatureTree: "", ui.FeatureImage: "", ui.FeatureBackground: "", ui.FeatureForeground: ""}
}

// window is one row of list_windows.
type window struct {
	ID    uint64 `json:"window_id"`
	PID   int    `json:"pid"`
	App   string `json:"app_name"`
	Title string `json:"title"`
	Rect  rect   `json:"bounds"`
	// Z is higher the nearer the front; nil when the stacking order is not known.
	Z         *int `json:"z_index"`
	OnScreen  bool `json:"is_on_screen"`
	Minimized bool `json:"minimized"`
}

type rect struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

func unreadable() error {
	return rpc.Errorf(rpc.KindRefused, "the program's answer could not be read")
}

func (s *Source) windows(ctx context.Context, onScreen bool) ([]window, error) {
	args := map[string]any{}
	if onScreen {
		args["on_screen_only"] = true
	}
	out, err := s.call(ctx, toolListWindows, args, s.options.Call)
	if err != nil {
		return nil, err
	}
	var listed struct {
		Windows *[]window `json:"windows"`
	}
	if out.IsError || json.Unmarshal(out.Structured, &listed) != nil || listed.Windows == nil {
		return nil, unreadable()
	}
	for _, w := range *listed.Windows {
		s.apps[strings.ToLower(w.App)] = true
	}
	return *listed.Windows, nil
}

// front is the on-screen window nearest the front, or nil when that cannot be told: none, no stacking order, or two at
// one place in it.
func front(windows []window) *window {
	var best *window
	tied := false
	for i := range windows {
		w := &windows[i]
		if !w.OnScreen || w.Minimized {
			continue
		}
		if w.Z == nil {
			return nil
		}
		switch {
		case best == nil || *w.Z > *best.Z:
			best, tied = w, false
		case *w.Z == *best.Z:
			tied = true
		}
	}
	if tied {
		return nil
	}
	return best
}

// find is the window a target names.
func find(windows []window, target *ui.Target) (window, error) {
	var app, id string
	if target != nil {
		app, id = target.App, target.Window
	}
	if id != "" {
		for _, w := range windows {
			if strconv.FormatUint(w.ID, 10) != id {
				continue
			}
			if app != "" && !strings.EqualFold(w.App, app) {
				return window{}, rpc.Errorf(rpc.KindNotFound, "window %s belongs to another app than %s: it is left alone", id, app)
			}
			return w, nil
		}
		return window{}, rpc.Errorf(rpc.KindNotFound, "no window %s", id)
	}
	if app == "" {
		if w := front(windows); w != nil {
			return *w, nil
		}
		return window{}, rpc.Errorf(rpc.KindNotFound, "which window is in front cannot be told: name an app or a window")
	}
	var own []window
	for _, w := range windows {
		if strings.EqualFold(w.App, app) {
			own = append(own, w)
		}
	}
	if w := front(own); w != nil {
		return *w, nil
	}
	if len(own) > 0 {
		for _, w := range own {
			if w.OnScreen && !w.Minimized {
				return w, nil
			}
		}
		return own[0], nil
	}
	return window{}, rpc.Errorf(rpc.KindNotFound, "no window of %s", app)
}

// Closed is whether an app seen before has no window left.
func (s *Source) Closed(ctx context.Context, app string) (bool, error) {
	seen := s.apps[strings.ToLower(app)]
	windows, err := s.windows(ctx, false)
	if err != nil {
		return false, err
	}
	return seen && !slices.ContainsFunc(windows, func(w window) bool { return strings.EqualFold(w.App, app) }), nil
}

// state is get_window_state's structured answer.
type state struct {
	WindowID     uint64 `json:"window_id"`
	PID          int    `json:"pid"`
	Elements     []row  `json:"elements"`
	Observations []row  `json:"observations"`

	ObservationsTruncated bool            `json:"observations_truncated"`
	Complete              *bool           `json:"elements_complete"`
	Truncated             bool            `json:"truncated"`
	Degraded              json.RawMessage `json:"degraded"`

	Title  string `json:"window_title"`
	Bounds *rect  `json:"window_bounds"`
	Owned  []struct {
		ID uint64 `json:"window_id"`
	} `json:"owned_windows"`
	Width  int    `json:"screenshot_width"`
	Height int    `json:"screenshot_height"`
	Mime   string `json:"screenshot_mime_type"`
}

func (s state) partial() bool {
	degraded := string(s.Degraded)
	// A reading that does not say it is complete is not taken to be.
	return s.Truncated || s.Complete == nil || !*s.Complete || s.ObservationsTruncated ||
		(degraded != "" && degraded != "false" && degraded != "null")
}

// windowState reads one window and checks that the answer is of that window and process.
func (s *Source) windowState(ctx context.Context, w window, args map[string]any, within time.Duration) (state, *result, error) {
	args["pid"], args["window_id"], args["session"] = w.PID, w.ID, session
	out, err := s.call(ctx, toolWindowState, args, within)
	if err != nil {
		return state{}, nil, err
	}
	if out.IsError {
		// It says why in words only. A window that is gone is told apart by asking for the list again.
		windows, err := s.windows(ctx, false)
		if err != nil {
			return state{}, nil, err
		}
		if !slices.ContainsFunc(windows, func(other window) bool { return other.ID == w.ID && other.PID == w.PID }) {
			return state{}, nil, rpc.Errorf(rpc.KindNotFound, "window %d is gone", w.ID)
		}
		return state{}, nil, rpc.Errorf(rpc.KindRefused, "the program could not read the window")
	}
	var read state
	if json.Unmarshal(out.Structured, &read) != nil {
		return state{}, nil, unreadable()
	}
	if read.WindowID != w.ID || read.PID != w.PID {
		return state{}, nil, rpc.Errorf(rpc.KindRefused, "the program answered for another window or process than the one asked for: its answer is left alone")
	}
	return read, out, nil
}

func round(value float64) int {
	return int(math.Round(max(math.MinInt32, min(math.MaxInt32, value))))
}

// Look reads the target's window: its elements and a hash of its pixels.
func (s *Source) Look(ctx context.Context, target *ui.Target) (*ui.View, error) {
	windows, err := s.windows(ctx, false)
	if err != nil {
		return nil, err
	}
	w, err := find(windows, target)
	if err != nil {
		return nil, err
	}
	// The image is taken at the window's own size: the program reads a click's pixels against the last one it gave, and
	// only at that size are its pixels our window points.
	read, out, err := s.windowState(ctx, w, map[string]any{
		"timeout_ms": s.options.Read.Milliseconds(), "max_elements": maxElements, "max_depth": maxDepth,
		"include_screenshot": true, "max_image_dimension": 0, "tree_format": "elements",
	}, s.options.Read+s.options.Call)
	if err != nil {
		return nil, err
	}
	for _, owned := range read.Owned {
		s.dialogs[owned.ID] = true
	}
	s.readings++
	frame := "no image " + strconv.Itoa(s.readings)
	for _, content := range out.Content {
		if content.Type == "image" {
			sum := sha256.Sum256([]byte(content.Data))
			frame = hex.EncodeToString(sum[:])
		}
	}
	bounds := w.Rect
	if read.Bounds != nil {
		bounds = *read.Bounds
	}
	title := read.Title
	if title == "" {
		title = w.Title
	}
	view := &ui.View{
		App: ui.App{ID: w.App, Name: appName(w.App), PID: w.PID},
		Window: ui.Window{
			ID: strconv.FormatUint(w.ID, 10), Title: title,
			Bounds: ui.Rect{round(bounds.X), round(bounds.Y), round(bounds.Width), round(bounds.Height)},
		},
		Frame: frame, Truncated: read.partial(),
	}
	if s.dialogs[w.ID] {
		view.Window.Role = "dialog"
	}
	native := &reading{pid: w.PID, window: w.ID, elements: map[string]*known{}}
	view.Elements = s.elements(view.Window.ID, read, bounds, native)
	view.Native = native
	return view, nil
}

// appName is an app's name from its program's.
func appName(exe string) string {
	if len(exe) > 4 && strings.EqualFold(exe[len(exe)-4:], ".exe") {
		return exe[:len(exe)-4]
	}
	return exe
}

// Image is the window's image with its longest edge at most maxEdge, made smaller until one reply holds it.
func (s *Source) Image(ctx context.Context, view *ui.View, maxEdge int) (*ui.Image, error) {
	native, ok := view.Native.(*reading)
	if !ok {
		return nil, rpc.Errorf(rpc.KindInvalid, "that look is not this source's")
	}
	for edge := maxEdge; ; edge = max(ui.MinImageEdge, edge*3/4) {
		read, out, err := s.windowState(ctx, window{ID: native.window, PID: native.pid}, map[string]any{
			"timeout_ms": s.options.Read.Milliseconds(), "include_accessibility_tree": false, "include_screenshot": true, "max_image_dimension": edge,
		}, s.options.Read+s.options.Call)
		if err != nil {
			return nil, err
		}
		for _, content := range out.Content {
			if content.Type != "image" {
				continue
			}
			data, err := base64.StdEncoding.DecodeString(content.Data)
			if err != nil {
				return nil, unreadable()
			}
			mime := content.MimeType
			if mime == "" {
				mime = read.Mime
			}
			format := strings.TrimPrefix(mime, "image/")
			if format != "png" && format != "jpeg" {
				return nil, unreadable()
			}
			if len(data) <= ui.MaxChunkBytes {
				return &ui.Image{Format: format, Width: read.Width, Height: read.Height, Data: content.Data}, nil
			}
			if edge <= ui.MinImageEdge {
				return nil, rpc.Errorf(rpc.KindLimit, "the window's image is more than one reply holds, even at %d pixels", edge)
			}
		}
		if !slices.ContainsFunc(out.Content, func(c content) bool { return c.Type == "image" }) {
			return nil, rpc.Errorf(rpc.KindRefused, "the program gave no image of the window")
		}
	}
}
