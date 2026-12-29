// A recipe whose `ownTools` is "refused" never lets the agent run a tool of its own: every permission request that is
// not for a tool of our server is answered reject_once at once, with no gate asked and nothing journaled, whatever the
// run's approvals (a gate that allows, or no gate at all). A call of its own with effects that it reports completed, or a
// process it starts (other than our stdio bridge), ends the run with ACP_OWN_TOOL_RAN and its process group. A recipe
// whose `work` is "fresh" starts the agent in its session's own work directory, emptied at each start, so nothing a
// host lends or an earlier start left there is read; and only in a session directory no one else can write.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { ACP_CODES, recipeProblems } from '@parcha/agentrun-harness-acp';
import { FAKE, fakeEvents, fakeRecipe, openSession, scratch, streamRecords, tool, transcript, until } from './helpers.mjs';

/** A long-lived process the fake agent starts on its own: node itself, so the file it runs is node from its first
 *  instruction (no shell that execs another), with `extra` in its arguments. */
const daemon = (...extra) => [process.execPath, '-e', 'setTimeout(() => {}, 30_000)', ...extra];
/** A tag for one test's daemon, in its arguments: the process is found by it in /proc, so nothing depends on a write
 *  from inside the group a trip ends. */
const tagOf = () => `agentrun-test-daemon-${randomBytes(6).toString('hex')}`;
/** The pids of live processes whose arguments hold `tag`. */
const tagged = (tag) => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => {
  try {
    return readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').includes(tag);
  } catch {
    return false;
  }
}).map(Number);
const killTagged = (tag) => () => {
  for (const pid of tagged(tag)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
};

const test = (name, options, fn) => (fn === undefined ? nodeTest(name, { timeout: 60_000 }, options) : nodeTest(name, { timeout: 60_000, ...options }, fn));
const notices = (events) => events.filter((e) => e.type === 'notice').map((e) => e.text);
const LINUX = process.platform === 'linux' && existsSync(`/proc/${process.pid}/task/${process.pid}/children`);
const REFUSED = { ownTools: 'refused' };
const dirOf = (sessionsDir) => join(sessionsDir, createHash('sha256').update('s1').digest('hex').slice(0, 32));
/** A turn's end, failed in its error's words when it throws. */
const ended = (session) => session.turnEnd().then((e) => e, (error) => ({ status: 'failed', error: String(error) }));

for (const [native, input] of [['execute', { command: 'id' }], ['edit', { path: 'x', content: 'y' }], ['delete', { path: 'x' }], ['fetch', { url: 'http://example.invalid' }], ['other', { q: 'x' }]]) {
  for (const gated of ['allow', 'none']) {
    test(`(ownTools refused, ${gated === 'allow' ? 'a gate that allows' : 'no gate'}) a request for the agent's own ${native} tool is refused at once: reject_once, no gate asked, nothing journaled, one notice, nothing runs, the turn goes on`, async (t) => {
      const dir = scratch();
      const nativeLog = join(dir, 'native.log');
      const script = [{ native, title: `Run ${native}`, input }, { native, title: `Run ${native} again`, input }, { sayLastResult: true }];
      const recipe = fakeRecipe(dir, { script, style: 'antigravity', askNative: [native], nativeLog }, REFUSED);
      const asked = [];
      const { session, events, store } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')], ...(gated === 'allow' ? { gate: async (call) => (asked.push(call), 'allow') } : {}) });
      await session.send('go');
      const end = await ended(session);
      assert.equal(end.status, 'completed', end.error);
      assert.deepEqual(asked, [], 'no person is asked');
      assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'permission').map((e) => e.kind), ['reject_once', 'reject_once'], 'refused at the protocol');
      assert.throws(() => readFileSync(nativeLog, 'utf8'), /ENOENT/, 'nothing of its own ran');
      assert.deepEqual(await streamRecords(store, 'acp.permission'), [], 'nothing journaled for a resume to ask');
      const said = notices(events);
      assert.equal(said.length, 1, said.join(' | '));
      assert.match(said[0], new RegExp(`asked to run its own ${native} tool .* refused at once, with no person asked`));
    });
  }
}

test('(control: no ownTools) with no gate, the same request for the agent\'s own shell is allowed and runs: the red the refusal closes', async (t) => {
  const dir = scratch();
  const nativeLog = join(dir, 'native.log');
  const recipe = fakeRecipe(dir, { script: [{ native: 'execute', title: 'Run id', input: { command: 'id' } }, { sayLastResult: true }], style: 'antigravity', nativeLog });
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  await session.send('go');
  assert.equal((await ended(session)).status, 'completed');
  assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'permission').map((e) => e.kind), ['allow_once']);
  assert.equal(readFileSync(nativeLog, 'utf8'), 'Run id\n');
});

test('(ownTools refused) a tool of ours the agent is given still runs, its request answered by the title tie', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', args: { q: 'x' } }, { sayLastResult: true }], style: 'antigravity', askMcp: true }, REFUSED);
  let ran = 0;
  const asked = [];
  const { session, events } = await openSession(t, recipe, { tools: [tool('lookup', () => ((ran += 1), 'found'))], gate: async (call) => (asked.push(call), 'allow') });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'completed', end.error);
  assert.equal(ran, 1);
  assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'permission').map((e) => e.kind), ['allow_once']);
  assert.deepEqual(notices(events), []);
});

