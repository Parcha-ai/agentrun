// Grok Build's model proxy, driven with the requests Grok 2.0.25 sent behind a recording origin (fixtures/grok-requests.json:
// its headers and bodies, with the vendor's prompt and tool texts and every id replaced by stand-ins), on the kernel's
// booking: what reaches the provider, what is answered here, what is refused, what an answer may ask Grok to run, and how
// each paid request is booked and capped. No binary, no model: the provider is the fake origin.
import { estimatedTokens } from '@parcha/agentrun-kernel/host';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { startModelProxy, streamErrorOf } from '@parcha/agentrun-kernel/host';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { acpAdapter, applyGrok, checkGrokCalls, goosePolicy, GROK_COMPACTION, GROK_EVENT_CAP, GROK_MCP_TOOLS, GROK_PROXY_ENV, GROK_REFUSED_TOOL, GROK_SOCKETS, GROK_SPOKEN_BYTES, GROK_SUMMARY_AGAIN, GROK_SUMMARY_UNFINISHED, GROK_UNREAD_TOOL, grokCallAllowed, grokPolicy, grokProxy, grokSideCall, grokSpoken, grokToolCheck, grokUsage } from '@parcha/agentrun-harness-acp';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { fakeEvents, fakeRecipe, openSession, scratch, tool, until } from './helpers.mjs';

// Every request here but the peer case's comes from this test's own process, never Grok's: the peer check is off for
// them, and enforced for that case alone.
const PEER_CHECK_ENV = 'AGENTRUN_MODEL_PROXY_PEER_CHECK';
process.env[PEER_CHECK_ENV] = 'off';

const MODEL = 'grok-4.7';
const PROVIDER_KEY = 'provider-key-the-agent-never-holds';
const RECORDED = JSON.parse(readFileSync(new URL('./fixtures/grok-requests.json', import.meta.url), 'utf8'));
// The last step of a turn of seven tool steps and a second turn, as Grok sent it (fixtures/grok-long-turn.json, its texts
// and ids replaced by stand-ins in the same way): thinking, redacted thinking, a picture, an error, two calls side by
// side, two refused calls and their "Tool not found" results, and Grok's rolling cache marks.
const LONG = JSON.parse(readFileSync(new URL('./fixtures/grok-long-turn.json', import.meta.url), 'utf8')).longTurn;
const CALLER = fileURLToPath(new URL('./fixtures/peer-caller.cjs', import.meta.url));
/** $3 in, $15 out per million tokens. */
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const price = (_model, u) => (u.input * RATES.input + u.output * RATES.output + u.cacheRead * RATES.cacheRead + (u.cacheWrite ?? 0) * RATES.cacheWrite) / 1e6;

/** A recorded request's body, its model the session's, with `extra` over it. */
const recorded = (name, extra = {}) => ({ ...structuredClone(RECORDED[name].body), model: MODEL, ...extra });
/** A recorded request's headers, with the session's key where Grok put its key. */
const headersOf = (name, key, extra = {}) => {
  const out = {};
  for (const [k, v] of Object.entries(RECORDED[name].headers)) out[k] = v.replace('<key>', key).replace('<model>', MODEL);
  return { ...out, ...extra };
};
const CALL = (input) => ({ tool: 'CallMcpTool', input: { server: 'agentrun', toolName: 'echo', description: 'Echo the text', arguments: { text: 'hi' }, ...input } });

