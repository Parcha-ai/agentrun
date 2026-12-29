// Muse Code's model proxy, driven with the requests Muse Code 1.5.1 sent behind a recording origin (fixtures/
// muse-requests.json: their headers and bodies, its long texts cut to a placeholder), on the kernel's booking: what
// reaches the provider, what is answered here, what is refused, which answers end the run, and how each request it sends
// is booked and capped. No binary, no model: the provider is a scripted Responses origin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { applyMuse, failingStep, MUSE_READ_ONLY, MUSE_STEPS, MUSE_SIDE_LOGGED, MUSE_SIDE_REFUSED, STEP_TRIES_MOST, MUSE_STEP_ENDED, STEP_FAILED, MUSE_SUMMARY_FAILED, MUSE_SUMMARY_UNFINISHED, MUSE_TOOLS_SAID, musePolicy, museProxy, museRefusedWords, museToolName, museUsage } from '@parcha/agentrun-harness-acp';
import { answerEvents, fakeResponses, sse } from './fake-responses.mjs';
import { until } from './helpers.mjs';

// Every request here comes from this test's own process, never Muse's: the peer check (PEER_CHECK_ENV), which enforces by
// default, is off in this file.
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';

const MODEL = 'muse-spark-1.3';
const PROVIDER_KEY = 'fake-provider-key-the-agent-never-holds';
/** Made-up rates, per million tokens. */
const RATES = { input: 1.25, output: 10, cacheRead: 0.125 };
const price = (_model, u) => (u.input * RATES.input + u.output * RATES.output + (u.cacheRead ?? 0) * RATES.cacheRead) / 1e6;
const RECORDED = JSON.parse(readFileSync(new URL('./fixtures/muse-requests.json', import.meta.url), 'utf8'));
const recorded = (name) => structuredClone(RECORDED[name]);

/** A proxy from the factory, on a booking of the session's own records, its origin the fake. */
async function started(t, { cap, usage, step, tools = ['echo'], server, stepFailingMs } = {}) {
  const logged = [];
  const origin = await fakeResponses({ ...(usage ? { usage } : {}), ...(step ? { step } : {}) });
  t.after(() => origin.close());
  const writer = await memorySessionStore().open('s1');
  const ends = [];
  const booking = await modelPortFor(writer, {
    key: 's1',
    ...(cap === undefined ? {} : { beforeRequest: beforeRequestOf({ capUsd: () => cap, modelOf: (id) => ({ id, api: 'openai-responses', price: RATES, outputCeiling: 128_000, reasoning: true }) }) }),
    onEvent: (event) => { if (event.type === 'request_end') ends.push(event.usage); },
  });
  const halted = [];
  const factory = museProxy({ model: MODEL, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, ...(stepFailingMs === undefined ? {} : { stepFailingMs }), log: (message, fields) => logged.push([message, fields]) });
  const proxy = await factory({ models: booking.models, tools, ...(server ? { server } : {}), halt: (reason) => halted.push(String(reason?.message ?? reason)) });
  t.after(() => proxy.close());
  const key = proxy.env.META_API_KEY;
  /** A recorded request (or `{ headers, body }`), sent as Muse sends it, with the session's key. */
  const post = ({ headers, body }, as = key) => fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${as}` }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { origin, writer, booking, ends, halted, proxy, key, post, logged };
}

test('each Muse process gets the proxy\'s own key in META_API_KEY and a loopback base URL for its settings, never the provider\'s key', async (t) => {
  const { proxy, key } = await started(t);
  assert.deepEqual(Object.keys(proxy.env), ['META_API_KEY']);
  assert.match(proxy.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.notEqual(key, PROVIDER_KEY);
  assert.ok(key.length >= 32);
});

test('GET /muse-code/models is answered here with the run\'s model alone, to the session\'s key only, and never reaches the provider or the booking', async (t) => {
  const { origin, proxy, key, booking } = await started(t);
  const url = `${proxy.baseUrl.replace(/\/v1$/, '')}/muse-code/models`;
  const listed = await fetch(url, { headers: { authorization: `Bearer ${key}`, accept: '*/*' } });
  assert.equal(listed.status, 200);
  const body = await listed.json();
  assert.deepEqual(body.models.map((m) => [m.model_id, m.is_default]), [[MODEL, true]]);
  assert.equal(body.provider_id, 'meta');
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${PROVIDER_KEY}` }]) assert.equal((await fetch(url, { headers })).status, 401);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
});

test('a step of Muse\'s turn as recorded reaches the provider with its credential and `accept` alone, store off, its output clamped, and is booked once at the host\'s price', async (t) => {
  const { origin, post, booking, ends, writer, halted } = await started(t);
  const answer = await post(recorded('mainFirst'));
  assert.equal(answer.status, 200, answer.text);
  assert.match(answer.text, /PLAIN_REPLY/);
  const [sent] = origin.responses();
  assert.equal(sent.headers.authorization, `Bearer ${PROVIDER_KEY}`);
  assert.equal(sent.headers.accept, 'text/event-stream');
  for (const name of Object.keys(sent.headers)) assert.doesNotMatch(name, /^x-(?:tbh|meta)-|^traceparent$|^x-client-id$/, `${name} stays here`);
  assert.equal(sent.body.store, false);
  assert.equal(sent.body.model, MODEL);
  assert.equal(sent.body.max_output_tokens, 128000);
  assert.deepEqual(sent.body.tools, recorded('mainFirst').body.tools, 'our namespace goes on as Muse sent it');
  assert.equal(booking.turns(), 1);
  assert.deepEqual([ends[0].input, ends[0].output], [1000, 100]);
  assert.equal(ends[0].usd, price(MODEL, ends[0]));
  assert.equal((await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).length, 1);
  assert.equal(booking.spentUsd(), ends[0].usd);
  assert.deepEqual(halted, []);
});

