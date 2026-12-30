// ./host's parent watch (parent-death.ts): a child started as a session machine starts it, detached in its own process
// group, dies with the process that started it. The host here is a node process (fixtures/parent-host.mjs) that is
// SIGKILLed, so it runs no close; its child ignores the end of its stdin, as the pinned Claude Agent CLI does. The
// process tree is read from /proc, so the behaviour tests run on Linux.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PARENT_CHECK, PARENT_CHECK_SHELL, PARENT_WATCH_SHIM, parentWatched, parentWatchFor, parentWatchHere, SETPRIV, SHIM_KEPT_PREFIX, SHIM_NODE_ENV, shellIsInert, shimChildEnv, watchedEnv, watchedProcessOf } from '@parcha/agentrun-kernel/host';

const HOST = fileURLToPath(new URL('./fixtures/parent-host.mjs', import.meta.url));
const SPAWN_HELD = fileURLToPath(new URL('./fixtures/spawn-held.mjs', import.meta.url));
const linux = process.platform === 'linux' && existsSync('/proc/self/stat');
const pdeathsig = linux && parentWatchHere() === 'pdeathsig';
/** The watch a machine whose check shell is `shell` must pick, read apart from parentWatchFor and shellIsInert, by the
 *  outcome that matters: the kernel's signal where setpriv has --pdeathsig and `shell` does not run a PS4 command
 *  substitution under SHELLOPTS=xtrace (dash does not; a bash as sh does), the shim on every other machine. */
function expectedWatch(shell) {
  if (!(linux && existsSync(SETPRIV) && existsSync(shell))) return 'shim';
  if (!execFileSync(SETPRIV, ['--help'], { encoding: 'utf8' }).includes('--pdeathsig')) return 'shim';
  const dir = mkdtempSync(join(tmpdir(), 'parent-check-ps4-'));
  try {
    const pwned = join(dir, 'pwned');
    spawnSync(shell, ['-c', ':'], { env: { PATH: '/usr/bin:/bin', SHELLOPTS: 'xtrace', PS4: `$(touch ${pwned})+ ` }, stdio: 'ignore', timeout: 5_000 });
    return existsSync(pwned) ? 'shim' : 'pdeathsig';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** A child that outlives the end of its stdin, as the pinned CLI does. */
const STUBBORN = ['-e', 'process.stdin.resume(); process.stdin.on("end", () => {}); setInterval(() => {}, 1000);'];

/** Whether `pid` runs: a zombie (exited, not yet reaped) does not. */
function alive(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

/** Whether `pid` runs the child's own command (STUBBORN), read from /proc. */
function runsChild(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(1, 3).join('\0') === STUBBORN.join('\0');
  } catch {
    return false;
  }
}

/** Every process under `root`, read from /proc. */
function descendants(root) {
  const children = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(name));
    } catch {}
  }
  const out = [];
  const walk = (pid) => { for (const c of children.get(pid) ?? []) { out.push(c); walk(c); } };
  walk(root);
  return out;
}

/** Start the host with `how`; resolves with the host, its first report, and a reader for the next ones. `childEnv`: variables
 *  the host adds to its child's environment alone. */
