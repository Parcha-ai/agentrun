// A run's budgets (`limits`) through the API: a run create (an agent's, and an inline one) and a trigger's target take
// them, the run's launch keeps them beside its cap, the run read shows them as given, and PATCH /runs/{run_id} raises
// them, never lowers them. This server enforces each provider's allowance and the cap; the split of the rest between
// time_usd and other_usd is one pool it does not enforce, and its capabilities say so.
import assert from "node:assert/strict";
import { test } from "node:test";
import { launchOf } from "../dist/handed-values.js";
import { agent, follow, serve, startInProcessRunner } from "./support.mjs";
import { fakeClock, firings, made, schedule } from "./trigger-support.mjs";

/** The tests' faux model priced on output only, $100 a million: a request's least (1,024 tokens) is $0.1024. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const SETTLED = ["input_required", "completed", "failed", "cancelled"];
const fields = (answer) => (answer.body.error?.fields ?? []).map((f) => [f.field, f.reason]);
const LIMITS = { time_usd: 0.5, other_usd: 1, allowances: [{ provider: "daytona", usd: 0.25 }, { provider: "anthropic", usd: 0.25 }] };
const INLINE = (extra = {}, id = "limits-1") => ({ external: { source: "backend", kind: "expert", id, version: 1 }, definition: { name: "Expert", instructions: "Answer.", skills: [], tools: [], harness: "pi" }, input: { content: "What is six times seven?" }, ...extra });

test("a run created with limits is started (202), and its launch and its read keep them as given, beside the cap they add up to", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  await made(api, "budgets");
  const created = await api("POST", "/agents/budgets/runs", { input: { content: "Answer soon." }, max_cost_usd: 2, limits: LIMITS });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  assert.deepEqual([created.body.cost.cap_usd, created.body.cost.limits], [2, LIMITS]);
  assert.deepEqual((await launchOf(store, created.body.run_id)).limits, { timeUsd: 0.5, otherUsd: 1, allowances: [{ provider: "daytona", usd: 0.25 }, { provider: "anthropic", usd: 0.25 }] });
  assert.equal((await launchOf(store, created.body.run_id)).maxCostUsd, 2);
  await follow(api, created.body.run_id, ["completed"]);
  const read = (await api("GET", `/runs/${created.body.run_id}`)).body;
  assert.deepEqual([read.status, read.cost.cap_usd, read.cost.limits], ["completed", 2, LIMITS], JSON.stringify(read.cost));
  // Without max_cost_usd, the cap is their sum; without allowances, they read as none.
  const summed = await api("POST", "/agents/budgets/runs", { input: { content: "Answer soon." }, limits: { time_usd: 0.25, other_usd: 0.5 } });
  assert.equal(summed.status, 202, JSON.stringify(summed.body));
  assert.deepEqual([summed.body.cost.cap_usd, summed.body.cost.limits], [0.75, { time_usd: 0.25, other_usd: 0.5, allowances: [] }]);
  assert.equal((await launchOf(store, summed.body.run_id)).maxCostUsd, 0.75);
  await follow(api, summed.body.run_id, ["completed"]);
});

test("an inline run (POST /runs) takes limits as an agent's run does", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  const created = await api("POST", "/runs", INLINE({ limits: LIMITS }));
  assert.equal(created.status, 202, JSON.stringify(created.body));
  assert.deepEqual([created.body.cost.cap_usd, created.body.cost.limits], [2, LIMITS], "no max_cost_usd: the sum");
  assert.equal((await launchOf(store, created.body.run_id)).limits.allowances.length, 2);
  await follow(api, created.body.run_id, ["completed"]);
  const refused = await api("POST", "/runs", INLINE({ limits: LIMITS, max_cost_usd: 3 }, "limits-2"));
  assert.deepEqual([refused.status, ...fields(refused)], [422, ["limits", "invalid"]], JSON.stringify(refused.body));
});

test("a run body's limits are refused, nothing started, when they do not split its cap or are not budgets", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  await made(api, "refused");
  const cases = [
    [{ limits: LIMITS, max_cost_usd: 2.5 }, [["limits", "invalid"]]],
    [{ limits: { ...LIMITS, cash_usd: 1 } }, [["limits.cash_usd", "not_allowed"]]],
    [{ limits: { ...LIMITS, allowances: [{ provider: "daytona", usd: 1 }, { provider: "daytona", usd: 1 }] } }, [["limits.allowances[1].provider", "duplicate"]]],
    [{ limits: { ...LIMITS, allowances: [{ provider: "", usd: 1 }] } }, [["limits.allowances[0].provider", "invalid"]]],
    [{ limits: { ...LIMITS, allowances: [{ provider: "daytona", usd: 0 }] } }, [["limits.allowances[0].usd", "invalid"]]],
    [{ limits: { ...LIMITS, time_usd: -1 } }, [["limits.time_usd", "invalid"]]],
    // Each figure finite, their sum not: no cap.
    [{ limits: { time_usd: 1e308, other_usd: 1e308 } }, [["limits", "invalid"]]],
    // A provider as its charges name it, letter for letter: "Anthropic" is no provider here.
    [{ limits: { ...LIMITS, allowances: [{ provider: "daytona", usd: 0.25 }, { provider: "Anthropic", usd: 0.25 }] } }, [["limits.allowances[1].provider", "not_an_option"]]],
    [{ limits: { ...LIMITS, allowances: [{ provider: "nobody", usd: 0.5 }] } }, [["limits.allowances[0].provider", "not_an_option"]]],
  ];
  for (const [extra, expected] of cases) {
    const answer = await api("POST", "/agents/refused/runs", { input: { content: "hi" }, ...extra });
    assert.deepEqual([answer.status, ...fields(answer)], [422, ...expected], JSON.stringify([extra, answer.body]));
  }
  assert.equal((await api("GET", "/agents/refused/runs")).body.runs.length, 0, "nothing started");
});

test("a run without limits is as before: its read and its launch name none", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  await made(api, "plain");
  const created = await api("POST", "/agents/plain/runs", { input: { content: "Answer soon." }, max_cost_usd: 2 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  assert.equal(created.body.cost.cap_usd, 2);
  assert.ok(!("limits" in created.body.cost), JSON.stringify(created.body.cost));
  assert.equal((await launchOf(store, created.body.run_id)).limits, undefined);
  await follow(api, created.body.run_id, ["completed"]);
  assert.ok(!("limits" in (await api("GET", `/runs/${created.body.run_id}`)).body.cost));
});

test("a trigger's target takes limits: its runs start with them, capped at their sum; refused like a run's", { timeout: 180_000 }, async (t) => {
  const clock = fakeClock("2026-06-01T00:00:00Z");
  const { api, store } = await serve(t, { triggerClock: clock });
  await made(api, "nightly");
  const { max_cost_usd: _, ...target } = schedule("nightly", { every_s: 600, start_at: "2026-06-01T00:10:00Z" }).target;
  const bad = await api("POST", "/triggers", { ...schedule("nightly", { every_s: 600 }), target: { ...target, limits: { ...LIMITS, cash_usd: 1 } } });
  assert.deepEqual([bad.status, ...fields(bad)], [422, ["target.limits.cash_usd", "not_allowed"]], JSON.stringify(bad.body));
  const cased = await api("POST", "/triggers", { ...schedule("nightly", { every_s: 600 }), target: { ...target, limits: { ...LIMITS, allowances: [{ provider: "Daytona", usd: 0.5 }] } } });
  assert.deepEqual([cased.status, ...fields(cased)], [422, ["target.limits.allowances[0].provider", "not_an_option"]], JSON.stringify(cased.body));
  const off = await api("POST", "/triggers", { ...schedule("nightly", { every_s: 600 }), target: { ...target, limits: LIMITS, max_cost_usd: 1 } });
  assert.deepEqual([off.status, ...fields(off)], [422, ["target.limits", "invalid"]], JSON.stringify(off.body));
  const created = await api("POST", "/triggers", { ...schedule("nightly", { every_s: 600, start_at: "2026-06-01T00:10:00Z" }), target: { ...target, limits: LIMITS } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual([created.body.target.limits, created.body.target.max_cost_usd], [LIMITS, 2], "the target's cap is their sum");
  clock.to("2026-06-01T00:10:00Z");
  const [first] = await firings(api, created.body.id, 1);
  assert.ok(first.run_id, JSON.stringify(first));
  const run = (await api("GET", `/runs/${first.run_id}`)).body;
  assert.deepEqual([run.cost.cap_usd, run.cost.limits], [2, LIMITS], JSON.stringify(run.cost));
  assert.deepEqual((await launchOf(store, first.run_id)).limits?.timeUsd, 0.5);
  await follow(api, first.run_id, ["completed"]);
});

test("capabilities say this server enforces a run's per-provider allowances, and not its time/other split, which paid tools' providers an allowance may name, and that a run may be started never to be raised, priced expected, given a ceiling or given rates, and that an ended run says the most it can have cost", async (t) => {
  const { api } = await serve(t, { runner: false });
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(caps.budgets, { limits: false, allowances: true, tool_providers: ["fal", "monid"], raises: true, cap_pricing: true, ceiling: true, pane_ceiling: true, rates: true, allowances_used: true, most_usd: true });
});

test("an inline run takes an allowance for fal, the paid tool its capabilities list, and keeps it as given", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  const limits = { time_usd: 0, other_usd: 0.5, allowances: [{ provider: "fal", usd: 0.25 }] };
  const created = await api("POST", "/runs", INLINE({ limits }, "limits-fal"));
  assert.equal(created.status, 202, JSON.stringify(created.body));
  assert.deepEqual(created.body.cost.limits, limits);
  assert.deepEqual((await launchOf(store, created.body.run_id)).limits.allowances, [{ provider: "fal", usd: 0.25 }]);
  await follow(api, created.body.run_id, ["completed"]);
});

test("an inline run takes an allowance for monid, the other paid tool its capabilities list, and keeps it as given", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  const limits = { time_usd: 0, other_usd: 0.5, allowances: [{ provider: "monid", usd: 0.25 }] };
  const created = await api("POST", "/runs", INLINE({ limits }, "limits-monid"));
  assert.equal(created.status, 202, JSON.stringify(created.body));
  assert.deepEqual(created.body.cost.limits, limits);
  assert.deepEqual((await launchOf(store, created.body.run_id)).limits.allowances, [{ provider: "monid", usd: 0.25 }]);
  await follow(api, created.body.run_id, ["completed"]);
});

test("the OpenAPI document's capabilities describe budgets.allowances as a required boolean", async (t) => {
  const { api } = await serve(t, { runner: false });
  const doc = (await api("GET", "/openapi.json")).body;
  const budgets = doc.components.schemas.Capabilities.properties.budgets;
  assert.deepEqual(budgets.required, ["limits", "allowances"]);
  assert.equal(budgets.properties.allowances.type, "boolean");
  assert.equal(budgets.properties.pane_ceiling?.type, "boolean", "optional because earlier servers accepted ceilings only for ordinary runs");
  assert.equal(budgets.properties.tool_providers.type, "array", "optional: a server before it takes an allowance for no paid tool");
  assert.equal(budgets.properties.limits.type, "boolean");
});

/** A run of `id` under budgets of $0.05 in all, paused at that cap: its first request (least $0.1024) is refused. */
async function pausedWith(api, id, limits = { time_usd: 0.01, other_usd: 0.04 }) {
  assert.equal((await api("POST", "/agents", agent(id))).status, 201);
  const created = await api("POST", `/agents/${id}/runs`, { input: { content: "Write one.md" }, limits });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  await follow(api, created.body.run_id, SETTLED);
  assert.equal((await api("GET", `/runs/${created.body.run_id}`)).body.pending?.kind, "budget");
  return created.body.run_id;
}

