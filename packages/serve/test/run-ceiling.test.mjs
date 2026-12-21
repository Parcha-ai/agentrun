// A run's ceiling (ceiling/1): its host's `ceiling_usd`, how far it may raise the run's cap without asking anyone. The
// cap stays where the run parks; the wrap-up counts what is left against the higher of the two, so a host that grows the
// cap in steps (a Hold extended from its payer's free balance) is not told to finish at each step. A start takes it beside
// a cap, never below it; a raise of the cap carries the ceiling it then stands under, and a raise without one leaves the
// run its cap alone. A raise that names a ceiling also says its host grew the run's model key with it, so the key the cap
// judges model requests against is the one its raised budgets say. Capabilities and the document say the server takes it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, serve } from "./support.mjs";
import { launchOf } from "../dist/handed-values.js";

const { readLaunchBody, launchBody } = await import("../dist/run-launch.js");
const { ceilingNowOf, keyNowOf, KINDS, paneBudgetNowOf } = await import("../dist/runner/journal-kinds.js");
const { launchAllowancesOf } = await import("../dist/run-limits.js");

const WRAPUP = new URL("./fixtures/faux-wrapup.mjs", import.meta.url).pathname;
const fields = (answer) => (answer.body.error?.fields ?? []).map((f) => [f.field, f.reason]);
const WORDS = /^AgentRun: (?:About \$\d+(?:\.\d\d)? left of this run's budget: finish now with your answer|This run's budget is about \$\d+(?:\.\d\d)?, enough for little work: answer as soon as you can)\. Don't decline the task because of the budget: give the most useful short answer you can, and if the full task needs more, say what raising the run's budget would add\.$/;
const wrapUps = async (api, runId) => (await api("GET", `/runs/${runId}/timeline`)).body.rows.filter((row) => row.kind === "phase" && WORDS.test(row.summary ?? ""));

test("the launch keeps ceiling_usd and reads it back; one that is no figure reads as none", () => {
  const base = { input: { content: "hi" }, title: "hi", place: { mode: "runner" }, maxCostUsd: 1 };
  assert.equal(readLaunchBody(launchBody({ ...base, ceilingUsd: 5 })).ceilingUsd, 5);
  assert.equal(readLaunchBody(launchBody(base)).ceilingUsd, undefined);
  assert.equal(readLaunchBody({ ...launchBody(base), ceiling_usd: "5" }).ceilingUsd, undefined);
});

test("a pane's lowered ceiling survives a cap-only journal entry from an older runner", () => {
  const launch = { maxCostUsd: 1, ceilingUsd: 5 };
  const entries = [
    { kind: KINDS.raise, data: { capUsd: 2, ceilingUsd: 3 } },
    { kind: KINDS.raise, data: { capUsd: 2.5 } },
  ];
  assert.deepEqual(paneBudgetNowOf(launch, entries), { capUsd: 2.5, ceilingUsd: 3 });
  entries.push({ kind: KINDS.raise, data: { capUsd: 4 } });
  assert.deepEqual(paneBudgetNowOf(launch, entries), { capUsd: 3, ceilingUsd: 3 });
  assert.deepEqual(paneBudgetNowOf({ maxCostUsd: 1 }, entries), { capUsd: 4, ceilingUsd: undefined });
});

test("the ceiling a run goes on under: its newest raise's, none when that raise named none, else its launch's", () => {
  const raise = (data) => ({ kind: KINDS.raise, data: { takes: [1], ...data } });
  assert.equal(ceilingNowOf(5, []), 5, "no raise: the launch's");
  assert.equal(ceilingNowOf(undefined, []), undefined);
  assert.equal(ceilingNowOf(5, [raise({ capUsd: 2, ceilingUsd: 4 })]), 4, "lowered by a raise");
  assert.equal(ceilingNowOf(5, [raise({ capUsd: 2, ceilingUsd: 4 }), raise({ capUsd: 3 })]), undefined, "a raise naming none leaves the cap alone");
  assert.equal(ceilingNowOf(undefined, [raise({ capUsd: 3, ceilingUsd: 6 })]), 6);
  // The key the host grew: the newest raise that names one, else none (the launch's holds).
  assert.equal(keyNowOf([]), undefined);
  assert.equal(keyNowOf([raise({ capUsd: 2, ceilingUsd: 4, keyUsd: 1.5 }), raise({ capUsd: 3 })]), 1.5, "a raise without a ceiling grew no key");
  assert.equal(keyNowOf([raise({ capUsd: 2, ceilingUsd: 4, keyUsd: 1.5 }), raise({ capUsd: 3, ceilingUsd: 4, keyUsd: 2.5 })]), 2.5);
});

test("a run on its own key reads what a raised budget's key holds by the same rule as its launch's", () => {
  const limits = { timeUsd: 0.5, otherUsd: 1, allowances: [{ provider: "daytona", usd: 0.25 }, { provider: "anthropic", usd: 0.25 }] };
  const read = launchAllowancesOf({ limits }, new Set(["daytona"]), () => true);
  assert.equal(read.modelKeyUsd(), 1.25);
  assert.equal(read.keyOf({ ...limits, otherUsd: 3 }), 3.25, "the raised other budget and the model allowances, never time");
  assert.equal(launchAllowancesOf({}, new Set(["daytona"]), () => true).keyOf, undefined, "no budgets, no key of its own");
});

