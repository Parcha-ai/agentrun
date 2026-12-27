// Codex's answer to a script when its host's stream ended before the host said anything of it: the same words whether the
// host exited or runs on and answered badly. The script counts as lost with its host only once the host is known to have
// exited (SessionMachine.hostGone), and the log says so before the model can read it. No Codex binary: the harness's view of
// code mode, its log, and the model proxy's request.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { describe, test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { codeMode, LOST_STREAM } from '../dist/code-mode.js';
import { codexPolicy } from '../dist/host/policy.js';
import { LOST_IN_A_ROW, LOST_SCRIPT } from '../dist/scripts.js';

const WORDS = ['gRPC code-mode execution omitted its initial outcome', 'gRPC code-mode execution omitted its starting event'];
const line = (payload) => JSON.stringify({ type: 'response_item', payload });
const exec = (id) => line({ type: 'custom_tool_call', name: 'exec', call_id: id, input: 'text(1)' });
const answer = (id, output = WORDS[0]) => line({ type: 'custom_tool_call_output', call_id: id, output });
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Code mode over a log that keeps `records`, on a machine whose host is as `hostGone` says. */
function open({ hostGone, records = [], lines = [], flush = async () => {} } = {}) {
  const order = [];
  const failed = [];
  const machine = { ...(hostGone ? { hostGone: () => { order.push('looked'); return hostGone(); } } : {}), onUnclear: (ask) => void (machine.ask = ask), onRolloutLine: (read) => void (machine.read = read) };
  const journal = {
    append: (stream, data) => { order.push('kept'); records.push([stream, data]); },
    flush: async () => { await flush(); order.push('saved'); },
    read: async (stream) => records.filter(([s]) => s === stream).map(([, data]) => ({ data })),
    records: (stream) => records.filter(([s]) => s === stream).map(([, data]) => ({ data })),
  };
  const mode = codeMode({ ctx: {}, machine, journal, logged: new Set(), synced: async () => {}, bridge: { get: () => undefined }, log() {}, lines, rpc: () => ({ request: async () => ({}) }), guard: (p) => p, threadId: () => 't', waitMs: () => 0, declined: '', timed: false, hostFailed: (text) => failed.push(text) });
  return { mode, machine, records, order, failed, run: (id, output) => { machine.read(exec(id)); machine.read(answer(id, output)); } };
}

describe('a script whose stream the host ended with no word of it', () => {
  for (const words of WORDS) {
    test(`"${words}", the host gone: no failure, and the log says so`, async () => {
      const o = open({ hostGone: async () => true });
      o.run('a', words);
      await settled();
      assert.deepEqual([o.failed, o.records, o.order], [[], [[LOST_STREAM, { answer: 'a' }]], ['looked', 'kept', 'saved']]);
    });
  }
  for (const [what, hostGone] of [['the host runs on', async () => false], ['the look fails', async () => { throw new Error('no'); }], ['a machine that cannot tell', undefined]]) {
    test(`${what}: the turn fails, and nothing is kept`, async () => {
      const o = open({ hostGone });
      o.run('a');
      await settled();
      assert.deepEqual([o.failed.length, o.records], [1, []]);
      assert.match(o.failed[0], /omitted its initial outcome/);
    });
  }
  test('a record that could not be saved: the turn fails, and the request is not told the script was lost', async () => {
    const o = open({ hostGone: async () => true, flush: async () => { throw new Error('the log is closed'); } });
    const asked = o.machine.ask('a').catch(() => false);
    o.run('a');
    await settled();
    assert.equal(await asked, false);
    assert.equal(o.failed.length, 1);
  });
  test('the line and the model\'s request ask at once: the host is looked at once', async () => {
    const o = open({ hostGone: async () => true });
    const asked = o.machine.ask('a');
    o.run('a');
    assert.equal(await asked, true);
    await settled();
    assert.deepEqual([o.order, o.failed], [['looked', 'kept', 'saved'], []]);
  });
  for (const first of ['request', 'line']) test(`LOST_IN_A_ROW of them go on, one more fails the turn, the ${first} first`, async () => {
    const o = open({ hostGone: async () => true });
    for (let i = 0; i <= LOST_IN_A_ROW; i++) {
      assert.equal(o.failed.length, 0, `after ${i}`);
      if (first === 'request') await o.machine.ask(`c${i}`);
      o.run(`c${i}`);
      await settled();
    }
    assert.equal(o.failed.length, 1);
  });
  test('learned after its turn ended: it fails no later turn', async () => {
    const look = Promise.withResolvers();
    const o = open({ hostGone: () => look.promise });
    o.run('a');
    o.mode.turnEnded();
    look.resolve(false);
    await settled();
    assert.deepEqual(o.failed, []);
  });
  test('after a crash: the recovery goes by the record alone, never by the host there is now', async () => {
    const lines = [exec('a'), answer('a')];
    const kept = open({ hostGone: async () => false, lines, records: [[LOST_STREAM, { answer: 'a' }]] });
    assert.equal(await kept.mode.unrunInLastTurn(lines), undefined);
    assert.equal(await kept.machine.ask('a'), true);
    const none = open({ hostGone: async () => true, lines });
    assert.match(await none.mode.unrunInLastTurn(lines), /omitted its initial outcome/);
    assert.equal(await none.machine.ask('a'), false);
    assert.deepEqual([kept.order, none.order], [[], []], 'the host is not looked at');
  });
});

