// An agent that ends by itself before anything was asked of its model: the person is told that plainly, and the log has
// the code, the exit and the agent's own words. Wherever something was asked, or may have been, or the requests are not
// counted, or the program never ran, the failure says what is known, as before.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { ACP_CODES } from '@parcha/agentrun-harness-acp';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { FAKE, fakeEvents, fakeRecipe, openSession, scratch, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const PLAIN = 'the fake ACP agent stopped by itself before it could start. Nothing was sent to the model. Try again.';
const EXITED = new RegExp(`^${ACP_CODES.agentExited}: the agent ended during `);
const WORDS = 'cannot read its settings';

/** Claims of one session. `asks`: its proxy asks for a model request as it starts. */
function sessions(t, { asks = false, billing = { kind: 'proxy' } } = {}) {
  const dir = scratch();
  const store = memorySessionStore();
  const logs = [];
  let asked = 0;
  const models = { beforeRequest: async () => ({ turn: asked++ }), afterRequest: async () => {} };
  const proxy = async ({ models: hooks }) => {
    if (asks) await hooks.afterRequest(await hooks.beforeRequest({ model: 'm' }), {});
    return { env: {}, close: async () => {} };
  };
  const open = async (fake, recipe = {}) => {
    const made = fakeRecipe(dir, { script: [{ say: 'never' }], ...fake }, { billing, ...recipe });
    const opened = await openSession(t, made, { store, models, sessionsDir: join(dir, 'sessions'), options: { log: (message, fields) => logs.push({ message, ...fields }), ...(billing.kind === 'proxy' ? { proxy } : {}) } });
    return { ...opened, seen: (type) => fakeEvents(made).filter((event) => event.type === type).length, say: async (words) => (await opened.session.send(words), opened.session.turnEnd()) };
  };
  return { open, early: () => logs.filter(({ message }) => message === 'acp: the agent ended before any request to its model'), ends: () => logs.filter(({ message }) => message === 'acp: the agent ended by itself').map(({ status }) => status), asked: () => asked };
}

const ENDS = [
  ['as it opens', { failNew: WORDS }, 'session/new', 'exit status 1', WORDS],
  ['on its first message', { script: [{ die: true }] }, 'the turn', 'signal SIGKILL', undefined],
];

for (const [when, fake, during, status, said] of ENDS) {
  test(`an agent that ends ${when}, nothing asked of its model: the person is told so, and the log says how it ended`, async (t) => {
    const { open, early, ends, asked } = sessions(t);
    const end = await (await open(fake)).say('go');
    assert.deepEqual([end.status, end.error, asked()], ['failed', PLAIN, 0]);
    assert.deepEqual(ends(), [status]);
    assert.equal(early().length, 1);
    assert.deepEqual([early()[0].code, early()[0].during], [ACP_CODES.agentExited, during]);
    if (said) assert.match(early()[0].said, new RegExp(said));
  });

  for (const [what, more] of [['a request was asked for', { asks: true }], ['requests are not counted', { billing: { kind: 'plan', maxTurns: 50, maxToolCalls: 50 } }]])
    test(`one that ends ${when} where ${what} is not said to have sent nothing`, async (t) => {
      const { open, early } = sessions(t, more);
      const end = await (await open(fake)).say('go');
      assert.equal(end.status, 'failed');
      assert.match(end.error, EXITED);
      assert.equal(early().length, 0);
    });

  test(`one that ends ${when} as a turn goes on is not said to have sent nothing: the process before it may have`, async (t) => {
    const { open, early } = sessions(t);
    const first = await open({ script: [{ hang: true }] });
    await first.session.send('go');
    await until(() => first.seen('prompt') === 1, 'the first prompt');
    first.stop(new Error('the runner is lost'));
    await first.session.close().catch(() => {});
    const { session } = await open({ ...fake, load: false });
    assert.equal(session.state, 'open_turn');
    await session.recover();
    const end = await session.turnEnd();
    assert.equal(end.status, 'failed');
    assert.match(end.error, EXITED);
    assert.equal(early().length, 0);
  });
}

test('the next message after such an end goes on as ever', async (t) => {
  const { open } = sessions(t);
  const first = await open({ failNew: WORDS });
  assert.equal((await first.say('go')).error, PLAIN);
  await first.session.close();
  const end = await (await open({ script: [{ say: 'here' }] })).say('again');
  assert.deepEqual([end.status, end.error], ['completed', undefined]);
});

test('a program that never started is named as such, with the reason: trying again does not mend it', async (t) => {
  const { open, early } = sessions(t);
  const end = await (await open({}, { command: join(scratch(), 'no-such-program') })).say('go');
  assert.equal(end.status, 'failed');
  assert.match(end.error, new RegExp(`${EXITED.source}initialize: .*no-such-program`));
  assert.equal(early().length, 0);
});

// With its own tools refused, an agent's process is looked for once it has answered: one that has ended by then is not
// there to find, whether its launch could name it or not (behind a launcher that runs another program it never can).
for (const [how, launcher] of [['', false], [' behind a launcher', true]])
  nodeTest(`an agent${how} that ends right after its first answer, its own tools refused, is told as any early end, and the next message goes on`, { timeout: 60_000, skip: process.platform !== 'linux' && 'reads /proc (Linux)' }, async (t) => {
    const { open, early, ends } = sessions(t);
    const path = join(scratch(), 'launch.sh');
    writeFileSync(path, `#!/bin/sh\nshift\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o700 });
    const refused = { ownTools: 'refused' };
    const first = await open({ dieInit: true, style: 'antigravity' }, { ...refused, ...(launcher ? { command: path } : {}) });
    const end = await first.say('go');
    assert.deepEqual([end.status, end.error], ['failed', PLAIN]);
    assert.deepEqual(ends(), ['signal SIGKILL']);
    assert.deepEqual(early().map(({ code }) => code), [ACP_CODES.agentExited]);
    assert.equal(first.seen('new'), 0, 'no session was opened');
    await first.session.close();
    const next = await (await open({ script: [{ say: 'here' }], style: 'antigravity' }, refused)).say('again');
    assert.deepEqual([next.status, next.error], ['completed', undefined]);
  });
