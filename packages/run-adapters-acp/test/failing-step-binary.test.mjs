// A model that breaks off, answers nothing or is down, under the real programs (AGENTRUN_TEST_MUSE names Muse Code's
// binary, AGENTRUN_TEST_GROK a Grok Build install; unset, their rows skip), against a fake origin: what each asks again,
// what the person sees, and what the session and the next request keep of it. No real model. No network, loopback up:
//   unshare -rn sh -c 'ip link set lo up && AGENTRUN_TEST_MUSE=<binary> node --test test/failing-step-binary.test.mjs'
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { GROK_REFUSED_ENDED, grokAdapter, museAdapter, STEP_AGAIN, STEP_BROKE_OFF, STEP_BROKE_ONCE, STEP_FAILED, STEP_FAILED_CODE, STEP_LIMIT, STEP_LIMIT_CODE, STEP_TRIES_MOST, STEP_TURNED_AWAY, stepRefused } from '@parcha/agentrun-harness-acp';
import { contextNote, NOTE_UNFINISHED } from '../dist/harness.js';
import { MODEL_STALL_MS } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { defaultStep as callOnResponses, fakeResponses } from './fake-responses.mjs';
import { openSession, scratch, stateOf, transcript } from './helpers.mjs';

const KEY = 'provider-key-no-agent-holds';
const echo = { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, replay: 'never', call: async () => ({ text: 'ECHOED' }) };
const { AGENTRUN_TEST_MUSE: MUSE, AGENTRUN_TEST_GROK: GROK } = process.env;
const common = () => ({ price: () => 0.001, sessionsDir: join(scratch(), 'sessions'), env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } });
const stalledWords = (ms) => `the model sent nothing for ${Math.round(ms / 1000)} s, so the request was stopped. Try again in a few minutes`;
const refused = (status, type) => ({ refused: { status, error: { message: 'PROVIDER_WORDS', type } } });
const AGENTS = {
  Muse: {
    installed: MUSE,
    origin: fakeResponses,
    adapter: (origin, more) => museAdapter({ binary: MUSE, model: 'muse-spark-1.3', provider: { origin, credential: () => KEY }, ...common(), ...more }),
    isStep: (body) => body.stream === true,
    half: () => ({ text: 'HALF', broken: true }),
    empty: () => ({ raw: '' }),
    slow: (ms) => ({ text: 'HALF', slow: ms }),
    silent: (call) => ({ ...call, text: 'HALF', silent: true }),
    call: callOnResponses,
  },
  Grok: {
    installed: GROK,
    origin: fakeAnthropic,
    adapter: (origin, more) => grokAdapter({ binary: join(GROK, 'grok'), runtime: join(GROK, 'runtime'), model: 'grok-4.7', provider: { origin, credential: () => KEY }, ...common(), ...more }),
    isStep: (body) => body.tools !== undefined,
    half: () => ({
      events: [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'HALF' } },
      ],
      cut: true,
    }),
    empty: () => ({ pieces: [] }),
    slow: (ms) => {
      const [start, block, delta] = AGENTS.Grok.half().events;
      const written = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      // Words that differ: Grok leaves an answer that says one thing over and over.
      const said = (n) => written({ ...delta, delta: { type: 'text_delta', text: `${n === 0 ? 'HALF' : `line ${n} of ${n * 37 + 11}`}, ` } });
      return { pieces: [written(start) + written(block), ...Array.from({ length: ms / 250 }, (_, n) => [said(n), 250]).flat()] };
    },
    silent: (call) => ({
      events: [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } },
        ...(call
          ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_half', name: call.tool, input: {} } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input).slice(0, -4) } }]
          : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'HALF' } }]),
      ],
      open: new Promise(() => {}),
    }),
    // The call of our tool as Grok's model makes one, on the server Grok names to it.
    call: (body) => ({ tool: 'CallMcpTool', input: { server: /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*echo/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))[1], toolName: 'echo', description: 'Echo', arguments: { text: 'x' } } }),
  },
};