test("the fake Responses origin does not count a request without a credential outside the API's paths; a wrong path with one, or under /v1/, is counted", async (t) => {
  const { origin, post } = await started(t);
  const { status } = await fetch(`${origin.url}/`);
  assert.deepEqual(origin.requests, [], 'nothing recorded');
  assert.equal(status, 404);
  assert.equal((await fetch(`${origin.url}/v1/other`)).status, 404);
  assert.equal((await fetch(`${origin.url}/other`, { headers: { authorization: 'Bearer any' } })).status, 404);
  assert.equal((await post(recorded('mainFirst'))).status, 200);
  assert.deepEqual(origin.requests.map(({ method, path }) => `${method} ${path}`), ['GET /v1/other', 'GET /other', 'POST /v1/responses']);
});

test('a step that asks the provider to keep it is sent with store off', async (t) => {
  const { origin, post } = await started(t);
  const step = recorded('mainFirst');
  assert.equal((await post({ ...step, body: { ...step.body, store: true } })).status, 200);
  assert.equal(origin.responses()[0].body.store, false);
});

test("Muse's words that its session is read-only are replaced in the developer message that opens a step, and nowhere else", async (t) => {
  const { origin, post } = await started(t);
  const step = recorded('mainAfterTool');
  const said = (text) => `Before. ${text} After, $& kept.`;
  const [first, ...rest] = step.body.input;
  const later = [...rest, { type: 'message', role: 'developer', content: said(MUSE_READ_ONLY) }, { type: 'message', role: 'user', content: said(MUSE_READ_ONLY) }];
  assert.equal((await post({ ...step, body: { ...step.body, input: [{ ...first, content: said(MUSE_READ_ONLY) }, ...later] } })).status, 200);
  assert.deepEqual(origin.responses()[0].body.input, [{ ...first, content: said(MUSE_TOOLS_SAID) }, ...later]);
  // A first item that is not Muse's developer message is sent as it is.
  const person = { type: 'message', role: 'user', content: said(MUSE_READ_ONLY) };
  assert.equal((await post({ ...step, body: { ...step.body, input: [person, ...rest] } })).status, 200);
  assert.deepEqual(origin.responses()[1].body.input, [person, ...rest]);
});

test('Muse\'s side calls as recorded (its approval judge, its goal reminder) are answered 400 here, never sent, never booked, and the run goes on', async (t) => {
  const { origin, post, booking, halted, logged } = await started(t);
  for (const name of ['judge', 'goalReminder']) {
    const answer = await post(recorded(name));
    assert.equal(answer.status, 400, name);
    assert.equal(JSON.parse(answer.text).error.message, MUSE_SIDE_REFUSED);
  }
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  assert.deepEqual(halted, []);
  assert.deepEqual(logged.filter(([message]) => message === MUSE_SIDE_LOGGED), [[MUSE_SIDE_LOGGED, { status: 400 }], [MUSE_SIDE_LOGGED, { status: 400 }]], 'each said in the log: a Muse that asks again shows');
});

