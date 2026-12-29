// A turn on a login its host hands as a token, once the person's plan refuses it: on the pinned Claude CLI against a
// local fake of the Messages API that answers with the plan's own headers. A reached limit ends the turn in the host's
// words, with the limit's name and reset time, after one request; a busy 429 is still the CLI's to try again; a 403 and
// a model the provider does not find are each told apart from both. Made-up tokens; no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as forward } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const test = (name, fn) => nodeTest(name, { skip: problem && !required ? problem : false, timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-plan-limit-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const TOKEN = 'not-a-secret-plan-limit';
const RESET = Math.floor(Date.now() / 1000) + 7_200;
const RESETS_AT = RESET * 1_000;
/** The provider's plan headers: the limit it names, and its state. */
const plan = (status, more = {}) => ({ 'anthropic-ratelimit-unified-status': status, 'anthropic-ratelimit-unified-reset': String(RESET), 'anthropic-ratelimit-unified-representative-claim': 'five_hour', ...more });
const REFUSED = { status: 429, type: 'rate_limit_error', headers: plan('rejected', { 'retry-after': '7200' }) };
const calls = (request) => request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result').length;
/** The host's words for a refusal: what it was told, as written. */
const said = (refusal) => `told ${JSON.stringify(refusal)}`;

/** The fake Messages API, its `n`th model request refused as `answer(n)` says, else answered with its `headers`. */
async function upstream(t, answer) {
  const model = await fakeAnthropic({ reply: (request) => (calls(request) < 1 ? { text: 'Step 1.', tool: { name: 'mcp__hands__act', input: {} } } : { text: 'all done' }) });
  let asked = 0;
  const gate = createServer((req, res) => {
    const { status = 200, type, headers = {} } = req.method === 'POST' && req.url.startsWith('/v1/messages') ? answer((asked += 1)) : {};
    if (status !== 200) {
      req.resume();
      return void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ type: 'error', error: { type, message: 'made up' } }));
    }
    req.pipe(forward(new URL(req.url, model.url), { method: req.method, headers: req.headers }, (answered) => answered.pipe(res.writeHead(answered.statusCode, { ...answered.headers, ...headers }))));
  });
  await new Promise((resolve) => gate.listen(0, '127.0.0.1', resolve));
  t.after(() => { gate.closeAllConnections(); gate.close(); return model.close(); });
  return { url: `http://127.0.0.1:${gate.address().port}`, model, asked: () => asked };
}