async function host(t, how, { workers = 0, endWorker = false, childEnv } = {}) {
  const env = childEnv ? { ...process.env, PARENT_HOST_CHILD_ENV: JSON.stringify(childEnv) } : process.env;
  const proc = spawn(process.execPath, [HOST, how, String(workers), endWorker ? 'yes' : 'no', JSON.stringify(STUBBORN)], { stdio: ['ignore', 'pipe', 'inherit'], env });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const first = await next();
  // Whatever happens, nothing this test started outlives it: every process under the host, by its exact pid.
  let tree = [];
  t.after(() => { for (const pid of [proc.pid, ...tree]) if (alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch {} });
  const settle = async () => {
    // The shim's own child appears a moment after the shim.
    for (let i = 0; i < 100 && descendants(proc.pid).length < (how === 'shim' ? 2 : 1); i++) await new Promise((r) => setTimeout(r, 20));
    tree = descendants(proc.pid);
    // setpriv sets the parent-death signal and then execs the command. A host that dies before that leaves a child with
    // no signal set, here as anywhere. The child is watched once it runs the command, so the host dies after that.
    if (how === 'pdeathsig') {
      for (const end = Date.now() + 10_000; !tree.every(runsChild) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
      assert.ok(tree.every(runsChild), `setpriv ran the child's command within 10 s: ${tree}`);
    }
    return tree;
  };
  return { proc, first, next, settle };
}

/** Wait until none of `pids` runs, or `ms` passes; the ones still running. */
async function gone(pids, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (!pids.some(alive)) return [];
  return pids.filter(alive);
}

test('the watch goes in front of the child: setpriv sets the parent-death signal and a shell re-checks the parent, or the shim watches this process', () => {
  const child = { command: '/pinned/cli', args: ['--x', 'y'] };
  assert.deepEqual(parentWatched(child, 'pdeathsig'), { command: SETPRIV, args: ['--pdeathsig', 'KILL', '--', PARENT_CHECK_SHELL, '-c', PARENT_CHECK, 'sh', String(process.pid), '/pinned/cli', '--x', 'y'] });
  assert.deepEqual(parentWatched(child, 'shim'), { command: process.execPath, args: [PARENT_WATCH_SHIM, String(process.pid), '--', '/pinned/cli', '--x', 'y'] });
  // A grace asked for reaches the shim before `--`; setpriv execs the child in place, so it has no use for one.
  assert.deepEqual(parentWatched(child, 'shim', { termGraceMs: 2_000 }), { command: process.execPath, args: [PARENT_WATCH_SHIM, String(process.pid), '--term-grace', '2000', '--', '/pinned/cli', '--x', 'y'] });
  assert.deepEqual(parentWatched(child, 'pdeathsig', { termGraceMs: 2_000 }), parentWatched(child, 'pdeathsig'));
  assert.ok(existsSync(PARENT_WATCH_SHIM), 'the shim ships beside it');
  // What this machine must pick, read apart from parentWatchHere (expectedWatch): an older setpriv lacks --pdeathsig, and
  // a check shell that runs PS4 under SHELLOPTS (a bash as /bin/sh) takes the shim, which is correct there, not a failure.
  assert.equal(parentWatchHere(), expectedWatch(PARENT_CHECK_SHELL), 'a setpriv with --pdeathsig and an inert shell use the kernel; any other machine, the shim');
});

for (const how of ['pdeathsig', 'shim']) {
  test(`a SIGKILLed host leaves no child behind (${how}), though the child outlives the end of its stdin`, { skip: !linux ? 'needs /proc' : how === 'pdeathsig' && !pdeathsig && 'no setpriv with --pdeathsig here', timeout: 30_000 }, async (t) => {
    const h = await host(t, how);
    const tree = await h.settle();
    assert.ok(tree.length >= 1 && tree.every(alive), `the child runs: ${tree}`);
    h.proc.kill('SIGKILL');
    assert.deepEqual(await gone(tree, 2_000), [], `still running 2 s after the host died: ${tree.filter(alive)}`);
  });
}

// setpriv sets the parent-death signal only once it has started, and a host SIGKILLed before then sends none: so the
// shell setpriv execs re-checks its parent before it runs the child (PARENT_CHECK). setpriv is held here in its start-up,
// before it sets the signal, while its host is killed: glibc's setlocale, the first thing setpriv does, opens the locale
// files LOCPATH names, here FIFOs, and an open of a FIFO waits until a writer opens it. No writer opens one until the host
// is dead, so setpriv sets no signal before then.
const LOCALE_FILES = ['LC_CTYPE', 'LC_NUMERIC', 'LC_TIME', 'LC_COLLATE', 'LC_MONETARY', 'LC_MESSAGES', 'LC_PAPER', 'LC_NAME', 'LC_ADDRESS', 'LC_TELEPHONE', 'LC_MEASUREMENT', 'LC_IDENTIFICATION'];
test('a host SIGKILLed while setpriv starts, before it sets the parent-death signal, leaves no child running its command', { skip: !pdeathsig && 'no setpriv with --pdeathsig here', timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'agentrun-setpriv-held-'));
  const held = join(dir, 'held');
  mkdirSync(held);
  for (const name of LOCALE_FILES) execFileSync('mkfifo', [join(held, name)]);
  let writer;
  let child;
  t.after(() => {
    if (writer !== undefined) closeSync(writer);
    if (child && alive(child)) try { process.kill(child, 'SIGKILL'); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const h = await host(t, 'pdeathsig', { childEnv: { LOCPATH: dir, LC_ALL: 'held' } });
  child = h.first.child;
  assert.equal(readFileSync(`/proc/${child}/cmdline`, 'utf8').split('\0')[0], SETPRIV, 'the child is setpriv, in its start-up');
  const died = new Promise((resolve) => h.proc.once('exit', resolve));
  h.proc.kill('SIGKILL');
  await died;
  // A FIFO's write end opens without waiting (O_NONBLOCK) only while its read end is being opened, and that open lets
  // setpriv's go on: it is found held in its setlocale, and let go, its host already dead.
  const opened = () => {
    for (const name of LOCALE_FILES) try { return openSync(join(held, name), constants.O_WRONLY | constants.O_NONBLOCK); } catch {}
    return undefined;
  };
  for (const end = Date.now() + 10_000; (writer = opened()) === undefined && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
  assert.ok(writer !== undefined, 'setpriv was held opening a locale file, within 10 s');
  // The locale files go, so nothing opens another; the end of the one let go is read.
  rmSync(held, { recursive: true, force: true });
  closeSync(writer);
  writer = undefined;
  assert.deepEqual(await gone([child], 5_000), [], `the child ran its command with its host dead and no signal set: ${child}`);
});

test('under the parent-death signal, a child whose host lives runs its command in place: the same pid, the host its parent, its arguments, environment, stdin and exit status as given', { skip: !pdeathsig && 'no setpriv with --pdeathsig here', timeout: 30_000 }, async () => {
  const report = 'process.stdout.write(JSON.stringify({ pid: process.pid, ppid: process.ppid, argv: process.argv.slice(1), env: process.env, input: require("node:fs").readFileSync(0, "utf8") })); process.exit(7);';
  const watched = parentWatched({ command: process.execPath, args: ['-e', report, 'a b', '--x', '$1'] }, 'pdeathsig');
  // The environment it is spawned with, and nothing the watch's shell sets (it exports PWD).
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', AGENTRUN_GIVEN: 'kept' };
  const child = spawn(watched.command, watched.args, { stdio: ['pipe', 'pipe', 'inherit'], env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.end('through');
  assert.deepEqual(await new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal }))), { code: 7, signal: null });
  assert.deepEqual(JSON.parse(out), { pid: child.pid, ppid: process.pid, argv: ['a b', '--x', '$1'], env, input: 'through' });
});

// A confinement goes in front of the watched command (the machines' confined()) and must exec in place, as setpriv does.
// One that forks and stays is the watch's parent in place of the host: both watches then exit 1 having run nothing.
for (const how of ['pdeathsig', 'shim']) {
  test(`under a confinement that execs in place the child runs; under one that forks, the watch (${how}) exits 1 having run nothing`, { skip: !linux ? 'needs /proc' : how === 'pdeathsig' && !pdeathsig && 'no setpriv with --pdeathsig here', timeout: 30_000 }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'parent-check-confine-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ran = join(dir, 'ran');
    const watched = parentWatched({ command: process.execPath, args: ['-e', 'require("node:fs").writeFileSync(process.argv.at(-1), "")', ran] }, how);
    const under = (script) => spawnSync('/bin/sh', ['-c', script, 'sh', watched.command, ...watched.args], { stdio: 'ignore', timeout: 10_000 });
    assert.equal(under('exec "$@"').status, 0, 'in place: the child ran and exited 0');
    assert.ok(existsSync(ran), 'in place: the child ran its command');
    rmSync(ran);
    assert.equal(under('"$@"; exit $?').status, 1, 'forked: the watch exits 1');
    assert.equal(existsSync(ran), false, 'forked: the child ran nothing');
  });
}

// The shim is a node: Node's start-up variables given for the child are put under a prefix of the shim's own while it
// starts, and taken out again. A name the child is given under that prefix (a recipe's key, say) gets one prefix more, so
// it comes back as itself: never as NODE_OPTIONS, and never lost. A name such as __proto__ stays a name.
test('under the shim, the child gets every name and value as given, NODE_OPTIONS, NODE_PATH, names under the kept prefix and __proto__ included; under setpriv the environment is as given', { skip: !linux && 'needs /proc', timeout: 30_000 }, () => {
  assert.deepEqual(SHIM_NODE_ENV, ['NODE_OPTIONS', 'NODE_PATH']);
  const given = JSON.parse(JSON.stringify({ PATH: '/usr/bin:/bin', NODE_OPTIONS: '--require=/nonexistent/agentrun-node-options.js', NODE_PATH: '/nonexistent/np', KEEP: 'kept', [`${SHIM_KEPT_PREFIX}NODE_OPTIONS`]: '--require=/nonexistent/its-own.js', [`${SHIM_KEPT_PREFIX}API_KEY`]: 'k-1' }).replace('"KEEP"', '"__proto__":"p","KEEP"'));
  assert.equal(Object.hasOwn(given, '__proto__'), true);
  assert.deepEqual({ ...watchedEnv(given, 'pdeathsig') }, given, 'setpriv: nothing between the spawn and the child reads it');
  const forShim = watchedEnv(given, 'shim');
  assert.deepEqual({ ...forShim }, JSON.parse(JSON.stringify({ PATH: '/usr/bin:/bin', [`${SHIM_KEPT_PREFIX}NODE_OPTIONS`]: given.NODE_OPTIONS, [`${SHIM_KEPT_PREFIX}NODE_PATH`]: given.NODE_PATH, KEEP: 'kept', [`${SHIM_KEPT_PREFIX}${SHIM_KEPT_PREFIX}NODE_OPTIONS`]: '--require=/nonexistent/its-own.js', [`${SHIM_KEPT_PREFIX}${SHIM_KEPT_PREFIX}API_KEY`]: 'k-1' }).replace('"KEEP"', '"__proto__":"p","KEEP"')));
  assert.deepEqual({ ...shimChildEnv(forShim) }, given);
  const watched = parentWatched({ command: '/usr/bin/env', args: [] }, 'shim');
  const out = spawnSync(watched.command, watched.args, { env: watchedEnv(given, 'shim'), encoding: 'utf8', timeout: 10_000 });
  assert.equal(out.status, 0, `the shim did not start its child: ${out.stderr}`);
  assert.deepEqual(Object.fromEntries(out.stdout.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])), given);
});

