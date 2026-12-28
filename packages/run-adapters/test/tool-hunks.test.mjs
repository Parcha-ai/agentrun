// An edit's hunks beside a host tool's answer (HostTool `hunks`): for a person's display alone. Kept with the call's
// recorded outcome, so a call answered from the record has them, and in nothing a model is told of that record.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { bridgeTool, recoveryNote, resumeUnstartedCalls, toolBridge } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const HUNKS = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-SHOWN-OLD', '+SHOWN-NEW'] }];
const TEXT = 'Successfully replaced 1 block(s) in a.ts.';
const editTool = (ran) => bridgeTool({ name: 'edit', description: 'Edit.', inputSchema: { type: 'object' }, replay: 'never', call: async () => (ran.push('edit'), { text: TEXT, hunks: HUNKS }) });

async function driveOf(store, key) {
  return openDrive({ writer: await store.open(key), signal: new AbortController().signal });
}

test('a call answers with its hunks, and so does the same call answered from the record; nothing runs twice', async () => {
  const store = memorySessionStore();
  const ran = [];
  const first = toolBridge(await driveOf(store, 'hunks'), [editTool(ran)]);
  assert.deepEqual(await first.call('edit', {}, 'c1'), { text: TEXT, isError: false, hunks: HUNKS });
  const drive = await driveOf(store, 'hunks');
  const second = toolBridge(drive, [editTool(ran)]);
  assert.deepEqual(await second.call('edit', {}, 'c1'), { text: TEXT, isError: false, hunks: HUNKS });
  // A call a crash left with no result in a CLI's transcript is settled with them too.
  const settled = [];
  await resumeUnstartedCalls(drive, second, [{ callId: 'c1', tool: 'edit', args: {} }], async (_call, outcome) => void settled.push(outcome));
  assert.deepEqual(settled, [{ text: TEXT, isError: false, hunks: HUNKS }]);
  assert.deepEqual(ran, ['edit']);
});

test("the recovery note tells a model the call's text as before, never its hunks", async () => {
  const store = memorySessionStore();
  const drive = await driveOf(store, 'note');
  await toolBridge(drive, [editTool([])]).call('edit', {}, 'c1');
  const note = recoveryNote(drive.state());
  assert.deepEqual(note.calls.map((call) => [call.status, call.output]), [['completed', TEXT]]);
  assert.doesNotMatch(note.text, /SHOWN/);
});
