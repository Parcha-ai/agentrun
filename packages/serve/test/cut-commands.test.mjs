// What a stopping runner keeps of the commands it ended (runner/loop/cut-commands.ts), and what the model is told of each
// call by it.
import assert from "node:assert/strict";
import { test } from "node:test";
const { cutWordsOf, keepCutCommands, lookAtLeftCommands } = await import("../dist/runner/loop/cut-commands.js");
const { INTERRUPTED_TEXT } = await import("@parcha/agentrun-kernel/kernel");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

/** The root's entries after keepCutCommands(cut), and how many commits that took. */
async function kept(cut) {
  const entries = [];
  let commits = 0;
  await keepCutCommands({ commit: async (work) => { commits += 1; await work({ appendEntry: async (_conversation, entry) => void entries.push(entry) }); } }, cut);
  return { entries, commits };
}
const command = (given) => ({ id: "p1", call: "c1", on: "box-1", at: 1_000, pid: 40, argv: ["/bin/sh", "-c", "make --token made-up-value"], ranMs: 4_200, ended: "stopped", ...given });
const told = async (...cut) => cutWordsOf((await kept(cut)).entries)("c1");

test("a command this runner ended: after how long, that nothing of it runs any more, and what to look at", async () => {
  assert.equal(await told(command()), "interrupted: the server running this command had to stop, so it ended the command after 4 seconds, before it was finished. Nothing of it runs any more. What it had done by then is done: look at that before you run it again.");
  assert.match(await told(command({ ranMs: 300 })), /after 1 second, before/);
});

test("a command that had ended by itself: its exit code, and that its output was not read", async () => {
  assert.equal(await told(command({ ended: "itself", exitCode: 0 })), "this command ended by itself with exit code 0: it was not interrupted, and what it changed stands. The server running it had to stop before its output was read, so the output is not here. Look at what it did before you run it again.");
});

test("a command that ended without an exit code is not said to have finished: something else may have cut it short", async () => {
  const words = (before) => `this command ended before ${before}, without an exit code: something else may have cut it short. The server running it had to stop before its output was read, so the output is not here. Look at what it did before you run it again.`;
  assert.equal(await told(command({ ended: "itself" })), words("the server running it stopped"));
  assert.equal(await told(command({ ended: "itself" }), command({ id: "p2", ended: "itself", exitCode: 0 })), words("the server running it stopped"), "one of two");
  assert.equal((await looked([command({ ended: undefined })], [{ ended: "itself" }])).words, words("the next server took over"), "found so by the next claim");
});

test("nothing is said of a call with a command nobody saw end, nor of one with no command cut", async () => {
  assert.equal(await told(command({ ended: undefined })), undefined);
  assert.equal(await told(command(), command({ id: "p2", ended: undefined })), undefined, "one of two still open");
  assert.equal(await told(command({ call: "c2" })), undefined);
  assert.equal(cutWordsOf([{ kind: KINDS.callStart, data: { callId: "c1" } }])("c1"), undefined);
});

test("kept in one commit, by the call: nothing of what the command was, and nothing at all for a command of no call", async () => {
  const { entries, commits } = await kept([command(), command({ id: "p2", call: "c2", ended: "itself", exitCode: 3, ranMs: 10 }), command({ id: "p3", call: undefined })]);
  assert.equal(commits, 1);
  assert.deepEqual(entries, [
    { kind: KINDS.commandCut, data: { callId: "c1", ranMs: 4_200, ended: "stopped" } },
    { kind: KINDS.commandCut, data: { callId: "c2", ranMs: 10, ended: "itself", exitCode: 3 } },
  ]);
  assert.equal((await kept([])).commits, 0);
  assert.equal((await kept([command({ call: undefined })])).commits, 0);
});

