// A request whose process has no answer of its own yet is bounded by the last one the session's records say was answered:
// each request's record keeps a mark of its body (how many items its input held, and a hash of them and of every field
// that bills input), and a request that carries all of it unchanged is that answer's billed input and what it adds, as
// the same process bounds it (messagesInputAfter, responsesInputAfter). Anything else says nothing, and the request keeps
// its other bounds. One whose system prompt alone differs is that bill, the whole new prompt's bytes, what it adds and its
// shared thinking, none of it expected cached. No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { CACHE_WARM_MS, LOCAL_COUNT_MARGIN, messagesCachedAfter, messagesInputAfter, messagesInputAfterMark, messagesInputMark, responsesInputAfter, responsesInputAfterMark, responsesInputMark, startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const KEY = 'session-key-for-tests';
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const says = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
/** Each API's calls, a request, and items a later one adds; `edit` changes the request's first item. */
const APIS = {
  Messages: {
    after: messagesInputAfter, afterMark: messagesInputAfterMark, mark: messagesInputMark, list: 'messages',
    first: { model: 'm', max_tokens: 4_096, stream: true, system: [{ type: 'text', text: 'You look things up. '.repeat(400) }], tools: [{ name: 'lookup', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'What is the capital of France?' }, { role: 'assistant', content: 'Paris.' }] },
    adds: [{ role: 'user', content: [{ type: 'text', text: 'And of Spain, é 漢字?' }] }, { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: picture } }] }],
    file: { role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x' } }] },
    unbilled: { max_tokens: 7, stream: false, metadata: { user_id: 'u' } }, billed: { thinking: { type: 'adaptive' } },
  },
  Responses: {
    after: responsesInputAfter, afterMark: responsesInputAfterMark, mark: responsesInputMark, list: 'input',
    first: { model: 'm', max_output_tokens: 4_096, stream: true, tools: [{ type: 'function', name: 'lookup' }], reasoning: { effort: 'low' }, input: [says('developer', 'You look things up. '.repeat(400)), says('user', 'What is the capital of France?')] },
    adds: [{ type: 'reasoning', id: 'r', summary: [], encrypted_content: 'gAAAA'.repeat(200) }, { type: 'function_call_output', call_id: 'c', output: [{ type: 'input_text', text: 'é 漢字' }, { type: 'input_image', image_url: `data:image/png;base64,${picture}` }] }],
    file: { type: 'message', role: 'user', content: [{ type: 'input_file', file_id: 'f' }] },
    unbilled: { max_output_tokens: 7, stream: false, metadata: { a: 'b' } }, billed: { reasoning: { effort: 'high' } },
  },
};
const grown = (api, items) => ({ ...api.first, [api.list]: [...api.first[api.list], ...items] });
const recordedOf = (api, inputTokens = 900) => JSON.parse(JSON.stringify({ mark: api.mark(api.first), inputTokens }));

for (const [name, api] of Object.entries(APIS)) {
  test(`${name}: a request that carries the recorded one whole is bounded as in the process that sent it`, () => {
    const recorded = recordedOf(api);
    assert.equal(recorded.mark.items, 2);
    for (const items of [[], api.adds.slice(0, 1), api.adds]) {
      const later = grown(api, items);
      const figure = api.afterMark(recorded, later);
      assert.equal(figure, api.after({ body: api.first, inputTokens: 900 }, later), `${items.length} added`);
      assert.ok(figure >= 900);
      // The order a client writes its fields in, and those that bill no input, say nothing of what it is billed.
      assert.equal(api.afterMark(recorded, Object.fromEntries(Object.entries({ ...later, ...api.unbilled }).reverse())), figure);
    }
  });

  test(`${name}: a history cut, edited, reordered or summed up since, another model or any other field that bills input, a file added, or no figure says nothing`, () => {
    const recorded = recordedOf(api);
    const later = grown(api, api.adds);
    const [one, two, ...rest] = later[api.list];
    const cases = {
      'an item cut': { ...later, [api.list]: [one, ...rest] },
      'an item edited': { ...later, [api.list]: [{ ...one, role: 'other' }, two, ...rest] },
      'two items swapped': { ...later, [api.list]: [two, one, ...rest] },
      'summed up': { ...later, [api.list]: [{ role: 'user', content: 'In short: Paris.' }] },
      'nothing in it': { ...later, [api.list]: [] },
      'another model': { ...later, model: 'n' },
      'a field changed or added': { ...later, ...api.billed },
      'a field dropped': (({ tools: _tools, ...left }) => left)(later),
      'a file added': grown(api, [api.file]),
    };
    for (const [what, body] of Object.entries(cases)) assert.equal(api.afterMark(recorded, body), undefined, what);
    for (const inputTokens of [0, -1, 1.5, null]) assert.equal(api.afterMark({ ...recorded, inputTokens }, later), undefined, String(inputTokens));
  });

  test(`${name}: a mark is a count and a hash, never text; a body with no items has none`, () => {
    const mark = api.mark(api.first);
    assert.deepEqual(Object.keys(mark).sort(), ['hash', 'items', 'withoutPrompt']);
    for (const hash of [mark.hash, mark.withoutPrompt]) assert.equal(Buffer.from(hash, 'base64').length, 32);
    assert.equal(api.mark({ ...api.first, [api.list]: [] }), undefined);
    assert.equal(api.mark({ ...api.first, [api.list]: 'hello' }), undefined);
  });
}

