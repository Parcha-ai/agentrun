// A code-mode model whose code-mode host is off or could not be started fails its turn, naming codex-code-mode-host and
// why; it never ends "completed" with no tool run. Codex answers the model's `exec` itself then, in words of its own, and
// ends its turn completed: the failed start reaches the model and nothing else.
//  - Pure: an exec's output that starts with one of Codex's host-failure texts (scripts.ts CODE_MODE_HOST_FAILURES) is read
//    as the host's failure; a script's output, and Codex's answer to the model's own mistake, are not.
//  - The pinned binary holds every one of those texts, so a Codex release that rewords one fails here, at its pin bump.
//    Four of them (a rejected or invalid handshake, a host with no stdin or stdout) are held here only: no stand-in host
//    reaches them end to end.
//  - The pinned binary, through the adapter, with a scripted provider behind the session's proxy, and a host beside it that
//    cannot start: none there, one that exits 1, one that answers bytes that are not the protocol, one that never answers
//    (past Codex's bootstrap timeout). The control has the real host and runs the tool. Codex starts
//    `codex-code-mode-host` from its own directory, so each case puts the pinned binary in a directory of its own (a hard
//    link, else a copy).
//  - The stand-in app-server (fake-app-server.mjs): Codex's answer when the host is turned off ("code-mode host is
//    disabled"), which the adapter's own config never does; and a host-failure answer to an exec whose nested call ran,
//    which is no failed start: that turn completes.
// No network. Without the binary its tests skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing one fails.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import * as scripts from '../dist/scripts.js';
import { verifyCodexBinary } from '../dist/verify.js';

env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-host-down-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;

/** Codex 0.164.0's answers to an exec it could not hand its code-mode host, as it words them (probed). */
const HOST_DOWN = [
  'code-mode host is disabled',
  'failed to spawn code-mode host /opt/codex/bin/codex-code-mode-host: No such file or directory (os error 2)',
  'code-mode host exited during handshake',
  'failed to write code-mode host hello: Broken pipe (os error 32)',
  'timed out negotiating with the code-mode host',
  'failed to read code-mode host hello: code-mode IPC frame length 1701080931 exceeds 67108864 bytes',
  // Worded as the binary words them; no stand-in host here reaches them, so these are read and pinned, not run.
  'code-mode host rejected the handshake: unsupported version',
  'code-mode host returned an invalid handshake response: missing capabilities',
  'code-mode host has no stdin',
  'code-mode host has no stdout',
];
/** A script's outputs (each under Codex's status header, whatever it printed), and Codex's answer to an empty exec (the
 *  model's own mistake, which the model is told). */
const NOT_HOST_DOWN = [
  'Script completed\nWall time 0.2 seconds\nOutput:\n "found x"',
  'Script completed\nWall time 0.0 seconds\nOutput:\n code-mode host is disabled',
  'Script failed\nWall time 0.0 seconds\nOutput:\n Script error:\nError: failed to spawn code-mode host\n    at exec_main.mjs:1:7',
  'exec expects raw JavaScript source text (non-empty). Provide JS only, optionally with first-line `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}`',
];

const line = (payload) => JSON.stringify({ timestamp: '2026-12-01T08:00:00Z', type: 'response_item', payload });

test("an exec's output that starts with Codex's words for a code-mode host that never started is read as that; a script's output never is", () => {
  const ended = (output) => {
    const read = new scripts.Scripts();
    read.note(line({ type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: 'text(1)' }));
    return read.note(line({ type: 'custom_tool_call_output', call_id: 'call_1', output }));
  };
  for (const text of HOST_DOWN) {
    for (const output of [text, [{ type: 'input_text', text }]]) {
      const said = ended(output);
      assert.equal(said?.kind, 'finished', text);
      assert.equal(said.hostDown, text, `read as the host's failure: ${text}`);
    }
  }
  for (const text of NOT_HOST_DOWN) {
    const said = ended([{ type: 'input_text', text }]);
    assert.equal(said?.kind, 'finished', text);
    assert.equal(said.hostDown, undefined, `not the host's failure: ${text}`);
  }
});

