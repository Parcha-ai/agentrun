// An answer the model cut at its output limit (stop_reason max_tokens), on the scripted Agent SDK (./testing): the Claude
// CLI recovers from it itself, asking again with its recovery note up to 3 times in the same turn. A turn whose answer
// was cut and then finished ends as any turn: its turn_end says no stop reason. A turn whose recovery is spent (its last
// answer still cut) ends completed, its turn_end saying stopReason "length" with the output tokens its result reports.
// No key, no network, no Claude Agent CLI.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { facts } from '@parcha/agentrun-harness-claude/facts';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-cut-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));

/** One turn whose "model" gives `answers` (each `{ text, cut? }`) in order, as the scripted SDK's `cut` command plays them.
 *  `ticket`: what the run's model port answers each request, or a function of the request's place in the turn. */
async function turnOf(t, answers, { ticket = { turn: 0 }, remoteModel = false } = {}) {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const messages = [];
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider.url, credential: () => 'provider-secret' },
    price: () => 0,
    standIn: { command: process.execPath },
    sdk: fakeSdk({ script: [`cut ${JSON.stringify(answers)}`], onMessage: (m) => messages.push(m), ...(remoteModel ? { remoteModel: true } : {}) }),
  });
  const store = memorySessionStore();
  const events = [];
  let asked = 0;
  const io = { writer: await store.open('s1'), models: { beforeRequest: async () => (typeof ticket === 'function' ? ticket(asked++) : ticket), afterRequest: async () => {} }, signal: new AbortController().signal, dir: scratch(), onEvent: (event) => events.push(event) };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, io);
  try {
    await session.send('go');
    const end = await session.turnEnd();
    return { end, events, records: await store.read('s1') };
  } finally {
    await session.close();
  }
}

test("its facts say the CLI recovers from a cut answer up to 3 times", () => {
  assert.equal(facts.recoversCutAnswers, 3);
});

test('a cut answer the CLI recovers from ends the turn as any: no stop reason, both answers said', async (t) => {
  const { end, events } = await turnOf(t, [{ text: 'Part of it', cut: true }, { text: 'done' }]);
  assert.equal(end.status, 'completed');
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', status: 'completed' }]);
  assert.equal(events.filter((event) => event.type === 'text').map((event) => event.delta).join(''), 'Part of itdone');
});

test('a turn whose recovery is spent ends completed, its turn_end saying stopReason "length" with the output tokens', async (t) => {
  const { end, events, records } = await turnOf(t, [{ text: 'The answer is', cut: true }]);
  assert.equal(end.status, 'completed');
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12 }]);
  assert.match(JSON.stringify(records), /"type":"turn","status":"completed","stopReason":"length","outputTokens":12/, "the turn's end in the session's records says it was cut");
});

test("a turn whose last answer went with the output the run's cap limited it to says so on its turn_end: the cap, and the least cap that sends it whole", async (t) => {
  const capCut = { capUsd: 0.5, raiseToUsd: 1.83 };
  const { end, events, records } = await turnOf(t, [{ text: 'The answer is', cut: true }], { ticket: { turn: 0, outputTokensMax: 7, capCut }, remoteModel: true });
  assert.equal(end.status, 'completed');
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12, capCut }]);
  assert.match(JSON.stringify(records), /"type":"turn","status":"completed","stopReason":"length","outputTokens":12,"capCut":\{"capUsd":0.5,"raiseToUsd":1.83\}/, "the turn's end in the session's records says the cap cut it");
});

test("a turn cut with no limit of the cap on its last answer is the model's own cut: no capCut", async (t) => {
  const { events } = await turnOf(t, [{ text: 'The answer is', cut: true }], { ticket: { turn: 0 }, remoteModel: true });
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12 }]);
});

/** Four answers, each cut, each its own model request: the CLI's first and its 3 recoveries. */
const CUT_FOUR = [{ text: 'One', cut: true }, { text: 'Two', cut: true }, { text: 'Three', cut: true }, { text: 'Four', cut: true }];

test("a turn whose earlier answers the cap limited and whose last answer it did not is the model's own cut: no capCut", async (t) => {
  const capCut = { capUsd: 0.5, raiseToUsd: 1.83 };
  const { events } = await turnOf(t, CUT_FOUR, { ticket: (at) => (at < 3 ? { turn: 0, outputTokensMax: 7, capCut } : { turn: 0 }), remoteModel: true });
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12 }]);
});

test("a turn whose answers the cap limited more each time says the last answer's cap cut", async (t) => {
  const cuts = [{ capUsd: 0.5, raiseToUsd: 1.2 }, { capUsd: 0.5, raiseToUsd: 1.4 }, { capUsd: 0.5, raiseToUsd: 1.6 }, { capUsd: 0.5, raiseToUsd: 1.83 }];
  const { events } = await turnOf(t, CUT_FOUR, { ticket: (at) => ({ turn: 0, outputTokensMax: 7, capCut: cuts[at] }), remoteModel: true });
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12, capCut: cuts[3] }]);
});

test("a turn whose first answer the model cut and whose last the cap limited says the cap cut", async (t) => {
  const capCut = { capUsd: 0.5, raiseToUsd: 1.83 };
  const { events } = await turnOf(t, CUT_FOUR, { ticket: (at) => (at === 3 ? { turn: 0, outputTokensMax: 7, capCut } : { turn: 0 }), remoteModel: true });
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [{ type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12, capCut }]);
});

test("a cap cut of one turn is not the next turn's: a turn the model cut after a capped turn says no capCut", async (t) => {
  const capCut = { capUsd: 0.5, raiseToUsd: 1.83 };
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider.url, credential: () => 'provider-secret' },
    price: () => 0,
    standIn: { command: process.execPath },
    sdk: fakeSdk({ script: [`cut ${JSON.stringify([{ text: 'Capped', cut: true }])}`, `cut ${JSON.stringify([{ text: 'Own', cut: true }])}`], remoteModel: true }),
  });
  const store = memorySessionStore();
  const events = [];
  let asked = 0;
  const io = { writer: await store.open('s1'), models: { beforeRequest: async () => (asked++ < 1 ? { turn: 0, outputTokensMax: 7, capCut } : { turn: 1 }), afterRequest: async () => {} }, signal: new AbortController().signal, dir: scratch(), onEvent: (event) => events.push(event) };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, io);
  try {
    await session.send('go');
    await session.turnEnd();
    await session.send('again');
    await session.turnEnd();
  } finally {
    await session.close();
  }
  assert.deepEqual(events.filter((event) => event.type === 'turn_end'), [
    { type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12, capCut },
    { type: 'turn_end', status: 'completed', stopReason: 'length', outputTokens: 12 },
  ]);
});
