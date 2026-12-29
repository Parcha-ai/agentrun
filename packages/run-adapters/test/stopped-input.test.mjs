// The input of a stopped request whose answer reported none, as its own cost (`stoppedCostUsd`) counts it: estimated from
// the request's size as it left and the last request of its conversation the provider billed. No other figure reads it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookRequest, modelPortFor } from '@parcha/agentrun-kernel';
import { stoppedInputOf } from '../dist/booking.js';
import { textInputSize } from '../dist/host/input-size.js';
import { o200kTokens, providerInputOverhead, messagesImagesIn, responsesInputOverhead } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { capRule } from '@parcha/agentrun-kernel/kernel/cap';

const within = (got, billed) => Math.abs(got - billed) / billed <= 0.05;

// Each row: the input bound (bytes, or a local count) and the bill of one request, then its follow-up's. A size by text
// is the estimate the bound's bytes give: a quarter of them, beside the `added` tokens the policy counts for a tool prompt.
const PAIRS = [
  ['text', 675, 28_555, 10_168, 29_207, 10_371], ['text', 675, 29_207, 10_371, 29_861, 10_574],
  ['text', 0, 133_037, 33_722, 133_105, 33_745], ['text', 0, 133_105, 33_745, 133_175, 33_758],
  ['local', 0, 13_108, 10_519, 18_214, 14_344], ['local', 0, 18_214, 14_344, 18_390, 14_366], ['local', 0, 18_390, 14_366, 18_569, 14_389],
];
const sized = (by, added, bound) => (by === 'local' ? bound : Math.ceil((bound - added) / 4) + added);
test('measured follow-ups are estimated within 5 % of what was billed', (t) => {
  for (const [by, added, before, billed, bound, next] of PAIRS) {
    const n = sized(by, added, before);
    const size = sized(by, added, bound);
    const got = stoppedInputOf({ size, bound, base: { n, billed } });
    t.diagnostic(`${by}: ${n}/${billed} -> ${size}: ${got} against ${next}`);
    assert.ok(within(got, next), `${got} against ${next}`);
  }
});

test('the estimate: its own size with no base or a smaller request, at least 1, at most the bound, never on a bad number', () => {
  const base = { n: 1_000, billed: 250 };
  assert.equal(stoppedInputOf({ size: 3_946, bound: 15_783 }), 3_946);
  assert.equal(stoppedInputOf({ size: 999, bound: 4_000, base }), 999, 'smaller than the base: its own size, not the last rate');
  assert.equal(stoppedInputOf({ size: 1_000, bound: 4_000, base }), 250);
  assert.equal(stoppedInputOf({ size: 1_400, bound: 4_000, base }), 350);
  assert.equal(stoppedInputOf({ size: 2_000, bound: 4_000, base: { n: 1_000, billed: 3_000 } }), 4_000, 'growth at one token a unit at most, then the bound');
  assert.equal(stoppedInputOf({ size: 1, bound: 1 }), 1);
  for (const bad of [Number.NaN, 0, -1, 1.5, 2 ** 53, undefined]) {
    assert.equal(stoppedInputOf({ size: bad, bound: 100 }), undefined, `size ${bad}`);
    assert.equal(stoppedInputOf({ size: 100, bound: bad }), undefined, `bound ${bad}`);
    assert.equal(stoppedInputOf({ size: 100, bound: 200, base: { n: bad, billed: 5 } }), undefined, `base n ${bad}`);
    assert.equal(stoppedInputOf({ size: 100, bound: 200, base: { n: 5, billed: bad } }), undefined, `base bill ${bad}`);
  }
});

const sizeOf = (body, policy = {}) => {
  const sent = JSON.stringify(body);
  return textInputSize(policy, body, sent, Buffer.byteLength(sent) + (policy.serverInputOverhead?.(body) ?? 0));
};
/** A body whose JSON is exactly `bytes` ASCII bytes. */
const asciiBody = (bytes) => ({ input: 'a'.repeat(bytes - JSON.stringify({ input: '' }).length) });

