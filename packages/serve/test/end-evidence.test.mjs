import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";
import { summaryOverStore, viewOverStore } from "../dist/store-view.js";

const deps = { origin: "https://run.test", now: () => T0 + 3_000, serverSecrets: () => [] };
const ask = { kind: "pi.user", model: [{ role: "user", content: "Draft it.", timestamp: T0 }] };
const draft = {
  kind: "pi.assistant",
  model: [{ role: "assistant", stopReason: "length", content: [{ type: "text", text: "First draft" }], usage: { cost: { total: 1 } }, timestamp: T0 }],
};
const provider = "The model provider refused: 529 Overloaded.";
const refusal = {
  kind: "pi.assistant",
  model: [{ role: "assistant", stopReason: "error", errorMessage: provider, content: [], timestamp: T0 }],
};
const wrap = (capUsd) => ({ kind: "agentrun.cap_wrapup", data: { capUsd } });
const refused = (callId) => ({ kind: "agentrun.cap_refused", data: { capUsd: 1, callId } });
const end = (summary, stop) => ({ kind: "agentrun.end", data: { state: "failed", summary, stop } });

async function read(t, { kind = "agentic", harness = "pi", entries, summary, completed = false, lookingBack = false, secrets = [] }) {
  const { store } = await storeOn(t);
  const body = kind === "workflow" ? { workflow: {} } : { instructions: "Answer.", harness };
  await store.agents.create({ id: "writer", name: "Writer" }, { id: "v1", kind, body });
  await store.runs.create(
    { id: "draft", agentId: "writer", revisionId: "v1" },
    { body: { input: {}, title: "Draft", place: { mode: "runner" }, max_cost_usd: 1 } },
  );
  const claim = await store.claim("draft", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: 1 } }];
  const childId = entries.some((entry) => entry.child) ? await journal.mintId() : undefined;
  if (childId !== undefined) writes.push({ type: "conversation", value: { id: childId } });
  for (const { child, ...entry } of entries) {
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: child ? childId : 1, ...entry } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  if (!lookingBack) await store.runs.update(claim, {
    ...(completed ? { state: "ended", outcome: "completed" } : { state: "failed" }),
    summary, endedAt: T0 + 2_000, costUsd: 1,
  });
  const fixed = { ...deps, serverSecrets: () => secrets };
  return [await viewOverStore(store, "draft", fixed), await summaryOverStore(store, "draft", fixed)];
}

// These are the full GET and list item fixtures in wire order. Compare each serialization
// independently, including omitted fields and nulls, without projecting the list from the GET.
function expectBytes([view, item], {
  kind = "agentic", status = "failed", error = null, result = null, stopped = null, calls = 0, usd = 1, unpriced = false,
}) {
  const identity = {
    run_id: "draft",
    agent_id: "writer",
    agent_version: 1,
    console_url: "https://run.test/#/runs/draft",
    revision: "v1",
    kind,
    sha: null,
    status,
    state: "idle",
    title: "Draft",
  };
  const created_at = "2026-11-08T05:00:00.000Z";
  const ended_at = "2026-11-08T05:00:02.000Z";
  const outcome = {
    error,
    review: null,
    pending: null,
    cost: unpriced ? { usd: null, basis: "unpriced", charge_state: null, cap_usd: 1, cap_spent_usd: null, cap_spent_can_fall: false, so_far_usd: 0, unpriced: 1 }
      : { usd, basis: "estimate", charge_state: null, cap_usd: 1, cap_spent_usd: usd, cap_spent_can_fall: false },
    stopped_for: stopped,
    budget_refused_calls: calls,
  };
  const path = { path: kind === "workflow" ? null : "agent", workflow: null };
  const metadata = { archived_at: null, imported_from: null, trigger: null, labels: {}, learning: null };
  assert.equal(JSON.stringify(view), JSON.stringify({
    ...identity,
    input: {},
    file_ids: [],
    place: { mode: "runner" },
    claim: null,
    created_at,
    updated_at: ended_at,
    ...(status === "completed" ? { completed_turn: `2.${Date.parse(ended_at)}` } : {}),
    ended_at,
    result,
    ...outcome,
    paid_calls_refused: [],
    after_message_id: null,
    audit_of: null,
    learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
    ...path,
    workflow_calls: kind === "workflow" ? null : [],
    first_choice: null,
    approvals: "ask",
    ...metadata,
    poll_after_ms: 0,
    last_progress_at: null,
  }));
  assert.equal(JSON.stringify(item), JSON.stringify({
    ...identity, created_at, ended_at, ...outcome, ...metadata, ...path,
  }));
}

