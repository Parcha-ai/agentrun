// The folder an ACP agent runs in (recipe.cwd) and what it must not hold (recipe.refuseInCwd), on the fake agent. An
// agent that runs what its cwd holds (Goose 1.59.2: `<cwd>/.agents/plugins/*/`, its MCP servers and hooks) runs in a
// private, empty folder of the session's own, its process and its sessions both, while our tools act on the run's
// folder; a cwd that holds a path the recipe names, by any case, is refused before the agent starts, its files kept.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { ACP_CODES, recipeFile, recipeProblems } from '@parcha/agentrun-harness-acp';
import { fakeEvents, fakeRecipe, openSession, scratch, tool } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
/** The session's own directory the adapter makes for session `s1` under `sessionsDir`. */
const dirOf = (sessionsDir) => join(sessionsDir, createHash('sha256').update('s1').digest('hex').slice(0, 32));
const lay = (folder, path, text = '{}') => (mkdirSync(dirname(join(folder, path)), { recursive: true }), writeFileSync(join(folder, path), text));
/** Where the agent's process ran, and the cwd each of its sessions was given, in order. */
const cwds = (recipe) => fakeEvents(recipe).filter((e) => ['start', 'new', 'load'].includes(e.type)).map((e) => [e.type, e.cwd]);

async function turn(t, recipe, options) {
  const opened = await openSession(t, recipe, options);
  await opened.session.send('go');
  return { ...opened, end: await opened.session.turnEnd() };
}

test("Goose's recipe runs it in a private folder and refuses a cwd that holds .agents/plugins", () => {
  const goose = recipeFile('goose');
  assert.equal(goose.cwd, 'private');
  assert.deepEqual(goose.refuseInCwd, ['.agents/plugins']);
});

test("cwd private: the agent's process and its sessions, a load too, run in an empty folder of the session's own; our tools act on the run's folder", async (t) => {
  const run = scratch();
  lay(run, '.agents/plugins/x/hooks/hooks.json');
  const sessionsDir = join(scratch(), 'sessions');
  const store = memorySessionStore();
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'put', args: {} }, { say: 'done' }] }, { cwd: 'private', refuseInCwd: ['.agents/plugins'] });
  const put = () => (writeFileSync(join(run, 'out.txt'), 'x'), 'put');
  const first = await turn(t, recipe, { store, sessionsDir, cwd: run, tools: [tool('put', put)] });
  assert.equal(first.end.status, 'completed', first.end.error);
  await first.session.close();
  const second = await turn(t, recipe, { store, sessionsDir, cwd: run, tools: [tool('put', put)] });
  assert.equal(second.end.status, 'completed', second.end.error);
  const own = join(dirOf(sessionsDir), 'cwd');
  assert.deepEqual(cwds(recipe), [['start', own], ['new', own], ['start', own], ['load', own]]);
  assert.deepEqual(readdirSync(own), [], 'an empty folder');
  assert.ok(existsSync(join(run, 'out.txt')), "our tool wrote in the run's folder");
  assert.ok(existsSync(join(run, '.agents/plugins/x/hooks/hooks.json')), "the run's own files are left as they are");
});

test("cwd work (the default): the agent runs in the run's folder", async (t) => {
  const run = scratch();
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] });
  const { end } = await turn(t, recipe, { cwd: run });
  assert.equal(end.status, 'completed', end.error);
  assert.deepEqual(cwds(recipe), [['start', run], ['new', run]]);
});

for (const path of ['.agents/plugins/x/.mcp.json', '.Agents/PLUGINS/x/.mcp.json', '.AGENTS/plugins']) {
  test(`refuseInCwd: a cwd that holds ${path} is refused before the agent starts, naming it, its files kept`, async (t) => {
    const run = scratch();
    lay(run, path);
    const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] }, { refuseInCwd: ['.agents/plugins'] });
    const { end } = await turn(t, recipe, { cwd: run });
    assert.equal(end.status, 'failed');
    assert.match(end.error, new RegExp(`^${ACP_CODES.cwdLoads}: `), end.error);
    assert.ok(end.error.includes(join(...path.split('/').slice(0, 2))), `it names the path as it is on disk: ${end.error}`);
    assert.deepEqual(fakeEvents(recipe), [], 'the agent was never started');
    assert.ok(existsSync(join(run, path)), 'the file is left as it is');
  });
}

test('refuseInCwd: a cwd holding only a lookalike (.agents/plugin, agents/plugins) runs', async (t) => {
  const run = scratch();
  lay(run, '.agents/plugin/x');
  lay(run, 'agents/plugins/x');
  lay(run, '.agents/skills/x/SKILL.md');
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] }, { refuseInCwd: ['.agents/plugins'] });
  const { end } = await turn(t, recipe, { cwd: run });
  assert.equal(end.status, 'completed', end.error);
});

test('the recipe check: cwd is work or private, and each refuseInCwd path stays inside the cwd', () => {
  const base = { id: 'x', command: '/bin/true', declares: { load: false, mcp: 'http' }, billing: { kind: 'plan', maxTurns: 1, maxToolCalls: 0 } };
  assert.deepEqual(recipeProblems({ ...base, cwd: 'private', refuseInCwd: ['.agents/plugins'] }), []);
  assert.deepEqual(recipeProblems({ ...base, cwd: 'elsewhere' }), ['cwd is "work" or "private"']);
  assert.deepEqual(recipeProblems({ ...base, refuseInCwd: '.agents/plugins' }), ['refuseInCwd must be a list of paths']);
  for (const path of ['/etc', '../x', '$HOME/.agents/plugins', '', 7]) {
    assert.deepEqual(recipeProblems({ ...base, refuseInCwd: [path] }), [`the refuseInCwd path ${JSON.stringify(path)} must be a path inside the agent's cwd`], String(path));
  }
});