/** Muse's summary of a full conversation, as it sends one: a step's body with its request last, not streamed. */
const summary = () => {
  const { headers, body } = recorded('mainAfterTool');
  const { 'x-tbh-thread-id': _thread, ...kept } = headers;
  const { stream: _stream, ...rest } = body;
  return { headers: { ...kept, 'x-tbh-agent-role': 'summarizer', accept: '*/*' }, body: { ...rest, input: [...body.input, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Summarize the conversation.' }] }] } };
};

test("Muse's summary of a full conversation reaches the provider checked as a step is, and is booked at its own usage; the run goes on", async (t) => {
  const usage = { input_tokens: 45_000, output_tokens: 900, input_tokens_details: { cached_tokens: 40_000 }, output_tokens_details: { reasoning_tokens: 0 } };
  const { origin, post, ends, halted } = await started(t, { usage, step: () => ({ text: 'THE_SUMMARY' }) });
  const { headers, body } = summary();
  const answer = await post({ headers, body });
  assert.equal(answer.status, 200);
  assert.equal(JSON.parse(answer.text).output[0].content[0].text, 'THE_SUMMARY');
  const [sent] = origin.responses();
  assert.equal(sent.headers.authorization, `Bearer ${PROVIDER_KEY}`);
  assert.equal(sent.headers['x-tbh-agent-role'], undefined);
  assert.equal(sent.body.store, false);
  assert.equal(sent.body.input.at(-1).content[0].text, 'Summarize the conversation.');
  assert.deepEqual(ends.map((u) => [u.input, u.cacheRead, u.output]), [[5_000, 40_000, 900]]);
  assert.deepEqual(halted, []);
  // Each of a step's rules holds for it, and it may not stream.
  for (const [name, bad] of [
    ['a sub-agent\'s', { headers: { ...headers, 'x-tbh-parent-thread-id': 'p1' }, body }],
    ['streamed', { headers, body: { ...body, stream: true } }],
    ['another model', { headers, body: { ...body, model: 'another-model' } }],
    ['a tool not ours', { headers, body: { ...body, tools: [{ type: 'namespace', name: 'muse', tools: [{ type: 'function', name: 'bash' }] }] } }],
    ['a key Muse does not send', { headers, body: { ...body, previous_response_id: 'r1' } }],
    ['another cache key', { headers, body: { ...body, prompt_cache_key: 'other' } }],
  ]) assert.equal((await post(bad)).status, 403, name);
  assert.equal(origin.responses().length, 1, 'none of them sent');
  assert.equal(ends.length, 1, 'none of them booked');
});

/** Muse's summary of a conversation it wrote out in one message: its own cache key, no tools and no instructions. */
const writtenOut = () => {
  const { headers, body } = summary();
  const { tools: _tools, instructions: _instructions, ...rest } = body;
  return { headers: { ...headers, 'x-tbh-invocation-kind': 'side_call:summarizer' }, body: { ...rest, prompt_cache_key: body.prompt_cache_key.replace('tbh:main:', 'tbh:summarizer:'), input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<cold-summary-context>THE CONVERSATION</cold-summary-context> Summarize it.' }] }] } };
};

test('a summary Muse asks under its own cache key, the conversation written out, is sent and booked as its other one; with tools, streamed or as a step it is refused', async (t) => {
  const { origin, post, ends, halted } = await started(t, { step: () => ({ text: 'THE_SUMMARY' }) });
  const { headers, body } = writtenOut();
  assert.match(body.prompt_cache_key, /^tbh:summarizer:/);
  const answer = await post({ headers, body });
  assert.equal(answer.status, 200);
  assert.equal(JSON.parse(answer.text).output[0].content[0].text, 'THE_SUMMARY');
  const [sent] = origin.responses();
  assert.deepEqual([sent.body.store, sent.body.tools, sent.headers['x-tbh-invocation-kind']], [false, undefined, undefined]);
  assert.equal(ends.length, 1);
  assert.deepEqual(halted, []);
  for (const [name, bad] of [
    ['with our tools', { headers, body: { ...body, tools: summary().body.tools } }],
    ['with no tool in its list', { headers, body: { ...body, tools: [] } }],
    ['streamed', { headers, body: { ...body, stream: true } }],
    ['as a step', { headers: { ...headers, 'x-tbh-agent-role': 'main' }, body: { ...body, stream: true } }],
    ['a sub-agent\'s', { headers: { ...headers, 'x-tbh-parent-thread-id': 'p1' }, body }],
    ['another model', { headers, body: { ...body, model: 'another-model' } }],
    ['another cache key', { headers, body: { ...body, prompt_cache_key: 'tbh:judge:s1' } }],
  ]) assert.equal((await post(bad)).status, 403, name);
  assert.equal(origin.responses().length, 1, 'none of them sent');
  assert.equal(ends.length, 1, 'none of them booked');
});

test('a written-out summary that fails at the provider is told Muse at 402 in our words, the log keeps the status, and it is booked as the provider answered it', async (t) => {
  const down = (status, error = { message: 'BUDGET_WORDS exceeded', type: 'server_error' }) => ({ refused: { status, error } });
  const SPENT_KEY = { message: 'Budget has been exceeded! Current cost: 1.2, Max budget: 1.0', type: 'budget_exceeded' };
  let plan;
  const { post, ends, halted, logged } = await started(t, { step: () => plan });
  const asked = async (request, answer) => {
    [plan, ends.length, logged.length] = [answer, 0, 0];
    const { status, text } = await post(request);
    return { status, text, booked: ends.map(({ usd, input, output }) => ({ usd, input, output })), said: logged.filter(([, fields]) => fields?.told).map(([, { status: was, told }]) => [was, told]) };
  };
  for (const status of [400, 408, 409, 429, 500, 503, 504]) {
    const told = await asked(writtenOut(), down(status));
    assert.deepEqual([told.status, JSON.parse(told.text)], [402, { error: { message: MUSE_SUMMARY_FAILED, type: 'agentrun_proxy' } }], `${status}`);
    assert.deepEqual(told.said, [[status, 402]]);
    const asBefore = await asked(summary(), down(status));
    assert.equal(asBefore.status, status, "Muse's other summary: as it came");
    assert.deepEqual(told.booked, asBefore.booked, `${status}: the same booking`);
  }
  const broken = await asked(writtenOut(), { text: 'half '.repeat(400), broken: true });
  assert.deepEqual([broken.status, JSON.parse(broken.text).error.message, broken.said], [402, MUSE_SUMMARY_FAILED, [[502, 402]]]);
  await assert.rejects(asked(summary(), { text: 'half '.repeat(400), broken: true }));
  t.diagnostic(`broken off, booked: ${JSON.stringify(broken.booked)}, the other summary: ${JSON.stringify(ends.map(({ usd, input, output }) => ({ usd, input, output })))}`);
  assert.deepEqual(broken.booked, ends.map(({ usd, input, output }) => ({ usd, input, output })), 'the same booking');
  // What Muse asks once keeps its way: a request the provider finds wrong, a refused key; so does a spent key's 400,
  // whatever its type; and a step's failure is Muse's to ask again.
  for (const status of [401, 403, 404]) assert.equal((await asked(writtenOut(), down(status))).status, status);
  for (const error of [{ message: 'too long', type: 'invalid_request_error' }, SPENT_KEY]) {
    const kept = await asked(writtenOut(), down(400, error));
    assert.deepEqual([kept.status, kept.said], [400, []], error.type);
  }
  assert.equal((await asked(recorded('mainFirst'), down(500))).status, 500);
  assert.deepEqual(halted, []);
});

test('a written-out summary its client leaves is told to no one as a failed answer', async (t) => {
  const never = new Promise(() => {});
  const { origin, proxy, key, ends, logged } = await started(t, { step: () => never });
  const { headers, body } = writtenOut();
  const client = new AbortController();
  const sent = fetch(`${proxy.baseUrl}/responses`, { method: 'POST', signal: client.signal, headers: { ...headers, authorization: `Bearer ${key}` }, body: JSON.stringify(body) }).catch(() => {});
  await until(() => origin.responses().length === 1, 'the summary at the provider');
  client.abort();
  await sent;
  await until(() => ends.length === 1, 'its booking');
  assert.deepEqual(logged.filter(([, fields]) => fields?.told), []);
});

const DOWN = { refused: { status: 500, error: { message: 'down', type: 'server_error' } } };
const BROKEN = { text: 'half an answer', broken: true };
/** A recorded step of Muse's turn whose newest message says `words`: another message is another step. */
const stepSaying = (words) => {
  const step = recorded('mainFirst');
  step.body.input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: words }] });
  return step;
};
const stepRefused = (answer) => answer.status === 402 && JSON.parse(answer.text).error.message === STEP_FAILED;
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a step whose answers keep breaking off is paid for five times, each booked with nothing left held; its next try is refused unsent in our words, and the next message goes', async (t) => {
  let plan = BROKEN;
  const { origin, post, ends, halted, logged, writer } = await started(t, { cap: 50, step: () => plan });
  for (let n = 1; n <= STEP_TRIES_MOST; n++) {
    await assert.rejects(post(stepSaying('FIRST')), `try ${n} breaks off`);
    await until(() => ends.length === n, `booking ${n}`);
  }
  const refused = await post(stepSaying('FIRST'));
  assert.ok(stepRefused(refused), refused.text);
  assert.deepEqual([origin.responses().length, ends.length, halted], [5, 5, []], 'the sixth is unsent and unbooked, and the run goes on');
  assert.equal(logged.filter(([message]) => message === MUSE_STEP_ENDED).length, 1);
  const records = await writer.read();
  const [held, booked] = [records.filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data.heldUsd), records.filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data.bookedUsd)];
  t.diagnostic(`held ${held.join(', ')}; booked ${booked.join(' + ')} = $${booked.reduce((sum, usd) => sum + usd, 0).toFixed(6)}`);
  assert.deepEqual([held.length, booked], [5, held], 'each booked once, within what was held for it');
  plan = { text: 'BACK' };
  assert.equal((await post(stepSaying('SECOND'))).status, 200);
});