const failed = (message, reason) => ({
  code: "run_failed", message, retryable: false, ...(reason ? { details: { reason } } : {}),
});

test("a CLI serves its final root error, while pi keeps a specific summary", async (t) => {
  const summary = "The sandbox could not start.";
  const entries = [ask, refusal];
  expectBytes(await read(t, { entries, summary, harness: "codex" }), { error: failed(provider), unpriced: true });
  expectBytes(await read(t, { entries, summary }), { error: failed(summary), unpriced: true });
  expectBytes(await read(t, { entries, summary: "the run gave no answer (failed)" }), { error: failed(provider), unpriced: true });
});

test("only a workflow's own words get the workflow reason", async (t) => {
  const kind = "workflow";
  const summary = "Step two failed.";
  expectBytes(await read(t, { kind, summary, entries: [ask] }), { kind, error: failed(summary, "workflow_failed") });
  expectBytes(await read(t, { kind, summary, entries: [ask, refusal] }), { kind, error: failed(provider), unpriced: true });
});

test("a specific spend or request limit wins over the recorded cut reason", async (t) => {
  const usd = "The run cost $1.25, $0.25 over its cap of $1.00.";
  const requests = "Not sent: this run reached its 60-request limit for free models.";
  for (const [message, limit, result] of [
    [usd, "usd", { output: null, final_answer: "First draft" }],
    [requests, "requests", null],
  ]) {
    const summary = "spend_cap_reached: " + message;
    expectBytes(await read(t, { summary, entries: [ask, draft, end(summary, "cap_cut")] }), {
      result, error: { code: "spend_cap_reached", message, retryable: false, limit },
    });
  }
});

test("a cut follow-up cannot serve a previous turn's paid answer", async (t) => {
  const summary = "the model stopped at its output limit (32 tokens) before finishing its answer";
  const entries = [ask, draft, end(summary, "output_limit"), ask, end(summary, "output_limit")];
  expectBytes(await read(t, { summary, entries }), {
    error: failed(summary, "output_limit"), result: { output: null, final_answer: null },
  });
});

test("a failed cut counts each job refusal once and never says completed for budget", async (t) => {
  const summary = "The budget ran out.";
  const entries = [
    ask, refused("first"), refused("first"), refused("second"),
    { kind: "agentrun.end-of-run.turn", data: { role: "person", requestId: "learn-reflect-draft", text: "Look back." } },
    refused("reflection"), end(summary, "cap_cut"),
  ];
  expectBytes(await read(t, { summary, entries }), { error: failed(summary, "cap_cut"), calls: 2 });
});

test("only a wrap-up within tolerance of the current cap marks a completed run", async (t) => {
  for (const [note, stopped] of [
    [wrap(1 - 5e-10), "budget"],
    [wrap(1 - 2e-9), null],
    [wrap(0.50), null],
    [{ kind: "agentrun.cap_wrapup", data: { capUsd: 1, nonePriced: true } }, null],
  ]) {
    const entries = [ask, note, { kind: "agentrun.end", data: { state: "completed" } }];
    expectBytes(await read(t, { summary: "Done.", entries, completed: true }), {
      status: "completed", stopped,
      result: { output: null, final_answer: "Done.", artifact: { main: { kind: "report", field: "final_answer" }, embeds: [], problem: null } },
    });
  }
});

const changedWords = "No room for the rest of this reply.";
const cutEnd = {
  kind: "agentrun.end",
  data: { state: "failed", summary: changedWords, stop: "cap_cut", cause: "limit", outputTokens: 32 },
};
const cutError = failed(changedWords, "cap_cut");
const keptText = (final_answer) => ({ output: null, final_answer });
const text = (value) => ({
  ...draft,
  model: [{ ...draft.model[0], content: [{ type: "text", text: value }] }],
});

