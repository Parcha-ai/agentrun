// A new process of Goose's, Grok's, Muse's or agy's proxy bounds its first request by the last bill the session's records
// hold, where that request carries the recorded one whole and unchanged: after a runner is replaced in a turn, at a later
// message and after a raise. Anything else keeps the byte bound. Each proxy from its factory, on the kernel's booking
// and cap, over one journal; the provider is a fake origin that bills by what it is sent. No binary, no model.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { agyToolName, geminiProxy, gooseProxy, GROK_PROXY_ENV, grokProxy, museProxy } from '@parcha/agentrun-harness-acp';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { fakeResponses } from './fake-responses.mjs';
import { fakeEvents, fakeRecipe, openSession, scratch, tool } from './helpers.mjs';

// Every request here comes from this test's own process or its fake agent, never the program named: the peer check is off.
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';

const PROVIDER_KEY = 'provider-key-the-agent-never-holds';
/** $3 in, $15 out per million tokens; a token not read from the cache may cost the cache-write rate. */
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const price = (_model, u) => (u.input * RATES.input + u.output * RATES.output + (u.cacheRead ?? 0) * RATES.cacheRead + (u.cacheWrite ?? 0) * RATES.cacheWrite) / 1e6;
const capModel = (api) => (id) => ({ id, api, price: RATES, outputCeiling: 128_000, reasoning: true });

const RECORDED = (file) => JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'));
const GROK = RECORDED('grok-requests.json').turn;
const MUSE = RECORDED('muse-requests.json').mainFirst;

const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
/** A long first prompt: its bytes are four times what the stand-in bills for them. */
const PROMPT = `Read these notes and echo them back. ${'note '.repeat(120_000)}`;
const RECOVERY = '[Recovery] The run was interrupted and has started again. Go on.';

/** What the stand-in bills a request as input: its text at 4 bytes a token, and 200 for each picture. */
const billOf = (body) => {
  const sent = JSON.stringify(body);
  return Math.ceil(Buffer.byteLength(sent.replaceAll(PICTURE, ''), 'utf8') / 4) + 200 * (sent.split(PICTURE).length - 1);
};

/** The Messages usage for `body`: all of it read as input, or (`fresh`) all but a few tokens written to the cache. */
const messagesUsage = (fresh) => (body) => (fresh.on
  ? { input_tokens: 4, cache_creation_input_tokens: billOf(body) - 4, output_tokens: 100 }
  : { input_tokens: billOf(body), output_tokens: 100 });

