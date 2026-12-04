// What a host holds for a paid request (its beforeRequest answers `{holdUsd}`, the worst case its cap kept room for) is
// written on the request's record before it leaves. A request whose cost never comes in then counts at that figure in the
// spend the host is shown: one cut short in this process (its cost booked unknown), and one a crash cut off, read by a
// later process. A request with no such figure (an older session, or a host that holds none) stays unknown, as before.
// The booked cost itself is unchanged: such a request is still booked at an unknown price.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessRunError, modelPortFor, RUNNER_RECORDS, sessionSpendOf } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const key = 'chat:c1';
/** The booking of session `key` in a new process, its host holding `hold` for each request (none when undefined). */
const port = async (store, hold, asked = []) => modelPortFor(await store.open(key), {
  key,
  beforeRequest: (r) => {
    asked.push(r.spentUsd);
    return hold === undefined ? undefined : { holdUsd: hold };
  },
});
// A request's record says when it left (`at`, an ISO time: the in-flight rows read it); the rest is compared whole.
// A request's record says when it left, and an answered turn's when it was booked (`at`); the rest is compared whole.
const unstamped = (r) => { if (r.kind !== RUNNER_RECORDS.request && !(r.kind === RUNNER_RECORDS.turn && r.data?.at !== undefined)) return [r.kind, r.data]; const { at, ...data } = r.data; assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, 'its record says when it left'); return [r.kind, data]; };
const runnerRecords = async (store) => (await store.read(key)).filter((r) => r.kind.startsWith('runner.')).map(unstamped);

test('the figure a host holds for a request is written on its record before it leaves; a request answered at a known cost counts at that cost', async () => {
  const store = memorySessionStore();
  const booking = await port(store, 0.25);
  await booking.models.beforeRequest({ model: 'm' });
  assert.deepEqual(await runnerRecords(store), [[RUNNER_RECORDS.request, { turn: 1, model: 'm', heldUsd: 0.25 }]]);
  await booking.models.afterRequest({ input: 10, output: 2, cacheRead: 0, usd: 0.01 });
  assert.equal(booking.spentUsd(), 0.01, 'its own cost, not the held figure');
});

test('a request cut short in this process (its cost booked unknown) counts at the figure held for it, and the next host check sees that spend', async () => {
  const store = memorySessionStore();
  const asked = [];
  const booking = await port(store, 0.25, asked);
  await booking.models.beforeRequest({ model: 'm' });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null });
  assert.equal(booking.spentUsd(), 0.25);
  await booking.models.beforeRequest({ model: 'm' });
  assert.deepEqual(asked, [0, 0.25]);
  await booking.models.afterRequest({ input: 1, output: 1, cacheRead: 0, usd: 0.01 });
  assert.equal(booking.spentUsd(), 0.26);
  // The answered one keeps the tokens its answer reported; the cut one reported none, so it keeps none.
  assert.deepEqual((await runnerRecords(store)).filter(([kind]) => kind === RUNNER_RECORDS.turn), [[RUNNER_RECORDS.turn, { turn: 1, usd: null }], [RUNNER_RECORDS.turn, { turn: 2, usd: 0.01, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }]], 'the cut one booked at an unknown price, as before');
  // A later process reads the same: the turn's unknown cost at the figure its request held.
  assert.equal((await port(store, 0.25)).spentUsd(), 0.26);
});

test("a request its client stopped part way counts at the host's figure for what streamed (stoppedUsd), never more than its hold, in this process and the next; one cut otherwise at its hold", async () => {
  const store = memorySessionStore();
  const asked = [];
  // The host holds $0.9 and counts a stop at $0.00001 a streamed token.
  const booking = await modelPortFor(await store.open(key), { key, beforeRequest: (r) => (asked.push(r.spentUsd), { holdUsd: 0.9, stoppedUsd: (tokens) => tokens / 1e5 }) });
  await booking.models.beforeRequest({ model: 'm' });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null, stoppedAfterBytes: 300 });
  assert.equal(booking.spentUsd(), 0.003, 'stopped after 300 bytes: $0.003, not the $0.9 held');
  await booking.models.beforeRequest({ model: 'm' });
  assert.deepEqual(asked, [0, 0.003], 'the next check sees it');
  // Past its hold, it counts at its hold; with no report of what streamed (cut otherwise), at its hold.
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null, stoppedAfterBytes: 10_000_000 });
  await booking.models.beforeRequest({ model: 'm' });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null });
  assert.equal(Math.round(booking.spentUsd() * 1e9) / 1e9, 1.803);
  const turns = (await runnerRecords(store)).filter(([kind]) => kind === RUNNER_RECORDS.turn).map(([, data]) => data);
  assert.deepEqual(turns, [{ turn: 1, usd: null, heldUsd: 0.003, stopped: true }, { turn: 2, usd: null, heldUsd: 0.9, stopped: true }, { turn: 3, usd: null }], 'a stopped turn keeps what it counts at');
  // A later process reads the same.
  assert.equal(Math.round((await port(store, 0.9)).spentUsd() * 1e9) / 1e9, 1.803);
});

