// A login handed as its token that the provider refuses during the turn (HTTP 401), on the pinned Claude CLI against a
// local fake of the Messages API: the turn goes on in a new CLI on the host's next token, with nothing done twice and
// each answer booked once. Made-up tokens; no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as forward } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CLAUDE_LOGIN_TOKEN_REFUSED, claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const test = (name, fn) => nodeTest(name, { skip: problem && !required ? problem : false, timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-login-refused-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const [A, B, C] = ['a', 'b', 'c'].map((name) => `not-a-secret-refused-${name}`);
const ERRORS = { 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 429: 'rate_limit_error', 529: 'overloaded_error' };
const calls = (request) => request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result').length;

/**
 * A session on a login whose host hands `tokens` in turn, the next only once it was told the one before was refused.
 * `answer(token, n)` is the status of the token's `n`th model request (200: the fake answers it). The model calls `act`
 * `acts` times, then says "all done". `cutFirst`: the first answer ends at the model's output limit. `noRetry`: the
 * provider tells the CLI not to try again. `webSearch`: the CLI's own WebSearch is on. `noStream`: each stream ends empty, so the CLI asks again without one.
 */
async function session(t, { tokens = [A, B], answer, acts = 1, login = {}, attach, reply, cutFirst = false, noRetry = false, noStream = false, webSearch = false }) {
  const model = await fakeAnthropic({ reply: reply ?? ((request) => (calls(request) < acts ? { text: `Step ${calls(request) + 1}.`, tool: { name: 'mcp__hands__act', input: {} } } : { text: 'all done' })) });
  t.after(() => model.close());
  const asked = {};
  const gate = createServer((req, res) => {
    const token = (req.headers.authorization ?? '').replace('Bearer ', '');
    const messages = req.method === 'POST' && req.url.startsWith('/v1/messages');
    const status = messages ? answer(token, (asked[token] = (asked[token] ?? 0) + 1)) : 200;
    if (status !== 200) {
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json', ...(noRetry ? { 'x-should-retry': 'false' } : {}) });
      return res.end(JSON.stringify({ type: 'error', error: { type: ERRORS[status], message: 'made up' } }));
    }
    if (noStream && messages) {
      const chunks = [];
      return void req.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
        const sent = Buffer.concat(chunks);
        if (JSON.parse(sent).stream === true) return res.writeHead(200, { 'content-type': 'text/event-stream' }).end();
        forward(new URL(req.url, model.url), { method: req.method, headers: req.headers }, (answered) => answered.pipe(res.writeHead(answered.statusCode, answered.headers))).end(sent);
      });
    }
    req.pipe(forward(new URL(req.url, model.url), { method: req.method, headers: req.headers }, (answered) => {
      res.writeHead(answered.statusCode, answered.headers);
      if (!cutFirst || !messages || asked[A] !== 1) return answered.pipe(res);
      const chunks = [];
      answered.on('data', (chunk) => chunks.push(chunk)).on('end', () => res.end(Buffer.concat(chunks).toString().replace('"stop_reason":"end_turn"', '"stop_reason":"max_tokens"')));
    }));
  });
  await new Promise((resolve) => gate.listen(0, '127.0.0.1', resolve));
  t.after(() => { gate.closeAllConnections(); gate.close(); });

  const refused = [];
  const handed = [];
  const booked = [];
  const admitted = [];
  const events = [];
  const lost = [];
  let ran = 0;
  const stop = new AbortController();
  const spec = { key: 'step:refused', label: 'refused', system: ['Answer.'], context: 'fresh', tools: [{ name: 'act', description: 'Acts once.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: `acted ${(ran += 1)}` }) }] };
  const adapter = claudeAgentAdapter({
    model: 'claude-haiku-4-5', sessionsDir: join(ROOT, `s${Math.random().toString(36).slice(2)}`),
    ...(attach ? { attach: true } : {}),
    ...(webSearch ? { webSearch: true } : {}),
    login: {
      testBaseUrl: `http://127.0.0.1:${gate.address().port}`,
      token: async () => (handed.push(tokens[refused.length] ?? tokens.at(-1)), handed.at(-1)),
      refused: async (sent) => void refused.push(sent),
      ...login,
    },
  });
  const store = memorySessionStore();
  const opened = await adapter.open(spec, {
    store, writer: await store.open(spec.key), signal: stop.signal, onEvent: (event) => events.push(event), answerLost: (callId) => lost.push(callId),
    models: { beforeRequest: async () => { admitted.push(1); return admitted.length; }, afterRequest: async (usage, _ticket, ended) => void booked.push({ ...usage, end: ended.end }) },
  });
  t.after(() => opened.close().catch(() => {}));
  const answered = () => model.messages().filter((request) => request.status === 200);
  return { opened, stop, refused, handed, booked, admitted, events, lost, asked, answered, model, ran: () => ran, said: () => events.filter((e) => e.type === 'text').map((e) => e.delta).join('') };
}

/** Every answer the model gave is booked once, at its own tokens, and every admission is closed. */
function bookedOnce({ booked, admitted, answered }) {
  const answers = booked.filter((one) => one.end === 'answered');
  assert.equal(answers.length, answered().length, 'one booking per answer');
  assert.ok(answers.every((one) => one.input > 0 && one.output > 0 && one.billing === 'plan'), JSON.stringify(answers));
  assert.equal(booked.length, admitted.length, 'every admitted request is closed');
  assert.ok(booked.filter((one) => one.end !== 'answered').every((one) => one.input === 0 && one.output === 0), 'a refused request books no tokens');
}

test('a token refused on the first request: the host is told, and the turn goes on on its next token', async (t) => {
  const s = await session(t, { answer: (token) => (token === A ? 401 : 200) });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  assert.deepEqual([s.refused, s.handed], [[A], [A, B]]);
  assert.equal(s.ran(), 1);
  assert.equal(s.said(), 'Step 1.all done', 'the refusal is no word of the model');
  assert.ok(s.answered().every((request) => request.text.includes('Do it.') && !request.text.includes('Failed to authenticate')));
  bookedOnce(s);
});

test('a token refused after a tool call: the call is not run again, its result and the text before it are kept, and each answer is booked once', async (t) => {
  const s = await session(t, { acts: 2, answer: (token, n) => (token === A && n > 1 ? 401 : 200) });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  assert.deepEqual([s.refused, s.handed], [[A], [A, B]]);
  assert.equal(s.ran(), 2, 'each call ran once');
  assert.deepEqual(s.lost, [undefined], 'the host is told the answers so far may be lost');
  assert.equal(s.said(), 'Step 1.Step 2.all done');
  const resumed = s.answered()[1];
  assert.match(JSON.stringify(resumed.messages), /Step 1\..*acted 1/, 'the new CLI has the turn so far');
  assert.ok(!resumed.text.includes('Failed to authenticate'));
  assert.equal(s.events.filter((e) => e.type === 'tool_start').length, 2);
  assert.equal(s.events.filter((e) => e.type === 'turn_end').length, 1, 'one turn, ended once');
  bookedOnce(s);
});

test('a turn longer than several tokens gets a new one at each refusal, past the limit on crashed CLIs', async (t) => {
  const tokens = Array.from({ length: 6 }, (_, i) => `not-a-secret-refused-long-${i}`);
  const s = await session(t, { tokens, acts: 5, answer: (token, n) => (token !== tokens[5] && n > 1 ? 401 : 200) });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  assert.deepEqual(s.refused, tokens.slice(0, 5));
  assert.equal(s.ran(), 5);
  bookedOnce(s);
});

test('an answer cut at the output limit before the refusal is kept, said once, and the model goes on from it', async (t) => {
  const s = await session(t, { cutFirst: true, reply: (request) => ({ text: request.text.includes('Half of the answer') ? 'and the rest.' : 'Half of the answer, ' }), answer: (token, n) => (token === A && n > 1 ? 401 : 200) });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  assert.deepEqual(s.refused, [A]);
  assert.equal(s.said(), 'Half of the answer, and the rest.');
  assert.equal(JSON.stringify(s.answered()[1].messages).split('Half of the answer').length - 1, 1);
  bookedOnce(s);
});

test('a message sent while the token is refused reaches the model once, on the new token', async (t) => {
  let s;
  let steered;
  s = await session(t, { acts: 2, answer: (token, n) => {
    if (token !== A || n === 1) return 200;
    steered ??= s.opened.steer('And say it twice.', 'steer-1');
    return 401;
  } });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  await steered;
  assert.deepEqual(s.refused, [A]);
  assert.equal(s.ran(), 2);
  const last = JSON.stringify(s.answered().at(-1).messages);
  assert.equal(last.split('And say it twice.').length - 1, 1, last);
  assert.equal(last.split('Do it.').length - 1, 1, last);
  bookedOnce(s);
});

test('a client on the session sees one turn that goes on, and no refusal', async (t) => {
  const s = await session(t, { attach: true, answer: (token, n) => (token === A && n > 1 ? 401 : 200) });
  const frames = [];
  s.opened.attach({ send: (frame) => void frames.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  const results = frames.filter((frame) => frame.message?.type === 'result');
  assert.deepEqual(results.map((frame) => frame.message.is_error), [false], 'one result, the turn\'s');
  assert.match(JSON.stringify(frames), /all done/);
  assert.doesNotMatch(JSON.stringify(frames), /Failed to authenticate/);
});

test('an answer that came without a stream counts as one on the new token: the next refusal gets another', async (t) => {
  let s;
  s = await session(t, { noStream: true, tokens: [A, B, C], acts: 1, answer: (token) => (token === A || (token === B && s.answered().length > 0) ? 401 : 200) });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  assert.ok(s.answered().every((request) => request.body.stream !== true), 'no answer streamed');
  assert.deepEqual([s.refused, s.handed], [[A, B], [A, B, C]]);
  assert.equal(s.ran(), 1);
});

test("a token refused on the CLI's own web search: that search fails, and the turn goes on on the new token, where the next one runs", async (t) => {
  // The CLI makes each search as a model request of its own, inside the turn's WebSearch call.
  const searching = (request) => request.text.includes('Perform a web search for the query');
  const s = await session(t, {
    webSearch: true, answer: (token, n) => (token === A && n > 1 ? 401 : 200),
    reply: (request) => (searching(request) ? { text: 'made-up finding' } : calls(request) < 2 ? { tool: { name: 'WebSearch', input: { query: 'agentrun' } } } : { text: 'all done' }),
  });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
  assert.deepEqual([s.refused, s.handed], [[A], [A, B]]);
  const searches = s.events.filter((e) => e.type === 'tool_end');
  assert.deepEqual(searches.map((e) => [e.name, e.isError]), [['WebSearch', true], ['WebSearch', false]]);
  assert.match(searches[1].result, /made-up finding/);
  assert.equal(s.answered().filter(searching).length, 1, 'one search reached the model');
  assert.equal(s.said(), 'all done');
  assert.equal(s.events.filter((e) => e.type === 'turn_end').length, 1);
});

test('a second refusal ends the turn: one new token per refusal, never a third ask', async (t) => {
  const s = await session(t, { tokens: [A, B, C], answer: () => 401 });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'failed', error: CLAUDE_LOGIN_TOKEN_REFUSED });
  assert.deepEqual([s.refused, s.handed], [[A, B], [A, B]]);
  assert.deepEqual(Object.keys(s.asked), [A, B]);
  assert.equal(s.said(), '');
  bookedOnce(s);
  // In the host's words, where it has some.
  const own = await session(t, { tokens: [A, B], answer: () => 401, login: { refusedAgain: () => new Error('the host says so') } });
  await own.opened.send('Do it.');
  assert.deepEqual(await own.opened.turnEnd(), { status: 'failed', error: 'the host says so' });
});

test('the refused token handed again ends the turn, and no CLI is started on it', async (t) => {
  const s = await session(t, { tokens: [A], answer: () => 401 });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'failed', error: CLAUDE_LOGIN_TOKEN_REFUSED });
  assert.deepEqual([s.refused, s.handed], [[A], [A, A]]);
  const [requests] = Object.values(s.asked);
  assert.ok(requests <= 3, `the CLI's own tries alone: ${requests}`);
});

