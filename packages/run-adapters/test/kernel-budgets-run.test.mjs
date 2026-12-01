// A run's budgets on its one booking (runCap with `budgets`): every step the run admits (a model request, a paid call, a
// computer's or browser's time) is judged on the budgets it draws on, over the run's spend as its records route it:
// each booked figure on the budgets of who charged for it and what it was. A model request's records say who charged
// for it (`charged_by`), so a later process routes it alike. With no limits, the run is judged as it always was.
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelPortFor, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const SONNET = { id: "sonnet", api: "anthropic-messages", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 64_000 };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const compute = (id, holdUsd, extra = {}) => ({ id, name: "daytona's computer time", holdUsd, basis: "its next 300 s", chargedBy: "daytona", tool: "compute", ...extra });
const search = (id, holdUsd) => ({ id, name: "web_search", holdUsd, basis: "a search", chargedBy: "parallel" });
const refusalOf = (promise) => promise.then(() => assert.fail("admitted"), (error) => {
  if (!(error instanceof cap.CapRefused)) throw error;
  return error;
});

/** A run under `limits` (or none) and cap `capUsd`, its model on `provider`: its store, its booking and its paid steps. */
async function runUnder(limits, capUsd, provider = "anthropic") {
  const store = memorySessionStore();
  const judged = [];
  const run = cap.runCap({
    sessions: store,
    capUsd: () => capUsd,
    modelOf: (id) => (id === SONNET.id ? SONNET : undefined),
    ...(limits === "hook-none" ? { budgets: { limits: () => undefined, chargedByOf: () => provider } } : limits ? { budgets: { limits: () => limits, chargedByOf: () => provider } } : {}),
    judged: (request, answer) => judged.push(answer),
  });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  const booking = await modelPortFor(await store.open("main"), { key: "main", label: "main", beforeRequest: run.before });
  return { store, run, tools, booking, judged };
}

/** One model request of 10,000 tokens in, answered at `usd`. */
async function ask(booking, usd) {
  const ticket = await booking.models.beforeRequest({ model: SONNET.id, inputTokensMax: 10_000, outputTokensAsked: 4_096 });
  await booking.models.afterRequest({ input: 10_000, output: 1_000, cacheRead: 0, usd }, ticket);
}

test("a model-heavy run with a Daytona allowance and $1 of other pauses at other, and Daytona's allowance is untouched", async () => {
  const { store, tools, booking } = await runUnder({ timeUsd: 0, otherUsd: 1, allowances: [{ provider: "daytona", usd: 2 }] }, 3);
  let refusal;
  for (let k = 0; k < 40 && !refusal; k++) await ask(booking, 0.0625).catch((error) => (refusal = error));
  assert.ok(refusal, "refused within 40 requests");
  assert.match(refusal.message, /the \$1\.00 other budget/, refusal.message);
  assert.doesNotMatch(refusal.message, /Daytona|time budget/, refusal.message);
  // Each request said who charged for it, so a later process routes it so.
  const requests = (await store.read("main")).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data);
  assert.ok(requests.length > 0 && requests.every((data) => data.charged_by === "anthropic"), JSON.stringify(requests[0]));
  // Daytona's whole allowance is there for its computer: a $2 stretch fits it, a $2.01 one does not.
  const held = await tools.admit(compute("c1", 2, { hold: true }));
  near(held.heldUsd, 2, "Daytona's $2 held");
  const over = await refusalOf(tools.admit(compute("c2", 0.01, { hold: true })));
  assert.match(over.message, /Daytona's \$2\.00 allowance and the \$0\.00 time budget/, over.message);
});

test("a model step charged by a provider with an allowance draws the allowance first, then spills to other", async () => {
  const { tools, booking } = await runUnder({ timeUsd: 0, otherUsd: 1, allowances: [{ provider: "anthropic", usd: 0.25 }] }, 1.25);
  // $0.50 of answers: the allowance's $0.25 and $0.25 of other.
  for (let k = 0; k < 8; k++) await ask(booking, 0.0625);
  // Other has $0.75 left: a $0.75 search fits, a $0.76 one does not.
  const refused = await refusalOf(tools.admit(search("s1", 0.76)));
  assert.match(refused.message, /the \$1\.00 other budget has \$0\.75 left/, refused.message);
  near((await tools.admit(search("s2", 0.75))).heldUsd, 0.75, "the rest of other");
});

test("a computer's time draws its provider's allowance, then time, never other", async () => {
  const { tools } = await runUnder({ timeUsd: 1, otherUsd: 1, allowances: [{ provider: "daytona", usd: 0.3 }] }, 2.3);
  await tools.admit(compute("c1", 1.2));
  await tools.settle("c1", 1.2);
  // Daytona's $0.30 and $0.90 of time spent: $0.10 of time left for the next stretch, and other's $1 is no computer's.
  const refused = await refusalOf(tools.admit(compute("c2", 0.2)));
  assert.equal(refused.message, "spend_cap_reached: Not sent: Daytona's $0.30 allowance and the $1.00 time budget have $0.10 left between them, and the next step, daytona's computer time, could cost up to $0.20 (its next 300 s). Raise the time budget to at least $1.10 to continue.");
  assert.deepEqual(refused.figures.budgets.map((line) => line.budget), [{ allowance: "daytona" }, "time"]);
  // A partial stretch: held at the $0.10 left, its fit saying so.
  const partial = await tools.admit(compute("c3", 0.2, { hold: true, least: { usd: 0.001, basis: "one second" } }));
  near(partial.heldUsd, 0.1, "held at what time has left");
  near(partial.fitUsd, 0.1, "its fit");
  // Other is untouched.
  near((await tools.admit(search("s1", 1))).heldUsd, 1, "other's whole $1");
});

test("a computer step without the time budget's room is refused even with other's room (route compute to other: caught)", async () => {
  const { tools } = await runUnder({ timeUsd: 0.1, otherUsd: 5 }, 5.1);
  const refused = await refusalOf(tools.admit(compute("c1", 0.2)));
  assert.match(refused.message, /the \$0\.10 time budget/, refused.message);
});

test("with no limits (no hook, or a hook that gives none) the run is judged as it always was", async () => {
  const runs = await Promise.all([runUnder(undefined, 0.5), runUnder("hook-none", 0.5)]);
  const verdicts = [];
  for (const { tools, booking, judged } of runs) {
    const seen = [];
    for (let k = 0; k < 6; k++) seen.push(await ask(booking, 0.0625).then(() => "ok", (error) => error.message));
    seen.push(await tools.admit(compute("c1", 0.2, { hold: true })).then((admitted) => admitted.heldUsd, (error) => error.message));
    seen.push(await tools.admit(search("s1", 0.3)).then((admitted) => admitted.heldUsd, (error) => error.message));
    verdicts.push({ seen, judged: JSON.parse(JSON.stringify(judged)) });
  }
  assert.deepEqual(verdicts[1], verdicts[0]);
  assert.ok(verdicts[0].judged.every((answer) => !answer || !("chargedBy" in answer)), "no route said on a run with none");
});
