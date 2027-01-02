// The Codex policy behind the session's model proxy (@parcha/agentrun-kernel/host), through a real proxy to a scripted
// provider, on a request and a stream the pinned CLI (0.164.0) exchanged with a Responses provider, recorded with their
// ids replaced (test/fixtures). No network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { after, test } from 'node:test';
import { modelPortFor, toolArgumentProblems } from '@parcha/agentrun-kernel';
import * as host from '@parcha/agentrun-kernel/host';
import { HELD_MOST, heldScript, LOST_SCRIPT } from '../dist/scripts.js';
import { codexPolicy, usageOf, webSearchUsd, withWebSearches } from '../dist/host/policy.js';

const { startModelProxy } = host;

const KEY = 'session-key-for-tests';
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const RECORDED_REQUEST = JSON.parse(fixture('responses-request-recorded.json'));
const RECORDED_STREAM = fixture('responses-stream-recorded.sse');
const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
const completed = (usage, extra = {}) => ({ type: 'response.completed', response: { object: 'response', status: 'completed', ...extra, usage } });

/** A proxy on the Codex policy whose provider answers each request with `answer()` (a Response). With `webSearch`, the
 *  price adds each search, as the session's machine wires it. */
async function proxy({ tools = ['lookup'], announce, webSearch, collaboration, model = 'session-model', hooks, answer = () => new Response(RECORDED_STREAM, { status: 200, headers: { 'content-type': 'text/event-stream' } }) } = {}) {
  const forwarded = [];
  const asked = [];
  const reports = [];
  const tokens = (_model, u) => (u.input + u.output + u.cacheRead) / 1e6;
  const p = await startModelProxy({
    policy: codexPolicy({ model, tools, ...(announce ? { announce } : {}), ...(webSearch ? { webSearch } : {}), ...(collaboration ? { collaboration } : {}) }),
    hooks: hooks ?? { beforeRequest: async (r) => { asked.push(r); }, afterRequest: async (u) => { reports.push(u); } },
    model,
    origin: 'https://provider.invalid',
    credential: () => 'provider-secret',
    price: webSearch ? withWebSearches(tokens) : tokens,
    fetch: async (url, init) => { forwarded.push({ url, headers: init.headers, body: JSON.parse(init.body), raw: init.body }); return answer(); },
  }, KEY);
  after(() => p.close());
  return { p, forwarded, asked, reports };
}

/** One HTTP request to the proxy; `headers` replaces the defaults (a key, JSON). */
function send(url, { method = 'POST', path = '/v1/responses', body, headers } = {}) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method, path, headers: headers ?? { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, accept: 'text/event-stream', 'session-id': 'sid', 'thread-id': 'tid', 'x-client-request-id': 'rid', 'x-codex-window-id': 'wid', originator: 'codex_exec' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

test("the recorded request reaches the provider as the policy shapes it: the session's model and tools, no ids, no stored response", async () => {
  const { p, forwarded, asked } = await proxy();
  const r = await send(p.url, { body: { ...RECORDED_REQUEST, tools: [...RECORDED_REQUEST.tools, { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] } });
  assert.equal(r.status, 200);
  const [f] = forwarded;
  assert.equal(f.url, 'https://provider.invalid/v1/responses');
  assert.deepEqual(Object.keys(f.headers).sort(), ['accept', 'authorization', 'content-type'], 'only accept is forwarded of the CLI\'s headers');
  assert.equal(f.headers.authorization, 'Bearer provider-secret');
  assert.deepEqual(Object.keys(f.body).sort(), ['include', 'input', 'max_output_tokens', 'model', 'parallel_tool_calls', 'prompt_cache_key', 'reasoning', 'store', 'stream', 'tool_choice', 'tools']);
  assert.deepEqual([f.body.model, f.body.store, f.body.max_output_tokens, f.body.include], ['session-model', false, 32_000, ['reasoning.encrypted_content']]);
  // web search, the CLI's built-ins and its multi-agent namespace are not the session's: only `lookup` is offered.
  assert.deepEqual(f.body.tools.map((t) => `${t.type}:${t.name}`), ['function:lookup']);
  // With the output the body asks for (the policy's clamp, 32,000) and the least it may be limited to and still answer.
  // Beside the client's signal (a client that goes leaves the cap's line).
  assert.ok(asked.every((one) => one.signal instanceof AbortSignal), 'each ask carries its client signal');
  assert.deepEqual(asked.map(({ signal: _signal, inputSize: _size, cachedAcrossTurns: _cached, inputMark: _mark, ...one }) => one), [{ model: 'session-model', inputTokensMax: Buffer.byteLength(f.raw, 'utf8'), outputTokensAsked: 32_000, outputTokensLeast: 1_024, alone: { inputTokensMax: Buffer.byteLength(f.raw, 'utf8'), outputTokensLeast: 1_024 }, offered: ['lookup'] }], "the runner is asked about the applied body's model, with its input bound (the sent body's bytes), its output and its least, the same two by itself, and the tools it offers");
  // The mark a later request is told apart by: how many items the input holds and a hash, never its text.
  assert.deepEqual(Object.keys(asked[0].inputMark).sort(), ['hash', 'items', 'withoutPrompt']);
  assert.equal(asked[0].inputMark.items, f.body.input.length);
  assert.match(asked[0].inputMark.hash, /^[A-Za-z0-9+/]{43}=$/);
  const sent = JSON.stringify(f);
  for (const id of ['<x-codex-installation-id>', '<session_id>', 'sid', 'tid', 'rid', 'wid', 'codex_exec', KEY]) assert.ok(!sent.includes(id), `${id} does not reach the provider`);
});

test("the runner is told the effort the body asks its model at, beside the least it read at that effort, so the cap's words can name it; a body that names none tells none", async () => {
  const { p, asked } = await proxy();
  const body = { ...RECORDED_REQUEST, reasoning: { ...RECORDED_REQUEST.reasoning, effort: 'medium' }, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] };
  assert.equal((await send(p.url, { body })).status, 200);
  assert.equal((await send(p.url, { body: { ...body, reasoning: RECORDED_REQUEST.reasoning } })).status, 200);
  assert.deepEqual(asked.map((one) => [one.effort, one.outputTokensLeast]), [['medium', 9_216], [undefined, 1_024]]);
  assert.ok(!('effort' in asked[1]), 'no effort key when the body names none');
});

test("the Responses API adds no billed input the body does not carry: the input bound is the sent body's bytes, tools or not", async () => {
  const policy = codexPolicy({ model: 'session-model', tools: ['lookup'] });
  for (const body of [{}, { tools: [{ type: 'function', name: 'lookup' }], tool_choice: 'required' }, RECORDED_REQUEST]) assert.equal(policy.serverInputOverhead(body), 0);
  const { p, forwarded, asked } = await proxy();
  await send(p.url, { body: { ...RECORDED_REQUEST, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] } });
  assert.deepEqual(asked.map((r) => r.inputTokensMax), [Buffer.byteLength(forwarded[0].raw, 'utf8')]);
});

// A tool's output may hold an image; the Responses API bills it by its area, not its bytes.
const imageItem = { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' };
const withImages = (n) => ({ ...RECORDED_REQUEST, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }], input: [...RECORDED_REQUEST.input, { type: 'function_call_output', call_id: 'c1', output: Array.from({ length: n }, () => imageItem) }] });

test("each image counts at the most one image is billed as on the Responses API, 73,800 tokens (30,000 patches x 2.46), in place of its data URL's bytes, through the shared figures", () => {
  const policy = codexPolicy({ model: 'session-model', tools: ['lookup'] });
  const bytes = imageItem.image_url.length;
  assert.equal(host.OPENAI_IMAGE_TOKENS_MAX, 73_800);
  assert.deepEqual([withImages(1), withImages(3)].map((body) => policy.serverInputOverhead(body)), [73_800 - bytes, 3 * (73_800 - bytes)]);
  assert.equal(policy.serverInputOverhead(withImages(1)), host.providerInputOverhead?.('openai-responses', { tools: true, images: [{ bytes }] }), 'the policy and the shared function agree');
});

test("a 1280x720 screenshot on an OpenAI model counts at its tiles (1,105: 3 x 2 tiles of 512 px at 170 and a base of 85, about a thousand tokens), never the 73,800 maximum or its megabyte of base64; at detail low, 85", () => {
  const policy = codexPolicy({ model: 'session-model', tools: ['lookup'] });
  // A PNG's header saying 1280x720, and a megabyte of pixel data after it, as a real screen's.
  const png = Buffer.alloc(1_000_000);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(png, 0);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(1280, 16);
  png.writeUInt32BE(720, 20);
  const url = `data:image/png;base64,${png.toString('base64')}`;
  const screen = (detail) => ({ ...RECORDED_REQUEST, model: 'gpt-5.1-codex', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }], input: [...RECORDED_REQUEST.input, { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: url, ...(detail ? { detail } : {}) }] }] });
  const counted = (body) => policy.serverInputOverhead(body) + url.length;
  assert.equal(counted(screen()), 1105, 'its tiles');
  assert.ok(counted(screen()) < 73_800 / 50, 'never the per-image maximum');
  assert.equal(counted(screen('low')), 85, 'detail low');
});

