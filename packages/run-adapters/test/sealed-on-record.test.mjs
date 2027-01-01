// What a request that carries sealed reasoning is bounded at, by the session's records: each item at what its answer was
// billed for, in the process that read the answer and in every later one, also after a request that carried the host's
// note. No network: the provider is a scripted fetch that bills what it is given.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { lastObjectOf, LOCAL_COUNT_MARGIN, o200kTokens, responsesInputAfter, responsesInputAfterMark, responsesInputMark, responsesLocalInputTokens, responsesSealedIn, startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const KEY = 'session-key-for-tests';
const MODEL = 'gpt-6.1-sol';
const REASONED = 600, OUTPUT = 700;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const says = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
/** A reasoning item as unreadable as a provider's. */
const sealed = (id, length = 8_000) => ({ type: 'reasoning', id: `rs_${id}`, summary: [], encrypted_content: randomBytes(length).toString('base64').slice(0, length) });
/** What an answer's step adds to the conversation: its reasoning, its call and the call's result. */
const stepOf = (id, item = sealed(id)) => [item, { type: 'function_call', call_id: `c${id}`, name: 'shell', arguments: '{"cmd":"npm test"}' }, { type: 'function_call_output', call_id: `c${id}`, output: 'ok, all of it passed. '.repeat(40) }];
const WRAP_UP = 'Finish now.';
/** What the provider bills for `body`: its text, and each reasoning item at `reasoned` tokens; none of the reasoning
 *  where the host's note went with it. */
const billOf = async (body, reasoned = () => REASONED) => {
  const items = body.input.filter((item) => item.type === 'reasoning');
  const text = await o200kTokens(JSON.stringify({ ...body, input: body.input.filter((item) => item.type !== 'reasoning') }));
  return text + (JSON.stringify(body.input.at(-1)).includes(WRAP_UP) ? 0 : items.reduce((sum, item) => sum + reasoned(item), 0));
};

/** One process over `store`'s journal: what each request was `asked` of the host at, and `send`, which has the provider
 *  answer with those items (`silent`: and say no usage). */
async function processOn(t, store, { note, admit, reasoned } = {}) {
  const asked = [], ended = [];
  const booking = await modelPortFor(await store.open('chat:c'), {
    key: 'chat:c',
    beforeRequest: (request) => (asked.push(request), admit ? admit(request) : { holdUsd: 1 }),
    onEvent: (event) => void ended.push(event),
  });
  const bills = [];
  let next = {};
  const p = await startModelProxy({
    policy: {
      id: 'test', routes: [{ method: 'POST', path: '/v1/responses' }],
      keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
      authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
      apply: (body) => body, modelOf: (body) => body.model,
      usageOf: (text) => { const usage = lastObjectOf(text, 'usage'); return usage && { input: usage.input_tokens, output: usage.output_tokens, cacheRead: 0 }; },
      countInputLocally: responsesLocalInputTokens, sealedIn: responsesSealedIn,
      inputAfter: responsesInputAfter, inputMark: responsesInputMark, inputAfterMark: responsesInputAfterMark,
      outputAsked: () => 4_096, limitOutput: (body, n) => ({ ...body, max_output_tokens: n }),
      addNote: (body, text) => ({ ...body, input: [...body.input, says('developer', text)] }),
    },
    model: MODEL, origin: 'https://gateway.example/openai', credential: () => 'not-a-secret', log: () => {},
    hooks: { ...booking.models, note }, price: (_model, usage) => (usage.input + usage.output) / 1e6,
    fetch: async (_url, init) => {
      const billed = await billOf(JSON.parse(Buffer.from(init.body).toString('utf8')), reasoned);
      bills.push(billed);
      const events = [...(next.made ?? []).map((item) => ({ type: 'response.output_item.done', item })), { type: 'response.completed', response: next.silent ? {} : { usage: { input_tokens: billed, output_tokens: OUTPUT } } }];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  }, KEY);
  t.after(() => p.close());
  const send = async (input, made = [], more = {}) => {
    next = { made, ...more };
    const answer = await fetch(new URL('/v1/responses', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: MODEL, max_output_tokens: 4_096, input }) });
    await answer.text();
    return answer.status;
  };
  return { asked, bills, ended, send };
}

/** A conversation of `steps` answers, a new process every `every` steps, the host's note with those `noted` picks, and an
 *  item no recorded answer made where `foreign` picks: its input as it stands, and each request's bound beside its bill. */