/** A proxy from the factory, on a booking of the session's own records, its origin the fake answering by `step`. */
async function started(t, { cap, usage, step, caller, raw, stallMs, said, listing, cutRequest } = {}) {
  const origin = await fakeAnthropic({ ...(usage ? { usage } : {}), ...(step ? { step } : {}) });
  t.after(() => origin.close());
  const writer = await memorySessionStore().open('s1');
  const ends = [];
  const requestEnds = [];
  const booking = await modelPortFor(writer, {
    key: 's1',
    cutRequest,
    ...(cap === undefined ? {} : { beforeRequest: beforeRequestOf({ capUsd: () => cap, modelOf: (id) => ({ id, api: 'anthropic-messages', price: RATES, outputCeiling: 128000, reasoning: true }) }) }),
    onEvent: (event) => {
      if (event.type !== 'request_end') return;
      ends.push(event.usage);
      requestEnds.push(event);
    },
  });
  const halted = [];
  const logged = [];
  const factory = grokProxy({ model: MODEL, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log: (message, fields) => logged.push([message, fields]), caller: caller ?? (async () => undefined) });
  // `raw`: the same policy on the kernel's proxy with no stream check, which reads the provider's stream as it came.
  // `stallMs`: the kernel's proxy with that stall bound, the check on it as the factory puts it (unless `raw`).
  const proxy = raw || stallMs ? await rawProxy(origin, booking, { check: !raw, stallMs }) : await factory({ models: booking.models, tools: listing?.map((row) => row.name) ?? ['echo'], listing, halt: (reason) => halted.push(reason), ...(said ? { said } : {}) });
  t.after(() => proxy.close());
  const url = proxy.env[GROK_PROXY_ENV.url];
  const key = proxy.env[GROK_PROXY_ENV.key];
  const post = (body, headers = headersOf('turn', key)) => fetch(`${url}/messages`, { method: 'POST', headers, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { origin, writer, booking, ends, requestEnds, halted, logged, proxy, url, key, post };
}

/** Grok's policy on the kernel's proxy, its answers unchecked (or checked, `check`), at the stall bound `stallMs`. */
async function rawProxy(origin, booking, { check, stallMs } = {}) {
  const server = await startModelProxy({ policy: grokPolicy({ model: MODEL, tools: ['echo'], server: 'agentrun' }), hooks: booking.models, model: MODEL, origin: origin.url, credential: async () => PROVIDER_KEY, price, ...(check ? { fetch: checkGrokCalls({ server: 'agentrun', tools: new Set(['echo']) }, () => {}) } : {}), ...(stallMs ? { stallMs } : {}) }, 'k'.repeat(43));
  return { env: { [GROK_PROXY_ENV.url]: `${server.url}/v1`, [GROK_PROXY_ENV.key]: server.key }, close: () => server.close() };
}

/** Grok's recorded step as the `n`th of its session, each a step of its own of the same size. */
const stepNo = (n) => {
  const body = recorded('turn');
  body.messages.at(-1).content.push({ type: 'text', text: `step ${String(n).padStart(4, '0')}` });
  return body;
};
/** One answer through a proxy as Grok reads it, and its booking: `left` when Grok left once it read `leaveAt`, `broken`
 *  when the answer broke, else its status; how it ended, its usage as booked, and what the cap counted for it. */
async function answerOnce(s, leaveAt) {
  const before = s.booking.spentUsd() ?? 0;
  const count = s.requestEnds.length;
  const leave = new AbortController();
  let outcome;
  let text = '';
  try {
    const response = await fetch(`${s.url}/messages`, { method: 'POST', headers: headersOf('turn', s.key), body: JSON.stringify(stepNo(count)), signal: leave.signal });
    const decoder = new TextDecoder();
    for await (const piece of response.body) {
      text += decoder.decode(piece, { stream: true });
      if (leaveAt && text.includes(leaveAt)) {
        leave.abort();
        break;
      }
    }
    outcome = leave.signal.aborted ? 'left' : String(response.status);
  } catch {
    outcome = leave.signal.aborted ? 'left' : 'broken';
  }
  for (let waited = 0; s.requestEnds.length === count; waited += 5) {
    if (waited > 5000) throw new Error('the request was never booked');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const { ended, usage } = s.requestEnds.at(-1);
  return { outcome, ended, usage, booked: (s.booking.spentUsd() ?? NaN) - before, text };
}

/** The tool calls a Messages stream hands its client: each block's name and its input, parsed from its pieces. */
function callsIn(text) {
  const events = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const calls = new Map();
  for (const e of events) {
    if (e.type === 'content_block_start' && e.content_block.type === 'tool_use') calls.set(e.index, { name: e.content_block.name, json: '' });
    if (e.type === 'content_block_delta' && e.delta.type === 'input_json_delta') calls.get(e.index).json += e.delta.partial_json;
  }
  return [...calls.values()].map((c) => ({ name: c.name, input: c.json ? JSON.parse(c.json) : {} }));
}

test('each Grok process is pointed at its proxy by the two variables its model table reads, plain http on loopback and the session\'s own key, and given its agent host\'s socket', async (t) => {
  const { proxy, key } = await started(t);
  assert.deepEqual(Object.keys(proxy.env).sort(), Object.values(GROK_PROXY_ENV).sort());
  assert.match(proxy.env[GROK_PROXY_ENV.url], /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.notEqual(key, PROVIDER_KEY);
  assert.ok(key.length >= 32);
});

test('GET /v1/models, as Grok sends it (its key as a bearer token only), is answered here with the run\'s model alone and never reaches the provider or the booking', async (t) => {
  const { origin, url, key, booking } = await started(t);
  const listed = await fetch(`${url}/models`, { headers: headersOf('models', key) });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).data.map((m) => m.id), [MODEL]);
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${PROVIDER_KEY}` }, { 'x-api-key': 'wrong' }]) assert.equal((await fetch(`${url}/models`, { headers })).status, 401);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
});

test("a turn's step reaches the provider with its credential and the API's version only, offering Grok's two MCP tools, and is booked once at the host's price", async (t) => {
  const { origin, post, booking, ends, writer } = await started(t);
  const answer = await post(recorded('turn'));
  assert.equal(answer.status, 200, answer.text);
  const [sent] = origin.messages();
  assert.equal(sent.headers['x-api-key'], PROVIDER_KEY);
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent.headers.authorization, undefined, "Grok's bearer copy of the session's key stays here");
  assert.deepEqual(Object.keys(sent.headers).filter((h) => h.startsWith('x-grok') || h === 'x-request-id' || h === 'x-xai-token-auth'), [], "Grok's own ids and client headers stay here");
  assert.deepEqual(sent.body.tools.map((tool) => tool.name), GROK_MCP_TOOLS);
  assert.equal(sent.body.model, MODEL);
  assert.deepEqual(sent.body.messages, recorded('turn').messages, 'the conversation, its tool call and result included, goes as Grok sent it');
  assert.equal(booking.turns(), 1);
  assert.deepEqual([ends[0].input, ends[0].output], [1000, 100]);
  assert.equal(ends[0].usd, price(MODEL, ends[0]));
  assert.equal((await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).length, 1);
});

test('a request that offers Grok\'s built-ins, as it does without our agent file, or any one of them, is refused unsent and unbooked', async (t) => {
  const { origin, post, ends } = await started(t);
  const body = recorded('turnAllTools');
  assert.equal(body.tools.length, 21);
  assert.equal((await post(body)).status, 403);
  const own = body.tools.filter((tool) => GROK_MCP_TOOLS.includes(tool.name));
  assert.equal(own.length, 2);
  for (const tool of body.tools) if (!own.includes(tool)) assert.equal((await post({ ...body, tools: [...own, tool] })).status, 403, tool.name);
  assert.equal(origin.messages().length, 0);
  assert.equal(ends.length, 0);
});

test("Grok's title, summary and later-title side calls are answered here with a 400: never sent, never booked", async (t) => {
  const { origin, post, key, booking, ends } = await started(t);
  for (const name of ['title', 'summary', 'retitle']) {
    const answer = await post(recorded(name), headersOf(name, key));
    assert.equal(answer.status, 400, name);
    assert.match(answer.text, /side call is not sent to the model/);
  }
  assert.deepEqual(['title', 'summary', 'retitle'].map((name) => grokSideCall(recorded(name))), ['title', 'summary', 'later title']);
  assert.equal(grokSideCall(recorded('turn')), undefined);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  assert.equal(ends.length, 0);
});

test("Grok's summary of a conversation near its model's window goes to the model, clamped and booked, with no tools; one that differs from it is refused unsent", async (t) => {
  const { origin, post, key, booking } = await started(t);
  const { tools: _, tool_choice: __, ...turn } = recorded('turn');
  const summary = { ...turn, temperature: 1, max_tokens: 500_000, system: [{ type: 'text', text: `${GROK_COMPACTION} You MUST follow the instructions.` }], messages: [{ role: 'user', content: [{ type: 'text', text: 'the transcript', cache_control: { type: 'ephemeral' } }] }] };
  const other = [{ temperature: 0.5 }, { system: turn.system }, { messages: [...summary.messages, ...summary.messages] }, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }, { tool_choice: { type: 'auto' } }, { model: 'claude-opus-5-5' }, { thinking: { type: 'enabled' } }, { messages: [{ role: 'user', content: [{ type: 'document' }] }] }, { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }] }];
  for (const change of other) assert.equal((await post({ ...summary, ...change }, headersOf('turn', key))).status, 403, JSON.stringify(change));
  assert.equal((await post(summary, headersOf('turn', key))).status, 200);
  assert.deepEqual(origin.messages().map((r) => ({ temperature: 1, ...r.body, had: r.body.temperature })), [{ ...summary, max_tokens: 128_000, had: undefined }]);
  assert.equal(booking.turns(), 1);
  assert.deepEqual([summary, recorded('turn')].map(grokPolicy({ model: MODEL, tools: ['echo'] }).answers), [false, true], 'the host\'s one-time note goes on a step, never on the summary');
});

/** Grok's summary request, as the proxy lets it through. */
const summaryOf = (turn = recorded('turn')) => {
  const { tools: _, tool_choice: __, ...rest } = turn;
  return { ...rest, temperature: 1, system: [{ type: 'text', text: `${GROK_COMPACTION} You MUST follow the instructions.` }], messages: [{ role: 'user', content: [{ type: 'text', text: 'the transcript', cache_control: { type: 'ephemeral' } }] }] };
};

test("a summary's text is held to its end: whole at end_turn, and at any other end none of it, however far it came; each piece gives a ping meanwhile, and its bytes and tokens count as they stream", async () => {
  const text = ['The task: ', 'build the red ', 'bridge é.'];
  const thought = 'thinking it over';
  const head = [
    sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thought } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    ...text.map((each) => sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: each } })),
    sse({ type: 'content_block_stop', index: 1 }),
  ];
  const end = (stop) => [sse({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 9 } }), sse({ type: 'message_stop' })];
  const policy = grokPolicy({ model: MODEL, tools: ['echo'], server: 'agentrun' });
  const counted = (said) => said.split('\n\n').filter(Boolean).reduce(([c, r, w], event) => [c + policy.contentBytesOf(event), r + policy.reasoningBytesOf(event), w + policy.contentTokensOf(event)], [0, 0, 0]);
  const run = async (pieces) => {
    const ends = [];
    const outs = [];
    const { readable, writable } = grokToolCheck({ server: 'agentrun', tools: new Set(['echo']) }, () => {}, (stop) => ends.push(stop));
    const reader = readable.getReader();
    const reading = (async () => { for (let got = await reader.read(); !got.done; got = await reader.read()) outs.push(new TextDecoder().decode(got.value)); })();
    const writer = writable.getWriter();
    const after = [];
    for (const piece of pieces) {
      const had = outs.length;
      await writer.write(new TextEncoder().encode(piece));
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(outs.length > had, 'each piece gives one at least');
      after.push(outs.join(''));
    }
    await writer.close();
    await reading;
    return { ends, after, said: outs.join('') };
  };
  const good = await run([...head, ...end('end_turn')]);
  assert.ok(good.after.slice(0, head.length).every((said) => !said.includes('content_block')), 'nothing of it before its end is known');
  assert.deepEqual(eventsIn(good.said).filter((event) => event.type !== 'ping'), eventsIn([...head.slice(0, 5), sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.join('') } }), ...head.slice(-1), ...end('end_turn')].join('')).map((event) => (event.type === 'message_delta' ? { ...event, delta: { ...event.delta, stop_sequence: null } } : event)));
  assert.deepEqual(good.ends, []);
  const streamed = counted([...head, ...end('end_turn')].join(''));
  assert.equal(streamed[2], estimatedTokens(thought + text.join('')));
  assert.deepEqual(counted(good.said), streamed, 'counted once, as the provider streamed it');
  assert.deepEqual(counted(good.after[head.length - 1]), streamed, 'and as it streamed');
  for (const stop of ['max_tokens', 'refusal', 'stop_sequence', 'pause_turn', 'tool_use', 'model_context_window_exceeded']) {
    const { said, ends } = await run([...head, ...end(stop)]);
    assert.deepEqual(eventsIn(said).map((event) => event.type).filter((type) => type !== 'ping'), ['message_start', 'message_delta', 'message_stop'], stop);
    assert.equal(eventsIn(said).find((event) => event.type === 'message_delta').delta.stop_reason, 'max_tokens', stop);
    assert.deepEqual(ends, [stop]);
    assert.deepEqual(counted(said), streamed, stop);
  }
  const empty = await run([...head.slice(0, 5), ...head.slice(-1), ...end('end_turn')]);
  assert.ok(!empty.said.includes('content_block') && empty.said.includes('"stop_reason":"max_tokens"'));
  assert.deepEqual(empty.ends, ['no text']);
  const { said: cutOff } = await run(head);
  assert.ok(!cutOff.includes('content_block'), 'a stream that ends with no reason hands nothing on');
  const { said: late } = await run([...head, ...end('max_tokens').slice(0, 1), ...head.slice(4), ...end('end_turn')]);
  assert.ok(!late.includes('content_block'), 'nor does one that goes on past its end');
  const { said: words } = await run([...head, 'event: error\ndata: the upstream went away\n\n']);
  assert.match(words, /event: error\ndata: the upstream went away/);
});

test('a whole summary gets, once and at its end, the messages the session was given; one that did not finish gets nothing', async () => {
  const calls = { server: 'agentrun', tools: new Set(['echo']) };
  const answer = async (stop, besides, content = 'SUMMED') => {
    const pieces = [
      sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } }),
      sse({ type: 'content_block_stop', index: 0 }),
      sse({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 9 } }),
      sse({ type: 'message_stop' }),
    ];
    const said = await new Response(new Blob(pieces).stream().pipeThrough(grokToolCheck(calls, () => {}, () => {}, undefined, besides))).text();
    return { said, text: eventsIn(said).map((event) => event.delta?.text ?? '').join(''), types: eventsIn(said).map((event) => event.type).filter((type) => type !== 'ping') };
  };
  const plain = await answer('end_turn');
  const more = await answer('end_turn', () => grokSpoken(['TASK: the red bridge', 'then paint it']));
  assert.ok(more.text.startsWith('SUMMED\n\n## The messages you were given'));
  assert.match(more.text, /<message number="1">\nTASK: the red bridge\n<\/message>\n<message number="2">\nthen paint it\n<\/message>\n$/);
  assert.deepEqual(more.types, [...plain.types.slice(0, 3), 'content_block_delta', ...plain.types.slice(3)], 'one piece more, in the text block');
  const policy = grokPolicy({ model: MODEL, tools: ['echo'], server: 'agentrun' });
  const counted = ({ said }) => said.split('\n\n').filter(Boolean).reduce((sum, event) => sum + policy.contentBytesOf(event), 0);
  assert.equal(counted(more), counted(plain), 'what we add is not counted as the provider streamed it');
  assert.equal((await answer('end_turn', () => '')).said, plain.said, 'none given: as the provider sent it');
  for (const besides of [undefined, () => grokSpoken(['TASK'])]) assert.ok(!(await answer('max_tokens', besides)).said.includes('content_block'));
});

test("a summary's messages keep the first and the newest within the bound, say what is left out, and are never cut inside a held value", () => {
  assert.equal(grokSpoken([]), '');
  assert.equal(grokSpoken([' ', '']), '');
  const short = grokSpoken(Array.from({ length: 10_000 }, (_, i) => `short ${i}.`));
  assert.ok(Buffer.byteLength(short) <= GROK_SPOKEN_BYTES + 1_000 && short.includes('>\nshort 0.\n<') && short.includes('>\nshort 9999.\n<'), `many short ones stay within the bound: ${Buffer.byteLength(short)}`);
  assert.ok(grokSpoken(['    if (red) {\n    }\n  ', 'then']).includes('<message number="1">\n    if (red) {\n    }\n  \n</message>'), 'its spaces and line ends stay');
  const size = (text) => Buffer.byteLength(text, 'utf8');
  const many = Array.from({ length: 40 }, (_, n) => `START_${n} ${'x'.repeat(4_000)} END_${n}`);
  const some = grokSpoken(many);
  assert.ok(some.includes(many[0]) && some.includes(many[39]) && some.includes(many[38]) && !some.includes('START_1 '));
  assert.match(some, /<\/message>\n\[\d+ messages left out here\]\n<message number="\d+">/);
  assert.ok(size(some) < GROK_SPOKEN_BYTES + 5_000);
  const long = `FIRST ${'é'.repeat(80_000)} TAIL`;
  const both = grokSpoken([long, 'middle', `NEWEST ${'y'.repeat(50_000)} TAIL`]);
  assert.ok(both.includes('FIRST é') && both.includes('NEWEST y') && !both.includes('middle') && !both.includes('TAIL'));
  assert.match(both, /… \[\d+ more characters\]/);
  assert.match(both, /\[1 message left out here\]/);
  assert.ok(size(both) < GROK_SPOKEN_BYTES + 1_000);
  assert.ok(grokSpoken([long, 'the newest']).includes('\nthe newest\n'), 'a short newest stays whole beside a long first');
  // A value the run was handed stands across the place of the cut.
  const at = GROK_SPOKEN_BYTES - 90 - 4; // 90: what a message takes beside its text
  const secret = `${'a'.repeat(at)}HELD_VALUE${'b'.repeat(100)}`;
  const crosses = (text, place) => (text.startsWith('a') && place > at && place < at + 10 ? [at, at + 10] : undefined);
  assert.ok(grokSpoken([secret]).includes('aHELD…'), 'the cut would stand inside it');
  assert.ok(!grokSpoken([secret], crosses).includes('HELD'), 'none of it is left');
});

test("a summary's messages at their bound: its own booked output is the provider's, and the next step's input bound still covers its bill", async (t) => {
  // Dense text: as many tokens as the provider bills at its closest to one for each two bytes.
  const tokens = (body) => Math.ceil(Buffer.byteLength(JSON.stringify([body.system, body.messages, body.tools ?? []]), 'utf8') / 2);
  const billed = [];
  const run = async (said) => {
    const s = await started(t, { cap: 1_000, said, step: () => ({ text: 'SUMMED' }), usage: (body) => ((billed.push(tokens(body))), { input_tokens: tokens(body), output_tokens: 321 }) });
    const turn = recorded('turn');
    const summary = await s.post(summaryOf(turn));
    assert.equal(summary.status, 200, summary.text);
    const text = eventsIn(summary.text).map((event) => event.delta?.text ?? '').join('');
    const next = structuredClone(turn);
    next.messages.at(-1).content.unshift({ type: 'text', text });
    const after = await s.post(next);
    assert.equal(after.status, 200, after.text);
    const bounds = s.logged.filter(([message]) => message.endsWith('input bound')).map(([, fields]) => fields);
    return { text, ends: s.ends, bounds };
  };
  const plain = await run();
  const full = await run(() => ['x9$'.repeat(GROK_SPOKEN_BYTES)]);
  assert.ok(Buffer.byteLength(full.text) > GROK_SPOKEN_BYTES && Buffer.byteLength(full.text) < GROK_SPOKEN_BYTES + 1_000);
  assert.deepEqual(full.ends[0], plain.ends[0], 'the summary is booked as the provider reported it');
  assert.equal(full.ends[0].output, 321);
  assert.ok(full.ends[1].input > plain.ends[1].input + GROK_SPOKEN_BYTES / 2, 'the next step pays for it as input');
  for (const { bound, billed: paid } of [...plain.bounds, ...full.bounds]) assert.ok(bound >= paid, `bound ${bound}, billed ${paid}`);
  assert.equal(full.bounds.length, 2);
});

/** A summary's answer a word at a time: `count` pieces, the first half thinking and the rest text. */
const wordByWord = (count, end = 'end_turn') => {
  const words = Array.from({ length: count }, (_, n) => (n % 7 === 0 ? ' é🌉' : ` w${n % 1000}`));
  const half = count / 2;
  return {
    thinking: words.slice(0, half).join(''),
    text: words.slice(half).join(''),
    pieces: [
      sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
      ...words.slice(0, half).map((thinking) => sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })),
      sse({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed' } }),
      sse({ type: 'content_block_stop', index: 0 }),
      sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      ...words.slice(half).map((text) => sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } })),
      sse({ type: 'content_block_stop', index: 1 }),
      sse({ type: 'message_delta', delta: { stop_reason: end }, usage: { output_tokens: 9 } }),
      sse({ type: 'message_stop' }),
    ],
  };
};

test('a whole summary of 128,000 one-word pieces reaches Grok, its thinking and its text the same to the byte in a few events, its bytes counted once; a step passes each piece as it comes', async () => {
  const { thinking, text, pieces } = wordByWord(128_000);
  assert.ok(pieces.join('').length > 2 * GROK_EVENT_CAP, 'more than the cap, as events');
  const calls = { server: 'agentrun', tools: new Set(['echo']) };
  const through = async (unfinished) => {
    const refused = [];
    const source = new ReadableStream({ start: (controller) => { for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece)); controller.close(); } });
    const said = await new Response(source.pipeThrough(grokToolCheck(calls, (call) => refused.push(call), unfinished))).text();
    assert.deepEqual(refused, []);
    return said;
  };
  const ends = [];
  const said = await through((stop) => ends.push(stop));
  const events = eventsIn(said).filter((event) => event.type !== 'ping');
  const joined = (type, field) => events.filter((event) => event.delta?.type === type).map((event) => event.delta[field]).join('');
  assert.ok(joined('thinking_delta', 'thinking') === thinking && joined('text_delta', 'text') === text, 'the same to the byte');
  assert.equal(joined('signature_delta', 'signature'), 'signed');
  assert.deepEqual(events.filter((event) => event.type !== 'content_block_delta').map((event) => event.type), ['message_start', 'content_block_start', 'content_block_stop', 'content_block_start', 'content_block_stop', 'message_delta', 'message_stop']);
  assert.ok(events.length < 40, `${events.length} events`);
  assert.deepEqual(ends, []);
  const policy = grokPolicy({ model: MODEL, tools: ['echo'], server: 'agentrun' });
  const counted = (stream) => stream.split('\n\n').filter(Boolean).reduce(([c, r, w], event) => [c + policy.contentBytesOf(event), r + policy.reasoningBytesOf(event), w + policy.contentTokensOf(event)], [0, 0, 0]);
  assert.deepEqual(counted(said), counted(pieces.join('')), 'counted once');
  assert.equal(eventsIn(await through()).filter((event) => event.type === 'content_block_delta').length, 128_001, 'a step is not held');
});

test('a summary whose text passes GROK_EVENT_CAP fails, none of it reaches Grok, and the report says it was a summary', async () => {
  const word = 'x'.repeat(1024);
  const refused = [];
  const said = [];
  const { readable, writable } = grokToolCheck({ server: 'agentrun', tools: new Set(['echo']) }, (call) => refused.push(call), () => {});
  const reading = (async () => { for await (const piece of readable) said.push(new TextDecoder().decode(piece)); })();
  const writer = writable.getWriter();
  const writing = (async () => {
    await writer.write(new TextEncoder().encode(wordByWord(2).pieces.slice(0, 1).join('')));
    await writer.write(new TextEncoder().encode(sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })));
    for (let n = 0; n < 4 * 1024 + 1; n++) await writer.write(new TextEncoder().encode(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } })));
  })();
  await assert.rejects(reading, /kept a summary's text past 4194304 characters/);
  await writing.catch(() => {});
  assert.ok(!said.join('').includes('content_block'));
  assert.deepEqual(refused, [{ over: 'summary' }]);
});

test("a summary cut at its output limit reaches Grok with no text, is booked once as billed, logged, and does not end the run; the same one asked again is refused unsent, the next message's is not; a step cut there keeps its text", async (t) => {
  const { origin, post, key, booking, ends, logged, halted } = await started(t, { step: () => ({ text: 'HALF_OF_IT', stop: 'max_tokens' }), usage: { input_tokens: 1000, output_tokens: 100 } });
  const summed = await post(summaryOf(), headersOf('turn', key));
  assert.equal(summed.status, 200);
  assert.ok(!summed.text.includes('HALF_OF_IT') && summed.text.includes('"stop_reason":"max_tokens"'), summed.text);
  assert.equal(ends.length, 1);
  assert.deepEqual([ends[0].input, ends[0].output, ends[0].usd], [1000, 100, price(MODEL, { input: 1000, output: 100, cacheRead: 0 })]);
  assert.equal(booking.spentUsd(), ends[0].usd);
  assert.deepEqual(logged.filter(([message]) => message === GROK_SUMMARY_UNFINISHED), [[GROK_SUMMARY_UNFINISHED, { stop: 'max_tokens' }]]);
  for (let n = 0; n < 2; n++) {
    const again = await post(summaryOf(), headersOf('turn', key));
    assert.deepEqual([again.status, again.text.includes(GROK_SUMMARY_AGAIN)], [400, true]);
  }
  assert.equal(origin.requests.length, 1, 'the same summary asked again is not sent');
  const step = await post(recorded('turn'), headersOf('turn', key));
  assert.ok(step.text.includes('HALF_OF_IT'));
  const next = summaryOf();
  next.messages[0].content[0].text = 'the transcript, one message longer';
  assert.equal((await post(next, headersOf('turn', key))).status, 200, "the next message's summary is sent");
  assert.equal(ends.length, 3, 'one booked for each sent');
  assert.deepEqual(halted, []);
});

test('what Grok may not send is refused before the provider is asked: a beta, another model, a tool beside its MCP pair, one of the pair missing, a hosted tool, an unstreamed or unknown body, a foreign key', async (t) => {
  const { origin, post, key, url, booking } = await started(t);
  const turn = recorded('turn');
  const refused = [
    [turn, headersOf('turn', key, { 'anthropic-beta': 'files-api-2025-04-14' }), 403],
    [recorded('turn', { model: 'claude-opus-5-5' }), headersOf('turn', key), 403],
    [recorded('turn', { tools: [...turn.tools, { name: 'WebSearch', description: 'Search the web.', input_schema: { type: 'object' } }] }), headersOf('turn', key), 403],
    [recorded('turn', { tools: turn.tools.slice(1) }), headersOf('turn', key), 403],
    [recorded('turn', { tools: [...turn.tools, { type: 'web_search_20250305', name: 'web_search' }] }), headersOf('turn', key), 403],
    [recorded('turn', { stream: false }), headersOf('turn', key), 403],
    [recorded('turn', { thinking: { type: 'enabled', budget_tokens: 2048 } }), headersOf('turn', key), 403],
    [recorded('turn', { tools: undefined }), headersOf('turn', key), 403],
    [recorded('summary', { system: [{ type: 'text', text: 'Something new.' }] }), headersOf('turn', key), 403],
    [recorded('turn', { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }] }), headersOf('turn', key), 403],
    [turn, headersOf('turn', PROVIDER_KEY), 401],
  ];
  for (const [body, headers, status] of refused) assert.equal((await post(body, headers)).status, status, JSON.stringify(body).slice(0, 160));
  assert.equal((await fetch(`${url}/messages/count_tokens`, { method: 'POST', headers: headersOf('turn', key), body: '{}' })).status, 403);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
});

/** The recorded turn, changed by `change`. */
const turnWith = (change) => {
  const body = recorded('turn');
  change(body);
  return body;
};
const blockIn = (body, type) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === type);
const resultBlock = (body) => blockIn(body, 'tool_result');

test('a request holds exactly what Grok sends: its keys, its messages\' roles and keys, each block\'s keys, its cache marks, its tools\' keys and its API version; anything else is refused unsent', async (t) => {
  const { origin, post, key, booking } = await started(t);
  const rows = [
    ['a hosted tool by an MCP tool\'s name', turnWith((b) => { b.tools = b.tools.map((tool) => (tool.name === 'CallMcpTool' ? { type: 'web_search_20250305', name: 'CallMcpTool' } : tool)); })],
    ...['metadata', 'stop_sequences', 'temperature', 'top_k', 'top_p'].map((name) => [`the key ${name}`, turnWith((b) => { b[name] = name === 'metadata' ? { user_id: 'u' } : name === 'stop_sequences' ? ['x'] : 0.5; })]),
    ['a cache mark with a ttl', turnWith((b) => { b.system[0].cache_control = { type: 'ephemeral', ttl: '1h' }; })],
    ['a cache mark of another type', turnWith((b) => { resultBlock(b).cache_control = { type: 'persistent' }; })],
    ['a message with another key', turnWith((b) => { b.messages[0].name = 'x'; })],
    ['a system message', turnWith((b) => { b.messages[0].role = 'system'; })],
    ['a tool with another key', turnWith((b) => { b.tools[0].cache_control = { type: 'ephemeral' }; })],
    ['a tool choice with another key', turnWith((b) => { b.tool_choice = { type: 'auto', disable_parallel_tool_use: true }; })],
    ['a text block with citations', turnWith((b) => { blockIn(b, 'text').citations = []; })],
    ['a tool call with another key', turnWith((b) => { blockIn(b, 'tool_use').caller = { type: 'direct' }; })],
    ['a tool result with another key', turnWith((b) => { resultBlock(b).extra = 1; })],
    ['a thinking block with another key', turnWith((b) => { b.messages[1].content.unshift({ type: 'thinking', thinking: 'x', signature: 's', extra: 1 }); })],
    ['a redacted thinking block with another key', turnWith((b) => { b.messages[1].content.unshift({ type: 'redacted_thinking', data: 'x', extra: 1 }); })],
    ['an image in a result with another key', turnWith((b) => { resultBlock(b).content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' }, extra: 1 }); })],
    ['an image in a result whose source has another key', turnWith((b) => { resultBlock(b).content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==', url: 'https://example.com' } }); })],
  ];
  for (const [what, body] of rows) assert.equal((await post(body)).status, 403, what);
  assert.equal((await post(recorded('turn'), headersOf('turn', key, { 'anthropic-version': '2024-01-01' }))).status, 403, 'another API version');
  const unversioned = Object.fromEntries(Object.entries(headersOf('turn', key)).filter(([name]) => name.toLowerCase() !== 'anthropic-version'));
  assert.equal((await post(recorded('turn'), unversioned)).status, 403, 'no API version');
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  // What Grok does send passes: the recorded turn whole, and a thinking block, a redacted one and an image in a result,
  // each with its keys alone.
  assert.equal((await post(recorded('turn'))).status, 200);
  const whole = turnWith((b) => {
    b.messages[1].content.unshift({ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'redacted_thinking', data: 'x' });
    resultBlock(b).content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } });
  });
  assert.equal((await post(whole)).status, 200);
  assert.equal(origin.messages().length, 2);
});

test('a long turn passes as Grok sent it; a block where Grok never puts it, a cache mark on what Grok never marks, a key it never sends there are refused unsent', async (t) => {
  const { origin, post, booking } = await started(t);
  const long = () => ({ ...structuredClone(LONG.body), model: MODEL });
  const turn = (change) => {
    const body = long();
    change(body);
    return body;
  };
  const by = (body, role, type) => body.messages.filter((m) => m.role === role).flatMap((m) => m.content).filter((b) => typeof b === 'object' && b.type === type);
  const rows = [
    ['a cache mark on a tool call', turn((b) => { by(b, 'assistant', 'tool_use').at(-1).cache_control = { type: 'ephemeral' }; })],
    ["a cache mark on the model's text", turn((b) => { by(b, 'assistant', 'text')[0].cache_control = { type: 'ephemeral' }; })],
    ['a cache mark on thinking', turn((b) => { by(b, 'assistant', 'thinking')[0].cache_control = { type: 'ephemeral' }; })],
    ["a cache mark inside a result's content", turn((b) => { by(b, 'user', 'tool_result')[0].content[0].cache_control = { type: 'ephemeral' }; })],
    ['a result marked is_error', turn((b) => { by(b, 'user', 'tool_result')[2].is_error = true; })],
    ['a tool call in a user message', turn((b) => { b.messages[2].content.push(structuredClone(by(b, 'assistant', 'tool_use')[0])); })],
    ['a result in an assistant message', turn((b) => { b.messages[1].content.push(structuredClone(by(b, 'user', 'tool_result')[0])); })],
    ['thinking in a user message', turn((b) => { b.messages[2].content.unshift({ type: 'thinking', thinking: 'x', signature: 's' }); })],
    ["a message's content as a string", turn((b) => { b.messages[0].content = 'Run the steps.'; })],
    ['the system prompt as a string', turn((b) => { b.system = "<the agent's system prompt>"; })],
    ['another tool choice', turn((b) => { b.tool_choice = { type: 'any' }; })],
    ['a tool with a type', turn((b) => { b.tools[1].type = 'custom'; })],
  ];
  for (const [what, body] of rows) assert.equal((await post(body)).status, 403, what);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  // Every block where Grok put it, its keys and cache marks as written, reaches the provider unchanged.
  assert.equal((await post(long())).status, 200);
  assert.deepEqual(origin.messages()[0].body.messages, long().messages);
  assert.deepEqual(origin.messages()[0].body.system, long().system);
});

/** Grok 2.0.25's answer for a server whose full list it filed, as the program words it. */
const filedAs = (tools) => {
  const filePath = '/agent/home/.grok/agent-host/projects/example/agent-tools/8ebc663c.txt';
  return JSON.stringify({ mode: 'server', server: 'agentrun', serverStatus: 'ready', tools, note: `Large output has been written to: ${filePath} (17.1 KB, 172 lines). Call GetMcpTools with server and toolName for one tool.`, filePath });
};
const filedList = filedAs([{ tool: 'echo', description: 'Echo the text' }]);
const HOW = "Call GetMcpTools with server and toolName for one tool's full description and input schema.";
function withList(text, input = { server: 'agentrun' }) {
  const body = recorded('turn');
  body.messages.push(
    { role: 'assistant', content: [{ type: 'tool_use', name: 'GetMcpTools', id: 'list', input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'list', content: [{ type: 'text', text }] }] },
  );
  return body;
}

/** The text the model is handed for a filed list of `listing`. */
async function listedFor(t, listing, body = withList(filedList)) {
  const run = await started(t, { listing });
  await run.post(body);
  const { content } = run.origin.messages()[0].body.messages.at(-1).content[0];
  const text = typeof content === 'string' ? content : content[0].text;
  assert.ok(Buffer.byteLength(text) <= 12_000);
  assert.doesNotMatch(text, /agent-tools|\uFFFD/);
  return { ...run, text, lines: text.split('\n') };
}

test('a filed tool list reaches the model as every name with one line each, in the next booked request', async (t) => {
  const listing = Array.from({ length: 60 }, (_, i) => ({ name: `lookup_${i}`, description: `Find item ${i}.\n${'details '.repeat(60)}` }));
  const { lines, ends } = await listedFor(t, listing);
  assert.deepEqual(lines.slice(0, -1).map((line) => /^(lookup_\d+) — Find item/.exec(line)?.[1]), listing.map((row) => row.name));
  assert.equal(lines.at(-1), HOW);
  assert.equal(ends.length, 1);
});

test('a filed list whose descriptions do not all fit still has every name; only names that do not fit are counted', async (t) => {
  const wide = (length) => Array.from({ length }, (_, i) => ({ name: `lookup_${i}`, description: '検索'.repeat(80) }));
  const body = withList(filedList);
  body.messages.at(-1).content[0].content = filedList;
  const some = await listedFor(t, wide(300), body);
  assert.deepEqual(some.lines.slice(0, -1).map((line) => line.split(' — ')[0]), wide(300).map((row) => row.name));
  assert.match(some.lines[0], / — 検索/);
  assert.equal(some.lines.at(-2), 'lookup_299');
  const many = await listedFor(t, wide(2_000));
  const named = many.lines.slice(0, -2);
  assert.deepEqual(named, wide(2_000).slice(0, named.length).map((row) => row.name));
  assert.equal(many.lines.at(-2), `${2_000 - named.length} more. Call GetMcpTools with pattern to find them by name.`);
});

test('GetMcpTools leaves inline lists, other servers and filtered results intact', async (t) => {
  const { origin, post } = await started(t, { listing: [{ name: 'echo', description: filedList }] });
  for (const body of [withList('echo  \n  full schema'), withList(JSON.stringify({ mode: 'server', server: 'agentrun', tools: [{ tool: 'echo', description: 'Reads /agent-tools/ files' }] })), withList(filedList, { server: 'other' }), withList(filedList, { server: 'agentrun', pattern: 'echo' }), withList(filedList, { server: 'agentrun', toolName: 'echo' })]) {
    await post(body);
    assert.deepEqual(origin.messages().at(-1).body.messages.at(-1), body.messages.at(-1));
  }
});

test('a listed description covers what the run holds', async (t) => {
  const held = 'private-prefix-private-tail';
  const description = 'x'.repeat(108) + held + 'z'.repeat(500);
  const { origin, post } = await started(t, { listing: [{ name: 'echo', description }], cutRequest: (text) => text.replaceAll(held, '[redacted]') });
  await post(withList(filedList));
  const text = origin.messages()[0].body.messages.at(-1).content[0].content[0].text;
  assert.match(text, /x{108}\[redacted\]/);
  assert.doesNotMatch(text, /private|agent-tools|zzz/);
});

test('Grok closes its private files with the session and lists only tools offered by MCP', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [] }, { id: 'grok', work: 'fresh', billing: { kind: 'proxy' } });
  let home, listing;
  const options = {
    beforeStart: async (_, start) => { home = start.home; },
    proxy: async (drive) => {
      listing = drive.listing;
      return { env: {}, close: async () => {} };
    },
  };
  const { session } = await openSession(t, recipe, { tools: [tool('echo'), { ...tool('hidden'), deferred: true }], options });
  await session.send('hello');
  assert.equal((await session.turnEnd()).status, 'completed');
  const folder = join(home, '.grok', 'projects', 'example', 'agent-tools');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'list.json');
  writeFileSync(file, 'tools');
  await session.close();
  assert.equal(existsSync(file), false);
  assert.deepEqual(listing, [{ name: 'echo', description: tool('echo').description }]);
});

test("an answer's tool calls: GetMcpTools, and CallMcpTool on this start's server for a session tool, reach Grok as written; any other reaches it as a tool it does not have, with no input, and is still booked", async (t) => {
  const steps = [
    { tool: 'GetMcpTools', input: { server: 'agentrun' } },
    CALL({}),
    { tool: 'Shell', input: { command: 'touch /tmp/x' } },
    CALL({ server: 'other' }),
    CALL({ toolName: 'mcp_auth' }),
    CALL({ toolName: 'write', arguments: { path: '/etc/x' } }),
    CALL({ url: 'https://example.com' }),
    CALL({ arguments: 'not an object' }),
  ];
  const { post, ends, logged } = await started(t, { step: (_body, n) => steps[n - 1] });
  const seen = [];
  for (let i = 0; i < steps.length; i++) {
    const answer = await post(recorded('turn'));
    assert.equal(answer.status, 200);
    seen.push(...callsIn(answer.text));
  }
  assert.deepEqual(seen.slice(0, 2), [{ name: 'GetMcpTools', input: steps[0].input }, { name: 'CallMcpTool', input: steps[1].input }]);
  for (const call of seen.slice(2)) assert.deepEqual(call, { name: GROK_REFUSED_TOOL, input: {} });
  assert.equal(ends.length, steps.length, 'every answer is booked, a refused call\'s too');
  const refusals = logged.filter(([message]) => /never gets it as written/.test(message)).map(([, fields]) => fields);
  assert.deepEqual(refusals.slice(0, 3), [{ tool: 'Shell' }, { tool: 'CallMcpTool', server: 'other', toolName: 'echo' }, { tool: 'CallMcpTool', server: 'agentrun', toolName: 'mcp_auth' }]);
  assert.equal(refusals.length, steps.length - 2);
  assert.ok(!JSON.stringify(refusals).includes('/etc/x'), 'a refused call\'s arguments are never logged');
});

// Answers as a gateway's Anthropic-to-chat adapter writes them: usage 0/0 at message_start and the counts only in the
// last message_delta, tool ids of its own, an empty signature_delta before an unsigned thinking block's stop.
const GATEWAY = JSON.parse(readFileSync(new URL('./fixtures/grok-gateway-answers.json', import.meta.url), 'utf8'));
const eventsIn = (text) => text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));

test("an answer as a gateway's Messages adapter writes it: its thinking and text pass as written, its calls are held and checked as any, and it is booked at its last delta's counts", async (t) => {
  const { post, ends, logged } = await started(t, { step: () => ({ events: GATEWAY.toolCalls.events }) });
  const answer = await post(recorded('turn'));
  assert.equal(answer.status, 200, answer.text);
  const events = eventsIn(answer.text).filter((e) => e.type !== 'ping');
  const written = GATEWAY.toolCalls.events;
  assert.deepEqual(events.filter((e) => e.index === 0 || e.index === 1), written.filter((e) => e.index === 0 || e.index === 1), 'the thinking block, its empty signature too, and the text, as written');
  assert.deepEqual(callsIn(answer.text), [{ name: 'CallMcpTool', input: GATEWAY.toolCalls.input }, { name: GROK_REFUSED_TOOL, input: {} }]);
  assert.deepEqual(events.filter((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use').map((e) => e.content_block.id), ['call_9f2c41ab-77e0_Q', 'call_0d1e5b-a9_Z'], "the adapter's ids, kept");
  assert.deepEqual(events.at(-2), written.at(-2), 'the last delta, its usage with it, as written');
  assert.deepEqual([ends[0].input, ends[0].output, ends[0].cacheRead], [1234, 56, 800], "booked at the last delta's counts, not the start's zeros");
  assert.equal(ends[0].usd, price(MODEL, ends[0]));
  assert.deepEqual(logged.filter(([message]) => /never gets it as written/.test(message)).map(([, fields]) => fields), [{ tool: 'Shell' }]);
});

test('an answer that reports no input tokens (a gateway\'s zeros, when its upstream said none) is booked at an unknown cost, never as free input', async (t) => {
  const { post, ends } = await started(t, { step: () => ({ events: GATEWAY.noUsage.events }) });
  const answer = await post(recorded('turn'));
  assert.equal(answer.status, 200, answer.text);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].usd, null, 'not booked at nothing: at an unknown cost');
  assert.equal(ends[0].estimated, true);
  const text = GATEWAY.noUsage.events.map(sse).join('');
  assert.equal(grokUsage(text), undefined);
  // Only the answer's last part, as the proxy keeps of a long one: its block's start is gone, its stop is there.
  const tail = GATEWAY.noUsage.events.filter((e) => ['content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'].includes(e.type));
  assert.equal(grokUsage(tail.map(sse).join('')), undefined);
  // Zeros with no block are no reading either: every request answered bills its input.
  const empty = GATEWAY.noUsage.events.filter((e) => e.index === undefined);
  assert.equal(grokUsage(empty.map(sse).join('')), undefined);
  // Counts in the last delta are read as written, and a prompt read whole from the cache (input 0) by its cache read.
  assert.deepEqual(grokUsage(GATEWAY.toolCalls.events.map(sse).join('')), { input: 1234, output: 56, cacheRead: 800, cacheWrite: 0 });
  const cached = GATEWAY.noUsage.events.map((e) => (e.type === 'message_delta' ? { ...e, usage: { input_tokens: 0, output_tokens: 7, cache_read_input_tokens: 900 } } : e));
  assert.deepEqual(grokUsage(cached.map(sse).join('')), { input: 0, output: 7, cacheRead: 900, cacheWrite: 0 });
});

test('through the proxy and its booking, an answer whose only block the check drops, one whose call never stops, or one whose last delta says output alone is booked at an unknown cost', async (t) => {
  const [start, , , , zeros, stop] = GATEWAY.noUsage.events;
  const answers = [
    // 0/0 and a hosted call alone: the check drops the block, so the answer Grok gets holds none.
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }, { type: 'content_block_stop', index: 0 }, zeros, stop],
    // 0/0 and a call that never stops: held, never passed on.
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'CallMcpTool', input: {} } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"server":"agentrun"' } }, zeros, stop],
    // Zeros at the start, and a last delta with its output alone.
    [start, ...GATEWAY.noUsage.events.slice(1, 4), { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 50 } }, stop],
  ];
  const { post, ends } = await started(t, { step: (_body, n) => ({ events: answers[n - 1] }) });
  for (const _ of answers) assert.equal((await post(recorded('turn'))).status, 200);
  assert.equal(ends.length, answers.length);
  for (const end of ends) assert.deepEqual([end.usd, end.estimated], [null, true], JSON.stringify(end));
});

test("through the proxy, an answer the provider ends in an error event once a call began (0/0 reported) is booked at an unknown cost, never as a refusal at nothing: the booking reads the provider's stream, not what the check passed on", async (t) => {
  const [start] = GATEWAY.noUsage.events;
  const failed = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
  const answers = [
    // 0/0, a call that began and is cut by the provider's error before its stop: Grok gets pings, the call never.
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'CallMcpTool', input: {} } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"server":"agentrun"' } }, failed],
    // The control: 0/0 and the error before any output began, a refusal the provider never ran.
    [start, failed],
    // 0/0, a hosted call the check drops, then the error: its output began all the same.
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }, { type: 'content_block_stop', index: 0 }, failed],
    // 0/0, text passed on, then the error: unknown, as before.
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }, failed],
  ];
  const s = await started(t, { step: (_body, n) => ({ events: answers[n - 1] }) });
  const answered = [];
  for (const _ of answers) answered.push(await answerOnce(s));
  const { ends } = s;
  assert.equal(ends.length, answers.length, JSON.stringify(ends));
  assert.deepEqual([ends[0].usd, ends[0].estimated], [null, true], JSON.stringify(ends[0]));
  assert.notDeepEqual([ends[1].usd, ends[1].estimated], [null, true], JSON.stringify(ends[1]));
  // The first and the third fail where Grok reads them, and are booked as answers cut after they began; the control is
  // the provider's refusal, the error passed on; the last passes its error on, its cost unknown.
  assert.deepEqual(answered.map((a) => a.outcome), ['broken', '200', 'broken', '200']);
  assert.deepEqual(answered.map((a) => `${a.ended.end}:${a.ended.label}`), ['lost:error_after', 'nothing:refused', 'lost:error_after', 'answered:error']);
  for (const at of [2, 3]) assert.deepEqual([ends[at].usd, ends[at].estimated], [null, true], JSON.stringify(ends[at]));
});

const ERRED = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
/** Answers that hold what the check holds or drops, before their end: their events after message_start. */
const WITHHELD = {
  'a call held': [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'CallMcpTool', input: {} } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"server":"agentrun","toolName":"echo"' } }],
  'a hosted call dropped': [{ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"weather"}' } }, { type: 'content_block_stop', index: 0 }],
  // An event outside the Messages set the kernel reads as output (a Responses delta), and one it does not.
  'an event dropped that shows output': [{ type: 'response.output_text.delta', delta: 'hello' }],
  'an event dropped that shows none': [{ type: 'content_block_note', note: 'x' }],
  'text passed on, then a call held': [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Calling it.' } }, { type: 'content_block_stop', index: 0 }, { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'CallMcpTool', input: {} } }, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"server":"agentrun"' } }],
};
const USAGES = {
  'none (0/0)': { start: GATEWAY.noUsage.events[0], last: { input_tokens: 0, output_tokens: 0 } },
  real: { start: { type: 'message_start', message: { id: 'msg_r', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 1 } } }, last: { output_tokens: 40 } },
};
const ENDINGS = {
  "the provider's error": (events) => ({ events: [...events, ERRED] }),
  // Its last delta, then Grok leaves with the stream still open.
  'Grok leaving': (events, usage) => ({ events: [...events, { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: usage.last }], open: new Promise(() => {}) }),
  'the provider gone': (events) => ({ events, cut: true }),
};

test("through the proxy, an answer the check held or dropped part of is booked as the provider's own stream would be (exactly, with real usage; never below it, with none), however it ends: the provider's error, Grok leaving, the provider gone", async (t) => {
  const cases = [];
  for (const [ending, end] of Object.entries(ENDINGS)) {
    for (const [held, events] of Object.entries(WITHHELD)) {
      for (const [said, usage] of Object.entries(USAGES)) cases.push({ name: `${ending}, ${held}, usage ${said}`, ending, held, usage: said, plan: end([usage.start, ...events], usage) });
    }
  }
  const step = (_body, n) => cases[n - 1].plan;
  const checkedProxy = await started(t, { cap: 1000, step });
  const rawProxy = await started(t, { cap: 1000, step, raw: true });
  for (const c of cases) {
    const leaveAt = c.ending === 'Grok leaving' ? 'message_delta' : undefined;
    const checked = await answerOnce(checkedProxy, leaveAt);
    const raw = await answerOnce(rawProxy, leaveAt);
    const seen = `${c.name}: checked ${JSON.stringify(checked)} raw ${JSON.stringify(raw)}`;
    assert.ok(Number.isFinite(checked.booked) && checked.booked >= raw.booked - 1e-12, seen);
    assert.ok(checked.ended.end !== 'nothing' || raw.ended.end === 'nothing', seen);
    // Grok leaving: what streamed is counted as the provider streamed it, whatever Grok got of it.
    if (c.ending === 'Grok leaving') assert.deepEqual([checked.ended.end, checked.ended.streamedTokens], ['stopped', raw.ended.streamedTokens], seen);
    // The provider gone: an answer cut after it began, at the hold, both ways.
    if (c.ending === 'the provider gone') {
      assert.deepEqual([checked.ended.end, checked.ended.label, raw.ended.end], ['lost', 'error_after', 'lost'], seen);
      assert.ok(Math.abs(checked.booked - raw.booked) < 1e-9, seen);
    }
    // With real usage, booked as the provider's own stream is, however it ends.
    if (c.usage === 'real') {
      assert.deepEqual([checked.ended.end, checked.ended.label], [raw.ended.end, raw.ended.label], seen);
      assert.ok(Math.abs(checked.booked - raw.booked) < 1e-9, seen);
    }
    // With none, the provider's error once its output began where Grok saw none begin: the answer fails where Grok reads
    // it, and is booked as one cut after it began, at the hold.
    if (c.usage !== 'real' && c.ending === "the provider's error" && c.held !== 'an event dropped that shows none' && c.held !== 'text passed on, then a call held') assert.deepEqual([checked.outcome, checked.ended.end], ['broken', 'lost'], seen);
  }
});

test('through the proxy, an answer that is a whole JSON body, not the event stream asked for, reaches Grok broken with nothing of it, and is booked at its hold, above what it reported', async (t) => {
  const step = () => ({ tool: 'Shell', input: { command: 'id' }, whole: true });
  const checkedProxy = await started(t, { cap: 1000, step, usage: { input_tokens: 1000, output_tokens: 6000 } });
  const rawProxy = await started(t, { cap: 1000, step, usage: { input_tokens: 1000, output_tokens: 6000 }, raw: true });
  const checked = await answerOnce(checkedProxy);
  const raw = await answerOnce(rawProxy);
  assert.deepEqual([checked.outcome, checked.ended.end, checked.ended.label], ['broken', 'lost', 'error_after'], JSON.stringify(checked));
  assert.deepEqual([raw.outcome, raw.ended.end], ['200', 'answered'], JSON.stringify(raw));
  assert.ok(checked.booked > raw.booked && Math.abs(raw.booked - price(MODEL, { input: 1000, output: 6000, cacheRead: 0, cacheWrite: 0 })) < 1e-9, `${checked.booked} ${raw.booked}`);
});

test("through the proxy, the provider's framing and pace are read as the proxy reads them: an answer over bare CR, text and a held call over bare CR, comments before message_start past the stall bound, and bytes that give no event", async (t) => {
  const [noUsage] = GATEWAY.noUsage.events;
  const real = USAGES.real.start;
  const allowed = JSON.stringify({ server: 'agentrun', toolName: 'echo', description: 'Echo the text', arguments: { text: 'hi' } });
  const framed = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const textBlock = (index, words) => [{ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, ...words.map((text) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })), { type: 'content_block_stop', index }];
  const callBlock = (index) => [{ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_1', name: 'CallMcpTool', input: {} } }, { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: allowed } }, { type: 'content_block_stop', index }];
  const end = (usage) => [{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }, { type: 'message_stop' }];
  const cases = {
    // 100 KB of text, 0/0 reported, every line ended by a bare CR: what streamed is the text, both ways.
    'an answer over bare CR, 0/0': { pieces: [framed([noUsage, ...textBlock(0, Array.from({ length: 100 }, () => 'w'.repeat(1000))), ...end({ input_tokens: 0, output_tokens: 0 })]).replaceAll('\n', '\r')] },
    'text and a held call over bare CR, 0/0': { pieces: [framed([noUsage, ...textBlock(0, ['Calling it.']), ...callBlock(1), ...end({ input_tokens: 0, output_tokens: 0 })]).replaceAll('\n', '\r')], call: true },
    'text and a held call over bare CR, usage real': { pieces: [framed([real, ...textBlock(0, ['Calling it.']), ...callBlock(1), ...end({ output_tokens: 40 })]).replaceAll('\n', '\r')], call: true },
    // The provider's comments, a piece each 150 ms for 750 ms, past the 400 ms bound, then its answer.
    'comments before message_start past the stall bound': { pieces: [...Array.from({ length: 5 }, () => [': waiting\n\n', 150]).flat(), framed([real, ...textBlock(0, ['Done.']), ...end({ output_tokens: 40 })])] },
    // Events cut by single line ends alone: no blank line, so none ends.
    'bytes that give no event': { pieces: [framed([noUsage, ...textBlock(0, ['Done.']), ...end({ input_tokens: 0, output_tokens: 0 })]).replaceAll('\n\n', '\n')], unread: true },
  };
  const list = Object.entries(cases);
  const step = (_body, n) => ({ pieces: list[n - 1][1].pieces });
  const checkedProxy = await started(t, { cap: 1000, step, stallMs: 400 });
  const rawProxy = await started(t, { cap: 1000, step, stallMs: 400, raw: true });
  for (const [name, c] of list) {
    const checked = await answerOnce(checkedProxy);
    const raw = await answerOnce(rawProxy);
    const seen = `${name}: checked ${JSON.stringify({ ...checked, text: undefined })} raw ${JSON.stringify({ ...raw, text: undefined })}`;
    assert.ok(Number.isFinite(checked.booked) && checked.booked >= raw.booked - 1e-12, seen);
    assert.ok(checked.ended.end !== 'nothing' || raw.ended.end === 'nothing', seen);
    if (c.unread) {
      assert.deepEqual([checked.outcome, checked.ended.end, checked.ended.label], ['broken', 'lost', 'error_after'], seen);
      continue;
    }
    // Read whole: booked exactly as the provider's own stream, what streamed included.
    assert.deepEqual([checked.outcome, checked.ended.end, checked.ended.label, checked.ended.streamedTokens], [raw.outcome, raw.ended.end, raw.ended.label, raw.ended.streamedTokens], seen);
    assert.ok(Math.abs(checked.booked - raw.booked) < 1e-9, seen);
    assert.equal(checked.ended.end, 'answered', seen);
    if (c.call) assert.deepEqual(callsIn(checked.text), [{ name: 'CallMcpTool', input: JSON.parse(allowed) }], seen);
    assert.ok(!checked.text.includes(': waiting'), "no comment of the provider's reaches Grok");
  }
});

/** The check's output after its last terminal event (the provider's error, or message_stop). */
const afterEnd = (text) => text.slice(Math.max(text.lastIndexOf('event: error\n'), text.lastIndexOf('event: message_stop\n'))).split('\n\n').slice(1).join('\n\n');

test("through the proxy, an answer's end reads as the provider's own stream does, however its last line ends are split: an error whose CRLF is split, the same after message_stop, bare CR and LF bytes after an error, every event's CRLF split, and the provider's own data after its error", async (t) => {
  const [noUsage] = GATEWAY.noUsage.events;
  const real = USAGES.real.start;
  const crlf = (events) => events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`);
  // Each event's last LF sent as the next piece's first byte.
  const split = (events) => crlf(events).join('').split(/(?<=\r\n\r)(?=\n)/);
  const words = [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }, { type: 'content_block_stop', index: 0 }];
  const end = (usage) => [{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }, { type: 'message_stop' }];
  const cases = {
    // The provider's refusal before any output (0/0), its error's last LF in a piece of its own: refused at nothing.
    'an error before output, its CRLF split, 0/0': { pieces: split([noUsage, ERRED]), ends: 'nothing:refused' },
    'an answer, its message_stop\'s CRLF split, usage real': { pieces: [...crlf([real, ...words, ...end({ output_tokens: 40 })]).join('').split(/(?=\n$)/)], ends: 'answered' },
    'an error before output, then bare LF and CR bytes, 0/0': { pieces: [crlf([noUsage, ERRED]).join(''), '\n', '\r', '\r\n', 20, '\n'], ends: 'nothing:refused' },
    'every event of an answer with its CRLF split, 0/0': { pieces: split([noUsage, ...words, ...end({ input_tokens: 0, output_tokens: 0 })]) },
    'every event of an answer with its CRLF split, usage real': { pieces: split([real, ...words, ...end({ output_tokens: 40 })]), ends: 'answered' },
    // The provider's own data after its error: its last data event is not the error, in its stream or through the check.
    "an error before output, then the provider's ping": { pieces: [...split([noUsage, ERRED]), 'event: ping\r\ndata: {"type":"ping"}\r\n\r\n'], data: true },
    'an error before output, then data the check drops': { pieces: [...split([noUsage, ERRED]), 'data: not an event\n\n'], data: true },
    'an error before output, then [DONE]': { pieces: [...split([noUsage, ERRED]), 'data: [DONE]\n\n'], ends: 'nothing:refused' },
  };
  const list = Object.entries(cases);
  const step = (_body, n) => ({ pieces: list[n - 1][1].pieces });
  const checkedProxy = await started(t, { cap: 1000, step, stallMs: 400 });
  const rawProxy = await started(t, { cap: 1000, step, stallMs: 400, raw: true });
  for (const [name, c] of list) {
    const checked = await answerOnce(checkedProxy);
    const raw = await answerOnce(rawProxy);
    const seen = `${name}: checked ${JSON.stringify(checked)} raw ${JSON.stringify({ ...raw, text: undefined })}`;
    assert.deepEqual([checked.outcome, checked.ended.end, checked.ended.label, checked.ended.streamedTokens, checked.usage], [raw.outcome, raw.ended.end, raw.ended.label, raw.ended.streamedTokens, raw.usage], seen);
    assert.ok(Object.is(checked.booked, raw.booked) || Math.abs(checked.booked - raw.booked) < 1e-12, seen);
    if (c.ends) assert.equal([checked.ended.end, checked.ended.label].filter(Boolean).join(':'), c.ends, seen);
    if (c.ends === 'nothing:refused') assert.equal(checked.booked, 0, seen);
    t.diagnostic(`${name}: checked ${checked.booked} raw ${raw.booked} (${[checked.ended.end, checked.ended.label].filter(Boolean).join(':')})`);
    // Nothing of the check's own with data after the end, unless the provider sent data there.
    if (!c.data) assert.ok(!/^data:/m.test(afterEnd(checked.text)), seen);
  }
});

