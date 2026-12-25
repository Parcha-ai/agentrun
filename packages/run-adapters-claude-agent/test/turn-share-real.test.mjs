// Long results asked for several at once, turn after turn, on the pinned Claude CLI. The CLI summarises by itself, and it
// ends the turn when the context fills again within three turns of the last summary, three times in a row. So a turn's
// results take half of what the window has left (summarisedTurnShare), and what is cut can be read on. The provider is a
// local fake that counts four characters a token: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const options = { skip: problem && !required ? problem : false, timeout: 120_000 };

const WINDOW = 128_000;
const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((block) => block.text ?? '').join(''));
const tokensOf = (request) => Math.ceil(JSON.stringify(request.body).length / 4);

/** One turn that reads `files` files of `size` characters, `atOnce` in an answer, each to its end when `readOn`. */
async function reading(t, { model, files, size, atOnce, fixedTokens = 0, readOn = false }) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-turn-share-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const queue = Array.from({ length: files }, (_, i) => ({ file: i + 1, from: 0 }));
  const asked = new Map();
  const seen = { summaries: 0, requests: [], withheld: 0, cut: 0, characters: new Map() };
  let ids = 0;
  const provider = await fakeAnthropic({ usage: (request) => ({ input_tokens: tokensOf(request), output_tokens: 100 }), reply: (request) => {
    seen.requests.push(tokensOf(request));
    // Every result it has not looked at yet: those of a summary's own request too.
    for (const block of request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))) {
      const read = block.type === 'tool_result' && asked.get(block.tool_use_id);
      if (!read) continue;
      asked.delete(block.tool_use_id);
      const text = textOf(block.content);
      const note = /\n\[kept (\d+) of (\d+) characters: [^\n]*read on from character \1 [^\n]*\]$/.exec(text);
      if (text.startsWith('[not shown')) seen.withheld += 1;
      else seen.characters.set(read.file, (seen.characters.get(read.file) ?? 0) + (note ? Number(note[1]) : text.length));
      if (!note) continue;
      seen.cut += 1;
      if (readOn) queue.unshift({ file: read.file, from: read.from + Number(note[1]) });
    }
    // Its words are in one of the last messages: a model's own token count may come after them.
    if (/Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3)))) {
      seen.summaries += 1;
      return { text: '<summary>THE-SUMMARY of the files read</summary>' };
    }
    if (queue.length === 0) return { text: 'all read' };
    return { tools: queue.splice(0, atOnce).map((read) => {
      const id = `toolu_${++ids}`;
      asked.set(id, read);
      return { id, name: 'mcp__hands__read', input: { from: read.from } };
    }) };
  } });
  t.after(() => provider.close());
  const file = 'word '.repeat(size / 5);
  const tool = { name: 'read', description: 'Reads the next file, from a character on.', inputSchema: { type: 'object', properties: { from: { type: 'number' } } }, replay: 'safe', call: async ({ from = 0 }) => ({ text: file.slice(from) }) };
  const store = memorySessionStore();
  const spec = { key: 'step:share', label: 'share', system: [`Answer briefly.${' rule'.repeat((fixedTokens * 4) / 5)}`], tools: [tool], context: 'fresh', contextWindow: WINDOW };
  const adapter = claudeAgentAdapter({ model, provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root });
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('Read the files.');
  const end = await session.turnEnd();
  t.diagnostic(`${end.status}: ${seen.requests.length} requests, ${seen.summaries} summaries, ${seen.cut} results cut, ${seen.withheld} withheld, largest request ${Math.max(...seen.requests)}`);
  return { end, unread: queue.length, ...seen };
}

const assertGoesOn = (run) => {
  assert.equal(run.end.status, 'completed', JSON.stringify(run.end));
  assert.equal(run.unread, 0, 'every file was asked for');
  assert.equal(run.withheld, 0, 'no result was withheld');
  assert.ok(Math.max(...run.requests) < WINDOW, 'every request fits the window');
};

for (const model of ['claude-sonnet-5-6', 'claude-haiku-5-5']) {
  test(`${model}: five results of 48,000 characters at once, 100 in all, on a 128,000 window: the turn ends well, over at least four summaries`, options, async (t) => {
    const run = await reading(t, { model, files: 100, size: 48_000, atOnce: 5 });
    assertGoesOn(run);
    assert.ok(run.summaries >= 4, `${run.summaries} summaries: more than the three in a row it gives up after`);
    assert.ok(run.cut > 0, 'long results were cut, each with the note that says where to read on');
  });
}

for (const fixedTokens of [20_000, 40_000]) {
  test(`the same with ${fixedTokens} tokens of instructions in every request`, options, async (t) => {
    const run = await reading(t, { model: 'claude-sonnet-5-6', files: 80, size: 48_000, atOnce: 5, fixedTokens });
    assertGoesOn(run);
    assert.ok(run.summaries >= 4, `${run.summaries} summaries`);
  });
}

test('a model that reads on where each result was cut gets every character of every file', options, async (t) => {
  const run = await reading(t, { model: 'claude-sonnet-5-6', files: 30, size: 48_000, atOnce: 5, readOn: true });
  assertGoesOn(run);
  assert.ok(run.cut > 0, 'some were cut');
  assert.deepEqual([...run.characters.values()], Array(30).fill(48_000));
});

test('one result longer than a turn may take is cut and read on to its end', options, async (t) => {
  const run = await reading(t, { model: 'claude-sonnet-5-6', files: 1, size: 400_000, atOnce: 1, readOn: true });
  assertGoesOn(run);
  assert.ok(run.cut >= 3, `${run.cut} cuts`);
  assert.equal(run.characters.get(1), 400_000);
});
