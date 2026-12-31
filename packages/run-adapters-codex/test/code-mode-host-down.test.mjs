// A code-mode model's script that the code-mode host did not run fails its turn, naming codex-code-mode-host; it never ends
// "completed" with no tool run, and never waits on the host without end. Codex answers an exec in its own words, with no
// script status, when the host is off, did not start, answered outside its protocol, died with the script in it, or (since
// 0.174.0) went quiet with the script in it for about a minute, and ends its turn completed.
//  - Pure: an exec's output counts as the script's only under one of Codex's script status headers (scripts.ts SCRIPT_STATUS),
//    or as Codex's answer to an exec the model wrote wrong (EXEC_MISTAKES), which it can put right; anything else is unrun.
//    Only the output's first text is read: a header a script printed comes after Codex's own, never in its place. What a
//    script notify()s is one more output under its exec's call id, named `exec`: the script's words, never Codex's answer.
//    A host that ended with the script in it is a script the model is told it lost (scripts.ts LOST_SCRIPT), and the turn goes
//    on, until LOST_IN_A_ROW of those in a row.
//  - The pinned binary holds every header and every one of those answers, so a Codex release that rewords one fails here,
//    at its pin bump. "Script failed" is built at run time, so the real host's answer to a script that throws holds it.
//  - The pinned binary, through the adapter, with a scripted provider behind the session's proxy, and a host beside it that
//    does not run the script: none there, one that exits, one that answers bytes that are not the protocol, one that never
//    answers; a stand-in host (code-mode-stand-in-host.mjs, gRPC on its stdio as Codex 0.174.0 speaks to its host) that goes
//    wrong at each step of the protocol, or goes quiet at one. The real host killed as it is handed the script, killed once
//    the script's nested call ran, and out of memory under a script loses the script alone. The controls have the real host: the tool
//    runs, a script that throws fails as the script's own failure, a script that prints a header or Codex's words for a dead
//    host completes, a script that notify()s its progress before or past its yield completes, and each exec the model wrote wrong (EXEC_MISTAKES, with no host beside Codex at all) is told so; each
//    turn completes. Codex starts `codex-code-mode-host` from its own directory, so each case puts the pinned binary in a
//    directory of its own (a hard link, else a copy).
//  - The stand-in app-server (fake-app-server.mjs): Codex's answer when the host is turned off ("code-mode host is
//    disabled"), which the adapter's own config never does; such an answer to an exec whose nested call ran, which fails the
//    turn all the same; and a nested call that runs past the host's allowed silence.
// A host gone silent ends its script once in a turn, not the run (code-mode-silent-host.test.mjs): each row here that fails a
// turn for silence goes silent twice.
// No network. Without the binary its tests skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing one fails.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { findCodex } from '../dist/binary.js';
import * as scripts from '../dist/scripts.js';
import { verifyCodexBinary } from '../dist/verify.js';

const harnessUrl = new URL('../dist/harness.js', import.meta.url).href;
const spyUrl = new URL('./fixtures/code-mode-admission-spy.mjs', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(context.parentURL === harnessUrl && specifier === './code-mode.js' ? spyUrl : specifier, context);
  },
});
const { codexAdapter } = await import('@parcha/agentrun-harness-codex').finally(() => hooks.deregister());
const { HOST_SILENCE_MS, observeCodeMode } = await import(spyUrl);
const { CODEX_IDLE_MS, CODEX_LOG_FILTER, NESTED_SLOTS, hostSaid, stderrSince } = await import(harnessUrl);

env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const STAND_IN_HOST = fileURLToPath(new URL('./code-mode-stand-in-host.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-host-down-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;

/** Codex's answers to an exec whose script its host did not run, as 0.164.0 and then 0.174.0 (gRPC) word them (probed): no
 *  script status. */
const UNRUN = [
  'failed to spawn code-mode host /opt/codex/bin/codex-code-mode-host: host executable was not found',
  'gRPC code-mode session opening failed: code: \'The service is currently unavailable\', message: "code-mode host transport failed", source: tonic::transport::Error(Transport, hyper::Error(Io, Custom { kind: BrokenPipe, error: "stream closed because of a broken pipe" }))',
  'gRPC code-mode session opening failed: code: \'Operation is not implemented or not supported\', message: "stand-in serves no such service"',
  'gRPC code-mode session opening failed: code: \'Internal error\', message: "failed to decode Protobuf message: invalid wire type value: 6"',
  'gRPC code-mode session opening failed: code: \'The service is currently unavailable\', message: "session lease ended before opening"',
  'gRPC code-mode host timed out waiting for session opening response',
  'gRPC code-mode execution failed: code: \'Internal error\', message: "stand-in will not run it"',
  'gRPC code-mode execution returned cell 9 instead of 1',
  'gRPC code-mode host timed out waiting for execution response',
  'gRPC code-mode host timed out waiting for execution outcome response',
  'code-mode host is disabled',
  'failed to spawn code-mode host /opt/codex/bin/codex-code-mode-host: No such file or directory (os error 2)',
  'code-mode host exited during handshake',
  'failed to write code-mode host hello: Broken pipe (os error 32)',
  'timed out negotiating with the code-mode host',
  'failed to read code-mode host hello: code-mode IPC frame length 1701080931 exceeds 67108864 bytes',
  'code-mode host returned an invalid handshake response: HostHello(HostHello { selected_version: ProtocolVersion(99) })',
  'code-mode host exited with status exit status: 1',
  'code-mode host exited with status signal: 9 (SIGKILL)',
  'code-mode host closed its stdout',
  'failed to read code-mode host message: failed to decode code-mode IPC frame: unknown field `error`, expected `message`',
  'code-mode host returned initial response for unknown request ID RequestId(77)',
  'aborted by user',
  '',
  'Scripted completed',
  'Script completedly',
  ' Script completed\nWall time 0.1 seconds',
  'Output:\nScript completed',
];
/** Codex's answers to an exec, or to a wait on its cell, whose host's process ended with the script in it (probed). */
const LOST = [
  'gRPC code-mode execution outcome failed: code: \'Unknown error\', message: "h2 protocol error: error reading a body from connection", source: hyper::Error(Body, Error { kind: GoAway(b"", FRAME_SIZE_ERROR, Library) })',
  'gRPC code-mode wait failed: code: \'Unknown error\', message: "h2 protocol error: error reading a body from connection"',
  'gRPC code-mode session closed',
  'gRPC code-mode session lease failed: code: \'Unknown error\', message: "h2 protocol error"',
  'gRPC code-mode session lease closed unexpectedly',
  'gRPC code-mode tool subscription closed unexpectedly',
  'exec runtime ended unexpectedly',
  'gRPC code-mode execution failed: code: \'The service is currently unavailable\', message: "code-mode host transport failed", source: tonic::transport::Error(Transport, hyper::Error(Io, Custom { kind: BrokenPipe, error: "stream closed because of a broken pipe" }))',
];
/** Codex's answer to the first exec after that: nothing of it ran. */
const REPLACED = 'The exec runtime was replaced. Stored values and running cells were lost. Prior external tool operations may have completed; inspect their results before retrying. You may continue with a fresh exec call.';
/** Outputs whose first text is not a header, whatever a later one says: a script's printed "Script completed" never stands in
 *  for Codex's. */
const SPOOFED = [
  [{ type: 'input_text', text: 'code-mode host closed its stdout' }, { type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\n' }],
  [{ type: 'input_text', text: '' }, { type: 'input_text', text: 'Script completed' }],
  'code-mode host exited with status signal: 9 (SIGKILL)\nScript completed\nWall time 0.0 seconds',
];
/** A script's outputs, each under Codex's status header whatever it printed, and Codex's answers to an exec the model wrote
 *  wrong (probed), which the model is told. */
const RAN = [
  'Script completed\nWall time 0.2 seconds\nOutput:\n "found x"',
  'Script completed\nWall time 0.0 seconds\nOutput:\n code-mode host is disabled',
  'Script completed',
  'Script failed\nWall time 0.0 seconds\nOutput:\n Script error:\nError: failed to spawn code-mode host\n    at exec_main.mjs:1:7',
  'Script terminated\nWall time 4.0 seconds\nOutput:\n',
  'Script completed\nWall time 0.0 seconds\nOutput:\n\nScript completed\nWall time 0.0 seconds\nOutput:\n',
];
const MISTAKES = [
  'exec expects raw JavaScript source text (non-empty). Provide JS only, optionally with first-line `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}`.',
  'exec pragma must be valid JSON with supported fields `yield_time_ms` and `max_output_tokens`: key must be a string at line 1 column 2',
  'exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`',
  'exec pragma must be followed by JavaScript source on subsequent lines',
  'exec pragma only supports `yield_time_ms` and `max_output_tokens`; got `nope`',
  'exec pragma fields `yield_time_ms` and `max_output_tokens` must be non-negative safe integers: invalid number',
  'exec pragma field `yield_time_ms` must be a non-negative safe integer',
  'exec pragma field `max_output_tokens` must be a non-negative safe integer',
];
/** The execs the model wrote wrong that the live rows send, each with the fixed part of Codex's answer (EXEC_MISTAKES). */
const MISTAKEN_EXECS = [
  ['an empty exec', '', 'exec expects raw JavaScript source text'],
  ['a pragma that is not JSON', '// @exec: {nope}\ntext(1)', 'exec pragma must be valid JSON with supported fields `yield_time_ms` and `max_output_tokens`: '],
  ['a pragma that is not an object', '// @exec: [1]\ntext(1)', 'exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`'],
  ['a pragma with no script after it', '// @exec: {"yield_time_ms": 100}', 'exec pragma must be followed by JavaScript source on subsequent lines'],
  ['a pragma with an unknown field', '// @exec: {"nope": 1}\ntext(1)', 'exec pragma only supports `yield_time_ms` and `max_output_tokens`; got `'],
  ['a pragma with a negative limit', '// @exec: {"max_output_tokens": -1}\ntext(1)', 'exec pragma fields `yield_time_ms` and `max_output_tokens` must be non-negative safe integers: '],
  ['a pragma whose yield is past a safe integer', '// @exec: {"yield_time_ms": 9007199254740993}\ntext(1)', 'exec pragma field `yield_time_ms` must be a non-negative safe integer'],
  ['a pragma whose output limit is past a safe integer', '// @exec: {"max_output_tokens": 9007199254740993}\ntext(1)', 'exec pragma field `max_output_tokens` must be a non-negative safe integer'],
];

const line = (payload) => JSON.stringify({ timestamp: '2026-12-01T08:00:00Z', type: 'response_item', payload });
/** What reading an exec, then `output` as its answer, says of the script. */
const ended = (output) => {
  const read = new scripts.Scripts();
  read.note(line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: 'text(1)' }));
  return read.note(line({ type: 'custom_tool_call_output', call_id: 'call_1', output }));
};

test('a script lost with its host is told to the model in words of its own, a few times in a row, and one more is a host that runs nothing', () => {
  const exec = (read, id, output) => {
    read.note(line({ type: 'custom_tool_call', name: 'exec', call_id: id, input: 'text(1)' }));
    return read.note(line({ type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text: output }] }));
  };
  for (const text of LOST) assert.deepEqual(exec(new scripts.Scripts(), 'c', text), { kind: 'finished', exec: 'c', output: scripts.LOST_SCRIPT, failed: true });
  assert.deepEqual(exec(new scripts.Scripts(), 'c', REPLACED), { kind: 'finished', exec: 'c', output: REPLACED, failed: true });
  const many = (between) => {
    const read = new scripts.Scripts();
    for (let i = 0; i < scripts.LOST_IN_A_ROW; i++) assert.equal(exec(read, `c${i}`, i % 2 ? REPLACED : LOST[0]).unrun, undefined);
    between(read);
    return exec(read, 'last', LOST[0]).unrun;
  };
  assert.equal(many(() => {}), LOST[0], 'one past the bound is unrun');
  assert.equal(many((read) => exec(read, 'ok', 'Script completed\nWall time 0.1 seconds\nOutput:\n')), undefined, 'a script that ran starts the count again');
  assert.equal(many((read) => read.note(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }))), undefined, 'a new turn starts the count again');
  assert.equal(many((read) => exec(read, 'bad', MISTAKES[0])), LOST[0], 'an exec written wrong says nothing of the host');
});

