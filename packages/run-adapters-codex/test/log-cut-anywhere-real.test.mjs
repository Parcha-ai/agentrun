// A runner that is gone leaves the session's log as it stood after any one of its writes. The next runner, on a machine of
// its own, goes on from there with the person's message: every line of a thread is in its place, and a call that may have
// run is not made again. The actual pinned Codex, its model a scripted fetch: no key, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CLASSIC, CODE, lookupBy, ROOT, skip, spawn, words, world } from './children-world.mjs';

const agent = `${ROOT}/one`;
const script = (model) => (who, k) => {
  if (k > 0) return [words(who === agent ? 'found it' : 'done')];
  return [who === agent ? lookupBy(model, 'x') : spawn('one')];
};

for (const model of [CLASSIC, CODE]) {
  test(`the next runner goes on from the log as it stood after any write, a sub-agent's call in it, on ${model}`, { skip, timeout: 180_000 }, async (t) => {
    const cuts = [];
    const first = world(t, model, script(model));
    first.writer = (writer) => ({ ...writer, append: async (records) => {
      const answer = await writer.append(records);
      cuts.push({ log: structuredClone(await first.store.read('s1')), ran: first.ran.length });
      return answer;
    } });
    const session = await first.open_();
    await session.send('go');
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
    assert.ok(cuts.length > 5, `${cuts.length} writes`);
    const wrong = [];
    const left = [...cuts.entries()];
    const goOn = async () => {
      const [at, { log, ran }] = left.shift();
      const store = memorySessionStore();
      await (await store.open('s1')).append(log);
      // Its model asks for nothing: a call that runs here is one the log had begun.
      const next = world(t, model, () => [words('done')]);
      next.store = store;
      const session = await next.open_();
      await session.send('and now?');
      const end = await session.turnEnd().catch((error) => ({ status: 'threw', error: error.message }));
      await session.close();
      if (end.status !== 'completed' || !JSON.stringify(next.bodies.at(-1)?.body.input ?? '').includes('and now?') || (ran > 0 && next.ran.length > 0)) wrong.push({ at, of: cuts.length, end, ran, again: next.ran.length });
    };
    await Promise.all([1, 2, 3, 4].map(async () => { while (left.length) await goOn(); }));
    assert.deepEqual(wrong, []);
  });
}