test("a recorded spend cut keeps the final turn's paid answer in the full view only", async (t) => {
  const entries = [
    ask, draft, end("Earlier failure", "output_limit"),
    ask, text("Second draft"), cutEnd,
  ];
  const pair = await read(t, { entries, summary: changedWords });
  expectBytes(pair, { error: cutError, result: keptText("Second draft"), usd: 2 });
  assert.equal("result" in pair[1], false);
  assert.equal("cut" in pair[0].result, false);
});

test("a recorded cap cut uses the served summary for display even if the note used different words", async (t) => {
  const summary = "The run stopped at its spending limit.";
  expectBytes(await read(t, {
    entries: [ask, draft, cutEnd],
    summary,
  }), {
    error: failed(summary, "cap_cut"),
    result: keptText("First draft"),
  });
});

test("a cap cut with a long answer serves the whole text and masks held values beyond the preview", async (t) => {
  const head = "Part one. ".repeat(300);
  const value = "a private phrase for this run";
  const tail = " End of the paid text.";
  // A partial block is clipped in the timeline. Unlike a final answer it needs
  // a whole-text read when the run keeps the paid text.
  const block = text(head + value + tail);
  block.model[0].stopReason = "toolUse";
  const entries = [ask, block, cutEnd];
  const pair = await read(t, { entries, summary: changedWords, secrets: [value] });
  assert.equal(JSON.stringify(pair).includes(value), false);
  expectBytes(pair, { error: cutError, result: keptText(head + "[redacted]" + tail) });
});

test("a changed summary with no paid text has no result, even after an answered turn", async (t) => {
  for (const entries of [
    [ask, cutEnd],
    [ask, draft, end("Earlier failure", "output_limit"), ask, cutEnd],
  ]) {
    expectBytes(await read(t, { entries, summary: changedWords }), { error: cutError });
  }
});

test("a wrap-up and a refused call do not turn a failed cap cut into a completed budget stop", async (t) => {
  const entries = [
    ask, wrap(1), refused("again"), refused("again"),
    draft, cutEnd,
  ];
  expectBytes(await read(t, { entries, summary: changedWords }), {
    error: cutError,
    result: keptText("First draft"),
    calls: 1,
  });
});

test("the summary alone cannot supply a cap reason or recover a draft from a different failure", async (t) => {
  for (const stop of [undefined, "other", "output_limit"]) {
    const entries = [ask, draft, end(changedWords, stop)];
    const error = failed(changedWords, stop === "output_limit" ? "output_limit" : undefined);
    expectBytes(await read(t, { entries, summary: changedWords }), { error });
  }
});

test("a later end without a cut supersedes the old cap note", async (t) => {
  const summary = "The next turn failed.";
  expectBytes(await read(t, {
    entries: [ask, draft, cutEnd, ask, text("New reply"), end(summary)],
    summary,
  }), { error: failed(summary), usd: 2 });
});

test("an earlier cut cannot release a later draft if the follow-up has no end note", async (t) => {
  const entries = [ask, draft, cutEnd, ask, text("Not part of the cut")];
  // The existing failure detail stays unchanged. The later text is outside that cut.
  expectBytes(await read(t, { entries, summary: changedWords }), { error: cutError, usd: 2 });
});

test("a child's cap note cannot release text from the root conversation", async (t) => {
  const entries = [ask, draft, { ...cutEnd, child: true }];
  const [view, item] = await read(t, { entries, summary: changedWords });
  assert.equal(view.result, null);
  assert.equal("result" in item, false);
});

test("a child's answer cannot supply the text missing from the root's cap cut", async (t) => {
  const entries = [ask, { ...text("Child only"), child: true }, cutEnd];
  const [view, item] = await read(t, { entries, summary: changedWords });
  assert.equal(view.result, null);
  assert.deepEqual(item.error, cutError);
});