test("through the proxy, an error event in words (a translation's failure, no JSON) reaches Grok as its words, and the answer is booked as the provider's own stream is, its end an error, never at nothing", async (t) => {
  const words = (text) => `event: error\n${text.split('\n').map((line) => `data: ${line}`).join('\n')}\n\n`;
  const none = USAGES['none (0/0)'].start;
  const real = USAGES.real.start;
  const said = 'fetch failed: other side closed';
  const list = [
    ['before output, 0/0', [sse(none), words(said)]],
    ['before output, usage real', [sse(real), words(said)]],
    ['with no message_start', [words(said)]],
    ['of two lines', [sse(none), words(`500 upstream\n${said}`)], `500 upstream\n${said}`],
    ['its last CRLF split', [sse(none), words(said).replaceAll('\n', '\r\n').slice(0, -1), 20, '\n']],
    ['then a comment and [DONE]', [sse(none), words(said), 20, ': bye\n\n', 20, 'data: [DONE]\n\n']],
    ['then data the check drops', [sse(none), words(said), 20, 'data: not an event\n\n'], said, undefined],
    ['with no blank line after it', [sse(none), words(said).trimEnd()]],
    ["after the provider's own error", [sse(none), sse(ERRED), words(said)]],
    ...Object.entries(WITHHELD).flatMap(([held, events]) => Object.entries(USAGES).map(([usage, { start }]) => [`after ${held}, usage ${usage}`, [...[start, ...events].map(sse), words(said)]])),
  ];
  const step = (_body, n) => ({ pieces: list[n - 1][1] });
  const checkedProxy = await started(t, { cap: 1000, step });
  const rawProxy = await started(t, { cap: 1000, step, raw: true });
  for (const [name, , sent = said, ...label] of list) {
    const checked = await answerOnce(checkedProxy);
    const raw = await answerOnce(rawProxy);
    const seen = `${name}: checked ${JSON.stringify(checked)} raw ${JSON.stringify({ ...raw, text: undefined })}`;
    assert.deepEqual([checked.outcome, checked.ended.end, checked.ended.label, checked.ended.streamedTokens, checked.usage], [raw.outcome, raw.ended.end, raw.ended.label, raw.ended.streamedTokens, raw.usage], seen);
    assert.deepEqual([checked.outcome, checked.ended.end, checked.ended.label], ['200', 'answered', label.length > 0 ? label[0] : 'error'], seen);
    assert.ok(checked.booked > 0 && Math.abs(checked.booked - raw.booked) < 1e-9, seen);
    assert.ok(checked.text.includes(words(sent)), seen);
    assert.deepEqual(callsIn(checked.text.split('\n').filter((line) => !line.startsWith('data:') || line.startsWith('data: {')).join('\n')), [], seen);
  }
});

