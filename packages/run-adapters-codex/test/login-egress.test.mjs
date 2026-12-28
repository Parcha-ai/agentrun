// Codex with its network held to the run's own model proxy (host/egress.ts), as serve holds it on a run's ChatGPT login
// where AGENTRUN_LOGIN_EGRESS is required: the real jail (agentrun-jail) and the pinned Codex, the model a scripted fetch.
//
// The jail is a Linux binary built from packages/serve/runas/jail: without it (AGENTRUN_SCRIPT_JAIL_PATH) these skip, and
// with AGENTRUN_CODEX_REQUIRE_JAIL=1 (the CI job that builds it) a missing one fails.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { processAlive } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { CODEX_PANE_FLAGS } from '@parcha/agentrun-harness-codex/facts';
import { findCodex } from '../dist/binary.js';
import { localMachine } from '../dist/host/machine.js';
import { CODEX_ROUTES, gatewayHandler } from '../dist/host/process.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { CLASSIC_MODEL, exec } from './offer.mjs';

const JAIL = process.env.AGENTRUN_SCRIPT_JAIL_PATH || '/usr/local/bin/agentrun-jail';
const binary = verifyCodexBinary(findCodex());
const jailProblem = process.platform !== 'linux' ? 'needs Linux' : existsSync(JAIL) ? undefined : `no jail at ${JAIL}`;
const problem = jailProblem ?? (binary instanceof Error ? binary.message : undefined);
const required = process.env.AGENTRUN_CODEX_REQUIRE_JAIL === '1';
const test = (name, fn) => nodeTest(name, { skip: problem && !required ? problem : false, timeout: 180_000 }, fn);
// This file's process enforces the peer check, as a host does by default.
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'enforce';
process.env.AGENTRUN_CODEX_STANDIN = '1';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-login-egress-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const PROBE = fileURLToPath(new URL('./fixtures/egress-probe.mjs', import.meta.url));
const REFUSED = /^(EACCES|EPERM|EAFNOSUPPORT|ECONNREFUSED|EPROTONOSUPPORT)$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hooks = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} };

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const say = (n, text = 'done') => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text }] });
const callLookup = { type: 'function_call', name: 'lookup', arguments: '{"q":"x"}', call_id: 'call_1' };

const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const statOf = (pid) => { const s = read(`/proc/${pid}/stat`); return s.slice(s.lastIndexOf(')') + 2).split(' '); };
/** The app-servers under a jail this process (or `host`) started, each with its jail's pid and arguments. */
function jailed(host = process.pid) {
  return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    const argv = read(`/proc/${name}/cmdline`).split('\0');
    const jail = Number(statOf(name)[1]);
    if (!argv.includes('app-server') || argv[0].endsWith('agentrun-jail') || Number(statOf(jail)[1]) !== host) return [];
    let jailExe;
    try { jailExe = readlinkSync(`/proc/${jail}/exe`); } catch { return []; }
    return [{ pid: Number(name), jail, jailExe, exe: argv[0], args: read(`/proc/${jail}/cmdline`).split('\0') }];
  });
}