// The shell between setpriv and the child is dash's /bin/sh, given the child's environment: a hostile one runs nothing
// before the exec (dash reads no ENV when not interactive, and imports no functions). dash passes on every variable whose
// name is a shell identifier as given, but not one whose name is not (it never imports it), and it sets IFS, OPTIND and
// PPID itself when they are given: the watch's documented limits, none of them in a machine's allowlist.
test('under the parent-death signal, a hostile environment runs nothing before the child, which runs once with its arguments as given; identifier-named variables reach it as given, others are the documented limits', { skip: !pdeathsig && 'no setpriv with --pdeathsig here', timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'agentrun-hostile-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ran = join(dir, 'ran');
  const sourced = join(dir, 'sourced');
  const startup = join(dir, 'startup.sh');
  const pwned = join(dir, 'pwned');
  writeFileSync(startup, `echo sourced >> ${JSON.stringify(sourced)}\n`);
  const report = `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x"); process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), env: process.env }));`;
  const watched = parentWatched({ command: process.execPath, args: ['-e', report, 'a b', '$IFS', '--x'] }, 'pdeathsig');
  const kept = { PATH: process.env.PATH ?? '/usr/bin:/bin', ENV: startup, BASH_ENV: startup, PS1: `$(touch ${pwned}) `, PS4: `$(touch ${pwned})+ `, MAIL: '/m', SHELLOPTS: 'xtrace', given_lower: 'kept' };
  const dropped = { 'A-B': 'dash', 'a.b': 'dot', '1X': 'digit', 'BASH_FUNC_exec%%': '() { echo pwned; }' };
  const child = spawn(watched.command, watched.args, { stdio: ['ignore', 'pipe', 'inherit'], env: { ...kept, ...dropped, IFS: ':', OPTIND: '9', PPID: '4242' } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  assert.deepEqual(await new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal }))), { code: 0, signal: null });
  const seen = JSON.parse(out);
  assert.equal(readFileSync(ran, 'utf8'), 'x', 'the child ran once');
  assert.equal(existsSync(sourced), false, 'no startup file ran');
  assert.equal(existsSync(pwned), false, 'no prompt was expanded');
  assert.deepEqual(seen.argv, ['a b', '$IFS', '--x'], 'its arguments as given');
  assert.deepEqual(seen.env, { ...kept, IFS: ' \t\n', OPTIND: '1', PPID: String(process.pid) }, 'identifier-named variables as given; non-identifier names dropped; IFS, OPTIND and PPID set by the shell; nothing added');
});

