import test from "node:test";
import assert from "node:assert/strict";
import { UsageCutUnavailable, channel, turnRate, turnRatesOf } from "../dist/turn-rates.js";
import { UsageCutUnavailable as FromSnapshots } from "../dist/store/usage-snapshots.js";

test("a rate card is a non-empty object of finite positive rates keyed by *, a provider or provider/meter", () => {
  assert.deepEqual(turnRatesOf({ "*": 1, openai: 2, "azure/tools": 3 }), { "*": 1, openai: 2, "azure/tools": 3 });
  for (const card of [undefined, null, [], {}, "1", { openai: 0 }, { openai: -1 }, { openai: Infinity }, { openai: "1" },
    { "a/b/tokens": 1 }, { "openai/fuel": 1 }, { "open ai": 1 }, { "*/tools": 1 }]) {
    assert.equal(turnRatesOf(card), undefined, JSON.stringify(card));
  }
});

test("a rate is read by provider/meter, then provider, then *, then the highest rate", () => {
  const rate = turnRate({ "*": 1.5, openai: 2, "azure/tools": 3, anthropic: 0.5 }, "run-1");
  assert.equal(rate("azure", "tools"), 3);
  assert.equal(rate("azure", "tokens"), 1.5);
  assert.equal(rate("openai", "tokens"), 2);
  assert.equal(rate("openai"), 2);
  assert.equal(rate("other", "tools"), 1.5);
  assert.equal(rate("vendor/model", "tokens"), 1.5, "a provider name with a slash never matches a provider key");
  assert.equal(turnRate({ openai: 2, anthropic: 4 }, "run-1")("other"), 4, "no * falls back to the highest rate");
});

test("an unnamed provider takes the default when settling and the highest rate when reserving", () => {
  const card = { "*": 1, openai: 2, "azure/tokens": 3 };
  assert.equal(turnRate(card, "run-1")(undefined, "tokens"), 1);
  assert.equal(turnRate(card, "run-1", true)(undefined, "tokens"), 3);
});

test("a missing or invalid card refuses with UsageCutUnavailable, the same class the snapshot store throws", () => {
  for (const card of [undefined, {}, { openai: 0 }]) {
    assert.throws(() => turnRate(card, "run-9"), (error) => error instanceof UsageCutUnavailable && error.runId === "run-9");
  }
  assert.equal(UsageCutUnavailable, FromSnapshots);
  assert.equal(new UsageCutUnavailable("run-1").name, "UsageCutUnavailable");
});

test("each usage meter maps to its rate channel", () => {
  assert.deepEqual(["tokens", "tools", "compute_time", "browser_time"].map(channel), ["tokens", "tools", "compute", "browser"]);
});
