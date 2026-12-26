// A stop during our tool's call while the store is slow, or refuses the last copy, on the real pinned Grok and Muse
// (AGENTRUN_TEST_GROK names the install, AGENTRUN_TEST_MUSE the binary; skipped without them), against a fake origin on
// loopback: the next message still has the stopped turn, asked and booked once, and the run's cap goes on counting.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import nodeTest from 'node:test';
import { grokAdapter, museAdapter, SESSION_COPY_BEHIND } from '@parcha/agentrun-harness-acp';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { fakeResponses } from './fake-responses.mjs';
import { openSession, scratch, streamRecords, until } from './helpers.mjs';

const { AGENTRUN_TEST_GROK: GROK, AGENTRUN_TEST_MUSE: MUSE, PATH } = process.env;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** What each answer costs, far over the least a request needs. */
const PRICE = 1;
const shared = { price: () => PRICE, env: { PATH, LANG: 'C.UTF-8' } };
const ours = (body) => body.tools.flatMap((each) => (each.tools ?? []).map((tool) => `${each.name}.${tool.name}`)).find((name) => /slow$/.test(name));
const server = (body) => /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*slow/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
/** The first request calls our tool, each program in its own way; each after it is answered. */
const stepOf = (call) => (body, n) => (n === 1 ? call(body) : { text: `ANSWER_${n}` });
const grokStep = stepOf((body) => ({ tool: 'CallMcpTool', input: { server: server(body), toolName: 'slow', description: 'Run it', arguments: {} } }));
const museStep = stepOf((body) => ({ call: ours(body), args: {} }));
const HARNESSES = [
  ['Grok', GROK, 'anthropic-messages', () => fakeAnthropic({ step: grokStep }), (origin) => origin.messages(), (rest) => grokAdapter({ ...shared, ...rest, binary: join(GROK, 'grok'), runtime: join(GROK, 'runtime'), model: 'grok-4.7' })],
  ['Muse', MUSE, 'openai-responses', () => fakeResponses({ step: museStep }), (origin) => origin.responses(), (rest) => museAdapter({ ...shared, ...rest, binary: MUSE, model: 'muse-spark-1.3' })],
];

for (const [name, installed, api, serve, asked, adapterOf] of HARNESSES) {
  for (const [how, at, loads] of [
    ['a store slow at the stop', { ms: 1_100 }, true],
    ['a last copy the store refuses', { refuse: true }, false],
  ]) {
    nodeTest(`${name}: ${how}: the next message ${loads ? 'loads a session' : 'starts a new session'} that knows the stopped turn, asked and booked once, and a cap with no room for it sends nothing`, { skip: installed ? false : `no install of ${name} is named`, timeout: 110_000 }, async (t) => {
      const origin = await serve();
      t.after(() => origin.close());
      const store = memorySessionStore();
      const logs = [];
      let cap = 100;
      let calls = 0;
      const slow = { name: 'slow', description: 'Runs until it is told to stop.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: (_args, context) => (calls++, new Promise((_, reject) => context.signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))) };
      const open = async (away) => {
        const inner = await store.open('s1');
        const append = async (records) => {
          if (away?.on) await wait(at.ms ?? 0);
          if (away?.on && at.refuse && JSON.stringify(records).includes('acp.state')) throw new Error('the store is away');
          return inner.append(records);
        };
        const writer = new Proxy(inner, { get: (of, key) => (key === 'append' ? append : typeof of[key] === 'function' ? of[key].bind(of) : of[key]) });
        const booked = [];
        const port = await modelPortFor(writer, {
          key: 's1',
          onEvent: (event) => { if (event.type === 'request_end') booked.push(event.usage); },
          beforeRequest: beforeRequestOf({ capUsd: () => cap, modelOf: (id) => ({ id, api, price: { input: 1, output: 5, cacheRead: 0.1 }, outputCeiling: 32_000, reasoning: true }) }),
        });
        const adapter = adapterOf({ provider: { origin: origin.url, credential: () => 'not-a-secret' }, sessionsDir: join(scratch(), 'sessions'), log: (message) => logs.push(message) });
        const { session, events } = await openSession(t, undefined, { adapter, store, writer, models: port.models, gate: async () => 'allow', tools: [slow] });
        return { session, events, booked, port };
      };
      const away = { on: false };
      const first = await open(away);
      await first.session.send('Remember the word PELICAN. Then call slow.');
      first.session.turnEnd().catch(() => undefined);
      await until(() => calls === 1, 'the call', 40_000);
      away.on = true;
      await first.session.interrupt();
      away.on = false;
      if (first.session.state === 'open_turn') await first.session.settleOpenTurn();
      await first.session.close();
      const before = asked(origin).length;

      // The first turn's cost still counts: a cap just over it has no room, and one with that much more has.
      cap = PRICE + 0.001;
      const broke = await open();
      await broke.session.send('What was the word?');
      await broke.session.turnEnd().catch(() => undefined);
      await broke.session.close();
      assert.equal(asked(origin).length, before, 'refused before anything is sent, whatever session it starts');
      assert.deepEqual(broke.booked.filter(({ usd }) => usd !== 0), [], 'and nothing is booked for it');
      assert.equal(broke.events.some((event) => event.type === 'notice' && event.text === SESSION_COPY_BEHIND), !loads, 'the person is told of a new session');

      cap = 2 * PRICE;
      logs.length = 0;
      const next = await open();
      await next.session.send('What was the word, again?');
      const end = await next.session.turnEnd();
      await next.session.close();
      assert.equal(end.status, 'completed', end.error);
      const sent = asked(origin).slice(before).map((request) => JSON.stringify(request.body));
      t.diagnostic(`${name}, ${how}: requests ${before} + ${sent.length}, booked ${first.booked.length} + ${next.booked.length}, at a cap with no room ${JSON.stringify(broke.booked.map(({ usd }) => usd))}, sessions ${new Set((await streamRecords(store, 'acp.session')).map((r) => r.sessionId)).size}, log ${JSON.stringify(logs.filter((line) => /older|session is open|did not load/.test(line)))}`);
      assert.equal(sent.length, 1, 'asked once');
      assert.equal(next.booked.length, 1, 'booked once');
      assert.equal(sent[0].split('Remember the word PELICAN').length - 1, 1, 'the stopped message, once');
      assert.equal(sent[0].split('What was the word, again?').length - 1, 1, 'the new message, once');
      assert.equal(calls, 1, 'the stopped call never ran again');
      assert.equal([...first.booked, ...next.booked].reduce((sum, usage) => sum + usage.usd, 0), 2 * PRICE, 'the cost goes on');
    });
  }
}
