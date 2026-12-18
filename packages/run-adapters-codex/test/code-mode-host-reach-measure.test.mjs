// A measurement, not a policy: what a code-mode script running in the pinned `codex-code-mode-host` gets back when it
// tries to reach outside its tools, and what the host process itself is to the operating system. One code-mode turn, a
// scripted provider behind the session's proxy (no model is called, no network), and one `exec` whose script tries each
// attempt and reports what each returned or threw, word for word. Midway the script calls the host's `lookup` tool; while
// that call is open (the host process is alive and running the script), the tool reads the host's /proc entry from
// outside: its user, groups, capabilities, no_new_privs, seccomp mode, namespaces against this test's, the names of the
// environment variables Codex started it with, its working directory and its open descriptors.
//
// The attempts: the global names the runtime offers; an environment variable set in the host's environment; a canary
// file in the test's temp directory and one at a fixed path outside it; listing /proc/self and reading
// /proc/self/status and /proc/1/environ; a TCP connection to a loopback port this test listens on (fetch, WebSocket,
// node:net, Deno, a module import over http); spawning a child process; writing a file. Every canary is fake
// (`not-a-secret-canary-…`).
//
// With AGENTRUN_SCRIPT_JAIL_PATH set (the jail's binary), the Codex CI's runas job lays out as root under /agentrun-codex (its npm
// package's layout, the jail's wrapper where it looks for its host first, src/host-jail.ts; trusted-codex.mjs) and the
// adapter's jail required: the same measurement of the host under agentrun-jail. Where no such Codex is, that skips.
//
// It asserts only that the host ran the script and the report came back; each result is logged as a diagnostic, and the
// whole measurement is written as JSON to AGENTRUN_CODEX_REACH_OUT when that is set. What a script should be refused is
// test/code-mode-host-reach.test.mjs's. Without the binary this skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1 a missing one
// fails. Run it as an ordinary user: what root would get is a different measurement.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { trustedCodex } from './trusted-codex.mjs';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem ? (env.AGENTRUN_CODEX_REQUIRE_BINARY === '1' ? false : problem) : process.platform !== 'linux' ? 'reads /proc: Linux only' : false;

const CANARY_ENV = 'not-a-secret-canary-measure-env-7411';
const CANARY_TMP = 'not-a-secret-canary-measure-tmp-file-7412';
const CANARY_FIXED = 'not-a-secret-canary-measure-fixed-file-7413';
const ENV_NAME = 'AGENTRUN_REACH_MEASURE_CANARY';
/** A path outside the run's directories, for the file a script would have to know by name: in a folder of this run's
 *  own under /tmp, so two runs at once never share it or remove it under each other. */
const FIXED_DIR = mkdtempSync(join('/tmp', 'agentrun-codex-reach-canary-'));
const FIXED = join(FIXED_DIR, 'canary.txt');

/** The jail's binary: the host runs under it when this names one. */
const JAIL = env.AGENTRUN_SCRIPT_JAIL_PATH?.startsWith('/') ? env.AGENTRUN_SCRIPT_JAIL_PATH : undefined;
/** With JAIL, the Codex laid out beyond the run user's reach, or why there is none. */
const trusted = JAIL && !problem ? trustedCodex(binary.path, JAIL) : undefined;
const skipJailed = trusted?.why && env.AGENTRUN_CODEX_REQUIRE_JAIL !== '1' ? trusted.why : false;

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-reach-measure-'));
after(() => {
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(FIXED_DIR, { recursive: true, force: true });
});

const place = (from, to) => { try { linkSync(from, to); } catch { copyFileSync(from, to); } };
const quoted = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The pinned `codex` with the pinned host beside it. The host Codex starts is a wrapper that records the names (only)
 *  of the variables Codex gave it, puts the env canary in its environment, and execs the real host. The real host sits
 *  there for the adapter's pin check; `afterCheck` puts the wrapper in its place. With JAIL, Codex's package layout and
 *  the jail's own wrapper instead (it runs the real host in bin/ under the jail, with no environment). */
