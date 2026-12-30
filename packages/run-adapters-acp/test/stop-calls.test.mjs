// A stop from a client ends the agent's request and leaves the turn open, for what is sent next to go on in. A call it had
// not begun is answered as stopped first (stopCalls), so neither what is sent next nor a later start runs it.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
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
    assert.match(told, /^\[Stopped\] The user stopped your previous turn/);
    assert.doesNotMatch(told, /the process running it stopped|carry on with the task/);
  });
}

test("a stopped call's arguments and answer are told cut where the host names, never inside a span of its finder", async (t) => {
  const VALUE = 'planted-value-0123456789-abcdefghijklmnopqrstuvwxyz-planted';
  const crosses = (text, at) => { const i = text.indexOf(VALUE); return i >= 0 && i < at && at < i + VALUE.length ? [i, i + VALUE.length] : undefined; };
  // The note quotes 300 characters of the arguments: that place is inside the value.
  const args = { text: `${'r'.repeat(262)}${VALUE}${'s'.repeat(400)}` };
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'write', args }, { say: 'done' }], keepMcpOnCancel: true, askMcp: false, http: true, load: true });
  const [store, sessionsDir] = [memorySessionStore(), scratch()];
  const write = { name: 'write', description: 'Write.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, replay: 'never', call: async () => ({ text: 'written' }) };
  let asked = 0;
  const { session } = await openSession(t, recipe, { store, sessionsDir, tools: [write], gate: async () => ((asked += 1) === 1 ? { park: true } : 'allow'), io: { crosses } });
  await session.send('go');
  await until(async () => asked === 1 && (await streamRecords(store, 'acp.call')).length === 1, 'the call to wait for its approval');
  await session.interrupt();
  await session.turnEnd();
  await session.stopCalls();
  await session.send('go on');
  await session.turnEnd();
  const told = fakeEvents(recipe).filter((one) => one.type === 'prompt').at(-1).text.join('\n');
  assert.match(told, /- write\(\{"text":"r{200,}/);
  for (let i = 0; i + 12 <= VALUE.length; i += 1) assert.equal(told.includes(VALUE.slice(i, i + 12)), false, `${VALUE.slice(i, i + 12)}: ${told.slice(0, 900)}`);
});

test('after a stop the agent is told the user stopped its turn, not that a process was lost; one lost later in that turn is told as lost', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'look' }, { call: 'wait' }, { call: 'look' }, { call: 'wait' }, { say: 'done' }], keepMcpOnCancel: true, askMcp: false, http: true, load: true });
  const [store, sessionsDir] = [memorySessionStore(), scratch()];
  const look = { name: 'look', description: 'Look.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: 'two herons' }) };
  let waits = 0;
  const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: (_args, { signal }) => new Promise((_, reject) => (waits += 1, signal.addEventListener('abort', () => reject(new Error('cut')), { once: true }))) };
  const lastPrompt = () => fakeEvents(recipe).filter((one) => one.type === 'prompt').at(-1).text.join('\n');
  const prompts = () => fakeEvents(recipe).filter((one) => one.type === 'prompt').length;
  const { session } = await openSession(t, recipe, { store, sessionsDir, tools: [look, wait] });
  await session.send('tell the whole story');
  await until(() => waits === 1, 'the turn to be at work');
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, 'interrupted');
  await session.stopCalls();
  assert.equal(session.state, 'open_turn');
  await session.send('only its end');
  await until(() => prompts() === 2, 'the next message to be sent');
  const told = lastPrompt();
  assert.match(told, /^\[Stopped\] The user stopped your previous turn/);
  assert.match(told, /> tell the whole story\n[^]*- look\(\{\}\), call \S+: completed\. Its result:\n {4}two herons\n[^]*Do not go on with that turn unless the user asks you to[^]*New messages since then:\n> only its end/);
  assert.doesNotMatch(told, /the process running it stopped|carry on with the task/);
  await until(() => waits === 2, 'the next turn to be at work');
  await session.close();
  const second = await openSession(t, recipe, { store, sessionsDir, tools: [look, wait] });
  assert.equal(second.session.state, 'open_turn');
  await second.session.recover();
  await until(() => prompts() === 3, 'the lost turn to be sent again');
  assert.match(lastPrompt(), /^\[Recovery\] Your previous turn was interrupted: the process running it stopped/);
  assert.match(lastPrompt(), /carry on with the task/);
});

test('a message the agent was never sent is over with its stop: the next message carries its words, once, and it has no turn of its own', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }], load: true });
  const { session } = await openSession(t, recipe, { store: memorySessionStore(), sessionsDir: scratch(), tools: [] });
  await session.send('count the herons');
  await session.interrupt();
  await session.turnEnd();
  const prompts = () => fakeEvents(recipe).filter((one) => one.type === 'prompt').map((one) => one.text.join('\n'));
  assert.deepEqual(prompts(), []);
  if (session.state === 'open_turn') await session.stopCalls();
  assert.equal(session.state, 'idle');
  await session.send('and the storks');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.equal(prompts().length, 1);
  assert.equal(prompts()[0].split('count the herons').length - 1, 1, prompts()[0]);
  assert.match(prompts()[0], /and the storks$/);
});

for (const load of [true, false]) {
  test(`a stop with a second message waiting: the turn stays open, and the agent is told of the call that was done and gets that message once, in ${load ? 'the session it had' : 'a new session'}`, async (t) => {
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'mail' }, { call: 'wait' }, { say: 'done' }], keepMcpOnCancel: true, askMcp: false, http: true, load });
    const [store, sessionsDir] = [memorySessionStore(), scratch()];
    let waits = 0;
    const mail = { name: 'mail', description: 'Mail.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: 'sent to the keeper' }) };
    const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: (_args, { signal }) => new Promise((_, reject) => (waits += 1, signal.addEventListener('abort', () => reject(new Error('cut')), { once: true }))) };
    const first = await openSession(t, recipe, { store, sessionsDir, tools: [mail, wait] });
    await first.session.send('mail the keeper');
    await until(() => waits === 1, 'the turn to be at work');
    await first.session.interrupt();
    await first.session.turnEnd();
    await first.session.close();
    // A message sent during the turn waits for its end: it was in the log when the process went.
    const drive = await openDrive({ writer: await store.open('s1'), signal: new AbortController().signal });
    await drive.submit({ id: 'waiting', kind: 'prompt', text: 'then the storks' });
    const { session } = await openSession(t, recipe, { store, sessionsDir, tools: [mail, wait] });
    await session.stopCalls();
    assert.equal(session.state, 'open_turn');
    await session.send('only the count');
    const prompts = () => fakeEvents(recipe).filter((one) => one.type === 'prompt').map((one) => one.text.join('\n'));
    await until(() => prompts().length === 2, 'the next message to be sent');
    const told = prompts()[1];
    assert.match(told, /\[Stopped\] The user stopped your previous turn/);
    assert.match(told, /- mail\(\{\}\), call \S+: completed\. Its result:\n {4}sent to the keeper/);
    assert.match(told, /New messages since then:\n> then the storks\n> only the count$/);
    assert.equal(told.split('then the storks').length - 1, 1, told);
  });
}
