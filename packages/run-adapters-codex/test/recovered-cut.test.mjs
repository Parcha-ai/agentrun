// A result told again from the log (a runner lost between a result's record and the harness's own, code-mode.ts
// recoverItems) is cut as the bridge cuts it: inside no span the host's finder names (SessionIO.crosses), and, where the
// bridge recorded its cut, keeping no more than that. A stand-in finder: the span is a value written in the text.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { boundKey, boundResult, BuiltinCalls, contextNote, failureText, NativeJournal, openTurn, placeSubmissions, recoveryNote, toolBridge } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codeMode, NESTED_STREAM } from '../dist/code-mode.js';
import { repairOutput } from '../dist/harness.js';
import { execRecoveryOutput, waitResumedText } from '../dist/scripts.js';

const VALUE = 'planted-value-0123456789-abcdefghijklmnopqrstuvwxyz-planted';
/** Every place a cut could show part of VALUE. */
const parts = Array.from({ length: VALUE.length - 11 }, (_, i) => VALUE.slice(i, i + 12));
/** No part of VALUE beside VALUE whole, which the host's own cut of held values takes out. */
const none = (text, what) => assert.deepEqual(parts.filter((part) => text.replaceAll(VALUE, '').includes(part)), [], what);
const some = (text) => parts.some((part) => text.replaceAll(VALUE, '').includes(part));
/** The finder of VALUE in whatever text it is asked about, as it stands or as JSON quotes it. */
const crosses = (text, at) => {
  for (let i = text.indexOf(VALUE); i >= 0; i = text.indexOf(VALUE, i + 1)) if (i < at && at < i + VALUE.length) return [i, i + VALUE.length];
  return undefined;
};
const SMALL = { contextWindow: 16_384 };
/** A text whose cut at `at` characters stands in the middle of VALUE. */
const over = (at) => `${'r'.repeat(at - 30)}${VALUE}${'s'.repeat(60_000)}`;
const KEPT = Number(/kept (\d+) of/.exec(boundResult('r'.repeat(70_000), SMALL).text)[1]);

test('a result bound again: the finder moves the cut, and a recorded cut is never passed, whatever the window is now', () => {
  const whole = over(KEPT);
  assert.ok(some(boundResult(whole, SMALL).text), 'without the finder the cut stands inside');
  none(boundResult(whole, { ...SMALL, crosses }).text);
  const known = { kept: KEPT - 30, whole: whole.length, max: 12_288 };
  none(boundResult(whole, SMALL, known).text, 'the recorded cut alone holds it, with no finder');
  none(boundResult(whole, undefined, known).text, 'nor does a larger window show more');
  assert.equal(boundResult('short', SMALL, known).text, 'short', "another text's record says nothing of this one");
});

test("a recovered script's output: a quoted result, a shared cap and the last line kept are cut by the finder", () => {
  const nested = (callId, text, bound) => ({ callId, tool: 'lookup', store: { status: 'completed', text, ...(bound ? { bound } : {}) } });
  // Every length around the caps the output is fitted to: the value stands at each place once.
  for (let at = 1_000; at < 14_000; at += 24) {
    const text = execRecoveryOutput([nested('e1', over(at)), nested('e2', over(at))], [], { ...SMALL, crosses });
    none(text, `at ${at}`);
  }
  // A last line that begins inside the value.
  const split = `${VALUE.slice(0, 20)}\n${VALUE.slice(20)}`;
  const twoLines = (text, at) => { const i = text.indexOf(split); return i >= 0 && i < at && at < i + split.length ? [i, i + split.length] : undefined; };
  none(execRecoveryOutput([nested('e1', `${'r'.repeat(60_000)}${split}`)], [], { ...SMALL, crosses: twoLines }), 'the last line');
  none(waitResumedText('1', [{ callId: 'e1', tool: 'lookup', resumed: { text: over(KEPT), isError: false, ran: true } }], { ...SMALL, crosses }), 'an answer since');
});

/** A session whose turn made `calls` ([callId, text]), each result written, and whose runner was then lost. */
async function lost(calls, options = {}, args = {}) {
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open('s'), signal: new AbortController().signal });
  await first.submit({ id: 's1', kind: 'prompt', text: 'Look it up.' });
  await placeSubmissions(first, [first.pending()[0]]);
  const since = openTurn(first.state()).since;
  const texts = new Map(calls);
  const tools = calls.map(([callId]) => ({ name: `lookup_${callId}`, description: 'Looks up.', inputSchema: { type: 'object' }, replay: 'safe', execute: async () => texts.get(callId) }));
  for (const [callId] of calls) await toolBridge(first, tools, { live: false, serial: false, ...options }).call(`lookup_${callId}`, args, callId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { ctx: await openDrive({ writer: await store.open('s'), signal: new AbortController().signal }), since };
}