test("the start takes ceiling_usd beside a cap and at or above it (422 otherwise), and keeps it; capabilities and the document say the server takes it", { timeout: 60_000 }, async (t) => {
  const { api, store } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("ceiled"))).status, 201);
  const start = (body) => api("POST", "/agents/ceiled/runs", { input: { content: "hi" }, ...body });
  for (const [body, reason] of [[{ ceiling_usd: 5 }, "not_allowed"], [{ max_cost_usd: 2, ceiling_usd: 1 }, "invalid"], [{ max_cost_usd: 1, ceiling_usd: "5" }, "wrong_type"], [{ max_cost_usd: 1, ceiling_usd: Number.MAX_VALUE * 2 }, "wrong_type"], [{ max_cost_usd: 1, ceiling_usd: 0 }, "wrong_type"]]) {
    const sent = await start(body);
    assert.equal(sent.status, 422, JSON.stringify([body, sent.body]));
    assert.deepEqual(fields(sent), [["ceiling_usd", reason]], JSON.stringify(body));
  }
  const ceiled = await start({ max_cost_usd: 1, ceiling_usd: 5 });
  assert.equal(ceiled.status, 202, JSON.stringify(ceiled.body));
  assert.equal((await launchOf(store, ceiled.body.run_id)).ceilingUsd, 5);
  const level = await start({ limits: { time_usd: 0.5, other_usd: 0.5 }, ceiling_usd: 1 });
  assert.equal(level.status, 202, `a ceiling at the cap its budgets add up to: ${JSON.stringify(level.body)}`);
  assert.equal((await api("GET", "/capabilities")).body.budgets?.ceiling, true);
  const doc = (await api("GET", "/openapi.json")).body;
  assert.equal(doc.components.schemas.RunCreate.properties.ceiling_usd?.type, "number");
  assert.equal(doc.components.schemas.RunCreate.properties.ceiling_usd?.["x-agentrun-serve"], "ceiling/1");
  assert.ok(doc.components.schemas.RunCreateInline.properties.ceiling_usd, "POST /runs takes it too");
  assert.equal(doc.components.schemas.Capabilities.properties.budgets.properties.ceiling?.type, "boolean");
  assert.ok(doc.paths["/runs/{run_id}"].patch.requestBody.content["application/json"].schema.properties.ceiling_usd, "a raise takes it");
});

test("a run under a ceiling is not told to finish at its cap: it parks there; a raise that lowers the ceiling to the cap is told near it, and the run answers", { timeout: 180_000 }, async (t) => {
  const { api, store } = await serve(t, { faux: WRAPUP });
  assert.equal((await api("POST", "/agents", agent("grows", { instructions: "Write the pages.", tools: ["write"] }))).status, 201);
  const started = await api("POST", "/agents/grows/runs", { input: { content: "go" }, max_cost_usd: 0.3, ceiling_usd: 50 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 150_000 });
  const parked = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(parked.pending?.kind, "budget", `parked at its cap, never wrapped up: ${JSON.stringify([parked.status, parked.result?.final_answer])}`);
  assert.deepEqual(await wrapUps(api, runId), [], "no wrap-up under the ceiling");
  // A ceiling alone is no raise.
  const alone = await api("PATCH", `/runs/${runId}`, { ceiling_usd: 0.6 });
  assert.equal(alone.status, 422, JSON.stringify(alone.body));
  const lowered = await api("PATCH", `/runs/${runId}`, { max_cost_usd: 0.6, ceiling_usd: 0.6 });
  assert.deepEqual([lowered.status, lowered.body.resumed], [200, true], JSON.stringify(lowered.body));
  const row = (await store.commands(runId, 0)).findLast((command) => command.kind === "raise");
  assert.deepEqual(row.body, { capUsd: 0.6, ceilingUsd: 0.6 });
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([run.status, run.result?.final_answer], ["completed", "Wrapping up: the pages so far are the answer."], JSON.stringify(run.pending ?? run.error));
  assert.equal((await wrapUps(api, runId)).length, 1, "told once, near the cap it may no longer pass");
  assert.ok(run.cost.usd <= 0.6, `under its cap: $${run.cost.usd}`);
});

test("a raise's ceiling is checked as a start's: a number at or above the raised cap", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("raised"))).status, 201);
  const runId = (await api("POST", "/agents/raised/runs", { input: { content: "hi" }, max_cost_usd: 1, ceiling_usd: 5 })).body.run_id;
  const below = await api("PATCH", `/runs/${runId}`, { max_cost_usd: 2, ceiling_usd: 1.5 });
  assert.deepEqual([below.status, fields(below)], [422, [["ceiling_usd", "invalid"]]], JSON.stringify(below.body));
  const typed = await api("PATCH", `/runs/${runId}`, { max_cost_usd: 2, ceiling_usd: "5" });
  assert.deepEqual([typed.status, fields(typed)], [422, [["ceiling_usd", "wrong_type"]]], JSON.stringify(typed.body));
});