/** The turns of a Messages conversation, as the program that sends them writes them. */
const messagesTurns = (toolName, toolInput) => ({
  prompt: (words) => [{ role: 'user', content: [{ type: 'text', text: words }] }],
  step: (n, picture) => [
    { role: 'assistant', content: [{ type: 'thinking', thinking: `I will echo, step ${n}. `.repeat(40), signature: `sig-${n}` }, { type: 'tool_use', id: `toolu_${n}`, name: toolName, input: toolInput(n) }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${n}`, content: [{ type: 'text', text: `ECHO:${n}` }, ...(picture ? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PICTURE } }] : [])] }] },
  ],
  answer: (words) => [{ role: 'assistant', content: [{ type: 'text', text: words }] }],
});

/** Each program: its proxy, a request of its conversation `history`, how it is sent, its stand-in provider, and the same
 *  request with something changed that its record must not read as carried whole. */
const PROGRAMS = {
  Goose: {
    api: 'anthropic-messages', model: 'claude-sonnet-5-5', other: 'claude-opus-5-5',
    turns: messagesTurns('agentrun__echo', (n) => ({ text: `${n}` })),
    body: (history, model) => ({
      model, max_tokens: 32_000, stream: true, thinking: { type: 'adaptive' },
      system: [{ type: 'text', text: 'You are goose.', cache_control: { type: 'ephemeral' } }],
      messages: history,
      tools: [{ name: 'agentrun__echo', description: 'Echo.', input_schema: { type: 'object', properties: {} } }],
    }),
    changedTool: (body) => ({ ...body, tools: [{ ...body.tools[0], description: 'Echo the text.' }] }),
    edit: (history) => [{ role: 'user', content: [{ type: 'text', text: `${PROMPT} And one more.` }] }, ...history.slice(1)],
    origin: (fresh) => fakeAnthropic({ usage: messagesUsage(fresh), step: () => ({ text: 'ok' }) }),
    async open(origin, model, session, log) {
      const proxy = await gooseProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log })(session);
      return { proxy, url: `${proxy.env.ANTHROPIC_HOST}/v1/messages`, headers: { 'x-api-key': proxy.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' } };
    },
  },
  Grok: {
    api: 'anthropic-messages', model: 'grok-4.7', other: 'grok-4.8',
    turns: messagesTurns('CallMcpTool', (n) => ({ server: 'agentrun', toolName: 'echo', description: 'Echo the text', arguments: { text: `${n}` } })),
    body: (history, model) => ({ ...structuredClone(GROK.body), model, messages: history }),
    changedTool: (body) => ({ ...body, tools: body.tools.map((each, n) => (n ? each : { ...each, description: `${each.description} More.` })) }),
    edit: (history) => [{ role: 'user', content: [{ type: 'text', text: `${PROMPT} And one more.` }] }, ...history.slice(1)],
    origin: (fresh) => fakeAnthropic({ usage: messagesUsage(fresh), step: () => ({ text: 'ok' }) }),
    async open(origin, model, session, log) {
      const proxy = await grokProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log, caller: async () => undefined })(session);
      const key = proxy.env[GROK_PROXY_ENV.key];
      const headers = Object.fromEntries(Object.entries(GROK.headers).map(([name, value]) => [name, value.replace('<key>', key).replace('<model>', model)]));
      return { proxy, url: `${proxy.env[GROK_PROXY_ENV.url]}/messages`, headers };
    },
  },
  Muse: {
    api: 'openai-responses', model: 'muse-spark-1.3', other: 'muse-spark-1.4',
    turns: {
      prompt: (words) => [{ type: 'message', role: 'user', content: words }],
      step: (n, picture) => [
        { type: 'reasoning', id: `rs_${n}`, summary: [], encrypted_content: 'gAAAA'.repeat(200) },
        { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: 'mcp__agentrun.echo', arguments: `{"text":"${n}"}` },
        { type: 'function_call_output', call_id: `call_${n}`, output: picture ? [{ type: 'input_text', text: `ECHO:${n}` }, { type: 'input_image', image_url: `data:image/png;base64,${PICTURE}` }] : `ECHO:${n}` },
      ],
      answer: (words) => [{ type: 'message', role: 'assistant', content: words }],
    },
    body: (history, model) => ({ ...structuredClone(MUSE.body), model, input: history }),
    changedTool: (body) => ({ ...body, tools: body.tools.map((space) => ({ ...space, tools: space.tools.map((each) => ({ ...each, description: 'Echo the text.' })) })) }),
    edit: (history) => [{ type: 'message', role: 'user', content: `${PROMPT} And one more.` }, ...history.slice(1)],
    origin: (fresh) => fakeResponses({ step: () => ({ text: 'ok' }), usage: (body) => ({ input_tokens: billOf(body), output_tokens: 100, input_tokens_details: { cached_tokens: 0, ...(fresh.on ? { cache_write_tokens: billOf(body) - 4 } : {}) }, output_tokens_details: { reasoning_tokens: 20 } }) }),
    async open(origin, model, session, log) {
      const proxy = await museProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log })(session);
      return { proxy, url: `${proxy.baseUrl}/responses`, headers: { ...MUSE.headers, authorization: `Bearer ${proxy.env.META_API_KEY}` } };
    },
  },
  agy: {
    api: 'gemini-generate', model: 'gemini-4-neon', other: 'gemini-4-argon',
    turns: {
      prompt: (words) => [{ role: 'user', parts: [{ text: words }] }],
      step: (n, picture) => [
        { role: 'model', parts: [{ text: `I will echo, step ${n}. `.repeat(40), thought: true }, { functionCall: { id: `call_${n}`, name: agyToolName('echo', 'agentrun'), args: { text: `${n}` } }, thoughtSignature: 'c2lnbmF0dXJl'.repeat(100) }] },
        { role: 'user', parts: [{ functionResponse: { id: `call_${n}`, name: agyToolName('echo', 'agentrun'), response: { output: `ECHO:${n}` }, ...(picture ? { parts: [{ inlineData: { mimeType: 'image/png', data: PICTURE } }] } : {}) } }] },
      ],
      answer: (words) => [{ role: 'model', parts: [{ text: words }] }],
    },
    body: (history) => ({
      contents: history,
      systemInstruction: { parts: [{ text: 'You are agy.' }] },
      generationConfig: { maxOutputTokens: 65_535 },
      tools: [{ functionDeclarations: [{ name: agyToolName('echo', 'agentrun'), description: 'Echo.', parameters: { type: 'OBJECT', properties: {} } }] }],
    }),
    changedTool: (body) => ({ ...body, tools: [{ functionDeclarations: [{ ...body.tools[0].functionDeclarations[0], description: 'Echo the text.' }] }] }),
    edit: (history) => [{ role: 'user', parts: [{ text: `${PROMPT} And one more.` }] }, ...history.slice(1)],
    // Gemini writes no cache of its own: every token it bills here is input.
    origin: async () => geminiOrigin(),
    async open(origin, model, session, log) {
      const proxy = await geminiProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log, fetch: origin.fetch })(session);
      return { proxy, url: `${proxy.env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/${model}:streamGenerateContent?alt=sse`, headers: { 'x-goog-api-key': proxy.env.GEMINI_API_KEY } };
    },
  },
};

/** A Gemini origin as the proxy's fetch: it bills the request's text and pictures (not the copy of them in `input`, which
 *  the proxy adds for a gateway that counts and drops it), and answers one stream. */
function geminiOrigin() {
  return {
    url: 'https://gateway.example',
    fetch: async (_url, init) => {
      const { input: _counted, ...body } = JSON.parse(String(init.body));
      const n = billOf(body);
      const answer = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: n, candidatesTokenCount: 100, totalTokenCount: n + 100 } };
      return new Response(`data: ${JSON.stringify(answer)}\r\n\r\n`, { headers: { 'content-type': 'text/event-stream' } });
    },
    close: () => {},
  };
}

/** `booking`'s model port, each admission it is asked for kept in `asks`. */
const watched = (booking, asks) => new Proxy(booking.models, {
  get: (target, name) => (name === 'beforeRequest' ? (request) => { asks.push(request); return target.beforeRequest(request); } : typeof target[name] === 'function' ? target[name].bind(target) : target[name]),
});

/** One process of `program` over `store`'s journal, its run capped at `cap`. */
async function processOf(t, program, store, { cap = 100, model = program.model, fresh = { on: false } } = {}) {
  const origin = await program.origin(fresh);
  const writer = await store.open('s1');
  const booking = await modelPortFor(writer, {
    key: 's1',
    beforeRequest: beforeRequestOf({ capUsd: () => cap, modelOf: capModel(program.api) }),
    stop: (_reason, message) => new Error(message),
  });
  const asks = [];
  const bounds = [];
  const log = (message, fields) => { if (/input bound$/.test(message)) bounds.push(fields); };
  const { proxy, url, headers } = await program.open(origin, model, { models: watched(booking, asks), tools: ['echo'], halt: () => {} }, log);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await proxy.close();
    await origin.close();
  };
  t.after(close);
  const send = async (history, change = (body) => body) => {
    const answer = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(change(program.body(history, model))) });
    return { status: answer.status, text: await answer.text() };
  };
  return { asks, bounds, send, close, booking, writer };
}

/** A turn's three billed requests in one process: the prompt, then a tool step's, then another's. The history the third
 *  carried. */
async function threeRequests(program, process) {
  const { prompt, step } = program.turns;
  let history = prompt(PROMPT);
  for (let n = 1; n <= 3; n++) {
    const answer = await process.send(history);
    assert.equal(answer.status, 200, answer.text);
    if (n < 3) history = [...history, ...step(n, n === 1)];
  }
  return history;
}

/** What the next process's first request carries: after a replacement in the turn, or after the turn ended. */
const replaced = (program, history) => [...history, ...program.turns.step(3), ...program.turns.prompt(RECOVERY)];
const followedUp = (program, history) => [...history, ...program.turns.answer('All three echoed.'), ...program.turns.prompt('And once more.')];

/** The input bound `history` has in a process whose records hold nothing: its bytes, as the policy measures them. */
async function byteBound(t, program, history, { model, change } = {}) {
  const alone = await processOf(t, program, memorySessionStore(), { model });
  assert.equal((await alone.send(history, change)).status, 200);
  await alone.close();
  return alone.asks[0].inputTokensMax;
}

/** Every record of the journal, each request's with its turn's cost. */
async function booked(store) {
  const records = await store.read('s1');
  const requests = records.filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data);
  const turns = new Map(records.filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => [r.data.turn, r.data]));
  return requests.map((request) => ({ ...request, usd: turns.get(request.turn)?.usd, billed: turns.get(request.turn)?.usage }));
}

/** A cap the first request's bytes fit, that three bills leave too little of for another request at its bytes. */
const CAP = 3.2;

for (const [name, program] of Object.entries(PROGRAMS)) {
  test(`${name}: replaced in the middle of a turn, the next request is bounded by the record and goes out, and the run ends under its cap`, async (t) => {
    const store = memorySessionStore();
    const first = await processOf(t, program, store, { cap: CAP });
    const history = await threeRequests(program, first);
    await first.close();
    // The provider bills all of the new process's input as newly written: nothing of it is read from a cache.
    const later = await processOf(t, program, store, { cap: CAP, fresh: { on: true } });
    const next = replaced(program, history);
    const answer = await later.send(next);
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(later.bounds.map(({ by }) => by), ['recorded']);
    const [ask] = later.asks;
    assert.equal(ask.inputTokensCached, undefined, 'none of it priced as cached');
    const records = await booked(store);
    const last = records.at(-1);
    const paid = last.billed.input + last.billed.cacheRead + (last.billed.cacheWrite ?? 0);
    assert.ok(ask.inputTokensMax >= paid, `bound ${ask.inputTokensMax} under billed ${paid}`);
    assert.ok(last.heldUsd >= last.usd, `set aside ${last.heldUsd} under the cost ${last.usd}`);
    assert.ok(later.booking.spentUsd() <= CAP, `spent ${later.booking.spentUsd()}`);
    assert.ok(ask.inputTokensMax < (await byteBound(t, program, next)) / 2);
  });

  test(`${name}: the turn ended and the process gone, a second message is bounded by the record and goes out`, async (t) => {
    const store = memorySessionStore();
    const first = await processOf(t, program, store, { cap: CAP });
    const history = await threeRequests(program, first);
    await first.close();
    const later = await processOf(t, program, store, { cap: CAP });
    const answer = await later.send(followedUp(program, history));
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(later.bounds.map(({ by }) => by), ['recorded']);
  });

  test(`${name}: after a rest at the cap and a raise, a new process sends the request at the last bill`, async (t) => {
    const store = memorySessionStore();
    const first = await processOf(t, program, store, { cap: CAP });
    const history = await threeRequests(program, first);
    await first.close();
    const next = followedUp(program, history);
    // Less than the next request's input alone: it is refused, and the run rests.
    const spent = first.booking.spentUsd();
    const rested = await processOf(t, program, store, { cap: spent + 0.05 });
    assert.notEqual((await rested.send(next)).status, 200);
    await rested.close();
    // The raise holds the request at the last bill, never at its bytes.
    const raised = await processOf(t, program, store, { cap: spent + 1 });
    const answer = await raised.send(next);
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(raised.bounds.map(({ by }) => by), ['recorded']);
    assert.ok(raised.booking.spentUsd() <= spent + 1);
  });

  test(`${name}: the process gone before a bill was in the record: the next request is bounded by its bytes, never under its bill`, async (t) => {
    const store = memorySessionStore();
    const first = await processOf(t, program, store);
    const history = await threeRequests(program, first);
    await first.close();
    const unbilled = memorySessionStore();
    const billing = [RUNNER_RECORDS.request, RUNNER_RECORDS.turn];
    await (await unbilled.open('s1')).append((await store.read('s1')).filter(({ kind }) => !billing.includes(kind)).map(({ kind, data }) => ({ kind, data })));
    const later = await processOf(t, program, unbilled);
    const answer = await later.send(replaced(program, history));
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(later.bounds.map(({ by }) => by), ['bytes']);
    const { billed } = (await booked(unbilled)).at(-1);
    const paid = billed.input + billed.cacheRead + (billed.cacheWrite ?? 0);
    assert.ok(later.asks[0].inputTokensMax >= paid, `bound ${later.asks[0].inputTokensMax} under billed ${paid}`);
  });

  test(`${name}: an earlier message, a tool or the model changed: the request keeps its byte bound`, async (t) => {
    const store = memorySessionStore();
    const first = await processOf(t, program, store);
    const history = await threeRequests(program, first);
    await first.close();
    const next = replaced(program, history);
    const cases = [
      ['an earlier message', program.edit(next), {}],
      ['a tool', next, { change: program.changedTool }],
      ['the model', next, { model: program.other }],
    ];
    for (const [what, sent, { model, change }] of cases) {
      // Each on the journal as the first process left it.
      const copy = memorySessionStore();
      await (await copy.open('s1')).append((await store.read('s1')).map(({ kind, data }) => ({ kind, data })));
      const later = await processOf(t, program, copy, { model });
      const answer = await later.send(sent, change);
      assert.equal(answer.status, 200, `${what}: ${answer.text}`);
      assert.deepEqual(later.bounds.map(({ by }) => by), ['bytes'], what);
      assert.equal(later.asks[0].inputTokensMax, await byteBound(t, program, sent, { model, change }), what);
    }
  });

  test(`${name}: what is recorded of a request's body is a count and hashes, never its text`, async (t) => {
    const store = memorySessionStore();
    const first = await processOf(t, program, store);
    await threeRequests(program, first);
    const records = await booked(store);
    assert.equal(records.length, 3);
    for (const { inputMark } of records) {
      const { items, noted, ...hashes } = inputMark;
      assert.ok(Number.isSafeInteger(items) && items > 0);
      assert.equal(noted, false);
      assert.ok(Object.keys(hashes).includes('hash'));
      for (const [key, hash] of Object.entries(hashes)) assert.match(hash, /^[A-Za-z0-9+/]{43}=$/, key);
    }
    assert.doesNotMatch(JSON.stringify(await store.read('s1')), /note note|ECHO:|You are |I will echo/);
  });
}

/** A turn's requests through the host itself, the fake agent sending its session's conversation as a real one does. */
const HOSTED = {
  Goose: { style: 'goose', api: 'anthropic', program: PROGRAMS.Goose, proxy: (origin, model, log) => gooseProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log }) },
  agy: { style: 'antigravity', api: 'gemini', program: PROGRAMS.agy, proxy: (origin, model, log) => geminiProxy({ model, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log, fetch: origin.fetch }) },
};

for (const [name, { style, api, program, proxy }] of Object.entries(HOSTED)) {
  /** A claim of the run on `store`: a new agent process and a new proxy, on the journal's booking. */
  const claimOn = (t, dir, store, script, recipe = {}) => async () => {
    const origin = await program.origin({ on: false });
    t.after(() => origin.close());
    const writer = await store.open('s1');
    const booking = await modelPortFor(writer, { key: 's1', beforeRequest: beforeRequestOf({ capUsd: () => 100, modelOf: capModel(program.api) }) });
    const bounds = [];
    const logs = [];
    const log = (message, fields) => { if (/input bound$/.test(message)) bounds.push(fields.by); };
    const agent = fakeRecipe(dir, { style, script, countFile: `${dir}/events.jsonl` }, { billing: { kind: 'proxy' }, ...recipe });
    const opened = await openSession(t, agent, { store, writer, models: booking.models, sessionsDir: `${dir}/sessions`, tools: [tool('echo', () => 'ok')], gate: async () => 'allow', options: { proxy: proxy(origin, program.model, log), log: (message) => logs.push(message) } });
    return { ...opened, bounds, logs, agent };
  };
  const ask = { modelRequest: { api, model: program.model, tools: ['echo'], history: true } };
  const say = async (session, words) => {
    await session.send(words);
    const end = await session.turnEnd();
    await session.close();
    assert.equal(end.status, 'completed', end.error);
  };
  const statuses = (claim) => fakeEvents(claim.agent).filter((e) => e.type === 'modelRequest').map((e) => e.status);

  // A loaded session goes on after the two steps it holds; a new one after the answer its note quotes.
  const done = { say: 'done' };
  for (const [how, recipe, after, by] of [['loads its session', {}, [done, done, ask, done], 'recorded'], ['cannot load its session and starts a new one', { state: [] }, [done, ask, done], 'bytes']]) {
    test(`${name}: the next message's process ${how}: its first request's bound is by ${by === 'bytes' ? 'its bytes' : 'the record'}`, { timeout: 60_000 }, async (t) => {
      const dir = scratch();
      const store = memorySessionStore();
      const first = await claimOn(t, dir, store, [ask, { say: 'one' }], recipe)();
      await say(first.session, PROMPT);
      const second = await claimOn(t, dir, store, after, recipe)();
      await say(second.session, 'And once more.');
      assert.deepEqual(statuses(second), [200, 200]);
      assert.deepEqual(second.bounds, [by]);
      assert.equal(second.logs.some((message) => /did not load its session/.test(message)), by === 'bytes');
    });
  }

  test(`${name}: replaced in a turn after a tool call, the loaded session's first request is bounded by the record`, { timeout: 60_000 }, async (t) => {
    const dir = scratch();
    const store = memorySessionStore();
    const call = { call: { tool: 'echo', args: {} } };
    const first = await claimOn(t, dir, store, [ask, call, { hang: true }])();
    await first.session.send(PROMPT);
    const events = () => fakeEvents(first.agent);
    for (let tries = 0; !events().some((e) => e.type === 'hang') && tries < 800; tries++) await new Promise((resolve) => setTimeout(resolve, 25));
    // Until the record holds the session as it stands after the call: one that died earlier loads a step further back, and
    // its first request goes by its bytes.
    const saved = async () => {
      const kinds = (await store.read('s1')).map(({ kind }) => kind);
      return kinds.includes('kernel.blob') && kinds.lastIndexOf('kernel.end') > kinds.lastIndexOf('kernel.blob');
    };
    for (let tries = 0; !(await saved()) && tries < 800; tries++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(await saved(), 'the session was never saved');
    first.stop(new Error('the runner died'));
    await first.session.turnEnd().catch(() => undefined);
    const second = await claimOn(t, dir, store, [ask, call, ask, { say: 'done' }])();
    assert.equal(second.session.state, 'open_turn');
    await second.session.recover();
    const end = await second.session.turnEnd();
    assert.equal(end.status, 'completed', end.error);
    assert.equal(fakeEvents(second.agent).filter((e) => e.type === 'load').length, 1, 'it loaded the session');
    assert.deepEqual(second.bounds, ['recorded']);
  });
}