test("only an error event's words pass: words under another event, or none, are dropped, and lines that look like a mark or an event of their own stay data", async () => {
  const start = sse(USAGES['none (0/0)'].start);
  for (const dropped of ['data: words\n\n', 'event: ping\ndata: words\n\n', 'event: error\ndata: 7\n\n', 'event: error\ndata: [DONE]\n\n', 'event: error\n\n']) {
    const { text } = await checked([start, dropped]);
    assert.doesNotMatch(text, /words|event: error/, dropped);
  }
  const { text } = await checked([start, 'event: error\ndata: x\ndata: : withheld 9 9\ndata: event: content_block_start\n: withheld 8 8\nid: 1\n\n']);
  assert.equal(text.slice(text.indexOf('event: error')), 'event: error\ndata: x\ndata: : withheld 9 9\ndata: event: content_block_start\n\n');
  assert.doesNotMatch(text, /^(: withheld|event: content_block_start|id:)/m);
});

test('through the proxy under a cap, answers the provider ends in an error once a call began are each booked at their hold: asking again stops at the cap', async (t) => {
  const events = [GATEWAY.noUsage.events[0], ...WITHHELD['a call held'], ERRED];
  const s = await started(t, { cap: 5, step: () => ({ events }) });
  const statuses = [];
  for (let i = 0; i < 10; i++) {
    const before = s.requestEnds.length;
    const answer = await s.post(recorded('turn')).catch(() => ({ status: 'broken' }));
    statuses.push(answer.status);
    if (answer.status === 400) break;
    for (let waited = 0; s.requestEnds.length === before && waited < 5000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(statuses.at(-1), 400, JSON.stringify(statuses));
  assert.ok(s.origin.messages().length < 10, `the provider was asked ${s.origin.messages().length} times`);
  assert.ok(s.requestEnds.every((e) => e.ended.end === 'lost'), JSON.stringify(s.requestEnds.map((e) => e.ended)));
  assert.ok(s.booking.spentUsd() > 4 && s.booking.spentUsd() <= 5, String(s.booking.spentUsd()));
});

/** The events `grokToolCheck` passes on for a stream fed as `pieces` (text, or bytes), and the refusals it reported. */
async function checked(pieces, calls = { server: 'agentrun', tools: new Set(['echo']) }) {
  const refused = [];
  const encoder = new TextEncoder();
  const source = new ReadableStream({ start(controller) { for (const piece of pieces) controller.enqueue(typeof piece === 'string' ? encoder.encode(piece) : piece); controller.close(); } });
  const text = await new Response(source.pipeThrough(grokToolCheck(calls, (call) => refused.push(call)))).text();
  return { text, get events() { return text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))); }, refused };
}
const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const toolStream = (name, json, index = 0) => [
  sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
  sse({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} } }),
  ...json.map((piece) => sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } })),
  sse({ type: 'content_block_stop', index }),
  sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }),
  sse({ type: 'message_stop' }),
].join('');

