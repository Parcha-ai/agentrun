// A run's budgets as its read reports them: each budget's limit and what the run used of it (`cost.budgets`), its
// spend routed as its cap routed it (a model request on its provider's allowance first, then other). A run paused at a
// budget says which in its pause's words and pending budget, and the capabilities say this server enforces them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, serve } from "./support.mjs";

/** The tests' faux model priced on output only, $100 a million: a request's least (1,024 tokens) is $0.1024. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const SETTLED = ["input_required", "completed", "failed", "cancelled"];
const { budgetProviders } = await import("../dist/prices.js");
const { MODEL_KEYS } = await import("../dist/model.js");
/** A computer's provider an allowance takes, read from the server's own list. */
const COMPUTER = [...budgetProviders({})].sort().find((provider) => !MODEL_KEYS.some((key) => key.id === provider));
/** A run's cap and what its budgets add up to. */
const capAndSum = (cost) => [cost.cap_usd, Math.round((cost.limits.time_usd + cost.limits.other_usd + cost.limits.allowances.reduce((all, one) => all + one.usd, 0)) * 1e9) / 1e9];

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

test("a run paused at its other budget, raised by its budgets, goes on under them: its cap is their sum, read and enforced", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("raised"))).status, 201);
  const created = await api("POST", "/agents/raised/runs", { input: { content: "Answer soon." }, limits: { time_usd: 1, other_usd: 0.05 } });
  await follow(api, created.body.run_id, SETTLED);
  const paused = (await api("GET", `/runs/${created.body.run_id}`)).body;
  assert.equal(paused.pending?.raise?.budget, "other", JSON.stringify(paused.pending));
  const raised = await api("PATCH", `/runs/${created.body.run_id}`, { limits: { other_usd: 5 } });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.deepEqual([raised.body.max_cost_usd, raised.body.resumed], [6, true]);
  await follow(api, created.body.run_id, ["completed"]);
  const cost = (await api("GET", `/runs/${created.body.run_id}`)).body.cost;
  const sum = cost.limits.time_usd + cost.limits.other_usd + cost.limits.allowances.reduce((all, one) => all + one.usd, 0);
  assert.deepEqual([cost.cap_usd, sum], [6, 6], JSON.stringify(cost));
  assert.deepEqual(cost.budgets.map((one) => [one.budget, one.limit_usd]), [["time", 1], ["other", 5]], "the budgets the run went on under");
  // Its request needs a least ($0.1024) the $0.05 could not hold: sent once raised, and booked on other.
  assert.ok(cost.budgets[1].used_usd > 0 && Math.abs(cost.budgets[1].used_usd - cost.usd) < 1e-9, `its answer booked on other: ${JSON.stringify(cost)}`);
});

test("a raise of time and of an allowance is taken by the run: its cap is their sum, read and run under, at each raise", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("each"))).status, 201);
  const created = await api("POST", "/agents/each/runs", { input: { content: "Answer soon." }, limits: { time_usd: 1, other_usd: 0.05 } });
  const runId = created.body.run_id;
  await follow(api, runId, SETTLED);
  // Time and an allowance raised, other not: the run goes on, and pauses at other again, under the raised budgets.
  const first = await api("PATCH", `/runs/${runId}`, { limits: { time_usd: 2, allowances: [{ provider: COMPUTER, usd: 0.5 }] } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.max_cost_usd, 2.55);
  let read;
  for (let k = 0; k < 60; k++) {
    read = (await api("GET", `/runs/${runId}`)).body;
    if (read.cost.budgets?.length === 3 && read.pending?.kind === "budget") break;
    await api("GET", `/runs/${runId}/timeline?wait_ms=500&after=${Number.MAX_SAFE_INTEGER}`);
  }
  assert.deepEqual(capAndSum(read.cost), [2.55, 2.55], JSON.stringify(read.cost));
  assert.deepEqual(read.cost.budgets.map((one) => [one.budget, one.limit_usd]), [[{ allowance: COMPUTER }, 0.5], ["time", 2], ["other", 0.05]], "the raised budgets, as the run took them");
  assert.equal(read.pending?.raise?.budget, "other", `paused at other again: ${JSON.stringify(read.pending)}`);
  const second = await api("PATCH", `/runs/${runId}`, { limits: { other_usd: 5 } });
  assert.equal(second.body.max_cost_usd, 7.5, JSON.stringify(second.body));
  await follow(api, runId, ["completed"]);
  const done = (await api("GET", `/runs/${runId}`)).body.cost;
  assert.deepEqual(capAndSum(done), [7.5, 7.5], JSON.stringify(done));
  assert.deepEqual(done.budgets.map((one) => one.limit_usd), [0.5, 2, 5]);
});

test("capabilities say this server enforces a run's budgets", async (t) => {
  const { api } = await serve(t, { runner: false });
  assert.deepEqual((await api("GET", "/capabilities")).body.budgets, { limits: true });
});
