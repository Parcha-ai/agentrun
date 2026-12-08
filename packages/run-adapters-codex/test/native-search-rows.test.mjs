// A search the provider runs inside Codex's model request (its own web_search) is still a call in the session's log: a
// `web_search` effect with the query it searched, started and ended as Codex reports its `webSearch` item, so a run's
// timeline and trace show it as they show a host's search. Nothing runs here: no tool is called, and the host's own
// web_search tool, when the session has one, never runs for it.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };

function bare(script) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-search-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  return codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file } },
  });
}

test("Codex's own web search is a web_search call in the log and on the live events, with the query it searched, and runs no tool", async () => {
  let hostSearches = 0;
  const hostSearch = { name: 'web_search', description: 'Search the web.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => { hostSearches += 1; return { text: 'host results' }; } };
  const spec = { key: 'step:native-search', label: 'search', system: [], tools: [hostSearch], context: 'fresh' };
  const store = memorySessionStore();
  const events = [];
  const rows = [];
  const ownCalls = { opened: async (callId, name, input) => void rows.push(['opened', callId, name, input]), nestedIn: () => {}, ended: async (callId, output, failed) => void rows.push(['ended', callId, output, failed]) };
  const session = await bare(['search reykjavik population 2026']).open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: (e) => events.push(e), ownCalls });
  await session.send('How many people live in Reykjavik?');
  assert.equal((await session.turnEnd()).status, 'completed');
  await session.close();

  const searches = [...foldSession(spec.key, await store.read(spec.key)).effects.values()].filter((e) => e.name === 'tool.web_search');
  assert.equal(searches.length, 1, `one web_search call in the log: ${JSON.stringify(searches)}`);
  assert.equal(searches[0].status, 'completed');
  assert.deepEqual(searches[0].input, { query: 'reykjavik population 2026', queries: ['reykjavik population 2026'] }, 'its input is the query Codex searched, as the timeline labels a search');
  assert.match(String(searches[0].output), /provider/i, `its outcome says the provider ran it: ${searches[0].output}`);
  assert.deepEqual(events.filter((e) => e.type === 'tool_start' || e.type === 'tool_end').map((e) => [e.type, e.name]), [['tool_start', 'web_search'], ['tool_end', 'web_search']], 'the live events show the search');
  assert.equal(hostSearches, 0, "the host's own web_search never ran for it");
  // Its row on the host's record, which the run's timeline reads: opened with the query, then ended, not failed.
  const id = searches[0].key.replace(/^tool:/, '');
  assert.deepEqual(rows.map(([kind, callId, name]) => [kind, callId, kind === 'opened' ? name : undefined]), [['opened', id, 'web_search'], ['ended', id, undefined]], JSON.stringify(rows));
  assert.deepEqual(rows[0][3], { query: 'reykjavik population 2026', queries: ['reykjavik population 2026'] });
  assert.equal(rows[1][3], false, 'not failed');
});

test("a search whose row a stopped drive never wrote gets it when the session opens again, once, and its call stays one", async () => {
  const spec = { key: 'step:native-search-resume', label: 'search', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  // The first drive's host record fails before the row is written, as a process that stops there leaves it.
  const lost = { opened: async () => { throw new Error('the process stopped'); }, nestedIn: () => {}, ended: async () => { throw new Error('the process stopped'); } };
  const a = await bare(['search reykjavik population 2026']).open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: () => {}, ownCalls: lost });
  await a.send('How many people live in Reykjavik?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const [search] = [...foldSession(spec.key, await store.read(spec.key)).effects.values()].filter((e) => e.name === 'tool.web_search');
  assert.equal(search?.status, 'completed', 'the call is in the log');
  const id = search.key.replace(/^tool:/, '');

  const rows = [];
  const ownCalls = { opened: async (callId, name, input) => void rows.push(['opened', callId, name, input]), nestedIn: () => {}, ended: async (callId, output, failed) => void rows.push(['ended', callId, failed]) };
  const b = await bare(['hello']).open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: () => {}, ownCalls });
  await b.send('and now?');
  assert.equal((await b.turnEnd()).status, 'completed');
  await b.close();
  assert.deepEqual(rows, [['opened', id, 'web_search', { query: 'reykjavik population 2026', queries: ['reykjavik population 2026'] }], ['ended', id, false]], 'the row, written when the session opened again');
  const calls = [...foldSession(spec.key, await store.read(spec.key)).effects.values()].filter((e) => e.name === 'tool.web_search');
  assert.deepEqual(calls.map((e) => e.status), ['completed'], 'still one call in the log');
});
