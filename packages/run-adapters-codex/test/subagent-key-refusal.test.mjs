// A run whose main thread and one sub-agent spend one key: the gateway refuses the sub-agent's request first, then the
// main thread's. Which of the two makes the run wait for its key, and what each is booked at. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { codexPolicy } from '../dist/host/policy.js';

const KEY = 'session-key-for-tests';

test("a sub-agent's refusal alone says nothing; the main thread's makes the run wait, and both are booked at nothing", async (t) => {
  const told = [];
  const booked = [];
  const p = await startModelProxy({
    policy: codexPolicy({ model: 'session-model', tools: [], subagents: true }),
    model: 'session-model',
    origin: 'https://gateway.invalid',
    credential: () => 'provider-secret',
    price: () => 1,
    hooks: { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage.usd), keySpent: (said) => void told.push(said) },
    fetch: async () => new Response(JSON.stringify({ error: { message: 'Budget has been exceeded!', type: 'budget_exceeded' } }), { status: 400, headers: { 'content-type': 'application/json' } }),
  }, KEY);
  t.after(() => p.close());
  const send = async (thread) => {
    const answer = await fetch(`${p.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...thread }, body: JSON.stringify({ model: 'session-model', input: [], stream: true }) });
    return answer.text();
  };

  const child = await send({ 'thread-id': 'child', 'x-codex-parent-thread-id': 'main' });
  assert.deepEqual(told, []);
  assert.doesNotMatch(child, /model_key_spent/);
  const main = await send({ 'thread-id': 'main' });
  assert.deepEqual(told, ['Budget has been exceeded!']);
  assert.match(main, /model_key_spent/);
  assert.deepEqual(booked, [0, 0]);
});
