// Codex summarises a conversation at 90% of its window, and a turn's budget (the kernel's turn-budget.ts) stops handing
// out results a reserve under the window. On a window under 163,840 tokens the second came first: a long turn stood just
// under Codex's own point, every result was answered "not shown", and the model went on asking without a summary. Codex
// is told to summarise earlier there (config.ts codexSummaryLimit). The real pinned Codex, its model a scripted fetch: no
// credentials, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { answerReserve, resultsEnd } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { findCodex } from '../dist/binary.js';
import { CODEX_SUMMARY_SHARE, codexConfig, codexSummaryLimit } from '../dist/config.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
/** The run's step for a summary, the words of a Pi run's timeline. */
const STEP = 'Summarized older context';
const base = { model: 'gpt-5.5', baseUrl: 'http://127.0.0.1:1/v1', envKey: 'K' };

test("Codex summarises before a turn's results run out, on every window; one of 163,840 or more keeps Codex's own point", () => {
  for (const window of [8_000, 16_000, 32_000, 64_000, 100_000, 128_000, 163_839, 163_840, 163_841, 200_000, 272_000, 400_000, 1_050_000]) {
    const own = Math.floor(window * CODEX_SUMMARY_SHARE);
    const at = codexSummaryLimit(window) ?? own;
    assert.ok(at <= resultsEnd(window), `${window}: summarises at ${at}, results end at ${resultsEnd(window)}`);
    assert.ok(at >= window / 2, `${window}: at least half the window is worked in`);
    if (window < 163_840) assert.equal(resultsEnd(window) - at, answerReserve(window), `${window}: a reserve of room for the result before the summary`);
    else assert.equal('model_auto_compact_token_limit' in codexConfig({ ...base, contextWindow: window }), false, `${window}: Codex's own`);
  }
  assert.equal(codexConfig({ ...base, contextWindow: 128_000 }).model_auto_compact_token_limit, 95_232);
});

test("a host's own config can only lower the point Codex summarises at", () => {
  const limit = (asked) => codexConfig({ ...base, contextWindow: 128_000, extra: { model_auto_compact_token_limit: asked } }).model_auto_compact_token_limit;
  assert.equal(limit(60_000), 60_000);
  for (const asked of [120_000, 0, -1, 'never']) assert.equal(limit(asked), 95_232, String(asked));
  assert.equal(codexConfig({ ...base, contextWindow: 272_000, extra: { model_auto_compact_token_limit: 200_000 } }).model_auto_compact_token_limit, 200_000, 'as before where the harness sets none');
});

const words = (text) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const lookup = (files) => files.map((file) => ({ type: 'function_call', name: 'read', arguments: JSON.stringify({ file }) }));
/** One code-mode script that reads `files` together and shows the model each. */
const script = (files) => [{ type: 'custom_tool_call', name: 'exec', input: `for (const r of await Promise.all(${JSON.stringify(files)}.map((file) => tools.read({ file })))) text(r);` }];

/** A session on a window of 128,000 whose model is `answer(request)`: the items it says, or a Response of its own.
 *  Each request: its size in tokens as the provider reports it (`perToken` characters each), whether it asks for the
 *  summary, whose it is (a sub-agent's path), and how many results in it are withheld. */
