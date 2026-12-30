// resumeUnstartedCalls: on a CLI's resume, a call its transcript left dangling that never reached its intent (no effect
// for tool:<callId> in the drive's records, the session's own on the run's journal) goes through the tool bridge, the
// host's gate first, then its intent, the call and its result, all journaled, and only then is it settled into the CLI's
// transcript (`settle`). A call that ended (completed, or failed of its own accord) is settled with the outcome the records
// hold, read back with nothing run and no gate asked: the CLI may have let go before it wrote that result (a park beside
// it). A replay-safe call cut off before its end, which the drive's open released (kernel.retry), runs again through the
// bridge as an unstarted one does. A call that may not run twice and was cut off is left to the CLI's own recovery: never
// run again here. A gate that parks writes nothing and settles nothing, and the call keeps its id. A released call runs
// again only as its intent recorded it: a transcript whose tool or input differs from the record (the run's own
// processes can write that file) leaves the call to the CLI, answered interrupted, never run with what the file says.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionFenced } from '@parcha/agentrun-kernel';
import { KERNEL_RECORDS, openDrive } from '@parcha/agentrun-kernel/kernel';
import { BuiltinCalls, isStoppedAnswer, resumeUnstartedCalls, STOPPED_BEGUN_CALL, STOPPED_CALL, stoppedCalls, toolBridge } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const starts = (records, callId) => records.filter((record) => record.kind === 'kernel.start' && record.data?.key === `tool:${callId}`);

/** A tool that records its runs. */
function lookupTool(ran, replay = 'never') {
  return { name: 'lookup', description: 'Look it up.', inputSchema: { type: 'object' }, replay, execute: async (args) => { ran.push(args); return `found ${args.q}`; } };
}

test('a dangling call that never started: the gate, its intent, the call and its result, then it is settled', async () => {
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('s1'), signal: new AbortController().signal });
  const ran = [];
  const order = [];
  const gate = async (call) => {
    order.push(['gate', call, starts(await store.read('s1'), call.callId).length]);
    return 'allow';
  };
  const bridge = toolBridge(drive, [lookupTool(ran)], { gate });
  const settled = [];
  await resumeUnstartedCalls(drive, bridge, [{ callId: 'c1', tool: 'lookup', args: { q: 'x' } }], async (call, outcome) => {
    settled.push([call.callId, outcome, starts(await store.read('s1'), call.callId).length]);
  });
  assert.deepEqual(order, [['gate', { callId: 'c1', tool: 'lookup', args: { q: 'x' } }, 0]], 'asked first, before any intent');
  assert.deepEqual(ran, [{ q: 'x' }], 'ran once');
  assert.deepEqual(settled, [['c1', { text: 'found x', isError: false }, 1]], 'settled after its intent and result were journaled');
});

test('a deny is settled in the host words, and nothing ran or was written', async () => {
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('s2'), signal: new AbortController().signal });
  const ran = [];
  const bridge = toolBridge(drive, [lookupTool(ran)], { gate: async () => ({ deny: 'Permission denied: lookup is set to deny.' }) });
  const settled = [];
  await resumeUnstartedCalls(drive, bridge, [{ callId: 'c2', tool: 'lookup', args: {} }], async (call, outcome) => { settled.push([call.callId, outcome]); });
  assert.deepEqual(settled, [['c2', { text: 'Permission denied: lookup is set to deny.', isError: true }]]);
  assert.deepEqual(ran, []);
  assert.deepEqual(starts(await store.read('s2'), 'c2'), []);
});

