// A run's budgets as its read reports them: each budget's limit and what the run used of it (`cost.budgets`), its
// spend routed as its cap routed it (a model request on its provider's allowance first, then other). A run paused at a
// budget says which in its pause's words and pending budget, and the capabilities say this server enforces them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, serve } from "./support.mjs";

/** The tests' faux model priced on output only, $100 a million: a request's least (1,024 tokens) is $0.1024. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const SETTLED = ["input_required", "completed", "failed", "cancelled"];

test("a run's read reports each budget's limit and what it used, its model's spend on other", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("used"))).status, 201);
  const created = await api("POST", "/agents/used/runs", { input: { content: "Answer soon." }, limits: { time_usd: 0.5, other_usd: 5, allowances: [{ provider: "daytona", usd: 0.25 }] } });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  await follow(api, created.body.run_id, ["completed"]);
  const cost = (await api("GET", `/runs/${created.body.run_id}`)).body.cost;
  assert.ok(cost.usd > 0, JSON.stringify(cost));
  assert.deepEqual(cost.budgets.map((one) => [one.budget, one.limit_usd]), [[{ allowance: "daytona" }, 0.25], ["time", 0.5], ["other", 5]], JSON.stringify(cost.budgets));
  assert.deepEqual(cost.budgets.slice(0, 2).map((one) => one.used_usd), [0, 0], "nothing of Daytona's or time");
  assert.ok(Math.abs(cost.budgets[2].used_usd - cost.usd) < 1e-9, `other used what the run cost: ${JSON.stringify(cost)}`);
});

test("a run without limits reports no budgets", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const created = await api("POST", "/agents/plain/runs", { input: { content: "Answer soon." }, max_cost_usd: 5 });
  await follow(api, created.body.run_id, ["completed"]);
  assert.equal("budgets" in (await api("GET", `/runs/${created.body.run_id}`)).body.cost, false);
});

test("a run paused at its other budget says so, and its pending budget names it", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("paused"))).status, 201);
  const created = await api("POST", "/agents/paused/runs", { input: { content: "Write one.md" }, limits: { time_usd: 1, other_usd: 0.05 } });
  await follow(api, created.body.run_id, SETTLED);
  const run = (await api("GET", `/runs/${created.body.run_id}`)).body;
  assert.equal(run.pending?.kind, "budget", JSON.stringify(run));
  assert.deepEqual(run.pending.budgets.map((one) => one.budget), ["other"], JSON.stringify(run.pending));
  assert.equal(run.pending.raise.budget, "other");
});

test("capabilities say this server enforces a run's budgets", async (t) => {
  const { api } = await serve(t, { runner: false });
  assert.deepEqual((await api("GET", "/capabilities")).body.budgets, { limits: true });
});
