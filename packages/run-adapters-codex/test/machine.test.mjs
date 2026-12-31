// The session's local machine, attacked from the side Codex sits on: the child's environment, and the directories it
// may write and tail. No network.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { request } from 'node:http';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { after, test } from 'node:test';
import { parentWatched, processAlive } from '@parcha/agentrun-kernel/host';
import { CODEX_ROUTES, gatewayHandler, isBrandedMachine } from '../dist/host/process.js';
import { childEnv, confined, localMachine } from '../dist/host/machine.js';
import { UNWATCHED } from '../dist/scripts.js';

// Requests here come from this test's own process, never Codex's app-server: the peer check (PEER_CHECK_ENV), which
// enforces by default, is off in this file (proxy-peer.test.mjs enforces it).
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-machine-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));

const route = { routes: CODEX_ROUTES, models: { model: 'luna-test' }, credential: () => 'provider-secret', target: 'https://provider.invalid' };
const hooks = { beforeRequest: async () => {}, afterRequest: async () => {} };

test("a child's environment is the allowlist and what the harness names: no host secret reaches Codex", async () => {
  const host = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', HOME: '/nonexistent/host-home', OPENAI_API_KEY: 'sk-host', CODEX_HOME: '/nonexistent/host-home/.codex', GITHUB_TOKEN: 't' };
  assert.deepEqual(childEnv(host, { HOME: '/session/home' }), { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', HOME: '/session/home' });

  const dir = scratch();
  const acquire = localMachine({ dir, env: host, proxy: { hooks, tools: [] } });
  const machine = await acquire({ ctx: { runId: 'r1' }, model: gatewayHandler(route) });
  try {
    assert.ok(isBrandedMachine(machine));
    const child = await machine.spawn({ command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd() }) + "\\n")'], env: { HOME: machine.dirs.home, SESSION_KEY: machine.modelKey } });
    let line;
    for await (const l of child.lines()) { line = l; break; }
    await child.exited;
    const seen = JSON.parse(line);
    assert.deepEqual(Object.keys(seen.env).sort(), ['GIT_CEILING_DIRECTORIES', 'HOME', 'LANG', 'PATH', 'SESSION_KEY', 'TZ']);
    assert.equal(seen.cwd, machine.root, 'Codex works in an empty directory of the session, never the host workspace');
  } finally {
    await machine.close();
  }
});

test("the machine writes and tails only inside the session's own directories, and never follows a link", async () => {
  const dir = scratch();
  const acquire = localMachine({ dir, proxy: { hooks, tools: [] } });
  const machine = await acquire({ ctx: { runId: 'r2' }, model: gatewayHandler(route) });
  try {
    for (const path of ['../escape', '/etc/passwd', 'a/../../escape', '']) {
      await assert.rejects(machine.files.upload('codex-home', [{ path, bytes: new Uint8Array() }]), /relative path|leaves the session/, path);
    }
    await machine.files.upload('codex-home', [{ path: 'sessions/x.jsonl', bytes: new TextEncoder().encode('one\ntwo\npart') }]);
    const tail = await machine.tail('codex-home', 'sessions/x.jsonl');
    assert.deepEqual(tail.read(), ['one', 'two']);
    const secret = join(dir, 'outside.txt');
    writeFileSync(secret, 'not yours\n');
    symlinkSync(secret, join(machine.dirs['codex-home'], 'sessions', 'link.jsonl'));
    const linked = await machine.tail('codex-home', 'sessions/link.jsonl');
    assert.throws(() => linked.read(), /is a link/);
    await assert.rejects(machine.tail('codex-home', '../outside.txt'), /leaves the session/);
  } finally {
    await machine.close();
  }
  await assert.rejects(machine.spawn({ command: process.execPath }), /closed/);
});

/** A session's machine under `dir`, with `confine`; returns a run of one child to its exit. */
async function machineAt(t, dir, confine) {
  const acquire = localMachine({ dir, ...(confine ? { confine } : {}), env: { PATH: process.env.PATH }, proxy: { hooks, tools: [] } });
  const machine = await acquire({ ctx: { runId: 'r1' }, model: gatewayHandler(route) });
  t.after(() => machine.close());
  const run = async (command, args) => {
    const proc = await machine.spawn({ command, args, env: {} });
    let out = '';
    (async () => { for await (const line of proc.lines()) out += line; })();
    const { code } = await proc.exited;
    return { code, out };
  };
  return { machine, run };
}

test("a line of Codex's cell log longer than the stderr tail, come in two pieces, is dropped whole and never said; any other long line stays", async (t) => {
  const machine = await localMachine({ dir: scratch(), proxy: { hooks, tools: [] } })({ ctx: { runId: 'r1' }, model: gatewayHandler(route) });
  t.after(() => machine.close());
  /** What a child that writes `first`, then a moment later `second`, is heard to have said. */
  const said = async (first, second) => {
    const child = await machine.spawn({ command: process.execPath, args: ['-e', `process.stderr.write(${JSON.stringify(first)}); setTimeout(() => process.stderr.write(${JSON.stringify(second)}), 300)`] });
    await child.exited;
    return child.stderrTail();
  };
  const long = 'x'.repeat(10_000);
  const call = 'exec-00000000-0000-4000-8000-000000000001';
  const cellLine = `2026-12-01T08:00:00.000000Z  INFO codex_otel.trace_safe: event.name="codex.tool_call_received" call_id="${call}" tool_name="lookup" tool_source="code_mode" cell.id="7" extra="${long}`;
  assert.equal(await said(cellLine, `${long} end-of-the-cell-line"\nthread main panicked\n`), 'thread main panicked\n');
  assert.equal(machine.cellOf(call), '7', 'the cell its start names is still read');
  // With no end of its own when the child goes, too.
  assert.equal(await said(cellLine, `${long} and no newline`), '');
  const other = await said(`thread main panicked: ${long}`, `${long} the-end\nand then\n`);
  assert.ok(other.endsWith('x the-end\nand then\n'), JSON.stringify(other.slice(-40)));
});

test("a session's git never finds a repository above the session, in a parent the model could write", async (t) => {
  const parent = mkdtempSync(join(ROOT, 'ceiling-'));
  execFileSync('git', ['init', '-q', parent]);
  const { run } = await machineAt(t, join(parent, 'sessions', 's1'));
  const found = await run('git', ['rev-parse', '--show-toplevel']);
  assert.notEqual(found.code, 0, `git found the repository ${found.out.trim()}`);
  const env = await run(process.execPath, ['-e', 'process.stdout.write(process.env.GIT_CEILING_DIRECTORIES ?? "")']);
  assert.equal(env.out, join(parent, 'sessions', 's1'));
});

test("the host's confinement wraps a child's command and arguments, never its environment, and may only add in front", async (t) => {
  const seen = [];
  const { run } = await machineAt(t, scratch(), (c) => { seen.push(c); return { command: '/usr/bin/env', args: ['--', c.command, ...c.args] }; });
  const code = 'process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))';
  const out = await run(process.execPath, ['-e', code]);
  assert.equal(out.code, 0);
  // The confinement wraps the child as the machine launches it: watched by this process (it dies with it).
  assert.deepEqual(seen, [parentWatched({ command: process.execPath, args: ['-e', code] })]);
  assert.deepEqual(JSON.parse(out.out), ['GIT_CEILING_DIRECTORIES', 'PATH'], "the environment is the machine's, untouched by the confinement");
  const child = { command: '/pinned/codex', args: ['--x', 'y'] };
  assert.deepEqual(confined(child, (c) => ({ command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', c.command, ...c.args] })), { command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', '/pinned/codex', '--x', 'y'] });
  for (const bad of [(c) => ({ command: c.command, args: c.args }), () => ({ command: '/usr/bin/env', args: [] }), (c) => ({ command: '/bin/sh', args: ['-c', 'x', '/other', ...c.args] }), (c) => ({ command: '/usr/bin/env', args: [c.command, ...c.args, '--more'] }), () => undefined]) {
    assert.throws(() => confined(child, bad), /confinement must start the child's own command/);
  }
});

test('under setpriv --no-new-privs, a child of the session runs with NoNewPrivs set', { skip: !existsSync('/usr/bin/setpriv') && 'no setpriv here' }, async (t) => {
  const { run } = await machineAt(t, scratch(), (c) => ({ command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', c.command, ...c.args] }));
  const out = await run(process.execPath, ['-e', 'process.stdout.write(require("fs").readFileSync("/proc/self/status", "utf8").match(/^NoNewPrivs:\\s*(\\d)/m)[1])']);
  assert.equal(out.out, '1');
});

const alive = processAlive;
const gone = async (pid) => { for (let i = 0; i < 200 && alive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); return !alive(pid); };
/** Start a child that forks a grandchild (a sleep in the background) and reports its pid; returns both pids. */
async function forking(machine, signal) {
  const proc = await machine.spawn({ command: '/bin/sh', args: ['-c', 'sleep 300 & echo $!; wait'], env: {}, ...(signal ? { signal } : {}) });
  let grandchild;
  for await (const line of proc.lines()) { grandchild = Number(line); break; }
  assert.ok(Number.isInteger(grandchild) && alive(grandchild), 'the grandchild is running');
  return { proc, grandchild };
}

test("a child that forks a grandchild leaves none alive after the session's signal aborts: the kill is the process group", async (t) => {
  const { machine } = await machineAt(t, scratch());
  const stop = new AbortController();
  const { proc, grandchild } = await forking(machine, stop.signal);
  stop.abort(new Error('the process died'));
  const left = await gone(grandchild);
  if (!left) process.kill(grandchild, 'SIGKILL');
  assert.ok(left, 'the grandchild outlived its child');
  await proc.exited;
});

test("a child that forks a grandchild leaves none alive after close()", async (t) => {
  const { machine } = await machineAt(t, scratch());
  const { grandchild } = await forking(machine);
  await Promise.race([machine.close(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
  const left = await gone(grandchild);
  if (!left) process.kill(grandchild, 'SIGKILL');
  assert.ok(left, 'the grandchild outlived the machine');
});

test("a child that holds the platform's stop signals outlives them, and the machine's own kill still ends it", { skip: process.platform !== 'linux' && 'held on Linux alone' }, async (t) => {
  const { machine } = await machineAt(t, scratch());
  const proc = await machine.spawn({ command: '/bin/sh', args: ['-c', 'echo $$; exec sleep 60'], holdStops: true });
  let pid;
  for await (const line of proc.lines()) { pid = Number(line); break; }
  t.after(() => processAlive(pid) && process.kill(pid, 'SIGKILL'));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.kill(pid, signal);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(processAlive(pid), 'ended by a signal it holds');
  proc.kill();
  assert.equal((await proc.exited).signal, 'SIGKILL');
});

// Two runs on one host, each with its session machine. A client of run A that reads run B's address (a config or a
// port that is not its own) still holds A's key: B's proxy refuses it by name before anything is booked or forwarded.
const RECORDED_REQUEST = JSON.parse(readFileSync(new URL('./fixtures/responses-request-recorded.json', import.meta.url), 'utf8'));
const RECORDED_STREAM = readFileSync(new URL('./fixtures/responses-stream-recorded.sse', import.meta.url), 'utf8');

/** The user-agent of this test's own requests: another local client's keyless knock on a new loopback listener (a
 *  shared machine's service does) is refused too, and is shown, never judged here. */
const CROSS_RUN_AGENT = 'agentrun-cross-run-test';

/** A run's session machine whose proxy's hooks and provider record what reached them. */
async function runMachine(t, runId) {
  const seen = { before: 0, after: 0, forwarded: 0, refused: [] };
  const acquire = localMachine({ dir: scratch(), proxy: {
    hooks: { beforeRequest: async () => { seen.before += 1; }, afterRequest: async () => { seen.after += 1; } },
    tools: ['lookup'],
    log: (message, detail) => {
      if (!/refused/.test(message)) return;
      if (detail.userAgent === CROSS_RUN_AGENT) seen.refused.push(detail.reason);
      else t.diagnostic(`the proxy refused another client: ${JSON.stringify(detail)}`);
    },
    fetch: async () => { seen.forwarded += 1; return new Response(RECORDED_STREAM, { status: 200, headers: { 'content-type': 'text/event-stream' } }); },
  } });
  const machine = await acquire({ ctx: { runId }, model: gatewayHandler(route) });
  // Closed when the test ends, whatever happens after: a second machine that fails to start never leaves this one open.
  t.after(() => machine.close());
  return { machine, seen };
}

/** Codex's model request, with `key`, to the proxy at `url`. */
async function ask(url, key) {
  const body = { ...RECORDED_REQUEST, tools: [...RECORDED_REQUEST.tools, { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }] };
  const res = await fetch(`${url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': CROSS_RUN_AGENT, ...(key === null ? {} : { authorization: `Bearer ${key}` }), accept: 'text/event-stream' }, body: JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}

test("run A's key at run B's proxy is refused by name: B books nothing, nothing reaches the provider, and each key still works at its own run's proxy", async (t) => {
  const a = await runMachine(t, 'run-a');
  const b = await runMachine(t, 'run-b');
  assert.notEqual(a.machine.modelKey, b.machine.modelKey, 'each run has a key of its own');
  for (const [client, proxy] of [[a, b], [b, a]]) {
    const refused = await ask(proxy.machine.modelUrl, client.machine.modelKey);
    assert.equal(refused.status, 401);
    assert.match(refused.text, /this session's key is required/);
  }
  // No key at all is refused the same way.
  const keyless = await ask(b.machine.modelUrl, null);
  assert.deepEqual([keyless.status, /this session's key is required/.test(keyless.text)], [401, true]);
  // The only route without the key is Codex's local probe, which answers here and reaches nothing.
  assert.equal((await fetch(`${b.machine.modelUrl}/`, { headers: { authorization: `Bearer ${a.machine.modelKey}` } })).status, 404);
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const run of [a, b]) {
    assert.deepEqual({ before: run.seen.before, after: run.seen.after, forwarded: run.seen.forwarded }, { before: 0, after: 0, forwarded: 0 }, "the other run's request was never booked or forwarded");
    assert.deepEqual(run.seen.refused, Array(run === b ? 2 : 1).fill("this session's key is required"), 'each refusal is said, by name');
  }
  for (const run of [a, b]) assert.equal((await ask(run.machine.modelUrl, run.machine.modelKey)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const run of [a, b]) assert.deepEqual({ before: run.seen.before, forwarded: run.seen.forwarded }, { before: 1, forwarded: 1 }, "a run's own request is booked and forwarded once");
});

test("the machine knows the exec the model proxy's latest answer carried: set as the answer passes, and cleared by the next answer, which holds none", async () => {
  const exec = (callId) => ({ type: 'response.output_item.done', item: { type: 'custom_tool_call', name: 'exec', call_id: callId, input: 'text(1)' } });
  const done = { type: 'response.completed', response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } };
  const stream = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const answers = [stream([exec('call_a'), done]), stream([exec('call_b'), done]), stream([done])];
  const acquire = localMachine({ dir: scratch(), proxy: { hooks, tools: [], fetch: async () => new Response(answers.shift(), { status: 200, headers: { 'content-type': 'text/event-stream' } }) } });
  const machine = await acquire({ ctx: { runId: 'announce' }, model: gatewayHandler(route) });
  try {
    const ask = () => new Promise((resolve, reject) => {
      const { hostname, port } = new URL(machine.modelUrl);
      const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${machine.modelKey}` } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'm', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }] }));
    });
    assert.equal(machine.announcedExec(), undefined, 'nothing announced yet');
    assert.equal(await ask(), 200);
    assert.equal(machine.announcedExec(), 'call_a');
    assert.equal(await ask(), 200);
    assert.equal(machine.announcedExec(), 'call_b', 'the latest answer, not the one before');
    assert.equal(await ask(), 200);
    assert.equal(machine.announcedExec(), undefined, 'an answer with no exec clears it');
  } finally {
    await machine.close();
  }
});

