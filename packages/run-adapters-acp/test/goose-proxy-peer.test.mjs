// Goose's model proxy admits the session's key only from the Goose process the harness names to it (`admit`, once it has
// spawned it), never from its children (Goose's tools). The key is in Goose's environment, which another process of the
// same user can read; that process, with the right key, is refused, and the provider is never asked. Enforced here by the
// host's switch (PEER_CHECK_ENV). Each caller is a node process (fixtures/peer-caller.cjs) sending Goose's own request.
// The provider is the fake origin.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { GOOSE_BETAS, gooseProxy } from '@parcha/agentrun-harness-acp';
import { fakeAnthropic } from './fake-anthropic.mjs';
// The host's switch, by the name a deployment sets (the kernel's PEER_CHECK_ENV).
const PEER_CHECK_ENV = 'AGENTRUN_MODEL_PROXY_PEER_CHECK';

process.env[PEER_CHECK_ENV] = 'enforce';
const MODEL = 'claude-sonnet-5-5';
const BETA = [...GOOSE_BETAS][0];
const CALLER = fileURLToPath(new URL('./fixtures/peer-caller.cjs', import.meta.url));
const skip = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return false;
  } catch {
    return 'reads Linux /proc';
  }
})();

/** A Messages body as Goose sends one: adaptive thinking, an effort, cache markers, our tool and load_skill. */
const gooseBody = (extra = {}) => ({
  model: MODEL,
  max_tokens: 128000,
  system: [{ type: 'text', text: 'You are goose.', cache_control: { type: 'ephemeral' } }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'SAY hi' }, { type: 'text', text: '<turn-context></turn-context>', cache_control: { type: 'ephemeral' } }] }],
  tools: [
    { name: 'agentrun__echo', description: 'Echo.', input_schema: { type: 'object', properties: {} } },
    { name: 'load_skill', description: 'Load a skill.', input_schema: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } },
  ],
  thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
  output_config: { effort: 'high' },
  stream: true,
  ...extra,
});

/** Goose's own request headers on a Messages request, by the names it sends. */
const gooseHeaders = (key, extra = {}) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-beta': BETA, 'content-type': 'application/json', accept: '*/*', 'agent-session-id': '20261117_1', ...extra });

async function started(t) {
  const origin = await fakeAnthropic({});
  t.after(() => origin.close());
  const writer = await memorySessionStore().open('s1');
  const booking = await modelPortFor(writer, { key: 's1' });
  const proxy = await gooseProxy({ model: MODEL, provider: { origin: origin.url, credential: () => 'fake' }, price: () => 0 })({ models: booking.models, tools: ['echo'], halt: () => {} });
  t.after(() => proxy.close());
  return { origin, proxy };
}

/** A caller sending Goose's Messages request with `key`, `depth` levels below the process returned, and its status. */
function caller(proxy, depth = 0) {
  const args = [CALLER, `${proxy.env.ANTHROPIC_HOST}/v1/messages`, JSON.stringify(gooseHeaders(proxy.env.ANTHROPIC_API_KEY)), JSON.stringify(gooseBody()), String(depth)];
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (out += chunk));
  const answered = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve(out.trim()));
  });
  return { pid: child.pid, go: () => (child.stdin.end('go\n'), answered) };
}

test("another process of the session's user, with the session's key, is refused, and the provider is never asked", { skip, timeout: 60_000 }, async (t) => {
  const { origin, proxy } = await started(t);
  const goose = caller(proxy);
  proxy.admit(goose.pid);
  assert.equal(await caller(proxy).go(), '403', 'the right key, from a process the harness did not name');
  assert.equal(origin.requests.length, 0, 'nothing reached the provider');
  assert.equal(await goose.go(), '200', 'the Goose process it named still passes');
});

test("a child of the Goose process, and its child's child (Goose's tools), with the session's key, are refused", { skip, timeout: 60_000 }, async (t) => {
  const { origin, proxy } = await started(t);
  for (const depth of [1, 2]) {
    const goose = caller(proxy, depth);
    proxy.admit(goose.pid);
    assert.equal(await goose.go(), '403', `depth ${depth}`);
  }
  assert.equal(origin.requests.length, 0);
});