test("a body with a file input (billed by its pages, with no stated bound) leaves the input bound unmeasured, so a cap treats it as unknown", async () => {
  const policy = codexPolicy({ model: 'session-model', tools: ['lookup'] });
  const withFile = { ...RECORDED_REQUEST, input: [...RECORDED_REQUEST.input, { type: 'message', role: 'user', content: [{ type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0=' }] }] };
  assert.throws(() => policy.serverInputOverhead(withFile), /no stated bound/);
  const { p, asked } = await proxy();
  await send(p.url, { body: withFile });
  assert.equal(asked.length, 1);
  assert.ok('inputTokensMax' in asked[0] && asked[0].inputTokensMax === undefined, JSON.stringify(asked[0]));
});

test("a request whose body fits what is left, but not with its image's allowance, is refused before it is sent", async () => {
  const body = withImages(1);
  const sentBy = async (room) => {
    const sent = [];
    const p = await startModelProxy({
      policy: codexPolicy({ model: 'session-model', tools: ['lookup'] }), model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, log: () => {},
      hooks: { beforeRequest: async (r) => { if (r.inputTokensMax === undefined || r.inputTokensMax > room(r)) throw new Error('over what is left'); }, afterRequest: async () => {} },
      fetch: async (_url, init) => { sent.push(init.body); return new Response(RECORDED_STREAM, { status: 200, headers: { 'content-type': 'text/event-stream' } }); },
    }, KEY);
    after(() => p.close());
    await send(p.url, { body });
    return sent;
  };
  // Room for the body's bytes and all of the image's allowance but one token: refused, the provider sees nothing. The
  // allowance is counted in place of the bytes its data URL takes in the body.
  const allowance = 73_800 - imageItem.image_url.length;
  let bytes;
  const refused = await sentBy((r) => { bytes = r.inputTokensMax - allowance; return bytes + allowance - 1; });
  assert.equal(refused.length, 0);
  const passed = await sentBy(() => bytes + allowance);
  assert.equal(passed.length, 1);
  assert.equal(Buffer.byteLength(passed[0], 'utf8'), bytes, 'the bound is the sent body\'s bytes plus the image allowance, less its data URL\'s bytes');
});

test("the recorded stream's usage is booked from response.completed, read as JSON", async () => {
  const { p, reports } = await proxy();
  assert.equal((await send(p.url, { body: RECORDED_REQUEST })).status, 200);
  await settled();
  assert.deepEqual(reports, [{ input: 13902, output: 5, cacheRead: 0, cacheWrite: 0, usd: 13907 / 1e6, estimated: true }]);
});

test('cached and cache-write tokens are booked apart from input, which OpenAI counts them in; reasoning is in output, and said apart', () => {
  const usage = { input_tokens: 13902, input_tokens_details: { cached_tokens: 9000, cache_write_tokens: 400 }, output_tokens: 120, output_tokens_details: { reasoning_tokens: 80 }, total_tokens: 14022 };
  const read = usageOf(sse([{ type: 'response.created', response: { usage: null } }, completed(usage)]));
  assert.deepEqual(read, { input: 4502, output: 120, cacheRead: 9000, cacheWrite: 400, reasoning: 80 });
  assert.equal(read.input + read.cacheRead + read.cacheWrite, usage.input_tokens, 'its whole billed input is input_tokens, never less');
  assert.deepEqual(usageOf(sse([{ type: 'response.incomplete', response: { usage } }])), { input: 4502, output: 120, cacheRead: 9000, cacheWrite: 400, reasoning: 80 }, 'a response cut at its output limit was paid');
});

test('a completed event longer than the window the proxy keeps (its encrypted reasoning) is still booked, not unknown', async () => {
  const usage = { input_tokens: 50_000, input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 0 }, output_tokens: 700, output_tokens_details: { reasoning_tokens: 500 }, total_tokens: 50_700 };
  const reasoning = { type: 'reasoning', encrypted_content: 'e'.repeat(200 * 1024), summary: [] };
  // tool_usage comes after usage and nests objects with their own input_tokens: they are not the response's usage.
  const tool_usage = { image_gen: { input_tokens: 999, output_tokens: 999 }, web_search: { num_requests: 0 } };
  const stream = sse([{ type: 'response.created', response: { usage: null } }, completed(usage, { output: [reasoning, { type: 'message', content: [{ type: 'output_text', text: 'a "usage":{"input_tokens":1} in quotes' }] }], tool_usage })]) + 'data: [DONE]\n\n';
  const { p, reports } = await proxy({ answer: () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
  assert.equal((await send(p.url, { body: RECORDED_REQUEST })).status, 200);
  await settled();
  assert.deepEqual(reports.map(({ usd, ...u }) => u), [{ input: 49_000, output: 700, cacheRead: 1000, cacheWrite: 0, estimated: true }]);
  assert.notEqual(reports[0].usd, null);
});

test("a completed event longer than the window, written with Python's json.dumps spacing (a LiteLLM gateway's `\"usage\": {`), is still booked, not unknown", async () => {
  /** `value` as `json.dumps` writes it: `", "` between items, `": "` after a key. */
  const spaced = (value) => Array.isArray(value) ? `[${value.map(spaced).join(', ')}]`
    : value && typeof value === 'object' ? `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${spaced(v)}`).join(', ')}}`
    : JSON.stringify(value);
  const usage = { input_tokens: 368_010, input_tokens_details: { cached_tokens: 0 }, output_tokens: 9_000, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 377_010 };
  const message = { type: 'message', content: [{ type: 'output_text', text: 'a long answer, \\"usage\\": {\\"input_tokens\\": 0} quoted in it. '.repeat(3000) }] };
  // LiteLLM's field order: the output, the tools, then the usage, then user and store.
  const end = { type: 'response.completed', response: { object: 'response', status: 'completed', output: [message], tools: [], usage, user: null, store: false } };
  const stream = [{ type: 'response.created', response: { usage: null } }, end].map((e) => `data: ${spaced(e)}\n\n`).join('') + 'data: [DONE]\n\n';
  assert.ok(stream.length > 2 * 64 * 1024, 'longer than the window');
  const { p, reports } = await proxy({ answer: () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
  assert.equal((await send(p.url, { body: RECORDED_REQUEST })).status, 200);
  await settled();
  assert.deepEqual(reports.map(({ usd, ...u }) => u), [{ input: 368_010, output: 9_000, cacheRead: 0, cacheWrite: 0, estimated: true }]);
  assert.notEqual(reports[0].usd, null, 'priced: the client read this usage too');
});

test("past the window, the model's own text saying a zero usage is never booked: the real one, or an unknown cost", async () => {
  // JSON escapes every quote in a string, so a model that writes the key (even with its own backslashes) never forms
  // the bare `"usage":{` the window fallback reads; placed before the real usage, after it, and across the window's start.
  const fake = 'here is "usage":{"input_tokens":0,"output_tokens":0} and \\"usage\\":{"input_tokens":0,"output_tokens":0}';
  const usage = { input_tokens: 80_000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 900, output_tokens_details: { reasoning_tokens: 600 }, total_tokens: 80_900 };
  const reasoning = { type: 'reasoning', encrypted_content: 'e'.repeat(200 * 1024), summary: [] };
  const message = { type: 'message', content: [{ type: 'output_text', text: fake.repeat(50) }] };
  const event = (after) => ({ type: 'response.completed', response: { object: 'response', status: 'completed', output: [reasoning, message], usage, instructions: after, tool_usage: { web_search: { num_requests: 0 } } } });
  const answer = (after) => () => new Response(sse([{ type: 'response.created', response: { usage: null } }, event(after)]) + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  // The real usage is inside the tail window, with the model's text on both sides of it.
  const near = await proxy({ answer: answer(fake.repeat(50)) });
  assert.equal((await send(near.p.url, { body: RECORDED_REQUEST })).status, 200);
  await settled();
  assert.deepEqual(near.reports.map(({ usd, ...u }) => u), [{ input: 80_000, output: 900, cacheRead: 0, cacheWrite: 0, estimated: true }]);
  // A string after it longer than the window: the real usage is in neither window, and only the model's text is.
  const far = await proxy({ answer: answer(fake.repeat(1200)) });
  assert.equal((await send(far.p.url, { body: RECORDED_REQUEST })).status, 200);
  await settled();
  assert.equal(far.reports.length, 1);
  assert.equal(far.reports[0].usd, null, 'unknown, never the zero the text says');
  // A window that starts in the middle of that text reads nothing from it.
  const line = `data: ${JSON.stringify(event(fake.repeat(1200)))}`;
  for (const cut of [1, 7, 13, 64 * 1024]) assert.equal(usageOf(line.slice(-(64 * 1024) - cut).slice(0, 64 * 1024)), undefined, `cut ${cut}`);
});

test('no response.completed, or one with no usage, is an unknown cost, never a guess', () => {
  assert.equal(usageOf(sse([{ type: 'response.created', response: { usage: null } }, { type: 'response.output_text.delta', delta: '"usage":{"input_tokens":5,"output_tokens":5}' }])), undefined);
  assert.equal(usageOf(sse([completed(undefined)])), undefined);
  assert.equal(usageOf(sse([completed({ input_tokens: '7', output_tokens: 2 })])), undefined);
  assert.equal(usageOf(''), undefined);
});

test("Codex's keyless probe, GET /, is answered here: never forwarded, never booked", async () => {
  const { p, forwarded, reports } = await proxy();
  const r = await send(p.url, { method: 'GET', path: '/', headers: { 'user-agent': 'codex' } });
  assert.equal(r.status, 404);
  await settled();
  assert.deepEqual([forwarded.length, reports.length], [0, 0]);
});

test('a paid request the provider admitted but that was cut off before completing is booked once, at an unknown cost', async () => {
  const cut = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse([{ type: 'response.created', response: { usage: null } }]))); c.error(new Error('aborted')); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const { p, reports } = await proxy({ answer: cut });
  await send(p.url, { body: RECORDED_REQUEST }).catch(() => {});
  await settled();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].usd, null);
});

test('without the session key every route gets the same 401, so the table cannot be mapped', async () => {
  const { p, forwarded } = await proxy();
  const answers = [];
  for (const [method, path] of [['POST', '/v1/responses'], ['POST', '/v1/chat/completions'], ['GET', '/v1/models']]) {
    answers.push(await send(p.url, { method, path, body: {}, headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' } }));
  }
  assert.deepEqual(answers.map((a) => a.status), [401, 401, 401]);
  assert.equal(new Set(answers.map((a) => a.text)).size, 1);
  assert.equal(forwarded.length, 0);
});

test('a refusal names the kind of thing refused, never a value from the request', async () => {
  const { p, forwarded } = await proxy();
  const secret = 'value-from-the-request-x9';
  const refused = [
    [{ ...RECORDED_REQUEST, tools: [{ type: secret }] }, 403],
    [{ ...RECORDED_REQUEST, tools: [{ type: 'file_search' }] }, 403],
    [{ ...RECORDED_REQUEST, [secret]: true }, 400],
    [{ ...RECORDED_REQUEST, service_tier: 'priority' }, 400],
    [{ ...RECORDED_REQUEST, include: [secret] }, 400],
    [{ ...RECORDED_REQUEST, include: ['file_search_call.results'] }, 400],
    [{ ...RECORDED_REQUEST, tool_choice: { type: 'function', name: secret } }, 400],
    [{ ...RECORDED_REQUEST, stream: secret }, 400],
    [[secret], 400],
  ];
  for (const [body, status] of refused) {
    const r = await send(p.url, { body });
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 80));
    assert.ok(!r.text.includes(secret), `the refusal does not echo the request: ${r.text}`);
  }
  assert.equal(forwarded.length, 0);
});

test('a node with an output schema: the recorded request carries `text` with a JSON schema, and it is shaped and sent', async () => {
  const recorded = JSON.parse(fixture('responses-request-schema-recorded.json'));
  const { p, forwarded } = await proxy();
  const r = await send(p.url, { body: recorded });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(forwarded[0].body.text, recorded.text);
  assert.equal(forwarded[0].body.text.format.type, 'json_schema');
  for (const text of [{ format: { type: 'text' } }, { verbosity: 'low' }, { format: { type: 'json_schema', name: 'out', schema: { type: 'object' } }, verbosity: 'high' }]) {
    assert.equal((await send(p.url, { body: { ...recorded, text } })).status, 200, JSON.stringify(text));
  }
  assert.equal(forwarded.length, 4);
});

test('`text` carries only a format (plain text, or a JSON schema) and a verbosity; anything else is refused, echoing nothing', async () => {
  const recorded = JSON.parse(fixture('responses-request-schema-recorded.json'));
  const { p, forwarded } = await proxy();
  const secret = 'value-from-the-request-t4';
  for (const text of [
    secret,
    { format: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true, [secret]: 1 } },
    { format: { type: 'json_object' } },
    { format: { type: secret } },
    { format: { type: 'text', name: secret } },
    { format: { type: 'json_schema', name: 'out' } },
    { format: { type: 'json_schema', name: 7, schema: {} } },
    { format: { type: 'json_schema', name: 'out', schema: {}, strict: secret } },
    { verbosity: secret },
    { format: { type: 'text' }, [secret]: true },
  ]) {
    const r = await send(p.url, { body: { ...recorded, text } });
    assert.equal(r.status, 400, JSON.stringify(text));
    assert.ok(!r.text.includes(secret), `the refusal does not echo the request: ${r.text}`);
  }
  assert.equal(forwarded.length, 0);
});

test('a request asking to store its response reaches the provider as store: false', async () => {
  const { p, forwarded } = await proxy();
  assert.equal((await send(p.url, { body: { ...RECORDED_REQUEST, store: true } })).status, 200);
  assert.equal(forwarded[0].body.store, false);
});

test('a request asking for more output than the session allows is clamped to it; a smaller ask is kept', async () => {
  const { p, forwarded } = await proxy();
  for (const asked of [10_000_000, 32_001, 100]) assert.equal((await send(p.url, { body: { ...RECORDED_REQUEST, max_output_tokens: asked } })).status, 200);
  assert.deepEqual(forwarded.map((f) => f.body.max_output_tokens), [32_000, 32_000, 100]);
});

// Codex keeps each item of an answer as it completes, so the request it sends again after a stream broke off ends on that
// answer's own items, which the session's proxy drops. It tells one from the next by what the thread asked before.
const person = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Go on.' }] };
const developer = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Context.' }] };
const cutReasoning = { type: 'reasoning', summary: [], encrypted_content: 'enc-cut' };
const cutMessage = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Half an ans' }] };
const search = { type: 'web_search_call', id: 'ws_cut', status: 'completed', action: { type: 'search', query: 'q' } };
const lookupTool = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
const asked = (input) => ({ ...RECORDED_REQUEST, tools: lookupTool, input });
const head = [...RECORDED_REQUEST.input, person];
const childHeaders = { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, accept: 'text/event-stream', 'thread-id': 'child-tid', 'x-codex-parent-thread-id': 'tid' };

/** A proxy that watches its answers, as a session's does. `ask(input, broke)`: one request, whose answer ends whole, or
 *  with `broke` breaks off after its message, with no end event. Resolves to the input the provider got. */
async function watching({ hooks, headers } = {}) {
  let broke = false;
  const announce = { response() {}, exec() {}, failed() {}, end() {} };
  const events = (cut) => sse([{ type: 'response.created', response: { id: 'r' } }, { type: 'response.output_item.done', item: cutMessage }, ...(cut ? [] : [completed({ input_tokens: 10, output_tokens: 2 })])]);
  const { p, forwarded } = await proxy({ announce, hooks, answer: () => new Response(events(broke), { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
  const ask = async (input, cut = false, as = headers) => {
    broke = cut;
    assert.equal((await send(p.url, { body: asked(input), ...(as ? { headers: as } : {}) })).status, 200);
    return forwarded.at(-1).body.input;
  };
  return { ask };
}

test("after an answer that broke off, the request sent again reaches the provider as first sent: the model's items at its end go", async () => {
  const { ask } = await watching();
  for (const tail of [[cutReasoning, cutMessage], [cutReasoning], [cutMessage], [{ role: 'assistant', content: 'Half' }], [search, cutMessage]]) {
    await ask(head, true);
    assert.deepEqual(await ask([...head, ...tail]), head);
  }
  // It breaks off again: Codex's history then holds both broken answers, and both go.
  await ask(head, true);
  assert.deepEqual(await ask([...head, cutReasoning], true), head);
  assert.deepEqual(await ask([...head, cutReasoning, cutMessage]), head);
});

test("the model's items go behind a developer message too, which stays", async () => {
  const { ask } = await watching();
  await ask(head, true);
  assert.deepEqual(await ask([...head, cutReasoning, developer, cutMessage]), [...head, developer]);
});

test("only the broken answer's items go: a message of an earlier answer that ended whole, and was asked on, stays", async () => {
  const { ask } = await watching();
  const earlier = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Said before.' }] };
  await ask([...head, earlier], true);
  assert.deepEqual(await ask([...head, earlier, cutMessage]), [...head, earlier]);
});

test('an input with nothing of a person or a tool before the model\'s items stays as it is', async () => {
  const { ask } = await watching();
  await ask([developer], true);
  assert.deepEqual(await ask([developer, cutMessage]), [developer, cutMessage]);
});

test('after an answer that ended whole, a request ending on it is sent unchanged', async () => {
  const { ask } = await watching();
  await ask(head);
  assert.deepEqual(await ask([...head, cutReasoning, cutMessage]), [...head, cutReasoning, cutMessage]);
});

test("after an answer that broke off, every other request is sent as it is: one ending on a person's message or a tool's output, and one that shortens the conversation", async () => {
  const { ask } = await watching();
  const call = { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}' };
  const output = { type: 'function_call_output', call_id: 'c1', output: 'found' };
  const longer = [...head, cutMessage, person, cutMessage, person];
  for (const input of [
    [...longer, cutReasoning, cutMessage, person],
    [...longer, cutMessage, call, output],
    // Shorter than what was asked, and other than its start.
    [person, cutMessage],
    [{ ...person, content: [{ type: 'input_text', text: 'A summary.' }] }, cutReasoning, cutMessage],
  ]) {
    await ask(longer, true);
    assert.deepEqual(await ask(input), input);
  }
});

test("a sub-agent's broken answer changes nothing in its parent's request", async () => {
  const { ask } = await watching();
  await ask(head);
  // A forked sub-agent asks with its parent's history.
  await ask(head, true, childHeaders);
  assert.deepEqual(await ask([...head, cutMessage]), [...head, cutMessage]);
});

test("a sub-agent's answers change nothing of what its parent's broken answer drops", async () => {
  const { ask } = await watching();
  await ask(head, true);
  await ask([person], false, childHeaders);
  assert.deepEqual(await ask([...head, cutMessage]), head);
});

test("the host's note on a request sent again follows the client's last item, not the broken answer", async () => {
  let note;
  const { ask } = await watching({ hooks: { beforeRequest: async () => {}, afterRequest: async () => {}, note: () => note } });
  await ask(head, true);
  note = 'Wrap up now.';
  assert.deepEqual(await ask([...head, cutReasoning, cutMessage]), [...head, { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Wrap up now.' }] }]);
});

test('a paid answer cut at its output limit (response.incomplete) is booked at its usage and priced, not unknown', async () => {
  const usage = { input_tokens: 3000, input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 0 }, output_tokens: 32_000, output_tokens_details: { reasoning_tokens: 9000 }, total_tokens: 35_000 };
  // Valid JSON with spaces after its colons, as a provider may send it: only the event's own parse can read it.
  const spaced = (event) => JSON.stringify(event).replace(/":/g, '": ');
  const stream = `data: ${spaced({ type: 'response.created', response: { usage: null } })}\n\ndata: ${spaced({ type: 'response.incomplete', response: { object: 'response', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage } })}\n\n`;
  const { p, reports } = await proxy({ answer: () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
  assert.equal((await send(p.url, { body: RECORDED_REQUEST })).status, 200);
  await settled();
  assert.deepEqual(reports, [{ input: 2000, output: 32_000, cacheRead: 1000, cacheWrite: 0, usd: (2000 + 32_000 + 1000) / 1e6, estimated: true }]);
});

const CODE_MODE_CARRIER = {
  type: 'additional_tools', id: 'at_1', role: 'developer',
  tools: [
    { type: 'namespace', name: 'functions', description: '', tools: [
      { type: 'custom', name: 'exec', description: 'Run JavaScript.', format: { type: 'text' } },
      { type: 'function', name: 'wait', description: 'Wait.', parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'request_user_input', parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'exec', parameters: { type: 'object', properties: {} } },
    ] },
    { type: 'namespace', name: 'collaboration', description: '', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: {} } }] },
  ],
};

test("an answer of Codex's that lost a script reaches the model in words it can act on: an exec's or a wait's alone, every other output as sent", () => {
  const gone = 'gRPC code-mode execution outcome failed: code: \'Unknown error\', message: "h2 protocol error"';
  const input = [
    { type: 'custom_tool_call', name: 'exec', input: 'a', call_id: 'e1' },
    { type: 'custom_tool_call_output', call_id: 'e1', output: [{ type: 'input_text', text: gone }] },
    { type: 'custom_tool_call_output', call_id: 'e1', name: 'exec', output: gone },
    { type: 'custom_tool_call', name: 'exec', input: 'b', call_id: 'e2' },
    { type: 'custom_tool_call_output', call_id: 'e2', output: `Script completed\nWall time 0.0 seconds\nOutput:\n${gone}` },
    { type: 'function_call', name: 'wait', arguments: '{"cell_id":"1"}', call_id: 'w1' },
    { type: 'function_call_output', call_id: 'w1', output: 'gRPC code-mode wait failed: gone' },
    { type: 'function_call', name: 'lookup', arguments: '{}', call_id: 'l1' },
    { type: 'function_call_output', call_id: 'l1', output: gone },
  ];
  const sent = codexPolicy({ model: 'session-model', tools: ['lookup'] }).apply({ ...RECORDED_REQUEST, input }, undefined, undefined);
  const told = (n) => ({ ...input[n], output: LOST_SCRIPT });
  assert.deepEqual(sent.input, input.map((item, n) => (n === 1 || n === 6 ? told(n) : item)));
});

test("a code-mode request passes with Codex's exec and wait and nothing else of its additional_tools: sub-agent and user-input tools are dropped", async () => {
  const { p, forwarded } = await proxy();
  const r = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false, input: [...RECORDED_REQUEST.input, CODE_MODE_CARRIER] } });
  assert.equal(r.status, 200, r.text);
  const carrier = forwarded[0].body.input.find((item) => item.type === 'additional_tools');
  assert.deepEqual(carrier.tools.map((t) => [t.name, t.tools.map((x) => `${x.type}:${x.name}`)]), [['functions', ['custom:exec', 'function:wait']]]);
  assert.equal(carrier.id, 'at_1', 'the rest of the item is as sent');
  assert.deepEqual(forwarded[0].body.input.filter((item) => item.type !== 'additional_tools'), RECORDED_REQUEST.input, 'other input items are as sent');
  // A carrier of another shape is refused, never passed on as it is.
  for (const bad of [{ type: 'additional_tools' }, { type: 'additional_tools', tools: [{ type: 'function', name: 'exec' }] }, { type: 'additional_tools', tools: 'exec' }]) {
    const refused = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false, input: [...RECORDED_REQUEST.input, bad] } });
    assert.equal(refused.status, 400, JSON.stringify(bad));
  }
  // A top-level carrier is not the session's tool either: it is dropped, so no code-mode runtime is offered.
  assert.equal((await send(p.url, { body: { ...RECORDED_REQUEST, tools: [{ type: 'custom', name: 'exec' }, { type: 'function', name: 'wait' }, { type: 'function', name: 'lookup' }] } })).status, 200);
  assert.deepEqual(forwarded.at(-1).body.tools.map((t) => t.name), ['lookup']);
});

test("with collaboration (a pane whose sub-agents are on) a code-mode request also keeps its collaboration namespace, its recorded tools alone", async () => {
  const { p, forwarded } = await proxy({ collaboration: true });
  const carrier = { ...CODE_MODE_CARRIER, tools: [...CODE_MODE_CARRIER.tools.slice(0, 1), { type: 'namespace', name: 'collaboration', description: '', tools: [
    ...['followup_task', 'interrupt_agent', 'list_agents', 'send_message', 'spawn_agent', 'wait_agent'].map((name) => ({ type: 'function', name, parameters: { type: 'object', properties: {} } })),
    { type: 'function', name: 'a_tool_a_later_codex_adds', parameters: { type: 'object', properties: {} } },
    { type: 'custom', name: 'spawn_agent' },
  ] }, { type: 'namespace', name: 'clock', description: '', tools: [{ type: 'function', name: 'sleep', parameters: {} }] }] };
  const r = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false, input: [...RECORDED_REQUEST.input, carrier] } });
  assert.equal(r.status, 200, r.text);
  const kept = forwarded[0].body.input.find((item) => item.type === 'additional_tools');
  assert.deepEqual(kept.tools.map((t) => [t.name, t.tools.map((x) => `${x.type}:${x.name}`)]), [
    ['functions', ['custom:exec', 'function:wait']],
    ['collaboration', ['function:followup_task', 'function:interrupt_agent', 'function:list_agents', 'function:send_message', 'function:spawn_agent', 'function:wait_agent']],
  ], 'a tool name not recorded, or of another type, is dropped; another namespace is dropped as ever');
  assert.equal(forwarded[0].body.parallel_tool_calls, false, 'still one exec at a time');
});

test("with collaboration, a sub-agent's own request (Codex's x-openai-subagent and x-codex-parent-thread-id, as 0.172 sends them) is offered no sub-agent tools: the session's sub-agents go one level deep, a V2 model's too", async () => {
  const HEADERS = { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, accept: 'text/event-stream', 'session-id': 'sid', 'thread-id': 'tid', 'x-client-request-id': 'rid', 'x-codex-window-id': 'wid', originator: 'codex_exec' };
  const fn = (name) => ({ type: 'function', name, parameters: { type: 'object', properties: {} } });
  const subagent = ['spawn_agent', 'wait_agent', 'send_input', 'close_agent', 'resume_agent'];
  const { p, forwarded } = await proxy({ collaboration: true, tools: ['lookup', ...subagent] });
  // A classic model's: its sub-agent tools in Codex's multi_agent_v1 namespace.
  const classic = { ...RECORDED_REQUEST, tools: [fn('lookup'), { type: 'namespace', name: 'multi_agent_v1', description: '', tools: subagent.map(fn) }, fn('spawn_agent')] };
  // A code-mode model's: its collaboration namespace in the request's additional_tools.
  const carrier = { ...CODE_MODE_CARRIER, tools: [...CODE_MODE_CARRIER.tools.slice(0, 1), { type: 'namespace', name: 'collaboration', description: '', tools: ['spawn_agent', 'wait_agent'].map(fn) }] };
  const codeMode = { ...RECORDED_REQUEST, parallel_tool_calls: false, input: [...RECORDED_REQUEST.input, carrier] };
  const toolsOf = (body) => body.tools.map((t) => t.type === 'namespace' ? t.name : t.name);
  const carried = (body) => body.input.find((item) => item.type === 'additional_tools').tools.map((t) => t.name);
  for (const [who, headers] of [['the root', HEADERS], ['a spawned sub-agent', { ...HEADERS, 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'parent-thread' }], ['a sub-agent by either header alone', { ...HEADERS, 'x-openai-subagent': 'collab_spawn' }]]) {
    const root = who === 'the root';
    assert.equal((await send(p.url, { body: classic, headers })).status, 200, who);
    assert.deepEqual(toolsOf(forwarded.at(-1).body), root ? ['lookup', 'multi_agent_v1', 'spawn_agent'] : ['lookup'], `${who}: classic`);
    assert.equal((await send(p.url, { body: codeMode, headers })).status, 200, who);
    assert.deepEqual(carried(forwarded.at(-1).body), root ? ['functions', 'collaboration'] : ['functions'], `${who}: code mode`);
  }
  // Without collaboration a sub-agent's headers change nothing: the session is as before the setting.
  const off = await proxy({ tools: ['lookup', ...subagent] });
  assert.equal((await send(off.p.url, { body: classic, headers: { ...HEADERS, 'x-openai-subagent': 'collab_spawn' } })).status, 200);
  assert.deepEqual(toolsOf(off.forwarded.at(-1).body), ['lookup', 'multi_agent_v1', 'spawn_agent']);
});

test("an additional_tools item left with no tool of the session's is dropped, and a namespace left with none: the provider refuses an empty list", async () => {
  // What a thread resumed on another Codex release adds: a tool of Codex's own that changed, announced again.
  const again = (id, ...tools) => ({ type: 'additional_tools', id, role: 'developer', tools });
  const asks = { type: 'namespace', name: 'functions', description: '', tools: [{ type: 'function', name: 'request_user_input', parameters: { type: 'object', properties: {} } }] };
  const other = { type: 'namespace', name: 'collaboration', description: '', tools: [{ type: 'function', name: 'a_tool_a_later_codex_adds', parameters: { type: 'object', properties: {} } }] };
  for (const collaboration of [false, true]) {
    const { p, forwarded } = await proxy({ collaboration });
    const input = [CODE_MODE_CARRIER, ...RECORDED_REQUEST.input, again('at_2', asks), again('at_3', other), again('at_4', asks, other)];
    const r = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false, input } });
    assert.equal(r.status, 200, r.text);
    const sent = forwarded[0].body.input;
    assert.deepEqual(sent.filter((item) => item.type === 'additional_tools').map((item) => item.id), ['at_1'], 'the first alone holds a tool');
    assert.ok(sent.filter((item) => item.type === 'additional_tools').every((item) => item.tools.length && item.tools.every((t) => t.tools.length)));
    assert.deepEqual(sent.filter((item) => item.type !== 'additional_tools'), RECORDED_REQUEST.input, 'every other item is as sent');
  }
});

test("a code-mode request has parallel tool calls off: written false whether the CLI says nothing, false or true; a value that is no boolean is refused; a classic request is as sent", async () => {
  const { p, forwarded } = await proxy();
  const codeMode = { ...RECORDED_REQUEST, input: [...RECORDED_REQUEST.input, CODE_MODE_CARRIER] };
  const { parallel_tool_calls: _, ...without } = codeMode;
  assert.equal((await send(p.url, { body: without })).status, 200);
  assert.equal(forwarded.at(-1).body.parallel_tool_calls, false, 'written when absent');
  assert.equal((await send(p.url, { body: { ...codeMode, parallel_tool_calls: false } })).status, 200);
  assert.equal(forwarded.at(-1).body.parallel_tool_calls, false);
  // A code-mode thread resumed by a Codex whose catalog lacks the model: it asks for parallel calls.
  assert.equal((await send(p.url, { body: { ...codeMode, parallel_tool_calls: true } })).status, 200);
  assert.equal(forwarded.at(-1).body.parallel_tool_calls, false, 'turned off when asked for');
  const before = forwarded.length;
  for (const value of ['yes', 1, null]) assert.equal((await send(p.url, { body: { ...codeMode, parallel_tool_calls: value } })).status, 400, String(value));
  assert.equal(forwarded.length, before, 'nothing was forwarded');
  assert.equal(RECORDED_REQUEST.parallel_tool_calls, true, 'the recorded classic request allows them');
  assert.equal((await send(p.url, { body: RECORDED_REQUEST })).status, 200);
  assert.equal(forwarded.at(-1).body.parallel_tool_calls, true, 'a classic request is as the CLI sent it');
});

/** A request's input with a code-mode `exec` that yielded (and then, if `after` is given, the `wait` items after it). */
const yielded = (...after) => [
  ...RECORDED_REQUEST.input,
  { type: 'custom_tool_call', name: 'exec', call_id: 'call_a', input: 'await tools.slow({})' },
  { type: 'custom_tool_call_output', call_id: 'call_a', output: 'Script running with cell ID 1\nWall time 0.1 seconds\nOutput:\n' },
  ...after,
];
const waitOn = (callId, cell) => ({ type: 'function_call', name: 'wait', call_id: callId, arguments: JSON.stringify({ cell_id: cell, yield_time_ms: 5000 }) });
const waited = (callId, text) => ({ type: 'function_call_output', call_id: callId, output: [{ type: 'input_text', text }] });
const offered = (forwarded) => forwarded.at(-1).body.input.find((item) => item.type === 'additional_tools').tools.find((t) => t.name === 'functions').tools.map((t) => t.name);

const heldExec = (id, cell = '1') => [{ type: 'custom_tool_call', name: 'exec', call_id: id, input: heldScript(cell) }, { type: 'custom_tool_call_output', call_id: id, output: 'Script completed\nWall time 0.0 seconds\nOutput:\n' }];
/** Sends the policy's proxy a code-mode request with this input, in this thread. */
const askIn = (p) => async (input, thread) => {
  const r = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false, input: [...input, CODE_MODE_CARRIER] }, headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'thread-id': thread ?? 'tid' } });
  assert.equal(r.status, 200, r.text);
  return r;
};

test("exec stays offered while a script that yielded still runs, and the tools read the same; once HELD_MOST scripts were held, wait alone is offered until it ends", async () => {
  const { p, forwarded } = await proxy();
  const ask = async (...args) => (await askIn(p)(...args), offered(forwarded));
  const tools = () => JSON.stringify(forwarded.at(-1).body.input.find((item) => item.type === 'additional_tools'));
  const both = ['exec', 'wait'];
  assert.deepEqual(await ask(RECORDED_REQUEST.input), both, 'no script yet');
  const first = tools();
  assert.deepEqual(await ask(yielded()), both, 'the script yielded and runs');
  assert.equal(tools(), first, 'the same tools, to the byte');
  const held = (n) => Array.from({ length: n }, (_, i) => heldExec(`call_h${i}`)).flat();
  assert.deepEqual(await ask(yielded(...held(HELD_MOST - 1))), both, 'some held');
  assert.deepEqual(await ask(yielded(...held(HELD_MOST))), ['wait'], 'as many held as may be');
  assert.deepEqual(await ask(yielded(...held(HELD_MOST), waitOn('call_w', '1'), waited('call_w', 'Script running with cell ID 1\nWall time 5 seconds'))), ['wait'], 'still running after a wait');
  const ended = [...held(HELD_MOST), waitOn('call_w', '1'), waited('call_w', 'Script completed\nWall time 1.8 seconds\nOutput:\n')];
  assert.deepEqual(await ask(yielded(...ended)), both, 'ended');
  assert.deepEqual(await ask(yielded(...ended, { type: 'custom_tool_call', name: 'exec', call_id: 'call_n', input: 'await tools.slow({})' }, { type: 'custom_tool_call_output', call_id: 'call_n', output: 'Script running with cell ID 2\nWall time 0.1 seconds' })), both, 'another runs: counted anew');
});

test("a script that still runs when its output is cut out of a summary's request counts as running, there and after the summary", () => {
  const policy = codexPolicy({ model: 'session-model', tools: ['lookup'], resultRoom: () => 0 });
  const ask = (input, kind = 'turn') => {
    const context = { headers: { 'thread-id': 'tid' } };
    const sent = policy.apply({ ...RECORDED_REQUEST, client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ request_kind: kind }) }, input: [...input, CODE_MODE_CARRIER] }, undefined, context);
    return { sent, runs: policy.rewrite(context) !== undefined };
  };
  const printed = `Script running with cell ID 1\nWall time 5 seconds\nOutput:\n${'word '.repeat(1_000)}`;
  const waiting = yielded(waitOn('call_w', '1'), { type: 'function_call_output', call_id: 'call_w', output: printed });
  assert.equal(ask(RECORDED_REQUEST.input).runs, false);
  const turn = ask(waiting);
  assert.deepEqual([turn.runs, turn.sent.input.find((item) => item.call_id === 'call_w' && item.output)?.output], [true, printed], 'no summary: as it is');
  const summary = ask(waiting, 'compaction');
  assert.match(summary.sent.input.find((item) => item.call_id === 'call_w' && item.output).output, /^\[not shown: /);
  assert.equal(summary.runs, true);
  assert.equal(ask(RECORDED_REQUEST.input).runs, true, 'after the summary');
});

const SECOND_SCRIPT = 'await tools.charge({ amount: 5 })';
const SECOND_ITEM = { type: 'custom_tool_call', name: 'exec', call_id: 'call_x', id: 'ctc_1', input: SECOND_SCRIPT };
const SECOND_EVENTS = [
  { type: 'response.output_item.added', output_index: 0, item: { ...SECOND_ITEM, input: '' } },
  { type: 'response.custom_tool_call_input.delta', item_id: 'ctc_1', delta: SECOND_SCRIPT },
  { type: 'response.custom_tool_call_input.done', item_id: 'ctc_1', input: SECOND_SCRIPT },
  { type: 'response.output_item.done', output_index: 0, item: SECOND_ITEM },
  { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', name: 'wait', call_id: 'call_w', arguments: '{"cell_id":"1"}' } },
  { type: 'response.completed', response: { id: 'r', output: [SECOND_ITEM], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
];

test("an exec answered while a script runs reaches Codex as heldScript's words in every event, wherever the answer is split, and the session is told of none; with no script running the answer passes to the byte", async () => {
  const whole = sse(SECOND_EVENTS);
  for (const pieces of [[whole], [...whole], [whole.slice(0, whole.indexOf('charge') + 3), whole.slice(whole.indexOf('charge') + 3)]]) {
    const told = [];
    const { p } = await proxy({
      announce: { response: () => {}, exec: (id) => told.push(id), failed: () => told.push('failed'), end: () => {} },
      answer: () => new Response(new ReadableStream({ start(c) { for (const piece of pieces) c.enqueue(new TextEncoder().encode(piece)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    assert.equal((await askIn(p)(RECORDED_REQUEST.input)).text, whole, 'no script runs: as it came');
    assert.deepEqual(told.splice(0), ['call_x']);
    const { text } = await askIn(p)(yielded());
    assert.ok(!text.includes('charge'), text);
    assert.deepEqual(told, []);
    const got = text.split('\n\n').filter(Boolean).map((event) => JSON.parse(event.split('\n').find((line) => line.startsWith('data:')).slice(5)));
    assert.deepEqual(got.map((event) => event.type), SECOND_EVENTS.map((event) => event.type));
    assert.equal(got[3].item.input, heldScript('1'));
    assert.equal(got[5].response.output[0].input, heldScript('1'));
    assert.deepEqual([got[4], got[5].response.usage], [SECOND_EVENTS[4], SECOND_EVENTS[5].response.usage], 'the rest as it came');
  }
});

test("while a script runs, an answer that cannot be read as events passes no script on, whatever type it says it is, and is booked by its usage", async () => {
  const whole = sse(SECOND_EVENTS);
  const long = { ...SECOND_ITEM, input: `${SECOND_SCRIPT}//${'x'.repeat(1 << 22)}` };
  const usage = SECOND_EVENTS.at(-1);
  for (const [name, text, type] of [
    ['an event too long', sse([{ type: 'response.output_item.done', output_index: 0, item: long }, { ...usage, response: { ...usage.response, output: [] } }]), 'text/event-stream'],
    ['an event that is no JSON', `data: {"type":"response.output_item.done","item":{"type":"custom_tool_call","name":"exec","input":"${SECOND_SCRIPT}"\n\n${sse([{ ...usage, response: { ...usage.response, output: [] } }])}`, 'text/event-stream'],
    ['a type written with an escape', `${whole.replaceAll('custom_tool_call', 'custom_tool\\u005fcall')}`, undefined],
    ['no type', whole, undefined],
  ]) {
    const { p, reports } = await proxy({ answer: () => new Response(new TextEncoder().encode(text), { status: 200, headers: type ? { 'content-type': type } : {} }) });
    await askIn(p)(RECORDED_REQUEST.input);
    const r = await askIn(p)(yielded());
    assert.ok(!r.text.includes('charge'), name);
    assert.ok(type === undefined || !r.text.includes('response.completed'), `${name}: nothing after it`);
    assert.deepEqual(reports.map(({ input, output }) => [input, output]), [[10, 2], [10, 2]], name);
    assert.deepEqual(reports[1], reports[0], `${name}: booked as the same answer with no script running`);
  }
});

test("an answer its client stops is counted from what the provider wrote: the same with a script held, or cut off as unreadable, as with none running", async () => {
  const script = 'await tools.lookup({ q: "a file with a long name" }); '.repeat(40);
  const words = sse([{ type: 'response.output_text.delta', item_id: 'm', delta: 'Reading the file. '.repeat(20) }]);
  const half = sse([{ type: 'response.output_item.added', output_index: 0, item: { ...SECOND_ITEM, input: '' } }, { type: 'response.custom_tool_call_input.delta', item_id: 'ctc_1', delta: script }]);
  for (const [name, answer] of [['half a script', words + half], ['an event that is no JSON, then half a script', `${words}data: {"type":"custom_tool_call"\n\n${half}`]]) {
    const { promise: first, resolve: primed } = Promise.withResolvers();
    const ends = [];
    let told = primed;
    const p = await startModelProxy({
      policy: codexPolicy({ model: 'session-model', tools: [] }), model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: (_model, u) => (u.input + u.cacheRead / 10 + u.output * 5) / 1e6,
      hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => told({ usage, ended }) },
      fetch: async (_url, init) => new Response(told === primed ? RECORDED_STREAM : new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(answer));
          init.signal.addEventListener('abort', () => c.error(init.signal.reason), { once: true });
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    }, KEY);
    after(() => p.close());
    await askIn(p)(RECORDED_REQUEST.input, 'running');
    await first;
    // The same request in a thread whose script runs, and in one that asks for the first time: none runs there.
    for (const thread of ['running', 'new']) {
      const { promise, resolve } = Promise.withResolvers();
      told = resolve;
      const { hostname, port } = new URL(p.url);
      const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'thread-id': thread } }, (res) => {
        res.on('error', () => {});
        res.once('data', () => setTimeout(() => req.destroy(), 80));
      });
      req.on('error', () => {});
      req.end(JSON.stringify({ ...RECORDED_REQUEST, parallel_tool_calls: false, input: [...yielded(), CODE_MODE_CARRIER] }));
      ends.push(await promise);
    }
    const [running, none] = ends;
    assert.equal(running.ended.end, 'stopped', name);
    assert.ok(running.usage.stoppedAfterBytes > script.length, `${name}: the script's words count: ${JSON.stringify(running)}`);
    const { openMs: _a, ...was } = none.ended;
    const { openMs: _b, ...is } = running.ended;
    assert.deepEqual(is, was, name);
    assert.deepEqual(running.usage, none.usage, name);
  }
});

