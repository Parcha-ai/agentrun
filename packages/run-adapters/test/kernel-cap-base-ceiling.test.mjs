// A model whose ceiling its host raised (CapModel.baseCeiling: serve's gateway models, 32,000 before, up to 64,000 now)
// keeps two readings of the old ceiling. A request that ends with no usage reported (an answer that stated none, a cut,
// a loss, a stop with no count, or one a crash cut off and a later process books) is booked at its input worst case and
// at most the base ceiling's output, never its hold's whole output. And a request the cap still sent with at least that
// output (or all it asked) carries no cut figures: an answer cut there is the model's output limit, as at the old
// ceiling; one the cap sent with less is still the cap's cut. The hold stays the worst case at the output it is sent
// with, so the cap is never passed by an answer that reports its usage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CUT_AT_HOLD, modelPortFor, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { beforeRequestOf, pricingOf } from "../dist/kernel/cap/index.js";

/** The catalog's dearest output: $180 a million ($270 past 272,000 input tokens), as GPT-5.5 Pro's entries price it. */
const PRICE = Object.freeze({ input: 30, output: 180, cacheRead: 0, cacheWrite: 0, tiers: [{ inputTokensAbove: 272_000, input: 60, output: 270, cacheRead: 0, cacheWrite: 0 }] });
const RAISED = Object.freeze({ id: "gpt-5.5-pro", api: "openai-responses", price: PRICE, outputCeiling: 64_000, baseCeiling: 32_000 });
const PLAIN = Object.freeze({ ...RAISED, baseCeiling: undefined });
const worst = (input, output) => pricingOf(PRICE)(input, output);
const rule = (capUsd, model = RAISED) => beforeRequestOf({ capUsd: () => capUsd, modelOf: () => model });
const judge = (capUsd, request, model) => rule(capUsd, model)({ model: RAISED.id, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], spentUsd: 0, ...request });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} against ${b}`);

test("a raised model's request is held at its whole output, and booked with no usage at its input and 32,000 output tokens, at each price tier", async () => {
  for (const input of [1_000, 300_000]) {
    const verdict = await judge(1_000, { inputTokensMax: input, outputTokensAsked: 64_000 });
    assert.equal(verdict.outputTokensMax, 64_000);
    close(verdict.holdUsd, worst(input, 64_000));
    close(verdict.noUsageUsd, worst(input, 32_000));
  }
  // $180 a million: 64,000 out is $11.52 and 32,000 out $5.76; past 272,000 input, $270: $17.28 and $8.64.
  close(worst(0, 64_000) - worst(0, 32_000), 5.76);
  close(worst(300_000, 64_000) - worst(300_000, 32_000), 8.64);
});

test("a model with no base ceiling, or a request sent with 32,000 or fewer, has no no-usage figure of its own: its hold", async () => {
  assert.equal((await judge(1_000, { inputTokensMax: 1_000, outputTokensAsked: 64_000 }, PLAIN)).noUsageUsd, undefined);
  const small = await judge(1_000, { inputTokensMax: 1_000, outputTokensAsked: 16_000 });
  assert.equal(small.outputTokensMax, 16_000);
  assert.equal(small.noUsageUsd, undefined, "its hold is already at most 32,000 output tokens");
});

test("a request booked with no usage reported, in this process and by a later one's cut, is booked at its input and 32,000 output tokens, and told as a no-usage booking", async () => {
  const key = "chat:c1";
  const store = memorySessionStore();
  const events = [];
  const open = async () => modelPortFor(await store.open(key), { key, beforeRequest: rule(1_000), onEvent: (event) => events.push(event) });
  const booking = await open();
  const input = 1_000;
  // An answer that stated no usage: booked by the rule (booking.ts) at the no-usage figure, never the 64,000-token hold.
  const ticket = await booking.models.beforeRequest({ model: RAISED.id, inputTokensMax: input, outputTokensAsked: 64_000 });
  assert.equal(ticket.outputTokensMax, 64_000);
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket, { end: "lost", label: "cut" });
  close(booking.spentUsd(), worst(input, 32_000));
  const records = (await store.read(key)).filter((r) => r.kind.startsWith("runner."));
  close(records.find((r) => r.kind === RUNNER_RECORDS.request).data.noUsageUsd, worst(input, 32_000));
  close(records.find((r) => r.kind === RUNNER_RECORDS.turn).data.bookedUsd, worst(input, 32_000));
  const told = events.find((event) => event.type === "request_end");
  assert.deepEqual({ ...told.noUsage, bookedUsd: undefined, heldUsd: undefined }, { model: RAISED.id, rule: "lost:cut", bookedUsd: undefined, heldUsd: undefined });
  close(told.noUsage.bookedUsd, worst(input, 32_000));
  close(told.noUsage.heldUsd, worst(input, 64_000));
  // A request a crash cut off (its runner.request and no runner.turn), booked cut by the next process.
  await booking.models.beforeRequest({ model: RAISED.id, inputTokensMax: 300_000, outputTokensAsked: 64_000 });
  const next = await open();
  await next.bookCut();
  const cut = (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn).at(-1).data;
  assert.equal(cut.rule, CUT_AT_HOLD);
  close(cut.bookedUsd, worst(300_000, 32_000));
  const cutTold = events.filter((event) => event.type === "request_end").at(-1);
  assert.equal(cutTold.noUsage?.rule, CUT_AT_HOLD);
  close(cutTold.noUsage.bookedUsd, worst(300_000, 32_000));
  close(next.spentUsd(), worst(input, 32_000) + worst(300_000, 32_000));
});

test("a request that reports its usage is booked at it, whatever its no-usage figure; no no-usage booking is told", async () => {
  const events = [];
  const booking = await modelPortFor(await memorySessionStore().open("k"), { key: "k", beforeRequest: rule(1_000), onEvent: (event) => events.push(event) });
  const ticket = await booking.models.beforeRequest({ model: RAISED.id, inputTokensMax: 1_000, outputTokensAsked: 64_000 });
  await booking.models.afterRequest({ input: 1_000, output: 50_000, cacheRead: 0, usd: worst(1_000, 50_000) }, ticket, { end: "answered", usd: worst(1_000, 50_000) });
  close(booking.spentUsd(), worst(1_000, 50_000));
  assert.equal(events.find((event) => event.type === "request_end").noUsage, undefined);
});

test("the cap's cut: a raised model's request the cap sent with 32,000 or more output is not the cap's cut; one sent with less is; a model with no base ceiling keeps every clamp a cut", async () => {
  const input = 1_000;
  // $9 of room buys about 49,800 output tokens at $180 a million: under the 64,000 asked, over the old 32,000.
  const roomy = await judge(9, { inputTokensMax: input, outputTokensAsked: 64_000 });
  assert.ok(roomy.outputTokensMax > 32_000 && roomy.outputTokensMax < 64_000, `sent with ${roomy.outputTokensMax}`);
  assert.equal(roomy.capCut, undefined, "sent with more than the old ceiling: a cut there is the model's output limit");
  close(roomy.holdUsd, worst(input, roomy.outputTokensMax));
  // $3 buys about 16,500: under the old ceiling, the cap's cut, as before the raise.
  const tight = await judge(3, { inputTokensMax: input, outputTokensAsked: 64_000 });
  assert.ok(tight.outputTokensMax < 32_000, `sent with ${tight.outputTokensMax}`);
  assert.equal(tight.capCut?.capUsd, 3);
  // A request that asked fewer than the old ceiling and was sent with less is still the cap's cut.
  const asksLess = await judge(3, { inputTokensMax: input, outputTokensAsked: 20_000 });
  assert.ok(asksLess.outputTokensMax < 20_000);
  assert.equal(asksLess.capCut?.capUsd, 3);
  // No base ceiling: the clamp below what it asked is the cap's cut, as ever.
  assert.equal((await judge(9, { inputTokensMax: input, outputTokensAsked: 64_000 }, PLAIN)).capCut?.capUsd, 9);
});
