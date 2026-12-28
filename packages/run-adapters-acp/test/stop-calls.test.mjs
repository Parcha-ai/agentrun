// A stop from a client ends the agent's request and leaves the turn open, for what is sent next to go on in. A call it had
// not begun is answered as stopped first (stopCalls), so neither what is sent next nor a later start runs it.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { fakeEvents, fakeRecipe, openSession, scratch, streamRecords, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);

for (const after of ['the next message', 'a start of its own']) {
  test(`a call that waited for its approval at the stop is not run after ${after}`, async (t) => {
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'write' }, { say: 'done' }], keepMcpOnCancel: true, askMcp: false, http: true, load: true });
    const [store, sessionsDir, ran] = [memorySessionStore(), scratch(), []];
    const write = { name: 'write', description: 'Write.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => (ran.push('write'), { text: 'written' }) };
    let asked = 0;
    const gate = async () => ((asked += 1) === 1 ? { park: true } : 'allow');
    const first = await openSession(t, recipe, { store, sessionsDir, tools: [write], gate });
    await first.session.send('go');
    await until(async () => asked === 1 && (await streamRecords(store, 'acp.call')).length === 1, 'the call to wait for its approval');
    await first.session.interrupt();
    assert.equal((await first.session.turnEnd()).status, 'interrupted');
    await first.session.stopCalls();
    const [, answer] = await streamRecords(store, 'acp.call');
    assert.deepEqual([answer.type, answer.isError, answer.text.includes('not run: the turn was stopped before this call ran')], ['answered', true, true]);
    if (after === 'the next message') {
      await first.session.send('go on');
      await first.session.turnEnd();
    } else {
      await first.session.close();
      const second = await openSession(t, recipe, { store, sessionsDir, tools: [write], gate });
      if (second.session.state === 'open_turn') await second.session.recover();
      await second.session.turnEnd();
    }
    assert.deepEqual(ran, []);
    const told = fakeEvents(recipe).filter((one) => one.type === 'prompt').at(-1).text.join('\n');
    assert.equal(told.split('not run: the turn was stopped before this call ran').length - 1, 1, `the agent is told so once: ${told}`);
    assert.match(told, /- write\(\{\}\), call \S+: stopped with the turn\. Its answer:/);
  });
}
