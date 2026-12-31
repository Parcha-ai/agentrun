// A nested call made while an older code-mode script is still open. The pinned binary and its real code-mode host, through
// the adapter, with a scripted Responses provider behind the session's proxy. No network.
//
// Codex names a nested call's script (its cell) nowhere in its protocol or its rollout, only in its log, on stderr: the
// adapter reads it there (scripts.ts CODEX_CELL_LOG). So a call a second script makes beside an open one is that script's,
// and a `never` tool's call runs once. Where no line can name it, it is declined, and the answer names the open script and
// how to end it.
//
// Without the binary these skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing or different binary fails.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as scripts from '../dist/scripts.js';

const { Scripts } = scripts;
const codexCellLine = (line) => scripts.codexCellLine(line);
import { CODE, skip, until, words, world } from './children-world.mjs';

const exec = (callId, input) => ({ type: 'custom_tool_call', name: 'exec', call_id: callId, input });
const wait = (callId, cell, args = {}) => ({ type: 'function_call', name: 'wait', call_id: callId, arguments: JSON.stringify({ cell_id: cell, ...args }) });
const charged = (n) => exec(`call_${n}`, `text(await tools.lookup({ q: ${JSON.stringify(n)} }));`);
/** A script that yields at once and stays open while its `hold` is out. */
const OPEN = '// @exec: {"yield_time_ms": 200}\ntext(await tools.lookup({ q: "hold" }));';

/** A turn whose model answers its request `k` with `answers[k]`: `lookup` is a `never` tool, its "hold" call out until the
 *  model has been asked `holds` times more. The model's second answer comes once `ran` calls have run. */
async function turn(t, answers, { ran = 1, holds = 1 } = {}) {
  const held = Promise.withResolvers();
  const logs = [];
  const w = world(t, CODE, async (_who, k) => {
    if (k === 1) await until(() => w.ran.length >= ran);
    if (k >= holds) held.resolve();
    return answers[k] ?? [words('done')];
  }, { subagents: false, call: async ({ q }) => (q === 'hold' ? held.promise.then(() => 'held') : `found ${q}`), more: { log: (message) => logs.push(message) } });
  const session = await w.open_();
  await session.send('go');
  const end = await session.turnEnd();
  await session.close();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  /** What the model was told of `callId`, by the request after. */
  const told = (callId) => w.bodies.flatMap(({ body }) => body.input).find((item) => item.call_id === callId && /_output$/.test(item.type));
  return { w, logs, told: (callId) => JSON.stringify(told(callId)?.output) };
}

test("a second script's never call beside an open one is tied to its own script and runs once", { skip, timeout: 120_000 }, async (t) => {
  const { w, logs, told } = await turn(t, [
    [exec('call_open', OPEN), charged('second')],
    [wait('call_wait', '1', { terminate: true })],
  ], { ran: 2 });
  assert.deepEqual(w.ran.toSorted(), ['hold', 'second'], 'each ran once');
  assert.match(told('call_second'), /found second/, 'the second script was handed its result');
  assert.match(told('call_open'), /Script running with cell ID 1/, 'setup: the first script was open');
  assert.deepEqual(logs.filter((m) => /declined/.test(m)), []);
});

test("a never call whose script cannot be known is declined, naming the open script and how to end it; after that the same call runs once", { skip, timeout: 120_000 }, async (t) => {
  // Two more scripts in the open one's answer, neither of which yields or ends before the adapter's wait for Codex's lines
  // does: Codex has named no cell for either, so whose the second one's call is cannot be told.
  const busy = '// @exec: {"yield_time_ms": 60000}\nawait new Promise((r) => setTimeout(r, 18_000));';
  const { w, told } = await turn(t, [
    [exec('call_open', OPEN), charged('second'), exec('call_third', busy)],
    [wait('call_wait', '1', { terminate: true })],
    [charged('again')],
  ], { holds: 2 }); // Out until the script is terminated: it can't end by itself first.
  const said = told('call_second');
  assert.match(said, /Not run: the script in cell 1 is still open/, said);
  assert.match(said, /call wait with cell_id \\+"1\\+"/, said);
  assert.match(said, /terminate set to true/, said);
  assert.match(told('call_wait'), /Script terminated/);
  assert.match(told('call_again'), /found again/);
  assert.deepEqual(w.ran, ['hold', 'again'], 'the declined call did not run, and the one made after the open script ended ran once');
});