function world(t, { model = 'gpt-5.5', chars = 20_000, perToken = 4, window = 128_000, subagents, answer, reading, booking }) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [], events = [];
  let n = 0;
  const adapter = codexAdapter({
    model,
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(dir, 'sessions'),
    ...(subagents ? { subagents } : {}),
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const text = JSON.stringify([body.instructions, body.tools, body.input]);
      const request = {
        size: Math.ceil(text.length / perToken), text, signal: init.signal,
        summary: /CONTEXT CHECKPOINT COMPACTION/.test(JSON.stringify(body.input.at(-1))),
        // The texts of the results since the model's last answer.
        printed: body.input.slice(body.input.findLastIndex((item) => /_call$/.test(item.type)) + 1).filter((item) => /_call_output$/.test(item.type)).flatMap((item) => (typeof item.output === 'string' ? [item.output] : item.output.map((part) => part.text ?? ''))),
        // Only the sub-agent's conversation is ever summarised where there is one, and its summary drops the message that names it.
        who: body.input.findLast((item) => item.type === 'agent_message' && item.recipient !== '/root')?.recipient ?? (subagents && text.includes('THE-SUMMARY') ? '/root/reader' : '/root'),
        withheld: body.input.filter((item) => /_call_output$/.test(item.type) && JSON.stringify(item.output).includes('not shown: this result')).length,
      };
      requests.push(request);
      const items = await answer(request);
      if (items instanceof Response) return items;
      const id = `r${++n}`;
      const size = items.size ?? request.size;
      const usage = { input_tokens: size, input_tokens_details: { cached_tokens: 0 }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: size + 200 };
      return stream([
        { type: 'response.created', response: { id } },
        ...items.map((item, i) => ({ type: 'response.output_item.done', output_index: i, item: { ...item, id: `i_${id}_${i}`, ...(item.type === 'message' ? {} : { call_id: `call_${id}_${i}` }) } })),
        { type: 'response.completed', response: { id, usage } },
      ]);
    },
  });
  const read = { name: 'read', description: 'Read a file.', inputSchema: { type: 'object', properties: { file: { type: 'number' } } }, replay: 'never', call: async ({ file }) => {
    await reading?.(file);
    return { text: `FILE-${file} ${'word '.repeat(chars / 5)}` };
  } };
  const store = memorySessionStore();
  const open = async () => {
    const writer = await store.open('s1');
    const session = await adapter.open({ key: 's1', label: 'root', system: ['HOST RULES'], tools: [read], context: 'fresh', contextWindow: window }, {
      writer, signal: new AbortController().signal,
      models: booking ? await booking(writer) : { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} },
      onEvent: (event) => events.push(event), gate: async () => 'allow',
    });
    t.after(() => session.close());
    return session;
  };
  const steps = () => events.filter((event) => event.type === 'notice' && event.text === STEP);
  /** The calls and the summary steps in the order the host heard them, each stretch of calls once. */
  const order = () => events.flatMap((event) => (event.type === 'tool_end' ? ['calls'] : event.type === 'notice' && event.text === STEP ? ['summary'] : [])).filter((one, i, all) => one !== all[i - 1]);
  return { requests, events, steps, order, open };
}
const stream = (events) => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const sizes = (requests) => requests.map((one) => `${one.summary ? 'S' : ''}${one.size}${one.withheld ? `(${one.withheld} withheld)` : ''}`).join(' ');

/** A turn of `reads` reads, `atOnce` at a time: its requests. */
async function longTurn(t, { reads, atOnce = 1, ask = lookup, ...options }) {
  let asked = 0;
  const w = world(t, { ...options, answer: ({ summary }) => (summary ? [words('THE-SUMMARY')] : asked >= reads ? [words('All read.')] : ask(Array.from({ length: atOnce }, () => ++asked))) });
  const session = await w.open();
  await session.send('Read the files.');
  assert.deepEqual(await session.turnEnd(), { status: 'completed' }, sizes(w.requests));
  return w.requests;
}

for (const model of ['gpt-5.5', 'claude-haiku-5-5']) {
  test(`${model}: a turn that fills a 128K window is summarised, and every read of it reaches the model whole`, { skip, timeout: 90_000 }, async (t) => {
    const requests = await longTurn(t, { model, reads: 40 });
    assert.ok(requests.some((one) => one.summary), `a summary was asked for: ${sizes(requests)}`);
    assert.equal(requests.filter((one) => one.withheld).length, 0, sizes(requests));
    assert.ok(Math.max(...requests.map((one) => one.size)) < resultsEnd(128_000), sizes(requests));
  });
}

test('five long reads at once: Codex summarises before the next request, every request fits the window, and each read a step takes in is whole', { skip, timeout: 90_000 }, async (t) => {
  // MUTATION: the results held to what the turn has left reach the model cut, then withheld.
  const requests = await longTurn(t, { reads: 60, chars: 48_000, atOnce: 5 });
  assert.ok(requests.filter((one) => one.summary).length >= 4, sizes(requests));
  assert.ok(Math.max(...requests.map((one) => one.size)) < 128_000, sizes(requests));
  const steps = requests.filter((one) => !one.summary);
  assert.deepEqual(steps.flatMap((one) => one.printed).filter((text) => text.length < 48_000), [], sizes(requests));
});

test("a code-mode model, whose scripts' reads no turn budget holds: every request, the summary's own included, fits the window", { skip, timeout: 90_000 }, async (t) => {
  const requests = await longTurn(t, { model: 'gpt-6-luna', reads: 60, atOnce: 3, perToken: 3, ask: script });
  assert.ok(requests.some((one) => one.summary), sizes(requests));
  assert.ok(Math.max(...requests.map((one) => one.size)) < 128_000, sizes(requests));
  assert.equal(requests.filter((one) => one.withheld).length, 0, sizes(requests));
});