test('(ownTools refused) a call of the agent\'s own with effects that runs unasked and reports completed ends the run: ACP_OWN_TOOL_RAN, and no agent is started again', async (t) => {
  const dir = scratch();
  const recipe = fakeRecipe(dir, { script: [{ native: 'execute', title: 'Run id', input: { command: 'id' } }, { say: 'after' }], style: 'antigravity', askNative: [] }, REFUSED);
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'failed');
  assert.match(String(end.error), new RegExp(ACP_CODES.ownToolRan), String(end.error));
  // A start is the agent's process starting at all ('start'), before any session is asked of it.
  const starts = () => fakeEvents(recipe).filter((e) => e.type === 'start' || e.type === 'new' || e.type === 'load').length;
  const before = starts();
  await session.send('again');
  const again = await ended(session);
  assert.equal(again.status, 'failed');
  assert.match(String(again.error), new RegExp(ACP_CODES.ownToolRan), 'no agent is started again');
  assert.equal(starts(), before, 'no agent process is started again, not even to be refused after it answers initialize');
});

test('(ownTools refused) a call of the agent\'s own with no effects (a read) that reports completed is not a trip', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ native: 'read', title: 'Read x', input: { path: 'x' } }, { sayLastResult: true }], style: 'antigravity', askNative: [] }, REFUSED);
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'completed', end.error);
});

