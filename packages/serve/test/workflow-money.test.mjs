// The workflow run's money on the runner (runner/workflow-spec.ts): a workflow's model node books through the session's
// model proxy under the spend cap, the same path a pi turn books through, and a step the cap holds parks the run for a
// raise. The money-parity checks against main's figures: a real catalog tiered model past its threshold holds and books at
// the tier price (#1861), and a held step parks with the cap's figures and resumes on a raise.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { calculateCost } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { o200kTokens } from "@parcha/agentrun-kernel/host";
import { STEADY_LEASE } from "./runner-support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");

// No case here is about the lease: each runs on the steady one (runner-support.mjs STEADY_LEASE), so a loaded box never
// lapses a claim mid-run (its request sent twice, a run parked at its cap, a stop's wait hung, as the 1 s lease did).
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GPT6 = builtinModels({}).getModel("openrouter", "openai/gpt-6.1-sol");
const THRESHOLD = GPT6.cost.tiers[0].inputTokensAbove; // 272000
/** calculateCost's price of a request's usage on gpt-6.1-sol (tiered), as the proxy books it. */
const bookOf = (input, output) => calculateCost(GPT6, { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }).total;

/** A one-model-node workflow (extract): it reads {question} and submits {answer}. */
const answerFlow = () => ({
  v: 2, name: "answer",
  schemas: { In: { type: "object", required: ["question"], properties: { question: { type: "string" } } }, Answer: { type: "object", required: ["answer"], properties: { answer: { type: "number" } } } },
  input: { schemaId: "In" },
  output: { schemaId: "Answer", path: "answer" },
  root: { node: "extract", label: "answer", instructions: "Answer the question.", out: "Answer", as: "answer" },
});

/** An Anthropic Messages origin that answers each request by calling `submit` with {answer}, reporting `usage`. */
function submitOrigin(usage) {
  const sse = (events) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  return async (_url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    return sse([
      { type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_0", name: "submit", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ answer: 42 }) } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } },
      { type: "message_stop" },
    ]);
  };
}

/** The gpt-6.1-sol provider for the workflow spec: the catalog's cost as the cap's price (tiers included), calculateCost as
 *  the proxy's booking (tiered), the scripted origin as its upstream. */
function gpt6Provider(fetch) {
  const model = "openai/gpt-6.1-sol";
  return () => ({
    modelId: model,
    api: "anthropic-messages",
    origin: "https://faux.invalid",
    credential: () => "not-a-secret-x",
    policy: anthropicPolicy({ model, tools: [] }),
    price: (_m, u) => bookOf(u.input ?? 0, u.output ?? 0),
    capModel: { id: model, api: "anthropic-messages", price: GPT6.cost, outputCeiling: GPT6.maxTokens },
    // A window past the tier, stated here: this is a test of the tier's price, so its request must be sent. No route gives
    // gpt-6.1-sol one (the translated route and the gateway both clamp it at the tier: 272k), so the tier's price is
    // reached only by a route that states a window past it.
    like: { contextWindow: GPT6.contextWindow },
    fetch,
  });
}

/** The journal of run-1, read-only (no claim). */
async function openRead(store) {
  const row = await store.runs.get("run-1");
  return { row, harness: await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, BACKGROUND_CONTEXT) };
}

