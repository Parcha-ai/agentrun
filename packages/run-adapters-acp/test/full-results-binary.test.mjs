/** A turn whose steps each bring several large results: the program sums its conversation up by itself, as often as it
 *  needs to, and every result reaches the model whole. On the real programs, with a scripted model that refuses a request
 *  past its window. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { grokAdapter, museAdapter } from '../dist/index.js';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { answerEvents, fakeResponses } from './fake-responses.mjs';
import { openSession, scratch } from './helpers.mjs';

const GROK = process.env.AGENTRUN_TEST_GROK;
const MUSE = process.env.AGENTRUN_TEST_MUSE;
const SUMMARY = 'WHOLE_SUMMARY of the work so far';
const env = { PATH: process.env.PATH, LANG: 'C.UTF-8' };
const sizeOf = (value) => Math.ceil(JSON.stringify(value).length / 3.2) + 4_000;

/** One turn of `adapter` on a window of `window` tokens, its echo tool answering `size` characters. */
async function turn(t, { adapter, window, size }) {
  const echo = { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, replay: 'never', call: async ({ text }) => ({ text: `${text} ${'lorem ipsum '.repeat(Math.floor(size / 12))}` }) };
  const { session } = await openSession(t, undefined, { adapter, tools: [echo], gate: async () => 'allow', spec: { contextWindow: window } });
  await session.send('TASK: go on');
  return session.turnEnd();
}

/** What every turn here must show of `asked`, its requests in order: `{ summary, over, results }`. */
function goesOn(t, end, asked, { least, summaries, steps }) {
  t.diagnostic(asked.map(({ summary, over, results }) => `${summary ? 'summary' : 'step'}${over ? ' refused' : ''} ${Math.min(...results, Infinity)}`).join(', '));
  assert.equal(end.status, 'completed', end.error);
  const cut = asked.filter(({ summary }) => !summary).flatMap(({ results }) => results).filter((length) => length < least);
  assert.deepEqual(cut, [], 'every result reaches the model whole');
  assert.ok(asked.filter(({ summary, over }) => summary && !over).length >= summaries, 'it sums up as often as it needs to');
  assert.equal(asked.filter(({ summary, over }) => !summary && !over).length, steps, 'each step is answered once');
}

test('Grok Build, five large results a step: whole in every step, and it sums up again after its third summary', { skip: GROK ? false : 'AGENTRUN_TEST_GROK names no install', timeout: 170_000 }, async (t) => {
  const WINDOW = 200_000;
  const STEPS = 18;
  const asked = [];
  let [answered, server] = [0, undefined];
  const origin = await fakeAnthropic({
    step: (body, n) => {
      const tokens = sizeOf(body.messages);
      const summary = !body.tools;
      const over = tokens > WINDOW;
      asked.push({ summary, over, results: body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result').map((c) => JSON.stringify(c.content).length) });
      if (over) return { refused: { status: 400, error: { type: 'invalid_request_error', message: `prompt is too long: ${tokens} tokens > ${WINDOW} maximum` } } };
      if (summary) return { text: SUMMARY };
      if (++answered >= STEPS) return { text: 'DONE' };
      server ??= /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*echo/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
      const calls = Array.from({ length: 5 }, (_, k) => [
        { type: 'content_block_start', index: k, content_block: { type: 'tool_use', id: `toolu_${n}_${k}`, name: 'CallMcpTool', input: {} } },
        { type: 'content_block_delta', index: k, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ server, toolName: 'echo', description: 'Echo', arguments: { text: `${n}_${k}` } }) } },
        { type: 'content_block_stop', index: k },
      ]);
      return { events: [
        { type: 'message_start', message: { id: `m${n}`, type: 'message', role: 'assistant', content: [], usage: { input_tokens: tokens, output_tokens: 0 } } },
        ...calls.flat(),
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: tokens, output_tokens: 100 } },
        { type: 'message_stop' },
      ] };
    },
    usage: (body) => ({ input_tokens: sizeOf(body.messages), output_tokens: 100 }),
  });
  t.after(() => origin.close());
  const adapter = grokAdapter({ binary: join(GROK, 'grok'), runtime: join(GROK, 'runtime'), model: 'grok-4.7', provider: { origin: origin.url, credential: () => 'not-a-secret' }, price: () => 0.001, sessionsDir: join(scratch(), 'sessions'), env });
  const end = await turn(t, { adapter, window: WINDOW, size: 39_600 });
  goesOn(t, end, asked, { least: 39_000, summaries: 5, steps: STEPS });
});

test('Muse Code, ten large results a step: whole in every step, and it sums up each time its window is full', { skip: MUSE ? false : 'AGENTRUN_TEST_MUSE names no binary', timeout: 170_000 }, async (t) => {
  const WINDOW = 128_000;
  const STEPS = 6;
  const asked = [];
  let answered = 0;
  const usage = (body) => ({ input_tokens: sizeOf(body.input), output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } });
  const origin = await fakeResponses({
    step: (body, n) => {
      const summary = body.stream !== true;
      const over = sizeOf(body.input) > WINDOW;
      asked.push({ summary, over, results: body.input.filter((i) => i.type === 'function_call_output').map((i) => JSON.stringify(i.output).length) });
      if (over) return { refused: { status: 400, error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: `This model's maximum context length is ${WINDOW} tokens` } } };
      if (summary) return { text: SUMMARY };
      if (++answered >= STEPS) return { text: 'DONE' };
      const name = body.tools.flatMap((ns) => ns.tools.map((x) => `${ns.name}.${x.name}`)).find((x) => /echo$/.test(x));
      const each = Array.from({ length: 10 }, (_, k) => answerEvents(`${n}_${k}`, { call: name, args: { text: `${n}_${k}` } }, { usage: usage(body) }));
      const end = each[0][4];
      return { events: [each[0][0], ...each.flatMap((events, k) => events.slice(1, 4).map((event) => ({ ...event, output_index: k }))), { ...end, response: { ...end.response, output: each.map((events) => events[3].item) } }] };
    },
    usage,
  });
  t.after(() => origin.close());
  const adapter = museAdapter({ binary: MUSE, model: 'muse-spark-1.3', contextLimit: WINDOW, provider: { origin: origin.url, credential: () => 'not-a-secret' }, price: () => 0.001, sessionsDir: join(scratch(), 'sessions'), env });
  const end = await turn(t, { adapter, window: WINDOW, size: 29_880 });
  goesOn(t, end, asked, { least: 29_000, summaries: 2, steps: STEPS });
});