const usage = { input_tokens: 5000, output_tokens: 5 };
const w = (...events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const start = { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage } };
const fin = (stop) => [{ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage }, { type: 'message_stop' }];
const block = (i, content_block, ...deltas) => [{ type: 'content_block_start', index: i, content_block }, ...deltas.map((delta) => ({ type: 'content_block_delta', index: i, delta })), { type: 'content_block_stop', index: i }];
const A = (...events) => ({ pieces: [w(start, ...events)] });
const text = (t) => block(0, { type: 'text', text: '' }, { type: 'text_delta', text: t });
const think = block(0, { type: 'thinking', thinking: '', signature: '' }, { type: 'thinking_delta', thinking: 'hm' }, { type: 'signature_delta', signature: 'sig' });
const R = (output, status = 'completed', more = {}) => { const r = { id: `r${Math.random()}`, object: 'response', model: 'muse-spark-1.3', status, output, usage: { input_tokens: 5000, output_tokens: 5, total_tokens: 5005, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }, ...more };
  return { raw: w({ type: 'response.created', response: { ...r, status: 'in_progress', output: [], usage: null } }, ...output.flatMap((item, k) => [{ type: 'response.output_item.added', output_index: k, item }, { type: 'response.output_item.done', output_index: k, item }]), { type: status === 'completed' ? 'response.completed' : 'response.incomplete', response: r }) }; };