test("under a cap, a step whose answers keep breaking off ends in the cap's words once the cap has no room, its bookings within it", async (t) => {
  const { origin, post, writer } = await started(t, { cap: 3, step: () => BROKEN });
  let refused;
  for (let n = 0; n < 5 && !refused; n++) await post(stepSaying('FIRST')).then((answer) => (refused = answer), () => {});
  assert.match(refused?.text ?? '', /spend_cap_reached/);
  const booked = (await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data.bookedUsd);
  t.diagnostic(`booked ${booked.join(' + ')}`);
  assert.equal(booked.length, origin.responses().length);
  assert.ok(booked.length < 5 && booked.reduce((sum, usd) => sum + usd, 0) <= 3);
});

test('a step that keeps failing is asked again as it came until its time is up, then refused unsent; an answer and a new message each start from nothing', async (t) => {
  let plan = DOWN;
  const { origin, post, halted } = await started(t, { step: () => plan, stepFailingMs: 400 });
  assert.equal((await post(stepSaying('A'))).status, 500);
  assert.equal((await post(stepSaying('A'))).status, 500);
  await later(450);
  assert.equal((await post(stepSaying('B'))).status, 500, "another message's step has its own time");
  await later(450);
  assert.ok(stepRefused(await post(stepSaying('B'))));
  assert.equal(origin.responses().length, 3);
  // Answered within its time, the step goes on; asked once more, its time starts from nothing.
  assert.equal((await post(stepSaying('C'))).status, 500);
  plan = { text: 'WELL' };
  assert.equal((await post(stepSaying('C'))).status, 200);
  await later(450);
  plan = DOWN;
  assert.equal((await post(stepSaying('C'))).status, 500);
  assert.deepEqual(halted, []);
});

test("an old step's answer that breaks off once the next step is asked counts for neither", async () => {
  const broken = [];
  const steps = failingStep({ api: MUSE_STEPS, failingMs: 60_000 });
  const send = steps.fetch(async () => new Response(new ReadableStream({ start: (controller) => void broken.push(() => controller.error(new Error('broke off'))) })));
  const stepOf = (input) => ({ stream: true, input });
  const ask = async (input) => {
    assert.equal(steps.refused(stepOf(input)), undefined);
    return (await send('http://provider', { body: JSON.stringify(stepOf(input)) })).text().catch(() => {});
  };
  const old = Array.from({ length: STEP_TRIES_MOST }, () => ask('OLD'));
  await until(() => broken.length === STEP_TRIES_MOST, 'the old tries at the provider');
  const next = ask('NEW');
  broken.slice(0, STEP_TRIES_MOST).forEach((end) => end());
  await Promise.all(old);
  assert.equal(steps.refused(stepOf('NEW')), undefined);
  await until(() => broken.length > STEP_TRIES_MOST, 'the new try at the provider');
  broken.at(-1)();
  await next;
});

test('an answer that is arriving when the time is up is read to its end', async (t) => {
  let slow = false;
  const { post } = await started(t, { step: async () => (slow ? (await later(500), { text: 'WHOLE_ANSWER' }) : DOWN), stepFailingMs: 300 });
  assert.equal((await post(stepSaying('A'))).status, 500);
  slow = true;
  const answer = await post(stepSaying('A'));
  assert.deepEqual([answer.status, /WHOLE_ANSWER/.test(answer.text)], [200, true]);
});

test("only a step's own failures count: a summary's or a side call's neither start nor end its time, and a refused key or a wrong request is none", async (t) => {
  const refusedAs = (status, message, type) => ({ refused: { status, error: { message, type } } });
  const SPENT = ['Budget has been exceeded! Current cost: 1.2, Max budget: 1.0', 'budget_exceeded'];
  let plan = DOWN;
  const { origin, proxy, key, post } = await started(t, { step: (body) => (typeof plan === 'function' ? plan(body) : plan), stepFailingMs: 300 });
  for (const request of [summary(), writtenOut(), recorded('judge')]) await post(request);
  for (const answer of [refusedAs(400, ...SPENT), refusedAs(422, ...SPENT), refusedAs(429, ...SPENT), refusedAs(401, 'no such key', 'auth'), refusedAs(400, 'wrong', 'invalid_request_error'), refusedAs(422, 'wrong', 'invalid_request_error')]) {
    plan = answer;
    // A spent budget at 429, which a client reads as a rate limit, is answered at the status Muse never asks again on.
    assert.equal((await post(stepSaying('A'))).status, answer.refused.status === 429 ? 402 : answer.refused.status);
  }
  await later(350);
  plan = DOWN;
  assert.equal((await post(stepSaying('A'))).status, 500, 'its time had not begun');
  plan = { text: 'A summary.' };
  assert.equal((await post(summary())).status, 200);
  await later(350);
  assert.ok(stepRefused(await post(stepSaying('A'))), 'an answered summary did not end it');
});

