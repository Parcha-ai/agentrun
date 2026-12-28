// A long session on Opus at a 128K window, on the pinned Claude CLI: the request that summarises it carries a beta no
// other request of the session does, so a proxy that refuses it leaves the conversation at a full window, where the
// model is shown none of its tools' output. The provider is a local fake: no network.
// AGENTRUN_CLAUDE_SUMMARY_MODELS: a comma-separated list of other models to run the same session on.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CLAUDE_REFUSAL_CREDIT_BETA, claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;
const WINDOW = 128_000;
const FILE = 'word '.repeat(8_000);
const READS = 16;
const MODELS = (process.env.AGENTRUN_CLAUDE_SUMMARY_MODELS ?? 'claude-opus-5-6').split(',');
/** Whether a request is the CLI's own ask for a summary: in one of its last messages (some models get one more after it). */
const asksSummary = (request) => /Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3).map((m) => m.content)));

/** A session of `model` behind the headless session's own proxy, whose provider answers as `reply` says. `admit` is
 *  asked before each paid request, as a host's spend cap is. */
async function sessionOn(t, model, { reply, admit = async () => {} }) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-summary-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = await fakeAnthropic({ reply });
  t.after(() => provider.close());
  const read = [];
  const tool = { name: 'read', description: 'Reads the next file.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => {
    read.push(`FILE-${read.length + 1}.`);
    return { text: `${read.at(-1)} ${FILE}` };
  } };
  const logged = [], events = [], asked = [], booked = [];
  const store = memorySessionStore();
  const spec = { key: 'step:summary', label: 'summary', system: ['Answer briefly.'], tools: [tool], context: 'fresh', contextWindow: WINDOW };
  const adapter = claudeAgentAdapter({ model, provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root, attach: true, log: (message, detail) => logged.push({ message, ...detail }) });
  const models = {
    beforeRequest: async (request) => { const n = asked.push(request); await admit(request, n); return n; },
    afterRequest: async (usage, ticket, ended) => { booked.push({ usage, ticket, ended }); },
  };
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
  t.after(() => session.close());
  return { session, provider, store, read, logged, events, asked, booked };
}

// The second: a person's screen on the same session (attach.ts), which makes no request of its own.
for (const [model, screen] of [...MODELS.map((one) => [one, false]), [MODELS[0], true]]) {
  test(`${model}${screen ? ', a screen attached' : ''}: a session that fills a 128K window is summarised at the first try, and the reads after it are whole`, { skip, timeout: 120_000 }, async (t) => {
    let turnReads = 0, before;
    const s = await sessionOn(t, model, { reply: (request) => {
      if (asksSummary(request)) {
        before = turnReads;
        return { text: '<summary>THE-SUMMARY of the files read</summary>' };
      }
      if (turnReads >= READS) return { text: 'all read' };
      turnReads += 1;
      return { tool: { name: 'mcp__hands__read', input: {} } };
    } });
    const frames = [];
    if (screen) s.session.attach({ send: (frame) => void frames.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
    await s.session.send('Read the sixteen files.');
    const end = await s.session.turnEnd();
    assert.equal(end.status, 'completed');
    // Less a shared machine's own probe of each new loopback listener, which carries no key (host.test.mjs).
    assert.deepEqual(s.logged.filter((line) => /: refused$/.test(line.message) && line.reason !== "this session's key is required"), [], 'the proxy refused nothing');
    const sent = s.provider.messages();
    const summaries = sent.filter(asksSummary);
    assert.equal(summaries.length, 1, 'asked once');
    assert.equal(s.read.length, READS, 'no file was read twice');
    const last = JSON.stringify(sent.at(-1).messages);
    assert.ok(last.includes('THE-SUMMARY') && !last.includes('FILE-1.'), 'the model reads the summary in place of the first files');
    // A read asked for while the window was still full is cut to what was left of it, and says so; each one asked for
    // after the summary is whole.
    const after = Array.from({ length: READS - before }, (_, i) => `FILE-${before + i + 1}.`);
    assert.ok(after.length >= 2, `reads after the summary: ${after}`);
    for (const name of after) assert.ok(last.includes(`${name} ${FILE}`), `${name} is whole`);
    assert.equal(s.booked.length, sent.length, 'each request is booked once');
    if (screen) assert.match(JSON.stringify(frames), /all read/, 'the screen shows the answer after the summary');
  });
}

test("a model's refusal ends the turn after one paid request, and its credit token is in no event, log line or record", { skip, timeout: 60_000 }, async (t) => {
  const TOKEN = 'credit-token-7f3a91';
  const s = await sessionOn(t, 'claude-opus-5-6', { reply: () => ({ refusal: { creditToken: TOKEN } }) });
  await s.session.send('Say hello.');
  const end = await s.session.turnEnd();
  const sent = s.provider.messages();
  assert.deepEqual([...new Set(sent.map((request) => request.model))], ['claude-opus-5-6'], 'no other model is asked');
  assert.equal(sent.length, 1, JSON.stringify(sent.map((r) => [r.model, r.headers['anthropic-beta'], r.messages.length])));
  assert.equal(s.booked.length, 1, 'booked once, by its own usage');
  assert.ok(s.booked[0].usage, JSON.stringify(s.booked[0]));
  for (const [where, value] of Object.entries({ end, events: s.events, logged: s.logged, records: await s.store.read('step:summary'), sent: sent.map((r) => r.body) })) assert.ok(!JSON.stringify(value).includes(TOKEN), where);
});