for (const perToken of [4, 1.5]) {
  test(`across summaries, what a request is counted at from the records is never under what it bills or the bound it is admitted by (${perToken} characters a token)`, { skip, timeout: 90_000 }, async (t) => {
    const counted = [];
    const bounds = [];
    const booking = async (writer) => (await modelPortFor(writer, { key: 's1', beforeRequest: (request) => { counted.push(request.inputTokensCounted); bounds.push(request.inputTokensMax); return { holdUsd: 0 }; } })).models;
    let asked = 0;
    const w = world(t, { booking, perToken, window: 128_000, chars: 8_000, answer: ({ summary }) => (summary ? [words('THE-SUMMARY')] : asked >= 60 ? [words('All read.')] : lookup([++asked])) });
    const session = await w.open();
    await session.send('Read the files.');
    assert.deepEqual(await session.turnEnd(), { status: 'completed' }, sizes(w.requests));
    const first = w.requests.findIndex((one) => one.summary);
    assert.ok(first > 0 && first < w.requests.length - 2, `a summary, and requests after it: ${sizes(w.requests)}`);
    assert.ok(counted[first + 1] !== undefined, `the request after the summary has a figure: ${JSON.stringify(counted)}`);
    assert.deepEqual(w.requests.flatMap((one, i) => (counted[i] !== undefined && counted[i] < Math.min(one.size, bounds[i]) ? [{ i, counted: counted[i], billed: one.size, bound: bounds[i] }] : [])), [], `${sizes(w.requests)} / ${JSON.stringify(counted)}`);
  });
}

