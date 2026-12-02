// agy's model proxy, driven as agy 1.5.14 drives it (its routes, header and body shape as recorded behind a fake origin),
// on the kernel's booking: what reaches the provider, what is refused, which tools the model is offered, and how each paid
// request is booked. No binary, no model: the provider is a scripted Gemini origin on loopback.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { AGY_SIDE_MODEL, agyToolName, applyGemini, geminiPolicy, geminiProxy, geminiRoutes, geminiUsage, limitGeminiOutput } from '@parcha/agentrun-harness-acp';

const MODEL = 'gemini-4-neon';
const PROVIDER_KEY = 'fake-provider-key-the-agent-never-holds';
const RATES = { input: 2, output: 12, cacheRead: 0.2 };
const price = (_model, u) => (u.input * RATES.input + u.output * RATES.output + (u.cacheRead ?? 0) * RATES.cacheRead) / 1e6;

/** agy's own tools, as it declares them to its model beside ours. */
const AGY_OWN = ['read_file', 'run_command', 'write_file', 'edit_file', 'invoke_subagent', 'run_workflow', 'swarm', 'search_web'];
const decl = (name) => ({ name, description: `${name}.`, parameters: { type: 'OBJECT', properties: {} } });

/** A turn body as agy sends one: contents, a system instruction, a generation config and one functionDeclarations tool
 *  holding its own tools and ours under `server`. */
const agyBody = ({ server = 'agentrun', ours = ['echo'], extra = {} } = {}) => ({
  contents: [{ role: 'user', parts: [{ text: 'SAY hi' }] }],
  systemInstruction: { parts: [{ text: 'You are agy.' }] },
  generationConfig: { maxOutputTokens: 65535, thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
  tools: [{ functionDeclarations: [...AGY_OWN.map(decl), ...ours.map((t) => decl(agyToolName(t, server)))] }],
  ...extra,
});
/** agy's side call (a title): no tools, no toolConfig. */
const sideBody = () => ({ contents: [{ role: 'user', parts: [{ text: 'Title this.' }] }], systemInstruction: { parts: [{ text: 'Write a title.' }] }, generationConfig: { maxOutputTokens: 256 } });

/** A scripted Gemini origin: records every request and answers a stream (alt=sse) or a whole body. */
async function fakeGemini({ usage = { promptTokenCount: 1000, candidatesTokenCount: 80, thoughtsTokenCount: 20 }, finish = 'STOP' } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* kept raw */ }
      requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body });
      const chunk = (o) => `data: ${JSON.stringify(o)}\r\n\r\n`;
      const text = { candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }] };
      const last = { candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: finish }], usageMetadata: usage };
      if (req.url.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(chunk(text) + chunk(last));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...last, candidates: [{ ...last.candidates[0], content: text.candidates[0].content }] }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