/** One process over `store`'s journal: a model proxy on a gateway that counts nothing, booked in the run's records, its
 *  policy the Messages one. `billed`: what the next answers bill as input. */
async function processOn(t, store, { billed = 900, policy: more = {}, room = Infinity, note, admit, price = () => 0.001, statuses = [] } = {}) {
  const asked = [];
  const lines = [];
  const booking = await modelPortFor(await store.open('chat:c'), {
    key: 'chat:c',
    beforeRequest: (request) => {
      asked.push(request);
      if (admit) return admit(request);
      return request.inputTokensMax > room ? { refuse: 'Not sent.', code: 'spend_cap_reached' } : { holdUsd: 1 };
    },
  });
  const policy = {
    id: 'messages', routes: [{ method: 'POST', path: '/v1/messages' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply: (body) => body, modelOf: (body) => body.model,
    usageOf: () => ({ input: 4, output: 10, cacheRead: billed - 4 }),
    inputAfter: messagesInputAfter, inputMark: (body) => messagesInputMark(body), inputAfterMark: messagesInputAfterMark, ...more,
  };
  const p = await startModelProxy({ policy, model: 'm', origin: 'https://gateway.example/api', credential: () => 'provider-secret', hooks: { ...booking.models, note }, price, log: (message, fields) => lines.push({ message, ...fields }), fetch: async () => new Response('{}', { status: statuses.shift() ?? 200, headers: { 'content-type': 'application/json' } }) }, KEY);
  t.after(() => p.close());
  const send = async (body) => {
    const answer = await fetch(new URL('/v1/messages', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) });
    await answer.text();
    return answer.status;
  };
  return { asked, send, bounds: () => lines.filter((line) => /input bound$/.test(line.message)) };
}
const { first, adds } = APIS.Messages;
const second = grown(APIS.Messages, adds.slice(0, 1));
/** A journal one process left after it sent `body`, billed `billed`. */
async function sentBefore(t, { body = first, ...options } = {}) {
  const store = memorySessionStore();
  assert.equal(await (await processOn(t, store, options)).send(body), 200);
  return store;
}

test('a new process bounds its first request by the recorded answer and what it adds, and its next by its own', async (t) => {
  const later = await processOn(t, await sentBefore(t), { billed: 950 });
  const third = grown(APIS.Messages, [...adds.slice(0, 1), { role: 'assistant', content: 'Madrid.' }]);
  await later.send(second);
  await later.send(third);
  assert.equal(later.asked[0].inputTokensMax, 900 + bytes(adds.slice(0, 1)));
  assert.equal(later.asked[1].inputTokensMax, 950 + bytes([{ role: 'assistant', content: 'Madrid.' }]));
  assert.deepEqual(later.bounds().map(({ by }) => by), ['recorded', 'earlier']);
});

test('the last answered request is the one read, over what an earlier one was billed', async (t) => {
  const store = await sentBefore(t);
  assert.equal(await (await processOn(t, store, { billed: 1_300 })).send(second), 200);
  const later = await processOn(t, store);
  await later.send(second);
  assert.equal(later.asked[0].inputTokensMax, 1_300 + bytes([]));
});

test('with nothing recorded, a history that changed, another model, a mark that cannot be read or a bill above its bytes, a new process keeps the bytes', async (t) => {
  const edited = { ...second, messages: [{ role: 'user', content: 'Summed up.' }, ...second.messages.slice(1)] };
  const cases = [['nothing recorded', memorySessionStore(), second], ['edited', await sentBefore(t), edited], ['another model', await sentBefore(t, { body: { ...first, model: 'n' } }), second],
    ['no mark on the record', await sentBefore(t, { policy: { inputMark: undefined } }), second], ['a mark of another shape', await sentBefore(t, { policy: { inputMark: () => ({ items: 0, hash: 7 }) } }), second],
    ['a mark that could not be made', await sentBefore(t, { policy: { inputMark: () => { throw new Error('no'); } } }), second], ['a bill above the bytes', await sentBefore(t, { billed: 1_000_000 }), second]];
  for (const [what, store, body] of cases) {
    const later = await processOn(t, store);
    assert.equal(await later.send(body), 200, what);
    assert.equal(later.asked[0].inputTokensMax, bytes(body), what);
  }
});

test("a request the cap refuses writes its input bound's line too", async (t) => {
  const later = await processOn(t, await sentBefore(t), { room: 100 });
  assert.notEqual(await later.send(second), 200);
  assert.deepEqual(later.bounds().map(({ bound, by, refused }) => ({ bound, by, refused })), [{ bound: 900 + bytes(adds.slice(0, 1)), by: 'recorded', refused: true }]);
});

// The marks of APIS.first written before records distinguished requests with a note.
const oldHashes = {
  Messages: 'oloxxcVFGYTxZrR2qFJhzn9eohG21/Bi97kWdZCvb74=',
  Responses: 'D4wpa13o9QDW68NSZu1LoXwhs+pbUF6CrkqHHaZJCPs=',
};
for (const [name, api] of Object.entries(APIS)) {
  const policy = {
    inputAfter: api.after, inputMark: api.mark, inputAfterMark: api.afterMark,
    addNote: (body, text) => ({ ...body, [api.list]: [...body[api.list], api.list === 'messages' ? { role: 'user', content: text } : says('developer', text)] }),
  };
  for (const kind of ['noted', 'legacy', 'plain']) {
    test(`${name}: a new process reads a ${kind} request safely`, async (t) => {
      const source = await sentBefore(t, { body: api.first, note: kind === 'noted' ? () => 'Finish.' : undefined, policy });
      const store = kind === 'legacy' ? await withMark(source, { items: 2, hash: oldHashes[name] }) : source;
      const later = await processOn(t, store, { policy });
      const body = grown(api, api.adds.slice(0, 1));
      assert.equal(await later.send(body), 200);
      assert.equal(later.asked[0].inputTokensMax, api.after({ body: api.first, inputTokens: 900 }, body));
      assert.equal(later.bounds()[0].by, 'recorded');
    });
  }

  const thinking = { type: 'thinking', thinking: 'Vérifier.', signature: 's'.repeat(120) };
  const hidden = { type: 'redacted_thinking', data: 'd'.repeat(240) };
  const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Résumé' }], encrypted_content: 'x'.repeat(480) };
  const large = 'x'.repeat(490_000);
  const messages = api.list === 'messages';
  const body = grown(api, messages ? [
    { role: 'assistant', content: [thinking, hidden, { type: 'tool_use', id: 't', name: 'lookup', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: large }] },
  ] : [reasoning, { type: 'function_call', call_id: 't', name: 'lookup', arguments: '{}' }, { type: 'function_call_output', call_id: 't', output: large }]);
  const more = api.adds.slice(0, 1);
  const next = { ...body, [api.list]: [...body[api.list], ...more] };
  const billed = 300_000;
  const base = billed + bytes(more) + (messages ? 0 : LOCAL_COUNT_MARGIN.perItem + LOCAL_COUNT_MARGIN.perRequest);
  const bound = base + (messages ? bytes(thinking) + bytes(hidden) : bytes(reasoning));

  test(`${name}: a fresh process sends the refused step at the exact raise after a noted request`, async (t) => {
    const store = memorySessionStore();
    let cap = 0.55;
    const model = { id: 'm', api: messages ? 'anthropic-messages' : 'openai-responses', price: { input: 1, output: 1 }, outputCeiling: 4096 };
    const judge = beforeRequestOf({ capUsd: () => cap, modelOf: () => model });
    let pause;
    const options = {
      billed, price: () => (billed + 10) / 1e6,
      policy: { ...policy, outputAsked: () => 4096, limitOutput: (body, n) => ({ ...body, [messages ? 'max_tokens' : 'max_output_tokens']: n }) },
      admit: async (request) => {
        const verdict = await judge(request);
        if (verdict.refuse) pause = verdict;
        return verdict;
      },
    };
    const notes = ['Finish.'];
    const first = await processOn(t, store, { ...options, note: () => notes.shift() });
    assert.equal(await first.send(body), 200);
    assert.equal(first.asked[0].noted, true);
    assert.equal(await first.send(next), 400);
    assert.equal(pause.code, 'spend_cap_reached');
    assert.equal(pause.forGood, false);
    assert.equal(first.bounds()[1].by, 'earlier');
    assert.equal(first.asked[1].inputTokensMax, bound);
    cap = pause.figures.leastCapUsd;
    const resumed = await processOn(t, store, options);
    const status = await resumed.send(next);
    const request = resumed.asked[0];
    t.diagnostic(`raise ${cap}, bytes ${bytes(next)}, expected ${bound}, resumed ${request.inputTokensMax}, status ${status}`);
    assert.equal((await judge({ ...request, inputTokensMax: bytes(next) })).code, 'spend_cap_reached');
    assert.equal(status, 200);
    assert.equal(request.inputTokensMax, bound);
    assert.equal(resumed.bounds()[0].by, 'recorded');
  });

  test(`${name}: a retry keeps the client's mark and records that the note went out`, async (t) => {
    const store = memorySessionStore();
    const first = await processOn(t, store, { policy, note: () => 'Finish.', billed, statuses: [503, 200] });
    assert.equal(await first.send(body), 503);
    assert.equal(await first.send(body), 200);
    const records = await store.read('chat:c');
    const marks = records.filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data.inputMark);
    const expected = { ...api.mark(body), noted: true };
    assert.deepEqual(marks, [expected, expected]);
  });

  test(`${name}: the mark reflects a note dropped at admission`, async (t) => {
    const store = await sentBefore(t, {
      body, policy, billed, note: () => 'Finish.',
      admit: () => ({ holdUsd: 1, withoutNote: true }),
    });
    const records = await store.read('chat:c');
    assert.deepEqual(records.find((r) => r.kind === RUNNER_RECORDS.request).data.inputMark, { ...api.mark(body), noted: false });
    const resumed = await processOn(t, store, { policy });
    assert.equal(await resumed.send(next), 200);
    assert.equal(resumed.asked[0].inputTokensMax, base);
  });

  test(`${name}: only an explicit false excludes shared reasoning on restart`, async (t) => {
    const source = await sentBefore(t, { body, policy, billed });
    const mark = api.mark(body);
    const records = await source.read('chat:c');
    assert.deepEqual(records.find((r) => r.kind === RUNNER_RECORDS.request).data.inputMark, { ...mark, noted: false });
    for (const noted of [false, true, undefined, null, 'false']) {
      const saved = noted === undefined ? mark : { ...mark, noted };
      assert.equal(api.afterMark({ mark: saved, inputTokens: billed }, next), noted === false ? base : bound);
      const store = await withMark(source, saved);
      const resumed = await processOn(t, store, { policy });
      assert.equal(await resumed.send(next), 200);
      assert.equal(resumed.asked[0].inputTokensMax, noted === false ? base : bound, JSON.stringify(noted));
      assert.equal(resumed.bounds()[0].by, 'recorded');
    }
  });
}

