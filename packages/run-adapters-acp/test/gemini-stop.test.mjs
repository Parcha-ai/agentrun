// What a stopped agy request counts (a person's Esc, a stop): Gemini says its usage only once a candidate finished, so a
// stop has none, and the model proxy counts what streamed and the thinking budget that never did. What streamed is the
// parts' content (text, thought summaries, function calls), never Gemini's framing around each piece (its candidate,
// usage and model fields, many times the text's bytes); the thinking it was not shown is its output bound, which the
// proxy counts at most at a Gemini model's speed (GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST) for the time it was open.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { agyToolName, GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST, geminiPolicy } from '@parcha/agentrun-harness-acp';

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

test('an agy request stopped part way counts the content it streamed, not the bytes of Gemini\'s frames, and the unshown thinking at most a Gemini model\'s speed for the time it was open', { timeout: 30_000 }, async (t) => {
  const pieces = Array.from({ length: 40 }, (_, i) => `word${String(i).padStart(2, '0')} `);
  const stream = frame([{ text: 'Planning the essay.', thought: true }]) + pieces.map((text) => frame([{ text }])).join('');
  const holding = async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const p = await startModelProxy({ policy: geminiPolicy({ model: MODEL, tools: ['echo'] }), model: MODEL, origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, log: () => {}, hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: holding }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const started = Date.now();
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY } }, (res) => {
      let read = 0;
      res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream)) setTimeout(() => { req.destroy(); resolve(); }, 1_000); });
      res.on('error', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify(body()));
  });
  const { usage, ended } = await done;
  const openMs = Date.now() - started;
  const content = Buffer.byteLength('Planning the essay.') + pieces.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(Buffer.byteLength(stream) > content * 10, `setup: the frames are many times their text: ${Buffer.byteLength(stream)} bytes for ${content}`);
  assert.equal(ended.end, 'stopped', JSON.stringify(ended));
  assert.equal(usage.stoppedAfterBytes, content, `what streamed is its content: ${JSON.stringify(usage)}`);
  const unshown = ended.streamedTokens - content;
  assert.ok(unshown >= GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST && unshown <= Math.ceil((GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST * openMs) / 1000), `the unshown thinking, at most a Gemini model's speed for the ${openMs} ms it was open, never its 65,535 budget: ${JSON.stringify(ended)}`);
});
