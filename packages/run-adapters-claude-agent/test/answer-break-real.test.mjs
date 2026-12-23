// The pinned Claude CLI on an answer that broke off long after it began: the session's proxy ends it in words the CLI
// does not ask again on, the turn fails in them, no tool call of the cut answer runs, and the next message goes on. A
// sooner break is asked again, as before. The provider is a scripted fetch, the clock the test's: no network, no wait.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;
const WORDS = "The model's answer broke off after 10 minutes, before it was finished. It was not asked for again. Ask for a shorter answer or split the task.";
const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const start = (n) => sse({ type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
const block = (index, content_block, delta) => sse({ type: 'content_block_start', index, content_block }) + sse({ type: 'content_block_delta', index, delta }) + sse({ type: 'content_block_stop', index });
const text = (index, words) => block(index, { type: 'text', text: '' }, { type: 'text_delta', text: words });
const end = sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }) + sse({ type: 'message_stop' });
const CUT = text(0, 'The first half.') + block(1, { type: 'tool_use', id: 'toolu_1', name: 'mcp__hands__step', input: {} }, { type: 'input_json_delta', partial_json: '{}' });

for (const how of ['dropped', 'closed']) for (const late of [true, false]) {
  test(`an answer ${how} at ${late ? '9:31 ends the turn in words, asked once' : '9:29 is asked again'}`, { skip, timeout: 90_000 }, async (t) => {
    const now = Date.now;
    let ahead = 0;
    Date.now = () => now() + ahead;
    t.after(() => { Date.now = now; });
    const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-break-real-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let asked = 0;
    const fetch = async (url, init) => {
      if (String(url).includes('count_tokens')) return Response.json({ input_tokens: 10 });
      const body = JSON.parse(init.body);
      if (!body.tools?.some((tool) => tool.name === 'mcp__hands__step')) return new Response(start('side') + text(0, 'ok') + end, { headers: { 'content-type': 'text/event-stream' } });
      const n = (asked += 1);
      if (n > 1) return new Response(start(n) + text(0, 'Whole.') + end, { headers: { 'content-type': 'text/event-stream' } });
      const pieces = [start(n) + CUT];
      return new Response(new ReadableStream({ async pull(controller) {
        const piece = pieces.shift();
        if (piece) return controller.enqueue(new TextEncoder().encode(piece));
        await new Promise((resolve) => setTimeout(resolve, 500));
        ahead += late ? 571_000 : 565_000;
        if (how === 'dropped') controller.error(new TypeError('terminated'));
        else controller.close();
      } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
    };
    let ran = 0;
    const step = { name: 'step', description: 'One step.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => { ran += 1; return { text: 'done' }; } };
    const store = memorySessionStore();
    const spec = { key: 'step:break', label: 'break', system: ['Answer briefly.'], tools: [step], context: 'fresh' };
    const adapter = claudeAgentAdapter({ model: 'claude-sonnet-5-5', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, fetch, sessionsDir: root });
    const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow' });
    t.after(() => session.close());
    await session.send('Do the step.');
    const first = await session.turnEnd();
    if (!late) {
      assert.ok(asked > 1, 'the CLI asked again');
      return;
    }
    assert.equal(asked, 1, 'asked once');
    assert.equal(first.status, 'failed', JSON.stringify(first).slice(0, 400));
    assert.ok(JSON.stringify(first).includes(WORDS), JSON.stringify(first).slice(0, 400));
    assert.equal(ran, 0, 'no tool call of the cut answer ran');
    await session.send('Go on.');
    assert.equal((await session.turnEnd()).status, 'completed');
    assert.equal(asked, 2);
  });
}