/** What a stand-in provider bills for a body: a token for every four bytes of all that bills input. */
const standIn = ({ max_tokens: _max, max_output_tokens: _out, stream: _stream, metadata: _meta, model: _model, ...billed }) => Math.ceil(bytes(billed) / 4);
const RECOVERY = '[Recovery] Your previous turn was interrupted. ';

for (const [name, api] of Object.entries(APIS)) {
  const messages = api.list === 'messages';
  const field = messages ? 'system' : 'instructions';
  const prompt = (text) => (messages ? [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] : text);
  const words = 'You look things up. '.repeat(400);
  // A history that is most of the request, as a run's is once it has read a few files.
  const history = messages ? { role: 'user', content: 'x'.repeat(100_000) } : says('user', 'x'.repeat(100_000));
  const before = { ...api.first, [field]: prompt(words), [api.list]: [...api.first[api.list], history] };
  const policy = { inputAfter: api.after, inputMark: api.mark, inputAfterMark: api.afterMark };
  const margin = messages ? 0 : LOCAL_COUNT_MARGIN.perItem + LOCAL_COUNT_MARGIN.perRequest;
  const addedOf = (items) => bytes(items) + (messages ? 0 : LOCAL_COUNT_MARGIN.perItem * items.length + LOCAL_COUNT_MARGIN.perRequest);
  const more = api.adds.slice(0, 1);
  const changed = (text, from = before) => ({ ...from, [field]: prompt(text), [api.list]: [...from[api.list], ...more] });
  const PROMPTS = {
    grown: RECOVERY + words, shrunk: 'Briefly.', replaced: 'Answer in French. '.repeat(900),
  };

  test(`${name}: under another system prompt the bound is the bill, the whole new prompt, and what is added, never below the bill`, async (t) => {
    const billed = standIn(before);
    const recorded = JSON.parse(JSON.stringify({ mark: api.mark(before), inputTokens: billed }));
    const { [field]: _prompt, ...without } = changed('');
    for (const [what, body] of [...Object.entries(PROMPTS).map(([what, text]) => [what, changed(text)]), ['dropped', without]]) {
      const figure = billed + (body[field] === undefined ? 0 : bytes(body[field])) + addedOf(more);
      assert.deepEqual(api.afterMark(recorded, body), { atMost: figure, promptChanged: true }, what);
      assert.ok(figure >= standIn(body), what);
      const later = await processOn(t, await sentBefore(t, { body: before, billed, policy }), { policy });
      assert.equal(await later.send(body), 200);
      assert.equal(later.asked[0].inputTokensMax, figure, what);
      assert.ok(figure < bytes(body), what);
      assert.equal(later.bounds()[0].by, 'recorded_prompt_changed', what);
    }
  });

  test(`${name}: a bill near the old body's bytes leaves the new request its bytes, never more`, async (t) => {
    const later = await processOn(t, await sentBefore(t, { body: before, billed: bytes(before), policy }), { policy });
    const body = changed(PROMPTS.grown);
    assert.equal(await later.send(body), 200);
    assert.equal(later.asked[0].inputTokensMax, bytes(body));
    assert.equal(later.bounds()[0].by, 'bytes');
  });

  test(`${name}: another prompt with a tool, the model or an earlier item changed, or a record from before, keeps the bytes`, async (t) => {
    const body = changed(PROMPTS.grown);
    const [one, ...rest] = body[api.list];
    const cases = {
      'one tool changed': { ...body, tools: [{ ...body.tools[0], name: 'search' }] },
      'another model': { ...body, model: 'n' },
      'an earlier item changed': { ...body, [api.list]: [{ ...one, role: 'other' }, ...rest] },
    };
    for (const [what, later] of Object.entries(cases)) {
      const process = await processOn(t, await sentBefore(t, { body: before, policy }), { policy });
      assert.equal(await process.send(later), 200, what);
      assert.equal(process.asked[0].inputTokensMax, bytes(later), what);
      // A request on another model than the session's writes no input bound line.
      assert.equal(process.bounds()[0]?.by, what === 'another model' ? undefined : 'bytes', what);
    }
    const { withoutPrompt: _without, ...old } = api.mark(before);
    const process = await processOn(t, await withMark(await sentBefore(t, { body: before, policy }), old), { policy });
    assert.equal(await process.send(body), 200);
    assert.equal(process.asked[0].inputTokensMax, bytes(body));
    assert.equal(process.bounds()[0].by, 'bytes');
  });

  test(`${name}: under another system prompt all of the shared thinking counts, with and without a note before`, async (t) => {
    const thought = messages
      ? { role: 'assistant', content: [{ type: 'thinking', thinking: 'Vérifier. '.repeat(100), signature: 's'.repeat(120) }, { type: 'redacted_thinking', data: 'd'.repeat(240) }] }
      : { type: 'reasoning', summary: [], encrypted_content: 'x'.repeat(480) };
    const thinking = messages ? bytes(thought.content[0]) + bytes(thought.content[1]) : bytes(thought);
    const shared = { ...before, [api.list]: [...before[api.list], thought] };
    const body = changed(PROMPTS.grown, shared);
    for (const noted of [false, true]) {
      const billed = standIn(shared);
      const noting = { ...policy, addNote: (sent, text) => ({ ...sent, [api.list]: [...sent[api.list], messages ? { role: 'user', content: text } : says('developer', text)] }) };
      const store = await sentBefore(t, { body: shared, billed, policy: noting, note: noted ? () => 'Finish.' : undefined });
      const later = await processOn(t, store, { policy });
      assert.equal(await later.send(body), 200);
      assert.equal(later.asked[0].inputTokensMax, billed + bytes(body[field]) + thinking + addedOf(more), `noted ${noted}`);
      assert.ok(later.asked[0].inputTokensMax >= standIn(body));
    }
  });

  test(`${name}: a mark under another prompt again, a second process later, is bounded by that process's bill`, async (t) => {
    const store = await sentBefore(t, { body: before, billed: 900, policy });
    const second = changed(`${RECOVERY}One call. ${words}`);
    assert.equal(await (await processOn(t, store, { billed: 3_000, policy })).send(second), 200);
    const third = await processOn(t, store, { policy });
    const body = changed(`${RECOVERY}Two calls. ${words}`, second);
    assert.equal(await third.send(body), 200);
    // The Responses item both now share is a reasoning item: under another prompt it counts again, at its bytes.
    assert.equal(third.asked[0].inputTokensMax, 3_000 + bytes(body[field]) + addedOf(more) + (messages ? 0 : bytes(more[0])));
    assert.equal(third.bounds()[0].by, 'recorded_prompt_changed');
  });

  test(`${name}: the record keeps counts and hashes of a request, never its words`, async (t) => {
    const records = await (await sentBefore(t, { body: before, policy })).read('chat:c');
    const mark = records.find((r) => r.kind === RUNNER_RECORDS.request).data.inputMark;
    assert.deepEqual(Object.fromEntries(Object.entries(mark).map(([key, value]) => [key, typeof value])), { items: 'number', hash: 'string', withoutPrompt: 'string', noted: 'boolean' });
    for (const hash of [mark.hash, mark.withoutPrompt]) assert.match(hash, /^[A-Za-z0-9+/]{43}=$/);
    assert.doesNotMatch(JSON.stringify(records), /You look things up|capital of France|xxxxxxxx/);
  });
}

