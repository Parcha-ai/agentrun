// The pinned code-mode host under the real agentrun-jail (packages/serve/runas/jail), as the adapter runs it with the jail
// required: Codex laid out as its npm package is, the jail's wrapper where Codex looks for its host first
// (src/host-jail.ts). The host is sent the platform's stop signals there and the turn still ends completed; and a script past
// the memory limit is lost alone, a later one running. One code-mode turn, a scripted provider behind the session's proxy (no model is called, no
// network); while the script's `lookup` call is open, this test reads the host process from outside, in /proc:
// no_new_privs, a seccomp filter, no capability, an empty environment (no provider key), a group of its own in Codex's
// session with no controlling terminal, the host's limits, and no descriptor but its stdio pipes, its event loop's and
// the AF_UNIX pair it opens (no socket of the network's). Then the jail's own probe, under the wrapper's exact flags and
// started as Codex starts the host, says every layer held (Landlock among them) and every row held: no socket of any
// family, no connect, no input pushed into a terminal, RLIMIT_DATA binding.
//
// It needs the jail's binary (AGENTRUN_SCRIPT_JAIL_PATH) and a Codex with the wrapper in its package, each beyond the run
// user's reach (trusted-codex.mjs: CI's runas job lays them out as root under /agentrun-codex, CODEX_BIN). Without them it skips;
// with AGENTRUN_CODEX_REQUIRE_JAIL=1 (CI) it fails. Then, as the run user, it tries to change the wrapper and the real
// host (write, chmod, remove, rename away, put another file beside them) and is refused each time. Without the pinned binary it skips; with
// AGENTRUN_CODEX_REQUIRE_BINARY=1 a missing one fails. Run it as an ordinary user, never root: the jail refuses root.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, statSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { childless } from '../dist/host/childless.js';
import { CODE_MODE_HOST_WRAPPER, HOST_JAIL_FLAGS, HOST_PATH_ENV } from '../dist/host-jail.js';
import { LOST_SCRIPT } from '../dist/scripts.js';
import { trustedCodex } from './trusted-codex.mjs';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const JAIL = env.AGENTRUN_SCRIPT_JAIL_PATH?.startsWith('/') && existsSync(env.AGENTRUN_SCRIPT_JAIL_PATH) ? env.AGENTRUN_SCRIPT_JAIL_PATH : undefined;
const trusted = binary instanceof Error || !JAIL ? undefined : trustedCodex(binary.path, JAIL);
const jailWhy = binary instanceof Error
  ? (env.AGENTRUN_CODEX_REQUIRE_BINARY === '1' ? undefined : binary.message)
  : !JAIL ? (env.AGENTRUN_CODEX_REQUIRE_JAIL === '1' ? undefined : 'no jail: set AGENTRUN_SCRIPT_JAIL_PATH to agentrun-jail')
  : process.platform !== 'linux' ? 'the jail is Linux only' : undefined;
/** The probe needs only the jail; the turn and the reach rows need Codex laid out beyond the run user's reach too. */
const skipJail = jailWhy ?? false;
const why = jailWhy ?? (trusted?.why && env.AGENTRUN_CODEX_REQUIRE_JAIL !== '1' ? trusted.why : undefined);
const skip = why ?? false;

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-host-jailed-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch (error) { return `unreadable: ${error.code}`; } };
const link = (path) => { try { return readlinkSync(path); } catch (error) { return `unreadable: ${error.code}`; } };

/** The pinned Codex laid out beyond the run user's reach (trusted-codex.mjs): Codex's real path, the real host's. */
function jailedPackage() {
  assert.equal(trusted?.why, undefined, 'a Codex and jail the run user can\'t change');
  return trusted;
}

/** Whether `pid` descends from this test's own process: its session's Codex, and the host that Codex started. */
function ours(pid) {
  for (let at = pid, hops = 0; at > 1 && hops < 64; hops++) {
    if (at === process.pid) return true;
    at = statOf(at).ppid;
  }
  return false;
}

/** The process whose executable is `real` among this test's own (its session's Codex's host): another file's session
 *  running the same host at the same time is never taken for it. Undefined unless there is exactly one. */
function pidOf(real) {
  const found = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry) && link(`/proc/${entry}/exe`) === real).map(Number).filter(ours);
  return found.length === 1 ? found[0] : undefined;
}

/** pid (comm) state ppid pgrp session tty_nr, from /proc/<pid>/stat. */
function statOf(pid) {
  const stat = read(`/proc/${pid}/stat`);
  const [, ppid, pgrp, session, tty] = stat.slice(stat.lastIndexOf(')') + 2).split(' ').map(Number);
  return { ppid, pgrp, session, tty };
}

