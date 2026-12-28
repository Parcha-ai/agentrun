// The part of what a window has left that one turn's results may take together (TurnBudget's `share`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { o200kTokens } from '@parcha/agentrun-kernel/host';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { ChildTurns, RESULT_CHARS_PER_TOKEN, RESULT_LEAST_KEPT_CHARS, resultMaxChars, resultsEnd, SUMMARISED_TURN_MAX_WINDOW, summarisedTurnShare, toolBridge, TurnBudget, windowBudget } from '@parcha/agentrun-kernel/process';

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

test("each sub-agent's budget is its own, comes with its first answer and goes when it ends", () => {
  const turns = new ChildTurns(0.5);
  assert.equal(turns.get('a'), undefined, 'none before its first answer');
  turns.begin('a').open({ inputTokens: 10_000, outputTokens: 0, calls: 1 });
  turns.begin('b').open({ inputTokens: 90_000, outputTokens: 0, calls: 1 });
  const half = (held) => Math.floor(((resultsEnd(128_000) - held) * RESULT_CHARS_PER_TOKEN) / 2);
  assert.equal(turns.get('b').claim('call', 128_000), Math.min(half(90_000), resultMaxChars({ contextWindow: 128_000, baseInputTokens: 90_000 })));
  assert.equal(turns.get('a').claim('call', 128_000), Math.min(half(10_000), resultMaxChars({ contextWindow: 128_000, baseInputTokens: 10_000 })), "the same call id in another's budget holds nothing of it");
  turns.end('a');
  assert.equal(turns.get('a'), undefined);
  assert.equal(turns.size, 1);
  // Sent more work, it starts from its next answer, with nothing of its last turn held.
  turns.begin('a').open({ inputTokens: 50_000, outputTokens: 0, calls: 4 });
  assert.equal(turns.get('a').claim('call', 128_000), Math.floor(half(50_000) / 4));
  turns.clear();
  assert.equal(turns.size, 0);
});

test('a bridge with a budget read at each call: the per-result bound alone while there is none, then the budget', async () => {
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('now'), signal: new AbortController().signal });
  let turn;
  const long = { name: 'long', description: 'Long.', inputSchema: { type: 'object' }, replay: 'safe', execute: async () => 'r'.repeat(100_000) };
  const bridge = toolBridge(drive, [long], { budget: { contextWindow: 128_000 }, turnNow: () => turn });
  assert.equal((await bridge.call('long', {}, 'before')).text.length, resultMaxChars({ contextWindow: 128_000 }), 'as without a turn budget, never nothing');
  turn = new TurnBudget([], 0.5);
  turn.open({ inputTokens: 80_000, outputTokens: 0, calls: 2 });
  const cut = (await bridge.call('long', {}, 'after')).text.length;
  assert.equal(cut, Math.floor(((resultsEnd(128_000) - 80_000) * RESULT_CHARS_PER_TOKEN) / 4));
});

test('a fixed share of the window ignores history for both the call and the turn', () => {
  const turn = new TurnBudget();
  const half = { windowShare: 0.5 };
  for (const inputTokens of [60_740, 82_740]) {
    turn.open({ inputTokens, outputTokens: 10, calls: 5 });
    assert.deepEqual(claims(turn, 100_000, 5), inputTokens === 60_740
      ? [13_719, 13_719, 13_720, 13_720, 13_720]
      : [519, 519, 520, 520, 520]);
    turn.open({ inputTokens, outputTokens: 10, calls: 5 });
    for (let i = 0; i < 5; i++) assert.equal(turn.claim(String(i), 100_000, half), 30_000);
    turn.open({ inputTokens, outputTokens: 10, calls: 1 });
    assert.equal(turn.claim('only', 100_000, half), 75_000);
  }
});

test('a fixed share gives back unused room and counts results restored from the journal', () => {
  const half = { windowShare: 0.5 };
  const before = new TurnBudget();
  const records = [];
  before.journal((record) => void records.push(record));
  before.open({ inputTokens: 82_740, outputTokens: 10, calls: 3 });
  assert.equal(before.claim('first', 100_000, half), 50_000);
  before.settle('first', 10_000);
  const after = new TurnBudget();
  after.restore(records);
  for (const turn of [before, after]) {
    assert.equal(turn.claim('second', 100_000, half), 70_000);
    assert.equal(turn.claim('third', 100_000, half), 70_000);
  }
});

test('a dense prefix fits its share and a cut keeps the full share reserved', async () => {
  const turn = new TurnBudget();
  turn.open({ inputTokens: 60_740, calls: 5 });
  const half = { windowShare: 0.5 };
  const max = turn.claim('first', 100_000, half);
  const text = '語'.repeat(20_000).padEnd(75_000, ' ');
  const result = await turn.bound('first', text, max, false);
  assert.equal(result.truncated, true);
  const used = Math.max(result.text.length, 3 * await o200kTokens(result.text));
  assert.ok(used <= 30_000, `the kept text uses ${used} character units`);
  assert.match(result.text, /^語+\n\[kept \d+ of 75000 characters: [^\n]*\]$/);
  assert.equal(result.charge, Math.max(30_000, used));
  turn.settle('first', result.charge);
  assert.equal(turn.claim('next', 100_000, half), 30_000);
});

test('parallel claims without reported input each get the single-result limit', () => {
  const turn = new TurnBudget();
  turn.open({ calls: 2 });
  const limits = ['first', 'second'].map((id) => turn.claim(id, 100_000, { windowShare: 0.5 }));
  assert.deepEqual(limits, [75_000, 75_000]);
});

test('parallel claims without reported input each account for the fixed text', async () => {
  const fixed = ' context'.repeat(23_184);
  const turn = new TurnBudget([fixed]);
  await turn.ready();
  turn.open({ calls: 2 });
  const expected = resultMaxChars({ contextWindow: 100_000, baseInputTokens: await o200kTokens(fixed) });
  assert.ok(expected < 75_000);
  const limits = ['first', 'second'].map((id) => turn.claim(id, 100_000, { windowShare: 0.5 }));
  assert.deepEqual(limits, [expected, expected]);
});