test("every host-failure text the adapter reads is in the pinned Codex binary, as written", { skip }, () => {
  assert.equal(problem, undefined, 'the pinned Codex binary is here');
  const failures = scripts.CODE_MODE_HOST_FAILURES;
  assert.ok(Array.isArray(failures) && failures.length > 0, 'scripts.ts exports CODE_MODE_HOST_FAILURES');
  for (const text of HOST_DOWN) assert.ok(failures.some((prefix) => text.startsWith(prefix)), `a prefix covers: ${text}`);
  const bytes = readFileSync(binary.path);
  const missing = failures.filter((prefix) => bytes.indexOf(Buffer.from(prefix, 'utf8')) < 0);
  assert.deepEqual(missing, [], `the pinned Codex no longer says these; read its new words and update CODE_MODE_HOST_FAILURES: ${JSON.stringify(missing)}`);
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

/** A directory holding the pinned `codex` and, as `codex-code-mode-host`, the real host, a script, or nothing. */
function binDir(name, host) {
  const dir = join(ROOT, name);
  mkdirSync(dir);
  place(binary.path, join(dir, 'codex'));
  if (host === 'real') place(join(dirname(binary.path), 'codex-code-mode-host'), join(dir, 'codex-code-mode-host'));
  else if (host !== undefined) {
    writeFileSync(join(dir, 'codex-code-mode-host'), `#!/bin/sh\n${host}\n`);
    chmodSync(join(dir, 'codex-code-mode-host'), 0o755);
  }
  return join(dir, 'codex');
}

/** One turn of a code-mode model whose first answer is an `exec` of `script`, then "done": how it ended, the tool's runs
 *  and the session's events. `run`: the adapter's own options (the binary, or the stand-in). */
async function turn({ model, script, run }) {
  const ran = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => { ran.push(args.q); return { text: `found ${args.q}` }; } };
  let n = 0;
  const fetch = async () => {
    n += 1;
    const items = n === 1 ? [{ type: 'custom_tool_call', name: 'exec', input: script, call_id: 'call_exec_1' }] : [say(n)];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, ...run });
  const spec = { key: 'step:host-down', label: 'boot', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const events = [];
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  try {
    await session.send('Look one thing up, then say done.');
    const end = await session.turnEnd();
    return { ...end, ran, events };
  } finally {
    await session.close();
  }
}

/** A turn that failed for want of the host: no tool ran, and the turn, on the timeline too, failed naming the host and why. */
function failedForTheHost(r, why) {
  assert.deepEqual(r.ran, [], 'no tool ran');
  assert.equal(r.status, 'failed', `the turn ended "${r.status}" though the code-mode host never ran the script`);
  assert.match(String(r.error ?? ''), /codex-code-mode-host/, `the error names the host: ${r.error}`);
  assert.match(String(r.error ?? ''), why, `the error says why: ${r.error}`);
  assert.equal(r.events.filter((e) => e.type === 'turn_end').at(-1)?.status, 'failed', 'the timeline ends the turn failed');
}

const LOOKUP_JS = 'text(JSON.stringify(await tools.lookup({ q: "x" })));';

test('control: with the real host beside Codex, exec runs the tool and the turn completes', { skip, timeout: 120_000 }, async () => {
  const r = await turn({ model: 'gpt-6-sol', script: LOOKUP_JS, run: { binary: { path: binDir('real', 'real') } } });
  assert.equal(r.status, 'completed');
  assert.equal(r.error, undefined);
  assert.deepEqual(r.ran, ['x']);
});

const BROKEN = [
  ['no host binary beside Codex', 'missing', undefined, /failed to spawn code-mode host/],
  // Codex either sees the exit first or writes its hello into the closed pipe first: both are a failed start.
  ['a host that exits 1 at start', 'exit1', 'echo "stand-in host: refusing to start" >&2\nexit 1', /code-mode host exited during handshake|failed to write code-mode host hello/],
  ['a host that answers bytes that are not the protocol', 'garbage', 'printf "not-the-protocol"\ncat >/dev/null', /failed to read code-mode host hello/],
  ["a host that never answers, past Codex's bootstrap timeout", 'hang', 'exec sleep 600', /timed out negotiating with the code-mode host/],
];

for (const [what, name, host, why] of BROKEN) {
  test(`${what}: the turn fails, naming codex-code-mode-host and why`, { skip, timeout: 150_000 }, async () => {
    failedForTheHost(await turn({ model: 'gpt-6-sol', script: LOOKUP_JS, run: { binary: { path: binDir(name, host) } } }), why);
  });
}

const STAND_IN = { standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses' } } };

test('the code-mode host turned off: the exec Codex answers "code-mode host is disabled" fails the turn, naming the host', { timeout: 60_000 }, async () => {
  failedForTheHost(await turn({ model: 'luna-test', script: JSON.stringify([{ answer: 'code-mode host is disabled' }]), run: STAND_IN }), /code-mode host is disabled/);
});

test("a host-failure answer to an exec whose nested call ran is no failed start: the turn completes", { timeout: 60_000 }, async () => {
  const r = await turn({ model: 'luna-test', script: JSON.stringify([{ tool: 'lookup', args: { q: 'ran' } }, { answer: 'failed to spawn code-mode host /opt/codex/bin/codex-code-mode-host: gone' }]), run: STAND_IN });
  assert.deepEqual(r.ran, ['ran'], 'the nested call ran');
  assert.equal(r.status, 'completed', `the turn: ${r.status} ${r.error ?? ''}`);
});

test('the binary these tests need is here', { skip: env.AGENTRUN_CODEX_REQUIRE_BINARY === '1' ? false : 'only under AGENTRUN_CODEX_REQUIRE_BINARY=1' }, () => {
  assert.equal(problem, undefined);
  assert.ok(existsSync(binary.path));
});