test('the parent-death signal is picked only where the check shell proves inert: dash does, a bash as sh does not', { skip: process.platform !== 'linux' && 'Linux only' }, (t) => {
  if (parentWatchHere() === 'pdeathsig') assert.equal(shellIsInert(PARENT_CHECK_SHELL), true, 'the shell the watch runs proved inert');
  if (existsSync('/usr/bin/dash')) assert.equal(shellIsInert('/usr/bin/dash'), true, 'dash ignores SHELLOPTS, ENV and BASH_ENV');
  if (!existsSync('/usr/bin/bash')) return t.skip('no bash here');
  const dir = mkdtempSync(join(tmpdir(), 'parent-check-bash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sh = join(dir, 'sh');
  symlinkSync('/usr/bin/bash', sh);
  // The hazard the probe guards: a bash as sh imports SHELLOPTS and expands PS4 before the check runs.
  const pwned = join(dir, 'pwned');
  spawnSync(sh, ['-c', ':'], { env: { PATH: '/usr/bin:/bin', SHELLOPTS: 'xtrace', PS4: `$(touch ${pwned})+ ` }, stdio: 'ignore' });
  assert.equal(existsSync(pwned), true, 'a bash as sh ran the PS4 substitution');
  assert.equal(shellIsInert(sh), false, 'so the probe refuses it');
  assert.equal(parentWatchFor(sh), 'shim', 'and a machine whose check shell it is takes the shim');
  assert.equal(expectedWatch(sh), 'shim', "the machine-level row expects the shim there too, so a bash as /bin/sh passes it");
  if (pdeathsig) assert.equal(parentWatchFor(PARENT_CHECK_SHELL), 'pdeathsig', 'the inert shell keeps the parent-death signal');
});

test('the parent-death signal follows the thread that spawned the child, the event loop\'s: a worker thread ending does not end it, the host dying does', { skip: !pdeathsig && 'no setpriv with --pdeathsig here', timeout: 30_000 }, async (t) => {
  const h = await host(t, 'pdeathsig', { workers: 2, endWorker: true });
  assert.deepEqual(await h.next(), { worker: 'exited' });
  const tree = await h.settle();
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(tree.length === 1 && tree.every(alive), 'the child outlives the worker thread');
  h.proc.kill('SIGKILL');
  assert.deepEqual(await gone(tree, 2_000), []);
});

test('the shim runs its child with the same stdio, passes TERM on, and exits as the child exits', { skip: !linux && 'needs /proc', timeout: 30_000 }, async () => {
  const run = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [PARENT_WATCH_SHIM, String(process.pid), '--', process.execPath, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    resolve({ p, out: () => out, done: new Promise((r) => p.on('close', (code, signal) => r({ code, signal }))) });
  });
  const echo = await run(['-e', 'process.stdin.pipe(process.stdout)']);
  echo.p.stdin.end('through');
  assert.deepEqual(await echo.done, { code: 0, signal: null });
  assert.equal(echo.out(), 'through');
  assert.deepEqual(await (await run(['-e', 'process.exit(7)'])).done, { code: 7, signal: null });
  const term = await run(['-e', 'setInterval(() => {}, 1000)']);
  await new Promise((r) => setTimeout(r, 300));
  term.p.kill('SIGTERM');
  assert.deepEqual(await term.done, { code: null, signal: 'SIGTERM' });
  // Started with a parent that is not its own: it runs nothing.
  const orphan = spawn(process.execPath, [PARENT_WATCH_SHIM, '1', '--', process.execPath, ...STUBBORN], { stdio: 'ignore' });
  assert.deepEqual(await new Promise((r) => orphan.on('close', (code, signal) => r({ code, signal }))), { code: 1, signal: null });
});

// A host that ends a child under the shim sends the shim TERM, then SIGKILL after a wait of its own (the sign-in's 5 s).
// That SIGKILL reaches the shim alone: a child still running then would outlive it with no watch while its host lives.
// So such a host asks for a grace (`termGraceMs`, here 2 s), and the shim kills a child that outlasts a TERM it passed
// on, that long later.
test('the shim kills a child that outlasts a TERM it passed on, a grace later, while its host still runs, and ends as it did', { skip: !linux && 'needs /proc', timeout: 30_000 }, async (t) => {
  const watched = parentWatched({ command: process.execPath, args: ['-e', 'process.on("SIGTERM", () => {}); process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);'] }, 'shim', { termGraceMs: 2_000 });
  const shim = spawn(watched.command, watched.args, { stdio: ['ignore', 'pipe', 'inherit'] });
  let child;
  t.after(() => { for (const pid of [shim.pid, child]) if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch {} });
  // Its pid is written once its TERM handler is on.
  child = Number(await new Promise((resolve) => shim.stdout.once('data', (d) => resolve(String(d)))));
  assert.ok(alive(child), 'the child runs');
  const closed = new Promise((resolve) => shim.on('close', (code, signal) => resolve({ code, signal })));
  const asked = Date.now();
  shim.kill('SIGTERM');
  let timer;
  const ended = await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(() => resolve('still running'), 4_000); })]);
  clearTimeout(timer);
  assert.notEqual(ended, 'still running', `the shim and its child (pid ${child}) still ran 4 s after the shim passed a TERM on`);
  assert.ok(Date.now() - asked >= 1_500, `the child had its grace to go: killed ${Date.now() - asked} ms after the TERM`);
  assert.deepEqual(ended, { code: null, signal: 'SIGKILL' }, 'the shim ends as its child did');
  assert.equal(alive(child), false, 'the child is gone');
});

