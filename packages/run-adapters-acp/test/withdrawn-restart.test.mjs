// A session of an ACP agent claimed twice, the second claim withdrawing part of the instructions the first gave
// (SessionSpec.withdrawable: a learning run's corrections the launch hook's host kept and then refused). An agent with no
// system prompt of its own holds the instructions in its history from its first prompt, and session/load does not give them
// again: it is not loaded, a new session starts with the conversation so far as a note, and the run is told (a notice).
// Text added at the second claim keeps the session. An agent with a system prompt is given this claim's at every load:
// unchanged.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { SESSION_RESTARTED } from '../dist/harness.js';
import { fakeEvents, fakeRecipe, openSession, scratch } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const KEPT = 'Answer in tables from now on.';

/** Two claims of one session: the first given `KEPT` when `first` holds its digest, the second when `second` does. */
async function twoClaims(t, recipe, first, second) {
  const store = memorySessionStore();
  const claims = [];
  for (const [words, given] of [['go', first], ['again', second]]) {
    const system = given.length ? [`Be brief.\n\n${KEPT}`] : ['Be brief.'];
    const { session, events } = await openSession(t, recipe, { store, system, spec: { withdrawable: given } });
    await session.send(words);
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
    claims.push(events);
  }
  const said = fakeEvents(recipe);
  return { said, prompts: said.filter((e) => e.type === 'prompt').map((e) => e.text.join('\n')), notices: claims.map((events) => events.filter((e) => e.type === 'notice').map((e) => e.text)) };
}

test('no system prompt, kept then refused: a new session, given the conversation so far and not the refused text; the run is told', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }] });
  const { said, prompts, notices } = await twoClaims(t, recipe, ['d1'], []);
  assert.match(prompts[0], new RegExp(KEPT), 'setup: the first session was given it');
  assert.equal(said.filter((e) => e.type === 'new').length, 2, 'a second session/new');
  assert.equal(said.filter((e) => e.type === 'load').length, 0, 'no load');
  assert.doesNotMatch(prompts[1], new RegExp(KEPT), 'the refused text is not in the new session');
  assert.match(prompts[1], /- user: go/, 'the conversation so far, as a note');
  assert.match(prompts[1], /Be brief\./, "this claim's instructions");
  assert.deepEqual(notices, [[], [SESSION_RESTARTED]]);
});

for (const [what, first, second] of [['refused then kept', [], ['d1']], ['kept at both claims', ['d1'], ['d1']], ['nothing to withdraw', [], []]]) test(`no system prompt, ${what}: the session is loaded`, async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }] });
  const { said, notices } = await twoClaims(t, recipe, first, second);
  assert.equal(said.filter((e) => e.type === 'new').length, 1);
  assert.equal(said.filter((e) => e.type === 'load').length, 1);
  assert.deepEqual(notices, [[], []]);
});

test('a system prompt of its own, kept then refused: the session is loaded, given this claim\'s system prompt (unchanged)', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }], systemPrompt: true });
  const { said, prompts, notices } = await twoClaims(t, recipe, ['d1'], []);
  assert.equal(said.filter((e) => e.type === 'new').length, 1);
  assert.equal(said.filter((e) => e.type === 'load').length, 1);
  assert.ok(prompts.every((text) => !text.includes(KEPT)), 'never in a prompt: it went as the system prompt');
  assert.deepEqual(notices, [[], []]);
});
