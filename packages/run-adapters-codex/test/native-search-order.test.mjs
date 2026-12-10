// A search the provider runs inside Codex's model request comes, on the live events and on the host's record, between
// the words the model said before it and the words it said after it, as Codex sends them. A host builds its record of a
// turn from the live events (a model message at each call), and the words after the last call are the turn's answer:
// words written before the search they followed would read as words before a call, and a turn that answered after a
// search as one that said nothing after it.
//
// Pinned Codex sends a search's item/started and item/completed in the provider's order, before the next message's
// (test/fixtures/codex-web-search-order.json, recorded behind a loopback provider); the stand-in sends them so too.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };
const RECORDED = JSON.parse(readFileSync(new URL('./fixtures/codex-web-search-order.json', import.meta.url), 'utf8')).scenarios;

/** One turn of `line` (the stand-in's script): the live events and the host's rows, in the one order they came, the
 *  text events joined between two others. */
async function turn(line, { slowRow = 0, whileSlow, failKeep } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-search-order-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify([line]));
  const adapter = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file } },
  });
  const spec = { key: 'step:search-order', label: 'search', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const seen = [];
  const text = (delta) => (typeof seen.at(-1) === 'object' ? (seen.at(-1).text += delta) : seen.push({ text: delta }));
  const onEvent = (e) => (e.type === 'text' ? text(e.delta) : e.type === 'tool_start' || e.type === 'tool_end' ? seen.push(`${e.type} ${e.name}`) : undefined);
  // `slowRow`: the first search's row takes that long to write, as a host's store can.
  let rows = 0;
  const ownCalls = {
    opened: async (_id, name) => {
      if (rows++ === 0 && slowRow) await Promise.all([new Promise((resolve) => setTimeout(resolve, slowRow)), whileSlow?.(store, spec.key)]);
      seen.push(`row opened ${name}`);
    },
    nestedIn: () => {},
    ended: async () => void seen.push('row ended'),
  };
  const opened = await store.open(spec.key);
  // `failKeep`: the store refuses the write that keeps the second search, as a store that goes down can.
  let keeps = 0;
  const writer = !failKeep ? opened : {
    ...opened,
    append: async (records) => {
      if (records.some((r) => r.data?.input?.streams?.['codex.web_search']) && ++keeps === 2) throw new Error('the store is down');
      return opened.append(records);
    },
  };
  const session = await adapter.open(spec, { writer, models: MODELS, signal: new AbortController().signal, onEvent, ownCalls });
  await session.send('What is the capital of France?');
  const end = await session.turnEnd();
  await session.close();
  return { end, seen: seen.map((x) => (typeof x === 'object' ? `text ${x.text}` : x)) };
}

test('pinned Codex sends a search between the words before it and the words after it', () => {
  const order = (scenario) => RECORDED[scenario].filter((n) => n.method.startsWith('item/')).map((n) => `${n.method} ${n.type}${n.text ? ` ${n.text}` : ''}`);
  assert.deepEqual(order('say-search-say'), ['item/started agentMessage', 'item/completed agentMessage Let me search.', 'item/started webSearch', 'item/completed webSearch', 'item/started agentMessage', 'item/completed agentMessage Paris is the capital of France.']);
  assert.deepEqual(order('say-search-silent'), ['item/started agentMessage', 'item/completed agentMessage Let me search.', 'item/started webSearch', 'item/completed webSearch']);
});

test("the words a model said after a search come after the search's call, on the live events and the host's record", async () => {
  const { end, seen } = await turn('search capital of france --before Let me search.');
  assert.equal(end.status, 'completed');
  assert.deepEqual(seen, ['text Let me search.', 'tool_start web_search', 'tool_end web_search', 'row opened web_search', 'row ended', 'text Searched for capital of france.'], JSON.stringify(seen));
});

test('a turn that said a line, searched, and said nothing after: no words come after its search', async () => {
  const { end, seen } = await turn('search capital of france --before Let me search. --silent');
  assert.equal(end.status, 'completed');
  assert.deepEqual(seen, ['text Let me search.', 'tool_start web_search', 'tool_end web_search', 'row opened web_search', 'row ended'], JSON.stringify(seen));
});

test('a search with no words before it: its answer still comes after it', async () => {
  const { end, seen } = await turn('search capital of france');
  assert.equal(end.status, 'completed');
  assert.deepEqual(seen, ['tool_start web_search', 'tool_end web_search', 'row opened web_search', 'row ended', 'text Searched for capital of france.'], JSON.stringify(seen));
});

test("a second search never passes the words held behind the first, while the first's row is still being written", async () => {
  const { end, seen } = await turn('search capital of france --before Let me search. --and population of paris --silent', { slowRow: 300 });
  assert.equal(end.status, 'completed');
  assert.deepEqual(
    seen,
    ['text Let me search.', 'tool_start web_search', 'tool_end web_search', 'row opened web_search', 'row ended', 'text Searched for capital of france.', 'tool_start web_search', 'tool_end web_search', 'row opened web_search', 'row ended'],
    JSON.stringify(seen)
  );
});

test("a second search is kept in the log at once, while the first's row is still being written: a drive stopped then still writes it", async () => {
  const keptSearches = async (store, key) =>
    (await store.read(key)).flatMap((r) => (r.kind === 'kernel.start' ? (r.data?.input?.streams?.['codex.web_search']?.entries ?? []) : [])).length;
  let keptWhileSlow = 0;
  // The first row waits until both searches are kept, for up to 2 s: a second search queued behind it is not.
  const whileSlow = async (store, key) => {
    for (let i = 0; i < 40 && keptWhileSlow < 2; i++) {
      keptWhileSlow = await keptSearches(store, key);
      if (keptWhileSlow < 2) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const { end } = await turn('search capital of france --before Let me search. --and population of paris --silent', { slowRow: 1, whileSlow });
  assert.equal(end.status, 'completed');
  assert.equal(keptWhileSlow, 2, 'both searches kept while the first row was being written');
});

test("a store that refuses to keep a search while it waits its turn fails nothing outside the turn", async () => {
  const escaped = [];
  const onRejection = (err) => escaped.push(String(err?.message ?? err));
  process.on('unhandledRejection', onRejection);
  try {
    await turn('search capital of france --before Let me search. --and population of paris --silent', { slowRow: 300, failKeep: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  assert.deepEqual(escaped, [], 'no rejection escaped');
});
