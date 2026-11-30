import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, symlink, rename, open, readlink, utimes, stat, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { exportSourceSnapshot, macOSSystemPolicyPath, sourceSnapshotDigest } from '../dist/native/source-snapshot.js';
import { validateSourceSnapshot } from '../dist/source-sync/snapshots.js';
import { deploymentSource } from '../dist/deployment-source.js';

const trusted = project => `[projects.${JSON.stringify(project)}]\ntrust_level = \"trusted\"\n`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('macOS Codex policy checks use only the fixed /etc system alias', async () => {
  const alias = async path => { assert.equal(path, '/etc'); return 'private/etc'; };
  assert.equal(await macOSSystemPolicyPath('/etc/codex/config.toml', alias), '/private/etc/codex/config.toml');
  await assert.rejects(macOSSystemPolicyPath('/etc/codex/config.toml', async () => 'other/etc'), { code: 'source_unavailable' });
  assert.equal(await macOSSystemPolicyPath('/tmp/project/config.toml', async () => { throw new Error('must not inspect /etc'); }), '/tmp/project/config.toml');
});
const authJwt = payload => [Buffer.from('{}').toString('base64url'), Buffer.from(JSON.stringify(payload)).toString('base64url'), Buffer.from('not-a-secret').toString('base64url')].join('.');
const authFixture = (plan = 'pro', access = {}) => ({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens: {
  id_token: authJwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: plan, chatgpt_account_id: 'fixture-account', chatgpt_user_id: 'fixture-user' } }),
  access_token: authJwt({ exp: Math.floor(Date.now() / 1000) + 3600, ...access }), refresh_token: 'not-a-secret', account_id: 'fixture-account',
} });
async function fixture(t, runtime = 'codex') {
  const root = await mkdtemp(join(tmpdir(), 'source-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project'), home = join(root, 'home');
  await mkdir(project); await mkdir(home);
  const target = { runtime, project, selector: { kind: 'project' }, machine_id: 'fixture-machine', version: runtime === 'codex' ? '0.171.0' : '2.1.322', model: runtime === 'codex' ? 'gpt-5.5' : 'fixture-model',
    fingerprint: 'discovery-label-only', configuration: [], skills: [], mcp_servers: [], state: 'needs_verification', issues: [],
    capabilities: { launch: true, learning: true, workflows: false, approval: 'native', usage: true } };
  const put = async (path, bytes, policy = false, mode = 0o644) => {
    // writeFile's mode passes through the umask; the chmod sets the mode the assertions expect on any machine.
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes, { mode }); await chmod(path, mode);
    if (policy) { target.configuration = target.configuration.filter(x => x.path !== path); target.configuration.push({ path, sha256: sha(bytes) }); }
  };
  // Explicit portable source fixtures: account integrations are disabled at the source, and
  // Claude's selected authored agent has a concrete tool list. Defaults get separate refusal tests.
  if (runtime === 'codex') {
    await put(join(home, '.codex', 'config.toml'), trusted(project), true);
    await put(join(project, '.codex', 'config.toml'), '[features]\napps = false\nplugins = false\nimage_generation = false\n[cloud.skills]\nenabled = false\n', true);
  } else if (runtime === 'pi') {
    target.version = '1.5.2';
    await put(join(home, '.pi', 'agent', 'settings.json'), '{"defaultProvider":"openai","defaultModel":"gpt-5.5","defaultProjectTrust":"always"}', true);
  } else {
    await put(join(home, '.claude', 'settings.json'), '{"agent":"source"}', true);
    await put(join(home, '.claude', 'agents', 'source.md'), '---\nname: source\ntools: [Read, Write, Edit, Bash]\n---\n', true);
  }
  return { root, project, home, target, put,
    snapshot: extra => exportSourceSnapshot({ target, home, authorizedRoots: [project, home], ...extra }) };
}

test('MCP selection: Codex keeps exact allow/deny and independent resource access', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'config.toml'), trusted(f.project) + '\n[mcp_servers.docs]\nurl="https://tools.example.invalid/mcp"\nenabled_tools=["read","delete"]\ndisabled_tools=["delete"]\n', true);
  const value = await f.snapshot();
  assert.equal(value.complete, true, JSON.stringify(value.blockers));
  assert.deepEqual(value.configuration.tools[0].selection, { dialect: 'exact', allow: ['delete', 'read'], deny: ['delete'] });
  assert.deepEqual(value.configuration.tools[0].resources, ['list', 'templates', 'read']);
});

test('MCP selection: an empty Codex allowlist remains empty and a disabled server needs no credential', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'config.toml'), trusted(f.project) + '\n[mcp_servers.resources]\nurl="https://tools.example.invalid/mcp"\nenabled_tools=[]\n[mcp_servers.disabled]\nenabled=false\nurl="https://disabled.example.invalid/mcp"\nbearer_token_env_var="UNAVAILABLE_TOKEN"\n', true);
  f.target.mcp_servers = ['resources', 'disabled'];
  const value = await f.snapshot();
  assert.equal(value.complete, true, JSON.stringify(value.blockers));
  assert.deepEqual(value.configuration.tools.map(tool => tool.name), ['resources']);
  assert.deepEqual(value.configuration.tools[0].selection.allow, []);
  assert.equal(value.configuration.credentials.includes('UNAVAILABLE_TOKEN'), false);
});

test('MCP selection: Claude keeps qualified selectors, deny wins and resource operations stay separate', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { 'docs__v2': { type: 'http', url: 'https://tools.example.invalid/mcp' } } }), true);
  await f.put(join(f.home, '.claude', 'agents', 'source.md'), '---\nname: source\ntools: [Read, mcp__docs__v2__*, ListMcpResourcesTool, ReadMcpResourceTool]\ndisallowedTools: [mcp__docs__v2__delete]\n---\n', true);
  const value = await f.snapshot();
  assert.equal(value.complete, true, JSON.stringify(value.blockers));
  assert.deepEqual(value.configuration.tools[0].selection, { dialect: 'claude', allow: ['mcp__docs__v2__*'], deny: ['mcp__docs__v2__delete'] });
  assert.deepEqual(value.configuration.tools[0].resources, ['list', 'read']);
});

test('MCP selection: Claude local scope overrides project and user as a whole entry', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://project.example.invalid/mcp' } } }), true);
  await f.put(join(f.home, '.claude.json'), JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://user.example.invalid/mcp' } }, projects: { [f.project]: { mcpServers: { docs: { type: 'http', url: 'https://local.example.invalid/mcp' } } } } }), true);
  await f.put(join(f.home, '.claude', 'agents', 'source.md'), '---\nname: source\ntools: [Read, mcp__docs__*]\n---\n', true);
  const value = await f.snapshot();
  assert.equal(value.complete, true, JSON.stringify(value.blockers));
  assert.equal(value.configuration.tools.length, 1);
  assert.equal(value.configuration.tools[0].url, 'https://local.example.invalid/mcp');
});

test('MCP selection: a prototype-shaped server name remains an own configuration entry', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.project, '.mcp.json'), '{"mcpServers":{"__proto__":{"type":"http","url":"https://tools.example.invalid/mcp"}}}', true);
  await f.put(join(f.home, '.claude', 'agents', 'source.md'), '---\nname: source\ntools: [Read, mcp____proto____*]\n---\n', true);
  const value = await f.snapshot();
  assert.equal(value.complete, true, JSON.stringify(value.blockers));
  assert.deepEqual(value.configuration.tools.map(tool => tool.name), ['__proto__']);
  assert.equal(value.configuration.tools[0].url, 'https://tools.example.invalid/mcp');
});
const file = (snapshot, path) => snapshot.entries.find(x => x.path === path);
const content = (snapshot, path) => Buffer.from(snapshot.blobs[file(snapshot, path).sha256], 'base64');
const command = (cwd, ...args) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });

for (const runtime of ['codex', 'claude-code', 'pi']) test(`${runtime}: full authored assets, exact modes, deterministic no-op and references-only digest`, async t => {
  const f = await fixture(t, runtime), dir = runtime === 'codex' ? '.codex' : runtime === 'pi' ? '.pi/agent' : '.claude';
  const instruction = runtime === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md';
  await f.put(join(f.home, dir, instruction), 'Global source policy.', true);
  await f.put(join(f.project, instruction), 'Project source policy.', true);
  const skill = join(f.home, dir, 'skills', 'build');
  await f.put(join(skill, 'SKILL.md'), (runtime === 'pi' ? '---\nname: build\ndescription: Build this project.\n---\n' : runtime === 'codex' ? '---\nname: build-review\ndescription: Build this project.\n---\n' : '') + 'Read refs/guide.txt and run scripts/check.sh.', true);
  await f.put(join(skill, 'refs', 'guide.txt'), 'Authored reference one.');
  await f.put(join(skill, 'scripts', 'check.sh'), '#!/bin/sh\nexit 0\n', false, 0o755);
  await f.put(join(skill, 'image.bin'), Buffer.from([0, 255, 2, 128]));
  await f.put(join(skill, 'same.bin'), Buffer.from([0, 255, 2, 128]));
  f.target.skills.push('build');
  await f.put(join(f.project, 'work.txt'), 'Untracked work.');
  const first = await f.snapshot(); assert.equal(first.complete, true, JSON.stringify(first.blockers));
  validateSourceSnapshot(first);
  assert.equal(first.instructions.text, 'Global source policy.\n\nProject source policy.');
  assert.ok(!first.instructions.text.includes('grader'));
  assert.equal(first.skills[0].name, runtime === 'codex' ? 'build-review' : 'build', 'discovered folder identity may differ from the declared Codex skill name');
  const prefix = first.skills[0].path;
  assert.equal(content(first, `${prefix}/refs/guide.txt`).toString(), 'Authored reference one.');
  assert.equal(file(first, `${prefix}/scripts/check.sh`).mode, 0o755);
  assert.deepEqual(content(first, `${prefix}/image.bin`), Buffer.from([0, 255, 2, 128]));
  assert.equal(file(first, `${prefix}/image.bin`).sha256, file(first, `${prefix}/same.bin`).sha256);
  assert.equal(first.digest, sourceSnapshotDigest(first));
  await utimes(join(skill, 'refs', 'guide.txt'), new Date(0), new Date(0));
  assert.equal((await f.snapshot()).digest, first.digest, 'timestamps do not create a new version');
  await f.put(join(skill, 'refs', 'guide.txt'), 'Authored reference two.');
  const changed = await f.snapshot(); assert.notEqual(changed.digest, first.digest);
  assert.equal((await f.snapshot()).digest, changed.digest, 'a repeated export is a no-op');
  f.target.skills.push('absent-skill');
  const missing = await f.snapshot();
  assert.equal(missing.complete, false);
  assert.ok(missing.blockers.some(item => item.code === 'skill_missing' && item.path === 'skills/absent-skill'));
});

