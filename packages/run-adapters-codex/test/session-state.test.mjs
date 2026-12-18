import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { sessionCases } from '../../run-adapters/test/session-state-support.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const fake = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));

const root = mkdtempSync(join(tmpdir(), 'codex-session-'));
after(() => rmSync(root, { recursive: true, force: true }));

sessionCases(test, () => {
  const dir = mkdtempSync(join(root, 'case-'));
  const file = join(dir, 'script.json');
  // The stand-in's silent branch has no typing delay or model traffic.
  writeFileSync(file, JSON.stringify(['silent', 'silent']));
  return codexAdapter({
    model: 'luna-test',
    sessionsDir: join(dir, 'sessions'),
    provider: { origin: 'https://provider.invalid', credential: () => assert.fail('unexpected credential request') },
    fetch: () => assert.fail('unexpected provider traffic'),
    standIn: { command: process.execPath, args: [fake], env: { FAKE_CODEX_SCRIPT: file } },
  });
});
