// A tool call whose input came broken off, under the real programs (AGENTRUN_TEST_GROK, AGENTRUN_TEST_MUSE; unset, their
// rows skip), against a fake origin: it never runs, the model is told so and may send it again, five answers at most.
// Written for AgentRun. No real model. No network, loopback up, as failing-step-binary.test.mjs says.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { GROK_UNREAD, GROK_UNREAD_AGAIN, grokAdapter, museAdapter, STEP_CALLS_UNREAD, STEP_FAILED_CODE } from '@parcha/agentrun-harness-acp';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { answerEvents, fakeResponses } from './fake-responses.mjs';
import { openSession, scratch, until } from './helpers.mjs';

const KEY = 'provider-key-no-agent-holds';
const { AGENTRUN_TEST_MUSE: MUSE, AGENTRUN_TEST_GROK: GROK } = process.env;
const common = () => ({ price: () => 0.001, sessionsDir: join(scratch(), 'sessions'), env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } });
/** Grok 2.0.25 ends its turn itself at this many in a row. */
const GROK_ENDS = 3;
const COMMAND = 'python3 -m http.server 8000 > "/tmp/a log" 2>&1 &';

/** An Anthropic answer of tool calls, each its input as written, the counts as `usage` has them at the start or the end. */
const answer = (id, inputs, atEnd = false) => ({
  events: [
    { type: 'message_start', message: { id: `m${id}`, type: 'message', role: 'assistant', model: 'grok-4.7', content: [], usage: { input_tokens: atEnd ? 0 : 1000, output_tokens: 0 } } },
    ...inputs.flatMap((input, index) => [
      { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `call_${id}_${index}`, name: 'CallMcpTool', input: {} } },
      ...(input.match(/[^]{1,40}/g) ?? []).map((partial_json) => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })),
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { ...(atEnd ? { input_tokens: 1000 } : {}), output_tokens: 100 } },
    { type: 'message_stop' },
  ],
});

/** A session of Grok, its model answering the nth step as `plan(n, call)` says, `call(command)` the input of a whole call. */
const grok = async (t, plan, { store = memorySessionStore(), more = [] } = {}) => {
  const [ran, bodies, booked, logs] = [[], [], [], []];
  let server;
  const call = (command) => JSON.stringify({ server, toolName: 'shell', description: 'Run it', arguments: { command } });
  const origin = await fakeAnthropic({
    step: (body) => {
      if (body.tools?.some((tool) => tool.name === 'CallMcpTool') !== true) return { text: 'ASIDE' };
      server ??= /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*shell/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
      bodies.push(body);
      return plan(bodies.length, call, server);
    },
  });
  t.after(() => origin.close());
  const shell = { name: 'shell', description: 'Run a command.', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }, replay: 'never', call: async ({ command }) => (ran.push(command), { text: 'STARTED' }) };
  const adapter = grokAdapter({ binary: join(GROK, 'grok'), runtime: join(GROK, 'runtime'), model: 'grok-4.7', provider: { origin: origin.url, credential: () => KEY }, ...common(), log: (message, fields) => logs.push(JSON.stringify([message, fields])) });
  const { session, events } = await openSession(t, undefined, { adapter, store, models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async (...args) => void booked.push(args) }, tools: [shell, ...more], gate: async () => 'allow' });
  const say = async (text) => (await session.send(text), session.turnEnd());
  return { say, ran, bodies, booked, logs, events, session };
};
const resultsOf = (body) => body.messages.filter((m) => m.role === 'user').flatMap((m) => m.content).filter((b) => b.type === 'tool_result').map((b) => (typeof b.content === 'string' ? b.content : b.content.map((c) => c.text).join('')));
const test = (name, title, fn) => nodeTest(`${name}: ${title}`, { skip: { Grok: GROK, Muse: MUSE }[name] ? false : `${name} is not installed here`, timeout: 180_000 }, fn);