// A host may end its child the moment the shim has started it (a sign-in stopped as it opens): the shim takes TERM,
// INT and HUP as its own before its child exists, so a TERM there is passed on (and the grace kept), never the end of
// the shim alone with its child left running and no watch. The shim here is held right after its spawn returns
// (fixtures/spawn-held.mjs) while the TERM reaches it.
test('the shim passes on a TERM that reaches it the moment its child has started: it never ends alone, leaving the child running', { skip: !linux && 'needs /proc', timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'agentrun-shim-held-'));
  const gate = join(dir, 'go');
  const pidFile = join(dir, 'pid');
  const watched = parentWatched({ command: process.execPath, args: ['-e', `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`] }, 'shim', { termGraceMs: 500 });
  const shim = spawn(watched.command, ['--import', SPAWN_HELD, ...watched.args], { stdio: 'ignore', env: { ...process.env, SPAWN_HELD_UNTIL: gate } });
  let child;
  t.after(() => {
    for (const pid of [shim.pid, child]) if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const closed = new Promise((resolve) => shim.on('close', (code, signal) => resolve({ code, signal })));
  // Its pid is written once its TERM handler is on; the shim is still held in its spawn.
  for (const end = Date.now() + 20_000; !(existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '' && existsSync(`${gate}.held`)) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(`${gate}.held`), 'the shim is held in its spawn (the preload engaged)');
  child = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(alive(child), 'the child runs');
  shim.kill('SIGTERM');
  writeFileSync(gate, '');
  assert.ok(!existsSync(`${gate}.expired`), 'the shim was still held in its spawn when the TERM was sent');
  assert.deepEqual(await closed, { code: null, signal: 'SIGKILL' }, 'the shim passed the TERM on and ends as its child did, killed a grace later');
  assert.deepEqual(await gone([child], 5_000), [], `the child (pid ${child}) still runs after the shim ended`);
});

