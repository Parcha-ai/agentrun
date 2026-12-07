import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogIds, diffCatalogs, diffVendor, issuePlan, report, unpricedOnGateway } from './model-freshness.mjs';

test('a catalog is each provider\'s chat ids, sorted; an image or classifier model is no chat model', () => {
  assert.deepEqual(catalogIds([
    { provider: 'openai', id: 'gpt-6.2-sol' }, { provider: 'openai', id: 'gpt-6.1-terra' },
    { provider: 'openai', id: 'gpt-image-2', type: 'image' }, { provider: 'xai', id: 'grok-4.7', type: 'chat' },
  ]), { openai: ['gpt-6.1-terra', 'gpt-6.2-sol'], xai: ['grok-4.7'] });
});

test('a newer catalog is told per provider, by the ids it adds and drops; an unchanged provider is not named', () => {
  assert.deepEqual(diffCatalogs(
    { anthropic: ['claude-opus-5-5'], openai: ['gpt-6.1-sol', 'o1'], xai: ['grok-4.7'] },
    { anthropic: ['claude-opus-5-5'], openai: ['gpt-6.1-sol', 'gpt-6.3-sol'], deepseek: ['deepseek-v5'] },
  ), { deepseek: { added: ['deepseek-v5'], removed: [] }, openai: { added: ['gpt-6.3-sol'], removed: ['o1'] }, xai: { added: [], removed: ['grok-4.7'] } });
});

test('a vendor\'s own list against the catalog: what it serves unlisted, and what the catalog lists that it no longer serves', () => {
  assert.deepEqual(diffVendor(['grok-4.6', 'grok-4.7'], ['grok-4.7', 'grok-4.8']), { unlisted: ['grok-4.8'], gone: ['grok-4.6'] });
});

test('a gateway model is priced when any provider lists its id, bare or as vendor/id', () => {
  const catalog = { anthropic: ['claude-sonnet-5-5'], openrouter: ['google/gemini-4-neon'] };
  assert.deepEqual(unpricedOnGateway(catalog, ['claude-sonnet-5-5', 'gemini-4-neon', 'grep-fast', 'grep-fast']), ['grep-fast']);
});

test('the report says what is behind; a source not checked is named, never counted behind', () => {
  const current = report({ pinned: '1.8.0', latest: '1.8.0', vendors: { openai: { skipped: 'no OPENAI_API_KEY' }, xai: { unlisted: [], gone: [] } } });
  assert.equal(current.behind, false);
  assert.match(current.text, /pins @earendil-works\/pi-ai 1\.8\.0, npm's latest/);
  assert.match(current.text, /\*\*openai\*\*: not checked \(no OPENAI_API_KEY\)/);
  assert.match(current.text, /Not checked \(no MODEL_GATEWAY_URL\)/);
  const behind = report({ pinned: '1.8.0', latest: '1.9.0', release: { openai: { added: ['gpt-6.3-sol'], removed: [] } }, gateway: { count: 3, unpriced: ['grep-fast'] } });
  assert.equal(behind.behind, true);
  assert.match(behind.text, /npm's latest is 1\.9\.0/);
  assert.match(behind.text, /\*\*openai\*\*: adds `gpt-6\.3-sol`/);
  assert.match(behind.text, /1 are in no provider's catalog/);
  const many = report({ pinned: '1.8.0', latest: '1.9.0', release: { openrouter: { added: Array.from({ length: 45 }, (_, i) => `m-${i}`), removed: [] } } });
  assert.match(many.text, /and 5 more/);
});

test('one issue: opened when behind, rewritten while open, closed once current, left alone when there is none', () => {
  assert.deepEqual(issuePlan({ behind: false, text: '', open: undefined }), { action: 'none' });
  assert.equal(issuePlan({ behind: false, text: '', open: 12 }).action, 'close');
  assert.equal(issuePlan({ behind: true, text: 'x', open: undefined }).action, 'open');
  const update = issuePlan({ behind: true, text: '## pi-ai', open: 12, runUrl: 'https://example.test/run' });
  assert.deepEqual([update.action, update.number], ['update', 12]);
  assert.match(update.body, /\(\[run\]\(https:\/\/example\.test\/run\)\)/);
  assert.match(update.body, /## pi-ai$/);
});
