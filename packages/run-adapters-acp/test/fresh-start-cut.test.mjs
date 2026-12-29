// A new agent session that carries a run's conversation gets it in its first prompt. When that prompt is cut (the start
// ends before it, the runner is lost in it, a stop), the session never heard the conversation: it is not loaded, and the
// next start gives another new session the conversation once. A prompt that ended leaves a session that is loaded.
import assert from 'node:assert/strict';
import { truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { fakeEvents, fakeRecipe, openSession, patchFs, resolvedRecords, scratch, until } from './helpers.mjs';
import { MAX_STATE_FILE, STATE_BUDGET, stateDropped } from '../dist/state.js';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const OK = Array.from({ length: 9 }, (_, i) => ({ say: `answer ${i}` }));
// A new session told an answer goes on after it: each step of the script hangs.
const HANGS = Array.from({ length: 4 }, () => ({ hang: true }));

/** Why the second start opens a new session: what the first claim's recipe and spec are. */
const WAYS = {
  'its state given up': { fake: { grow: { bytes: STATE_BUDGET } } },
  'its load refused': { recipe: { state: [] } },
  'an instruction withdrawn': { withdrawable: ['d1'] },
};

for (const [way, first] of Object.entries(WAYS)) for (const cut of ['the model refused before the first prompt', 'the runner lost in the first prompt', 'a stop in the first prompt', 'the copy after the first prompt failed', 'no cut']) {
  test(`a new session given the conversation (${way}), ${cut}: each later message has the conversation once`, async (t) => {
    const dir = scratch();
    const countFile = join(dir, 'events.jsonl');
    const store = memorySessionStore();
    const claim = (fake = {}, recipe = {}, withdrawable = []) => openSession(t, fakeRecipe(dir, { script: OK, models: [{ modelId: 'm', name: 'm' }], countFile, ...fake }, { model: 'm', ...recipe }), { store, system: ['Be brief.'], spec: { withdrawable } });
    const say = async (session, words) => {
      await session.send(words);
      const end = await session.turnEnd();
      await session.close();
      return end;
    };
    const events = () => fakeEvents({ countFile });
    const opened = () => events().filter((e) => e.type === 'new' || e.type === 'load').at(-1).type;
    const times = (words) => events().filter((e) => e.type === 'prompt').at(-1).text.join('\n').split(words).length - 1;

    assert.equal((await say((await claim(first.fake, first.recipe, first.withdrawable)).session, 'say heron')).status, 'completed');
    assert.equal(stateDropped(await resolvedRecords(store, 'acp.state')), way === 'its state given up');

    let cutOpen = false;
    if (cut === 'the model refused before the first prompt') {
      const before = events().filter((e) => e.type === 'prompt').length;
      const { session } = await claim({}, { model: 'another' });
      assert.equal((await say(session, 'say egret')).status, 'failed');
      assert.equal(events().filter((e) => e.type === 'prompt').length, before, 'nothing was prompted');
    } else if (cut === 'the runner lost in the first prompt') {
      const { session, stop } = await claim({ script: HANGS });
      await session.send('say egret');
      await until(() => events().some((e) => e.type === 'hang'), 'the prompt');
      stop(new Error('the runner died'));
      await session.turnEnd().catch(() => undefined);
      cutOpen = true;
    } else if (cut === 'a stop in the first prompt') {
      const { session } = await claim({ script: HANGS });
      await session.send('say egret');
      await until(() => events().some((e) => e.type === 'hang'), 'the prompt');
      await session.interrupt();
      await session.close();
      cutOpen = true;
    } else {
      const { session } = await claim();
      let broken = cut === 'the copy after the first prompt failed';
      patchFs(t, 'readdirSync', (readdir) => (path, ...rest) => {
        if (broken && String(path).includes('.fake-acp') && events().at(-1).type !== 'new') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return readdir(path, ...rest);
      });
      assert.equal((await say(session, 'say egret')).status, 'completed');
      broken = false;
    }
    assert.equal(opened(), 'new', 'setup: the second start opened a new session');

    if (cutOpen) {
      const { session } = await claim();
      if (session.state === 'open_turn') {
        await session.recover();
        const end = await session.turnEnd();
        assert.equal(end.status, 'completed', end.error);
        assert.deepEqual([opened(), times('say heron'), times('say egret')], ['new', 1, 1], 'the cut message goes on, with the conversation');
      }
      await session.close();
    }
    const whole = cut === 'no cut' || cutOpen;
    const { session } = await claim();
    const end = await say(session, 'say stork');
    assert.equal(end.status, 'completed', end.error);
    assert.deepEqual([opened(), times('say heron'), times('say stork')], whole ? ['load', 0, 1] : ['new', 1, 1]);
    assert.equal((await say((await claim()).session, 'say crane')).status, 'completed');
    assert.deepEqual([opened(), times('say heron'), times('say stork'), times('say crane')], ['load', 0, 0, 1], 'and then its session is loaded');
  });
}

test('a file too large to copy among the sessions at every start: no session is kept, and each message is asked once, told the conversation', async (t) => {
  const dir = scratch();
  const countFile = join(dir, 'events.jsonl');
  const store = memorySessionStore();
  // Beside the agent's own store, which is copied: its state folder has it from before the agent runs.
  const beforeStart = async (command, { home }) => {
    writeFileSync(join(home, '.large'), '');
    truncateSync(join(home, '.large'), MAX_STATE_FILE + 1);
  };
  const say = async (words) => {
    const past = fakeEvents({ countFile }).length;
    const { session } = await openSession(t, fakeRecipe(dir, { script: OK, countFile }, { state: ['.fake-acp', '.large'] }), { store, options: { beforeStart } });
    await session.send(words);
    const end = await session.turnEnd();
    await session.close();
    assert.equal(end.status, 'completed', end.error);
    const [start, prompt, ...more] = fakeEvents({ countFile }).slice(past).filter((e) => ['new', 'load', 'prompt'].includes(e.type));
    assert.deepEqual([start.type, prompt.type, more.length], ['new', 'prompt', 0], words);
    return ['heron', 'egret', 'stork', 'crane'].filter((word) => JSON.stringify(prompt.text).includes(word));
  };
  assert.deepEqual(await say('say heron'), ['heron']);
  assert.deepEqual(await say('say egret'), ['heron', 'egret']);
  assert.deepEqual(await say('say stork'), ['heron', 'egret', 'stork']);
  assert.deepEqual(await say('say crane'), ['heron', 'egret', 'stork', 'crane']);
});