test("the host's one-time note goes on the step after the summary, never on the summary, which is marked as no answer of the turn", async (t) => {
  const NOTE = 'About $0.02 left of this run: finish now with your answer.';
  const origin = await fakeResponses();
  t.after(() => origin.close());
  const asked = [];
  let told = false;
  const models = {
    note: () => (told ? undefined : ((told = true), NOTE)),
    beforeRequest: async (request) => (asked.push(request), { turn: 0 }),
    afterRequest: async () => {},
  };
  const proxy = await museProxy({ model: MODEL, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price })({ models, tools: ['echo'], halt: () => {} });
  t.after(() => proxy.close());
  for (const { headers, body } of [summary(), recorded('mainAfterTool')]) {
    const answer = await fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${proxy.env.META_API_KEY}` }, body: JSON.stringify(body) });
    assert.equal(answer.status, 200, await answer.text());
  }
  assert.deepEqual(origin.responses().map(({ body }) => JSON.stringify(body.input).includes(NOTE)), [false, true]);
  assert.deepEqual(asked.map(({ unanswered, noted }) => [unanswered, noted]), [[true, undefined], [undefined, true]]);
});

/** A Responses answer that did not finish, for `reason`, after the start of its text. */
const unfinished = (reason) => [{ type: 'response.incomplete', response: { id: 'r1', object: 'response', status: 'incomplete', incomplete_details: { reason }, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'HALF_SUMMARY' }] }], usage: { input_tokens: 45_000, output_tokens: 900 } } }];

test('a summary cut at its output limit or stopped by the content filter is handed on with no text, booked as billed, and does not end the run; a step the filter stops does', async (t) => {
  for (const reason of ['max_output_tokens', 'content_filter']) {
    const { post, ends, halted, logged } = await started(t, { step: () => ({ events: unfinished(reason) }) });
    const answer = await post(summary());
    assert.equal(answer.status, 200);
    const { status, output, usage } = JSON.parse(answer.text);
    assert.deepEqual([status, output, usage.output_tokens], ['incomplete', [], 900]);
    assert.deepEqual(ends.map((u) => [u.input, u.output]), [[45_000, 900]]);
    assert.deepEqual(halted, []);
    assert.equal(logged.filter(([message]) => message === MUSE_SUMMARY_UNFINISHED).length, 1);
    const step = await post(recorded('mainAfterTool'));
    assert.match(step.text, /HALF_SUMMARY/, "a step's own text goes on");
    assert.equal(halted.length, reason === 'content_filter' ? 1 : 0);
  }
});

test('a summary its client leaves is booked once, as a stopped request within what was held for it, and its late answer adds nothing', async (t) => {
  let answer;
  const late = new Promise((resolve) => (answer = resolve));
  const { origin, proxy, key, booking, ends, halted } = await started(t, { cap: 2, step: async () => (await late, { text: 'THE_SUMMARY' }) });
  const { headers, body } = summary();
  const client = new AbortController();
  const sent = fetch(`${proxy.baseUrl}/responses`, { method: 'POST', signal: client.signal, headers: { ...headers, authorization: `Bearer ${key}` }, body: JSON.stringify(body) }).catch(() => {});
  await until(() => origin.responses().length === 1, 'the summary at the provider');
  const held = booking.heldUsd();
  client.abort();
  await sent;
  await until(() => ends.length === 1, 'the stopped summary booked');
  const booked = booking.spentUsd();
  assert.equal(ends[0].estimated, true);
  assert.ok(booked > 0 && booked < held, `${booked} of ${held}`);
  assert.equal(booking.heldUsd(), 0, 'its hold given back');
  answer();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(ends.length, 1);
  assert.equal(booking.spentUsd(), booked);
  assert.deepEqual(halted, []);
});

test('what a step may not carry is refused before the provider is asked, and ends the run: Muse\'s own tools as recorded, a tool beside ours, another model, a key Muse does not send, a part or a part\'s key Muse does not send, a step not streamed, a role it does not send, a sub-agent\'s step', async (t) => {
  const { origin, post, key, booking, halted } = await started(t);
  const step = recorded('mainFirst');
  const ours = step.body.tools[0];
  const refused = [
    [recorded('mainOwnTools'), 403],
    [{ ...step, body: { ...step.body, tools: [{ ...ours, tools: [...ours.tools, { type: 'function', name: 'bash', parameters: {} }] }] } }, 403],
    [{ ...step, body: { ...step.body, tools: [ours, { type: 'web_search' }] } }, 403],
    [{ ...step, body: { ...step.body, model: 'muse-ember-1.1' } }, 403],
    [{ ...step, body: { ...step.body, previous_response_id: 'resp_1' } }, 403],
    [{ ...step, body: { ...step.body, include: ['web_search_call.action.sources'] } }, 403],
    [{ ...step, body: { ...step.body, input: [...step.body.input, { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] }] } }, 403],
    ...[{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }, { type: 'input_text', text: 'x', file_url: 'https://example.com/a.pdf' }, { type: 'some_later_part', text: 'x' }]
      .map((part) => [{ ...step, body: { ...step.body, input: [...step.body.input, { type: 'message', role: 'user', content: [part] }] } }, 403]),
    ...[[{ type: 'input_image', image_url: 'https://example.com/a.png' }], [{ type: 'summary_text', text: 'x', file_url: 'https://example.com/a.pdf' }]]
      .map((summary) => [{ ...step, body: { ...step.body, input: [...step.body.input, { type: 'reasoning', id: 'rs_1', summary, encrypted_content: 'e' }] } }, 403]),
    [{ ...step, body: { ...step.body, stream: false } }, 403],
    [{ ...step, body: Object.fromEntries(Object.entries(step.body).filter(([key]) => key !== 'stream')) }, 403],
    [{ ...step, headers: { ...step.headers, 'x-tbh-agent-role': 'planner' } }, 403],
    [{ ...step, headers: { ...step.headers, 'x-tbh-parent-thread-id': step.headers['x-tbh-thread-id'] } }, 403],
  ];
  for (const [request, status] of refused) assert.equal((await post(request)).status, status, JSON.stringify(request).slice(0, 160));
  assert.equal(halted.length, refused.length, 'each refused step ends the run');
  for (const words of halted) assert.match(words, /^model_request_refused: the runner refused Muse's request before it was sent \(403\)/);
  assert.match(halted[0], /Muse's own tools must stay off/);
  assert.deepEqual(halted.filter((words) => words.includes('the pinned Muse streams every step')).length, 2);
  assert.equal((await post(step, PROVIDER_KEY)).status, 401);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  assert.equal(key.length > 0, true);
});

test('an answer that calls a tool not ours, or holds any output item but a message, reasoning or a call of ours, ends the run as the watcher reads it; one that calls ours does not', async (t) => {
  const calls = ['mcp__agentrun.echo', 'muse.read_file', 'mcp__other.echo', 'echo'];
  const { post, halted, booking } = await started(t, { step: (_body, n) => ({ call: calls[n - 1], args: { text: 'x' } }) });
  for (let n = 0; n < calls.length; n++) assert.equal((await post(recorded('mainFirst'))).status, 200);
  assert.deepEqual(halted, Array(3).fill('tool_refused: the model called a tool this session does not have; the run ends.'));
  assert.equal(booking.turns(), calls.length, 'each answer the provider sent is booked');
  // A call the provider runs, an approval request, a custom tool's call, a type the API might add, an item with no type:
  // none is on the list, so each ends the run.
  for (const type of ['web_search_call', 'mcp_approval_request', 'custom_tool_call', 'some_later_item', undefined]) {
    const other = await started(t, { step: () => ({ events: answerEvents('h', { text: 'x' }).map((e) => (e.item ? { ...e, item: { id: 'x_1', type, status: 'completed' } } : e)) }) });
    assert.equal((await other.post(recorded('mainFirst'))).status, 200);
    assert.deepEqual(other.halted, [`tool_refused: the model's answer holds an output item of type ${JSON.stringify(type ?? null)}, none of message, reasoning or a call of ours; the run ends.`]);
  }
  // Lines ended by a bare CR, as the format allows; a last event that the answer's end closes, with no blank line.
  const ended = answerEvents('e', { text: 'x' });
  ended.at(-1).response.output = [{ id: 'x_2', type: 'mcp_approval_request' }];
  for (const raw of [sse(answerEvents('c', { call: 'muse.read_file' })).replaceAll('\n', '\r'), sse(ended).slice(0, -2)]) {
    const other = await started(t, { step: () => ({ raw }) });
    assert.equal((await other.post(recorded('mainFirst'))).status, 200);
    assert.equal(other.halted.length, 1, JSON.stringify(raw.slice(-80)));
  }
});

