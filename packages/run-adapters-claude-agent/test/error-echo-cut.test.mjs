// An answer the CLI made itself (model `<synthetic>`) is held until the next message or the turn's result, so the
// result can drop it when it is the exact echo of the turn's error. A turn cut before any result (an interrupt, the
// session closed, the host's stop, the CLI exiting mid-turn) has no result to tell an error from an answer, so it is
// never said or written as one: a stopped turn tells it as a notice (marked when the CLI said it reports an error), and
// a CLI that exited is started again with nothing said. Through the adapter on the scripted Agent SDK, which here yields the CLI's own answer and then
// cuts the turn, or ends it, as each case says.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'claude-echo-cut-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const TOO_LONG = 'Prompt is too long';
const OTHER = 'No response requested.';
const READING = 'Reading the files now.';
const REAL = 'Real words.';

/** The scripted SDK, its first turn's answer replaced by `plan`: `syn` the CLI's own answer, `stream` the model's streamed
 *  text, `result` the turn's result (an error unless `error` is false), `hang` until the turn is cut, `exit` the CLI's
 *  output ending. `reached` resolves once a hang or exit is reached; `attempts()` counts the CLI's runs that said the plan
 *  (each restart of the CLI after an exit runs it again). */
function scripted(plan) {
  const inner = fakeSdk({ script: ['hello there'] });
  let reachedResolve;
  let planned = 0;
  const reached = new Promise((resolve) => (reachedResolve = resolve));
  const id = (prefix) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;
  const sdk = {
    ...inner,
    query(params) {
      const q = inner.query(params);
      const signal = params.options?.abortController?.signal;
      let sessionId = params.options?.resume ?? params.options?.sessionId ?? 's';
      let replaced = false;
      async function* gen() {
        for (;;) {
          const r = await q.next();
          if (r.done) return;
          const m = r.value;
          if (m?.session_id) sessionId = m.session_id;
          if (!replaced && (m.type === 'stream_event' || m.type === 'assistant')) {
            replaced = true;
            planned += 1;
            for (const step of plan) {
              if (step.syn !== undefined) yield { type: 'assistant', parent_tool_use_id: null, uuid: id('u'), session_id: sessionId, message: { id: id('msg_syn'), model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: step.syn }] }, ...(step.error ? { error: step.error } : {}) };
              else if (step.stream !== undefined) {
                const mid = id('msg_r');
                yield { type: 'stream_event', parent_tool_use_id: null, session_id: sessionId, event: { type: 'message_start', message: { id: mid, role: 'assistant', content: [] } } };
                yield { type: 'stream_event', parent_tool_use_id: null, session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: step.stream } } };
                yield { type: 'assistant', parent_tool_use_id: null, uuid: id('u'), session_id: sessionId, message: { id: mid, model: 'claude-test', role: 'assistant', content: [{ type: 'text', text: step.stream }] } };
              } else if (step.result !== undefined) yield { type: 'result', subtype: 'success', is_error: step.error !== false, result: step.result, session_id: sessionId, queued_turn_count: 0 };
              else if (step.hang) {
                reachedResolve();
                await new Promise((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener('abort', resolve, { once: true })));
                throw signal?.reason ?? new Error('aborted');
              } else if (step.exit) {
                reachedResolve();
                return;
              }
            }
            // The fake's own answer, after the plan: drained, never passed on.
            for (;;) if ((await q.next()).done) return;
          }
          yield m;
        }
      }
      const it = gen();
      return new Proxy(q, {
        get(target, key) {
          if (key === 'next' || key === 'return' || key === 'throw') return it[key].bind(it);
          if (key === Symbol.asyncIterator) return () => it;
          const value = target[key];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
  return { sdk, reached, attempts: () => planned };
}

/** One turn on `plan`, cut as `cut` says ('interrupt', 'close', 'abort', or 'none': the plan ends it). The live text
 *  the host saw, in order, the transcript's text of the CLI's and model's answers, in order, and how many of the CLI's runs
 *  said the plan. */
async function turn(t, plan, cut) {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const { sdk, reached, attempts } = scripted(plan);
  const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: provider.url, credential: () => 'provider-secret' }, price: () => 0, standIn: { command: process.execPath }, sdk });
  const store = memorySessionStore();
  const events = [];
  const outer = new AbortController();
  const io = { store, writer: await store.open('s1'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: outer.signal, dir: mkdtempSync(join(ROOT, 't-')), onEvent: (e) => events.push(e) };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, io);
  let end;
  try {
    await session.send('go');
    const ending = session.turnEnd();
    if (cut !== 'none') {
      await reached;
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (cut === 'interrupt') await session.interrupt();
      else if (cut === 'close') await session.close();
      else if (cut === 'abort') outer.abort(new Error('the host stopped the run'));
    }
    end = await ending.catch((error) => ({ status: 'threw', error: String(error?.message ?? error) }));
  } finally {
    await session.close().catch(() => {});
  }
  const live = events.filter((e) => e.type === 'text').map((e) => e.delta);
  const notices = events.filter((e) => e.type === 'notice').map((e) => (e.error ? `error: ${e.text}` : e.text));
  const words = new RegExp([OTHER, TOO_LONG, READING, REAL].map((one) => one.replace(/[.]/g, '\\.')).join('|'), 'g');
  const written = JSON.stringify(await store.read('s1').catch(() => [])).match(words) ?? [];
  return { live, notices, written, end, attempts: attempts() };
}