test('a first request by its size: 15,783 ASCII bytes (billed 3,655) are 3946 tokens, 118,055 (billed 25,493) are 29514', (t) => {
  for (const [bytes, billed, tokens] of [[15_783, 3_655, 3_946], [118_055, 25_493, 29_514]]) {
    const size = sizeOf(asciiBody(bytes));
    assert.deepEqual(size, { by: 'text', n: tokens });
    const got = stoppedInputOf({ size: size.n, bound: bytes });
    t.diagnostic(`${bytes} bytes: ${got} tokens, billed ${billed}, ${(100 * (got / billed - 1)).toFixed(1)} % over; the bound was ${(bytes / billed).toFixed(1)} times it`);
    assert.equal(got, tokens);
  }
});

const CHINESE = '把三月的分录移到四月以后，账就平了。请检查每一笔付款的日期和金额，然后把结果写进报告。'.repeat(40);
const JAPANESE = '三月の仕訳を四月に移すと帳簿は合います。支払いの日付と金額を確認して、結果を報告書に書いてください。'.repeat(40);
const JSON_TEXT = JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ id: i, name: `item-${i}`, amount: i * 3.25, paid: i % 2 === 0, tags: ['a', 'b'] })));
const CODE = 'export function total(rows) {\n  let sum = 0;\n  for (const row of rows) {\n    if (row.paid) sum += row.amount;\n  }\n  return Math.round(sum * 100) / 100;\n}\n'.repeat(30);
test('a first request in Chinese, Japanese, mostly JSON and mostly code, against o200k', async (t) => {
  const low = [];
  for (const [name, text] of [['Chinese', CHINESE], ['Japanese', JAPANESE], ['JSON', JSON_TEXT], ['code', CODE]]) {
    const body = { input: [{ role: 'user', content: text }] };
    const got = sizeOf(body).n;
    const real = await o200kTokens(JSON.stringify(body));
    t.diagnostic(`${name}: ${got} estimated, ${real} by o200k, ${(100 * (got / real - 1)).toFixed(1)} %`);
    if (got < real * 0.95) low.push(name);
  }
  // Four bytes a token is under the real count for dense JSON and code, which have a token to about three bytes.
  assert.deepEqual(low, ['JSON', 'code']);
});

