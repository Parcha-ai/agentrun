// The code-mode host pin through the adapter, on the pinned Codex binary and this platform's real pinned host: each case
// is a code-mode model's turn whose first `exec` makes Codex start `codex-code-mode-host`. A host that is not the
// pinned build is refused when the adapter is made, naming the host, and never runs; the real one runs the turn. A
// stand-in host that runs writes a marker and exits 1. Scripted provider behind the session's proxy, fake credential,
// no network. (A host replaced after the adapter's check and before Codex starts it is outside the check: the change
// note's limit.)
//
// Without the binary this skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing or different binary fails.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const found = findCodex();
const binary = verifyCodexBinary(found);
const problem = binary instanceof Error ? binary.message : undefined;
const required = process.env.AGENTRUN_CODEX_REQUIRE_BINARY === '1';
const skip = problem && !required ? problem : false;
const REAL_DIR = found ? dirname(found.path) : '';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-host-'));
const MARKS = join(ROOT, 'markers');
mkdirSync(MARKS);
after(() => rmSync(ROOT, { recursive: true, force: true }));

const MODEL = 'gpt-6-sol';
const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const say = (n) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] });

/** `from` at `to`, linked when it can be (the binaries are large), else copied. */
const place = (from, to) => { try { linkSync(from, to); } catch { copyFileSync(from, to); } };
/** A stand-in host that proves it ran: a marker named `label`, then exit 1. */
const standIn = (label) => `#!/bin/sh\necho ran >> "${MARKS}/${label}"\nexit 1\n`;
const ran = (label) => existsSync(join(MARKS, label));
/** `content` at `path` as a new file, never written in place: the real host may be a link into the package store. */
function putFile(path, content) {
  const fresh = `${path}.new-${process.pid}`;
  writeFileSync(fresh, content);
  chmodSync(fresh, 0o755);
  renameSync(fresh, path);
}

let dirs = 0;
/** A directory with the pinned `codex` and, as `codex-code-mode-host`: 'real', a stand-in's label, or nothing. */
function binDir(host) {
  const dir = join(ROOT, `d${++dirs}`);
  mkdirSync(dir);
  place(found.path, join(dir, 'codex'));
  if (host === 'real') place(join(REAL_DIR, 'codex-code-mode-host'), join(dir, 'codex-code-mode-host'));
  else if (host !== undefined) putFile(join(dir, 'codex-code-mode-host'), standIn(host));
  return join(dir, 'codex');
}
/** The npm package's layout (codex-package.json beside bin/ and codex-resources/), the pinned `codex` in bin and the
 *  real host and a stand-in placed at `real` and `stand` ('bin' or 'codex-resources'). */
function packageDir(real, stand, label) {
  const pkg = join(ROOT, `pkg${++dirs}`);
  for (const sub of ['bin', 'codex-resources', 'codex-path']) mkdirSync(join(pkg, sub), { recursive: true });
  copyFileSync(join(dirname(REAL_DIR), 'codex-package.json'), join(pkg, 'codex-package.json'));
  place(found.path, join(pkg, 'bin', 'codex'));
  place(join(REAL_DIR, 'codex-code-mode-host'), join(pkg, real, 'codex-code-mode-host'));
  putFile(join(pkg, stand, 'codex-code-mode-host'), standIn(label));
  return join(pkg, 'bin', 'codex');
}

