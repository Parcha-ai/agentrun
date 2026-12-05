// The proxy's `anthropic-beta` check admits a value beyond the pinned CLI's headless set only where the policy names
// it (`betas`): a pane runs the same pinned CLI interactively, and its terminal UI adds a beta the headless session
// never sends. Every other unknown value stays refused, with or without that option.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProxyRefusal } from '@parcha/agentrun-kernel/host';
import { anthropicPolicy } from '@parcha/agentrun-harness-claude';

const MODEL = 'claude-sonnet-5-5';
const PANE_BETA = 'redact-thinking-2026-02-12';
const refused = (fn) => assert.throws(fn, (error) => error instanceof ProxyRefusal && error.status === 403 && /not one the pinned CLI sends/.test(error.message));

test('a beta the policy names passes beside the pinned set; without it, or any other, it is refused', () => {
  const sent = `claude-code-20250219,interleaved-thinking-2025-05-14,${PANE_BETA}`;
  const pane = anthropicPolicy({ model: MODEL, tools: [], betas: [PANE_BETA] });
  assert.equal(pane.header('anthropic-beta', sent), sent);
  assert.equal(pane.header('anthropic-beta', 'claude-code-20250219'), 'claude-code-20250219', 'the pinned set alone still passes');
  refused(() => pane.header('anthropic-beta', `${sent},made-up-2099-01-01`));
  refused(() => anthropicPolicy({ model: MODEL, tools: [] }).header('anthropic-beta', sent));
});
