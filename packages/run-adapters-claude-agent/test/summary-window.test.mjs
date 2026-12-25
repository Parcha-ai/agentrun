// The window the pinned Claude CLI summarises at, and what its turns' results may take of it: the summary always comes
// before a result is withheld for want of room, on any window. The provider is a local fake that counts four characters a
// token: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';
import { claudeWindow, compactPercent } from '../dist/window.js';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const options = { skip: problem && !required ? problem : false, timeout: 90_000 };

test("a session's window is the CLI's own 400,000 at most, and what the CLI takes for a model it holds to 200,000", () => {
  assert.deepEqual([1_000_000, 400_000, 200_000, 100_000, 32_000].map((window) => claudeWindow('claude-opus-5-6', window)), [400_000, 400_000, 200_000, 100_000, 32_000]);
  for (const model of ['claude-opus-4-6', 'claude-sonnet-4-6', 'anthropic/claude-sonnet-4.6']) assert.equal(claudeWindow(model, 1_000_000), 200_000, model);
  for (const model of ['claude-opus-4-7', 'claude-sonnet-5', 'claude-haiku-5-5']) assert.equal(claudeWindow(model, 1_000_000), 400_000, model);
});

test('under the least window the CLI takes, 100,000, it is told a part of it to summarise at; from there on nothing', () => {
  assert.deepEqual([100_000, 128_000, 400_000].map(compactPercent), [undefined, undefined, undefined]);
  for (const window of [90_000, 64_000, 32_000]) {
    const at = (compactPercent(window) * 80_000) / 100;
    assert.ok(at > window * 0.4 && at < window * 0.75, `${at} tokens of ${window}`);
  }
});

const tokensOf = (request) => Math.ceil(JSON.stringify(request.body).length / 4);
const asksSummary = (request) => /Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3).map((m) => m.content)));

/** A session whose model reads long files, `atOnce` in an answer, for `answers` answers a turn. `summary`: what the
 *  provider answers the n-th ask for a summary with (from 1). */
async function reader(t, { window, atOnce, answers, summary = () => ({ text: '<summary>THE-SUMMARY</summary>' }) }) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-window-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen = { summaries: 0, withheld: 0, answered: 0, requests: [] };
  const provider = await fakeAnthropic({ usage: (request) => ({ input_tokens: tokensOf(request), output_tokens: 20 }), reply: (request) => {
    seen.requests.push(tokensOf(request));
    seen.withheld = Math.max(seen.withheld, JSON.stringify(request.messages).split('[not shown').length - 1);
    if (asksSummary(request)) return summary(++seen.summaries);
    if (++seen.answered > answers) return { text: 'all read' };
    return { tools: Array.from({ length: atOnce }, () => ({ name: 'mcp__hands__read', input: {} })) };
  } });
  t.after(() => provider.close());
  const tool = { name: 'read', description: 'Reads the next file.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: 'word '.repeat(9_600) }) };
  const store = memorySessionStore(), events = [], frames = [];
  const adapter = claudeAgentAdapter({ model: 'claude-opus-5-6', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root, attach: true });
  const session = await adapter.open({ key: 'step:window', label: 'window', system: ['Answer briefly.'], tools: [tool], context: 'fresh', contextWindow: window }, { store, writer: await store.open('step:window'), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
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
  for (const [window, atOnce] of [[32_000, 5], [64_000, 5], [64_000, 20], [100_000, 40]]) {
    test(`a window of ${window}, ${atOnce} long results at a time: summarised again and again, no result withheld`, options, async (t) => {
      const s = await reader(t, { window, atOnce, answers: 25 });
      const end = await s.turn('Read the files.');
      t.diagnostic(`${s.seen.summaries} summaries, largest request ${Math.max(...s.seen.requests)}`);
      assert.deepEqual(end, { status: 'completed' });
      assert.ok(s.seen.summaries >= 3, `${s.seen.summaries} summaries`);
      assert.equal(s.seen.withheld, 0);
      assert.ok(Math.max(...s.seen.requests) < window, `${Math.max(...s.seen.requests)} tokens sent on a window of ${window}`);
      assert.deepEqual(s.notices(), []);
    });
  }

  const REFUSED = { error: { status: 400, type: 'invalid_request_error', message: 'NO-SUMMARY-TODAY' } };
  for (const window of [128_000, 400_000]) {
    test(`a window of ${window}, every summary refused: the person is told each time with the reason, and the turn ends failed before a result is withheld; the next message summarises`, options, async (t) => {
      let refuse = true;
      const s = await reader(t, { window, atOnce: 5, answers: 25, summary: () => (refuse ? REFUSED : { text: '<summary>THE-SUMMARY</summary>' }) });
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
    const s = await reader(t, { window: 128_000, atOnce: 5, answers: 25, summary: (n) => (n <= 4 ? REFUSED : { text: '<summary>THE-SUMMARY</summary>' }) });
    assert.deepEqual(await s.turn('Read the files.'), { status: 'completed' });
    assert.equal(s.notices().length, 1);
    assert.equal(s.seen.withheld, 0);
    assert.ok(s.seen.summaries >= 6, `${s.seen.summaries} asks`);
  });

  test('a first message past the point the CLI summarises at: it has nothing to summarise yet, and nobody is told of a failure', options, async (t) => {
    const s = await reader(t, { window: 128_000, atOnce: 1, answers: 6 });
    assert.deepEqual(await s.turn('word '.repeat(80_000)), { status: 'completed' });
    assert.ok(s.seen.requests[0] > 95_000 && s.seen.summaries === 1, `${s.seen.summaries} summaries, ${s.seen.requests[0]} tokens at first`);
    assert.deepEqual([s.notices(), s.screen(), s.seen.withheld], [[], [], 0]);
  });

  test('a stop while the summary is asked for ends the turn as a stop, and nobody is told of a failure', options, async (t) => {
    const asked = Promise.withResolvers(), held = Promise.withResolvers();
    t.after(() => held.resolve());
    const s = await reader(t, { window: 128_000, atOnce: 5, answers: 25, summary: async () => (asked.resolve(), await held.promise, { text: '<summary>THE-SUMMARY</summary>' }) });
    const ended = s.turn('Read the files.');
    await asked.promise;
    await s.session.interrupt();
    const end = await ended;
    assert.notEqual(end.status, 'completed', JSON.stringify(end));
    assert.doesNotMatch(JSON.stringify([end, s.notices(), s.screen()]), /summarised/);
  });
});