test('a host that gives no token after a refusal ends the turn in its own words', async (t) => {
  let asks = 0;
  const s = await session(t, { answer: () => 401, login: { token: async () => { if ((asks += 1) === 1) return A; throw new Error('the host went away'); } } });
  await s.opened.send('Do it.');
  assert.deepEqual(await s.opened.turnEnd(), { status: 'failed', error: 'the host went away' });
  assert.equal(asks, 2);
});

test('a session stopped while its host is asked ends at once, and starts no CLI on what the host answers later', async (t) => {
  let asks = 0;
  let answerLate;
  const waiting = new Promise((resolve) => (answerLate = resolve));
  const s = await session(t, { answer: (token) => (token === A ? 401 : 200), login: { token: async () => { if ((asks += 1) === 1) return A; s.stop.abort(new Error('the claim was lost')); return waiting; } } });
  await s.opened.send('Do it.');
  const end = await s.opened.turnEnd();
  assert.equal(end.status, 'interrupted');
  answerLate(B);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(s.asked[B], undefined);
  assert.equal(asks, 2);
});

for (const status of [402, 403, 429]) {
  test(`a turn that ends on a ${status} asks for no new token`, async (t) => {
    const s = await session(t, { noRetry: true, answer: () => status });
    await s.opened.send('Do it.');
    const end = await s.opened.turnEnd();
    assert.equal(end.status, 'failed');
    assert.match(end.error, new RegExp(`\\b${status}\\b`));
    assert.deepEqual([s.refused, s.handed], [[], [A]]);
  });
}

for (const status of [429, 529]) {
  test(`a ${status} is the CLI's own to try again, on the same token`, async (t) => {
    const s = await session(t, { answer: (_token, n) => (n < 3 ? status : 200) });
    await s.opened.send('Do it.');
    assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
    assert.deepEqual([s.refused, s.handed], [[], [A]]);
    bookedOnce(s);
  });
}
