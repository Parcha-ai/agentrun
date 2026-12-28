// A partial final_answer kept when a turn is stopped mid-write is marked `interrupted: true`, determined solely from
// the run's turn-end record (`agentrun.turn.end` for loop-recorded harnesses: codex, claude-agent, ACP harnesses,
// opencode; and legacy `adapter.turn_end`), never from text appearance. Answers finished before Stop, cut at the
// model's output limit (`result.cut`), or on a host-refused turn stay unmarked (byte-for-byte identical). Multi-turn
// follow-ups keep `interrupted: true` on the stopped turn's answer and leave later finished answers unmarked.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { joinedAnswers } from "../dist/runner/output-continuation.js";
import { openSqliteStore } from "../dist/store/index.js";
import { STORE_FILE } from "../dist/store/sqlite/store.js";
import { piShaped } from "../dist/store-reads/journal.js";
import { CAPS, renderText, timelineOf, timelineReducer, TURN_END } from "../dist/timeline/index.js";
import { servedOpenapi } from "./served-openapi.mjs";
import { agentWithRevision } from "./store-helpers.mjs";
import { serve } from "./support.mjs";
import { assistant, custom, user } from "./timeline-lib-support.mjs";

const AT = "2026-12-27T12:00:00.000Z";
const at = (seconds) => new Date(Date.parse(AT) + seconds * 1000).toISOString();

const loopEntries = (specs) => specs.map(([kind, data], index) => ({
  id: index + 1,
  conversationId: 1,
  kind,
  data: { at: at(index), ...data },
}));

test("loop-recorded harnesses (codex, claude-agent, ACP, opencode): stopped partial answer is marked interrupted, settled and live, while completed/cut/refused turns stay unmarked", () => {
  const partial = "Here are the first two steps:\n1. Open the config";
  const stoppedRaw = loopEntries([
    [KINDS.message, { role: "person", text: "Explain the setup." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: partial }],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
  ]);

  // Settled read through piShaped -> timelineOf.
  const settled = timelineOf(piShaped(stoppedRaw));
  const answers = settled.filter((row) => row.kind === "final_answer");
  assert.equal(answers.length, 1);
  assert.equal(answers[0].text, partial);
  assert.equal(answers[0].interrupted, true, "stopped turn's partial final_answer must carry interrupted: true");

  // Live stream through timelineReducer: the final_answer row is first emitted unmarked, then updated when turnEnd arrives.
  const shaped = piShaped(stoppedRaw);
  const reducer = timelineReducer();
  const beforeEnd = reducer.apply(shaped.slice(0, -1).map((entry) => ({ type: "entry_appended", entry }))).rows;
  const liveBefore = beforeEnd.find((row) => row.kind === "final_answer");
  assert.ok(liveBefore);
  assert.equal("interrupted" in liveBefore, false, "open turn's answer is unmarked before turnEnd arrives");
  const onEnd = reducer.apply([{ type: "entry_appended", entry: shaped.at(-1) }]).rows;
  const liveAfter = onEnd.find((row) => row.kind === "final_answer");
  assert.ok(liveAfter, "turnEnd must emit an updated final_answer row on the live stream");
  assert.equal(liveAfter.id, liveBefore.id);
  assert.equal(liveAfter.text, partial);
  assert.equal(liveAfter.interrupted, true);

  // Record-driven, never text-driven: complete-looking text on an interrupted turn IS marked.
  const completeLookingStopped = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Ping." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "All done." }],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
  ]))).find((row) => row.kind === "final_answer");
  assert.equal(completeLookingStopped?.interrupted, true);

  // Unfinished-looking text on a completed turn is NOT marked, and unmarked rows have no `interrupted` key.
  const unfinishedLookingDone = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "List steps." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Step 1:\nStep 2: " }],
    [KINDS.turnEnd, { status: "completed", stop: null }],
  ]))).find((row) => row.kind === "final_answer");
  assert.ok(unfinishedLookingDone);
  assert.equal("interrupted" in unfinishedLookingDone, false, "completed turn must never carry an interrupted key");

  // Answer finished before Stop arrived (completed turn, followed later by an interrupted empty turn): NOT marked.
  const finishedBeforeStop = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Say hi." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Hi there." }],
    [KINDS.turnEnd, { status: "completed", stop: null }],
    [KINDS.turnStart, {}],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
  ]))).filter((row) => row.kind === "final_answer");
  assert.equal(finishedBeforeStop.length, 1);
  assert.equal("interrupted" in finishedBeforeStop[0], false, "finished-before-Stop answer must not be marked");

  // Failed turn: NOT marked.
  const failedTurn = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Try it." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Trying..." }],
    [KINDS.turnEnd, { status: "failed", stop: null, error: "upstream error" }],
  ]))).find((row) => row.kind === "final_answer");
  assert.ok(failedTurn);
  assert.equal("interrupted" in failedTurn, false, "failed turn must not be marked interrupted");

  // Host-refused turn (e.g. spend cap pause carries non-null `stop`): NOT marked.
  const hostRefused = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Work." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Checked part one." }],
    [KINDS.turnEnd, { status: "interrupted", stop: { kind: "spend_cap_reached", forGood: false, capUsd: 1, spentUsd: 1 } }],
  ]))).find((row) => row.kind === "final_answer");
  assert.ok(hostRefused);
  assert.equal("interrupted" in hostRefused, false, "host-refused stop must not mark answer interrupted");

  // Output-limit cut (`result.cut`: stopReason "length" / cut "length"): NOT marked.
  const lengthCut = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Write a long report." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Long report cut at limit...", stopReason: "length", outputTokens: 8192 }],
    [KINDS.turnEnd, { status: "completed", stop: null, cut: "length", outputTokens: 8192 }],
  ]))).find((row) => row.kind === "final_answer");
  assert.ok(lengthCut);
  assert.equal("interrupted" in lengthCut, false, "output-limit cut must not be marked interrupted");

  // Even an interrupted turn end with cut: "length" or stopReason: "length" must not be marked.
  const lengthCutInterrupted = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Write a long report." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Cut at limit...", stopReason: "length" }],
    [KINDS.turnEnd, { status: "interrupted", stop: null, cut: "length" }],
  ]))).find((row) => row.kind === "final_answer");
  assert.ok(lengthCutInterrupted);
  assert.equal("interrupted" in lengthCutInterrupted, false);

  // Stopped mid-tool-call after commentary: commentary was downgraded to text_block, tool_result is interrupted, no final_answer marked.
  const midTool = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Run tests." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Let me run the suite." }],
    [KINDS.callStart, { callId: "c1", tool: "bash", input: { command: "sleep 60" } }],
    [KINDS.callEnd, { callId: "c1", status: "interrupted" }],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
  ])));
  assert.equal(midTool.filter((row) => row.kind === "final_answer").length, 0);
  const commentary = midTool.find((row) => row.kind === "text_block");
  assert.ok(commentary);
  assert.equal("interrupted" in commentary, false, "pre-tool commentary downgraded to text_block stays unmarked");
  assert.equal(midTool.find((row) => row.kind === "tool_result")?.interrupted, true);

  // pi harness aborted assistant turn: pi emits stopReason "aborted" and no final_answer row is kept.
  const piAborted = timelineOf([
    user("Explain.", 0),
    assistant([{ type: "text", text: "Partial pi text" }], 1, { stopReason: "aborted" }),
  ]);
  assert.equal(piAborted.filter((row) => row.kind === "final_answer").length, 0);
});

