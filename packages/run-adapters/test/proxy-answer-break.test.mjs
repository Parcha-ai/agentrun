// An answer that broke off long after it began is not asked for again. A gateway or load balancer that gives one answer
// ten minutes ends a longer one part way: its connection drops, or its stream closes with no final event. Clients take
// both as worth asking again, and the next try breaks at the same point, paid each time. Past ANSWER_BREAK_MS the proxy
// ends the stream in an error event whose words no client asks again on, tells a host that ends turns (onFinal), and
// refuses the turn's next answer request until its next turn; what the request is booked at stays as it was. A sooner
// break, and any end of this side's own, goes to the client as it came. The clock is the test's; no network.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import * as host from '@parcha/agentrun-kernel/host';

const { ANSWER_BREAK_MS, answerBrokenWords, answerEndReader, MODEL_ANSWER_BROKEN, startModelProxy, watchedAnswers } = host;
const KEY = 'session-key-for-tests';
const LATE = 571_000; // 9:31
const EARLY = 569_000; // 9:29
const WORDS = "The model's answer broke off after 10 minutes, before it was finished. It was not asked for again. Ask for a shorter answer or split the task.";
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  modelOf: (body) => body.model,
  answers: (body) => body.side !== true,
  usageOf: () => undefined,
};
const sse = (event, name = event.type) => `${name ? `event: ${name}\n` : ''}data: ${JSON.stringify(event)}\n\n`;
const MESSAGES = sse({ type: 'message_start', message: { id: 'msg_1' } }) + sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) + sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half of it' } });
const RESPONSES = sse({ type: 'response.created', response: { id: 'resp_1' } }) + sse({ type: 'response.output_text.delta', delta: 'Half of it' });
const CHAT = sse({ choices: [{ index: 0, delta: { content: 'Half of it' }, finish_reason: null }] }, null);

async function until(ready, what) {
  for (let turns = 0; !ready(); turns++) {
    if (turns > 200_000) throw new Error(`never: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function driven(t, { onFinal = true, hold, init } = {}) {
  const at = { ms: 1_000_000 };
  const answers = [];
  const booked = [];
  const finals = [];
  const lines = [];
  const fetch = async (_url, given) => {
    let stream;
    const answer = { init: given, piece: (text) => stream.enqueue(new TextEncoder().encode(text)), close: () => stream.close(), drop: () => stream.error(new TypeError('terminated')), aborted: false };
    const body = new ReadableStream({ start: (c) => void (stream = c) });
    given.signal.addEventListener('abort', () => { answer.aborted = true; try { stream.error(given.signal.reason); } catch { /* ended */ } }, { once: true });
    answers.push(answer);
    init?.(answer);
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const proxy = await startModelProxy({
    policy, model: 'main-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, fetch, now: () => at.ms,
    hooks: { beforeRequest: async () => { await hold?.(at); return { turn: 1 }; }, afterRequest: async (usage, _ticket, ended) => void booked.push({ usage, ended }) },
    log: (message, detail) => void lines.push({ message, detail }),
    ...(onFinal ? { onFinal: (message, code) => void finals.push({ message, code }) } : {}),
  }, KEY);
  t.after(() => proxy.close());
  const { hostname, port } = new URL(proxy.url);
  const send = (more = {}) => {
    const got = { body: '', ended: false, failed: false };
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      got.status = res.statusCode;
      res.setEncoding('utf8');
      res.on('data', (text) => (got.body += text));
      res.on('end', () => (got.ended = true));
      res.on('error', () => (got.failed = true));
    });
    req.on('error', () => (got.failed = true));
    got.leave = () => req.destroy();
    req.end(JSON.stringify({ model: 'main-model', ...more }));
    return got;
  };
  /** One answer begun with `text`, open for `ms`, then ended by `end(answer)`. */
  const run = async (text, ms, end, more) => {
    const from = answers.length;
    const got = send(more);
    await until(() => answers.length === from + 1, 'the request reached the provider');
    const answer = answers[from];
    answer.piece(text);
    await until(() => got.body.length >= text.length, 'the client has the first pieces');
    at.ms += ms;
    end(answer, got);
    await until(() => got.ended || got.failed, 'the answer ended');
    await until(() => booked.length === from + 1, 'the request was booked');
    return got;
  };
  return { answers, at, booked, finals, lines, proxy, run, send };
}
const lastOf = (body) => {
  const blocks = body.split('\n\n').filter(Boolean);
  return { name: /^event: (.*)$/m.exec(blocks.at(-1))?.[1], data: JSON.parse(/^data: (.*)$/m.exec(blocks.at(-1))[1]) };
};
const broken = (got) => got.ended && got.body.includes(MODEL_ANSWER_BROKEN);
const SHAPES = { dropped: (answer) => answer.drop(), closed: (answer) => answer.close() };

test('the words say the measured minutes and nothing a client asks again on', () => {
  assert.equal(ANSWER_BREAK_MS, 570_000);
  assert.equal(answerBrokenWords(LATE), WORDS);
  assert.match(answerBrokenWords(47 * 60_000), /after 47 minutes/);
  assert.doesNotMatch(WORDS, /(?<![a-z0-9])(?:429|500|502|503|504|520|524)(?![a-z0-9])|timed? out|timeout|terminated|ended without|stream ended|ended the response before/i);
});

for (const [wire, text] of Object.entries({ Messages: MESSAGES, Responses: RESPONSES })) for (const [how, end] of Object.entries(SHAPES)) {
  test(`${wire}, ${how}: at 9:31 the client reads the words as the stream's last event, and what it had stays; at 9:29 the break is passed on`, async (t) => {
    const late = await driven(t);
    const got = await late.run(text, LATE, end);
    assert.equal(got.ended, true, 'the stream ends, it is not cut');
    assert.ok(got.body.startsWith(text), 'the text already sent stays');
    assert.deepEqual(lastOf(got.body), { name: 'error', data: { type: 'error', code: MODEL_ANSWER_BROKEN, message: WORDS, error: { type: 'agentrun_proxy', code: MODEL_ANSWER_BROKEN, message: WORDS } } });
    assert.deepEqual(late.finals, [{ message: WORDS, code: MODEL_ANSWER_BROKEN }]);
    const said = late.lines.filter((line) => line.detail?.code === MODEL_ANSWER_BROKEN);
    assert.deepEqual(said.map((line) => line.detail), [{ code: MODEL_ANSWER_BROKEN, model: 'main-model', seconds: 571, how }]);

    const early = await driven(t);
    const sooner = await early.run(text, EARLY, end);
    assert.equal(sooner.body, text, 'as it came, no word of the proxy');
    assert.equal(sooner.failed, how === 'dropped');
    assert.deepEqual(early.finals, []);
    const again = early.send();
    await until(() => early.answers.length === 2, 'asked again, it goes to the provider');
    again.leave();

    // The break is booked alike at either age.
    const shape = ({ usage, ended }) => ({ usd: usage.usd, ended });
    assert.deepEqual(shape(late.booked[0]), shape(early.booked[0]));
  });
}

