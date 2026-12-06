// A vocabulary read started at a model proxy's start (ProviderPolicy.prepare, o200kLoad) that fails fails as the first
// count's own read would have: nothing at the start (no throw, no unhandled rejection), and the first request keeps its
// byte bound, the failure logged once on it. Its own process: the vocabulary is read once a process, so this file makes
// that read fail (fs/promises' readFile, watched before the kernel is imported).
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const fsp = require('node:fs/promises');
const realReadFile = fsp.readFile;
const reads = [];
fsp.readFile = (path, ...rest) => {
  if (!String(path).endsWith('o200k_base.tiktoken')) return realReadFile(path, ...rest);
  reads.push(String(path));
  return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })), 20));
};
syncBuiltinESMExports();
const unhandled = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

const { o200kLoad, responsesLocalInputTokens, startModelProxy } = await import('@parcha/agentrun-kernel/host');

const KEY = 'session-key-for-tests';
const MODEL = 'gpt-6.1-sol';
const PROMPT = { model: MODEL, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: ' the and for was'.repeat(2_000) }] }] };
const policyOf = (extra) => ({
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/responses' }],
  keyOf: (headers) => { const auth = String(headers.authorization ?? ''); return auth.startsWith('Bearer ') ? auth.slice(7) : ''; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
  countInputLocally: responsesLocalInputTokens,
  ...extra,
});

/** One request of PROMPT through a proxy under `policy`: what the cap was asked to hold and what was logged. */
async function heldThrough(t, policy, before = async () => {}) {
  const asked = [];
  const said = [];
  const p = await startModelProxy({
    policy, model: MODEL, origin: 'https://gateway.example/openai', credential: () => 'provider-secret', log: (message, detail) => said.push(`${message} ${JSON.stringify(detail ?? {})}`),
    hooks: { beforeRequest: async (r) => { asked.push(r); }, afterRequest: async () => {} },
    fetch: async () => new Response('data: {"done":true}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, KEY);
  t.after(() => p.close());
  await before();
  const answer = await fetch(new URL('/v1/responses', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(PROMPT) });
  await answer.text();
  assert.equal(asked.length, 1, said.join('\n'));
  return { held: asked[0].inputTokensMax, said };
}

const FAILED = 'model proxy (test): the local token count failed; the request keeps its byte bound {"error":"EIO: i/o error, read"}';

test("a read that fails at the proxy's start throws nothing there, and the first request keeps its byte bound with the failure logged, as its own read's failure is", async (t) => {
  let readAtStart;
  const { held, said } = await heldThrough(t, policyOf({ prepare: o200kLoad }), async () => {
    readAtStart = reads.length;
    // The read has failed by now, before any request: nothing may be left unhandled.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  assert.equal(readAtStart, 1, 'the read started with the proxy');
  assert.deepEqual(unhandled, [], 'the failed read left nothing unhandled');
  assert.equal(held, Buffer.byteLength(JSON.stringify(PROMPT)), 'the byte bound');
  assert.deepEqual(said.filter((line) => /local token count/.test(line)), [FAILED]);
  // A proxy that prepares nothing, its count meeting the same failure: the same bound and the same line.
  const plain = await heldThrough(t, policyOf({}));
  assert.equal(plain.held, held);
  assert.deepEqual(plain.said.filter((line) => /local token count/.test(line)), [FAILED]);
  assert.equal(reads.length, 1, 'a failed read is not read again, as before');
  assert.deepEqual(unhandled, []);
});
