// A person's own Codex TUI joins a session's Codex (CodexHarnessOptions.attach), with the actual pinned Codex: the drive
// is one client of app-server's socket, the TUI another. The TUI sees the history and the next turn as it happens; a
// drive with the TUI attached waits for the next input in place of ending, and lets Codex go once the TUI leaves. The
// model is a scripted fetch behind the local proxy: no credentials, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { CLASSIC_MODEL } from './offer.mjs';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const MODELS = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, text) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text }] } },
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

/** A Codex TUI's client: initialize, then requests and the notifications it was sent. */
async function tui(path) {
  const ws = new WebSocket(`ws+unix://${realpathSync(path)}:/`);
  await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)));
  let id = 0;
  const waiting = new Map();
  const seen = [];
  const requests = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id !== undefined && m.method === undefined) waiting.get(m.id)?.(m);
    else if (m.id !== undefined) requests.push(m.method);
    else seen.push(m);
  });
  const request = (method, params) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params })); });
  await request('initialize', { clientInfo: { name: 'tui', version: '0' }, capabilities: { experimentalApi: true } });
  ws.send(JSON.stringify({ method: 'initialized' }));
  return { ws, seen, requests, request };
}

test('a TUI joins the session: it sees the history and the next turn, the drive waits while it is attached, and lets Codex go when it leaves', { skip, timeout: 90_000 }, async (t) => {
  assert.ok(!problem, problem);
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-attach-real-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let asked = 0;
  const fetch = async () => { asked += 1; return new Response(sse(asked, `answer ${asked}`), { status: 200, headers: { 'content-type': 'text/event-stream' } }); };
  let attached = true;
  const listeners = new Set();
  const events = [];
  let opened;
  const isOpen = new Promise((resolve) => (opened = resolve));
  let closed;
  const isClosed = new Promise((resolve) => (closed = resolve));
  const attach = {
    opened: (path) => { events.push('opened'); opened(path); },
    closed: () => { events.push('closed'); closed(); },
    attached: () => attached,
    onChange: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
  };
  const adapter = codexAdapter({ model: CLASSIC_MODEL, provider: { origin: 'https://provider.invalid', credential: () => 'k' }, price: () => 0, sessionsDir: join(dir, 'sessions'), fetch, log: process.env.ATTACH_DEBUG ? (m, f) => console.error('LOG', m, JSON.stringify(f ?? {}).slice(0, 300)) : undefined, attach: (spec) => (spec.key === 's1' ? attach : undefined) });
  const store = memorySessionStore();
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, { writer: await store.open('s1'), models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());

  const step = (s) => process.env.ATTACH_DEBUG && console.error('STEP', s);
  step('send one');
  await session.send('one');
  assert.deepEqual(await session.turnEnd(), { status: 'completed' });
  step('turn one ended');
  const path = await isOpen;
  step('opened ' + path);
  // The turn ended, and with the TUI attached the drive still holds Codex: the socket answers.
  const threadId = /"threadId":"([^"]+)"/.exec(JSON.stringify(await store.read('s1')))?.[1];
  assert.ok(threadId, 'the thread is in the log');
  const client = await tui(path);
  step('tui connected');
  const resumed = await client.request('thread/resume', { threadId });
  assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
  assert.equal(resumed.result.thread.turns.length, 1, 'the TUI sees the turn it missed');

  // The next input, sent as the host sends it: the TUI watches the turn happen.
  step('send two');
  await session.send('two');
  assert.deepEqual(await session.turnEnd(), { status: 'completed' });
  const until = Date.now() + 5_000;
  while (!client.seen.some((n) => n.method === 'turn/completed') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.ok(client.seen.some((n) => n.method === 'turn/completed'), 'the TUI saw the turn end');
  assert.ok(client.seen.some((n) => n.method === 'item/completed' && n.params?.item?.type === 'agentMessage' && /answer/.test(n.params.item.text ?? '')), "the TUI saw the agent's answer");
  assert.deepEqual(client.requests, [], 'no request went to the TUI');
  assert.deepEqual(events, ['opened']);

  // The TUI leaves: the drive lets Codex go, and the TUI's connection ends with it.
  step('tui leaves');
  attached = false;
  for (const listener of listeners) listener();
  await isClosed;
  await new Promise((resolve) => (client.ws.readyState === WebSocket.CLOSED ? resolve() : client.ws.once('close', resolve)));
  assert.deepEqual(events, ['opened', 'closed']);
});