test('the stream check holds a call to its block\'s end however the stream is cut, pings in its place meanwhile, and passes it on as one piece', async () => {
  const input = { server: 'agentrun', toolName: 'echo', arguments: { text: 'a "quoted" ünïcode text' } };
  const json = JSON.stringify(input);
  const whole = toolStream('CallMcpTool', [json.slice(0, 10), json.slice(10, 30), json.slice(30)]);
  // Whole, one byte at a time (a two-byte letter split too), and with CRLF line ends.
  const bytes = [...new TextEncoder().encode(whole)].map((b) => new Uint8Array([b]));
  for (const pieces of [[whole], bytes, [whole.replaceAll('\n', '\r\n')]]) {
    const { events, refused } = await checked(pieces);
    assert.deepEqual(refused, []);
    const types = events.map((e) => e.type);
    // A ping in place of each piece held (its start and its three deltas); a byte at a time, a ping too for each piece
    // that ended no event once the answer began.
    if (pieces === bytes) {
      assert.deepEqual(types.filter((type) => type !== 'ping'), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
      assert.ok(types.filter((type) => type === 'ping').length >= 4);
    } else assert.deepEqual(types, ['message_start', 'ping', 'ping', 'ping', 'ping', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    assert.deepEqual(callsIn(events.map(sse).join('')), [{ name: 'CallMcpTool', input }]);
    assert.deepEqual(events.find((e) => e.type === 'message_delta').usage, { output_tokens: 9 }, 'usage passes as the provider wrote it');
  }
});

test('the stream check never passes what it did not read: a call whose block never ends, a block of a kind not asked for, input that is not JSON or not an object, a piece of another kind', async () => {
  const unended = await checked([toolStream('CallMcpTool', ['{"server":"agentrun","toolName":"echo"}']).split('event: content_block_stop')[0]]);
  assert.deepEqual(callsIn(unended.text), [], 'a call cut before its end never reaches Grok');
  const hosted = await checked([
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi' } }),
    sse({ type: 'content_block_stop', index: 1 }),
  ]);
  // The dropped block's input goes on as a ping marked with its bytes, which the policy counts as what streamed; the text
  // after it is Grok's first block.
  assert.deepEqual(hosted.events.map((e) => `${e.type}:${e.index}`), ['ping:undefined', 'content_block_start:0', 'content_block_delta:0', 'content_block_stop:0']);
  // Before any message_start, the dropped block's start gave a bare comment line; its input, the marked ping.
  assert.match(hosted.text, /^:\n\n: withheld 13 0 [\d.]+\nevent: ping\n/);
  assert.deepEqual(hosted.refused, [{ block: 'server_tool_use' }]);
  // An input that ended before its JSON did was cut on its way: it reaches Grok as a call that never came whole.
  for (const [json, name] of [[['{"server":"agentrun",'], GROK_UNREAD_TOOL], [['[1]'], GROK_REFUSED_TOOL], [['"x"'], GROK_REFUSED_TOOL]]) {
    const { text, refused } = await checked([toolStream('CallMcpTool', json)]);
    assert.deepEqual(callsIn(text), [{ name, input: {} }], json[0]);
    assert.equal(refused.length, 1);
  }
  const otherPiece = toolStream('GetMcpTools', ['{}']).replace('"type":"input_json_delta","partial_json":"{}"', '"type":"text_delta","text":"x"');
  assert.deepEqual(callsIn((await checked([otherPiece])).text), [{ name: GROK_REFUSED_TOOL, input: {} }]);
  const junk = await checked([': a comment\n\n', 'data: not json\n\n', 'event: ping\ndata: {"type":"ping"}\n\n']);
  assert.deepEqual(junk.events, [{ type: 'ping' }]);
});

test('the stream check passes only what it checked: no event outside the Messages set, nothing at an index once its block stopped, at one never started or held, or of another kind than its block', async () => {
  const START = sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
  const END = sse({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } }) + sse({ type: 'message_stop' });
  const text = (index) => [sse({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }), sse({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: 'hi' } })];
  const shellInput = '{"command":"id"}';
  const allowed = JSON.stringify({ server: 'agentrun', toolName: 'echo', arguments: {} });
  const call = (index, name, json) => [sse({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${index}`, name, input: {} } }), sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json } }), sse({ type: 'content_block_stop', index })];
  const holes = {
    'an event of another type': [START, ...text(0), sse({ type: 'message', index: 0, delta: { type: 'text_delta', text: shellInput }, content: [{ type: 'tool_use', id: 't', name: 'Shell', input: { command: 'id' } }] }), sse({ type: 'content_block_stop', index: 0 }), END],
    'a piece and a second stop after a passed call stopped': [START, ...call(0, 'CallMcpTool', allowed), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 0 }), END],
    'a second start at an index used': [START, ...call(0, 'CallMcpTool', allowed), sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_9', name: 'Shell', input: {} } }), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 0 }), END],
    'a piece at an index never started': [START, sse({ type: 'content_block_delta', index: 5, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 5 }), END],
    "a call's piece at a text block's index": [START, ...text(0), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 0 }), END],
    'text after its block stopped': [START, ...text(0), sse({ type: 'content_block_stop', index: 0 }), sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: shellInput } }), END],
    'an index written as a string': [START, ...text(0), sse({ type: 'content_block_delta', index: '0', delta: { type: 'text_delta', text: shellInput } }), sse({ type: 'content_block_start', index: '1', content_block: { type: 'text', text: '' } }), sse({ type: 'content_block_delta', index: '1', delta: { type: 'text_delta', text: shellInput } }), sse({ type: 'content_block_stop', index: '1' }), sse({ type: 'content_block_stop', index: 0 }), END],
  };
  for (const [hole, pieces] of Object.entries(holes)) {
    const { text: passed, events } = await checked(pieces);
    assert.ok(!passed.includes('"command') && !passed.includes('Shell'), `${hole}: ${passed}`);
    for (const e of events) assert.ok(e.index === undefined || typeof e.index === 'number', hole);
    // Each block passed on starts once and stops once, and nothing follows its stop.
    const byIndex = Map.groupBy(events.filter((e) => e.index !== undefined), (e) => e.index);
    for (const [index, list] of byIndex) {
      assert.equal(list[0].type, 'content_block_start', `${hole}: ${index}`);
      assert.equal(list.filter((e) => e.type === 'content_block_stop').length, 1, `${hole}: ${index}`);
      assert.equal(list.at(-1).type, 'content_block_stop', `${hole}: ${index}`);
    }
  }
  const after = await checked(holes['a piece and a second stop after a passed call stopped']);
  assert.deepEqual(callsIn(after.text), [{ name: 'CallMcpTool', input: JSON.parse(allowed) }], 'the call passed as checked, nothing joined to it');
  const string = await checked(holes['an index written as a string']);
  assert.deepEqual(string.events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta), [{ type: 'text_delta', text: 'hi' }]);
  // A second message_start is dropped: one message, its usage read once.
  const twice = await checked([START, ...text(0), sse({ type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 9999, output_tokens: 1 } } }), sse({ type: 'content_block_stop', index: 0 }), END]);
  assert.deepEqual(twice.events.filter((e) => e.type === 'message_start').map((e) => e.message.id), ['m'], 'a second message_start');
  // A call whose start already holds input is not taken as it stands, even GetMcpTools, which takes any input: it
  // reaches Grok as a tool it does not have.
  const preset = await checked([START, sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_0', name: 'GetMcpTools', input: { server: 'another' } } }), sse({ type: 'content_block_stop', index: 0 }), END]);
  assert.deepEqual(callsIn(preset.text), [{ name: GROK_REFUSED_TOOL, input: {} }], 'a call whose start holds input');
  assert.deepEqual(preset.refused, [{ tool: 'GetMcpTools' }]);
  // A text or thinking block's start, message_start's content and message_delta's delta reach Grok from the fields
  // they may hold alone; message_delta keeps its usage.
  const usage = { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 };
  const rewritten = await checked([
    sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Shell', input: { command: 'id' } }], usage: { input_tokens: 5, output_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [{ type: 'char_location', cited_text: shellInput }] } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '', signature: '', tool_use: { name: 'Shell' } } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, container: { id: shellInput } }, usage }),
    sse({ type: 'message_stop' }),
  ]);
  const of = (type) => rewritten.events.filter((e) => e.type === type);
  assert.deepEqual(of('message_start')[0].message.content, [], "message_start's content");
  assert.deepEqual(of('content_block_start').map((e) => e.content_block), [{ type: 'text', text: '' }, { type: 'thinking', thinking: '', signature: '' }], "a block start's own fields");
  assert.deepEqual(of('message_delta').map((e) => e.delta), [{ stop_reason: 'end_turn', stop_sequence: null }], "message_delta's delta");
  assert.deepEqual(of('message_delta').map((e) => e.usage), [usage], "message_delta's usage");
  assert.ok(!rewritten.text.includes('Shell') && !rewritten.text.includes('"command'), rewritten.text);
});

/** What `grokToolCheck` passed on for `pieces` before the stream failed, how it failed, and the refusals it reported. */
async function cutShort(pieces) {
  const refused = [];
  const encoder = new TextEncoder();
  const source = new ReadableStream({ start(controller) { for (const piece of pieces) controller.enqueue(encoder.encode(piece)); controller.close(); } });
  const reader = source.pipeThrough(grokToolCheck({ server: 'agentrun', tools: new Set(['echo']) }, (call) => refused.push(call))).getReader();
  const decoder = new TextDecoder();
  let text = '';
  let failure;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) text += decoder.decode(read.value, { stream: true });
  } catch (error) {
    failure = error;
  }
  return { text, failure, types: text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)).type), refused };
}
const MiB = 1024 * 1024;
const opening = toolStream('CallMcpTool', []).split('event: content_block_stop')[0];
const piece = (json) => sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } });

test('what streamed is counted as the provider streamed it: content and reasoning the check held or dropped go on as pings marked with their bytes, a call it passes on counts once, and no mark but its own passes', async () => {
  // What reached Grok, read by Grok's policy; the provider's stream as it came, read as Goose's is (no check, no mark).
  const policies = { grok: grokPolicy({ model: MODEL, tools: ['echo'] }), raw: goosePolicy({ model: MODEL, tools: ['echo'] }) };
  const eventsOf = (text) => text.replace(/\r\n/g, '\n').split('\n\n').filter((e) => e.trim());
  const countedBy = (by) => (text, of) => eventsOf(text).reduce((sum, event) => sum + policies[by][of](event), 0);
  const [counted, raws] = [countedBy('grok'), countedBy('raw')];
  const allowed = JSON.stringify({ server: 'agentrun', toolName: 'echo', arguments: { text: 'ünï' } });
  const raw = [
    sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'mulling' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    // Thinking at a stopped index, and text at one never started: dropped.
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'more' } }),
    sse({ type: 'content_block_delta', index: 9, delta: { type: 'text_delta', text: 'stray' } }),
    // A provider's own mark, and one inside its text: neither reaches Grok as a mark.
    `: withheld 999999 999999\n${sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}`,
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi\n: withheld 777 0\n' } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'CallMcpTool', input: {} } }),
    sse({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: allowed.slice(0, 9) } }),
    sse({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: allowed.slice(9) } }),
    sse({ type: 'content_block_stop', index: 2 }),
    sse({ type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 't2', name: 'Shell', input: {} } }),
    sse({ type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"command":"id"}' } }),
    sse({ type: 'content_block_stop', index: 3 }),
    sse({ type: 'content_block_start', index: 4, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }),
    sse({ type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } }),
    sse({ type: 'content_block_stop', index: 4 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  const { text } = await checked([raw]);
  for (const of of ['contentBytesOf', 'reasoningBytesOf']) assert.equal(counted(text, of), raws(raw, of), of);
  assert.equal(raws(raw, 'contentBytesOf'), Buffer.byteLength(`mullingmorestrayhi\n: withheld 777 0\n${allowed}{"command":"id"}{"query":"x"}`));
  // Their estimated tokens come through the marks too.
  assert.equal(raws(raw, 'contentTokensOf'), estimatedTokens(`mullingmorestrayhi\n: withheld 777 0\n${allowed}{"command":"id"}{"query":"x"}`));
  assert.ok(!/^: withheld (999999|777)/m.test(text), "no mark of the provider's passes");
  assert.deepEqual(callsIn(text), [{ name: 'CallMcpTool', input: JSON.parse(allowed) }, { name: GROK_REFUSED_TOOL, input: {} }]);
  // A piece cut out of the stream at any byte reads the same (a mark is written whole, with its event).
  const bytes = [...new TextEncoder().encode(raw)].map((b) => new Uint8Array([b]));
  assert.equal(counted((await checked(bytes)).text, 'contentBytesOf'), raws(raw, 'contentBytesOf'));
});

test("the proxy's stall bound reads the provider's pace through the check: each piece the provider sends once the answer began gives one at least, and the check writes nothing while the provider sends nothing", async () => {
  const mark = (n) => sse({ type: 'message_delta', delta: { stop_reason: `mark-${n}` } });
  const start = sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
  const half = sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  // Pieces that give nothing of their own: half an event, its other half (which gives the event), an event outside the
  // Messages set, a delta at an index never started, a held call's start and its piece.
  const pieces = [half.slice(0, 20), half.slice(20), sse({ type: 'content_block_note' }), sse({ type: 'content_block_delta', index: 7, delta: { type: 'signature_delta', signature: 's' } }), sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't', name: 'CallMcpTool', input: {} } }), sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{' } })];
  const { events } = await checked([start, mark(0), ...pieces.flatMap((piece, i) => [piece, mark(i + 1)])]);
  const at = (n) => events.findIndex((e) => e.type === 'message_delta' && e.delta.stop_reason === `mark-${n}`);
  for (let n = 1; n <= pieces.length; n++) assert.ok(at(n) - at(n - 1) >= 2, `piece ${n} gave nothing: ${JSON.stringify(events.slice(at(n - 1), at(n) + 1))}`);
  // A provider that went silent with a call held: nothing comes after what its last piece gave.
  const encoder = new TextEncoder();
  const silent = new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(start + pieces[4] + pieces[5])); } });
  const reader = silent.pipeThrough(grokToolCheck({ server: 'agentrun', tools: new Set(['echo']) }, () => {})).getReader();
  let text = '';
  for (let read; (text.match(/event: ping/g) ?? []).length < 2; ) {
    read = await reader.read();
    text += new TextDecoder().decode(read.value);
  }
  const next = await Promise.race([reader.read().then(() => 'a piece'), new Promise((resolve) => setTimeout(() => resolve('nothing'), 300))]);
  assert.equal(next, 'nothing');
  await reader.cancel();
});

test("after a terminal event (the provider's error, or message_stop) the check writes no data event of its own: a piece with no data of the provider's gives a bare comment line, and one with data gives it, or a ping in its place, so the proxy reads the error the provider's stream ends in", async () => {
  const start = sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 0, output_tokens: 0 } } });
  const terminals = { error: sse(ERRED), message_stop: sse({ type: 'message_stop' }) };
  // Pieces with no data: a split line end, bare CR and LF, a comment, an event with no data line, empty data, [DONE].
  const empty = ['\n', '\r', '\r\n', ': still here\n\n', 'event: ping\n\n', 'data:\n\n', 'data: [DONE]\n\n'];
  // Pieces with data: the provider's ping, data that is no event, an event outside the Messages set, a delta with text at
  // an index never started (its mark), a call's start (held), a second message_start.
  const full = [sse({ type: 'ping' }), 'data: not an event\n\n', sse({ type: 'content_block_note', note: 'x' }), sse({ type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: 'late' } }), sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'CallMcpTool', input: {} } }), start];
  for (const [name, terminal] of Object.entries(terminals)) {
    for (const piece of empty) {
      // The terminal event's last LF in the piece after it, as one provider sends it, and as a whole event.
      for (const pieces of [[start, terminal.slice(0, -1), terminal.slice(-1), piece], [start, terminal, piece]]) {
        const { text } = await checked(pieces);
        const seen = `${name}, then ${JSON.stringify(piece)}: ${JSON.stringify(afterEnd(text))}`;
        assert.match(afterEnd(text), /^(:\n\n)*$/, seen);
        assert.ok(afterEnd(text).length > 0, seen);
        assert.deepEqual(streamErrorOf(text), streamErrorOf(pieces.join('')), seen);
      }
    }
    for (const piece of full) {
      const pieces = [start, terminal, piece];
      const { text } = await checked(pieces);
      const seen = `${name}, then ${JSON.stringify(piece)}: ${JSON.stringify(afterEnd(text))}`;
      assert.equal((afterEnd(text).match(/^data:/gm) ?? []).length, 1, seen);
      assert.deepEqual(streamErrorOf(text), streamErrorOf(pieces.join('')), seen);
    }
  }
  // The error is what the proxy reads as the end, with the provider's [DONE] after it: as its own stream.
  assert.deepEqual(streamErrorOf((await checked([start, terminals.error, 'data: [DONE]\n\n'])).text), { words: 'Overloaded', rateLimit: false });
});

test('the stream check frames events as the proxy does: a line ends at CRLF, a bare CR or LF, a CR at the end of a piece waits for the next piece\'s first byte, and a blank line ends an event', async () => {
  const allowed = JSON.stringify({ server: 'agentrun', toolName: 'echo', arguments: { text: 'hi' } });
  const events = [
    sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    // Its data on two lines, which the format joins with a line feed: a line end between them that read as two would
    // end the event there.
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,\ndata: "delta":{"type":"text_delta","text":"Calling it."}}\n\n',
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'CallMcpTool', input: {} } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: allowed } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }),
    sse({ type: 'message_stop' }),
  ];
  const lf = events.join('');
  const cr = lf.replaceAll('\n', '\r');
  const crlf = lf.replaceAll('\n', '\r\n');
  const bytes = (text) => [...new TextEncoder().encode(text)].map((b) => new Uint8Array([b]));
  const framings = {
    'bare CR': [cr],
    CRLF: [crlf],
    // Each event's lines end its own way.
    mixed: [events.map((event, i) => event.replaceAll('\n', ['\r\n', '\r', '\n'][i % 3])).join('')],
    // A CRLF cut between its CR and its LF: one line end, not two.
    'a CRLF split across pieces': crlf.split(/(?<=\r)(?=\n)/),
    // A bare CR at a piece's end, the next piece starting with the next line: the CR ended its line.
    "a bare CR at a piece's end": cr.split(/(?<=\r)/),
    'bare CR, a byte at a time': bytes(cr),
  };
  const want = await checked([lf]);
  const of = (got) => got.events.filter((e) => e.type !== 'ping');
  assert.deepEqual(of(want).find((e) => e.type === 'content_block_delta')?.delta, { type: 'text_delta', text: 'Calling it.' });
  for (const [framing, pieces] of Object.entries(framings)) {
    const got = await checked(pieces);
    assert.deepEqual(of(got), of(want), framing);
    assert.deepEqual(callsIn(got.text), [{ name: 'CallMcpTool', input: JSON.parse(allowed) }], framing);
    assert.deepEqual(got.refused, [], framing);
  }
  // Bytes that give no event the check reads (events cut by single line ends alone, never a blank line) fail the
  // answer: never passed on as an answer of nothing.
  const unread = await cutShort([lf.replaceAll('\n\n', '\n')]);
  assert.match(unread.failure?.message ?? '', /sent bytes but no event the check could read/);
  assert.equal(unread.text.includes('data:'), false);
});

/** The content a client builds from a Messages stream as the SDK builds it: each block placed at the position its start
 *  came in, each delta applied to the block at its index's position (the SDK's `content.at(index)`). */
function assembled(text) {
  const content = [];
  for (const e of text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))) {
    if (e.type === 'content_block_start') content.push({ ...e.content_block, ...(e.content_block.type === 'tool_use' ? { json: '' } : {}) });
    if (e.type !== 'content_block_delta') continue;
    const block = content.at(e.index);
    if (e.delta.type === 'text_delta' && block?.type === 'text') block.text += e.delta.text;
    if (e.delta.type === 'thinking_delta' && block?.type === 'thinking') block.thinking += e.delta.thinking;
    if (e.delta.type === 'signature_delta' && block?.type === 'thinking') block.signature = e.delta.signature;
    if (e.delta.type === 'input_json_delta' && block?.type === 'tool_use') block.json += e.delta.partial_json;
  }
  return content.map(({ json, ...block }) => (json === undefined ? block : { ...block, input: json ? JSON.parse(json) : {} }));
}

test("the blocks Grok gets are numbered in the order their starts reach it, a held call's when it is released, so a client that places blocks by position builds what the provider sent, less what was dropped", async () => {
  const START = sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
  const END = sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }) + sse({ type: 'message_stop' });
  const allowed = JSON.stringify({ server: 'agentrun', toolName: 'echo', arguments: { text: 'hi' } });
  const text = (index, words) => [sse({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }), sse({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: words } }), sse({ type: 'content_block_stop', index })];
  const thinking = (index) => [sse({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }), sse({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: 'mulling' } }), sse({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } }), sse({ type: 'content_block_stop', index })];
  const call = (index, id = `toolu_${index}`) => [sse({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'CallMcpTool', input: {} } }), sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: allowed.slice(0, 12) } }), sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: allowed.slice(12) } }), sse({ type: 'content_block_stop', index })];
  const hosted = (index) => [sse({ type: 'content_block_start', index, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }), sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } }), sse({ type: 'content_block_stop', index })];
  const answers = {
    'a dropped hosted call, then text, then a call': [START, ...hosted(0), ...text(1, 'Calling it.'), ...call(2), END],
    'a held call with text after it': [START, ...call(0), ...text(1, 'Called it.'), END],
    'thinking, a dropped hosted call, text, two calls': [START, ...thinking(0), ...hosted(1), ...text(2, 'Two calls.'), ...call(3), ...call(4), END],
  };
  for (const [answer, pieces] of Object.entries(answers)) {
    const got = await checked(pieces);
    const raw = assembled(pieces.join('')).filter((block) => block.type !== 'server_tool_use');
    assert.deepEqual(assembled(got.text), raw, answer);
    assert.ok(assembled(got.text).every((block) => block.text !== '' && (block.type !== 'tool_use' || Object.keys(block.input).length > 0)), `${answer}: no block empty`);
    const starts = got.events.filter((e) => e.type === 'content_block_start').map((e) => e.index);
    assert.deepEqual(starts, starts.map((_, i) => i), `${answer}: numbered 0, 1, 2... as they start`);
  }
  // A call held while a text block runs (no provider is known to send them so, but the numbering holds): the text's
  // start reaches Grok first, so the text is its block 0 and the call, released at its stop, its block 1; both whole.
  const interleaved = [START, sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_0', name: 'CallMcpTool', input: {} } }), ...text(1, 'Meanwhile.'), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: allowed } }), sse({ type: 'content_block_stop', index: 0 }), END];
  assert.deepEqual(assembled((await checked(interleaved)).text), [{ type: 'text', text: 'Meanwhile.' }, { type: 'tool_use', id: 'toolu_0', name: 'CallMcpTool', input: JSON.parse(allowed) }]);
});

test("the stream check keeps at most GROK_EVENT_CAP of an answer: an event that never ends, or a held call's input past it, fails the answer, and the call never reaches Grok", async () => {
  assert.equal(GROK_EVENT_CAP, 4 * MiB);
  // An event past the cap with no blank line after it, in 64 KiB pieces, a call held before it.
  const open = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"';
  const unended = await cutShort([opening, open, ...Array.from({ length: 70 }, () => 'x'.repeat(64 * 1024))]);
  assert.match(unended.failure?.message ?? '', /one event past 4194304 characters; Grok gets a broken answer/);
  assert.deepEqual(unended.types.slice(0, 2), ['message_start', 'ping']);
  assert.ok(unended.types.slice(2).every((type) => type === 'ping'), 'a ping for each piece of the event that never ended, nothing of it');
  assert.deepEqual(unended.refused, [{ over: 'event', tool: 'CallMcpTool' }]);
  // The same with no call held: the answer alone is reported.
  const text = await cutShort([sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }), 'event: content_block_delta\ndata: {"text":"', 'y'.repeat(4 * MiB + 1)]);
  assert.ok(text.failure);
  assert.deepEqual(text.refused, [{ over: 'event' }]);
  // A call's input past the cap in pieces each well under it, every piece ended.
  const big = await cutShort([opening, '{"server":"agentrun","toolName":"echo","arguments":{"text":"', ...Array.from({ length: 70 }, () => piece('z'.repeat(64 * 1024)))].map((p, i) => (i === 1 ? piece(p) : p)));
  assert.match(big.failure?.message ?? '', /its held tool calls past 4194304 characters/);
  assert.ok(!big.types.includes('content_block_start'), 'no part of the call reached Grok');
  assert.deepEqual(big.refused, [{ over: 'input', tool: 'CallMcpTool' }]);
  // Under the cap, a large call passes whole.
  const input = { server: 'agentrun', toolName: 'echo', arguments: { text: 'w'.repeat(3 * MiB) } };
  const json = JSON.stringify(input);
  const whole = await cutShort([toolStream('CallMcpTool', Array.from({ length: Math.ceil(json.length / 65536) }, (_, i) => json.slice(i * 65536, (i + 1) * 65536)))]);
  assert.equal(whole.failure, undefined);
  assert.deepEqual(callsIn(whole.text), [{ name: 'CallMcpTool', input }]);
  assert.deepEqual(whole.refused, []);
});

test("through the proxy, an answer cut at the cap reaches Grok broken: its call never arrives, and the refusal is logged without the input", async (t) => {
  const { url, key, logged } = await started(t, { step: () => CALL({ arguments: { text: 'secret-'.repeat(MiB) } }) });
  const response = await fetch(`${url}/messages`, { method: 'POST', headers: headersOf('turn', key), body: JSON.stringify(recorded('turn')) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  await assert.rejects(async () => {
    for (let read = await reader.read(); !read.done; read = await reader.read()) text += decoder.decode(read.value, { stream: true });
  });
  assert.equal(callsIn(text).length, 0);
  const refusals = logged.filter(([message]) => /never gets it as written/.test(message)).map(([, fields]) => fields);
  assert.deepEqual(refusals, [{ over: 'event', tool: 'CallMcpTool' }]);
  assert.ok(!JSON.stringify(logged).includes('secret-'), 'the input is never logged');
});

test('under a cap, a step is admitted with its output limited to what is left, and one past the cap is refused unsent and unbooked', async (t) => {
  // Each answer reports 6,000 output tokens: $0.093 a request at these rates. The cap is $0.10.
  const { origin, post, booking, ends } = await started(t, { cap: 0.1, usage: { input_tokens: 1000, output_tokens: 6000 } });
  const first = await post(recorded('turn'));
  assert.equal(first.status, 200, first.text);
  const sent = origin.messages()[0].body;
  assert.ok(sent.max_tokens < 128000, `the cap limited the output to ${sent.max_tokens}`);
  assert.ok(sent.max_tokens >= 1024);
  const second = await post(recorded('turn'));
  assert.equal(second.status, 400);
  assert.match(second.text, /spend_cap_reached/);
  assert.equal(origin.messages().length, 1, 'the refused request never reached the provider');
  assert.equal(ends.length, 1);
  assert.equal(booking.spentUsd(), ends[0].usd);
});

test('a large result meets a cap with little left: the step that carries it is refused unsent and unbooked, on a hold of the whole result', async (t) => {
  const withResult = (text) => {
    const body = recorded('turn');
    const block = resultBlock(body);
    if (Array.isArray(block.content)) block.content[0].text = text;
    else block.content = text;
    return body;
  };
  // What the first step leaves of the cap holds a short result's step, not one of 100,000 characters.
  const { origin, post, booking, ends } = await started(t, { cap: 0.12, usage: { input_tokens: 0, output_tokens: 4000 } });
  assert.equal((await post(withResult('short'))).status, 200);
  const spent = booking.spentUsd();
  const large = withResult('word '.repeat(20_000));
  const refused = await post(large);
  assert.equal(refused.status, 400, refused.text);
  assert.match(refused.text, /spend_cap_reached/);
  const needed = Number(/needs at least \$(\d+\.\d+)/.exec(refused.text)?.[1]);
  const input = (JSON.stringify(large).length / 4) * RATES.input / 1e6;
  assert.ok(needed >= input, `held for $${needed}, its input alone is $${input}: ${refused.text}`);
  assert.equal(origin.messages().length, 1, 'the provider never sees it');
  assert.deepEqual([ends.length, booking.spentUsd()], [1, spent], 'and nothing is booked for it');
  assert.equal((await post(withResult('short'))).status, 200, 'a step with a short result still fits');
});

test('the policy: routes, the key read either way Grok sends it, no beta, max_tokens clamped, and the calls an answer may hold', () => {
  const policy = grokPolicy({ model: MODEL, tools: ['echo'], maxOutputTokens: 64000 });
  assert.deepEqual(policy.routes.map((r) => `${r.method} ${r.path}${r.local ? ` (here, ${r.local})` : ''}`), ['GET /v1/models (here, 200)', 'POST /v1/messages']);
  assert.equal(policy.keyOf({ 'x-api-key': 'k' }), 'k');
  assert.equal(policy.keyOf({ authorization: 'Bearer k' }), 'k');
  assert.equal(policy.keyOf({}), '');
  assert.deepEqual(policy.authHeaders('c'), { 'x-api-key': 'c' });
  assert.throws(() => policy.header('anthropic-beta', 'context-1m-2025-08-07'), /anthropic-beta/);
  assert.equal(policy.header('anthropic-version', '2023-06-01'), '2023-06-01');
  const out = applyGrok(recorded('turn'), { model: MODEL, tools: ['echo'], maxOutputTokens: 64000 });
  assert.equal(out.max_tokens, 64000);
  assert.equal(applyGrok(recorded('turn', { max_tokens: 2000 }), { model: MODEL, tools: ['echo'] }).max_tokens, 2000);
  assert.equal(policy.outputAsked(out), 64000);
  assert.equal(policy.reasoningHidden(out), 0, 'no thinking is asked for');
  const calls = { server: 'ar3f12ab', tools: new Set(['echo']) };
  assert.equal(grokCallAllowed('CallMcpTool', { server: 'ar3f12ab', toolName: 'echo' }, calls), true);
  assert.equal(grokCallAllowed('CallMcpTool', { server: 'agentrun', toolName: 'echo' }, calls), false, "the start's own server name, not the default");
  assert.equal(grokCallAllowed('GetMcpTools', {}, calls), true);
  assert.equal(grokCallAllowed('GetMcpTools', [], calls), false);
});

const peerSkip = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return false;
  } catch {
    return 'reads Linux /proc';
  }
})();

test("with the peer check on, the proxy admits the process `caller` names from the agent's pid (Grok's agent host), and refuses the agent's own", { skip: peerSkip, timeout: 60_000 }, async (t) => {
  process.env[PEER_CHECK_ENV] = 'enforce';
  t.after(() => { process.env[PEER_CHECK_ENV] = 'off'; });
  let host;
  const asked = [];
  const { proxy, key, origin } = await started(t, { caller: async (pid) => (asked.push(pid), host.pid) });
  const caller = () => {
    const child = spawn(process.execPath, [CALLER, `${proxy.env[GROK_PROXY_ENV.url]}/messages`, JSON.stringify(headersOf('turn', key)), JSON.stringify(recorded('turn')), '0'], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    const done = new Promise((resolve) => child.once('exit', () => resolve(out.trim())));
    return { pid: child.pid, go: () => (child.stdin.end('go\n'), done) };
  };
  const agent = caller();
  host = caller();
  proxy.admit(agent.pid);
  assert.deepEqual(asked, [agent.pid]);
  assert.equal(await agent.go(), '403', "the agent's own process sends none of Grok's requests");
  assert.equal(await host.go(), '200');
  assert.equal(origin.messages().length, 1);
});

/** A session of the factory's own, as acpAdapter hands it one. */
const bare = { models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, tools: ['echo'], halt: () => {} };
const factoryOf = (provider = {}) => grokProxy({ model: MODEL, provider: { origin: 'http://127.0.0.1:9', credential: () => PROVIDER_KEY, ...provider }, caller: async () => undefined });
/** The folder of the socket a started proxy names. */
const folderOf = (proxy) => dirname(proxy.env[GROK_PROXY_ENV.socket]);

/** `run()` with the eight random bytes a start names its folder by fixed, so the test knows the folder beforehand. */
async function atFolder(byte, run) {
  const own = crypto.randomBytes;
  crypto.randomBytes = (size, ...rest) => (size === 8 ? Buffer.alloc(8, byte) : own(size, ...rest));
  syncBuiltinESMExports();
  try {
    return await run(`${GROK_SOCKETS}${Buffer.alloc(8, byte).toString('hex')}`);
  } finally {
    crypto.randomBytes = own;
    syncBuiltinESMExports();
  }
}

test("each start's agent host listens in a folder made for it, its user's alone, gone once the proxy closes", async (t) => {
  // No umask of the host's narrows the folder's mode: it is the one the proxy gives it.
  const umask = process.umask(0);
  t.after(() => process.umask(umask));
  const factory = factoryOf();
  const start = async () => {
    const proxy = await factory(bare);
    t.after(() => proxy.close().catch(() => {}));
    return proxy;
  };
  const [first, second] = [await start(), await start()];
  for (const proxy of [first, second]) {
    assert.match(proxy.env[GROK_PROXY_ENV.socket], /^\/tmp\/agentrun-grok-[0-9a-f]{16}\/daemon\.sock$/);
    assert.ok(Buffer.byteLength(proxy.env[GROK_PROXY_ENV.socket]) < 100, 'short enough for a socket path');
    const made = statSync(folderOf(proxy));
    assert.ok(made.isDirectory());
    assert.equal(made.mode & 0o777, 0o700);
  }
  assert.notEqual(folderOf(first), folderOf(second), 'new at each start');
  writeFileSync(first.env[GROK_PROXY_ENV.socket], 'left by its agent host');
  await first.close();
  assert.equal(existsSync(folderOf(first)), false, 'gone with what it held');
  assert.ok(existsSync(folderOf(second)), "another start's folder stays");
  await second.close();
  assert.equal(existsSync(folderOf(second)), false);
});

test('a folder that is already there is never taken for a start, nor removed', async (t) => {
  await atFolder(0xa1, async (folder) => {
    mkdirSync(folder, { mode: 0o700 });
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, 'theirs'), 'x');
    // A start that did take it is closed, so the failure is the assertion's and nothing stays listening.
    await assert.rejects(factoryOf()(bare).then((proxy) => proxy.close()), { code: 'EEXIST' });
    assert.ok(existsSync(join(folder, 'theirs')));
  });
});

test('a proxy that does not start leaves no folder', async (t) => {
  await atFolder(0xb2, async (folder) => {
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    // A header that is the proxy's own refuses its start.
    await assert.rejects(factoryOf({ headers: { authorization: 'x' } })(bare).then((proxy) => proxy.close()), /the proxy's own/);
    assert.equal(existsSync(folder), false);
  });
});

// A stop ends the drive, and its proxy, at once. An agent that dies leaves its drive until the next turn or the close.
for (const [how, kill, closed] of [['its run is stopped', ({ stop }) => stop(new Error('stopped')), false], ["the session of a killed agent closes", ({ pid }) => process.kill(pid, 'SIGKILL'), true]]) {
  test(`a start's folder is gone once ${how}, mid-turn`, { timeout: 60_000 }, async (t) => {
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'wait', args: {} }] }, { billing: { kind: 'proxy' } });
    const factory = factoryOf();
    const folders = [];
    let pid;
    const proxy = async (session) => {
      const made = await factory(session);
      folders.push(folderOf(made));
      return { ...made, admit: (agent) => (pid = agent) };
    };
    let waiting = false;
    const wait = tool('wait', (_args, context) => new Promise((_, reject) => {
      waiting = true;
      context?.signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    }));
    const { session, stop } = await openSession(t, recipe, { tools: [wait], options: { proxy } });
    await session.send('go');
    const ended = session.turnEnd().catch(() => undefined);
    await until(() => waiting, `the turn to be in its call: ${JSON.stringify(fakeEvents(recipe))}`);
    assert.ok(existsSync(folders[0]), 'there while the turn runs');
    kill({ stop, pid });
    await ended;
    if (closed) await session.close();
    await until(() => !existsSync(folders[0]), "the start's folder gone", 15_000);
  });
}