describe("the model's request", () => {
  const input = [{ type: 'custom_tool_call', name: 'exec', call_id: 'a', input: 'text(1)' }, { type: 'custom_tool_call_output', call_id: 'a', output: WORDS[0] }];
  const told = async (lost, items = input, context = {}) => {
    const announce = { response() {}, exec() {}, failed() {}, end() {}, ...(lost ? { lost } : {}) };
    const out = await codexPolicy({ model: 'gpt-6-sol', tools: [], announce }).apply({ model: 'gpt-6-sol', input: items, stream: true }, { path: '/v1/responses' }, context);
    return out.input.at(-1).output;
  };
  test('waits for the look, then tells of the lost script', async () => {
    const look = Promise.withResolvers();
    let sent = false;
    const asked = told(() => look.promise).then((said) => { sent = true; return said; });
    await settled();
    assert.equal(sent, false);
    look.resolve(true);
    assert.equal(await asked, LOST_SCRIPT);
  });
  for (const [what, lost] of [['a host not known to be gone', async () => false], ['a look that fails', async () => { throw new Error('no'); }], ['no one to ask', undefined]]) {
    test(`${what}: Codex's own words stay`, async () => assert.equal(await told(lost), WORDS[0]));
  }
  for (const how of ['Codex is stopped', 'its session closes']) test(`${how} while the host is looked at: the request is never sent, and nothing is booked`, async (t) => {
    const [forwarded, booked] = [[], []];
    const [asked, look] = [Promise.withResolvers(), Promise.withResolvers()];
    const announce = { response() {}, exec() {}, failed() {}, end() {}, lost: () => (asked.resolve(), look.promise) };
    const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage) => void booked.push(usage) };
    const fetch = async (url) => { forwarded.push(url); return new Response('{}', { status: 200 }); };
    const proxy = await startModelProxy({ policy: codexPolicy({ model: 'gpt-6-sol', tools: [], announce }), model: 'gpt-6-sol', origin: 'https://provider.invalid', credential: () => 'made-up', hooks, price: () => 0.001, log: () => {}, fetch }, 'made-up-key');
    t.after(() => proxy.close());
    const { hostname, port } = new URL(proxy.url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: 'Bearer made-up-key' } });
    const ended = new Promise((resolve) => req.on('response', (res) => (res.resume(), res.on('end', resolve))).on('error', resolve).on('close', resolve));
    req.end(JSON.stringify({ model: 'gpt-6-sol', input, stream: true }));
    await asked.promise;
    let closed;
    if (how === 'Codex is stopped') req.destroy();
    else closed = proxy.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    look.resolve(true);
    await Promise.all([ended, closed]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual([forwarded, booked], [[], []]);
  });
  test('what a script notified in the same words is not an answer: it stays, and nothing is asked of its host', async () => {
    const asked = [];
    assert.equal(await told(async (id) => { asked.push(id); return true; }, [input[0], { ...input[1], name: 'exec' }]), WORDS[0]);
    assert.deepEqual(asked, []);
  });
});