// The run's cap as it prices a run whose host expects what was cached: the last request held 59,000 tokens, nearly all of
// them from the cache, and the replaced process's first is billed with all of them newly written.
test('Messages: a replaced process sets aside no less than a bill that writes the whole prompt to the cache again', async (t) => {
  const billed = 59_000;
  const rates = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
  const system = (text) => [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
  const words = 'You look things up. '.repeat(400);
  const before = { ...first, system: system(words), messages: [...first.messages, { role: 'user', content: 'x'.repeat(230_000) }] };
  const body = { ...before, system: system(RECOVERY + words), messages: [...before.messages, ...adds.slice(0, 1)] };
  const judge = beforeRequestOf({ capUsd: () => 10, capPricing: 'expected', modelOf: () => ({ id: 'm', api: 'anthropic-messages', price: rates, outputCeiling: 4_096 }) });
  const verdicts = [];
  const options = {
    billed, policy: { cachedAfter: messagesCachedAfter, outputAsked: () => 4_096, limitOutput: (sent, n) => ({ ...sent, max_tokens: n }) },
    admit: async (request) => { const verdict = await judge(request); verdicts.push(verdict); return verdict; },
  };
  const later = await processOn(t, await sentBefore(t, { ...options, body: before }), options);
  assert.equal(await later.send(body), 200);
  const request = later.asked[0];
  assert.equal(later.bounds()[0].by, 'recorded_prompt_changed');
  assert.equal(request.inputTokensCached, undefined);
  const written = billed + bytes(adds.slice(0, 1));
  assert.ok(request.inputTokensMax >= written && request.inputTokensMax < bytes(body), String(request.inputTokensMax));
  assert.ok(verdicts.at(-1).holdUsd >= (written * rates.cacheWrite + 4_096 * rates.output) / 1e6, String(verdicts.at(-1).holdUsd));
});

async function withMark(source, mark) {
  const records = await source.read('chat:c');
  records.find((r) => r.kind === RUNNER_RECORDS.request).data.inputMark = mark;
  const store = memorySessionStore();
  await (await store.open('chat:c')).append(records);
  return store;
}

/** What the host's note was asked with, request by request, on a new process that sends `bodies` over `store`'s journal. */
async function notesOf(t, store, bodies, options = {}) {
  const notes = [];
  const later = await processOn(t, store, { ...options, note: (_model, request) => void notes.push(request), policy: { cachedAfter: messagesCachedAfter, addNote: (body) => body, ...options.policy } });
  for (const body of bodies) assert.equal(await later.send(body), 200);
  return { notes, asked: later.asked, bounds: later.bounds };
}

test("a new process's first note is asked with the cache the recorded answer left, its admission with none, and its next request with its own", async (t) => {
  const sentAt = Date.now();
  const { notes, asked } = await notesOf(t, await sentBefore(t), [second, grown(APIS.Messages, [...adds.slice(0, 1), { role: 'assistant', content: 'Madrid.' }])]);
  assert.equal(notes[0].cachedByRecord.tokens, 896, "the last answer's cache read and write");
  const left = notes[0].cachedByRecord.until - sentAt;
  assert.ok(left > CACHE_WARM_MS - 60_000 && left <= CACHE_WARM_MS + 5_000, `cold in ${left} ms`);
  assert.equal(notes[0].inputTokensCached, undefined);
  assert.deepEqual([asked[0].inputTokensCached, asked[0].cachedByRecord], [undefined, undefined], 'the admission holds it as if nothing were cached');
  assert.equal(notes[1].cachedByRecord, undefined);
  assert.equal(notes[1].inputTokensCached, 896, 'its own answer, from then on');
});

test("after an answer whose request carried the host's note, a new process's first note is asked with what that answer read alone", async (t) => {
  const noting = { usageOf: () => ({ input: 4, output: 10, cacheRead: 600, cacheWrite: 296 }), addNote: (body, note) => ({ ...body, messages: [...body.messages, { role: 'user', content: note }] }) };
  const { notes } = await notesOf(t, await sentBefore(t, { note: () => 'Finish.', policy: noting }), [second]);
  assert.equal(notes[0].cachedByRecord.tokens, 600);
});

test('no cache is expected from the records for another prefix, another model, a prompt that changed, no mark, a policy that expects none, or an answer too old', async (t) => {
  const edited = { ...second, messages: [{ role: 'user', content: 'Summed up.' }, ...second.messages.slice(1)] };
  const cases = [['nothing recorded', memorySessionStore(), second], ['summed up', await sentBefore(t), edited], ['another model', await sentBefore(t, { body: { ...first, model: 'n' } }), second],
    ['another prompt', await sentBefore(t), { ...second, system: [{ type: 'text', text: 'You are brief.' }] }], ['no mark on the record', await sentBefore(t, { policy: { inputMark: undefined } }), second],
    ['a policy that expects none', await sentBefore(t), second, { cachedAfter: undefined }]];
  for (const [what, store, body, policy] of cases) assert.equal((await notesOf(t, store, [body], { policy })).notes[0].cachedByRecord, undefined, what);
  const store = await sentBefore(t);
  const wall = Date.now;
  t.mock.method(Date, 'now', () => wall() + CACHE_WARM_MS);
  const old = await notesOf(t, store, [second]);
  assert.equal(old.notes[0].cachedByRecord, undefined, 'past its warm time');
  assert.equal(old.bounds()[0].by, 'recorded', 'its bound still reads the bill');
});