async function conversation(t, { steps, every = Infinity, noted = () => false, foreign = () => false, first = 'Fix the tests. '.repeat(400), reasoned } = {}) {
  const store = memorySessionStore();
  const input = [says('user', first)];
  const seen = [];
  for (let step = 0, at; step < steps; step += 1) {
    let one = noted(step) ? WRAP_UP : undefined;
    const note = () => { const said = one; one = undefined; return said; };
    if (step % every === 0 || step === 0) at = await processOn(t, store, { note: () => at.note(), reasoned });
    at.note = note;
    const item = sealed(step);
    assert.equal(await at.send(input, [item], { silent: foreign(step) }), 200);
    const { inputTokensMax, alone } = at.asked.at(-1);
    seen.push({ step, noted: noted(step), bound: inputTokensMax, alone: alone.inputTokensMax, billed: at.bills.at(-1), items: input.length });
    input.push(...stepOf(step, item));
  }
  return { store, input, seen };
}

test("a request's bound is never under its bill and near it: in one process and across several, with the host's note and without, with items an answer on record made and others", async (t) => {
  for (const [what, how, most] of [
    ['one process', {}, 1.6], ['a new process every step', { every: 1 }, 1.6], ['a new process every fourth, a note on every third', { every: 4, noted: (step) => step % 3 === 2 }, 1.6],
    ['a note on every step', { every: 5, noted: () => true }, undefined], ['one answer that says no usage', { every: 4, noted: (step) => step % 5 === 4, foreign: (step) => step === 7 }, undefined],
  ]) {
    const { seen } = await conversation(t, { steps: 24, ...how });
    for (const { step, noted, bound, alone, billed } of seen) {
      assert.ok(bound >= billed, `${what}, step ${step}: ${bound} under the bill, ${billed}`);
      assert.ok(alone >= billed, `${what}, step ${step}: by itself ${alone} under the bill, ${billed}`);
      if (most !== undefined && !noted && step > 0) for (const figure of [bound, alone]) assert.ok(figure < billed * most, `${what}, step ${step}: ${figure} for ${billed} billed`);
    }
  }
});

test('an item no recorded answer made counts at its bytes, and the others at their answers\' output', async (t) => {
  const { store, input } = await conversation(t, { steps: 6, foreign: (step) => step === 2 });
  const later = await processOn(t, store);
  // Another prompt first, so no earlier bill is read.
  const fresh = [says('user', 'Another start.'), ...input.slice(1)];
  assert.equal(await later.send(fresh), 200);
  const bare = await responsesLocalInputTokens({ model: MODEL, max_output_tokens: 4_096, input: fresh.map((item) => (item.type === 'reasoning' ? { ...item, encrypted_content: '' } : item)) });
  assert.equal(later.asked[0].inputTokensMax, bare + 5 * OUTPUT + 8_000);
  assert.equal(later.asked[0].alone.inputTokensMax, later.asked[0].inputTokensMax, 'by itself the same');
});

test("the request after the host's note is bounded by the noted one's bound and what it adds, in the same process and in a new one", async (t) => {
  for (const again of [false, true]) {
    const { store, input } = await conversation(t, { steps: 12, every: 4, foreign: (step) => step < 6 });
    const notes = [WRAP_UP];
    const at = await processOn(t, store, { note: () => notes.shift() });
    const item = sealed('n');
    assert.equal(await at.send(input, [item]), 200);
    assert.equal(at.asked[0].noted, true);
    const added = stepOf('n', item);
    const next = again ? await processOn(t, store) : at;
    assert.equal(await next.send([...input, ...added]), 200);
    const { inputTokensMax } = next.asked.at(-1);
    assert.ok(inputTokensMax <= at.asked[0].inputTokensMax + bytes(added) + LOCAL_COUNT_MARGIN.perItem * added.length + LOCAL_COUNT_MARGIN.perRequest, `${inputTokensMax} after ${at.asked[0].inputTokensMax}`);
    assert.ok(inputTokensMax >= next.bills.at(-1));
  }
});

test("a record is held to what its request was admitted at only where it says that the host's note went with it", () => {
  const input = [says('user', 'Go.'), ...stepOf(1), ...stepOf(2)];
  const mark = responsesInputMark({ model: MODEL, input });
  const now = { model: MODEL, input: [...input, says('user', 'And on.')] };
  const reasoning = input.filter((item) => item.type === 'reasoning').reduce((sum, item) => sum + bytes(item), 0);
  const bound = (noted) => responsesInputAfterMark({ mark: { ...mark, ...(noted === undefined ? {} : { noted }) }, inputTokens: 1_000, atMost: 3_000 }, now);
  assert.ok(reasoning > 16_000);
  assert.equal(bound(true) - bound(false), 2_000, 'up to what it was admitted at');
  assert.equal(bound(undefined) - bound(false), reasoning, 'all of the reasoning');
});

