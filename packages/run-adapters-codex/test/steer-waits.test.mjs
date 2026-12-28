// The host's own words mid-turn (AdapterSession.steer with a server's `origin`: a background command ended): Codex stops
// the answer it is streaming when a `turn/steer` comes and asks for it again, so these wait for that answer's end
// (harness.ts `waits`) and go in at the next tool call, or with the turn's end. A person's message goes in at once, as
// before. On the pinned binary (skipped without it), its requests through the session's real proxy to a scripted provider.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { foldSession, pendingSubmissions } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';
const binary = verifyCodexBinary(findCodex());
const skip = binary instanceof Error && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? binary.message : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-steer-waits-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
/** As the host's refusal at its cap reads to the proxy. */
class SpendCapReached extends Error { constructor() { super('spend_cap_reached: this run is at its cap'); this.code = 'spend_cap_reached'; } }
const SERVER = { origin: { kind: 'server', reason: 'background_ended' } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (ok, what, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await ok()); await sleep(20)) assert.ok(Date.now() < end, `not within ${ms} ms: ${what}`);
};
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const frames = (events) => new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));

/** A session whose request k is answered by `plan(k)`: `call`, a tool the model calls; else text. `open`: the answer
 *  streams until the test ends it (`finish`). `more`: the adapter's own options beside those. `gate.atEnd`: called once,
 *  to write messages to the session. */