/** A session on a ChatGPT login: `answer(n)` is the n-th answer's items; `during` runs inside each call of its one tool. */
async function session(t, { model = CLASSIC_MODEL, answer, during = async () => {}, egress = { jail: JAIL }, ...more }) {
  const [seen, logged, ran] = [[], [], []];
  const adapter = codexAdapter({
    model,
    provider: { origin: 'https://provider.invalid', credential: () => 'made-up-login-token', plan: true, ...(egress ? { egress } : {}) },
    price: () => null,
    sessionsDir: mkdtempSync(join(ROOT, 'sessions-')),
    log: (message, fields) => logged.push(JSON.stringify([message, fields ?? null])),
    fetch: async (_url, init) => {
      seen.push({ body: JSON.parse(init.body), authorization: new Headers(init.headers).get('authorization') });
      return new Response(sse(seen.length, answer(seen.length)), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    ...more,
  });
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, call: async (args) => { ran.push(args); await during(ran.length); return { text: 'found it' }; } };
  const store = memorySessionStore();
  const live = await adapter.open({ key: 's1', label: 'root', system: [], tools: [lookup], context: 'fresh' }, { writer: await store.open('s1'), models: hooks, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow' });
  t.after(() => live.close().catch(() => {}));
  return { live, seen, ran, logged };
}
const turn = async (s, text) => (await s.live.send(text), s.live.turnEnd());

/** The machine a session gets, with its network held or not, and what its model proxy's upstream was asked. */
async function machineOn(t, egress) {
  const ended = [];
  const acquire = localMachine({ dir: mkdtempSync(join(ROOT, 'm-')), ...(egress ? { egress } : {}), proxy: { hooks, tools: [], fetch: async () => new Response('{}') } });
  const machine = await acquire({ ctx: { runId: 'r', signal: new AbortController().signal, halt: (error) => ended.push(error.message) }, model: gatewayHandler({ routes: CODEX_ROUTES, models: { model: 'luna-test' }, credential: () => 'made-up', target: 'https://provider.invalid' }) });
  t.after(() => machine.close());
  return { machine, ended };
}
/** The probe run in Codex's place, or `below` it. */
async function probe(t, egress, below = false) {
  const tcp = createServer((socket) => socket.destroy());
  await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  t.after(() => tcp.close());
  const heard = [];
  const udp = createSocket('udp4').on('message', (message) => heard.push(message));
  await new Promise((resolve) => udp.bind(0, '127.0.0.1', resolve));
  t.after(() => udp.close());
  const { machine } = await machineOn(t, egress);
  const child = await machine.spawn({ command: process.execPath, args: [PROBE, JSON.stringify({ direct: tcp.address().port, udp: udp.address().port, proxy: machine.modelUrl, held: Boolean(egress), below })] });
  let out;
  for await (const line of child.lines()) out ??= line;
  assert.deepEqual(await child.exited, { code: 0, signal: null }, child.stderrTail());
  return { out: JSON.parse(out), heard: heard.length };
}

test('a program in Codex\'s place, and one it starts, reach the run\'s own model proxy and nothing any other way', async (t) => {
  // Without the jail, the same program connects, listens and sends: what the rows below refuse is the jail's doing.
  const free = await probe(t, undefined);
  assert.deepEqual([free.out.direct, free.out.listen, free.out.udp, free.out.proxy], ['connected', 'listening', 'sent', 'connected']);
  assert.ok(free.heard >= 2, 'its datagram and its DNS question arrived');
  for (const below of [false, true]) {
    const held = await probe(t, { jail: JAIL }, below);
    for (const way of ['direct', 'elsewhere', 'elsewhere6', 'listen', 'udp', 'dns']) assert.match(held.out[way], REFUSED, `${way}${below ? ', below' : ''}: ${held.out[way]}`);
    // The proxy's port on another address: its socket is held to the loopback device, where nothing answers.
    assert.match(held.out.proxyPortElsewhere, /^(timeout|EACCES|EPERM|EHOSTUNREACH|ENETUNREACH)$/);
    assert.equal(held.heard, 0, 'no datagram left');
    assert.equal(held.out.proxy, 'connected');
  }
});

test('the pinned Codex, told to use another provider, reaches it without the jail and not in it', async (t) => {
  let heard = 0;
  const other = createHttpServer((_req, res) => res.writeHead(400).end('{}')).on('connection', () => heard++);
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  t.after(() => { other.closeAllConnections(); other.close(); });
  const url = `http://127.0.0.1:${other.address().port}/v1`;
  const run = async (egress) => {
    const { machine } = await machineOn(t, egress);
    const child = await machine.spawn({
      command: binary.path,
      args: ['exec', '--skip-git-repo-check', '-c', `model_providers.other={name="other",base_url="${url}",wire_api="responses",request_max_retries=0,stream_max_retries=0}`, '-c', 'model_provider="other"', '-m', CLASSIC_MODEL, 'hi'],
      env: { HOME: machine.dirs.home, CODEX_HOME: machine.dirs['codex-home'], TMPDIR: machine.dirs.tmp, NO_COLOR: '1' },
    });
    child.end();
    void (async () => { for await (const _ of child.lines()); })().catch(() => {});
    // It ends once refused by a provider it reached; one it can't reach, it waits for.
    const waits = async () => { while (child.alive() && !/waiting for network/.test(child.stderrTail())) await sleep(50); };
    const late = new Promise((resolve) => setTimeout(resolve, 60_000).unref());
    await Promise.race([child.exited, waits(), late]);
    child.kill('SIGKILL');
    await child.exited;
    return child.stderrTail();
  };
  await run(undefined);
  assert.ok(heard > 0, 'positive control');
  heard = 0;
  const said = await run({ jail: JAIL });
  assert.equal(heard, 0, said);
  assert.match(said, /waiting for network/, 'it asked, and could not connect');
});

for (const [shape, model, call, args] of [
  ['classic', CLASSIC_MODEL, callLookup, { q: 'x' }],
  ['code-mode', 'gpt-6.1-sol', exec('call_js', 'text(JSON.stringify(await tools.lookup({ q: "y" })));'), { q: 'y' }],
]) {
  test(`the pinned Codex completes a ${shape} turn with a tool call, and a follow-up, in the jail`, async (t) => {
    const found = [];
    const s = await session(t, { model, answer: (n) => (n === 1 ? [call] : [say(n)]), during: async () => void found.push(...jailed()) });
    assert.deepEqual(await turn(s, 'go'), { status: 'completed' });
    assert.deepEqual(await turn(s, 'again'), { status: 'completed' });
    assert.deepEqual(s.ran, [args], 'the tool ran in this process, asked for over the pipe');
    assert.equal(s.seen.length, 3);
    assert.ok(JSON.stringify(s.seen[2].body.input).includes('found it'), 'the follow-up has the first turn');
    assert.ok(s.seen.every((one) => one.authorization === 'Bearer made-up-login-token'));
    assert.deepEqual(s.logged.filter((line) => /model_proxy\.peer|apply_patch stays listed/.test(line)), []);
    assert.equal(found.length, 1);
    const [{ jailExe, exe, args: flags, pid }] = found;
    assert.equal(jailExe, realpathSync(JAIL));
    assert.equal(exe, binary.path);
    assert.ok(flags.includes('--network-only'));
    assert.equal(flags.filter((flag) => flag === '--connect').length, 1, 'one port');
    assert.match(read(`/proc/${pid}/status`) || 'Seccomp:\t2', /Seccomp:\t2/);
  });
}

test('a platform\'s stop signals to the jail and to Codex end no turn', async (t) => {
  const sent = [];
  const s = await session(t, {
    answer: (n) => (n === 1 ? [callLookup] : [say(n)]),
    during: async () => {
      for (const { pid, jail } of jailed()) for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) for (const to of [jail, pid]) { process.kill(to, signal); sent.push([to, signal]); }
      await sleep(300);
    },
  });
  assert.deepEqual(await turn(s, 'go'), { status: 'completed' });
  assert.equal(sent.length, 6);
  assert.equal(s.seen.length, 2, 'on one app-server: nothing was asked again');
  assert.deepEqual(s.logged.filter((line) => line.includes('app-server exited')), []);
});

test('Codex killed in the jail is started again in a jail of its own, and the turn goes on', async (t) => {
  const found = [];
  const s = await session(t, {
    answer: (n) => (n === 1 ? [callLookup] : n === 2 ? [{ ...callLookup, call_id: 'call_2' }] : [say(n)]),
    during: async (n) => {
      const [one] = jailed();
      found.push(one);
      if (n === 1) { process.kill(one.pid, 'SIGKILL'); await sleep(500); }
    },
  });
  await turn(s, 'go');
  assert.ok(found.length >= 2, `${found.length}`);
  assert.notEqual(found[0].pid, found[1].pid);
  assert.equal(found[1].jailExe, realpathSync(JAIL));
});

test('a host that is SIGKILLed leaves neither the jail nor Codex behind', async (t) => {
  const parent = spawn(process.execPath, [fileURLToPath(new URL('./orphan-parent.mjs', import.meta.url)), mkdtempSync(join(ROOT, 'orphan-')), 'tool', JAIL], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => parent.kill('SIGKILL'));
  await new Promise((resolve, reject) => { parent.stdout.on('data', (chunk) => String(chunk).includes('ready') && resolve()); parent.on('exit', () => reject(new Error('it ended'))); });
  const [one] = jailed(parent.pid);
  assert.ok(one, 'Codex runs in the jail');
  parent.kill('SIGKILL');
  for (const end = Date.now() + 5_000; Date.now() < end && (processAlive(one.pid) || processAlive(one.jail)); ) await sleep(50);
  assert.deepEqual([processAlive(one.pid), processAlive(one.jail)], [false, false]);
});

/** Where no jail holds the network, a session of a stand-in that leaves a file when it starts. */
async function refusedSession(t, jail) {
  const mark = join(mkdtempSync(join(ROOT, 'mark-')), 'started');
  const standIn = { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`] };
  const run = async (egress) => {
    const s = await session(t, { answer: (n) => [say(n)], egress, standIn });
    return { end: await turn(s, 'go'), seen: s.seen };
  };
  return { run, mark, jail };
}
const nodeWhere = { skip: process.platform === 'linux' ? false : 'needs Linux', timeout: 60_000 };
for (const [why, make, words] of [
  ['refuses', (dir) => { const jail = join(dir, 'jail'); writeFileSync(jail, '#!/bin/sh\necho "agentrun-jail: gate: a network-only pane\'s network can\'t be held here: Landlock is below ABI 4; nothing ran" >&2\nexit 126\n', { mode: 0o755 }); return jail; }, /Landlock is below ABI 4; nothing ran/],
  ['is not there', (dir) => join(dir, 'no-jail'), /ENOENT/],
]) {
  nodeTest(`a jail that ${why} ends the turn in words, and Codex never starts without it`, nodeWhere, async (t) => {
    const at = await refusedSession(t, make(mkdtempSync(join(ROOT, 'jail-'))));
    const { end, seen } = await at.run({ jail: at.jail });
    assert.equal(end.status, 'failed');
    assert.match(end.error, /^model_login_egress: /);
    assert.match(end.error, words);
    assert.deepEqual([existsSync(at.mark), seen.length], [false, 0]);
    await at.run(null);
    assert.equal(existsSync(at.mark), true, 'positive control: without the hold it starts');
  });
}

test('a process that never checked Codex makes its adapter without starting it outside the jail', async () => {
  // Every program a new process starts while it makes the adapter, by name: the functions are replaced before any module binds them.
  const starts = (egress) => {
    const script = `
      import { createRequire, syncBuiltinESMExports } from 'node:module';
      const cp = createRequire(import.meta.url)('node:child_process');
      const started = [];
      for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) { const was = cp[name]; cp[name] = (...args) => (started.push(args[0]), was(...args)); }
      syncBuiltinESMExports();
      const { codexAdapter } = await import(${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)});
      codexAdapter({ model: 'm', binary: ${JSON.stringify(findCodex())}, provider: { origin: 'https://provider.invalid', credential: () => 'made-up', plan: true, ...${JSON.stringify(egress ? { egress } : {})} }, price: () => null, sessionsDir: ${JSON.stringify(ROOT)} });
      console.log(JSON.stringify(started));`;
    const ran = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout.trim().split('\n').at(-1)).filter((command) => command === binary.path);
  };
  assert.deepEqual(starts({ jail: '/nonexistent/agentrun-jail' }), []);
  assert.deepEqual(starts(undefined), [binary.path], 'positive control: with no hold its check asks its version');
});

nodeTest('the flags a host probes its jail with are the ones Codex starts with', nodeWhere, async (t) => {
  const dir = mkdtempSync(join(ROOT, 'jail-'));
  const [jail, said] = [join(dir, 'jail'), join(dir, 'args')];
  writeFileSync(jail, `#!/bin/sh\necho "$@" >> ${JSON.stringify(said)}\nexit 3\n`, { mode: 0o755 });
  const { machine } = await machineOn(t, { jail });
  await (await machine.spawn({ command: process.execPath, args: ['x'], env: { SESSION_KEY: 'not-on-the-command-line' }, holdStops: true })).exited;
  const args = readFileSync(said, 'utf8').trim();
  assert.ok(args.startsWith(`pane --network-only ${CODEX_PANE_FLAGS.join(' ')} --parent ${process.pid} --connect ${new URL(machine.modelUrl).port} `), args);
  assert.match(args, /--keep-env SESSION_KEY /);
  assert.doesNotMatch(args, /not-on-the-command-line/);
});