const msg = (t) => ({ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: t === undefined ? [] : [{ type: 'output_text', text: t, annotations: [] }] });
const reason = { type: 'reasoning', id: 'rs1', summary: [{ type: 'summary_text', text: 'hm' }] };
const cutAt = { incomplete_details: { reason: 'max_output_tokens' } };
/** Answers that came whole and hold nothing to go on with, as each API sends them. */
const ENDS = {
  Grok: { 'no content': () => A(...fin('end_turn')), 'an empty text': () => A(...text(''), ...fin('end_turn')), 'thoughts alone': () => A(...think, ...fin('end_turn')), 'nothing at the limit': () => A(...fin('max_tokens')), 'words at the limit': () => A(...text('HALF'), ...fin('max_tokens')), 'tool_use with no call': () => A(...fin('tool_use')) },
  Muse: { 'no output': () => R([]), 'a message with no part': () => R([msg()]), 'an empty text': () => R([msg('')]), 'thoughts alone': () => R([reason]), 'nothing at the limit': () => R([], 'incomplete', cutAt), 'words at the limit': () => R([msg('HALF')], 'incomplete', cutAt) },
};
for (const [name, agent] of Object.entries(AGENTS)) {
  const test = (title, fn) => nodeTest(`${name}: ${title}`, { skip: agent.installed ? false : `${name} is not installed here`, timeout: 180_000 }, fn);

  /** A turn whose step's nth try `plan(n)` answers, then a next message the model answers. */
  const turn = async (t, plan, more = {}) => {
    const [from, tries, next, booked, logs] = [Date.now(), [], [], [], []];
    let held = 0;
    let ran = 0;
    const origin = await agent.origin({
      step: (body) => {
        if (!agent.isStep(body)) return { text: 'ASIDE' };
        if (JSON.stringify(body).includes('NEXT_MESSAGE')) return next.push(JSON.stringify(body)), { text: 'BACK' };
        tries.push(((Date.now() - from) / 1000).toFixed(1));
        return plan(tries.length, body);
      },
    });
    t.after(() => origin.close());
    const store = memorySessionStore();
    const models = { beforeRequest: async () => (held++, { turn: 0 }), afterRequest: async (...args) => { held--; booked.push(args); } };
    const { session, events } = await openSession(t, undefined, { adapter: agent.adapter(origin.url, { log: (message, fields) => logs.push(JSON.stringify([message, fields])), ...more }), models, store, tools: [{ ...echo, call: async () => (ran++, echo.call()) }], gate: async () => 'allow' });
    await session.send('CALL_ECHO FIRST_MESSAGE');
    const end = await session.turnEnd();
    const seen = [''];
    for (const event of events) {
      if (event.type === 'text') seen[seen.length - 1] += event.delta;
      else if (event.type === 'text_end') seen.push('');
      else if (event.type === 'notice') seen.push(event.text, '');
    }
    const kept = (await transcript(store)).filter((entry) => entry.role === 'assistant').map((entry) => entry.text);
    t.diagnostic(`tries at ${tries.join(' ')} s, booked ${booked.length} (${JSON.stringify(booked.at(-1))?.slice(0, 200)}), ended at ${((Date.now() - from) / 1000).toFixed(1)} s: ${end.status} ${end.error ?? ''}; seen ${JSON.stringify(seen.filter(Boolean))}; kept ${JSON.stringify(kept)}`);
    assert.deepEqual([booked.length, held], [tries.length, 0], 'each try booked, nothing left held');
    // What a new session of the agent's would be told, had this one been lost.
    const note = contextNote(await stateOf(store)) ?? '';
    await session.send('NEXT_MESSAGE');
    assert.equal((await session.turnEnd()).status, 'completed', 'the next message is answered');
    t.diagnostic(`the next request holds the half ${next[0].split('HALF').length - 1} time(s), the answer ${next[0].split('ALL_OF_IT').length - 1}`);
    return { tries, end, ran, seen: seen.filter(Boolean), kept, next, logs, note };
  };

  for (const breaks of [1, 2]) {
    test(`an answer that breaks off ${breaks} time(s) and then comes whole is the whole answer alone, each part before it shown as broken off`, async (t) => {
      const { tries, end, seen, kept, next, note } = await turn(t, (n) => (n <= breaks ? agent.half() : { text: 'ALL_OF_IT' }));
      assert.deepEqual([tries.length, end.status, kept], [breaks + 1, 'completed', ['ALL_OF_IT']]);
      assert.deepEqual(seen, [...Array(breaks).fill(['HALF', STEP_AGAIN]).flat(), 'ALL_OF_IT']);
      assert.equal(next[0].split('ALL_OF_IT').length - 1, 1, 'the next request holds the answer once');
      assert.equal(next[0].split('HALF').length - 1, 0, 'and no part of it');
      assert.deepEqual([note.split('- assistant: ALL_OF_IT').length - 1, note.includes('HALF'), note.includes(NOTE_UNFINISHED)], [1, false, false], 'nor does a new session hear of it');
    });
  }

  test('an answer that breaks off after a tool call and then comes whole is the whole answer alone, the tool called once', async (t) => {
    let called = 0;
    const { tries, end, kept, next, note } = await turn(t, (n, body) => (n === 1 ? (called++, agent.call(body)) : n === 2 ? agent.half() : { text: 'ALL_OF_IT' }));
    assert.deepEqual([tries.length, end.status, kept, called], [3, 'completed', ['ALL_OF_IT'], 1]);
    assert.ok(next[0].includes('ECHOED') && !next[0].includes('HALF'), 'the next request holds the result, and no part of the broken answer');
    assert.ok(note.includes('ECHOED') && note.includes('- assistant: ALL_OF_IT') && !note.includes('HALF'), 'as a new session hears it');
  });

  test('an answer that breaks off each time ends the turn in our words', async (t) => {
    const { tries, end, kept, note } = await turn(t, () => agent.half());
    assert.ok(tries.length <= STEP_TRIES_MOST);
    assert.equal(end.status, 'failed');
    assert.ok([STEP_FAILED, STEP_BROKE_OFF].map((words) => `${STEP_FAILED_CODE}: ${words}`).includes(end.error), end.error);
    assert.deepEqual(kept, ['HALF'], 'the last part, once');
    assert.equal(note.split('HALF').length - 1, 1);
    assert.ok(note.includes(`- assistant: HALF\n  ${NOTE_UNFINISHED}`), 'a new session hears it once, as broken off');
  });

  test('an empty answer is paid for five times at most, then the turn ends in our words', async (t) => {
    const { tries, end } = await turn(t, () => agent.empty());
    assert.ok(tries.length <= STEP_TRIES_MOST);
    assert.deepEqual([end.status, end.error], ['failed', `${STEP_FAILED_CODE}: ${tries.length === STEP_TRIES_MOST ? STEP_FAILED : STEP_BROKE_OFF}`]);
  });

  for (const [ending, answer] of Object.entries(ENDS[name]))
    test(`a whole answer with ${ending} is paid for five times at most, then the turn ends in our words`, async (t) => {
      const { tries, end, kept } = await turn(t, answer);
      // Grok gives up before the bound; Muse would ask on without an end.
      assert.ok(name === 'Muse' ? tries.length === STEP_TRIES_MOST : tries.length <= 2, `asked at ${tries.join(' ')} s`);
      const [limit, words] = [ending.endsWith('at the limit'), ending.startsWith('words')];
      // Grok asks once at the limit, and leaves the words the person has read; Muse asks again, and none of them is an answer.
      const why = limit ? `${STEP_LIMIT_CODE}: ${STEP_LIMIT}` : `${STEP_FAILED_CODE}: ${tries.length === STEP_TRIES_MOST ? STEP_FAILED : STEP_BROKE_OFF}`;
      assert.deepEqual([end.status, end.error, kept], ['failed', why, name === 'Grok' && limit && words ? ['HALF'] : []]);
    });

  if (name === 'Grok')
    test('calls to a tool this session does not have run nothing and end the turn in our words, and the next message is answered', async (t) => {
      const call = () => A(...block(0, { type: 'tool_use', id: `t${Math.random()}`, name: 'no_such_tool', input: {} }, { type: 'input_json_delta', partial_json: '{"a":1}' }), ...fin('tool_use'));
      const { tries, end, ran, next } = await turn(t, call);
      assert.equal(tries.length, 3, `asked at ${tries.join(' ')} s`);
      assert.deepEqual([end.status, end.error, ran, next.length], ['failed', `${STEP_FAILED_CODE}: ${GROK_REFUSED_ENDED}`, 0, 1]);
    });

  // In the time it takes in the product: the program's own patience with a silent model decides who gives up first.
  const nothing = new Promise(() => {});
  const silences = { 'nothing at all': () => nothing, 'part of its answer and then nothing': () => agent.silent(), 'part of a tool call and then nothing': (n, body) => agent.silent(agent.call(body)) };
  for (const [what, plan] of Object.entries(silences)) {
    nodeTest(`${name}: a model that sends ${what} ends the turn in our words`, { skip: !agent.installed ? `${name} is not installed here` : process.env.AGENTRUN_TEST_SILENT === '1' ? false : 'AGENTRUN_TEST_SILENT=1 runs it: it takes the minutes the product waits', timeout: 1_500_000 }, async (t) => {
      const { tries, end, ran } = await turn(t, plan);
      assert.ok(tries.length <= STEP_TRIES_MOST, `asked at ${tries.join(' ')} s`);
      assert.equal(end.status, 'failed');
      assert.ok([`${stalledWords(MODEL_STALL_MS)}`, `${STEP_FAILED_CODE}: ${STEP_FAILED}`, `${STEP_FAILED_CODE}: ${STEP_BROKE_OFF}`, `${STEP_FAILED_CODE}: ${STEP_BROKE_ONCE}`].includes(end.error), end.error);
      assert.equal(ran, 0, 'half a tool call never runs');
    });
  }

  // The bound is above the agent's own waits between its tries (Grok: 2 s, then about 11), and below what one try sends for.
  test("an answer that sends for longer than a step may keep failing, and then breaks off, is asked again, twice over", async (t) => {
    const { tries, end, next } = await turn(t, (n) => (n < 3 ? agent.slow(20_000) : { text: 'ANSWERED' }), { stepFailingMs: 18_000 });
    assert.equal(tries.length, 3, `asked at ${tries.join(' ')} s`);
    assert.ok(tries[1] - tries[0] > 18 && tries[2] - tries[1] > 18, 'each sent past the bound');
    assert.equal(end.status, 'completed');
    assert.equal(next.length, 1);
  });

  if (name === 'Grok') test('an answer that says one thing over and over, which Grok leaves itself, ends in our words', async (t) => {
    const over = () => {
      const [start, block, delta] = agent.half().events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      return { pieces: [start + block, ...Array(28).fill([delta, 250]).flat()] };
    };
    // Grok asks on with what it left in the conversation, so each try is a step of its own, asked once: the bound here is
    // Grok's, not the step rule's, so its number is read again with each Grok version.
    const { tries, end } = await turn(t, over);
    assert.equal(tries.length, 2, `asked at ${tries.join(' ')} s`);
    assert.deepEqual([end.status, end.error], ['failed', `${STEP_FAILED_CODE}: ${STEP_BROKE_ONCE}`]);
  });

  for (const status of [500, 529]) {
    test(`a provider that answers ${status} is asked again until the step's time is up, then the turn ends in our words`, async (t) => {
      const { tries, end } = await turn(t, () => refused(status, 'server_error'), { stepFailingMs: 6_000 });
      assert.ok(tries.length > 1 && tries.at(-1) - tries[0] < 10, `asked at ${tries.join(' ')} s`);
      assert.deepEqual([end.status, end.error], ['failed', `${STEP_FAILED_CODE}: ${STEP_FAILED}`]);
    });
  }

  for (const [status, type, words] of [[429, 'rate_limit_error', `${STEP_FAILED_CODE}: ${STEP_TURNED_AWAY}`], [422, 'invalid_request_error', stepRefused(422)]]) {
    test(`a provider's ${status} ends the turn in our words, its own in the log alone`, async (t) => {
      const { tries, end, seen, logs } = await turn(t, () => refused(status, type), { stepFailingMs: 60_000 });
      assert.equal(end.status, 'failed');
      // Unpaid, so bounded by the step's time and never by their number.
      assert.ok(status === 429 ? tries.at(-1) - tries[0] < 65 : tries.length === 1, `asked at ${tries.join(' ')} s`);
      assert.ok([words, `${STEP_FAILED_CODE}: ${STEP_FAILED}`].includes(end.error), end.error);
      assert.doesNotMatch(JSON.stringify([end, seen]), /PROVIDER_WORDS|Internal error/);
      assert.ok(status === 429 || logs.some((line) => line.includes('PROVIDER_WORDS')), 'a refusal nothing mends is logged as it came');
    });
  }
}
