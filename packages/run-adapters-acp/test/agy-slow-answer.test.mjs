// A model that goes silent inside an answer, under the real agy (AGENTRUN_TEST_AGY names its binary; unset, the rows skip),
// against a fake Gemini API. The waits are real, up to 4 minutes: AGENTRUN_TEST_SILENT=1 runs them.
//   unshare -rn sh -c 'ip link set lo up && AGENTRUN_TEST_SILENT=1 AGENTRUN_TEST_AGY=<binary> node --test test/agy-slow-answer.test.mjs'
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { AGY_MODELS, agyAdapter } from '@parcha/agentrun-harness-acp';
import { openSession, scratch } from './helpers.mjs';

const { AGENTRUN_TEST_AGY: AGY, AGENTRUN_TEST_SILENT: SILENT } = process.env;
const skip = !AGY ? 'AGENTRUN_TEST_AGY names no binary' : SILENT === '1' ? false : 'AGENTRUN_TEST_SILENT=1 runs it: its waits are real';
const event = (parts, finishReason) => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 5, totalTokenCount: 1005 } })}\r\n\r\n`;
const THOUGHT = event([{ text: 'a thought ', thought: true }]);
const HALF = event([{ text: 'HALF ' }]);
const REST = event([{ text: 'THE_REST' }], 'STOP');
/** A call of our tool, by the name agy gives it. */
const call = ({ tools }) => event([{ functionCall: { name: tools.flatMap((each) => each.functionDeclarations ?? []).find(({ name }) => /echo$/.test(name)).name, args: { text: 'x', toolSummary: 'Echo' } } }], 'STOP');

/** A session whose nth turn's request `steps(n)` answers: pieces to write, and seconds to wait. */
async function run(t, steps, during) {
  let asked = 0;
  let ran = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST' || !JSON.parse(raw).tools) return void res.writeHead(403).end();
    const plan = steps(++asked, JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    for (const step of plan) typeof step === 'number' ? await wait(step * 1000, undefined, { ref: false }) : res.write(step);
    if (typeof plan.at(-1) === 'string') res.end();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => (server.closeAllConnections(), server.close()));
  const adapter = agyAdapter({ binary: AGY, model: AGY_MODELS[0], provider: { origin: `http://127.0.0.1:${server.address().port}`, credential: () => 'provider-key-no-agent-holds' }, price: () => 0.001, sessionsDir: join(scratch(), 'sessions'), env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } });
  const booked = [];
  const models = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async (...args) => void booked.push(args) };
  const echo = { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, replay: 'never', call: async () => (ran++, { text: 'ECHOED' }) };
  const { session, events } = await openSession(t, undefined, { adapter, models, tools: [echo], gate: async () => 'allow' });
  await session.send('FIRST');
  await during?.(session);
  const end = await session.turnEnd();
  const next = during && (await session.send('NEXT'), await session.turnEnd());
  const text = events.filter((each) => each.type === 'text').map((each) => each.delta).join('');
  t.diagnostic(`${asked} asked, ${booked.length} booked, ${ran} ran, ${end.status} ${end.error ?? ''} ${JSON.stringify(text)}`);
  return { asked, ran, booked, end, next, text };
}

describe('the real agy and a model silent inside its answer', { concurrency: true, skip }, () => {
  for (const [what, seconds, pieces] of [['before its first event', 90, []], ['after a thought', 90, [THOUGHT]], ['after a thought', 200, [THOUGHT]], ['after words', 90, [HALF]]])
    test(`${seconds} s ${what}, then the rest: one request, and the whole answer`, async (t) => {
      const { asked, booked, end, text } = await run(t, () => [...pieces, seconds, REST]);
      assert.deepEqual([asked, booked.length, end.status, end.error], [1, 1, 'completed', undefined]);
      assert.equal(text, pieces.includes(HALF) ? 'HALF THE_REST' : 'THE_REST');
    });

  test('comment lines from the model\'s side, before the first event and between two: none reaches agy, and the answer is whole', async (t) => {
    const { asked, booked, end, text } = await run(t, () => [': hold\n\n', 1, ': hold\r\n\r\n', THOUGHT, ': ho', 1, 'ld\r\n\r\n', HALF, ': hold\r\n', REST]);
    assert.deepEqual([asked, booked.length, end.status, text], [1, 1, 'completed', 'HALF THE_REST']);
  });

  test('90 s inside a call\'s event, then its rest: the tool runs once and the turn goes on', async (t) => {
    const { asked, ran, end, text } = await run(t, (n, body) => (n === 1 ? [call(body).slice(0, 60), 90, call(body).slice(60)] : [REST]));
    assert.deepEqual([asked, ran, end.status, text], [2, 1, 'completed', 'THE_REST']);
  });

  test('a stop 75 s into the silence: the request is ended, none follows, and the next message is answered', async (t) => {
    const { asked, end, next } = await run(t, (n) => (n === 1 ? [THOUGHT, 600] : [REST]), async (session) => {
      await wait(75_000);
      await session.interrupt();
    });
    assert.deepEqual([asked, end.status, next.status], [2, 'interrupted', 'completed']);
  });

  test('90 s after a thought, then a call: the tool runs once and the turn goes on', async (t) => {
    const { asked, ran, end, text } = await run(t, (n, body) => (n === 1 ? [THOUGHT, 90, call(body)] : [REST]));
    assert.deepEqual([asked, ran, end.status, text], [2, 1, 'completed', 'THE_REST']);
  });

  test('silence for good after a thought: one request, stopped at the bound, and the run ends in our words', async (t) => {
    const { asked, booked, end } = await run(t, () => [THOUGHT, 600]);
    assert.deepEqual([asked, booked.length, end.status], [1, 1, 'failed']);
    assert.match(end.error, /the model sent nothing for 240 s, so the request was stopped/);
  });
});