/** A rollout reader fed the lines of `ids`' execs, those of `yielded` having yielded on their cell. */
function reader(ids, yielded = {}) {
  const scripts = new Scripts();
  const line = (payload) => scripts.note(JSON.stringify({ type: 'response_item', payload }));
  for (const id of ids) line({ type: 'custom_tool_call', name: 'exec', call_id: id, input: 'text(1)' });
  for (const [id, cell] of Object.entries(yielded)) line({ type: 'custom_tool_call_output', call_id: id, output: `Script running with cell ID ${cell}\nWall time 0.1 seconds` });
  return { scripts, line };
}
const logged = () => true;

test('a nested call is tied by the cell Codex names: to that script, or to the only one with no cell yet, else to none', () => {
  const cells = { open: '1', second: '2', 'exec-own': '1', 'exec-new': '2', 'exec-old': '3' };
  const cellOf = (id) => cells[id];
  const { scripts } = reader(['open', 'second'], { open: '1' });
  assert.deepEqual(scripts.tie(undefined, logged, 'exec-own', cellOf), { kind: 'tied', exec: 'open' });
  assert.deepEqual(scripts.tie(undefined, logged, 'exec-new', cellOf), { kind: 'tied', exec: 'second' });
  assert.deepEqual(reader(['open', 'second'], { open: '1' }).scripts.tie(undefined, logged, 'exec-new', () => undefined), { kind: 'ambiguous', live: ['open', 'second'], open: ['1'] }, 'no line names the call');
  // Two scripts with no cell named: either could be the call's.
  const two = reader(['open', 'second', 'third'], { open: '1' }).scripts;
  assert.deepEqual(two.tie(undefined, logged, 'exec-new', (id) => (id === 'exec-new' ? '2' : undefined)), { kind: 'ambiguous', live: ['open', 'second', 'third'], open: ['1'] });
  // A call of a script that has finished stays its own, never the one that runs now.
  const ended = reader(['old', 'now'], { old: '3' });
  ended.line({ type: 'function_call', name: 'wait', call_id: 'w', arguments: '{"cell_id":"3","terminate":true}' });
  ended.line({ type: 'function_call_output', call_id: 'w', output: 'Script terminated\nWall time 0.1 seconds' });
  assert.deepEqual(ended.scripts.tie(undefined, logged, 'exec-old', cellOf), { kind: 'tied', exec: 'old' });
  // The call's cell is another script's than the only one known: its own line is still to come.
  assert.deepEqual(reader(['open'], { open: '1' }).scripts.tie(undefined, logged, 'exec-new', cellOf), { kind: 'none' });
});

test("Codex's log lines name a nested call's cell and an exec's, and no other line does", () => {
  const nested = '2026-12-01T08:00:00.000000Z  INFO codex_otel.trace_safe: event.name="codex.tool_call_received" conversation.id=c call_id="exec-00000000-0000-4000-8000-000000000001" tool_name="lookup" tool_namespace="functions" tool_source="code_mode" cell.id="g2:1" runtime_tool_call_id="tool-1"';
  const ran = '2026-12-01T08:00:00.000000Z  INFO codex_code_mode::timing: code-mode host operation completed event.name="codex.code_mode.host_timing" conversation_id=c turn_id=t call_id=call_a cell_id="3" tool_name="exec" code_mode_host_duration_ns=1';
  assert.deepEqual(codexCellLine(nested), { id: 'exec-00000000-0000-4000-8000-000000000001', cell: 'g2:1' });
  assert.deepEqual(codexCellLine(ran), { id: 'call_a', cell: '3' });
  // A line of those targets with no cell is read and kept out of what app-server's stderr says.
  assert.equal(codexCellLine('2026-12-01T08:00:00Z  INFO codex_otel.trace_safe: event.name="codex.sse_event"'), null);
  assert.equal(codexCellLine(ran.replace('tool_name="exec"', 'tool_name="wait"')), null);
  // What a host said on its stderr, as Codex logs it, is not one, whatever it prints.
  assert.equal(codexCellLine(`2026-12-01T08:00:00Z DEBUG codex_core::code_mode_host: code-mode host stderr: ${nested}`), undefined);
  assert.equal(codexCellLine("thread 'main' panicked at src/main.rs:1:1"), undefined);
});