test('the watcher reads an event whose CRLF is split between two pieces, the CR in one and the LF in the next, as one event: a stray item halts once, a message none', () => {
  const event = (item) => `event: response.output_item.done\r\ndata: {"type":"response.output_item.done","output_index":0,\r\ndata: "item":${JSON.stringify(item)}}\r\n\r\n`;
  for (const [item, halts] of [[{ id: 'x_1', type: 'mcp_approval_request' }, 1], [{ id: 'msg_1', type: 'message', role: 'assistant', content: [] }, 0]]) {
    const told = [];
    const watcher = musePolicy({ model: MODEL, tools: ['echo'], onStray: (words) => told.push(words) }).watch();
    const text = event(item);
    const at = text.indexOf('\r\ndata: "item"') + 1;
    watcher.chunk(text.slice(0, at));
    watcher.chunk(text.slice(at));
    watcher.end();
    assert.equal(told.length, halts, `${item.type}: ${told.join(' | ')}`);
  }
});

test('under a cap, a step is sent with its output limited to what is left, and one past the cap is refused unsent and unbooked', async (t) => {
  // Each answer reports 20,000 output tokens: about $0.20 a step at these rates. The cap is $0.30, and a step at effort
  // high needs room for 17,408 output tokens at least ($0.17).
  const { origin, post, booking, ends, halted } = await started(t, { cap: 0.3, usage: { input_tokens: 1000, output_tokens: 20000 } });
  const first = await post(recorded('mainFirst'));
  assert.equal(first.status, 200, first.text);
  const sent = origin.responses()[0].body;
  assert.ok(sent.max_output_tokens < 128000 && sent.max_output_tokens >= 17408, `the cap limited the output to ${sent.max_output_tokens}`);
  const second = await post(recorded('mainAfterTool'));
  assert.equal(second.status, 402, 'the status Muse ends its turn on: it asks again for minutes on a 400');
  assert.match(second.text, /spend_cap_reached/);
  assert.equal(origin.responses().length, 1, 'the refused step never reached the provider');
  assert.equal(ends.length, 1);
  assert.equal(booking.spentUsd(), ends[0].usd);
  assert.deepEqual(halted, [], 'the cap ends the turn in its own words, not the policy\'s');
});

test('the policy estimates the tokens of reasoning, text and tool arguments as they stream', () => {
  const policy = musePolicy({ model: MODEL, tools: ['echo'] });
  const tokens = (type, delta) => policy.contentTokensOf(`data: ${JSON.stringify({ type, delta })}\n\n`);
  assert.deepEqual([tokens('response.reasoning_summary_text.delta', 'abcd'), tokens('response.output_text.delta', '漢字'), tokens('response.function_call_arguments.delta', '{"a":"b"}'), tokens('response.output_item.added', 'abcd')], [1, 1.25, 2.25, 0]);
});

