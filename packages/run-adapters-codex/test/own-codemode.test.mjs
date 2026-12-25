// Which sessions Codex runs the model's scripts for in its own code mode (the adapter's ownCodemode): only a session whose
// model the pinned Codex's catalog marks `tool_mode: code_mode_only`, found as Codex finds it. On every other model Codex
// offers no code mode, so the host offers its own codemode there (serve's adapter loop): without it, such a run with no
// computer could run no code at all.
//
// The unit tests need no binary. The parity tests run the pinned binary through the adapter, with a scripted Responses
// provider behind the session's proxy, and check the adapter's answer against what Codex offered the model in its first
// request: code mode's `exec`, or each tool on its own. No network. Without the binary they skip; with
// AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing one fails.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CODE_MODE_CATALOG, codexAdapter, codexRunsCodeMode } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { codeModeOffer } from './offer.mjs';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-own-codemode-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const provider = { origin: 'https://provider.invalid', credential: () => 'provider-secret' };
const spec = (tier) => ({ key: 'step:own', label: 'own', system: [], tools: [], context: 'fresh', ...(tier ? { tier } : {}) });
/** A stand-in for the binary, so the unit tests construct the adapter without Codex: they start no session. */
const standIn = { command: process.execPath };

test("a call a script made answers the script, not the model: the adapter says so by the id Codex gives it", () => {
  const adapter = codexAdapter({ model: 'gpt-6-luna', provider, sessionsDir: ROOT, standIn });
  assert.equal(adapter.answersScript('exec-0b9c6a1e-6d55-4f57-9a53-0f4f0a2d7c11'), true);
  assert.equal(adapter.answersScript('call_abc123'), false);
});

test('Codex runs its own code mode only for a model its catalog marks code-mode only: a model it lists as classic, or does not list, is not', () => {
  for (const [model, own] of [
    ['gpt-6-luna', true],
    ['gpt-6.1-sol', true],
    ['gpt-5.6-terra', true],
    ['gpt-6.1-terra', true],
    ['gpt-6.2-sol', true],
    ['gpt-6.2-astra', true],
    ['gpt-6.3-sol', false],
    ['gpt-5.5', false],
    ['claude-sonnet-5-5', false],
  ]) {
    assert.equal(codexRunsCodeMode(model), own, model);
    assert.equal(codexAdapter({ model, provider, sessionsDir: ROOT, standIn }).ownCodemode(spec()), own, `the adapter on ${model}`);
  }
});

test('an id is found as Codex finds it: the longest catalog id it starts with, else the same after one `<namespace>/`', () => {
  for (const [model, own] of [
    ['gpt-6.1-sol-mini', true],
    ['gpt-6-lunaX', true],
    ['gpt-6-luna/', true],
    ['gpt-5.5-sol', false],
    ['gpt-6', false],
    ['GPT-6.1-SOL', false],
    ['xgpt-6.1-sol', false],
    ['openai/gpt-6.1-sol', true],
    ['A_b-1/gpt-6-luna', true],
    ['openai/gpt-5.5', false],
    ['openai/gpt-6.3-sol', false],
    ['a/b/gpt-6-luna', false],
    ['a/gpt-6-luna/x', false],
    ['/gpt-6-luna', false],
    ['a.b/gpt-6-luna', false],
  ]) assert.equal(codexRunsCodeMode(model), own, model);
});

test("a session of another tier is answered for that tier's model", () => {
  const codex = codexAdapter({ model: { default: 'gpt-6-luna', fast: 'gpt-5.5' }, provider, sessionsDir: ROOT, standIn });
  assert.equal(codex.ownCodemode(spec()), true, 'the default tier runs code mode');
  assert.equal(codex.ownCodemode(spec('fast')), false, 'the fast tier is a classic model');
  assert.equal(codex.ownCodemode(spec('strong')), true, 'a tier with no model of its own is the default');
});

test("the pinned catalog is the pinned binary's own: every model id and whether it is code-mode only", { skip }, () => {
  const home = mkdtempSync(join(ROOT, 'home-'));
  const dumped = spawnSync(binary.path, ['debug', 'models', '--bundled'], { cwd: home, env: { HOME: home, CODEX_HOME: home, TMPDIR: home, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(dumped.status, 0, dumped.stderr);
  const bundled = JSON.parse(dumped.stdout).models;
  assert.deepEqual(Object.fromEntries(bundled.map((m) => [m.slug, m.tool_mode === 'code_mode_only'])), { ...CODE_MODE_CATALOG });
});

/** The first request Codex sent the model for one turn of a session on `model` with one host tool. */
async function firstRequest(model) {
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    const events = [
      { type: 'response.created', response: { id: `resp_${seen.length}` } },
      { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${seen.length}`, content: [{ type: 'output_text', text: 'done' }] } },
      { type: 'response.completed', response: { id: `resp_${seen.length}`, usage: { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 } } },
    ];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({ model, provider, sessionsDir: mkdtempSync(join(ROOT, 'sessions-')), fetch });
  const lookup = { name: 'lookup', description: 'Look a word up.', inputSchema: { type: 'object', properties: { word: { type: 'string' } } }, replay: 'safe', call: async () => ({ text: 'found' }) };
  const session_ = { ...spec(), tools: [lookup] };
  const store = memorySessionStore();
  const session = await codex.open(session_, { writer: await store.open(session_.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  try {
    await session.send('Say done.');
    assert.equal((await session.turnEnd()).status, 'completed', model);
  } finally {
    await session.close();
  }
  return { request: seen[0], own: codex.ownCodemode(session_) };
}

test("the adapter's answer is what the pinned Codex offers the model, on each catalog id and on ids Codex matches loosely", { skip, timeout: 180_000 }, async () => {
  const ids = [...Object.keys(CODE_MODE_CATALOG), 'gpt-6.3-sol', 'gpt-6.2-sol-mini', 'gpt-6.1-sol-mini', 'openai/gpt-6.1-sol', 'a/b/gpt-6-luna', 'a/gpt-6-luna/x', 'gpt-5.5-sol', 'GPT-6-LUNA', 'classic-test'];
  // Five sessions at a time, so a loaded machine does not run twenty Codex processes at once.
  const seen = [];
  for (let at = 0; at < ids.length; at += 5) seen.push(...(await Promise.all(ids.slice(at, at + 5).map(async (model) => [model, await firstRequest(model)]))));
  for (const [model, { request, own }] of seen) {
    const offered = codeModeOffer(request);
    const codeMode = offered.items > 0 && (offered.namespace ?? []).includes('exec');
    assert.equal(own, codeMode, `${model}: the adapter says ${own ? '' : 'no '}code mode; Codex offered ${codeMode ? "code mode's exec" : `classic tools ${JSON.stringify((request.tools ?? []).map((t) => t.name))}`}`);
    // A classic model is offered the host's tools each on its own: the host's codemode can sit among them.
    if (!codeMode) assert.ok((request.tools ?? []).some((t) => t.name === 'lookup'), `${model}: the host tool is offered on its own`);
  }
});