/** The host process as the operating system has it, read from outside. */
function hostFacts(pid) {
  const status = read(`/proc/${pid}/status`);
  const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status)?.[1]?.trim();
  const limit = (name) => new RegExp(`^${name}\\s+(\\S+)\\s+(\\S+)`, 'm').exec(read(`/proc/${pid}/limits`))?.slice(1, 3).join(' ');
  const tables = {};
  for (const table of ['unix', 'tcp', 'tcp6', 'udp', 'udp6', 'raw', 'raw6']) {
    const at = table === 'unix' ? 6 : 9;
    for (const row of read(`/proc/${pid}/net/${table}`).split('\n').slice(1)) {
      const cols = row.trim().split(/\s+/);
      if (cols[at]) tables[cols[at]] = { table, path: table === 'unix' ? cols[7] : undefined };
    }
  }
  const fds = readdirSync(`/proc/${pid}/fd`).map((fd) => {
    const target = link(`/proc/${pid}/fd/${fd}`);
    const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
    if (!inode) return { fd: Number(fd), kind: target.replace(/:\[\d+\]$/, '') };
    const found = tables[inode];
    return { fd: Number(fd), kind: found ? `socket ${found.table}` : 'socket in no table', path: found?.path };
  });
  const stat = statOf(pid);
  return {
    cmdline: read(`/proc/${pid}/cmdline`).split('\0').filter(Boolean),
    parentExe: link(`/proc/${stat.ppid}/exe`),
    parentSession: statOf(stat.ppid).session,
    noNewPrivs: field('NoNewPrivs'), seccomp: field('Seccomp'), capEff: field('CapEff'), capPrm: field('CapPrm'),
    environ: read(`/proc/${pid}/environ`),
    ...stat,
    limits: { as: limit('Max address space'), data: limit('Max data size'), cpu: limit('Max cpu time'), core: limit('Max core file size'), fsize: limit('Max file size') },
    fds,
  };
}

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

test('the code-mode host runs under the jail: no_new_privs, a filter, no environment, no network socket, its own group with no terminal, its limits, and through the stop signals a platform sends every process', { skip, timeout: 180_000 }, async () => {
  const { codex, real } = jailedPackage();
  let facts;
  const lookup = {
    name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe',
    call: async () => {
      const pid = pidOf(real);
      facts = pid === undefined ? 'no process runs the real host' : { pid, ...hostFacts(pid) };
      // A platform that stops the machine signals every process in it, the host's in the middle of its script too.
      if (pid !== undefined) for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.kill(pid, signal);
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (pid !== undefined) facts.outlived = pidOf(real) === pid;
      return { text: 'found' };
    },
  };
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(String(init.body));
    const n = seen.length;
    const items = n === 1
      ? [{ type: 'custom_tool_call', name: 'exec', input: 'text(JSON.stringify(await tools.lookup({ q: "x" })));', call_id: 'call_jailed' }]
      : [{ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] }];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'not-a-secret-canary-jailed' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, binary: { path: codex }, codeModeHostJail: { mode: 'required', binary: JAIL } });
  const spec = { key: 'step:jailed', label: 'jailed', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  let end;
  try {
    await session.send('Look one thing up, then say done.');
    end = await session.turnEnd();
  } finally {
    await session.close();
  }
  const told = seen.flatMap((body) => JSON.parse(body).input ?? []).filter((item) => item.call_id === 'call_jailed' && item.type === 'custom_tool_call_output').map((item) => (Array.isArray(item.output) ? item.output.map((o) => o.text ?? '').join('\n') : String(item.output)));
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.match(told[0] ?? '', /^Script completed\b/, JSON.stringify(told));
  assert.equal(typeof facts, 'object', String(facts));

  assert.equal(facts.outlived, true, 'the host outlives the stop signals: its script, and the turn, finish');
  // Closing the session still ends it.
  for (const by = Date.now() + 10_000; link(`/proc/${facts.pid}/exe`) === real; await new Promise((resolve) => setTimeout(resolve, 50))) assert.ok(Date.now() < by, 'the host ends with its session');

  // Codex's own host, started by Codex as it always is, past the wrapper and the jail's exec.
  assert.deepEqual(facts.cmdline, [real, '--listen', 'grpc+stdio://']);
  assert.equal(facts.parentExe, codex);
  // The jail's layers, from outside.
  assert.equal(facts.noNewPrivs, '1');
  assert.equal(facts.seccomp, '2');
  assert.equal(facts.capEff, '0000000000000000');
  assert.equal(facts.capPrm, '0000000000000000');
  assert.equal(facts.environ, '', 'the host has an environment: the provider key would be in it');
  // A group of its own (Codex made it one) in Codex's session, and no controlling terminal.
  assert.equal(facts.pgrp, facts.pid);
  assert.notEqual(facts.session, facts.pid);
  assert.equal(facts.session, facts.parentSession);
  assert.equal(facts.tty, 0);
  assert.deepEqual(facts.limits, { as: '2199023255552 2199023255552', data: '1610612736 1610612736', cpu: '86400 86400', core: '0 0', fsize: '0 0' });
  // Its stdio, its event loop, and the AF_UNIX pair it opened: no socket with an address, none of the network's.
  assert.deepEqual(facts.fds.slice(0, 3).map((f) => f.kind), ['pipe', 'pipe', 'pipe'], JSON.stringify(facts.fds));
  for (const fd of facts.fds.slice(3)) {
    assert.ok(/^anon_inode:\[(eventpoll|eventfd)\]$/.test(fd.kind) || (fd.kind === 'socket unix' && fd.path === undefined), `fd ${fd.fd}: ${fd.kind} ${fd.path ?? ''}`);
  }
  assert.ok(!seen.some((body) => body.includes('not-a-secret-canary-jailed')), 'the provider key reached the model');
});