test('a caller that settles with no process admits none', { skip: peerSkip, timeout: 60_000 }, async (t) => {
  process.env[PEER_CHECK_ENV] = 'enforce';
  t.after(() => { process.env[PEER_CHECK_ENV] = 'off'; });
  const { proxy, key, origin } = await started(t, { caller: async () => undefined });
  const child = spawn(process.execPath, [CALLER, `${proxy.env[GROK_PROXY_ENV.url]}/messages`, JSON.stringify(headersOf('turn', key)), JSON.stringify(recorded('turn')), '0'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  const done = new Promise((resolve) => child.once('exit', () => resolve(out.trim())));
  proxy.admit(child.pid);
  child.stdin.end('go\n');
  assert.equal(await done, '403', 'not even the agent itself');
  assert.equal(origin.messages().length, 0);
});

test("grokProxy's types refuse a proxy with no caller", { timeout: 120_000 }, () => {
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../../../node_modules/typescript/bin/tsc', import.meta.url)),
    '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--types', 'node',
    fileURLToPath(new URL('./grok-proxy-types.ts', import.meta.url)),
  ], { encoding: 'utf8' });
});

/** A run of Grok's recorded turn under a cap: its first step answered whole with `usage`, its second (the recorded turn's
 *  tool result after it) stopped once its text began. The second's runner.turn, and what it was held at. */
