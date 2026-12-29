// Codex leaves an answer once it has read its last event (response.completed), before the provider closes the stream.
// Such an answer is finished: the session's next request is held at its bill and the bytes it adds, with the cache the
// provider is expected to hold, as after an answer read to its close. An answer left before that event was stopped, and
// is never kept. No network: the provider is a fake fetch whose stream stays open until the proxy stops it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { test } from 'node:test';
import { CACHE_WARM_MS, LOCAL_COUNT_MARGIN, startModelProxy } from '@parcha/agentrun-kernel/host';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { codexPolicy, ended, usageOf } from '../dist/host/policy.js';
import { answerOf, billedOf, CALL_TOKENS, costOf, requestOf, SOL, STEPS, TOOL_NAMES } from './fixtures/gmail-walk.mjs';

const KEY = 'session-key-for-tests';
const ROUTE = { method: 'POST', path: '/v1/responses' };
const OPTIONS = { model: SOL.id, tools: TOOL_NAMES, maxOutputTokens: 128_000 };
const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
/** An answer part way: its start with a usage of its own, as a gateway may send, and some of its text. */
const PART = sse({ type: 'response.created', response: { status: 'in_progress', usage: { input_tokens: 9_000, output_tokens: 1 } } })
  + sse({ type: 'response.output_text.delta', delta: 'Dear Dana,' });

/** A proxy under the Codex policy over a provider that sends `answers[k]` to request `k` and never closes the stream:
 *  what each request asked the host, how each was booked, and `leave(body)`, a client that goes once it has the answer. */
async function openEnded(t, answers, policy = codexPolicy(OPTIONS)) {
  const asked = [];
  const booked = [];
  const clock = { now: Date.parse('2026-12-04T03:00:00Z') };
  let told = () => {};
  let k = 0;
  const p = await startModelProxy({
    policy, model: policy.modelOf(policy.apply(requestOf(1), ROUTE)), origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, log: () => {}, now: () => clock.now,
    hooks: { beforeRequest: async (r) => { asked.push(r); return { turn: asked.length }; }, afterRequest: async (usage, _ticket, end) => { booked.push({ usage, end }); told(); } },
    fetch: async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(answers[k++]));
        init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const leave = async (body) => {
    const want = Buffer.byteLength(answers[k]);
    const done = new Promise((resolve) => (told = resolve));
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let had = 0;
      res.on('error', () => {});
      res.on('data', (chunk) => { had += chunk.length; if (had >= want) req.destroy(); });
    });
    req.on('error', () => {});
    req.end(JSON.stringify(body));
    await done;
  };
  return { asked, booked, leave, clock };
}

const localOf = (body, policy = codexPolicy(OPTIONS), sealedOf) => policy.countInputLocally(policy.apply(body, ROUTE), sealedOf);
/** The first answer's reasoning item, known once that answer finished: it counts at that answer's output. */
const firstAnswer = (content) => (content === STEPS[0].item.encrypted_content ? { outputTokens: STEPS[0].reasoning + CALL_TOKENS } : undefined);
/** The bound a later body takes from an earlier one billed `billed`. */
const after = (billed, earlier, later, policy = codexPolicy(OPTIONS)) => {
  const added = policy.apply(later, ROUTE).input.slice(policy.apply(earlier, ROUTE).input.length);
  return billed + Buffer.byteLength(JSON.stringify(added), 'utf8') + LOCAL_COUNT_MARGIN.perItem * added.length + LOCAL_COUNT_MARGIN.perRequest;
};
const steps = (tokens) => Math.floor(tokens / 128) * 128;

test('an answer left at its last event is kept: the next request is held at its bill and the bytes it adds, with its cache', { timeout: 60_000 }, async (t) => {
  const billed = await billedOf(1);
  const { asked, booked, leave } = await openEnded(t, [answerOf(1, billed, 0), PART]);
  await leave(requestOf(1));
  await leave(requestOf(2));
  assert.equal(booked[0].usage.usd, 0.001, 'booked at its own usage');
  assert.ok(asked[1].inputTokensMax >= await billedOf(2), 'never under what it bills');
  assert.equal(asked[1].inputTokensCached, steps(billed));

  // The recorded session, whose second request's figure from its first's bill is under its local count.
  const own = codexPolicy({ model: 'gpt-5.4-mini', tools: ['lookup', 'submit'] });
  const [first, second] = [1, 2].map((n) => JSON.parse(readFileSync(new URL(`./fixtures/roundtrip-request-${n}.json`, import.meta.url), 'utf8')));
  const recorded = `${readFileSync(new URL('./fixtures/roundtrip-stream-1.sse', import.meta.url), 'utf8').trimEnd()}\n\n`;
  const input = usageOf(recorded);
  const walk = await openEnded(t, [recorded, PART], own);
  await walk.leave(first);
  await walk.leave(second);
  assert.equal(walk.asked[1].inputTokensMax, after(input.input + input.cacheRead + input.cacheWrite, first, second, own));
  assert.ok(walk.asked[1].inputTokensMax < await localOf(second, own), 'under its local count');
});

