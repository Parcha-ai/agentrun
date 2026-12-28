// Sub-agents that ask for several long results at once, on the pinned Claude CLI: each has a turn budget of its own, half of
// what its own window has left (ChildTurns). The provider is a local fake that counts four characters a token: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostToolDefs } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const options = { skip: problem && !required ? problem : false, timeout: 120_000 };

const WINDOW = 128_000;
const SIZE = 48_000;
const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((block) => block.text ?? '').join(''));
const tokensOf = (request) => Math.ceil(JSON.stringify(request.body).length / 4);

/** One turn whose main conversation starts `agents` sub-agents and, when `mainFiles`, reads that many files itself: each
 *  sub-agent reads `files` files, `atOnce` in an answer, and reads on where one was cut. */
async function reading(t, { agents, files, atOnce, mainFiles = 0 }) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-child-share-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const who = (name, count) => ({ name, queue: Array.from({ length: count }, (_, file) => ({ file, offset: 1 })), asked: new Map(), requests: [], summaries: 0, cut: 0, withheld: 0, characters: Array(count).fill(0), turns: [] });
  const all = new Map([['main', who('main', mainFiles)], ...Array.from({ length: agents }, (_, i) => [`CHILD-${i}`, who(`CHILD-${i}`, files)])]);
  let ids = 0;
  const provider = await fakeAnthropic({ usage: (request) => ({ input_tokens: tokensOf(request), output_tokens: 100 }), reply: (request) => {
    const one = all.get(/CHILD-\d/.exec(JSON.stringify(request.messages[0]))?.[0] ?? 'main');
    const held = tokensOf(request);
    one.requests.push(held);
    let handed = 0;
    let before;
    for (const block of request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))) {
      const read = block.type === 'tool_result' && one.asked.get(block.tool_use_id);
      if (!read) continue;
      one.asked.delete(block.tool_use_id);
      const text = textOf(block.content);
      handed += text.length;
      before = read.held;
      const note = /\n\[kept lines \d+-\d+: [^\n]*Use offset=(\d+) to continue\.\]$/.exec(text);
      if (text.startsWith('[not shown')) { one.withheld += 1; one.queue.unshift(read); continue; }
      one.characters[read.file] += note ? note.index + 1 : text.length;
      if (note) { one.cut += 1; one.queue.unshift({ file: read.file, offset: Number(note[1]) }); }
    }
    if (handed) one.turns.push({ before, handed });
    if (/Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3)))) {
      one.summaries += 1;
      return { text: `<summary>THE-SUMMARY of ${one.name}</summary>` };
    }
    const calls = [];
    if (one.name === 'main' && one.requests.length === 1) for (const name of all.keys()) if (name !== 'main') calls.push({ name: 'Agent', input: { description: name, prompt: `${name} read the files`, subagent_type: 'general-purpose', run_in_background: true } });
    for (const read of one.queue.splice(0, atOnce)) {
      const id = `toolu_${++ids}`;
      one.asked.set(id, { ...read, held });
      calls.push({ id, name: 'mcp__hands__read', input: { path: String(read.file), offset: read.offset } });
    }
    return calls.length ? { tools: calls } : { text: `${one.name} read all` };
  } });
  t.after(() => provider.close());
  const file = ('word '.repeat(12) + 'end\n').repeat(SIZE / 64);
  const tool = { name: 'read', description: 'Reads the next file, from a line on.', inputSchema: hostToolDefs({ shell: 'none', maxExecS: 60 }).find((def) => def.name === 'read').parameters, replay: 'safe', call: async ({ offset = 1 }) => ({ text: file.slice((offset - 1) * 64) }) };
  const store = memorySessionStore();
  const events = [];
  const booked = [];
  const adapter = claudeAgentAdapter({ model: 'claude-sonnet-5-6', provider: { origin: provider.url, credential: () => 'provider-secret' }, price: () => 0, sessionsDir: root, subagents: { maxThreads: 4, maxDepth: 1 } });
  const session = await adapter.open({ key: 'step:child', label: 'child', system: ['Answer briefly.'], tools: [tool], context: 'fresh', contextWindow: WINDOW }, { store, writer: await store.open('step:child'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async (_ticket, usage) => void booked.push(usage) }, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
  t.after(() => session.close());
  await session.send('Read the files.');
  const end = await session.turnEnd();
  const people = [...all.values()];
  for (const one of people) t.diagnostic(`${one.name}: ${one.requests.length} requests, ${one.summaries} summaries, ${one.cut} results cut, ${one.withheld} withheld, largest request ${Math.max(...one.requests)}, ${one.queue.length} parts unread`);
  t.diagnostic(`${end.status}: ${booked.length} requests booked`);
  return { end, people, booked, children: new Map(events.filter((event) => event.type === 'child').map((event) => [event.id, event])) };
}

function assertReadAll(run, count) {
  assert.equal(run.end.status, 'completed', JSON.stringify(run.end));
  assert.deepEqual([...run.children.values()].map(({ state, failed }) => [state, failed]), Array(count).fill(['idle', false]), 'no sub-agent gave up');
  for (const one of run.people) {
    assert.ok(one.characters.every((length) => length === SIZE), `${one.name} read every character: ${one.characters}`);
    assert.equal(one.withheld, 0, `${one.name}: no result was withheld`);
    assert.ok(Math.max(...one.requests) < WINDOW, `${one.name}: every request fits the window`);
  }
  assert.equal(run.booked.length, run.people.reduce((sum, one) => sum + one.requests.length, 0), 'every request is booked once, summaries too');
}

for (const atOnce of [5, 10]) {
  test(`a sub-agent that asks for ${atOnce} results of 48,000 characters at once reads all of them, over at least four summaries`, options, async (t) => {
    const run = await reading(t, { agents: 1, files: 50, atOnce });
    assertReadAll(run, 1);
    assert.ok(run.people[1].summaries >= 4, `${run.people[1].summaries} summaries: more than the three in a row it gives up after`);
  });
}

test('the main conversation and two sub-agents read at the same time: each is held to half of what its own window has left', options, async (t) => {
  const run = await reading(t, { agents: 2, files: 20, atOnce: 5, mainFiles: 20 });
  assertReadAll(run, 2);
  // What a turn handed is within half of the room its own request left (16,384 tokens kept for the answer), at three
  // characters a token, and takes most of it when five long files were asked for: no other conversation's figure was used.
  // The main conversation's first answer made seven calls, two of them to start the sub-agents, which hold their part.
  for (const one of run.people) {
    const first = one.turns.find(({ before }) => before < 20_000);
    const half = ((WINDOW - 16_384 - first.before - 100) * 3) / 2;
    for (const { before, handed } of one.turns) assert.ok(handed <= Math.max(0, ((WINDOW - 16_384 - before) * 3) / 2) , `${one.name}: ${handed} characters after ${before} tokens`);
    const part = one.name === 'main' ? 5 / 7 : 1;
    assert.ok(first.handed > half * part * 0.9, `${one.name}: ${first.handed} of ${half * part} characters in its first turn`);
  }
});