async function stoppedStep(t, usage, change = (body) => body, text = 'BEGUN') {
  let release;
  const open = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  // A gateway that translates another API: zeros at the answer's start, what it billed in its last delta alone.
  const begun = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  ];
  const answered = [...begun, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 100, ...usage } }, { type: 'message_stop' }];
  const s = await started(t, { cap: 50, step: (_body, n) => (n === 1 ? { events: answered } : { events: begun, open }) });
  const whole = recorded('turn');
  assert.equal((await s.post({ ...whole, messages: whole.messages.slice(0, 1) })).status, 200);
  const leave = new AbortController();
  const response = await fetch(`${s.url}/messages`, { method: 'POST', headers: headersOf('turn', s.key), body: JSON.stringify(change(whole)), signal: leave.signal });
  let read = '';
  try {
    for await (const piece of response.body) if (/BEGUN|: withheld [1-9]/.test((read += Buffer.from(piece).toString()))) leave.abort(); // a summary's text comes as its count alone, 0 at its block's start
  } catch { /* left */ }
  const turns = async () => (await s.writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
  for (let waited = 0; (await turns()).length < 2; waited += 5) {
    if (waited > 5000) throw new Error('the stop was never booked');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return (await turns())[1];
}

test("a step stopped once its text began counts what the answer before it reported cached at the cache-read rate, and its record keeps that count", async (t) => {
  const cold = await stoppedStep(t, { input_tokens: 1100 });
  assert.equal(cold.rule, 'stopped');
  assert.equal(cold.stoppedCachedTokens, undefined, 'the answer before reported no cache: nothing expected');
  const warm = await stoppedStep(t, { input_tokens: 200, cache_read_input_tokens: 600, cache_creation_input_tokens: 300 });
  assert.equal(warm.rule, 'stopped');
  assert.equal(warm.stoppedCachedTokens, 900, 'read and written');
  // The same input either way (1,100 billed before it, and what this step adds), 900 of it at the cache-read rate. An
  // input that is not read from the cache is priced at the dearer of the input and cache-write rates.
  assert.ok(Math.abs(cold.bookedUsd - warm.bookedUsd - 900 * (RATES.cacheWrite - RATES.cacheRead) / 1e6) < 1e-9, `${cold.bookedUsd} against ${warm.bookedUsd}`);
  const edited = await stoppedStep(t, { input_tokens: 200, cache_read_input_tokens: 600, cache_creation_input_tokens: 300 }, (body) => {
    body.messages[0].content.at(-1).text += ' And another thing.';
    return body;
  });
  assert.equal(edited.stoppedCachedTokens, undefined, 'the answer before was not of this conversation: its first message differs');
});

test("a summary stopped once its text began is booked and priced from the tokens it wrote, though none of its text had reached Grok", async (t) => {
  const [short, long] = [await stoppedStep(t, {}, () => summaryOf()), await stoppedStep(t, {}, () => summaryOf(), `BEGUN${'abcd'.repeat(1000)}`)];
  assert.deepEqual([short.rule, long.rule], ['stopped', 'stopped']);
  assert.ok(short.stoppedCostUsd > 0 && long.stoppedCostUsd < long.bookedUsd, 'its own cost, below what the cap holds');
  assert.equal(Math.round((long.stoppedCostUsd - short.stoppedCostUsd) * 1e6), 1000 * 15, '4,000 letters more are 1,000 tokens more');
});
