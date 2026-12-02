// A recipe whose `ownTools` is "refused" never lets the agent run a tool of its own: every permission request that is
// not for a tool of our server is answered reject_once at once, with no gate asked and nothing journaled, whatever the
// run's approvals (a gate that allows, or no gate at all). A call of its own with effects that it reports completed, or a
// process it starts (other than our stdio bridge), ends the run with ACP_OWN_TOOL_RAN and its process group. A recipe
// whose `work` is "fresh" starts the agent in its session's own work directory, emptied at each start, so nothing a
// host lends or an earlier start left there is read; and only in a session directory no one else can write.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { ACP_CODES, recipeProblems } from '@parcha/agentrun-harness-acp';
import { fakeEvents, fakeRecipe, openSession, scratch, streamRecords, tool, until } from './helpers.mjs';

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
  const news = fakeEvents(recipe).filter((e) => e.type === 'new').length;
  await session.send('again');
  const again = await ended(session);
  assert.equal(again.status, 'failed');
  assert.match(String(again.error), new RegExp(ACP_CODES.ownToolRan), 'no agent is started again');
  assert.equal(fakeEvents(recipe).filter((e) => e.type === 'new' || e.type === 'load').length, news, 'no agent is started again');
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
    const canary = 'FAKE-CANARY-arg-not-a-key-7f3a';
    const recipe = fakeRecipe(scratch(), { script: [{ native: 'other', title: 'a daemon', input: {}, spawn: daemon(canary), spawnWaitMs: 3_000 }, { say: 'after' }], style: 'antigravity', askNative: [] }, REFUSED);
    const { session } = await openSession(t, recipe, { tools: [tool('lookup', () => 'found')], options: { parentWatch: how } });
    t.after(killTagged(canary));
    await session.send('go');
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), new RegExp(`${ACP_CODES.ownToolRan}.*started a process of its own \\("node"\\)`), String(end.error));
    assert.doesNotMatch(String(end.error), /FAKE-CANARY|7f3a/);
  });
}

test('strayProcesses: the agent found by its arguments, at root (a launcher that execs) or below it (one that forks); everything below the agent and beside the way down is stray', async () => {
  const { strayProcesses } = await import('../dist/host/own-processes.js');
  const agent = ['/opt/agy', 'acp'];
  const p = (pid, parent, argv) => ({ pid, parent, exe: argv[0], argv });
  // setpriv execs in place: root is the agent, every process below it is its own.
  assert.deepEqual(strayProcesses(agent, 10, [p(11, 10, ['/bin/sh'])], agent).map((x) => x.pid), [11]);
  assert.deepEqual(strayProcesses(agent, 10, [], agent), []);
  // The shim forks: the agent is root's child, and it alone is not stray; its children are, and so is any other child of
  // the launcher.
  const below = [p(11, 10, agent), p(12, 11, ['/bin/sh']), p(13, 10, ['/usr/bin/curl']), p(14, 12, ['/bin/sleep'])];
  assert.deepEqual(strayProcesses(['/usr/bin/node', '/x/parent-watch.js'], 10, below, agent).map((x) => x.pid).sort(), [12, 13, 14]);
  // A confinement that forks before the shim does: the way down is every launcher, then the agent.
  const deeper = [p(11, 10, ['/usr/bin/node', 'shim']), p(12, 11, agent), p(13, 12, ['/bin/sh'])];
  assert.deepEqual(strayProcesses(['/usr/bin/bwrap'], 10, deeper, agent).map((x) => x.pid), [13]);
  // A process of the agent's that names itself as the agent is below the first one found: stray.
  assert.deepEqual(strayProcesses(agent, 10, [p(11, 10, agent)], agent).map((x) => x.pid), [11]);
  // A launch whose agent is not up yet: nothing told apart.
  assert.equal(strayProcesses(['/usr/bin/node', 'shim'], 10, [], agent), undefined);
  // Arguments must match whole: a prefix is not the agent.
  assert.equal(strayProcesses(['/usr/bin/node', 'shim'], 10, [p(11, 10, ['/opt/agy'])], agent), undefined);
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

for (const [how, make] of [
  ['writable by others', (base) => (mkdirSync(base, { recursive: true }), chmodSync(base, 0o777))],
  ['writable by its group', (base) => (mkdirSync(base, { recursive: true }), chmodSync(base, 0o770))],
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
