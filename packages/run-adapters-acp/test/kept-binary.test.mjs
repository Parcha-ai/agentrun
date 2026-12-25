// A conversation whose session store the records do not hold, on the real pinned Grok and Muse (AGENTRUN_TEST_GROK names
// the install, AGENTRUN_TEST_MUSE the binary; skipped without them), against a fake origin on loopback: its next message
// is answered in one new session told a bounded copy of it. One given up is not asked for; one whose files are gone
// otherwise is asked for, and the agent refuses.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import nodeTest from 'node:test';
import { grokAdapter, museAdapter } from '@parcha/agentrun-harness-acp';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { NativeJournal } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { NOTE_BYTES } from '../dist/harness.js';
import { STATE_BUDGET } from '../dist/state.js';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { fakeResponses } from './fake-responses.mjs';
import { openSession, resolvedRecords, scratch, streamRecords } from './helpers.mjs';

const { AGENTRUN_TEST_GROK: GROK, AGENTRUN_TEST_MUSE: MUSE, PATH } = process.env;
/** 3,000 characters of words: Grok asks again for an answer that is one character over and over. */
const LONG = Array.from({ length: 600 }, (_, n) => String(1_000 + n)).join(' ');
/** A new message of 15,000 bytes, beside a note at its bound. */
const NEWEST = `THE_NEWEST ${LONG} ${LONG} ${LONG} ${LONG} ${LONG} THE_END`;
const step = (_, n) => ({ text: `ANSWER_${n} ${LONG}` });
const shared = { price: () => 0.001, env: { PATH, LANG: 'C.UTF-8' } };
const HARNESSES = [
  ['Grok', GROK, () => fakeAnthropic({ step }), (origin) => origin.messages(), (rest) => grokAdapter({ ...shared, ...rest, binary: join(GROK, 'grok'), runtime: join(GROK, 'runtime'), model: 'grok-4.7' })],
  ['Muse', MUSE, () => fakeResponses({ step }), (origin) => origin.responses(), (rest) => museAdapter({ ...shared, ...rest, binary: MUSE, model: 'muse-spark-1.3' })],
];

/** Writes to the stored session what `change` makes of its state records. */
async function rewrite(store, change) {
  const journal = new NativeJournal(await openDrive({ writer: await store.open('s1'), signal: new AbortController().signal }));
  for (const record of change(await resolvedRecords(store, 'acp.state'))) journal.append('acp.state', record);
  await journal.flush();
}
const GIVEN_UP = () => [{ dropped: true, bytes: STATE_BUDGET + 1, limit: STATE_BUDGET }];
const GONE = (records) => [...new Set(records.flatMap(({ path }) => path ?? []))].map((path) => ({ path, deleted: true }));

/** How many sessions its records name, each once. */
const sessionsOf = async (store) => new Set((await streamRecords(store, 'acp.session')).map(({ sessionId }) => sessionId)).size;

for (const [name, installed, serve, asked, adapterOf] of HARNESSES) {
  for (const [what, change, refused] of [['given up', GIVEN_UP, false], ['gone', GONE, true]]) {
    nodeTest(`${name}: a long conversation whose store is ${what} goes on in one new session, told its first message and the newest`, { skip: installed ? false : `no install of ${name} is named`, timeout: 180_000 }, async (t) => {
      const origin = await serve();
      t.after(() => origin.close());
      const store = memorySessionStore();
      const logs = [];
      const open = async () => {
        const writer = await store.open('s1');
        const booked = [];
        const { models } = await modelPortFor(writer, { key: 's1', onEvent: (event) => { if (event.type === 'request_end') booked.push(event.usage); } });
        const adapter = adapterOf({ provider: { origin: origin.url, credential: () => 'not-a-secret' }, sessionsDir: join(scratch(), 'sessions'), log: (message) => logs.push(message) });
        const { session } = await openSession(t, undefined, { adapter, store, writer, models, gate: async () => 'allow', tools: [{ name: 'echo', description: 'Echo.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: '' }) }] });
        return { session, booked };
      };
      const say = async ({ session }, text) => {
        await session.send(text);
        const end = await session.turnEnd();
        assert.equal(end.status, 'completed', end.error);
      };
      const first = await open();
      for (let turn = 1; turn <= 30; turn++) await say(first, `MESSAGE_${turn}. ${LONG}`);
      await first.session.close();
      await rewrite(store, change);
      const [requests, sessions] = [asked(origin).length, await sessionsOf(store)];
      logs.length = 0;
      const next = await open();
      await say(next, NEWEST);
      const sent = asked(origin).slice(requests);
      assert.equal(sent.length, 1);
      assert.equal(next.booked.length, 1);
      assert.equal(await sessionsOf(store), sessions + 1);
      assert.equal(logs.some((line) => /did not load its session/.test(line)), refused, logs.join('\n'));
      const { messages, input } = sent[0].body;
      const text = JSON.stringify(messages ?? input);
      const bytes = Buffer.byteLength(text.slice(text.indexOf('[Context] This conversation began'), text.indexOf('Carry on from there.')));
      assert.ok(bytes > NOTE_BYTES * 0.9 && bytes < NOTE_BYTES * 1.05, `the note is ${bytes} bytes`);
      for (const [word, times] of [['MESSAGE_1.', 1], ['MESSAGE_2.', 0], ['MESSAGE_30.', 1], [NEWEST, 1], ['after it are left out here', 1]]) assert.equal(text.split(word).length - 1, times, word);
    });
  }
}
