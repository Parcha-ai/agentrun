// A call that may run at most once waits for its `function_call` line in the log (the barrier). Codex writes that line
// through an asynchronous rollout writer, so on a slow sandbox disk it lands after Codex already asked for the call. The
// barrier waits for it, up to its time bound, instead of declining the call and telling the model to make it again.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWorkflow } from '@parcha/agentrun-dsl';
import { createHarnessRunner } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { untilLogged } from '../dist/barrier.js';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-barrier-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const SCHEMAS = { Out: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } }, additionalProperties: false } };
const doc = (root) => ({ v: 2, name: 'codex', schemas: SCHEMAS, output: { schemaId: 'Out', path: 'final' }, root });

function lagging(script, lagMs, more = {}) {
  const dir = mkdtempSync(join(ROOT, 't-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const fetch = async () => {
    const events = [{ delta: 'ok' }, { delta: '', type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'remote', FAKE_CODEX_SCRIPT: file, FAKE_CODEX_LAG_MS: String(lagMs) } },
    fetch,
    ...more,
  });
}

test("a never tool's call whose function_call line reaches the log 2 s late runs once: the barrier waits for the line, and the model never hears the call was not run", { timeout: 120_000 }, async () => {
  let charged = 0;
  const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: async () => { charged += 1; return { text: 'paid' }; } };
  const codex = lagging(['call charge {"amount":5}', 'call submit {"value":{"answer":"paid"}}'], 2000);
  const store = memorySessionStore();
  const runNode = createHarnessRunner(codex, { store, tools: [charge] });
  const result = await runWorkflow(doc({ node: 'agent', label: 'task', instructions: 'Answer.', tools: ['charge'], out: 'Out', as: 'final' }), {}, { runNode });

  assert.equal(result.status, 'complete', JSON.stringify(result.error ?? null));
  assert.deepEqual(result.output, { answer: 'paid' });
  assert.equal(charged, 1, 'the charge ran once, not declined for its lagging line');
});

// Each call looks for its line with pauses of its own, so the one asked later can see it first.
for (const lagMs of [160, 360, 760]) test(`one answer's calls run in the order Codex asked for them, whichever sees its line first (the lines ${lagMs} ms late)`, { timeout: 120_000 }, async () => {
  const ran = [];
  const tools = ['first', 'second', 'third'].map((name, at) => ({ name, description: `Do the ${name}.`, inputSchema: { type: 'object' }, replay: at === 1 ? 'safe' : 'never', call: async () => { ran.push(name); return { text: name }; } }));
  const calls = [{ tool: 'first' }, { tool: 'second', after: 60 }, { tool: 'third', after: 60 }];
  const codex = lagging([`together ${JSON.stringify(calls)}`, 'call submit {"value":{"answer":"done"}}'], lagMs, { gate: async () => 'allow' });
  const result = await runWorkflow(doc({ node: 'agent', label: 'task', instructions: 'Answer.', tools: tools.map((tool) => tool.name), out: 'Out', as: 'final' }), {}, { runNode: createHarnessRunner(codex, { store: memorySessionStore(), tools }) });

  assert.equal(result.status, 'complete', JSON.stringify(result.error ?? null));
  assert.deepEqual(ran, ['first', 'second', 'third']);
});

test('the barrier looks until the line comes, stops at once on a no, and declines at its bound', async () => {
  let looks = 0;
  assert.equal(await untilLogged(async () => (++looks >= 4 ? true : undefined), 5_000), true);
  assert.equal(looks, 4, 'it looked again until the line came');

  looks = 0;
  assert.equal(await untilLogged(async () => { looks += 1; return false; }, 5_000), false);
  assert.equal(looks, 1, 'a no is final');

  looks = 0;
  assert.equal(await untilLogged(async () => { looks += 1; return undefined; }, 0), false);
  assert.equal(looks, 1, 'a bound of 0 looks once');

  const stop = new AbortController();
  stop.abort();
  looks = 0;
  assert.equal(await untilLogged(async () => { looks += 1; return undefined; }, 5_000, stop.signal), false);
  assert.equal(looks, 1, 'an aborted drive stops looking');
});

test('a drive stopped while the barrier pauses is not looked at again, so its barrier admits nothing', async () => {
  const stop = new AbortController();
  let looks = 0;
  const look = async () => {
    looks += 1;
    if (looks > 1) return true;
    // Stopped while the barrier pauses before its next look, which would find the line.
    setTimeout(() => stop.abort(), 5);
    return undefined;
  };
  assert.equal(await untilLogged(look, 5_000, stop.signal), false);
  assert.equal(looks, 1, 'no look after the stop');
});