for (const atEnd of [false, true]) {
  test('Grok', `a call that came broken off never runs, and the whole one sent after it runs once (counts ${atEnd ? 'last' : 'first'})`, async (t) => {
    const { say, ran, bodies, booked, logs } = await grok(t, (n, call) => (n === 1 ? answer(n, [call(COMMAND).slice(0, -4)], atEnd) : n === 2 ? answer(n, [call(COMMAND)], atEnd) : { text: 'DONE' }));
    const end = await say('start the server');
    assert.deepEqual([end.status, ran, bodies.length, booked.length], ['completed', [COMMAND], 3, 3]);
    assert.deepEqual(resultsOf(bodies[1]), [GROK_UNREAD]);
    assert.deepEqual(resultsOf(bodies[2]).length, 2);
    assert.equal(JSON.stringify(bodies[2].messages.slice(0, bodies[1].messages.length)).replace(/,"cache_control":\{[^}]*\}/g, ''), JSON.stringify(bodies[1].messages).replace(/,"cache_control":\{[^}]*\}/g, ''), 'said the same in each later request');
    const line = logs.find((each) => each.includes('"unread"'));
    assert.ok(line, 'logged');
    assert.doesNotMatch(line, /http\.server|a log/, 'by its numbers alone');
  });
}

test('Grok', 'a call broken off beside a whole one: the whole one runs once, the other never', async (t) => {
  const { say, ran, bodies } = await grok(t, (n, call) => (n === 1 ? answer(n, [call('good'), call(COMMAND).slice(0, -4)]) : { text: 'DONE' }));
  const end = await say('start both');
  assert.deepEqual([end.status, ran], ['completed', ['good']]);
  const told = resultsOf(bodies[1]);
  assert.equal(told.length, 2);
  assert.deepEqual([told[0].includes('STARTED'), told[1]], [true, GROK_UNREAD]);
});

test('Grok', 'calls that always come broken off end the turn in words, and the next message is answered', async (t) => {
  const store = memorySessionStore();
  let fine = false;
  const plan = (n, call) => (fine ? { text: 'BACK' } : answer(n, [call(COMMAND).slice(0, -4)]));
  const one = await grok(t, plan, { store });
  const end = await one.say('start the server');
  t.diagnostic(`${end.status}: ${end.error}; ${one.bodies.length} requests; told ${JSON.stringify(resultsOf(one.bodies.at(-1)))}`);
  assert.deepEqual([end.status, end.error], ['failed', `${STEP_FAILED_CODE}: ${STEP_CALLS_UNREAD}`]);
  assert.deepEqual([one.ran, one.bodies.length, one.booked.length], [[], GROK_ENDS, GROK_ENDS]);
  assert.deepEqual(resultsOf(one.bodies.at(-1)), [GROK_UNREAD, GROK_UNREAD_AGAIN]);
  fine = true;
  assert.equal((await one.say('and now')).status, 'completed');
  t.diagnostic(`roles and blocks of the next request: ${JSON.stringify(one.bodies.at(-1).messages.slice(-3).map((m) => [m.role, m.content.map((b) => b.type)]))}`);
  await one.session.close();
});

test('Grok', 'a next message whose call comes broken off too has as many tries of its own', async (t) => {
  const { say, bodies, ran } = await grok(t, (n, call) => answer(n, [call(COMMAND).slice(0, -4)]));
  for (const n of [1, 2]) {
    assert.equal((await say(`message ${n}`)).status, 'failed');
    assert.equal(bodies.length, n * GROK_ENDS);
  }
  assert.deepEqual(ran, []);
});

