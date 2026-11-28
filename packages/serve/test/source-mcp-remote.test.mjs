import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portableRemoteMcp } from '../dist/native/source-mcp-remote.js';

test('plain pinned remote proxy preserves tool restrictions and resolves its HTTPS endpoint without source auth', () => {
  const source = { command: 'npx', args: ['-y', 'mcp-remote@0.1.38', 'https://tools.example.invalid/mcp'],
    enabled: true, enabled_tools: ['read'], disabled_tools: ['delete'] };
  assert.deepEqual(portableRemoteMcp(source), { type: 'http', url: 'https://tools.example.invalid/mcp',
    enabled: true, enabled_tools: ['read'], disabled_tools: ['delete'] });
  assert.equal(source.command, 'npx', 'the original source config remains unchanged');
});

test('local software, private flags, changed package and credential-bearing proxy variants remain unsupported', () => {
  const base = { command: 'npx', args: ['-y', 'mcp-remote@0.1.38', 'https://tools.example.invalid/mcp'] };
  const credentialUrl = new URL(base.args[2]); credentialUrl.username = 'user'; credentialUrl.password = 'not-a-secret';
  for (const source of [
    { ...base, command: 'node' },
    { ...base, args: ['-y', 'mcp-remote', 'https://tools.example.invalid/mcp'] },
    { ...base, args: [...base.args, '--ignore-tool', 'delete'] },
    { ...base, args: ['-y', 'mcp-remote@0.1.38', 'http://127.0.0.1:1234/mcp', '--allow-http'] },
    { ...base, args: ['-y', 'mcp-remote@0.1.38', credentialUrl.href] },
    { ...base, args: ['-y', 'mcp-remote@0.1.38', 'https://tools.example.invalid/mcp?token=private'] },
    { ...base, env: { TOKEN: 'private' } },
    { ...base, cwd: '/custom/runtime' },
    { ...base, url: 'https://different.example.invalid/mcp' },
  ]) assert.equal(portableRemoteMcp(source), undefined);
});
