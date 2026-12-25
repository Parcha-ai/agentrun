// A turn cut in the gap between the Claude CLI's own error message (model `<synthetic>`) and the turn's result: that
// message is never said or written as the model's answer. On the pinned Claude CLI, its provider a local fake; the SDK's
// stream is held after that message until the cut, so the gap is the same every run.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as claudeSdk from '@anthropic-ai/claude-agent-sdk';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const opts = { skip: problem && !required ? problem : false, timeout: 30_000 };
const REFUSAL = 'REFUSED-BY-THE-PROVIDER';
const REAL = 'REAL-MODEL-WORDS';
const refuse = { error: { status: 422, type: 'invalid_request_error', message: REFUSAL } };
const tool = { name: 'read', description: 'Reads.', inputSchema: { type: 'object', properties: {} }, replay: 'safe', call: async () => ({ text: 'read' }) };

/** One turn on `replies`, a model request each. With `gap`, the stream is held after the CLI's own message and then:
 *  'stop' interrupts the turn; 'lost' leaves this session as it is and a second one takes over its store. */
async function turn(t, replies, gap, followUp) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-cut-real-'));
  let asked = 0;
  let healed = false;
  const provider = await fakeAnthropic({ reply: (request) => {
    // Only the turn's own requests (those offered its tool) are scripted: the CLI makes others beside it.
    if (!JSON.stringify(request.tools ?? []).includes('mcp__hands__read')) return { text: 'ok' };
    // The CLI asks again after a refusal: the last reply stands for every later request.
    return healed ? { text: 'went on' } : replies[Math.min(asked++, replies.length - 1)];
  } });
  let reached;
  const inGap = new Promise((resolve) => (reached = resolve));
  let holding = gap !== undefined;
  const sdk = { ...claudeSdk, query(params) {
    const q = claudeSdk.query(params);
    async function* held() {
      for await (const m of q) {
        yield m;
        if (holding && m.type === 'assistant' && m.message?.model === '<synthetic>') {
          holding = false;
          reached();
          const signal = params.options.abortController.signal;
          await new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })));
          throw signal.reason;
        }
      }
    }
    const it = held();
    return new Proxy(q, { get(target, key) {
      if (key === 'next' || key === 'return' || key === 'throw') return it[key].bind(it);
      if (key === Symbol.asyncIterator) return () => it;
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  } };
  const store = memorySessionStore();
  const sessions = [];
  t.after(async () => {
    for (const session of sessions) await session.close().catch(() => {});
    await provider.close();
    rmSync(root, { recursive: true, force: true });
  });
  const open = async () => {
    const events = [];
    const adapter = claudeAgentAdapter({ model: 'claude-haiku-4-5', provider: { origin: provider.url, credential: () => 'provider-secret' }, price: () => 0, sessionsDir: root, sdk });
    const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [tool], context: 'fresh' }, { store, writer: await store.open('s1'), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
    sessions.push(session);
    return { session, events };
  };
  const first = await open();
  await first.session.send('go');
  const ending = first.session.turnEnd().catch((error) => ({ status: 'threw', error: String(error?.message ?? error) }));
  const said = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  const notices = (events) => events.filter((e) => e.type === 'notice');
  let end;
  let second;
  if (gap === undefined) end = await ending;
  else {
    await inGap;
    if (gap === 'stop') {
      await first.session.interrupt();
      end = await ending;
      if (followUp) {
        healed = true;
        await first.session.send(followUp);
        end = await first.session.turnEnd();
      }
    } else {
      healed = true;
      second = await open();
      await second.session.recover();
      end = await second.session.turnEnd();
    }
  }
  const events = [...first.events, ...(second?.events ?? [])];
  // The answers the host's own transcript holds: each `message` entry of the assistant's, wherever the store keeps it.
  if (gap !== 'lost') await first.session.close();
  const answers = [];
  const walk = (value) => {
    if (value?.type === 'message' && value.role === 'assistant' && typeof value.text === 'string') answers.push(value.text);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(await store.read('s1'));
  const written = answers.join('\n');
  return { live: said(events), written, notices: notices(events), end, asked: () => asked };
}

test('stopped between the CLI\'s own error message and its result: the error is no answer, and is told once as an error', opts, async (t) => {
  const { live, written, notices } = await turn(t, [refuse], 'stop');
  assert.ok(!live.includes(REFUSAL), `said as the model's: ${live}`);
  assert.ok(!written.includes(REFUSAL), `written as the model's: ${written}`);
  assert.equal(notices.length, 1, JSON.stringify(notices));
  assert.equal(notices[0].error, true);
  assert.ok(notices[0].text.includes(REFUSAL), notices[0].text);
});

test('the model\'s own words in a turn cut there are kept', opts, async (t) => {
  const { live, written } = await turn(t, [{ text: REAL, tool: { name: 'mcp__hands__read', input: {} } }, refuse], 'stop');
  assert.ok(live.includes(REAL), live);
  assert.ok(!live.includes(REFUSAL) && !written.includes(REFUSAL), `${live} ${written}`);
});

test('refused and not cut: the turn fails in the error\'s words, with no answer and no notice', opts, async (t) => {
  const { live, written, notices, end } = await turn(t, [refuse]);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.ok(String(end.error).includes(REFUSAL), end.error);
  assert.ok(!live.includes(REFUSAL) && !written.includes(REFUSAL), `${live} ${written}`);
  assert.deepEqual(notices, []);
});

test('the process lost there: the one that takes over says none of it as an answer', opts, async (t) => {
  const { live, written, end } = await turn(t, [refuse], 'lost');
  // It goes on with the turn: the provider answers it now, and that answer is the only thing said.
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.equal(live, 'went on', live);
  assert.ok(!live.includes(REFUSAL) && !written.includes(REFUSAL), `${live} ${written}`);
});

test('the next message after such a cut is answered: the CLI takes up the conversation it left', opts, async (t) => {
  const { live, end } = await turn(t, [refuse], 'stop', 'and again');
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.equal(live, 'went on');
});
