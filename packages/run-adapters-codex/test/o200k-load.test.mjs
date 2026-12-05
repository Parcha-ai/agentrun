// A Codex session's model proxy starts reading the o200k_base vocabulary when it starts, for a model o200k_base counts:
// the first request's local count finds it read instead of reading it then (half a second to a second on a fresh
// process). A plan session, never counted, and a model o200k_base does not count read nothing. Its own process: the
// vocabulary is read once a process, so this file watches the read (fs/promises' readFile, before the kernel is imported).
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const fsp = require('node:fs/promises');
const realReadFile = fsp.readFile;
const reads = [];
fsp.readFile = (path, ...rest) => {
  if (String(path).endsWith('o200k_base.tiktoken')) reads.push(String(path));
  return realReadFile(path, ...rest);
};
syncBuiltinESMExports();

const { o200kLoad, startModelProxy } = await import('@parcha/agentrun-kernel/host');
const { codexPolicy } = await import('../dist/host/policy.js');

const options = { model: 'gpt-6.1-sol', tools: ['lookup', 'submit'] };

test("a policy for a model o200k_base counts prepares the vocabulary; a plan policy and any other model prepare nothing", () => {
  assert.equal(typeof o200kLoad, 'function');
  assert.equal(codexPolicy(options).prepare, o200kLoad);
  assert.equal(codexPolicy({ ...options, model: 'openai/gpt-6.1-terra' }).prepare, o200kLoad);
  assert.equal(codexPolicy({ ...options, model: 'google/gemini-3-pro' }).prepare, undefined);
  assert.equal(codexPolicy({ ...options, plan: true }).prepare, undefined);
});

test("a Codex session's proxy starts the read at its start, before any request", async (t) => {
  const p = await startModelProxy({
    policy: codexPolicy(options), model: options.model, origin: 'https://api.openai.com', credential: () => 'provider-secret', log: () => {},
    hooks: { beforeRequest: async () => {}, afterRequest: async () => {} },
    fetch: async () => { throw new Error('no request is made'); },
  }, 'session-key-for-tests');
  t.after(() => p.close());
  assert.equal(reads.length, 1);
});