test('Pi setup preserves instruction precedence, model, thinking and tool selection', async t => {
  const f = await fixture(t, 'pi');
  await f.put(join(f.home, '.pi/agent/AGENTS.md'), 'Global instructions.', true);
  await f.put(join(f.project, 'AGENTS.md'), 'Inactive instructions.', true);
  await f.put(join(f.project, 'AGENTS.override.md'), 'Project instructions.', true);
  await f.put(join(f.home, '.pi/agent/APPEND_SYSTEM.md'), 'Inactive append.', true);
  await f.put(join(f.project, '.pi/APPEND_SYSTEM.md'), 'Project append.', true);
  await f.put(join(f.project, '.pi/settings.json'), '{"defaultTools":["read"],"defaultThinkingLevel":"high"}', true);
  const value = await f.snapshot();
  assert.equal(value.complete, true, JSON.stringify(value.blockers));
  assert.equal(value.instructions.text, 'Global instructions.\n\nProject instructions.\n\nProject append.');
  assert.equal(value.configuration.model, 'openai/gpt-5.5');
  assert.equal(value.configuration.thinking, 'high');
  assert.deepEqual(value.configuration.permissions.tools, ['read']);
  assert.equal(value.configuration.native_tools.capabilities.includes('shell'), false);
  assert.equal(value.configuration.native_tools.capabilities.includes('file_read'), true);
});

test('deployment source exports the selected Pi setup with private consent and no native execution grant', async t => {
  const f = await fixture(t, 'pi'), bin = join(f.root, 'bin');
  await f.put(join(bin, 'pi'), '#!/bin/sh\nprintf "1.5.2\\n"\n', false, 0o755);
  await f.put(join(f.home, '.pi/agent/auth.json'), '{"openai":{"type":"api_key","key":"private-provider-value"}}');
  await f.put(join(f.project, 'work.txt'), 'Current work.');
  const captured = await deploymentSource({ project: f.project, runtime: 'pi', environment: { HOME: f.home, PATH: bin }, secretValues: ['private-provider-value'] });
  assert.equal(captured.snapshot.complete, true, JSON.stringify(captured.snapshot.blockers));
  validateSourceSnapshot(captured.snapshot);
  assert.equal(captured.target.capabilities.launch, false);
  assert.equal(captured.target.runtime, 'pi');
  assert.equal(captured.snapshot.source.project, f.project);
  assert.equal(captured.snapshot.scope, 'setup');
  assert.equal(file(captured.snapshot, 'project/work.txt'), undefined);
  await f.put(join(f.project, 'work.txt'), 'Changed application bytes.');
  const repeated = await deploymentSource({ project: f.project, runtime: 'pi', environment: { HOME: f.home, PATH: bin }, secretValues: ['private-provider-value'] });
  assert.equal(repeated.snapshot.digest, captured.snapshot.digest, 'application edits do not change the agent setup');
  assert.equal(JSON.stringify(captured).includes('private-provider-value'), false);
});

test('Pi project settings need saved source trust and shared authored skills retain their assets', async t => {
  const f = await fixture(t, 'pi');
  await f.put(join(f.home, '.pi/agent/settings.json'), '{"defaultProvider":"openai","defaultModel":"gpt-5.5"}', true);
  await f.put(join(f.project, '.pi/settings.json'), '{"defaultTools":["read"]}', true);
  await f.put(join(f.project, '.agents/skills/nested/check/SKILL.md'), '---\nname: check\ndescription: Check the project.\n---\nRead reference.txt.', true);
  await f.put(join(f.project, '.agents/skills/nested/check/reference.txt'), 'Authored requirement.');
  const untrusted = await f.snapshot();
  assert.equal(untrusted.complete, false);
  assert.ok(untrusted.blockers.some(item => item.code === 'pi_project_trust'));
  await f.put(join(f.home, '.pi/agent/trust.json'), JSON.stringify({ [f.project]: true }), true);
  const trusted = await f.snapshot();
  assert.equal(trusted.complete, true, JSON.stringify(trusted.blockers));
  assert.equal(trusted.skills.length, 1);
  assert.equal(content(trusted, `${trusted.skills[0].path}/reference.txt`).toString(), 'Authored requirement.');
});

test('Pi provider and MCP credentials copied into ordinary assets cannot leave the private source boundary', async t => {
  const f = await fixture(t, 'pi'), provider = 'fixture-source-provider-value', mcp = 'fixture-source-mcp-value';
  await f.put(join(f.home, '.pi/agent/auth.json'), JSON.stringify({ openai: { type: 'oauth', access: provider, refresh: 'fixture-refresh-value', expires: 123 } }));
  await f.put(join(f.home, '.pi/agent/mcp-auth.json'), JSON.stringify({ docs: { tokens: { access_token: mcp } } }));
  for (const value of [provider, Buffer.from(provider).toString('base64'), mcp]) {
    await f.put(join(f.project, 'ordinary.txt'), `Copied value: ${value}`);
    await assert.rejects(f.snapshot(), error => error.code === 'source_unavailable' && !error.message.includes(value));
  }
  await rm(join(f.project, 'ordinary.txt'));
  const clean = await f.snapshot();
  assert.equal(clean.complete, true, JSON.stringify(clean.blockers));
  assert.equal(JSON.stringify(clean).includes(provider), false);
  for (const content of ['{', '[]', ' '.repeat(65_537)]) {
    await f.put(join(f.home, '.pi/agent/auth.json'), content);
    await assert.rejects(f.snapshot(), error => error.code === 'source_unavailable');
  }
});

test('Pi inactive skills and discovery filters cannot silently become active managed skills', async t => {
  const f = await fixture(t, 'pi'), root = join(f.home, '.pi/agent/skills');
  await f.put(join(root, 'node_modules/ignored/SKILL.md'), 'Not an active Pi skill.');
  assert.equal((await f.snapshot()).skills.length, 0, 'Pi does not discover dependency directories');
  for (const [definition, filter, code] of [
    ['Missing description.', false, 'pi_skill_definition'],
    ['---\ndescription: Manual only.\ndisable-model-invocation: true\n---\n', false, 'pi_skill_invocation'],
    ['---\ndescription: Active.\n---\n', true, 'pi_skill_filter'],
  ]) {
    await f.put(join(root, 'check/SKILL.md'), definition);
    if (filter) await f.put(join(root, '.fdignore'), 'check/\n');
    const value = await f.snapshot();
    assert.equal(value.complete, false);
    assert.ok(value.blockers.some(blocker => blocker.code === code), JSON.stringify(value.blockers));
  }
});

for (const [path, content, code] of [
  ['extensions/custom.ts', 'export default () => {};', 'pi_extension'],
  ['SYSTEM.md', 'Replace all runtime policy.', 'pi_system_prompt'],
  ['models.json', '{"providers":{"private":{}}}', 'pi_model_configuration'],
  ['settings.json', '{"defaultProvider":"openai","defaultModel":"gpt-5.5","shellCommandPrefix":"guard"}', 'unsupported_setting'],
]) test(`Pi setup refuses unmapped ${path} without dropping required configuration`, async t => {
  const f = await fixture(t, 'pi');
  await f.put(join(f.home, '.pi/agent', path), content, true);
  const value = await f.snapshot();
  assert.equal(value.complete, false);
  assert.ok(value.blockers.some(blocker => blocker.code === code), JSON.stringify(value.blockers));
});

test('Codex override and selected profile preserve explicit source precedence', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'AGENTS.md'), 'Inactive global policy.', true);
  await f.put(join(f.home, '.codex', 'AGENTS.override.md'), 'Active global policy.', true);
  await f.put(join(f.project, 'AGENTS.md'), 'Project policy.', true);
  await f.put(join(f.home, '.codex', 'config.toml'), 'model = "gpt-5.5"\napproval_policy = "on-request"\ndeveloper_instructions = "Inactive user settings."\n' + trusted(f.project), true);
  await f.put(join(f.home, '.codex', 'review.config.toml'), 'model = "gpt-5.6-sol"\ndeveloper_instructions = "Inactive profile settings."\n', true);
  await f.put(join(f.project, '.codex', 'config.toml'), 'model = "gpt-5.5"\ndeveloper_instructions = "Active project settings."\n' + await readFile(join(f.project, '.codex', 'config.toml'), 'utf8'), true);
  await f.put(join(f.home, '.codex', 'other.config.toml'), 'hooks = ["unselected-hook"]\n', true);
  f.target.selector = { kind: 'profile', name: 'review' };
  const s = await f.snapshot(); assert.equal(s.complete, true, JSON.stringify(s.blockers));
  assert.equal(s.configuration.model, 'gpt-5.5');
  assert.equal(s.configuration.permissions.approval_policy, 'on-request');
  assert.equal(s.instructions.text, 'Active global policy.\n\nProject policy.\n\nActive project settings.');
});

test('Claude named agent carries body, permission restrictions and model after project policy', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.project, 'CLAUDE.md'), 'Project policy.', true);
  await f.put(join(f.home, '.claude', 'agents', 'review.md'), '---\nname: review\nmodel: fixture-review\ntools: [Read]\ndisallowedTools: [Bash]\n---\nReview source files.\n', true);
  f.target.selector = { kind: 'agent', name: 'review' };
  const s = await f.snapshot(); assert.equal(s.complete, true, JSON.stringify(s.blockers));
  assert.equal(s.configuration.model, 'fixture-review');
  assert.deepEqual(s.configuration.permissions.disallowedTools, ['Bash']);
  assert.equal(s.instructions.text, 'Project policy.\n\nReview source files.\n');
});

test('Git snapshot includes bounded HEAD history, dirty/untracked files and deletions without ignored files', async t => {
  const f = await fixture(t);
  command(f.project, 'init', '--quiet');
  await f.put(join(f.project, '.gitignore'), 'ignored.txt\n');
  await f.put(join(f.project, 'tracked.txt'), 'Committed original.');
  await f.put(join(f.project, 'deleted.txt'), 'Deleted after commit.');
  command(f.project, 'add', '.');
  command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Initial fixture');
  const head = command(f.project, 'rev-parse', 'HEAD').toString().trim();
  await f.put(join(f.project, 'tracked.txt'), 'Dirty current work.');
  await f.put(join(f.project, 'untracked.txt'), 'New current work.');
  await f.put(join(f.project, 'private-dir', 'file.txt'), 'Directory mode.');
  await chmod(join(f.project, 'private-dir'), 0o700); await chmod(f.project, 0o750);
  await f.put(join(f.project, 'ignored.txt'), 'Ignored content.');
  await rm(join(f.project, 'deleted.txt'));
  const s = await f.snapshot(); assert.equal(s.complete, true, JSON.stringify(s.blockers));
  assert.equal(s.project.git.head, head); assert.equal(s.project.git.dirty, true);
  assert.deepEqual(s.project.git.deleted, ['deleted.txt']); assert.equal(s.project.git.history, 'complete');
  assert.equal(content(s, 'project/tracked.txt').toString(), 'Dirty current work.');
  assert.equal(content(s, 'project/untracked.txt').toString(), 'New current work.');
  assert.equal(file(s, 'project/ignored.txt'), undefined);
  assert.equal(file(s, 'project').mode, 0o750);
  assert.equal(file(s, 'project/private-dir').mode, 0o700);
  const bundle = join(f.root, 'snapshot.bundle'); await writeFile(bundle, Buffer.from(s.blobs[s.project.git.bundle.sha256], 'base64'));
  command(f.project, 'bundle', 'verify', bundle);
  assert.equal((await f.snapshot()).digest, s.digest, 'unchanged Git content has one deterministic snapshot');
});

