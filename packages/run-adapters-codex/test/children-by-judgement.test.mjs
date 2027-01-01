// When Codex's own sub-agents may be started: what the actual pinned Codex tells its model. The model is a scripted fetch
// behind the local proxy; no provider credentials, external network or paid request.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DELEGATES_BY_JUDGEMENT } from '../dist/config.js';
import { binary, CLASSIC, CODE, outputs, ROOT, skip, spawn, until, words, world } from './children-world.mjs';

/** What each request was told about starting sub-agents, one per conversation. */
const told = (w) => new Map(w.bodies.map(({ who, body }) => [who, body.input.flatMap(({ content }) => (Array.isArray(content) ? content : [])).flatMap(({ text = '' }) => /<multi_agent_mode>([^]*?)<\/multi_agent_mode>/.exec(text)?.[1] ?? [])]));
const oneChild = async (t, model, more) => {
  const w = world(t, model, async (who, k) => (who === ROOT && k === 0 ? [spawn('child_a')] : [words('done')]), more);
  const session = await w.open_();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  return w;
};

for (const model of [CODE, CLASSIC, 'gpt-6.3-astra']) {
  for (const effort of [undefined, 'high']) {
    test(`${model} at ${effort ?? "its own"} effort: it may start sub-agents by its own judgement, and nothing says to wait until asked`, { skip, timeout: 60_000 }, async (t) => {
      const w = await oneChild(t, model, { effort });
      for (const [who, said] of told(w)) assert.deepEqual(said, [DELEGATES_BY_JUDGEMENT], who);
      assert.ok(told(w).size === 2, 'the main conversation and the one it started');
      if (effort) assert.ok(w.bodies.every(({ body }) => body.reasoning?.effort === effort), 'the effort asked for stays');
    });
  }
}

test("the words are the pinned Codex's own, those of its ultra effort", { skip }, () => {
  assert.ok(readFileSync(binary.path).includes(DELEGATES_BY_JUDGEMENT), 'a new Codex says it in other words: take those');
});

test('a session without sub-agents is told nothing about starting any', { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, CODE, async () => [words('done')], { subagents: null });
  const session = await w.open_();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual([...told(w).values()], [[]]);
});

for (const model of [CODE, 'gpt-6.3-astra']) {
  test(`${model}: the most at once counts for the whole session, a sub-agent's own sub-agents among them`, { skip, timeout: 60_000 }, async (t) => {
    const over = Promise.withResolvers();
    const w = world(t, model, async (who, k) => {
      if (who === ROOT) return [k === 0 ? spawn('child_a') : words(`main ${k}`)];
      if (who === `${ROOT}/child_a` && k === 0) return [spawn('one'), spawn('two'), spawn('three'), spawn('four')];
      if (who === `${ROOT}/child_a` && k === 1) over.resolve();
      else if (who !== `${ROOT}/child_a`) await over.promise;
      return [words('done')];
    }, { subagents: { maxThreads: 3 } });
    const session = await w.open_();
    await session.send('go');
    await until(() => w.bodies.some(({ who, body }) => who === `${ROOT}/child_a` && outputs(body).length === 4));
    const { input } = w.bodies.find(({ who, body }) => who === `${ROOT}/child_a` && outputs(body).length === 4).body;
    // Each of the four with its own answer: which two find a place is Codex's order, not the limit's.
    const answers = new Map(input.filter(({ type }) => type === 'function_call').map(({ call_id, arguments: args }) => [JSON.parse(args).task_name, JSON.stringify(input.find((item) => /_output$/.test(item.type) && item.call_id === call_id)?.output)]));
    assert.deepEqual([...answers.keys()].sort(), ['four', 'one', 'three', 'two']);
    const admitted = [...answers].filter(([, text]) => !/limit|slot|maximum/i.test(text)).map(([name]) => `${ROOT}/child_a/${name}`);
    assert.equal(admitted.length, 2, `it and two of its four are the three at once: ${[...answers.values()]}`);
    const ran = () => [...new Set(w.bodies.map(({ who }) => who))].sort();
    await until(() => admitted.every((who) => ran().includes(who)));
    assert.equal((await session.turnEnd()).status, 'completed');
    assert.deepEqual(ran(), [ROOT, `${ROOT}/child_a`, ...admitted].sort(), 'the refused two never ran');
  });
}

// Nothing of the host's is said to a Codex sub-agent apart: it has the session's own instructions, a fresh one too.
for (const model of [CODE, CLASSIC, 'gpt-6.3-astra']) {
  test(`${model}: a sub-agent is given the session's instructions, as the main conversation is`, { skip, timeout: 60_000 }, async (t) => {
    const w = await oneChild(t, model);
    const given = new Map(w.bodies.map(({ who, body }) => [who, JSON.stringify(body.input).includes('HOST RULES')]));
    assert.deepEqual([...given], [[ROOT, true], [`${ROOT}/child_a`, true]]);
  });
}
