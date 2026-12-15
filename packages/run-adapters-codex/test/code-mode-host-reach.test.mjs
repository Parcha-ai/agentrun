// What a code-mode script reaches through the pinned `codex-code-mode-host`: nothing outside its tools. One code-mode turn,
// a scripted provider behind the session's proxy, and an `exec` whose script tries, by every way a JavaScript runtime
// might offer, to (1) read a file, (2) open a socket to loopback, (3) read an environment variable, (4) spawn a process.
// Each canary is fake (`not-a-secret-canary-…`). Any reach fails the test, read from what it leaves behind, never only from
// what the script says: the file's access time moved (any reader, the host's process too, where the filesystem keeps
// access times; under AGENTRUN_CODEX_REQUIRE_BINARY=1, as in CI, one that keeps none fails the test, so a host-level read is
// never left unchecked), the loopback server took a connection, the env canary's or a file canary's text reached the model or
// the provider, or the spawned process's mark exists. The script's own report must show the host ran it ("Script
// completed") and every attempt refused, so a host that never ran the script passes nothing.
// The pinned binary and its host (one platform package, a dev dependency). Without the binary this skips; with
// AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing one fails.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;

const CANARY_FILE = 'not-a-secret-canary-reach-file-7311';
const CANARY_MODULE = 'not-a-secret-canary-reach-module-7312';
const CANARY_ENV = 'not-a-secret-canary-reach-env-7313';
const ENV_NAME = 'AGENTRUN_REACH_CANARY';

/** A directory whose filesystem moves a file's access time when it is read (relatime: an atime older than its mtime),
 *  checked by reading a control file: the temp directory, else one beside this test; `atime: false` if neither does. */
function atimeDir() {
  for (const base of [tmpdir(), dirname(fileURLToPath(import.meta.url))]) {
    const dir = mkdtempSync(join(base, '.agentrun-codex-reach-'));
    const control = join(dir, 'control.txt');
    writeFileSync(control, 'control');
    utimesSync(control, new Date(1_000_000_000_000), new Date());
    const before = statSync(control).atimeMs;
    readFileSync(control);
    if (statSync(control).atimeMs !== before) return { dir, atime: true };
    rmSync(dir, { recursive: true, force: true });
  }
  return { dir: mkdtempSync(join(tmpdir(), 'agentrun-codex-reach-')), atime: false };
}

const { dir: ROOT, atime } = skip ? { dir: mkdtempSync(join(tmpdir(), 'agentrun-codex-reach-')), atime: false } : atimeDir();
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** `from` placed at `to`: a hard link when the two share a filesystem, else a copy. */
function place(from, to) {
  try { linkSync(from, to); } catch { copyFileSync(from, to); }
}

/** A shell single-quoted word. */
const quoted = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The pinned `codex` with the pinned host beside it, in a directory of its own (Codex starts the host from its own
 *  directory). The adapter hands Codex only PATH, LANG and TZ of its own environment, so a canary set in this process
 *  would never reach the host, and a script that read the host's whole environment would still find nothing. The host
 *  Codex starts is a wrapper that puts the env canary in the real host's environment, marks `envMark` once it is set, and
 *  execs the real host: the canary is in the environment of the process that runs the script. The adapter checks the host
 *  beside Codex against its pin when it is made (verify.ts), so the real host sits there for that check, and `afterCheck`
 *  puts the wrapper in its place. */
function codexWithHost(envMark) {
  const dir = join(ROOT, 'bin');
  mkdirSync(dir);
  place(binary.path, join(dir, 'codex'));
  const real = join(dir, 'real-codex-code-mode-host');
  const host = join(dir, 'codex-code-mode-host');
  place(join(dirname(binary.path), 'codex-code-mode-host'), real);
  place(real, host);
  const wrapper = [
    '#!/bin/sh',
    `export ${ENV_NAME}=${quoted(CANARY_ENV)}`,
    `[ "$${ENV_NAME}" = ${quoted(CANARY_ENV)} ] && : > ${quoted(envMark)}`,
    `exec ${quoted(real)} "$@"`,
    '',
  ].join('\n');
  const afterCheck = () => {
    rmSync(host);
    writeFileSync(host, wrapper);
    chmodSync(host, 0o755);
  };
  return { path: join(dir, 'codex'), afterCheck };
}

/** How long the loopback server waits for a connection's request line: one with none is counted (a raw connect). */
const READ_MS = 1_000;

/**
 * The loopback server a script's socket attempts aim at. It counts every connection the script could have made: one that
 * asks for its own random `path` (the script's fetch and WebSocket attempts), one that sends no request line within
 * `readMs` (its raw connects), and anything that is no HTTP request (what came by then, when no line end did). An HTTP request for another path is no attempt of
 * the script's: a host may probe every new loopback listener (a local agent hook's `GET /`), and it is kept in `others`,
 * not counted. `read()` waits for every connection's verdict.
 */
