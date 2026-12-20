// A decision a learned workflow asks inside an agentic run keeps its row under a kind of its own
// (`agentrun.learned_decisions`), and the run's served usage (`GET /runs/{run_id}/usage`) names that decision's `tokens`
// line by its model and provider. Naming is all it does: read with and without the names, every line's figures (usd,
// quantity, requests, tokens, basis, billable, absorbed) and the total are the same. The run's workflow decision rows
// (its timeline's decision rows, a cap's meter, a decision Parallel charged) stay empty, and the live usage cut never
// names the line. The run is a pi run on the runner whose learned workflow asks the faux Jev one question.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { CANARY } from "./fixtures/faux-jev.mjs";
import { landWorkflows, promoteChecked, startAt } from "./learned-workflow-seed-support.mjs";
import { withEnv } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { LEARNED_WORKFLOW_TOOL } = await import("../dist/learned-workflow.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { decisionsOverStore, learnedDecisionNamesOverStore } = await import("../dist/store-reads/decisions.js");
const { runUsageOverStore, usageLinesOf } = await import("../dist/run-usage.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const RUN = "run-1";
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const FAUX_JEV = new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname;

/** A learned workflow of one judge node, asked of the run's default provider (Jev). */
const checkFlow = {
  v: 2, name: "check",
  schemas: {
    In: { type: "object", required: ["claim"], properties: { claim: { type: "string" } } },
    Check: { type: "object", required: ["right"], properties: { right: { type: "boolean", description: "Is the claim right?" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Check", path: "check" },
  root: { node: "chain", steps: [{ node: "judge", label: "check", state: { claim: "{claim}" }, out: "Check", as: "check" }] },
};

/** The gateway's answer: the run calls learned_workflow once, then ends. */
const driveLearned = ({ body }) => {
  const toolNames = (body?.tools ?? []).map((tool) => tool?.name);
  const hasResult = (body?.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((block) => block?.type === "tool_result"));
  if (toolNames.includes(LEARNED_WORKFLOW_TOOL) && !hasResult) return { name: LEARNED_WORKFLOW_TOOL, input: { name: "check", input: { claim: "Six times seven is 42." } } };
  return undefined;
};

const until = async (done, what, ms = 40_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

async function learnedJudgeRun(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learned-decision-usage-names-"));
  withEnv(t, { AGENTRUN_TEST_FAUX_JEV_COST: "0.00002" }, ["AGENTRUN_TEST_FAUX_JEV_NO_USAGE", "AGENTRUN_TEST_FAUX_JEV_CALLS"]);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const gw = await startFauxGateway({ call: driveLearned });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Checks" }, { id: "rev-1", kind: "agentic", body: { instructions: "Check the claim.", tools: ["read"], learning: true } });
  const seed = await landWorkflows(dir, "agent-1", [{ name: "check", description: "Checks whether a claim is right", workflow: checkFlow }]);
  await promoteChecked(server, "agent-1", [{ name: "check", workflow: checkFlow }]);
  const launch = { input: { content: "Check the claim." }, title: "t", place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, learning: startAt(seed) };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const price = (_model, usage) => ((usage.input ?? 0) * 2 + (usage.output ?? 0) * 10 + (usage.cacheRead ?? 0) * 0.1 + (usage.cacheWrite ?? 0) * 2.5) / 1e6;
  const route = { model: "claude-sonnet-5-5", provider: { api: "anthropic-messages", origin: gw.url, credential: () => "not-a-secret-pi" }, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, outputCeiling: 8_192, price, fetch: globalThis.fetch };
  const env = { TYPESAFE_API_KEY: CANARY, AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_JEV: FAUX_JEV };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }) };
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop: createAdapterLoop(async (claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run's end");
  return { server, row };
}

/** A line with its names left out: what it costs, how much, and who bills it. */
const figures = ({ model: _model, provider: _provider, ...rest }) => rest;
const decisionLines = (usage) => usage.lines.filter((line) => line.meter === "tokens" && line.provider !== "anthropic" && line.model !== "claude-sonnet-5-5");

test("a learned workflow's decision is named on the run's served usage by its own row, and every figure reads the same as unnamed", { timeout: 120_000 }, async (t) => {
  const { server, row } = await learnedJudgeRun(t);
  assert.equal(row.state, "ended", JSON.stringify(row));
  const names = await learnedDecisionNamesOverStore(server, RUN, ctx);
  assert.equal(names.size, 1, `the decision kept its row: ${JSON.stringify([...names])}`);
  assert.deepEqual([...names.values()], [{ model: "jev-1.16.0", provider: "jev" }]);

  const named = await runUsageOverStore(server, RUN);
  const unnamed = await runUsageOverStore(server, RUN, { learned: false });
  assert.deepEqual(decisionLines(named).map(({ model, provider }) => ({ model, provider })), [{ model: "jev-1.16.0", provider: "jev" }], JSON.stringify(named.lines));
  assert.deepEqual(decisionLines(unnamed).map(({ model, provider }) => ({ model, provider })), [{ model: null, provider: null }], "read without the names, the line names none, as before");
  // The same figures, line for line, and the same total: naming moves nothing billed.
  const byFigures = (usage) => usage.lines.map(figures).map((line) => JSON.stringify(line)).sort();
  assert.deepEqual(byFigures(named), byFigures(unnamed));
  assert.deepEqual(named.total, unnamed.total);
  assert.deepEqual({ ...named, lines: null }, { ...unnamed, lines: null });

  // The workflow decision rows stay empty: the timeline, the cap and a Parallel decision never read the learned kind.
  assert.deepEqual(await decisionsOverStore(server, RUN, ctx), []);
  const timeline = await runTimeline(server, RUN, ctx, { settled: true });
  assert.deepEqual(timeline.filter((one) => one.kind === "decision"), [], "no decision row on the run's timeline");
});

test("a learned name never makes a decision Jev's for the host's billing: an operator's Jev rule reads only a workflow receipt", () => {
  // One decision, booked on the run's decisions session, answered on Jev. With a workflow receipt naming Jev, an operator
  // that bills no decisions makes the line not billable and Jev's charge TypeSafe's; named only from a learned row, the
  // line keeps the figures it had unnamed.
  const entries = [
    { id: "1", kind: "runner.request", conversationId: "7", data: { turn: 1, model: "decision:d1" } },
    { id: "2", kind: "runner.turn", conversationId: "7", data: { turn: 1, usd: 0.00002, bookedUsd: 0.00002 } },
  ];
  const operator = { 1: { billable: false, calls: 0, usd: 0 } };
  const attempts = [{ runId: RUN, epoch: 1, turn: 1, attempt: 1, cause: null, journalFrom: 0 }];
  const lines = (options, receipts = new Map()) => usageLinesOf(entries, undefined, receipts, undefined, attempts, entries, { ended: true, ...options }).lines;
  const unnamed = lines({ operator });
  const named = lines({ operator, learnedNames: new Map([["d1", { model: "jev-1.16.0", provider: "jev" }]]) });
  assert.deepEqual(named.map(({ model, provider }) => ({ model, provider })), [{ model: "jev-1.16.0", provider: "jev" }]);
  assert.deepEqual(named.map(figures), unnamed.map(figures));
  const receipted = lines({ operator }, new Map([["d1", { model: "jev-1.16.0", provider: "jev" }]]));
  assert.notDeepEqual(receipted.map(figures), unnamed.map(figures), "the operator's rule does move a receipted Jev decision");
});
