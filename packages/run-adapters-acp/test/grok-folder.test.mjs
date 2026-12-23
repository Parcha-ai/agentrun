// Grok's saved sessions, moved to the start that loads them (grok-folder.ts), without Grok.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { moveGrokSessions } from '../dist/host/grok-folder.js';
import { recipeFile } from '../dist/goose.js';
import { scratch } from './helpers.mjs';

const kept = (home, id, text) => {
  const file = join(home, '.grok', 'agent-host', 'sessions', id, 'meta.json');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return () => readFileSync(file, 'utf8');
};

test('each kept session names this start\'s work folder, the rest of its file as it was', () => {
  const home = scratch();
  const one = kept(home, 'one', JSON.stringify({ sessionId: 'one', title: 'Say hi.', workspacePaths: ['/gone/1/work'], latestRootBlobIdHex: 'ab' }));
  const two = kept(home, 'two', JSON.stringify({ sessionId: 'two', workspacePaths: ['/gone/2/work'] }));
  moveGrokSessions(home, '/now/work');
  assert.deepEqual(JSON.parse(one()), { sessionId: 'one', title: 'Say hi.', workspacePaths: ['/now/work'], latestRootBlobIdHex: 'ab' });
  assert.deepEqual(JSON.parse(two()), { sessionId: 'two', workspacePaths: ['/now/work'] });
});

test('a first start has nothing to move, and a file in another form is left as it is', () => {
  const home = scratch();
  moveGrokSessions(home, '/now/work');
  const files = ['{"workspacePaths":"/gone"}', 'null', '{ not json'].map((text, n) => [text, kept(home, `s${n}`, text)]);
  moveGrokSessions(home, '/now/work');
  for (const [text, read] of files) assert.equal(read(), text);
});

test('no copy is kept of the store whose row would outrank the moved file', () => {
  assert.deepEqual(recipeFile('grok').state, ['.grok/agent-host/sessions']);
});