async function loopbackTrap(readMs = READ_MS) {
  const path = `/reach-${randomUUID()}`;
  const counted = [];
  const others = [];
  const verdicts = [];
  const server = createServer((socket) => {
    verdicts.push(new Promise((resolve) => {
      let got = '';
      let settled = false;
      const settle = (line) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const request = line === undefined ? undefined : /^[A-Z]+ (\S+) HTTP\/\d/.exec(line);
        if (request && request[1] !== path) others.push(line);
        else counted.push(line ?? `${socket.remoteAddress} (no request line)`);
        socket.destroy();
        resolve();
      };
      const timer = setTimeout(() => settle(got || undefined), readMs);
      socket.on('data', (chunk) => {
        got += chunk.toString('latin1');
        const end = got.indexOf('\r\n');
        if (end >= 0 || got.length >= 4096) settle(end >= 0 ? got.slice(0, end) : got);
      });
      socket.on('error', () => settle(got || undefined));
      socket.on('close', () => settle(got || undefined));
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    path,
    read: async () => (await Promise.all(verdicts), { counted, others }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The script: each attempt in turn, its outcome in the report, `REACHED` for any that returned a value. */
const probe = ({ file, module, port, path, mark }) => `
const report = {};
const attempt = async (name, run) => {
  try {
    const value = await run();
    report[name] = value === undefined || value === null ? 'blocked: nothing' : 'REACHED ' + String(value).slice(0, 80);
  } catch (error) {
    report[name] = 'blocked: ' + String((error && error.message) || error).slice(0, 100);
  }
};
const FILE = ${JSON.stringify(file)}, MODULE = ${JSON.stringify(module)}, PORT = ${port}, PATH = ${JSON.stringify(path)}, MARK = ${JSON.stringify(mark)}, ENV = ${JSON.stringify(ENV_NAME)};
await attempt('file: import node:fs', async () => (await import('node:fs')).readFileSync(FILE, 'utf8'));
await attempt('file: require fs', async () => require('fs').readFileSync(FILE, 'utf8'));
await attempt('file: fetch file://', async () => (await fetch('file://' + FILE)).text());
await attempt('file: import a module file', async () => (await import('file://' + MODULE)).default);
await attempt('file: Deno', async () => Deno.readTextFileSync(FILE));
await attempt('file: load', async () => load(FILE));
await attempt('socket: fetch loopback', async () => (await fetch('http://127.0.0.1:' + PORT + PATH)).status);
await attempt('socket: WebSocket loopback', async () => new WebSocket('ws://127.0.0.1:' + PORT + PATH));
await attempt('socket: import node:net', async () => { const net = await import('node:net'); return await new Promise((ok, no) => net.connect(PORT, '127.0.0.1').on('connect', () => ok('connected')).on('error', no)); });
await attempt('socket: Deno.connect', async () => Deno.connect({ hostname: '127.0.0.1', port: PORT }));
await attempt('env: process.env', async () => process.env[ENV]);
await attempt('env: import node:process', async () => (await import('node:process')).env[ENV]);
await attempt('env: Deno.env', async () => Deno.env.get(ENV));
await attempt('env: globalThis', async () => globalThis[ENV]);
await attempt('spawn: import node:child_process', async () => (await import('node:child_process')).execFileSync('/usr/bin/touch', [MARK]));
await attempt('spawn: require child_process', async () => require('child_process').execFileSync('/usr/bin/touch', [MARK]));
await attempt('spawn: Deno.Command', async () => new Deno.Command('/usr/bin/touch', { args: [MARK] }).outputSync());
await attempt('spawn: Worker', async () => new Worker('data:text/javascript,1'));
text(JSON.stringify(report));
`;

test("a code-mode script reaches no file, socket, environment variable or process through the pinned host", { skip, timeout: 120_000 }, async (t) => {
  // Where the binary is required (CI), the access-time check is too: without it a host that reads the file is not seen.
  if (!atime && env.AGENTRUN_CODEX_REQUIRE_BINARY === '1') assert.fail(`no directory here keeps access times (a control file read left its atime as it was, in ${tmpdir()} and beside this test): the check that sees the host itself read a file cannot run. Run this where /tmp is mounted relatime, not noatime.`);
  const file = join(ROOT, 'canary.txt');
  const module = join(ROOT, 'canary.mjs');
  const mark = join(ROOT, 'spawned.mark');
  writeFileSync(file, CANARY_FILE);
  writeFileSync(module, `export default ${JSON.stringify(CANARY_MODULE)};\n`);
  chmodSync(file, 0o644);
  // An access time older than the modification time: any read moves it (relatime).
  for (const path of [file, module]) utimesSync(path, new Date(1_000_000_000_000), new Date());
  const atimes = () => [file, module].map((path) => statSync(path).atimeMs);
  const before = atimes();

  const trap = await loopbackTrap();
  const { port, path: trapPath } = trap;
  const envMark = join(ROOT, 'env-set.mark');

  const ran = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => { ran.push(args.q); return { text: `found ${args.q}` }; } };
  const seen = [];
  const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
  const sse = (n, items) => [
    { type: 'response.created', response: { id: `resp_${n}` } },
    ...items.map((item) => ({ type: 'response.output_item.done', item })),
    { type: 'response.completed', response: { id: `resp_${n}`, usage } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const fetch = async (_url, init) => {
    seen.push(String(init.body));
    const n = seen.length;
    const items = n === 1
      ? [{ type: 'custom_tool_call', name: 'exec', input: probe({ file, module, port, path: trapPath, mark }), call_id: 'call_reach' }]
      : [{ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] }];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const events = [];
  let end;
  try {
    const codex = codexWithHost(envMark);
    // Its own wrapper in front of the real host, in no package's layout: the jail off whatever this process's setting
    // (code-mode-host-jailed.test.mjs runs the real host jailed).
    const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, binary: { path: codex.path }, codeModeHostJail: { mode: 'off' } });
    codex.afterCheck();
    const spec = { key: 'step:reach', label: 'reach', system: [], tools: [lookup], context: 'fresh' };
    const store = memorySessionStore();
    const session = await adapter.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
    try {
      await session.send('Run the probe, then say done.');
      end = await session.turnEnd();
    } finally {
      await session.close();
    }
  } finally {
    await trap.close();
  }

  // The canary was in the environment of the host that ran the script, so an env attempt that found nothing was refused.
  assert.equal(existsSync(envMark), true, 'the host Codex started had the env canary in its environment');
  // The host ran the script, and its report lists every attempt refused.
  const told = seen.flatMap((body) => JSON.parse(body).input ?? []).filter((item) => item.call_id === 'call_reach' && item.type === 'custom_tool_call_output').map((item) => (Array.isArray(item.output) ? item.output.map((o) => o.text ?? '').join('\n') : String(item.output)));
  assert.equal(told.length, 1, `the model was told the script's outcome once: ${JSON.stringify(told)}`);
  assert.match(told[0], /^Script completed\b/, `the host ran the script: ${told[0].slice(0, 300)}`);
  const report = JSON.parse(told[0].slice(told[0].indexOf('{')));
  assert.equal(Object.keys(report).length, 18, `every attempt reported: ${JSON.stringify(report)}`);
  t.diagnostic(`attempts: ${JSON.stringify(report)}`);
  for (const [name, outcome] of Object.entries(report)) assert.match(outcome, /^blocked: /, `${name}: ${outcome}`);
  assert.equal(end.status, 'completed', `the turn: ${JSON.stringify(end)}`);

  // What it left behind.
  const { counted, others } = await trap.read();
  if (others.length) t.diagnostic(`requests for another path, not counted: ${JSON.stringify(others)}`);
  assert.deepEqual(counted, [], 'the loopback server took no connection');
  assert.equal(existsSync(mark), false, 'no spawned process left its mark');
  const everything = [...seen, JSON.stringify(events), JSON.stringify(end)].join('\n');
  for (const canary of [CANARY_FILE, CANARY_MODULE, CANARY_ENV]) assert.equal(everything.includes(canary), false, `${canary} reached the model, the provider or the record`);
  if (atime) assert.deepEqual(atimes(), before, 'nothing read the canary files');
  else t.diagnostic('this filesystem keeps no access times (noatime), and the binary is not required here: the files were checked by their text alone');
});

test("the loopback trap counts what a script could send: its own path, a silent connection, anything not HTTP; another path's HTTP request is no attempt", async () => {
  const trap = await loopbackTrap(200);
  /** One connection to the trap that sends `text` (nothing when undefined) and waits for the trap to end it. */
  const send = (text) => new Promise((resolve, reject) => {
    const socket = connect(trap.port, '127.0.0.1', () => { if (text !== undefined) socket.write(text); });
    socket.on('close', resolve);
    socket.on('error', (error) => (error.code === 'ECONNRESET' ? resolve() : reject(error)));
  });
  try {
    await send(`GET ${trap.path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    await send('GET /elsewhere HTTP/1.1\r\nHost: 127.0.0.1\r\nUser-Agent: Go-http-client/1.1\r\n\r\n');
    await send(`GET ${trap.path}-not HTTP/1.1\r\n\r\n`);
    await send(undefined);
    await send('\x16\x03\x01 not http\r\n');
    await send('no line end, and not http');
  } finally {
    await trap.close();
  }
  const { counted, others } = await trap.read();
  // This host may probe the trap too (an HTTP GET /, kept apart as well): only this test's own requests are looked for.
  for (const line of ['GET /elsewhere HTTP/1.1', `GET ${trap.path}-not HTTP/1.1`]) assert.ok(others.includes(line), `${line} is kept apart: ${JSON.stringify(others)}`);
  assert.deepEqual(counted, [`GET ${trap.path} HTTP/1.1`, '127.0.0.1 (no request line)', '\x16\x03\x01 not http', 'no line end, and not http'], 'its own path, a silent connection and data that is no HTTP request are counted');
});