test('credentials are never copied; references remain resolvable destination requirements', async t => {
  const f = await fixture(t), literal = 'fixture-secret-value';
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify({ access_token: literal }));
  await f.put(join(f.home, '.codex', 'config.toml'), '[mcp_servers.docs]\nurl = "https://docs.example.invalid/mcp"\nbearer_token_env_var = "DOCS_ACCESS_TOKEN"\n' + trusted(f.project), true);
  f.target.mcp_servers = ['docs'];
  const safe = await f.snapshot(); assert.equal(safe.complete, false);
  assert.ok(safe.blockers.some(item => item.code === "native_account_policy"));
  assert.deepEqual(safe.configuration.tools[0].credentials, ['DOCS_ACCESS_TOKEN']);
  assert.ok(!JSON.stringify(safe).includes(literal));
  const other = 'fake-test-key';
  await f.put(join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { private: { url: 'https://private.example.invalid/mcp', headers: { Authorization: other } } } }));
  const blocked = await f.snapshot(); assert.equal(blocked.complete, false);
  assert.ok(blocked.blockers.some(x => x.code === 'secret_content'));
  assert.ok(!Object.values(blocked.blobs).some(value => [literal, other].some(secret => Buffer.from(value, 'base64').includes(Buffer.from(secret)))));
  assert.equal(file(blocked, 'project/.mcp.json'), undefined);
  await f.put(join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { private: { url: 'https://private.example.invalid/mcp', headers: { Authorization: literal } } } }));
  await assert.rejects(f.snapshot(), error => error.code === 'source_unavailable' && !error.message.includes(literal));
});

test('Codex account metadata: ordinary saved sign-in exports only policy classification', async t => {
  const f = await fixture(t), auth = authFixture();
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify(auth));
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.deepEqual(snapshot.configuration.native_account, { source: 'codex-auth-file', mode: 'chatgpt', plan: 'ordinary' });
  assert.deepEqual(snapshot.configuration.credentials, ['model-provider']);
  for (const secret of [auth.tokens.id_token, auth.tokens.access_token, auth.tokens.refresh_token, 'fixture-account', 'fixture-user']) assert.equal(JSON.stringify(snapshot).includes(secret), false);
  assert.equal((await f.snapshot()).digest, snapshot.digest, 'unchanged nonsecret metadata is deterministic');
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify(authFixture('enterprise')));
  const managed = await f.snapshot();
  assert.equal(managed.complete, false); assert.notEqual(managed.digest, snapshot.digest);
  assert.ok(managed.blockers.some(item => item.code === 'native_account_policy'));
});

test('Codex account metadata: saved API-key mode never copies the key or changes destination authentication', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fake-test-key' }));
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.deepEqual(snapshot.configuration.native_account, { source: 'codex-auth-file', mode: 'apikey', plan: null });
  assert.equal(JSON.stringify(snapshot).includes('fake-test-key'), false);
  assert.deepEqual(snapshot.configuration.credentials, ['model-provider']);
});

for (const encoding of ['plain', 'escaped', 'base64']) test(`native credential copy: ${encoding} asset content refuses the entire snapshot`, async t => {
  const f = await fixture(t), secret = 'not-a-secret:"native-local"\\value';
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: secret }));
  const copy = encoding === 'plain' ? secret : encoding === 'escaped' ? JSON.stringify(secret).slice(1, -1) : Buffer.from(secret).toString('base64');
  await f.put(join(f.project, 'asset.txt'), 'Fixture text: ' + copy);
  await assert.rejects(f.snapshot(), error => error.code === 'source_unavailable' && !error.message.includes(secret) && !error.message.includes(copy));
});

test('native credential copy: compressed Git history is checked before its bundle can leave', async t => {
  const f = await fixture(t), secret = 'not-a-secret:native-history-fixture';
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: secret }));
  command(f.project, 'init'); command(f.project, 'config', 'user.email', 'fixture@example.invalid'); command(f.project, 'config', 'user.name', 'Fixture');
  await f.put(join(f.project, 'history.txt'), secret);
  command(f.project, 'add', '.'); command(f.project, 'commit', '-m', 'fixture');
  await f.put(join(f.project, 'history.txt'), 'Current safe content.');
  command(f.project, 'add', '.'); command(f.project, 'commit', '-m', 'updated fixture');
  await assert.rejects(f.snapshot(), error => error.code === 'source_unavailable' && !error.message.includes(secret));
});

test('native credential copy: deleted Unicode historical aliases remain private', async t => {
  const f = await fixture(t), secret = 'not-a-secret:☃';
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: secret }));
  command(f.project, 'init'); command(f.project, 'config', 'user.email', 'fixture@example.invalid'); command(f.project, 'config', 'user.name', 'Fixture');
  await f.put(join(f.project, secret), 'Identical harmless bytes.');
  await f.put(join(f.project, 'normal.txt'), 'Identical harmless bytes.');
  command(f.project, 'add', '.'); command(f.project, 'commit', '-m', 'fixture');
  await rm(join(f.project, secret)); command(f.project, 'add', '.'); command(f.project, 'commit', '-m', 'remove alias');
  await assert.rejects(f.snapshot(), error => error.code === 'source_unavailable' && !error.message.includes(secret));
});

test('Codex account metadata: unknown, malformed and refresh-due saved claims remain blocked', async t => {
  const f = await fixture(t);
  for (const auth of [authFixture('new-plan'), authFixture('pro', { exp: 1 }), authFixture('pro', { exp: Math.floor(Date.now() / 1000) + 299 }),
    { auth_mode: 'chatgpt', tokens: {} }, { auth_mode: 'headers' }, { OPENAI_API_KEY: '' }]) {
    await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify(auth));
    const snapshot = await f.snapshot(); assert.equal(snapshot.complete, false);
    assert.ok(snapshot.blockers.some(item => item.code === 'native_account_policy'));
  }
});

test('Codex account metadata: native selected-workspace claims cannot retain an old ordinary plan', async t => {
  const f = await fixture(t), auth = authFixture('pro', { 'https://api.openai.com/auth': { chatgpt_plan_type: 'enterprise', chatgpt_account_id: 'next-account', chatgpt_user_id: 'fixture-user' } });
  auth.tokens.account_id = 'next-account';
  await f.put(join(f.home, '.codex', 'auth.json'), JSON.stringify(auth));
  const snapshot = await f.snapshot(); assert.equal(snapshot.complete, false);
  assert.deepEqual(snapshot.configuration.native_account, { source: 'codex-auth-file', mode: 'chatgpt', plan: 'managed' });
});

test('Codex account metadata: a changed auth file invalidates the in-progress snapshot', async t => {
  const f = await fixture(t), path = join(f.home, '.codex', 'auth.json');
  await f.put(path, JSON.stringify(authFixture()));
  const fs = (await import('node:fs/promises')).default, { syncBuiltinESMExports } = await import('node:module');
  const original = fs.open; let sawAuth = false, changed = false;
  fs.open = async function (name, ...args) {
    if (String(name).endsWith('/auth.json')) sawAuth = true;
    if (sawAuth && !changed && String(name).endsWith('/config.toml')) { changed = true; await writeFile(path, JSON.stringify(authFixture('enterprise'))); }
    return original.call(this, name, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.snapshot(), error => error.code === 'source_changed'); assert.equal(changed, true); }
  finally { fs.open = original; syncBuiltinESMExports(); }
});

test('historical credential files block the Git bundle even after deletion', async t => {
  const f = await fixture(t); command(f.project, 'init', '--quiet');
  await f.put(join(f.project, 'auth.json'), JSON.stringify({ token: 'fixture-secret-value' }));
  command(f.project, 'add', '.'); command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Historical fixture');
  command(f.project, 'rm', '--quiet', 'auth.json'); command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Remove fixture');
  const s = await f.snapshot(); assert.equal(s.complete, false); assert.equal(s.project.git.bundle, undefined);
  assert.ok(s.blockers.some(x => x.code === 'git_history'));
});

