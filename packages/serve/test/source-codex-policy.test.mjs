import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportSourceSnapshot } from '../dist/native/source-snapshot.js';
import { withCodexPolicyCapture } from '../dist/native/source-codex-policy.js';
import { sourceSnapshotDigest } from '../dist/native/source-snapshot-types.js';
import { validateSourceSnapshot } from '../dist/source-sync/snapshots.js';

async function fixture(t, mode = 'empty') {
  const root = await mkdtemp(join(tmpdir(), 'source-codex-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project'), bin = join(root, 'bin'), config = join(home, '.codex');
  await mkdir(config, { recursive: true }); await mkdir(project); await mkdir(bin);
  const jwt = payload => [Buffer.from('{}').toString('base64url'), Buffer.from(JSON.stringify(payload)).toString('base64url'), 'Zml4dHVyZQ'].join('.');
  const claim = { chatgpt_account_id: 'fixture-workspace', chatgpt_user_id: 'fixture-user', chatgpt_plan_type: 'team' };
  const auth = { auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens: { account_id: claim.chatgpt_account_id,
    refresh_token: 'fixture-private-refresh', id_token: jwt({ 'https://api.openai.com/auth': claim }),
    access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': claim }) } };
  await writeFile(join(config, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
  await writeFile(join(config, 'config.toml'), 'model="gpt-6-astra"\n[features]\napps=false\nplugins=false\nimage_generation=false\n[cloud.skills]\nenabled=false\n');
  const log = join(root, 'requests.jsonl');
  await writeFile(join(bin, 'codex'), `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0); }
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['app-server','--listen','stdio://'])) process.exit(3);
let reads = 0;
const mode = process.env.FIXTURE_MODE;
const account = { account: { type: 'chatgpt', planType: 'team', email: 'fixture@example.test' }, userId: 'fixture-user', workspaceRouting: { chatgptAccountId: 'fixture-workspace' } };
const sessions = { activeSessionId: 'fixture-session', sessions: [{ sessionId: 'fixture-session', isActive: true, lastUsedAt: 0, userId: 'fixture-user', selectedWorkspaceAccountId: mode === 'different-account' ? 'other' : 'fixture-workspace', workspaces: [] }] };
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line); appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ method: request.method, params: request.params }) + '\\n');
  if (request.id === undefined) continue;
  let result;
  switch (request.method) {
    case 'initialize': result = { userAgent: 'codex-cli/0.172.0' }; break;
    case 'account/read': result = account; break;
    case 'accountSession/list':
      if (mode === 'bookkeeping') sessions.sessions[0].lastUsedAt = reads;
      if (mode === 'session-change' && reads > 0) { sessions.activeSessionId = 'changed-session'; sessions.sessions[0].sessionId = 'changed-session'; }
      result = sessions; break;
    case 'config/read':
      reads++;
      if (mode === 'server-request') { console.log(JSON.stringify({ id: 999, method: 'item/commandExecution/requestApproval', params: {} })); continue; }
      if (mode === 'auth-change' && reads === 2) writeFileSync(process.env.CODEX_HOME + '/auth.json', '{}');
      result = { config: { model: mode === 'config-change' && reads === 2 ? 'changed' : 'gpt-6-astra' }, origins: {}, layers: [
        { name: { type: 'system', file: '/etc/codex/config.toml' }, version: 'empty', config: {} },
        { name: { type: 'user', file: process.env.CODEX_HOME + '/config.toml', profile: null }, version: 'fixture', config: { model: 'gpt-6-astra' } },
        ...(mode === 'managed-layer' ? [{ name: { type: 'enterpriseManaged' }, version: 'policy', config: { sandbox_mode: 'read-only' } }] : []),
        ...(mode === 'unknown-layer' ? [{ name: { type: 'futurePolicy' }, version: 'policy', config: {} }] : []) ] }; break;
    case 'configRequirements/read': result = { requirements: mode === 'requirements' || mode === 'policy-change' && reads === 2 ? { allowedSandboxModes: ['read-only'] } : null }; break;
    default: process.exit(4);
  }
  console.log(JSON.stringify({ id: request.id, result }));
}
`, { mode: 0o755 });
  const options = { target: { runtime: 'codex', project, selector: { kind: 'project' }, machine_id: 'fixture', version: '0.172.0', model: 'gpt-6-astra', fingerprint: 'fixture', configuration: [], skills: [], mcp_servers: [], state: 'needs_verification', issues: [], capabilities: { launch: true, learning: true, workflows: false, approval: 'native', usage: true } },
    home, authorizedRoots: [home, project], environment: { HOME: home, PATH: bin, FIXTURE_MODE: mode, FIXTURE_LOG: log }, limits: { timeoutMs: 30_000 } };
  return { options, log, capture: () => withCodexPolicyCapture(options, () => exportSourceSnapshot(options)) };
}

test('one-off managed-account policy capture requires live matching authority and exports fixed empty-policy labels only', async t => {
  const f = await fixture(t);
  const unproven = await exportSourceSnapshot({ ...f.options, native_policy: { source: 'codex-app-server', version: 1, requirements: 'none', managed_layers: 'none' } });
  assert.ok(unproven.blockers.some(b => b.code === 'native_account_policy'), 'caller-supplied policy cannot authorize an export');
  const snapshot = await f.capture();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.deepEqual(snapshot.configuration.native_policy, { source: 'codex-app-server', version: 1, requirements: 'none', managed_layers: 'none' });
  validateSourceSnapshot(snapshot);
  const serialized = JSON.stringify(snapshot);
  for (const privateValue of ['fixture-workspace', 'fixture-user', 'fixture-session', 'fixture@example.test', 'fixture-private-refresh']) assert.equal(serialized.includes(privateValue), false);
  const requests = (await readFile(f.log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(requests.filter(r => r.method === 'config/read').length, 2);
  assert.equal(requests.filter(r => r.method === 'configRequirements/read').length, 2);
  assert.ok(requests.every(r => ['initialize', 'initialized', 'account/read', 'accountSession/list', 'config/read', 'configRequirements/read'].includes(r.method)));
  assert.ok(requests.filter(r => r.method === 'account/read').every(r => r.params.refreshToken === false));
  assert.ok(requests.filter(r => r.method === 'accountSession/list').every(r => r.params.refreshWorkspaceMetadata === false));
  for (const changed of [{ requirements: 'present' }, { version: 2 }, { account_id: 'fixture-workspace' }]) {
    const invalid = structuredClone(snapshot); Object.assign(invalid.configuration.native_policy, changed); invalid.digest = sourceSnapshotDigest(invalid);
    assert.throws(() => validateSourceSnapshot(invalid), /native policy evidence/);
  }
});

test('policy capture refuses nonempty or unresolved policy and account mismatch without invoking tools', async t => {
  for (const mode of ['requirements', 'managed-layer', 'unknown-layer', 'different-account', 'server-request']) {
    const f = await fixture(t, mode), snapshot = await f.capture();
    assert.equal(snapshot.complete, false, mode);
    assert.equal(snapshot.configuration.native_policy, undefined, mode);
    assert.ok(snapshot.blockers.some(b => b.code === 'native_account_policy'), mode);
  }
});

test('policy and auth changes between the two native reads invalidate the complete capture', async t => {
  for (const mode of ['policy-change', 'config-change', 'auth-change', 'session-change']) {
    const f = await fixture(t, mode);
    await assert.rejects(f.capture(), error => error.code === 'source_changed', mode);
  }
});


test('native account-session last-used bookkeeping may refresh without weakening account or policy custody', async t => {
  const f = await fixture(t, 'bookkeeping'), snapshot = await f.capture();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  validateSourceSnapshot(snapshot);
});
