// A runner that is gone leaves the session's log as it stood after any one of its writes. The next runner, on a machine of
// its own, goes on from there with the person's message: every line of a thread is in its place, and a call that may have
// run is not made again. The actual pinned Codex, its model a scripted fetch: no key, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CLASSIC, CODE, kept, lookupBy, ROOT, skip, spawn, until, words, world } from './children-world.mjs';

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

const command = (model) => model === CODE
  ? { type: 'custom_tool_call', name: 'exec', call_id: 'cmd', input: 'text(await tools.bash({ command: "go" }))' }
  : { type: 'function_call', name: 'bash', call_id: 'cmd', arguments: JSON.stringify({ command: 'go' }) };

function bashWorld(t, model, replay, script, hold = false) {
  const ran = [];
  const bash = {
    name: 'bash', description: 'Run a command.', replay,
    inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
    call: async (args, { signal, callId }) => {
      ran.push(callId);
      if (hold && !signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return { text: 'done' };
    },
  };
  return { w: world(t, model, script, { tools: [bash], subagents: false }), ran };
}

async function resumeCommand(t, model, replay, { log, ran }, id, at) {
  const { w, ran: again } = bashWorld(t, model, replay, () => [words('done')]);
  await (await w.store.open('s1')).append(log);
  const effect = [...foldSession('s1', log).effects.values()].find((e) => e.name === 'tool.bash');
  const call = command(model);
  if (ran || effect) {
    assert.ok((await kept(w)).some((item) => item?.type === call.type && item.name === call.name && item.call_id === call.call_id), `${at}: missing call line`);
    assert.equal(effect?.key, `tool:${id}`, `${at}: missing start`);
    assert.equal(effect.replay, replay, at);
  }
  const session = await w.open_();
  await session.send('and now?');
  const end = await session.turnEnd();
  await session.close();
  assert.equal(end.status, 'completed', at);
  if (ran || effect) assert.deepEqual(again, [], at);
  const input = w.bodies.at(-1)?.body.input;
  assert.match(JSON.stringify(input), /and now\?/, at);
  if (effect?.status !== 'running') return false;

  const output = input.find((item) => item.call_id === call.call_id && item.type === `${call.type}_output`);
  const told = JSON.stringify(output?.output ?? '');
  if (replay === 'safe') {
    assert.match(told, /bash was started and did not report a result\. It is safe to repeat/, at);
  } else {
    if (model === CODE) {
      assert.match(told, /bash was started and did not report a result, so it may have taken effect: check before calling it again/, at);
    } else {
      const note = input.filter((item) => item.role === 'developer').flatMap((item) => item.content ?? [])
        .find((part) => part.text?.includes('bash, call cmd:'))?.text ?? '';
      assert.match(note, /bash, call cmd: interrupted before it reported a result\. It is not safe to repeat, and it may have taken effect/, at);
      assert.match(note, /Check the actual state before repeating anything that may have taken effect/, at);
    }
    for (const { body } of w.bodies) assert.doesNotMatch(JSON.stringify(body.input), /not executed|(?<!not )safe to repeat/i, at);
  }
  return true;
}

for (const [model, replay] of [[CLASSIC, 'never'], [CODE, 'never'], [CODE, 'safe']]) {
  test(`a main thread bash call after any write on ${model}, replay ${replay}`, { skip, timeout: 180_000 }, async (t) => {
    const cuts = [];
    const { w, ran } = bashWorld(t, model, replay, (_, k) => [k ? words('done') : command(model)]);
    w.writer = (writer) => ({ ...writer, append: async (records) => {
      const answer = await writer.append(records);
      cuts.push({ log: structuredClone(await w.store.read('s1')), ran: ran.length });
      return answer;
    } });
    const session = await w.open_();
    await session.send('go');
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
    assert.equal(ran.length, 1);
    assert.ok(cuts.some((cut) => cut.ran), 'no write after bash ran');
    let open = 0;
    const left = [...cuts.entries()];
    await Promise.all([1, 2, 3, 4].map(async () => {
      while (left.length) {
        const [at, cut] = left.shift();
        if (await resumeCommand(t, model, replay, cut, ran[0], `cut ${at} of ${cuts.length}`)) open++;
      }
    }));
    assert.ok(open, `no start without a result in ${cuts.length} writes`);
  });
}

test('a main thread bash call still running at interrupt, every write from then on refused', { skip, timeout: 60_000 }, async (t) => {
  const { w, ran } = bashWorld(t, CLASSIC, 'never', () => [command(CLASSIC)], true);
  let stopped = false;
  let refused = 0;
  w.writer = (writer) => ({ ...writer, append: async (records) => {
    if (!stopped) return writer.append(records);
    refused++;
    throw new Error('the log is away');
  } });
  const session = await w.open_();
  await session.send('go');
  await until(() => ran.length);
  stopped = true;
  await session.interrupt();
  await session.turnEnd();
  await session.close();
  assert.ok(refused > 0);
  assert.equal(ran.length, 1);
  assert.ok(await resumeCommand(t, CLASSIC, 'never', { log: await w.store.read('s1'), ran: ran.length }, ran[0], 'at interrupt'));
});