test("two answers open at once on a session (a background call beside the turn) make the announced exec unknown until both have ended, and a clean answer after them announces again", async () => {
  const encoder = new TextEncoder();
  const exec = (id) => `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'custom_tool_call', name: 'exec', call_id: id, input: 'x' } })}\n\n`;
  const done = `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`;
  const gates = [];
  const open = [];
  const answer = (id) => new Promise((resolve) => {
    let finish;
    const gate = new Promise((r) => { finish = r; });
    gates.push(finish);
    resolve(new Response(new ReadableStream({ async start(c) { c.enqueue(encoder.encode(exec(id))); open.push(id); await gate; c.enqueue(encoder.encode(done)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  });
  const ids = ['call_a', 'call_b', 'call_c'];
  const acquire = localMachine({ dir: scratch(), proxy: { hooks, tools: [], fetch: async () => answer(ids.shift()) } });
  const machine = await acquire({ ctx: { runId: 'overlap' }, model: gatewayHandler(route) });
  const until = async (test) => { for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(test()); };
  const ask = () => new Promise((resolve, reject) => {
    const { hostname, port } = new URL(machine.modelUrl);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${machine.modelKey}` } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'm', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }] }));
  });
  try {
    const first = ask();
    await until(() => open.includes('call_a'));
    assert.equal(machine.announcedExec(), 'call_a', 'one answer open: its exec');
    const second = ask();
    await until(() => open.includes('call_b'));
    assert.equal(machine.announcedExec(), UNWATCHED, 'two open: which carried which cannot be told');
    gates[0]();
    await first;
    assert.equal(machine.announcedExec(), UNWATCHED, 'one ended, one open: still unknown');
    gates[1]();
    await second;
    assert.equal(machine.announcedExec(), UNWATCHED, 'both ended: neither exec stands for the other');
    const third = ask();
    await until(() => open.includes('call_c'));
    assert.equal(machine.announcedExec(), 'call_c', 'a clean answer after them announces again');
    gates[2]();
    await third;
  } finally {
    for (const g of gates) g();
    await machine.close();
  }
});

test("a machine acquired again announces nothing until its own proxy has seen an answer", async () => {
  const exec = { type: 'response.output_item.done', item: { type: 'custom_tool_call', name: 'exec', call_id: 'call_a', input: 'x' } };
  const body = [exec, { type: 'response.completed', response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const dir = scratch();
  const make = () => localMachine({ dir, proxy: { hooks, tools: [], fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }) } });
  const first = await make()({ ctx: { runId: 'again' }, model: gatewayHandler(route) });
  try {
    const { hostname, port } = new URL(first.modelUrl);
    await new Promise((resolve, reject) => {
      const req = request({ host: hostname, port, method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json', authorization: `Bearer ${first.modelKey}` } }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'm', stream: true, input: [] }));
    });
    assert.equal(first.announcedExec(), 'call_a');
  } finally {
    await first.close();
  }
  const second = await make()({ ctx: { runId: 'again' }, model: gatewayHandler(route) });
  try {
    assert.equal(second.announcedExec(), undefined, 'a re-attached machine announces nothing');
  } finally {
    await second.close();
  }
});

test("a seed of files is in its private directory at acquire and again after every wipe; a seed path that is not plain and relative, or a directory not the machine's own, is refused when the machine is made", async () => {
  const dir = scratch();
  const seed = { dir: 'codex-home', files: { 'skills/cite/SKILL.md': 'cite', 'skills/cite/reference/sources.md': 'sources' } };
  const acquire = localMachine({ dir, proxy: { hooks, tools: [] }, seed });
  const machine = await acquire({ ctx: { runId: 'r-seed' }, model: gatewayHandler(route) });
  try {
    const home = machine.dirs['codex-home'];
    const read = (path) => readFileSync(join(home, path), 'utf8');
    assert.deepEqual([read('skills/cite/SKILL.md'), read('skills/cite/reference/sources.md')], ['cite', 'sources'], 'at acquire');
    writeFileSync(join(home, 'skills', 'cite', 'SKILL.md'), 'changed');
    writeFileSync(join(home, 'stale.txt'), 'from an earlier drive');
    await machine.files.wipe();
    assert.deepEqual([read('skills/cite/SKILL.md'), read('skills/cite/reference/sources.md')], ['cite', 'sources'], 'written again after the wipe');
    assert.equal(existsSync(join(home, 'stale.txt')), false, 'the wipe still wipes everything else');
    assert.equal(existsSync(join(machine.dirs.home, 'skills')), false, 'only the seed\'s own directory');
  } finally {
    await machine.close();
  }
  for (const path of ['../escape', 'skills/../../escape', '/etc/passwd', '.hidden', 'skills/.system/x', './x', 'a//b', 'a/', '', 'a\\b', 'a\u0000b']) {
    assert.throws(() => localMachine({ dir: scratch(), proxy: { hooks, tools: [] }, seed: { dir: 'codex-home', files: { [path]: 'x' } } }), /agentrun-harness-codex: the seed path .* is not a plain relative path inside codex-home/, JSON.stringify(path));
  }
  for (const where of ['work', '..', 'codex-home/skills']) {
    assert.throws(() => localMachine({ dir: scratch(), proxy: { hooks, tools: [] }, seed: { dir: where, files: { 'a.md': 'x' } } }), /agentrun-harness-codex: a seed goes in one of the machine's private directories/, where);
  }
});

// No turn starts after a stop: a session's turn/start is dropped once its drive is stopped (whether the prompt reached
// Codex is its rollout's to say, at the settle). Every other line goes to the app-server unchanged, in order, at once.
test("a session's lines reach the app-server unchanged, in order and at once; once the drive is stopped a turn/start is not sent, and its other lines still go", async () => {
  const machine = await import('../dist/host/machine.js');
  assert.equal(typeof machine.withoutTurnsAfterStop, 'function', 'the machine drops a turn/start after a stop');
  const got = [];
  const proc = { send: (line) => { got.push(JSON.stringify(line)); return true; }, alive: () => true };
  const stop = new AbortController();
  const guarded = machine.withoutTurnsAfterStop(proc, stop.signal);
  const lines = [
    { method: 'initialized', params: {} },
    { id: 1, method: 'turn/start', params: { threadId: 't', clientUserMessageId: 's1', input: [{ type: 'text', text: 'go ✓\n{"method":"turn/start"}', text_elements: [] }] } },
    { id: 2, method: 'thread/read', params: { threadId: 't' } },
  ];
  assert.deepEqual(lines.map((line) => guarded.send(line)), [true, true, true]);
  assert.deepEqual(got, lines.map((line) => JSON.stringify(line)), 'all of them, unchanged and in order, at once');
  stop.abort(new Error('stopped'));
  const late = { id: 4, method: 'turn/start', params: { threadId: 't', clientUserMessageId: 's2', input: [] } };
  const interrupt = { id: 5, method: 'turn/interrupt', params: { threadId: 't' } };
  guarded.send(late);
  guarded.send(interrupt);
  assert.deepEqual(got.slice(lines.length), [JSON.stringify(interrupt)], 'a stopped drive starts no turn; its other lines still go');
});

/** What `promise` came to within `ms`, or 'pending': the bound only limits how long a red run takes. */
/** The lease files in `dir` and what each holds. */
const leaseFiles = (dir) => Object.fromEntries(readdirSync(dir).filter((name) => name.startsWith('.lease')).sort().map((name) => [name, readFileSync(join(dir, name), 'utf8')]));
/** The pid of a process that is gone. */
const gonePid = async () => { const child = spawn('true'); await new Promise((resolve) => child.once('exit', resolve)); return child.pid; };

const within = (promise, ms) => Promise.race([promise.then(() => 'resolved', (err) => `rejected: ${err?.message ?? err}`), new Promise((resolve) => setTimeout(() => resolve('pending'), ms))]);

test("a second machine on a session directory another one holds waits for that one's close: it never makes the live session's codex-home over", async () => {
  const dir = scratch();
  const acquire = localMachine({ dir, proxy: { hooks, tools: [] }, leaseWaitMs: 60_000 });
  const first = await acquire({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  // A file of the live session's own in its codex-home: a second machine's wipe would take it.
  const mark = join(first.dirs['codex-home'], 'live-mark');
  writeFileSync(mark, 'live');
  // The same session opened again while the first is still open (serve's restart after a kernel fault, its close past
  // its bound): the same directory.
  const second = acquire({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  assert.equal(await within(second, 1_000), 'pending', 'the second machine was given the directory while the first held it');
  assert.ok(existsSync(mark), "the live session's codex-home was made over");
  await first.close();
  const next = await second;
  try {
    await next.files.wipe();
    assert.equal(existsSync(mark), false, 'the directory is the second machine\'s once the first closed');
  } finally {
    await next.close();
  }
  assert.deepEqual(leaseFiles(dir), { '.lease-1': '', '.lease-2': '' }, 'each machine had its own lease, released at its close');
});

test("a machine whose directory stays held past its wait refuses, naming it; one stopped while it waits stops; the holder is untouched", async () => {
  const dir = scratch();
  const acquire = (options) => localMachine({ dir, proxy: { hooks, tools: [] }, ...options });
  const first = await acquire({})({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  writeFileSync(join(first.dirs['codex-home'], 'live-mark'), 'live');
  try {
    await assert.rejects(acquire({ leaseWaitMs: 200 })({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) }), /the session directory .* is held by another session's machine, still open after 200 ms/);
    const stop = new AbortController();
    const stopped = acquire({ leaseWaitMs: 60_000 })({ ctx: { runId: 'r1', signal: stop.signal }, model: gatewayHandler(route) });
    stop.abort(new Error('the open was stopped'));
    await assert.rejects(stopped, /the open was stopped/);
    assert.ok(existsSync(join(first.dirs['codex-home'], 'live-mark')), "the holder's codex-home was touched");
  } finally {
    await first.close();
  }
  // Once it closed, the directory is free at once.
  const again = await acquire({ leaseWaitMs: 0 })({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  await again.close();
});

test("a session directory another process holds is waited for; one a process that is gone held is taken over", async () => {
  const dir = scratch();
  const acquire = (waitMs) => localMachine({ dir, proxy: { hooks, tools: [] }, leaseWaitMs: waitMs })({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  // Another process's lease: one that is running.
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    writeFileSync(join(dir, '.lease-1'), String(other.pid));
    await assert.rejects(acquire(300), /is held by another session's machine/);
  } finally {
    other.kill('SIGKILL');
    await new Promise((resolve) => other.once('exit', resolve));
  }
  // Its process gone (the host was killed, say): the lease is stale, and taken over.
  const machine = await acquire(0);
  try {
    assert.deepEqual(leaseFiles(dir), { '.lease-1': String(other.pid), '.lease-2': String(process.pid) });
  } finally {
    await machine.close();
  }
});

test("a link to a session directory a machine holds is the same directory: a machine acquired through it waits for that one's close", async () => {
  const dir = scratch();
  const alias = `${dir}-alias`;
  symlinkSync(dir, alias);
  const first = await localMachine({ dir, proxy: { hooks, tools: [] } })({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  const mark = join(first.dirs['codex-home'], 'live-mark');
  writeFileSync(mark, 'live');
  const second = localMachine({ dir: alias, proxy: { hooks, tools: [] }, leaseWaitMs: 60_000 })({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  try {
    assert.equal(await within(second, 1_000), 'pending', 'the machine through the link was given the directory while the first held it');
    assert.ok(existsSync(mark), "the live session's codex-home was made over");
    assert.deepEqual(leaseFiles(dir), { '.lease-1': String(process.pid) }, "the first machine's lease was taken as stale");
  } finally {
    await first.close();
  }
  await (await second).close();
});

test("processes that find the same stale lease at once never hold the directory together", async () => {
  const dir = scratch();
  const go = join(dir, 'go');
  const log = join(ROOT, `race-${n++}.log`);
  // A lease a killed host left: every contender finds it stale at once.
  writeFileSync(join(dir, '.lease-1'), String(await gonePid()));
  const contender = `
    import { appendFileSync, existsSync } from 'node:fs';
    const { localMachine } = await import(${JSON.stringify(new URL('../dist/host/machine.js', import.meta.url).href)});
    const { CODEX_ROUTES, gatewayHandler } = await import(${JSON.stringify(new URL('../dist/host/process.js', import.meta.url).href)});
    const route = { routes: CODEX_ROUTES, models: { model: 'luna-test' }, credential: () => 'k', target: 'https://provider.invalid' };
    const acquire = localMachine({ dir: ${JSON.stringify(dir)}, proxy: { hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, tools: [] }, leaseWaitMs: 120_000 });
    while (!existsSync(${JSON.stringify(go)})) await new Promise((resolve) => setTimeout(resolve, 1));
    const machine = await acquire({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
    appendFileSync(${JSON.stringify(log)}, 'in ' + process.pid + '\\n');
    await new Promise((resolve) => setTimeout(resolve, 150));
    appendFileSync(${JSON.stringify(log)}, 'out ' + process.pid + '\\n');
    await machine.close();
  `;
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', contender], { stdio: ['ignore', 'ignore', 'inherit'] }));
  const exits = children.map((child) => new Promise((resolve) => child.once('exit', resolve)));
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    writeFileSync(go, '');
    assert.deepEqual(await Promise.all(exits), [0, 0, 0, 0, 0, 0]);
  } finally {
    for (const child of children) child.kill('SIGKILL');
  }
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 12);
  // One machine at a time: each one's out comes right after its in.
  for (let i = 0; i < lines.length; i += 2) assert.equal(lines[i + 1], lines[i].replace('in', 'out'), `two machines held the directory at once:\n${lines.join('\n')}`);
});

test("a lease file the harness cannot have made is refused at once, the process not held: a FIFO, a link, a number past the safe range", async () => {
  // Each acquire runs in a child: one that blocks or loops without yielding holds its whole process, and the bound ends it.
  const attempt = async (dir) => {
    const script = `
      const { localMachine } = await import(${JSON.stringify(new URL('../dist/host/machine.js', import.meta.url).href)});
      const { CODEX_ROUTES, gatewayHandler } = await import(${JSON.stringify(new URL('../dist/host/process.js', import.meta.url).href)});
      const route = { routes: CODEX_ROUTES, models: { model: 'luna-test' }, credential: () => 'k', target: 'https://provider.invalid' };
      const acquire = localMachine({ dir: ${JSON.stringify(dir)}, proxy: { hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, tools: [] }, leaseWaitMs: 0 });
      try {
        const machine = await acquire({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
        await machine.close();
        process.stdout.write('acquired');
      } catch (err) {
        process.stdout.write('refused: ' + err.message);
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    // 'close', not 'exit': it comes once the child's output has all been read.
    const exited = new Promise((resolve) => child.once('close', resolve));
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    const code = await exited;
    clearTimeout(timer);
    return code === 0 ? out : `held, killed after 15 s (${code ?? 'signal'})`;
  };
  const fifo = scratch();
  execFileSync('mkfifo', [join(fifo, '.lease-1')]);
  const link = scratch();
  execFileSync('mkfifo', [join(link, 'pipe')]);
  symlinkSync(join(link, 'pipe'), join(link, '.lease-1'));
  const huge = scratch();
  writeFileSync(join(huge, '.lease-9007199254740992'), '');
  const results = await Promise.all([fifo, link, huge].map(attempt));
  assert.match(results[0], /^refused: .*\.lease-1 in the session directory .* is not a lease file this harness made \(it is not a regular file\)/);
  assert.match(results[1], /^refused: .*\.lease-1 in the session directory .* is not a lease file this harness made \(it is a link\)/);
  assert.match(results[2], /^refused: .*\.lease-9007199254740992 in the session directory .* is not a lease file this harness made \(its number is past the last one a lease takes\)/);
  // Nothing was taken: no lease file of this harness's was made beside them.
  assert.deepEqual([fifo, link, huge].map((dir) => readdirSync(dir).filter((name) => name.startsWith('.lease')).sort()), [['.lease-1'], ['.lease-1'], ['.lease-9007199254740992']]);
});

test("a machine whose acquire fails after it took the lease lets the directory go: the next one is given it at once", async () => {
  const dir = scratch();
  const acquire = localMachine({ dir, proxy: { hooks, tools: [] }, leaseWaitMs: 0 });
  // A route with no models: building the proxy's policy throws, after the lease was taken.
  await assert.rejects(acquire({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: { options: { target: 'https://provider.invalid', credential: async () => 'k' } } }));
  assert.deepEqual(leaseFiles(dir), { '.lease-1': '' }, 'the failed acquire kept its lease');
  const next = await acquire({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
  await next.close();
  assert.deepEqual(leaseFiles(dir), { '.lease-1': '', '.lease-2': '' });
});

test("a stale lease another process takes over first, between this one's read and its link, is that process's: this one waits for it", async () => {
  const dir = scratch();
  const stale = String(await gonePid());
  writeFileSync(join(dir, '.lease-1'), stale);
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  // fs's linkSync, the machine module's own binding too (syncBuiltinESMExports): the first link meets the next lease
  // file, made by the other process a moment before.
  const original = fs.linkSync;
  let links = 0;
  fs.linkSync = (from, to) => {
    if (links++ === 0) writeFileSync(to, String(other.pid));
    return original(from, to);
  };
  syncBuiltinESMExports();
  try {
    const acquire = (waitMs) => localMachine({ dir, proxy: { hooks, tools: [] }, leaseWaitMs: waitMs })({ ctx: { runId: 'r1', signal: new AbortController().signal }, model: gatewayHandler(route) });
    // A machine wrongly given the directory is closed, so the failure is this assertion, not an open handle.
    await assert.rejects(acquire(300).then(async (wrong) => { await wrong.close(); return wrong; }), /is held by another session's machine/, 'the machine took a lease another live process had made');
    assert.equal(links, 1);
    assert.deepEqual(leaseFiles(dir), { '.lease-1': stale, '.lease-2': String(other.pid) }, "the other process's lease file was made over");
    other.kill('SIGKILL');
    await new Promise((resolve) => other.once('exit', resolve));
    const machine = await acquire(0);
    try {
      assert.equal(leaseFiles(dir)['.lease-3'], String(process.pid));
    } finally {
      await machine.close();
    }
  } finally {
    fs.linkSync = original;
    syncBuiltinESMExports();
    other.kill('SIGKILL');
  }
});
