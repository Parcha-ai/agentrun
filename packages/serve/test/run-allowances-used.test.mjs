// What a run's allowances have paid (`cost.allowances_used`): counted as the run's cap counts it, so what the figure
// leaves of an allowance is what the kernel's own room says is left of it (allowanceRoomOf over runBooking), whatever
// charged it, in whichever of the run's sessions; null, never 0, while it is not known. Then on the run read, over the
// store the suite runs on. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cap } from "./adapter-pi-cap-support.mjs";
import { launchOf } from "../dist/handed-values.js";
import { servedProviderOfHost } from "../dist/model-charger.js";
import { allowancesUsedOf } from "../dist/runner/metrics.js";
import { rateOfLimits } from "../dist/run-limits.js";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { agent, follow, serve } from "./support.mjs";

const limitsOf = (allowances, rates) => ({ timeUsd: 0, otherUsd: 1, allowances: Object.entries(allowances).map(([provider, usd]) => ({ provider, usd })), ...(rates ? { rates } : {}) });
/** A session's booked requests, `by` charging each `usd`; `open`: out still, held at `usd`. */
const booked = (conversationId, charges) => charges.flatMap(({ by, usd, open, ...more }, i) => [
  { kind: "runner.request", conversationId, data: { turn: i + 1, model: "m", heldUsd: open ? usd : 9, ...(by ? { charged_by: by } : {}), ...more.request } },
  ...(open ? [] : [{ kind: "runner.turn", conversationId, data: { turn: i + 1, usd, bookedUsd: usd, ...more.turn } }]),
]);
const used = (limits, entries, env = {}) => Object.fromEntries(allowancesUsedOf(limits, entries, rateOfLimits(limits), env).map(({ provider, usd }) => [provider, usd]));

test("each allowance has paid what its provider charged in every session, at most itself; what names no provider, or one with no allowance, drew none", () => {
  const entries = [
    ...booked(1, [{ by: "openai", usd: 0.4 }, { by: "daytona", usd: 0.25 }, { usd: 0.3 }, { by: "exa", usd: 0.2 }]),
    ...booked(2, [{ by: "openai", usd: 0.2 }, { by: "daytona", usd: 3 }]),
  ];
  assert.deepEqual(used(limitsOf({ openai: 5, daytona: 1, anthropic: 2 }), entries), { openai: 0.6, daytona: 1, anthropic: 0 });
  assert.deepEqual(used(limitsOf({}), entries), {});
  assert.deepEqual(used(limitsOf({ openai: 1 }), []), { openai: 0 }, "nothing sent yet");
});

test("at the run's rates it is the host's dollars, each charge at its provider's", () => {
  const entries = booked(1, [{ by: "openai", usd: 0.4 }, { by: "daytona", usd: 0.25 }]);
  assert.deepEqual(used(limitsOf({ openai: 5, daytona: 1 }, { openai: 2, daytona: 8 }), entries), { openai: 0.8, daytona: 1 });
});

test("a request still out, or cut, counts at its hold; time held for a computer once it is booked; a model request at the deployment that served it", () => {
  const entries = [
    ...booked(1, [{ by: "openai", usd: 0.1, turn: { servedHost: "x.openai.azure.com" } }, { by: "openai", usd: 0.7, open: true }]),
    ...booked(2, [{ by: "daytona", usd: 0.5, open: true, request: { hold: true } }]),
  ];
  const azure = servedProviderOfHost("x.openai.azure.com");
  assert.equal(azure, "azure");
  assert.deepEqual(used(limitsOf({ openai: 5, azure: 5, daytona: 5 }), entries), { openai: 0.7, azure: 0.1, daytona: 0 });
});

test("null, never 0, for what can't be told: a charge with no figure is its provider's alone, or everyone's where it names none; a provider the server may pay itself", () => {
  const limits = limitsOf({ openai: 5, daytona: 1 });
  const no = (by) => ({ kind: "runner.request", conversationId: 3, data: { turn: 1, model: "m", ...(by ? { charged_by: by } : {}) } });
  const known = booked(1, [{ by: "openai", usd: 0.4 }, { by: "daytona", usd: 0.25 }]);
  assert.deepEqual(used(limits, [...known, no("openai")]), { openai: null, daytona: 0.25 });
  assert.deepEqual(used(limits, [no("openai"), ...known]), { openai: null, daytona: 0.25 }, "in either order");
  assert.deepEqual(used(limits, [...known, no()]), { openai: null, daytona: null });
  assert.deepEqual(used(limits, known, { AGENTRUN_ABSORBED_PROVIDERS: "openai" }), { openai: null, daytona: 0.25 });
});

test("the run's cap has left of each allowance what the figure says it has: its own room, over the same records", async () => {
  for (const rates of [undefined, { openai: 2, daytona: 8, exa: 1 }]) {
    const limits = limitsOf({ openai: 5, daytona: 4, exa: 0.1 }, rates);
    const sessions = { a: [{ by: "openai", usd: 0.4 }, { by: "exa", usd: 0.3 }, { usd: 0.02 }], b: [{ by: "openai", usd: 0.21 }, { by: "daytona", usd: 0.33 }] };
    const store = memorySessionStore();
    const entries = [];
    for (const [i, [key, charges]] of Object.entries(sessions).entries()) {
      const records = booked(i + 1, charges);
      entries.push(...records);
      await (await store.open(key)).append(records.map(({ kind, data }) => ({ kind, data })));
    }
    const figure = used(limits, entries);
    const rateOf = rateOfLimits(limits);
    for (const { provider, usd } of limits.allowances) {
      // No pool: a request far over the room is refused, and the refusal says what the allowance has left.
      const capUsd = limits.allowances.reduce((sum, one) => sum + one.usd, 0);
      const run = cap.runCap({ sessions: store, capUsd: () => capUsd, allowances: () => limits.allowances, servedBy: servedProviderOfHost, ...(rateOf ? { rateOf } : {}), modelOf: () => ({ id: "m", api: "anthropic-messages", price: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 64_000, chargedBy: provider }) });
      const answer = await run.before({ key: "main", label: "main", model: "m", turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 64_000 });
      const left = answer?.figures?.allowance?.leftUsd ?? answer?.figures?.allowance?.allowanceLeftUsd;
      assert.equal(typeof left, "number", JSON.stringify(answer));
      assert.ok(Math.abs(left - (usd - figure[provider])) < 1e-9, `${provider}: the cap has ${left} left, the figure says ${usd - figure[provider]}`);
    }
  }
});

test("a run's read says it beside its limits, over its whole journal, and none on a run without limits; the capability names it", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  assert.equal((await api("GET", "/capabilities")).body.budgets.allowances_used, true);
  assert.equal((await api("POST", "/agents", agent("allowed"))).status, 201);
  const limits = { time_usd: 0, other_usd: 1, allowances: [{ provider: "openai", usd: 0.5 }, { provider: "daytona", usd: 2 }] };
  const run = async (more) => {
    const created = await api("POST", "/agents/allowed/runs", { input: { content: "Answer soon." }, ...more });
    assert.equal(created.status, 202, JSON.stringify(created.body));
    await follow(api, created.body.run_id, ["completed"]);
    return (await api("GET", `/runs/${created.body.run_id}`)).body;
  };
  const read = await run({ limits });
  assert.ok((await launchOf(store, read.run_id ?? read.id)).limits);
  assert.deepEqual([read.cost.limits, read.cost.allowances_used], [limits, [{ provider: "openai", usd: 0 }, { provider: "daytona", usd: 0 }]], JSON.stringify(read.cost));
  assert.ok(!("allowances_used" in (await run({})).cost));
});