/** The root's entries once the next claim looked for what `cut` left open, `found` its computer's answers; `asked`: what it was asked for. */
async function looked(cut, found) {
  const { entries } = await kept(cut);
  const asked = [];
  const harness = { commit: async (work) => work({ appendEntry: async (_conversation, entry) => void entries.push(entry) }) };
  const wrote = await lookAtLeftCommands(harness, entries, async (left) => (asked.push(...left), found), {});
  return { entries, asked, wrote, words: cutWordsOf(entries)("c1") };
}

test("a command nobody saw end is kept with what names it, never with what it was, and the next claim looks for that one alone", async () => {
  const { asked, entries } = await looked([command(), command({ id: "p2", call: "c2", pid: 41, ended: undefined })], [{}]);
  assert.deepEqual(asked, [{ on: "box-1", id: "p2", pid: 41, at: 1_000 }]);
  assert.doesNotMatch(JSON.stringify(entries), /made-up-value|make/);
});

test("found still running and ended by the next claim, found ended by itself, and not found", async () => {
  const open = [command({ ended: undefined })];
  assert.equal((await looked(open, [{ ended: "stopped" }])).words, "interrupted: the server running this command had to stop. The command still ran when the next server took over, which ended it before it was finished. Nothing of it runs any more. What it had done by then is done: look at that before you run it again.");
  assert.match((await looked(open, [{ ended: "itself", exitCode: 0 }])).words, /^this command ended by itself with exit code 0: it was not interrupted, and what it changed stands/);
  const unknown = await looked(open, [{}]);
  assert.deepEqual([unknown.words, unknown.wrote], [undefined, false]);
});

test("one its own runner sent KILL and did not see end: found gone with no exit code, that runner ended it; found running, the next one did", async () => {
  const open = [command({ ended: undefined, killed: true })];
  const gone = await looked(open, [{ ended: "itself" }]);
  assert.equal(gone.words, "interrupted: the server running this command had to stop, so it ended the command before it was finished. Nothing of it runs any more. What it had done by then is done: look at that before you run it again.");
  assert.deepEqual(gone.asked, [{ on: "box-1", id: "p1", pid: 40, at: 1_000 }]);
  assert.match((await looked(open, [{ ended: "stopped" }])).words, /still ran when the next server took over, which ended it/);
  assert.match((await looked(open, [{ ended: "itself", exitCode: 0 }])).words, /^this command ended by itself with exit code 0/);
});

test("looked for once: what a claim found is not asked for again by the next one", async () => {
  const { entries } = await looked([command({ ended: undefined })], [{ ended: "stopped" }]);
  assert.equal(await lookAtLeftCommands({ commit: async () => assert.fail("nothing to keep") }, entries, async () => assert.fail("nothing to look for"), {}), false);
});

test("on Pi, a script's call cut off says what is known of its command's end, and the usual words where nothing is", async () => {
  const { piTool } = await import("../dist/runner/adapters/pi.js");
  const ended = [];
  const known = new Map([["call-1/k1", "interrupted: what the host knows"]]);
  const io = { onEvent: () => {}, signal: new AbortController().signal, cutWords: (callId) => known.get(callId), nestedEnded: async (...told) => void ended.push(told) };
  const api = {
    callId: "call-1",
    agent: async () => ({ model: undefined }),
    models: { getModel: () => undefined },
    output: () => {},
    executeTool: async () => ({ isError: true, diagnostics: [{ code: "interrupted", message: "Tool bash was interrupted and may have partially run" }] }),
  };
  const script = { name: "exec", description: "Run a script.", inputSchema: { type: "object" }, nests: true, call: async (_args, { nested }) => ({ text: [await nested.call("bash", {}, "k1"), await nested.call("bash", {}, "k2")].map(({ text }) => text).join("\n") }) };
  const answered = await piTool(script, io).execute({}, api, {});
  assert.equal(answered.output[0].text, `interrupted: what the host knows\n${INTERRUPTED_TEXT}`);
  assert.deepEqual(ended, [["call-1/k1", "interrupted", "interrupted: what the host knows"], ["call-1/k2", "interrupted", INTERRUPTED_TEXT]], "its row says the same");
});