const SPEC = { key: 'step:plan', label: 'plan', system: ['Answer.'], context: 'fresh' };
/** A session over `store`, on the login (or on `provider`, a key). */
async function open(t, store, { url, login = { planRefused: (refusal) => new Error(said(refusal)) }, provider, ran = { count: 0 }, sdk }) {
  const events = [];
  const booked = [];
  const admitted = [];
  const adapter = claudeAgentAdapter({
    model: 'claude-haiku-4-5', sessionsDir: join(ROOT, `s${Math.random().toString(36).slice(2)}`), ...(sdk ?? {}),
    ...(provider ? { provider } : { login: { testBaseUrl: url, token: async () => TOKEN, ...login } }),
  });
  const session = await adapter.open(
    { ...SPEC, tools: [{ name: 'act', description: 'Acts once.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: `acted ${(ran.count += 1)}` }) }] },
    {
      store, writer: await store.open(SPEC.key), signal: new AbortController().signal, onEvent: (event) => events.push(event),
      models: { beforeRequest: async () => { admitted.push(1); return admitted.length; }, afterRequest: async (usage, _ticket, ended) => void booked.push({ ...usage, end: ended.end }) },
    },
  );
  t.after(() => session.close().catch(() => {}));
  return { session, events, booked, admitted, ran, end: () => events.findLast((e) => e.type === 'turn_end'), text: () => events.filter((e) => e.type === 'text').map((e) => e.delta).join('') };
}
const turn = async (s, words) => (await s.session.send(words), s.session.turnEnd());

test('a reached plan limit ends the turn in the host\'s words, with the limit and when it resets, after one request', async (t) => {
  const up = await upstream(t, () => REFUSED);
  const s = await open(t, memorySessionStore(), up);
  const limit = { limit: 'five_hour', status: 'rejected', resetsAt: RESETS_AT };
  assert.deepEqual(await turn(s, 'Do it.'), { status: 'failed', error: said({ why: 'plan_limit', limit }) });
  assert.equal(up.asked(), 1, 'never tried again');
  assert.deepEqual(s.end().planLimit, limit);
  assert.equal(s.text(), '', 'the refusal is no word of the model');
  assert.equal(s.booked.length, s.admitted.length, 'every admitted request is closed');
  assert.ok(s.booked.every((one) => one.end !== 'answered'));
});

test('a limit reached after a tool call leaves the session to go on later, on the same login or on a key: the call is kept and not run again', async (t) => {
  for (const payer of ['login', 'key']) {
    const up = await upstream(t, (n) => (n === 2 ? REFUSED : { headers: plan('allowed') }));
    const store = memorySessionStore();
    const first = await open(t, store, up);
    assert.equal((await turn(first, 'Do it.')).status, 'failed');
    assert.equal(first.ran.count, 1);
    await first.session.close();
    const next = await open(t, store, { ...up, ran: first.ran, ...(payer === 'key' ? { provider: { origin: up.model.url, credential: () => 'not-a-secret-key' } } : {}) });
    assert.equal(next.session.state, 'idle', 'the turn is over, not cut');
    assert.deepEqual(await turn(next, 'Go on.'), { status: 'completed' }, payer);
    assert.equal(first.ran.count, 1, `${payer}: the call ran once`);
    const last = JSON.stringify(up.model.messages().at(-1).messages);
    assert.match(last, /Do it\..*Step 1\..*acted 1.*Go on\./, payer);
  }
});

test('the plan\'s state is said on each turn\'s end: its percent from 0 to 100, and none where the provider sends none', async (t) => {
  const used = (share) => plan('allowed_warning', { 'anthropic-ratelimit-unified-5h-utilization': share, 'anthropic-ratelimit-unified-5h-reset': String(RESET), 'anthropic-ratelimit-unified-5h-surpassed-threshold': '0.9' });
  for (const [headers, limit] of [
    [plan('allowed'), { limit: 'five_hour', status: 'allowed', resetsAt: RESETS_AT }],
    [used('0.923'), { limit: 'five_hour', status: 'allowed_warning', usedPercent: 92.3, resetsAt: RESETS_AT }],
    [used('1.2'), { limit: 'five_hour', status: 'allowed_warning', usedPercent: 100, resetsAt: RESETS_AT }],
    [{}, undefined],
  ]) {
    const up = await upstream(t, () => ({ headers }));
    const s = await open(t, memorySessionStore(), up);
    assert.deepEqual(await turn(s, 'Do it.'), { status: 'completed' });
    assert.deepEqual(s.end().planLimit, limit);
  }
});

test('a 429 with no word of the plan is the CLI\'s own to try again, and names no limit', async (t) => {
  const up = await upstream(t, (n) => (n < 3 ? { status: 429, type: 'rate_limit_error', headers: { 'retry-after': '0' } } : {}));
  const s = await open(t, memorySessionStore(), up);
  assert.deepEqual(await turn(s, 'Do it.'), { status: 'completed' });
  assert.equal(s.end().planLimit, undefined);
});

test('a 403 and a model the provider does not find are told apart from a limit and from each other', async (t) => {
  for (const [status, type, why] of [[403, 'permission_error', 'forbidden'], [404, 'not_found_error', 'model_unavailable']]) {
    const up = await upstream(t, () => ({ status, type }));
    const s = await open(t, memorySessionStore(), up);
    assert.deepEqual(await turn(s, 'Do it.'), { status: 'failed', error: said({ why }) });
    assert.equal(s.end().planLimit, undefined);
  }
});

test('a login whose host has no words for its plan ends as before, and its plan is not told', async (t) => {
  const up = await upstream(t, () => REFUSED);
  const s = await open(t, memorySessionStore(), { ...up, login: {} });
  const end = await turn(s, 'Do it.');
  assert.equal(end.status, 'failed');
  assert.match(end.error, /^API Error: 429 /);
  assert.equal(s.end().planLimit, undefined);
});

test('a CLI that would wait for the limit to reset is stopped: the turn ends as at the refusal', async (t) => {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { CLAUDE_AGENT_SDK_VERSION } = await import('@parcha/agentrun-harness-claude');
  // The pinned CLI's stream, its refusal replaced by the retry message its SDK types for a wait on the plan's limit.
  const waiting = { ...sdk, query: (args) => {
    const query = sdk.query(args);
    const messages = (async function* () {
      for await (const message of query) {
        if (message.type === 'rate_limit_event') yield { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 3_600_000, error_status: 429, error: 'rate_limit', usage_limit: { rate_limit_type: 'seven_day', resets_at: RESET }, uuid: message.uuid, session_id: message.session_id };
        else if (message.type !== 'assistant' && message.type !== 'result') yield message;
        else await new Promise(() => {});
      }
    })();
    return new Proxy(query, { get: (target, name) => (name === Symbol.asyncIterator ? () => messages : name === 'next' ? () => messages.next() : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  } };
  const up = await upstream(t, () => REFUSED);
  const s = await open(t, memorySessionStore(), { ...up, sdk: { sdk: waiting, sdkVersion: CLAUDE_AGENT_SDK_VERSION } });
  const limit = { limit: 'seven_day', status: 'rejected', resetsAt: RESETS_AT };
  assert.deepEqual(await turn(s, 'Do it.'), { status: 'failed', error: said({ why: 'plan_limit', limit }) });
  assert.deepEqual(s.end().planLimit, limit);
});