test("legacy bridge turn end (adapter.turn_end): interrupted marks open partial final_answer and completed does not", () => {
  const stopped = timelineOf([
    user("Draft it.", 0),
    assistant([{ type: "text", text: "Draft paragraph one" }], 1, { stopReason: "stop" }),
    custom(TURN_END, { key: "k1", status: "interrupted" }, { id: 3 }),
  ]).find((row) => row.kind === "final_answer");
  assert.ok(stopped);
  assert.equal(stopped.text, "Draft paragraph one");
  assert.equal(stopped.interrupted, true, "legacy adapter.turn_end with status=interrupted must mark final_answer");

  const done = timelineOf([
    user("Draft it.", 0),
    assistant([{ type: "text", text: "Draft complete." }], 1, { stopReason: "stop" }),
    custom(TURN_END, { key: "k2", status: "completed" }, { id: 3 }),
  ]).find((row) => row.kind === "final_answer");
  assert.ok(done);
  assert.equal("interrupted" in done, false);
});

test("multi-turn follow-up after a stopped turn preserves interrupted: true on the stopped answer and leaves later finished answers unmarked", () => {
  const multi = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Write the summary." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "First half of the summary" }],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
    [KINDS.message, { role: "person", text: "Now give me just three bullets." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "- A\n- B\n- C" }],
    [KINDS.turnEnd, { status: "completed", stop: null }],
  ])));
  const answers = multi.filter((row) => row.kind === "final_answer");
  assert.equal(answers.length, 2, "both turns keep their final_answer rows");
  assert.equal(answers[0].text, "First half of the summary");
  assert.equal(answers[0].interrupted, true, "stopped turn's answer keeps interrupted: true after follow-up");
  assert.equal(answers[1].text, "- A\n- B\n- C");
  assert.equal("interrupted" in answers[1], false, "later finished answer must not be marked");

  // Output-limit continuation stopped mid-continuation: joined partial answer gets interrupted: true.
  const continuedRaw = loopEntries([
    [KINDS.message, { role: "person", text: "Write a long piece." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Part 1 ", stopReason: "length" }],
    [KINDS.turnEnd, { status: "completed", stop: null, cut: "length" }],
    [KINDS.input, { origin: { kind: "server", reason: "output_continue" } }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Part 2 cut by stop" }],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
  ]);
  const joined = timelineOf(joinedAnswers(piShaped(continuedRaw))).filter((row) => row.kind === "final_answer");
  assert.equal(joined.length, 1);
  assert.equal(joined[0].text, "Part 1 Part 2 cut by stop");
  assert.equal(joined[0].interrupted, true);
});

test("renderText renders stopped final_answer rows as 'Answer (stopped): ...' and normal answers as 'Answer: ...'", () => {
  const rows = timelineOf(piShaped(loopEntries([
    [KINDS.message, { role: "person", text: "Draft." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Halfway through" }],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
    [KINDS.message, { role: "person", text: "Try again." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Finished reply." }],
    [KINDS.turnEnd, { status: "completed", stop: null }],
  ])));
  const rendered = renderText(rows);
  assert.match(rendered, /Answer \(stopped\): Halfway through/, rendered);
  assert.match(rendered, /\n.*Answer: Finished reply\./, rendered);
  assert.doesNotMatch(rendered, /Answer \(stopped\): Finished reply\./, rendered);
});

test("served HTTP timeline read, calls=whole, wholeAnswers (>2,000 chars), and SSE stream (settled and live) serve interrupted: true on stopped answers", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stopped-answer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = await serve(t, { data: dir, runner: false });
  const store = await openSqliteStore({ file: join(dir, STORE_FILE), role: "runner" });
  t.after(() => store.close());
  await agentWithRevision(store);

  const longPartial = `Section 1: ${"detail ".repeat(360)}cut-here`;
  assert.ok(longPartial.length > CAPS.text, "partial answer exceeds CAPS.text so wholeAnswers re-reads it");
  const finishedReply = "Final complete answer.";
  const toolInput = { path: "notes.txt", content: "x".repeat(2500) };

  // Run 1: settled multi-turn run (turn 1 stopped mid-write with >2,000-char partial answer + a tool call; turn 2 completed).
  await store.runs.create({ id: "run-settled", agentId: "agent-1", revisionId: "rev-1" }, {
    body: { input: { content: "Write the report." }, title: "Stopped answer", place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-4-6" }, harness: "claude-agent" },
  });
  const claim1 = await store.claim("run-settled", "runner", { leaseMs: 60_000 });
  const j1 = store.journal(claim1);
  await commitWrites(j1, [{ type: "conversation", value: { id: 1 } }], context);
  const put = async (journal, records) => {
    const writes = [];
    for (const [kind, data] of records) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data: { at: AT, ...data } } });
    await commitWrites(journal, writes, context);
  };
  await put(j1, [
    [KINDS.message, { role: "person", text: "Write the report." }],
    [KINDS.turnStart, {}],
    [KINDS.callStart, { callId: "c1", tool: "write", input: toolInput, replaySafe: false }],
    [KINDS.callEnd, { callId: "c1", status: "done", output: "ok" }],
    [KINDS.message, { role: "model", text: longPartial }],
    [KINDS.turnEnd, { status: "interrupted", stop: null }],
    [KINDS.message, { role: "person", text: "Give the short version." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: finishedReply }],
    [KINDS.turnEnd, { status: "completed", stop: null }],
  ]);
  await j1.close(context);
  await store.runs.update(claim1, { state: "ended", outcome: "completed", summary: finishedReply, endedAt: Date.now() });

  // Run 2: live run where turnEnd arrives while SSE client is connected.
  await store.runs.create({ id: "run-live", agentId: "agent-1", revisionId: "rev-1" }, {
    body: { input: { content: "Stream it." }, title: "Live stop", place: { mode: "runner" }, model: { provider: "openai", modelId: "gpt-5.4" }, harness: "codex" },
  });
  const claim2 = await store.claim("run-live", "runner", { leaseMs: 60_000 });
  const j2 = store.journal(claim2);
  await commitWrites(j2, [{ type: "conversation", value: { id: 1 } }], context);
  await put(j2, [
    [KINDS.message, { role: "person", text: "Stream it." }],
    [KINDS.turnStart, {}],
    [KINDS.message, { role: "model", text: "Streaming half an answer" }],
  ]);

  // 1. Standard timeline read (exercises wholeAnswers for >2,000-char stopped answer).
  const read = await app.api("GET", "/runs/run-settled/timeline");
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const readAnswers = read.body.rows.filter((row) => row.kind === "final_answer");
  assert.equal(readAnswers.length, 2);
  assert.equal(readAnswers[0].text, longPartial, "whole partial answer is preserved");
  assert.equal(readAnswers[0].interrupted, true, "GET /timeline marks stopped final_answer interrupted: true");
  assert.equal(readAnswers[1].text, finishedReply);
  assert.equal("interrupted" in readAnswers[1], false, "GET /timeline leaves finished final_answer unmarked");

  // 2. calls=whole read.
  const whole = await app.api("GET", "/runs/run-settled/timeline?calls=whole");
  assert.equal(whole.status, 200, JSON.stringify(whole.body));
  const wholeAnswers = whole.body.rows.filter((row) => row.kind === "final_answer");
  assert.equal(wholeAnswers.length, 2);
  assert.equal(wholeAnswers[0].text, longPartial);
  assert.equal(wholeAnswers[0].interrupted, true, "GET /timeline?calls=whole marks stopped final_answer interrupted: true");
  assert.equal("interrupted" in wholeAnswers[1], false);
  const wholeCall = whole.body.rows.find((row) => row.kind === "tool_use" && row.tool_name === "write");
  assert.equal(wholeCall?.tool_input?.content, toolInput.content);

  // 3. Settled SSE stream.
  const sseRes = await fetch(`${app.baseUrl}/runs/run-settled/timeline`, {
    headers: { accept: "text/event-stream", authorization: `Bearer ${app.token}` },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  const sseRows = sseText
    .split("\n\n")
    .filter((frame) => frame.startsWith("event: rows\n"))
    .flatMap((frame) => JSON.parse(frame.split("\ndata: ")[1]).rows);
  const sseAnswers = sseRows.filter((row) => row.kind === "final_answer");
  assert.equal(sseAnswers.length, 2);
  assert.equal(sseAnswers[0].text, longPartial);
  assert.equal(sseAnswers[0].interrupted, true, "SSE stream marks stopped final_answer interrupted: true");
  assert.equal("interrupted" in sseAnswers[1], false);

  // 4. Live SSE stream: answer arrives unmarked, then turnEnd pushes the updated row with interrupted: true.
  const liveAbort = new AbortController();
  const liveRes = await fetch(`${app.baseUrl}/runs/run-live/timeline`, {
    headers: { accept: "text/event-stream", authorization: `Bearer ${app.token}` },
    signal: liveAbort.signal,
  });
  assert.equal(liveRes.status, 200);
  const reader = liveRes.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  const nextRowsFrame = async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      let boundary;
      while ((boundary = pending.indexOf("\n\n")) !== -1) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        if (frame.startsWith("event: rows\n")) {
          const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
          return JSON.parse(dataLine.slice(6)).rows;
        }
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE stream closed before expected rows frame");
      pending += value;
    }
    throw new Error("timed out waiting for SSE rows frame");
  };
  const firstFrame = await nextRowsFrame();
  const firstAnswer = firstFrame.find((row) => row.kind === "final_answer");
  assert.ok(firstAnswer);
  assert.equal("interrupted" in firstAnswer, false);

  await put(j2, [[KINDS.turnEnd, { status: "interrupted", stop: null }]]);
  await j2.close(context);
  await store.runs.update(claim2, { state: "ended", outcome: "stopped", summary: "Stopped.", endedAt: Date.now() });

  const updateFrame = await nextRowsFrame();
  const updatedAnswer = updateFrame.find((row) => row.kind === "final_answer");
  assert.ok(updatedAnswer, `expected live SSE update for interrupted final_answer, got ${JSON.stringify(updateFrame)}`);
  assert.equal(updatedAnswer.id, firstAnswer.id);
  assert.equal(updatedAnswer.text, "Streaming half an answer");
  assert.equal(updatedAnswer.interrupted, true);
  liveAbort.abort();
  await reader.cancel().catch(() => {});
});

test("OpenAPI served schema documents interrupted on final_answer rows", async (t) => {
  const { document } = await servedOpenapi(t);
  const prop = document.components?.schemas?.TimelineRow?.properties?.interrupted;
  assert.equal(prop?.const, true);
  assert.match(prop?.description ?? "", /final_answer/, `expected TimelineRow.interrupted description to cover final_answer, got: ${prop?.description}`);
});
