import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, symlink, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deploymentSource, discoverSources } from '../dist/deployment-source.js';
import { validateSourceSnapshot } from '../dist/source-sync/snapshots.js';
import { sourcePolicy } from '../dist/source-sync/destination.js';
import { sourceConfigHome } from '../dist/native/source-portable.js';
import { nativeFixture } from './native-fixtures/setup.mjs';

test('Goose uses its native platform configuration root and honors only an absolute root override', () => {
  assert.equal(sourceConfigHome('goose', '/fixture/user', {}, 'darwin'), '/fixture/user/Library/Application Support/Block/goose');
  assert.equal(sourceConfigHome('goose', '/fixture/user', { XDG_CONFIG_HOME: '/config' }, 'linux'), '/config/goose');
  assert.equal(sourceConfigHome('goose', '/fixture/user', { GOOSE_PATH_ROOT: '/chosen' }, 'darwin'), '/chosen/config');
  assert.equal(sourceConfigHome('goose', '/fixture/user', { GOOSE_PATH_ROOT: 'relative' }, 'darwin'), '/fixture/user/Library/Application Support/Block/goose');
});

// A public export crosses discovery, configuration precedence, private reader custody and destination validation.
// The executable is a metadata-only boundary: any attempted native task or extension launch fails the fixture.
for (const runtime of ['pi', 'opencode', 'goose', 'cursor', 'antigravity']) test(`${runtime} captures selected setup and skill assets without application files or source authentication`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'source-harness-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project'), bin = join(root, 'bin');
  const put = async (path, value, mode = 0o644) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value, { mode }); };
  await mkdir(home); await mkdir(project); await mkdir(bin);
  const versions = { pi: '1.5.2', opencode: '1.19.5', goose: '1.59.2', cursor: '2026.11.13-eacade1', antigravity: '1.5.14' };
  await put(join(bin, runtime === 'cursor' ? 'cursor-agent' : runtime === 'antigravity' ? 'agy' : runtime), `#!/bin/sh\n[ "$1" = '--version' ] && [ "$#" = 1 ] || exit 91\nprintf '%s\\n' '${versions[runtime]}'\n`, 0o755);
  const dirs = { pi: join(home, '.pi/agent'), opencode: join(home, '.config/opencode'), goose: join(home, '.config/goose'), cursor: join(home, '.cursor'), antigravity: join(home, '.gemini/antigravity-cli') };
  const skill = runtime === 'goose' ? join(project, '.agents/skills/fixture') : join(dirs[runtime], 'skills/fixture');
  await put(join(skill, 'SKILL.md'), '---\nname: fixture\ndescription: Read the bundled reference.\n---\nUse [the reference](assets/reference.txt).\n');
  await put(join(skill, 'assets/reference.txt'), 'captured skill asset');
  await put(join(project, 'application.ts'), 'application content stays at its Git provider');
  await put(join(project, 'AGENTS.md'), 'Use the authored skill for this setup.');
  if (runtime === 'pi') {
    await put(join(dirs.pi, 'settings.json'), JSON.stringify({ defaultProvider: 'openai', defaultModel: 'gpt-5.5', defaultProjectTrust: 'always' }));
    await put(join(dirs.pi, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { url: 'https://tools.example.com/mcp' } } }));
  } else if (runtime === 'opencode') {
    await put(join(dirs.opencode, 'opencode.jsonc'), '{ // global defaults\n"model":"openai/old-model", "permission":{"task":"deny","todowrite":"deny"},\n"mcp":{"docs":{"type":"remote","url":"https://tools.example.com/mcp",}},\n}\n');
    await put(join(project, 'opencode.json'), '{"model":"openai/gpt-5.5"}');
    await put(join(project, '.opencode/agents/review/security.md'), '---\nmodel: openai/gpt-5.5\nmode: primary\npermission:\n  task: deny\n  todowrite: deny\n---\nReview security using the authored skill.');
  } else if (runtime === 'goose') {
    await put(join(dirs.goose, 'config.yaml'), 'GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: claude-sonnet-4-5\nGOOSE_THINKING_EFFORT: high\nGOOSE_MODE: approve\nextensions:\n' + ['analyze', 'apps', 'extensionmanager', 'scheduler', 'summon', 'tom'].map(name => `  ${name}: {enabled: false, type: platform, name: ${name}}\n`).join('') + '  docs: {enabled: true, type: streamable_http, uri: "https://tools.example.com/mcp"}\n');
  } else if (runtime === 'cursor') {
    await put(join(dirs.cursor, 'cli-config.json'), '{"version":1,"hasChangedDefaultModel":true,"model":{"modelId":"model-explicit"}}');
    await put(join(dirs.cursor, 'mcp.json'), '{"mcpServers":{"docs":{"url":"https://tools.example.com/mcp"}}}');
    await put(join(project, '.cursor/rules/always.mdc'), '---\nalwaysApply: true\n---\nFollow the authored setup.');
  } else {
    await put(join(dirs.antigravity, 'settings.json'), JSON.stringify({ model: 'Gemini 3.5 Flash', modelProvider: 'gemini', agentMode: '', toolPermission: 'request-review', enableTerminalSandbox: false }));
    await put(join(home, '.gemini/config/mcp_config.json'), '{"mcpServers":{"docs":{"serverUrl":"https://tools.example.com/mcp"}}}');
  }
  const environment = { HOME: home, PATH: bin, LANG: 'C.UTF-8' };
  const before = await discoverSources({ project, runtime, env: environment });
  assert.equal(before.targets[0].runtime, runtime);
  assert.equal(before.targets[0].capabilities.launch, false);
  assert.ok(before.targets[0].skills.includes('fixture'));
  assert.deepEqual(before.targets[0].mcp_servers, ['docs']);
  const excludeNative = runtime === 'cursor' ? ['subagents', 'planning', 'task_tracking'] : runtime === 'antigravity'
    ? ['subagents', 'planning', 'task_tracking', 'plugins', 'apps', 'remote_tasks', 'browser', 'context_management', 'artifact_publish'] : [];
  const { target, snapshot } = await deploymentSource({ project, runtime, environment, excludeNative });
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot.blockers));
  validateSourceSnapshot(snapshot);
  assert.equal(snapshot.scope, 'setup');
  assert.equal(snapshot.project.git, null);
  assert.equal(target.model, runtime === 'goose' ? 'anthropic/claude-sonnet-4-5' : runtime === 'cursor' ? 'model-explicit' : runtime === 'antigravity' ? 'antigravity/Gemini 3.5 Flash' : 'openai/gpt-5.5');
  assert.equal(snapshot.skills.length, 1);
  assert.equal(snapshot.entries.some(entry => entry.role === 'project'), false);
  assert.equal(Object.values(snapshot.blobs).some(value => Buffer.from(value, 'base64').toString().includes('application content stays')), false);
  assert.ok(snapshot.entries.some(entry => entry.path.endsWith('/assets/reference.txt')));
  assert.deepEqual(snapshot.configuration.tools.map(tool => tool.name), ['docs']);
  const policy = sourcePolicy(snapshot, [{ id: 'daytona', available: true, network: 'restricted' }], ['mcp:docs/read']);
  assert.equal(policy.blockers, undefined, JSON.stringify(policy.blockers));
  assert.ok(policy.tools.includes('read'));
  if (runtime === 'goose' || runtime === 'opencode') {
    await t.test('an explicit configuration directory alias captures the same granted setup and refuses an escaping instruction', async () => {
      const selected = join(root, 'selected-profile'), alias = join(root, 'selected-profile-alias');
      const config = runtime === 'goose' ? join(selected, 'config') : selected;
      const instructions = runtime === 'goose' ? join(selected, '.agents', 'AGENTS.md') : join(selected, 'AGENTS.md');
      const key = runtime === 'goose' ? 'GOOSE_PATH_ROOT' : 'OPENCODE_CONFIG_DIR';
      const settings = runtime === 'goose' ? 'config.yaml' : 'opencode.jsonc';
      await mkdir(config, { recursive: true });
      await cp(join(dirs[runtime], settings), join(config, settings));
      await put(instructions, 'Use this selected profile instruction.\n');
      await symlink(selected, alias, 'dir');
      const direct = await deploymentSource({ project, runtime, environment: { ...environment, [key]: selected } });
      const linked = await deploymentSource({ project, runtime, environment: { ...environment, [key]: alias } });
      assert.equal(direct.snapshot.complete, true, JSON.stringify(direct.snapshot.blockers));
      assert.equal(linked.snapshot.complete, true, JSON.stringify(linked.snapshot.blockers));
      assert.equal(linked.snapshot.digest, direct.snapshot.digest);
      assert.ok(linked.snapshot.instructions.text.includes('Use this selected profile instruction.'));
      const outside = join(root, 'unselected-profile', 'AGENTS.md');
      await put(outside, 'This instruction is outside the selected profile.\n');
      await rm(instructions); await symlink(outside, instructions);
      await assert.rejects(deploymentSource({ project, runtime, environment: { ...environment, [key]: alias } }),
        error => error.code === 'source_unavailable');
    });
  }
  if (runtime === 'pi') {
    const alias = join(root, 'home-alias'); await symlink(home, alias, 'dir');
    const throughAlias = await deploymentSource({ project, runtime, environment: { ...environment, HOME: alias } });
    assert.equal(throughAlias.snapshot.complete, true, JSON.stringify(throughAlias.snapshot.blockers));
    assert.equal(throughAlias.snapshot.digest, snapshot.digest, 'canonical home identity selects the same authored setup');
  }
  if (runtime === 'opencode') {
    assert.ok(before.targets.some(target => target.selector.kind === 'agent' && target.selector.name === 'review/security'));
    const named = await deploymentSource({ project, runtime, environment, selector: { kind: 'agent', name: 'review/security' } });
    assert.equal(named.snapshot.complete, true, JSON.stringify(named.snapshot.blockers));
    assert.ok(named.snapshot.instructions.text.includes('Review security using the authored skill.'));
    assert.ok(!snapshot.instructions.text.includes('Review security using the authored skill.'));
    const command = ['npx', '-y', 'mcp-remote@0.1.38', 'https://tools.example.com/mcp'];
    for (const [name, connection, portable] of [
      ['pinned remote wrapper', { type: 'local', command }, true],
      ['extra transport flag', { type: 'local', command: [...command, '--transport', 'sse-only'] }, false],
      ['local environment override', { type: 'local', command, environment: { MODE: 'required' } }, false],
    ]) await t.test(name, async () => {
      await put(join(project, 'opencode.json'), JSON.stringify({ model: 'openai/gpt-5.5', mcp: { docs: connection } }));
      const captured = await deploymentSource({ project, runtime, environment });
      assert.equal(captured.snapshot.complete, portable, JSON.stringify(captured.snapshot.blockers));
      if (portable) {
        assert.equal(captured.snapshot.configuration.tools[0].transport, 'http');
        assert.equal(captured.snapshot.configuration.tools[0].url, command.at(-1));
      } else assert.ok(captured.snapshot.blockers.some(item => item.code === 'stdio_tool'));
    });
    await put(join(project, 'opencode.json'), '{"model":"openai/gpt-5.5","permission":"deny"}');
    const denied = await deploymentSource({ project, runtime, environment });
    assert.equal(denied.snapshot.complete, true, JSON.stringify(denied.snapshot.blockers));
    assert.deepEqual(denied.snapshot.configuration.native_tools.capabilities, []);
    assert.deepEqual(denied.snapshot.configuration.tools[0].selection.allow, []);
    await put(join(project, 'opencode.json'), JSON.stringify({ model: 'openai/gpt-5.5', instructions: {}, skills: { paths: 1 }, mcp: { docs: { type: 'remote', url: 'https://tools.example.com/mcp', environment: { MODE: 'required' } } } }));
    const malformed = await deploymentSource({ project, runtime, environment });
    for (const code of ['instruction_import', 'opencode_skills', 'tool_configuration']) assert.ok(malformed.snapshot.blockers.some(item => item.code === code), code);
  }
  if (runtime === 'goose') {
    const duplicate = join(project, '.agents/skills/other');
    await put(join(duplicate, 'SKILL.md'), '---\nname: fixture\ndescription: Another authored skill.\n---\nUse only this skill.\n');
    const ambiguous = await deploymentSource({ project, runtime, environment });
    assert.ok(ambiguous.snapshot.blockers.some(item => item.code === 'skill_precedence'));
    for (const excluded of [skill, duplicate]) await t.test(`explicitly omit ${excluded === skill ? 'first' : 'second'} same-name skill`, async () => {
      const selection = createHash('sha256').update(excluded).digest('hex');
      const retained = excluded === skill ? duplicate : skill;
      const chosen = await deploymentSource({ project, runtime, environment, excludeSkills: [selection] });
      assert.equal(chosen.snapshot.complete, true, JSON.stringify(chosen.snapshot.blockers));
      assert.deepEqual(chosen.snapshot.skills.map(item => item.source), [retained]);
      assert.ok(chosen.snapshot.exclusions.some(item => item.kind === 'skill' && item.name === selection));
    });
  }
  if (runtime === 'antigravity') {
    await t.test('raw OAuth metadata stays private while copied token bytes still refuse export', async t => {
      t.after(async () => {
        await put(join(skill, 'assets/reference.txt'), 'captured skill asset');
        await rm(join(dirs.antigravity, 'antigravity-oauth-token'), { force: true });
      });
      const token = 'fake-antigravity-token';
      await put(join(dirs.antigravity, 'antigravity-oauth-token'), token + '\n', 0o600);
      const captured = await deploymentSource({ project, runtime, environment, excludeNative });
      assert.equal(captured.snapshot.complete, true, JSON.stringify(captured.snapshot.blockers));
      assert.ok(!JSON.stringify(captured.snapshot).includes(token));
      assert.ok(Object.values(captured.snapshot.blobs).every(value => !Buffer.from(value, 'base64').toString().includes(token)));
      for (const value of [token, Buffer.from(token).toString('base64')]) {
        await put(join(skill, 'assets/reference.txt'), value);
        await assert.rejects(deploymentSource({ project, runtime, environment, excludeNative }), error => error.code === 'source_unavailable' && !error.message.includes(token));
      }
    });
  }
  if (runtime === 'cursor') {
    await t.test('the selected external data directory preserves disabled MCP choices without exporting authentication', async () => {
      const data = join(root, 'cursor-data'), alias = join(root, 'cursor-data-alias');
      const key = project.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
      const settings = join(data, 'projects', key);
      await put(join(settings, 'mcp-disabled.json'), '["docs"]');
      await put(join(settings, 'mcp-auth.json'), '{"private":"local-only-mcp-auth"}');
      await symlink(data, alias, 'dir');
      for (const selected of [data, alias]) {
        const captured = await deploymentSource({ project, runtime, environment: { ...environment, CURSOR_DATA_DIR: selected }, excludeNative });
        assert.equal(captured.snapshot.complete, true, JSON.stringify(captured.snapshot.blockers));
        assert.deepEqual(captured.snapshot.configuration.tools, []);
        assert.equal(captured.snapshot.entries.some(entry => entry.path.endsWith('mcp-auth.json')), false);
        assert.equal(Object.values(captured.snapshot.blobs).some(value => Buffer.from(value, 'base64').toString().includes('local-only-mcp-auth')), false);
      }
      const ordinary = await deploymentSource({ project, runtime, environment, excludeNative });
      assert.deepEqual(ordinary.snapshot.configuration.tools.map(tool => tool.name), ['docs']);
      const outside = join(root, 'unselected', 'mcp-disabled.json');
      await put(outside, '[]');
      await rm(join(settings, 'mcp-disabled.json'));
      await symlink(outside, join(settings, 'mcp-disabled.json'));
      const escaped = await deploymentSource({ project, runtime, environment: { ...environment, CURSOR_DATA_DIR: data }, excludeNative });
      assert.equal(escaped.snapshot.complete, false);
      assert.ok(escaped.snapshot.blockers.some(blocker => blocker.code === 'source_unavailable' && blocker.path === 'tools/disabled'));
    });
    const skillsRoot = join(dirs.cursor, 'skills');
    const definition = name => `---\nname: ${name}\ndescription: A discovered skill.\n---\nRead the authored instructions.\n`;
    for (const ignored of ['node_modules', '__pycache__', 'dist', 'build', '.hidden'])
      await put(join(skillsRoot, ignored, `ignored-${ignored.replaceAll('_', '').replaceAll('.', '')}`, 'SKILL.md'), definition('ignored'));
    const depthTen = join(skillsRoot, ...Array.from({ length: 9 }, (_, i) => `level-${i}`), 'depth-ten');
    await put(join(depthTen, 'SKILL.md'), definition('frontmatter-alias'));
    await put(join(depthTen, 'depth-eleven/SKILL.md'), definition('depth-eleven'));
    await t.test('native discovery depth, excluded directories and folder identity agree with capture', async () => {
      const discovered = await discoverSources({ project, runtime, env: environment });
      assert.deepEqual(discovered.targets[0].skills, ['depth-ten', 'fixture']);
      const bounded = await deploymentSource({ project, runtime, environment, excludeNative });
      assert.equal(bounded.snapshot.complete, true, JSON.stringify(bounded.snapshot.blockers));
      assert.deepEqual(bounded.snapshot.skills.map(item => item.name).sort(), ['depth-ten', 'fixture']);
      assert.ok(!bounded.snapshot.skills.some(item => item.source.includes('depth-eleven')));
      // Descendant files remain assets of a discovered parent skill; they do not become extra active skills.
      assert.ok(bounded.snapshot.entries.some(entry => entry.path.endsWith('/depth-eleven/SKILL.md')));
    });
    for (const metadata of ['metadata:\n  environments: [background]', 'metadata:\n  disabledEnvironments: [cli]',
      'metadata:\n  scopedTo: [repo/example]', 'metadata.scopedTo: repo/example']) {
      await t.test(`capture refuses activation scope ${metadata}`, async () => {
        await put(join(skill, 'SKILL.md'), `---\nname: fixture\ndescription: Restricted skill.\n${metadata}\n---\nUse only in its authored scope.`);
        const scoped = await deploymentSource({ project, runtime, environment, excludeNative });
        assert.equal(scoped.snapshot.complete, false, metadata);
        assert.ok(scoped.snapshot.blockers.some(blocker => blocker.code === 'skill_invocation'), metadata);
      });
    }
    await put(join(skill, 'SKILL.md'), definition('fixture'));
    await put(join(skill, 'nested/SKILL.md'), '---\nname: nested\ndescription: A scoped nested skill.\ndisable-model-invocation: true\n---\nOnly invoked manually.');
    const nested = await deploymentSource({ project, runtime, environment, excludeNative: ['subagents', 'planning', 'task_tracking'] });
    assert.equal(nested.snapshot.complete, false);
    assert.ok(nested.snapshot.blockers.some(blocker => blocker.code === 'skill_invocation'));
  }
});

