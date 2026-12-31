// A script the model writes while its last one still runs never starts: Codex is given words in its place (scripts.ts
// heldScript), the running script goes on, and the request keeps its tools, so a provider's cache of it holds. The pinned
// binary through the adapter, with a scripted Responses provider. No network.
//
// Without the binary this skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing or different binary fails.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { after, describe, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { HELD_MOST } from '../dist/scripts.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-held-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const exec = (id, js) => ({ type: 'custom_tool_call', name: 'exec', input: js, call_id: id });
const wait = (id, ms = 20_000) => ({ type: 'function_call', name: 'wait', arguments: JSON.stringify({ cell_id: '1', yield_time_ms: ms }), call_id: id });
const say = (n) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] });
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
/** An answer as OpenAI streams it: each script's text in pieces, then whole, and the items again in the last event. */
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.flatMap((item, i) => [
    { type: 'response.output_item.added', output_index: i, item: item.input === undefined ? item : { ...item, input: '' } },
    ...(item.type === 'custom_tool_call' ? [{ type: 'response.custom_tool_call_input.delta', output_index: i, item_id: `i_${i}`, delta: item.input }, { type: 'response.custom_tool_call_input.done', output_index: i, item_id: `i_${i}`, input: item.input }] : []),
    { type: 'response.output_item.done', output_index: i, item },
  ]),
  { type: 'response.completed', response: { id: `resp_${n}`, output: items, usage } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

/** A session whose model answers request n with `script(n, body)`. */
function world(model, script) {
  const w = { seen: [], ran: [], gated: [], booked: 0, logs: [], inScript: Promise.withResolvers() };
  const tool = (name, replay, call) => ({ name, description: name, inputSchema: { type: 'object', properties: { of: { type: 'string' } } }, replay, call: async (args, ctx) => { w.ran.push(`${name} ${args.of}`); return { text: (await call?.(args, ctx)) ?? `${name} ok` }; } });
  const tools = [tool('charge', 'never'), tool('bash', 'never'), tool('lookup', 'safe'), tool('slow', 'safe', () => new Promise((done) => setTimeout(done, 1500, 'slept'))),
    tool('hold', 'safe', (_args, { signal }) => { w.inScript.resolve(); return new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('cut')), { once: true })); })];
  const store = memorySessionStore();
  w.logged = async (words) => JSON.stringify(await store.read('held')).includes(words);
  const fetch = async (_url, init) => {
    w.seen.push(JSON.parse(init.body));
    const items = await script(w.seen.length, w);
    return new Response(typeof items === 'string' ? items : sse(w.seen.length, items ?? [say(w.seen.length)]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  w.open = async (signal = new AbortController().signal) => codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, log: (line) => w.logs.push(line) })
    .open({ key: 'held', label: 'held', system: ['Work.'], tools, context: 'fresh' }, { writer: await store.open('held'), models: { beforeRequest: async () => {}, afterRequest: async () => { w.booked += 1; } }, gate: async (call) => { w.gated.push(`${call.tool} ${call.args.of}`); return 'allow'; }, signal, onEvent: () => {} });
  w.told = (id) => w.seen.at(-1).input.filter((item) => item.call_id === id && /_output$/.test(item.type)).map((item) => JSON.stringify(item.output)).join('\n');
  w.offered = (body) => body.input.find((item) => item.type === 'additional_tools').tools.flatMap((space) => space.tools).map((t) => t.name).filter((name) => name === 'exec' || name === 'wait');
  /** The share of the request before that request `n` opens with. */
  w.repeats = (n) => {
    const [a, b] = [w.seen[n - 1], w.seen[n]].map((body) => JSON.stringify([body.tools, body.instructions, body.input]).slice(0, -2));
    let same = 0;
    while (same < a.length && a[same] === b[same]) same += 1;
    return same / a.length;
  };
  return w;
}
const FIRST = `// @exec: {"yield_time_ms": 100}\nawait tools.slow({ of: 'first' });\ntext(await tools.charge({ of: 'first' }));`;
const SECOND = `await Promise.all([tools.charge({ of: 'second' }), tools.bash({ of: 'second' }), tools.lookup({ of: 'second' })]); text('second ran');`;