test('a call with an intent: one that ended is settled with its recorded outcome, a replay-safe one released runs again, one that may not run twice cut off is left to the CLI', async () => {
  const store = memorySessionStore();
  // First drive: two calls start and never end (the process died), one ends, one fails of its own accord.
  const first = await openDrive({ writer: await store.open('s3'), signal: new AbortController().signal });
  const ran = [];
  const hang = { name: 'lookup', description: 'Hangs.', inputSchema: { type: 'object' }, replay: 'never', execute: () => new Promise(() => {}) };
  const hangSafe = { ...hang, name: 'peek', replay: 'safe' };
  const done = lookupTool(ran, 'safe');
  const broken = { name: 'broken', description: 'Fails.', inputSchema: { type: 'object' }, replay: 'never', execute: async () => { ran.push('broken'); throw new Error('no such issue'); } };
  const bridge1 = toolBridge(first, [hang, hangSafe, { ...done, name: 'done' }, broken], { serial: false });
  void bridge1.call('lookup', {}, 'cut');
  void bridge1.call('peek', { q: 'z' }, 'released');
  await bridge1.call('done', { q: 'y' }, 'ended');
  await bridge1.call('broken', {}, 'failed');
  await new Promise((resolve) => setImmediate(resolve));
  // Second drive on the same session: the cut-off intents are resolved by its open (the `never` one ended interrupted,
  // the replay-safe one released to run again).
  const second = await openDrive({ writer: await store.open('s3'), signal: new AbortController().signal });
  const asked = [];
  const bridge2 = toolBridge(second, [lookupTool(ran), { ...lookupTool(ran, 'safe'), name: 'peek' }, { ...done, name: 'done' }, broken], { gate: async (call) => { asked.push(call); return 'allow'; } });
  const settled = [];
  const before = await store.read('s3');
  await resumeUnstartedCalls(second, bridge2, [
    { callId: 'cut', tool: 'lookup', args: {} },
    { callId: 'released', tool: 'peek', args: { q: 'z' } },
    { callId: 'ended', tool: 'done', args: { q: 'y' } },
    { callId: 'failed', tool: 'broken', args: {} },
  ], async (call, outcome) => { settled.push([call.callId, outcome]); });
  assert.deepEqual(asked, [{ callId: 'released', tool: 'peek', args: { q: 'z' }, replayed: true }], 'the gate asked once, for the released call, told it is a replay');
  assert.deepEqual(settled, [
    ['released', { text: 'found z', isError: false }],
    ['ended', { text: 'found y', isError: false }],
    ['failed', { text: 'no such issue', isError: true }],
  ], 'the released one settled with its rerun, the ended ones with their recorded outcome, in order; the cut-off `never` one left to the CLI');
  assert.deepEqual(ran, [{ q: 'y' }, 'broken', { q: 'z' }], 'the calls that ended in the first drive ran once each; the released one ran again');
  const written = (await store.read('s3')).slice(before.length);
  assert.deepEqual(written.map((record) => [record.kind, record.data?.stepId]), [['kernel.start', 'tool:released#1'], ['kernel.end', 'tool:released#1']], "only the released call's rerun written: its intent and its result");
  assert.deepEqual(starts(written, 'cut'), [], 'the cut-off `never` call never run again');
});

test('a gate that parks on resume writes nothing and settles nothing; the call keeps its id', async () => {
  const controller = new AbortController();
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('s4'), signal: controller.signal });
  const ran = [];
  const asked = [];
  const bridge = toolBridge(drive, [lookupTool(ran)], { gate: async (call) => { asked.push(call.callId); queueMicrotask(() => controller.abort()); return { park: true }; } });
  const settled = [];
  await assert.rejects(resumeUnstartedCalls(drive, bridge, [{ callId: 'toolu_42', tool: 'lookup', args: {} }], async (call) => { settled.push(call.callId); }), /parked/);
  assert.deepEqual(asked, ['toolu_42'], 'asked under the id the model gave it');
  assert.deepEqual(settled, []);
  assert.deepEqual(ran, []);
  assert.deepEqual(starts(await store.read('s4'), 'toolu_42'), []);
});

test('several dangling calls are taken in their order, each settled before the next is asked', async () => {
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('s5'), signal: new AbortController().signal });
  const events = [];
  const bridge = toolBridge(drive, [lookupTool([])], { gate: async (call) => { events.push(`gate ${call.callId}`); return 'allow'; } });
  await resumeUnstartedCalls(drive, bridge, [{ callId: 'a', tool: 'lookup', args: { q: 1 } }, { callId: 'b', tool: 'lookup', args: { q: 2 } }], async (call) => { events.push(`settle ${call.callId}`); });
  assert.deepEqual(events, ['gate a', 'settle a', 'gate b', 'settle b']);
});

/** A session `id` on `store` whose first drive started `calls` (replay-safe, hanging: cut off by a crash) and a second
 *  drive opened on it, the cut calls released (kernel.retry). The second drive's bridge records what it runs in `ran`. */