test('the policy: recorded steps pass whole (a tool\'s result, a resumed history), and its usage, cut, filter, note and limit are read as the API writes them', () => {
  const policy = musePolicy({ model: MODEL, tools: ['echo'], maxOutputTokens: 64000 });
  assert.deepEqual(policy.routes.map((r) => `${r.method} ${r.path}${r.local ? ` (here, ${r.local})` : ''}`), ['GET /muse-code/models (here, 200)', 'POST /v1/responses']);
  assert.deepEqual(policy.routes[1].headers, ['accept']);
  for (const name of ['mainFirst', 'mainAfterTool', 'mainAfterResume']) {
    const { headers, body } = recorded(name);
    const out = policy.apply(body, policy.routes[1], { headers });
    assert.deepEqual({ ...out, max_output_tokens: 128000 }, body, `${name} goes on as Muse sent it`);
    assert.equal(out.max_output_tokens, 64000);
  }
  assert.equal(policy.keyOf({ authorization: 'Bearer k' }), 'k');
  assert.deepEqual(policy.authHeaders('c'), { authorization: 'Bearer c' });
  const { headers, body } = recorded('mainFirst');
  const out = policy.apply(body, policy.routes[1], { headers });
  assert.equal(policy.outputAsked(out), 64000);
  assert.equal(policy.effortOf(out), 'high');
  assert.equal(policy.limitOutput(out, 2000).max_output_tokens, 2000);
  assert.deepEqual(policy.addNote(out, 'wrap up').input.at(-1), { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'wrap up' }] });
  const usage = { input_tokens: 1200, output_tokens: 300, input_tokens_details: { cached_tokens: 1000 }, output_tokens_details: { reasoning_tokens: 120 } };
  const stream = sse(answerEvents('1', { text: 'hi' }, { usage }));
  assert.deepEqual(museUsage(stream), { input: 200, output: 300, cacheRead: 1000, reasoning: 120 });
  assert.equal(museUsage(stream.split('event: response.completed')[0]), undefined, 'a stream that never ended reports no usage');
  // A terminal line longer than the proxy keeps is not read whole: an unknown cost, never one read from its end.
  assert.equal(museUsage(stream.split('\n').filter((line) => line.includes('response.completed')).at(-1).slice(40)), undefined);
  assert.deepEqual(policy.cut(sse(answerEvents('2', { text: 'hi' }, { usage, status: 'incomplete' })), []), { outputTokens: 300 });
  assert.equal(policy.cut(stream, []), undefined);
  assert.equal(policy.filtered(stream, []), false);
  // Lines ended by a bare CR, as server-sent events allow: the usage, a cut and a filter's stop are read alike.
  const cr = (text) => text.replaceAll('\n', '\r');
  assert.deepEqual(museUsage(cr(stream)), { input: 200, output: 300, cacheRead: 1000, reasoning: 120 });
  // Its terminal response is read whole, so a `usage` after its own (in an annotation of its output) is never taken.
  const later = answerEvents('4', { text: 'hi' }, { usage });
  const { usage: own, output, ...rest } = later.at(-1).response;
  later.at(-1).response = { ...rest, usage: own, output: [{ ...output[0], content: [{ type: 'output_text', text: 'hi', annotations: [{ type: 'note', usage: { input_tokens: 7, output_tokens: 7 } }] }] }] };
  assert.deepEqual(museUsage(cr(sse(later))), { input: 200, output: 300, cacheRead: 1000, reasoning: 120 });
  assert.deepEqual(policy.cut(cr(sse(answerEvents('2', { text: 'hi' }, { usage, status: 'incomplete' }))), []), { outputTokens: 300 });
  const stopped = answerEvents('3', { text: 'hi' }, { usage, status: 'incomplete' });
  stopped.at(-1).response.incomplete_details = { reason: 'content_filter' };
  assert.equal(policy.filtered(cr(sse(stopped)), []), true);
});

test('an answer in bare-CR lines that the provider stopped on its content filter ends the run through onFiltered', async (t) => {
  const events = answerEvents('f', { text: 'x' }, { status: 'incomplete' });
  events.at(-1).response.incomplete_details = { reason: 'content_filter' };
  const { post, halted } = await started(t, { step: () => ({ raw: sse(events).replaceAll('\n', '\r') }) });
  assert.equal((await post(recorded('mainFirst'))).status, 200);
  assert.deepEqual(halted, ['content_filter: the model provider stopped this answer']);
});

test('a usage only a non-terminal event carries is never booked: an answer cut short after it, its text streamed, books an unknown cost', async (t) => {
  const [created, added, delta] = answerEvents('p', { text: 'text the model streamed' });
  const progress = { type: 'response.in_progress', response: { ...created.response, usage: { input_tokens: 1000, output_tokens: 0 } } };
  const dropped = sse([created, progress, added, delta]);
  assert.equal(museUsage(dropped), undefined);
  // Nor one a whole body says while it is still in progress: only a response that ended counts the answer.
  assert.equal(museUsage(JSON.stringify(progress.response)), undefined);
  assert.deepEqual(museUsage(JSON.stringify({ ...progress.response, status: 'completed' })), { input: 1000, output: 0, cacheRead: 0 });
  const { post, ends } = await started(t, { step: () => ({ raw: dropped }) });
  assert.equal((await post(recorded('mainFirst'))).status, 200);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].usd, null, 'an unknown cost, never 1000 in and 0 out');
});

test('a terminal event that repeats long instructions and tools, past the 64 KiB kept of other answers, books its own usage', async (t) => {
  const usage = { input_tokens: 25147, output_tokens: 977, input_tokens_details: { cached_tokens: 1000 } };
  const ending = (chars) => {
    const events = answerEvents('long', { text: 'hi' }, { usage });
    const { usage: own, ...rest } = events.at(-1).response;
    events.at(-1).response = { ...rest, instructions: 'i'.repeat(chars), usage: own, tools: [{ type: 'function', name: 'x', description: 'd'.repeat(chars) }] };
    return sse(events);
  };
  const raws = [ending(90_000), ending(1_100_000)];
  const { post, ends } = await started(t, { step: () => ({ raw: raws.shift() }) });
  assert.equal((await post(recorded('mainFirst'))).status, 200);
  assert.equal((await post(recorded('mainFirst'))).status, 200);
  assert.equal(ends.length, 2);
  assert.equal(ends[0].usd, price(MODEL, { input: 24147, output: 977, cacheRead: 1000 }));
  assert.equal(ends[1].usd, null, 'one longer than Muse\'s window is an unknown cost, never read in part');
});