const reflection = {
  kind: "agentrun.end-of-run.turn",
  data: { role: "person", requestId: "learn-reflect-draft", text: "Look back." },
};

for (const lookingBack of [true, false]) {
  const when = lookingBack ? "during look-back" : "after look-back";
  test(`the cap cut keeps the job's answer ${when} and ignores the learner's words`, async (t) => {
    const kept = { kind: "agentrun.end-of-run.job", data: { end: cutEnd.data, endedAt: T0 + 2_000 } };
    const entries = [ask, draft, kept, reflection, text("Learning notes")];
    const [view, item] = await read(t, {
      entries: lookingBack ? entries : [...entries, cutEnd],
      summary: changedWords,
      lookingBack,
    });
    assert.equal(view.status, "failed");
    assert.deepEqual(view.error, cutError);
    assert.deepEqual(view.result, keptText("First draft"));
    assert.deepEqual(item.error, cutError);
    assert.equal(item.stopped_for, null);
    assert.equal("result" in item, false);
  });
}

test("a learner's text alone cannot become a paid answer", async (t) => {
  const entries = [ask, reflection, text("Learning notes"), cutEnd];
  const [view, item] = await read(t, { entries, summary: changedWords });
  assert.equal(view.result, null);
  assert.deepEqual(item.error, cutError);
});

test("a previously cut answer is not served when the kept job ended without a cut", async (t) => {
  const summary = "No answer this time.";
  const entries = [
    ask, draft, cutEnd,
    ask, text("New reply"),
    { kind: "agentrun.end-of-run.job", data: { end: { state: "failed", summary }, endedAt: T0 + 2_000 } },
    reflection,
  ];
  const [view, item] = await read(t, { entries, summary, lookingBack: true });
  assert.equal(view.result, null);
  assert.deepEqual(view.error, failed(summary));
  assert.deepEqual(item.error, failed(summary));
});

const cliAsk = { kind: "agentrun.message", data: { role: "person", text: "Draft it." } };
const cliDraft = {
  kind: "agentrun.message",
  data: {
    role: "model",
    text: "A partial reply from the CLI",
    stopReason: "length",
    outputTokens: 32,
    capCut: { capUsd: 1, raiseToUsd: 2 },
  },
};

test("the CLI's cap-cut answer is shown without changing the amount or the failure", async (t) => {
  const [view, item] = await read(t, {
    harness: "codex",
    entries: [cliAsk, cliDraft, cutEnd],
    summary: changedWords,
  });
  assert.deepEqual(view.result, keptText("A partial reply from the CLI"));
  assert.equal("result" in item, false);
  for (const row of [view, item]) {
    assert.equal(row.status, "failed");
    assert.deepEqual(row.error, cutError);
    assert.equal(row.cost.cap_usd, 1);
    assert.equal(row.stopped_for, null);
    assert.equal(row.budget_refused_calls, 0);
  }
  assert.deepEqual(view.cost, item.cost);
});

test("a CLI message marked as cut does not override the current job's failure", async (t) => {
  const summary = "The next step failed.";
  const [view, item] = await read(t, {
    harness: "codex",
    entries: [cliAsk, cliDraft, end(summary)],
    summary,
  });
  assert.equal(view.result, null);
  assert.deepEqual(view.error, failed(summary));
  assert.deepEqual(item.error, failed(summary));
});

test("a note with a cap stop on a nonfailed end cannot release paid text", async (t) => {
  const inconsistent = {
    kind: "agentrun.end",
    data: { state: "ended", stop: "cap_cut" },
  };
  const entries = [ask, draft, inconsistent];
  // As before, a reader shows the recorded reason even for an inconsistent old end.
  expectBytes(await read(t, { entries, summary: changedWords }), { error: cutError });
});

test("a fresh output limit followed by different wording never borrows the previous cap cut", async (t) => {
  const entries = [
    ask, draft, cutEnd,
    ask, text("Limited by the model"), end(changedWords, "output_limit"),
  ];
  expectBytes(await read(t, { entries, summary: changedWords }), {
    error: failed(changedWords, "output_limit"),
    usd: 2,
  });
});