async function session(t, plan, tools = [], more = {}) {
  const dir = mkdtempSync(join(ROOT, 's-'));
  const requests = [];
  const booked = [];
  const events = [];
  const fetch = async (_url, init) => {
    const k = requests.length + 1;
    const request = { input: JSON.stringify(JSON.parse(String(init.body)).input), aborted: false };
    requests.push(request);
    const { call, open } = plan(k);
    const message = { type: 'message', role: 'assistant', id: `msg_${k}`, content: [{ type: 'output_text', text: `Answer ${k}.` }] };
    const item = call ? { type: 'function_call', id: `fc_${k}`, call_id: `call_${k}`, name: call, arguments: '{}' } : message;
    const begin = [{ type: 'response.created', response: { id: `resp_${k}` } }, ...(call ? [{ type: 'response.output_item.done', item }] : [{ type: 'response.output_item.added', item: { ...message, content: [] } }, { type: 'response.output_text.delta', item_id: message.id, delta: 'Ans' }])];
    const end = [...(call ? [] : [{ type: 'response.output_item.done', item }]), { type: 'response.completed', response: { id: `resp_${k}`, status: 'completed', usage } }];
    return new Response(new ReadableStream({
      start(stream) {
        init.signal?.addEventListener('abort', () => {
          if (request.over) return;
          request.aborted = true;
          try { stream.error(new Error('aborted')); } catch { /* over */ }
        }, { once: true });
        stream.enqueue(frames(begin));
        request.finish = () => { if (!request.aborted && !request.over) { request.over = true; stream.enqueue(frames(end)); stream.close(); } };
        if (!open) request.finish();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({ model: 'gpt-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, price: () => 0, sessionsDir: join(dir, 'sessions'), fetch, ...more });
  const store = memorySessionStore();
  const gate = { atEnd: undefined };
  const gated = (writer) => ({
    ...writer,
    append: async (records, ...rest) => {
      const now = gate.atEnd;
      if (now && JSON.stringify(records).includes('"type":"turn"')) {
        gate.atEnd = undefined;
        now();
      }
      return writer.append(records, ...rest);
    },
  });
  const cap = { reached: false };
  const models = { beforeRequest: async () => { if (cap.reached) throw new SpendCapReached(); }, afterRequest: async (given) => void booked.push(given) };
  const lost = new AbortController();
  const open = async (signal) => codex.open({ key: 'k', label: 'k', system: [], tools, context: 'fresh' }, { store, writer: gated(await store.open('k')), models, signal, onEvent: (e) => events.push(e) });
  const opened = await open(lost.signal);
  t.after(async () => { for (const r of requests) r.finish?.(); await opened.close().catch(() => {}); });
  const holding = (text) => requests.flatMap((r, i) => (r.input.includes(text) ? [i + 1] : []));
  return {
    a: opened, gate, cap, lost, open, requests, booked, dir, holding,
    folded: async () => foldSession('k', await store.read('k')),
    taken: () => events.filter((e) => e.type === 'message_taken').flatMap((e) => e.ids),
    /** The user messages Codex's own rollout holds with `text`. */
    told: (text) => readdirSync(dir, { recursive: true }).filter((name) => /rollout-.*\.jsonl$/.test(String(name)))
      .flatMap((name) => readFileSync(join(dir, String(name)), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
      .filter((line) => line.type === 'response_item' && line.payload?.role === 'user' && JSON.stringify(line.payload).includes(text)).length,
  };
}
/** Longer than the harness's own look at its inbox takes to send a steer that does not wait. */
const LOOKED = 1_500;
const row = (name, run) => test(name, { skip, timeout: 120_000 }, run);

row('the host\'s words while an answer streams, with no tool call after it: the answer is read whole, and they reach the model at the turn\'s end, once', async (t) => {
  const s = await session(t, (k) => ({ open: k === 1 }));
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await sleep(LOOKED);
  assert.deepEqual([s.requests.length, s.requests[0].aborted, s.booked.length], [1, false, 0], 'the answer goes on');
  s.requests[0].finish();
  await until(() => s.taken().length > 0, 'the words taken');
  await s.a.turnEnd();
  assert.deepEqual([s.requests.length, s.requests[0].aborted, s.holding('NOTE-ONE')], [2, false, [2]]);
  assert.equal(s.booked.length, 2, 'each request booked once');
  assert.deepEqual([s.taken(), s.told('NOTE-ONE')], [['note-1'], 1]);
  await s.a.close();
});

row('two of the host\'s words while an answer streams: both reach the model, in order', async (t) => {
  const s = await session(t, (k) => ({ open: k === 1 }));
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await s.a.steer('NOTE-TWO', 'note-2', 'steer', SERVER);
  await sleep(LOOKED);
  assert.equal(s.requests[0].aborted, false);
  s.requests[0].finish();
  await until(() => s.taken().length > 1, 'both taken');
  await s.a.turnEnd();
  assert.deepEqual(s.taken(), ['note-1', 'note-2']);
  assert.ok(s.requests.every((r) => !r.aborted), 'no answer was cut');
  const last = s.requests.at(-1).input;
  assert.ok(last.indexOf('NOTE-ONE') !== -1 && last.indexOf('NOTE-ONE') < last.indexOf('NOTE-TWO'));
  assert.deepEqual([s.told('NOTE-ONE'), s.told('NOTE-TWO')], [1, 1]);
  await s.a.close();
});

/** A tool the test lets go. */
function waiting(name = 'pause') {
  let begin, release;
  const begun = new Promise((resolve) => { begin = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  return { begun, release, tool: { name, description: 'Pause.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => (begin(), await released, { text: 'paused' }) } };
}

row('the host\'s words while a tool runs: the step after the call has them, in the same turn', async (t) => {
  const { tool, begun, release } = waiting();
  const s = await session(t, (k) => (k === 1 ? { call: 'pause' } : {}), [tool]);
  await s.a.send('go');
  await begun;
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  release();
  assert.equal((await s.a.turnEnd()).status, 'completed');
  assert.deepEqual([s.requests.length, s.holding('NOTE-ONE'), s.taken()], [2, [2], ['note-1']]);
  await s.a.close();
});

row('the host\'s words while an answer that already made a call still streams: the answer is not cut, and the step after the call has them', async (t) => {
  const { tool, begun, release } = waiting();
  const s = await session(t, (k) => (k === 1 ? { call: 'pause', open: true } : {}), [tool]);
  await s.a.send('go');
  await begun;
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await sleep(LOOKED);
  assert.equal(s.requests[0].aborted, false);
  // The call ends first, the answer that made it right after.
  release();
  await sleep(100);
  s.requests[0].finish();
  assert.equal((await s.a.turnEnd()).status, 'completed');
  assert.deepEqual([s.requests[0].aborted, s.requests.length, s.holding('NOTE-ONE'), s.taken()], [false, 2, [2], ['note-1']]);
  await s.a.close();
});

row('a person\'s message while an answer streams goes in at once, as before, and passes the host\'s words that wait', async (t) => {
  const s = await session(t, (k) => ({ open: k <= 2 }));
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await s.a.steer('PERSON', 'person-1');
  await until(() => s.requests.length === 2, 'the request with the person\'s message');
  assert.deepEqual([s.requests[0].aborted, s.holding('PERSON'), s.holding('NOTE-ONE')], [true, [2], []]);
  await sleep(LOOKED);
  assert.equal(s.requests[1].aborted, false, 'the words wait for this answer too');
  s.requests[1].finish();
  await until(() => s.taken().includes('note-1'), 'the words taken');
  await s.a.turnEnd();
  assert.deepEqual([s.taken(), s.told('NOTE-ONE'), s.told('PERSON')], [['person-1', 'note-1'], 1, 1]);
  await s.a.close();
});

row('a stop while the host\'s words wait: nothing is sent by itself, and the next message\'s turn has them, once', async (t) => {
  const s = await session(t, (k) => ({ open: k === 1 }));
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await s.a.interrupt();
  assert.equal((await s.a.turnEnd()).status, 'interrupted');
  await sleep(500);
  assert.deepEqual([s.requests.length, s.taken()], [1, []]);
  await s.a.send('go on');
  assert.equal((await s.a.turnEnd()).status, 'completed');
  assert.deepEqual([s.holding('NOTE-ONE').length > 0, s.holding('go on').length > 0, s.taken()], [true, true, ['note-1']]);
  assert.equal(s.requests.at(-1).input.split('NOTE-ONE').length - 1, 1, 'once');
  await s.a.close();
});

row('a stopped turn settled for good while the host\'s words waited: placed again under the same id, they are a turn, once', async (t) => {
  const s = await session(t, (k) => ({ open: k === 1 }));
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await s.a.interrupt();
  await s.a.turnEnd();
  await s.a.settleOpenTurn({ stopped: true });
  assert.deepEqual(pendingSubmissions(await s.folded()), []);
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await until(() => s.taken().length > 0, 'the words taken');
  await s.a.turnEnd();
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await sleep(500);
  assert.deepEqual([s.taken(), s.told('NOTE-ONE')], [['note-1'], 1]);
  await s.a.close();
});

row('a runner lost while the host\'s words wait: the next one places them again under the same id, and the turn\'s recovery has them, once', async (t) => {
  const s = await session(t, (k) => ({ open: k === 1 }));
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  s.lost.abort();
  await s.a.close().catch(() => {});
  assert.deepEqual(s.taken(), []);
  const next = await s.open(new AbortController().signal);
  t.after(() => next.close().catch(() => {}));
  assert.equal(next.state, 'open_turn');
  await next.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  await next.recover();
  assert.equal((await next.turnEnd()).status, 'completed');
  assert.deepEqual([s.taken(), s.requests.length, s.requests[1].input.split('NOTE-ONE').length - 1], [['note-1'], 2, 1]);
});

row('the cap reached while the host\'s words wait: no request is sent for them, and the next message\'s turn has them, once', async (t) => {
  const s = await session(t, (k) => ({ open: k === 1 }));
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.steer('NOTE-ONE', 'note-1', 'steer', SERVER);
  s.cap.reached = true;
  s.requests[0].finish();
  await until(() => s.taken().length > 0, 'the words in the conversation');
  await s.a.turnEnd();
  await sleep(500);
  assert.equal(s.requests.length, 1, 'nothing sent past the cap');
  s.cap.reached = false;
  if (s.a.state === 'open_turn') await s.a.settleOpenTurn();
  await s.a.send('go on');
  assert.equal((await s.a.turnEnd()).status, 'completed');
  assert.deepEqual([s.taken(), s.requests.length, s.requests[1].input.split('NOTE-ONE').length - 1], [['note-1'], 2, 1]);
});

// Several messages waiting at once, on a session opened as a run's is (clients may join it: `attach`): `turnEnd()` stands
// for the turn of each.
/** The run's loop over the messages it placed (serve's turn-messages.ts, cliSteerAnswered), back at each after `before`. */
async function asTheRun(s, placed, before = async () => {}) {
  let end = await s.a.turnEnd();
  for (const [text, id, how] of placed) {
    await before(text);
    if (!s.taken().includes(id)) await s.a.steer(text, id, 'steer', how);
    const took = (async () => { while (!s.taken().includes(id)) await sleep(5); })();
    const first = await Promise.race([took.then(() => undefined), s.a.turnEnd()]);
    end = first !== undefined && !s.taken().includes(id) ? first : await s.a.turnEnd();
  }
  return end;
}
const PERSON = [['PERSON-ONE', 'person-1'], ['PERSON-TWO', 'person-2']];
const NOTE = [['NOTE-ONE', 'note-1', SERVER], ['NOTE-TWO', 'note-2', SERVER], ['NOTE-THREE', 'note-3', SERVER]];
/** `messages` waiting together, or `apart`: one after another. The last one's answer streams until the test ends it. */
const waitingRow = (name, messages, { apart = false } = {}) => row(name, async (t) => {
  const s = await session(t, (k) => ({ open: k === messages.length + 1 }), [], { attach: {} });
  const placing = [];
  const place = (n) => {
    const [text, id, how] = messages[n];
    placing.push(s.a.steer(text, id, 'steer', how));
    if (apart && n + 1 < messages.length) s.gate.atEnd = () => place(n + 1);
  };
  s.gate.atEnd = () => { if (apart) place(0); else messages.forEach((_, n) => place(n)); };
  await s.a.send('go');
  await until(() => placing.length > 0, 'the messages placed');
  const [last] = messages.at(-1);
  let over = false;
  const run = asTheRun(s, messages, async (text) => { if (text === last) await until(() => s.holding(last).length > 0, 'the last message sent'); }).then((end) => ((over = true), end));
  await until(() => s.requests[messages.length]?.finish, 'the last answer streaming');
  await sleep(500);
  assert.equal(over, false, 'the run waits for the last message\'s answer');
  s.requests.at(-1).finish();
  assert.equal((await run).status, 'completed');
  await Promise.all(placing);
  assert.deepEqual([s.a.state, s.requests.length, s.booked.length], ['idle', messages.length + 1, messages.length + 1], 'each request sent and booked once');
  assert.deepEqual(s.taken(), messages.map(([, id]) => id));
  assert.deepEqual(messages.map(([text]) => [s.told(text), s.requests.at(-1).input.split(text).length - 1]), messages.map(() => [1, 1]), 'each given to the model once');
  await s.a.close();
});
waitingRow('one waiting message: it is answered', PERSON.slice(0, 1));
waitingRow('two waiting messages of a person\'s: both are answered', PERSON);
waitingRow('two waiting messages of the host\'s: both are answered', NOTE.slice(0, 2));
waitingRow('three waiting messages: all are answered', NOTE);
waitingRow('two waiting messages, a person\'s then the host\'s: both are answered', [PERSON[0], NOTE[0]]);
waitingRow('two waiting messages, the host\'s then a person\'s: both are answered', [NOTE[0], PERSON[0]]);
waitingRow('two messages of a person\'s, one after the other: both are answered', PERSON, { apart: true });
waitingRow('two messages of the host\'s, one after the other: both are answered', NOTE.slice(0, 2), { apart: true });

row('a stop while a message waits: no request after it, and the next message\'s turn has the second, once', async (t) => {
  const s = await session(t, (k) => ({ open: k === 2 }), [], { attach: {} });
  const placing = [];
  s.gate.atEnd = () => { for (const [text, id, how] of NOTE.slice(0, 2)) placing.push(s.a.steer(text, id, 'steer', how)); };
  await s.a.send('go');
  await until(() => s.requests[1]?.finish, 'the first message\'s answer streaming');
  await Promise.all(placing);
  await s.a.interrupt();
  assert.equal((await s.a.turnEnd()).status, 'interrupted');
  await sleep(LOOKED);
  assert.deepEqual([s.requests.length, s.taken(), s.a.state], [2, ['note-1'], 'open_turn'], 'nothing sent after the stop');
  await s.a.send('go on');
  assert.equal((await s.a.turnEnd()).status, 'completed');
  assert.deepEqual([s.told('NOTE-TWO'), s.requests.at(-1).input.split('NOTE-TWO').length - 1], [1, 1]);
  await s.a.close();
});

// What the session says once a turn ended (AdapterSession.owedTurn): the turn its records still hold, if any.
row('a session with every message answered owes no turn', async (t) => {
  const s = await session(t, () => ({}), [], { attach: {} });
  await s.a.send('go');
  await s.a.turnEnd();
  assert.equal(s.a.owedTurn(), undefined);
  await s.a.close();
  assert.equal(s.a.owedTurn(), undefined);
});

row('a turn the session began for a waiting message is the one it owes, and asking sends nothing', async (t) => {
  const s = await session(t, (k) => ({ open: k === 2 }), [], { attach: {} });
  const [text, id, how] = NOTE[0];
  s.gate.atEnd = () => void s.a.steer(text, id, 'steer', how);
  await s.a.send('go');
  await until(() => s.requests[1]?.finish, 'the message\'s answer streaming');
  const owed = s.a.owedTurn();
  assert.ok(owed, 'a turn is owed');
  let over = false;
  void owed.then(() => { over = true; });
  await sleep(LOOKED);
  assert.deepEqual([over, s.requests.length], [false, 2]);
  s.requests[1].finish();
  assert.equal((await owed).status, 'completed');
  await until(() => s.a.owedTurn() === undefined, 'no turn left');
  assert.deepEqual([s.requests.length, s.booked.length, s.taken()], [2, 2, [id]]);
  await s.a.close();
});

row('a turn a stop left open is owed as interrupted, and it is still the next message\'s', async (t) => {
  const s = await session(t, (k) => ({ open: k === 1 }), [], { attach: {} });
  await s.a.send('go');
  await until(() => s.requests[0]?.finish, 'the answer streaming');
  await s.a.interrupt();
  assert.deepEqual(await s.a.owedTurn(), { status: 'interrupted' });
  assert.deepEqual([s.a.state, s.requests.length], ['open_turn', 1]);
  await s.a.send('go on');
  assert.equal((await s.a.turnEnd()).status, 'completed');
  await s.a.close();
});