/** Every entry of `kind` on the run's root conversation. */
async function rootEntries(store, kind) {
  const { harness } = await openRead(store);
  try {
    const root = await harness.root(BACKGROUND_CONTEXT);
    const out = [];
    for (let cursor; ; ) {
      const page = await root.entries({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
      for (const e of page.items) if (e.kind === kind) out.push(e.data);
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return out;
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

/** The run's model-request records (runner.request / runner.turn) from the "workflow" session conversation, named by its
 *  key entry on the root. */
async function sessionRecords(store) {
  const { harness } = await openRead(store);
  try {
    const root = await harness.root(BACKGROUND_CONTEXT);
    let conv;
    for (let cursor; conv === undefined; ) {
      const page = await root.entries({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
      for (const e of page.items) if (e.kind === KINDS.sessionKey && e.data?.key === "workflow") conv = e.data.conversation;
      if (page.next === undefined) break;
      cursor = page.next;
    }
    if (conv === undefined) return { requests: [], turns: [] };
    const conversation = await harness.conversation(conv, BACKGROUND_CONTEXT);
    const requests = [];
    const turns = [];
    for (let cursor; ; ) {
      const page = await conversation.entries({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
      for (const e of page.items) {
        if (e.kind === "runner.request") requests.push(e.data);
        if (e.kind === "runner.turn") turns.push(e.data);
      }
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return { requests, turns };
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

/** A store with one queued workflow run (its launch body) and a runner on the workflow loop with the money spec.
 *  `providerOf` defaults to the gpt-6.1-sol provider on a submit origin; a test gives its own (a stalling origin for a stop). */
async function worldWith(t, { capUsd, question, usage, providerOf, protectedTurn, workflow = answerFlow(), journalOf, specOf: wrapSpec }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wf-money-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {
    ...(protectedTurn && { features: { turn_budget_v1: true }, turn_rates: { "*": 1, "azure/tokens": 3 },
      host_scope: { source: "sample", kind: "session", id: "demo", version: "1" } }),
    input: { question }, title: "t", place: { mode: "runner" }, ...(capUsd !== undefined ? { max_cost_usd: capUsd } : {}) } });
  // `journalOf`: wraps each journal the runner opens (a test that holds a commit); `wrapSpec`: wraps each claim's spec.
  if (journalOf) {
    const open = store.journal.bind(store);
    store.journal = (...args) => journalOf(open(...args));
  }
  if (protectedTurn) store.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000,
    spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
  const made = workflowSpecOf({ store, providerOf: providerOf ?? gpt6Provider(submitOrigin(usage)) });
  const specOf = wrapSpec ? async (...args) => wrapSpec(await made(...args)) : made;
  runner = startRunner({ store, createLoop: createWorkflowLoop(specOf), name: "runner-a", ...TIMING });
  return { server, store };
}

/** The faux model as the cap prices it for the stop test: free input, output at $100 a million, 16,384 at most. */
const PRICED = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const PER_TOKEN = 100 / 1e6;
/** The three-step workflow's cap: a step needs at least $0.1024 of room (1,024 tokens at $100 a million), so the first
 *  two fit ($0 and $0.01 booked before them), and once they have booked $0.02 the third does not. */
const CAP_THREE = 0.12;
const eight = (usd) => Math.round(usd * 1e8) / 1e8;

/** An origin whose first answer streams `text`, resolves `streamed`, and holds open until the request is aborted; with
 *  `gate`, it ends on that abort only once `gate` resolves (a provider slow to let go). */
function stallingOrigin(text, gate) {
  let said = () => {};
  const streamed = new Promise((resolve) => (said = resolve));
  const fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    const encoder = new TextEncoder();
    const frame = (event) => encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(frame({ type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } }));
        if (text) {
          controller.enqueue(frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
          controller.enqueue(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }));
        }
        const fail = () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
        const abort = () => (gate ? void gate.then(fail) : fail());
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener("abort", abort, { once: true });
        said();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { fetch, streamed };
}

/** A provider priced as PRICED (free input, output $100/M), on `fetch`. */
function pricedProvider(fetch) {
  return () => ({ modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-x", policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: (_m, u) => (u.output ?? 0) * PER_TOKEN, capModel: PRICED, fetch });
}

/** Every record of the "workflow" session conversation, in order (kind + data), for sessionSpendOf. */
async function rawSessionRecords(store) {
  const { harness } = await openRead(store);
  try {
    const root = await harness.root(BACKGROUND_CONTEXT);
    let conv;
    for (let cursor; conv === undefined; ) {
      const page = await root.entries({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
      for (const e of page.items) if (e.kind === KINDS.sessionKey && e.data?.key === "workflow") conv = e.data.conversation;
      if (page.next === undefined) break;
      cursor = page.next;
    }
    if (conv === undefined) return [];
    const conversation = await harness.conversation(conv, BACKGROUND_CONTEXT);
    const out = [];
    for (let cursor; ; ) {
      const page = await conversation.entries({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
      for (const e of page.items) out.push({ kind: e.kind, data: e.data });
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return out;
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

/** The run's spend from its session records, as a reopened run reads it (sessionSpendOf). */
async function spendFromRecords(store) {
  return eight(sessionSpendOf(await rawSessionRecords(store)).spentUsd ?? 0);
}

/** Waits until `read()` of the run row satisfies `done`, or `ms` passes. */
async function waitRow(server, done, ms = 20_000) {
  const from = Date.now();
  for (;;) {
    const row = await server.runs.get("run-1");
    if (done(row)) return row;
    if (Date.now() - from > ms) return row;
    await sleep(20);
  }
}

test("a workflow model node books through the session proxy under the cap: the run ends and its cost is the booking", async (t) => {
  const { server, store } = await worldWith(t, { capUsd: 100, question: "What is six times seven?", usage: { input_tokens: 1000, output_tokens: 100 } });
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  assert.equal(row.state, "ended", `the run ends: ${JSON.stringify(row)}`);
  assert.equal(row.costUsd, bookOf(1000, 100), `its cost is calculateCost of the request's usage: ${row.costUsd}`);
});

test("a workflow run's served cost is its booking, never the $0 its model nodes' answers carry: its usage row and its view", async (t) => {
  const { server, store } = await worldWith(t, { capUsd: 100, question: "What is six times seven?", usage: { input_tokens: 1000, output_tokens: 100 } });
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  assert.equal(row.state, "ended", `the run ends: ${JSON.stringify(row)}`);
  const booked = await spendFromRecords(store);
  assert.ok(booked > 0, `the node's request is booked at a price: ${booked}`);
  const usage = (await runTimeline(server, "run-1", BACKGROUND_CONTEXT, { settled: true, ended: true })).findLast((one) => one.kind === "usage");
  assert.equal(eight(usage?.usage?.usd ?? 0), booked, `the usage row says the booking: ${JSON.stringify(usage)}`);
  assert.match(String(usage.summary), /^Cost: \$0\.\d{4} over 1 model request$/, `in the renderer's words: ${usage.summary}`);
  const view = await viewOverStore(server, "run-1", { origin: "", serverSecrets: () => [] });
  assert.equal(eight(view?.cost?.usd ?? 0), booked, `the view's cost is the booking: ${JSON.stringify(view?.cost)}`);
  assert.equal(eight(row.costUsd), booked, "the row's stored cost is the same booking");
});

/** `n` letters a to z, each after a space but the first, from a fixed sequence: o200k_base reads each as one token (a
 *  run of one letter it reads as far fewer, about one in eight). */
const spacedLetters = (n) => {
  const out = [];
  for (let i = 0, x = 1; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out.push(String.fromCharCode(97 + ((x >>> 16) % 26)));
  }
  return out.join(" ");
};

test("a tiered model past its threshold: the hold and the booking are the tier price, not the base price (#1861)", async (t) => {
  // Past the tier as o200k_base counts it: gpt-6.1-sol's request through a gateway on Messages is held on its local count
  // (with its margin), not its bytes, so the question is text that count reads past the threshold.
  const question = spacedLetters(THRESHOLD + 128_000);
  const input = await o200kTokens(question);
  assert.ok(input > THRESHOLD, `the question alone counts past the threshold: ${input} > ${THRESHOLD}`);
  const { server, store } = await worldWith(t, { capUsd: 20, question, usage: { input_tokens: input, output_tokens: 100 } });
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  assert.equal(row.state, "ended", `the run ends: ${JSON.stringify(row)}`);

  // The booking is calculateCost at the tier (input rate 4, output rate 15), not the base (2, 10).
  const tier = bookOf(input, 100);
  const base = (input * 2 + 100 * 10) / 1e6;
  assert.ok(Math.abs(row.costUsd - tier) < 1e-9, `the booking is the tier price ${tier}: ${row.costUsd}`);
  assert.ok(tier > base + 0.1, "the tier price is above the base price (sanity)");

  // The hold on the request priced the input at the tier rate too: with the input past the threshold, the hold exceeds any
  // base-rate hold of the same request (base input + the model's whole output ceiling at the base output rate).
  const { requests } = await sessionRecords(store);
  assert.ok(requests.length >= 1, `a request was held: ${JSON.stringify(requests)}`);
  const held = requests[0].heldUsd;
  const baseHoldMax = (input * 2 + GPT6.maxTokens * 10) / 1e6;
  assert.ok(typeof held === "number" && held > baseHoldMax, `the hold is tier-priced (> any base-rate hold ${baseHoldMax}): ${held}`);
});

test("a step the cap holds parks the run with the cap's figures; a raise resumes it", async (t) => {
  // A cap too small for even the least request: the first model request is refused for room, the run parks.
  const { server, store } = await worldWith(t, { capUsd: 1e-6, question: "What is six times seven?", usage: { input_tokens: 1000, output_tokens: 100 } });
  const parked = await waitRow(server, (r) => r.state === "parked" && r.runner === null);
  assert.equal(parked.state, "parked", `the run parks at the cap: ${JSON.stringify(parked)}`);
  const budgets = await rootEntries(store, KINDS.budget);
  assert.equal(budgets.length, 1, `the park wrote one budget entry: ${JSON.stringify(budgets)}`);
  const pending = budgets[0].pending;
  assert.equal(pending.cap_usd, 1e-6, "the pending names the run's cap");
  assert.equal(pending.spent_usd, 0, "nothing was spent before the first request");
  assert.ok(pending.needs_usd > pending.cap_usd, `it needs more than the cap: ${JSON.stringify(pending)}`);
  // With nothing spent, the least cap that sends it is what it needs, rounded up to a cap figure (raiseFigure): at least
  // the need, and within a cent of it.
  assert.ok(pending.least_cap_usd >= pending.needs_usd - 1e-9 && pending.least_cap_usd <= pending.needs_usd + 0.01, `the least cap is the need rounded up: ${JSON.stringify(pending)}`);
  assert.ok(pending.suggested_cap_usd >= pending.least_cap_usd, "the suggested raise is at least the least cap");

  // A raise above the need makes the parked run claimable; the resume takes the raise and the run ends.
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 100 } });
  const ended = await waitRow(server, (r) => r.state === "ended" && r.runner === null);
  assert.equal(ended.state, "ended", `the raise resumes the run to its end: ${JSON.stringify(ended)}`);
  assert.equal((await rootEntries(store, KINDS.raise)).length >= 1, true, "the resume wrote a raise entry");
});

/** Three model nodes (extract) in a chain, each submitting {answer}: three requests, one after another. */
const threeFlow = () => {
  const step = (n) => ({ node: "extract", label: `answer-${n}`, instructions: "Answer the question.", out: "Answer", as: `a${n}` });
  return { ...answerFlow(), name: "three", output: { schemaId: "Answer", path: "a3" }, root: { node: "chain", steps: [step(1), step(2), step(3)] } };
};

test("a workflow under a small cap parks at it once its booked spend leaves no room for the next step: the cap holds on a workflow run", async (t) => {
  // Each node's request costs $0.01 (100 output tokens at $100 a million), three in all, under a cap below their sum.
  const { server, store } = await worldWith(t, { capUsd: CAP_THREE, question: "What is six times seven?", workflow: threeFlow(), providerOf: pricedProvider(submitOrigin({ input_tokens: 100, output_tokens: 100 })) });
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  const { turns } = await sessionRecords(store);
  const budgets = await rootEntries(store, KINDS.budget);
  assert.equal(row.state, "parked", `the run parks at its cap, never runs on: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  assert.equal(turns.length, 2, `two of its steps ran, never the third: ${JSON.stringify(turns)}`);
  const spent = await spendFromRecords(store);
  assert.equal(spent, 0.02, "booked at $0.01 each");
  assert.match(row.summary, /^Not sent: this run has spent \$0\.02 of its \$0\.12 cap/, `the park names the booked spend: ${row.summary}`);
  assert.ok(spent > 0 && spent <= CAP_THREE, `what it spent is booked at a price, within its cap: ${spent}`);
  assert.equal(eight(budgets.at(-1)?.pending?.spent_usd ?? 0), spent, `its park says that booked spend: ${JSON.stringify(budgets.at(-1)?.pending)}`);
});

test("a ChatGPT plan tier and a paid tier on one model id: the paid tier's requests are held and booked at its price, and the run parks at its cap", async (t) => {
  // The default tier is chatgpt/gpt-6.1-sol on a person's plan ($0, no output limit); the strong tier is
  // openai/gpt-6.1-sol, paid (output $100 a million, free input, as PRICED). Both ask the provider for gpt-6.1-sol. One
  // plan step, then three paid ones under $0.12: the plan step holds $0, the first two paid steps fit (each needs the
  // 1,024-token least, $0.1024, and books $0.01), and the third does not, so the run parks before it is sent.
  const id = "gpt-6.1-sol";
  const tiers = [];
  const fetch = submitOrigin({ input_tokens: 100, output_tokens: 100 });
  const providerOf = (tier) => {
    tiers.push(tier);
    const plan = tier === "default";
    return {
      modelId: id,
      named: plan ? "chatgpt/gpt-6.1-sol" : "openai/gpt-6.1-sol",
      api: "anthropic-messages",
      origin: "https://faux.invalid",
      credential: () => "not-a-secret-x",
      policy: anthropicPolicy({ model: id, tools: [] }),
      price: plan ? () => 0 : (_m, u) => (u.output ?? 0) * PER_TOKEN,
      capModel: plan ? { id, api: "anthropic-messages", price: null, outputCeiling: null, plan: true } : { ...PRICED, id },
      ...(plan ? { plan: true } : {}),
      fetch,
    };
  };
  const step = (n, tier) => ({ node: "extract", label: `answer-${n}`, instructions: "Answer the question.", out: "Answer", as: `a${n}`, ...(tier ? { tier } : {}) });
  const workflow = { ...answerFlow(), name: "plan-and-paid", output: { schemaId: "Answer", path: "a4" }, root: { node: "chain", steps: [step(1), step(2, "strong"), step(3, "strong"), step(4, "strong")] } };
  const { server, store } = await worldWith(t, { capUsd: CAP_THREE, question: "What is six times seven?", workflow, providerOf });
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  assert.deepEqual([...new Set(tiers)].sort(), ["default", "strong"], "both tiers are resolved");
  const { requests, turns } = await sessionRecords(store);
  assert.equal(row.state, "parked", `the paid tier never passes the cap: the run parks: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  assert.equal(turns.length, 3, `the plan step and two paid steps ran, never the third paid one: ${JSON.stringify(turns)}`);
  assert.equal(requests[0]?.heldUsd, 0, `the plan step is held at $0: ${JSON.stringify(requests[0])}`);
  const paid = requests.slice(1);
  assert.equal(paid.length, 2, `two paid requests were held: ${JSON.stringify(requests)}`);
  for (const request of paid) assert.ok(request.heldUsd >= 1024 * PER_TOKEN, `a paid request is held at its price, never the plan's $0: ${JSON.stringify(request)}`);
  assert.equal(await spendFromRecords(store), 0.02, "the paid steps booked at $0.01 each, the plan step at $0");
  assert.match(row.summary, /^Not sent: this run has spent \$0\.02 of its \$0\.12 cap/, `the park names the booked spend: ${row.summary}`);
});

test("a person's stop while a model node streams counts what it streamed and 1,024 tokens, never the hold", async (t) => {
  // A model node's request streams some text, then a person stops the run before it finishes: the stopped request's cost
  // is unknown, so the run books it at what it can have cost — its (free) input, each streamed byte as a token, and 1,024
  // tokens more — never past what the cap held for it. The stop-booking fix (on the money-gate base) lands the booking
  // before the run's end commit, so the records read it, not the hold.
  const origin = stallingOrigin("Half of one.md"); // 14 bytes streamed
  const { server, store } = await worldWith(t, { capUsd: 1, question: "Take your time.", providerOf: pricedProvider(origin.fetch) });
  const acting = (async () => {
    await origin.streamed;
    await sendCommand(server, "run-1", { kind: "stop", body: {} });
  })();
  acting.catch(() => {});
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  await acting;
  assert.equal(row.state, "stopped", `the person's stop ends the run: ${JSON.stringify(row)}`);
  const held = (await sessionRecords(store)).requests[0]?.heldUsd;
  assert.ok(typeof held === "number" && held > 0.5, `the request was held at most of the cap: ${held}`);
  assert.equal(await spendFromRecords(store), eight((14 + 1024) * PER_TOKEN), `14 bytes streamed and 1,024 tokens ($0.1038), not the $${held} held`);
});

// The same stop, the provider's side slow to end: the stopped request's upstream answers its abort only once the run's end
// waits for its booking (the spec's settle, which waits for every request its model proxies are still booking) or the
// run's Harness closes without waiting. The node ends as soon as its client lets go, so a run that closes its Harness then
// can no longer write the request's booking, and its records count the request at its $1 hold. Each step is made to
// happen by the one before it, never by a timer.
test("a person's stop whose request is still being booked when the node ends: the run's end waits for the booking", async (t) => {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const origin = stallingOrigin("Half of one.md", released); // 14 bytes streamed
  // What the run had done each time it closed a journal: whether its settle had returned by then.
  let settled = false;
  const closes = [];
  const journalOf = (journal) => {
    const close = journal.close.bind(journal);
    journal.close = async (...args) => {
      closes.push(settled ? "after settle" : "before settle");
      release();
      return close(...args);
    };
    return journal;
  };
  const specOf = (spec) => ({ ...spec, ...(spec.settle ? { settle: async () => { release(); await spec.settle(); settled = true; } } : {}) });
  const { server, store } = await worldWith(t, { capUsd: 1, question: "Take your time.", providerOf: pricedProvider(origin.fetch), journalOf, specOf });
  const acting = (async () => {
    await origin.streamed;
    await sendCommand(server, "run-1", { kind: "stop", body: {} });
  })();
  acting.catch(() => {});
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  await acting;
  assert.equal(row.state, "stopped", `the person's stop ends the run: ${JSON.stringify(row)}`);
  assert.equal(await spendFromRecords(store), eight((14 + 1024) * PER_TOKEN), "the stopped request is booked at what streamed and 1,024 tokens, not at its $1 hold");
  // The run's cost is its booking's, by the one rule a pi run's is (metrics.ts runCostOf): a request stopped while it
  // streamed has no price of its own, and the provider bills what it streamed, so it costs what it was booked at, an
  // estimate, never unknown (a host billing the run's cost would bill it $0); the stored cost and the view say the same.
  const view = await viewOverStore(server, "run-1", { origin: "", serverSecrets: () => [] });
  assert.deepEqual([row.costUsd, view?.cost?.usd], [eight((14 + 1024) * PER_TOKEN), eight((14 + 1024) * PER_TOKEN)], `the stored cost and the view read the booking alike: ${JSON.stringify(view?.cost)}`);
  assert.equal(closes[0], "after settle", `the run closed nothing before its bookings settled: ${JSON.stringify(closes)}`);
});

// The same stop, the provider's side never ending: the run's end waits for the stopped request's booking only so long
// (CLOSE_MS), then is written anyway. The request, never booked, counts at its hold, the most it can have cost (never
// less), and a line names it.
test("a person's stop whose request is never booked: the run still ends, the request counts at its hold, and a line says so", async (t) => {
  const origin = stallingOrigin("Half of one.md", new Promise(() => {}));
  const warned = [];
  t.mock.method(console, "warn", (line) => void warned.push(String(line)));
  const { server, store } = await worldWith(t, { capUsd: 1, question: "Take your time.", providerOf: pricedProvider(origin.fetch) });
  const acting = (async () => {
    await origin.streamed;
    await sendCommand(server, "run-1", { kind: "stop", body: {} });
  })();
  acting.catch(() => {});
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  await acting;
  assert.equal(row.state, "stopped", `the run still ends: ${JSON.stringify(row)}`);
  const [asked] = (await sessionRecords(store)).requests;
  assert.ok(asked?.heldUsd > 0.5, `the request was held at most of the cap: ${JSON.stringify(asked)}`);
  assert.equal(await spendFromRecords(store), eight(asked.heldUsd), "unbooked, it counts at its hold, its worst case, never less");
  assert.ok(warned.some((line) => /run-1: 1 model request\(s\) still unbooked/.test(line)), `a line names it: ${JSON.stringify(warned)}`);
});

test("a model node on a tier other than the default runs on that tier's model: asked, held and booked at its price", async (t) => {
  // Each tier its own model and price: the default's output $100 a million, the strong tier's $300. A node that names the
  // strong tier is asked of the strong model, held by the cap at the strong price, and booked at it, never the default's.
  const rates = { fast: 50 / 1e6, default: PER_TOKEN, strong: 300 / 1e6 };
  const asked = [];
  const tiers = [];
  const origin = submitOrigin({ input_tokens: 1000, output_tokens: 100 });
  const fetch = async (url, init = {}) => {
    asked.push(JSON.parse(String(init.body ?? "{}")).model);
    return origin(url, init);
  };
  const providerOf = (tier) => {
    tiers.push(tier);
    const id = `faux-${tier}`;
    return { modelId: id, api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-x", policy: anthropicPolicy({ model: id, tools: [] }), price: (_m, u) => (u.output ?? 0) * rates[tier], capModel: { ...PRICED, id, price: { ...PRICED.price, output: rates[tier] * 1e6 } }, fetch };
  };
  const workflow = answerFlow();
  workflow.root.tier = "strong";
  const { server, store } = await worldWith(t, { capUsd: 100, question: "What is six times seven?", providerOf, workflow });
  const row = await waitRow(server, (r) => r.state !== "running" && r.state !== "queued" && r.runner === null);
  assert.equal(row.state, "ended", `the run ends: ${JSON.stringify(row)}`);
  assert.ok(tiers.includes("strong"), `the strong tier's provider is resolved: ${JSON.stringify(tiers)}`);
  assert.deepEqual(asked, ["faux-strong"], "the node's request is asked of the strong tier's model");
  assert.equal(eight(row.costUsd), eight(100 * rates.strong), `booked at the strong price: ${row.costUsd}`);
  const held = (await sessionRecords(store)).requests[0]?.heldUsd;
  assert.equal(eight(held), eight(PRICED.outputCeiling * rates.strong), `held at the strong price's bound: ${held}`);
});

test("a protected workflow settles the serving deployment before the first usage sample", async t => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const origin = submitOrigin({ input_tokens: 100, output_tokens: 100 });
  const provider = pricedProvider(async (...args) => {
    const response = await origin(...args);
    response.headers.set("x-litellm-model-api-base", "https://example.openai.azure.com/v1");
    return response;
  })();
  const { server, store } = await worldWith(t, { capUsd: 10, question: "Six times seven?", protectedTurn: true,
    providerOf: () => ({ ...provider, capModel: { ...provider.capModel, chargedBy: "openai" } }) });
  const row = await waitRow(server, r => r.state === "ended" && r.runner === null);
  assert.equal(row.costUsd, 0.01);
  const ledger = await store.settings.get(runnerLedgerKey("run-1"));
  assert.equal(ledger.settled, 30_000);
  assert.equal(ledger.turn.settled, 30_000);
});