test("which script runs: one still running when Codex sums the conversation up is remembered, one a thread's first request already holds ran under a Codex that is gone, and a thread's script holds no other thread's", async () => {
  const whole = sse(SECOND_EVENTS);
  const { p } = await proxy({ answer: () => new Response(whole, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
  const ask = askIn(p);
  const passes = async (...args) => (await ask(...args)).text === whole;
  const over = [waitOn('call_w', '1'), waited('call_w', 'Script failed\nScript error:\nexec cell 1 not found')];
  assert.equal(await passes(yielded(), 'resumed'), true, 'the first request of a resumed thread');
  assert.equal(await passes(yielded(...over), 'resumed'), true);
  assert.equal(await passes(RECORDED_REQUEST.input, 'main'), true);
  assert.equal(await passes(yielded(), 'main'), false, 'it runs');
  assert.equal(await passes(RECORDED_REQUEST.input, 'main'), false, 'summed up: its lines are gone and it runs still');
  assert.equal(await passes(RECORDED_REQUEST.input, 'other'), true, 'another thread');
  assert.equal(await passes([...RECORDED_REQUEST.input, ...over], 'main'), true, 'a wait says it is gone');
  assert.equal(await passes(RECORDED_REQUEST.input, 'main'), true);
});

/** Sends `pieces` as one answer through a proxy whose session is told by `told`; resolves with what the client had, and what the session was told, when the client first held an event ending after `marker` (its dispatch: the blank line). */
async function dispatchedBefore(pieces, marker, announce) {
  const told = [];
  const encoder = new TextEncoder();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const stream = new ReadableStream({
    async start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      await gate;
      controller.close();
    },
  });
  const { p } = await proxy({
    announce: { response: () => told.push('response'), exec: (id) => told.push(`exec ${id}`), failed: () => told.push('failed'), end: () => told.push('end'), ...announce },
    answer: () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  const { hostname, port } = new URL(p.url);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let text = '';
      let at;
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        // The client holds the exec event whole (its blank line is in): the session must already have been told.
        if (at === undefined && new RegExp(`${marker}[\\s\\S]*?(\\r\\n\\r\\n|\\n\\n|\\r\\r)`).test(text)) { at = [...told]; setTimeout(() => { release(); }, 20); }
      });
      res.on('end', () => resolve({ atDispatch: at, told, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ ...RECORDED_REQUEST, parallel_tool_calls: false }));
  });
}
const execEvent = (id) => ({ type: 'response.output_item.done', item: { type: 'custom_tool_call', name: 'exec', call_id: id, input: 'text(1)' } });