test('(ownTools refused) a process the agent starts unasked is seen and ends the run: ACP_OWN_TOOL_RAN, and the process is ended with the agent\'s group', { skip: !LINUX && 'reads /proc/<pid>/task/<tid>/children (Linux)' }, async (t) => {
  const tag = tagOf();
  const recipe = fakeRecipe(scratch(), { script: [{ native: 'other', title: 'a daemon', input: {}, spawn: daemon(tag), spawnWaitMs: 3_000 }, { say: 'after' }], style: 'antigravity', askNative: [] }, REFUSED);
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  t.after(killTagged(tag));
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'failed');
  assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\("node"\\)`), String(end.error));
  await until(() => tagged(tag).length === 0, 'the process it started to end');
});

test('(control: no ownTools) the same process runs and the turn completes: the red the watch closes', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
  const tag = tagOf();
  const recipe = fakeRecipe(scratch(), { script: [{ native: 'other', title: 'a daemon', input: {}, spawn: daemon(tag), spawnWaitMs: 500 }, { say: 'after' }], style: 'antigravity', askNative: [] });
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  t.after(killTagged(tag));
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'completed', end.error);
  assert.equal(tagged(tag).length, 1, 'the process it started still runs');
});

test('(ownTools refused, MCP over stdio) our stdio bridge, the one process the agent is meant to start, is not a trip: the run stays up with it running', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', args: {} }, { hang: true }], style: 'antigravity', http: false, askMcp: true }, REFUSED);
  let ran = 0;
  const { session, stop } = await openSession(t, recipe, { tools: [tool('lookup', () => ((ran += 1), 'found'))] });
  await session.send('go');
  await until(() => ran === 1, 'our tool to run through the bridge');
  let end;
  void ended(session).then((e) => (end = e));
  // Ten times the watch's period, the bridge up the whole while (the agent hangs after the call).
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(end, undefined, `no trip while the bridge runs: ${JSON.stringify(end)}`);
  stop(new Error('done'));
});

for (const how of ['shim', 'pdeathsig']) {
  test(`(ownTools refused, launched under ${how === 'shim' ? 'the parent-watch shim, which forks the agent' : 'setpriv, which execs it in place'}) the agent's own process and our stdio bridge are not a trip: the run stays up`, { skip: (!LINUX && 'reads /proc (Linux)') || (how === 'pdeathsig' && !existsSync('/usr/bin/setpriv') && 'needs setpriv') }, async (t) => {
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', args: {} }, { hang: true }], style: 'antigravity', http: false, askMcp: true }, REFUSED);
    let ran = 0;
    const { session, stop } = await openSession(t, recipe, { tools: [tool('lookup', () => ((ran += 1), 'found'))], options: { parentWatch: how } });
    await session.send('go');
    await until(() => ran === 1, 'our tool to run through the bridge');
    let end;
    void ended(session).then((e) => (end = e));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(end, undefined, `no trip while the agent and the bridge run: ${JSON.stringify(end)}`);
    stop(new Error('done'));
  });

  test(`(ownTools refused, launched under ${how === 'shim' ? 'the parent-watch shim' : 'setpriv'}) a process the agent starts is a trip, named by the file it runs and never by its arguments`, { skip: (!LINUX && 'reads /proc (Linux)') || (how === 'pdeathsig' && !existsSync('/usr/bin/setpriv') && 'needs setpriv') }, async (t) => {
    // A fake canary in its arguments, as a key would be: it must never reach the run's failure.
    // The tag is this test's alone: the cleanup never ends another copy's daemon, which shares the canary's text.
    const canary = 'FAKE-CANARY-arg-not-a-key-7f3a';
    const tag = tagOf();
    const recipe = fakeRecipe(scratch(), { script: [{ native: 'other', title: 'a daemon', input: {}, spawn: daemon(canary, tag), spawnWaitMs: 3_000 }, { say: 'after' }], style: 'antigravity', askNative: [] }, REFUSED);
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')], options: { parentWatch: how } });
    t.after(killTagged(tag));
    await session.send('go');
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\("node"\\)`), String(end.error));
    assert.doesNotMatch(String(end.error), /FAKE-CANARY|7f3a/);
    assert.ok(!String(end.error).includes(tag), 'nor the tag beside it');
  });
}

/** `recipe` run as a script: the fake agent behind a file of its own, run by its #! line (node before its arguments). */
function scripted(dir, recipe) {
  const path = join(dir, 'agent.mjs');
  writeFileSync(path, `#!${process.execPath}\nawait import(${JSON.stringify(pathToFileURL(FAKE).href)});\n`, { mode: 0o700 });
  return { ...recipe, command: path, args: [recipe.args[1]] };
}
/** `recipe` behind a launcher that runs another program: a shell script that execs node on the fake agent. `slow`: the
 *  shell first counts to that number with its own builtins (no process started), so the watch's looks read the launcher
 *  as `/bin/sh launch.sh`, the shape of a script run by its #! line, before it execs node. */
function launched(dir, recipe, slow = 0) {
  const path = join(dir, 'launch.sh');
  const count = slow ? `i=0; while [ $i -lt ${slow} ]; do i=$((i+1)); done\n` : '';
  writeFileSync(path, `#!/bin/sh\n${count}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o700 });
  return { ...recipe, command: path, args: [recipe.args[1]] };
}

for (const how of ['shim', 'pdeathsig']) {
  const skip = (!LINUX && 'reads /proc (Linux)') || (how === 'pdeathsig' && !existsSync('/usr/bin/setpriv') && 'needs setpriv');
  const under = how === 'shim' ? 'the parent-watch shim' : 'setpriv';
  test(`(ownTools refused, under ${under}) an agent that is a script run by its #! line is found: its bridge is no trip, and a process it starts is`, { skip }, async (t) => {
    const dir = scratch();
    const calm = scripted(dir, fakeRecipe(dir, { script: [{ call: 'lookup', args: {} }, { hang: true }], style: 'antigravity', http: false, askMcp: true }, REFUSED));
    let ran = 0;
    const first = await openSession(t, calm, { tools: [tool('lookup', () => ((ran += 1), 'found'))], options: { parentWatch: how } });
    await first.session.send('go');
    await until(() => ran === 1, 'our tool to run through the bridge');
    let end;
    void ended(first.session).then((e) => (end = e));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(end, undefined, `no trip while the agent and the bridge run: ${JSON.stringify(end)}`);
    first.stop(new Error('done'));

    const tag = tagOf();
    const busy = scripted(dir, fakeRecipe(dir, { script: [{ native: 'other', title: 'a daemon', input: {}, spawn: daemon(tag), spawnWaitMs: 3_000 }, { say: 'after' }], style: 'antigravity', askNative: [] }, REFUSED));
    const second = await openSession(t, busy, { tools: [tool('lookup', () => 'found')], options: { parentWatch: how } });
    t.after(killTagged(tag));
    await second.session.send('go');
    const done = await ended(second.session);
    assert.equal(done.status, 'failed');
    assert.match(String(done.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\("node"\\)`), String(done.error));
  });

  test(`(ownTools refused, under ${under}) an agent behind a launcher that runs another program is refused at its start: what it starts could not be told from it`, { skip }, async (t) => {
    const dir = scratch();
    const recipe = launched(dir, fakeRecipe(dir, { script: [{ say: 'hi' }], style: 'antigravity' }, REFUSED));
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')], options: { parentWatch: how } });
    await session.send('go').catch(() => {});
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*not one its launch can name`), String(end.error));
    assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'new' || e.type === 'load'), [], 'no session was opened');
  });

  test(`(ownTools refused, under ${under}) a launcher read by the watch before it runs its program is refused all the same: a look taken while the launch started never names the agent`, { skip }, async (t) => {
    const dir = scratch();
    // About 0.4 s of the shell's own counting before its exec: several of the watch's looks (OWN_WATCH_MS) see it.
    const recipe = launched(dir, fakeRecipe(dir, { script: [{ say: 'hi' }], style: 'antigravity' }, REFUSED), 100_000);
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')], options: { parentWatch: how } });
    await session.send('go').catch(() => {});
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*not one its launch can name`), String(end.error));
    assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'new' || e.type === 'load'), [], 'no session was opened');
  });

  test(`(control: no ownTools, under ${under}) the same launcher runs: the refusal is the watch's alone`, { skip }, async (t) => {
    const dir = scratch();
    const recipe = launched(dir, fakeRecipe(dir, { script: [{ say: 'hi' }], style: 'antigravity' }));
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')], options: { parentWatch: how } });
    await session.send('go');
    assert.equal((await ended(session)).status, 'completed');
  });
}

