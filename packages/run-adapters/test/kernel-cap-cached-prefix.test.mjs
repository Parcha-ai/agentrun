// GRE-5278: a run with allowances stops well short of its cap because the rule holds every model request at its worst
// case, its whole input bound uncached, while the run's long conversation is served almost all from the provider's cache.
// The figures: a cap of $5 (an openai allowance of $2.0032, a daytona allowance of $0.9936 and a pool of $2.0032), $2.505
// spent on openai, and a next request of 160,000 input tokens, 150,000 of them a prefix the provider has cached.
//
// The first two tests pin the rule as it is: the request is refused. The third is the policy question (holding
// a cached prefix at the cache-read price loosens "no request can pass the cap" by at most the prefix times the gap
// between the uncached and cache-read rates), so it is a todo that fails today: the rule takes no cached prefix at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { allowanceRoomOf, capRule, CapRefused, roomLeftUsd } from "../dist/kernel/cap/index.js";

/** gpt-6-astra as the gateway prices it: $10 in, $50 out, $1 a cache read, $12.50 a cache write, per million tokens. */
const ASTRA = Object.freeze({ id: "gpt-6-astra", api: "openai-responses", price: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }, outputCeiling: 128_000, reasoning: true });
const ALLOWANCES = [{ provider: "openai", usd: 2.0032 }, { provider: "daytona", usd: 0.9936 }];
const CAP_USD = 5;
const SPENT_USD = 2.505;
const INPUT = 160_000;
const CACHED = 150_000;
const ANSWER = 1_024;

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? ""} ${actual} vs ${expected}`);
const room = () => allowanceRoomOf(ALLOWANCES, CAP_USD, "openai", SPENT_USD, 0, { openai: SPENT_USD }, []);
const request = (extra = {}) => ({ kind: "model", id: "astra-next", model: ASTRA, inputTokens: INPUT, outputAsked: 32_000, outputTokensLeast: ANSWER, ...extra });
const state = () => ({ capUsd: CAP_USD, spentUsd: SPENT_USD, heldUsd: 0, room: room() });

test("GRE-5278: openai spent past its allowance draws the pool, which leaves $1.5014 for the next request", () => {
  const left = room();
  assert.deepEqual({ provider: left.provider, allowanceLeftUsd: left.allowanceLeftUsd }, { provider: "openai", allowanceLeftUsd: 0 });
  near(left.poolLeftUsd, 2.0032 - (SPENT_USD - 2.0032));
  near(roomLeftUsd(left), 1.5014);
});

test("GRE-5278: a 160K request with a 150K cached prefix is refused, held at its whole input uncached", () => {
  // Its least: every input token at the dearer of the input and cache-write rates, and 1,024 answer tokens.
  const worst = (INPUT * 12.5 + ANSWER * 50) / 1e6;
  assert.throws(
    () => capRule.judge(request(), state()),
    (error) => {
      assert.ok(error instanceof CapRefused && !error.forGood, "refused for room, so the run parks for a raise");
      near(error.figures.needsUsd, worst, "needs");
      assert.ok(error.figures.needsUsd > roomLeftUsd(room()));
      assert.match(error.message, /openai's allowance has \$0 left and the run's remaining budget \$1\.50/);
      return true;
    },
  );
  // What the same request costs when the provider serves its prefix from its cache: well inside the room.
  const cachedCost = (CACHED * 1 + (INPUT - CACHED) * 12.5 + ANSWER * 50) / 1e6;
  near(cachedCost, 0.3262);
  assert.ok(cachedCost < roomLeftUsd(room()));
});

test(
  "GRE-5278 (1): held at the cache-read price for its cached prefix, the same request is admitted",
  { todo: "a policy call, not built: the rule takes no cached prefix, and a cache miss could pass the cap by CACHED x (12.5 - 1) / 1e6" },
  () => {
    const admitted = capRule.judge(request({ cachedInputTokens: CACHED }), state());
    assert.ok(admitted.heldUsd <= roomLeftUsd(room()));
  },
);