test('Git never invokes a configured fsmonitor and refuses external object alternates', async t => {
  const f = await fixture(t); command(f.project, 'init', '--quiet');
  await f.put(join(f.project, 'work.txt'), 'Safe source.'); command(f.project, 'add', '.');
  command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture');
  const marker = join(f.root, 'hook-ran'), monitor = join(f.home, 'monitor.sh');
  await f.put(monitor, `#!/bin/sh\nprintf ran > '${marker}'\n`, false, 0o755);
  command(f.project, 'config', 'core.fsmonitor', monitor);
  const s = await f.snapshot(); assert.equal(s.complete, true, JSON.stringify(s.blockers));
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  const limited = await f.snapshot({ limits: { gitBytes: 128 } });
  assert.equal(limited.complete, false);
  assert.ok(limited.blockers.some(item => item.code === 'git_limit' && item.path === 'project/.git'), JSON.stringify(limited.blockers));
  assert.equal(limited.blockers.some(item => item.code === 'git_control'), false, 'a large repository is not an unsupported Git policy');
  await f.put(join(f.project, '.git', 'objects', 'info', 'alternates'), `${join(f.root, 'outside-objects')}\n`);
  const blocked = await f.snapshot(); assert.equal(blocked.complete, false); assert.equal(blocked.project.git, null);
  assert.ok(blocked.blockers.some(x => x.code === 'git_control'));
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('new authored skills are discovered independently of metadata-only skill fingerprints', async t => {
  const f = await fixture(t); const before = await f.snapshot();
  await f.put(join(f.home, '.codex', 'skills', 'new-skill', 'SKILL.md'), 'New authored skill.');
  await f.put(join(f.home, '.codex', 'skills', 'new-skill', 'refs', 'source.md'), 'New reference.');
  await f.put(join(f.home, '.codex', 'skills', 'namespace', 'nested', 'SKILL.md'), '---\nname: nested\ndescription: Nested authored guidance.\n---\nRead nested files.');
  const after = await f.snapshot(); assert.equal(after.complete, true, JSON.stringify(after.blockers));
  assert.notEqual(after.digest, before.digest); assert.deepEqual(after.skills.map(skill => skill.name).sort(), ['nested', 'new-skill']);
  assert.equal(content(after, `${after.skills.find(skill => skill.name === 'new-skill').path}/refs/source.md`).toString(), 'New reference.');
});

test('linked and same-name Codex skills retain each canonical directory and its complete assets', async t => {
  const f = await fixture(t), shared = join(f.home, 'shared', 'review');
  await f.put(join(shared, 'SKILL.md'), '---\nname: review\ndescription: Shared review.\n---\nRead assets/data.bin.');
  await f.put(join(shared, 'assets', 'data.bin'), Buffer.from([0, 128, 255]));
  await mkdir(join(f.home, '.agents', 'skills'), { recursive: true });
  await mkdir(join(f.home, '.codex', 'skills'), { recursive: true });
  await symlink(shared, join(f.home, '.agents', 'skills', 'review'));
  await symlink(shared, join(f.home, '.codex', 'skills', 'review'));
  await f.put(join(f.project, '.agents', 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Project review.\n---\nRead scripts/check.sh.');
  await f.put(join(f.project, '.agents', 'skills', 'review', 'scripts', 'check.sh'), '#!/bin/sh\nprintf project', false, 0o755);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.skills.length, 2, 'the two aliases identify one shared skill; the project skill stays distinct');
  assert.deepEqual(snapshot.skills.map(skill => skill.name), ['review', 'review']);
  validateSourceSnapshot(snapshot);
  const { seedEntries } = await import('../dist/source-sync/snapshots.js');
  const placed = seedEntries(snapshot);
  assert.equal(placed.filter(entry => entry.path.endsWith('/SKILL.md')).length, 2);
  assert.ok(placed.some(entry => entry.path === '.agents/skills/review/scripts/check.sh' && entry.mode === 0o755));
  assert.ok(placed.some(entry => entry.path.endsWith('/assets/data.bin') && entry.bytes === 3));
  assert.equal(snapshot.skills.some(skill => skill.source === shared), true);
  const selected = await f.snapshot({ scope: 'setup', excludeSkills: [sha(shared)] });
  assert.equal(selected.complete, true, JSON.stringify(selected.blockers));
  assert.equal(selected.skills.length, 1, 'excluding one canonical source keeps its distinct same-name sibling');
  assert.equal(selected.skills[0].source, join(f.project, '.agents', 'skills', 'review'));
  assert.deepEqual(selected.exclusions, [{ kind: 'skill', name: sha(shared), source: shared }]);
  assert.equal(Object.values(selected.blobs).some(value => Buffer.from(value, 'base64').equals(Buffer.from([0, 128, 255]))), false);
  validateSourceSnapshot(selected);
  const alias = await f.snapshot({ scope: 'setup', excludeSkills: [sha(join(f.home, '.codex', 'skills', 'review'))] });
  assert.equal(alias.complete, false, 'an alias spelling is not the canonical source identity');
  assert.ok(alias.blockers.some(item => item.code === 'excluded_skill_missing'));
  await assert.rejects(f.snapshot({ scope: 'setup', excludeSkills: [''] }), error => error.code === 'source_unavailable');
  await assert.rejects(f.snapshot({ excludeSkills: [sha(shared)] }), error => error.code === 'source_unavailable', 'complete project capture must not retain excluded skills as application files');
});

test('cross-skill references remain readable after seeding only when source and managed targets identify the same captured asset', async t => {
  const f = await fixture(t), caller = join(f.home, '.agents/skills/caller'), library = join(f.home, '.agents/skills/library');
  await f.put(join(caller, 'SKILL.md'), '---\nname: caller\ndescription: Read the shared reference.\n---\nRead [reference](../library/references/check.txt).\n');
  await f.put(join(library, 'SKILL.md'), '---\nname: library\ndescription: Shared references.\n---\nUse references/check.txt.\n');
  await f.put(join(library, 'references/check.txt'), 'CANONICAL-SHARED-REFERENCE\n');
  const snapshot = await f.snapshot({ scope: 'setup' });
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  const { localWorkspace } = await import('../dist/workspace/index.js');
  const { commitSourceSnapshot, seedSourceSnapshot } = await import('../dist/source-sync/snapshots.js');
  const paths = Object.fromEntries(['snapshots', 'destination', 'control'].map(name => [name, join(f.root, name)]));
  for (const path of Object.values(paths)) await mkdir(path);
  const places = Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, localWorkspace(path)]));
  await commitSourceSnapshot(places.snapshots, snapshot);
  await seedSourceSnapshot({ ...places, digest: snapshot.digest, beforeDispatch: true, exclusiveInitialization: true,
    preparation: { applyModes: async (_work, entries) => { for (const entry of entries) await chmod(join(paths.destination, entry.path), entry.mode); } } });
  const copied = join(paths.destination, '.agents/skills/caller/SKILL.md'), definition = await readFile(copied, 'utf8');
  const reference = definition.match(/\[reference\]\(([^)]+)\)/)[1];
  assert.equal(await readFile(join(dirname(copied), reference), 'utf8'), 'CANONICAL-SHARED-REFERENCE\n');
  const excluded = await f.snapshot({ scope: 'setup', excludeSkills: [sha(library)] });
  assert.equal(excluded.complete, false);
  assert.ok(excluded.blockers.some(item => item.code === 'skill_dependency'));
  await f.put(join(f.project, '.agents/skills/library/SKILL.md'), '---\nname: library\ndescription: Different library.\n---\nUse its own reference.\n');
  await f.put(join(f.project, '.agents/skills/library/references/check.txt'), 'DIFFERENT-REFERENCE\n');
  const renamed = await f.snapshot({ scope: 'setup' });
  assert.equal(renamed.complete, false, 'a valid source link cannot silently resolve to the other same-name managed skill');
  assert.ok(renamed.blockers.some(item => item.code === 'skill_dependency'));
});

test('invalid skill front matter is identified separately from a skill name and can be explicitly excluded', async t => {
  const f = await fixture(t), skill = join(f.home, '.agents/skills/review');
  await f.put(join(skill, 'SKILL.md'), '---\nname: review\ndescription: Review: internally.\n---\nReview the selected source.\n');
  const snapshot = await f.snapshot({ scope: 'setup' });
  assert.equal(snapshot.complete, false);
  assert.ok(snapshot.blockers.some(item => item.code === 'skill_definition' && /front matter/.test(item.message)));
  const excluded = await f.snapshot({ scope: 'setup', excludeSkills: [sha(skill)] });
  assert.equal(excluded.complete, true, JSON.stringify(excluded.blockers));
  assert.deepEqual(excluded.exclusions, [{ kind: 'skill', name: sha(skill), source: skill }]);
});

test('nested skill exclusions refuse overlapping retained closures without copying excluded assets', async t => {
  const f = await fixture(t), parent = join(f.home, '.agents/skills/parent'), child = join(parent, 'child');
  await f.put(join(parent, 'SKILL.md'), '---\nname: parent\ndescription: Parent skill.\n---\nUse the parent skill.\n');
  await f.put(join(child, 'SKILL.md'), '---\nname: child\ndescription: Child skill.\n---\nUse the child skill.\n');
  await f.put(join(child, 'asset.txt'), 'EXCLUDED-NESTED-SKILL-ASSET\n');
  for (const source of [parent, child]) {
    const snapshot = await f.snapshot({ scope: 'setup', excludeSkills: [sha(source)] });
    assert.equal(snapshot.complete, false, 'overlapping skills require an explicit complete selection');
    const retained = source === parent ? child : parent;
    assert.ok(snapshot.blockers.some(item => item.code === 'skill_exclusion_overlap' && item.path === retained && item.message.includes(sha(retained))), 'review exposes the exact containing or contained skill ID needed to resolve the selection');
    assert.equal(Object.values(snapshot.blobs).some(value => Buffer.from(value, 'base64').includes(Buffer.from('EXCLUDED-NESTED-SKILL-ASSET'))), false);
  }
  const excluded = await f.snapshot({ scope: 'setup', excludeSkills: [sha(parent), sha(child)] });
  assert.equal(excluded.complete, true, JSON.stringify(excluded.blockers));
  assert.equal(excluded.skills.length, 0);
});

for (const change of ['outside', 'retarget']) test(`skill aliases cannot broaden the grant or change during capture: ${change}`, async t => {
  const f = await fixture(t), selected = join(f.home, 'shared', 'review'), outside = join(f.root, 'outside');
  await f.put(join(selected, 'SKILL.md'), 'Read assets/data.txt.');
  await f.put(join(selected, 'assets', 'data.txt'), 'Approved asset.');
  await f.put(join(outside, 'SKILL.md'), 'Unapproved source.');
  const alias = join(f.home, '.codex', 'skills', 'review'); await mkdir(dirname(alias), { recursive: true });
  await symlink(change === 'outside' ? outside : selected, alias);
  if (change === 'outside') {
    const snapshot = await f.snapshot(); assert.equal(snapshot.complete, false);
    assert.ok(!Object.values(snapshot.blobs).some(bytes => Buffer.from(bytes, 'base64').toString().includes('Unapproved source.')));
    return;
  }
  const path = join(selected, 'assets', 'data.txt'), probe = await open(path), prototype = Object.getPrototypeOf(probe); await probe.close();
  const original = prototype.read; let changed = false;
  t.mock.method(prototype, 'read', async function (...args) {
    const value = await original.apply(this, args);
    if (!changed && await readlink(`/proc/self/fd/${this.fd}`) === path) { changed = true; await rm(alias); await symlink(outside, alias); }
    return value;
  });
  await assert.rejects(f.snapshot(), error => error.code === 'source_changed'); assert.equal(changed, true);
});

test('Python skill bytecode caches are explicit omissions only when the authored source is captured', async t => {
  for (const source of [true, false]) await t.test(source ? 'generated cache' : 'unresolved asset', async t => {
    const f = await fixture(t), skill = join(f.home, '.codex', 'skills', 'script');
    await f.put(join(skill, 'SKILL.md'), 'Run scripts/check.py and read assets/reference.bin.');
    await f.put(join(skill, 'assets', 'reference.bin'), Buffer.from([0, 255, 128]));
    if (source) await f.put(join(skill, 'scripts', 'check.py'), 'print("checked")\n');
    await f.put(join(skill, 'scripts', '__pycache__', 'check.cpython-312.pyc'), 'sk-proj-not-a-real-token');
    const snapshot = await f.snapshot(), cache = `${snapshot.skills[0].path}/scripts/__pycache__/check.cpython-312.pyc`;
    assert.equal(snapshot.complete, source, JSON.stringify(snapshot.blockers));
    if (source) {
      validateSourceSnapshot(snapshot);
      assert.deepEqual(snapshot.omissions, [{ path: cache, reason: 'python-bytecode' }]);
      assert.equal(snapshot.entries.some(entry => entry.path === cache), false);
      assert.equal(content(snapshot, `${snapshot.skills[0].path}/assets/reference.bin`).length, 3);
    } else assert.ok(snapshot.blockers.some(item => item.code === 'secret_content'));
  });
});

test('ordinary Git worktree configuration preserves history without copying host configuration', async t => {
  const f = await fixture(t), common = join(f.home, 'repository'), selected = join(f.home, 'checkout');
  await mkdir(common); command(common, 'init', '--quiet');
  await f.put(join(common, 'work.txt'), 'Committed source.'); command(common, 'add', '.');
  command(common, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture');
  command(common, 'config', 'extensions.worktreeConfig', 'true');
  command(common, 'worktree', 'add', '--quiet', '-b', 'selected', selected);
  command(selected, 'config', '--worktree', 'codex.localEnvironmentConfigPath', '/host-only/config.toml');
  await f.put(join(f.home, '.codex', 'config.toml'), trusted(selected));
  await f.put(join(selected, '.codex', 'config.toml'), '[features]\napps = false\nplugins = false\nimage_generation = false\n[cloud.skills]\nenabled = false\n');
  const snapshot = await f.snapshot({ target: { ...f.target, project: selected, configuration: [] } });
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.project.git.history, 'complete');
  assert.equal(content(snapshot, 'project/work.txt').toString(), 'Committed source.');
  assert.ok(!Object.values(snapshot.blobs).some(bytes => Buffer.from(bytes, 'base64').includes(Buffer.from('/host-only/config.toml'))));
  command(selected, 'config', '--worktree', 'extensions.unknownMode', 'true');
  const refused = await f.snapshot({ target: { ...f.target, project: selected, configuration: [] } });
  assert.ok(refused.blockers.some(item => item.code === 'git_control'));
});