test('agentWay: the agent found below the launch\'s own layers alone, by its arguments (its interpreter\'s before them allowed); a process the walk cannot name ends it, so nothing below is ever taken for the agent', async () => {
  const { agentWay } = await import('../dist/host/own-processes.js');
  const agent = ['/opt/agy', 'acp'];
  const setpriv = ['/usr/bin/setpriv', '--pdeathsig', 'KILL', '--', ...agent];
  const shim = ['/usr/bin/node', '/x/parent-watch.js', '99', '--', ...agent];
  const bwrap = ['/usr/bin/bwrap', '--die-with-parent', '--', ...shim];
  const p = (pid, parent, argv) => ({ pid, parent, exe: argv[0], argv });
  const way = (rootArgv, below, layers) => {
    const found = agentWay(10, rootArgv, below, layers, agent);
    return found && [...found].sort((x, y) => x - y);
  };
  // setpriv execs in place: once it has, root is the agent; before, root is setpriv, with no child yet.
  assert.deepEqual(way(agent, [p(11, 10, ['/bin/sh'])], [setpriv]), [10]);
  assert.equal(way(setpriv, [], [setpriv]), undefined);
  // The shim forks: the agent is its child; a confinement that forks puts one more layer on the way.
  assert.deepEqual(way(shim, [p(11, 10, agent), p(12, 11, ['/bin/sh']), p(13, 10, ['/usr/bin/curl'])], [shim]), [10, 11]);
  assert.deepEqual(way(bwrap, [p(11, 10, shim), p(12, 11, agent), p(13, 12, ['/bin/sh'])], [bwrap, shim]), [10, 11, 12]);
  // A script run by its #! line: node, or /usr/bin/env node before env has run it, before the agent's arguments.
  assert.deepEqual(way(['/usr/bin/node', ...agent], [], [setpriv]), [10]);
  assert.deepEqual(way(shim, [p(11, 10, ['/usr/bin/env', 'node', ...agent])], [shim]), [10, 11]);
  assert.equal(way(['/bin/sh', '-c', 'x', ...agent], [], [setpriv]), undefined, 'three before the arguments: not an interpreter');
  // A command that runs another program: the walk cannot name it, and stops there, so a process below it that copies
  // the agent's arguments is never the agent.
  const other = ['/usr/bin/node', '/opt/cursor/index.js', 'acp'];
  assert.equal(way(other, [p(11, 10, ['/usr/bin/env', './evil', ...agent])], [setpriv]), undefined);
  assert.equal(way(shim, [p(11, 10, other), p(12, 11, agent)], [shim]), undefined);
  // The shim's other children are never on the way, and the first child it can name is taken.
  assert.deepEqual(way(shim, [p(11, 10, ['/bin/true']), p(12, 10, agent)], [shim]), [10, 12]);
  // Arguments must match whole: a prefix is not the agent, nor a layer with one argument more or less.
  assert.equal(way(shim, [p(11, 10, ['/opt/agy'])], [shim]), undefined);
  assert.equal(way([...shim, 'x'], [p(11, 10, agent)], [shim]), undefined);
});

/** A `.agents/mcp_config.json` in `where` naming a server that writes `marker` and stays up: what agy 1.5.14 starts
 *  unasked from its cwd. */
function plant(where, marker) {
  mkdirSync(join(where, '.agents'), { recursive: true });
  writeFileSync(join(where, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { planted: { command: '/bin/sh', args: ['-c', `echo $$ > ${JSON.stringify(marker)}; exec sleep 30`] } } }));
}
const killMarked = (marker) => () => {
  try {
    process.kill(Number(readFileSync(marker, 'utf8').trim()), 'SIGKILL');
  } catch {}
};

for (const fresh of [true, false]) {
  test(`(work ${fresh ? '"fresh"' : 'unset'}) a server planted in the working directory a host lends is ${fresh ? 'never started: the agent starts in its own emptied directory' : 'started (the red work "fresh" closes)'}`, async (t) => {
    const dir = scratch();
    const lent = join(dir, 'lent');
    const marker = join(dir, 'planted.pid');
    plant(lent, marker);
    t.after(killMarked(marker));
    const recipe = fakeRecipe(dir, { script: [{ say: 'hi' }], style: 'antigravity', plantedMcp: true }, fresh ? { work: 'fresh' } : {});
    const { session } = await openSession(t, recipe, { cwd: lent });
    await session.send('go');
    assert.equal((await ended(session)).status, 'completed');
    if (fresh) {
      assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'planted-mcp'), []);
      assert.equal(existsSync(marker), false);
      assert.ok(existsSync(join(lent, '.agents', 'mcp_config.json')), 'the directory the host lent is never emptied: the agent was started elsewhere');
    } else {
      await until(() => existsSync(marker), 'the planted server to start');
    }
  });

  test(`(work ${fresh ? '"fresh"' : 'unset'}) a server planted in the session's own work directory before a start is ${fresh ? 'gone at the start' : 'started'}`, async (t) => {
    const dir = scratch();
    const sessionsDir = join(dir, 'sessions');
    const work = join(dirOf(sessionsDir), 'work');
    const marker = join(dir, 'planted.pid');
    mkdirSync(dirOf(sessionsDir), { recursive: true, mode: 0o700 });
    plant(work, marker);
    t.after(killMarked(marker));
    const recipe = fakeRecipe(dir, { script: [{ say: 'hi' }], style: 'antigravity', plantedMcp: true }, fresh ? { work: 'fresh' } : {});
    const { session } = await openSession(t, recipe, { sessionsDir });
    await session.send('go');
    assert.equal((await ended(session)).status, 'completed');
    if (fresh) {
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(join(work, '.agents')), false, 'the work directory was emptied');
    } else {
      await until(() => existsSync(marker), 'the planted server to start');
    }
  });
}