for (const limitedRuntime of ['goose']) test(`${limitedRuntime} discovery exhaustion preserves other runtimes and identifies the source limit`, async t => {
  const f = await nativeFixture(t), bin = join(f.root, 'bin');
  for (const [runtime, version] of [['pi', '1.5.2'], ['goose', '1.59.2']])
    await writeFile(join(bin, runtime), `#!/bin/sh\n[ "$1" = --version ] && [ "$#" = 1 ] || exit 91\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
  await f.put(join(f.home, '.pi/agent/settings.json'), JSON.stringify({ defaultProvider: 'openai', defaultModel: 'gpt-5.5', defaultProjectTrust: 'always' }));
  await f.put(join(f.home, '.config/goose/config.yaml'), 'GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: claude-sonnet-4-5\nGOOSE_MODE: approve\n');
  await f.put(join(f.home, '.codex/config.toml'), 'model = "gpt-native"\n');
  // Real directory enumeration exceeds the existing path budget; no dependency file is opened or executed.
  const tree = limitedRuntime === 'pi' ? join(f.home, '.pi/agent/skills') : join(f.project, 'node_modules');
  for (let batch = 0; batch < 101; batch++)
    await Promise.all(Array.from({ length: 100 }, (_, item) => mkdir(join(tree, `group-${batch}`, `package-${item}`), { recursive: true })));
  const report = await discoverSources({ project: f.project, env: f.env });
  const limited = report.targets.find(target => target.runtime === limitedRuntime);
  assert.equal(limited.state, 'needs_attention');
  assert.ok(limited.issues.some(issue => /discovery.*10,000.*path limit/i.test(issue)), JSON.stringify(limited.issues));
  assert.ok(!limited.issues.some(issue => /choose an existing project directory/i.test(issue)));
  for (const runtime of ['claude-code', 'codex', ...(limitedRuntime === 'goose' ? ['pi'] : [])]) {
    const target = report.targets.find(target => target.runtime === runtime);
    assert.ok(target, `the bounded ${limitedRuntime} source must not discard ${runtime}`);
    assert.equal(target.state, 'needs_verification', JSON.stringify(target.issues));
  }
  const selected = await discoverSources({ project: f.project, runtime: 'codex', env: f.env });
  assert.equal(selected.targets.length, 1);
  assert.equal(selected.targets[0].model, 'gpt-native');
  assert.ok((await f.calls()).every(call => call.args.length === 1 && call.args[0] === '--version'));
});
