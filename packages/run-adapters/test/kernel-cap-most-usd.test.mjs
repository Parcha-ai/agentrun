// The most a model request can cost (`mostUsd`) is worked out as the cap admits it and kept on its records, in its
// provider's dollars: the whole input uncached and all the output it is sent with. It is told beside a cost; no hold,
// booking or spend is read from it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelPortFor, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { beforeRequestOf, pricingOf } from "../dist/kernel/cap/index.js";

const PRICE = Object.freeze({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
const MODEL = Object.freeze({ id: "m", api: "anthropic-messages", price: PRICE, outputCeiling: 64_000 });
const worst = (input, output) => pricingOf(PRICE)(input, output);
const ask = (options, request) => beforeRequestOf({ capUsd: () => 100, modelOf: () => MODEL, ...options })({ model: "m", key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], spentUsd: 0, inputTokensMax: 100_000, outputTokensAsked: 4_000, ...request });
const close = (a, b, said) => assert.ok(typeof a === "number" && Math.abs(a - b) < 1e-9, `${said ?? ""} ${a} against ${b}`);

test("at the worst case it is the hold; at the expected price it is the same request with none of its input cached", async () => {
  const plain = await ask({}, {});
  close(plain.mostUsd, worst(100_000, 4_000));
  close(plain.holdUsd, plain.mostUsd);
  const expected = await ask({ capPricing: "expected" }, { inputTokensCached: 90_000 });
  assert.ok(expected.holdUsd < worst(100_000, 4_000) / 2, `held at its expected price: ${expected.holdUsd}`);
  close(expected.mostUsd, worst(100_000, 4_000));
});

test("a request its cap sends with less output counts that output, its fee inside", async () => {
  const cut = await ask({ capUsd: () => 0.41 }, { feeUsd: 0.01 });
  assert.ok(cut.outputTokensMax < 4_000, `sent with less: ${cut.outputTokensMax}`);
  close(cut.mostUsd, worst(100_000, cut.outputTokensMax) + 0.01);
});

test("on a run with rates it stays in the provider's dollars", async () => {
  const rated = await ask({ rateOf: () => 2, capPricing: "expected" }, { inputTokensCached: 90_000 });
  close(rated.mostUsd, worst(100_000, 4_000));
});

test("a request admitted under no cap, and a paid tool call, have none", async () => {
  assert.equal(await ask({ capUsd: () => undefined }, {}), undefined);
  assert.equal((await ask({}, { feeUsd: 0.05, paid: { name: "a search", basis: "its price" } })).mostUsd, undefined);
});

test("its whole input written to the cache is inside it, for an hour too where the request asks that", async () => {
  const written = (rate, output) => (100_000 * rate + output * PRICE.output) / 1e6;
  for (const capPricing of [undefined, "expected"]) {
    const options = capPricing ? { capPricing } : {};
    const usual = await ask(options, { inputTokensCached: 90_000 });
    assert.ok(usual.mostUsd >= written(PRICE.cacheWrite, 4_000) - 1e-12, `${usual.mostUsd}`);
    const long = await ask(options, { inputTokensCached: 90_000, cacheWriteLong: true });
    close(long.mostUsd, written(2 * PRICE.input, 4_000), "an hour's write bills twice the input rate");
    assert.deepEqual([long.holdUsd, long.outputTokensMax], [usual.holdUsd, usual.outputTokensMax], "held as before");
  }
  const tiered = Object.freeze({ ...PRICE, tiers: [{ inputTokensAbove: 50_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }] });
  close((await ask({ modelOf: () => ({ ...MODEL, price: tiered }) }, { cacheWriteLong: true })).mostUsd, (100_000 * 12 + 4_000 * 22.5) / 1e6, "at the tier its input is in");
});

const session = async () => {
  const store = memorySessionStore();
  const open = async () => modelPortFor(await store.open("k"), { key: "k", beforeRequest: beforeRequestOf({ capUsd: () => 100, modelOf: () => MODEL, capPricing: "expected" }) });
  const records = async (kind) => (await store.read("k")).filter((r) => r.kind === kind).map((r) => r.data);
  return { open, records };
};
const REQUEST = { model: "m", inputTokensMax: 100_000, inputTokensCached: 90_000, outputTokensAsked: 4_000 };

test("an answer broken off keeps it on its start and its end; one with its cost keeps it on its start alone", async () => {
  const { open, records } = await session();
  const { models, spentUsd } = await open();
  const broken = await models.beforeRequest(REQUEST);
  await models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, broken, { end: "lost", label: "error_after", began: true });
  const [start] = await records(RUNNER_RECORDS.request);
  close(start.mostUsd, worst(100_000, 4_000), "the start");
  const [end] = await records(RUNNER_RECORDS.turn);
  close(end.mostUsd, worst(100_000, 4_000), "the end");
  close(spentUsd(), start.heldUsd, "the cap still counts the hold");
  close(end.bookedUsd, start.heldUsd, "and books it");
  const answered = await models.beforeRequest(REQUEST);
  await models.afterRequest({ input: 10, output: 5, cacheRead: 0, usd: 0.02 }, answered, { end: "answered", usd: 0.02 });
  assert.equal("mostUsd" in (await records(RUNNER_RECORDS.turn))[1], false);
});

test("a cap raised between two answers broken off: each keeps what it was admitted with", async () => {
  let capUsd = 0.4;
  const store = memorySessionStore();
  const { models } = await modelPortFor(await store.open("k"), { key: "k", beforeRequest: beforeRequestOf({ capUsd: () => capUsd, modelOf: () => MODEL }) });
  const limits = [];
  for (const cap of [0.4, 100]) {
    capUsd = cap;
    const ticket = await models.beforeRequest({ model: "m", inputTokensMax: 100_000, outputTokensAsked: 4_000 });
    limits.push(ticket.outputTokensMax ?? 4_000);
    await models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket, { end: "lost", label: "error_after", began: true });
  }
  assert.ok(limits[0] < 4_000 && limits[1] === 4_000, `the first is sent with less: ${limits}`);
  const ends = (await store.read("k")).filter((r) => r.kind === RUNNER_RECORDS.turn);
  ends.forEach((end, i) => close(end.data.mostUsd, worst(100_000, limits[i]), `request ${i + 1}`));
});

test("a request a crash cut off keeps it for the process that books it cut", async () => {
  const { open, records } = await session();
  await (await open()).models.beforeRequest(REQUEST);
  close((await records(RUNNER_RECORDS.request))[0].mostUsd, worst(100_000, 4_000), "written before the request left");
  await (await open()).bookCut();
  const [end] = await records(RUNNER_RECORDS.turn);
  assert.equal(end.cut, true);
  close(end.mostUsd, worst(100_000, 4_000), "the cut");
  assert.ok(end.bookedUsd < end.mostUsd, "booked at its hold as before");
});
