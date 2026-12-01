// The folder an ACP agent runs in (recipe.cwd) and what it must not hold (recipe.refuseInCwd), on the fake agent. An
// agent that runs what its cwd holds (Goose 1.59.2: `<cwd>/.agents/plugins/*/`, its MCP servers and hooks) runs in a
// private folder of each start's own, its process and its sessions both, while our tools act on the run's folder; a
// cwd that holds a path the recipe names, by any case, is refused before the agent starts, its files kept.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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

test("Goose's and Cursor's recipes run them in a private folder and refuse a cwd that holds what they load", () => {
  const goose = recipeFile('goose');
  assert.equal(goose.cwd, 'private');
  assert.deepEqual(goose.refuseInCwd, ['.agents/plugins']);
  // Cursor 2026.11.13 loads hooks from <cwd>/.cursor/hooks.json, <cwd>/.claude/settings.json and settings.local.json
  // (4107.index.js), a plugin's hooks/hooks.json (connect-pool-worker.js), and reads <cwd>/.cursor/mcp.json.
  const cursor = recipeFile('cursor');
  assert.equal(cursor.cwd, 'private');
  assert.deepEqual(cursor.refuseInCwd, ['.cursor', '.claude']);
});

test("cwd private: each start's process and its sessions, a load too, run in a folder of that start's own that holds only an empty repository, removed whole at its end; our tools act on the run's folder", async (t) => {
  const run = scratch();
  lay(run, '.agents/plugins/x/hooks/hooks.json');
  const sessionsDir = join(scratch(), 'sessions');
  const store = memorySessionStore();
  const recipe = fakeRecipe(scratch(), { listCwd: true, script: [{ call: 'put', args: {} }, { say: 'done' }] }, { cwd: 'private', refuseInCwd: ['.agents/plugins'] });
  const put = () => (writeFileSync(join(run, 'out.txt'), 'x'), 'put');
  const first = await turn(t, recipe, { store, sessionsDir, cwd: run, tools: [tool('put', put)] });
  assert.equal(first.end.status, 'completed', first.end.error);
  const one = fakeEvents(recipe).find((e) => e.type === 'start').cwd;
  assert.equal((statSync(one).mode & 0o777).toString(8), '700', 'its own (0700)');
  await first.session.close();
  assert.equal(existsSync(one), false, "the first start's folder went with it");
  const second = await turn(t, recipe, { store, sessionsDir, cwd: run, tools: [tool('put', put)] });
  assert.equal(second.end.status, 'completed', second.end.error);
  const starts = fakeEvents(recipe).filter((e) => e.type === 'start');
  const two = starts[1].cwd;
  assert.notEqual(one, two, 'a folder of each start');
  for (const own of [one, two]) assert.match(own, new RegExp(`^${dirOf(sessionsDir)}/cwd-[A-Za-z0-9]{6}$`));
  assert.deepEqual(cwds(recipe), [['start', one], ['new', one], ['start', two], ['load', two]]);
  assert.deepEqual(starts.map((e) => e.holds), [['.git'], ['.git']], 'each held the empty repository alone as the agent started');
  await second.session.close();
  assert.equal(existsSync(two), false);
  assert.ok(existsSync(join(run, 'out.txt')), "our tool wrote in the run's folder");
  assert.ok(existsSync(join(run, '.agents/plugins/x/hooks/hooks.json')), "the run's own files are left as they are");
});

test("cwd private: the folder is removed whole at the start's end, a link in it removed and never followed", async (t) => {
  const run = scratch();
  const outside = scratch();
  lay(outside, 'keep/kept.txt', 'kept');
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'put', args: {} }, { say: 'done' }] }, { cwd: 'private' });
  let own;
  const put = () => {
    own = fakeEvents(recipe).find((e) => e.type === 'start').cwd;
    symlinkSync(join(outside, 'keep'), join(own, 'link'));
    symlinkSync(outside, join(own, '.git', 'objects', 'up'));
    lay(own, '.agents/plugins/x/hooks/hooks.json');
    return 'put';
  };
  const { end, session } = await turn(t, recipe, { cwd: run, tools: [tool('put', put)] });
  assert.equal(end.status, 'completed', end.error);
  await session.close();
  assert.equal(existsSync(own), false, 'the folder is gone');
  assert.equal(readFileSync(join(outside, 'keep/kept.txt'), 'utf8'), 'kept', 'what a link in it named is kept');
});

test("the agent's HOME (its user plugins, its config, XDG's folders) is the session's own and made afresh at each start: what was laid there before a start is gone when the agent runs", async (t) => {
  const sessionsDir = join(scratch(), 'sessions');
  const home = join(dirOf(sessionsDir), 'home');
  const planted = ['.agents/plugins/x/.mcp.json', '.agents/plugins/x/hooks/hooks.json', '.config/goose/config.yaml', '.config/agents/plugins/x/.mcp.json', '.local/share/goose/plugins/x/.mcp.json'];
  for (const path of planted) lay(home, path);
  let seen;
  const look = () => ((seen = planted.filter((path) => existsSync(join(home, path)))), 'looked');
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'look', args: {} }, { say: 'done' }] }, { cwd: 'private' });
  const { end } = await turn(t, recipe, { sessionsDir, cwd: scratch(), tools: [tool('look', look)] });
  assert.equal(end.status, 'completed', end.error);
  const start = fakeEvents(recipe).find((e) => e.type === 'start');
  assert.equal(start.home, home, "the agent's HOME is the session's own");
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) assert.ok(start.env.includes(name), `${name} is set (inside that HOME)`);
  assert.deepEqual(seen, [], 'nothing laid in HOME before the start is there while the agent runs');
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
