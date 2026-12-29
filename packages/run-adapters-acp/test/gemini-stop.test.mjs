// What a stopped agy request counts (a person's Esc, a stop): Gemini says its usage only once a candidate finished, so a
// stop has none, and the model proxy counts what streamed and the thinking budget that never did. What streamed is the
// parts' content (text, thought summaries, function calls), never Gemini's framing around each piece (its candidate,
// usage and model fields, many times the text's bytes); the thinking it was not shown is its output bound, which the
// proxy counts at most at a Gemini model's speed (GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST) for the time it was open, and only
// while none of its content streamed: once some did, the stop counts that content.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { agyToolName, GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST, geminiPolicy, interruptedReplies } from '@parcha/agentrun-harness-acp';

const MODEL = 'gemini-4-neon';
const KEY = 'session-key-for-tests';
const decl = (name) => ({ name, description: `${name}.`, parameters: { type: 'OBJECT', properties: {} } });
const body = (thinkingConfig = { thinkingLevel: 'HIGH', includeThoughts: true }) => ({
  contents: [{ role: 'user', parts: [{ text: 'Write a long essay.' }] }],
  systemInstruction: { parts: [{ text: 'You are agy.' }] },
  generationConfig: { maxOutputTokens: 65_535, thinkingConfig },
  tools: [{ functionDeclarations: [decl(agyToolName('echo', 'agentrun'))] }],
});
/** One Gemini stream event: a candidate's parts, with the usage and model fields Gemini writes on every piece. */
const frame = (parts) => `data: ${JSON.stringify({ candidates: [{ content: { parts, role: 'model' }, index: 0 }], usageMetadata: { promptTokenCount: 4_000, candidatesTokenCount: 12, totalTokenCount: 4_012, thoughtsTokenCount: 300 }, modelVersion: MODEL, responseId: 'resp-0123456789abcdef' })}\r\n\r\n`;

test("the Gemini policy reads each event's content (text, thoughts, a function call's JSON) and its thoughts, never the framing, says the thinking budget a body leaves unshown, and states a Gemini model's speed", () => {
  const policy = geminiPolicy({ model: MODEL, tools: ['echo'] });
  const call = { name: 'mcp_agentrun_echo', args: { text: 'hé' } };
  const event = frame([{ text: 'Weighing it é', thought: true }, { text: 'The answer ✓' }, { functionCall: call }]);
  assert.equal(policy.contentBytesOf(event), Buffer.byteLength('Weighing it é') + Buffer.byteLength('The answer ✓') + Buffer.byteLength(JSON.stringify(call)));
  assert.equal(policy.reasoningBytesOf(event), Buffer.byteLength('Weighing it é'));
  assert.equal(policy.contentBytesOf(`data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 1 } })}\r\n\r\n`), 0, 'usage alone is no content');
  assert.equal(policy.contentBytesOf('data: not json\r\n\r\n'), 0);
  assert.equal(policy.reasoningHidden(body()), 65_535, 'a model that thinks at a level: its output bound');
  const unconfigured = body();
  delete unconfigured.generationConfig.thinkingConfig;
  assert.equal(policy.reasoningHidden(unconfigured), 65_535, 'no thinking config: Gemini thinks by default');
  assert.equal(policy.reasoningHidden(body({ thinkingBudget: 2_000 })), 2_000, 'a budget: that budget');
  assert.equal(policy.reasoningHidden(body({ thinkingBudget: 0 })), 0, 'thinking off: none');
  assert.equal(GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST, 1_000);
  assert.equal(policy.outputTokensPerSecondMost(body()), GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST, "a Gemini model's speed");
});

/** An agy request streamed up to `stream`, its client gone `atMs` after the request left (the proxy's clock, moved on by
 *  the test): what the proxy tells the host, and how it ended. */
async function escAt(t, stream, atMs, more = {}) {
  let now = 1_000_000;
  const holding = async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const p = await startModelProxy({ policy: geminiPolicy({ model: MODEL, tools: ['echo'], ...more }), model: MODEL, origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, now: () => now, log: () => {}, hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: holding }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY } }, (res) => {
      let read = 0;
      res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream.replaceAll("\r\n", "\n"))) { now += atMs; req.destroy(); resolve(); } });
      res.on('error', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify(body()));
  });
  return done;
}

