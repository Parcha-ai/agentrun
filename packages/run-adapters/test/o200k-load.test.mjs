// The o200k_base vocabulary is read when a model proxy whose policy counts with it starts (ProviderPolicy.prepare,
// o200kLoad), never on the session's first request: that request finds it read, or waits for the read already under way.
// The proxy's start never waits for it. Its own process: the vocabulary is read once a process, so this file holds the
// read (fs/promises' readFile, watched before the kernel is imported) and lets it go when a test says.
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const fsp = require('node:fs/promises');
const realReadFile = fsp.readFile;
/** Each read of the vocabulary file, held until `release`. */
const reads = [];
let release;
const held = new Promise((resolve) => { release = resolve; });
fsp.readFile = (path, ...rest) => {
  if (!String(path).endsWith('o200k_base.tiktoken')) return realReadFile(path, ...rest);
  reads.push(String(path));
  return held.then(() => realReadFile(path, ...rest));
};
syncBuiltinESMExports();

const host = await import('@parcha/agentrun-kernel/host');
const { o200kLoad, responsesLocalInputTokens, startModelProxy } = host;

const KEY = 'session-key-for-tests';
const MODEL = 'gpt-6.1-sol';
const WORDS = [' the', ' and', ' for', ' was', ' are', ' you', ' not', ' but', ' can', ' all'];
const PROMPT = { model: MODEL, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: Array.from({ length: 8_000 }, (_, i) => WORDS[(i * 7) % WORDS.length]).join('') }] }] };
/** A Responses-shaped policy counted locally, which prepares the vocabulary at the proxy's start. */
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/responses' }],
  keyOf: (headers) => { const auth = String(headers.authorization ?? ''); return auth.startsWith('Bearer ') ? auth.slice(7) : ''; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
  countInputLocally: responsesLocalInputTokens,
  prepare: o200kLoad,
};

test("the kernel names the vocabulary's early read", () => {
  assert.equal(typeof o200kLoad, 'function');
});

test("a proxy whose policy prepares the vocabulary starts reading it at its start, without waiting for it; the first request waits on that read and makes no other", async (t) => {
  const asked = [];
  const p = await startModelProxy({
    policy, model: MODEL, origin: 'https://gateway.example/openai', credential: () => 'provider-secret', log: () => {},
    hooks: { beforeRequest: async (r) => { asked.push(r); }, afterRequest: async () => {} },
    fetch: async () => new Response('data: {"done":true}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, KEY);
  t.after(() => p.close());
  assert.equal(reads.length, 1, 'the read started with the proxy, before any request');
  // The proxy started while the read is still held: its start never waited for it.
  const answer = fetch(new URL('/v1/responses', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(PROMPT) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(asked.length, 0, 'the request waits on the read under way');
  release();
  await (await answer).text();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].inputTokensMax, await responsesLocalInputTokens(PROMPT), 'counted with the vocabulary read at the start');
  assert.equal(reads.length, 1, 'read once: the request read nothing of its own');
});