test("the proxy tells the session which exec an answer carries before the client holds the event, however the event is split", async () => {
  const whole = sse([{ type: 'response.output_item.done', item: { type: 'function_call', name: 'wait', call_id: 'call_w', arguments: '{}' } }, execEvent('call_x')]);
  const at = whole.indexOf('call_x');
  for (const cut of [at + 3, whole.length - 1, whole.length - 2, at]) {
    const r = await dispatchedBefore([whole.slice(0, cut), whole.slice(cut)], 'call_x');
    assert.deepEqual(r.atDispatch, ['response', 'exec call_x'], `split at ${cut}: told before the client held the event`);
    assert.equal(r.told.filter((x) => x === 'exec call_x').length, 1, 'once');
    assert.equal(r.told.at(-1), 'end', 'the answer is closed');
  }
});

test("the reader takes an event as the format has it: data over several lines joined with LF, CRLF and bare-CR line ends", async () => {
  const json = JSON.stringify(execEvent('call_x'));
  const half = Math.floor(json.length / 2);
  const multi = `data: ${json.slice(0, half)}\ndata: ${json.slice(half)}\n\n`;
  const lineBreak = json.indexOf('"call_id"');
  const joined = `data: ${json.slice(0, lineBreak)}\ndata:${json.slice(lineBreak)}\n\n`;
  for (const [what, text] of [['an event over a CRLF', sse([execEvent('call_x')]).replace(/\n/g, '\r\n')], ['bare CRs', sse([execEvent('call_x')]).replace(/\n/g, '\r')], ['data on two lines (split inside the JSON at a space-free place)', joined], ['no space after data:', `data:${json}\n\n`]]) {
    const r = await dispatchedBefore([text.slice(0, 20), text.slice(20)], 'call_x');
    assert.deepEqual(r.told.filter((x) => x.startsWith('exec')), ['exec call_x'], what);
  }
  // A JSON string cannot hold a raw LF, so two data lines joined with LF must still parse where the LF fell between tokens.
  const tokens = `data: {"type":"response.output_item.done",\ndata: "item":{"type":"custom_tool_call","name":"exec","call_id":"call_m","input":"x"}}\n\n`;
  const r = await dispatchedBefore([tokens], 'call_m');
  assert.deepEqual(r.told.filter((x) => x.startsWith('exec')), ['exec call_m'], multi.length ? 'data spread over several data: lines' : '');
});