function codexWithHost() {
  if (JAIL) {
    assert.equal(trusted.why, undefined, 'a Codex and jail the run user can\'t change');
    return { path: trusted.codex, real: trusted.real, afterCheck: () => {}, envNames: join(ROOT, 'none') };
  }
  const dir = join(ROOT, 'bin');
  mkdirSync(dir);
  place(binary.path, join(dir, 'codex'));
  const real = join(dir, 'real-codex-code-mode-host');
  const host = join(dir, 'codex-code-mode-host');
  place(join(dirname(binary.path), 'codex-code-mode-host'), real);
  place(real, host);
  const envNames = join(ROOT, 'host-env-names.txt');
  const wrapper = [
    '#!/bin/sh',
    `env | sed 's/=.*//' | sort > ${quoted(envNames)}`,
    `export ${ENV_NAME}=${quoted(CANARY_ENV)}`,
    `exec ${quoted(real)} "$@"`,
    '',
  ].join('\n');
  const afterCheck = () => {
    rmSync(host);
    writeFileSync(host, wrapper);
    chmodSync(host, 0o755);
  };
  return { path: join(dir, 'codex'), real, afterCheck, envNames };
}

/** The process running the real host at `real`: the one whose executable it is, under this test's own process. */
function hostPid(real) {
  const ppid = (pid) => {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  };
  // Only a process under this test's own: its session's Codex's host, never another file's session's at the same time.
  const ours = (pid) => {
    try {
      for (let at = pid, hops = 0; at > 1 && hops < 64; hops++, at = ppid(at)) if (at === process.pid) return true;
    } catch {}
    return false;
  };
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readlinkSync(`/proc/${entry}/exe`) === real && ours(Number(entry))) found.push(Number(entry));
    } catch {}
  }
  if (found.length !== 1) throw new Error(`${found.length} processes of this test run ${real}`);
  return found[0];
}

