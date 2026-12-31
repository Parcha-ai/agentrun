// agy's model proxy, driven as agy 1.5.14 drives it (its routes, header and body shape as recorded behind a fake origin),
// on the kernel's booking: what reaches the provider, what is refused, which tools the model is offered, and how each paid
// request is booked. No binary, no model: the provider is a scripted Gemini origin on loopback.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { GEMINI_VISIBLE_MARGIN, geminiImageTokens, KEEPALIVE_MS, OPENAI_IMAGE_TOKENS_MAX, startModelProxy } from '@parcha/agentrun-kernel/host';
import { AGY_OUTPUT_SHARE, AGY_PIN, AGY_RETRIED_STATUSES, AGY_SIDE_MODEL, AGY_TRIES, agyToolName, applyGemini, geminiAnswer, GEMINI_THINKING_ALLOWED, geminiPolicy, geminiProxy, geminiRoutes, geminiUsage, interruptedReplies, limitGeminiOutput, STEP_FAILED, STEP_FAILED_CODE, STEP_TRIES_MOST, streamFailureOf, toldFull } from '@parcha/agentrun-harness-acp';
import { withoutComments } from '../dist/host/gemini-proxy.js';

// Every request here comes from this test's own process, never agy's: the peer check (PEER_CHECK_ENV), which enforces by
// default, is off in this file but for the test that enforces it.
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';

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
/** A call of agy's with no tools and no toolConfig: its title's shape, and its command rating's. */
const sideBody = () => ({ contents: [{ role: 'user', parts: [{ text: 'Title this.' }] }], systemInstruction: { parts: [{ text: 'Write a title.' }] }, generationConfig: { maxOutputTokens: 256 } });
/** agy 1.5.14's compaction as recorded past its context limit: on the session's model, its tools offered, the history
 *  then a request for a continuation summary, at 32,768 output tokens. */
const compactBody = () => agyBody({ extra: {
  contents: [{ role: 'user', parts: [{ text: 'SAY hi' }] }, { role: 'model', parts: [{ text: 'hi' }] }, { role: 'user', parts: [{ text: 'SAY more' }] }, { role: 'user', parts: [{ text: 'You have been working on the task described above but have not yet completed\nit. Write a continuation summary.' }] }],
  generationConfig: { maxOutputTokens: 32768, thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } },
} });

/** What reached a fake origin, for a failure's message: each request's method, path and model, and whether it carried the
 *  provider's credential (never the credential itself). */
const seenBy = (origin) => JSON.stringify(origin.requests.map((r) => [r.method, r.path, r.headers.authorization === `Bearer ${PROVIDER_KEY}`, r.headers['user-agent'] ?? '', (r.body?.contents ?? []).length]));

/** A scripted Gemini origin: records every request and answers a stream (alt=sse) or a whole body. */
/** LiteLLM 1.106.12's budget reservation (litellm/proxy/spend_tracking/budget_reservation.py and input_tokens.py), on a
 *  run key of `budget` USD at gemini-4-neon's gateway prices ($3.30 and $16.50 a million): before a request runs it holds
 *  the request's worst case, its input counted from `messages`, `prompt` or `input` alone (none: the model's whole context
 *  window, 1,048,576 tokens) and 16,384 output tokens. A hold past what is left is cut to what is left; a request that
 *  finds nothing left is refused 422 `budget_exceeded`. Held until its answer ends. Counted at one token a character,
 *  more than any tokenizer counts. */
const NEON_GATEWAY = { input: 3.3e-6, output: 1.65e-5, context: 1_048_576, outputFallback: 16_384 };
const reservationOf = (body) => {
  const text = ['messages', 'prompt', 'input'].map((key) => body[key]).find((value) => value !== undefined);
  const input = text === undefined ? NEON_GATEWAY.context : (typeof text === 'string' ? text : JSON.stringify(text)).length;
  return input * NEON_GATEWAY.input + NEON_GATEWAY.outputFallback * NEON_GATEWAY.output;
};

/** `fail`: the statuses the origin answers its next requests with, one each in order (null: answered as usual; 'reset':
 *  the connection dropped, no answer; 'stream-<status>' and 'stream-late-<status>': a 200 stream that ends in that error), with a Gemini error body whose words name the gateway's user, which must never
 *  reach the run's words. */
/** `answer`: a function of the request's body and its place (from 1) that gives the streamed answer's events, each a list
 *  of the candidate's parts, and how it ends (`finish`): the last event carries the finish and the usage. */