test("an event over the cap is not read: the answer is reported as not watched, and the client still has it whole", async () => {
  const huge = `data: {"type":"x","pad":"${'a'.repeat(4 * 1024 * 1024 + 10)}"}\n\n`;
  const r = await dispatchedBefore([huge.slice(0, 1000), huge.slice(1000), sse([execEvent('call_after')])], 'call_after');
  assert.ok(r.told.includes('failed'), 'reported as failed');
  assert.ok(!r.told.some((x) => x.startsWith('exec')), 'nothing after the unread event is announced either');
  assert.ok(r.text.includes('call_after'), 'the client has the whole answer');
});
test("a watcher that fails mid-answer is told to the session (failed), the answer still reaches the client whole, and a policy with no watcher answers the same bytes", async () => {
  const exec = { type: 'response.output_item.done', item: { type: 'custom_tool_call', name: 'exec', call_id: 'call_x', input: 'text(1)' } };
  const body = sse([exec, completed({ input_tokens: 5, output_tokens: 2 })]);
  const told = [];
  const answer = () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const watched = await proxy({ announce: { response: () => told.push('response'), exec: () => { throw new Error('the session could not take it'); }, failed: () => told.push('failed'), end: () => told.push('end') }, answer });
  const plain = await proxy({ answer });
  const a = await send(watched.p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false } });
  const b = await send(plain.p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false } });
  assert.equal(a.status, 200);
  assert.deepEqual(told, ['response', 'failed', 'end'], 'the failure was told, once, and the answer closed');
  assert.equal(a.text, body, 'the client has the whole answer');
  assert.equal(b.text, a.text, 'a policy with no watcher answers the same bytes');
});

