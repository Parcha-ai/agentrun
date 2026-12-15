// A proxy-billed agent's process is named to its proxy (`admit`, AcpProxy) as soon as it is spawned: the proxy that
// checks who calls it (ModelProxyOptions.peers) admits the session's key from that process and its descendants. No real
// binary, no model: the fake ACP agent, billed through a proxy hook that records what it is told.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PARENT_WATCH_SHIM, parentWatchHere } from '@parcha/agentrun-kernel/host';
import { fakeRecipe, openSession, scratch } from './helpers.mjs';

const skip = (() => {
  try {
    readFileSync('/proc/self/stat', 'utf8');
    return false;
  } catch {
    return 'reads Linux /proc';
  }
})();

test("the agent's process is named to its proxy once it is spawned, and is the agent", { skip }, async (t) => {
  const recipe = fakeRecipe(scratch(), {}, { billing: { kind: 'proxy' } });
  const admitted = [];
  const proxy = async () => ({ env: {}, close: async () => {}, admit: (pid) => admitted.push(pid) });
  const { session } = await openSession(t, recipe, { options: { proxy } });
  await session.send('SAY hello');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.equal(admitted.length, 1, 'named once, for its one process');
  const cmdline = readFileSync(`/proc/${admitted[0]}/cmdline`, 'utf8').split('\0');
  assert.ok(cmdline.includes(recipe.args[0]), `the named process runs the agent: ${JSON.stringify(cmdline)}`);
});

/** The parent of `pid` and its command line, read from /proc. */
function processOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return { ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), argv: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0') };
}

// The agent starts under the parent watch: setpriv execs it in place, the shim forks it. The process named is the one the
// agent runs in either way, never the shim, which sends no request.
for (const how of ['shim', 'pdeathsig']) {
  const under = how === 'shim' ? 'the parent-watch shim, which forks the agent' : 'setpriv, which execs it in place';
  test(`(launched under ${under}) the process named to the proxy is the agent's own, once, before it is asked anything`, { skip: skip || (how === 'pdeathsig' && parentWatchHere() !== 'pdeathsig' && 'no setpriv with --pdeathsig here'), timeout: 60_000 }, async (t) => {
    const recipe = fakeRecipe(scratch(), {}, { billing: { kind: 'proxy' } });
    const admitted = [];
    const proxy = async () => ({ env: {}, close: async () => {}, admit: (pid) => admitted.push([pid, processOf(pid)]) });
    const { session } = await openSession(t, recipe, { options: { proxy, parentWatch: how } });
    await session.send('SAY hello');
    assert.equal((await session.turnEnd()).status, 'completed');
    assert.equal(admitted.length, 1, 'named once');
    const [pid, named] = admitted[0];
    assert.equal(typeof pid, 'number');
    const parent = processOf(named.ppid).argv;
    assert.equal(parent.includes(PARENT_WATCH_SHIM), how === 'shim', `its parent is the shim under the shim only: ${JSON.stringify(parent)}`);
    // Named as soon as it shows, maybe before its exec; by the turn's end the same process runs the agent.
    assert.ok(processOf(pid).argv.includes(recipe.args[0]), `the named process runs the agent: ${JSON.stringify(processOf(pid).argv)}`);
  });
}