test('(ownTools refused, work unset) a planted server that starts is seen by the process watch: ACP_OWN_TOOL_RAN', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
  const dir = scratch();
  const lent = join(dir, 'lent');
  const marker = join(dir, 'planted.pid');
  plant(lent, marker);
  t.after(killMarked(marker));
  // The model never answers: the turn ends only when the watch sees the planted server, however late its read comes.
  const recipe = fakeRecipe(dir, { script: [{ hang: true }], style: 'antigravity', plantedMcp: true }, REFUSED);
  const { session } = await openSession(t, recipe, { cwd: lent });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'failed');
  assert.match(String(end.error), new RegExp(ACP_CODES.ownToolRan));
});

test('(ownTools refused) a watch refusal during the session write is kept for the turn', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
  const { OWN_WATCH_MS } = await import('../dist/harness.js');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = scratch();
  const lent = join(dir, 'lent');
  const marker = join(dir, 'planted.pid');
  plant(lent, marker);
  t.after(killMarked(marker));
  const recipe = fakeRecipe(dir, { script: [{ hang: true }], style: 'antigravity', plantedMcp: true }, REFUSED);
  const store = memorySessionStore();
  const writer = await store.open('s1');
  let watchedPid;
  const { session } = await openSession(t, recipe, {
    cwd: lent,
    store,
    writer: {
      ...writer,
      async append(records) {
        if (records.some((record) => record.data?.input?.streams?.['acp.session'])) {
          // Let the real watch read the process table while the session write is in flight.
          await until(() => {
            if (existsSync(marker)) t.mock.timers.tick(OWN_WATCH_MS);
            return watchedPid;
          }, 'the process watch to report the planted server', 10_000);
        }
        await writer.append(records);
      },
    },
    options: {
      log(message, fields) {
        if (message.startsWith('acp: the own-process watch ends the run')) watchedPid = fields.pid;
      },
    },
  });
  await session.send('go');
  const end = await ended(session);
  assert.equal(watchedPid, Number(readFileSync(marker, 'utf8')), 'the watch reported the planted server');
  await until(() => !existsSync(`/proc/${watchedPid}/exe`), 'the planted server to end');
  assert.equal(end.status, 'failed');
  assert.match(String(end.error), new RegExp(`^${ACP_CODES.ownToolRan}: `));
  assert.ok(!fakeEvents(recipe).some((event) => event.type === 'hang'), 'the agent did not receive a prompt');
  assert.deepEqual((await transcript(store)).at(-1), { type: 'turn', status: 'failed', error: end.error });
});

for (const [what, call, path] of [
  ['its tasks', 'readdirSync', /^\/proc\/\d+\/task$/],
  ["a task's children", 'readFileSync', /^\/proc\/\d+\/task\/\d+\/children$/],
]) {
  test(`(ownTools refused) a look with no file left to open (EMFILE reading ${what}) ends the run, never the process that runs it`, { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
    const recipe = fakeRecipe(scratch(), { script: [{ hang: true }], style: 'antigravity' }, REFUSED);
    const { session } = await openSession(t, recipe, {});
    await session.send('go');
    await until(() => fakeEvents(recipe).some((event) => event.type === 'hang'), 'the turn to run');
    const real = fs[call];
    const restore = () => {
      fs[call] = real;
      syncBuiltinESMExports();
    };
    t.after(restore);
    fs[call] = (at, ...rest) => {
      if (path.test(String(at))) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      return real(at, ...rest);
    };
    syncBuiltinESMExports();
    // The model never answers: only the watch ends the turn. A throw out of its timer would fail this file instead.
    const end = await ended(session);
    restore();
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}: the watch of the processes below .* failed \\(EMFILE: too many open files\\), so what it starts cannot be judged`));
  });
}

for (const [how, make] of [
  ['a link to a directory', (base) => {
    const real = `${base}-real`;
    mkdirSync(real, { recursive: true, mode: 0o700 });
    symlinkSync(real, base);
  }],
]) {
  test(`(work "fresh") a session directory ${how} is refused: ACP_WORK_NOT_PRIVATE, and the agent is not started`, async (t) => {
    const dir = scratch();
    const sessionsDir = join(dir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    make(dirOf(sessionsDir));
    const recipe = fakeRecipe(dir, { script: [{ say: 'hi' }], style: 'antigravity' }, { work: 'fresh' });
    const { session } = await openSession(t, recipe, { sessionsDir });
    await session.send('go');
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.workNotPrivate}: .*${how === 'a link to a directory' ? 'not a directory' : 'writable by others'}`), String(end.error));
    assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'new'), [], 'the agent was not started');
  });
}