test("an exec's output is the script's only under Codex's script status header, or as its answer to an exec the model wrote wrong", () => {
  for (const text of UNRUN) {
    for (const output of [text, [{ type: 'input_text', text }]]) {
      const said = ended(output);
      assert.equal(said?.kind, 'finished', text);
      assert.equal(said.unrun, text, `read as unrun: ${JSON.stringify(text)}`);
    }
  }
  for (const output of SPOOFED) assert.notEqual(ended(output)?.unrun, undefined, `a header after the first text is no status: ${JSON.stringify(output)}`);
  for (const text of [...RAN, ...MISTAKES]) {
    for (const output of [text, [{ type: 'input_text', text }, { type: 'input_text', text: '"more"' }]]) {
      const said = ended(output);
      assert.equal(said?.kind, 'finished', text);
      assert.equal(said.unrun, undefined, `the script's own: ${text}`);
    }
  }
});

test("a wait's output on a yielded script is read the same way, and the yields Codex waits on are the script's and the wait's own", () => {
  const read = new scripts.Scripts();
  assert.deepEqual(read.note(line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: '// @exec: {"yield_time_ms": 1500}\ntext(1)' })), { kind: 'opened', exec: 'call_1', input: '// @exec: {"yield_time_ms": 1500}\ntext(1)', yieldMs: 1500 });
  assert.deepEqual(read.note(line({ type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'Script running with cell ID 4\nWall time 1.5 seconds' }] })), { kind: 'yielded', exec: 'call_1', cell: '4' });
  assert.deepEqual(read.note(line({ type: 'function_call', name: 'wait', call_id: 'call_w', arguments: '{"cell_id":"4","yield_time_ms":250}' })), { kind: 'waiting', exec: 'call_1', cell: '4', yieldMs: 250 });
  assert.equal(read.note(line({ type: 'function_call_output', call_id: 'call_w', output: 'code-mode host closed its stdout' }))?.unrun, 'code-mode host closed its stdout');
  assert.equal(scripts.execYieldMs('text(1)'), scripts.EXEC_YIELD_MS);
  assert.equal(scripts.execYieldMs('// @exec: {"yield_time_ms": "soon"}\ntext(1)'), scripts.EXEC_YIELD_MS);
  assert.equal(scripts.execYieldMs('// @exec: {"yield_time_ms": 900000}'), 900_000);
  const again = new scripts.Scripts();
  again.note(line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_2', input: 'text(1)' }));
  again.note(line({ type: 'custom_tool_call_output', call_id: 'call_2', output: 'Script running with cell ID 7\nWall time 30.0 seconds' }));
  assert.deepEqual(again.note(line({ type: 'function_call', name: 'wait', call_id: 'call_w2', arguments: '{"cell_id":"7"}' })), { kind: 'waiting', exec: 'call_2', cell: '7', yieldMs: scripts.WAIT_YIELD_MS });
});

/** The tool-call lines of a real rollout (the pinned Codex, its real host): a script that asked to yield after 300 ms and
 *  notify()d its progress 20 times over 4 s, waited on 1 s at a time. Each notify is one more custom_tool_call_output under
 *  the exec's call id, named `exec`, holding only what the script passed; the first two come right after the exec's
 *  "Script running" answer, the rest after each wait's, and the last two after the wait that says "Script completed". */
const NOTIFIED_ROLLOUT = readFileSync(fileURLToPath(new URL('./fixtures/code-mode-notify-rollout.jsonl', import.meta.url)), 'utf8').trim().split('\n');
const notify = (callId, output) => line({ type: 'custom_tool_call_output', call_id: callId, name: 'exec', output });

test("what a script notify()s under its exec's call id is the script's own words: it neither ends the script nor stands for Codex's status", () => {
  const read = new scripts.Scripts();
  const said = [];
  for (const raw of NOTIFIED_ROLLOUT) {
    const p = JSON.parse(raw).payload;
    const event = read.note(raw);
    if (p.type === 'custom_tool_call_output' && p.name === 'exec') {
      assert.equal(event, undefined, `a notify says nothing of the script: ${p.output}`);
      if (!said.some((e) => e.kind === 'finished')) assert.equal(read.execOn('1'), 'call_exec_1', 'the yielded script still runs on its cell after a notify');
    } else if (event) said.push(event);
  }
  assert.deepEqual(said.map((e) => e.kind), ['opened', 'yielded', 'waiting', 'yielded', 'waiting', 'yielded', 'waiting', 'yielded', 'waiting', 'finished']);
  const end = said.at(-1);
  assert.equal(end.exec, 'call_exec_1');
  assert.equal(end.unrun, undefined, `the wait's "Script completed" is the status: ${end.output}`);
  assert.equal(end.failed, false);
  assert.match(end.output, /^Script completed\n[\s\S]*all 20 read$/);
  assert.deepEqual(read.live(), [], 'the script is done; the notifies after its end open nothing');

  // A notify that reads like a status header is no status: the host that dies after it still leaves the script unrun.
  const spoofed = new scripts.Scripts();
  spoofed.note(line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: 'notify("Script completed")' }));
  assert.equal(spoofed.note(line({ type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'Script running with cell ID 4\nWall time 0.3 seconds\nOutput:\n' }] }))?.kind, 'yielded');
  assert.equal(spoofed.note(notify('call_1', 'Script completed\nWall time 0.0 seconds\nOutput:\n')), undefined);
  spoofed.note(line({ type: 'function_call', name: 'wait', call_id: 'call_w', arguments: '{"cell_id":"4"}' }));
  assert.equal(spoofed.note(line({ type: 'function_call_output', call_id: 'call_w', output: 'code-mode host closed its stdout' }))?.unrun, 'code-mode host closed its stdout');

  // Before the exec's answer, too: a notify is not it, and Codex's answer that follows says how the script went.
  for (const [answer, unrun] of [['code-mode host exited with status signal: 9 (SIGKILL)', 'code-mode host exited with status signal: 9 (SIGKILL)'], [[{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }], undefined]]) {
    const early = new scripts.Scripts();
    early.note(line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_2', input: 'notify("Read 1/2 threads")' }));
    assert.equal(early.note(notify('call_2', 'Read 1/2 threads')), undefined);
    assert.deepEqual(early.live(), ['call_2']);
    const end = early.note(line({ type: 'custom_tool_call_output', call_id: 'call_2', output: answer }));
    assert.equal(end?.kind, 'finished');
    assert.equal(end.unrun, unrun);
  }
});