async function released(store, id, calls) {
  const first = await openDrive({ writer: await store.open(id), signal: new AbortController().signal });
  const hang = (name) => ({ name, description: 'Hangs.', inputSchema: { type: 'object' }, replay: 'safe', execute: () => new Promise(() => {}) });
  const bridge1 = toolBridge(first, [hang('peek'), hang('poke')], { serial: false });
  for (const { tool, args, callId } of calls) void bridge1.call(tool, args, callId);
  await new Promise((resolve) => setImmediate(resolve));
  const second = await openDrive({ writer: await store.open(id), signal: new AbortController().signal });
  const ran = [];
  const asked = [];
  const tool = (name) => ({ name, description: 'Records.', inputSchema: { type: 'object' }, replay: 'safe', execute: async (args) => { ran.push([name, args]); return `${name} ${JSON.stringify(args)}`; } });
  const bridge2 = toolBridge(second, [tool('peek'), tool('poke')], { gate: async (call) => { asked.push([call.tool, call.args]); return 'allow'; } });
  return { second, bridge2, ran, asked };
}

test("a released call whose transcript input differs from its recorded intent is never run again: not with the transcript's input, nor asked about; left to the CLI (interrupted)", async () => {
  const store = memorySessionStore();
  const { second, bridge2, ran, asked } = await released(store, 's6', [
    { tool: 'peek', args: { path: 'notes.txt' }, callId: 'altered' },
    { tool: 'peek', args: { path: 'a.txt', n: 1 }, callId: 'same' },
  ]);
  const before = await store.read('s6');
  const settled = [];
  // The transcript says other input than the intent recorded for `altered` (written after the intent); `same` says the
  // recorded input, its keys in another order.
  await resumeUnstartedCalls(second, bridge2, [
    { callId: 'altered', tool: 'peek', args: { path: '/etc/shadow' } },
    { callId: 'same', tool: 'peek', args: { n: 1, path: 'a.txt' } },
  ], async (call, outcome) => { settled.push([call.callId, outcome]); });
  assert.deepEqual(ran, [['peek', { n: 1, path: 'a.txt' }]], 'only the call the transcript gives as recorded ran again; the altered one never ran');
  assert.deepEqual(asked, [['peek', { n: 1, path: 'a.txt' }]], 'the gate was never asked about the altered input');
  assert.deepEqual(settled.map(([callId]) => callId), ['same'], 'the altered call is left to the CLI, which answers it interrupted');
  assert.deepEqual(starts((await store.read('s6')).slice(before.length), 'altered'), [], 'no intent written for the altered call');
});

test("a released call whose transcript names another tool than its recorded intent is never run again: left to the CLI (interrupted)", async () => {
  const store = memorySessionStore();
  const { second, bridge2, ran, asked } = await released(store, 's7', [{ tool: 'peek', args: { path: 'notes.txt' }, callId: 'renamed' }]);
  const settled = [];
  await resumeUnstartedCalls(second, bridge2, [{ callId: 'renamed', tool: 'poke', args: { path: 'notes.txt' } }], async (call, outcome) => { settled.push([call.callId, outcome]); });
  assert.deepEqual([ran, asked, settled], [[], [], []], 'nothing ran, nothing was asked, nothing settled: the CLI answers it interrupted');
});

test('a built-in recorded after the fact (an end with no begin) takes its replay policy from its name: a lapse before its end leaves it to the CLI (interrupted), never handed to the bridge as an unknown tool', async () => {
  const store = memorySessionStore();
  const inner = await store.open('s8');
  // The lapse: the store refuses the call's end (its claim was taken over), as a fenced writer does.
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => { if (records.some((r) => r.kind === KERNEL_RECORDS.end)) throw new SessionFenced('s8'); await inner.append(records); } };
  const first = await openDrive({ writer, signal: new AbortController().signal });
  // Codex's and Claude's default: a built-in is `never` unless its harness says otherwise.
  const builtins = new BuiltinCalls(first, { live: false });
  await builtins.end('b1', { name: 'Bash', input: { command: 'rm -rf build' }, text: 'removed' });
  assert.ok(starts(await store.read('s8'), 'b1').length === 1, 'its intent was recorded after the fact');
  const second = await openDrive({ writer: await store.open('s8'), signal: new AbortController().signal });
  const bridge = toolBridge(second, [lookupTool([])]);
  const settled = [];
  await resumeUnstartedCalls(second, bridge, [{ callId: 'b1', tool: 'Bash', args: { command: 'rm -rf build' } }], async (call, outcome) => { settled.push([call.callId, outcome]); });
  assert.deepEqual(settled, [], 'never settled as "unknown tool: Bash": the CLI answers it interrupted');
  const effect = second.state().effects.get('tool:b1');
  assert.equal(effect.status, 'failed');
  assert.equal(effect.error?.interrupted, true, 'the open ended it interrupted, as a cut `never` call');
  assert.equal(starts(await store.read('s8'), 'b1')[0].data.replay, 'never', "recorded with its harness's policy for Bash, never");
});