test("PATCH raises a run's budgets: a figure left out keeps its own, a new provider is added, the cap is the new sum, and a paused run goes on", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  const runId = await pausedWith(api, "raised", { time_usd: 0.01, other_usd: 0.03, allowances: [{ provider: "daytona", usd: 0.01 }] });
  // Judged under its launch's allowances: the faux model's charge names no provider, so it draws the $0.04 pool alone.
  const paused = (await api("GET", `/runs/${runId}`)).body.pending;
  assert.match(paused.said ?? "", /^Not sent: the run's remaining budget can't cover this request: it has \$0\.04 left/, JSON.stringify(paused));
  const raised = await api("PATCH", `/runs/${runId}`, { limits: { other_usd: 1, allowances: [{ provider: "e2b", usd: 0.5 }] } });
  const expected = { time_usd: 0.01, other_usd: 1, allowances: [{ provider: "daytona", usd: 0.01 }, { provider: "e2b", usd: 0.5 }] };
  assert.deepEqual([raised.status, raised.body.max_cost_usd, raised.body.limits, raised.body.resumed], [200, 1.52, expected, true], JSON.stringify(raised.body));
  await follow(api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([run.status, run.cost.cap_usd, run.cost.limits], ["completed", 1.52, expected], JSON.stringify(run));
});