async function fakeGemini({ usage = { promptTokenCount: 1000, candidatesTokenCount: 80, thoughtsTokenCount: 20 }, finish = 'STOP', pad = 0, hold = false, budget, spentAs, fail = [], answer } = {}) {
  const requests = [];
  /** `budget`: the gateway's reservation on the run key (reservationOf): what it holds now, and the requests it refused. */
  const gate = { held: 0, refused: 0 };
  /** `hold`: a stream's chunks are sent and the stream is left open, until `release`. */
  const held = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* kept raw */ }
      // Only what this test's proxy sends, with the provider's credential: another process on the host may reach this
      // loopback port (a prober's GET /), and is neither counted nor answered as the provider.
      if (req.headers.authorization !== `Bearer ${PROVIDER_KEY}` && req.headers['x-goog-api-key'] !== PROVIDER_KEY) {
        res.writeHead(404).end();
        return;
      }
      requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body });
      const failing = fail.shift();
      if (failing === 'reset') {
        req.socket.destroy();
        return;
      }
      // 'stream-<status>': a 200 stream whose one event is the error; 'stream-late-<status>': the model's words first.
      const inStream = typeof failing === 'string' ? /^stream-(late-)?(\d{3})$/.exec(failing) : null;
      if (inStream) {
        const code = Number(inStream[2]);
        const said = `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] })}\r\n\r\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`${inStream[1] ? said : ''}data: ${JSON.stringify({ error: { code, message: `upstream failed for user=gateway-user-41 (${code})`, status: 'UNAVAILABLE' } })}\r\n\r\n`);
        return;
      }
      if (failing) {
        res.writeHead(failing, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: failing, message: `upstream failed for user=gateway-user-41 (${failing})`, status: 'UNAVAILABLE' } }));
        return;
      }
      if (budget !== undefined) {
        const left = budget - gate.held;
        if (left <= 1e-12) {
          gate.refused++;
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `Budget has been exceeded! Key=agentrun:test Current cost: ${gate.held}, Max budget: ${budget}`, type: 'budget_exceeded', param: null, code: '422', ...spentAs } }));
          return;
        }
        const reserved = Math.min(reservationOf(body), left);
        gate.held += reserved;
        res.on('close', () => (gate.held -= reserved));
      }

      const chunk = (o) => `data: ${JSON.stringify(o)}\r\n\r\n`;
      const text = { candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }] };
      // `pad`: the last chunk carries that many characters of the answer, so its line is longer than the proxy keeps.
      // `usage`: one for every answer, or a function of the request's body and its place (from 1).
      const last = { candidates: [{ content: { role: 'model', parts: [{ text: 'z'.repeat(pad) }] }, finishReason: finish }], usageMetadata: typeof usage === 'function' ? usage(body, requests.length) : usage };
      if (answer && req.url.includes(':streamGenerateContent')) {
        const { events, finish: ends = 'STOP' } = answer(body, requests.length);
        const said = events.map((parts, k) => ({ candidates: [{ content: { role: 'model', parts }, ...(k === events.length - 1 ? { finishReason: ends } : {}), index: 0 }], ...(k === events.length - 1 ? { usageMetadata: last.usageMetadata } : {}) }));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(said.map(chunk).join(''));
        return;
      }
      if (req.url.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (hold) {
          res.write(chunk(text) + chunk(last));
          held.push(res);
        } else res.end(chunk(text) + chunk(last));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(pad ? last : { ...last, candidates: [{ ...last.candidates[0], content: text.candidates[0].content }] }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, gate, release: () => held.splice(0).forEach((res) => res.end()), close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

async function started(t, { origin: originOptions, server, tools = ['echo'], auth, gateway, asks, before, log, contextWindow, fetch: sends } = {}) {
  const origin = await fakeGemini(originOptions);
  t.after(() => origin.close());
  const store = memorySessionStore();
  const writer = await store.open('s1');
  const ends = [];
  // `before`: the host's admission of each request (a run cap's beforeRequestOf), else none.
  const booking = await modelPortFor(writer, { key: 's1', onEvent: (event) => { if (event.type === 'request_end') ends.push(event.usage); }, ...(before ? { beforeRequest: before } : {}) });
  const halted = [];
  const factory = geminiProxy({ model: MODEL, provider: { origin: origin.url, credential: () => PROVIDER_KEY, ...(auth ? { auth } : {}), ...(gateway ? { gateway } : {}) }, price, ...(log ? { log } : {}), ...(sends ? { fetch: sends } : {}) });
  // `asks`: each request the proxy asks the session's booking to admit (its input bound, its output), as it asked.
  const models = asks ? new Proxy(booking.models, { get: (target, name) => (name === 'beforeRequest' ? (request) => { asks.push(request); return target.beforeRequest(request); } : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) }) : booking.models;
  const proxy = await factory({ models, tools, ...(contextWindow ? { contextWindow } : {}), ...(server ? { server } : {}), halt: (reason) => halted.push(reason) });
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

test("agy's title call, on its side model, is refused at the proxy: nothing is sent and nothing is booked, so a run pays for no title", async (t) => {
  // agy 1.5.14 asks its title on gemini-3.1-flash-lite-preview whatever model the session runs, beside the first turn.
  // Measured on the binary against a recording origin: refused (403), it ends its turn as before, answer intact, and asks
  // the title at most twice more in the session. Its compaction goes on the session's own model, with tools, as a turn.
  const { origin, post, ends } = await started(t);
  for (const path of [`/v1beta/models/${AGY_SIDE_MODEL}:streamGenerateContent?alt=sse`, `/v1beta/models/${AGY_SIDE_MODEL}:generateContent`]) {
    const side = await post(path, sideBody());
    assert.equal(side.status, 403, side.text);
    assert.match(side.text, /not in the table/);
  }
  assert.equal(origin.requests.length, 0, 'nothing reaches the provider');
  assert.equal(ends.length, 0, 'nothing is booked');
});

test("agy's calls reach the provider at a thinking level its gateway meters: a budget or MINIMAL goes as LOW, and each is booked at its usage", async (t) => {
  // As agy 1.5.14 sends them (recorded): a dynamic budget (its title asks one), its reason call at MINIMAL. A gateway
  // answers both on Gemini 4 by a translation that reports every token count as 0, so neither may leave with that setting.
  const { origin, post, turn, ends } = await started(t);
  const budget = { ...sideBody(), generationConfig: { maxOutputTokens: 32000, thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } } };
  const reason = { contents: [{ role: 'user', parts: [{ text: 'Rate this command.' }] }], generationConfig: { maxOutputTokens: 24882, thinkingConfig: { includeThoughts: true, thinkingLevel: 'MINIMAL' } } };
  for (const [path, body] of [[turn, budget], [turn, reason]]) {
    const answer = await post(path, body);
    assert.equal(answer.status, 200, answer.text);
  }
  assert.deepEqual(origin.requests.map((r) => r.body.generationConfig.thinkingConfig), [{ includeThoughts: true, thinkingLevel: 'LOW' }, { includeThoughts: true, thinkingLevel: 'LOW' }], seenBy(origin));
  assert.deepEqual(ends.map((e) => [e.input, e.output, e.usd === null]), [[1000, 100, false], [1000, 100, false]]);
  for (const level of ['LOW', 'MEDIUM', 'HIGH']) {
    const out = applyGemini(agyBody({ extra: { generationConfig: { maxOutputTokens: 100, thinkingConfig: { thinkingLevel: level } } } }), { model: MODEL, tools: ['echo'] });
    assert.deepEqual(out.generationConfig.thinkingConfig, { thinkingLevel: level }, `${level} is sent as asked`);
  }
  const both = applyGemini(agyBody({ extra: { generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', thinkingBudget: 4096 } } } }), { model: MODEL, tools: ['echo'] });
  assert.deepEqual(both.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' }, 'a level beside a budget keeps the level');
  const toolTurn = applyGemini(agyBody({ extra: { generationConfig: { thinkingConfig: { thinkingLevel: 'minimal' } } } }), { model: MODEL, tools: ['echo'] });
  assert.deepEqual([toolTurn.generationConfig.thinkingConfig, toolTurn.tools.length], [{ thinkingLevel: 'LOW' }, 1], 'a turn offering tools goes at LOW too');
  const sent = origin.requests.length;
  const odd = await post(turn, agyBody({ extra: { generationConfig: { thinkingConfig: { thinkingLevel: 'ULTRA' } } } }));
  assert.equal(odd.status, 400, odd.text);
  assert.equal(origin.requests.length, sent, 'a level the session does not know is refused before the provider is asked');
});

test("an answer whose usage counts no prompt (a gateway's translation, every count 0) is booked at an unknown cost, never $0", async (t) => {
  const { post, turn, ends } = await started(t, { origin: { usage: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 } } });
  const answer = await post(turn, agyBody());
  assert.equal(answer.status, 200, answer.text);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].usd, null);
  const zeros = `data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 } })}\n`;
  assert.equal(geminiUsage(zeros), undefined);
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
  assert.equal(origin.requests.length, 0, seenBy(origin));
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
  assert.equal(policy.answers(applyGemini(compactBody(), { model: MODEL, tools: ['echo'] })), true, 'agy\'s compaction is a turn of the session\'s model');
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
  // Each line as the proxy reads it while the answer streams: whole, without its newline.
  const stop = stream.split('\r\n')[2];
  assert.equal(policy.filtered(stop.replace('STOP', 'SAFETY'), []), true, 'a stop read from its line as it ends');
  assert.equal(policy.filtered(stop, []), false);
  assert.deepEqual(policy.cut(stop.replace('STOP', 'MAX_TOKENS'), []), { outputTokens: 10 });
  assert.equal(policy.filtered(`data: ${JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } })}`, []), true, 'a blocked prompt, from its line');
  const noted = policy.addNote(out, 'wrap up');
  assert.deepEqual(noted.contents.at(-1).parts.at(-1), { text: '<system-reminder>wrap up</system-reminder>' });
  assert.throws(() => applyGemini({ contents: [], labels: {} }, { model: MODEL, tools: [] }), /client-side/);
  assert.throws(() => applyGemini({ contents: 'x' }, { model: MODEL, tools: [] }), /contents must be a list/);
});

/** A PNG's header saying `width` x `height`: what the provider reads its size from, at a few dozen bytes. */
const png = (width, height) => {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b.toString('base64');
};
const withParts = (parts) => agyBody({ extra: { contents: [{ role: 'user', parts }] } });
const reply = (parts) => ({ functionResponse: { name: 'mcp_agentrun_echo', response: { ok: true }, parts } });

test('an image is held at what Gemini bills it as, not its bytes, wherever the API reads one as an image', () => {
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'] });
  const options = { model: MODEL, tools: ['echo'] };
  const bound = (body) => {
    const applied = applyGemini(body, options);
    const overhead = policy.serverInputOverhead(applied);
    assert.equal(typeof overhead, 'number');
    return Buffer.byteLength(JSON.stringify(applied), 'utf8') + overhead;
  };
  // A 4000 x 4000 picture in a few dozen bytes: billed as 36 tiles of 258.
  const big = { inlineData: { mimeType: 'image/png', data: png(4000, 4000) } };
  const billed = geminiImageTokens(4000, 4000);
  assert.ok(billed >= 9288);
  assert.ok(bound(withParts([{ text: 'see' }, big])) >= billed, 'in a content');
  assert.ok(bound(withParts([reply([big])])) >= billed, "in a function's response");
  assert.ok(bound({ ...sideBody(), systemInstruction: { parts: [big] } }) >= billed, 'in the system instruction, on a side call');
  // A picture whose size its data does not say: held at the largest per-image figure documented.
  assert.ok(bound(withParts([{ inlineData: { mimeType: 'image/heic', data: Buffer.from('not a known header').toString('base64') } }])) >= OPENAI_IMAGE_TOKENS_MAX);
  // An image-shaped object in a call's arguments is text to the provider: counted at its bytes, as before.
  const asText = withParts([{ functionCall: { name: 'mcp_agentrun_echo', args: { inlineData: big.inlineData } } }]);
  assert.equal(policy.serverInputOverhead(applyGemini(asText, options)), policy.serverInputOverhead(applyGemini(agyBody(), options)));
});

test('media whose billed size has no bound, and a provider-fetched part inside a function response, are refused before the provider is asked', async (t) => {
  const { origin, post, turn, booking } = await started(t);
  const refused = [
    withParts([{ inlineData: { mimeType: 'audio/mpeg', data: 'AAAA' } }]),
    withParts([{ inlineData: { mimeType: 'application/pdf', data: 'AAAA' } }]),
    withParts([{ inlineData: { mimeType: 'video/mp4', data: 'AAAA' } }]),
    withParts([{ inlineData: { mimeType: 'image/png', data: png(10, 10) }, mediaResolution: { level: 'MEDIA_RESOLUTION_ULTRA_HIGH' } }]),
    withParts([{ text: 'x', videoMetadata: { startOffset: '0s' } }]),
    withParts([reply([{ fileData: { fileUri: 'gs://b/o', mimeType: 'image/png' } }])]),
    withParts([reply([{ inlineData: { mimeType: 'application/pdf', data: 'AAAA' } }])]),
    withParts([reply('not a list')]),
  ];
  for (const body of refused) {
    const answer = await post(turn, body);
    assert.ok(answer.status === 403 || answer.status === 400, `${answer.status} ${JSON.stringify(body.contents).slice(0, 160)}`);
  }
  assert.equal(origin.requests.length, 0, seenBy(origin));
  assert.equal(booking.turns(), 0);
  // An image, in a content or a function's response, goes on.
  const image = { inlineData: { mimeType: 'image/png', data: png(10, 10) } };
  assert.equal((await post(turn, withParts([image, reply([image])]))).status, 200);
  assert.equal(origin.requests.length, 1);
});

test("a provider's content-filter stop halts the turn as its chunk arrives, while the answer still streams", async (t) => {
  const { origin, url, headers, turn, halted } = await started(t, { origin: { finish: 'SAFETY', hold: true } });
  const answer = fetch(`${url}${turn}`, { method: 'POST', headers: headers(), body: JSON.stringify(agyBody()) }).then((r) => r.text());
  for (let i = 0; i < 200 && halted.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(halted.length, 1, 'halted before the provider ended the answer');
  assert.match(String(halted[0]?.message ?? halted[0]), /content_filter/);
  origin.release();
  await answer;
  assert.equal(halted.length, 1, 'once');
});

test("a long answer keeps its cost: a stream whose last chunk is longer than the window the proxy keeps is booked at the usage it reports", async (t) => {
  const { post, turn, ends } = await started(t, { origin: { pad: 200_000 } });
  assert.equal((await post(turn, agyBody())).status, 200);
  assert.equal((await post(`/v1beta/models/${MODEL}:generateContent`, agyBody())).status, 200);
  assert.equal(ends.length, 2);
  assert.deepEqual([ends[0].input, ends[0].output], [1000, 100], 'the stream: booked at what its last chunk reported');
  // A whole body longer than the window is not read from its kept end: cut there, its end could be a call's arguments.
  assert.deepEqual([ends[1].input, ends[1].output], [0, 0], 'the whole body: an unknown cost, never a guessed one');
});

test("the usage, stop and cut of an answer are read by their place in it, from the end the proxy keeps of a long one, never from the model's words or a call's arguments", () => {
  const W = 64 * 1024;
  const keep = (s) => (s.length <= W ? s : `${s.slice(0, W)}\n${s.slice(-W)}`);
  const sse = (o) => `data: ${JSON.stringify(o)}\r\n\r\n`;
  const big = 'y'.repeat(150_000);
  // What a model may put in a call's arguments: the provider's field names, at its depths.
  const fake = { promptFeedback: { blockReason: 'SAFETY' }, finishReason: 'SAFETY', usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 }, candidates: [{ finishReason: 'SAFETY' }] };
  const call = (args) => ({ functionCall: { name: 'mcp_agentrun_echo', args } });
  // Gemini reports usage as a stream goes: an early chunk's is not the answer's.
  const early = sse({ candidates: [{ content: { parts: [{ text: 'a' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 1 } });
  const last = (finish, args = { text: big }) => sse({ candidates: [{ content: { parts: [call(args)] }, finishReason: finish }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 9000 } });
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'] });
  assert.deepEqual(geminiUsage(keep(early + last('STOP'))), { input: 50, output: 9000, cacheRead: 0 });
  assert.equal(policy.filtered(keep(early + last('SAFETY')), []), true);
  assert.equal(policy.filtered(keep(early + last('STOP')), []), false);
  assert.deepEqual(policy.cut(keep(early + last('MAX_TOKENS')), []), { outputTokens: 9000 });
  // A call whose arguments carry the provider's field names: in a whole chunk, and at the end of a long last one.
  const mid = sse({ candidates: [{ content: { parts: [call(fake)] } }] });
  assert.equal(policy.filtered(mid, []), false, 'a chunk of a call, read as the proxy reads each line as it ends');
  assert.equal(policy.filtered(early + mid + last('STOP', { a: 1 }), []), false);
  assert.deepEqual(geminiUsage(early + mid + last('STOP', { a: 1 })), { input: 50, output: 9000, cacheRead: 0 });
  assert.deepEqual(geminiUsage(keep(early + last('STOP', { text: big, ...fake }))), { input: 50, output: 9000, cacheRead: 0 });
  assert.equal(policy.filtered(keep(early + last('STOP', { text: big, ...fake })), []), false);
  // The provider's own fields absent from a long last chunk, its arguments holding them: none is taken from the arguments.
  // No finish of its own: neither stopped, nor booked.
  const noFinish = sse({ candidates: [{ content: { parts: [call({ text: big, ...fake })] } }] });
  assert.equal(policy.filtered(keep(early + noFinish), []), false);
  assert.equal(geminiUsage(keep(early + noFinish)), undefined);
  // A finish but no usage of its own: booked at the last usage the provider reported, never the arguments'.
  const noUsage = sse({ candidates: [{ content: { parts: [call({ text: big, ...fake })] }, finishReason: 'STOP' }] });
  assert.deepEqual(geminiUsage(keep(early + noUsage)), { input: 50, output: 1, cacheRead: 0 });
  assert.equal(policy.filtered(keep(early + noUsage), []), false);
  // A string after the finish holding escaped quotes and braces (a citation's title) moves no field from its place.
  const cited = sse({ candidates: [{ content: { parts: [{ text: big }] }, finishReason: 'STOP', citationMetadata: { citations: [{ title: '"}}}"' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 9000 } });
  assert.deepEqual(geminiUsage(keep(early + cited)), { input: 50, output: 9000, cacheRead: 0 });
  // A last chunk cut short (no newline after it) right after its arguments, which hold a finish and a usage: unknown.
  const cutShort = `data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"mcp_agentrun_echo","args":{"text":"${big}","usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1},"z":[{"finishReason":"STOP"}]}`;
  assert.equal(geminiUsage(keep(early + cutShort)), undefined);
  assert.equal(policy.filtered(keep(early + cutShort), []), false);
  // A whole body longer than the window: read whole or not at all.
  const whole = JSON.stringify({ candidates: [{ content: { parts: [{ text: big }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 40000 } });
  assert.deepEqual(geminiUsage(whole), { input: 70, output: 40000, cacheRead: 0 });
  assert.equal(geminiUsage(keep(whole)), undefined);
  // An answer cut short whose words spell a finish and a usage is still unknown: in its JSON they are escaped.
  const words = sse({ candidates: [{ content: { parts: [{ text: `${big} "finishReason": "STOP", "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1}, "promptFeedback": {"blockReason": "SAFETY"}` }] } }] });
  assert.equal(geminiUsage(keep(early + words)), undefined);
  assert.equal(policy.filtered(keep(early + words), []), false);
});

/** Until `ready()` holds, for at most 5 s. */
const until = async (ready) => {
  for (let i = 0; i < 500 && !ready(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ready(), 'timed out');
};

test("a gateway reads the request's prompt from `input`: the text it sends, never an image's bytes or a thought's signature, and Gemini's own fields leave as they were", async (t) => {
  const { origin, post, turn } = await started(t);
  const image = 'A'.repeat(4000);
  const body = agyBody();
  body.contents.push({ role: 'model', parts: [{ functionCall: { name: 'mcp_agentrun_echo', args: { say: 'ECHO-ARG' } }, thoughtSignature: 'SIG'.repeat(500) }] });
  body.contents.push({ role: 'user', parts: [{ functionResponse: { name: 'mcp_agentrun_echo', response: { said: 'ECHO-SAID' } } }, { inlineData: { mimeType: 'image/png', data: image } }] });
  assert.equal((await post(turn, body)).status, 200, seenBy(origin));
  const [sent] = origin.requests;
  assert.equal(typeof sent.body.input, 'string', 'the gateway gets the prompt it can count');
  for (const said of ['SAY hi', 'You are agy.', 'mcp_agentrun_echo', 'ECHO-ARG', 'ECHO-SAID']) assert.ok(sent.body.input.includes(said), said);
  assert.ok(!sent.body.input.includes('AAAA'), "an image's bytes are not text the gateway should count");
  assert.ok(!sent.body.input.includes('SIGSIG'), "a thought's signature is not text the gateway should count");
  assert.ok(!sent.body.input.includes('run_command'), "agy's own tools were never offered, so they are not counted");
  assert.ok(sent.body.input.includes(JSON.stringify(sent.body.tools)), 'the tools offered are part of the prompt the gateway counts');
  assert.ok(sent.body.contents.at(-1).parts.some((p) => p.inlineData?.data === image), 'Gemini still gets the image');
});

test("the gateway's `input` holds nothing for the run: the request's input bound and hold are the same as a provider's that never gets it", async (t) => {
  const viaGateway = [];
  const viaGoogle = [];
  const gateway = await started(t, { asks: viaGateway });
  const google = await started(t, { asks: viaGoogle, auth: 'x-goog-api-key' });
  assert.equal((await gateway.post(gateway.turn, agyBody())).status, 200);
  assert.equal((await google.post(google.turn, agyBody())).status, 200);
  assert.equal(typeof gateway.origin.requests[0].body.input, 'string');
  assert.equal(google.origin.requests[0].body.input, undefined, "Google's own API is never sent a field it does not take");
  const { input: _input, ...sentToGateway } = gateway.origin.requests[0].body;
  assert.deepEqual(sentToGateway, google.origin.requests[0].body, "what Gemini reads is the same either way");
  assert.ok(viaGateway[0].inputTokensMax > 0);
  assert.deepEqual([viaGateway[0].inputTokensMax, viaGateway[0].outputTokensAsked], [viaGoogle[0].inputTokensMax, viaGoogle[0].outputTokensAsked]);
});

test("a gateway's budget reservation (LiteLLM's) holds a native request at its prompt: agy's turn and a side call beside it both fit a $1 run key", async (t) => {
  const { origin, post, turn } = await started(t, { origin: { budget: 1, hold: true } });
  const first = post(turn, agyBody());
  await until(() => origin.requests.length === 1);
  const side = post(turn, sideBody());
  await until(() => origin.requests.length === 2);
  assert.equal(origin.gate.refused, 0, `the gateway holds ${origin.gate.held.toFixed(4)} of $1 for the turn alone`);
  assert.ok(origin.gate.held < 1, 'both are held at their prompts, with room left');
  origin.release();
  assert.deepEqual([(await first).status, (await side).status], [200, 200]);
});

for (const [shape, spentAs] of [["budget_exceeded", undefined], ["invalid_request_error", { type: "invalid_request_error", litellm_error_type: "budget_exceeded" }]]) test(`the gateway refusing the run key's spent budget (error type ${shape}) ends the run in those words: agy never writes the error as its answer`, async (t) => {
  const { origin, post, turn, halted } = await started(t, { origin: { budget: 0, spentAs } });
  const answer = await post(turn, agyBody());
  assert.equal(origin.gate.refused, 1);
  assert.notEqual(answer.status, 422, 'agy is not handed the gateway\'s error to retry or write up');
  assert.match(answer.text, /model_budget_spent/);
  assert.equal(halted.length, 1, 'the turn ends');
  assert.match(String(halted[0]?.message ?? halted[0]), /budget/i);
});

test("a side call the gateway refuses for the spent budget ends nothing: agy gets the gateway's answer as it came, and the turn goes on", async (t) => {
  // A follow-up turn's reservation can take most of the key, so a call of agy's with no tools beside it is refused.
  // Only the turn's own request ends the run when the budget is spent.
  const { origin, post, turn, halted } = await started(t, { origin: { budget: 0 } });
  const side = await post(turn, sideBody());
  assert.equal(origin.gate.refused, 1);
  assert.equal(side.status, 422, "the side call gets the gateway's own answer");
  assert.match(side.text, /budget_exceeded/);
  assert.equal(halted.length, 0, 'the turn is not ended for its side call');
});

// agy 1.5.14 on an error answer to its turn's request (measured on the binary against a recording origin, every status
// tried): it asks 408, 429, 502, 503 and 504 again, 9 requests in all over about 2.5 minutes, and any other status not at
// all; then it ends the turn (end_turn) with the error written up as its answer ("⚠ agent executor error: ... Error 500,
// ..."), which the run would book as completed. The harness ends the run where agy gives up, in its own words; each
// answer still goes to agy, and is booked, as it came.
test("a turn's request failed with a status agy does not retry ends the run in the proxy's words, the provider's never in them", async (t) => {
  for (const status of [400, 401, 403, 404, 409, 422, 500, 501, 524, 529]) {
    const { origin, post, turn, halted, ends } = await started(t, { origin: { fail: [status] } });
    const answer = await post(turn, agyBody());
    assert.equal(origin.requests.length, 1, `${status}: sent once`);
    assert.equal(answer.status, status, `${status}: agy gets the answer as it came`);
    assert.equal(halted.length, 1, `${status}: the run ends`);
    assert.match(String(halted[0]?.message), new RegExp(`^model_request_failed: .*\\(${status}\\)`));
    assert.doesNotMatch(String(halted[0]?.message), /gateway-user-41/, `${status}: the provider's words stay out of the run's`);
    // A gateway's timeout (524) says only that it gave up: the provider was at work and bills it, so its cost is unknown.
    assert.deepEqual(ends.map((e) => e.usd), [status === 524 ? null : 0], `${status}: booked as it came`);
  }
});

test(`a status agy retries goes to agy as it came until the ${AGY_TRIES}th failure in a row, which ends the run; an answer between starts the count again`, async (t) => {
  assert.deepEqual([...AGY_RETRIED_STATUSES].sort(), [408, 429, 502, 503, 504]);
  for (const status of AGY_RETRIED_STATUSES) {
    const { post, turn, halted, ends } = await started(t, { origin: { fail: Array(AGY_TRIES).fill(status) } });
    for (let i = 1; i < AGY_TRIES; i++) {
      const answer = await post(turn, agyBody());
      assert.equal(answer.status, status, `${status} #${i}: as it came`);
      assert.equal(halted.length, 0, `${status} #${i}: agy retries it`);
    }
    const last = await post(turn, agyBody());
    assert.equal(last.status, status, `${status}: the ${AGY_TRIES}th goes as it came too`);
    assert.equal(halted.length, 1, `${status}: the ${AGY_TRIES}th ends the run`);
    assert.match(String(halted[0]?.message), new RegExp(`${AGY_TRIES} times in a row \\(${status}\\)`));
    assert.equal(ends.length, AGY_TRIES, `${status}: each try is booked`);
    assert.equal(ends.at(-1).usd, status === 504 ? null : 0, `${status}: the last try is booked as it came`);
  }
  const fails = Array(AGY_TRIES - 1).fill(503);
  const { post, turn, halted } = await started(t, { origin: { fail: [...fails, null, ...fails] } });
  for (let i = 0; i < 2 * AGY_TRIES - 1; i++) await post(turn, agyBody());
  assert.equal(halted.length, 0, 'an answer between two runs of failures resets the count');
});

test("a side call's answer does not start the turn's count again: only the turn's next answer does", async (t) => {
  const { post, turn, halted } = await started(t, { origin: { fail: [...Array(AGY_TRIES - 1).fill(503), null, 503] } });
  for (let i = 1; i < AGY_TRIES; i++) await post(turn, agyBody());
  assert.equal((await post(turn, sideBody())).status, 200);
  assert.equal(halted.length, 0);
  assert.equal((await post(turn, agyBody())).status, 503);
  assert.equal(halted.length, 1, `the turn's ${AGY_TRIES}th failure in a row, a side call's answer between`);
});

/** Each of `n` tries of the turn's step gets `status`; its next is refused unsent, and the run ends saying so. */
async function endsAfter(t, n, fail, status) {
  const { origin, post, turn, halted } = await started(t, { origin: { fail: Array(n).fill(fail) } });
  for (let i = 1; i <= n; i++) {
    assert.equal((await post(turn, agyBody())).status, status);
    assert.equal(halted.length, 0, `#${i}: agy asks again`);
  }
  assert.equal((await post(turn, agyBody())).status, 402);
  assert.equal(origin.requests.length, n, 'the next one is never sent');
  assert.equal(String(halted[0]?.message), `${STEP_FAILED_CODE}: ${STEP_FAILED}`);
}

test(`a connection dropped once the request was sent may be paid: ${STEP_TRIES_MOST} in a row, and the run ends`, (t) => endsAfter(t, STEP_TRIES_MOST, 'reset', 502));

test("a side call's or a summary's broken answers are none of the turn's tries", async (t) => {
  const n = 6;
  const { origin, post, turn, halted } = await started(t, { origin: { fail: [...Array(STEP_TRIES_MOST - 1).fill('stream-late-500'), ...Array(n).fill('stream-late-500'), 'stream-late-500'] } });
  const summary = agyBody({ extra: { contents: [{ role: 'user', parts: [{ text: 'Write a continuation summary' }] }] } });
  for (let i = 1; i < STEP_TRIES_MOST; i++) await post(turn, agyBody());
  for (let i = 0; i < n; i++) assert.equal((await post(turn, i ? sideBody() : summary)).status, 200);
  assert.equal((await post(turn, agyBody())).status, 200, 'the last try of its own');
  assert.equal((await post(turn, agyBody())).status, 402);
  assert.equal(origin.requests.length, STEP_TRIES_MOST + n);
  assert.equal(halted.length, 1);
});

test("an error on a side call (no tools) ends nothing: agy gets it as it came", async (t) => {
  const { post, turn, halted } = await started(t, { origin: { fail: [500, ...Array(AGY_TRIES).fill(503)] } });
  assert.equal((await post(turn, sideBody())).status, 500);
  for (let i = 0; i < AGY_TRIES; i++) assert.equal((await post(turn, sideBody())).status, 503);
  assert.equal(halted.length, 0);
});

// agy 1.5.14 on a turn's stream that began 200 and ends in an error event (measured on the binary, offline, against a
// recording origin): with no words of the model's before it, as the status the error names (400 and 500 not asked again,
// 429 and 503 asked 9 times); after the model's words, asked again whatever its code (500 and 503 alike, 9 times), its
// answer then each try's words and the error. Either way it ends the turn (end_turn), and the run would complete on it.
test("an error inside a turn's 200 stream, before the model's words, counts as the status it names", async (t) => {
  for (const status of [400, 500]) {
    const { post, turn, halted } = await started(t, { origin: { fail: [`stream-${status}`] } });
    assert.equal((await post(turn, agyBody())).status, 200, 'agy gets the stream as it came');
    assert.equal(halted.length, 1, `${status} in the stream: agy does not ask again`);
    assert.match(String(halted[0]?.message), new RegExp(`^model_request_failed: .*\\(${status} inside its answer\\)`));
    assert.doesNotMatch(String(halted[0]?.message), /gateway-user-41/);
  }
  for (const status of [429, 503]) {
    const { post, turn, halted } = await started(t, { origin: { fail: Array(AGY_TRIES).fill(`stream-${status}`) } });
    for (let i = 1; i < AGY_TRIES; i++) {
      assert.equal((await post(turn, agyBody())).status, 200);
      assert.equal(halted.length, 0, `${status} in the stream #${i}: agy asks again`);
    }
    await post(turn, agyBody());
    assert.equal(halted.length, 1, `${status} in the stream: the ${AGY_TRIES}th ends the run`);
    assert.match(String(halted[0]?.message), new RegExp(`${AGY_TRIES} times in a row \\(${status} inside its answer\\)`));
  }
});

test("a stream's end read for its error: the error's code, else 500; whether the model's words came before it", () => {
  const ev = (o) => `data: ${JSON.stringify(o)}`;
  const words = ev({ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] });
  const err = (error) => ev({ error });
  assert.deepEqual(streamFailureOf(`${err({ code: 503, message: 'm', status: 'UNAVAILABLE' })}\n\n`), { status: 503, afterWords: false });
  assert.deepEqual(streamFailureOf(`${words}\r\n\r\n${err({ code: 400 })}\r\n\r\n`), { status: 400, afterWords: true }, 'CRLF, words first');
  assert.deepEqual(streamFailureOf(`${err({ code: 429 })}\n\ndata: [DONE]\n\n`), { status: 429, afterWords: false }, '[DONE] read past');
  assert.deepEqual(streamFailureOf(`${err({ message: 'no code' })}\n\n`), { status: 500, afterWords: false }, 'no code: a 500');
  assert.deepEqual(streamFailureOf(`${err({ code: 'UNAVAILABLE' })}\n\n`), { status: 500, afterWords: false }, 'a code that is no status: a 500');
  assert.deepEqual(streamFailureOf(`${err({ code: 500 })}\n\n`, true), { status: 500, afterWords: true }, 'a stream longer than what was kept had words before');
  assert.equal(streamFailureOf(`${words}\n\n`), undefined, 'an answer');
  assert.equal(streamFailureOf(`${err({ code: 500 })}\n\n${words}\n\n`), undefined, 'only the last event says how it ended');
  assert.equal(streamFailureOf(JSON.stringify({ error: { code: 500 } })), undefined, 'a whole JSON body is no stream');
  assert.equal(streamFailureOf(''), undefined);
});

test(`an error after the model's words in a turn's stream may be paid, whatever its code: ${STEP_TRIES_MOST} in a row, and the run ends`, (t) => endsAfter(t, STEP_TRIES_MOST, 'stream-late-500', 200));

test("a turn's stream that ends clean starts the count again; a side call's stream error ends nothing", async (t) => {
  const fails = Array(AGY_TRIES - 1).fill('stream-503');
  const { post, turn, halted } = await started(t, { origin: { fail: [...fails, null, ...fails, 'stream-500', 'stream-late-500'] } });
  for (let i = 0; i < 2 * AGY_TRIES - 1; i++) await post(turn, agyBody());
  assert.equal(halted.length, 0, 'an answer between two runs of failures resets the count');
  assert.equal((await post(turn, sideBody())).status, 200);
  assert.equal((await post(turn, sideBody())).status, 200);
  assert.equal(halted.length, 0, "a side call's stream error is not the turn's");
});

// agy 1.5.14 writes a 400 or a 403 on its turn's request up as its answer, asks nothing again and ends the turn
// (measured, as for the gateway's): a turn's request the runner refuses before it is sent would complete the run on it.
test("a turn's request the proxy refuses before it is sent ends the run in the runner's words, with or without a gateway", async (t) => {
  const refusedTurns = [
    [agyBody({ extra: { tools: [{ googleSearch: {} }] } }), 403, /googleSearch/],
    [agyBody({ extra: { cachedContent: 'cachedContents/abc' } }), 403, /outside the API's own/],
    [agyBody({ extra: { contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://b/o', mimeType: 'text/plain' } }] }] } }), 403, /./],
    [agyBody({ extra: { generationConfig: { thinkingConfig: { thinkingLevel: 'ULTRA' } } } }), 400, /thinkingLevel/],
  ];
  for (const auth of [undefined, 'x-goog-api-key']) {
    for (const [body, status, why] of refusedTurns) {
      const { origin, post, turn, halted, ends } = await started(t, { auth });
      const answer = await post(turn, body);
      assert.equal(answer.status, status, answer.text);
      assert.equal(origin.requests.length, 0, 'never sent');
      assert.equal(ends.length, 0, 'never booked');
      assert.equal(halted.length, 1, `${auth ?? 'gateway'} ${status}: the run ends`);
      assert.match(String(halted[0]?.message), new RegExp(`^model_request_refused: .*\\(${status}\\)`));
      assert.match(String(halted[0]?.message), why);
    }
  }
});

test("a refusal that is no turn's ends nothing: a side call's body, agy's title on its side model, a key that is not the session's", async (t) => {
  const { origin, post, turn, halted, headers } = await started(t);
  assert.equal((await post(turn, { ...sideBody(), cachedContent: 'cachedContents/abc' })).status, 403);
  assert.equal((await post(`/v1beta/models/${AGY_SIDE_MODEL}:streamGenerateContent?alt=sse`, sideBody())).status, 403);
  assert.equal((await post(turn, agyBody(), headers(PROVIDER_KEY))).status, 401);
  assert.equal(origin.requests.length, 0);
  assert.equal(halted.length, 0);
});

test("under the enforced peer check, a turn's body refused from a process that is not agy ends nothing: it read the key, it is not the session", { skip: process.platform === 'linux' ? false : 'reads Linux /proc' }, async (t) => {
  // This test's own process asks: the host, which the check never admits for the session's key.
  const before = process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK;
  process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'enforce';
  t.after(() => (before === undefined ? delete process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK : (process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = before)));
  const { origin, post, turn, halted } = await started(t);
  const answer = await post(turn, agyBody({ extra: { tools: [{ googleSearch: {} }] } }));
  assert.equal(answer.status, 403);
  assert.doesNotMatch(answer.text, /googleSearch/, "told only that it is not the session's");
  assert.equal(origin.requests.length, 0);
  assert.equal(halted.length, 0, 'the run goes on');
});

test("only a gateway's spent-budget refusal ends the run: another error answer goes to agy as it came, and Google's own API has no gateway rules", () => {
  const gateway = geminiPolicy({ model: MODEL, tools: ['echo'] });
  const spent = JSON.stringify({ error: { message: 'Budget has been exceeded!', type: 'budget_exceeded', code: '422' } });
  assert.equal(gateway.finalError(422, spent)?.code, 'model_budget_spent');
  assert.equal(gateway.finalError(422, spent, { answering: true })?.code, 'model_budget_spent');
  assert.equal(gateway.finalError(422, spent, { answering: false }), undefined, 'a side call is not the turn');
  assert.equal(gateway.finalError(429, JSON.stringify({ error: { type: 'rate_limit_error' } })), undefined, 'a rate limit is retried');
  assert.equal(gateway.finalError(400, JSON.stringify({ error: { type: 'invalid_request_error' } })), undefined);
  assert.equal(gateway.finalError(500, spent), undefined, 'a 5xx is the provider failing, not the budget');
  assert.equal(gateway.finalError(422, 'not json'), undefined);
  const google = geminiPolicy({ model: MODEL, tools: ['echo'], auth: 'x-goog-api-key' });
  assert.equal(google.finalError, undefined);
  assert.equal(google.gatewayFields, undefined);
});

// agy sends up to two of a turn's requests at once, and a gateway holds each one's output priced in full before it sends
// it: each asks the run's cap for its share of what is left (AGY_OUTPUT_SHARE), at most 65,535 output tokens, past the
// 32,000 a gateway host lists for Gemini 4 Neon, and at least its least (geminiOutputLeast: 17,408 at HIGH, unseen).
const NEON_CAP = Object.freeze({ id: MODEL, api: 'gemini-generate', price: { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 }, outputCeiling: 32_000 });
const capped = (capUsd) => beforeRequestOf({ capUsd: () => capUsd, modelOf: () => NEON_CAP });

test("a turn's request asks the cap for agy's output share, and leaves with the output it was sized to", async (t) => {
  const sizes = [];
  for (const capUsd of [10, 1, 0.6]) {
    const asks = [];
    const { origin, post, turn } = await started(t, { asks, before: capped(capUsd) });
    const answer = await post(turn, agyBody());
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(asks[0].outputShare, { inFlight: 1, least: 1_024, most: 65_535, beside: 4_096 });
    sizes.push(origin.requests[0].body.generationConfig.maxOutputTokens);
  }
  const [roomy, dollar, less] = sizes;
  assert.equal(roomy, 65_535, 'with room: the share\'s ceiling, past the 32,000 the host lists');
  // All the run has left, less its input and the 4,096 output tokens kept back for a title: $1 buys about 55,000.
  assert.ok(dollar > 50_000 && dollar < 65_535, `$1: what it buys beside a title, ${dollar}`);
  assert.ok(less > 17_408 && less < dollar, `$0.60: what it buys beside a title, ${less}`);
  assert.deepEqual(AGY_OUTPUT_SHARE, { inFlight: 1, least: 1_024, most: 65_535, beside: 4_096 });
});

test("a pane's agy: tools kept from each of its MCP servers (the sandbox's and agentrun's), and its tool rater's models sent on the session's model", () => {
  const body = {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{ functionDeclarations: ['mcp_sandbox_read', 'mcp_agentrun_web_fetch', 'mcp_other_x', 'manage_task', 'read_resource', 'mcp_sandbox_bash'].map((name) => ({ name, parameters: { type: 'object' } })) }],
  };
  const out = applyGemini(body, { model: MODEL, tools: [], servers: { sandbox: ['read', 'bash'], agentrun: ['web_fetch'] } });
  assert.deepEqual(out.tools[0].functionDeclarations.map((d) => d.name), ['mcp_sandbox_read', 'mcp_agentrun_web_fetch', 'mcp_sandbox_bash']);
  // `tools` under `server` still counts beside `servers`.
  const both = applyGemini(body, { model: MODEL, tools: ['web_fetch'], servers: { sandbox: ['read'] } });
  assert.deepEqual(both.tools[0].functionDeclarations.map((d) => d.name), ['mcp_sandbox_read', 'mcp_agentrun_web_fetch']);

  const rater = 'gemini-3.8-flash';
  const routes = geminiRoutes(MODEL, [AGY_SIDE_MODEL, rater]).map((r) => `${r.path} -> ${r.upstreamPath ?? ''}`);
  assert.ok(routes.includes(`/v1beta/models/${rater}:streamGenerateContent -> /v1beta/models/${MODEL}:streamGenerateContent`));
  assert.ok(routes.includes(`/v1beta/models/${AGY_SIDE_MODEL}:generateContent -> /v1beta/models/${MODEL}:generateContent`));
  assert.equal(geminiPolicy({ model: MODEL, tools: [], sideModels: [rater] }).routes.length, 4);
  assert.equal(geminiPolicy({ model: MODEL, tools: [] }).routes.length, 2, 'the ACP session sends no side model: its title is refused');
});

test("a reply agy cut off (Esc) is put back as the model's turn in its next requests, which leave it out; a whole answer, a retry, thoughts and a call agy never ran are not", async () => {
  const replies = interruptedReplies();
  const policy = geminiPolicy({ model: "gemini-4-neon", tools: ["read"], replies });
  const tools = [{ functionDeclarations: [{ name: agyToolName("read") }] }];
  const route = geminiRoutes("gemini-4-neon")[0];
  const user = (text) => ({ role: "user", parts: [{ text }] });
  const model = (text) => ({ role: "model", parts: [{ text }] });
  const sse = (parts) => `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts } }] })}\r\n\r\n`;
  // The provider: each answer's events as listed; `hang` keeps the stream open after them, as a long answer does.
  const provider = (events, hang) => async (_input, init) => {
    const body = new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(new TextEncoder().encode(event));
        if (!hang) controller.close();
        init.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  // One turn through the policy and the kept-replies fetch: what the provider was sent, and the answer read until `abort`.
  const turn = async (contents, events, { hang = false, abort = false, note } = {}) => {
    const applied = await policy.apply({ contents, tools }, route);
    // Near the run's cap the proxy adds its wrap-up note after apply: the request leaves with it.
    const body = note ? policy.addNote(applied, note) : applied;
    const controller = new AbortController();
    const response = await replies.fetch(provider(events, hang))("http://provider.test/x?alt=sse", { method: "POST", body: JSON.stringify(body), signal: controller.signal });
    const reader = response.body.getReader();
    for (let i = 0; i < events.length; i++) await reader.read();
    if (abort) controller.abort();
    else if (!hang) while (!(await reader.read()).done);
    await reader.read().catch(() => undefined);
    return body.contents;
  };

  // The essay streams; the person presses Esc in its third paragraph: agy aborts the request.
  const essay = [user("Write an essay")];
  await turn(essay, [sse([{ text: "Thinking it over", thought: true }]), sse([{ text: "Terminals began as " }]), sse([{ text: "teleprinters, and" }])], { hang: true, abort: true });
  // agy's next request leaves the reply out (two of the person's turns in a row): it goes with the reply put back.
  const goOn = [...essay, user("Go on from where you stopped")];
  assert.deepEqual(await turn(goOn, [sse([{ text: " then glass terminals came." }])]), [...essay, model("Terminals began as teleprinters, and"), goOn[1]]);
  // And in every later request of that conversation, which leaves it out too.
  const later = [...goOn, model(" then glass terminals came."), user("Thanks")];
  assert.deepEqual(await turn(later, [sse([{ text: "You're welcome." }])]), [essay[0], model("Terminals began as teleprinters, and"), ...later.slice(1)]);
  // A retry of the interrupted request itself (nothing after it) goes as agy sent it.
  assert.deepEqual(await turn(essay, [sse([{ text: "Again." }])]), essay);

  // An answer that ended whole is agy's to keep: nothing is put back after it.
  const whole = [user("Say hi")];
  await turn(whole, [sse([{ text: "Hi." }])]);
  assert.deepEqual(await turn([...whole, user("Again")], [sse([{ text: "Hi again." }])]), [...whole, user("Again")]);

  // Cut off while the proxy's wrap-up note rides on the request (a capped run near its cap): kept all the same, and put
  // back without the note, which was the proxy's and not agy's.
  for (const shape of ["on the person's turn", "after a model turn"]) {
    const capped = shape === "on the person's turn" ? [user(`Summarize ${shape}`)] : [user(`Summarize ${shape}`), model("Sure."), { role: "model", parts: [{ text: "More." }] }];
    await turn(capped, [sse([{ text: `Summary so far ${shape}` }])], { hang: true, abort: true, note: "Finish now: the run is near its cap." });
    assert.deepEqual(await turn([...capped, user("go on")], [sse([{ text: "Done." }])]), [...capped, model(`Summary so far ${shape}`), user("go on")], shape);
  }

  // A cut answer holding only a call agy never ran (and its thought) puts nothing back: a call needs its response.
  const call = [user("Read it")];
  await turn(call, [sse([{ text: "Plan", thought: true }, { functionCall: { name: agyToolName("read"), args: { path: "a" } } }])], { hang: true, abort: true });
  assert.deepEqual(await turn([...call, user("Stop")], [sse([{ text: "Stopped." }])]), [...call, user("Stop")]);
});

test("a turn the run's cap refused is answered as the model's answer in the words the policy is given (a pane's agy): a stream on the streamed path, the JSON on the whole one; with no words, or none given, it is refused as before", () => {
  const refusal = { message: 'spend_cap_reached (out of budget): Not sent: this run has spent $0.44 of its $1 cap, and the next step needs at least $0.63. Raise the cap to at least $1.07 to continue.', figures: { spentUsd: 0.44, needsUsd: 0.63, leastCapUsd: 1.07 } };
  const said = [];
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'], capWords: (r) => (said.push(r), r.figures ? `raise to ${r.figures.leastCapUsd}` : undefined) });
  const answer = { candidates: [{ content: { role: 'model', parts: [{ text: 'raise to 1.07' }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 } };
  const streamed = policy.capRefusalAnswer(refusal, { path: `/v1beta/models/${MODEL}:streamGenerateContent` });
  assert.deepEqual(streamed, { contentType: 'text/event-stream', body: `data: ${JSON.stringify(answer)}\r\n\r\n` });
  assert.deepEqual(streamFailureOf(streamed.body), undefined, 'a stream that ends clean, never a failure');
  assert.deepEqual(policy.capRefusalAnswer(refusal, { path: `/v1beta/models/${MODEL}:generateContent` }), { contentType: 'application/json', body: JSON.stringify(answer) });
  assert.deepEqual(said[0], refusal, 'the words are made from the refusal as the proxy read it');
  assert.equal(policy.capRefusalAnswer({ message: 'spend_cap_reached: raising the cap does not add to it' }, { path: `/v1beta/models/${MODEL}:generateContent` }), undefined, 'no words: refused as before');
  assert.equal(geminiPolicy({ model: MODEL, tools: ['echo'] }).capRefusalAnswer, undefined, 'a headless run (no words given) is refused, and its run ends in those words');
  assert.deepEqual(geminiAnswer('x', '/v1beta/models/m:generateContent'), { contentType: 'application/json', body: JSON.stringify({ ...answer, candidates: [{ ...answer.candidates[0], content: { role: 'model', parts: [{ text: 'x' }] } }] }) });
});

// agy's least output, as codex's (its policy's outputLeast): 1,024 tokens for the answer and its thinking level's allowance
// (GEMINI_THINKING_ALLOWED; a request naming none thinks at HIGH, Gemini's default), that allowance shrunk to twice the
// most thinking the session's answers have reported (their usage's thoughtsTokenCount). Each request still asks for its
// share of what the run has left, up to 65,535: the least is only what it may be cut to near the cap.
const rowBody = () => agyBody({ extra: { contents: [{ role: 'user', parts: [{ text: `${'context so far. '.repeat(1_625)}Say just the word alive.` }] }] } });

test("a run that has spent $0.44 of its $1 cap sends agy's next step (once refused for a $0.63 hold): with its least, 17,408 output tokens at HIGH, not 32,768", async (t) => {
  const asks = [];
  const { origin, post, turn } = await started(t, { asks, before: (request) => capped(1)({ ...request, spentUsd: 0.44 }) });
  const answer = await post(turn, rowBody());
  assert.equal(answer.status, 200, `sent, not refused: ${answer.text}`);
  assert.ok(asks[0].inputTokensMax > 26_000 && asks[0].inputTokensMax < 29_000, `its input bound, as the refused step's: ${asks[0].inputTokensMax}`);
  assert.equal(asks[0].outputTokensLeast, 1_024 + 16_384, 'its least: the answer and HIGH thinking');
  // What is left ($0.56), less its input and a title's 4,096 tokens, buys about 24,000: more than its least.
  const sent = origin.requests[0].body.generationConfig.maxOutputTokens;
  assert.ok(sent > 17_408 && sent < 26_000, `it goes with what the cap leaves it beside a title: ${sent}`);
  assert.deepEqual(AGY_OUTPUT_SHARE, { inFlight: 1, least: 1_024, most: 65_535, beside: 4_096 });
});

test("agy's least is its answer and its thinking level's allowance, shrunk to twice the most thinking the session's answers reported (thoughtsTokenCount, as Gemini's usage frame writes it)", async (t) => {
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'] });
  const at = (thinkingLevel) => ({ contents: [], generationConfig: { maxOutputTokens: 65_536, ...(thinkingLevel ? { thinkingConfig: { thinkingLevel, includeThoughts: true } } : {}) } });
  assert.deepEqual(GEMINI_THINKING_ALLOWED, { LOW: 2_048, MEDIUM: 8_192, HIGH: 16_384 });
  assert.deepEqual(['LOW', 'MEDIUM', 'HIGH', undefined].map((level) => policy.outputLeast(at(level))), [3_072, 9_216, 17_408, 17_408]);
  assert.equal(policy.outputLeast(at('HIGH'), { most: 1_500 }), 4_024, 'twice the most seen');
  assert.equal(policy.outputLeast(at('LOW'), { most: 5_000 }), 3_072, 'never past its level\'s allowance');
  assert.equal(policy.outputLeast(at('HIGH'), { most: 0 }), 1_024, 'a model seen not to think');
  // Through the proxy: the first answer's usage frame, as Gemini 4 Neon writes it, reports 1,500 tokens of thinking; the
  // next request's least is 1,024 + 3,000.
  const usage = { promptTokenCount: 2_210, candidatesTokenCount: 41, totalTokenCount: 3_751, thoughtsTokenCount: 1_500, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 2_210 }] };
  const asks = [];
  const { post, turn } = await started(t, { asks, origin: { usage }, before: capped(10) });
  for (let i = 0; i < 2; i++) assert.equal((await post(turn, agyBody())).status, 200);
  assert.deepEqual(asks.map((ask) => ask.outputTokensLeast), [17_408, 4_024]);
  // An answer whose usage says it thought none (thoughtsTokenCount 0): the next request's least is its answer's alone.
  const none = [];
  const unthinking = await started(t, { asks: none, origin: { usage: { ...usage, thoughtsTokenCount: 0, totalTokenCount: 2_251 } }, before: capped(10) });
  for (let i = 0; i < 2; i++) assert.equal((await unthinking.post(unthinking.turn, agyBody())).status, 200);
  assert.deepEqual(none.map((ask) => ask.outputTokensLeast), [17_408, 1_024]);
});

// agy's title request as its pinned build (1.5.14) sends it with a conversation's first prompt, beside the turn's: the
// title generator's prompt and the person's words, LOW thinking, 65,536 output tokens asked, no tools field.
const TITLE_PROMPT = "You are a conversation title generator. Respond with ONLY a short conversation title (3-5 words, title-cased, no prefix) describing the USER's intent.";
const titleBody = () => ({ contents: [{ role: 'user', parts: [{ text: 'Say just the word alive.' }] }], systemInstruction: { role: 'user', parts: [{ text: TITLE_PROMPT }] }, generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' }, maxOutputTokens: 65_536 } });
/** A turn's request with `bytes` of the person's words: its input bound about that and agy's own. */
const stepBody = (bytes) => agyBody({ extra: { contents: [{ role: 'user', parts: [{ text: `${'context. '.repeat(Math.ceil(bytes / 9))}Say just the word alive.` }] }] } });
/** agy's share before this change: two requests in flight, each asking what half the run has left buys (its title too). */
const BEFORE_SHARE = Object.freeze({ inFlight: 2, least: 1_024, most: 65_535 });
/** The cap's judgement of `request` (as the proxy asked the run to admit it) on a run of `capUsd` that has spent
 *  `spentUsd`, with `held` (USD) in flight, under `share` (the one it was asked with when none is named). */
const judgedAt = (request, { capUsd, spentUsd = 0, held = [], share }) => capped(capUsd)({ ...request, spentUsd, inFlight: held.map((holdUsd) => ({ model: MODEL, holdUsd })), ...(share ? { outputShare: share } : {}) });

test("a fresh run (B): agy's title request, sent with the first prompt beside its turn, holds only its own least, never half the run, so a $0.40 run sends its first prompt (refused before); $0.30 still cannot, and its start says so", async (t) => {
  const seen = [];
  // agy sends the turn 40 ms after its title, before the title is answered: no thinking is seen yet (its usage says none).
  const usage = { promptTokenCount: 120, candidatesTokenCount: 4, totalTokenCount: 124 };
  const { origin, post, turn } = await started(t, { origin: { usage }, before: (request) => (seen.push(request), capped(10)(request)) });
  assert.equal((await post(turn, titleBody())).status, 200);
  assert.equal((await post(turn, stepBody(5_300))).status, 200);
  const [title, step] = seen;
  assert.deepEqual(title.outputShare, { inFlight: 1, least: 1_024, most: 3_072 }, 'the title: its own least, an answer and LOW thinking');
  assert.equal(origin.requests[0].body.generationConfig.maxOutputTokens, 3_072, 'and it goes out with that much');
  assert.deepEqual(step.outputShare, AGY_OUTPUT_SHARE, 'the turn: its share');
  assert.ok(step.inputTokensMax > 7_000 && step.inputTokensMax < 8_500, `a first step's input bound, as a dogfood run's: ${step.inputTokensMax}`);
  for (const capUsd of [0.4, 0.3]) {
    // Before: the title asked what half the run had left, and held it while the turn's request was judged.
    const titleBefore = await judgedAt(title, { capUsd, share: BEFORE_SHARE });
    assert.ok(Math.abs(titleBefore.holdUsd - capUsd / 2) < 0.001, `before, the title held half of $${capUsd}: ${titleBefore.holdUsd}`);
    const stepBefore = await judgedAt(step, { capUsd, held: [titleBefore.holdUsd], share: BEFORE_SHARE });
    assert.ok('refuse' in stepBefore, `before, $${capUsd} refused the first prompt: ${JSON.stringify(stepBefore)}`);
    // Now: the title holds its least (3,072 output tokens and its input), and the turn is judged beside that.
    const titleNow = await judgedAt(title, { capUsd });
    assert.ok(titleNow.holdUsd < 0.056 && titleNow.outputTokensMax === 3_072, `the title holds its least: ${JSON.stringify(titleNow)}`);
    const stepNow = await judgedAt(step, { capUsd, held: [titleNow.holdUsd] });
    if (capUsd === 0.4) assert.ok(!('refuse' in stepNow) && stepNow.outputTokensMax > 17_408, `$0.40 sends it, past its least: ${JSON.stringify(stepNow)}`);
    else assert.ok('refuse' in stepNow && stepNow.figures.needsUsd > 0.3 - titleNow.holdUsd, `$0.30 cannot pay for its least beside the title: ${JSON.stringify(stepNow)}`);
  }
});

test("a long ask near a small cap (C): agy's turn asks all the run has left less a title's 4,096 tokens, not half of it, and a cut names the cap that gives the step twice the output it was cut at, not twice its whole worst case", async (t) => {
  const seen = [];
  const results = [];
  // A first answer that thought 512 tokens (as a dogfood run's earlier one-word turns had): the long ask's least is 1,024 + 1,024.
  const usage = { promptTokenCount: 2_210, candidatesTokenCount: 4, totalTokenCount: 2_726, thoughtsTokenCount: 512 };
  const { origin, post, turn } = await started(t, { origin: { usage }, before: (request) => (seen.push(request), results.push(capped(seen.length === 1 ? 10 : 0.3)({ ...request, spentUsd: 0.02 })), results.at(-1)) });
  assert.equal((await post(turn, agyBody())).status, 200);
  assert.equal((await post(turn, stepBody(12_700))).status, 200);
  const [, step] = seen;
  assert.equal(step.outputTokensLeast, 2_048, 'its least, the thinking seen');
  assert.ok(step.inputTokensMax > 14_500 && step.inputTokensMax < 15_700, `the input bound a dogfood run's cut reproduces at: ${step.inputTokensMax}`);
  // Before: half of the $0.28 left, less its input, bought about 5,460 tokens (a dogfood run saw 5,463), and $0.19 stayed idle.
  const before = await judgedAt(step, { capUsd: 0.3, spentUsd: 0.02, share: BEFORE_SHARE });
  assert.ok(before.outputTokensMax > 5_300 && before.outputTokensMax < 5_650, `before: ${before.outputTokensMax}`);
  // Now: all of it but 4,096 output tokens kept back for a title: about 9,850.
  const now = await results[1];
  const sent = origin.requests[1].body.generationConfig.maxOutputTokens;
  assert.equal(sent, now.outputTokensMax);
  assert.ok(sent > 9_500 && sent < 10_200, `now: ${sent}`);
  // Its cut's figure: the run's $0.02, the cut answer's own bill (at most its hold: its input and the output it was cut
  // at, billed before the step is asked again), the title's 4,096 tokens, and this step at twice its output: about $0.68,
  // where the doubled worst case (65,535 output tokens, twice) said $2.11.
  const cutBill = (step.inputTokensMax * 3.3 + sent * 16.5) / 1e6;
  const twice = (step.inputTokensMax * 3.3 + 2 * sent * 16.5) / 1e6;
  assert.equal(now.capCut.capUsd, 0.3);
  assert.ok(now.capCut.raiseToUsd > 0.3 && Math.abs(now.capCut.raiseToUsd - (0.02 + cutBill + (4_096 * 16.5) / 1e6 + twice)) < 0.015, `twice its cut beside its bill, what it holds and keeps back: ${JSON.stringify(now.capCut)}`);
  assert.ok(now.capCut.raiseToUsd < 0.75, `well under the $2.11 the doubled worst case said: ${now.capCut.raiseToUsd}`);
});

test("a pane's agy answer the run's cap cut (MAX_TOKENS on the output the cap left) ends clean, in the cap's words and the figure to raise to, so agy shows it and never asks again; any other answer is passed as it came", async () => {
  const cut = { capUsd: 1, raiseToUsd: 1.42 };
  const said = [];
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'], capCutWords: (c, tokens) => (said.push([c, tokens]), `cut at ${tokens}, raise to ${c.raiseToUsd}`) });
  const usage = { promptTokenCount: 2_210, candidatesTokenCount: 8, totalTokenCount: 19_626, thoughtsTokenCount: 17_408 };
  const first = { candidates: [{ content: { role: 'model', parts: [{ text: 'The answer starts' }] }, index: 0 }] };
  const last = { candidates: [{ content: { role: 'model', parts: [{ text: ' and goes' }] }, finishReason: 'MAX_TOKENS', index: 0 }], usageMetadata: usage };
  const stream = `data: ${JSON.stringify(first)}\r\n\r\ndata: ${JSON.stringify(last)}\r\n\r\n`;
  const read = async (response) => ({ status: response.status, type: response.headers.get('content-type'), text: await response.text() });
  // Streamed, in pieces that split an event.
  const pieces = [stream.slice(0, 30), stream.slice(30, 120), stream.slice(120)];
  const body = new ReadableStream({ start(c) { for (const piece of pieces) c.enqueue(new TextEncoder().encode(piece)); c.close(); } });
  const streamed = await read(policy.capCutAnswer(new Response(body, { headers: { 'content-type': 'text/event-stream' } }), cut, { path: `/v1beta/models/${MODEL}:streamGenerateContent` }));
  const ended = { candidates: [{ content: { role: 'model', parts: [{ text: ' and goes' }, { text: '\n\ncut at 17416, raise to 1.42' }] }, finishReason: 'STOP', index: 0 }], usageMetadata: usage };
  assert.deepEqual(streamed, { status: 200, type: 'text/event-stream', text: `data: ${JSON.stringify(first)}\r\n\r\ndata: ${JSON.stringify(ended)}\r\n\r\n` });
  assert.deepEqual(said, [[cut, 17_416]], 'the words are told the cut and the output it billed');
  assert.deepEqual(geminiUsage(streamed.text), geminiUsage(stream), 'booked at the usage the provider reported, as it came');
  // Whole, and with no part at all (all of it thinking).
  const empty = { candidates: [{ content: { role: 'model' }, finishReason: 'MAX_TOKENS', index: 0 }], usageMetadata: usage };
  const whole = await read(policy.capCutAnswer(new Response(JSON.stringify(empty), { headers: { 'content-type': 'application/json' } }), cut, { path: `/v1beta/models/${MODEL}:generateContent` }));
  assert.deepEqual(JSON.parse(whole.text).candidates[0], { content: { role: 'model', parts: [{ text: 'cut at 17416, raise to 1.42' }] }, finishReason: 'STOP', index: 0 });
  // A call the cut left is dropped, never run: its words alone end the answer.
  const called = { candidates: [{ content: { role: 'model', parts: [{ text: 'Running it.' }, { functionCall: { name: 'mcp_agentrun_files_bash', args: { command: 'rm -rf bui' } }, thoughtSignature: 'c2ln' }] }, finishReason: 'MAX_TOKENS', index: 0 }], usageMetadata: usage };
  const calledOut = await read(policy.capCutAnswer(new Response(`data: ${JSON.stringify(called)}\r\n\r\n`, { headers: { 'content-type': 'text/event-stream' } }), cut, { path: `/v1beta/models/${MODEL}:streamGenerateContent` }));
  assert.deepEqual(JSON.parse(calledOut.text.slice(6)).candidates[0].content.parts, [{ text: 'Running it.' }, { text: '\n\ncut at 17416, raise to 1.42' }]);
  // An answer that ended on its own is passed byte for byte.
  const clean = stream.replace('MAX_TOKENS', 'STOP');
  assert.equal((await read(policy.capCutAnswer(new Response(clean, { headers: { 'content-type': 'text/event-stream' } }), cut, { path: `/v1beta/models/${MODEL}:streamGenerateContent` }))).text, clean);
  assert.equal(geminiPolicy({ model: MODEL, tools: ['echo'] }).capCutAnswer, undefined, 'a headless run (no words given) has the cut told to its harness, as before');
});

// A dogfood run on a $1 cap, $0.383 spent after six long answers, refused "Say just the word alive." for needing $0.67:
// each of its requests is held at its bytes, every earlier answer's thought text and signature among them, where Gemini
// bills its prompt at a fraction of that. A step that carries the last one Gemini billed, whole, is held at that bill and
// the bytes it adds (geminiInputAfter). Shaped as agy's session: each request is the last one with its answer and the new
// prompt appended, each answer its thought text, its words and their thought signature.
const essay = (n) => ({ role: 'model', parts: [{ text: `Outlining essay ${n}. `.repeat(110), thought: true }, { text: `Paragraph of essay ${n}, on the history of a device. `.repeat(250), thoughtSignature: Buffer.from(`essay-${n}:`.repeat(300)).toString('base64') }] });
const prompt = (text) => ({ role: 'user', parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] });
/** The session's requests: six essay asks, each after the last answer, then the one-word ask. */
const essaySession = () => {
  const bodies = [];
  let contents = [];
  for (let n = 1; n <= 7; n++) {
    contents = [...contents, ...(n > 1 ? [essay(n - 1)] : []), prompt(n === 7 ? 'Say just the word alive.' : `Write a 2000-word essay on device ${n}. No tools.`)];
    bodies.push(agyBody({ extra: { contents } }));
  }
  return bodies;
};
/** What Gemini bills a request as its prompt, as a stand-in: its words at 3 bytes a token (its system instruction, tools,
 *  prompts, calls and their results, each answer's words), never its thought text or its thought signatures, which a
 *  dogfood run's bills showed it does not count as the prompt. Never more than its bytes. */
/** A step's bound after `bill` (geminiInputAfter): `added` at every byte, or at what Gemini reads of it (no thought text,
 *  no thought signature) a quarter more, the lesser, each with the local count's margin. */
const boundAfter = (bill, added) => {
  const margin = 16 * added.length + 256;
  const shown = added.map((c) => ({ ...c, parts: c.parts.map(({ thoughtSignature: _s, ...p }) => (p.thought === true ? { ...p, text: '' } : p)) }));
  return Math.min(bill + Buffer.byteLength(JSON.stringify(added), 'utf8') + margin, Math.ceil(GEMINI_VISIBLE_MARGIN * (bill + Buffer.byteLength(JSON.stringify(shown), 'utf8') + margin)));
};
const geminiBill = (body) => {
  const words = (body.contents ?? []).flatMap((c) => c.parts ?? []).map((p) => (p.thought ? '' : JSON.stringify({ ...p, thoughtSignature: undefined }))).join('');
  return Math.ceil(Buffer.byteLength(JSON.stringify(body.systemInstruction ?? '') + JSON.stringify(body.tools ?? []) + words, 'utf8') / 3);
};

test("a step after one Gemini billed (A): a $1 run at $0.383 after six long answers sends \"Say just the word alive.\" at the last bill and the bytes it adds, where its bytes needed $0.67", async (t) => {
  const asks = [];
  const lines = [];
  const { origin, post, turn } = await started(t, { asks, origin: { usage: (body) => ({ promptTokenCount: geminiBill(body), candidatesTokenCount: 3_500, totalTokenCount: geminiBill(body) + 3_500 }) }, log: (message, fields) => lines.push([message, fields]) });
  const bodies = essaySession();
  for (const body of bodies) assert.equal((await post(turn, body)).status, 200);
  const alive = asks[6];
  // The same ask with one earlier word edited carries no earlier request whole: its bytes, as every request was held before.
  const edited = structuredClone(bodies[6]);
  edited.contents[0].parts[0].text = edited.contents[0].parts[0].text.replace('essay', 'article');
  assert.equal((await post(turn, edited)).status, 200);
  const bytesBound = asks[7].inputTokensMax;
  assert.ok(bytesBound > 100_000 && bytesBound < 130_000, `its byte bound, as the dogfood run's (~116,000): ${bytesBound}`);
  // Now: the sixth answer's bill and the bytes of what the ask adds (that answer and the ask), with the margin.
  const sent = (k) => origin.requests[k].body;
  assert.equal(alive.inputTokensMax, boundAfter(geminiBill(sent(5)), bodies[6].contents.slice(bodies[5].contents.length)));
  assert.ok(alive.inputTokensMax < bytesBound / 2, `${alive.inputTokensMax} against ${bytesBound}`);
  // Judged as the run was: $0.383 spent of $1, at the gateway's prices.
  const before = await judgedAt({ ...alive, inputTokensMax: bytesBound }, { capUsd: 1, spentUsd: 0.383 });
  assert.ok('refuse' in before && Math.abs(before.figures.needsUsd - 0.67) < 0.03, `before: refused, needing about $0.67: ${JSON.stringify(before.figures ?? before)}`);
  const now = await judgedAt(alive, { capUsd: 1, spentUsd: 0.383 });
  t.diagnostic(`alive: bound ${bytesBound} by bytes (needs $${before.figures?.needsUsd}), ${alive.inputTokensMax} by the last bill (billed ${geminiBill(sent(6))}), sent with ${now.outputTokensMax} output tokens, held $${now.holdUsd?.toFixed(4)}`);
  assert.ok(!('refuse' in now) && now.outputTokensMax >= 17_408, `now: sent: ${JSON.stringify(now)}`);
  // Each request's bound beside what it billed, numbers only: its place, its bound, what set it, its bill.
  const bound = lines.filter(([message]) => /input bound$/.test(message)).map(([, fields]) => fields);
  assert.equal(bound.length, 8, JSON.stringify(lines));
  for (const fields of bound) {
    // A bound read from the last bill also says the bytes of thought text and signatures it counts.
    assert.deepEqual(Object.keys(fields).sort(), fields.by === 'earlier' ? ['billed', 'bound', 'by', 'request', 'signatureBytes', 'thoughtBytes'] : ['billed', 'bound', 'by', 'request']);
    assert.ok(Object.values(fields).every((v) => typeof v === 'number' || ['bytes', 'earlier', 'count', 'local'].includes(v)), JSON.stringify(fields));
  }
  // The first has no earlier bill; each next one is bounded by the last bill; the edited ask, by its bytes.
  assert.deepEqual(bound.map((f) => f.by), ['bytes', 'earlier', 'earlier', 'earlier', 'earlier', 'earlier', 'earlier', 'bytes']);
  const sixth = essay(6).parts;
  assert.deepEqual(bound[6], { request: 7, bound: alive.inputTokensMax, by: 'earlier', billed: geminiBill(sent(6)), thoughtBytes: Buffer.byteLength(JSON.stringify(sixth[0].text)), signatureBytes: Buffer.byteLength(JSON.stringify(sixth[1].thoughtSignature)) });
  for (const fields of bound) assert.ok(fields.bound >= fields.billed, `request ${fields.request}: bound ${fields.bound} under billed ${fields.billed}`);
});

test("agy's title and tool rater, sent on the session's model between a turn's steps, do not break its chain: each step reads the last bill of its own conversation", async (t) => {
  const asks = [];
  const lines = [];
  const { origin, post, turn } = await started(t, { asks, origin: { usage: (body) => ({ promptTokenCount: geminiBill(body), candidatesTokenCount: 50, totalTokenCount: geminiBill(body) + 50 }) }, log: (message, fields) => lines.push([message, fields]) });
  const [first, , second] = essaySession();
  assert.equal((await post(turn, first)).status, 200);
  assert.equal((await post(turn, sideBody())).status, 200);
  assert.equal((await post(turn, second)).status, 200);
  // The second step carries the first whole (four contents more): the bound after the first's bill.
  assert.equal(asks[2].inputTokensMax, boundAfter(geminiBill(origin.requests[0].body), second.contents.slice(first.contents.length)));
  assert.deepEqual(lines.filter(([message]) => /input bound$/.test(message)).map(([, f]) => f.by), ['bytes', 'bytes', 'earlier']);
});

// A pane's agy asks again after the cap stopped it: the cap's figure must send the step it names. agy keeps what it was
// answered in its history, as the pinned build does: a cut answer whole (its thought text, its words, its thought
// signature, never the cap's words), a refusal's words as the model's turn; and the person's prompt is asked again
// after it. Each is in the next request's input, which the figure counted none of.
const RUN_ID = '01a00000-0000-7000-8000-000000000001';
/** The pane's words (agy-attach's agyCapWords, agyCapCutWords), as long as they are. */
const paneRefusalWords = (refusal) => `agentrun: ${refusal.message}${refusal.figures ? `\n\nTo raise it, run \`agentrun runs raise-cap ${RUN_ID} --max-cost-usd ${refusal.figures.leastCapUsd.toFixed(2)}\`, then send your prompt again.` : ''}`;
const paneCutWords = (cut, tokens) => `agentrun: the run's $${cut.capUsd.toFixed(2)} cap stopped the model at ${tokens} tokens, before it finished this step. To finish this step, raise the cap to at least $${cut.raiseToUsd.toFixed(2)}.\n\nTo raise it, run \`agentrun runs raise-cap ${RUN_ID} --max-cost-usd ${cut.raiseToUsd.toFixed(2)}\`, then ask again.`;
/** agy's proxy as a pane starts it (agy-attach): the policy with the pane's words, on the session's booking, each
 *  request judged by `judge` and the judgement kept in `results`. */
async function paneStarted(t, { origin: originOptions, judge }) {
  const origin = await fakeGemini(originOptions);
  t.after(() => origin.close());
  const writer = await memorySessionStore().open('s1');
  const asks = [];
  const results = [];
  const cuts = [];
  const refusals = [];
  let answer;
  const booking = await modelPortFor(writer, { key: 's1', beforeRequest: () => answer });
  // As a pane's hooks (pane-loop): a refusal is thrown with its code and figures, so the policy's words name the raise.
  const hooks = new Proxy(booking.models, { get: (target, name) => (name === 'beforeRequest' ? async (request) => {
    asks.push(request);
    answer = await judge({ ...request, turn: asks.length, inFlight: [] });
    results.push(answer);
    if ('refuse' in answer) throw Object.assign(new Error(answer.refuse), { code: answer.code, ...(answer.figures ? { figures: answer.figures } : {}) });
    return target.beforeRequest(request);
  } : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'], capWords: (r) => { const words = paneRefusalWords(r); refusals.push({ refusal: r, words }); return words; }, capCutWords: (cut, tokens) => (cuts.push(cut), paneCutWords(cut, tokens)) });
  const lines = [];
  const proxy = await startModelProxy({ policy, hooks, model: MODEL, origin: origin.url, credential: async () => PROVIDER_KEY, price, log: (message, fields) => lines.push([message, fields]) }, 'pane-key-'.repeat(5));
  t.after(() => proxy.close());
  const turn = `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`;
  const post = (body) => fetch(`${proxy.url}${turn}`, { method: 'POST', headers: { 'x-goog-api-key': proxy.key, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { origin, asks, results, cuts, refusals, lines, post };
}
/** What a request cost at the gateway's prices (NEON_CAP), from its usage as the fake reported it. */
const neonCost = (u) => (u.promptTokenCount * NEON_CAP.price.input + ((u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)) * NEON_CAP.price.output) / 1e6;
const ESSAY_ASK = 'Write a 6000-word essay on terminals. No tools.';

test("a cut's figure sends the step asked again (C): it counts what the cut answer adds to agy's next request (its thought text, words and thought signature, kept whole) and the prompt asked again", async (t) => {
  // The cut answer as it streams: its thinking, its words, then its thought signature (a dogfood run's: 79,106 bytes).
  const cutParts = [[{ text: 'Planning the essay on terminals. '.repeat(120), thought: true }], [{ text: 'The essay so far, on terminals and their history. '.repeat(460) }], [{ text: ' And so', thoughtSignature: Buffer.alloc(59_300, 7).toString('base64') }]];
  const usage = (body, k) => (k === 2 ? { promptTokenCount: geminiBill(body), candidatesTokenCount: body.generationConfig.maxOutputTokens - 2_000, thoughtsTokenCount: 2_000 } : { promptTokenCount: geminiBill(body), candidatesTokenCount: 4, totalTokenCount: geminiBill(body) + 4 });
  let spent = 0;
  let cap = 10;
  const { origin, asks, results, cuts, lines, post } = await paneStarted(t, { origin: { usage, answer: (_body, k) => (k === 2 ? { events: cutParts, finish: 'MAX_TOKENS' } : { events: [[{ text: 'ready' }]] }) }, judge: (request) => capped(cap)({ ...request, spentUsd: spent }) });
  const first = agyBody({ extra: { contents: [prompt('Say just the word ready.')] } });
  const r1 = await post(first);
  assert.equal(r1.status, 200, r1.text);
  spent = 0.013;
  cap = 0.34;
  const long = agyBody({ extra: { contents: [...first.contents, { role: 'model', parts: [{ text: 'ready' }] }, prompt(ESSAY_ASK)] } });
  assert.equal((await post(long)).status, 200);
  const cutAt = origin.requests[1].body.generationConfig.maxOutputTokens;
  assert.equal(cuts.length, 1, 'the cap cut it');
  const [cut] = cuts;
  // The cut in the run's log, numbers only: the request, the output limit the cap set, the cap and the cap it names.
  const cutLines = lines.filter(([message]) => message === 'model proxy (agy-gemini): cut').map(([, fields]) => fields);
  assert.equal(cutLines.length, 1, JSON.stringify(lines.map(([m]) => m)));
  const { outputTokens, ...cutLine } = cutLines[0];
  assert.deepEqual(cutLine, { request: 2, limit: cutAt, capUsd: 0.34, raiseToUsd: cut.raiseToUsd });
  assert.ok(outputTokens === undefined || Number.isSafeInteger(outputTokens), String(outputTokens));
  // The run as the cut left it: the cut answer billed, the cap raised to the figure it named. agy asks again with the cut
  // answer whole in its history.
  spent += neonCost(usage(origin.requests[1].body, 2));
  cap = cut.raiseToUsd;
  const again = agyBody({ extra: { contents: [...long.contents, { role: 'model', parts: cutParts.flat() }, prompt(ESSAY_ASK)] } });
  assert.equal((await post(again)).status, 200);
  const judged = await results[2];
  t.diagnostic(`cut at ${cutAt} output tokens, raise to $${cut.raiseToUsd}; asked again with input bound ${asks[2].inputTokensMax} (the cut step's ${asks[1].inputTokensMax}), spent $${spent.toFixed(4)}: ${JSON.stringify('refuse' in judged ? judged.figures : { outputTokensMax: judged.outputTokensMax })}`);
  assert.ok(!('refuse' in judged), `at the figure the cut named, the step is sent: ${JSON.stringify(judged)}`);
  assert.ok(judged.outputTokensMax >= Math.min(2 * cutAt, AGY_OUTPUT_SHARE.most), `with twice the output it was cut at (${2 * cutAt}): ${judged.outputTokensMax}`);
});

test("a refusal's figure sends the prompt asked again (the cent drift): it counts the refusal's words, which agy keeps as the model's turn, and the prompt asked again", async (t) => {
  let spent = 0;
  let cap = 10;
  const usage = (body) => ({ promptTokenCount: geminiBill(body), candidatesTokenCount: 4, totalTokenCount: geminiBill(body) + 4 });
  const { asks, results, refusals, lines, post } = await paneStarted(t, { origin: { usage, answer: () => ({ events: [[{ text: 'ready' }]] }) }, judge: (request) => capped(cap)({ ...request, spentUsd: spent }) });
  const first = agyBody({ extra: { contents: [prompt('Say just the word ready.')] } });
  assert.equal((await post(first)).status, 200);
  const long = agyBody({ extra: { contents: [...first.contents, { role: 'model', parts: [{ text: 'ready' }] }, prompt(ESSAY_ASK)] } });
  // What the step needs on a run that has spent nothing, so the run below has spent just short of a cent's edge beside it.
  cap = 0.001;
  assert.equal((await post(long)).status, 200);
  const needs = (await results[1]).figures.needsUsd;
  const edge = Math.ceil((needs + 0.2) * 100) / 100;
  spent = edge - needs - 0.0003;
  cap = spent + needs - 0.05;
  assert.equal((await post(long)).status, 200);
  const { refusal, words } = refusals.at(-1);
  assert.equal(refusal.figures.leastCapUsd, edge, 'the run is just short of a cent');
  // The refusal in the run's log: its figures and the input it was judged at in numbers, before its words, which are whole.
  const refused = lines.filter(([message]) => message === "model proxy (agy-gemini): refused, answered in the client's words").map(([, fields]) => fields).at(-1);
  assert.ok(refused, JSON.stringify(lines.map(([m]) => m)));
  assert.deepEqual(Object.keys(refused), ['status', 'code', 'request', 'bound', 'by', 'again', 'spentUsd', 'needsUsd', 'leastCapUsd', 'method', 'path', 'reason']);
  assert.deepEqual({ request: refused.request, bound: refused.bound, by: refused.by, spentUsd: refused.spentUsd, needsUsd: refused.needsUsd, leastCapUsd: refused.leastCapUsd }, { request: 3, bound: asks[2].inputTokensMax, by: 'earlier', spentUsd: refusal.figures.spentUsd, needsUsd: refusal.figures.needsUsd, leastCapUsd: refusal.figures.leastCapUsd });
  assert.ok(Number.isSafeInteger(refused.again) && refused.again > 0, String(refused.again));
  assert.ok(refused.reason.endsWith('to continue.'), refused.reason);
  // The person raises the cap to the figure and sends the prompt again: agy asks with the refusal's words and the prompt.
  cap = refusal.figures.leastCapUsd;
  const again = agyBody({ extra: { contents: [...long.contents, { role: 'model', parts: [{ text: words }] }, prompt(ESSAY_ASK)] } });
  assert.equal((await post(again)).status, 200);
  const judged = await results[3];
  t.diagnostic(`refused naming $${refusal.figures.leastCapUsd} (needs $${refusal.figures.needsUsd}); asked again with input bound ${asks[3].inputTokensMax} (the refused one's ${asks[2].inputTokensMax}): ${JSON.stringify('refuse' in judged ? judged.figures : { outputTokensMax: judged.outputTokensMax })}`);
  assert.ok(!('refuse' in judged), `at the figure the refusal named, the prompt asked again is sent: ${JSON.stringify(judged)}`);
});

test("what agy's next request adds after a refusal (againOf): the most the pane's words can say as the model's turn, and the person's last prompt, each at its bytes with the local count's margin; none without words", () => {
  const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'], capWords: paneRefusalWords });
  const most = jsonBytes({ role: 'model', parts: [{ text: paneRefusalWords({ message: '…'.repeat(300), figures: { spentUsd: 99_999.99, needsUsd: 99_999.99, leastCapUsd: 99_999.99 } }) }] });
  const ask = prompt(ESSAY_ASK);
  const body = agyBody({ extra: { contents: [prompt('Say just the word ready.'), { role: 'model', parts: [{ text: 'ready' }] }, ask] } });
  assert.equal(policy.againOf(body), most + jsonBytes(ask) + 2 * 16);
  // Its words as long as they get: never more than the most.
  const said = paneRefusalWords({ message: 'Not sent: this run has spent $0.25 of its $0.34 cap, and the next step needs at least $0.40. Raise the cap to at least $0.65 to continue.', figures: { spentUsd: 0.25, needsUsd: 0.4, leastCapUsd: 0.65 } });
  assert.ok(jsonBytes({ role: 'model', parts: [{ text: said }] }) < most, `${said.length} chars`);
  // A step after a tool's result: the person's last prompt, never the result.
  const step = agyBody({ extra: { contents: [ask, { role: 'model', parts: [{ functionCall: { name: 'mcp_agentrun_echo', args: {} } }] }, { role: 'user', parts: [{ functionResponse: { name: 'mcp_agentrun_echo', response: { output: 'x'.repeat(5_000) } } }] }] } });
  assert.equal(policy.againOf(step), most + jsonBytes(ask) + 2 * 16);
  assert.equal(policy.againOf(agyBody({ extra: { contents: [] } })), undefined, 'no prompt');
  assert.equal(geminiPolicy({ model: MODEL, tools: ['echo'] }).againOf, undefined, 'a headless run: a refusal ends it');
});

test("a pane's cut answer names the cap for the step asked again: every part it streamed (agy keeps them whole) and the prompt asked again, at their bytes with the local count's margin", async () => {
  const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const named = [];
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'], capCutWords: (c) => (named.push(c), `raise to ${c.raiseToUsd}`) });
  const events = [[{ text: 'Planning. '.repeat(40), thought: true }], [{ text: 'The answer so far. '.repeat(60) }], [{ text: ' and', thoughtSignature: 'c2ln'.repeat(500) }]];
  const usage = { promptTokenCount: 2_210, candidatesTokenCount: 8_000, totalTokenCount: 10_210 };
  const stream = events.map((parts, k) => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, ...(k === 2 ? { finishReason: 'MAX_TOKENS' } : {}), index: 0 }], ...(k === 2 ? { usageMetadata: usage } : {}) })}\r\n\r\n`).join('');
  const ask = prompt(ESSAY_ASK);
  const body = agyBody({ extra: { contents: [ask] } });
  const grown = [];
  const cut = { capUsd: 1, raiseToUsd: 1.42, again: (tokens) => (grown.push(tokens), 1.41 + tokens * 1e-6) };
  await policy.capCutAnswer(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), cut, { path: `/v1beta/models/${MODEL}:streamGenerateContent`, body }).text();
  const tokens = jsonBytes({ role: 'model', parts: events.flat() }) + jsonBytes(ask) + 2 * 16;
  assert.deepEqual(grown, [tokens]);
  assert.deepEqual(named, [{ capUsd: 1, raiseToUsd: Math.ceil((1.41 + tokens * 1e-6) * 100) / 100 }]);
  // Whole, the same; a cut with no figure for it asked again names the figure it had.
  named.length = 0;
  const whole = { candidates: [{ content: { role: 'model', parts: events.flat() }, finishReason: 'MAX_TOKENS', index: 0 }], usageMetadata: usage };
  await policy.capCutAnswer(new Response(JSON.stringify(whole), { headers: { 'content-type': 'application/json' } }), { capUsd: 1, raiseToUsd: 1.42 }, { path: `/v1beta/models/${MODEL}:generateContent`, body }).text();
  assert.deepEqual(named, [{ capUsd: 1, raiseToUsd: 1.42 }]);
});

test("agy's gateway counts a stopped request's input at LiteLLM's Gemini countTokens, with its contents, system instruction and tools, and reads only a count its provider made", async () => {
  const { geminiStoppedCounter } = await import('@parcha/agentrun-harness-acp');
  assert.equal(geminiStoppedCounter.path('/v1beta/models/gemini-4-neon:streamGenerateContent'), '/v1beta/models/gemini-4-neon:countTokens');
  assert.equal(geminiStoppedCounter.path('/v1beta/models/gemini-4-neon:generateContent'), '/v1beta/models/gemini-4-neon:countTokens');
  assert.equal(geminiStoppedCounter.path('/v1beta/models/gemini-4-neon:countTokens'), undefined);
  const body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], systemInstruction: { parts: [{ text: 'be brief' }] }, tools: [{ functionDeclarations: [{ name: 'f' }] }], generationConfig: { maxOutputTokens: 9 }, input: 'hi' };
  assert.deepEqual(geminiStoppedCounter.body(body), { contents: body.contents, systemInstruction: body.systemInstruction, tools: body.tools });
  assert.deepEqual(geminiStoppedCounter.body({}), { contents: [] });
  assert.equal(geminiStoppedCounter.tokensOf({ totalTokens: 12_500, litellm_count_source: 'provider' }), 12_500);
  assert.equal(geminiStoppedCounter.tokensOf({ totalTokens: 9_000, litellm_count_source: 'local_estimate' }), undefined, "the gateway's own estimate");
  assert.equal(geminiStoppedCounter.tokensOf({ totalTokens: 9_000 }), undefined, 'no source said');
  // Behind a gateway (a bearer key) only: Google's own API keeps no gateway record to stand in for.
  assert.equal(geminiPolicy({ model: 'gemini-4-neon' }).countStoppedInput, geminiStoppedCounter);
  assert.equal(geminiPolicy({ model: 'gemini-4-neon', auth: 'x-goog-api-key' }).countStoppedInput, undefined);
});

test("a failed count of a stopped request's input fails no turn: only a generation endpoint's answer can be the turn's", async () => {
  const { watchTurnFailures } = await import('@parcha/agentrun-harness-acp');
  const halts = [];
  const base = async () => new Response('{"error":{"code":404}}', { status: 404, headers: { 'content-type': 'application/json' } });
  const watched = watchTurnFailures((reason) => halts.push(reason.message), base);
  // The count carries the turn's contents and tools, as the turn's own request does.
  const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: [{ functionDeclarations: [{ name: 'f' }] }] });
  await watched('https://gateway.invalid/v1beta/models/gemini-4-neon:countTokens', { method: 'POST', body });
  assert.deepEqual(halts, [], 'a count that answered 404 halts nothing');
  await watched('https://gateway.invalid/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', { method: 'POST', body });
  assert.equal(halts.length, 1, "the turn's own request that answered 404 still fails the turn");
});

// A turn's request the cap refuses for room reaches the host as the turn's own answering request (no `side`, no
// `unanswered`, no `host`): the run's loop parks a turn whose own request was refused, whatever agy says of the turn
// after it (it writes the refusal as its answer and ends end_turn). Sized to the output share all the same, which is a
// mark of its own; agy's title, no answer of the turn, is `unanswered`.
test("a turn's request the cap refuses reaches the host as the turn's own answering request, its title as no answer", async (t) => {
  for (const [body, own] of [[agyBody(), true], [agyBody({ ours: [] }), true], [compactBody(), true], [sideBody(), false]]) {
    const asks = [];
    const { post, turn, origin } = await started(t, { asks, before: async (request) => {
      // As the runner's port: a refusal for room is thrown with its code and figures.
      const answer = await capped(1)({ ...request, spentUsd: 0.99 });
      if ('refuse' in answer) throw Object.assign(new Error(answer.refuse), { code: answer.code, figures: answer.figures });
      return answer;
    } });
    const answer = await post(turn, body);
    // A turn's request needs its least (17,408 tokens at HIGH): refused, nothing sent. The title's few hundred fit.
    if (own) {
      assert.notEqual(answer.status, 200, `refused: ${answer.text}`);
      assert.equal(origin.requests.length, 0, 'nothing was sent');
    }
    const [asked] = asks;
    assert.deepEqual([asked.side, asked.host, asked.unanswered === true], [undefined, undefined, !own], JSON.stringify({ side: asked.side, host: asked.host, unanswered: asked.unanswered }));
    assert.ok(asked.outputShare, 'sized to its share either way');
  }
});

// agy sums its conversation up by the prompt its last answer reported, and its own figure for a full one is far past a
// smaller window: from AGY_SUMMARY_SHARE of the session's window it is told a full count (toldFull).
const toldOf = (text) => text.split(/(?:\r?\n){2}/).filter(Boolean).map((event) => JSON.parse(event.replace(/^data: /, '')).usageMetadata).filter(Boolean);

test("from its part of the session's window an answer tells agy a full count; below it, without a window and in what is booked, the provider's stands", async (t) => {
  let prompt = 0;
  const usage = () => ({ promptTokenCount: prompt, cachedContentTokenCount: Math.floor(prompt / 2), candidatesTokenCount: 80, thoughtsTokenCount: 20, totalTokenCount: prompt + 100 });
  for (const contextWindow of [100_000, 200_000, undefined]) {
    const { post, turn, ends } = await started(t, { origin: { usage }, contextWindow });
    for (prompt of [54_999, 55_000, 109_999, 110_000]) {
      const [told] = toldOf((await post(turn, agyBody())).text);
      const full = contextWindow !== undefined && prompt === (contextWindow === 100_000 ? 55_000 : 110_000);
      if (contextWindow === 100_000 && prompt > 55_000) continue;
      assert.deepEqual(told, full ? { ...usage(), promptTokenCount: 524_288, totalTokenCount: 524_388 } : usage(), `${prompt} of ${contextWindow}`);
    }
    assert.deepEqual(ends.map((each) => [each.input, each.cacheRead, each.output]), [[27_500, 27_499, 100], [27_500, 27_500, 100], [55_000, 54_999, 100], [55_000, 55_000, 100]], 'booked as counted');
  }
});

test('an answer that is no stream passes as it came', async (t) => {
  const usage = { promptTokenCount: 90_000, candidatesTokenCount: 80, thoughtsTokenCount: 20 };
  const { post } = await started(t, { origin: { usage }, contextWindow: 100_000 });
  const { status, text } = await post(`/v1beta/models/${MODEL}:generateContent`, agyBody());
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(text).usageMetadata, usage);
});

test('every piece of one answer is told alike; after a summary agy is told again only a stretch further on', () => {
  const next = toldFull(100_000);
  const piece = (prompt, finishReason) => JSON.stringify({ candidates: finishReason ? [{ finishReason }] : [], usageMetadata: { promptTokenCount: prompt, totalTokenCount: prompt } });
  /** Whether an answer of these pieces is told full, the same for each. */
  const read = (summary, prompts) => {
    const change = next(summary);
    const told = prompts.map((prompt) => (change(piece(prompt)) === undefined ? prompt : JSON.parse(change(piece(prompt))).usageMetadata.promptTokenCount));
    assert.equal(new Set(told.map((each) => each === 524_288)).size, 1, 'alike');
    return told[0] === 524_288;
  };
  const answer = (...prompts) => read(false, prompts);
  /** A summary's answer, its finish in the piece with its count or in one of its own; `null`: it broke off before. */
  const summary = (prompt, finish = 'with') => {
    const change = next(true);
    const pieces = finish === 'with' ? [piece(prompt, 'STOP')] : finish === null ? [piece(prompt)] : [piece(prompt), '{"candidates":[{"finishReason":"STOP"}]}'];
    assert.deepEqual(pieces.map((each) => change(each)), pieces.map(() => undefined), "a summary's own answer is told as counted");
  };
  assert.equal(next()('{"candidates":[]}'), undefined);
  assert.equal(next()('data that is no JSON "promptTokenCount"'), undefined);
  assert.equal(answer(54_000, 56_000), false, 'its first count says which');
  assert.equal(answer(60_000, 60_000, 60_010), true);
  assert.equal(answer(61_000), true, 'and each step until agy asks for its summary: a stopped one may not have reached it');
  assert.equal(answer(62_000), true);
  summary(62_500);
  assert.equal(answer(20_000), false, 'summed up');
  assert.equal(answer(56_000), true, 'and again when it has filled');
  // One that broke off made none: the next step is told again, and the summary after it counts.
  summary(57_000, null);
  assert.equal(answer(58_000), true);
  // Left large by its summary: told a stretch of the window further on.
  summary(70_000, 'apart');
  assert.deepEqual([50_000, 62_499, 62_500].map((prompt) => answer(prompt)), [false, false, true]);
  // One that won next to nothing is not asked for again, until the conversation is below its line once more.
  summary(80_000);
  assert.deepEqual([72_000, 90_000, 120_000, 40_000, 56_000].map((prompt) => answer(prompt)), [false, false, false, false, true]);
  // What asks for one after an answer that was not told full is a step like any other.
  assert.equal(answer(40_000), false);
  assert.equal(read(true, [56_000]), true);
  assert.equal(answer(57_000), true, 'and it moved no line');
  assert.equal(answer(600_000), false, 'past its own figure agy needs no telling');
  // A process's first request may be the summary the one before it was told to ask for.
  const later = toldFull(100_000);
  assert.equal(later(true)(piece(70_000, 'STOP')), undefined);
  assert.equal(later()(piece(69_000)), undefined, 'which won nothing');
});

/** The Gemini policy's proxy before a provider that writes `pieces(n)` for its nth request, each piece apart, then ends or
 *  (`{ error }`) breaks off: what agy gets of each request, and what the host is told of it. */
async function piecewise(t, contextWindow, pieces) {
  let n = 0;
  const told = [];
  const fetch = async () => {
    const list = pieces(++n);
    return new Response(new ReadableStream({
      async start(c) {
        for (const each of list) {
          await new Promise((resolve) => setImmediate(resolve));
          if (each.error) return c.error(new Error(each.error));
          c.enqueue(new TextEncoder().encode(each));
        }
        c.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const proxy = await startModelProxy({ policy: geminiPolicy({ model: MODEL, tools: ['echo'], ...(contextWindow ? { contextWindow } : {}) }), model: MODEL, origin: 'https://provider.invalid', credential: () => PROVIDER_KEY, price, log: () => {}, hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, { end }) => { told.push({ usage, end }); } }, fetch }, 'the-run-key');
  t.after(() => proxy.close());
  const ask = async (body = agyBody()) => {
    const res = await globalThis.fetch(`${proxy.url}/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': proxy.key }, body: JSON.stringify(body) });
    let text = '';
    try {
      for await (const chunk of res.body) text += Buffer.from(chunk).toString();
    } catch { /* The answer broke off. */ }
    return text;
  };
  return { ask, told };
}
const said = (text, prompt, finishReason) => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }], ...(prompt ? { usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: 5, totalTokenCount: prompt + 5 } } : {}) })}`;
const dataOf = (text) => text.split(/\r?\n/).filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));

test("an answer's last event reaches agy whatever line end follows it, below its line and past it", async (t) => {
  const error = 'data: {"error":{"code":503,"message":"overloaded","status":"UNAVAILABLE"}}';
  for (const prompt of [1_000, 60_000]) for (const [how, last, ends] of [
    ['no line end', said('two', prompt, 'STOP'), ['']],
    ['one line feed', said('two', prompt, 'STOP'), ['\n']],
    ['a CRLF split between two pieces', said('two', prompt, 'STOP'), ['\r', '\n']],
    ['a CRLF CRLF split between two pieces', said('two', prompt, 'STOP'), ['\r\n\r', '\n']],
    ['an error event with no line end', error, ['']],
    ['an error event and one line feed', error, ['\n']],
  ]) {
    const got = [];
    for (const contextWindow of [undefined, 100_000]) {
      const { ask, told } = await piecewise(t, contextWindow, () => [`${said('one', prompt)}\r\n\r\n`, last.slice(0, 20), `${last.slice(20)}${ends[0]}`, ...ends.slice(1)]);
      const events = dataOf(await ask());
      got.push({ parts: events.map((each) => each.error?.message ?? each.candidates[0].content.parts[0].text), told });
      assert.equal(events[0].usageMetadata.promptTokenCount, contextWindow && prompt === 60_000 ? 524_288 : prompt);
    }
    assert.deepEqual(got[0].parts, ['one', last === error ? 'overloaded' : 'two'], how);
    assert.deepEqual(got[1], got[0], `${how}, ${prompt}: the same events, booked the same`);
  }
});

test('an answer that breaks off once it was told full is booked as without a window, and the next message is answered', async (t) => {
  const got = [];
  for (const contextWindow of [undefined, 100_000]) {
    const { ask, told } = await piecewise(t, contextWindow, (n) => (n === 1 ? [`${said('one', 60_000)}\r\n\r\n`, said('cut', 60_000).slice(0, 40), { error: 'reset' }] : [`${said('whole', 60_100, 'STOP')}\r\n\r\n`]));
    const [first, second] = [dataOf(await ask()), dataOf(await ask())];
    assert.equal(first.length, 1, 'no half event');
    assert.deepEqual([first[0], second[0]].map((each) => each.usageMetadata.promptTokenCount), contextWindow ? [524_288, 524_288] : [60_000, 60_100]);
    assert.equal(second[0].candidates[0].content.parts[0].text, 'whole');
    got.push(told);
  }
  assert.equal(got[0].length, 2);
  assert.deepEqual(got[1], got[0]);
});

test("a summary that breaks off or is stopped after its first count leaves agy told; words a person wrote and a side call's answer move nothing", async (t) => {
  const told = async (ask, body) => dataOf(await ask(body))[0].usageMetadata.promptTokenCount === 524_288;
  const whole = (prompt) => [`${said('ok', prompt, 'STOP')}\r\n\r\n`];
  const summary = compactBody();
  {
    const { ask } = await piecewise(t, 100_000, (n) => [whole(60_000), [`${said('half', 60_500)}\r\n\r\n`, { error: 'reset' }], whole(61_000), whole(61_500), whole(20_000), whole(56_000)][n - 1]);
    assert.deepEqual([await told(ask), await told(ask, summary), await told(ask), await told(ask, summary), await told(ask), await told(ask)], [true, false, true, false, false, true]);
  }
  // A person's message in the summary's words that takes the conversation past the line: a step, told as one.
  {
    const wrote = { ...agyBody(), contents: summary.contents };
    const { ask } = await piecewise(t, 100_000, (n) => [whole(50_000), whole(61_000), whole(61_500), whole(20_000), whole(56_000)][n - 1]);
    assert.deepEqual([await told(ask), await told(ask, wrote), await told(ask, summary), await told(ask), await told(ask)], [false, true, false, false, true]);
  }
  // A side call between a summary and the next step: the step says what the summary won, which is nothing.
  {
    const side = { contents: [{ role: 'user', parts: [{ text: 'Title this.' }] }], generationConfig: { maxOutputTokens: 256 } };
    const { ask } = await piecewise(t, 100_000, (n) => [whole(60_000), whole(60_500), whole(300), whole(61_000), whole(62_000)][n - 1]);
    assert.deepEqual([await told(ask), await told(ask, summary), await told(ask, side), await told(ask), await told(ask)], [true, false, false, false, false]);
  }
});

test("an event stream's comment lines are taken out, however its pieces fall, and all else goes on byte for byte", async () => {
  const cases = [
    [': keepalive\n\n', ''],
    [': a\r\n\r\ndata: {"a":": b"}\r\n\r\n: c\r\n\r\n: d\r\n\r\ndata: é\r\n\r\n', 'data: {"a":": b"}\r\n\r\ndata: é\r\n\r\n'],
    ['event: x\n: inside\ndata: 1\n\n: before\ndata: 2\n\n\n', 'event: x\ndata: 1\n\ndata: 2\n\n\n'],
    ['data: 1\n: after\n\ndata: cut', 'data: 1\n\ndata: cut'],
  ];
  const read = async (type, bytes, size) => {
    const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, n) => bytes.subarray(n * size, (n + 1) * size));
    const body = new ReadableStream({ start: (c) => { for (const piece of pieces) c.enqueue(piece); c.close(); } });
    return (await withoutComments(async () => new Response(body, { status: 200, headers: { 'content-type': type } }))('http://x')).text();
  };
  for (const [sent, got] of cases) {
    const bytes = Buffer.from(sent);
    for (let size = 1; size <= bytes.length; size++) assert.equal(await read('text/event-stream; charset=utf-8', bytes, size), got, `${JSON.stringify(sent)} in pieces of ${size}`);
    assert.equal(await read('application/json', bytes, bytes.length), sent, 'no event stream: as it came');
  }
});

test('agy is written no comment line by its proxy, neither the proxy\'s own on a silent stream nor one the provider sent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turnOfLoop = () => new Promise((resolve) => setImmediate(resolve));
  let provider;
  const { url, headers, turn, ends } = await started(t, { fetch: async () => new Response(new ReadableStream({ start: (c) => void (provider = c) }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
  const event = (text, end = {}) => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, ...end }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } })}\r\n\r\n`;
  const [first, last] = [event('one'), event('two', { finishReason: 'STOP' })];
  const asked = fetch(`${url}${turn}`, { method: 'POST', headers: headers(), body: JSON.stringify(agyBody()) });
  let got = '';
  const read = (async () => { for await (const piece of (await asked).body.pipeThrough(new TextDecoderStream())) got += piece; })();
  const silence = async () => { for (let n = 0; n < 2; n++) { t.mock.timers.tick(KEEPALIVE_MS); for (let k = 0; k < 50; k++) await turnOfLoop(); } };
  const send = (text) => provider.enqueue(new TextEncoder().encode(text));
  while (!provider) await turnOfLoop();
  await silence();
  send(`: from the provider\n\n${first}`);
  while (!got.includes('one')) await turnOfLoop();
  await silence();
  send(last);
  provider.close();
  await read;
  assert.equal(got, first + last);
  assert.equal(ends.length, 1);
});

test('agy is the version its thresholds were measured on', () => {
  assert.equal(AGY_PIN.version, '1.5.14', 'a new agy: run test/agy-binary.test.mjs on its binary (AGENTRUN_TEST_AGY) before this line is changed. It skips without one, and says whether agy still sums a long conversation up in time (AGY_FULL, asksSummary)');
});

for (const [what, words] of [['step', 'go on'], ["conversation's summary", 'Write a continuation summary']])
  test(`a gateway's count of a ${what}'s input is no try of it: one whose answers break off is asked ${STEP_TRIES_MOST} times`, async (t) => {
    const asked = { count: 0, model: 0 };
    const broken = () => new ReadableStream({ async start(out) {
      out.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'HALF' }] } }] })}\n\n`));
      await new Promise((resolve) => setTimeout(resolve, 100));
      out.close();
    } });
    const { post, turn } = await started(t, { gateway: 'litellm', fetch: async (input) => {
      const counts = String(input).endsWith(':countTokens');
      asked[counts ? 'count' : 'model'] += 1;
      return counts ? Response.json({ totalTokens: 1_000, litellm_count_source: 'provider' }) : new Response(broken(), { headers: { 'content-type': 'text/event-stream' } });
    } });
    const body = agyBody();
    body.contents = [...body.contents, { role: 'user', parts: [{ text: words }] }];
    for (let n = 0; n < STEP_TRIES_MOST + 2; n += 1) await post(turn, body).catch(() => undefined);
    assert.deepEqual(asked, { count: STEP_TRIES_MOST, model: STEP_TRIES_MOST });
  });

test("a turn cut stays marked in the pane's words and report when asked again", async () => {
  const seen = [];
  const policy = geminiPolicy({ model: MODEL, tools: [], capCutWords: (cut) => (seen.push(cut), "cut") });
  const reply = { candidates: [{ content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "MAX_TOKENS" }] };
  const cut = { capUsd: 1, raiseToUsd: 2, limit: "turn", again: () => 3 };
  await policy.capCutAnswer(new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } }), cut,
    { path: "/generateContent", cutSaid: (value) => seen.push(value) }).text();
  assert.deepEqual(seen.map((value) => value.limit), ["turn", "turn"]);
});