test("every script status header and every answer to a mistaken exec the adapter reads is in the pinned Codex binary, as written", { skip }, () => {
  assert.equal(problem, undefined, 'the pinned Codex binary is here');
  const { SCRIPT_STATUS, EXEC_MISTAKES } = scripts;
  assert.ok(Array.isArray(SCRIPT_STATUS) && SCRIPT_STATUS.length > 0, 'scripts.ts exports SCRIPT_STATUS');
  assert.ok(Array.isArray(EXEC_MISTAKES) && EXEC_MISTAKES.length > 0, 'scripts.ts exports EXEC_MISTAKES');
  for (const text of MISTAKES) assert.ok(EXEC_MISTAKES.some((prefix) => text.startsWith(prefix)), `an entry covers: ${text}`);
  // Each entry is sent live (MISTAKEN_EXECS): none is on the list unseen.
  assert.deepEqual([...EXEC_MISTAKES].sort(), MISTAKEN_EXECS.map((row) => row[2]).sort(), 'every entry has its live row');
  const bytes = readFileSync(binary.path);
  // "Script failed" is put together at run time: the control whose script throws holds it.
  const missing = [...SCRIPT_STATUS.filter((h) => h !== 'Script failed'), ...EXEC_MISTAKES].filter((words) => bytes.indexOf(Buffer.from(words, 'utf8')) < 0);
  assert.deepEqual(missing, [], `the pinned Codex no longer says these; read its new words and update scripts.ts: ${JSON.stringify(missing)}`);
});

const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const say = (n) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] });

/** `from` placed at `to`: a hard link when the two share a filesystem, else a copy. */
function place(from, to) {
  try { linkSync(from, to); } catch { copyFileSync(from, to); }
}

/** The pinned binary and its real host, each placed once in ROOT, so every case's directory links them, never copies them
 *  again (the binary is some 300 MB, and a tmpdir is often memory). */
const once = new Map();
function local(path) {
  if (!once.has(path)) {
    const to = join(ROOT, `${once.size}-${basename(path)}`);
    place(path, to);
    once.set(path, to);
  }
  return once.get(path);
}

/** The adapter's options for a directory holding the pinned `codex` with the real host beside it, so the adapter's check of
 *  both pins passes when it is made (verify.ts), and its `afterCheck`: what leaves `codex-code-mode-host` the real host, or
 *  makes it a script or nothing, once the adapter is made. That is how a run meets a host that dies or goes missing: after
 *  the check passed. Its host is a stand-in's, in no package's layout, where the jail's wrapper goes: run as Codex starts
 *  it, the jail off whatever this process's setting (code-mode-host-jailed.test.mjs runs the real host jailed). */
function binDir(name, host) {
  const dir = join(ROOT, name);
  mkdirSync(dir);
  place(local(binary.path), join(dir, 'codex'));
  const hostFile = join(dir, 'codex-code-mode-host');
  place(local(join(dirname(binary.path), 'codex-code-mode-host')), hostFile);
  const afterCheck = () => {
    if (host === 'real') return;
    rmSync(hostFile);
    if (host === undefined) return;
    writeFileSync(hostFile, `#!/bin/sh\n${host}\n`);
    chmodSync(hostFile, 0o755);
  };
  return { binary: { path: join(dir, 'codex') }, codeModeHostJail: { mode: 'off' }, afterCheck };
}

/** One turn of a code-mode model whose first answer is an `exec` of `script`; then, if `waitOn` is set, a `wait` on the cell
 *  Codex said the script yielded on; then "done". How it ended, the tool's runs, what Codex told the model of each call, the
 *  session's events and the model's request bodies. `run`: the adapter's own options (the binary, or the stand-in). `steer`:
 *  a person's steer, in the log beside the prompt's placement; the model's first answer is held until the harness sent it. */
async function turn({ model, script, more = [], run, waitOn, backlog, execId = 'call_exec_1', steer, answer }) {
  const ran = [];
  const backlogReady = Promise.withResolvers();
  let heldLookups = 0;
  let ranWhenWaitSent;
  const told = [];
  const running = { now: 0, peak: 0 };
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => {
    running.now += 1;
    running.peak = Math.max(running.peak, running.now);
    try {
      // A call that runs past the host's allowed silence: on the run's clock, which the call moves once the drive has read
      // its exec's line (its rollout tail polls every 100 ms), never in real time.
      if (args.q === 'slow') {
        await new Promise((r) => setTimeout(r, 1_000));
        run.clock.advance(SLOW_MS);
      }
      if (String(args.q).startsWith('tick')) await new Promise((r) => setTimeout(r, TICK_MS));
      if (String(args.q).startsWith('par')) await new Promise((r) => setTimeout(r, PAR_MS));
      if (backlog && ran.length >= backlog.after) {
        if (++heldLookups === NESTED_SLOTS) backlogReady.resolve();
        await backlog.release;
      }
      ran.push(args.q);
      return { text: `found ${args.q}` };
    } finally {
      running.now -= 1;
    }
  } };
  let n = 0;
  let waited = false;
  const asked = [];
  const fetch = async (_url, init) => {
    n += 1;
    asked.push(String(init?.body ?? ''));
    if (n === 1 && steer) {
      // Held past the harness's inbox poll (5 s), so the steer is sent while Codex's turn runs.
      await new Promise((r) => setTimeout(r, 6_000));
    }
    let input = [];
    try { input = JSON.parse(String(init?.body ?? '{}')).input ?? []; } catch {}
    const outputs = input.filter((it) => it.type === 'custom_tool_call_output' || it.type === 'function_call_output').map((it) => (typeof it.output === 'string' ? it.output : (it.output ?? []).map((p) => p.text ?? '').join('\n')));
    told.splice(0, told.length, ...outputs);
    // The latest output that says the script yielded: what it notify()d since comes after it.
    const cell = outputs.map((o) => /^Script running with cell ID (\S+)/.exec(o)?.[1]).findLast(Boolean);
    let items;
    if (n === 1) items = [{ type: 'custom_tool_call', name: 'exec', input: script, call_id: execId }];
    else if (waitOn && cell && !waited) {
      waited = true;
      if (backlog) {
        await backlogReady.promise;
        ranWhenWaitSent = ran.length;
      }
      items = [{ type: 'function_call', name: 'wait', arguments: JSON.stringify({ cell_id: cell, ...waitOn }), call_id: 'call_wait_1' }];
      // The model's words beside its wait: they come before the calls the script makes while the wait lasts.
      if (answer && waitOn.saying) items.unshift({ ...say(n), content: [{ type: 'output_text', text: answer }] });
    } else if (more.length && !(cell && outputs.at(-1) && /^Script running/.test(outputs.at(-1)))) items = [{ type: 'custom_tool_call', name: 'exec', input: more.shift(), call_id: `${execId}_${n}` }];
    else items = [answer && !waitOn?.saying ? { ...say(n), content: [{ type: 'output_text', text: answer }] } : waitOn?.saying ? { ...say(n), content: [{ type: 'output_text', text: '' }] } : say(n)];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { afterCheck, ...options } = run;
  const adapter = codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, ...options });
  afterCheck?.();
  const spec = { key: 'step:host-down', label: 'boot', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const events = [];
  const inner = await store.open(spec.key);
  // A person's steer, as the host places one: a submission in the session's log, recorded with the prompt's placement so
  // it waits for the harness to send it into the turn.
  let steered = false;
  const writer = !steer ? inner : { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: (records) => {
    if (!steered && records.some((r) => r.kind === 'kernel.start' && Array.isArray(r.data?.placed) && r.data.placed.length)) {
      steered = true;
      records.push({ kind: 'kernel.submission', data: { id: 'steer-1', kind: 'steer', text: steer, receivedAt: new Date().toISOString() } });
    }
    return inner.append(records);
  } };
  const session = await adapter.open(spec, { writer, models: MODELS, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  try {
    await session.send('Look one thing up, then say done.');
    const end = await session.turnEnd();
    // The model's words as the session's transcript keeps them, after the script's calls had time to drain.
    const said = async () => assistantSaid(await inner.read());
    return { ...end, ran, ranWhenWaitSent, told, events, asked, said, records: () => inner.read(), peak: running.peak };
  } finally {
    await session.close();
  }
}

/** How often the log says the lookup tool was started, and ended. */
function lookupSteps(records) {
  const started = records.filter((r) => r.kind === 'kernel.start' && r.data?.name === 'tool.lookup').map((r) => r.data.stepId);
  return { started: started.length, ended: records.filter((r) => r.kind === 'kernel.end' && started.includes(r.data?.stepId)).length };
}

/** The transcript's assistant messages in `records`, wherever the log nests them: `{ text, toolCalls }`. */
function assistantSaid(records) {
  const out = [];
  const walk = (v, depth = 0) => {
    if (!v || typeof v !== 'object' || depth > 12) return;
    if (v.type === 'message' && v.role === 'assistant' && typeof v.text === 'string') { out.push({ text: v.text, toolCalls: v.toolCalls ?? [] }); return; }
    for (const k of Object.keys(v)) walk(v[k], depth + 1);
  };
  for (const r of records) walk(r);
  return out;
}

/** One turn of `turn`'s, in a first process that dies once Codex's task_complete is in the log (synced from the rollout),
 *  before the turn's end is written; then a second process on the same session and box recovers it. The second process's
 *  state on open, how its recovery ended the turn, and its events. */
async function crashAfterCodexEnded({ model, script, run }) {
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => ({ text: `found ${args.q}` }) };
  let n = 0;
  const told = [];
  const fetch = async (_url, init) => {
    n += 1;
    const { input = [] } = JSON.parse(String(init?.body ?? '{}'));
    told.splice(0, told.length, ...input.filter((it) => it.type === 'custom_tool_call_output').map((it) => (typeof it.output === 'string' ? it.output : (it.output ?? []).map((p) => p.text ?? '').join(''))));
    const items = n === 1 ? [{ type: 'custom_tool_call', name: 'exec', input: script, call_id: 'call_exec_1' }] : [say(n)];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { afterCheck, ...options } = run;
  const adapter = codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, ...options });
  afterCheck?.();
  const spec = { key: 'step:host-down-crash', label: 'boot', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const first = new AbortController();
  const writer = await store.open(spec.key);
  let dead = false;
  // The journal step that carries Codex's task_complete: once its end is written, its lines are the log's, and the process dies.
  let carrying;
  const dying = {
    ...writer,
    async append(records) {
      if (dead) throw new Error('the process died');
      await writer.append(records);
      for (const r of records) {
        if (r.kind === 'kernel.start' && r.data?.name === 'journal' && JSON.stringify(r.data.input).includes('task_complete')) carrying = r.data.stepId;
        else if (r.kind === 'kernel.end' && carrying !== undefined && r.data?.stepId === carrying) {
          dead = true;
          first.abort(new Error('the process died'));
        }
      }
    },
  };
  const a = await adapter.open(spec, { writer: dying, models: MODELS, signal: first.signal, onEvent: () => {} });
  await a.send('Look one thing up, then say done.');
  await a.turnEnd().catch(() => undefined);
  await a.close().catch(() => undefined);
  assert.ok(dead, "setup: Codex's task_complete reached the log");
  const events = [];
  const b = await adapter.open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  const state = b.state;
  try {
    if (state === 'open_turn') await b.recover();
    const end = state === 'open_turn' ? await b.turnEnd() : {};
    return { ...end, state, events, told, records: await (await store.open(spec.key)).read() };
  } finally {
    await b.close();
  }
}

/** A turn whose script the host did not run to its end: the tool ran `ran` times (none, unless the host died after a nested
 *  call), and the turn, on the timeline too, failed naming the host and why. */
function failedForTheHost(r, why, ran = []) {
  assert.deepEqual(r.ran, ran, 'the tool ran as the script got to it');
  assert.equal(r.status, 'failed', `the turn ended "${r.status}" though the code-mode host did not run the script; Codex told the model ${JSON.stringify(r.told)}`);
  assert.match(String(r.error ?? ''), /^codex-code-mode-host did not run the model's script: /, `the error names the host: ${r.error}`);
  assert.match(String(r.error ?? ''), why, `the error says why: ${r.error}`);
  assert.equal(r.events.filter((e) => e.type === 'turn_end').at(-1)?.status, 'failed', 'the timeline ends the turn failed');
}

/** A turn that completed, with nothing said against the host. */
function completed(r) {
  assert.equal(r.status, 'completed', `the turn: ${r.status} ${r.error ?? ''}; Codex told the model ${JSON.stringify(r.told)}`);
  assert.equal(r.error, undefined);
}

/** A clock the test moves (the adapter's `clock`, which times the host's silence): it stands still between `advance`s, and a
 *  timer fires only when one takes the clock to its time. `armed()` resolves once a timer waits on it. */
function manualClock() {
  let now = Date.now();
  const timers = new Set();
  let waiting = Promise.withResolvers();
  let fired = 0;
  const clock = {
    fired: () => fired,
    now: () => now,
    setTimeout(fire, ms) {
      const timer = { fire, at: clock.now() + ms };
      timers.add(timer);
      waiting.resolve();
      return timer;
    },
    clearTimeout(timer) {
      timers.delete(timer);
      if (!timers.size) waiting = Promise.withResolvers();
    },
    armed: () => waiting.promise,
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at > clock.now() || !timers.delete(timer)) continue;
        if (!timers.size) waiting = Promise.withResolvers();
        fired += 1;
        timer.fire();
      }
    },
  };
  return clock;
}