// Gemini 4 Neon at $3 a million input tokens and $15 a million output tokens, its 4,000 input tokens, and the stop's
// 1,024-token allowance, within its 65,535 (the kernel's stoppedPrice, as serve's cap gives it).
const stoppedUsd = (tokens) => 4_000 * 3 / 1e6 + Math.min(65_535, tokens + 1_024) * 15 / 1e6;

// A dogfood run's figures: agy stopped 6 s and 14 s in, after its thought summary and its text began, booked $0.26 and
// $0.31 where a whole turn cost $0.008: the time it was open at a Gemini model's speed, booked as the price.
for (const atMs of [6_000, 14_000]) {
  test(`an agy request stopped ${atMs / 1000} s in, after its thought summary and text streamed, counts the content it streamed (not Gemini's frames) and nothing of the time it was open: cents`, { timeout: 30_000 }, async (t) => {
    const pieces = Array.from({ length: 40 }, (_, i) => `word${String(i).padStart(2, '0')} `);
    const stream = frame([{ text: 'Planning the essay.', thought: true }]) + pieces.map((text) => frame([{ text }])).join('');
    const { usage, ended } = await escAt(t, stream, atMs);
    const content = Buffer.byteLength('Planning the essay.') + pieces.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    assert.ok(Buffer.byteLength(stream) > content * 10, `setup: the frames are many times their text: ${Buffer.byteLength(stream)} bytes for ${content}`);
    assert.equal(ended.end, 'stopped', JSON.stringify(ended));
    assert.equal(usage.stoppedAfterBytes, content, `what streamed is its content: ${JSON.stringify(usage)}`);
    assert.equal(ended.streamedTokens, content, `its content, and nothing of ${atMs / 1000} s at a Gemini model's speed: ${JSON.stringify(ended)}`);
    assert.ok(stoppedUsd(ended.streamedTokens) < 0.05, `cents: $${stoppedUsd(ended.streamedTokens)}`);
  });
}

test("an agy request stopped 6 s in with none of its content streamed (thinking it never showed) counts the unshown thinking at most a Gemini model's speed for the time it was open, never its 65,535 budget", { timeout: 30_000 }, async (t) => {
  // Gemini's first frame says its usage and no part yet.
  const stream = `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 4_000, totalTokenCount: 4_000 }, modelVersion: MODEL, responseId: 'resp-0123456789abcdef' })}\r\n\r\n`;
  const { usage, ended } = await escAt(t, stream, 6_000);
  assert.equal(ended.end, 'stopped', JSON.stringify(ended));
  assert.equal(usage.stoppedAfterBytes, 0);
  assert.equal(ended.streamedTokens, Math.ceil((GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST * 6_001) / 1000), `6 s, and the millisecond the clock rounds off, at 1,000 a second: ${JSON.stringify(ended)}`);
});

// Both at once, on the proxy agy runs behind (its policy with the replies it keeps, its fetch the keeper's): a stopped
// request counts the content it streamed, and the reply agy cut off goes back into its next request as the model's turn.
test("an agy request stopped part way counts its streamed content, and the reply it cut off is the model's turn in agy's next request", { timeout: 30_000 }, async (t) => {
  const pieces = Array.from({ length: 20 }, (_, i) => `line${String(i).padStart(2, '0')} `);
  const stream = frame([{ text: 'Planning.', thought: true }]) + pieces.map((text) => frame([{ text }])).join('');
  const sent = [];
  const upstream = async (_url, init) => {
    sent.push(JSON.parse(String(init.body)));
    if (sent.length > 1) return new Response(frame([{ text: 'Done.' }]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    return new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const replies = interruptedReplies();
  const booked = [];
  const p = await startModelProxy({ policy: geminiPolicy({ model: MODEL, tools: ['echo'], replies }), model: MODEL, origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, log: () => {}, hooks: { beforeRequest: async () => ({ turn: booked.length + 1 }), afterRequest: async (usage, _ticket, ended) => void booked.push({ usage, ended }) }, fetch: replies.fetch(upstream) }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const ask = (asked, stopAt) => new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY } }, (res) => {
      let read = 0;
      res.on('data', (chunk) => { read += chunk.length; if (stopAt && read >= stopAt) setTimeout(() => { req.destroy(); resolve(); }, 300); });
      res.on('end', resolve);
      res.on('error', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify(asked));
  });
  const first = body();
  await ask(first, Buffer.byteLength(stream));
  for (const end = Date.now() + 10_000; booked.length < 1; await new Promise((resolve) => setTimeout(resolve, 5))) if (Date.now() > end) throw new Error('the stop was not booked');
  const content = Buffer.byteLength('Planning.') + pieces.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.equal(booked[0].ended.end, 'stopped', JSON.stringify(booked[0].ended));
  assert.equal(booked[0].usage.stoppedAfterBytes, content, `what streamed is its content, not its frames: ${JSON.stringify(booked[0].usage)}`);
  // agy's next request leaves its cut reply out: the person's next words right after the words before.
  await ask({ ...first, contents: [...first.contents, { role: 'user', parts: [{ text: 'Go on.' }] }] });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].contents.map((c) => c.role), ['user', 'model', 'user'], JSON.stringify(sent[1].contents));
  assert.equal(sent[1].contents[1].parts[0].text, pieces.join(''), 'the text it streamed, never its thought');
});

