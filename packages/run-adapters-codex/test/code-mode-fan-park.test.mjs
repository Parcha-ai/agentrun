// A code-mode script's replay-safe calls run a few at a time (harness.ts NESTED_SLOTS). A park at the host's gate ends the
// drive at once for this harness (a CLI's park lets its claim go), so siblings of the parked call may be running when it
// does. Across the park and the resume, every call runs at most once, the parked one runs once its resume allows it,
// and the turn completes. The actual pinned Codex, with a scripted model behind the local proxy: no credentials, no
// network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-fan-park-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const say = (n) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] });
/** How long each read takes: its siblings are still running when the parked one's park ends the drive. */
const READ_MS = 400;

// `sealed`: the session's log refuses every write once the park lands, as the runner's gate seals a parking claim's journal:
// a sibling that ends after it has no outcome in the log, and the resume tells the script it was cut short.
for (const sealed of [false, true]) test(`a park at the gate while a script's replay-safe calls run beside it${sealed ? ', its log sealed at the park' : ''}: each runs at most once, the parked one on the resume, and the turn completes`, { skip, timeout: 120_000 }, async (t) => {
  assert.ok(!problem, problem);
  const seen = [];
  const script = 'const r = await Promise.all(Array.from({ length: 8 }, (_, i) => tools.read({ q: `r${i}` }))); text(String(r.length));';
  const fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    const n = seen.length;
    const items = n === 1 ? [{ type: 'custom_tool_call', name: 'exec', input: script, call_id: 'call_exec_1' }] : [say(n)];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch });
  const ran = [];
  const read = { name: 'read', description: 'Read a thing.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => {
    await new Promise((resolve) => setTimeout(resolve, READ_MS));
    ran.push(args.q);
    return { text: `read ${args.q}` };
  } };
  const spec = { key: 's1', label: 'root', system: [], tools: [read], context: 'fresh' };
  const store = memorySessionStore();
  let parked;
  let shut = false;
  const wasParked = new Promise((resolve) => { parked = resolve; });
  const first = new AbortController();
  const inner = await store.open('s1');
  const writer = !sealed ? inner : { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: (records) => {
    if (shut) throw new Error('the journal is sealed: the run is parking');
    return inner.append(records);
  } };
  // The gate parks the call that reads r5, as a person's approval or a cap would; the rest run.
  const a = await adapter.open(spec, { writer, models: MODELS, signal: first.signal, onEvent: () => {}, gate: async (call) => {
    if (call.args?.q !== 'r5') return 'allow';
    shut = true;
    parked();
    return { park: true };
  } });
  t.after(() => a.close());
  await a.send('Read eight things.');
  await wasParked;
  // A CLI's park lets its claim go at once: the drive ends with the parked call's siblings still running.
  first.abort(new Error('parked'));
  await a.turnEnd().catch(() => undefined);
  await a.close();
  const before = [...ran];
  await new Promise((resolve) => setTimeout(resolve, READ_MS * 2));

  const b = await adapter.open(spec, { writer: await store.open('s1'), models: MODELS, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow' });
  t.after(() => b.close());
  await b.recover();
  const end = await b.turnEnd();
  await b.close();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  const counts = Object.groupBy(ran, (q) => q);
  for (const [q, runs] of Object.entries(counts)) assert.equal(runs.length, 1, `${q} ran ${runs.length} times: ${JSON.stringify(ran)}`);
  assert.ok(!before.includes('r5'), `the parked call did not run before its resume: ${JSON.stringify(before)}`);
  assert.ok(ran.includes('r5'), 'the parked call ran on its resume');
  // What the script is told of its calls: none twice, a result only for a call that ran, the parked one's among them. A
  // sibling the seal cut short is told so and safe to repeat, never as done; one asked after the park never reached the
  // log, as a queued call's never does with the calls one at a time.
  // Each later request carries the whole history: the exec's output once.
  const told = [...new Set(seen.slice(1).flatMap((body) => body.input ?? []).filter((item) => item.call_id === 'call_exec_1' && /_output$/.test(item.type ?? '')).map((item) => JSON.stringify(item.output)))].join('\n');
  const lines = told.match(/\\n\d\. read [^\\]*(\\"read r\d\\")?/g) ?? [];
  assert.ok(lines.length >= 1 && lines.length <= 8, `at most the eight calls are told: ${told.slice(0, 600)}`);
  const results = lines.map((line) => /read (r\d)\\"$/.exec(line)?.[1]).filter(Boolean);
  assert.equal(new Set(results).size, results.length, `no call's result is told twice: ${JSON.stringify(results)}`);
  for (const q of results) assert.ok(ran.includes(q), `${q}'s result is told, and it ran`);
  assert.ok(results.includes('r5'), `the parked call's result is told: ${JSON.stringify(results)}`);
});
