// With the host's gate (SessionIO.gate), a code-mode script's nested call is tied to its script's line before the gate is
// asked, as a `never` call is without one: the `exec` line is the call's origin in the log (a nested call, under Codex's
// own `exec-<uuid>`, never has a line of its own), so a park finds it and a resume settles the call from its tie. The
// call is never held waiting for a line of its own, which no nested call gets: the harness's barrier is for the model's
// own calls. The tie itself is written before the gate is asked, so a park keeps it. The stand-in app-server (fake-app-server.mjs) with its model the provider's, behind the real model proxy: no
// binary, no key, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-gated-nested-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** A Responses stream of `events`, as data alone. */
const stream = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

for (const replay of ['safe', 'never']) {
  test(`a gated ${replay} tool called twice from a script: each call runs once, the gate sees its script's line, and none waits for a line of its own`, { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(join(ROOT, `${replay}-`));
    const script = JSON.stringify([0, 1].map((n) => ({ tool: 'lookup', args: { n } })));
    let asked = 0;
    const fetch = async () => {
      asked += 1;
      const exec = { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec_1', input: script };
      const events = asked === 1
        ? [
            { type: 'response.output_item.added', output_index: 0, item: { ...exec, input: '' } },
            { type: 'response.output_item.done', output_index: 0, item: exec },
            { type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 10 } } },
          ]
        : [
            { type: 'response.output_text.delta', item_id: 'm_0', output_index: 0, content_index: 0, delta: 'Looked.' },
            { type: 'response.completed', response: { usage: { input_tokens: 120, output_tokens: 2 } } },
          ];
      return new Response(stream(events), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const ran = [];
    const tool = { name: 'lookup', description: 'Looks a thing up.', inputSchema: { type: 'object', properties: { n: { type: 'number' } } }, replay, call: async (args) => { ran.push(args.n); return { text: `found ${args.n}` }; } };
    const logs = [];
    const adapter = codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, price: () => 0.001, sessionsDir: join(dir, 'sessions'), standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses' } }, fetch, log: (message, fields) => logs.push({ message, ...fields }) });
    const store = memorySessionStore();
    const gated = [];
    const gate = async (call) => {
      const records = JSON.stringify(await store.read('s1'));
      gated.push({ callId: call.callId, execInLog: records.includes('call_exec_1'), tieInLog: records.includes(call.callId) });
      return 'allow';
    };
    const models = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} };
    const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [tool], context: 'fresh' }, { writer: await store.open('s1'), models, signal: new AbortController().signal, onEvent: () => {}, gate });
    t.after(() => session.close());
    await session.send('Look two things up.');
    assert.deepEqual(await session.turnEnd(), { status: 'completed' });
    assert.deepEqual(ran.sort(), [0, 1], 'each call ran once');
    assert.equal(gated.length, 2, 'the gate was asked about each call');
    for (const g of gated) {
      assert.match(g.callId, /^exec-/, "Codex's own id for the nested call");
      assert.equal(g.execInLog, true, "its script's line was in the session's records when the gate was asked");
      // A park seals the log when the gate parks: the call's tie (its id, its script, its arguments) must be in it already,
      // or a resume has the script's line and not the call to finish.
      assert.equal(g.tieInLog, true, "the call's tie to its script was in the session's records when the gate was asked");
    }
    const waited = logs.filter((l) => /not in the log|untied/.test(l.message));
    assert.deepEqual(waited, [], `no call waited for a line of its own: ${JSON.stringify(waited)}`);
  });
}