// A long agy session on a Gemini route that says its usage on every piece: a stop prices its input by the last
// usageMetadata it read (the prompt less what was read from the cache, and that), never its whole input bound uncached.
test("an agy request stopped part way says the input its last usageMetadata reported: the prompt less the cache it read, and that", { timeout: 30_000 }, async (t) => {
  const cachedFrame = (parts) => `data: ${JSON.stringify({ candidates: [{ content: { parts, role: 'model' }, index: 0 }], usageMetadata: { promptTokenCount: 101_200, cachedContentTokenCount: 100_000, candidatesTokenCount: 12, totalTokenCount: 101_212 }, modelVersion: MODEL, responseId: 'resp-0123456789abcdef' })}\r\n\r\n`;
  const stream = cachedFrame([{ text: 'Planning.', thought: true }]) + cachedFrame([{ text: 'The essay begins.' }]);
  // The same where agy is told its conversation is full (toldFull): the provider's count is what a stop reads.
  for (const more of [{}, { contextWindow: 128_000 }]) assert.deepEqual((await escAt(t, stream, 3_000, more)).ended, { end: 'stopped', streamedTokens: Buffer.byteLength('Planning.') + Buffer.byteLength('The essay begins.'), writtenTokens: 7, input: { input: 1_200, cacheRead: 100_000 } });
});

test("an agy request through a gateway's translation, whose pieces say no usage until its end, says no input: priced by its bound", { timeout: 30_000 }, async (t) => {
  const bare = (parts) => `data: ${JSON.stringify({ candidates: [{ content: { parts, role: 'model' }, index: 0 }], modelVersion: MODEL })}\r\n\r\n`;
  const { ended } = await escAt(t, bare([{ text: 'The essay begins.' }]), 3_000);
  assert.deepEqual(ended, { end: 'stopped', streamedTokens: Buffer.byteLength('The essay begins.'), writtenTokens: 4 });
});

test("the input a usageMetadata reports, read by the Gemini policy: a cache count that is not a count makes the reading none, never 0", async () => {
  const { geminiInputRead } = await import('../dist/host/gemini-proxy.js');
  const piece = (usageMetadata) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'x' }], role: 'model' }, index: 0 }], usageMetadata, modelVersion: MODEL })}\r\n\r\n`;
  assert.deepEqual(geminiInputRead(piece({ promptTokenCount: 101_200, cachedContentTokenCount: 100_000 })), { input: 1_200, cacheRead: 100_000 });
  assert.deepEqual(geminiInputRead(piece({ promptTokenCount: 4_000 })), { input: 4_000, cacheRead: 0 }, 'no cache count: none cached');
  for (const bad of [1.5, -1, '100000']) assert.equal(geminiInputRead(piece({ promptTokenCount: 101_200, cachedContentTokenCount: bad })), undefined, `cached ${JSON.stringify(bad)}`);
  assert.equal(geminiInputRead(piece({ promptTokenCount: 0 })), undefined, 'no prompt counted: none');
});
