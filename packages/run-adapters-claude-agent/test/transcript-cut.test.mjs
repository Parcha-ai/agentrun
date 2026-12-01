// The Claude transcript a session mirrors into its records is cut by the host's cut (ModelPort.cutRequest) as it is
// written: every line the CLI writes (the person's message, a tool's result, the model's reply) and every entry of the
// normalized transcript reach the session's journal with each value the host keeps secret put as "[redacted]", the rest
// as it was. Without a cut, lines go as written. On the scripted Agent SDK (./testing) behind the session's real proxy:
// no key, no network, no Claude Agent CLI. The values are fake canaries.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-transcript-cut-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));

const CANARY = 'not-a-secret-canary-scrub-1';
const BASE64 = Buffer.from(CANARY).toString('base64');
const FORMS = { raw: CANARY, base64: BASE64 };
/** The host's cut: each form of the canary put as "[redacted]". */
const cut = (text) => text.replaceAll(CANARY, '[redacted]').replaceAll(BASE64, '[redacted]');

/** Every entry of every stream the session's journal batches hold (the Claude transcript, its subagents', and the
 *  normalized transcript). */
const journaled = (records) =>
  records.flatMap((record) => (record.kind === 'kernel.start' && record.data?.name === 'journal' ? Object.values(record.data.input?.streams ?? {}).flatMap((stream) => (stream.entries ?? []).map((entry) => entry.data)) : []));
/** The forms of the canary `entries` carry. */
const heldIn = (entries) => {
  const text = JSON.stringify(entries);
  return Object.entries(FORMS).filter(([, form]) => text.includes(form)).map(([name]) => name);
};

/** One turn of a session whose "model" calls `lookup` (which answers with the canary) on a message holding "go", with
 *  `models` as the host's model port; the session's records after it. */
async function turnWith(t, models) {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider.url, credential: () => 'provider-secret' },
    price: () => 0,
    standIn: { command: process.execPath },
    sdk: fakeSdk({ script: (text) => (text.includes('go') ? 'call lookup {"q":"x"}' : undefined) }),
  });
  const tool = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, call: async () => ({ text: `found ${CANARY} and ${BASE64} here` }) };
  const store = memorySessionStore();
  const io = { writer: await store.open('s1'), models, signal: new AbortController().signal, dir: scratch(), onEvent: () => {} };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [tool], context: 'fresh' }, io);
  try {
    await session.send(`go: the key is ${CANARY}, its base64 ${BASE64}, keep both`);
    assert.equal((await session.turnEnd()).status, 'completed');
  } finally {
    await session.close();
  }
  return store.read('s1');
}

test("each transcript line the session mirrors into its records is cut by the host's cut: the message, the tool's result and the reply hold no held form, the rest of each as written", async (t) => {
  // MUTATION: the adapter hands the harness no cut (or the store journals entries as given): the canary's forms are in
  // the journal's transcript lines.
  const records = await turnWith(t, { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {}, cutRequest: cut });
  const entries = journaled(records);
  assert.ok(entries.length > 0, 'the transcript is in the records');
  assert.deepEqual(heldIn(entries), [], "the session's journal holds a held form");
  const text = JSON.stringify(entries);
  assert.ok(text.includes('go: the key is [redacted], its base64 [redacted], keep both'), "the person's message is in the transcript, cut in place");
  assert.ok(text.includes('found [redacted] and [redacted] here'), "the tool's result is in the transcript, cut in place");
});

test('with no cut the transcript lines go to the records as the CLI wrote them', async (t) => {
  const records = await turnWith(t, { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} });
  assert.deepEqual(heldIn(journaled(records)), ['raw', 'base64']);
});