for (const [how, cut] of [['inside its string', 5], ['before its last bracket', 1]]) {
  test('Muse', `a call that came broken off ${how} never runs`, async (t) => {
    const [ran, bodies, booked] = [[], [], []];
    const origin = await fakeResponses({
      step: (body, n) => {
        if (body.stream !== true) return { text: 'ASIDE' };
        bodies.push(body);
        if (bodies.length > 8 || JSON.stringify(body.input).includes('STARTED')) return { text: 'DONE' };
        const events = answerEvents(String(n), { call: `${body.tools[0].name}.launch`, args: { command: COMMAND } }, { usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 } } });
        if (bodies.length === 1) for (const event of events) for (const item of [event.item, ...(event.response?.output ?? [])]) if (item?.arguments) item.arguments = item.arguments.slice(0, -cut);
        if (bodies.length === 1) events[2].delta = events[2].delta.slice(0, -cut);
        return { events };
      },
    });
    t.after(() => origin.close());
    const shell = { name: 'launch', description: 'Run a command.', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }, replay: 'never', call: async ({ command }) => (ran.push(command), { text: 'STARTED' }) };
    const { session } = await openSession(t, undefined, { adapter: museAdapter({ binary: MUSE, model: 'muse-spark-1.3', provider: { origin: origin.url, credential: () => KEY }, ...common() }), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async (...args) => void booked.push(args) }, tools: [shell], gate: async () => 'allow' });
    await session.send('start the server');
    const end = await session.turnEnd();
    t.diagnostic(`${end.status} ${end.error ?? ''}; ${bodies.length} requests; ran ${JSON.stringify(ran)}; told ${JSON.stringify(bodies[1]?.input.slice(-2)).slice(-600)}; last ${JSON.stringify(bodies.at(-1).input.slice(-3)).slice(-900)}`);
    assert.deepEqual([end.status, ran], ['completed', [COMMAND]]);
  });
}

/** A tool that takes no fields: a call of it with no arguments at all is whole. */
const clock = (ran) => ({ name: 'clock', description: 'The time.', inputSchema: { type: 'object', properties: {} }, replay: 'read-only', call: async () => (ran.push('clock'), { text: 'NOON' }) });

for (const [how, given] of [['{}', { arguments: {} }], ['left out', {}]]) {
  test('Grok', `a call of a tool without fields, its arguments ${how}, is whole and runs once`, async (t) => {
    const ran = [];
    const { say, bodies } = await grok(t, (n, call, server) => (n === 1 ? answer(n, [JSON.stringify({ server, toolName: 'clock', description: 'The time', ...given })]) : { text: 'DONE' }), { more: [clock(ran)] });
    const end = await say('what time is it');
    t.diagnostic(`told ${JSON.stringify(resultsOf(bodies[1]))}`);
    assert.deepEqual([end.status, bodies.length, ran], ['completed', 2, ['clock']]);
    assert.match(resultsOf(bodies[1])[0], /NOON/);
  });
}

// Muse itself takes no arguments at all for a call it cannot read, and asks its model for it again: it never runs.
for (const [given, runs] of [['{}', ['clock']], ['', []]]) {
  test('Muse', `a call of a tool without fields, its arguments ${JSON.stringify(given)}, ${runs.length ? 'runs once' : 'is sent back to the model by Muse, unrun, and the turn goes on'}`, async (t) => {
    const [ran, bodies] = [[], []];
    const origin = await fakeResponses({
      step: (body, n) => {
        if (body.stream !== true) return { text: 'ASIDE' };
        bodies.push(body);
        if (bodies.length > 1) return { text: 'DONE' };
        const events = answerEvents(String(n), { call: `${body.tools[0].name}.clock`, args: {} }, { usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 } } });
        for (const event of events) for (const item of [event.item, ...(event.response?.output ?? [])]) if (item?.arguments) item.arguments = given;
        events[2].delta = given;
        return { events };
      },
    });
    t.after(() => origin.close());
    const { session } = await openSession(t, undefined, { adapter: museAdapter({ binary: MUSE, model: 'muse-spark-1.3', provider: { origin: origin.url, credential: () => KEY }, ...common() }), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, tools: [clock(ran)], gate: async () => 'allow' });
    await session.send('what time is it');
    const end = await session.turnEnd();
    t.diagnostic(`${end.status} ${end.error ?? ''}; ${bodies.length} requests; told ${JSON.stringify(bodies[1]?.input.slice(-1)).slice(-400)}`);
    assert.deepEqual([end.status, bodies.length, ran], ['completed', 2, runs]);
    if (!runs.length) assert.match(bodies[1].input.at(-1).output, /not executed/);
  });
}

