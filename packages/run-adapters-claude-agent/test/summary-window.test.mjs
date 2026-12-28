// Where the pinned Claude CLI summarises its conversation, on the real CLI: at 400,000 on a model of a million
// tokens, and at the model's own window below that, always before a result is withheld for want of room. The
// provider is a local fake that counts four characters a token, and refuses a request past the model's window: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { AdmissionClosed } from '@parcha/agentrun-kernel';
import { CapRefused } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const options = { skip: problem && !required ? problem : false, timeout: 90_000 };

const SUMMARISED = 'The conversation got long, so its earlier part was summarised to make room. The work goes on from the summary.';

const tokensOf = (request) => Math.ceil(JSON.stringify(request.body).length / 4);
const asksSummary = (request) => /Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3).map((m) => m.content)));

/** A session whose model reads long files, `atOnce` in an answer, for `answers` answers a turn. `summary`: what the
 *  provider answers the n-th ask for a summary with (from 1). `admit`: the host's word on each request before it is sent. */
async function reader(t, { model = 'claude-opus-5-6', window, atOnce, answers, summary = () => ({ text: '<summary>THE-SUMMARY</summary>' }), admit = () => {} }) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-window-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen = { summaries: 0, withheld: 0, answered: 0, requests: [], asked: [] };
  const provider = await fakeAnthropic({ usage: (request) => ({ input_tokens: tokensOf(request), output_tokens: 20 }), reply: (request) => {
    seen.requests.push(tokensOf(request));
    seen.withheld = Math.max(seen.withheld, JSON.stringify(request.messages).split('[not shown').length - 1);
    if (tokensOf(request) > window) return { error: { status: 400, type: 'invalid_request_error', message: `prompt is too long: ${tokensOf(request)} tokens > ${window} maximum` } };
    if (asksSummary(request)) return seen.asked.push(seen.requests.at(-1)), summary(++seen.summaries);
    if (++seen.answered > answers) return { text: 'all read' };
    return { tools: Array.from({ length: atOnce }, () => ({ name: 'mcp__hands__read', input: {} })) };
  } });
  t.after(() => provider.close());
  const tool = { name: 'read', description: 'Reads the next file.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: 'word '.repeat(9_600) }) };
  const store = memorySessionStore(), events = [], frames = [];
  const adapter = claudeAgentAdapter({ model, provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root, attach: true });
  const session = await adapter.open({ key: 'step:window', label: 'window', system: ['Answer briefly.'], tools: [tool], context: 'fresh', contextWindow: window }, { store, writer: await store.open('step:window'), models: { beforeRequest: async () => admit(seen), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
  t.after(() => session.close());
  session.attach({ send: (frame) => void frames.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
  const turn = async (text) => {
    seen.answered = 0;
    await session.send(text);
    return session.turnEnd();
  };
  return { seen, turn, session, notices: () => events.filter((event) => event.type === 'notice').map((event) => event.text), screen: () => frames.map((frame) => frame.message).filter((message) => message?.subtype === 'informational').map((message) => message.content) };
}

describe('real CLI', { concurrency: 3 }, () => {
  for (const [model, window, least, most] of [['claude-opus-5-6', 1_000_000, 340_000, 400_000], ['claude-haiku-5-5', 100_000, 55_000, 100_000], ['another-vendors-model', 128_000, 80_000, 128_000]]) {
    test(`${model} on a window of ${window}, five long results at a time: summarised again and again, no result withheld`, options, async (t) => {
      const s = await reader(t, { model, window, atOnce: 5, answers: 25 });
      const end = await s.turn('Read the files.');
      t.diagnostic(`summaries asked at ${s.seen.asked}, largest request ${Math.max(...s.seen.requests)}`);
      assert.deepEqual(end, { status: 'completed' });
      assert.ok(s.seen.summaries >= 3, `${s.seen.summaries} summaries`);
      assert.equal(s.seen.withheld, 0);
      for (const at of s.seen.asked) assert.ok(at > least && at < most, `${at} tokens`);
      assert.deepEqual(s.notices(), []);
      assert.deepEqual(s.screen(), Array(s.seen.summaries).fill(SUMMARISED), 'an attached screen is told of each summary');
    });
  }

  // The first summary comes while there is one long step to summarise: the pinned CLI finds nothing in it yet, and told no
  // window it then goes on to the model's whole million.
  test("forty long results at a time: no request past the next step's before a summary, no result withheld", options, async (t) => {
    const s = await reader(t, { window: 1_000_000, atOnce: 40, answers: 3 });
    const end = await s.turn('Read the files.');
    t.diagnostic(`requests ${s.seen.requests}, summaries asked at ${s.seen.asked}`);
    assert.deepEqual(end, { status: 'completed' });
    assert.ok(s.seen.asked.length >= 2, `${s.seen.asked.length} summaries`);
    assert.ok(Math.max(...s.seen.requests) < 900_000, `${Math.max(...s.seen.requests)} tokens`);
    assert.equal(s.seen.withheld, 0);
  });

  const REFUSED = { error: { status: 400, type: 'invalid_request_error', message: 'NO-SUMMARY-TODAY' } };
  for (const [model, window] of [['another-vendors-model', 128_000], ['claude-opus-5-6', 1_000_000]]) {
    test(`a window of ${window}, every summary refused: the person is told each time with the reason, and the turn ends failed with the third; the next message summarises`, options, async (t) => {
      let refuse = true;
      const s = await reader(t, { model, window, atOnce: 5, answers: 25, summary: () => (refuse ? REFUSED : { text: '<summary>THE-SUMMARY</summary>' }) });
      const end = await s.turn('Read the files.');
      assert.equal(end.status, 'failed', JSON.stringify(end));
      assert.match(end.error, /^The conversation is too long to go on and could not be summarised \(.*NO-SUMMARY-TODAY.*\), so the turn stopped here\./);
      assert.equal(s.seen.withheld, 0);
      assert.equal(s.notices().length, 2, 'told at the first and the second');
      for (const said of s.notices()) assert.match(said, /could not be summarised to make room \(.*NO-SUMMARY-TODAY/);
      assert.deepEqual(s.screen(), [...s.notices(), end.error], 'an attached screen reads the same words, the end too');
      refuse = false;
      assert.deepEqual(await s.turn('Go on.'), { status: 'completed' });
      assert.equal(s.seen.withheld, 0);
      assert.equal(s.notices().length, 2, 'nothing more to tell');
    });
  }

  test('a summary refused once and then answered: told once, and the turn goes on to its end', options, async (t) => {
    // The CLI asks four times for one summary before it says it failed.
    const s = await reader(t, { model: 'another-vendors-model', window: 128_000, atOnce: 5, answers: 25, summary: (n) => (n <= 4 ? REFUSED : { text: '<summary>THE-SUMMARY</summary>' }) });
    assert.deepEqual(await s.turn('Read the files.'), { status: 'completed' });
    assert.equal(s.notices().length, 1);
    // Four asks made the one that failed; each ask after them worked.
    assert.deepEqual(s.screen(), [...s.notices(), ...Array(s.seen.summaries - 4).fill(SUMMARISED)], 'an attached screen reads the failure first');
    assert.equal(s.seen.withheld, 0);
    assert.ok(s.seen.summaries >= 6, `${s.seen.summaries} asks`);
  });

  test('a first message past the point the CLI summarises at: it has nothing to summarise yet, and nobody is told of a failure', options, async (t) => {
    const s = await reader(t, { model: 'another-vendors-model', window: 128_000, atOnce: 1, answers: 6 });
    assert.deepEqual(await s.turn('word '.repeat(80_000)), { status: 'completed' });
    assert.ok(s.seen.requests[0] > 95_000 && s.seen.summaries === 1, `${s.seen.summaries} summaries, ${s.seen.requests[0]} tokens at first`);
    assert.deepEqual([s.notices(), s.screen(), s.seen.withheld], [[], [SUMMARISED], 0]);
  });

  // The provider refuses the first summary (four asks), one step follows, and from the next summary on the host refuses.
  const refusedByHost = (error, onRefused = () => {}) => {
    let since = 0;
    return (seen) => {
      if (seen.summaries < 4 || ++since === 1) return;
      onRefused(since - 1);
      throw error();
    };
  };
  const closed = () => new AdmissionClosed('the run parked before the request could be sent');
  for (const [why, error, told] of [
    ['its cap', () => new CapRefused('Not sent: no room.', { forGood: false, spentUsd: 1 }), 1],
    ['a park', closed, 1],
    ['a reason of the request itself', () => new Error('this request cannot be sent'), 2],
  ]) {
    test(`a summary the host refuses for ${why}: ${told === 1 ? 'told of the provider\'s refusal before it alone' : 'told as any that failed'}`, options, async (t) => {
      const s = await reader(t, { model: 'another-vendors-model', window: 128_000, atOnce: 5, answers: 25, summary: () => REFUSED, admit: refusedByHost(error) });
      const end = await s.turn('Read the files.');
      assert.equal(end.status, 'failed', JSON.stringify(end));
      assert.equal(s.seen.summaries, 4, 'none the host refused was sent');
      assert.equal(s.notices().length, told, JSON.stringify(s.notices()));
      assert.deepEqual(s.screen().filter((words) => /summarised/.test(words)), s.notices());
      assert.doesNotMatch(end.error, /summarised/);
    });
  }

  test('a stop that comes only after the host refused the summary several times: the turn ends stopped, and nobody is told of a failure', options, async (t) => {
    const late = Promise.withResolvers();
    const s = await reader(t, { model: 'another-vendors-model', window: 128_000, atOnce: 5, answers: 25, summary: () => REFUSED, admit: refusedByHost(closed, (n) => n === 5 && late.resolve()) });
    const ended = s.turn('Read the files.');
    await late.promise;
    await s.session.interrupt();
    const end = await ended;
    assert.equal(end.status, 'interrupted', JSON.stringify(end));
    assert.equal(s.notices().length, 1, "the provider's refusal before it alone");
  });

  test('a stop while the summary is asked for ends the turn as a stop, and nobody is told of a failure', options, async (t) => {
    const asked = Promise.withResolvers(), held = Promise.withResolvers();
    t.after(() => held.resolve());
    const s = await reader(t, { model: 'another-vendors-model', window: 128_000, atOnce: 5, answers: 25, summary: async () => (asked.resolve(), await held.promise, { text: '<summary>THE-SUMMARY</summary>' }) });
    const ended = s.turn('Read the files.');
    await asked.promise;
    await s.session.interrupt();
    const end = await ended;
    assert.notEqual(end.status, 'completed', JSON.stringify(end));
    assert.doesNotMatch(JSON.stringify([end, s.notices(), s.screen()]), /summarised/);
  });
});
