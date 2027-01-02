// A ChatGPT plan's limit that OpenAI reports after its answer began, on a login the run's host supplies (planRefused): the
// client is sent the host's words in an error it does not ask again on, and nothing of OpenAI's own event, which may name
// the person or their workspace. Read as the client received it, byte for byte, and from the pinned Codex's rollout.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { codexPolicy } from '../dist/host/policy.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { CLASSIC_MODEL } from './offer.mjs';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));

const KEY = 'session-key-for-tests';
const WORDS = 'model_login_plan_limit: a limit of its plan is reached';
const LIMIT = { type: 'usage_limit_reached', code: 'subscription_sharing_usage_limit_exceeded', message: 'Limit reached for person@example.com', resets_at: 1_800_000_000, plan_type: 'plan-example', account_id: 'acct-example' };
/** What of OpenAI's own error must reach no client. */
const OWN = ['person@example.com', 'acct-example', 'plan-example', '1800000000', LIMIT.type, LIMIT.code, 'resets_at', 'resp_own', 'instructions-example'];
const created = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } })}\n\n`;
const said = `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Six times seven' })}\n\n`;
const failed = { type: 'response.failed', sequence_number: 3, response: { id: 'resp_own', status: 'failed', instructions: 'instructions-example', error: LIMIT } };
const bare = { type: 'error', sequence_number: 3, error: LIMIT };
const event = (data, name = data.type) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** What a client of the proxy receives of a provider's stream that comes in `pieces`, and what the host was told.
 *  `cut`: the provider's connection breaks after them. */
async function received(t, pieces, { planRefused = () => WORDS, plan = true, contentType = 'text/event-stream', cut = false } = {}) {
  const [finals, logs, ends] = [[], [], []];
  const fetch = async () => new Response(new ReadableStream({
    async start(c) {
      for (const piece of pieces) {
        c.enqueue(typeof piece === 'string' ? new TextEncoder().encode(piece) : piece);
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (cut) c.error(new Error('the connection broke'));
      else c.close();
    },
  }), { status: 200, headers: { 'content-type': contentType } });
  const hooks = { beforeRequest: async () => undefined, afterRequest: async (...usage) => void ends.push(usage) };
  const proxy = await startModelProxy({
    policy: codexPolicy({ model: 'gpt-6.1-sol', tools: [], ...(plan ? { plan: true } : {}) }), model: 'gpt-6.1-sol', origin: 'https://provider.invalid', credential: () => 'provider-secret',
    hooks, price: () => 0, fetch, keepAlive: false, onFinal: (...final) => void finals.push(final), log: (...line) => void logs.push(line), ...(planRefused ? { planRefused } : {}),
  }, KEY);
  t.after(() => proxy.close());
  const { hostname, port } = new URL(proxy.url);
  const text = await new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      const got = [];
      res.on('data', (piece) => void got.push(piece));
      res.on('close', () => resolve(Buffer.concat(got).toString('utf8')));
      res.on('error', () => {});
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'gpt-6.1-sol', input: [], stream: true }));
  });
  await proxy.close();
  return { text, finals, told: JSON.stringify([logs, ends]) };
}
/** Asserts the client has `before` as it came, then one failed response in the host's words, and nothing of OpenAI's. */
function endsInOurWords({ text, finals, told }, before) {
  assert.ok(text.startsWith(before), text);
  const rest = text.slice(before.length).split('\n').filter((line) => line.startsWith('data:'));
  assert.equal(rest.length, 1, text);
  const { type, response } = JSON.parse(rest[0].slice(5));
  assert.equal(type, 'response.failed');
  // `invalid_prompt` is the code on which Codex ends its turn in the error's own words and never asks again.
  assert.deepEqual(response.error, { type: 'plan_limit_reached', code: 'invalid_prompt', message: WORDS });
  for (const own of OWN) assert.ok(!text.includes(own) && !told.includes(own), `${own} in ${text}\n${told}`);
  assert.deepEqual(finals, [[WORDS, 'plan_limit_reached']]);
}