for (const cut of ['interrupt', 'close', 'abort']) {
  test(`the CLI's own answer, then the turn cut before its result (${cut}): a notice, no answer`, { timeout: 60_000 }, async (t) => {
    const { live, notices, written } = await turn(t, [{ syn: OTHER }, { hang: true }], cut);
    assert.deepEqual([live, notices, written], [[], [OTHER], []]);
  });
}

test("the CLI's own answer, then the CLI exiting mid-turn: nothing is said, and the turn fails in the exit's words", { timeout: 60_000 }, async (t) => {
  const { live, notices, end, attempts } = await turn(t, [{ syn: OTHER }, { exit: true }], 'none');
  assert.ok(attempts > 0, 'the CLI said its answer');
  assert.deepEqual([live, notices], [[], []]);
  assert.match(String(end?.error ?? ''), /claude exited mid-turn/, JSON.stringify(end));
});

test("the CLI's own answer in an error's words, marked an error, cut before any result: an error notice", { timeout: 60_000 }, async (t) => {
  const { live, notices } = await turn(t, [{ syn: TOO_LONG, error: 'unknown' }, { hang: true }], 'interrupt');
  assert.deepEqual([live, notices], [[], [`error: ${TOO_LONG}`]]);
});

test('the model streamed text, then the CLI its own answer, then the turn was cut: the model\'s is said, the CLI\'s is a notice', { timeout: 60_000 }, async (t) => {
  const { live, notices } = await turn(t, [{ stream: READING }, { syn: TOO_LONG }, { hang: true }], 'interrupt');
  assert.deepEqual([live, notices], [[READING], [TOO_LONG]]);
});

test("a model's own answer that names the mark is said as any other", { timeout: 60_000 }, async (t) => {
  const { live, notices } = await turn(t, [{ stream: '<synthetic>' }, { hang: true }], 'interrupt');
  assert.deepEqual([live, notices], [['<synthetic>'], []]);
});

test('the controls: the exact echo at an error result is dropped; other words, or a completed result, keep the answer', { timeout: 60_000 }, async (t) => {
  assert.deepEqual((await turn(t, [{ syn: TOO_LONG }, { result: TOO_LONG }], 'none')).live, [], 'the echo of the error result');
  assert.deepEqual((await turn(t, [{ syn: OTHER }, { result: TOO_LONG }], 'none')).live, [OTHER], 'other words than the error');
  assert.deepEqual((await turn(t, [{ syn: TOO_LONG }, { result: TOO_LONG, error: false }], 'none')).live, [TOO_LONG], 'a completed result');
  assert.deepEqual((await turn(t, [{ stream: READING }, { syn: TOO_LONG }, { result: TOO_LONG }], 'none')).live, [READING], "what the model said before the echo stays");
});

test("the CLI's own answer, then the model's streamed text: the CLI's said first, live and written, before the turn ends", { timeout: 60_000 }, async (t) => {
  const cut = await turn(t, [{ syn: OTHER }, { stream: REAL }, { hang: true }], 'interrupt');
  assert.deepEqual(cut.live, [OTHER, REAL], 'live, the turn cut');
  const done = await turn(t, [{ syn: OTHER }, { stream: REAL }, { result: 'done', error: false }], 'none');
  assert.deepEqual(done.live, [OTHER, REAL], 'live, the turn completed');
  assert.deepEqual(done.written.filter((one) => one === OTHER || one === REAL).slice(0, 2), [OTHER, REAL], `written in that order: ${JSON.stringify(done.written)}`);
});