test('a raise to exactly the least named sends the step from a new process, after a request with the host\'s note', async (t) => {
  const { store, input } = await conversation(t, { steps: 12, every: 4 });
  const model = { id: MODEL, api: 'openai-responses', price: { input: 1, output: 1 }, outputCeiling: 4_096 };
  let cap = Infinity, pause;
  const judge = beforeRequestOf({ capUsd: () => cap, modelOf: () => model });
  const admit = async (request) => { const verdict = await judge(request); if (verdict?.refuse) pause = verdict; return verdict; };
  const notes = [WRAP_UP];
  const at = await processOn(t, store, { note: () => notes.shift(), admit });
  cap = 1;
  const item = sealed('n');
  assert.equal(await at.send(input, [item]), 200);
  const next = [...input, ...stepOf('n', item)];
  cap = at.asked[0].spentUsd + 0.01;
  assert.notEqual(await at.send(next), 200);
  assert.equal(pause.code, 'spend_cap_reached');
  const { leastCapUsd, needsUsd, freshNeedsUsd } = pause.figures;
  cap = leastCapUsd;
  const resumed = await processOn(t, store, { admit });
  assert.equal(await resumed.send(next, [sealed('m')]), 200, 'the step goes out');
  assert.equal(resumed.asked[0].inputTokensMax, at.asked[1].inputTokensMax, 'measured as in the process that paused');
  assert.equal(resumed.asked[0].alone.inputTokensMax, at.asked[1].alone.inputTokensMax);
  assert.ok(needsUsd <= freshNeedsUsd && freshNeedsUsd < needsUsd * 2, `${needsUsd} of the step, ${freshNeedsUsd} by itself`);
});

test('a request is priced at the dearer rate of a long input only where its bound passes that input', async (t) => {
  const LONG = 40_000;
  const model = { id: MODEL, api: 'openai-responses', price: { input: 1, output: 1, tiers: [{ inputTokensAbove: LONG, input: 10, output: 10 }] }, outputCeiling: 4_096 };
  let least;
  const judge = beforeRequestOf({ capUsd: () => 1e-6, modelOf: () => model });
  const admit = async (request) => { least = await judge(request); return { holdUsd: 1 }; };
  const { store, input } = await conversation(t, { steps: 24, every: 4, noted: (step) => step === 23 });
  const at = await processOn(t, store, { admit });
  assert.equal(await at.send(input), 200);
  const [{ inputTokensMax, alone }] = at.asked;
  assert.ok(at.bills[0] < LONG && bytes(input) > LONG * 4, 'its bytes pass the long input, its bill does not');
  assert.ok(alone.inputTokensMax < LONG, `${alone.inputTokensMax} by itself`);
  assert.ok(inputTokensMax < LONG, `${inputTokensMax}`);
  assert.ok(least.figures.freshNeedsUsd < (LONG + 4_096) / 1e6, `${least.figures.freshNeedsUsd} at the plain rate`);
  const long = [...input, says('user', 'Read this. '.repeat(LONG / 2))];
  assert.equal(await at.send(long), 200);
  assert.ok(at.bills[1] > LONG && least.figures.needsUsd > (at.bills[1] * 10) / 1e6, 'one that passes it is priced so');
});

test("a turn's record keeps a hash for each sealed item its answer made, never the item; its end tells no host of them", async (t) => {
  const store = memorySessionStore();
  const at = await processOn(t, store);
  const [one, two] = [sealed(1), sealed(2)];
  assert.equal(await at.send([says('user', 'Go.')], [one, two]), 200);
  assert.equal(await at.send([says('user', 'Go.'), one, two], [], {}), 200);
  assert.equal(await at.send([says('user', 'Go.'), one, two], [sealed(3)], { silent: true }), 200);
  const records = await store.read('chat:c');
  const turns = records.filter((record) => record.kind === RUNNER_RECORDS.turn).map((record) => record.data);
  assert.deepEqual(turns.map(({ sealed: made }) => made?.length), [2, undefined, undefined]);
  for (const hash of turns[0].sealed) assert.equal(Buffer.from(hash, 'base64').length, 32);
  assert.ok(!JSON.stringify(records).includes(one.encrypted_content.slice(0, 40)));
  assert.ok(at.ended.length > 0 && !JSON.stringify(at.ended).includes(turns[0].sealed[0]));
});