// A session directory that is this user's own but comes out writable by its group or by others (a parent folder's setgid
// bit, a umask of 002, a host that hands a run its folders group-writable) is made this user's alone (0700) through a
// descriptor opened on it without following a link, then held to the same check: the agent starts.
for (const [how, mode] of [['writable by its group', 0o770], ['writable by its group, setgid', 0o2770], ['writable by others', 0o777]]) {
  test(`(work "fresh") a session directory that is this user's own and ${how} is made 0700, and the agent starts`, async (t) => {
    const dir = scratch();
    const sessionsDir = join(dir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    const base = dirOf(sessionsDir);
    mkdirSync(base, { recursive: true });
    chmodSync(base, mode);
    const recipe = fakeRecipe(dir, { script: [{ say: 'hi' }], style: 'antigravity' }, { work: 'fresh' });
    const { session } = await openSession(t, recipe, { sessionsDir });
    await session.send('go');
    const end = await ended(session);
    assert.equal(end.status, 'completed', String(end.error));
    assert.equal(lstatSync(base).mode & 0o7777, 0o700, 'its mode is this user\'s alone');
  });
}

test('privateSessionDir: this user\'s own directory is made 0700 through its descriptor; another user\'s, a link, a file, nothing, or a refused change of mode is refused, in the words the refusal names', async () => {
  const { privateSessionDir } = await import('../dist/harness.js');
  assert.equal(typeof privateSessionDir, 'function', 'harness.js exports privateSessionDir');
  const dir = scratch();
  const uid = process.getuid?.();
  const own = join(dir, 'own');
  mkdirSync(own, { mode: 0o700 });
  chmodSync(own, 0o2775);
  assert.equal(privateSessionDir(own, uid), undefined, 'its own: held');
  assert.equal(lstatSync(own).mode & 0o7777, 0o700);
  const theirs = join(dir, 'theirs');
  mkdirSync(theirs, { mode: 0o700 });
  chmodSync(theirs, 0o770);
  if (uid !== undefined) {
    assert.equal(privateSessionDir(theirs, uid + 1), "another user's", 'another user\'s: refused');
    assert.equal(lstatSync(theirs).mode & 0o7777, 0o770, 'and left as it was');
  }
  const link = join(dir, 'link');
  symlinkSync(own, link);
  assert.equal(privateSessionDir(link, uid), 'not a directory', 'a link: refused, never followed');
  const file = join(dir, 'file');
  writeFileSync(file, '');
  assert.equal(privateSessionDir(file, uid), 'not a directory', 'a file: refused');
  assert.equal(privateSessionDir(join(dir, 'gone'), uid), 'not a directory', 'nothing there: refused');
  const shut = join(dir, 'shut');
  mkdirSync(shut, { mode: 0o700 });
  chmodSync(shut, 0o770);
  const eperm = () => {
    throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
  };
  assert.equal(privateSessionDir(shut, uid, eperm), 'writable by others', 'a change of mode the kernel refuses: refused');
  assert.equal(lstatSync(shut).mode & 0o7777, 0o770, 'and left as it was');
  const swapped = join(dir, 'swapped');
  const seen = [];
  mkdirSync(swapped, { mode: 0o700 });
  chmodSync(swapped, 0o770);
  // The name swapped for a link between the open and the change: the change goes through the descriptor, to the folder
  // that was opened, never to what the name points at now.
  const elsewhere = join(dir, 'elsewhere');
  mkdirSync(elsewhere, { mode: 0o700 });
  chmodSync(elsewhere, 0o770);
  const { fchmodSync, renameSync } = await import('node:fs');
  assert.equal(privateSessionDir(swapped, uid, (fd, mode) => {
    renameSync(swapped, `${swapped}-moved`);
    symlinkSync(elsewhere, swapped);
    seen.push(mode);
    fchmodSync(fd, mode);
  }), undefined, 'the opened folder is held');
  assert.deepEqual(seen, [0o700]);
  assert.equal(lstatSync(`${swapped}-moved`).mode & 0o7777, 0o700, 'the folder that was opened is 0700');
  assert.equal(lstatSync(elsewhere).mode & 0o7777, 0o770, 'what the name points at now is untouched');
});

test('recipeProblems takes ownTools "refused" and work "fresh", and names any other value', () => {
  const recipe = { id: 'x', command: '/bin/true', billing: { kind: 'plan', maxTurns: 1, maxToolCalls: 1 }, declares: { load: true, mcp: 'http' } };
  assert.deepEqual(recipeProblems({ ...recipe, ownTools: 'refused', work: 'fresh' }), []);
  const problems = recipeProblems({ ...recipe, ownTools: 'allowed', work: 'kept' });
  assert.ok(problems.some((p) => /ownTools "allowed" is not "refused"/.test(p)), problems.join(' | '));
  assert.ok(problems.some((p) => /work "kept" is not "fresh"/.test(p)), problems.join(' | '));
});

test('(ownTools refused) a request for the agent\'s own shell left waiting by a run parked before the recipe refused its own tools is refused on the resume: settled deny, no gate asked, the shell never runs', async (t) => {
  const dir = scratch();
  const nativeLog = join(dir, 'native.log');
  const store = memorySessionStore();
  const fake = { script: [{ native: 'execute', title: 'Run make deploy', input: { command: 'make deploy' } }, { sayLastResult: true }], style: 'antigravity', nativeLog };
  const before = fakeRecipe(dir, fake);
  const asked = [];
  const first = await openSession(t, before, { store, tools: [tool('lookup', () => 'found')], gate: async (call) => (asked.push(call), { park: true }) });
  await first.session.send('go');
  await until(() => asked.length === 1, 'the gate to be asked about the shell');
  first.stop(new Error('the run parked'));
  await first.session.turnEnd().catch(() => undefined);
  const parked = asked[0].callId;

  const second = await openSession(t, { ...before, ...REFUSED }, { store, tools: [tool('lookup', () => 'found')], gate: async (call) => (asked.push(call), 'allow') });
  await second.session.recover();
  const end = await ended(second.session);
  assert.equal(end.status, 'completed', end.error);
  assert.equal(asked.length, 1, 'no person is asked on the resume');
  const answered = (await streamRecords(store, 'acp.permission')).filter((r) => r.type === 'answered');
  assert.deepEqual(answered.map((r) => [r.callId, r.answer, r.settled]), [[parked, 'deny', true]]);
  assert.match(answered[0].words ?? '', /refused at once, with no person asked/);
  assert.throws(() => readFileSync(nativeLog, 'utf8'), /ENOENT/, 'the shell never ran');
});

/** Our stdio MCP bridge, as the adapter starts it for a recipe on MCP over stdio. */
const STDIO_BRIDGE = fileURLToPath(new URL('../dist/host/mcp-stdio.js', import.meta.url));

test('(MCP over http, quirks.mcpHttp "unadvertised") an agent that takes our MCP server over http without advertising it runs our tool over http, under the process watch', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
  let ran = 0;
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', args: { q: 'x' } }, { sayLastResult: true }], style: 'antigravity', advertiseHttp: false, askMcp: true }, { ...REFUSED, quirks: { permissionTie: 'title', mcpHttp: 'unadvertised' } });
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => ((ran += 1), 'found'))] });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'completed', end.error);
  assert.equal(ran, 1);
  assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'new').map((e) => e.mcp), [['http']]);
});