const bytes = (text, size) => {
  const all = new TextEncoder().encode(text);
  return Array.from({ length: Math.ceil(all.length / size) }, (_, at) => all.subarray(at * size, (at + 1) * size));
};
const lined = (data, end) => `event: ${data.type}${end}${JSON.stringify(data, null, 1).split('\n').map((line) => `data: ${line}`).join(end)}${end}${end}`;
for (const [shape, limit] of [['response.failed', failed], ['a bare error event', bare], ['an error event whose fields are the error', { ...LIMIT, type: 'error' }], ['an error with no type', { error: LIMIT }]]) {
  for (const [how, pieces] of [
    ['in one piece', (text) => [created + said + text]],
    ['with the text before it apart', (text) => [created, said, text]],
    ['a few bytes at a time', (text) => bytes(created + said + text, 7)],
    ['with no blank line after it', (text) => [created + said, text.trimEnd()]],
    ['with more of the answer after it', (text) => [created + said + text, event(failed), 'data: [DONE]\n\n']],
  ]) test(`${shape}, ${how}: the text said before it stays, and the client is sent our words in its place`, async (t) => {
    endsInOurWords(await received(t, pieces(event(limit, limit.type ?? 'error'))), created + said);
  });
  for (const [name, end] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) test(`${shape}, its data on many lines that end in ${name}`, async (t) => {
    endsInOurWords(await received(t, [created + said + lined(limit, end)]), created + said);
    endsInOurWords(await received(t, bytes(created + said + lined(limit, end), 5)), created + said);
  });
}

test('a limit whose event is long (OpenAI repeats the request in it) is replaced as a short one is, and one too long to read is never passed on', async (t) => {
  const long = (size) => event({ ...failed, response: { ...failed.response, instructions: 'instructions-example '.repeat(size) } });
  for (const [size, piece] of [[20_000, 60_000], [230_000, 200_000]]) endsInOurWords(await received(t, bytes(created + said + long(size), piece)), created + said);
  const { text } = await received(t, bytes(created + said + long(1_800_000), 1_000_000));
  assert.ok(text === created + said);
});

// JSON may write any letter as an escape, a field's name too.
const escaped = (text) => text.replace('"error"', '"\\u0065rror"').replace('response.failed"', 'response.f\\u0061iled"').replace('usage_limit_reached', '\\u0075sage_limit_reached');
test("a limit whose JSON escapes the error's name is replaced too", async (t) => {
  for (const limit of [failed, bare]) endsInOurWords(await received(t, [created + said, `data: ${escaped(JSON.stringify(limit))}\n\n`]), created + said);
});

for (const [what, body] of [['response.failed', JSON.stringify(failed)], ['an error', JSON.stringify({ error: LIMIT })], ['an error on many lines, a blank one among them', `\n${JSON.stringify({ error: LIMIT }, null, 2).replace('{\n', '{\n\n')}\n`]]) {
  test(`a limit in a successful answer that is JSON and no stream (${what}) reaches the client in our words`, async (t) => {
    for (const contentType of ['application/json', 'text/event-stream']) for (const pieces of [[body], bytes(body, 7)]) endsInOurWords(await received(t, pieces, { contentType }), '');
  });
}

test('a limit cut off part way never reaches the client', async (t) => {
  const { text } = await received(t, [created + said, event(failed).slice(0, 200)], { cut: true });
  assert.equal(text, created + said);
});