test("a stopped request whose reasoning was hidden counts all it was sent and the part of its reasoning budget its streamed reasoning did not cover (the reader's case: a gpt-5-class request, a 20 KB context, a stop after a summary: about $0.106 spent); text after the reasoning adds to it; after a budget's worth of reasoning streamed, nothing on top; never more than its hold", async () => {
  const store = memorySessionStore();
  // The host's figure for a stop, as serve's cap counts it on a gpt-5-class model: 20,000 input tokens at $1.25 a million,
  // and what streamed plus 1,024 tokens at $10 a million, within the 34,500 tokens the request was held at.
  const stoppedUsd = (tokens) => 20_000 * 1.25 / 1e6 + Math.min(34_500, tokens + 1_024) * 10 / 1e6;
  const hold = stoppedUsd(34_500);
  const booking = await modelPortFor(await store.open(key), { key, beforeRequest: () => ({ holdUsd: hold, stoppedUsd }) });
  await booking.models.beforeRequest({ model: 'gpt-5' });
  // 300 bytes of reasoning summary reached the client; the policy said medium effort's 8,192 reasoning tokens are hidden.
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null, stoppedAfterBytes: 300, stoppedReasoningBytes: 300, stoppedHiddenTokens: 8_192 });
  const spent = booking.spentUsd();
  // 300 bytes streamed, and max(0, 8,192 - 300) of the budget that did not: 8,192 tokens in all.
  assert.equal(Math.round(spent * 1e9) / 1e9, Math.round(stoppedUsd(300 + Math.max(0, 8_192 - 300)) * 1e9) / 1e9, 'what streamed and the unstreamed part of the hidden budget');
  assert.ok(spent >= 0.106, `at least what the reader's stop cost: $${spent}`);
  assert.ok(spent <= hold, `never past its hold, $${hold}`);
  // A hidden budget past the hold counts at the hold.
  await booking.models.beforeRequest({ model: 'gpt-5' });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null, stoppedAfterBytes: 300, stoppedReasoningBytes: 300, stoppedHiddenTokens: 1_000_000 });
  const second = booking.spentUsd() - spent;
  assert.equal(Math.round(second * 1e9) / 1e9, Math.round(hold * 1e9) / 1e9, 'at its hold');
  // 9,000 bytes of reasoning streamed against an 8,192-token budget (reasoning the client saw): nothing on top.
  await booking.models.beforeRequest({ model: 'gpt-5' });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null, stoppedAfterBytes: 9_000, stoppedReasoningBytes: 9_000, stoppedHiddenTokens: 8_192 });
  const third = booking.spentUsd() - spent - second;
  assert.equal(Math.round(third * 1e9) / 1e9, Math.round(stoppedUsd(9_000) * 1e9) / 1e9, 'what streamed, nothing on top');
  // A 300-byte summary, then 8,000 bytes of answer text: the text counts, and so does the budget the summary left unseen.
  await booking.models.beforeRequest({ model: 'gpt-5' });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null, stoppedAfterBytes: 8_300, stoppedReasoningBytes: 300, stoppedHiddenTokens: 8_192 });
  assert.equal(Math.round((booking.spentUsd() - spent - second - third) * 1e9) / 1e9, Math.round(stoppedUsd(8_300 + 8_192 - 300) * 1e9) / 1e9, 'the text and the unseen reasoning');
});