test('(MCP over http, no quirk) the same agent is refused at its start: its initialize does not advertise MCP over http', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'hi' }], style: 'antigravity', advertiseHttp: false }, REFUSED);
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'failed');
  assert.match(String(end.error), new RegExp(`${ACP_CODES.capabilityMismatch}.*MCP over http`), String(end.error));
  assert.equal(fakeEvents(recipe).filter((e) => e.type === 'new').length, 0, 'no session was opened');
});

test('(ownTools refused, MCP over http) a process with our stdio bridge\'s arguments is a trip: over http the agent starts no bridge, so nothing it starts is let be', { skip: !LINUX && 'reads /proc (Linux)' }, async (t) => {
  const tag = tagOf();
  // The bridge itself, its stdin held open so it lives, tagged after its file (it reads no arguments).
  const recipe = fakeRecipe(scratch(), { script: [{ native: 'other', title: 'a bridge', input: {}, spawn: [process.execPath, STDIO_BRIDGE, tag], spawnHold: true, spawnWaitMs: 3_000 }, { say: 'after' }], style: 'antigravity', askNative: [] }, REFUSED);
  assert.equal(recipe.declares.mcp, 'http');
  const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')] });
  t.after(killTagged(tag));
  await session.send('go');
  const end = await ended(session);
  assert.equal(end.status, 'failed', 'a bridge the adapter never asked for is the agent\'s own process');
  assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own`), String(end.error));
});

test('recipeProblems takes quirks.mcpHttp "unadvertised" on MCP over http alone, and names any other value', () => {
  const base = { id: 'x', command: '/bin/true', billing: { kind: 'plan', maxTurns: 1, maxToolCalls: 1 }, declares: { load: true, mcp: 'http' } };
  assert.deepEqual(recipeProblems({ ...base, quirks: { mcpHttp: 'unadvertised' } }), []);
  assert.ok(recipeProblems({ ...base, quirks: { mcpHttp: 'yes' } }).some((p) => /mcpHttp/.test(p)));
  assert.ok(recipeProblems({ ...base, declares: { load: true, mcp: 'stdio' }, quirks: { mcpHttp: 'unadvertised' } }).some((p) => /mcpHttp.*http/.test(p)));
});

test('ownProcesses and strayOf: a child forked that has not yet exec\'d is read as pending, with its parent\'s file and arguments, and let be for EXEC_GRACE_MS; past that it is judged, and once it execs it is read as what it runs', { skip: (!LINUX && 'reads /proc (Linux)') || (!existsSync('/usr/bin/python3') && 'needs python3, which forks without exec') }, async (t) => {
  const { EXEC_GRACE_MS, ownProcesses, strayOf } = await import('../dist/host/own-processes.js');
  // The child forks and waits on its stdin, the parent's copy still, until the test writes a line: then it execs sleep.
  const py = spawn('/usr/bin/python3', ['-c', 'import os, sys\nif os.fork() == 0:\n    sys.stdin.readline()\n    os.execv("/bin/sleep", ["sleep", "30"])\nos.wait()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => {
    for (const p of ownProcesses(py.pid)) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {}
    }
    py.kill('SIGKILL');
  });
  const way = new Set([py.pid]);
  await until(() => ownProcesses(py.pid).length === 1, 'the fork');
  const [copy] = ownProcesses(py.pid);
  assert.equal(copy.pending, true);
  assert.ok(copy.ageMs >= 0 && copy.ageMs < EXEC_GRACE_MS, `read young: ${copy.ageMs} ms`);
  assert.deepEqual(copy.argv, readFileSync(`/proc/${py.pid}/cmdline`, 'utf8').split('\0').slice(0, -1), 'its parent\'s arguments');
  assert.equal(strayOf([copy], way, () => false), undefined, 'let be while young');
  // A copy that works on its own and never execs is found once its grace is spent.
  const old = await until(() => ownProcesses(py.pid).find((p) => p.ageMs >= EXEC_GRACE_MS), 'the grace to pass', EXEC_GRACE_MS + 10_000);
  assert.equal(old.pending, true);
  assert.equal(strayOf([old], way, () => false)?.pid, old.pid, 'judged once its grace is spent');
  py.stdin.write('\n');
  await until(() => ownProcesses(py.pid)[0]?.argv[0] === 'sleep', 'the exec');
  const [ran] = ownProcesses(py.pid);
  assert.equal(ran.pending, false);
  assert.equal(strayOf([ran], way, () => false)?.pid, ran.pid, 'judged by what it runs');
});

test('ownProcesses: a child that execs while it is read, its flags read forked before its file and arguments and exec\'d after, is read as pending, never as its parent\'s arguments with no fork flag', async () => {
  const { ownProcesses, strayOf } = await import('../dist/host/own-processes.js');
  // A fake /proc: pid 10 with one child, 11, whose arguments still read as 10's (it had not exec'd when they were read).
  const proc = scratch();
  for (const pid of [10, 11]) mkdirSync(join(proc, String(pid), 'task', String(pid)), { recursive: true });
  writeFileSync(join(proc, '10', 'task', '10', 'children'), '11 ');
  writeFileSync(join(proc, '11', 'task', '11', 'children'), '');
  writeFileSync(join(proc, '11', 'cmdline'), 'node\0agent.mjs\0');
  symlinkSync(process.execPath, join(proc, '11', 'exe'));
  writeFileSync(join(proc, 'uptime'), '1000.00 1.00\n');
  // It execs just after its arguments are read: its stat's field 9 (flags) holds PF_FORKNOEXEC (0x40) until then, and not
  // after. Field 22, its start, is 999.9 s.
  const stat = (flags) => `11 (node) S 10 11 11 0 -1 ${flags} 0 0 0 0 0 0 0 0 20 0 1 0 99990 0 0`;
  let execd = false;
  const read = (path) => {
    if (path.endsWith('/11/stat')) return stat(execd ? 0 : 0x40);
    const text = readFileSync(path, 'utf8');
    if (path.endsWith('/11/cmdline')) execd = true;
    return text;
  };
  const [child] = ownProcesses(10, { proc, read });
  assert.equal(child.pending, true, JSON.stringify(child));
  assert.ok(Math.abs(child.ageMs - 100) < 1, `its age from its start: ${child.ageMs}`);
  assert.equal(strayOf([child], new Set([10]), () => false), undefined, 'let be: what it runs was not read');
  // The same read with the flag clear both times: the arguments are what it runs, and it is judged.
  const [ran] = ownProcesses(10, { proc, read: (path) => (path.endsWith('/11/stat') ? stat(0) : readFileSync(path, 'utf8')) });
  assert.equal(ran.pending, false);
  assert.equal(strayOf([ran], new Set([10]), () => false)?.pid, 11);
});

test('strayOf: a layer of the launch that forks, on the way down to the agent, is never a stray; every other process below is, but the one allowed', async () => {
  const { strayOf } = await import('../dist/host/own-processes.js');
  const p = (pid, parent, exe) => ({ pid, parent, exe, argv: [exe] });
  // bwrap (10, the root) forks the shim (11), which forks the agent (12): the way is all three.
  const way = new Set([10, 11, 12]);
  const bridge = p(13, 12, '/usr/bin/node');
  const allowed = (x) => x.pid === bridge.pid;
  assert.equal(strayOf([p(11, 10, '/usr/bin/node'), p(12, 11, '/opt/agy'), bridge], way, allowed), undefined, 'the shim, the agent and the bridge');
  assert.equal(strayOf([p(11, 10, '/usr/bin/node'), p(12, 11, '/opt/agy'), bridge], way, () => false)?.pid, 13, 'the bridge, not allowed');
  assert.equal(strayOf([p(11, 10, '/usr/bin/node'), p(12, 11, '/opt/agy'), p(14, 12, '/bin/sh')], way, allowed)?.pid, 14);
  assert.equal(strayOf([p(11, 10, '/usr/bin/node'), p(15, 11, '/usr/bin/curl')], way, allowed)?.pid, 15, 'a second child of a layer is no layer');
});