// The grace is the caller's to ask for. A session's CLI runs under the same shim, and its host ends it with TERM to the
// whole group and a SIGKILL of its own later (the Claude Agent SDK's, 5 s after its TERM), which reaches the CLI too: a
// shim started with no grace passes a TERM on and kills nothing after it, so that CLI keeps all the time its host gives.
test('the shim started with no grace passes a TERM on and kills nothing after it: a child that ignores the TERM runs on until its host kills it', { skip: !linux && 'needs /proc', timeout: 30_000 }, async () => {
  const watched = parentWatched({ command: process.execPath, args: ['-e', 'process.on("SIGTERM", () => process.stdout.write("term\\n")); process.stdout.write(process.pid + "\\n"); setInterval(() => {}, 1000);'] }, 'shim');
  const shim = spawn(watched.command, watched.args, { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  shim.stdout.on('data', (d) => (out += d));
  const closed = new Promise((resolve) => shim.on('close', (code, signal) => resolve({ code, signal })));
  /** Waits until `out` holds `n` lines, or `ms` passes; whether it does. */
  const lines = async (n, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (out.split('\n').length > n) return true;
    return false;
  };
  let child;
  try {
    // Its pid is written once its TERM handler is on.
    assert.ok(await lines(1, 10_000), 'the child started and wrote its pid');
    child = Number(out.split('\n')[0]);
    assert.ok(alive(child), 'the child runs');
    const asked = Date.now();
    shim.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 3_500));
    assert.ok(alive(child), `the child (pid ${child}) was gone ${Date.now() - asked} ms after the shim passed a TERM on, though the shim was asked for no grace`);
    assert.ok(await lines(2, 1_000), 'the shim passed the TERM on');
    assert.equal(out.split('\n')[1], 'term');
    // Its host's own kill.
    process.kill(child, 'SIGKILL');
    let timer;
    const ended = await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(() => resolve('still running'), 4_000); })]);
    clearTimeout(timer);
    assert.deepEqual(ended, { code: null, signal: 'SIGKILL' }, 'the shim ends as its child did, once its host killed the child');
  } finally {
    for (const pid of [shim.pid, child]) if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch {}
  }
});

