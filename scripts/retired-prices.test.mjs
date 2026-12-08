import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keptIn, moduleText, retired } from './retired-prices.mjs';

const at = (input) => ({ input, output: input * 5, cacheRead: input / 10, cacheWrite: input * 1.25 });

test('a model the old catalog lists and the installed one does not is kept at the old price; one both list is not', () => {
  const old = [{ provider: 'anthropic', id: 'claude-sonnet-4-5', cost: at(3) }, { provider: 'anthropic', id: 'claude-sonnet-5-5', cost: at(2) }];
  const current = [{ provider: 'anthropic', id: 'claude-sonnet-5-5', cost: at(2) }];
  assert.deepEqual(retired(old, current), [{ provider: 'anthropic', id: 'claude-sonnet-4-5', cost: at(3) }]);
});

test('by provider: an id one provider drops and another still lists is kept for the one that dropped it', () => {
  const old = [{ provider: 'openai', id: 'o4-mini', cost: at(1) }, { provider: 'openrouter', id: 'o4-mini', cost: at(1) }];
  assert.deepEqual(retired(old, [{ provider: 'openrouter', id: 'o4-mini', cost: at(1) }]), [{ provider: 'openai', id: 'o4-mini', cost: at(1) }]);
});

test('an entry the file kept stays while the installed catalog lists none, and leaves once it lists one again', () => {
  const kept = [{ provider: 'openai', id: 'gpt-4', cost: at(30) }];
  assert.deepEqual(retired([], [], kept), kept);
  assert.deepEqual(retired([], [{ provider: 'openai', id: 'gpt-4', cost: at(30) }], kept), []);
  assert.deepEqual(retired([{ provider: 'openai', id: 'gpt-4', cost: at(31) }], [], kept), [{ provider: 'openai', id: 'gpt-4', cost: at(31) }], "the old catalog's price over the file's");
});

test('the module text reads back as the entries it was written from, in order', () => {
  const entries = retired([{ provider: 'b', id: 'y', cost: { ...at(1), tiers: [{ inputTokensAbove: 10, ...at(2) }] } }, { provider: 'a', id: 'z', cost: at(1) }, { provider: 'a', id: 'x', cost: at(1) }], []);
  assert.deepEqual(entries.map((entry) => `${entry.provider}/${entry.id}`), ['a/x', 'a/z', 'b/y']);
  assert.deepEqual(keptIn(moduleText(entries, 'test')), entries);
});
