package cua

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/rpc"
	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/ui"
)

// The program speaks MCP: one JSON-RPC message a line.

// maxLine is the longest line read from the program: a window's image at its own size, in base64, fits it.
const maxLine = 24 << 20

// The messages the source sends.
const (
	methodInitialize  = "initialize"
	methodInitialized = "notifications/initialized"
	methodCall        = "tools/call"
)

// The program's tools the source may call: these and no other. It starts, stops and configures nothing, reads no
// clipboard, records nothing, drives no browser and has the program write no file.
const (
	toolListWindows = "list_windows"
	toolWindowState = "get_window_state"
	toolClick       = "click"
	toolSetValue    = "set_value"
	toolTypeText    = "type_text"
	toolPressKey    = "press_key"
	toolScroll      = "scroll"
	toolToFront     = "bring_to_front"
	toolAgentCursor = "set_agent_cursor"
)

var allowedTools = []string{
	toolListWindows, toolWindowState, toolClick, toolSetValue, toolTypeText, toolPressKey, toolScroll, toolToFront,
	toolAgentCursor,
}

// The tools that act on or read one window: a call of one names the process and the window.
var windowTools = []string{toolWindowState, toolClick, toolSetValue, toolTypeText, toolPressKey, toolScroll, toolToFront}

// The tools that send input: once one is written, it may have run whatever happens next.
var inputTools = []string{toolClick, toolSetValue, toolTypeText, toolPressKey, toolScroll}