const done = event({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } });
const quoted = event({ type: 'response.output_text.delta', item_id: 'msg_1', delta: JSON.stringify(failed) });
const rate = event({ type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'Try again in 1s' } } });
for (const [what, stream, options = {}] of [
  ['an answer that completes', created + said + done + 'data: [DONE]\n\n'],
  ['one that quotes such an error in its text', created + quoted + done],
  ['one whose lines end in CRLF, with a comment', (`: hello\n\n${created}${said}${done}`).replaceAll('\n', '\r\n')],
  ['one whose lines end in CR', (created + said + done).replaceAll('\n', '\r')],
  ['one with a long event', created + event({ type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: 'é'.repeat(3_000_000) } }) + done],
  ['one with a long event whose type is not first', created + event({ sequence_number: 3, type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: 'e'.repeat(5_000_000) } }, 'response.output_item.done') + done],
  ['a JSON answer', '{"id": "resp_1",\n\n "status": "completed"}\n', { contentType: 'application/json' }],
  ['a JSON answer with another error', JSON.stringify({ error: { code: 'server_error', message: 'Try again' } }), { contentType: 'application/json' }],
  ['one that ends in no blank line', created + said + done.trimEnd()],
  ['one that ends in another error', created + said + rate],
]) test(`${what} reaches the client byte for byte`, async (t) => {
  for (const pieces of [[stream], bytes(stream, stream.length > 10_000 ? 65_521 : 5)]) assert.ok((await received(t, pieces, { planRefused: () => WORDS, ...options })).text === stream);
});

for (const [what, stream, options] of [
  ["a plan's limit with no planRefused", created + said + event(failed), { planRefused: null }],
  ["a plan's limit whose host has no words for it", created + said + event(bare), { planRefused: () => undefined }],
  ["a limit's code off the plan", created + said + event(failed), { plan: false }],
]) test(`${what} reaches the client with only the account id cut`, async (t) => {
  const expected = stream.replace(`"account_id":"${LIMIT.account_id}"`, '"account_id":"[redacted]"');
  assert.notEqual(expected, stream);
  for (const pieces of [[stream], bytes(stream, 5)]) assert.equal((await received(t, pieces, options)).text, expected);
});

const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => readFileSync(join(one.parentPath, one.name), 'latin1')).join('\n');
for (const [codex, options] of [['the stand-in', { standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses' } } }], ['the pinned Codex', { skip }]]) {
  for (const [shape, answer, type = 'text/event-stream'] of [['response.failed after text', created + said + event(failed)], ['error after text', created + said + event(bare)], ['a JSON answer', JSON.stringify(failed), 'application/json']]) test(`${codex}: ${shape} ends the turn in our words after one request, and its files hold none of OpenAI's`, { skip: options.skip ?? false, timeout: 90_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-plan-limit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let requests = 0;
    const events = [];
    const adapter = codexAdapter({
      model: CLASSIC_MODEL, price: () => 0, sessionsDir: join(dir, 'sessions'), ...(options.standIn ? { standIn: options.standIn } : {}),
      provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret', plan: true, planRefused: () => WORDS },
      fetch: async () => {
        requests++;
        return new Response(answer, { status: 200, headers: { 'content-type': type } });
      },
    });
    const store = memorySessionStore();
    const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, { writer: await store.open('s1'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (one) => void events.push(one) });
    await session.send('What is six times seven?');
    const outcome = await session.turnEnd();
    await session.close();
    assert.equal(outcome.status, 'failed', JSON.stringify(outcome));
    assert.ok(JSON.stringify(outcome).includes(WORDS), JSON.stringify(outcome));
    assert.equal(requests, 1);
    // The turn's end says where the plan stands in fields of our own (planLimit): the rest says nothing of OpenAI's.
    assert.deepEqual(events.findLast((one) => one.type === 'turn_end').planLimit, { limit: LIMIT.code, status: 'rejected', resetsAt: LIMIT.resets_at * 1_000 });
    const rest = JSON.stringify([events.map(({ planLimit: _, ...one }) => one), outcome]);
    const kept = files(dir);
    assert.ok(kept.includes('What is six times seven?'), 'the files read are the ones Codex kept the turn in');
    for (const own of OWN) assert.ok(!kept.includes(own) && !rest.includes(own), own);
  });
}
