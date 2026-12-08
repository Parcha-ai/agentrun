// With the built-ins off there is no apply_patch: not as a tool (the session's catalog removes it, catalog.ts) and not as
// a command (the host's shell has none). Codex's own instructions still tell the model to edit with it: its fallback ones,
// for a model its catalog lacks (gpt-6.1-terra on Codex 0.164), say to run it as a shell command, and the gpt-5.x ones name
// it. A model that followed them called the host's shell with `apply_patch <<'PATCH'`, got "command not found" and wrote
// the file on its next turn. So every thread of a built-ins-off session starts with developer instructions that say so.
//
// On the stand-in app-server (fake-app-server.mjs), which logs every line it receives (FAKE_CODEX_FRAMES). No Codex.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { NO_APPLY_PATCH, threadInstructions } from '../dist/catalog.js';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-patchless-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

/** The `thread/start` params the stand-in received for one turn of a session whose spec's system is `system`. */
async function threadStart(t, system) {
  const dir = mkdtempSync(join(ROOT, `t${n++}-`));
  const frames = join(dir, 'frames.jsonl');
  const fetch = async () => {
    const events = [{ delta: 'ok' }, { delta: '', type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({
    model: 'gpt-6.1-terra',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'remote', FAKE_CODEX_FRAMES: frames } },
    fetch,
  });
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const session = await codex.open({ key: 'step:patchless', label: 'patchless', system, tools: [], context: 'fresh' }, { writer: await store.open('step:patchless'), models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('write hq96.txt containing hq96-ok');
  assert.equal((await session.turnEnd()).status, 'completed');
  const received = existsSync(frames) ? readFileSync(frames, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const start = received.find((f) => f.frame.method === 'thread/start');
  assert.ok(start, 'the thread started');
  return start.frame.params;
}

test("a built-ins-off thread's developer instructions say there is no apply_patch, after the agent's own", async (t) => {
  const params = await threadStart(t, ['Answer briefly.']);
  assert.equal(params.developerInstructions, `Answer briefly.\n\n${NO_APPLY_PATCH}`);
  assert.match(NO_APPLY_PATCH, /`apply_patch`/);
  assert.match(NO_APPLY_PATCH, /command/, 'it says the shell has no such command either');
});

test('an agent with no system prompt still gets them', async (t) => {
  const params = await threadStart(t, []);
  assert.equal(params.developerInstructions, NO_APPLY_PATCH);
});

test('with the built-ins on, apply_patch runs through the shell: the instructions are the agent\'s alone', () => {
  assert.equal(threadInstructions('Answer briefly.', true), 'Answer briefly.');
  assert.equal(threadInstructions(undefined, true), undefined);
  assert.equal(threadInstructions('Answer briefly.', false), `Answer briefly.\n\n${NO_APPLY_PATCH}`);
  assert.equal(threadInstructions(undefined, false), NO_APPLY_PATCH);
});