test('an answer whose only usage is a zero one echoed in its tools, or whose end reads no input, is booked at an unknown cost, never $0; one that reads its input books its counts', async (t) => {
  // Cut short before its end: its one `usage` is a zero one, in a tool's schema response.created echoes.
  const created = { type: 'response.created', response: { id: 'resp_z', object: 'response', status: 'in_progress', output: [], tools: [{ type: 'function', name: 'x', parameters: { type: 'object', properties: {}, usage: { input_tokens: 0, output_tokens: 0 } } }] } };
  const interrupted = sse([created]);
  assert.equal(museUsage(interrupted), undefined);
  assert.equal(museUsage(sse(answerEvents('z', { text: 'x' }, { usage: { input_tokens: 0, output_tokens: 5 } }))), undefined);
  assert.deepEqual(museUsage(sse(answerEvents('n', { text: 'x' }, { usage: { input_tokens: 10, output_tokens: 5 } }))), { input: 10, output: 5, cacheRead: 0 });
  // The tokens written to the cache are out of input too, as those read from it; together never more than it holds.
  const cached = (details) => museUsage(sse(answerEvents('w', { text: 'x' }, { usage: { input_tokens: 1000, output_tokens: 5, input_tokens_details: details } })));
  assert.deepEqual(cached({ cached_tokens: 300, cache_write_tokens: 200 }), { input: 500, output: 5, cacheRead: 300, cacheWrite: 200 });
  assert.deepEqual(cached({ cached_tokens: 900, cache_write_tokens: 400 }), { input: 0, output: 5, cacheRead: 900, cacheWrite: 100 });
  assert.equal(museUsage(sse(answerEvents('w', { text: 'x' }, { usage: { input_tokens: 0, output_tokens: 5, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } }))), undefined);
  const { post, ends } = await started(t, { step: () => ({ raw: interrupted }) });
  assert.equal((await post(recorded('mainFirst'))).status, 200);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].usd, null, 'an unknown cost');
});

test('the tools are our namespace under the start\'s server name, holding only the session\'s tools; a step that offers none passes', () => {
  const step = recorded('mainFirst');
  const named = (server) => ({ ...step.body, tools: [{ ...step.body.tools[0], name: `mcp__${server}` }] });
  assert.doesNotThrow(() => applyMuse(named('ar3f12ab'), { model: MODEL, tools: ['echo'], server: 'ar3f12ab' }, step));
  assert.throws(() => applyMuse(named('agentrun'), { model: MODEL, tools: ['echo'], server: 'ar3f12ab' }, step), /a tool this session does not have/);
  assert.throws(() => applyMuse(step.body, { model: MODEL, tools: ['look_up'] }, step), /a tool this session does not have/);
  assert.doesNotThrow(() => applyMuse({ ...step.body, tools: [] }, { model: MODEL, tools: [] }, step));
  assert.equal(museToolName('echo', 'ar3f12ab'), 'mcp__ar3f12ab.echo');
  assert.equal(museRefusedWords({ status: 400, message: MUSE_SIDE_REFUSED }), undefined);
  assert.throws(() => applyMuse(step.body, { model: MODEL, tools: ['echo'] }, {}), (e) => e.status === 403);
});

test('a written-out summary its client leaves counts nothing as cached of the ordinary one before it; an ordinary one left there does', async (t) => {
  const left = async (request) => {
    const { origin, proxy, key, post, writer } = await started(t, {
      cap: 50, usage: { input_tokens: 1100, output_tokens: 100, input_tokens_details: { cached_tokens: 600 } },
      step: (_body, n) => (n === 1 ? { text: 'THE_SUMMARY' } : new Promise(() => {})),
    });
    assert.equal((await post(summary())).status, 200);
    const leave = new AbortController();
    const sent = fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { ...request.headers, authorization: `Bearer ${key}` }, body: JSON.stringify(request.body), signal: leave.signal }).catch(() => {});
    await until(() => origin.responses().length === 2, 'the second summary at the provider');
    leave.abort();
    await sent;
    let turns = [];
    for (let waited = 0; turns.length < 2; waited += 5) {
      assert.ok(waited < 5000, 'the stop was never booked');
      await new Promise((resolve) => setTimeout(resolve, 5));
      turns = (await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
    }
    const [, { rule, stoppedCachedTokens, stoppedCostUsd, bookedUsd }] = turns;
    t.diagnostic(JSON.stringify({ rule, stoppedCachedTokens, stoppedCostUsd, bookedUsd }));
    return { rule, stoppedCachedTokens };
  };
  assert.deepEqual(await left(writtenOut()), { rule: 'stopped', stoppedCachedTokens: undefined });
  assert.deepEqual(await left(summary()), { rule: 'stopped', stoppedCachedTokens: 600 });
});

test("a step stopped before its answer ends counts what the answer before it reported cached at the cache-read rate, on Muse's own bodies", async (t) => {
  const stoppedAfter = async (details) => {
    const begun = answerEvents('002', { text: 'BEGUN' }).slice(0, 3);
    const { proxy, key, post, writer } = await started(t, {
      cap: 50, usage: { input_tokens: 1100, output_tokens: 100, input_tokens_details: details },
      // The second answer ends without its terminal event: cut by its client below, once its text began.
      step: (_body, n) => (n === 1 ? { text: 'First.' } : { events: begun, open: true }),
    });
    assert.equal((await post(recorded('mainFirst'))).status, 200);
    const next = recorded('mainAfterTool');
    const leave = new AbortController();
    const response = await fetch(`${proxy.baseUrl}/responses`, { method: 'POST', headers: { ...next.headers, authorization: `Bearer ${key}` }, body: JSON.stringify(next.body), signal: leave.signal });
    let read = '';
    try {
      for await (const piece of response.body) if ((read += Buffer.from(piece).toString()).includes('BEGUN')) leave.abort();
    } catch { /* left */ }
    const turns = async () => (await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
    for (let waited = 0; (await turns()).length < 2; waited += 5) {
      if (waited > 5000) throw new Error('the stop was never booked');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return (await turns())[1];
  };
  const cold = await stoppedAfter({ cached_tokens: 0 });
  assert.deepEqual([cold.rule, cold.stoppedCachedTokens], ['stopped', undefined]);
  const read = await stoppedAfter({ cached_tokens: 600 });
  assert.deepEqual([read.rule, read.stoppedCachedTokens], ['stopped', 600], 'no written figure: 0 written');
  assert.ok(Math.abs(cold.bookedUsd - read.bookedUsd - 600 * (RATES.input - RATES.cacheRead) / 1e6) < 1e-9, `${cold.bookedUsd} against ${read.bookedUsd}`);
  const written = await stoppedAfter({ cached_tokens: 600, cache_write_tokens: 300 });
  assert.equal(written.stoppedCachedTokens, 900, 'read and written');
});