/** One code-mode turn calling `lookup` from `exec`, on Codex at `codex`: how it ended, or the adapter's refusal. */
async function turn(codex) {
  const called = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => { called.push(args.q); return { text: `found ${args.q}` }; } };
  let requests = 0;
  const fetch = async () => {
    const n = ++requests;
    const items = n === 1 ? [{ type: 'custom_tool_call', name: 'exec', input: 'text(JSON.stringify(await tools.lookup({ q: "x" })));', call_id: 'call_exec_1' }] : [say(n)];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  let adapter;
  try {
    // Hosts and stand-ins laid out by hand, never the jail's wrapper: the jail off whatever this process's setting (its
    // own cases are code-mode-host-jail.test.mjs's and code-mode-host-jailed.test.mjs's).
    adapter = codexAdapter({ model: MODEL, provider: { origin: 'https://provider.invalid', credential: () => 'not-a-secret-canary-1' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, binary: { path: codex }, codeModeHostJail: { mode: 'off' } });
  } catch (error) {
    return { refused: String(error?.message ?? error), called };
  }
  const spec = { key: 'step:host-pin', label: 'pin', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  try {
    await session.send('Look one thing up, then say done.');
    const end = await session.turnEnd();
    return { status: end.status, error: end.error, called };
  } finally {
    await session.close();
  }
}
function refusedNamingHost(result, what) {
  assert.ok(result.refused !== undefined, `${what}: the adapter started (the turn ${result.status}, the tool called ${JSON.stringify(result.called)}; stand-ins run: ${JSON.stringify(readdirSync(MARKS))})`);
  assert.match(result.refused, /code_mode_host_sha256|code-mode host/i, `${what}: the refusal names the host: ${result.refused}`);
}
const t = (name, fn) => test(name, { skip, timeout: 180_000 }, fn);

t('the pinned binary is the one these cases run', () => {
  assert.equal(problem, undefined, problem);
});

t('the real host beside Codex: exec runs the tool and the turn completes', async () => {
  const result = await turn(binDir('real'));
  assert.equal(result.refused, undefined, result.refused);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(result.called, ['x']);
});

t('no host beside Codex: refused when the adapter is made, naming the host', async () => {
  refusedNamingHost(await turn(binDir(undefined)), 'missing');
});

t('a host that is not the pinned build (it exits 1): refused when the adapter is made, and never run', async () => {
  refusedNamingHost(await turn(binDir('exit-1')), 'exit 1');
  assert.ok(!ran('exit-1'), 'the stand-in host ran');
});

t('the real host with one byte changed: refused when the adapter is made', async () => {
  const codex = binDir(undefined);
  const host = join(dirname(codex), 'codex-code-mode-host');
  const bytes = readFileSync(join(REAL_DIR, 'codex-code-mode-host'));
  bytes[bytes.length >> 1] ^= 0x01;
  putFile(host, bytes);
  refusedNamingHost(await turn(codex), 'one byte changed');
});

t('a host replaced after a run passed, in the same process: the next adapter refuses it', async () => {
  const codex = binDir('real');
  const first = await turn(codex);
  assert.equal(first.status, 'completed', JSON.stringify(first));
  putFile(join(dirname(codex), 'codex-code-mode-host'), standIn('replaced'));
  refusedNamingHost(await turn(codex), 'replaced between runs');
  assert.ok(!ran('replaced'), 'the replaced host ran');
});

t('Codex reached through a link: the host checked is the one beside the binary it resolves to', async () => {
  const given = join(ROOT, `given${++dirs}`);
  const real = join(ROOT, `real${dirs}`);
  mkdirSync(given);
  mkdirSync(real);
  place(found.path, join(real, 'codex'));
  putFile(join(real, 'codex-code-mode-host'), standIn('behind-link'));
  place(join(REAL_DIR, 'codex-code-mode-host'), join(given, 'codex-code-mode-host'));
  symlinkSync(join(real, 'codex'), join(given, 'codex'));
  refusedNamingHost(await turn(join(given, 'codex')), 'behind a link');
  assert.ok(!ran('behind-link'), 'a host the check never read ran');
});

t('the npm package layout: a stand-in in codex-resources is refused even with the real host in bin', async () => {
  refusedNamingHost(await turn(packageDir('bin', 'codex-resources', 'in-resources')), 'resources');
  assert.ok(!ran('in-resources'), 'the stand-in host ran');
});

t('the npm package layout: a stand-in in bin is refused even with the real host in codex-resources', async () => {
  refusedNamingHost(await turn(packageDir('codex-resources', 'bin', 'in-bin')), 'bin');
  assert.ok(!ran('in-bin'), 'the stand-in host ran');
});

t('a platform with no host pin: refused when the adapter is made, the host never run', async () => {
  const arch = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'arch', { value: 'riscv64', configurable: true });
  let result;
  try {
    result = await turn(binDir('unpinned-platform'));
  } finally {
    Object.defineProperty(process, 'arch', arch);
  }
  refusedNamingHost(result, 'unpinned platform');
  assert.ok(!ran('unpinned-platform'), 'the stand-in host ran');
});
