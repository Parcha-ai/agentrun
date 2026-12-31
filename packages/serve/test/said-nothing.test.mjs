// Whether a CLI turn said nothing (runner/loop.ts saidNothing), read off its record: no model text after its last call's
// start, one rule for every CLI harness, as pi's newest assistant message with no text and no call is. Text said only
// before the turn's last call is no answer; text after it is one; a call that runs inside another counts as the call it
// is in, wherever its start was written.
import assert from "node:assert/strict";
import { test } from "node:test";

const { saidNothing } = await import("../dist/runner/loop.js");
const { someoneWrote } = await import("../dist/runner/adapter-loop.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

const turn = { kind: KINDS.turnStart, data: {} };
const end = (data = {}) => ({ kind: KINDS.turnEnd, data: { status: "completed", stop: null, ...data } });
const said = (text) => ({ kind: KINDS.message, data: { role: "model", text } });
const person = (text) => ({ kind: KINDS.message, data: { role: "person", text } });
const call = (callId, more = {}) => ({ kind: KINDS.callStart, data: { callId, tool: "read", input: {}, replaySafe: true, ...more } });
const ended = (callId) => ({ kind: KINDS.callEnd, data: { callId } });
const cli = (...entries) => saidNothing([person("Go."), turn, ...entries], true);

test("text, a call, then nothing said nothing: what it said was before its last call", () => {
  assert.equal(cli(said("Let me check."), call("c1"), ended("c1"), end()), true);
});

test("text, a call, then text answered", () => {
  assert.equal(cli(said("Let me check."), call("c1"), ended("c1"), said("Found it."), end()), false);
});

test("text after the first call and none after the last said nothing", () => {
  assert.equal(cli(call("c1"), ended("c1"), said("One more."), call("c2"), ended("c2"), end()), true);
});

test("text with no call answered; nothing at all said nothing, as before", () => {
  assert.equal(cli(said("Hello."), end()), false);
  assert.equal(cli(end()), true);
  assert.equal(cli(call("c1"), ended("c1"), end()), true);
});

test("whitespace after the last call is no answer", () => {
  assert.equal(cli(said("Let me check."), call("c1"), ended("c1"), said("  \n"), end()), true);
});

test("a call that runs inside another counts as the call it is in, though its start was written after the text that followed", () => {
  // The harness's own call (Codex's code-mode exec) names its parent; a host tool's nested call is `<callId>/<key>`.
  assert.equal(cli(call("exec-1", { nests: true }), ended("exec-1"), said("Done."), call("n1", { parent: "exec-1" }), end()), false);
  assert.equal(cli(call("tools-1", { nests: true }), ended("tools-1"), said("Done."), call("tools-1/0"), end()), false);
});

test("a turn its output limit cut, or one with no end on the record, never said nothing", () => {
  assert.equal(cli(said("Let me check."), call("c1"), ended("c1"), end({ cut: "length" })), false);
  assert.equal(cli(said("Let me check."), call("c1"), ended("c1")), false);
});

test("only the newest turn is read: an earlier turn's text after its call is not this turn's answer", () => {
  assert.equal(saidNothing([person("Go."), turn, call("c1"), said("Answer 1."), end(), person("More."), turn, said("Checking."), call("c2"), end()], true), true);
});

test("what a turn said before a person's message joined it is no answer to it; a trigger's message, and a CLI's own command, ask for none", () => {
  const joins = (text, origin) => ({ kind: KINDS.message, data: { role: "steer", text, ...(origin ? { origin } : {}) } });
  assert.equal(cli(said("Let me"), joins("And the date?"), end()), true);
  assert.equal(cli(said("Let me"), joins("And the date?"), said("Both."), end()), false);
  assert.equal(cli(said("Hello."), joins("/compact"), end()), false);
  assert.equal(cli(said("Hello."), joins("/reports/may.md is ready; read it"), end()), true);
  assert.equal(cli(said("Hello."), joins("It is time.", { kind: "trigger", trigger_id: "t1" }), end()), false);
});

test("who wrote in a run: a message that joined a turn opens none, whoever opens the newest one is read as ever", () => {
  const joins = (text, origin) => ({ kind: KINDS.message, data: { role: "steer", text, ...(origin ? { origin } : {}) } });
  const wake = { kind: KINDS.message, data: { role: "person", text: "It is time.", origin: { kind: "trigger", trigger_id: "t1", source: "schedule", owner: true } } };
  const first = [person("Go."), turn];
  assert.equal(someoneWrote([...first, joins("And the date?"), end()]), false);
  assert.equal(someoneWrote([...first, joins("/compact"), end()]), true);
  assert.equal(someoneWrote([...first, joins("/reports/may.md is ready; read it"), end()]), false);
  assert.equal(someoneWrote([...first, said("Hello."), end(), joins("And the date?"), turn, end()]), true, "it opened a turn of its own");
  assert.equal(someoneWrote([...first, joins("It is time.", wake.data.origin), end()]), true);
  assert.equal(someoneWrote([...first, said("Hello."), end(), person("More."), turn, end()]), true);
  // A run that a person wrote in while it worked and that wakes later, or whose wake a person writes in: the wake may show nothing.
  assert.equal(someoneWrote([...first, joins("And the date?"), said("Both."), end(), wake, turn, end()]), true);
  assert.equal(someoneWrote([...first, said("Hello."), end(), wake, turn, joins("And the date?"), end()]), true);
});