test("raises its runner has not taken build on each other: each starts from the newest raise written, and two at once lose neither", { timeout: 120_000 }, async (t) => {
  // The run pauses under a runner that then stops, so no raise below is taken until a runner starts again.
  const { api, data } = await serve(t, { faux: OUTPUT_PRICED, runner: false });
  const stopRunner = await startInProcessRunner(data, { faux: OUTPUT_PRICED });
  const runId = await pausedWith(api, "stacked");
  await stopRunner();
  const patch = (limits) => api("PATCH", `/runs/${runId}`, { limits });
  const time = await patch({ time_usd: 0.02 });
  assert.deepEqual([time.status, time.body.max_cost_usd, time.body.limits], [200, 0.06, { time_usd: 0.02, other_usd: 0.04, allowances: [] }], JSON.stringify(time.body));
  // Before the first is taken: it keeps the time raise, and the cap is both.
  const other = await patch({ other_usd: 1 });
  assert.deepEqual([other.status, other.body.max_cost_usd, other.body.limits], [200, 1.02, { time_usd: 0.02, other_usd: 1, allowances: [] }], JSON.stringify(other.body));
  // Two at once: whichever is written second is written on the first.
  const both = await Promise.all([patch({ allowances: [{ provider: "daytona", usd: 0.5 }] }), patch({ allowances: [{ provider: "e2b", usd: 0.5 }] })]);
  assert.deepEqual(both.map((answer) => answer.status), [200, 200], JSON.stringify(both.map((answer) => answer.body)));
  assert.deepEqual(both.map((answer) => answer.body.max_cost_usd).sort(), [1.52, 2.02], JSON.stringify(both.map((answer) => answer.body)));
  const stopAgain = await startInProcessRunner(data, { faux: OUTPUT_PRICED });
  try {
    await follow(api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  } finally {
    await stopAgain();
  }
  const run = (await api("GET", `/runs/${runId}`)).body;
  const byProvider = (limits) => ({ ...limits, allowances: [...limits.allowances].sort((a, b) => a.provider.localeCompare(b.provider)) });
  assert.deepEqual([run.status, run.cost.cap_usd, byProvider(run.cost.limits)], ["completed", 2.02, { time_usd: 0.02, other_usd: 1, allowances: [{ provider: "daytona", usd: 0.5 }, { provider: "e2b", usd: 0.5 }] }], JSON.stringify(run.cost));
});

test("PATCH refuses a raise that lowers a budget, a cap beside budgets that is not their sum, a cap alone for a run with budgets, and budgets for a run without", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  const runId = await pausedWith(api, "lowered", { time_usd: 0.01, other_usd: 0.03, allowances: [{ provider: "daytona", usd: 0.01 }] });
  const cases = [
    [{ limits: { time_usd: 0.005, other_usd: 1 } }, [["limits.time_usd", "invalid"]]],
    [{ limits: { allowances: [{ provider: "daytona", usd: 0.001 }] } }, [["limits.allowances[0].usd", "invalid"]]],
    [{ limits: { other_usd: 1 }, max_cost_usd: 2 }, [["max_cost_usd", "invalid"]]],
    [{ limits: { other_usd: 1, cash_usd: 1 } }, [["limits.cash_usd", "not_allowed"]]],
    [{ limits: { allowances: [{ provider: "e2b", usd: 1 }, { provider: "e2b", usd: 2 }] } }, [["limits.allowances[1].provider", "duplicate"]]],
    [{ limits: { allowances: [{ provider: "E2B", usd: 1 }] } }, [["limits.allowances[0].provider", "not_an_option"]]],
    [{ max_cost_usd: 2 }, [["max_cost_usd", "not_allowed"]]],
    [{ limits: {} }, [["limits", "invalid"]]],
  ];
  for (const [body, expected] of cases) {
    const answer = await api("PATCH", `/runs/${runId}`, body);
    assert.deepEqual([answer.status, ...fields(answer)], [422, ...expected], JSON.stringify([body, answer.body]));
  }
  const alone = await api("PATCH", `/runs/${runId}`, { max_cost_usd: 2 });
  // The refusal says what to send: the same cap, as a raise of the run's other budget (its 0.03 and the 1.95 more).
  assert.match(alone.body.error.fields[0].fix, /\{"limits":\{"other_usd":1\.98\}\}/, alone.body.error.fields[0].fix);
  const run = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([run.pending?.kind, run.cost.cap_usd], ["budget", 0.05], "a refused raise changes nothing");
  // A run started without budgets gains none by a raise; its cap alone is raised as before.
  const plain = await api("POST", "/agents/lowered/runs", { input: { content: "Write one.md" }, max_cost_usd: 0.05 });
  await follow(api, plain.body.run_id, SETTLED);
  const gained = await api("PATCH", `/runs/${plain.body.run_id}`, { limits: { time_usd: 1, other_usd: 1 } });
  assert.deepEqual([gained.status, ...fields(gained)], [422, ["limits", "not_allowed"]], JSON.stringify(gained.body));
  const capOnly = await api("PATCH", `/runs/${plain.body.run_id}`, { max_cost_usd: 1 });
  assert.deepEqual([capOnly.status, capOnly.body.max_cost_usd, "limits" in capOnly.body], [200, 1, false], JSON.stringify(capOnly.body));
});