test('unsupported hooks, stdio, imports and unhandled policy never report complete', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.project, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [] }, enabledPlugins: { fixture: true } }), true);
  await f.put(join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'fixture-command' } } }), true);
  await f.put(join(f.project, 'CLAUDE.md'), 'Read @policy.md before work.', true);
  const s = await f.snapshot(); assert.equal(s.complete, false);
  for (const code of ['unsupported_setting', 'stdio_tool', 'instruction_import']) assert.ok(s.blockers.some(x => x.code === code), code);
});

test('links, including chains and a linked authorized root, never export target bytes', async t => {
  const f = await fixture(t), outside = join(f.root, 'outside');
  await mkdir(outside); await writeFile(join(outside, 'private.txt'), 'Outside-grant bytes.');
  await symlink(outside, join(f.project, 'second')); await symlink('second/private.txt', join(f.project, 'first'));
  const s = await f.snapshot(); assert.equal(s.complete, false);
  assert.ok(!Object.values(s.blobs).some(value => Buffer.from(value, 'base64').toString().includes('Outside-grant bytes.')));
  const alias = join(f.root, 'alias'); await symlink(outside, alias);
  const linked = await exportSourceSnapshot({ target: { ...f.target, project: alias }, home: f.home, authorizedRoots: [alias, f.home] });
  assert.equal(linked.complete, false); assert.equal(linked.entries.length, 0);
});

test('per-file and traversal bounds refuse incomplete content without truncating it', async t => {
  const f = await fixture(t); await f.put(join(f.project, 'large.txt'), 'abcdefghijk');
  const s = await f.snapshot({ limits: { fileBytes: 10 } }); assert.equal(s.complete, false); assert.equal(file(s, 'project/large.txt'), undefined);
  await f.put(join(f.project, 'second.txt'), 'Second.');
  const bounded = await f.snapshot({ limits: { files: 1 } }); assert.equal(bounded.complete, false);
  assert.ok(bounded.blockers.some(x => x.code === 'limit'));
});

test('expanded destination copies obey the byte bound even when their content blob is shared', async t => {
  const f = await fixture(t), skill = join(f.project, '.codex', 'skills', 'same', 'SKILL.md');
  await f.put(skill, 'Same.', true); f.target.skills = ['same'];
  const s = await f.snapshot({ limits: { bytes: 7 } });
  assert.equal(s.complete, false, 'project and authored-skill namespaces would materialize ten bytes from one five-byte blob');
  assert.ok(s.blockers.some(x => x.code === 'limit'));
  assert.ok(s.entries.reduce((sum, entry) => sum + entry.bytes, 0) <= 7);
});

test('a changed source file is rejected instead of committing mixed bytes', async t => {
  const f = await fixture(t), path = join(f.project, 'mutable.txt'); await f.put(path, 'Before.');
  const probe = await open(path); const prototype = Object.getPrototypeOf(probe); await probe.close();
  const original = prototype.read; let changed = false;
  t.mock.method(prototype, 'read', async function (...args) {
    const got = await original.apply(this, args);
    if (!changed && await readlink(`/proc/self/fd/${this.fd}`) === path) { changed = true; await writeFile(path, 'After changed bytes.'); }
    return got;
  });
  await assert.rejects(f.snapshot(), error => error.code === 'source_changed'); assert.equal(changed, true);
});

test('a model cache refresh permits only stable bytes or a verified catalog freshness extension', async t => {
  for (const change of ['timestamp', 'fetched-at', 'fetched-at-reordered', 'backwards', 'invalid-date', 'invalidated', 'missing-timestamp', 'models', 'version', 'account', 'etag', 'extra', 'content', 'mode', 'identity', 'size', 'unsupported-version', 'before-capture', 'future']) await t.test(change, async t => {
    const f = await fixture(t), cache = join(f.home, '.codex', 'models_cache.json');
    f.target.version = change === 'unsupported-version' ? '0.171.0' : '0.172.0';
    t.mock.method(Date, 'now', () => Date.parse('2026-01-01T00:00:00.123Z'));
    const initial = { fetched_at: '2026-01-01T00:00:00.123456789Z', client_version: f.target.version, identity: 'fixture-scope', etag: 'catalog-one', models: [{ slug: 'fixture-model', shell_type: 'unified_exec' }] };
    if (change === 'before-capture') initial.fetched_at = '2026-01-01T00:00:00.121456789Z';
    const bytes = JSON.stringify(initial);
    const skill = join(f.home, '.codex', 'skills', 'refresh', 'SKILL.md');
    await f.put(cache, bytes); await f.put(skill, 'Read the project files.', true);
    const before = await f.snapshot();
    const probe = await open(skill), prototype = Object.getPrototypeOf(probe); await probe.close();
    const original = prototype.read; let changed = false;
    t.mock.method(prototype, 'read', async function (...args) {
      const result = await original.apply(this, args);
      if (!changed && await readlink(`/proc/self/fd/${this.fd}`) === skill) {
        changed = true;
        const next = { ...initial, fetched_at: '2026-01-01T00:00:00.123456790Z' };
        if (change === 'backwards') next.fetched_at = '2026-01-01T00:00:00.123456788Z';
        if (change === 'invalid-date') next.fetched_at = '2026-02-31T00:00:00.123456790Z';
        if (change === 'invalidated') next.fetched_at = '-262143-01-01T00:00:00Z';
        if (change === 'missing-timestamp') delete next.fetched_at;
        if (change === 'models') next.models = [{ ...initial.models[0], shell_type: 'shell_broken' }];
        if (change === 'before-capture') next.fetched_at = '2026-01-01T00:00:00.122456790Z';
        if (change === 'future') next.fetched_at = '2026-01-01T00:00:00.124456790Z';
        if (change === 'version') next.client_version = '0.173.0';
        if (change === 'account') next.identity = 'fixture-other';
        if (change === 'etag') next.etag = 'catalog-two';
        if (change === 'extra') next.unrecognized = true;
        if (change === 'content') { await writeFile(cache, bytes.replace('unified_exec', 'shell_broken')); }
        else if (change === 'timestamp') { await writeFile(cache, bytes); await utimes(cache, new Date(0), new Date(0)); }
        else if (change === 'mode') await chmod(cache, 0o600);
        else if (change === 'identity') { await rename(cache, cache + '.old'); await writeFile(cache, bytes); }
        else await writeFile(cache, JSON.stringify(change === 'fetched-at-reordered' ? Object.fromEntries(Object.entries(next).reverse()) : next) + (change === 'size' ? ' ' : ''));
      }
      return result;
    });
    if (['timestamp', 'fetched-at'].includes(change)) assert.equal((await f.snapshot()).digest, before.digest);
    else await assert.rejects(f.snapshot(), error => error.code === 'source_changed');
    assert.equal(changed, true);
  });
});

test('the selected Codex metadata directory permits only an unchanged-inventory timestamp refresh', async t => {
  for (const change of ['timestamp', 'inventory', 'mode', 'identity', 'child', 'account', 'policy', 'other-directory']) await t.test(change, async t => {
    const f = await fixture(t), home = join(f.home, '.codex'), skill = join(home, 'skills', 'refresh', 'SKILL.md');
    const instruction = join(home, 'AGENTS.md'), account = join(home, 'auth.json'), policy = join(home, 'cloud-config-bundle-cache.json');
    await f.put(skill, 'Read the project files.', true); await f.put(instruction, 'Before.', true);
    if (change === 'account') await f.put(account, JSON.stringify(authFixture()));
    if (change === 'policy') await f.put(policy, '{}');
    const before = await f.snapshot();
    const probe = await open(skill), prototype = Object.getPrototypeOf(probe); await probe.close();
    const original = prototype.read; let changed = false;
    t.mock.method(prototype, 'read', async function (...args) {
      const result = await original.apply(this, args);
      if (!changed && await readlink(`/proc/self/fd/${this.fd}`) === skill) {
        changed = true;
        if (change === 'inventory') await writeFile(join(home, 'managed-config-new.json'), '{}');
        if (change === 'mode') await chmod(home, 0o700);
        if (change === 'identity') { await rename(home, home + '.old'); await cp(home + '.old', home, { recursive: true }); }
        if (change === 'child') await writeFile(instruction, 'After!!');
        if (change === 'account') await utimes(account, new Date(0), new Date(0));
        if (change === 'policy') await utimes(policy, new Date(0), new Date(0));
        if (change === 'other-directory') await utimes(f.project, new Date(0), new Date(0));
        await utimes(home, new Date(0), new Date(0));
      }
      return result;
    });
    if (change === 'timestamp') assert.equal((await f.snapshot()).digest, before.digest);
    else await assert.rejects(f.snapshot(), error => error.code === 'source_changed');
    assert.equal(changed, true);
  });
});

test('a parent swapped for an outside symlink during read cannot redirect the opened file', async t => {
  const f = await fixture(t), parent = join(f.project, 'folder'), path = join(parent, 'data.txt'), outside = join(f.root, 'outside');
  await f.put(path, 'Inside.'); await mkdir(outside); await writeFile(join(outside, 'data.txt'), 'Outside.');
  const probe = await open(path); const prototype = Object.getPrototypeOf(probe); await probe.close();
  const original = prototype.read; let swapped = false, outsideRead = false;
  t.mock.method(prototype, 'read', async function (...args) {
    const opened = await readlink(`/proc/self/fd/${this.fd}`); if (opened.startsWith(outside)) outsideRead = true;
    if (!swapped && opened === path) { swapped = true; await rename(parent, join(f.project, 'old-folder')); await symlink(outside, parent); }
    return original.apply(this, args);
  });
  await assert.rejects(f.snapshot(), error => error.code === 'source_changed'); assert.equal(swapped, true); assert.equal(outsideRead, false);
});


test('unsupported source platforms fail explicitly instead of using a path-based fallback', async t => {
  const f = await fixture(t), descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try { await assert.rejects(f.snapshot(), error => error.code === 'unsupported_platform'); }
  finally { Object.defineProperty(process, 'platform', descriptor); }
});

test('cancelled source export does not continue reading or run Git', async t => {
  const f = await fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.snapshot({ signal: controller.signal }), /abort/i);
});