test('exactly 9.5 minutes is late', async (t) => {
  const { run } = await driven(t);
  assert.ok(broken(await run(MESSAGES, ANSWER_BREAK_MS, SHAPES.dropped)));
  const sooner = await driven(t);
  assert.ok(!broken(await sooner.run(MESSAGES, ANSWER_BREAK_MS - 1, SHAPES.dropped)));
});

test('a Chat Completions stream is read the same', async (t) => {
  for (const end of Object.values(SHAPES)) assert.ok(broken(await (await driven(t)).run(CHAT, LATE, end)));
});

test('the turn\'s next answer request is refused unsent until the host opens its next turn, then goes', async (t) => {
  const { answers, proxy, run, send } = await driven(t);
  await run(MESSAGES, LATE, SHAPES.dropped);
  const again = send();
  await until(() => again.ended, 'the retry was answered');
  assert.equal(again.status, 400);
  assert.match(JSON.parse(again.body).error.message, /broken off after 10 minutes/);
  assert.equal(answers.length, 1, 'the retry never reached the provider');
  proxy.openTurn();
  const next = send();
  await until(() => answers.length === 2, 'the next turn\'s request reached the provider');
  answers[1].piece(MESSAGES + sse({ type: 'message_stop' }));
  answers[1].close();
  await until(() => next.ended, 'answered');
  assert.ok(!broken(next));
});

test('a side call is told the same words, and ends no turn', async (t) => {
  const { finals, run } = await driven(t);
  assert.ok(broken(await run(MESSAGES, LATE, SHAPES.dropped, { side: true })));
  assert.deepEqual(finals, []);
});

test('with no host that ends turns, the client is told and its next request goes to the provider', async (t) => {
  const { answers, run, send } = await driven(t, { onFinal: false });
  assert.ok(broken(await run(MESSAGES, LATE, SHAPES.closed)));
  const next = send();
  await until(() => answers.length === 2, 'the next request reached the provider');
  next.leave();
});

test('time before the request leaves (its admission) is not the answer\'s', async (t) => {
  const { run } = await driven(t, { hold: async (at) => void (at.ms += 20 * 60_000) });
  assert.ok(!broken(await run(MESSAGES, EARLY, SHAPES.dropped)));
});

test('this side\'s own ends are no break: the client leaving, and the proxy closing as a runner stops', async (t) => {
  const left = await driven(t);
  await left.run(MESSAGES, LATE, (_answer, got) => got.leave());
  const closed = await driven(t);
  const got = await closed.run(MESSAGES, LATE, () => void closed.proxy.close());
  assert.equal(closed.answers[0].aborted, true);
  assert.ok(!broken(got));
  for (const each of [left, closed]) {
    assert.deepEqual(each.finals, []);
    assert.equal(each.lines.filter((line) => line.detail?.code === MODEL_ANSWER_BROKEN).length, 0);
  }
});

