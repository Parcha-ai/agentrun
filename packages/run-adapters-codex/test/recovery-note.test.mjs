// What Codex is told about a host tool's call that a crash cut off (harness.ts repairOutput): the call's replay policy
// as the run's log recorded it when the call started, through the kernel's tool bridge and drive, then this adapter's
// own text. No Codex binary: the log and the function that reads it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INTERRUPTED_TEXT, openDrive } from '@parcha/agentrun-kernel/kernel';
import { placeSubmissions, recoveryNote, toolBridge } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { repairOutput } from '../dist/harness.js';
import { codeMode, SHOWN_STREAM } from '../dist/code-mode.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hang = () => new Promise(() => {});
/** A host tool as the adapter hands it to the kernel: a name, a schema and its replay policy. */
const tool = (name, replay, execute) => ({ name, description: name, inputSchema: { type: 'object' }, replay, execute });

/** A turn in which a `safe` host tool (c1) and a `never` one (c2) were each cut off mid-call, as the next drive reads it. */
async function cutOff() {
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open('cut'), signal: new AbortController().signal });
  await first.submit({ id: 's1', kind: 'prompt', text: 'Look it up, then pay.' });
  await placeSubmissions(first, [first.pending()[0]]);
  const bridge = toolBridge(first, [tool('read_page', 'safe', hang), tool('pay', 'never', hang)], { live: false, serial: false });
  void bridge.call('read_page', {}, 'c1').catch(() => {});
  await pause(30);
  void bridge.call('pay', {}, 'c2').catch(() => {});
  await pause(30);
  // The process stops here; the next drive opens the same log.
  const next = await openDrive({ writer: await store.open('cut'), signal: new AbortController().signal });
  return next.state();
}

const call = (callId, name) => ({ callId, name, arguments: '{}', answered: false, line: 0 });

test("a host tool's call a crash cut off is told by its own replay policy: a safe one may be repeated, a never one may have taken effect", async () => {
  const state = await cutOff();
  assert.equal(state.effects.get('tool:c1')?.replay, 'safe', "the log recorded the safe tool's policy when its call started");
  assert.equal(state.effects.get('tool:c2')?.replay, 'never', "the log recorded the never tool's policy when its call started");
  // The output Codex gets for each call it has no output for.
  assert.equal(repairOutput(state, call('c1', 'read_page')), 'Interrupted before it reported a result. It is safe to repeat.');
  assert.equal(repairOutput(state, call('c2', 'pay')), INTERRUPTED_TEXT);
  assert.match(INTERRUPTED_TEXT, /may or may not have taken effect/);
});

test("a cut-off call's output says what the recovery note of the same turn says of it, never the opposite", async () => {
  // Both reach Codex on the same resume: the note as the turn's message, the output as the call's.
  const state = await cutOff();
  const told = Object.fromEntries(recoveryNote(state).calls.map((c) => [c.callId, c.status]));
  assert.deepEqual(told, { c1: 'retryable', c2: 'interrupted' });
  assert.match(repairOutput(state, call('c1', 'read_page')), /It is safe to repeat\./);
  assert.doesNotMatch(repairOutput(state, call('c2', 'pay')), /safe to repeat/);
});

test("a completed call that returned images, its answer not yet recorded by Codex, is repaired as its text and a line on its images: never their data as JSON", async () => {
  // The kernel tool records a result with images as { text, images } (kernel process/tools.ts bridgeTool); a crash before Codex wrote
  // the call's output leaves it dangling, and the repair must not hand the model the images' base64 as text. What Codex
  // is handed is the item after code mode's recoverItems, which both repairs (with a recovery note and without) run on
  // repairOutput's items before they are injected: that is what is checked.
  const DATA = 'iVBORw0KGgo'.repeat(2000);
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('pic'), signal: new AbortController().signal });
  await drive.submit({ id: 's1', kind: 'prompt', text: 'Look at the chart.' });
  await placeSubmissions(drive, [drive.pending()[0]]);
  const read = tool('read', 'safe', async () => ({ text: 'Read chart.png (image/png, 22000 bytes).', images: [{ mimeType: 'image/png', data: DATA }] }));
  await toolBridge(drive, [read], { live: false }).call('read', {}, 'c4');
  const next = await openDrive({ writer: await store.open('pic'), signal: new AbortController().signal });
  const state = next.state();
  assert.equal(state.effects.get('tool:c4')?.status, 'completed', 'the call completed and its outcome is in the log');
  const journal = { append() {}, flush: async () => {}, read: async () => [] };
  const mode = codeMode({ ctx: next, machine: {}, journal, logged: new Set(), synced: async () => {}, bridge: { get: () => undefined }, log() {}, lines: [], rpc: () => ({ request: async () => ({}) }), guard: (p) => p, threadId: () => 't', tries: 1 });
  const items = [{ type: 'function_call_output', call_id: 'c4', output: repairOutput(state, call('c4', 'read')) }];
  await mode.recoverItems(items, [{ callId: 'c4', name: 'read', type: 'function_call' }], [], -1);
  const output = items[0].output;
  assert.equal(output.includes(DATA.slice(0, 32)), false, `no image data in the repaired output: ${output.slice(0, 160)}`);
  assert.equal(output.startsWith('Read chart.png (image/png, 22000 bytes).'), true, `the call's own text first: ${output.slice(0, 160)}`);
  assert.match(output, /1 image .*not shown again/, 'it says an image was returned and is not shown again');
});