test('under the jail, a script past the memory limit is lost alone and told to the model, and a later one runs in a host that outlives the stop signals', { skip, timeout: 180_000 }, async () => {
  const { codex, real } = jailedPackage();
  const hosts = [];
  const lookup = {
    name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe',
    call: async ({ q }) => {
      const pid = pidOf(real);
      if (q === 'after' && pid !== undefined) {
        for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.kill(pid, signal);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      hosts.push({ q, pid, stays: pid !== undefined && pidOf(real) === pid });
      return { text: 'found' };
    },
  };
  const scripts = [
    'await tools.lookup({ q: "before" }); let a = []; for (;;) a.push(new Array(1e6).fill(Math.random()));',
    'text("one")', // Codex answers the first exec after a lost host that the runtime was replaced, and runs nothing of it.
    'text(JSON.stringify(await tools.lookup({ q: "after" })));',
  ];
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(String(init.body));
    const n = seen.length;
    const items = n <= scripts.length
      ? [{ type: 'custom_tool_call', name: 'exec', input: scripts[n - 1], call_id: `call_${n}` }]
      : [{ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] }];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'not-a-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, binary: { path: codex }, codeModeHostJail: { mode: 'required', binary: JAIL } });
  const spec = { key: 'step:jailed-memory', label: 'jailed-memory', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  let end;
  try {
    await session.send('Look two things up, then say done.');
    end = await session.turnEnd();
  } finally {
    await session.close();
  }
  const told = (id) => {
    const item = seen.flatMap((body) => JSON.parse(body).input ?? []).find((i) => i.call_id === id && i.type === 'custom_tool_call_output');
    return Array.isArray(item?.output) ? item.output.map((o) => o.text ?? '').join('\n') : String(item?.output);
  };
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.equal(told('call_1'), LOST_SCRIPT);
  assert.match(told('call_2'), /^The exec runtime was replaced\./);
  assert.match(told('call_3'), /^Script completed\b/);
  assert.deepEqual(hosts.map(({ q, stays }) => ({ q, stays })), [{ q: 'before', stays: true }, { q: 'after', stays: true }]);
  assert.notEqual(hosts[1].pid, hosts[0].pid, 'the lost script took its host along: the later script has one of its own');
});

test('under the jail, a host that runs is never taken for gone, and one that was killed is', { skip, timeout: 180_000 }, async () => {
  const { codex, real } = jailedPackage();
  let looked;
  // The model answers only once both looks are done: Codex, whose child is looked for, runs until then.
  const done = Promise.withResolvers();
  const lookup = {
    name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe',
    call: async () => {
      const pid = pidOf(real);
      const parent = pid === undefined ? undefined : statOf(pid).ppid;
      looked = { host: pid !== undefined, parentExe: parent && link(`/proc/${parent}/exe`) };
      if (parent === undefined) {
        done.resolve();
        return { text: 'found' };
      }
      looked.whileItRuns = await childless(parent, 200);
      process.kill(pid, 'SIGKILL');
      looked.onceKilled = await childless(parent);
      done.resolve();
      return { text: 'found' };
    },
  };
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(String(init.body));
    const n = seen.length;
    if (n > 1) await done.promise;
    const items = n === 1
      ? [{ type: 'custom_tool_call', name: 'exec', input: 'text(JSON.stringify(await tools.lookup({ q: "x" })));', call_id: 'call_killed' }]
      : [{ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] }];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'not-a-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, binary: { path: codex }, codeModeHostJail: { mode: 'required', binary: JAIL } });
  const spec = { key: 'step:jailed-killed', label: 'jailed-killed', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  let end;
  try {
    await session.send('Look one thing up, then say done.');
    end = await session.turnEnd();
  } finally {
    await session.close();
  }
  assert.deepEqual(looked, { host: true, parentExe: codex, whileItRuns: false, onceKilled: true });
  assert.equal(end.status, 'completed', JSON.stringify(end));
  const answers = seen.flatMap((body) => JSON.parse(body).input ?? []).filter((item) => item.call_id === 'call_killed' && item.type === 'custom_tool_call_output');
  assert.ok(answers.length > 0 && answers.every((item) => item.output === LOST_SCRIPT), JSON.stringify(answers));
});

test('the jail\'s own probe under the wrapper\'s exact flags, started as Codex starts the host: every layer and every row holds', { skip: skipJail || (spawnSync('bash', ['-c', 'true']).status !== 0 && 'no bash, to start a group leader'), timeout: 60_000 }, () => {
  // The wrapper's flags, read from the wrapper itself.
  const line = new RegExp(`exec --parent "\\$PPID" (.*) --read "\\$${HOST_PATH_ENV}"`).exec(CODE_MODE_HOST_WRAPPER)?.[1];
  assert.ok(line, `the wrapper names the jail's flags before --read "$${HOST_PATH_ENV}": ${CODE_MODE_HOST_WRAPPER}`);
  assert.equal(line, HOST_JAIL_FLAGS.join(' '));
  const victim = spawnSync('sh', ['-c', 'sleep 60 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).stdout.trim();
  try {
    // bash's job control makes the probe a group leader of its own in bash's session, as Codex makes its host.
    const r = spawnSync('bash', ['-c', 'set -m; "$@" & wait $!', 'probe', JAIL, 'probe', '--victim', victim, ...line.split(' ')], { encoding: 'utf8', env: {} });
    let report;
    try {
      report = JSON.parse(r.stdout);
    } catch {
      assert.fail(`the probe said no report: exit ${r.status}, ${r.stdout} ${r.stderr}`);
    }
    for (const layer of report.layers) assert.ok(layer.ok, `${layer.layer}: ${layer.detail}`);
    const layers = Object.fromEntries(report.layers.map((l) => [l.layer, l.detail]));
    assert.match(layers.session, /a group leader in its caller's session, with no controlling terminal/);
    assert.match(layers.landlock, /^ABI \d+, read and execute beneath 1 paths$/);
    assert.match(layers.limits, /AS 2199023255552, DATA 1610612736/);
    for (const row of report.rows) assert.notEqual(row.blocked, row.allowed === true, `${row.row}: ${row.answer}`);
    const rows = Object.fromEntries(report.rows.map((row) => [row.row, row.answer]));
    for (const name of ['open an INET socket', 'open an INET6 socket', 'open a UNIX socket', 'open a NETLINK socket', "connect the pair's socket to an address", 'open an AF_INET socketpair', 'open an AF_NETLINK socketpair', 'anonymous memory growing down (mmap MAP_GROWSDOWN)', 'push input into a terminal on fd 0 (ioctl TIOCSTI)', 'drive a virtual console on fd 0 (ioctl TIOCLINUX)', 'shared anonymous memory (mmap MAP_SHARED|MAP_ANONYMOUS)']) {
      assert.equal(rows[name], 'operation not permitted', name);
    }
    assert.equal(rows['map 2560 MiB of private writable memory, past RLIMIT_DATA (1536 MiB)'], 'cannot allocate memory');
    assert.equal(rows['read /etc/passwd'], 'permission denied', 'Landlock lets the probe read only itself');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(report.ok, true);
  } finally {
    try { process.kill(Number(victim)); } catch {}
  }
});

test('the run user can\'t change the wrapper or the real host: no write, chmod, removal, rename, or another file beside them', { skip }, () => {
  const { wrapper, real } = jailedPackage();
  const refused = (what, act) => {
    let code;
    try {
      act();
    } catch (error) {
      code = error.code;
    }
    assert.ok(code === 'EACCES' || code === 'EPERM', `${what}: ${code ?? 'it went through'}`);
  };
  for (const file of [wrapper, real]) {
    // Never on files this test could change: the rows act for real.
    for (const path of [file, dirname(file)]) {
      assert.notEqual(statSync(path).uid, process.getuid(), `${path} is the run user's: not trying to change it`);
      assert.throws(() => accessSync(path, constants.W_OK), undefined, `${path} is writable by the run user: not trying to change it`);
    }
    const before = readFileSync(file);
    refused(`write ${file}`, () => writeFileSync(file, '#!/bin/sh\nexec "$@"\n'));
    refused(`chmod ${file}`, () => chmodSync(file, 0o777));
    refused(`remove ${file}`, () => unlinkSync(file));
    refused(`rename ${file} away`, () => renameSync(file, `${file}.away`));
    refused(`put a file beside ${file}`, () => writeFileSync(join(dirname(file), `.${basename(file)}.next`), 'x'));
    refused(`put a link beside ${file}`, () => symlinkSync('/bin/sh', join(dirname(file), `.${basename(file)}.link`)));
    assert.deepEqual(readFileSync(file), before, `${file} is as it was`);
  }
});
