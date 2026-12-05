import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { editDiscordRelease, releaseEditorInput } from './discord-release-editor.mjs';
import { releaseEmbed } from './discord-community.mjs';

const tag = 'v0.1.0-beta.245';
const url = `https://github.com/Parcha-ai/agentrun/releases/tag/${tag}`;
const notes = '- Package changes only; see the package changelogs.\n\n## Install\n\n- Launcher and CLI: `npx @parcha/agentrun@0.4.56`';
const copy = { headline: 'Keep a run open while checking its output', highlights: ['Use @parcha/agentrun to wait for the active turn without polling from your script.'] };

test('package-only beta uses this version of each folded changelog for the editor and fallback', t => {
  const root = mkdtempSync(join(tmpdir(), 'discord-release-editor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'packages', 'serve');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@parcha/agentrun-serve' }));
  writeFileSync(join(directory, 'CHANGELOG.md'), '## 0.1.0-beta.246\n\n- Future change.\n\n## 0.1.0-beta.245\n\n- Wait for the active turn.\n\n## 0.1.0-beta.244\n\n- Old change.');
  const input = releaseEditorInput({ tag, notes, changelogRoot: root, checkout: root });
  assert.deepEqual(input.packages, [{ name: '@parcha/agentrun-serve', changes: '- Wait for the active turn.' }]);
  assert.doesNotMatch(input.notes, /npx/);
  const fallback = releaseEmbed({ tag, url, notes, packages: input.packages });
  assert.match(fallback.description, /Wait for the active turn/);
  assert.doesNotMatch(fallback.description, /Package changes only/);
  const edited = releaseEmbed({ tag, url, notes, copy });
  assert.match(edited.description, /Keep a run open/);
  assert.doesNotMatch(edited.description, /Package changes only/);
  assert.match(edited.fields[0].value, /npx @parcha\/agentrun@0\.4\.56/);
});

test('the release editor starts one idempotent AgentRun run and reads its completed copy', async () => {
  const input = { tag, notes: 'A sourced change.', packages: [] };
  const hits = [];
  const result = await editDiscordRelease({ agentId: 'release-editor', key: 'test-key', input, wait: async () => {}, fetchImpl: async (url, request) => {
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.authorization, 'Bearer test-key');
    hits.push(url);
    if (request.method === 'POST') {
      assert.equal(request.headers['idempotency-key'], `discord-release-editor:${tag}`);
      assert.deepEqual(JSON.parse(JSON.parse(request.body).input.content), input);
      return Response.json({ run_id: 'run-123', status: 'queued' });
    }
    return Response.json({ run_id: 'run-123', status: 'completed', result: { output: copy } });
  } });
  assert.deepEqual(hits, ['https://api.agentrun.ai/v2/agents/release-editor/runs', 'https://api.agentrun.ai/v2/runs/run-123']);
  assert.deepEqual(result, { id: 'run-123', copy });
});

test('the sender refuses editor output with links or mentions', async () => {
  await assert.rejects(editDiscordRelease({
    agentId: 'release-editor', key: 'test-key', input: { tag },
    fetchImpl: async () => Response.json({ run_id: 'run-123', status: 'completed', result: { output: { ...copy, highlights: ['@everyone https://example.org'] } } }),
  }), /invalid announcement copy/);
});

test('the release editor honors Retry-After and retries a rate-limited start with the same request', async () => {
  const requests = [];
  const waits = [];
  const edited = await editDiscordRelease({
    agentId: 'release-editor', key: 'test-key', input: { tag },
    wait: async delay => waits.push(delay),
    fetchImpl: async (url, { method, headers, body }) => {
      requests.push({ url, method, headers, body });
      if (requests.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '4' } });
      return Response.json({ run_id: 'run-123', status: 'completed', result: { output: copy } });
    },
  });
  assert.deepEqual(waits, [4000]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(requests[0].headers['idempotency-key'], `discord-release-editor:${tag}`);
  assert.deepEqual(edited, { id: 'run-123', copy });
});

test('the release editor falls back when Retry-After exceeds the remaining time', async () => {
  let requests = 0;
  await assert.rejects(editDiscordRelease({
    agentId: 'release-editor', key: 'test-key', input: { tag }, timeoutMs: 1000,
    wait: async () => assert.fail('must not wait past the deadline'),
    fetchImpl: async () => {
      requests++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    },
  }), /returned HTTP 429/);
  assert.equal(requests, 1);
});
