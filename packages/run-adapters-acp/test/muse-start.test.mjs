// What the adapter does for Muse's recipe, on the fake ACP agent in Muse's style (named `mcp__<server>__<tool>`, every
// call asking by its toolCallId alone):
//  - the toolCallId tie (quirks.permissionTie "toolCallId"): a request for a call the recipe's field announced as one of
//    our tools is allowed once, the run's gate asked at the MCP call; any other is refused at once under ownTools
//    "refused": a call of Muse's own, one named as ours under another server, one of a kind with effects (in the request
//    or in an update since), one no tool_call announced;
//  - the work marker (quirks.workMarker): an empty `.git` in the fresh work directory;
//  - the proxy's files: written into HOME once the proxy is up (Muse's settings.json names its URL), inside HOME alone.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { recipeProblems } from '@parcha/agentrun-harness-acp';
import { fakeEvents, fakeRecipe, openSession, scratch, streamRecords, tool } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const texts = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
const MUSE = { ownTools: 'refused' };

test('our call, asked about by its toolCallId alone, is allowed once by the tie: the gate is asked at the MCP call, and nothing is journaled', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'look_up', args: { q: 'x' } }, { sayLastResult: true }], style: 'muse' }, MUSE);
  assert.deepEqual(recipe.quirks, { permissionTie: 'toolCallId' });
  const asked = [];
  const { session, events, store } = await openSession(t, recipe, {
    tools: [tool('look_up', () => 'found it')],
    gate: async (call) => (asked.push(call), call.tool.startsWith('acp_') ? { deny: 'not through the tie' } : 'allow'),
  });
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  const asks = fakeEvents(recipe).filter((e) => e.type === 'permission');
  assert.deepEqual(asks.map((e) => [e.kind, e.title]), [['allow_once', undefined]], 'the request named no title');
  assert.deepEqual(asked.map((c) => [c.tool, c.callId]), [['look_up', 'call_0']], 'the gate is asked once, by the bridge, under the id Muse announced');
  assert.equal(texts(events), 'found it');
  assert.deepEqual(await streamRecords(store, 'acp.permission'), []);
});

for (const [what, step] of [
  ["a call of Muse's own", { native: 'other', title: 'Search the web', toolName: 'web_search', input: { q: 'x' } }],
  ["a call named as our tool under the server's fixed name, not this start's", { native: 'other', title: 'mcp__agentrun__look_up', toolName: 'mcp__agentrun__look_up', input: { q: 'x' } }],
  ['our call, its request of a kind with effects', { call: 'look_up', args: { q: 'x' }, ask: { kind: 'execute' } }],
  ['our call, given a kind with effects by an update before it asks', { call: 'look_up', args: { q: 'x' }, kindAfter: 'execute' }],
  ['our call, given a kind with effects and then one without (execute, then read)', { call: 'look_up', args: { q: 'x' }, kindAfter: ['execute', 'read'] }],
  ['our call, given a kind with effects and then one without (edit, then other)', { call: 'look_up', args: { q: 'x' }, kindAfter: ['edit', 'other'] }],
  ['a call no tool_call announced', { native: 'other', title: 'look_up', input: { q: 'x' }, announce: false }],
]) {
  test(`the tie never answers ${what}: it is refused at once, the gate never asked, and nothing runs`, async (t) => {
    const dir = scratch();
    const nativeLog = join(dir, 'native.log');
    const recipe = fakeRecipe(dir, { script: [step, { sayLastResult: true }], style: 'muse', nativeLog }, MUSE);
    const asked = [];
    let ran = 0;
    const { session, store } = await openSession(t, recipe, { tools: [tool('look_up', () => ((ran += 1), 'found'))], gate: async (call) => (asked.push(call), 'allow') });
    await session.send('go');
    assert.equal((await session.turnEnd()).status, 'completed');
    assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'permission').map((e) => e.kind), ['reject_once']);
    assert.deepEqual(asked, [], 'no gate: ownTools "refused" answers it');
    assert.equal(ran, 0, 'our tool never ran');
    assert.throws(() => readFileSync(nativeLog, 'utf8'), /ENOENT/, 'nor did a call of its own');
    assert.deepEqual(await streamRecords(store, 'acp.permission'), []);
  });
}

test("a fresh work directory holds an empty .git of the recipe's (workMarker), and the proxy's files are written into HOME, naming this start's server", async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'hi' }], style: 'muse' }, { ...MUSE, work: 'fresh', quirks: { permissionTie: 'toolCallId', workMarker: '.git' }, billing: { kind: 'proxy' } });
  const servers = [];
  const proxy = async (drive) => (servers.push(drive.server), { env: {}, files: { '.config/muse/settings.json': `{"server":"${drive.server}"}` }, close: async () => {} });
  const { session } = await openSession(t, recipe, { options: { proxy } });
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  const start = fakeEvents(recipe).find((e) => e.type === 'start');
  assert.deepEqual(readdirSync(start.cwd), ['.git']);
  assert.ok(statSync(join(start.cwd, '.git')).isDirectory());
  assert.deepEqual(readdirSync(join(start.cwd, '.git')), []);
  assert.match(servers[0], /^ar[0-9a-f]{6}$/);
  assert.equal(readFileSync(join(start.home, '.config/muse/settings.json'), 'utf8'), `{"server":"${servers[0]}"}`);
});

test('a file the proxy names outside HOME refuses the start, and the agent never runs', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'hi' }], style: 'muse' }, { ...MUSE, billing: { kind: 'proxy' } });
  let closed = 0;
  const proxy = async () => ({ env: {}, files: { '../settings.json': '{}' }, close: async () => void (closed += 1) });
  const { session } = await openSession(t, recipe, { options: { proxy } });
  await session.send('go').catch(() => {});
  const end = await session.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /must be inside the private HOME/);
  assert.equal(fakeEvents(recipe).some((e) => e.type === 'start'), false);
  assert.ok(closed >= 1, 'the proxy it started is closed');
});

test('the recipe checks: the toolCallId tie needs announces; the work marker is .git, under work "fresh" alone', () => {
  const base = { id: 'muse', command: '/opt/muse', declares: { load: true, mcp: 'http' }, billing: { kind: 'proxy' }, announces: { tool: 'name', prefix: 'mcp__agentrun__' } };
  assert.deepEqual(recipeProblems({ ...base, work: 'fresh', quirks: { permissionTie: 'toolCallId', workMarker: '.git' } }), []);
  assert.match(recipeProblems({ ...base, announces: undefined, quirks: { permissionTie: 'toolCallId' } }).join(' '), /toolCallId tie .*needs announces/);
  assert.match(recipeProblems({ ...base, quirks: { permissionTie: 'id' } }).join(' '), /permissionTie "id" is not "title" or "toolCallId"/);
  assert.match(recipeProblems({ ...base, quirks: { workMarker: '.git' } }).join(' '), /workMarker is ".git", for a recipe whose work is "fresh" alone/);
  assert.match(recipeProblems({ ...base, work: 'fresh', quirks: { workMarker: '../x' } }).join(' '), /workMarker/);
});