describe('a script written while another runs', { concurrency: 4 }, () => {
  for (const model of ['gpt-6.3-astra', 'gpt-6.1-sol']) {
    test(`${model}: nothing of it starts, the running one ends whole, and it runs once when sent again`, { skip, timeout: 60_000 }, async () => {
      const w = world(model, (n) => [[exec('call_a', FIRST)], [exec('call_b', SECOND)], [wait('call_w')], [exec('call_c', SECOND)]][n - 1]);
      const s = await w.open();
      try {
        await s.send('go');
        assert.equal((await s.turnEnd()).status, 'completed');
      } finally {
        await s.close();
      }
      assert.match(w.told('call_a'), /Script running with cell ID 1/, 'setup: the first script was still running');
      assert.match(w.told('call_b'), /Not run: the script in cell 1 is still running.*Call wait with cell_id 1/);
      assert.match(w.told('call_w'), /charge ok/, 'the first script went on to its end');
      assert.match(w.told('call_c'), /second ran/);
      const calls = ['slow first', 'charge first', 'bash second', 'charge second', 'lookup second'];
      assert.deepEqual(w.ran.toSorted(), calls.toSorted(), 'each call once: the held script made none');
      assert.deepEqual(w.gated.toSorted(), calls.toSorted(), 'nor was any of its calls asked about');
      assert.deepEqual(w.logs.filter((line) => /cannot be told among the live ones|declined/.test(line)), []);
      assert.ok(!JSON.stringify(w.seen[2].input.find((item) => item.call_id === 'call_b')).includes('second'), 'Codex never had the script');
      for (let n = 1; n < w.seen.length; n++) assert.equal(w.repeats(n), 1, `request ${n + 1} opens with all of request ${n}`);
      assert.equal(w.booked, w.seen.length, 'each request is booked');
    });
  }

  test(`a model that writes one after another is offered wait alone after ${HELD_MOST}, until the script ends`, { skip, timeout: 60_000 }, async () => {
    const w = world('gpt-6.3-astra', (n, { seen }) => (n === 1 ? [exec('call_a', FIRST)] : w.offered(seen.at(-1)).includes('exec') && n < 12 && !w.ended ? [exec(`call_${n}`, SECOND)] : !w.ended ? ((w.ended = true), [wait('call_w')]) : undefined));
    const s = await w.open();
    try {
      await s.send('go');
      assert.equal((await s.turnEnd()).status, 'completed');
    } finally {
      await s.close();
    }
    assert.deepEqual(w.seen.map((body) => w.offered(body).join()), ['exec,wait', ...Array(HELD_MOST).fill('exec,wait'), 'wait', 'exec,wait']);
    assert.deepEqual(w.ran, ['slow first', 'charge first']);
    assert.equal(w.booked, w.seen.length);
  });

  test('an answer that can never be read while a script runs is asked for again a few times, each booked, and the turn ends failed', { skip, timeout: 60_000 }, async () => {
    const w = world('gpt-6.3-astra', (n) => (n === 1 ? [exec('call_a', FIRST)] : `data: {"type":"response.output_item.done","item":{"type":"custom_tool_call"\n\n`));
    const s = await w.open();
    let end;
    try {
      await s.send('go');
      end = await s.turnEnd();
    } finally {
      await s.close();
    }
    assert.equal(end.status, 'failed', JSON.stringify(end));
    assert.equal(w.seen.length, 1 + 6, 'the script, then one try and five more');
    assert.equal(w.booked, w.seen.length);
    assert.ok(!w.ran.some((call) => call.endsWith('second')));
  });

  test('a crash with one script running and another held: neither runs again, and one sent anew starts at once and runs once', { skip, timeout: 60_000 }, async () => {
    const died = new AbortController();
    const asked = Promise.withResolvers();
    let resumed = false;
    const w = world('gpt-6.3-astra', async (n) => {
      if (resumed) return (resumed = false), [exec('call_c', SECOND)];
      if (n === 1) return [exec('call_a', `// @exec: {"yield_time_ms": 100}\nawait tools.charge({ of: 'first' });\nawait tools.hold({ of: 'first' });`)];
      if (n === 2) return [exec('call_b', SECOND)];
      if (n === 3) return asked.resolve(), new Promise((_, no) => died.signal.addEventListener('abort', () => no(new Error('cut')), { once: true }));
    });
    const a = await w.open(died.signal);
    await a.send('go');
    await Promise.all([asked.promise, w.inScript.promise]);
    for (let i = 0; !(await w.logged('Script completed')); i++) {
      assert.ok(i < 400, "setup: the held script's answer is in the log before the crash");
      await new Promise((done) => setTimeout(done, 50));
    }
    died.abort(new Error('the process died'));
    await a.turnEnd();
    await a.close();
    assert.deepEqual(w.ran, ['charge first', 'hold first']);
    resumed = true;
    const b = await w.open();
    try {
      await b.recover();
      assert.equal((await b.turnEnd()).status, 'completed');
    } finally {
      await b.close();
    }
    assert.deepEqual(w.ran.slice(2).toSorted(), ['bash second', 'charge second', 'lookup second'], 'only the script sent anew ran, once');
    assert.match(w.told('call_b'), /Not run: the script in cell 1/, 'the model still reads that the held one did not run');
    assert.match(w.told('call_c'), /second ran/);
  });
});