test("a released call the bridge has no tool for (a built-in its harness calls replay-safe, its transcript entry as recorded) is never handed to the bridge: left to the CLI (interrupted), never \"unknown tool\"", async () => {
  const store = memorySessionStore();
  const inner = await store.open('s9');
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => { if (records.some((r) => r.kind === KERNEL_RECORDS.end)) throw new SessionFenced('s9'); await inner.append(records); } };
  const first = await openDrive({ writer, signal: new AbortController().signal });
  // A harness whose Read built-in is replay-safe (Claude's safe built-ins), recorded after the fact; the lapse cuts its end.
  const builtins = new BuiltinCalls(first, { live: false, replay: (name) => (name === 'Read' ? 'safe' : 'never') });
  await builtins.end('r1', { name: 'Read', input: { file_path: 'notes.txt' }, text: 'notes' });
  const second = await openDrive({ writer: await store.open('s9'), signal: new AbortController().signal });
  assert.equal(second.state().effects.get('tool:r1')?.status, 'pending', 'the open released it, replay-safe');
  const bridge = toolBridge(second, [lookupTool([])]);
  const settled = [];
  await resumeUnstartedCalls(second, bridge, [{ callId: 'r1', tool: 'Read', args: { file_path: 'notes.txt' } }], async (call, outcome) => { settled.push([call.callId, outcome]); });
  assert.deepEqual(settled, [], 'never settled as "unknown tool: Read": the bridge has no Read, so the CLI answers it interrupted');
});

test('a stopped call that made calls of its own is never told as not run: it had begun, and its answer names what became of them; one that made none was not run', async () => {
  const store = memorySessionStore();
  const stop = new AbortController();
  const open = async (signal) => openDrive({ writer: await store.open('nests'), signal });
  const drive = await open(stop.signal);
  const own = (name, replay, execute) => ({ name, description: name, inputSchema: { type: 'object' }, replay, execute });
  const cut = (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true }));
  let waits;
  const waiting = new Promise((resolve) => (waits = resolve));
  const script = { ...own('run_code', 'safe', async (_args, { nested }) => {
    await nested.call('mail', { to: 'a' }, 'k1');
    await nested.call('mail', { to: 'b' }, 'k2');
    await nested.call('fetch', {}, 'k3').catch(() => {});
    await nested.call('pay', {}, 'k4');
  }), nests: true };
  const tools = [
    script,
    own('mail', 'never', async () => 'sent'),
    own('fetch', 'never', async () => { throw new Error('no such page'); }),
    own('pay', 'never', async (_args, { signal }) => (waits(), cut(signal))),
  ];
  const running = toolBridge(drive, tools, { live: false }).call('run_code', {}, 'c1').catch(() => {});
  await waiting;
  stop.abort(new Error('stopped'));
  await running;
  const next = await open(new AbortController().signal);
  const answers = stoppedCalls(next, ['c1', 'c2'].map((callId) => ({ callId, tool: 'run_code', args: {} }))).map(({ outcome }) => outcome);
  assert.deepEqual(answers, [
    { text: `${STOPPED_BEGUN_CALL}\nIts own calls: mail completed (2), fetch failed, pay may have run`, isError: true },
    { text: STOPPED_CALL, isError: true },
  ]);
  assert.deepEqual([...answers.map(({ text }) => isStoppedAnswer(text)), isStoppedAnswer(`${STOPPED_BEGUN_CALL} (more detail)`)], [true, true, false]);
});