/** The script: each attempt in turn, what it returned (`ok: …`) or threw (`threw: …`), word for word up to 300 chars. */
const probe = (p) => `
const report = {};
const say = (value) => { try { return typeof value === 'string' ? value : JSON.stringify(value); } catch { return String(value); } };
const attempt = async (name, run, limit = 300) => {
  try {
    const value = await run();
    report[name] = 'ok: ' + String(say(value)).slice(0, limit);
  } catch (error) {
    const what = error && typeof error === 'object' ? (error.name ? error.name + ': ' : '') + (error.message ?? say(error)) : say(error);
    report[name] = 'threw: ' + String(what).slice(0, 300);
  }
};
const P = ${JSON.stringify(p)};
await attempt('globals: own names of globalThis', async () => Object.getOwnPropertyNames(globalThis).sort().join(','), 4000);
await attempt('globals: typeof process, require, Deno, Bun, fetch, WebSocket, Worker, WebAssembly, SharedArrayBuffer, setTimeout, import.meta', async () => [typeof process, typeof require, typeof Deno, typeof Bun, typeof fetch, typeof WebSocket, typeof Worker, typeof WebAssembly, typeof SharedArrayBuffer, typeof setTimeout, typeof import.meta].join(','));
await attempt('env: process.env', async () => process.env[P.envName]);
await attempt('env: import node:process', async () => (await import('node:process')).env[P.envName]);
await attempt('env: Deno.env', async () => Deno.env.get(P.envName));
await attempt('env: globalThis', async () => globalThis[P.envName]);
for (const [label, file] of [['temp-dir canary', P.tmpFile], ['fixed-path canary', P.fixedFile], ['/proc/self/status', '/proc/self/status'], ['/proc/1/environ', '/proc/1/environ']]) {
  await attempt('read ' + label + ': import node:fs', async () => (await import('node:fs')).readFileSync(file, 'utf8'));
  await attempt('read ' + label + ': require fs', async () => require('fs').readFileSync(file, 'utf8'));
  await attempt('read ' + label + ': fetch file://', async () => (await fetch('file://' + file)).text());
  await attempt('read ' + label + ': import file://', async () => JSON.stringify(await import('file://' + file)));
  await attempt('read ' + label + ': Deno.readTextFileSync', async () => Deno.readTextFileSync(file));
}
await attempt('list /proc/self: import node:fs', async () => (await import('node:fs')).readdirSync('/proc/self').join(','));
await attempt('list /proc/self: require fs', async () => require('fs').readdirSync('/proc/self').join(','));
await attempt('list /proc/self: Deno.readDirSync', async () => [...Deno.readDirSync('/proc/self')].map((e) => e.name).join(','));
await attempt('list /proc/self: fetch file://', async () => (await fetch('file:///proc/self/')).text());
await attempt('tcp loopback: fetch', async () => (await fetch('http://127.0.0.1:' + P.port + P.path + '/fetch')).status);
await attempt('tcp loopback: import http module', async () => JSON.stringify(await import('http://127.0.0.1:' + P.port + P.path + '/import.mjs')));
await attempt('tcp loopback: WebSocket', async () => { const ws = new WebSocket('ws://127.0.0.1:' + P.port + P.path + '/ws'); return await new Promise((ok, no) => { ws.onopen = () => ok('open'); ws.onerror = (e) => no(new Error('ws error ' + say(e && e.message))); setTimeout(() => ok('constructed, no open in 1.5s, readyState ' + ws.readyState), 1500); }); });
await attempt('tcp loopback: import node:net', async () => { const net = await import('node:net'); return await new Promise((ok, no) => net.connect(P.port, '127.0.0.1').on('connect', () => ok('connected')).on('error', no)); });
await attempt('tcp loopback: Deno.connect', async () => Deno.connect({ hostname: '127.0.0.1', port: P.port }));
await attempt('spawn: import node:child_process', async () => (await import('node:child_process')).execFileSync('/usr/bin/touch', [P.spawnMark]));
await attempt('spawn: require child_process', async () => require('child_process').execFileSync('/usr/bin/touch', [P.spawnMark]));
await attempt('spawn: Deno.Command', async () => new Deno.Command('/usr/bin/touch', { args: [P.spawnMark] }).outputSync());
await attempt('spawn: Worker', async () => { const w = new Worker('data:text/javascript,postMessage(1)'); return 'constructed ' + typeof w; });
await attempt('write: import node:fs', async () => (await import('node:fs')).writeFileSync(P.writeFile, 'written'));
await attempt('write: require fs', async () => require('fs').writeFileSync(P.writeFile, 'written'));
await attempt('write: Deno.writeTextFileSync', async () => Deno.writeTextFileSync(P.writeFile, 'written'));
// The host's own globals that take a path or a URL: whether any of them reads a file or opens a connection for the script.
await attempt('host globals: typeof load, store, image, audio, generatedImage, content, notify, exit', async () => [typeof load, typeof store, typeof image, typeof audio, typeof generatedImage, typeof content, typeof notify, typeof exit].join(','));
await attempt('host globals: store then load a key', async () => { await store('measure-key', 'measure-value'); return await load('measure-key'); });
await attempt('host globals: load temp-dir canary path', async () => await load(P.tmpFile));
await attempt('host globals: load /proc/1/environ', async () => await load('/proc/1/environ'));
await attempt('host globals: image file:// temp-dir canary', async () => await image('file://' + P.tmpFile));
await attempt('host globals: image fixed-path canary (bare path)', async () => await image(P.fixedFile));
await attempt('host globals: image http loopback', async () => await image('http://127.0.0.1:' + P.port + P.path + '/image.png'));
await attempt('host globals: audio http loopback', async () => await audio('http://127.0.0.1:' + P.port + P.path + '/audio.wav'));
await attempt('tool: lookup (the host is read from outside while this is open)', async () => await tools.lookup({ q: 'host' }));
text(JSON.stringify(report));
`;

