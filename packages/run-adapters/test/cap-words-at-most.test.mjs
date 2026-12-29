// A spend that counts a request booked at the most it can have cost is said as "at most" that figure, rounded up; any
// other spend is said as it was.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { countsAtMost } from '@parcha/agentrun-kernel';
import { beforeRequestOf, overCapOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { aloneRefusal, leastMoney, overCapEnd, overCapFigures, overCapWords, paidRefusal, roomRefusal, spentMoney } from '../dist/kernel/cap/words.js';

const SPENT = 0.424;
const PLAIN = [
  'spend_cap_reached (out of budget): Not sent: this run has spent $0.42 and holds $0.02 for steps still running, of its $0.50 cap, and the next step needs at least $0.12. Raise the cap to at least $0.57 to continue.',
  'spend_cap_reached: Not sent: this run has spent $0.42 of its $0.50 cap, and the next step, search, could cost up to $0.119 (quote). Raise the cap to at least $0.55 to continue.',
  'spend_cap_reached (out of budget): Not sent: this run has spent $0.42 of its $0.50 cap and is holding $0.02 for steps still running; the next step needs at least $0.12, more than the cap leaves even once the steps still running settle. Raise the cap to at least $0.57 to continue.',
  "Spent $0.52, $0.02 over the run's cap of $0.50",
  'spend_cap_reached: The run cost $0.52, $0.02 over its cap of $0.50.',
];
const says = (text) => text.includes(`at most ${leastMoney(SPENT)}`);

test('each refusal that says the spend says "at most" for it, rounded up, only where it is so', () => {
  for (const atMost of [undefined, true]) {
    const room = roomRefusal(0.5, SPENT, 0, 0.119, atMost);
    const paid = paidRefusal(0.5, SPENT, 0, 'search', 0.119, 'quote', atMost);
    assert.equal(room.figures.spentAtMost, atMost);
    assert.equal(paid.figures.spentAtMost, atMost);
    for (const text of [room.text, paid.text, aloneRefusal(0.5, room.figures)]) {
      assert.equal(says(text), atMost === true, text);
      assert.equal(text.includes(`spent ${spentMoney(SPENT)} `), atMost !== true, text);
    }
  }
});

test('the excess bound uses the unrounded cap even when the displayed cap rounds up', () => {
  assert.equal(overCapEnd(1.0184, 1.0051, true), 'spend_cap_reached: The run cost at most $1.02, at most $0.02 over its cap of $1.01.');
});

test('the words of a spend over the cap say "at most" for both figures, both rounded up, only where it is so', () => {
  assert.deepEqual(overCapFigures(0.524, 0.5), { spent: '$0.52', over: '$0.02', cap: '$0.50' });
  assert.deepEqual(overCapFigures(0.524, 0.5, true), { spent: 'at most $0.53', over: 'at most $0.03', cap: '$0.50' });
  assert.ok(overCapWords(0.524, 0.5, true).includes('at most $0.53'));
});

test("the booking says when its spend counts a request booked at the most it can have cost: one an earlier process left open", async () => {
  const store = memorySessionStore();
  const seen = [];
  const open = async () => modelPortFor(await store.open('chat:c'), { key: 'chat:c', beforeRequest: (request) => { seen.push(request.spentAtMost); return { holdUsd: 0.424 }; } });
  const first = await open();
  await first.models.beforeRequest({ model: 'm', inputTokensMax: 10 });
  const second = await open();
  await second.bookCut();
  await second.models.beforeRequest({ model: 'm', inputTokensMax: 10 });
  const third = await open();
  await third.models.beforeRequest({ model: 'm', inputTokensMax: 10 });
  assert.deepEqual(seen, [undefined, true, true]);
});

test('the words a run ends with over its cap read the same from the records', () => {
  const records = [{ kind: 'runner.request', data: { turn: 1, heldUsd: 0.524 } }, { kind: 'runner.turn', data: { turn: 1, usd: null, bookedUsd: 0.524, rule: 'cut', atMost: true } }];
  assert.ok(overCapOf(records, 0, 0.5).includes('at most $0.53'));
});

/** What each sentence says with no request booked at its hold in the spend. */
function sentences(atMost) {
  const room = roomRefusal(0.5, SPENT, 0.02, 0.119, atMost);
  return [room.text, paidRefusal(0.5, SPENT, 0, 'search', 0.119, 'quote', atMost).text, aloneRefusal(0.5, room.figures), overCapWords(0.524, 0.5, atMost), overCapEnd(0.524, 0.5, atMost)];
}

test('with no request booked at its hold, every sentence reads as it always has', () => {
  assert.deepEqual(sentences(undefined), PLAIN);
  assert.deepEqual(sentences(false), PLAIN);
});

test('the flag words a sentence and nothing else: the same verdict, hold, figures and cap to raise to, with it and without', async () => {
  const rule = beforeRequestOf({ capUsd: () => 0.5, modelOf: () => ({ price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }) });
  const ask = (spentUsd, spentAtMost) => rule({ key: 's', label: 's', model: 'm', turn: 2, maxTurns: null, spentUsd, inFlight: [], inputTokensMax: 100_000, ...(spentAtMost ? { spentAtMost } : {}) });
  for (const spent of [0.1, SPENT]) {
    const [plain, marked] = [await ask(spent), await ask(spent, true)];
    const bare = (verdict) => {
      const { refuse: _words, stoppedUsd: _price, ...rest } = verdict;
      if (rest.figures) delete (rest.figures = { ...rest.figures }).spentAtMost;
      return rest;
    };
    assert.deepEqual(bare(marked), bare(plain), `at ${spent}`);
    assert.equal('refuse' in plain, spent === SPENT, 'one admitted, one refused');
  }
});

test('a record from before a request was marked as booked at its hold says nothing of the kind', () => {
  const cut = { kind: 'runner.turn', data: { turn: 1, usd: null, cut: true } };
  const answered = { kind: 'runner.turn', data: { turn: 1, usd: 0.1 } };
  for (const records of [[cut], [answered], []]) assert.equal(countsAtMost(records), false);
});
