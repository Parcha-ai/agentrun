// The served timeline and the kernel's journal reader label the end-of-run turn from its submission's request id.
// The timeline uses the host's words for the learning prompt and keeps the job's answer separate.
// Each run here is written commit by commit into the store's journal, as a pi run's would be: no runner, no clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { runReflect } = await import("../dist/store-reads/journal.js");
const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
const { reflectRequestId, REFLECT_LABEL } = await import("../dist/runner/end-of-run.js");
const { said } = await import("../dist/learning-words.js");
const { compileAgain } = await import("../dist/learn/compile.js");
const { LEARNING_LABEL } = await import("../dist/learning.js");

const ROOT = 1;
const TIMELINE_DEPS = { serverSecrets: () => [], keyEnv: () => ({}) };
const ASKED = "The task is done. What did you learn?";
const user = (content) => [{ role: "user", content }];
/** A model's answer that ends its turn, as pi writes it. */
const assistant = (text) => [{ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }];

/** Run run-1's journal, commit by commit: the person's input and the job's answer, then the end-of-run turn (its input
 *  under the turn's request id, placed, then answered), then the run's end. `upTo` stops after that many commits (a run
 *  still in its turn). */
async function journaled(t, upTo = Infinity, { again } = {}) {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const journal = store.journal(await store.claim("run-1", "runner-a", { leaseMs: 60_000 }));
  const id = () => journal.mintId();
  const [input, inputEntry, answer, turn, turnEntry, turnAnswer, end] = [await id(), await id(), await id(), await id(), await id(), await id(), await id()];
  // The turn asked once more (reflect-hook.ts: a draft whose dry run failed), under the same request id, then answered.
  const [again1, againEntry, againAnswer] = again ? [await id(), await id(), await id()] : [];
  // The run's end comes after everything it wrote: with the turn asked again, its id is minted after that ask's.
  const last = again ? await id() : end;
  const commits = [
    // The job's input has a request id of its own (the launch's): only the turn's prefix makes an input the turn's.
    [{ type: "conversation", value: { id: ROOT } }, { type: "submission", value: { id: input, conversationId: ROOT, type: "input", requestId: "launch-run-1", status: "placed", entry: inputEntry } }, { type: "entry", value: { id: inputEntry, conversationId: ROOT, kind: "pi.user", model: user("Follow the script.") } }],
    [{ type: "entry", value: { id: answer, conversationId: ROOT, kind: "pi.assistant", model: assistant("the job's answer") } }, { type: "submission", value: { id: input, conversationId: ROOT, type: "input", requestId: "launch-run-1", status: "done", entry: inputEntry, answer } }],
    [{ type: "submission", value: { id: turn, conversationId: ROOT, type: "input", requestId: reflectRequestId("run-1"), status: "placed", entry: turnEntry } }, { type: "entry", value: { id: turnEntry, conversationId: ROOT, kind: "pi.user", model: user(ASKED) } }],
    [{ type: "entry", value: { id: turnAnswer, conversationId: ROOT, kind: "pi.assistant", model: assistant("a note") } }, { type: "submission", value: { id: turn, conversationId: ROOT, type: "input", requestId: reflectRequestId("run-1"), status: "done", entry: turnEntry, answer: turnAnswer } }],
    ...(again ? [
      [{ type: "submission", value: { id: again1, conversationId: ROOT, type: "input", requestId: reflectRequestId("run-1"), status: "placed", entry: againEntry } }, { type: "entry", value: { id: againEntry, conversationId: ROOT, kind: "pi.user", model: user(again) } }],
      [{ type: "entry", value: { id: againAnswer, conversationId: ROOT, kind: "pi.assistant", model: assistant("a fixed draft") } }, { type: "submission", value: { id: again1, conversationId: ROOT, type: "input", requestId: reflectRequestId("run-1"), status: "done", entry: againEntry, answer: againAnswer } }],
    ] : []),
    [{ type: "entry", value: { id: last, conversationId: ROOT, kind: "agentrun.end", data: { state: "ended" } } }],
  ];
  for (const writes of commits.slice(0, upTo)) await commitWrites(journal, writes, context);
  return { store, turnEntry };
}

test("the label is the server's: the turn's request id under the server's prefix, and the learning label", () => {
  assert.equal(REFLECT_LABEL, LEARNING_LABEL);
  assert.ok(reflectRequestId("run-1").startsWith("learn-reflect-"));
});

test("the served timeline labels the end-of-run turn's rows learning: its message in the host's words, its answer no final answer; the job's rows carry none", async (t) => {
  const { store } = await journaled(t);
  const rows = await servedTimelineRows(TIMELINE_DEPS, store, "run-1", context);
  const shown = rows.map((row) => [row.kind, row.agent_label, row.text]);
  const turn = rows.filter((row) => row.agent_label === LEARNING_LABEL);
  assert.deepEqual(turn.map((row) => [row.kind, row.text]), [["user_message", said.asked], ["text_block", "a note"]], JSON.stringify(shown));
  assert.equal(rows.some((row) => row.text === ASKED), false, "what the model was asked shows on no row");
  assert.ok(rows.some((row) => row.kind === "final_answer" && row.agent_label !== LEARNING_LABEL && row.text === "the job's answer"), JSON.stringify(shown));
});

test("the compile turn asked once more for a draft whose dry run failed reads so on the timeline, in the host's words, never the ask itself", async (t) => {
  const asked = compileAgain(['workflows/invoice-total/workflow.json: its dry run failed: output: path "total" has no input or upstream producer'], 2);
  const { store } = await journaled(t, Infinity, { again: asked });
  const rows = await servedTimelineRows(TIMELINE_DEPS, store, "run-1", context);
  const turn = rows.filter((row) => row.agent_label === LEARNING_LABEL);
  assert.deepEqual(turn.map((row) => [row.kind, row.text]), [["user_message", said.asked], ["text_block", "a note"], ["user_message", said.askedCompileAgain], ["text_block", "a fixed draft"]], JSON.stringify(rows.map((row) => [row.kind, row.text])));
  assert.equal(rows.some((row) => row.text === asked || String(row.text).includes("upstream producer")), false, "what the model was asked shows on no row");
});

test("the kernel's reader marks the end-of-run turn's messages learning, and the job's not", async (t) => {
  const { store } = await journaled(t);
  const records = await journalRecords(store.readJournal("run-1"), context);
  assert.deepEqual(messagesOf(records).map((message) => [message.role, message.text, message.learning === true]), [
    ["person", "Follow the script.", false],
    ["model", "the job's answer", false],
    ["person", ASKED, true],
    ["model", "a note", true],
  ]);
});

test("the served timeline shows the learning prompt while its turn is still open", async (t) => {
  const { store, turnEntry } = await journaled(t, 3);
  assert.deepEqual(await runReflect(store, "run-1", context), { after: turnEntry - 1 }, "the turn starts at its input");
  const rows = await servedTimelineRows(TIMELINE_DEPS, store, "run-1", context);
  assert.deepEqual(rows.filter((row) => row.text !== null).map((row) => [row.kind, row.agent_label, row.text]), [
    ["user_message", null, "Follow the script."],
    ["final_answer", null, "the job's answer"],
    ["user_message", LEARNING_LABEL, said.asked],
  ]);
});