test('a request a crash cut off counts at the figure held for it in the next process, booked once as cut, counted once however often the session is opened', async () => {
  const store = memorySessionStore();
  const first = await port(store, 0.25);
  await first.models.beforeRequest({ model: 'm' });
  await first.models.afterRequest({ input: 1, output: 1, cacheRead: 0, usd: 0.01 });
  await first.models.beforeRequest({ model: 'm' }); // left, and the process died before its answer
  const asked = [];
  const second = await port(store, 0.25, asked);
  assert.equal(second.spentUsd(), 0.26, 'the answered one at its cost, the cut one at its held figure');
  await second.bookCut();
  await second.bookCut();
  assert.equal(second.spentUsd(), 0.26, 'booking the cut changes nothing');
  await second.models.beforeRequest({ model: 'm' });
  assert.deepEqual(asked, [0.26]);
  await second.models.afterRequest({ input: 1, output: 1, cacheRead: 0, usd: 0.02 });
  const third = await port(store, 0.25);
  await third.bookCut();
  assert.equal(Math.round(third.spentUsd() * 1e6) / 1e6, 0.28, "the first at its cost, the cut one at its figure, the second process's at its cost");
  const cuts = (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn && r.data.cut === true).map((r) => r.data);
  assert.deepEqual(cuts, [{ usd: null, cut: true, turn: 2, bookedUsd: 0.25, rule: 'cut', atMost: true }], 'booked once, at its hold, marked the most it can have cost');
  // Its cost as a person is shown it: known, the cut at its hold, said to be an upper bound; never blanked.
  assert.deepEqual(sessionSpendOf(await store.read(key)).cost, { usd: 0.28, soFarUsd: 0.28, unpriced: 0, atMost: 1 });
});

test('a cut request with no hold to bound it ($0, a run with no cap) stays a cost no one knows', async () => {
  const store = memorySessionStore();
  const first = await port(store, 0);
  await first.models.beforeRequest({ model: 'm' }); // left, and the process died before its answer
  const second = await port(store, 0);
  await second.bookCut();
  const cuts = (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn && r.data.cut === true).map((r) => r.data);
  assert.deepEqual(cuts, [{ usd: null, cut: true, turn: 1 }], 'booked at an unknown price');
  assert.deepEqual(sessionSpendOf(await store.read(key)).cost, { usd: null, soFarUsd: 0, unpriced: 1 });
});

test('a paid tool call a crash cut off, held at its fee, stays a cost no one knows: its fee bounds nothing its provider charged, so it is never booked at its hold as the most it can have cost', async () => {
  const store = memorySessionStore();
  const paid = { model: 'paid:search', inputTokensMax: 0, feeUsd: 0.05, paid: { name: 'search', basis: 'per call', call: 'call-1', tool: 'search' } };
  const first = await port(store, 0.05);
  await first.models.beforeRequest(paid); // left, and the process died before its charge was settled
  const told = [];
  const second = await modelPortFor(await store.open(key), { key, beforeRequest: () => ({ holdUsd: 0.05 }), onEvent: (event) => void told.push(event) });
  await second.bookCut();
  const cuts = (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn && r.data.cut === true).map((r) => r.data);
  assert.deepEqual(cuts, [{ usd: null, cut: true, turn: 1 }], 'booked at an unknown price, never at its hold');
  assert.deepEqual(sessionSpendOf(await store.read(key)).cost, { usd: null, soFarUsd: 0, unpriced: 1 });
  assert.equal(told.find((event) => event.type === 'request_end')?.usage.atMostUsd, undefined, 'its end names no bound');
});

test('a cut request booked at its hold beside a request of no known cost: the cost is unknown, and the hold, a ceiling, joins no known sum; it counts with the unpriced', async () => {
  const store = memorySessionStore();
  const first = await port(store, 0.25);
  await first.models.beforeRequest({ model: 'm' });
  await first.models.afterRequest({ input: 1, output: 1, cacheRead: 0, usd: 0.01 });
  await first.models.beforeRequest({ model: 'm' });
  await first.models.afterRequest({ input: 1, output: 1, cacheRead: 0, usd: null }); // answered, no price of its own
  await first.models.beforeRequest({ model: 'm' }); // left, and the process died before its answer
  const second = await port(store, 0.25);
  await second.bookCut();
  assert.deepEqual(sessionSpendOf(await store.read(key)).cost, { usd: null, soFarUsd: 0.01, unpriced: 2 }, 'the exact $0.01 known; the unpriced answer and the cut one have no known cost');
});