for (const runtime of ['codex', 'claude-code']) test(`${runtime}: unsupported MCP capability restrictions block a complete snapshot`, async t => {
  const f = await fixture(t, runtime);
  const path = runtime === 'codex' ? join(f.home, '.codex', 'config.toml') : join(f.project, '.mcp.json');
  const settings = runtime === 'codex'
    ? '[mcp_servers.docs]\nurl="https://tools.example.invalid/mcp"\n[mcp_servers.docs.tools.delete]\napproval_mode="prompt"\n'
    : JSON.stringify({ mcpServers: { docs: { url: 'https://tools.example.invalid/mcp', enabled_tools: ['read'], disabled_tools: ['delete'] } } });
  await f.put(path, settings, true);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, false, 'source restrictions must not become a full-capability destination server');
  assert.ok(snapshot.blockers.some(blocker => blocker.code === 'tool_configuration'));
});

test('raw instruction content retains its original UTF-8 BOM alongside the captured file bytes', async t => {
  const f = await fixture(t), content = '\ufeffOriginal source instructions.\n';
  await f.put(join(f.project, 'AGENTS.md'), content, true);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.instructions.text, content);
  assert.equal(Buffer.from(snapshot.blobs[snapshot.entries.find(entry => entry.role === 'instruction').sha256], 'base64').toString(), content);
});

test('Codex separate hook policy cannot disappear from a complete setup', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'review-command' }] }] } }));
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, false);
  assert.ok(snapshot.blockers.some(blocker => blocker.code === 'hooks'));
});

test('Claude project scope replaces the whole lower-precedence user MCP entry', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.home, '.claude.json'), JSON.stringify({ mcpServers: { docs: { url: 'https://user.example.invalid/mcp' } } }), true);
  await f.put(join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { url: 'https://project.example.invalid/mcp' } } }), true);
  await f.put(join(f.home, '.claude', 'agents', 'source.md'), '---\nname: source\ntools: [Read, mcp__docs__*]\n---\n', true);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.configuration.tools[0].url, 'https://project.example.invalid/mcp');
});

test('Git never opens source config includes added after validation outside the grant', async t => {
  const f = await fixture(t);
  command(f.project, 'init', '--quiet'); await f.put(join(f.project, 'work.txt'), 'Fixture content.'); command(f.project, 'add', '.');
  command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture');
  const outside = join(f.root, 'outside-configuration'); execFileSync('mkfifo', [outside]);
  const cp = (await import('node:child_process')).default, nativeFs = await import('node:fs'), { syncBuiltinESMExports } = await import('node:module');
  const original = cp.spawn; let changed = false, outsideRead = false;
  let observe = Promise.resolve();
  cp.spawn = function (binary, args, options) {
    if (binary === 'git' && !changed) {
      changed = true;
      nativeFs.appendFileSync(join(f.project, '.git', 'config'), `\n[include]\n path = ${outside}\n`);
      observe = (async () => {
        for (const until = Date.now() + 1000; Date.now() < until;) {
          try {
            // A nonblocking FIFO writer only opens when another process has opened its read end.
            // This observes the actual Git read; no test-only exporter branch or path assertion.
            const fd = nativeFs.openSync(outside, nativeFs.constants.O_WRONLY | nativeFs.constants.O_NONBLOCK);
            outsideRead = true; nativeFs.writeSync(fd, '[fixture]\n value = synthetic\n'); nativeFs.closeSync(fd); return;
          } catch (error) { if (error.code !== 'ENXIO') throw error; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      })();
    }
    return original.call(this, binary, args, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.snapshot(), error => error.code === 'source_changed'); await observe;
    assert.equal(changed, true); assert.equal(outsideRead, false, 'postflight rejection alone cannot undo an unauthorized configuration read');
  } finally { cp.spawn = original; syncBuiltinESMExports(); }
});

test('a held credential in an empty directory name never reaches entries or diagnostics', async t => {
  const f = await fixture(t), held = ['fixture', 'private', 'value'].join('-');
  await mkdir(join(f.project, held));
  const snapshot = await f.snapshot({ secretValues: [held] });
  assert.equal(snapshot.complete, false);
  assert.equal(JSON.stringify(snapshot).includes(held), false);
});

for (const runtime of ['codex', 'claude-code']) for (const scope of [undefined, 'setup']) test(`${runtime} ${scope ?? 'legacy'}: exact owned capture hooks have an explicit, independently reproducible destination transform`, async t => {
  const f = await fixture(t, runtime), { installCliLearning } = await import('../dist/cli-learning/install.js');
  await installCliLearning({ project: f.project, runtime, dataDir: join(f.home, 'source-data') });
  const hooksPath = runtime === 'codex' ? '.codex/hooks.json' : '.claude/settings.local.json';
  const original = await readFile(join(f.project, hooksPath));
  const snapshot = await f.snapshot({ scope });
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.transforms.length, 1);
  const transform = snapshot.transforms[0];
  assert.equal(transform.kind, 'agentrun-capture-hooks');
  if (scope === 'setup') { assert.match(transform.path, /^instructions\/capture-hooks\/[a-f0-9]{12}\//); assert.equal(snapshot.entries.some(entry => entry.role === 'project'), false); }
  else assert.equal(transform.path, `project/${hooksPath}`);
  assert.equal(transform.original_sha256, sha(original));
  assert.equal(snapshot.entries.find(entry => entry.path === transform.path).sha256, sha(original));
  assert.equal(Buffer.from(snapshot.blobs[transform.destination_sha256], 'base64').toString(), '{}\n');
  assert.equal(transform.receipt.path, scope === 'setup' ? `instructions/capture-receipts/${runtime}.json` : `project/.agentrun/cli-learning/${runtime}.json`);
  const { validateSourceSnapshot } = await import('../dist/source-sync/snapshots.js'); validateSourceSnapshot(snapshot);
  assert.equal((await readFile(join(f.project, hooksPath))).toString(), original.toString(), 'no source hooks were changed');
  const user = JSON.parse(original); user.hooks.PreToolUse = [{ hooks: [{ type: 'command', command: 'user-policy', timeout: 3 }] }];
  await writeFile(join(f.project, hooksPath), JSON.stringify(user));
  const mixed = await f.snapshot({ scope });
  assert.equal(mixed.complete, false, 'user policy still needs its own managed equivalent');
  const destination = JSON.parse(Buffer.from(mixed.blobs[mixed.transforms[0].destination_sha256], 'base64'));
  assert.equal(destination.hooks.PreToolUse[0].hooks[0].command, 'user-policy');
});

test('a changed capture command cannot be exempted merely by updating its ownership receipt', async t => {
  const f = await fixture(t), { installCliLearning } = await import('../dist/cli-learning/install.js');
  await installCliLearning({ project: f.project, runtime: 'codex', dataDir: join(f.home, 'source-data'), command: ['/fixture/custom-program'] });
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, false); assert.equal(snapshot.transforms.length, 0);
  assert.ok(snapshot.blockers.some(blocker => blocker.code === 'hooks'));
});

test('linked Codex checkout records shared owned hooks without fabricating a local project file', async t => {
  const f = await fixture(t), { installCliLearning } = await import('../dist/cli-learning/install.js');
  command(f.project, 'init', '--quiet'); await f.put(join(f.project, 'README.md'), 'Fixture project.'); command(f.project, 'add', '.');
  command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture');
  const linked = join(f.home, 'linked'); command(f.project, 'worktree', 'add', '--quiet', '-b', 'fixture-linked', linked);
  await installCliLearning({ project: linked, runtime: 'codex', dataDir: join(f.home, 'source-data') });
  f.target.project = linked; f.target.configuration = f.target.configuration.map(file => ({ ...file, path: file.path.startsWith(f.project + '/') ? linked + file.path.slice(f.project.length) : file.path }));
  await f.put(join(f.home, '.codex', 'config.toml'), trusted(linked), true);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.transforms.length, 1);
  assert.match(snapshot.transforms[0].path, /^instructions\/capture-hooks\/[a-f0-9]+\/hooks.json$/);
  assert.equal(snapshot.entries.some(entry => entry.path === 'project/.codex/hooks.json'), false);
});

test('Codex exports only the selected project trust decision, not unrelated project policies', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'config.toml'), `model = "gpt-5.5"\napproval_policy = "never"\nsandbox_mode = "workspace-write"\n[projects.${JSON.stringify(f.project)}]\ntrust_level = "trusted"\n[projects."/unrelated-project"]\ntrust_level = "untrusted"\n`, true);
  const s = await f.snapshot();
  assert.equal(s.complete, true, JSON.stringify(s.blockers));
  assert.equal(s.configuration.permissions.project_trust, 'trusted');
  assert.equal(Object.hasOwn(s.configuration.permissions, 'projects'), false);
  assert.equal(s.configuration.permissions.approval_policy, 'never');
  await f.put(join(f.home, '.codex', 'config.toml'), `[projects.${JSON.stringify(f.project)}]\ntrust_level = "untrusted"\n`, true);
  assert.equal((await f.snapshot()).configuration.permissions.project_trust, 'untrusted');
});

test('Claude project bypass mode cannot replace effective user permission policy', async t => {
  const f = await fixture(t, 'claude-code'); f.target.version = '2.1.322';
  await f.put(join(f.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'default' } }), true);
  await f.put(join(f.project, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }), true);
  const s = await f.snapshot();
  assert.equal(s.complete, false);
  assert.ok(s.blockers.some(x => x.code === 'permission_scope'));
  assert.equal(s.configuration.permissions.defaultMode, 'default');
});

test('Claude permission lists preserve all source layers instead of overwriting earlier restrictions', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(rm *)'], allow: ['Read'] } }), true);
  await f.put(join(f.project, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['WebFetch'], allow: ['Grep'] } }), true);
  const s = await f.snapshot();
  assert.deepEqual(s.configuration.permissions.deny, ['Bash(rm *)', 'WebFetch']);
  assert.deepEqual(s.configuration.permissions.allow, ['Read', 'Grep']);
});

test('a held credential in a packed Git branch name is withheld from snapshot metadata', async t => {
  const f = await fixture(t), secret = 'fixture-private-branch-value';
  command(f.project, 'init', '--quiet'); await f.put(join(f.project, 'safe.txt'), 'Safe history.');
  command(f.project, 'add', 'safe.txt');
  command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Initial fixture');
  command(f.project, 'branch', '-m', secret); command(f.project, 'pack-refs', '--all', '--prune');
  const snapshot = await f.snapshot({ secretValues: [secret] });
  assert.equal(snapshot.complete, false);
  assert.equal(JSON.stringify(snapshot).includes(secret), false);
});

for (const version of ['0.171.0', '0.172.0']) test(`Codex ${version} implicit cached search and explicit tool disables are represented, not reduced to MCP`, async t => {
  const f = await fixture(t); f.target.version = version;
  const snapshot = await f.snapshot();
  assert.equal(snapshot.configuration.native_tools.complete, true, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.configuration.permissions.web_search, 'cached');
  assert.ok(snapshot.configuration.native_tools.capabilities.includes('web_search'));
  assert.ok(snapshot.configuration.native_tools.capabilities.includes('shell'));
  assert.ok(snapshot.configuration.native_tools.disabled.includes('apps'));
  await f.put(join(f.project, '.codex', 'config.toml'), 'web_search = "disabled"\n[features]\napps = false\nplugins = false\nimage_generation = false\nshell_tool = false\nview_image = false\nmulti_agent = false\n[cloud.skills]\nenabled = false\n', true);
  const disabled = await f.snapshot();
  assert.equal(disabled.configuration.native_tools.complete, true);
  for (const capability of ['shell', 'web_search', 'image_read', 'subagents']) {
    assert.ok(disabled.configuration.native_tools.disabled.includes(capability));
    assert.ok(!disabled.configuration.native_tools.capabilities.includes(capability));
  }
});

