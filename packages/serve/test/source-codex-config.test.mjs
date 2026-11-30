import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceCodexSetting, sourceCodexNativeProjection, sourceCodexInactiveHookState } from '../dist/native/source-codex-config.js';
import { exportSourceSnapshot } from '../dist/native/source-snapshot.js';
import { validateSourceSnapshot } from '../dist/source-sync/snapshots.js';

test('Codex display projection refuses behavior settings and unknown or malformed nested fields', () => {
  const display = { screen_reader_detection_done: true, model_availability_nux: { 'gpt-example': 1 }, animations: false };
  assert.equal(sourceCodexSetting('tui', display).kind, 'display');
  for (const value of [[], { ...display, auto_recap: true }, { ...display, status_line_provider: { server: 'custom', tool: 'run' } },
    { ...display, screen_reader_detection_done: 'true' }, { model_availability_nux: { 'gpt-example': -1 } }])
    assert.equal(sourceCodexSetting('tui', value).kind, 'blocked', JSON.stringify(value));
  for (const key of ['hooks', 'plugins', 'marketplaces', 'model_verbosity', 'approval_policy'])
    assert.equal(sourceCodexSetting(key, {}), undefined, `${key} still requires its behavioral mapping`);
  for (const effort of ['none', 'minimal', 'persistent', 'future-level', 1])
    assert.equal(sourceCodexSetting('model_reasoning_effort', effort).code, 'reasoning_mapping');
});

test('explicit native import exclusions affect only named integrations and never relax account or permission policy', () => {
  const config = { features: { apps: true, plugins: true, goals: true }, agents: { enabled: true }, cloud: { skills: { enabled: true } }, hooks: { policy: 'retained' } };
  const permissions = { sandbox_mode: 'workspace-write', approval_policy: 'on-request', project_trust: 'untrusted', web_search: 'cached' };
  const before = structuredClone({ config, permissions });
  assert.deepEqual(sourceCodexNativeProjection(config, permissions), { configuration: config, permissions });
  const projected = sourceCodexNativeProjection(config, permissions, ['plugins', 'cloud_skills', 'web_search', 'subagents']);
  assert.deepEqual(projected.configuration.features, { apps: true, plugins: false, goals: true });
  assert.equal(projected.configuration.cloud.skills.enabled, false);
  assert.deepEqual(projected.configuration.agents, { enabled: false });
  assert.deepEqual(projected.permissions, { ...permissions, web_search: 'disabled' });
  assert.deepEqual(projected.configuration.hooks, config.hooks);
  assert.deepEqual({ config, permissions }, before);
  assert.equal(sourceCodexSetting('plugins', { plugin: { enabled: true } }, ['plugins']).kind, 'excluded');
  assert.equal(sourceCodexSetting('marketplaces', { catalog: {} }, ['plugins']).kind, 'excluded');
  for (const key of ['plugins', 'apps', 'goals', 'hooks', 'cli_auth_credentials_store'])
    assert.equal(sourceCodexSetting(key, {}, ['cloud_skills']), undefined, key);
});

test('Codex configuration layers preserve exact reasoning effort and do not export terminal state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'source-codex-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project'), home = join(root, 'home'), config = join(home, '.codex');
  await mkdir(project); await mkdir(config, { recursive: true });
  await writeFile(join(config, 'config.toml'), 'model="gpt-6-astra"\nmodel_reasoning_effort="high"\n[features]\napps=false\nplugins=false\nimage_generation=false\n[cloud.skills]\nenabled=false\n[tui]\nscreen_reader_detection_done=true\n[tui.model_availability_nux]\ngpt_example=1\n');
  await writeFile(join(config, 'selected.config.toml'), 'model_reasoning_effort="ultra"\n');
  await appendFile(join(config, 'config.toml'), `\n[hooks.state."${join(root, 'other', '.codex', 'hooks.json')}:stop:0:0"]\ntrusted_hash="sha256:${'a'.repeat(64)}"\n`);
  const target = { runtime: 'codex', project, selector: { kind: 'profile', name: 'selected' }, machine_id: 'fixture', version: '0.172.0',
    model: 'gpt-6-astra', fingerprint: 'fixture', configuration: [], skills: [], mcp_servers: [], state: 'needs_verification', issues: [],
    capabilities: { launch: true, learning: true, workflows: false, approval: 'native', usage: true } };
  const capture = () => exportSourceSnapshot({ target, home, authorizedRoots: [home, project], environment: {}, limits: { timeoutMs: 120_000 } });
  const snapshot = await capture();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.configuration.thinking, 'ultra');
  assert.equal(snapshot.configuration.tui, undefined);
  validateSourceSnapshot(snapshot);
  await writeFile(join(config, 'selected.config.toml'), 'model_reasoning_effort="persistent"\n');
  const refused = await capture();
  assert.equal(refused.complete, false);
  assert.ok(refused.blockers.some(b => b.code === 'reasoning_mapping'));
  await writeFile(join(config, 'selected.config.toml'), 'model_reasoning_effort="ultra"\n');
  await appendFile(join(config, 'config.toml'), `\n[hooks.state."${join(config, 'hooks.json')}:stop:0:0"]\ntrusted_hash="sha256:${'a'.repeat(64)}"\n`);
  const activeTrust = await capture();
  assert.ok(activeTrust.blockers.some(b => b.code === 'unsupported_setting' && b.path === 'configuration/hooks'));
});


test('inactive project hook trust does not authorize active hooks or discard unknown hook state', () => {
  const selected = '/selected/.codex/hooks.json', other = '/other/.codex/hooks.json', trust = { trusted_hash: 'sha256:' + 'a'.repeat(64) };
  const state = (key, value = trust) => ({ state: { [key]: value } });
  assert.equal(sourceCodexInactiveHookState(state(`${other}:stop:0:0`), [selected]), true);
  for (const value of [state(`${selected}:stop:0:0`), state(`${other}:unknown_event:0:0`), state('plugin:id:stop:0:0'),
    state('/selected/../other/.codex/hooks.json:stop:0:0'), state(`${other}:stop:00:0`), state(`${other}:stop:0:0`, { ...trust, enabled: false }),
    state(`${other}:stop:0:0`, { trusted_hash: 'unverified' }), { ...state(`${other}:stop:0:0`), Stop: [] }, {}])
    assert.equal(sourceCodexInactiveHookState(value, [selected]), false, JSON.stringify(value));
});


test('Codex-only configuration projections do not reinterpret Claude settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'source-runtime-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project');
  await mkdir(join(home, '.claude'), { recursive: true }); await mkdir(project);
  const settings = { model: 'claude-sonnet-4-5', model_reasoning_effort: 'ultra', tui: { screen_reader_detection_done: true } };
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify(settings));
  const target = { runtime: 'claude-code', project, selector: { kind: 'project' }, machine_id: 'fixture', version: '2.1.161', model: settings.model, fingerprint: 'fixture', configuration: [], skills: [], mcp_servers: [], state: 'needs_verification', issues: [], capabilities: { launch: true, learning: true, workflows: false, approval: 'native', usage: true } };
  const snapshot = await exportSourceSnapshot({ target, home, authorizedRoots: [home, project], environment: {} });
  assert.equal(snapshot.configuration.thinking, undefined);
  for (const key of ['model_reasoning_effort', 'tui']) assert.ok(snapshot.blockers.some(b => b.code === 'unsupported_setting' && b.path === `configuration/${key}`));
});
