// Muse Code 1.5.1 itself as an AgentRun harness: the pinned binary, the shipped recipe and Muse's proxy, on the session's
// booking, against a fake Responses origin on loopback (test/fake-responses.mjs). No real model, no spend. The binary is
// the one AGENTRUN_TEST_MUSE names, and nothing else; without it the test skips and says why. Nothing it does needs a
// network but loopback, so it runs under `unshare -rn` with loopback up.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { MUSE_SIDE_LOGGED, museAdapter } from '@parcha/agentrun-harness-acp';
import { fakeResponses } from './fake-responses.mjs';
import { openSession, scratch } from './helpers.mjs';

const MUSE = process.env.AGENTRUN_TEST_MUSE;
const skip = MUSE ? false : 'AGENTRUN_TEST_MUSE is not set: it names the Muse 1.5.1 binary this test runs';
const test = (name, fn) => nodeTest(name, { skip, timeout: 180_000 }, fn);
const PROVIDER_KEY = 'provider-key-muse-never-holds';
/** The environment a host passes: the allowlist's names, and what must never reach the agent. */
const HOST_ENV = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOST_CANARY: 'never-inherited', META_API_KEY: 'not-a-secret' };

test("one turn with one call of our tool: Muse asks by the call's id, the tie allows it, the bridge asks the gate, and the model's two steps alone reach the origin, through the proxy, booked", async (t) => {
  const origin = await fakeResponses();
  t.after(() => origin.close());
  const echoed = [];
  const echo = { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, replay: 'never', call: async (args) => (echoed.push(args), { text: `ECHO:${args.text}` }) };
  const logs = [];
  const asked = [];
  const booked = [];
  const adapter = museAdapter({ binary: MUSE, model: 'muse-spark-1.3', provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price: () => 0.001, sessionsDir: join(scratch(), 'sessions'), env: HOST_ENV, log: (message, fields) => logs.push({ message, ...(fields ?? {}) }) });
  const models = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async (...args) => void booked.push(args) };
  const { session, events } = await openSession(t, undefined, { adapter, models, tools: [echo], gate: async (call) => (asked.push(call.tool), 'allow') });
  await session.send('CALL_ECHO now');
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed', end.error);
  assert.deepEqual(echoed, [{ text: 'hello from the fake model' }]);
  assert.deepEqual(asked, ['echo'], 'the gate is asked once, by the bridge');
  assert.equal(logs.filter((l) => l.message === 'acp: the agent asked permission').length, 1, "Muse asked once, by the call's id");
  assert.match(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), /TOOL_RESULT_SEEN: .*ECHO:hello from the fake model/);
  assert.equal(origin.requests.length, 2, 'two main steps, and nothing else: no judge, no reminder, no models list');
  // Counted at the proxy too: a side call is answered 400 there and never reaches the origin.
  assert.deepEqual(logs.filter((l) => l.message === MUSE_SIDE_LOGGED), [], 'no judge or reminder asked at the proxy');
  for (const step of origin.responses()) {
    assert.equal(step.headers.authorization, `Bearer ${PROVIDER_KEY}`);
    assert.equal(step.headers['x-tbh-agent-role'], undefined, 'its own headers stay at the proxy');
    assert.equal(step.body.model, 'muse-spark-1.3');
    assert.equal(step.body.store, false);
    assert.deepEqual(step.body.tools.map((ns) => [ns.type, ns.tools.map((tool) => tool.name)]), [['namespace', ['echo']]], 'our tools alone');
    assert.match(step.body.tools[0].name, /^mcp__ar[0-9a-f]{6}$/, "this start's own server name");
  }
  assert.equal(booked.length, 2, 'each step booked');
});