for (const [how, budget, bridge] of [['the finder', { ...SMALL, crosses }, { budget: SMALL }], ['the recorded cut, its finder gone since', SMALL, { budget: SMALL, crosses }]]) {
  test(`a result written, its runner lost, the session taken up again: nothing of the value reaches Codex, by ${how}`, async () => {
    const { ctx, since } = await lost([['call_1', over(KEPT)], ['exec-1', over(KEPT)]], bridge);
    if (how !== 'the finder') assert.equal(ctx.state().effects.get(boundKey('call_1')).output.kept, KEPT - 30);
    const ties = [{ callId: 'exec-1', exec: 'call_exec', since }];
    const journal = { append() {}, flush: async () => {}, read: async (stream) => (stream === NESTED_STREAM ? ties.map((data) => ({ data })) : []) };
    const mode = codeMode({ ctx, machine: {}, journal, logged: new Set(), synced: async () => {}, bridge: { get: () => undefined }, log() {}, lines: [], rpc: () => ({ request: async () => ({}) }), guard: (p) => p, threadId: () => 't', waitMs: () => 1_000, declined: '', budget });
    const direct = { callId: 'call_1', name: 'lookup_call_1', type: 'function_call' };
    const items = [{ type: 'function_call_output', call_id: 'call_1', output: repairOutput(ctx.state(), direct) }, { type: 'custom_tool_call_output', call_id: 'call_exec', output: '' }];
    await mode.recoverItems(items, [direct, { callId: 'call_exec', name: 'exec', type: 'custom_tool_call' }], [], since);
    for (const { output } of items) {
      assert.match(output, /rrrrrrrr/, 'the start of the result is told');
      none(output);
    }
  });
}

test('the notes a session is taken up with quote a result and an input cut by the finder', async () => {
  const input = (at) => ({ q: over(at).slice(0, 4_000) });
  const { ctx } = await lost([['call_1', over(1_500)], ['call_2', over(2_000)]], {}, input(300));
  assert.ok(some(recoveryNote(ctx.state()).text), 'without the finder');
  none(recoveryNote(ctx.state(), { crosses }).text);
  // The same calls of a turn that ended, as a new session of the agent is told them.
  const journal = new NativeJournal(ctx);
  journal.message({ type: 'turn', status: 'completed' });
  await journal.flush();
  assert.match(contextNote(ctx.state()), /lookup_call_1/);
  assert.ok(some(contextNote(ctx.state())), 'without the finder');
  none(contextNote(ctx.state(), crosses));
});

test("a built-in's result as it is recorded, and what an interrupted call had written, are cut by the finder", async () => {
  const drive = await openDrive({ writer: await memorySessionStore().open('b'), signal: new AbortController().signal });
  const calls = new BuiltinCalls(drive, { live: false, crosses });
  for (const isError of [false, true]) {
    const callId = `b-${isError}`;
    assert.deepEqual(await calls.begin({ callId, name: 'Bash', input: {}, replay: 'never' }), { run: true });
    await calls.end(callId, { text: over(8_000), isError });
    const { result } = await calls.begin({ callId, name: 'Bash', input: {}, replay: 'never' });
    assert.equal(result.isError, isError);
    assert.match(result.text, /^rrrrrrrr/);
    none(result.text);
  }
  const interrupted = { message: 'interrupted', interrupted: true, partial: [over(2_000)] };
  assert.ok(some(failureText(interrupted)), 'without the finder');
  none(failureText(interrupted, undefined, crosses));
});

test('the notes quote nothing of a result beside what its recorded cut kept, though the finder no longer names the value', async () => {
  // A long value from 900 on: the cut at the bound falls inside it, so 900 characters are kept, fewer than a note quotes.
  const long = 'v'.repeat(14_000);
  const whole = `${'r'.repeat(900)}${long}${'s'.repeat(50_000)}`;
  const inLong = (text, at) => { const i = text.indexOf(long); return i >= 0 && i < at && at < i + long.length ? [i, i + long.length] : undefined; };
  const { ctx } = await lost([['call_1', whole], ['call_2', whole]], { budget: SMALL, crosses: inLong });
  assert.equal(ctx.state().effects.get(boundKey('call_1')).output.kept, 900);
  // A result kept by its end, as a shell's is: what stands before is not told, nor the start.
  const shell = `START${'s'.repeat(60_000)}THE-END`;
  await ctx.effect('tool:call_3', { name: 'tool.shell', replay: 'never', input: {} }, async () => shell);
  await ctx.effect(boundKey('call_3'), { name: 'bound', replay: 'safe', input: null }, async () => ({ kept: 700, whole: shell.length, max: 12_288, end: true }));
  // A record that measures another text than the one the note words: none of it.
  await ctx.effect('tool:call_4', { name: 'tool.other', replay: 'never', input: {} }, async () => 'not-the-measured-text'.repeat(200));
  await ctx.effect(boundKey('call_4'), { name: 'bound', replay: 'safe', input: null }, async () => ({ kept: 700, whole: 99_999, max: 12_288 }));
  const told = (note) => {
    assert.match(note, /r{900}… \[\d+ more characters\]/);
    assert.doesNotMatch(note, /vvv/);
    assert.match(note, /\[59312 characters before this, left out here\]\s+s{693}THE-END/);
    assert.doesNotMatch(note, /START/);
    assert.match(note, /\[99999 characters, left out here\]/);
    assert.doesNotMatch(note, /not-the-measured/);
  };
  told(recoveryNote(ctx.state()).text);
  const journal = new NativeJournal(ctx);
  journal.message({ type: 'turn', status: 'completed' });
  await journal.flush();
  told(contextNote(ctx.state()));
});
