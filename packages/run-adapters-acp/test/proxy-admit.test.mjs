// A proxy-billed agent's process is named to its proxy (`admit`, AcpProxy) as soon as it is spawned: the proxy that
// checks who calls it (ModelProxyOptions.peers) admits the session's key from that process and its descendants. No real
// binary, no model: the fake ACP agent, billed through a proxy hook that records what it is told.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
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