test("a call still running in the drive that holds the session is never told it is safe to repeat, whatever its policy", async () => {
  // A call this drive started and has not finished: it may still be running, so even a safe one may have taken effect.
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('live'), signal: new AbortController().signal });
  await drive.submit({ id: 's1', kind: 'prompt', text: 'Look it up.' });
  await placeSubmissions(drive, [drive.pending()[0]]);
  void toolBridge(drive, [tool('read_page', 'safe', hang)], { live: false }).call('read_page', {}, 'c3').catch(() => {});
  await pause(30);
  const state = drive.state();
  assert.deepEqual([state.effects.get('tool:c3')?.status, state.effects.get('tool:c3')?.replay], ['running', 'safe']);
  assert.equal(recoveryNote(state).calls.find((c) => c.callId === 'c3')?.status, 'running');
  assert.equal(repairOutput(state, call('c3', 'read_page')), 'Interrupted: the session stopped while this call ran. It may have taken effect: check before repeating it.');
});

test("a turn's recovery note is injected once on each thread: a resume of the thread told is not told again, a new thread in its place (a restart) is", async () => {
  // A turn cut off, recovered, cut off again, and then resumed on a thread started in place of the one the note went to
  // (harness.ts CONVERSATION_RESTARTED): that thread holds none of what the first was told.
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open('twice'), signal: new AbortController().signal });
  await first.submit({ id: 's1', kind: 'prompt', text: 'Pay the invoice.' });
  await placeSubmissions(first, [first.pending()[0]]);
  void toolBridge(first, [tool('pay', 'never', hang)], { live: false }).call('pay', {}, 'c5').catch(() => {});
  await pause(30);
  const next = await openDrive({ writer: await store.open('twice'), signal: new AbortController().signal });
  const streams = new Map();
  const journal = {
    append(stream, data) { streams.set(stream, [...(streams.get(stream) ?? []), { data }]); },
    flush: async () => {},
    read: async (stream) => streams.get(stream) ?? [],
  };
  const told = [];
  const rpc = () => ({ request: async (method, params) => { if (method === 'thread/inject_items') told.push([params.threadId, params.items[0].content[0].text]); return {}; } });
  let thread = 't1';
  const mode = codeMode({ ctx: next, machine: {}, journal, logged: new Set(), synced: async () => {}, bridge: { get: () => undefined }, log() {}, lines: [], rpc, guard: (p) => p, threadId: () => thread, tries: 1 });
  const note = recoveryNote(next.state());
  await mode.resumeTurn(note, []);
  assert.deepEqual(told.map(([id]) => id), ['t1'], 'the thread is told once');
  assert.match(told[0][1], /pay, call c5/);
  await mode.resumeTurn(note, []);
  assert.deepEqual(told.map(([id]) => id), ['t1'], 'a resume of the same thread is not told again');
  thread = 't2';
  await mode.resumeTurn(note, []);
  assert.deepEqual(told.map(([id]) => id), ['t1', 't2'], 'a new thread in its place is told');
  assert.match(told[1][1], /pay, call c5/);
});

test("a turn's recovery note says a call's result is in a recovered script's output only on the thread that output went to: a new thread in its place is told it is not shown", async () => {
  // A turn with a call that completed and one cut off; an earlier recovery's script output on thread t1 told the completed
  // one's result (SHOWN_STREAM). A thread started in place of t1 holds none of that output.
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open('shown'), signal: new AbortController().signal });
  await first.submit({ id: 's1', kind: 'prompt', text: 'Read the page, then pay.' });
  await placeSubmissions(first, [first.pending()[0]]);
  const bridge = toolBridge(first, [tool('read_page', 'safe', async () => ({ text: 'The page.' })), tool('pay', 'never', hang)], { live: false, serial: false });
  await bridge.call('read_page', {}, 'c6');
  void bridge.call('pay', {}, 'c7').catch(() => {});
  await pause(30);
  const next = await openDrive({ writer: await store.open('shown'), signal: new AbortController().signal });
  const note = recoveryNote(next.state());
  const told = async (thread, records) => {
    const streams = new Map([[SHOWN_STREAM, records.map((data) => ({ data }))]]);
    const journal = { append(stream, data) { streams.set(stream, [...(streams.get(stream) ?? []), { data }]); }, flush: async () => {}, read: async (stream) => streams.get(stream) ?? [] };
    let text;
    const rpc = () => ({ request: async (method, params) => { if (method === 'thread/inject_items') text = params.items[0].content[0].text; return {}; } });
    await codeMode({ ctx: next, machine: {}, journal, logged: new Set(), synced: async () => {}, bridge: { get: () => undefined }, log() {}, lines: [], rpc, guard: (p) => p, threadId: () => thread, tries: 1 }).resumeTurn(note, []);
    return text;
  };
  const shownOn = (threadId) => [{ since: note.turn.since, callIds: ['c6'], ...(threadId ? { threadId } : {}) }];
  assert.match(await told('t1', shownOn('t1')), /read_page, call c6: completed\. Its result is in the output of the script that made the call, above\./, 'on the thread the output went to');
  const fresh = await told('t2', shownOn('t1'));
  assert.doesNotMatch(fresh, /above/, `a new thread is not pointed at output it does not hold: ${fresh}`);
  assert.match(fresh, /read_page, call c6: completed/);
  assert.doesNotMatch(await told('t1', shownOn(undefined)), /above/, 'a record that names no thread counts for none');
});