test("a watcher that cannot start is told to the session as an answer not watched, and the answer still reaches the client", async () => {
  const told = [];
  const body = sse([completed({ input_tokens: 5, output_tokens: 2 })]);
  const { p } = await proxy({
    announce: { response: () => { throw new Error('cannot start'); }, exec: () => told.push('exec'), failed: () => told.push('failed'), end: () => told.push('end') },
    answer: () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  const r = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false } });
  assert.equal(r.status, 200);
  assert.equal(r.text, body);
  assert.deepEqual(told, ['failed'], 'the session was told this answer is not watched');
});

test("exec is offered after a script that finished and printed the running phrase: only Codex's status header says a cell runs", async () => {
  const { p, forwarded } = await proxy();
  const printed = 'Script running with cell ID 1';
  const input = [...RECORDED_REQUEST.input,
    { type: 'custom_tool_call', name: 'exec', call_id: 'call_p', input: 'text("Script running with cell ID 1")' },
    { type: 'custom_tool_call_output', call_id: 'call_p', output: [{ type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\n' }, { type: 'input_text', text: printed }] },
    CODE_MODE_CARRIER];
  const r = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false, input } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(offered(forwarded), ['exec', 'wait']);
});

test("exec is offered after a script that finished when Codex's header and the printed phrase share one text part: the header is read at the start only", async () => {
  const { p, forwarded } = await proxy();
  const input = [...RECORDED_REQUEST.input,
    { type: 'custom_tool_call', name: 'exec', call_id: 'call_q', input: 'text("Script running with cell ID 1")' },
    { type: 'custom_tool_call_output', call_id: 'call_q', output: [{ type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\nScript running with cell ID 1' }] },
    CODE_MODE_CARRIER];
  const r = await send(p.url, { body: { ...RECORDED_REQUEST, parallel_tool_calls: false, input } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(offered(forwarded), ['exec', 'wait']);
});

test("Codex's own tool_search, which it adds for a model it runs without code mode, is dropped and the host's tools go on; asked for by name it is refused", async () => {
  const { p, forwarded } = await proxy();
  const lookup = { type: 'function', name: 'lookup', description: 'Looks a word up.', parameters: { type: 'object', properties: {} } };
  const search = { type: 'tool_search', description: 'Searches the tools.' };
  const { input: _input, ...rest } = RECORDED_REQUEST;
  const body = { ...rest, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }], tools: [search, lookup] };
  const r = await send(p.url, { body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(forwarded[0].body.tools.map((tool) => tool.name ?? tool.type), ['lookup']);
  assert.equal((await send(p.url, { body: { ...body, tool_choice: { type: 'tool_search' } } })).status, 400);
  assert.equal(forwarded.length, 1);
});

// Codex's own web search, live: the request the pinned CLI sent with `web_search = "live"` on the session's generated
// config, recorded behind a loopback server with its ids replaced (test/fixtures/responses-request-web-search-live.json).
const LIVE_REQUEST = JSON.parse(fixture('responses-request-web-search-live.json'));
const LIVE_TOOL = LIVE_REQUEST.tools.find((t) => t.type === 'web_search');
const LOOKUP = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
const streamed = (text) => () => new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
/** The recorded stream, its completed event saying the response ran `n` web searches (`tool_usage.web_search.num_requests`). */
const searched = (n) => RECORDED_STREAM.split('\n').map((line) => {
  if (!line.startsWith('data: {"type":"response.completed"')) return line;
  const event = JSON.parse(line.slice(6));
  event.response.tool_usage.web_search.num_requests = n;
  return `data: ${JSON.stringify(event)}`;
}).join('\n');
/** The recorded stream's tokens at the helper's price. */
const TOKENS_USD = 13907 / 1e6;

test('web search off: the live web search tool the CLI sends is dropped, a tool_choice naming it refused, and the usage booked as before', async () => {
  const { p, forwarded, reports } = await proxy({ model: 'gpt-6-luna', answer: streamed(searched(2)) });
  assert.equal((await send(p.url, { body: { ...LIVE_REQUEST, tools: [...LIVE_REQUEST.tools, LOOKUP] } })).status, 200);
  assert.deepEqual(forwarded[0].body.tools, [LOOKUP]);
  assert.equal((await send(p.url, { body: { ...LIVE_REQUEST, tool_choice: { type: 'web_search' } } })).status, 400);
  await settled();
  assert.deepEqual(reports, [{ input: 13902, output: 5, cacheRead: 0, cacheWrite: 0, usd: TOKENS_USD, estimated: true }], 'no search is read or priced');
});

test('web search live: the recorded request reaches the provider with exactly its live web search tool, and a tool_choice naming it passes', async () => {
  const policy = codexPolicy({ model: 'gpt-6-luna', tools: ['lookup'], webSearch: 'live' });
  assert.deepEqual([policy.serverInputOverhead({ tools: [LIVE_TOOL] }), policy.serverInputOverhead({ tools: [LOOKUP] })], [undefined, 0], 'no bound with web search, as the policy says it: no failure');
  const { p, forwarded, asked } = await proxy({ webSearch: 'live', model: 'gpt-6-luna' });
  assert.deepEqual(LIVE_TOOL, { type: 'web_search', external_web_access: true });
  const r = await send(p.url, { body: { ...LIVE_REQUEST, tools: [...LIVE_REQUEST.tools, LOOKUP] } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(forwarded[0].body.tools, [LIVE_TOOL, LOOKUP], "the CLI's request_user_input is dropped; its live web search passes as sent");
  assert.equal((await send(p.url, { body: { ...LIVE_REQUEST, tool_choice: { type: 'web_search' } } })).status, 200);
  assert.deepEqual(forwarded[1].body.tool_choice, { type: 'web_search' });
  // A search's content is input the body does not carry, with no stated bound: unmeasured, so a cap treats it as unknown.
  assert.deepEqual(asked.map((a) => 'inputTokensMax' in a && a.inputTokensMax), [undefined, undefined]);
});

test('web search live: any other web search tool is refused, web_search_preview still dropped, every other hosted tool refused, echoing nothing', async () => {
  const { p, forwarded } = await proxy({ webSearch: 'live', model: 'gpt-6-luna' });
  const secret = 'value-from-the-request-x9';
  const refused = [{ ...LIVE_TOOL, search_context_size: 'high' }, { ...LIVE_TOOL, filters: { allowed_domains: [secret] } }, { ...LIVE_TOOL, external_web_access: false }, { ...LIVE_TOOL, indexed_web_access: true }, { type: 'web_search' }, { type: 'file_search' }, { type: secret }];
  for (const tool of refused) {
    const r = await send(p.url, { body: { ...LIVE_REQUEST, tools: [LIVE_TOOL, tool] } });
    assert.equal(r.status, 403, JSON.stringify(tool));
    assert.ok(!r.text.includes(secret), r.text);
  }
  for (const tool_choice of [{ type: 'web_search', external_web_access: true }, { type: 'web_search_preview' }, { type: 'file_search' }]) {
    assert.equal((await send(p.url, { body: { ...LIVE_REQUEST, tool_choice } })).status, 400, JSON.stringify(tool_choice));
  }
  assert.equal(forwarded.length, 0);
  assert.equal((await send(p.url, { body: { ...LIVE_REQUEST, tools: [LIVE_TOOL, { type: 'web_search_preview' }] } })).status, 200);
  assert.deepEqual(forwarded[0].body.tools, [LIVE_TOOL]);
});

test("web search live: each search response.completed reports is booked at OpenAI's $0.01 a call, streamed, whole, or past the window", async () => {
  const { p, reports } = await proxy({ webSearch: 'live', model: 'gpt-6-luna', answer: streamed(searched(3)) });
  assert.equal((await send(p.url, { body: LIVE_REQUEST })).status, 200);
  await settled();
  assert.deepEqual(reports.map(({ usd, ...u }) => u), [{ input: 13902, output: 5, cacheRead: 0, cacheWrite: 0, webSearches: 3, estimated: true }]);
  assert.ok(Math.abs(reports[0].usd - (TOKENS_USD + 3 * 0.01)) < 1e-12, String(reports[0].usd));
  const usage = { input_tokens: 10, output_tokens: 2 };
  const live = codexPolicy({ model: 'gpt-6-luna', tools: [], webSearch: 'live' });
  assert.equal(live.usageOf(JSON.stringify({ object: 'response', usage, tool_usage: { web_search: { num_requests: 2 } } })).webSearches, 2, 'a whole JSON body');
  assert.ok(!('webSearches' in codexPolicy({ model: 'gpt-6-luna', tools: [] }).usageOf(searched(2))), 'off, no search is read');
  // A completed event longer than the window the proxy keeps (its encrypted reasoning): the count is read from the tail.
  const reasoning = { type: 'reasoning', encrypted_content: 'e'.repeat(200 * 1024), summary: [] };
  const long = await proxy({ webSearch: 'live', model: 'gpt-6-luna', answer: streamed(sse([{ type: 'response.created', response: { usage: null } }, completed(usage, { output: [reasoning], tool_usage: { web_search: { num_requests: 4 } } })])) });
  assert.equal((await send(long.p.url, { body: LIVE_REQUEST })).status, 200);
  await settled();
  assert.equal(long.reports[0].webSearches, 4);
  assert.ok(Math.abs(long.reports[0].usd - (12 / 1e6 + 0.04)) < 1e-12, String(long.reports[0].usd));
});

test('web search live: a model with no known search price, or an answer that does not say how many searches it ran, is an unknown cost, never $0', async () => {
  assert.deepEqual(['gpt-6.1-terra', 'gpt-5.5', 'gpt-5', 'o3', 'o4-mini', 'gpt-4.1', 'gpt-4o-mini', 'gpt-4.1-mini', 'openai/gpt-6.1-terra', 'claude-sonnet-4-5'].map(webSearchUsd), [0.01, 0.01, 0.01, 0.01, 0.01, 0.01, undefined, undefined, undefined, undefined]);
  const u = { input: 1, output: 1, cacheRead: 0 };
  const price = withWebSearches(() => 0.5);
  assert.deepEqual([price('gpt-6-luna', { ...u, webSearches: 2 }), price('gpt-4o-mini', { ...u, webSearches: 1 }), price('gpt-4o-mini', { ...u, webSearches: 0 }), price('gpt-6-luna', { ...u, webSearches: null }), withWebSearches(() => null)('gpt-6-luna', { ...u, webSearches: 0 })], [0.52, null, 0.5, null, null]);
  const unknown = await proxy({ webSearch: 'live', model: 'gateway/some-model', answer: streamed(searched(1)) });
  const silent = await proxy({ webSearch: 'live', model: 'gpt-6-luna', answer: streamed(sse([completed({ input_tokens: 10, output_tokens: 2 })])) });
  for (const q of [unknown, silent]) assert.equal((await send(q.p.url, { body: LIVE_REQUEST })).status, 200);
  await settled();
  assert.deepEqual([unknown.reports[0].webSearches, unknown.reports[0].usd, silent.reports[0].webSearches, silent.reports[0].usd], [1, null, null, null]);
});

test('web search live: a GPT-6 model (gpt-6-luna, gpt-6.1-sol, gpt-6.1-terra) books each search at $0.01, as GPT-5 does; a look-alike id is still unknown', async () => {
  assert.deepEqual(['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6'].map(webSearchUsd), [0.01, 0.01, 0.01, 0.01, 0.01]);
  assert.deepEqual(['gpt-60', 'gpt-6x', 'openai/gpt-6-luna'].map(webSearchUsd), [undefined, undefined, undefined]);
  assert.equal(withWebSearches(() => 0.5)('gpt-6.1-sol', { input: 1, output: 1, cacheRead: 0, webSearches: 2 }), 0.52);
  const q = await proxy({ webSearch: 'live', model: 'gpt-6-luna', answer: streamed(searched(3)) });
  assert.equal((await send(q.p.url, { body: { ...LIVE_REQUEST, model: 'gpt-6-luna' } })).status, 200);
  await settled();
  assert.equal(q.reports[0].webSearches, 3);
  assert.ok(typeof q.reports[0].usd === 'number' && q.reports[0].usd >= 0.03, `a GPT-6 response that ran 3 searches has a known cost, $0.03 of it the searches': ${JSON.stringify(q.reports[0])}`);
});

test("web search live: a side request that offered no search (a learned workflow's submit-only node through the session's port) ran none, so its known token cost stays known", () => {
  const policy = codexPolicy({ model: 'gpt-6-luna', tools: [], webSearch: 'live' });
  // The answer says nothing of searches (no tool_usage), as an answer to a request with no search tool does.
  const silent = sse([completed({ input_tokens: 10, output_tokens: 2 })]);
  const submitOnly = { model: 'gpt-6-luna', input: [{ role: 'user', content: 'Answer by calling submit.' }], tools: [{ type: 'function', name: 'submit', parameters: { type: 'object' } }] };
  const price = withWebSearches((_model, u) => (u.input + u.output) / 1e6);
  const side = policy.usageOf(silent, submitOnly);
  assert.equal(side.webSearches, 0, `no search offered, none ran: ${JSON.stringify(side)}`);
  assert.ok(Math.abs(price('gpt-6-luna', side) - 12 / 1e6) < 1e-15, `its tokens, known: ${price('gpt-6-luna', side)}`);
  // A request that offered the live search and whose answer does not say how many it ran stays unknown, as before.
  const live = policy.usageOf(silent, LIVE_REQUEST);
  assert.equal(live.webSearches, null, `offered, count unsaid: ${JSON.stringify(live)}`);
  assert.equal(price('gpt-6-luna', live), null);
});

test("web search live: the runner books each search into the session's spend, and the host's cap refuses the next request once it is crossed", async () => {
  // A cap of $0.03: the recorded answer's tokens ($0.0139) are under it, and with two searches ($0.02) over it.
  const session = async (searches) => {
    const booking = await modelPortFor({}, { key: 'k', budgetUsd: 0.03, records: [], append: async () => {}, beforeRequest: ({ spentUsd, budgetUsd }) => (spentUsd === null || spentUsd >= budgetUsd ? { refuse: 'over the cap' } : undefined) });
    const { p, forwarded } = await proxy({ webSearch: 'live', model: 'gpt-6-luna', hooks: booking.models, answer: streamed(searched(searches)) });
    const statuses = [];
    for (let i = 0; i < 2; i++) statuses.push((await send(p.url, { body: LIVE_REQUEST })).status);
    await settled();
    return { statuses, forwarded: forwarded.length, spent: booking.spentUsd() };
  };
  const none = await session(0);
  assert.deepEqual([none.statuses, none.forwarded], [[200, 200], 2]);
  const two = await session(2);
  assert.deepEqual([two.statuses, two.forwarded], [[200, 400], 1]);
  assert.ok(Math.abs(two.spent - (TOKENS_USD + 0.02)) < 1e-12, String(two.spent));
});

test("web search live: the count is the terminal event's own; an earlier event's 0 never stands in for one the window cut or the event left out", async () => {
  const usage = { input_tokens: 10, output_tokens: 2 };
  const pad = 'e'.repeat(100 * 1024);
  const reasoning = { type: 'reasoning', encrypted_content: pad, summary: [] };
  // The response's first events carry a tool_usage of their own, with no search yet.
  const started = { object: 'response', status: 'in_progress', usage: null, tool_usage: { web_search: { num_requests: 0 } } };
  const book = async (response) => {
    const events = [{ type: 'response.created', response: started }, { type: 'response.in_progress', response: started }, { type: 'response.completed', response: { object: 'response', status: 'completed', ...response, usage } }];
    const q = await proxy({ webSearch: 'live', model: 'gpt-6-luna', answer: streamed(`${sse(events)}data: [DONE]\n\n`) });
    assert.equal((await send(q.p.url, { body: LIVE_REQUEST })).status, 200);
    await settled();
    const [{ input, output, webSearches, usd }] = q.reports;
    return { input, output, webSearches, usd: usd === null ? null : Math.round(usd * 1e9) / 1e9 };
  };
  const unknown = { input: 10, output: 2, webSearches: null, usd: null };
  const two = { input: 10, output: 2, webSearches: 2, usd: 0.020012 };
  // A completed event longer than the window, its count between the two windows the proxy keeps: unknown.
  assert.deepEqual(await book({ output: [reasoning], tool_usage: { web_search: { num_requests: 3 } }, instructions: pad }), unknown);
  // Its count readable, whole or at the end of a line longer than the window: N searches at $0.01.
  assert.deepEqual(await book({ tool_usage: { web_search: { num_requests: 2 } } }), two);
  assert.deepEqual(await book({ output: [reasoning], tool_usage: { web_search: { num_requests: 2 } } }), two);
  // A completed event with no tool_usage, whole or longer than the window: unknown.
  assert.deepEqual(await book({}), unknown);
  assert.deepEqual(await book({ output: [reasoning] }), unknown);
});

test("a run's MCP tool passes as the host tool it is (mcp_<server>__<tool>, the name Codex is given it); an MCP server's namespace of Codex's own never does, nor a bare name", () => {
  const policy = codexPolicy({ model: 'm', tools: ['lookup', 'mcp_fake__add'] });
  const fn = (name) => ({ type: 'function', name, description: name, parameters: { type: 'object', properties: {} } });
  // A namespace as Codex 0.164 sends a server of its own MCP client's: one per server, each tool by its own name.
  const body = { model: 'x', input: [], tools: [fn('lookup'), fn('mcp_fake__add'), { type: 'namespace', name: 'mcp__fake', description: '', tools: [fn('add'), fn('lookup')] }, fn('add')] };
  const out = policy.apply(body);
  assert.deepEqual(out.tools.map((tool) => tool.name), ['lookup', 'mcp_fake__add']);
});

test("a stopped Responses request's hidden reasoning, as the policy reads it from the body: its effort's budget; with no effort (or no reasoning object), its max_output_tokens, the conservative side; with effort none, none", () => {
  const policy = codexPolicy({ model: 'session-model', tools: [] });
  const hidden = (body) => policy.reasoningHidden?.(body);
  assert.deepEqual(
    [hidden({ reasoning: { effort: 'minimal' } }), hidden({ reasoning: { effort: 'low' } }), hidden({ reasoning: { effort: 'medium', summary: 'auto' } }), hidden({ reasoning: { effort: 'high' } }), hidden({ reasoning: { effort: 'xhigh' } })],
    [1_024, 2_048, 8_192, 16_384, 16_384],
    'each effort, its budget',
  );
  assert.equal(hidden({ reasoning: { effort: 'none' } }), 0, 'effort none: no reasoning');
  assert.equal(hidden({ reasoning: { summary: 'auto' }, max_output_tokens: 32_000 }), 32_000, 'no effort: its output limit');
  assert.equal(hidden({ max_output_tokens: 20_000 }), 20_000, 'no reasoning object: its output limit, as the model may reason at its default');
});

test("the reasoning a Responses stream shows, as the policy reads each event: a reasoning summary's or reasoning text's delta counts its bytes; answer text, a function call's arguments and every other event count none", () => {
  const policy = codexPolicy({ model: 'session-model', tools: [] });
  const event = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}`;
  const bytes = (e) => policy.reasoningBytesOf?.(e);
  assert.deepEqual(
    [
      bytes(event('response.reasoning_summary_text.delta', { item_id: 'rs_1', delta: 'Weighing é ✓' })),
      bytes(event('response.reasoning_text.delta', { item_id: 'rs_1', delta: 'step two' })),
      bytes(event('response.output_text.delta', { item_id: 'msg_1', delta: 'The answer' })),
      bytes(event('response.function_call_arguments.delta', { item_id: 'fc_1', delta: '{"q":"x"}' })),
      bytes(event('response.completed', { response: {} })),
    ],
    [Buffer.byteLength('Weighing é ✓'), Buffer.byteLength('step two'), 0, 0, 0],
  );
});

// A dogfood run's figures: codex stopped 10 s in, its answer streaming, booked $0.117 where a whole turn cost $0.002: its
// reasoning budget, bounded by 10 s at the proxy's speed for any model, booked as the price.
test("a Codex request stopped 10 s in, its reasoning summary and 8,000 bytes of answer text streamed, counts all it was sent and nothing of its reasoning budget or of the time it was open", async () => {
  const summary = 'Weighing the layouts and the totals. '.repeat(8);
  const text = 'The ledger balances once the March entries move to April. '.repeat(140).slice(0, 8_000);
  const sse = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
  const stream = sse('response.created', { response: { id: 'resp_1' } }) + sse('response.reasoning_summary_text.delta', { item_id: 'rs_1', delta: summary })
    + Array.from({ length: 8 }, (_, i) => sse('response.output_text.delta', { item_id: 'msg_1', delta: text.slice(i * 1_000, (i + 1) * 1_000) })).join('');
  const reports = [];
  let reported;
  const done = new Promise((resolve) => (reported = resolve));
  // The provider holds the stream open after the text, until the proxy aborts it (the client left), 10 s after the
  // request left by the proxy's clock: at the proxy's speed for any model, 30,000 tokens, past medium's 8,192 budget.
  let now = 1_000_000;
  const p = await startModelProxy({
    policy: codexPolicy({ model: 'session-model', tools: ['lookup'] }),
    now: () => now,
    hooks: { beforeRequest: async () => {}, afterRequest: async (u) => { reports.push(u); reported(); } },
    model: 'session-model',
    origin: 'https://provider.invalid',
    credential: () => 'provider-secret',
    price: (_model, u) => (u.input + u.output + u.cacheRead) / 1e6,
    fetch: async (_url, init) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, KEY);
  after(() => p.close());
  await new Promise((resolve) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, accept: 'text/event-stream' } }, (res) => {
      let read = 0;
      // The person stops once the text has reached the harness, 10 s after the request left.
      res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream)) { now += 10_000; req.destroy(); resolve(); } });
      res.on('error', resolve);
      res.on('close', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify({ ...RECORDED_REQUEST, reasoning: { effort: 'medium', summary: 'auto' }, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] }));
  });
  await done;
  const [booked] = reports;
  // The host's figure for a stop, as serve's cap counts it on a gpt-5-class model: 20,000 input tokens at $1.25 a million,
  // and what it counts of output plus 1,024 tokens at $10 a million, within the 32,000 the request was sent with.
  const stoppedUsd = (tokens) => 20_000 * 1.25 / 1e6 + Math.min(32_000, tokens + 1_024) * 10 / 1e6;
  const store = (await import('@parcha/agentrun-kernel/testing')).memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:text'), { key: 'chat:text', beforeRequest: () => ({ holdUsd: stoppedUsd(32_000), stoppedUsd }) });
  await booking.models.beforeRequest({ model: 'session-model' });
  await booking.models.afterRequest(booked);
  const nano = (usd) => Math.round(usd * 1e9) / 1e9;
  // All it was sent, and nothing of medium's 8,192-token budget: the reasoning told is what streamed of it (its summary).
  assert.deepEqual(
    { streamed: booked.stoppedAfterBytes, hidden: booked.stoppedHiddenTokens, reasoning: booked.stoppedReasoningBytes, counted: nano(booking.spentUsd()) },
    { streamed: Buffer.byteLength(summary) + Buffer.byteLength(text), hidden: Buffer.byteLength(summary), reasoning: Buffer.byteLength(summary), counted: nano(stoppedUsd(Buffer.byteLength(summary) + Buffer.byteLength(text))) },
    'the summary and the text it sent count, and nothing of the budget or the time',
  );
});

test("the content a Responses stream shows, as the policy reads each event: answer text, reasoning and tool call arguments count their delta's bytes; the wire's own fields and every other event count none", () => {
  const policy = codexPolicy({ model: 'session-model', tools: [] });
  const event = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}`;
  const bytes = (e) => policy.contentBytesOf?.(e);
  assert.deepEqual(
    [
      bytes(event('response.output_text.delta', { sequence_number: 9, item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'The answer é', logprobs: [], obfuscation: 'Xk3a9QwE' })),
      bytes(event('response.reasoning_summary_text.delta', { item_id: 'rs_1', delta: 'Weighing' })),
      bytes(event('response.reasoning_text.delta', { item_id: 'rs_1', delta: 'step two' })),
      bytes(event('response.function_call_arguments.delta', { item_id: 'fc_1', delta: '{"q":"x"}' })),
      bytes(event('response.custom_tool_call_input.delta', { item_id: 'ct_1', delta: 'ls -la' })),
      bytes(event('response.created', { response: { id: 'resp_1' } })),
      bytes(event('response.completed', { response: {} })),
    ],
    [Buffer.byteLength('The answer é'), 8, 8, 9, 6, 0, 0],
  );
});

/** The #1592 walk on codex, as the provider streams it: a response.created and a response.in_progress that each echo the
 *  request (its instructions and tool definitions, several kB), then answer text a few characters a delta in the
 *  Responses API's own framing (sequence number, item id, indexes, logprobs, obfuscation), then the person's stop. The
 *  cap holds the request at what is left (5,000 tokens of output here), counts the stop at what it streamed plus 1,024
 *  tokens, and refuses the next request unless 1,024 tokens fit. */
async function codexWalk({ perMillion, cap, chars }) {
  const tools = Array.from({ length: 6 }, (_, i) => ({ type: 'function', name: `tool_${i}`, description: `Tool ${i}: ${'reads a page of the ledger and returns its rows with their dates and amounts. '.repeat(12)}`, parameters: { type: 'object', properties: { path: { type: 'string' }, page: { type: 'number' } }, required: ['path'] } }));
  const echoed = { id: 'resp_1', object: 'response', status: 'in_progress', model: 'session-model', instructions: 'You are a careful bookkeeper. '.repeat(20), tools, reasoning: { effort: 'none' }, output: [], usage: null };
  const text = 'The quarterly figures reconcile once the deferred revenue moves into the period it was earned in. '.repeat(14).slice(0, chars);
  let seq = 0;
  const event = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...extra })}\n\n`;
  const stream = event('response.created', { response: echoed }) + event('response.in_progress', { response: echoed })
    + event('response.output_item.added', { output_index: 1, item: { id: 'msg_0a1b2c3d4e5f60718293a4b5c6d7e8f9', type: 'message', status: 'in_progress', content: [], role: 'assistant' } })
    + event('response.content_part.added', { item_id: 'msg_0a1b2c3d4e5f60718293a4b5c6d7e8f9', output_index: 1, content_index: 0, part: { type: 'output_text', annotations: [], logprobs: [], text: '' } })
    + Array.from({ length: Math.ceil(text.length / 3) }, (_, i) => event('response.output_text.delta', { item_id: 'msg_0a1b2c3d4e5f60718293a4b5c6d7e8f9', output_index: 1, content_index: 0, delta: text.slice(i * 3, i * 3 + 3), logprobs: [], obfuscation: 'Xk3a9QwEr' })).join('');
  const reports = [];
  let reported;
  const done = new Promise((resolve) => (reported = resolve));
  const p = await startModelProxy({
    policy: codexPolicy({ model: 'session-model', tools: ['lookup'] }),
    hooks: { beforeRequest: async () => {}, afterRequest: async (u) => { reports.push(u); reported(); } },
    model: 'session-model',
    origin: 'https://provider.invalid',
    credential: () => 'provider-secret',
    price: (_model, u) => (u.input + u.output + u.cacheRead) / 1e6,
    fetch: async (_url, init) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, KEY);
  after(() => p.close());
  await new Promise((resolve) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, accept: 'text/event-stream' } }, (res) => {
      let read = 0;
      // The person stops once these characters have reached the harness.
      res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream)) { req.destroy(); resolve(); } });
      res.on('error', resolve);
      res.on('close', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify({ ...RECORDED_REQUEST, reasoning: { effort: 'none' }, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] }));
  });
  await done;
  const [booked] = reports;
  const price = (tokens) => tokens * perMillion / 1e6;
  const stoppedUsd = (tokens) => price(Math.min(5_000, tokens + 1_024));
  const store = (await import('@parcha/agentrun-kernel/testing')).memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:walk'), { key: 'chat:walk', beforeRequest: (r) => (r.spentUsd === null || r.spentUsd + price(1_024) > cap ? { refuse: 'spend_cap_reached' } : { holdUsd: cap - r.spentUsd, stoppedUsd }) });
  await booking.models.beforeRequest({ model: 'session-model' });
  await booking.models.afterRequest(booked);
  const nano = (usd) => Math.round(usd * 1e9) / 1e9;
  const goOn = await booking.models.beforeRequest({ model: 'session-model' }).then(() => 'admitted', (error) => `refused: ${error?.message ?? error}`);
  return { wire: Buffer.byteLength(stream), text: Buffer.byteLength(text), seen: { streamed: booked.stoppedAfterBytes, counted: nano(booking.spentUsd()), goOn }, want: { streamed: Buffer.byteLength(text), counted: nano(stoppedUsd(Buffer.byteLength(text))), goOn: 'admitted' } };
}

test("the #1592 walk on codex: a request at $100 a million output tokens under a $0.50 cap, stopped after 1,146 characters of answer text after the stream's echo of the request, counts that text and the allowance, not its whole hold, and the next request ('Go on.') is admitted", async () => {
  const run = await codexWalk({ perMillion: 100, cap: 0.5, chars: 1_146 });
  assert.ok(run.wire > 10 * run.text, `setup: the wire is the provider's framing and echo, ${run.wire} bytes for ${run.text} of text`);
  assert.deepEqual(run.seen, run.want, 'the text it showed and the allowance, $0.217 of the $0.50 cap, and "Go on." goes');
});

test("the #1592 walk on codex at a catalog price: $10 a million output tokens under a $0.05 cap, stopped after 1,170 characters after the echo, counts that text and the allowance, far below its hold, and 'Go on.' is admitted", async () => {
  const run = await codexWalk({ perMillion: 10, cap: 0.05, chars: 1_170 });
  assert.deepEqual(run.seen, run.want, 'the text and the allowance, $0.02194 of the $0.05 cap, and "Go on." goes');
});

// The Responses compiler can reject every tool in the request over one pattern intersected
// with a length range. Model that refusal at the provider boundary, before any tool call.
for (const mode of [{ strict: true }, {}, { strict: null }]) {
  test(`Responses can offer a catalog cursor alongside another tool (strict ${String(mode.strict)})`, async () => {
    const name = 'monid__example__videos__search';
    const token = { type: 'string', pattern: '^ct2_[A-Za-z0-9_-]{100,}$', minLength: 1, maxLength: 32768 };
    const parameters = { type: 'object', properties: { page_token: token } };
    const catalog = { type: 'function', name, parameters, ...mode };
    const other = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } };
    const { p, forwarded } = await proxy({ tools: [name, 'lookup'], answer() {
      const field = forwarded.at(-1).body.tools[0].parameters.properties.page_token;
      if (field.pattern && field.maxLength) return Response.json({ error: { message: 'Cannot compile pattern and length' } }, { status: 400 });
      return new Response(RECORDED_STREAM, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const res = await send(p.url, { body: { ...RECORDED_REQUEST, tools: [catalog, other] } });
    assert.equal(res.status, 200);
    assert.equal(forwarded.length, 1);
    assert.deepEqual(forwarded[0].body.tools, [
      { ...catalog, parameters: { ...parameters, properties: { page_token: { type: 'string', minLength: 1, maxLength: 32768 } } } },
      other,
    ]);
  });
}

test('Responses only changes paired keywords at schema positions in strict catalog tools', () => {
  const pair = { type: 'string', minLength: 2, pattern: '^ok' };
  const literal = { pattern: 'keep', maxLength: 8 };
  const props = { pattern: pair, nested: { type: 'array', items: { anyOf: [pair, { type: 'null' }] } } };
  const parameters = { type: 'object', properties: props, $defs: { field: pair }, propertyNames: { ...pair, pattern: "^[a-z]" }, default: literal, examples: [literal] };
  const mcp = { type: 'function', name: 'mcp__example__search', parameters, strict: true };
  const untouched = [
    { ...mcp, strict: false },
    { ...mcp, name: 'lookup' },
    { ...mcp, parameters: { type: 'object', properties: { key: { pattern: '^ok' }, text: { maxLength: 8 } } } },
  ];
  const policy = codexPolicy({ model: 'model', tools: [mcp.name, 'lookup'] });
  const input = { ...RECORDED_REQUEST, tools: [mcp, ...untouched] };
  const before = JSON.stringify(input);
  const [sent, ...same] = policy.apply(input).tools;
  assert.equal(JSON.stringify(same), JSON.stringify(untouched));
  assert.equal(JSON.stringify(input), before);
  const plain = { type: 'string', minLength: 2 };
  assert.deepEqual(sent.parameters, { ...parameters, properties: {
    pattern: plain, nested: { type: 'array', items: { anyOf: [plain, { type: 'null' }] } },
  }, $defs: { field: plain }, propertyNames: plain });
  assert.ok(toolArgumentProblems(parameters, { pattern: 'no' }).length, 'original schema still rejects the argument');
  assert.deepEqual(toolArgumentProblems(parameters, { pattern: 'ok' }), []);
});

test('a catalog tool loaded later in a Responses tool search gets the same schema as an initial offer', () => {
  const name = 'mcp__example__list';
  const field = { type: 'string', pattern: '^[a-z]+$', maxLength: 18 };
  const tool = { name, type: 'function', parameters: { type: 'object', properties: { key: field } }, defer_loading: true };
  const item = { type: 'tool_search_output', tools: [tool, { ...tool, strict: false }] };
  const policy = codexPolicy({ model: 'model', tools: [name] });
  const out = policy.apply({ ...RECORDED_REQUEST, input: [item] });
  assert.deepEqual(out.input[0].tools[0].parameters.properties.key, { type: 'string', maxLength: 18 });
  assert.deepEqual(out.input[0].tools[1], item.tools[1]);
  assert.equal(item.tools[0].parameters.properties.key.pattern, '^[a-z]+$');
});