async function started(t, { origin: originOptions, server, tools = ['echo'], auth } = {}) {
  const origin = await fakeGemini(originOptions);
  t.after(() => origin.close());
  const store = memorySessionStore();
  const writer = await store.open('s1');
  const ends = [];
  const booking = await modelPortFor(writer, { key: 's1', onEvent: (event) => { if (event.type === 'request_end') ends.push(event.usage); } });
  const halted = [];
  const factory = geminiProxy({ model: MODEL, provider: { origin: origin.url, credential: () => PROVIDER_KEY, ...(auth ? { auth } : {}) }, price });
  const proxy = await factory({ models: booking.models, tools, ...(server ? { server } : {}), halt: (reason) => halted.push(reason) });
  t.after(() => proxy.close());
  const url = proxy.env.GOOGLE_GEMINI_BASE_URL;
  const key = proxy.env.GEMINI_API_KEY;
  const headers = (k = key) => ({ 'x-goog-api-key': k, 'content-type': 'application/json' });
  const post = (path, body, h = headers()) => fetch(`${url}${path}`, { method: 'POST', headers: h, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  const turn = `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`;
  return { origin, writer, booking, ends, halted, proxy, url, key, headers, post, turn };
}

test('each agy process is pointed at its proxy: plain http on loopback, and the session\'s own key, never the provider\'s', async (t) => {
  const { proxy, key } = await started(t);
  assert.deepEqual(Object.keys(proxy.env).sort(), ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']);
  assert.match(proxy.env.GOOGLE_GEMINI_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(key, PROVIDER_KEY);
  assert.ok(key.length >= 32);
});

test('a turn reaches the provider on the session\'s model with the provider\'s credential, offered our tools alone, and is booked once at the host\'s price', async (t) => {
  const { origin, post, turn, booking, ends, writer } = await started(t);
  const answer = await post(turn, agyBody());
  assert.equal(answer.status, 200, answer.text);
  const [sent] = origin.requests;
  assert.equal(sent.path, `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`);
  assert.equal(sent.headers.authorization, `Bearer ${PROVIDER_KEY}`);
  assert.equal(sent.headers['x-goog-api-key'], undefined, "the session's key stays here");
  assert.deepEqual(sent.body.tools, [{ functionDeclarations: [decl('mcp_agentrun_echo')] }], "agy's own tools are never offered");
  assert.equal(sent.body.generationConfig.maxOutputTokens, 65535);
  assert.equal(booking.turns(), 1);
  assert.equal(ends.length, 1);
  assert.deepEqual([ends[0].input, ends[0].output], [1000, 100]);
  assert.equal(ends[0].usd, price(MODEL, ends[0]));
  assert.equal((await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).length, 1);
});

test('our tools are kept by the name agy gives them at this start (mcp_<server>_<tool>), and a declaration under another server is dropped', async (t) => {
  const { origin, post, turn } = await started(t, { server: 'ar1a2b3c' });
  assert.equal((await post(turn, agyBody({ server: 'ar1a2b3c' }))).status, 200);
  assert.deepEqual(origin.requests[0].body.tools[0].functionDeclarations.map((d) => d.name), ['mcp_ar1a2b3c_echo']);
  assert.equal((await post(turn, agyBody({ server: 'agentrun' }))).status, 200);
  assert.equal(origin.requests[1].body.tools, undefined, 'mcp_agentrun_echo is not this start\'s');
  assert.deepEqual(origin.requests[1].body.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
});

test('with no tool of ours offered, the provider gets no tools and function calling off, so the model can call none of agy\'s', async (t) => {
  const { origin, post, turn } = await started(t, { tools: [] });
  assert.equal((await post(turn, agyBody({ ours: [] }))).status, 200);
  const { body } = origin.requests[0];
  assert.equal(body.tools, undefined);
  assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
  assert.ok(!JSON.stringify(body).includes('run_command'));
});

test("agy's side call on its title model is sent on the session's model, so nothing reaches a model the session does not run", async (t) => {
  const { origin, post, ends } = await started(t);
  const side = await post(`/v1beta/models/${AGY_SIDE_MODEL}:streamGenerateContent?alt=sse`, sideBody());
  assert.equal(side.status, 200, side.text);
  assert.equal(origin.requests[0].path, `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`);
  assert.equal(origin.requests[0].body.tools, undefined);
  assert.equal(ends.length, 1, 'the side call is paid, so it is booked');
});

test('what agy may not send is refused before the provider is asked: another model, a hosted tool, a provider-fetched part, a cache, a foreign key, another path', async (t) => {
  const { origin, post, turn, headers, booking } = await started(t);
  const refused = [
    [`/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse`, agyBody(), headers(), 403],
    [turn, agyBody({ extra: { tools: [{ googleSearch: {} }] } }), headers(), 403],
    [turn, agyBody({ extra: { tools: [{ functionDeclarations: [decl('mcp_agentrun_echo')], codeExecution: {} }] } }), headers(), 403],
    [turn, agyBody({ extra: { cachedContent: 'cachedContents/abc' } }), headers(), 403],
    [turn, agyBody({ extra: { contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://b/o', mimeType: 'text/plain' } }] }] } }), headers(), 403],
    [turn, agyBody({ extra: { contents: [{ role: 'model', parts: [{ executableCode: { code: 'print(1)' } }] }] } }), headers(), 403],
    [turn, agyBody(), headers(PROVIDER_KEY), 401],
    [`/v1beta/models/${MODEL}:streamGenerateContent?alt=json`, agyBody(), headers(), 403],
    [`/v1beta/models/${MODEL}:countTokens`, agyBody(), headers(), 403],
    [`/v1beta/files`, {}, headers(), 403],
  ];
  for (const [path, body, h, status] of refused) assert.equal((await post(path, body, h)).status, status, `${path} ${JSON.stringify(body).slice(0, 140)}`);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
});

test('the provider may take Google\'s own header instead of a bearer', async (t) => {
  const { origin, post, turn } = await started(t, { auth: 'x-goog-api-key' });
  assert.equal((await post(turn, agyBody())).status, 200);
  assert.equal(origin.requests[0].headers['x-goog-api-key'], PROVIDER_KEY);
  assert.equal(origin.requests[0].headers.authorization, undefined);
});

test('the policy: routes, the output clamp, the turn told from a side call, usage as the API writes it', () => {
  assert.deepEqual(geminiRoutes(MODEL).map((r) => `${r.method} ${r.path}${r.query ? `?${r.query.join('|')}` : ''}${r.upstreamPath ? ` -> ${r.upstreamPath}` : ''}`), [
    `POST /v1beta/models/${MODEL}:streamGenerateContent?alt=sse`,
    `POST /v1beta/models/${MODEL}:generateContent`,
    `POST /v1beta/models/${AGY_SIDE_MODEL}:streamGenerateContent?alt=sse -> /v1beta/models/${MODEL}:streamGenerateContent`,
    `POST /v1beta/models/${AGY_SIDE_MODEL}:generateContent -> /v1beta/models/${MODEL}:generateContent`,
  ]);
  assert.equal(geminiRoutes(AGY_SIDE_MODEL).length, 2);
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'], maxOutputTokens: 32000 });
  assert.equal(policy.keyOf({ 'x-goog-api-key': 'k' }), 'k');
  assert.deepEqual(policy.authHeaders('c'), { authorization: 'Bearer c' });
  const out = applyGemini(agyBody(), { model: MODEL, tools: ['echo'], maxOutputTokens: 32000 });
  assert.equal(out.generationConfig.maxOutputTokens, 32000);
  assert.deepEqual(out.generationConfig.thinkingConfig, agyBody().generationConfig.thinkingConfig);
  assert.equal(policy.answers(out), true, 'a turn offering our tools');
  assert.equal(policy.answers(applyGemini(agyBody({ ours: [] }), { model: MODEL, tools: [] })), true, 'a turn with function calling off');
  assert.equal(policy.answers(applyGemini(sideBody(), { model: MODEL, tools: ['echo'] })), false, 'a side call');
  assert.equal(limitGeminiOutput({ contents: [], generationConfig: { maxOutputTokens: 8000, thinkingConfig: { thinkingBudget: 9000 } } }, 4000).generationConfig.thinkingConfig.thinkingBudget, 2976);
  const stream = [
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'a' }] } }] })}`, '',
    `data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 10, candidatesTokenCount: 7, thoughtsTokenCount: 3 } })}`, '',
  ].join('\r\n');
  assert.deepEqual(geminiUsage(stream), { input: 40, output: 10, cacheRead: 10, reasoning: 3 });
  assert.equal(geminiUsage(stream.split('\r\n')[0]), undefined, 'a stream that never finished is unknown');
  assert.equal(policy.filtered(stream.replace('STOP', 'SAFETY'), []), true);
  assert.equal(policy.filtered(stream, []), false);
  assert.deepEqual(policy.cut(stream.replace('STOP', 'MAX_TOKENS')), { outputTokens: 10 });
  const noted = policy.addNote(out, 'wrap up');
  assert.deepEqual(noted.contents.at(-1).parts.at(-1), { text: '<system-reminder>wrap up</system-reminder>' });
  assert.throws(() => applyGemini({ contents: [], labels: {} }, { model: MODEL, tools: [] }), /client-side/);
  assert.throws(() => applyGemini({ contents: 'x' }, { model: MODEL, tools: [] }), /contents must be a list/);
});
