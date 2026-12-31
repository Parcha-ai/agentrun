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
async function turnWith(t, models, status = 'completed') {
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
    assert.equal((await session.turnEnd()).status, status);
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

// A cut that throws: what it could not cut is never lost silently. The entries stay held, the failure is kept, every later
// append, flush and barrier fails with it, and the drive hears it once (onFailure), whether the cut ran inline or on the
// coalescing timer.
test('a cut that throws keeps its entries out of the journal, fails every later append, flush and barrier, and is told to the drive once, inline or on the timer', async () => {
  const { JournalSessionStore } = await import('../dist/store.js');
  for (const coalesceMs of [0, 5]) {
    const written = [];
    const journal = { append: (stream, entry) => written.push(entry), message: (entry) => written.push(entry), flush: async () => {} };
    const failures = [];
    const refused = new Error('the cut refused');
    const store = new JournalSessionStore(journal, { records: [], coalesceMs, cut: () => { throw refused; }, onFailure: (error) => failures.push(error) });
    const call = { type: 'assistant', uuid: 'u-1', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { key: CANARY } }] } };
    const appended = store.append({ projectKey: 'p', sessionId: 's' }, [call]);
    if (coalesceMs === 0) await assert.rejects(appended, (error) => error === refused, 'an inline cut that throws fails the append');
    else {
      await appended;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await assert.rejects(store.flush(), (error) => error === refused, `a later flush fails (coalesceMs ${coalesceMs})`);
    await assert.rejects(store.barrier('toolu_1', 1_000), (error) => error === refused, "the call's barrier fails, so its tool never runs");
    await assert.rejects(store.append({ projectKey: 'p', sessionId: 's' }, [{ type: 'user', uuid: 'u-2', message: { content: 'next' } }]), (error) => error === refused, 'a later append fails');
    assert.deepEqual(written, [], 'nothing reached the journal uncut');
    assert.deepEqual(failures, [refused], `the drive is told once (coalesceMs ${coalesceMs})`);
  }
});

test("a cut that throws on a transcript line ends the session's turn failed through the drive's failure path, never completed with the line lost", async (t) => {
  // The cut refuses a name only a transcript line has (`uuid`), so the model's requests go on and the journal's cut alone
  // fails: on the coalescing timer, where no caller awaits it.
  const refusing = (text) => {
    if (text === 'uuid') throw new Error('the cut refused a transcript line');
    return cut(text);
  };
  const records = await turnWith(t, { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {}, cutRequest: refusing }, 'failed');
  assert.deepEqual(heldIn(journaled(records)), [], "the session's journal holds a held form");
});

/** The entries of one message as the CLI writes them, one to a block, the canary said over the two texts. */
const HEAD = CANARY.slice(0, 14);
const TAIL = CANARY.slice(14);
const lineOf = (uuid, block) => ({ type: 'assistant', uuid, message: { id: 'msg_1', role: 'assistant', content: [block] } });
const split = [lineOf('u-1', { type: 'text', text: `It is ${HEAD}` }), lineOf('u-2', { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }), lineOf('u-3', { type: 'text', text: `${TAIL} there` })];
/** A host's cut over the records: their texts said as one, each part of the canary put as "[redacted]". */
const cutRecords = (records) => records.map((record) => JSON.parse(JSON.stringify(record).replaceAll(HEAD, '[redacted]').replaceAll(TAIL, '[redacted]')));