for (const version of ['0.171.0', '0.172.0']) test(`Codex ${version} account integrations remain blocked and unverified versions never claim complete closure`, async t => {
  const f = await fixture(t); f.target.version = version;
  await f.put(join(f.project, '.codex', 'config.toml'), '', true);
  const unknown = await f.snapshot();
  assert.equal(unknown.complete, false); assert.equal(unknown.configuration.native_tools.complete, false);
  assert.ok(unknown.blockers.some(x => x.code === 'native_apps'));
  assert.ok(unknown.blockers.some(x => x.code === 'native_plugins'));
  assert.ok(unknown.blockers.some(x => x.code === 'native_image_generation'));
  assert.ok(unknown.blockers.some(x => x.code === 'native_cloud_skills'));
  assert.equal(unknown.blockers.some(x => x.code === 'native_version'), false);
  f.target.version = '0.0.0-unverified';
  assert.ok((await f.snapshot()).blockers.some(x => x.code === 'native_version'));
});

for (const version of ['0.171.0', '0.172.0']) for (const shell of ['shell_command', 'unified_exec', 'disabled', 'unverified'])
test(`Codex ${version} model cache accepts only verified shell semantics: ${shell}`, async t => {
  const f = await fixture(t); f.target.version = version; f.target.model = 'gpt-6-astra';
  await f.put(join(f.home, '.codex', 'models_cache.json'), JSON.stringify({ client_version: version, identity: 'fixture-account-scope', models: [{ slug: 'gpt-6-astra', shell_type: shell, apply_patch_tool_type: 'freeform', multi_agent_version: 'v2', use_responses_lite: true, tool_mode: 'code_mode_only', experimental_supported_tools: ['send_user_message_async', 'clock'] }] }));
  const snapshot = await f.snapshot();
  const supported = ['shell_command', 'unified_exec'].includes(shell);
  assert.equal(snapshot.complete, supported, JSON.stringify(snapshot.blockers));
  assert.equal(snapshot.blockers.some(x => x.code === 'native_model_catalog'), !supported);
  assert.equal(snapshot.configuration.native_tools.capabilities.includes('shell'), true);
  assert.ok(!JSON.stringify(snapshot).includes('fixture-account-scope'), 'cache identity is inspected locally, not exported');
});

test('Claude explicit agent tool closure preserves its allowlist and rejects unresolved default tools', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.home, '.claude', 'agents', 'source.md'), '---\nname: source\ntools: [Read, Write, Bash]\ndisallowedTools: [Bash]\n---\n', true);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.deepEqual(snapshot.configuration.native_tools.capabilities, ['file_read', 'file_write', 'image_read', 'session_end']);
  assert.ok(snapshot.configuration.native_tools.disabled.includes('shell'));
  await f.put(join(f.home, '.claude', 'settings.json'), '{}', true);
  const defaults = await f.snapshot();
  assert.equal(defaults.complete, false); assert.ok(defaults.blockers.some(x => x.code === 'native_tool_list'));
});

test('Codex asynchronous user messaging remains required when question prompts are disabled', async t => {
  const f = await fixture(t); f.target.model = 'gpt-6.2-sol';
  await f.put(join(f.home, '.codex', 'config.toml'), '[tools.experimental_request_user_input]\nenabled = false\n' + trusted(f.project), true);
  const snapshot = await f.snapshot();
  assert.ok(snapshot.configuration.native_tools.capabilities.includes('user_input'));
});

test('a cached model cannot add an async messaging tool outside its verified builtin set', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'models_cache.json'), JSON.stringify({ client_version: '0.171.0', identity: 'fixture-scope', models: [{ slug: 'gpt-5.5', shell_type: 'shell_command', apply_patch_tool_type: 'freeform', multi_agent_version: null, use_responses_lite: false, experimental_supported_tools: ['send_message_to_user_async'] }] }));
  assert.ok((await f.snapshot()).blockers.some(x => x.code === 'native_model_catalog'));
});

test('Claude explicit builtin allowlist cannot silently grant every configured MCP tool', async t => {
  const f = await fixture(t, 'claude-code');
  await f.put(join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { external: { type: 'http', url: 'https://tools.example.invalid/mcp' } } }), true);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  assert.deepEqual(snapshot.configuration.tools, [], 'configured but unselected MCP servers grant no capabilities or destination accounts');
});

test('source environment model overrides are captured without exporting provider secrets', async t => {
  const f = await fixture(t, 'claude-code');
  const snapshot = await f.snapshot({ environment: { ANTHROPIC_MODEL: 'fixture-exact-env-model', ANTHROPIC_API_KEY: 'fake-test-key' }, secretValues: ['fake-test-key'] });
  assert.equal(snapshot.configuration.model, 'fixture-exact-env-model');
  assert.equal(JSON.stringify(snapshot).includes('fake-test-key'), false);
});