test('the shim takes a grace only as a positive whole number of milliseconds a timer can wait: anything else is a usage error, and it runs nothing', { timeout: 30_000 }, async () => {
  const run = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [PARENT_WATCH_SHIM, String(process.pid), ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => { p.kill('SIGKILL'); resolve({ code: 'still running after 10 s', err }); }, 10_000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, err }); });
  });
  const usage = 'usage: parent-watch.js <parent pid> [--term-grace <ms>] -- <command> [args...]\n';
  // The child would exit 5: a usage error runs none.
  const child = ['--', process.execPath, '-e', 'process.exit(5)'];
  for (const [what, args] of [
    ['a grace of 0', ['--term-grace', '0', ...child]],
    ['a grace that is no number', ['--term-grace', 'x', ...child]],
    ['a grace with a fraction', ['--term-grace', '1.5', ...child]],
    ['a grace longer than a timer waits', ['--term-grace', '2147483648', ...child]],
    ['a grace with no value before --', ['--term-grace', ...child]],
    ['a grace with no value and nothing after', ['--term-grace']],
  ]) assert.deepEqual(await run(args), { code: 2, err: usage }, what);
  assert.deepEqual(await run(['--term-grace', '1000', ...child]), { code: 5, err: '' }, 'a grace in milliseconds is taken, and the child runs');
});

// parentWatched reads a grace by the shim's rule, so a grace the shim would refuse throws at the call, on every machine
// (the parent-death signal has no use for one, but the same call elsewhere would start the shim), in place of a usage
// exit 2 at spawn that reads as the child's own exit. One the shim takes, it passes on.
test('parentWatched throws a RangeError at the call for a grace the shim would refuse, whichever watch, and the shim takes every grace it passes on', { timeout: 30_000 }, async () => {
  const cli = { command: '/pinned/cli', args: [] };
  for (const [what, termGraceMs] of [['0', 0], ['-0', -0], ['a negative grace', -1], ['a fraction', 1.5], ['NaN', NaN], ['Infinity', Infinity], ['one longer than a timer waits', 2_147_483_648], ['1e21', 1e21]]) {
    for (const how of ['shim', 'pdeathsig']) assert.throws(() => parentWatched(cli, how, { termGraceMs }), RangeError, `a grace of ${what} the shim would refuse was taken at the call (${how})`);
  }
  const run = ({ command, args }) => new Promise((resolve) => {
    const p = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, err }));
  });
  for (const termGraceMs of [1, 2_147_483_647]) {
    assert.deepEqual(await run(parentWatched({ command: process.execPath, args: ['-e', 'process.exit(5)'] }, 'shim', { termGraceMs })), { code: 5, err: '' }, `the shim refused a grace of ${termGraceMs} parentWatched passed on`);
  }
});