test("a sub-agent's own long turn is summarised as the main one's", { skip, timeout: 90_000 }, async (t) => {
  let asked = 0, spawned = false;
  const w = world(t, { subagents: { maxThreads: 2 }, answer: ({ who, summary }) => {
    if (who === '/root') return spawned ? [words('Waiting.')] : ((spawned = true), [{ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', arguments: JSON.stringify({ task_name: 'reader', message: 'read them', fork_turns: 'none' }) }]);
    return summary ? [words('THE-SUMMARY')] : asked >= 24 ? [words('All read.')] : lookup([++asked]);
  } });
  const session = await w.open();
  await session.send('Have them read.');
  assert.equal((await session.turnEnd()).status, 'completed');
  for (const end = Date.now() + 40_000; asked < 24 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  const own = w.requests.filter((one) => one.who !== '/root');
  assert.equal(asked, 24, sizes(own));
  assert.ok(w.requests.some((one) => one.summary), sizes(w.requests));
  // Its summaries are steps of its own conversation.
  for (const end = Date.now() + 10_000; w.steps().length < w.requests.filter((one) => one.summary).length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.steps().length, w.requests.filter((one) => one.summary).length, JSON.stringify(w.steps()));
  assert.ok(w.steps().every((event) => typeof event.conversation === 'string'), JSON.stringify(w.steps()));
  assert.ok(Math.max(...own.map((one) => one.size)) < resultsEnd(128_000), sizes(own));
});

test('a conversation summarised twice has two steps, in the order of the work, and the session opened again says neither again', { skip, timeout: 90_000 }, async (t) => {
  let asked = 0, after = 0, lost = true, late;
  const reached = new Promise((resolve) => (late = resolve));
  // The turn is left open two requests after the second summary, as a runner lost there leaves it.
  const w = world(t, { answer: ({ summary, signal }) => {
    if (summary) return [words('THE-SUMMARY')];
    if (!lost) return [words('All read.')];
    if (w.requests.filter((one) => one.summary).length === 2 && ++after === 3) return new Promise((_, no) => { signal?.addEventListener('abort', () => no(signal.reason), { once: true }); late(); });
    return lookup([++asked]);
  } });
  const first = await w.open();
  await first.send('Read the files.');
  await reached;
  assert.deepEqual(w.order(), ['calls', 'summary', 'calls', 'summary', 'calls'], sizes(w.requests));
  assert.equal(w.steps().length, 2);
  assert.ok(w.steps().every((event) => event.conversation === undefined));
  await first.close();
  lost = false;
  const heard = w.events.length;
  const again = await w.open();
  await again.recover();
  assert.deepEqual(await again.turnEnd(), { status: 'completed' }, sizes(w.requests));
  assert.equal(w.requests.filter((one) => one.summary).length, 2, sizes(w.requests));
  assert.deepEqual(w.events.slice(heard).filter((event) => event.type === 'notice' && event.text === STEP), []);
});

test('a session left above the point, opened again by a new process, is summarised once and goes on', { skip, timeout: 90_000 }, async (t) => {
  const w = world(t, { answer: ({ summary, text }) => (summary ? [words('THE-SUMMARY')] : text.includes('And now?') ? [words('Going on.')] : Object.assign([words('Read.')], { size: 108_000 })) });
  const first = await w.open();
  await first.send('Read the files.');
  assert.deepEqual(await first.turnEnd(), { status: 'completed' });
  await first.close();
  const again = await w.open();
  await again.send('And now?');
  assert.deepEqual(await again.turnEnd(), { status: 'completed' });
  assert.deepEqual(w.requests.map((one) => one.summary), [false, true, false], sizes(w.requests));
  assert.equal(w.steps().length, 1);
  assert.match(w.requests[2].text, /THE-SUMMARY/);
});

test('a process that ends after two long reads of a full conversation: the next one summarises, and that request holds what fits the window', { skip, timeout: 90_000 }, async (t) => {
  // Codex writes an answer's token count once its calls are over, and the last read never is.
  // MUTATIONS: without lostTokenCount the conversation is sent on, past the window, with no summary; driveOn without
  // journalTurn sends the summary's request with both reads whole, past the window.
  // The last is the one that begins last, whichever it is: Codex sends the three together, and they run one at a time.
  let last;
  const reached = new Promise((resolve) => (last = resolve));
  let begun = 0;
  let asked = false;
  const w = world(t, { chars: 90_000, reading: () => (++begun === 3 ? (last(), new Promise(() => {})) : undefined), answer: ({ summary }) => {
    if (summary) return [words('THE-SUMMARY')];
    if (asked) return [words('Done.')];
    asked = true;
    return lookup([1, 2, 3]);
  } });
  const first = await w.open();
  await first.send(`Read the files.${' word'.repeat(64_000)}`);
  await reached;
  await first.close();
  const again = await w.open();
  await again.recover();
  assert.deepEqual(await again.turnEnd(), { status: 'completed' }, sizes(w.requests));
  const summary = w.requests.find((one) => one.summary);
  assert.ok(summary, sizes(w.requests));
  assert.ok(summary.size < 128_000, sizes(w.requests));
  const room = (resultsEnd(128_000) - w.requests[0].size - 200) * 3;
  assert.ok(total(summary.printed) <= room && total(summary.printed) > room * 0.9, `${total(summary.printed)} characters of results, room for ${room}`);
});

test('a stop while the summary is being written ends the turn as stopped, and the next message goes on', { skip, timeout: 90_000 }, async (t) => {
  let asked = 0, stopped = false, writing;
  const summarising = new Promise((resolve) => (writing = resolve));
  const w = world(t, { answer: ({ summary, signal, text }) => {
    if (summary && !stopped) return new Promise((_, no) => { signal?.addEventListener('abort', () => no(signal.reason), { once: true }); writing(); });
    return summary ? [words('THE-SUMMARY')] : text.includes('Go on.') ? [words('Went on.')] : lookup([++asked]);
  } });
  const session = await w.open();
  await session.send('Read the files.');
  await summarising;
  stopped = true;
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, 'interrupted');
  assert.equal(w.steps().length, 0, 'a summary that was stopped is no step');
  await session.send('Go on.');
  assert.deepEqual(await session.turnEnd(), { status: 'completed' }, sizes(w.requests));
});

for (const [how, answer] of [
  ['refused', () => new Response(JSON.stringify({ error: { message: 'refused by the provider', type: 'invalid_request_error', code: 'invalid_prompt' } }), { status: 400, headers: { 'content-type': 'application/json' } })],
  ['cut off', () => stream([
    { type: 'response.created', response: { id: 'cut' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index: 0, delta: 'HALF-SUMMARY' },
    { type: 'response.incomplete', response: { id: 'cut', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 96_000, output_tokens: 5, total_tokens: 96_005 } } },
  ])],
]) {
  test(`a summary ${how} fails the turn aloud, and the next turn has the whole conversation, never half a summary`, { skip, timeout: 90_000 }, async (t) => {
    let asked = 0, failed = false;
    const w = world(t, { answer: ({ summary, text }) => (summary ? (failed ? [words('THE-SUMMARY')] : ((failed = true), answer())) : text.includes('Go on.') || text.includes('THE-SUMMARY') ? [words('Went on.')] : lookup([++asked])) });
    const session = await w.open();
    await session.send('Read the files.');
    const ended = await session.turnEnd();
    assert.equal(ended.status, 'failed', JSON.stringify(ended));
    assert.equal(w.steps().length, 0, 'a summary that failed is no step');
    const before = w.requests.length;
    await session.send('Go on.');
    assert.deepEqual(await session.turnEnd(), { status: 'completed' }, sizes(w.requests));
    const next = w.requests[before];
    assert.ok(next.summary && next.text.includes('FILE-1 ') && next.text.includes(`FILE-${asked} `), `the next summary is of the whole conversation: ${sizes(w.requests)}`);
    assert.ok(w.requests.every((one) => !one.text.includes('HALF-SUMMARY')), 'no half summary');
  });
}

// A code-mode script says itself how much it prints, and Codex looks at its size only once it is back. The provider's count
// of the first request is given, so one step stands for a long conversation.
const prints = (limit, chars) => [{ type: 'custom_tool_call', name: 'exec', input: `// @exec: {"max_output_tokens": ${limit}}\ntext("PRINTED " + "word ".repeat(${chars / 5}));` }];
const waits = (cell, limit) => [{ type: 'function_call', name: 'wait', arguments: JSON.stringify({ cell_id: cell, yield_time_ms: 10_000, max_tokens: limit }) }];
const total = (texts) => texts.reduce((sum, text) => sum + text.length, 0);

/** A turn whose conversation holds `held` tokens when `ask` prints: its requests from that one on. */
async function printedAt(t, { held, ask, ...options }) {
  let step = 0;
  const w = world(t, { model: 'gpt-6.3-astra', window: 272_000, ...options, answer: (request) => {
    if (request.summary) return [words('THE-SUMMARY')];
    const items = ask[step++]?.(request);
    return items ? Object.assign(items, { size: held }) : [words('Done.')];
  } });
  const session = await w.open();
  await session.send('Print the file.');
  assert.deepEqual(await session.turnEnd(), { status: 'completed' }, sizes(w.requests));
  return w.requests;
}

for (const [how, window, held, ask] of [
  ['one script that asks for 90,000 tokens', 272_000, 240_000, [() => prints(90_000, 360_000)]],
  ['one script that asks for 90,000 tokens on a window of 128,000', 128_000, 90_000, [() => prints(90_000, 360_000)]],
  ['four scripts in one answer', 272_000, 240_000, [() => [1, 2, 3, 4].flatMap(() => prints(10_000, 40_000))]],
  ['a wait that asks for 60,000 tokens', 272_000, 240_000, [
    () => [{ type: 'custom_tool_call', name: 'exec', input: '// @exec: {"yield_time_ms": 10}\nawait new Promise((r) => setTimeout(r, 400)); text("PRINTED " + "word ".repeat(40000));' }],
    ({ text }) => waits(/cell ID (\w+)/.exec(text)[1], 60_000),
  ]],
]) {
  test(`${how}: the summary's request holds what fits the window, and the turn goes on from the summary`, { skip, timeout: 90_000 }, async (t) => {
    const requests = await printedAt(t, { window, held, ask });
    const at = requests.findIndex((one) => one.summary);
    assert.ok(at > 0, sizes(requests));
    const room = (resultsEnd(window) - held - 200) * 3;
    const { printed } = requests[at];
    assert.ok(total(printed) <= room && total(printed) > room * 0.9, `${total(printed)} characters printed, room for ${room}`);
    assert.ok(printed.some((text) => text.includes('PRINTED word') && /kept \d+ of \d+ characters/.test(text)), 'the start of what was printed, and that it was cut');
    assert.equal(requests.filter((one) => one.summary).length, 1, sizes(requests));
    assert.match(requests[at + 1].text, /THE-SUMMARY/);
  });
}

test('a large script output with room left, and a summary whose results fit, are sent as Codex wrote them', { skip, timeout: 90_000 }, async (t) => {
  const early = await printedAt(t, { held: 100_000, ask: [() => prints(90_000, 360_000)] });
  assert.equal(early.some((one) => one.summary), false, sizes(early));
  assert.ok(total(early.at(-1).printed) > 350_000, 'whole');
  const late = await printedAt(t, { held: 243_000, ask: [() => prints(8_000, 32_000)] });
  const summary = late.find((one) => one.summary);
  assert.ok(summary, sizes(late));
  assert.ok(total(summary.printed) > 32_000 && !/kept \d+ of/.test(summary.printed.join('')), 'whole');
});