test('an answer that gave its final event is whole, however its connection ends', async (t) => {
  const huge = JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', output: ['x'.repeat(300_000)] } });
  for (const last of [sse({ type: 'message_stop' }), sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })]) for (const end of Object.values(SHAPES)) {
    assert.ok(!broken(await (await driven(t)).run(MESSAGES + last, LATE, end)));
  }
  for (const end of Object.values(SHAPES)) assert.ok(!broken(await (await driven(t)).run(`${RESPONSES}event: response.completed\ndata: ${huge}\n\n`, LATE, end)));
  // Cut inside its final event, it is not whole.
  const cut = await (await driven(t)).run(`${RESPONSES}event: response.completed\ndata: ${huge.slice(0, 100_000)}`, LATE, SHAPES.dropped);
  assert.ok(broken(cut));
  assert.equal(lastOf(cut.body).data.message, WORDS, 'the words are an event of their own after the cut one');
});

test('text that names a final event is no final event', async (t) => {
  const quoted = sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '"type":"message_stop" finish_reason error response.completed' } });
  assert.ok(broken(await (await driven(t)).run(MESSAGES + quoted, LATE, SHAPES.dropped)));
  const nested = sse({ candidates: [{ content: { parts: [{ functionCall: { name: 'f', args: { type: 'error', finishReason: 'STOP' } } }] } }] }, null);
  const reader = answerEndReader();
  reader.push(nested);
  assert.deepEqual([reader.known(), reader.final()], [true, false]);
  reader.push(sse({ candidates: [{ finishReason: 'STOP' }] }, null));
  assert.equal(reader.final(), true);
});

test('a host\'s route that translates says its provider\'s answer broke off: its own failure is replaced by the words, late alone, and booked as before', async (t) => {
  const failures = { Messages: 'event: error\ndata: terminated\n\n', Responses: sse({ type: 'response.failed', response: { status: 'failed', error: { message: 'terminated' } } }) };
  for (const [wire, failure] of Object.entries(failures)) {
    const fail = (answer) => { answer.init.providerAnswer.broke('dropped'); answer.piece(sse({ type: 'content_block_stop', index: 0 })); answer.piece(failure); answer.close(); };
    const late = await driven(t);
    const got = await late.run(MESSAGES, LATE, fail);
    assert.ok(broken(got), wire);
    assert.ok(got.body.includes('content_block_stop'), 'what the route held back reaches the client');
    assert.ok(!got.body.includes('terminated'), 'never the words a client asks again on');
    assert.equal(late.finals.length, 1);
    const early = await driven(t);
    const sooner = await early.run(MESSAGES, EARLY, fail);
    assert.ok(sooner.body.endsWith(failure), wire);
    assert.deepEqual(late.booked[0].ended, early.booked[0].ended);
    assert.equal(late.booked[0].usage.usd, early.booked[0].usage.usd);
  }
  // A failure the route did not call a break is the provider's own: passed on.
  const own = await driven(t);
  assert.ok((await own.run(MESSAGES, LATE, (answer) => { answer.piece(failures.Messages); answer.close(); })).body.endsWith(failures.Messages));
});

test('a route that asks again for one answer is timed from its last request', async (t) => {
  const { at, run } = await driven(t);
  const got = await run(MESSAGES, 300_000, (answer) => {
    answer.init.providerAnswer.sent();
    at.ms += 300_000;
    answer.init.providerAnswer.broke('dropped');
    answer.piece('event: error\ndata: terminated\n\n');
    answer.close();
  });
  assert.ok(!broken(got));
});

test('watchedAnswers says how an answer broke off, and nothing of one that ended whole, was let go or never began', async () => {
  const over = async (pieces, end, read = 'all') => {
    let sent = 0;
    const watched = watchedAnswers(async () => new Response(new ReadableStream({ pull(c) { const next = pieces.shift(); if (next) c.enqueue(new TextEncoder().encode(next)); else if (end === 'drop') c.error(new TypeError('terminated')); else c.close(); } }), { headers: { 'content-type': 'text/event-stream' } }), () => void sent++);
    const answer = await watched.fetch('https://provider.invalid');
    if (read === 'all') await answer.text().catch(() => undefined);
    else await answer.body.cancel();
    assert.equal(sent, 1);
    return watched.broke();
  };
  assert.equal(await over([CHAT], 'drop'), 'dropped');
  assert.equal(await over([CHAT], 'close'), 'closed');
  assert.equal(await over([], 'drop'), undefined);
  assert.equal(await over([CHAT, sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }, null)], 'drop'), undefined);
  assert.equal(await over([CHAT, sse({ error: { message: 'Overloaded' } }, null)], 'close'), undefined);
  assert.equal(await over([CHAT], 'close', 'cancel'), undefined);
});
