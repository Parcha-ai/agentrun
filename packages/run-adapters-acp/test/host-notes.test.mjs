// The host's notes to the model (SessionIO.hostNotes) on an ACP agent: each a block of its own before the message, said
// once, held by the session's records as the host's, and given to the conversation that stands in for a lost one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acpAdapter } from '@parcha/agentrun-harness-acp';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { fakeEvents, fakeRecipe, openSession, scratch, transcript } from './helpers.mjs';

const WORDS = "AgentRun server note: your computer was replaced.";
const NOTE = `<system-reminder>${WORDS}</system-reminder>`;

/** What the host has to say: `words` until a session was told them. */
function host(...words) {
  const told = [];
  return { told, notes: { due: () => words.filter((one) => !told.includes(one)), told: async (said) => void told.push(...said) } };
}
/** An adapter whose sessions are given `notes`. */
const adapterWith = (recipe, notes) => {
  const { countFile: _, ...plain } = recipe;
  const made = acpAdapter({ recipe: plain, sessionsDir: `${scratch()}/sessions` });
  return { ...made, open: (spec, io) => made.open(spec, { ...io, hostNotes: notes }) };
};

test('a note goes before the message as a block of its own, once, and the records hold it as the host said it', { timeout: 60_000 }, async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }] });
  const { told, notes } = host(WORDS);
  const { session, store } = await openSession(t, recipe, { adapter: adapterWith(recipe, notes) });
  for (const said of ['first', 'second']) {
    await session.send(said);
    assert.equal((await session.turnEnd()).status, 'completed');
  }
  assert.deepEqual(told, [WORDS]);
  const prompts = fakeEvents(recipe).filter((event) => event.type === 'prompt').map((event) => event.text);
  assert.deepEqual(prompts.map((blocks) => blocks.filter((block) => block.includes(WORDS) || block === 'first' || block === 'second')), [[NOTE, 'first'], ['second']], JSON.stringify(prompts));
  const users = (await transcript(store)).filter((entry) => entry.type === 'message' && entry.role === 'user');
  assert.deepEqual(users.map((entry) => [entry.text, entry.synthetic]), [[WORDS, 'host']], "the host's words, marked as its own");
});

test('an agent that cannot load its session is given the note with the conversation so far, once', { timeout: 60_000 }, async (t) => {
  const store = memorySessionStore();
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'one' }, { say: 'two' }], load: false });
  const { notes } = host(WORDS);
  const first = await openSession(t, recipe, { store, adapter: adapterWith(recipe, notes) });
  await first.session.send('first');
  assert.equal((await first.session.turnEnd()).status, 'completed');
  await first.session.close();
  const second = await openSession(t, recipe, { store, adapter: adapterWith(recipe, notes) });
  await second.session.send('second');
  assert.equal((await second.session.turnEnd()).status, 'completed');
  const last = fakeEvents(recipe).filter((event) => event.type === 'prompt').at(-1).text;
  assert.equal(last.join('\n').split(WORDS).length - 1, 1, JSON.stringify(last));
  assert.equal(last.at(-1), 'second', JSON.stringify(last));
});