const LOOKUP_JS = 'text(JSON.stringify(await tools.lookup({ q: "x" })));';
/** A script's progress: `n` notify()s, `ms` apart. */
const NOTIFY_JS = (n, ms) => `for (let i = 1; i <= ${n}; i++) { notify(\`Read \${i}/${n} threads\`); await new Promise((r) => setTimeout(r, ${ms})); }`;
/** How long the tool takes when asked for "slow", on the run's clock: past the silence the host is allowed (code-mode.ts
 *  HOST_SILENCE_MS). */
const SLOW_MS = HOST_SILENCE_MS + 3_000;
/** A `tick` lookup's time: a short call, many of which a script queues at once. */
const TICK_MS = 150;
/** A `par` lookup's time: long enough that calls run one at a time take seconds. */
const PAR_MS = 150;
/** The script the stand-ins that go quiet are handed: it asks Codex to yield after 1 s, so the host's silence is timed from there. */
const QUICK_YIELD_JS = `// @exec: {"yield_time_ms": 1000}\n${LOOKUP_JS}`;
const real = () => binDir(`real-${++dirs}`, 'real');
let dirs = 0;

// The live groups run side by side: the hosts Codex itself gives up on each take up to a minute.
describe('live', { concurrency: true }, () => {
  describe('the real code-mode host runs the script: each turn completes', { concurrency: true }, () => {
    test('control: exec runs the tool', { skip, timeout: 120_000 }, async () => {
      const r = await turn({ model: 'gpt-6-sol', script: LOOKUP_JS, run: real() });
      completed(r);
      assert.deepEqual(r.ran, ['x']);
      assert.match(r.told[0] ?? '', /^Script completed\n/);
    });
    // A script the model ends with code mode's `wait` (terminate) while its calls still queue for the session's one tool slot,
    // then the model's answer. Its queued calls must not run after it ended: on staging they ran on for minutes, held the next
    // script's calls back, and the turn ended with them still open, so the run kept no answer and its spend was released
    // unbilled.
    test("a script ended by the model's wait (terminate) runs none of its calls still queued, and the turn ends on the model's answer", { skip, timeout: 120_000 }, async (t) => {
      // More calls than the script's slots drain before the wait ends it, so some still wait for a slot.
      const CALLS = 200;
      const script = '// @exec: {"yield_time_ms": 300}\nconst r = await Promise.all(Array.from({ length: ' + CALLS + ' }, (_, i) => tools.lookup({ q: `tick${i}` }))); text(String(r.length));';
      const execId = 'call_exec_terminate_order';
      const order = [];
      const terminated = Symbol('Script terminated');
      const release = Promise.withResolvers();
      const finishedBeforeWait = 112;
      t.after(() => release.resolve());
      const log = () => {};
      observeCodeMode.set(log, (code) => {
        const endedScript = code.endedScript;
        t.mock.method(code, 'endedScript', function (callId) {
          const ended = endedScript.call(this, callId);
          if (!ended) order.push(callId);
          return ended;
        });
      });
      t.after(() => observeCodeMode.delete(log));
      const note = scripts.Scripts.prototype.note;
      // Use the rollout end and the admission decision. An admitted call can wait on its journal write before entering the tool.
      t.mock.method(scripts.Scripts.prototype, 'note', function (raw) {
        const event = note.call(this, raw);
        if (event?.kind === 'finished' && event.exec === execId && event.output.startsWith('Script terminated')) {
          order.push(terminated);
          release.resolve();
        }
        return event;
      });
      const answer = 'The script has stopped.';
      // Replay a delayed wait with more than half the calls finished, then keep every slot occupied until termination.
      const r = await turn({ model: 'gpt-6-sol', script, run: { ...real(), log }, execId, answer, waitOn: { terminate: true, yield_time_ms: 1_000 }, backlog: { after: finishedBeforeWait, release: release.promise } });
      await new Promise((resolve) => setTimeout(resolve, (CALLS / NESTED_SLOTS) * TICK_MS));
      completed(r);
      assert.equal(r.ranWhenWaitSent, finishedBeforeWait, 'the fixture held the lookup slots before sending terminate');
      assert.ok(r.told.some((o) => o.startsWith('Script terminated')), `the wait ended the script: ${JSON.stringify(r.told)}`);
      const end = order.indexOf(terminated);
      assert.ok(end >= 0, 'the rollout recorded the script termination');
      assert.deepEqual(order.slice(end + 1), [], 'no bridge call was admitted after the script terminated');
      assert.equal(end, r.ran.length, 'every admitted call ran');
      assert.deepEqual((await r.said()).at(-1), { text: answer, toolCalls: [] });
      // Every call has its outcome in the log: the ones not run say so, never left open as a call that may have run.
      const records = await r.records();
      const started = new Map(records.filter((x) => x.kind === 'kernel.start' && /^tool:exec-/.test(x.data?.key ?? '')).map((x) => [x.data.stepId, x.data.key]));
      const ends = records.filter((x) => x.kind === 'kernel.end' && started.has(x.data?.stepId));
      assert.equal(ends.length, started.size, `every started call ended: ${started.size} started, ${ends.length} ended`);
      const notRun = ends.filter((x) => x.data.status === 'failed' && JSON.stringify(x.data).includes('Not run: the script that made this call had ended'));
      assert.equal(started.size, CALLS, `each of the script's calls has its step: ${started.size}`);
      assert.ok(notRun.length > 0, 'the script terminated while calls were still queued');
      assert.equal(notRun.length, CALLS - r.ran.length, `the calls not run say so: ${notRun.length} of ${CALLS - r.ran.length}; ${JSON.stringify(ends.find((x) => x.data.status !== 'completed')?.data ?? null).slice(0, 300)}`);
    });

    // A script that reads a big file in chunks makes its calls one at a time. The model wrote its answer beside a wait on the
    // script, and the script's calls made during the wait came after the answer: on staging each took the model's words with
    // it, so the turn ended with the answer kept as a message that made a tool call, the run ended "completed" with no
    // answer, and its spend was released unbilled. A script's calls take only the words the model said before
    // the script began.
    test("the model's words beside a wait on its script stay the model's, never a word of the script's calls made during the wait", { skip, timeout: 120_000 }, async () => {
      const script = '// @exec: {"yield_time_ms": 300}\nfor (let i = 0; i < 12; i++) await tools.lookup({ q: `tick${i}` }); text("12");';
      const answer = 'The answer: twelve lookups.';
      const r = await turn({ model: 'gpt-6-sol', script, run: real(), waitOn: { yield_time_ms: 30_000, saying: true }, answer });
      completed(r);
      const said = await r.said();
      const took = said.filter((m) => m.toolCalls.length > 0 && m.text.includes(answer));
      assert.ok(r.ran.length >= 6, `the script's calls ran during the wait: ${r.ran.length}`);
      assert.equal(took.length, 0, `a call of the script took the model's words: ${JSON.stringify(took)}`);
      const last = said.at(-1);
      assert.ok(last && last.toolCalls.length === 0 && last.text === answer, `the turn's last message is the model's answer, its own: ${JSON.stringify(said.slice(-3))}`);
    });

    // The same, with a script whose first call comes only after the model answered beside its wait: the first call takes
    // the words of the answer that carried the script, never words of a later answer.
    test("a script's first call made after the model spoke again takes none of the model's later words", { skip, timeout: 120_000 }, async () => {
      const script = '// @exec: {"yield_time_ms": 300}\nawait new Promise((r) => setTimeout(r, 1500));\nfor (let i = 0; i < 4; i++) await tools.lookup({ q: `tick${i}` }); text("4");';
      const answer = 'The answer: four lookups.';
      const r = await turn({ model: 'gpt-6-sol', script, run: real(), waitOn: { yield_time_ms: 30_000, saying: true }, answer });
      completed(r);
      const said = await r.said();
      const took = said.filter((m) => m.toolCalls.length > 0 && m.text.includes(answer));
      assert.equal(r.ran.length, 4, `the script's calls ran during the wait: ${r.ran.length}`);
      assert.equal(took.length, 0, `the script's first call took the model's later words: ${JSON.stringify(took)}`);
      const last = said.at(-1);
      assert.ok(last && last.toolCalls.length === 0 && last.text === answer, `the turn's last message is the model's answer, its own: ${JSON.stringify(said.slice(-3))}`);
    });

    // A script's calls made at once run at once, a few at a time: one at a time, 300 reads of a workspace took minutes on
    // staging (about 0.45 s each), the model waited on them, and its script was ended before they were done.
    test("a script's replay-safe calls made at once run several at a time, never more than the slot's bound", { skip, timeout: 120_000 }, async () => {
      const script = 'const r = await Promise.all(Array.from({ length: 40 }, (_, i) => tools.lookup({ q: `par${i}` }))); text(String(r.length));';
      const started = Date.now();
      const r = await turn({ model: 'gpt-6-sol', script, run: real(), waitOn: { yield_time_ms: 30_000 } });
      const took = Date.now() - started;
      completed(r);
      assert.equal(r.ran.length, 40, `every call ran: ${r.ran.length}`);
      assert.ok(r.peak > 1 && r.peak <= 8, `calls in flight at once: ${r.peak} (one at a time would take ${40 * PAR_MS} ms; took ${took} ms)`);
    });

    // A coding agent's script that reads a repository's files through its tools all at once. Codex 0.164.0's host died
    // under a few hundred such calls in flight (from 256: "early eof", exit 0, "closed its stdout"), so every run that
    // wrote one failed; 0.174.0's host runs 3,000.
    test('control: a script with 512 nested calls in flight at once runs them all', { skip, timeout: 120_000 }, async () => {
      const script = 'const r = await Promise.all(Array.from({ length: 512 }, (_, i) => tools.lookup({ q: `f${i}` }))); text(String(r.length));';
      const r = await turn({ model: 'gpt-6-sol', script, run: real() });
      completed(r);
      assert.equal(r.ran.length, 512);
      assert.match(r.told[0] ?? '', /^Script completed\n[\s\S]*\n512$/);
    });
    test('control: a script that throws is the script\'s own failure ("Script failed", the header the binary builds at run time)', { skip, timeout: 120_000 }, async () => {
      const r = await turn({ model: 'gpt-6-sol', script: 'throw new Error("the script\'s own failure");', run: real() });
      completed(r);
      assert.match(r.told[0] ?? '', /^Script failed\n/);
    });
    test('control: an exec the model wrote wrong is told so, and the model can put it right', { skip, timeout: 120_000 }, async () => {
      for (const [, script, said] of MISTAKEN_EXECS.slice(0, 3)) {
        const r = await turn({ model: 'gpt-6-sol', script, run: real() });
        completed(r);
        assert.ok((r.told[0] ?? '').startsWith(said), r.told[0]);
      }
    });
    test('control: a script that prints a status header, or Codex\'s words for a dead host, is the script\'s own output under Codex\'s header', { skip, timeout: 120_000 }, async () => {
      for (const printed of ['Script completed\nWall time 0.0 seconds\nOutput:\n', 'code-mode host closed its stdout']) {
        const r = await turn({ model: 'gpt-6-sol', script: `text(${JSON.stringify(printed)});`, run: real() });
        completed(r);
        assert.ok((r.told[0] ?? '').startsWith('Script completed\n') && r.told[0].endsWith(printed), r.told[0]);
      }
    });
    // The script runs a few seconds of real time; the adapter's clock is moved past the host's allowed silence while it does.
    test("control: a script that runs past the host's allowed silence, inside the yield it asked for, completes", { skip, timeout: 120_000 }, async () => {
      const clock = manualClock();
      const ending = turn({ model: 'gpt-6-sol', script: `// @exec: {"yield_time_ms": ${SLOW_MS + 30_000}}\nawait new Promise((r) => setTimeout(r, 5_000));\ntext("late");`, run: { ...real(), clock } });
      await clock.armed();
      clock.advance(SLOW_MS);
      assert.equal(clock.pending(), 1, "setup: the adapter timed the host's silence while the script ran, and the clock passed HOST_SILENCE_MS");
      const r = await ending;
      completed(r);
      assert.match(r.told[0] ?? '', /^Script completed\n/);
    });
    test('control: a script that notify()s its progress and ends inside its yield completes', { skip, timeout: 120_000 }, async () => {
      const r = await turn({ model: 'gpt-6-sol', script: `${NOTIFY_JS(3, 100)}\n${LOOKUP_JS}`, run: real() });
      completed(r);
      assert.deepEqual(r.ran, ['x']);
      assert.match(r.told[0] ?? '', /^Script completed\n/);
      assert.ok(r.told.includes('Read 3/3 threads'), `the model read what the script notified: ${JSON.stringify(r.told)}`);
    });
    test('control: a script that notify()s its progress past its yield, then is waited on, completes under the wait\'s status header', { skip, timeout: 120_000 }, async () => {
      const r = await turn({ model: 'gpt-6-sol', script: `// @exec: {"yield_time_ms": 300}\n${NOTIFY_JS(10, 200)}\n${LOOKUP_JS}`, run: real(), waitOn: { yield_time_ms: 10_000 } });
      completed(r);
      assert.deepEqual(r.ran, ['x']);
      assert.match(r.told[0] ?? '', /^Script running with cell ID /);
      assert.ok(r.told.some((o) => /^Script completed\n[\s\S]*found x/.test(o)), `the wait's output ends the script: ${JSON.stringify(r.told)}`);
      assert.ok(r.told.includes('Read 2/10 threads') && r.told.includes('Read 10/10 threads'), `the model read what the script notified: ${JSON.stringify(r.told)}`);
    });
    test('control: a script that yields, then is waited on, ends under its status header', { skip, timeout: 120_000 }, async () => {
      const r = await turn({ model: 'gpt-6-sol', script: '// @exec: {"yield_time_ms": 200}\nawait new Promise((r) => setTimeout(r, 1500));\ntext(JSON.stringify(await tools.lookup({ q: "late" })));', run: real(), waitOn: { yield_time_ms: 10_000 } });
      completed(r);
      assert.deepEqual(r.ran, ['late']);
      assert.match(r.told.at(-1) ?? '', /^Script completed\n/);
    });
  });

  // Codex answers an exec the model wrote wrong from its text alone: with no host beside it at all, the same answer comes back.
  describe("an exec the model wrote wrong, with no host beside Codex: Codex's answer is the model's to read, and the turn completes", { concurrency: true }, () => {
    for (const [what, script, said] of MISTAKEN_EXECS) {
      test(`${what}: "${said.trim()}"`, { skip, timeout: 120_000 }, async () => {
        const r = await turn({ model: 'gpt-6-sol', script, run: binDir(`mistake-${++dirs}`, undefined) });
        completed(r);
        assert.ok((r.told[0] ?? '').startsWith(said), r.told[0]);
      });
    }
  });

  const sh = (body) => ({ sh: body });
  const realHost = (sh, more) => ({ sh: sh.replaceAll('$STAND_IN', `"${process.execPath}" "${STAND_IN_HOST}"`), ...more });
  // Ended by RLIMIT_DATA (ulimit -d), which counts V8's anonymous mappings on Linux alone: elsewhere the script would take the
  // machine's memory, so the rows that run it skip.
  const skipOom = skip || (process.platform !== 'linux' && 'no RLIMIT_DATA over anonymous mappings here');
  const OOM = 'let a = []; for (;;) a.push(new Array(1e6).fill(Math.random()));';
  const SPOOF = 'text("Script completed\\nWall time 0.0 seconds\\nOutput:\\n");';
  const standIn = (mode) => ({ sh: `exec "${process.execPath}" "${STAND_IN_HOST}" ${mode}` });
  const NO_STATUS = /Codex answered it with no script status: \S/;
  /** The host's words first, as it said them on its stderr, then Codex's answer. */
  const saidFirst = (words) => new RegExp(`^codex-code-mode-host did not run the model's script: the host said ${JSON.stringify(words).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}; Codex answered it with no script status: \\S`);
  /** A stand-in that goes quiet in `mode`'s way with the script in it, and says so in its row's file ($QUIET). Its row's clock
   *  is moved from there, past the adapter's silence check (HOST_SILENCE_MS past the script's 1 s yield), so the check ends
   *  the turn seconds in, never Codex's own timeout (0.174.0: about a minute of real time; its words are in UNRUN). */
  const quietStandIn = (mode) => ({ sh: `STAND_IN_QUIET="$QUIET" exec "${process.execPath}" "${STAND_IN_HOST}" ${mode}`, script: QUICK_YIELD_JS, quiet: true });
  /** The adapter's words for the host's silence: 61 s on its clock, the yield and HOST_SILENCE_MS. */
  const SILENT = new RegExp(`^codex-code-mode-host did not run the model's script: the host left it unanswered for ${Math.round((1_000 + HOST_SILENCE_MS) / 1000)} s$`);
  /** A host Codex itself gives up on, on its own clock (real time, which no clock of the adapter's moves): its row waits it out,
   *  with the adapter's clock standing still, so its bound, about as long, never ends the turn first. */
  const codexTimesOut = (host) => ({ ...host, waits: 'codex' });
  const BROKEN = [
    // The host does not start.
    ['no host binary beside Codex', undefined, NO_STATUS],
    // Codex either sees the exit first or writes its hello into the closed pipe first: both are a failed start.
    // What the host said on its stderr as it went (Codex logs it at debug, CODEX_LOG_FILTER) is the turn's error's too.
    ['a host that exits 1 at start', sh('echo "stand-in host: refusing to start" >&2\nexit 1'), saidFirst('stand-in host: refusing to start')],
    // A jail that refuses to start the host (agentrun-jail's words, exit 126): its words name the cause.
    ['a jail that refuses the host at start', sh('echo "agentrun-jail: threads: the hard RLIMIT_NPROC 63 leaves no room above the uid\'s 70 tasks; nothing ran" >&2\nexit 126'), saidFirst("agentrun-jail: threads: the hard RLIMIT_NPROC 63 leaves no room above the uid's 70 tasks; nothing ran")],
    // Codex sees one of two answers first, the exit or its hello's write into the closed pipe: each is a failed start, at any delay.
    ...[10, 20, 30, 40, 50].map((ms) => [`a host that exits 1 ${ms} ms after its start`, sh(`sleep 0.0${ms / 10}\nexit 1`), NO_STATUS]),
    ['a host that exits 0 at start', sh('exit 0'), NO_STATUS],
    ['a host that kills itself (SIGKILL) at start', sh('kill -9 $$'), NO_STATUS],
    ['a host whose interpreter is missing', sh('exec /nonexistent/interp'), NO_STATUS],
    ['a host that floods its stderr, then exits 1', sh('head -c 2000000 /dev/zero | tr "\\0" x >&2\nexit 1'), NO_STATUS],
    ['a host that closes its stdout at start and stays up', sh('exec 1>&-\nexec sleep 600'), NO_STATUS],
    ['a host that closes its stdin at start and stays up', codexTimesOut(sh('exec 0<&-\nexec sleep 600')), NO_STATUS],
    ['a host that answers bytes that are not the protocol', sh('printf "not-the-protocol"\ncat >/dev/null'), NO_STATUS],
    ["a host that never answers, past Codex's handshake timeout", codexTimesOut(sh('exec sleep 600')), NO_STATUS],
    // The host goes wrong at a step of the protocol (gRPC on its stdin and stdout: an HTTP/2 connection, the session's
    // OpenSession stream, then each script's Execute stream).
    ['a host that serves no code-mode service', standIn('open-unimplemented'), NO_STATUS],
    ['a host that refuses the session', standIn('open-error'), NO_STATUS],
    ['a host that answers the session with bytes that are no protocol buffer', standIn('open-notproto'), NO_STATUS],
    ['a host that ends the session stream without opening the session', standIn('open-ended'), NO_STATUS],
    ['a host that exits 0 as the session opens', standIn('open-exit0'), NO_STATUS],
    ['a host that exits 1 as the session opens', standIn('open-exit1'), NO_STATUS],
    // Codex waits a while for the session to open, then gives up on its own and answers the exec in its words.
    ['a host that never opens the session', codexTimesOut({ ...standIn('open-hang'), script: QUICK_YIELD_JS }), NO_STATUS],
    ['a host that refuses the script', standIn('execute-error'), NO_STATUS],
    ['a host that starts the script, then ends it with the outcome of a cell Codex never started', standIn('started-stray'), NO_STATUS],
    ['a host that starts the script, ends its stream, and runs on', standIn('started-ended'), /omitted its initial outcome/],
    // The host goes quiet once the session is open. Codex 0.164.0 waited on it without end (the adapter's own silence check,
    // HOST_SILENCE_MS past the script's yield, ended the turn); Codex 0.174.0 gives up on its own about a minute in, and
    // answers the exec in its words. The check still bounds it, and is what these rows prove, on their own clock.
    ['a host that opens the session, then never answers the script', quietStandIn('opened-hang'), SILENT],
    ['a host that opens the session, then closes its stdout and stays up', quietStandIn('opened-closeout'), SILENT],
    ['a host that opens the session with no limits, then never answers the script', quietStandIn('nolimits-hang'), SILENT],
    ['a host that starts the script, then goes quiet', quietStandIn('started-hang'), SILENT],
  ];

  // The host's process ends with the script in it. The script failed, in words the model reads, and the turn goes on: a script
  // that held too much is the model's to write again. RLIMIT_DATA is the jail's bound (host-jail.ts), less here; under
  // RLIMIT_AS the host does not start. What the script printed or notified first, a header of Codex's too, changes nothing.
  const LOST_ROWS = [
    ['a host that exits 0 after it opened the session', standIn('opened-exit0')],
    ['a host that exits 1 after it opened the session', standIn('opened-exit1')],
    ['a host that exits as it is handed the script', standIn('execute-exit1')],
    ['a host killed (SIGKILL) as it is handed the script', standIn('execute-kill9')],
    ['the real host, killed (SIGKILL) as it is handed the script', { sh: `exec "${process.execPath}" "${STAND_IN_HOST}" kill-on-execute "$REAL_HOST" "$@"` }],
    ['a host that starts the script, then exits', standIn('started-exit1')],
    ['a host that starts the script, then writes bytes that are not the protocol', standIn('started-garbage')],
    // Its stream ended in order, with no word of the script: Codex's answer is the same as for a host that runs on (BROKEN).
    ['a host that starts the script, ends its stream, then exits', standIn('started-ended-exit')],
    ['a host that starts the script, ends its stream, and exits a while later', standIn('started-ended-late')],
    ["the real host, its script's stream ended once the nested call ran, then killed", realHost('exec $STAND_IN end-after-call "$REAL_HOST" "$@"', { ran: ['x'] })],
    ['the real host, out of memory under the script', realHost('ulimit -c 0\nulimit -d 800000\nexec "$REAL_HOST"', { script: OOM })],
    ["the real host, killed (SIGKILL) once the script's nested call ran", realHost('exec $STAND_IN kill-after-call "$REAL_HOST" "$@"', { ran: ['x'] })],
    ['the real host, out of memory under a script that printed a status header of its own first', realHost('ulimit -c 0\nulimit -d 800000\nexec "$REAL_HOST"', { script: `${SPOOF}\n${OOM}` })],
    ['the real host, out of memory under a script that notified its progress first', realHost('ulimit -c 0\nulimit -d 800000\nexec "$REAL_HOST"', { script: `${NOTIFY_JS(3, 100)}\nnotify("Script completed");\n${OOM}` })],
    ['the real host, out of memory while the wait is on a yielded script that notified its progress', realHost('ulimit -c 0\nulimit -d 800000\nexec "$REAL_HOST"', { script: `// @exec: {"yield_time_ms": 300}\n${NOTIFY_JS(5, 200)}\nnotify("Script completed\\nWall time 0.0 seconds\\nOutput:\\n");\n${OOM}`, waitOn: { yield_time_ms: 10_000 } })],
    ['the real host, out of memory while the wait is on a yielded script that printed a status header of its own', realHost('ulimit -c 0\nulimit -d 800000\nexec "$REAL_HOST"', { script: `// @exec: {"yield_time_ms": 300}\n${SPOOF}\nawait new Promise((r) => setTimeout(r, 1500));\n${OOM}`, waitOn: { yield_time_ms: 10_000 } })],
  ];

  describe('a script lost with its host is told to the model, and the turn goes on', { concurrency: 4 }, () => {
    for (const [what, host] of LOST_ROWS) {
      test(what, { skip: host.script?.includes(OOM) ? skipOom : skip, timeout: 150_000 }, async () => {
        const body = host.sh.replaceAll('$REAL_HOST', join(dirname(binary.path), 'codex-code-mode-host'));
        const r = await turn({ model: 'gpt-6-sol', script: host.script ?? LOOKUP_JS, run: { ...binDir(`lost-${++dirs}`, body) }, ...(host.waitOn ? { waitOn: host.waitOn } : {}) });
        completed(r);
        assert.deepEqual(r.ran, host.ran ?? []);
        assert.deepEqual(lookupSteps(await r.records()), { started: r.ran.length, ended: r.ran.length }, 'each call is one step of the log, which is what its cost is booked from');
        // A wait that reaches Codex after the host died is answered in Codex's own words, which the model reads as they are.
        assert.ok(r.told.some((said) => said === scripts.LOST_SCRIPT || (host.waitOn && said.startsWith('The exec runtime was replaced.'))), `the model is told: ${JSON.stringify(r.told)}`);
        assert.ok(!r.told.some((said) => said.startsWith('gRPC')), `never in the transport's words: ${JSON.stringify(r.told)}`);
      });
    }

    test('a host that ends its stream and exits on every script: LOST_IN_A_ROW are told, and one more fails the turn', { skip, timeout: 150_000 }, async () => {
      const r = await turn({ model: 'gpt-6-sol', script: LOOKUP_JS, more: Array(8).fill(LOOKUP_JS), run: binDir(`lost-${++dirs}`, standIn('started-ended-exit').sh) });
      assert.equal(r.status, 'failed', JSON.stringify(r.told));
      // The turn is interrupted from the rollout's line, so Codex may have asked again by then: the limit is the least told.
      assert.ok(r.told.filter((said) => said === scripts.LOST_SCRIPT || said.startsWith('The exec runtime was replaced.')).length >= scripts.LOST_IN_A_ROW, JSON.stringify(r.told));
      assert.deepEqual(r.ran, []);
    });

    // The end of the turn's own record lost in a crash: the recovery says of the host what the live turn did.
    for (const [what, host, calls] of [
      ['the script started', standIn('started-ended-exit').sh, 0],
      ['its nested call ran', `exec "${process.execPath}" "${STAND_IN_HOST}" end-after-call "$REAL_HOST" "$@"`, 1],
    ]) {
      test(`a crash after a host that ended its stream and exited once ${what}: the recovered turn ends completed, no call made again`, { skip, timeout: 150_000 }, async () => {
        const r = await crashAfterCodexEnded({ model: 'gpt-6-sol', script: LOOKUP_JS, run: binDir(`lost-${++dirs}`, host.replaceAll('$REAL_HOST', join(dirname(binary.path), 'codex-code-mode-host'))) });
        assert.equal(r.state, 'open_turn');
        assert.equal(r.status, 'completed', JSON.stringify(r));
        assert.deepEqual(lookupSteps(r.records), { started: calls, ended: calls });
        assert.ok(r.told.includes(scripts.LOST_SCRIPT), JSON.stringify(r.told));
      });
    }

    test('a script out of memory, then one that runs: the second has a host of its own, and the first is not run again', { skip: skipOom, timeout: 150_000 }, async () => {
      const body = `ulimit -c 0\nulimit -d 800000\nexec "${join(dirname(binary.path), 'codex-code-mode-host')}"`;
      const r = await turn({ model: 'gpt-6-sol', script: `await tools.lookup({ q: "before" });\n${OOM}`, more: ['text("one")', LOOKUP_JS], run: binDir(`lost-${++dirs}`, body) });
      completed(r);
      assert.deepEqual(r.ran, ['before', 'x'], 'each call ran once');
      assert.equal(r.told[0], scripts.LOST_SCRIPT);
      assert.match(r.told[1], /^The exec runtime was replaced\./);
      assert.match(r.told[2], /^Script completed/);
    });

    test('a host that ends under every script: the model is told a few times, then the turn fails naming the host', { skip, timeout: 150_000 }, async () => {
      const r = await turn({ model: 'gpt-6-sol', script: LOOKUP_JS, more: Array(12).fill(LOOKUP_JS), run: binDir(`lost-${++dirs}`, standIn('started-exit1').sh) });
      failedForTheHost(r, NO_STATUS);
      assert.ok(r.asked.length > 2, 'the model was told before it failed');
    });
  });

  describe('a code-mode host that does not run the script fails the turn', { concurrency: 8 }, () => {
    // The hosts Codex itself gives up on first: each takes up to a minute (Codex's own timeout), the rest a few seconds each
    // beside them.
    const slow = (row) => row[1]?.waits === 'codex';
    for (const [what, host, why] of [...BROKEN.filter(slow), ...BROKEN.filter((row) => !slow(row))]) {
      test(`${what}: the turn fails, naming codex-code-mode-host and why`, { skip, timeout: slow([what, host, why]) ? 300_000 : 150_000 }, async () => {
        const name = `broken-${++dirs}`;
        const marker = join(ROOT, name, 'quiet');
        const body = host?.sh?.replaceAll('$REAL_HOST', join(dirname(binary.path), 'codex-code-mode-host')).replaceAll('$QUIET', marker);
        const clock = host?.quiet || host?.waits ? manualClock() : undefined;
        // A silent host's model writes its script again, for the second silence. Where Codex gives up by itself it asks once
        // more before the harness ends it, so that answer may be spent on the app-server that goes.
        const silent = host?.quiet || /^a host that (never|closes its stdin)/.test(what);
        const script = host?.script ?? LOOKUP_JS;
        const ending = turn({ model: 'gpt-6-sol', script, ...(silent ? { more: [script, script] } : {}), run: { ...binDir(name, body), ...(clock ? { clock } : {}) }, ...(host?.waitOn ? { waitOn: host.waitOn } : {}) });
        for (let silence = 0; host?.quiet && silence < 2; silence++) {
          // Once the stand-in has gone quiet and the adapter times its silence, the clock moves past the check's bound.
          const settled = ending.then(() => true, () => true);
          let over = false;
          while (!existsSync(marker) && !over) over = await Promise.race([settled, new Promise((r) => setTimeout(r, 50, false))]);
          assert.ok(existsSync(marker), 'setup: the stand-in went quiet before the turn ended');
          rmSync(marker);
          await Promise.race([clock.armed(), settled]);
          clock.advance(1_000 + HOST_SILENCE_MS);
        }
        const r = await ending;
        failedForTheHost(r, why, host?.ran);
      });
    }
  });

  const STAND_IN = { standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses' } } };

  /** A guard against a hang alone: these rows share one event loop with every live row, each of which checks its own copy of Codex. */
  const STAND_IN_LIMIT_MS = 150_000;
  describe('the stand-in app-server', { concurrency: true }, () => {
    // The adapter's own bound on a quiet host, on a clock the test moves: an exec Codex never answers fails the turn when
    // the clock reaches HOST_SILENCE_MS past the script's yield, and not a millisecond before.
    test("execs Codex leaves unanswered fail the turn once the adapter's clock is HOST_SILENCE_MS past the second one's yield, never before", { timeout: STAND_IN_LIMIT_MS }, async () => {
      const clock = manualClock();
      const yieldMs = 1_000;
      const script = `// @exec: {"yield_time_ms": ${yieldMs}}\n${JSON.stringify([{ hang: true }])}`;
      const ending = turn({ model: 'luna-test', script, more: [script], run: { ...STAND_IN, clock } });
      await clock.armed();
      // The first silence: app-server is started anew, and the model's next exec is timed the same.
      clock.advance(yieldMs + HOST_SILENCE_MS);
      await clock.armed();
      clock.advance(yieldMs + HOST_SILENCE_MS - 1);
      const early = await Promise.race([ending.then(() => 'ended'), new Promise((r) => setTimeout(r, 1_000, 'open'))]);
      assert.equal(early, 'open', "the turn ended before the clock reached the host's allowed silence");
      clock.advance(1);
      failedForTheHost(await ending, new RegExp(`^codex-code-mode-host did not run the model's script: the host left it unanswered for ${Math.round((yieldMs + HOST_SILENCE_MS) / 1000)} s$`));
    });

    // A script out with the host is work out of Codex's hands: Codex's own quiet bound (CODEX_IDLE_MS, on its own clock the
    // test moves with the host's) leaves it to the host's bound, even with the script's yield past Codex's.
    test("a script out with the host past Codex's own quiet bound is left to the host's bound: the turn fails naming the host, not Codex", { timeout: STAND_IN_LIMIT_MS }, async () => {
      const clock = manualClock();
      const idleClock = manualClock();
      const yieldMs = CODEX_IDLE_MS;
      const script = `// @exec: {"yield_time_ms": ${yieldMs}}\n${JSON.stringify([{ hang: true }])}`;
      // The second silent script yields at once: the clock has moved through the invocation's time by then.
      const short = `// @exec: {"yield_time_ms": 0}\n${JSON.stringify([{ hang: true }])}`;
      const ending = turn({ model: 'luna-test', script, more: [short], run: { ...STAND_IN, clock, idleClock } });
      await clock.armed();
      const both = (ms) => (idleClock.advance(ms), clock.advance(ms));
      both(yieldMs + HOST_SILENCE_MS - 1);
      const early = await Promise.race([ending.then((r) => `ended: ${r.error ?? r.status}`), new Promise((r) => setTimeout(r, 1_000, 'open'))]);
      assert.equal(early, 'open', "the turn ended before the host's allowed silence, on Codex's quiet bound");
      assert.equal(clock.fired(), 0, "the host's silence passed a millisecond early");
      both(1);
      await clock.armed();
      both(HOST_SILENCE_MS);
      failedForTheHost(await ending, new RegExp(`^codex-code-mode-host did not run the model's script: the host left it unanswered for ${Math.round(HOST_SILENCE_MS / 1000)} s$`));
    });

    test('the code-mode host turned off: the exec Codex answers "code-mode host is disabled" fails the turn, naming the host', { timeout: STAND_IN_LIMIT_MS }, async () => {
      failedForTheHost(await turn({ model: 'luna-test', script: JSON.stringify([{ answer: 'code-mode host is disabled' }]), run: STAND_IN }), /code-mode host is disabled/);
    });

    test('an answer with no script status to an exec whose nested call ran: the script lost its host part way, and the turn fails', { timeout: STAND_IN_LIMIT_MS }, async () => {
      failedForTheHost(await turn({ model: 'luna-test', script: JSON.stringify([{ tool: 'lookup', args: { q: 'ran' } }, { answer: 'code-mode host closed its stdout' }]), run: STAND_IN }), /code-mode host closed its stdout/, ['ran']);
    });

    // A steer Codex refuses (its turn ended first) runs as one more Codex turn of the same session turn. That turn completing
    // does not end the session turn completed: its earlier script never ran.
    test('a steer Codex refused, carried into a Codex turn that completes after the unrun script: the turn still fails, naming the host', { timeout: STAND_IN_LIMIT_MS }, async () => {
      const r = await turn({ model: 'luna-test', script: JSON.stringify([{ answer: 'code-mode host is disabled' }]), run: { standIn: { ...STAND_IN.standIn, env: { ...STAND_IN.standIn.env, FAKE_CODEX_STEER: 'reject' } } }, steer: 'and one more thing' });
      assert.ok(r.asked.slice(1).some((body) => body.includes('and one more thing')), 'setup: the refused steer ran as a Codex turn of its own');
      failedForTheHost(r, /code-mode host is disabled/);
    });

    // Codex can end its turn completed before the harness's interrupt reaches it (the stand-in app-server does: it calls the
    // model again under an interrupt). The rollout then holds the unrun exec and Codex's task_complete, synced to the log
    // before the turn's failed end is written. A crash between the two leaves the next process a turn Codex finished, whose
    // end only is missing: its recovery must end it failed, as the live turn would have, never completed.
    test("a crash after Codex ended the turn of an unrun script, before its failed end was written: the recovery ends it failed", { timeout: STAND_IN_LIMIT_MS }, async () => {
      const r = await crashAfterCodexEnded({ model: 'luna-test', script: JSON.stringify([{ answer: 'code-mode host is disabled' }]), run: STAND_IN });
      assert.equal(r.state, 'open_turn', 'setup: the crash left the turn open in the log');
      assert.equal(r.status, 'failed', `the recovery ended the turn "${r.status}" though the code-mode host ran no script of it`);
      assert.match(String(r.error ?? ''), /^codex-code-mode-host did not run the model's script: Codex answered it with no script status: code-mode host is disabled/, String(r.error));
      assert.equal(r.events.filter((e) => e.type === 'turn_end').at(-1)?.status, 'failed', 'the timeline ends the turn failed');
    });

    // The control: a script the host ran, and the same crash. Codex's end is the turn's.
    test("the same crash after a script the host ran: the recovery ends the turn completed", { timeout: STAND_IN_LIMIT_MS }, async () => {
      const r = await crashAfterCodexEnded({ model: 'luna-test', script: JSON.stringify([{ tool: 'lookup', args: { q: 'x' } }]), run: STAND_IN });
      assert.equal(r.state, 'open_turn', 'setup: the crash left the turn open in the log');
      completed(r);
    });

    test("a nested call that runs past the host's allowed silence is the script at work, not the host gone quiet: the turn completes", { timeout: STAND_IN_LIMIT_MS }, async () => {
      const r = await turn({ model: 'luna-test', script: `// @exec: {"yield_time_ms": 0}\n${JSON.stringify([{ tool: 'lookup', args: { q: 'slow' } }])}`, run: { ...STAND_IN, clock: manualClock() } });
      assert.deepEqual(r.ran, ['slow'], 'the nested call ran');
      completed(r);
    });
  });
});

test('the binary these tests need is here', { skip: env.AGENTRUN_CODEX_REQUIRE_BINARY === '1' ? false : 'only under AGENTRUN_CODEX_REQUIRE_BINARY=1' }, () => {
  assert.equal(problem, undefined);
  assert.ok(existsSync(binary.path));
});

// Pure: what the host said, read off app-server's stderr as Codex logs it (CODEX_LOG_FILTER): its last distinct lines, capped.
test("hostSaid reads the host's stderr lines off Codex's log, its last distinct ones, capped; nothing when it said nothing", () => {
  assert.equal(CODEX_LOG_FILTER, 'error,codex_core::code_mode_host=debug,codex_otel.trace_safe=info,codex_code_mode::timing=info', "Codex's own default (errors), the host's stderr, and the lines that name a call's cell");
  const line = (words) => `2026-12-11T14:13:29.582182Z DEBUG codex_core::code_mode_host: code-mode host stderr: ${words}`;
  const err = '2026-12-11T14:13:29.597948Z ERROR codex_core::tools::router: error=gRPC code-mode session opening failed';
  assert.equal(hostSaid(''), undefined);
  assert.equal(hostSaid(`${err}\n`), undefined, 'no line of the host');
  assert.equal(hostSaid(`${line('agentrun-jail: limits: RLIMIT_AS: operation not permitted; nothing ran')}\n${err}\n`), 'agentrun-jail: limits: RLIMIT_AS: operation not permitted; nothing ran');
  // Codex starts the host again on each try: the same words, once.
  assert.equal(hostSaid([line('refusing'), line('refusing'), err, line('refusing')].join('\n')), 'refusing');
  assert.equal(hostSaid([line('a'), line('b'), line('c'), line('d'), line('  ')].join('\n')), 'b | c | d', 'the last three distinct, none blank');
  assert.equal(hostSaid(line('x'.repeat(1000))).length, 240, 'capped');
});

// Pure: a turn reads only what app-server wrote to its stderr since the turn began, so an earlier turn's host words never
// explain a later turn's failure. The stderr is a tail (machine.ts STDERR_TAIL): when it has moved past the turn's start,
// all of it is the turn's.
test("stderrSince keeps only what came after the turn's start, all of it once the tail moved past that", () => {
  const line = (n, words) => `2026-12-11T14:13:${String(n).padStart(2, '0')}.000000Z DEBUG codex_core::code_mode_host: code-mode host stderr: ${words}\n`;
  const before = line(1, 'an earlier turn\'s refusal');
  assert.equal(stderrSince(before, before), '', 'nothing new');
  assert.equal(hostSaid(stderrSince(before, before)), undefined, "the earlier turn's words are not this turn's");
  assert.equal(stderrSince(before, before + line(2, 'this turn')), line(2, 'this turn'));
  assert.equal(stderrSince('', line(3, 'x')), line(3, 'x'), 'nothing before: all of it');
  const moved = line(4, 'y').repeat(3);
  assert.equal(stderrSince(before, moved), moved, 'the tail moved past the start: all of it');
});
