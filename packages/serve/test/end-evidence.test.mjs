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

async function read(t, { kind = "agentic", harness = "pi", entries, summary, completed = false }) {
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
  for (const entry of entries) {
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, ...entry } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, {
    ...(completed ? { state: "ended", outcome: "completed" } : { state: "failed" }),
    summary, endedAt: T0 + 2_000, costUsd: 1,
  });
  return [await viewOverStore(store, "draft", deps), await summaryOverStore(store, "draft", deps)];
}

// These are the full GET and list item fixtures in wire order. Compare each serialization
// independently, including omitted fields and nulls, without projecting the list from the GET.
function expectBytes([view, item], {
  kind = "agentic", status = "failed", error = null, result = null, stopped = null, calls = 0, unpriced = false,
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
    cost: unpriced ? { usd: null, basis: "unpriced", charge_state: null, cap_usd: 1, so_far_usd: 0, unpriced: 1 }
      : { usd: 1, basis: "estimate", charge_state: null, cap_usd: 1 },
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
    ended_at,
    result,
    ...outcome,
    paid_calls_refused: [],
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
