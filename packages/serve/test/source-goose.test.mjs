import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureGooseSetup } from '../dist/native/source-goose.js';

// The reader boundary supplies granted source content; no runtime, credential or MCP process is started.
function source({ files = {}, environment = {}, version = '1.59.2' } = {}) {
  const result = { configuration: { model: null, tools: [], permissions: {}, credentials: [] }, blockers: [] };
  const reads = [], instructions = [], tools = [];
  const input = {
    target: { runtime: 'goose', project: '/source/project/sub', selector: { kind: 'project' }, version },
    home: '/fixture/user', configHome: '/fixture/user/.config/goose', environment, result,
    async read(path) { reads.push(path); const value = files[path]; return typeof value === 'string' ? { bytes: Buffer.from(value) } : Array.isArray(value) ? { names: value } : null; },
    async config(path) { reads.push(path); return structuredClone(files[path] ?? {}); },
    async instruction(path) { instructions.push(path); },
    async context(path) { return Object.hasOwn(files, path); },
    async directories(path) { return [...new Set(Object.keys(files).filter(file => file.startsWith(path + '/') && file.slice(path.length + 1).includes('/')).map(file => file.slice(path.length + 1).split('/')[0]))]; },
    async policyPresent(path) { return Object.hasOwn(files, path); },
    async privateMetadata(path) { reads.push(path); },
    async tools(value) { tools.push(value); for (const [name, definition] of Object.entries(value)) result.configuration.tools.push({ name, transport: definition.command ? 'stdio' : 'http', url: definition.url, credentials: [] }); },
    block(code, message, path) { result.blockers.push({ code, message, path }); },
  };
  return { input, result, reads, instructions, tools };
}
const configPath = '/fixture/user/.config/goose/config.yaml';
const portable = {
  active_provider: 'anthropic', providers: { anthropic: { model: 'claude-sonnet-4-5', enabled: true, configured: true } },
  extensions: Object.fromEntries(['analyze', 'apps', 'extensionmanager', 'scheduler', 'summon', 'tom'].map(name => [name, { enabled: false, type: 'platform', name }])),
};

test('Goose captures effective provider and permission precedence without reading stored credentials', async () => {
  const context = source({ files: { [configPath]: { ...portable, GOOSE_MODEL: 'legacy', GOOSE_MODE: 'approve', GOOSE_THINKING_EFFORT: 'high' },
    '/source/policy.yaml': { providers: { anthropic: { model: 'lower-precedence' } } },
    '/fixture/user/.config/goose/secrets.yaml': 'provider-token' },
    environment: { GOOSE_ADDITIONAL_CONFIG_FILES: '/source/policy.yaml', GOOSE_MODEL: 'model-from-process' } });
  const roots = await captureGooseSetup(context.input);
  assert.equal(context.result.configuration.model, 'anthropic/model-from-process');
  assert.equal(context.result.configuration.thinking, 'high');
  assert.equal(context.result.configuration.permissions.mode, 'approve');
  assert.deepEqual(context.result.blockers, []);
  assert.ok(roots.includes('/source/project/sub/.agents/skills'));
  assert.ok(!context.reads.some(path => path.endsWith('secrets.yaml')));
  assert.ok(!JSON.stringify(context.result).includes('provider-token'));
  for (const [effort, expected] of [['XHIGH', 'max'], ['med', 'medium']]) {
    const alias = source({ files: { [configPath]: portable }, environment: { GOOSE_THINKING_EFFORT: effort } });
    await captureGooseSetup(alias.input);
    assert.equal(alias.result.configuration.thinking, expected);
  }
});

test('Goose preserves ordered instructions and exact remote MCP selection, including disabled extensions', async () => {
  const context = source({ files: { [configPath]: { ...portable, extensions: { ...portable.extensions,
    tickets: { enabled: true, type: 'streamable_http', uri: 'https://tools.example.com/mcp', available_tools: ['find_issue'], timeout: 300 },
    ignored: { enabled: false, type: 'stdio', cmd: 'private-script' } } },
    '/source/project/.git': [], '/fixture/user/.config/goose/.goosehints': 'Global hints', '/fixture/user/.agents/AGENTS.md': 'Shared instructions',
    '/source/project/AGENTS.md': 'Project instructions', '/source/project/sub/.goosehints': 'Local hints' } });
  await captureGooseSetup(context.input);
  assert.deepEqual(context.instructions, ['/fixture/user/.config/goose/.goosehints', '/fixture/user/.agents/AGENTS.md', '/source/project/AGENTS.md', '/source/project/sub/.goosehints']);
  assert.deepEqual(context.result.configuration.tools.map(tool => tool.name), ['tickets']);
  assert.deepEqual(context.result.configuration.tools[0].selection, { dialect: 'exact', allow: ['find_issue'], deny: [] });
  assert.deepEqual(context.result.blockers, []);
  assert.ok(!context.reads.some(path => path.includes('private-script')));
});

test('Goose refuses unmanaged source restrictions, hint imports and custom extension behavior instead of losing them', async () => {
  for (const [extraFiles, extraEnvironment, expected] of [
    [{ '/etc/goose/config.yaml': {} }, {}, 'goose_system_policy'],
    [{ '/fixture/user/.config/goose/permission.yaml': { user: { never_allow: ['developer__shell'], ask_before: [], always_allow: [] } } }, {}, 'goose_permissions'],
    [{ '/source/project/sub/AGENTS.md': 'Use @private/instructions.md' }, {}, 'goose_hint_import'],
    [{}, { GOOSE_MOIM_MESSAGE_FILE: '/outside/context.txt' }, 'unsupported_setting'],
    [{ [configPath]: { ...portable, extensions: { ...portable.extensions, custom: { enabled: true, type: 'platform', name: 'custom' } } } }, {}, 'goose_extension'],
    [{ [configPath]: { ...portable, GOOSE_THINKING_EFFORT: 'off' } }, {}, 'goose_thinking'],
    [{ [configPath]: { ...portable, extensions: { ...portable.extensions, code_execution: { type: 'platform', enabled: true } } } }, {}, 'goose_extension'],
    [{ '/source/project/sub/feature/AGENTS.md': 'Conditional instructions' }, {}, 'goose_nested_context'],
    [{ [configPath]: { ...portable, extensions: { ...portable.extensions, developer: { type: 'streamable_http', enabled: true, uri: 'https://tools.example.com/mcp' } } } }, {}, 'goose_extension'],
    [{ [configPath]: { ...portable, extensions: { ...portable.extensions, summon: { type: 'platform', enabled: true } } }, '/source/project/sub/.agents/agents': ['custom.md'] }, {}, 'goose_delegation'],
  ]) {
    const context = source({ files: { [configPath]: portable, ...extraFiles }, environment: extraEnvironment });
    await captureGooseSetup(context.input);
    assert.ok(context.result.blockers.some(item => item.code === expected), expected);
    assert.ok(!context.reads.includes('/outside/context.txt'));
  }
});
