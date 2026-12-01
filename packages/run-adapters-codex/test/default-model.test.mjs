// The Codex harness's model when its options name none: GPT-6.1 Terra, OpenAI's everyday model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_MODEL } from '../dist/harness.js';

test('a Codex harness that names no model runs openai/gpt-6.1-terra', () => {
  assert.equal(DEFAULT_MODEL, 'openai/gpt-6.1-terra');
});