test("the entries of a release go through the host's cut of records together, in their order, before each string is cut; one that throws fails as the cut does", async () => {
  const { JournalSessionStore } = await import('../dist/store.js');
  for (const coalesceMs of [0, 60_000]) {
    const written = [];
    const given = [];
    const journal = { append: (stream, entry, { id } = {}) => written.push([id, entry]), message: (entry) => written.push([undefined, entry]), flush: async () => {} };
    const store = new JournalSessionStore(journal, { records: [], coalesceMs, cut, cutRecords: (records) => (given.push(records.flatMap((one) => one?.uuid ?? [])), cutRecords(records)) });
    await store.append({ projectKey: 'p', sessionId: 's' }, [split[0]]);
    store.message({ type: 'message', role: 'assistant', text: `the canary ${CANARY}` });
    await store.append({ projectKey: 'p', sessionId: 's' }, split.slice(1));
    await store.flush();
    assert.deepEqual(given.flat(), ['u-1', 'u-2', 'u-3']);
    if (coalesceMs) assert.deepEqual(given[0], ['u-1', 'u-2', 'u-3'], 'one release, one cut');
    assert.deepEqual(written.map(([id]) => id), ['u-1', undefined, 'u-2', 'u-3']);
    assert.deepEqual(written.flatMap(([, entry]) => entry.message?.content[0].text ?? entry.text ?? []), ['It is [redacted]', 'the canary [redacted]', '[redacted] there']);
    assert.deepEqual(await store.load({ projectKey: 'p', sessionId: 's' }), null, 'what it loads is what the log held');
  }
  const refused = new Error('the cut refused');
  const written = [];
  const store = new JournalSessionStore({ append: (...one) => written.push(one), message: () => {}, flush: async () => {} }, { records: [], cutRecords: () => { throw refused; } });
  await assert.rejects(store.append({ projectKey: 'p', sessionId: 's' }, split), (error) => error === refused);
  await assert.rejects(store.flush(), (error) => error === refused);
  assert.deepEqual(written, []);
});

test("the normalized transcript's entries of one message, a call between them, go through the same cut under the message's id, apart from the CLI's own lines", async () => {
  const { JournalSessionStore } = await import('../dist/store.js');
  const { TranscriptBuilder } = await import('../dist/transcript.js');
  const written = [];
  const given = [];
  const journal = { append: (stream, entry) => written.push(entry), message: (entry) => written.push(entry), flush: async () => {} };
  const store = new JournalSessionStore(journal, { records: [], coalesceMs: 60_000, cut, cutRecords: (records) => (given.push(...records), cutRecords(records)) });
  const builder = new TranscriptBuilder({ message: (entry, of) => store.message(entry, of), live: () => {} });
  for (const line of split) builder.observe(line);
  builder.endTurn({ status: 'completed' });
  await store.append({ projectKey: 'p', sessionId: 's' }, split.slice(0, 1));
  await store.flush();
  assert.deepEqual(given.map((record) => record?.message.id), ['said:msg_1', 'said:msg_1', undefined, 'msg_1']);
  assert.deepEqual(written.slice(0, 3), [
    { type: 'message', role: 'assistant', text: 'It is [redacted]', toolCalls: [{ id: 'toolu_1', name: 'lookup' }] },
    { type: 'message', role: 'assistant', text: '[redacted] there' },
    { type: 'turn', status: 'completed' },
  ]);
});

test('a resume keeps messages queued just before an API error ahead of the next prompt', async () => {
  const { JournalSessionStore } = await import('../dist/store.js');
  const queued = (id) => ({ type: 'attachment', uuid: id, attachment: { type: 'queued_command', source_uuid: 'source-' + id, prompt: id } });
  const entries = [
    queued('answered'), { type: 'assistant' },
    { type: 'queue-operation' }, queued('first'),
    { type: 'queue-operation' }, queued('second'),
    { type: 'tools-used' },
    { type: 'attachment', attachment: { type: 'edited_text_file', filename: 'notes.txt' } },
    { type: 'attachment', attachment: { ...queued('notice').attachment, origin: { type: 'task-notification' } } },
    { type: 'attachment', attachment: { ...queued('internal').attachment, isMeta: true } },
    { type: 'assistant', isApiErrorMessage: true },
  ];
  const store = new JournalSessionStore({}, { records: entries.map((data) => ({ stream: 'claude', data })) });
  const loaded = await store.load({ projectKey: 'project', sessionId: 'session' });
  assert.deepEqual(loaded.map((line) => line.type === 'user' ? line.message.content : line),
    entries.map((line, i) => i === 3 ? 'first' : i === 5 ? 'second' : line));
  assert.deepEqual(loaded.map((line) => line.uuid), entries.map((line) => line.uuid));
  assert.deepEqual(loaded[0], queued('answered'));
  assert.deepEqual(store.lines()[3], queued('first'));
  assert.equal(store.hasUser('source-first'), true);
});