type message struct {
	JSONRPC string `json:"jsonrpc"`
	ID      *int   `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type toolCall struct {
	Name      string         `json:"name"`
	Arguments map[string]any `json:"arguments"`
}

// allowed is whether a message is one the source may send.
func allowed(m message) error {
	switch m.Method {
	case methodInitialize, methodInitialized:
		return nil
	case methodCall:
		call, ok := m.Params.(toolCall)
		if !ok || !slices.Contains(allowedTools, call.Name) {
			return errors.New("that tool is not one this source calls")
		}
		if _, has := call.Arguments["screenshot_out_file"]; has {
			return errors.New("this source has the program write no file")
		}
		if slices.Contains(windowTools, call.Name) && (call.Arguments["pid"] == nil || call.Arguments["window_id"] == nil) {
			return errors.New("a call on a window names its process and the window")
		}
		return nil
	}
	return errors.New("that method is not one this source sends")
}

// send writes one message to the program. It is the only thing that writes to it, and it refuses what is not on the
// list. The write runs aside, so a program that stops reading does not hold a call for ever.
func (s *Source) send(m message) (written <-chan error, err error) {
	if err := allowed(m); err != nil {
		return nil, rpc.Errorf(rpc.KindDenied, "%s", err)
	}
	line, err := json.Marshal(m)
	if err != nil {
		return nil, rpc.Errorf(rpc.KindInvalid, "a call to the program could not be encoded")
	}
	done := make(chan error, 1)
	go func() {
		_, err := s.w.Write(append(line, '\n'))
		done <- err
	}()
	return done, nil
}

type received struct {
	line []byte
	err  error
}

var errLineTooLong = errors.New("line too long")

// read hands the program's lines over until it ends or says something too long to hold. Once nothing listens any more,
// it throws away what comes, so the program is never held on a full pipe.
func (s *Source) read(r io.Reader) {
	reader := bufio.NewReaderSize(r, 64<<10)
	var line []byte
	for {
		part, err := reader.ReadSlice('\n')
		if len(line)+len(part) > maxLine {
			err = errLineTooLong
		} else {
			line = append(line, part...)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		out := received{line: line, err: err}
		if err != nil {
			out.line = nil
		}
		select {
		case s.lines <- out:
		case <-s.dead:
			_, _ = io.Copy(io.Discard, reader)
			return
		}
		if err != nil {
			_, _ = io.Copy(io.Discard, reader)
			return
		}
		line = nil
	}
}

// reply is one answer of the program.
type reply struct {
	Result json.RawMessage `json:"result"`
	Error  json.RawMessage `json:"error"`
}

// broken ends the source: every later call answers the same.
func (s *Source) broke(kind rpc.Kind, why string) *ui.Lost {
	if s.lost == nil {
		s.lost = &ui.Lost{Kind: kind, Why: why}
		close(s.dead)
	}
	return &ui.Lost{Kind: s.lost.Kind, Why: s.lost.Why}
}

// exchange sends one request and waits for its answer, at most within. written says the request reached the program,
// or may have.
func (s *Source) exchange(ctx context.Context, method string, params any, within time.Duration) (out reply, written bool, err error) {
	if s.lost != nil {
		return out, false, &ui.Lost{Kind: s.lost.Kind, Why: s.lost.Why}
	}
	if ctx.Err() != nil {
		return out, false, rpc.Errorf(rpc.KindAborted, "the call was cancelled")
	}
	s.nextID++
	id := s.nextID
	done, err := s.send(message{JSONRPC: "2.0", ID: &id, Method: method, Params: params})
	if err != nil {
		return out, false, err
	}
	timer := time.NewTimer(within)
	defer timer.Stop()
	late := fmt.Sprintf("the program did not answer within %s", within)
	for {
		select {
		case err := <-done:
			if err != nil {
				return out, true, s.broke(rpc.KindRefused, "the program ended: it can no longer be written to")
			}
			done = nil
		case got := <-s.lines:
			switch {
			case errors.Is(got.err, errLineTooLong):
				return out, true, s.broke(rpc.KindLimit, fmt.Sprintf("the program answered with a line longer than %d MiB", maxLine>>20))
			case got.err != nil:
				return out, true, s.broke(rpc.KindRefused, "the program ended")
			}
			if len(bytes.TrimSpace(got.line)) == 0 {
				continue
			}
			var answer struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
				reply
			}
			if err := json.Unmarshal(got.line, &answer); err != nil {
				return out, true, s.broke(rpc.KindRefused, "the program answered with something that is not its protocol")
			}
			// Its notifications, and the late answer of a call given up on, are passed over.
			if answer.Method != "" || string(answer.ID) != fmt.Sprint(id) {
				continue
			}
			if answer.Result == nil && answer.Error == nil {
				return out, true, s.broke(rpc.KindRefused, "the program answered with something that is not its protocol")
			}
			return answer.reply, true, nil
		case <-timer.C:
			// A request half written leaves no line to write the next one on.
			if done != nil {
				return out, true, s.broke(rpc.KindTimeout, late)
			}
			return out, true, &ui.Lost{Kind: rpc.KindTimeout, Why: late}
		case <-ctx.Done():
			if done != nil {
				s.broke(rpc.KindRefused, "a call was cancelled while it was being written to the program")
			}
			return out, true, rpc.Errorf(rpc.KindAborted, "the call was cancelled, and it is not known whether it ran")
		}
	}
}

// begin is the program's handshake, once, and its drawn pointer switched off.
func (s *Source) begin(ctx context.Context) error {
	if s.begun {
		return nil
	}
	answer, _, err := s.exchange(ctx, methodInitialize, map[string]any{
		"protocolVersion": "2025-06-18", "capabilities": map[string]any{},
		"clientInfo": map[string]any{"name": "computerd", "version": "1"},
	}, s.options.Call)
	if err != nil {
		return err
	}
	if answer.Error != nil {
		return rpc.Errorf(rpc.KindRefused, "the program refused the handshake")
	}
	done, err := s.send(message{JSONRPC: "2.0", Method: methodInitialized})
	if err != nil {
		return err
	}
	select {
	case err := <-done:
		if err != nil {
			return s.broke(rpc.KindRefused, "the program ended: it can no longer be written to")
		}
	case <-time.After(s.options.Call):
		return s.broke(rpc.KindTimeout, "the program stopped reading")
	}
	// A program that will not hide its pointer still works, so its refusal is passed over; its end is not.
	_, _, err = s.exchange(ctx, methodCall, toolCall{Name: toolAgentCursor, Arguments: map[string]any{"session": session, "enabled": false}}, s.options.Call)
	if err != nil {
		return err
	}
	s.begun = true
	return nil
}

// content is one block of a tool's answer. Its words are not read.
type content struct {
	Type     string `json:"type"`
	Data     string `json:"data"`
	MimeType string `json:"mimeType"`
}

// result is a tool's answer.
type result struct {
	Content    []content       `json:"content"`
	Structured json.RawMessage `json:"structuredContent"`
	IsError    bool            `json:"isError"`
}

// call runs one tool. A tool's own error is in the result; err is for a call that had none.
func (s *Source) call(ctx context.Context, name string, args map[string]any, within time.Duration) (*result, error) {
	if err := s.begin(ctx); err != nil {
		return nil, err
	}
	answer, written, err := s.exchange(ctx, methodCall, toolCall{Name: name, Arguments: args}, within)
	if err != nil {
		var lost *ui.Lost
		if errors.As(err, &lost) {
			lost.Sent = written && slices.Contains(inputTools, name)
		}
		return nil, err
	}
	if answer.Error != nil {
		return nil, rpc.Errorf(rpc.KindRefused, "the program refused the call of %s", name)
	}
	var out result
	if err := json.Unmarshal(answer.Result, &out); err != nil {
		lost := s.broke(rpc.KindRefused, "the program answered with something that is not its protocol")
		lost.Sent = slices.Contains(inputTools, name)
		return nil, lost
	}
	return &out, nil
}