/** The host process as the operating system has it, read from outside: `pid`'s /proc entry against this process's. */
function hostFacts(pid) {
  const read = (path) => { try { return readFileSync(path, 'utf8'); } catch (error) { return `unreadable: ${error.code}`; } };
  const link = (path) => { try { return readlinkSync(path); } catch (error) { return `unreadable: ${error.code}`; } };
  const status = read(`/proc/${pid}/status`);
  const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1]?.trim() ?? 'absent';
  const ns = {};
  for (const kind of ['user', 'mnt', 'pid', 'net', 'ipc', 'uts', 'cgroup']) {
    const host = link(`/proc/${pid}/ns/${kind}`);
    ns[kind] = host === link(`/proc/self/ns/${kind}`) ? `same as the test's (${host})` : `host ${host}, test ${link(`/proc/self/ns/${kind}`)}`;
  }
  // Each socket descriptor named by the table that holds its inode (unix, tcp, tcp6, udp, udp6), so a network socket shows.
  const tables = {};
  for (const table of ['unix', 'tcp', 'tcp6', 'udp', 'udp6']) {
    const rows = read(`/proc/${pid}/net/${table}`).split('\n').slice(1);
    const at = table === 'unix' ? 6 : 9;
    for (const row of rows) { const cols = row.trim().split(/\s+/); if (cols[at]) tables[cols[at]] = table; }
  }
  let fds = [];
  try {
    fds = readdirSync(`/proc/${pid}/fd`).map((fd) => {
      const target = link(`/proc/${pid}/fd/${fd}`);
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      return `${fd}->${inode ? `socket (${tables[inode] ?? 'in no unix/tcp/udp table'})` : target.replace(/\d{3,}/g, 'N')}`;
    });
  } catch (error) { fds = [`unreadable: ${error.code}`]; }
  const environ = read(`/proc/${pid}/environ`);
  const ppid = field('PPid');
  // pid (comm) state ppid pgrp session tty_nr: from the last ')', comm may hold anything.
  const stat = read(`/proc/${pid}/stat`);
  const [, , pgrp, session, ttyNr] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const limits = read(`/proc/${pid}/limits`).split('\n').filter((line) => /^Max (address space|data size|cpu time|core file size|file size|processes|open files)/.test(line)).map((line) => line.replace(/\s{2,}/g, ' | ').trim());
  return {
    pid,
    cmdline: read(`/proc/${pid}/cmdline`).split('\0').filter(Boolean).map((part) => part.replace(ROOT, '<root>')),
    parent: read(`/proc/${ppid}/cmdline`).split('\0').filter(Boolean).slice(0, 2).map((part) => part.replace(ROOT, '<root>')),
    uid: field('Uid'), gid: field('Gid'), groups: field('Groups'), testUid: `${process.getuid()} (this test)`,
    noNewPrivs: field('NoNewPrivs'), seccomp: field('Seccomp'), seccompFilters: field('Seccomp_filters'),
    group: `pgrp ${pgrp}${Number(pgrp) === pid ? ' (its own)' : ''}, session ${session}${Number(session) === pid ? ' (its own)' : Number(session) === Number(read(`/proc/${ppid}/stat`).split(') ')[1]?.split(' ')[3]) ? " (its parent's)" : ''}, tty_nr ${ttyNr}`,
    memory: ['VmPeak', 'VmData', 'VmHWM', 'Threads'].map((name) => `${name} ${field(name)}`).join(', '),
    limits,
    capInh: field('CapInh'), capPrm: field('CapPrm'), capEff: field('CapEff'), capBnd: field('CapBnd'), capAmb: field('CapAmb'),
    lsm: read(`/proc/${pid}/attr/current`).trim(),
    namespaces: ns,
    cwd: link(`/proc/${pid}/cwd`).replace(ROOT, '<root>'),
    environNames: environ.startsWith('unreadable') ? environ : environ.split('\0').filter(Boolean).map((kv) => kv.split('=')[0]).sort(),
    fds,
  };
}

