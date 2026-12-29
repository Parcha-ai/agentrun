// Long results asked for several at once, turn after turn, on the pinned Claude CLI. The CLI summarises by itself, and it
// ends the turn when the context fills again within three turns of the last summary, three times in a row. So a turn's
// results take half of what the window has left (summarisedTurnShare), and what is cut can be read on. On a window past
// 200,000 it copes by itself, and every result reaches the model whole. The provider is a local fake that counts four
// characters a token: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { hostToolDefs } from '@parcha/agentrun-kernel/kernel';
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

/** USD per million tokens, for a turn with a cap. */
const RATES = { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 6.25 };
const price = (_model, u) => (u.input * RATES.input + u.output * RATES.output + u.cacheRead * RATES.cacheRead + (u.cacheWrite ?? 0) * RATES.cacheWrite) / 1e6;

/** One turn that reads `files` files of `size` characters, `atOnce` in an answer, each to its end when `readOn`. With
 *  `capUsd` each request is held against that cap and booked. */
async function reading(t, { model, files, size, atOnce, fixedTokens = 0, readOn = false, window = WINDOW, capUsd }) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-turn-share-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const queue = Array.from({ length: files }, (_, i) => ({ file: i + 1, offset: 1 }));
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
      const note = /\n\[kept lines \d+-\d+: [^\n]*Use offset=(\d+) to continue\.\]$/.exec(text);
      if (text.startsWith('[not shown')) seen.withheld += 1;
      else seen.characters.set(read.file, (seen.characters.get(read.file) ?? 0) + (note ? note.index + 1 : text.length));
      if (!note) continue;
      seen.cut += 1;
      if (readOn) queue.unshift({ file: read.file, offset: Number(note[1]) });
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
      return { id, name: 'mcp__hands__read', input: { path: String(read.file), offset: read.offset } };
    }) };
  } });
  t.after(() => provider.close());
  const file = ('word '.repeat(12) + 'end\n').repeat(Math.ceil(size / 64)).slice(0, size);
  const tool = { name: 'read', description: 'Reads the next file, from a line on.', inputSchema: hostToolDefs({ shell: 'none', maxExecS: 60 }).find((def) => def.name === 'read').parameters, replay: 'safe', call: async ({ offset = 1 }) => ({ text: file.slice((offset - 1) * 64) }) };
  const store = memorySessionStore();
  const spec = { key: 'step:share', label: 'share', system: [`Answer briefly.${' rule'.repeat((fixedTokens * 4) / 5)}`], tools: [tool], context: 'fresh', contextWindow: window };
  const writer = await store.open(spec.key);
  const booked = [];
  const refused = [];
  const booking = capUsd && await modelPortFor(writer, {
    key: spec.key,
    beforeRequest: beforeRequestOf({ capUsd: () => capUsd, modelOf: (id) => ({ id, api: 'anthropic-messages', price: RATES, outputCeiling: 32_000, reasoning: true }) }),
    onEvent: (event) => { if (event.type === 'request_end') booked.push(event.usage.usd); },
  });
  const models = booking
    ? { ...booking.models, beforeRequest: (request) => booking.models.beforeRequest(request).catch((error) => { refused.push(error.message); throw error; }) }
    : { beforeRequest: async () => {}, afterRequest: async () => {} };
  const adapter = claudeAgentAdapter({ model, ...(capUsd ? { price } : {}), provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root });
  const session = await adapter.open(spec, { store, writer, models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('Read the files.');
  const end = await session.turnEnd();
  t.diagnostic(`${end.status}: ${seen.requests.length} requests, ${seen.summaries} summaries, ${seen.cut} results cut, ${seen.withheld} withheld, largest request ${Math.max(...seen.requests)}`);
  return { end, unread: queue.length, booked, refused, spentUsd: booking ? booking.spentUsd() : undefined, ...seen };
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

test('five results of 100,000 characters at once, 80 in all, on a 400,000 window: every one whole, and the turn ends well over its summaries', options, async (t) => {
  const run = await reading(t, { model: 'claude-sonnet-5-6', files: 80, size: 100_000, atOnce: 5, window: 400_000 });
  assert.equal(run.end.status, 'completed', JSON.stringify(run.end));
  assert.equal(run.unread, 0, 'every file was asked for');
  assert.deepEqual([run.cut, run.withheld], [0, 0], 'no result was cut or withheld');
  assert.deepEqual([...run.characters.values()], Array(80).fill(100_000));
  assert.ok(run.summaries >= 4, `${run.summaries} summaries: more than the three in a row it gives up after`);
});

test('five results of 100,000 characters at once meet a cap with room for a step without them: the request that carries them is refused, unsent and unbooked', options, async (t) => {
  // The five are 125,000 tokens, $0.62 as plain input: more than the cap itself.
  const run = await reading(t, { model: 'claude-sonnet-5-6', files: 5, size: 100_000, atOnce: 5, window: 400_000, capUsd: 0.5 });
  t.diagnostic(run.refused[0] ?? 'nothing refused');
  assert.notEqual(run.end.status, 'completed');
  assert.match(run.refused[0], /spend_cap_reached/);
  const needed = Number(/needs at least \$(\d+\.\d+)/.exec(run.refused[0])?.[1]);
  assert.ok(needed >= (5 * 100_000 / 4) * RATES.input / 1e6, `held for $${needed}: the whole results, as they would be sent`);
  assert.equal(run.characters.size, 0, 'the provider never sees a result');
  assert.equal(run.booked.length, run.requests.length, 'what was sent is booked, and nothing else');
  assert.ok(run.spentUsd < 0.5, `spent $${run.spentUsd}`);
});