for (const [how, each] of [['one call an answer', 1], ['two calls an answer', 2]]) {
  test('Muse', `calls without arguments Muse can read, ${how}, end the turn in words after five answers, and the next message is answered`, async (t) => {
    const [ran, bodies] = [[], []];
    let fine = false;
    const usage = { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 } };
    const origin = await fakeResponses({
      step: (body, n) => {
        if (body.stream !== true) return { text: 'ASIDE' };
        bodies.push(body);
        if (fine || !body.tools?.length) return { text: 'BACK' };
        const called = (id) => answerEvents(id, { call: `${body.tools[0].name}.clock`, args: {} }, { usage });
        const [first, ...more] = Array.from({ length: each }, (_, at) => called(`${n}${at}`));
        // The other answers' items go into the first one's, each at a place of its own.
        for (const [at, events] of more.entries()) {
          const own = events.filter((event) => event.output_index !== undefined).map((event) => ({ ...event, output_index: event.output_index + at + 1 }));
          const last = first.findIndex((event) => event.type === 'response.completed');
          first[last].response.output.push(...events.at(-1).response.output);
          first.splice(last, 0, ...own);
        }
        for (const event of first) {
          for (const item of [event.item, ...(event.response?.output ?? [])]) if (item?.arguments) item.arguments = '';
          if (event.type === 'response.function_call_arguments.delta') event.delta = '';
          if (event.type === 'response.function_call_arguments.done') event.arguments = '';
        }
        return { events: first };
      },
    });
    t.after(() => origin.close());
    const { session } = await openSession(t, undefined, { adapter: museAdapter({ binary: MUSE, model: 'muse-spark-1.3', provider: { origin: origin.url, credential: () => KEY }, ...common() }), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, tools: [clock(ran)], gate: async () => 'allow' });
    await session.send('what time is it');
    const end = await session.turnEnd();
    t.diagnostic(`${end.status}: ${end.error}; ${bodies.length} requests; calls and results of the last: ${JSON.stringify(bodies.at(-1).input.filter((item) => item.call_id).map((item) => [item.type, item.call_id]))}`);
    assert.deepEqual([end.status, end.error, bodies.length, ran], ['failed', `${STEP_FAILED_CODE}: ${STEP_CALLS_UNREAD}`, 5, []]);
    fine = true;
    await session.send('and now');
    const next = await session.turnEnd();
    assert.equal(next.status, 'completed', next.error);
    assert.equal(bodies.length, 6);
  });
}

/** A turn whose every answer holds a call that cannot be run, across the processes that go on with it: `lostAt`, the
 *  requests under way when a process is lost, `sumAt`, the ones whose answer fills the context. */