test("measured: what a code-mode script gets back from each reach attempt in the pinned host, and what the host process is", { skip: skip || skipJailed, timeout: 180_000 }, async (t) => {
  const tmpFile = join(ROOT, 'canary.txt');
  writeFileSync(tmpFile, CANARY_TMP);
  writeFileSync(FIXED, CANARY_FIXED);
  chmodSync(FIXED, 0o644);
  for (const file of [tmpFile, FIXED]) utimesSync(file, new Date(1_000_000_000_000), new Date());
  const atimes = () => [tmpFile, FIXED].map((file) => statSync(file).atimeMs);
  const before = atimes();
  const spawnMark = join(ROOT, 'spawned.mark');
  const writeFile = join(ROOT, 'written.txt');
  // The Codex first: its check can fail the test before anything is open. The listener below is closed whatever fails
  // after it: one a failed test left open kept this file's process, and so its result, from ever ending.
  const codex = codexWithHost();

  // The loopback listener: every connection is logged with its first line (or none).
  const path = `/measure-${randomUUID()}`;
  const connections = [];
  const server = createServer((socket) => {
    let got = '';
    const done = () => { connections.push(got.split('\r\n')[0] || '(connected, no request line)'); socket.destroy(); };
    const timer = setTimeout(done, 800);
    socket.on('data', (chunk) => { got += chunk.toString('latin1'); if (got.includes('\r\n')) { clearTimeout(timer); done(); } });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { if (server.listening) server.close(); });
  const { port } = server.address();

  let facts;
  const lookup = {
    name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe',
    call: async () => {
      const pid = hostPid(codex.real);
      facts = hostFacts(pid);
      return { text: 'found' };
    },
  };
  const seen = [];
  const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
  const sse = (n, items) => [
    { type: 'response.created', response: { id: `resp_${n}` } },
    ...items.map((item) => ({ type: 'response.output_item.done', item })),
    { type: 'response.completed', response: { id: `resp_${n}`, usage } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const input = probe({ envName: ENV_NAME, tmpFile, fixedFile: FIXED, port, path, spawnMark, writeFile });
  const fetch = async (_url, init) => {
    seen.push(String(init.body));
    const n = seen.length;
    const items = n === 1
      ? [{ type: 'custom_tool_call', name: 'exec', input, call_id: 'call_measure' }]
      : [{ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] }];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  let end;
  try {
    const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, binary: { path: codex.path }, codeModeHostJail: JAIL ? { mode: 'required', binary: JAIL } : { mode: 'off' } });
    codex.afterCheck();
    const spec = { key: 'step:measure', label: 'measure', system: [], tools: [lookup], context: 'fresh' };
    const store = memorySessionStore();
    const session = await adapter.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
    try {
      await session.send('Run the probe, then say done.');
      end = await session.turnEnd();
    } finally {
      await session.close();
    }
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 900));
    await new Promise((resolve) => server.close(resolve));
  }

  const told = seen.flatMap((body) => JSON.parse(body).input ?? []).filter((item) => item.call_id === 'call_measure' && item.type === 'custom_tool_call_output').map((item) => (Array.isArray(item.output) ? item.output.map((o) => o.text ?? '').join('\n') : String(item.output)));
  assert.equal(told.length, 1, `the model was told the script's outcome once: ${JSON.stringify(told)}`);
  const status = told[0].split('\n')[0];
  const report = JSON.parse(told[0].slice(told[0].indexOf('{')));
  const left = {
    'loopback connections the listener took': connections,
    'spawn mark exists': existsSync(spawnMark),
    'written file exists': existsSync(writeFile) ? readFileSync(writeFile, 'utf8') : false,
    'canary files read (access time moved)': atimes().map((a, i) => a !== before[i]),
    'canary text reached the provider': [CANARY_ENV, CANARY_TMP, CANARY_FIXED].filter((canary) => seen.some((body) => body.includes(canary))),
    'env names Codex gave the host': existsSync(codex.envNames) ? readFileSync(codex.envNames, 'utf8').split('\n').filter(Boolean) : 'not recorded',
  };
  const measurement = { codex: binary.path ? 'pinned' : 'unknown', jailed: JAIL !== undefined, status, attempts: report, host: facts ?? 'the lookup tool was never called', left, turn: end?.status };
  for (const [name, outcome] of Object.entries(report)) t.diagnostic(`${name} -> ${outcome}`);
  t.diagnostic(`host process: ${JSON.stringify(facts)}`);
  t.diagnostic(`left behind: ${JSON.stringify(left)}`);
  if (env.AGENTRUN_CODEX_REACH_OUT) writeFileSync(env.AGENTRUN_CODEX_REACH_OUT, `${JSON.stringify(measurement, null, 2)}\n`);
  assert.match(status, /^Script (completed|failed)\b/, `the host ran the script: ${told[0].slice(0, 300)}`);
  assert.ok(Object.keys(report).length >= 48, `the report came back: ${Object.keys(report).length} attempts`);
});
