// The part of what a window has left that one turn's results may take together (TurnBudget's `share`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESULT_CHARS_PER_TOKEN, RESULT_LEAST_KEPT_CHARS, resultsEnd, SUMMARISED_TURN_MAX_WINDOW, summarisedTurnShare, TurnBudget, windowBudget } from '@parcha/agentrun-kernel/process';

const claims = (turn, window, calls) => Array.from({ length: calls }, (_, i) => turn.claim(`call-${i}`, window));
const sum = (numbers) => numbers.reduce((a, b) => a + b, 0);

test('half of what is left at windows up to 200,000, all of it past that and wherever no share is given', () => {
  assert.equal(SUMMARISED_TURN_MAX_WINDOW, 200_000);
  assert.deepEqual([32_000, 128_000, 200_000, 200_001, 1_000_000].map(summarisedTurnShare), [0.5, 0.5, 0.5, 1, 1]);
  const claimed = (budget) => {
    budget.turn.open({ inputTokens: 60_000, outputTokens: 0, calls: 8 });
    return sum(claims(budget.turn, 128_000, 8));
  };
  const room = (resultsEnd(128_000) - 60_000) * RESULT_CHARS_PER_TOKEN;
  assert.equal(claimed(windowBudget(128_000).resultBudget), room - (room % 8), 'no share given: all of what is left');
  assert.equal(claimed(windowBudget(128_000, [], 0.5).resultBudget), room / 2 - ((room / 2) % 8), 'a half');
});

test("a turn's parallel calls together never pass the half, whatever they were handed, nor do calls past the count", () => {
  const turn = new TurnBudget([], 0.5);
  turn.open({ inputTokens: 60_000, outputTokens: 500, calls: 3 });
  const half = ((resultsEnd(128_000) - 60_500) * RESULT_CHARS_PER_TOKEN) / 2;
  let handed = 0;
  for (const [i, length] of [1_000, 90_000, 90_000, 90_000, 90_000].entries()) {
    const chars = Math.min(length, turn.claim(`call-${i}`, 128_000));
    turn.settle(`call-${i}`, chars);
    handed += chars;
  }
  assert.ok(handed <= half, `${handed} of ${half}`);
  assert.ok(handed > half * 0.95, 'what a short result left goes to the others');
});

test('a turn taken back after a restart claims the same figures', () => {
  const records = [];
  const before = new TurnBudget([], 0.5);
  before.journal((record) => void records.push(record));
  before.open({ inputTokens: 40_000, outputTokens: 100, calls: 3 });
  before.settle('call-0', before.claim('call-0', 128_000));
  const after = new TurnBudget([], 0.5);
  after.restore(records);
  assert.equal(after.claim('call-1', 128_000), before.claim('call-1', 128_000));
  assert.equal(after.claim('call-2', 128_000), before.claim('call-2', 128_000));
});

test('a small window still has room for a result right after a summary', () => {
  for (const window of [16_384, 32_000, 64_000]) {
    const turn = new TurnBudget([], summarisedTurnShare(window));
    turn.open({ inputTokens: Math.floor(window * 0.4), outputTokens: 100, calls: 5 });
    for (const claim of claims(turn, window, 5)) assert.ok(claim > RESULT_LEAST_KEPT_CHARS * 2, `${claim} characters at ${window}`);
  }
});