test('the process to pin under setpriv is the pid the watch was started as, given back at once: the same number, never a promise, and no /proc read', () => {
  for (const pid of [1, 4242, 4_194_304, 999_999_999]) assert.equal(watchedProcessOf(pid, 'pdeathsig'), pid);
});

/** The parent of `pid` and its command line, read from /proc. */
function processOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return { ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), argv: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0') };
}

test("the process to pin under the shim is the shim's child, the command it runs; none for a shim that has ended, or for a process with no child once the wait is over", { skip: !linux && 'needs /proc', timeout: 30_000 }, async (t) => {
  const run = parentWatched({ command: process.execPath, args: STUBBORN }, 'shim');
  const shim = spawn(run.command, run.args, { stdio: ['pipe', 'ignore', 'inherit'], detached: true });
  const ended = new Promise((resolve) => shim.once('exit', resolve));
  t.after(() => { try { process.kill(-shim.pid, 'SIGKILL'); } catch {} });
  const pending = watchedProcessOf(shim.pid, 'shim');
  assert.ok(pending instanceof Promise, 'looked for: the shim forks it');
  const child = await pending;
  assert.equal(typeof child, 'number');
  assert.equal(processOf(child).ppid, shim.pid, "the shim's child");
  // Found as soon as it shows, maybe before its exec; the same process runs the command once it has exec'd.
  const deadline = Date.now() + 10_000;
  while (processOf(child).argv.slice(1, 3).join('\0') !== STUBBORN.join('\0') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(processOf(child).argv.slice(1, 3), STUBBORN, 'it runs the command');
  process.kill(-shim.pid, 'SIGKILL');
  await ended;
  assert.equal(await watchedProcessOf(shim.pid, 'shim', 200), undefined, 'a shim that has ended names nothing');
  const lone = spawn(process.execPath, STUBBORN, { stdio: ['pipe', 'ignore', 'inherit'] });
  t.after(() => lone.kill('SIGKILL'));
  const started = Date.now();
  assert.equal(await watchedProcessOf(lone.pid, 'shim', 300), undefined, 'a process with no child names nothing');
  assert.ok(Date.now() - started >= 300, 'once the wait is over');
});

// A Linux host whose kernel keeps no task/<tid>/children list (it needs CONFIG_PROC_CHILDREN) finds the shim's child by
// reading every process's parent. In a process of its own whose /proc reads of a children list each fail ENOENT, as there.
const NO_CHILD_LISTS = `
import fsp from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
let refused = 0;
const readFile = fsp.readFile;
fsp.readFile = (path, ...rest) => {
  if (/^\\/proc\\/\\d+\\/task\\/\\d+\\/children$/.test(String(path))) {
    refused += 1;
    return Promise.reject(Object.assign(new Error('ENOENT: no such file or directory, open ' + path), { code: 'ENOENT' }));
  }
  return readFile(path, ...rest);
};
syncBuiltinESMExports();
const { parentWatched, watchedProcessOf } = await import('@parcha/agentrun-kernel/host');
const run = parentWatched({ command: process.execPath, args: JSON.parse(process.env.STUBBORN) }, 'shim');
const shim = spawn(run.command, run.args, { stdio: ['pipe', 'ignore', 'inherit'], detached: true });
process.on('exit', () => { try { process.kill(-shim.pid, 'SIGKILL'); } catch {} });
const child = await watchedProcessOf(shim.pid, 'shim');
const stat = child === undefined ? '' : readFileSync('/proc/' + child + '/stat', 'utf8');
const ppid = child === undefined ? undefined : Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
process.stdout.write(JSON.stringify({ shim: shim.pid, child, ppid, refused }));
process.exit(0);
`;

test("on a host with no children lists, the process to pin under the shim is still the shim's child, found by every process's parent", { skip: !linux && 'needs /proc', timeout: 30_000 }, () => {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', NO_CHILD_LISTS], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 25_000,
    env: { ...process.env, STUBBORN: JSON.stringify(STUBBORN) },
  });
  assert.equal(out.status, 0, out.stderr);
  const { shim, child, ppid, refused } = JSON.parse(out.stdout);
  assert.ok(refused > 0, 'the children list was read, and failed as on such a host');
  assert.equal(typeof child, 'number', 'found all the same');
  assert.equal(ppid, shim, "the shim's child");
});