test('an inherited source Git executable is never run from the exported project', async t => {
  const f = await fixture(t);
  command(f.project, 'init', '--quiet'); await f.put(join(f.project, 'safe.txt'), 'Safe project.'); command(f.project, 'add', '.');
  command(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture');
  const executable = join(f.project, 'bin', 'git'), marker = join(f.root, 'executed');
  await f.put(executable, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, false, 0o755);
  const old = process.env.PATH; process.env.PATH = `${join(f.project, 'bin')}:${old}`;
  try { await f.snapshot(); } finally { process.env.PATH = old; }
  await assert.rejects(readFile(marker), error => error.code === 'ENOENT');
});

test('Codex model-selected subagents need the actual agents disable, not the legacy feature alone', async t => {
  const f = await fixture(t); f.target.model = 'gpt-6-sol';
  const config = join(f.home, '.codex', 'config.toml');
  const original = '[features]\nmulti_agent = false\n' + trusted(f.project);
  await f.put(config, original, true);
  for (const name of ['first', 'second']) {
    const skill = join(f.home, '.codex', 'skills', name);
    await f.put(join(skill, 'SKILL.md'), `Read assets/reference.txt for ${name}.`, true);
    await f.put(join(skill, 'assets', 'reference.txt'), `Full authored ${name} reference.`, false, 0o640);
  }
  const before = await f.snapshot({ scope: 'setup' });
  assert.equal(before.complete, true, JSON.stringify(before.blockers));
  assert.ok(before.configuration.native_tools.capabilities.includes('subagents'));
  const selected = await f.snapshot({ scope: 'setup', excludeNative: ['subagents'] });
  assert.equal(selected.complete, true, JSON.stringify(selected.blockers));
  validateSourceSnapshot(selected);
  assert.deepEqual(selected.configuration.native_tools.capabilities, before.configuration.native_tools.capabilities.filter(name => name !== 'subagents'));
  assert.ok(selected.configuration.native_tools.disabled.includes('subagents'));
  assert.deepEqual(selected.exclusions, [{ kind: 'native', name: 'subagents' }]);
  assert.deepEqual(selected.configuration.permissions, before.configuration.permissions);
  assert.deepEqual(selected.skills.map(skill => skill.name).sort(), ['first', 'second']);
  assert.deepEqual(selected.skills, before.skills);
  assert.deepEqual(selected.entries, before.entries);
  assert.deepEqual(selected.blobs, before.blobs);
  assert.equal(await readFile(config, 'utf8'), original);
  assert.equal((await f.snapshot({ scope: 'setup' })).digest, before.digest, 'an exclusion never changes the next unselected capture');
  await f.put(config, '[agents]\nenabled = false\n' + trusted(f.project), true);
  assert.ok((await f.snapshot()).configuration.native_tools.disabled.includes('subagents'));
});

test('Codex project settings cannot establish their own trust or override inactive layers', async t => {
  const f = await fixture(t);
  await f.put(join(f.project, '.codex', 'config.toml'), `model = "gpt-5.5"\n[features]\napps = false\nplugins = false\nimage_generation = false\n[cloud.skills]\nenabled = false\n[projects.${JSON.stringify(f.project)}]\ntrust_level = "trusted"\n`, true);
  for (const trust of [null, 'untrusted']) {
    await f.put(join(f.home, '.codex', 'config.toml'), trust === null ? '' : `[projects.${JSON.stringify(f.project)}]\ntrust_level = "${trust}"\n`, true);
    const snapshot = await f.snapshot();
    assert.equal(snapshot.complete, false, 'inactive project settings cannot yield a complete source');
    assert.ok(snapshot.blockers.some(item => item.code === 'project_configuration_trust'));
    assert.notEqual(snapshot.configuration.permissions.project_trust, 'trusted', 'project config cannot trust itself');
  }
});

for (const name of ['cloud-config-bundle-cache.json', 'auth.json']) test(`Codex ${name} cannot hide unverified account policy`, async t => {
  const f = await fixture(t), held = 'fixture-private-policy-value';
  await f.put(join(f.home, '.codex', name), JSON.stringify({ value: held }));
  const snapshot = await f.snapshot({ secretValues: [held] });
  assert.equal(snapshot.complete, false);
  assert.ok(snapshot.blockers.some(item => item.code === 'native_account_policy'));
  assert.equal(JSON.stringify(snapshot).includes(held), false, 'account material is never read into exported blobs');
});

test('Codex system requirements outside source roots are detected without exporting their contents', async t => {
  const f = await fixture(t), directory = join(f.root, 'system-policy'); await mkdir(directory);
  await f.put(join(directory, 'requirements.toml'), 'allowed_approval_policies = ["on-request"]');
  const fs = (await import('node:fs/promises')).default, { syncBuiltinESMExports } = await import('node:module');
  const original = fs.open; let probed = false;
  fs.open = async function (path, ...args) {
    const match = String(path).match(/^\/proc\/self\/fd\/(\d+)\/codex$/);
    if (match && await readlink(`/proc/self/fd/${match[1]}`) === '/etc') { probed = true; return original.call(this, directory, ...args); }
    return original.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const snapshot = await f.snapshot();
    assert.equal(snapshot.complete, false);
    assert.ok(snapshot.blockers.some(item => item.code === 'native_managed_policy'));
    assert.equal(probed, true);
    assert.equal(JSON.stringify(snapshot).includes('allowed_approval_policies'), false);
  } finally { fs.open = original; syncBuiltinESMExports(); }
});

for (const location of ['project', 'home', 'nested-project', 'explicit-config']) test(`consent-bound ${location} identity is checked before any replacement bytes are read`, async t => {
  const f = await fixture(t);
  let project = f.project, home = f.home, codexHome;
  if (location === 'nested-project') {
    project = join(home, 'nested-project'); await mkdir(project);
  }
  if (location === 'explicit-config') {
    codexHome = join(home, 'source-profile'); await mkdir(codexHome);
  }
  const roots = [project, home, ...(codexHome ? [codexHome] : [])];
  const expectedRoots = await Promise.all(roots.map(async path => {
    const info = await stat(path, { bigint: true }); return { path, device: info.dev.toString(), inode: info.ino.toString() };
  }));
  const replaced = location === 'home' ? home : location === 'explicit-config' ? codexHome : project;
  await rename(replaced, replaced + '-approved'); await mkdir(replaced);
  const marker = join(replaced, location === 'explicit-config' ? 'config.toml' : 'replacement.txt');
  await writeFile(marker, 'Unapproved replacement bytes.');
  const probe = await open(marker), prototype = Object.getPrototypeOf(probe); await probe.close();
  const original = prototype.read; let replacementRead = false;
  t.mock.method(prototype, 'read', async function (...args) {
    if (await readlink(`/proc/self/fd/${this.fd}`) === marker) replacementRead = true;
    return original.apply(this, args);
  });
  await assert.rejects(exportSourceSnapshot({ target: { ...f.target, project }, home, codexHome,
    authorizedRoots: roots, expectedRoots }), error => error.code === 'source_changed');
  assert.equal(replacementRead, false, 'an outer post-export scope check cannot undo an unauthorized read');
});

test('matching consent-bound roots retain normal exact snapshot behavior', async t => {
  const f = await fixture(t); await f.put(join(f.project, 'work.txt'), 'Approved content.');
  const expectedRoots = await Promise.all([f.project, f.home].map(async path => {
    const info = await stat(path, { bigint: true }); return { path, device: info.dev.toString(), inode: info.ino.toString() };
  }));
  const ordinary = await f.snapshot(), bound = await f.snapshot({ expectedRoots });
  assert.equal(bound.complete, true); assert.equal(bound.digest, ordinary.digest);
  assert.ok(!JSON.stringify(bound).includes('expectedRoots'));
});

test('consent identity is rechecked on descriptor traversal after initial validation', async t => {
  const f = await fixture(t); await f.put(join(f.project, 'original.txt'), 'Approved content.');
  const expectedRoots = await Promise.all([f.project, f.home].map(async path => {
    const info = await stat(path, { bigint: true }); return { path, device: info.dev.toString(), inode: info.ino.toString() };
  }));
  const probe = await open(f.home), prototype = Object.getPrototypeOf(probe); await probe.close();
  const originalStat = prototype.stat, originalRead = prototype.read; let swapped = false, replacementRead = false;
  t.mock.method(prototype, 'stat', async function (...args) {
    const info = await originalStat.apply(this, args);
    if (!swapped && args[0]?.bigint && await readlink(`/proc/self/fd/${this.fd}`) === f.home) {
      swapped = true; await rename(f.project, f.project + '-approved'); await mkdir(f.project);
      await writeFile(join(f.project, 'replacement.txt'), 'Unapproved replacement bytes.');
    }
    return info;
  });
  t.mock.method(prototype, 'read', async function (...args) {
    if (await readlink(`/proc/self/fd/${this.fd}`) === join(f.project, 'replacement.txt')) replacementRead = true;
    return originalRead.apply(this, args);
  });
  await assert.rejects(f.snapshot({ expectedRoots }), error => error.code === 'source_changed');
  assert.equal(swapped, true); assert.equal(replacementRead, false);
});

test('a held credential split by a control character, a terminal sequence or a box in a source file blocks its export', async t => {
  const held = ['fixture', 'private', 'split', 'value'].join('-');
  for (const between of ['\u0000', '\u001b[0m', '\ufffe']) {
    const f = await fixture(t);
    await f.put(join(f.project, 'AGENTS.md'), `Project policy ${held.slice(0, 12)}${between}${held.slice(12)} here.`, true);
    await f.put(join(f.home, '.codex', 'config.toml'), 'model = "gpt-5.5"\n' + trusted(f.project), true);
    const snapshot = await f.snapshot({ secretValues: [held] });
    assert.equal(snapshot.complete, false, JSON.stringify(between));
    assert.ok(snapshot.blockers.some(x => x.code === 'secret_content'), JSON.stringify(between));
  }
  // Control: the same policy with no held value in it exports.
  const f = await fixture(t);
  await f.put(join(f.project, 'AGENTS.md'), 'Project policy \u001b[0m here.', true);
  await f.put(join(f.home, '.codex', 'config.toml'), 'model = "gpt-5.5"\n' + trusted(f.project), true);
  const s = await f.snapshot({ secretValues: [held] });
  assert.equal(s.complete, true, JSON.stringify(s.blockers));
});

for (const runtime of ['codex', 'claude-code', 'pi']) test(`${runtime} setup scope captures instructions and complete skills without reading application files or Git objects`, async t => {
  const f = await fixture(t, runtime);
  await f.put(join(f.project, 'AGENTS.md'), 'Use the connected repository to review application code.\n');
  await f.put(join(f.project, 'CLAUDE.md'), 'Use the connected repository to review application code.\n');
  await f.put(join(f.project, '.git', 'config'), '[core]\nrepositoryformatversion = 0\nbare = false\n');
  await f.put(join(f.project, '.git', 'objects', 'aa', 'large-object'), Buffer.alloc(128 * 1024, 1));
  await f.put(join(f.project, 'application.txt'), 'application files are not agent setup\n'.repeat(8192));
  const directory = join(f.home, runtime === 'claude-code' ? '.claude/skills/check' : runtime === 'pi' ? '.pi/agent/skills/check' : '.codex/skills/check');
  await f.put(join(directory, 'SKILL.md'), '---\nname: check\ndescription: Check a reference.\n---\nRead [the reference](assets/reference.txt).\n');
  await f.put(join(directory, 'assets', 'reference.txt'), 'AUTHORED-SKILL-ASSET\n');
  const value = await f.snapshot({ scope: 'setup', limits: { bytes: 64 * 1024, gitBytes: 64, fileBytes: 16 * 1024 } });
  assert.equal(value.complete, true, JSON.stringify(value.blockers));
  assert.equal(value.scope, 'setup');
  assert.equal(value.project.git, null);
  assert.equal(value.entries.some(entry => entry.role === 'project'), false);
  assert.equal(value.instructions.layers.filter(layer => layer.source === join(f.project, runtime === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md')).length, 1);
  assert.equal(value.skills.length, 1);
  assert.ok(value.entries.some(entry => entry.path.endsWith('/assets/reference.txt')));
  assert.equal(Object.values(value.blobs).some(value => Buffer.from(value, 'base64').includes(Buffer.from('application files'))), false);
  const bound = join(dirname(directory), 'repository-only');
  await f.put(join(bound, 'SKILL.md'), '---\nname: repository-only\ndescription: Review repository internals.\n---\nRead [the implementation](../../application.txt).\n');
  await f.put(join(bound, 'notes.txt'), 'EXCLUDED-SKILL-ASSET\n');
  f.target.skills.push('repository-only');
  const excluded = await f.snapshot({ scope: 'setup', excludeSkills: [sha(bound)] });
  assert.equal(excluded.complete, true, JSON.stringify(excluded.blockers));
  assert.equal(excluded.skills.length, 1);
  assert.deepEqual(excluded.exclusions, [{ kind: 'skill', name: sha(bound), source: bound }]);
  assert.ok(excluded.entries.some(entry => entry.path.endsWith('/assets/reference.txt')));
  assert.equal(Object.values(excluded.blobs).some(value => Buffer.from(value, 'base64').includes(Buffer.from('EXCLUDED-SKILL-ASSET'))), false);
  assert.equal(await readFile(join(bound, 'notes.txt'), 'utf8'), 'EXCLUDED-SKILL-ASSET\n', 'source skill files remain unchanged');
  validateSourceSnapshot(excluded);
});

test('setup scope retains project policy checks while reporting a skill dependency outside its captured folder', async t => {
  const f = await fixture(t);
  await f.put(join(f.home, '.codex', 'skills', 'check', 'SKILL.md'), '---\nname: check\ndescription: Check a reference.\n---\nRead [the reference](../outside.txt).\n');
  await f.put(join(f.home, '.codex', 'skills', 'outside.txt'), 'Outside the selected skill.');
  const value = await f.snapshot({ scope: 'setup' });
  assert.equal(value.complete, false);
  assert.ok(value.blockers.some(item => item.code === 'skill_dependency'));
  await f.put(join(f.project, '.git', 'config'), '[include]\npath = /outside/settings\n');
  const unsafe = await f.snapshot({ scope: 'setup' });
  assert.ok(unsafe.blockers.some(item => item.code === 'git_control'));
});

test('setup scope permits only unchanged-inventory Git control directory timestamp refreshes', async t => {
  for (const change of ['timestamp', 'index', 'config', 'pointer', 'commondir', 'inventory', 'mode', 'identity', 'legacy']) await t.test(change, async t => {
    const f = await fixture(t), control = join(f.home, 'git-control'), common = join(f.home, 'git-common');
    const pointer = join(f.project, '.git'), skill = join(f.home, '.codex', 'skills', 'refresh', 'SKILL.md');
    await f.put(pointer, `gitdir: ${control}\n`);
    await f.put(join(control, 'commondir'), '../git-common\n');
    await f.put(join(control, 'index'), 'Unexported index bookkeeping.');
    await f.put(join(control, 'config.worktree'), '[core]\nrepositoryformatversion = 0\n');
    await f.put(join(common, 'config'), '[core]\nrepositoryformatversion = 0\nbare = false\n');
    await f.put(skill, 'Review the provided context.', true);
    const before = await f.snapshot({ scope: 'setup' }); assert.equal(before.complete, true, JSON.stringify(before.blockers));
    const probe = await open(skill), prototype = Object.getPrototypeOf(probe); await probe.close();
    const original = prototype.read; let changed = false;
    t.mock.method(prototype, 'read', async function (...args) {
      const result = await original.apply(this, args);
      if (!changed && await readlink(`/proc/self/fd/${this.fd}`) === skill) {
        changed = true;
        if (change === 'index') { await writeFile(join(control, 'index.lock'), 'Refreshed index bookkeeping.'); await rename(join(control, 'index.lock'), join(control, 'index')); }
        if (change === 'config') await writeFile(join(control, 'config.worktree'), '[include]\npath = /outside/settings\n');
        if (change === 'pointer') { await rename(pointer, pointer + '.old'); await writeFile(pointer, `gitdir: ${control}\n`); }
        if (change === 'commondir') await writeFile(join(control, 'commondir'), '../other-common\n');
        if (change === 'inventory') await writeFile(join(control, 'new-control'), 'New control entry.');
        if (change === 'mode') await chmod(control, 0o700);
        if (change === 'identity') { await rename(control, control + '.old'); await cp(control + '.old', control, { recursive: true }); }
        await utimes(control, new Date(0), new Date(0));
      }
      return result;
    });
    if (['timestamp', 'index'].includes(change)) assert.equal((await f.snapshot({ scope: 'setup' })).digest, before.digest);
    else await assert.rejects(f.snapshot({ ...(change === 'legacy' ? {} : { scope: 'setup' }) }), error => error.code === 'source_changed');
    assert.equal(changed, true);
  });
});
