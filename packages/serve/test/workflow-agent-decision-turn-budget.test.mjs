// A workflow agent's own decisions (runner/workflow-spec.ts decisionWorkflowCap) on a run held to a turn budget, as a
// runner claims and runs it: a decision asking an OpenRouter model the catalog doesn't price is never sent, and the run
// stops in words that name the workflow, the model and the node; a catalog that can't be read fails the decision unsent,
// after a bounded number of reads. A priced model runs, and with no turn budget the decision is let go as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flow = { v: 2, name: "asked",
  schemas: { In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
    Verdict: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is `doc` a certificate of incorporation?" } } } },
  input: { schemaId: "In" }, output: { schemaId: "Verdict", path: "verdict" },
  root: { node: "judge", label: "ask", provider: "openrouter", model: "unpriced/two", state: { doc: "{doc}" }, out: "Verdict", as: "verdict" } };
const priceOf = () => ({ promptUsd: 1.25e-6, completionUsd: 10e-6, requestUsd: 0, imageUsd: 0, maxCompletionTokens: 4096 });
const reads = { n: 0 };
function faux(price, sent) {
  return { id: "openrouter", needs: [], capabilities: { types: ["noul", "choice", "score"], inputs: ["text", "json"], evidence: "none", probability: "model", grounding: false, replay: "never", maxQuestions: null, maxStateBytes: null, models: null },
    priceOf: async () => { reads.n++; if (price === "down") throw new Error("catalog down"); return price; },
    decide: async (request) => { sent.push(request.model); return { answers: Object.fromEntries(Object.keys(request.questions).map((id) => [id, { type: "noul", noul: 0.8 }])), evidence: [], model: request.model, usage: null, cost_usd: 0.01, cost_basis: "reported", provider_request_id: null }; } };
}
const idle = () => () => ({ modelId: "openai/gpt-6.1-sol", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-x",
  policy: anthropicPolicy({ model: "openai/gpt-6.1-sol", tools: [] }), price: () => 0,
  capModel: { id: "openai/gpt-6.1-sol", api: "anthropic-messages", price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, outputCeiling: 128000 },
  fetch: async () => { throw new Error("no model node"); } });
async function world(t, { turn, price }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "workflow-agent-decision-turn-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => { await runner?.close(); await store.close().catch(() => {}); await server.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: flow } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { ...(turn && { features: { turn_budget_v1: true }, turn_rates: { "*": 1 }, host_scope: { source: "sample", kind: "session", id: "demo", version: "1" } }), input: { doc: "Certificate of incorporation of Example, Inc." }, title: "t", place: { mode: "runner" } } });
  if (turn) store.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
  const sent = [];
  const specOf = workflowSpecOf({ store, providerOf: idle(), decisionProvidersOf: () => ({ providers: { openrouter: faux(price, sent) }, default: "openrouter" }) });
  runner = startRunner({ store, createLoop: createWorkflowLoop(specOf), name: "runner-a", ...TIMING });
  let row; const from = Date.now();
  for (;;) { row = await server.runs.get("run-1"); if ((row.state !== "running" && row.state !== "queued" && row.runner === null) || Date.now() - from > 20000) break; await sleep(20); }
  return { row, sent };
}
test("a workflow agent held to a turn budget with no cap: its decision asking a model with no price is never sent, and the run stops naming the workflow, the model and the node", async (t) => {
  const { row, sent } = await world(t, { turn: true, price: null });
  assert.deepEqual(sent, [], "never sent");
  assert.notEqual(row.state, "ended");
  assert.match(JSON.stringify(row), /agent-1 asks the decision model unpriced\/two at its node ask, which has no price here/);
});
test("a workflow agent held to a turn budget: its decision asking a priced model is sent once, and the run ends", async (t) => {
  const { row, sent } = await world(t, { turn: true, price: priceOf() });
  assert.deepEqual(sent, ["unpriced/two"]);
  assert.equal(row.state, "ended");
});
test("a workflow agent with no turn budget: its decision asking a model with no price is let go as before", async (t) => {
  const { row, sent } = await world(t, { turn: false, price: null });
  assert.deepEqual(sent, ["unpriced/two"]);
  assert.equal(row.state, "ended");
});
test("a workflow agent held to a turn budget: a decision whose price the catalog can't read is never sent, and the run ends after a bounded number of reads", async (t) => {
  reads.n = 0;
  const { row, sent } = await world(t, { turn: true, price: "down" });
  assert.deepEqual(sent, []);
  assert.notEqual(row.state, "running");
  assert.ok(reads.n <= 10, `bounded catalog reads: ${reads.n}`);
});