/** The booking of session `key` in a new process whose host admits each request as billed to a person's plan (a ChatGPT
 *  plan's model: held at $0 under a cap, `plan`), or, with `hold` undefined, under no cap. */
const planPort = async (store, hold) => modelPortFor(await store.open(key), { key, beforeRequest: () => ({ ...(hold === undefined ? {} : { holdUsd: hold }), plan: true }) });

for (const [how, hold] of [['under a cap (held at $0)', 0], ['under no cap', undefined]]) {
  test(`a plan request a crash cut off, ${how}, is booked cut at $0 and marked the plan's: the session's cost stays a known $0, never unknown`, async () => {
    const store = memorySessionStore();
    const first = await planPort(store, hold);
    await first.models.beforeRequest({ model: 'm' }); // left, and the process died before its answer
    const second = await planPort(store, hold);
    await second.bookCut();
    assert.deepEqual(sessionSpendOf(await store.read(key)).cost, { usd: 0, soFarUsd: 0, unpriced: 0 }, 'a known $0');
    assert.equal(second.spentUsd(), 0, 'the cap counts it at $0');
    assert.deepEqual((await runnerRecords(store))[0], [RUNNER_RECORDS.request, { turn: 1, model: 'm', ...(hold === undefined ? {} : { heldUsd: hold }), plan: true }], 'its record says it is billed to the plan');
    const cuts = (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn && r.data.cut === true).map((r) => r.data);
    assert.deepEqual(cuts, [{ usd: null, cut: true, turn: 1, bookedUsd: 0, rule: 'cut', billing: 'plan' }], 'booked once, cut, at $0, the plan\'s');
  });

  test(`a plan request cut or stopped in this process with no usage that says so, ${how}, is booked the plan's at $0: a known $0`, async () => {
    for (const ended of [{ end: 'lost', label: 'cut' }, { end: 'lost', label: 'error_after', began: true }, { end: 'stopped', streamedTokens: 10 }]) {
      const store = memorySessionStore();
      const booking = await planPort(store, hold);
      const ticket = await booking.models.beforeRequest({ model: 'm' });
      await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket || undefined, ended);
      const turn = (await store.read(key)).find((r) => r.kind === RUNNER_RECORDS.turn)?.data;
      assert.deepEqual(sessionSpendOf(await store.read(key)).cost, { usd: 0, soFarUsd: 0, unpriced: 0 }, `${JSON.stringify(ended)}: a known $0: ${JSON.stringify(turn)}`);
      assert.equal(booking.spentUsd(), 0, JSON.stringify(ended));
      assert.deepEqual([turn?.billing, turn?.bookedUsd, turn?.free], ['plan', 0, undefined], `${JSON.stringify(ended)}: ${JSON.stringify(turn)}`);
    }
  });
}

test('a session written before held figures (no figure on the request) reads unknown, cut by a crash or cut short; a host that holds none keeps it so', async () => {
  for (const hold of [undefined]) {
    const crashed = memorySessionStore();
    const first = await port(crashed, hold);
    await first.models.beforeRequest({ model: 'm' });
    assert.deepEqual(await runnerRecords(crashed), [[RUNNER_RECORDS.request, { turn: 1, model: 'm' }]], 'no figure on the record');
    assert.equal((await port(crashed, 0.25)).spentUsd(), null, 'cut by a crash: unknown, whatever the host holds now');
    const short = memorySessionStore();
    const booking = await port(short, hold);
    await booking.models.beforeRequest({ model: 'm' });
    await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null });
    assert.equal(booking.spentUsd(), null, 'cut short: unknown');
  }
});

test('a host that refuses still refuses, and a figure that is not a finite amount of 0 or more is held as none', async () => {
  const store = memorySessionStore();
  const refusing = await modelPortFor(await store.open(key), { key, beforeRequest: () => ({ refuse: 'no room' }) });
  await assert.rejects(refusing.models.beforeRequest({ model: 'm' }), (e) => e instanceof HarnessRunError && e.reason === 'refused');
  for (const hold of [Number.NaN, -1, Infinity]) {
    const odd = memorySessionStore();
    const booking = await port(odd, hold);
    await booking.models.beforeRequest({ model: 'm' });
    assert.deepEqual(await runnerRecords(odd), [[RUNNER_RECORDS.request, { turn: 1, model: 'm' }]], String(hold));
  }
});