const png = () => {
  const head = Buffer.alloc(60_000);
  head.writeUInt32BE(0x89504e47, 0);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(560, 16);
  head.writeUInt32BE(560, 20);
  return head.toString('base64');
};
const imagePolicy = { serverInputOverhead: (body) => providerInputOverhead('anthropic-messages', { tools: false, images: messagesImagesIn(body.messages), model: body.model }) };
test("a picture counts at its policy's figure, never by its data; a file with no figure gives no size", (t) => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png() } };
  const plain = { model: 'claude-x', messages: [{ role: 'user', content: [{ type: 'text', text: 'Look.' }] }] };
  const pictured = { model: 'claude-x', messages: [{ role: 'user', content: [{ type: 'text', text: 'Look.' }, image] }] };
  const without = sizeOf(plain, imagePolicy).n;
  const withIt = sizeOf(pictured, imagePolicy).n;
  const figure = 400;
  t.diagnostic(`${JSON.stringify(pictured).length} bytes with a 560 x 560 picture: ${withIt} tokens, ${without} without it`);
  assert.ok(withIt >= without + figure && withIt < without + figure + 40, `${withIt} against ${without}`);
  assert.equal(sizeOf(pictured), undefined, 'a policy with no figure for pictures');
  for (const part of [{ type: 'document', source: { type: 'base64', data: 'AAAA' } }, { type: 'input_file', file_data: 'AAAA' }, { type: 'input_audio', input_audio: { data: 'AAAA' } }]) {
    assert.equal(sizeOf({ messages: [{ role: 'user', content: [part] }] }, imagePolicy), undefined, part.type);
  }
  assert.equal(sizeOf({ contents: [{ parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AAAA' } }] }] }, imagePolicy), undefined);
  // A tool call's arguments are text, whatever they look like.
  assert.ok(sizeOf({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', input: { type: 'file' } }] }] }, imagePolicy));
});

test("a Responses policy's figure adds no JSON escapes back twice: the body as sent is what is counted", () => {
  const body = { input: [{ type: 'message', role: 'user', content: '"\n'.repeat(400) }] };
  assert.equal(sizeOf(body, { serverInputOverhead: responsesInputOverhead }).n, sizeOf(body).n);
});

// The booking. `stoppedUsd` prices a request by the input it is given, and by its bound where it is given none.
const BOUND = 40_000;
/** One process over `store`'s journal. `ask` admits a request; `answer` and `stop` end it. */
async function process(store, clock) {
  const seen = new Map();
  let admitting;
  const booking = await modelPortFor(await store.open('chat:s'), {
    key: 'chat:s', now: () => clock.at,
    beforeRequest: (request) => {
      const at = admitting;
      return { holdUsd: 1, stoppedUsd: (_streamed, input, seenOnly) => {
        if (seenOnly) at.input = input ?? null;
        return input ? (input.input + input.cacheRead / 10) / 1e6 : request.inputTokensMax / 1e6;
      } };
    },
  });
  const ask = async (size, extra = {}) => {
    const held = (admitting = {});
    const ticket = await booking.models.beforeRequest({ model: 'm', inputTokensMax: BOUND, ...(size === undefined ? {} : { inputSize: { by: 'text', n: size } }), ...extra });
    seen.set(ticket.turn, held);
    return ticket;
  };
  const answer = (ticket, usage) => booking.models.afterRequest({ input: 0, output: 1, cacheRead: 0, usd: 0.001, ...usage }, ticket, { end: 'answered', usd: 0.001 });
  const stop = async (ticket, ended = {}) => {
    await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket, { end: 'stopped', streamedTokens: 10, writtenTokens: 3, ...ended });
    return seen.get(ticket.turn).input;
  };
  const turn = async (n) => (await (await store.open('chat:s')).read()).find((r) => r.kind === 'runner.turn' && r.data.turn === n).data;
  return { booking, ask, answer, stop, turn };
}
const setup = async () => {
  const store = memorySessionStore();
  const clock = { at: 1_000_000 };
  return { store, clock, next: () => process(store, clock) };
};
/** A billed request of size `n` and bill `billed`, in a process of its own. */
const billed = async (s, n = 1_000, bill = 250, extra = {}) => {
  const p = await s.next();
  await p.answer(await p.ask(n ?? undefined, extra), { input: bill });
};
/** What the stop of a request of size `n`, in a new process, counts its input at. */
const stopAfter = async (s, n, extra = {}, ended = {}) => {
  const p = await s.next();
  return p.stop(await p.ask(n, extra), ended);
};
const uncached = (tokens) => ({ input: tokens, cacheRead: 0 });

test('a new process estimates from the records alone; the first request of a run by its own size', async () => {
  const s = await setup();
  assert.deepEqual(await stopAfter(s, 3_946), uncached(3_946));
  const t = await setup();
  await billed(t);
  assert.deepEqual(await stopAfter(t, 1_400), uncached(350));
});

test('smaller, another model, a helper or a sub-agent without its own bill: its own size, uncached', async () => {
  const cases = [
    ['smaller', 900, {}], ['another model', 1_400, { model: 'other' }], ['a sub-agent', 1_400, { conversation: 'child', unanswered: true }],
    ['a helper', 1_400, { unanswered: true }], ['a side request', 1_400, { side: true }], ['a host request', 1_400, { host: 'node' }],
    ['another thread', 1_400, { thread: 'b' }],
  ];
  for (const [name, n, extra] of cases) {
    const s = await setup();
    await billed(s);
    assert.deepEqual(await stopAfter(s, n, extra, { cachedInput: 200 }), uncached(n), name);
  }
});

test("neither conversation takes the other's bill, and a helper's is never the turn's base", async () => {
  const s = await setup();
  await billed(s, 1_000, 250);
  await billed(s, 1_200, 900, { conversation: 'child', unanswered: true });
  await billed(s, 1_100, 1_000, { unanswered: true });
  assert.deepEqual(await stopAfter(s, 1_400), uncached(350));
  assert.deepEqual(await stopAfter(s, 1_400, { conversation: 'child', unanswered: true }), uncached(1_050));
});

test("a new process counts the policy's share as cached, and none once a request that is no answer of the turn was sent in between, unless it was another thread's", async () => {
  const share = { cachedAcrossTurns: 0.5 };
  for (const [name, between, cacheRead] of [['nothing', undefined, 175], ['a summary', {}, 0], ["another thread's summary", { thread: 'b' }, 175], ["a sub-agent's", { conversation: 'child' }, 175], ["another model's", { model: 'other' }, 175]]) {
    const s = await setup();
    await billed(s);
    if (between) await billed(s, 1_100, 280, { unanswered: true, ...between });
    assert.deepEqual(await stopAfter(s, 1_400, share), { input: 350 - cacheRead, cacheRead }, name);
  }
});

test('a stopped, cut, given back, unsent or unreported turn, or one of another kind of size, is never the base', async () => {
  const ends = [
    ['stopped', (p, t) => p.booking.models.afterRequest({ input: 700, output: 0, cacheRead: 0, usd: null }, t, { end: 'stopped', streamedTokens: 1 })],
    ['cut', async (p) => { const q = await p.next(); await q.booking.bookCut(); }],
    ['given back', (p, t) => p.booking.models.afterRequest({ input: 700, output: 0, cacheRead: 0, usd: 0, givenBack: true }, t)],
    ['no usage', (p, t) => p.answer(t, {})],
  ];
  for (const [name, end] of ends) {
    const s = await setup();
    await billed(s);
    const p = await s.next();
    const ticket = await p.ask(1_200);
    await end({ ...p, next: s.next }, ticket);
    assert.deepEqual(await stopAfter(s, 1_400), uncached(350), name);
  }
  const s = await setup();
  await billed(s);
  await billed(s, 1_200, 1_100, { inputSize: { by: 'local', n: 1_200 } });
  assert.deepEqual(await stopAfter(s, 1_400), uncached(350), 'another kind of size');
});

test('two requests open at once, one stopped: each keeps its own size', async () => {
  const s = await setup();
  await billed(s);
  const p = await s.next();
  const first = await p.ask(1_400);
  const second = await p.ask(2_000);
  assert.deepEqual(await p.stop(first), uncached(350));
  assert.deepEqual(await p.stop(second), uncached(500));
});

test('records an older engine wrote without sizes: the stop counts its bound, with no error', async () => {
  const s = await setup();
  await billed(s, null, 250);
  assert.equal(await stopAfter(s, 1_400), null);
  const p = await setup();
  await billed(p);
  assert.equal(await stopAfter(p, undefined), null, 'a request with no size of its own');
  for (const bad of [{ by: 'text', n: Number.NaN }, { by: 'text', n: 0 }, { by: 'text', n: -5 }, { by: 'text', n: 1.5 }, { by: 'text', n: 2 ** 53 }, { by: 'words', n: 5 }]) {
    const q = await setup();
    await billed(q);
    assert.equal(await stopAfter(q, 1_400, { inputSize: bad }), null, JSON.stringify(bad));
  }
});

test('the numbering holds over three processes and a copy of the records', async () => {
  const s = await setup();
  await billed(s, 1_000, 250);
  await billed(s, 2_000, 800);
  assert.deepEqual(await stopAfter(s, 2_100), uncached(840));
  const copy = memorySessionStore();
  await (await copy.open('chat:s')).append((await (await s.store.open('chat:s')).read()).map(({ kind, data }) => ({ kind, data })));
  const p = await process(copy, s.clock);
  assert.deepEqual(await p.stop(await p.ask(2_200)), uncached(880));
});

const SHARE = { cachedAcrossTurns: 0.99 };
test("a cached share: warm at 239 s, uncached at 241 s, with a clock gone back, and when the request shrank", async () => {
  const at = async (seconds, n = 1_400) => {
    const s = await setup();
    await billed(s);
    s.clock.at += seconds * 1_000;
    return stopAfter(s, n, SHARE);
  };
  assert.deepEqual(await at(239), { input: 100, cacheRead: 250 }, "at most the base's bill");
  assert.deepEqual(await at(241), uncached(350));
  assert.deepEqual(await at(-1), uncached(350));
  assert.deepEqual(await at(10, 900), uncached(900));
  const s = await setup();
  await billed(s, 1_000, 1_000);
  assert.deepEqual(await stopAfter(s, 1_000, SHARE), { input: 10, cacheRead: 990 }, 'at most the share of what is counted');
  for (const share of [undefined, 0, 2, Number.NaN]) {
    const q = await setup();
    await billed(q);
    assert.deepEqual(await stopAfter(q, 1_400, { cachedAcrossTurns: share }), uncached(350), `share ${share}`);
  }
});

test("what the last answer reported cached counts where the policy goes by it: the same conversation's, within the cache's time, never less than the share", async () => {
  const REPORTED = { cachedAcrossTurns: 0.79, cachedAsReported: true };
  /** A request of `billed` tokens, `cached` of them from the cache, then the stop of the next one in a new process. */
  const after = async (reported, extra = REPORTED, { seconds = 0, n = 1_010, base = {} } = {}) => {
    const s = await setup();
    const p = await s.next();
    await p.answer(await p.ask(1_000, base), reported);
    s.clock.at += seconds * 1_000;
    return stopAfter(s, n, extra);
  };
  const hit = { input: 10, cacheRead: 990 };
  assert.deepEqual(await after(hit), { input: 20, cacheRead: 990 });
  assert.deepEqual(await after({ input: 10, cacheRead: 600, cacheWrite: 390 }, { ...REPORTED, cachedAcrossTurns: 0.1 }), { input: 20, cacheRead: 990 }, 'read and written');
  assert.deepEqual(await after({ input: 940, cacheRead: 60 }), { input: 213, cacheRead: 797 }, 'after a miss: the share, as without it');
  assert.deepEqual(await after(hit, { cachedAcrossTurns: 0.5 }), { input: 505, cacheRead: 505 }, 'a policy that does not go by it: the share alone');
  assert.deepEqual(await after(hit, REPORTED, { seconds: 241 }), uncached(1_010), "past the cache's time: none, as before");
  assert.deepEqual(await after(hit, REPORTED, { base: { conversation: 'child' } }), uncached(1_010), "another conversation's answer");
  assert.deepEqual(await after(hit, REPORTED, { n: 900 }), uncached(900), 'a request that shrank');
  assert.deepEqual(await after({ input: 0, cacheRead: BOUND + 5_000 }), { input: 0, cacheRead: BOUND }, "never more than this request's own input");
  // A long conversation's follow-up, its answer before read nearly whole from the cache.
  assert.deepEqual(await after({ input: 320, cacheRead: 268_640 }, { ...REPORTED, inputTokensMax: 1_162_552 }, { n: 1_000 }), { input: 320, cacheRead: 268_640 });
});

test('an expected cached part stands; a gateway count gains the share; an input the answer reported is not touched', async () => {
  const fresh = async () => { const s = await setup(); await billed(s); return s; };
  assert.deepEqual(await stopAfter(await fresh(), 1_400, SHARE, { cachedInput: 9_999 }), { input: 0, cacheRead: 350 });
  assert.deepEqual(await stopAfter(await fresh(), 1_400, {}, { cachedInput: 100 }), { input: 250, cacheRead: 100 });
  const count = { input: { input: 600, cacheRead: 0 }, inputCounted: true };
  assert.deepEqual(await stopAfter(await fresh(), 1_400, SHARE, count), { input: 350, cacheRead: 250 });
  assert.deepEqual(await stopAfter(await fresh(), 1_400, {}, count), { input: 600, cacheRead: 0 });
  assert.deepEqual(await stopAfter(await fresh(), 1_400, SHARE, { input: { input: 600, cacheRead: 0 } }), { input: 600, cacheRead: 0 });
});

// The cap's figures, read at the parent commit: a follow-up stopped in a new process, at made-up rates.
const RATES = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
test('only the cost of the stop moves: hold, usd, bookedUsd, the spend and every finished request are as before', async () => {
  const store = memorySessionStore();
  const port = async () => modelPortFor(await store.open('chat:s'), {
    key: 'chat:s',
    beforeRequest: (request) => {
      const j = capRule.judge({ kind: 'model', id: 'r', model: { id: 'm', api: 'anthropic-messages', price: RATES, outputCeiling: 128_000 }, inputTokens: request.inputTokensMax, outputAsked: 32_000 }, { capUsd: 50, spentUsd: 0, heldUsd: 0 });
      return { holdUsd: j.heldUsd, stoppedUsd: j.stoppedUsd };
    },
  });
  const one = await port();
  await one.models.afterRequest({ input: 10_000, output: 100, cacheRead: 0, usd: 0.0525 }, await one.models.beforeRequest({ model: 'm', inputTokensMax: 28_000, inputSize: { by: 'text', n: 7_000 } }), { end: 'answered', usd: 0.0525 });
  const two = await port();
  await two.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, await two.models.beforeRequest({ model: 'm', inputTokensMax: 30_000, inputSize: { by: 'text', n: 7_500 } }), { end: 'stopped', streamedTokens: 400, writtenTokens: 100 });
  const records = await (await store.open('chat:s')).read();
  const [first, stop] = records.filter((r) => r.kind === 'runner.turn').map((r) => r.data);
  const holds = records.filter((r) => r.kind === 'runner.request').map((r) => r.data.heldUsd);
  assert.deepEqual(holds, [0.975, 0.9875]);
  assert.deepEqual([first.usd, first.bookedUsd, 'stoppedCostUsd' in first], [0.0525, 0.0525, false]);
  assert.deepEqual([stop.usd, stop.bookedUsd], [null, 0.2231]);
  assert.equal(two.spentUsd(), 0.0525 + 0.2231);
  // 10,000 billed and 500 units more at 1 a unit at most (10/7): 10,500 input and 100 written; the parent said 0.19.
  assert.equal(stop.stoppedCostUsd, (10_500 * RATES.input + 100 * RATES.output) / 1e6);
});

test('a free model and a request with no hold take no estimate', () => {
  const ended = { end: 'stopped', streamedTokens: 10, writtenTokens: 3 };
  const usedInput = uncached(5);
  assert.deepEqual(bookRequest(ended, { hold: 1, free: true, usedInput }), { usd: 0, rule: 'stopped' });
  assert.deepEqual(bookRequest(ended, { usedInput, stoppedPrice: () => 1 }), { usd: null, rule: 'stopped' });
});

test('the estimate never raises the cost of a stop: the smaller of its price and the price without it stands', () => {
  // 21,000 tokens at most, 20,000 of them expected from the cache, 100 written, at 2 / 10 / 0.2 a million.
  const stoppedPrice = (written, input, _seenOnly, cached = 0) => ((input ? input.input : 21_000 - cached) * 2 + (input ? input.cacheRead : cached) * 0.2 + written * 10) / 1e6;
  const ended = { end: 'stopped', streamedTokens: 400, writtenTokens: 100, cachedInput: 20_000 };
  const cost = (usedInput) => bookRequest(ended, { hold: 1, stoppedPrice, ...(usedInput ? { usedInput } : {}) }).stoppedCostUsd;
  assert.equal(cost(), 0.007);
  assert.equal(cost(uncached(21_000)), 0.007, 'dearer: the price without it');
  assert.equal(cost(uncached(1_000)), 0.003, 'cheaper: its own price');
});