test('an answer left before its last event is never kept, whatever usage its start named; the one before it still is', { timeout: 60_000 }, async (t) => {
  const alone = await openEnded(t, [PART, PART]);
  await alone.leave(requestOf(1));
  await alone.leave(requestOf(2));
  assert.equal(alone.asked[1].inputTokensMax, await localOf(requestOf(2)), 'its local count');
  assert.equal(alone.asked[1].inputTokensCached, undefined);

  const billed = await billedOf(1);
  const { asked, leave } = await openEnded(t, [answerOf(1, billed, 0), PART, PART]);
  for (const k of [1, 2, 3]) await leave(requestOf(k));
  assert.equal(asked[2].inputTokensCached, steps(billed), "the finished answer's prefix, never the stopped one's");
  assert.equal(asked[2].inputTokensMax, Math.min(await localOf(requestOf(3), undefined, firstAnswer), after(billed, requestOf(1), requestOf(3))));
});

test('a changed prompt, another model or a cold cache takes nothing it should not from an answer left at its last event', { timeout: 60_000 }, async (t) => {
  const billed = await billedOf(1);
  const changed = requestOf(2);
  changed.input = changed.input.map((item, i) => (i === 0 ? { ...item, content: [{ type: 'input_text', text: 'Another prompt.' }] } : item));
  // Codex's policy sends every request on the session's model: one that keeps the model asked for, to show the other.
  const codex = codexPolicy(OPTIONS);
  const anyModel = { ...codex, apply: (body, ...rest) => ({ ...codex.apply(body, ...rest), model: body.model }) };
  const cases = { 'an earlier item edited': changed, 'another model': { ...requestOf(2), model: 'gpt-5.4-mini' } };
  for (const [name, body] of Object.entries(cases)) {
    const { asked, leave } = await openEnded(t, [answerOf(1, billed, 0), PART], anyModel);
    await leave({ ...requestOf(1), model: SOL.id });
    await leave({ model: SOL.id, ...body });
    assert.equal(asked[1].inputTokensMax, await localOf({ model: SOL.id, ...body }, anyModel, firstAnswer), `${name}: its local count`);
    assert.equal(asked[1].inputTokensCached, undefined, name);
  }
  const { asked, leave, clock } = await openEnded(t, [answerOf(1, billed, 0), PART]);
  await leave(requestOf(1));
  clock.now += CACHE_WARM_MS;
  await leave(requestOf(2));
  assert.equal(asked[1].inputTokensCached, undefined, 'past the time a cache is counted on');
});

test('near its cap, a run whose answers are each left at their last event holds every request at or over its bill, and within the cap', { timeout: 120_000 }, async (t) => {
  const capUsd = 0.5;
  const answers = [];
  const costs = [];
  let cached = 0;
  for (let k = 1; k <= 5; k++) {
    const billed = await billedOf(k);
    answers.push(answerOf(k, billed, cached));
    costs.push(costOf(k, billed, cached));
    cached = billed;
  }
  const { asked, leave } = await openEnded(t, [...answers, PART]);
  for (let k = 1; k <= 6; k++) await leave(requestOf(k));
  const judge = beforeRequestOf({ capUsd: () => capUsd, modelOf: () => SOL });
  let spentUsd = 0;
  for (let k = 1; k <= 6; k++) {
    const billed = await billedOf(k);
    assert.ok(asked[k - 1].inputTokensMax >= billed, `request ${k}: bound ${asked[k - 1].inputTokensMax}, billed ${billed}`);
    const verdict = await judge({ ...asked[k - 1], key: 's', label: 's', turn: k, maxTurns: null, spentUsd, inFlight: [] });
    assert.ok('holdUsd' in verdict, `request ${k} refused: ${verdict.refuse}`);
    assert.ok(spentUsd + verdict.holdUsd <= capUsd + 1e-9, `request ${k}: ${spentUsd} spent and ${verdict.holdUsd} held`);
    // The dearest it can bill: its whole input written to the cache, and all the output its limit lets it write.
    const output = verdict.outputTokensMax ?? asked[k - 1].outputTokensAsked;
    const most = (billed * Math.max(SOL.price.input, SOL.price.cacheWrite) + output * SOL.price.output) / 1e6;
    assert.ok(verdict.holdUsd >= most - 1e-9, `request ${k}: held at ${verdict.holdUsd}, could bill ${most}`);
    if (k <= 5) assert.ok((spentUsd += costs[k - 1]) <= capUsd);
  }
});

test("an answer's last event is read whole, or from its own cut end when the text kept starts inside it", () => {
  const usage = { input_tokens: 9_000, output_tokens: 10 };
  const last = sse({ type: 'response.completed', response: { status: 'completed', instructions: 'x'.repeat(500), usage } });
  assert.equal(ended(PART + last), true);
  assert.equal(ended(PART + last.slice(0, -40)), false, 'cut short at the end of what came');
  assert.equal(ended(PART), false, 'a usage named as it starts is not its end');
  assert.equal(ended(`${PART}\n${last.slice(300)}`), true, 'cut at the start of the text kept');
  const item = sse({ type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: `${'x'.repeat(500)}"usage": {"input_tokens":9000,"output_tokens":1}` } });
  assert.equal(ended(`${PART}\n${item.slice(300)}`), false, 'a long item, cut alike, that only quotes a usage');
  assert.equal(ended(''), false);
});
