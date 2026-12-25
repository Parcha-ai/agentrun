// Grok's saved sessions, given the work folder and agent of the start that loads them (grok-folder.ts), without Grok.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { placeGrokSessions } from '../dist/host/grok-folder.js';
import { recipeFile } from '../dist/goose.js';
import { scratch } from './helpers.mjs';

const hostOf = (home) => join(home, '.grok', 'agent-host');

test('each restored session has a row with this start\'s work folder and our agent, in a store of our own', async () => {
  const home = scratch();
  for (const id of ['one', 'two']) mkdirSync(join(hostOf(home), 'sessions', id), { recursive: true });
  // What an earlier start left, whatever it holds, is gone: none of it is opened.
  for (const end of ['', '-wal', '-shm']) writeFileSync(join(hostOf(home), `data.sqlite${end}`), 'an earlier start\'s');
  await placeGrokSessions(home, '/now/work', 'agentrun');
  const db = new DatabaseSync(join(hostOf(home), 'data.sqlite'), { readOnly: true });
  const rows = db.prepare('SELECT key, value FROM ItemTable ORDER BY key').all().map((row) => [row.key, JSON.parse(row.value)]);
  db.close();
  const row = { workspacePaths: ['/now/work'], projectDir: join(hostOf(home), 'projects', 'now-work'), owningClientInstanceId: 'grok-tui', mainAgent: 'agentrun' };
  assert.deepEqual(rows, [['agentHostDaemon:execConfig:one', row], ['agentHostDaemon:execConfig:two', row]]);
});

test('a start that ended writes nothing: the store a later start placed in the same HOME stays', async () => {
  const home = scratch();
  mkdirSync(join(hostOf(home), 'sessions', 'one'), { recursive: true });
  const ended = new AbortController();
  const late = placeGrokSessions(home, '/earlier/work', 'agentrun', ended.signal);
  ended.abort(new Error('the start ended'));
  writeFileSync(join(hostOf(home), 'data.sqlite'), "the later start's");
  await assert.rejects(late, /the start ended/);
  assert.equal(readFileSync(join(hostOf(home), 'data.sqlite'), 'utf8'), "the later start's");
});

test('a first start has nothing to place, and makes no store', async () => {
  const home = scratch();
  await placeGrokSessions(home, '/now/work', 'agentrun');
  assert.equal(existsSync(hostOf(home)), false);
});

test("Grok's own store is never kept between starts", () => {
  assert.deepEqual(recipeFile('grok').state, ['.grok/agent-host/sessions']);
});

test("the run keeps one name for our server, checked against the MCP configs Grok's own guide names", () => {
  assert.deepEqual(recipeFile('grok').mcpConfigs, ['~/.grok/config.toml', '.grok/config.toml', '.mcp.json', '~/.claude.json', '~/.cursor/mcp.json', '.cursor/mcp.json']);
});