const across = async (t, name, { lostAt = [], sumAt = [] }) => {
  const [store, booked, sums, bodies] = [memorySessionStore(), [], [], []];
  let fine = false;
  let server;
  // Over what Muse takes for its window when nothing tells it a smaller one.
  const usageOf = (n) => (sumAt.includes(n) ? (name === 'Grok' ? 190_000 : 1_000_000) : 1_000);
  const plan = (n, bad) => (fine ? { text: 'BACK' } : lostAt.includes(n) ? (name === 'Grok' ? { events: [{ type: 'message_start', message: { id: `m${n}`, type: 'message', role: 'assistant', model: 'grok-4.7', content: [], usage: { input_tokens: 1_000, output_tokens: 0 } } }], open: new Promise(() => {}) } : { silent: true }) : bad());
  const origin = await (name === 'Grok'
    ? fakeAnthropic({
        step: (body) => {
          if (body.tools?.some((tool) => tool.name === 'CallMcpTool') !== true) return JSON.stringify(body).includes('summar') ? (sums.push(bodies.length), { text: 'The person asked for the time; no call was run yet.' }) : { text: 'ASIDE' };
          server ??= /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*clock/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
          bodies.push(body);
          const n = bodies.length;
          return plan(n, () => {
            const made = answer(n, [JSON.stringify({ server, toolName: 'clock', description: 'Look', arguments: {} }).slice(0, -3)]);
            made.events[0].message.usage.input_tokens = usageOf(n);
            return made;
          });
        },
      })
    : fakeResponses({
        step: (body, id) => {
          if (body.stream !== true || !body.tools?.length) return (sums.push(bodies.length), { text: 'The person asked for the time; no call was run yet.' });
          bodies.push(body);
          const n = bodies.length;
          return plan(n, () => {
            const events = answerEvents(id, { call: `${body.tools[0].name}.clock`, args: {} }, { usage: { input_tokens: usageOf(n), output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 } } });
            for (const event of events) {
              for (const item of [event.item, ...(event.response?.output ?? [])]) if (item?.arguments) item.arguments = '';
              if (event.type === 'response.function_call_arguments.delta') event.delta = '';
              if (event.type === 'response.function_call_arguments.done') event.arguments = '';
            }
            return { events };
          });
        },
      }));
  t.after(() => origin.close());
  const ran = [];
  const clock = { name: 'clock', description: 'Say the time.', inputSchema: { type: 'object', properties: {} }, replay: 'safe', call: async () => (ran.push(1), { text: 'NOON' }) };
  const made = common();
  const open = () => {
    const provider = { origin: origin.url, credential: () => KEY };
    const adapter = name === 'Grok' ? grokAdapter({ binary: join(GROK, 'grok'), runtime: join(GROK, 'runtime'), model: 'grok-4.7', provider, ...made }) : museAdapter({ binary: MUSE, model: 'muse-spark-1.3', provider, ...made });
    return openSession(t, undefined, { adapter, store, spec: { contextWindow: 128_000 }, tools: [clock], gate: async () => 'allow', models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async (...args) => void booked.push(args) } });
  };
  let { session, stop } = await open();
  await session.send('what time is it');
  let end = session.turnEnd();
  for (const at of lostAt) {
    await until(() => bodies.length >= at, `request ${at}`, 60_000);
    // Its answers so far are in the record.
    await new Promise((resolve) => setTimeout(resolve, 500));
    end.catch(() => {});
    stop(new Error('its runner is gone'));
    await session.close().catch(() => {});
    ({ session, stop } = await open());
    assert.equal(session.state, 'open_turn', JSON.stringify(await Promise.race([end, 0]).catch(String)));
    await session.recover();
    end = session.turnEnd();
  }
  const ended = await end;
  const sent = bodies.length;
  t.diagnostic(`${ended.status}: ${ended.error}; ${sent} requests and ${sums.length} summaries (after ${sums.join(', ')}), ${booked.length} booked`);
  assert.deepEqual([ended.status, ended.error, ran.length], ['failed', `${STEP_FAILED_CODE}: ${STEP_CALLS_UNREAD}`, 0]);
  assert.equal(booked.length, sent + sums.length, 'each booked once');
  fine = true;
  await session.send('and now');
  assert.deepEqual([(await session.turnEnd()).status, bodies.length], ['completed', sent + 1]);
  return { sent, sums: sums.length };
};
// Grok ends a turn itself on its third such answer in a row, each process on its own count.
const LOST = { Grok: [[3], [3, 5]], Muse: [[4], [2, 4]] };
for (const name of ['Grok', 'Muse']) {
  for (const lostAt of LOST[name]) test(name, `a turn whose calls never come whole asks five times in all, its process lost during request ${lostAt.join(' and ')}`, async (t) => {
    assert.deepEqual(await across(t, name, { lostAt }), { sent: 5, sums: 0 });
  });
  test(name, 'a turn whose calls never come whole asks five times in all, its conversation summed up in between', async (t) => {
    const { sent, sums } = await across(t, name, { sumAt: [2, 4] });
    assert.ok(sent <= 5, `${sent} requests`);
    assert.ok(sums >= 1, 'summed up');
  });
  test(name, 'a turn whose calls never come whole asks five times in all, summed up and its process lost', async (t) => {
    const { sent, sums } = await across(t, name, { sumAt: [2], lostAt: [name === 'Grok' ? 3 : 4] });
    assert.ok(sent <= 5, `${sent} requests`);
    assert.ok(sums >= 1, 'summed up');
  });
}
