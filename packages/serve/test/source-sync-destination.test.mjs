import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { test } from 'node:test';
import { sourcePolicy } from '../dist/source-sync/destination.js';
import { bindSourceTool, destinationPreparation, sourceToolConnections, validateSourceToolSelection } from '../dist/source-sync/destination.js';
import { resourceTools } from '../dist/mcp-resources.js';
import { sourceNativeTools } from '../dist/native/source-runtime-tools.js';
import { mcpEndpointFingerprint } from '../dist/seal-key.js';
const endpointKey = Buffer.alloc(32, 7);
const bindEquivalent = (f, proof) => bindSourceTool(f.store, 'source-agent', f.source, f.row.name, proof, false, undefined, endpointKey);

function mcpFixture(tools) {
  const row = { name: 'destination', url: 'https://tools.example.invalid/mcp', tools, auth: 'none', sealed: null, credentialChangedAt: null, tokenLeftMs: null };
  const values = new Map();
  const store = { mcp: { server: async name => name === row.name ? row : undefined, servers: async () => [row] }, settings: { get: async key => values.get(key), put: async (key, value) => { values.set(key, value); } } };
  store.settings.putIfAbsent = async (key, value) => { if (!values.has(key)) await store.settings.put(key, value); return values.get(key); };
  store.settings.replaceIf = async (key, before, after) => { if (isDeepStrictEqual(values.get(key), before)) { await store.settings.put(key, after); return true; } return false; };
  const deps = destinationPreparation(store, 'source-agent', { env: () => ({}), boxes: () => [], check: async () => ({ warnings: [], stamp: {} }), projectExecution: async () => ({ storage: 'local', isolation: 'process' }) });
  const source = { name: 'docs__v2', transport: 'http', url: row.url, credentials: [], selection: { dialect: 'exact', allow: null, deny: [] }, resources: [] };
  return { row, store, deps, source, bind: () => bindSourceTool(store, 'source-agent', source, row.name) };
}
const mcpTool = (name, resource) => resource ? resourceTools().find(tool => tool.name === name && tool.resource === resource)
  : { name, input_schema: { type: 'object', properties: {} } };

test('MCP selection: renamed destinations retain source-name permissions and never grant a denied tool', async () => {
  const f = mcpFixture([mcpTool('read'), mcpTool('delete'), mcpTool('agentrun_list_resources', 'list'), mcpTool('agentrun_read_resource', 'read')]);
  f.source.selection = { dialect: 'claude', allow: ['mcp__docs__v2__*'], deny: ['mcp__docs__v2__delete', 'mcp__destination__*'] };
  f.source.resources = ['read'];
  await f.bind();
  assert.deepEqual((await f.deps.tool(f.source)).tools, ['mcp:destination/read', 'mcp:destination/agentrun_read_resource']);
  assert.deepEqual((await f.deps.tool(f.source, undefined, ['read'])).tools, ['mcp:destination/read']);
  assert.equal((await f.deps.tool(f.source, undefined, ['delete'])).blockers[0].code, 'tool_selection');
  const captured = snapshot('claude-code');
  captured.configuration.tools = [f.source];
  captured.configuration.permissions.disallowedTools = f.source.selection.deny;
  const policy = sourcePolicy(captured, boxes, (await f.deps.tool(f.source)).tools);
  assert.equal(policy.blockers, undefined, 'destination labels cannot reinterpret a deny for another source connection');
  assert.equal(policy.toolSettings['mcp:destination/read'].permission, 'ask');
  const choice = { source_tools: [{ name: f.source.name, selected: true, tools: ['read'] }], added_tools: [] };
  await validateSourceToolSelection(f.store, 'source-agent', captured, choice);
  await assert.rejects(validateSourceToolSelection(f.store, 'source-agent', captured, { ...choice, added_tools: ['mcp:destination/delete'] }), error => error.code === 'input_invalid');
  await assert.rejects(validateSourceToolSelection(f.store, 'source-agent', captured, { ...choice, source_tools: [{ name: f.source.name, selected: true, tools: ['delete'] }] }), error => error.code === 'input_invalid');
});

test('additional catalogue tools cannot evade a broad source MCP deny', async () => {
  const f = mcpFixture([mcpTool('read')]);
  for (const [runtime, permissions] of [
    ['claude-code', { disallowedTools: ['mcp__*'] }],
    ['claude-code', { disallowedTools: 'Bash, mcp__*' }],
    ['cursor', { deny: ['Mcp(*:*)'] }],
    ['antigravity', { deny: ['mcp(*)'] }],
    ['opencode', { rules: { '*': { '*': 'deny' } } }],
  ]) {
    const source = snapshot(runtime);
    Object.assign(source.configuration.permissions, permissions);
    await assert.rejects(validateSourceToolSelection(f.store, 'source-agent', source, { source_tools: [], added_tools: ['mcp:destination/read'] }), error => error.code === 'input_invalid');
  }
});

test('MCP selection: empty allowlist cannot widen to every tool and resource-only binding works', async () => {
  const f = mcpFixture([mcpTool('delete'), mcpTool('agentrun_read_resource', 'read')]);
  f.source.selection.allow = []; f.source.resources = ['read'];
  await f.bind(); assert.deepEqual((await f.deps.tool(f.source)).tools, ['mcp:destination/agentrun_read_resource']);
  f.row.tools = [mcpTool('agentrun_read_resource', 'read')];
  await f.bind(); assert.deepEqual((await f.deps.tool(f.source)).tools, ['mcp:destination/agentrun_read_resource']);
});

test('MCP selection: a required normal tool missing from the destination cannot silently disappear', async () => {
  const f = mcpFixture([mcpTool('other')]); f.source.selection.allow = ['required'];
  await assert.rejects(f.bind(), /required|catalog|tool/i);
});

test('MCP selection: source credential requirements cannot bind to an anonymous destination', async () => {
  const f = mcpFixture([mcpTool('read')]); f.source.credentials = ['DOCS_ACCESS_TOKEN'];
  await assert.rejects(f.bind(), /sign in|credential|auth/i);
});

test('an owner-attested per-run route preserves source selections without storing source credentials', async () => {
  const f = mcpFixture([mcpTool('read'), mcpTool('delete'), mcpTool('agentrun_read_resource', 'read')]);
  f.source.credentials = ['SOURCE_ACCESS_TOKEN'];
  f.source.selection = { dialect: 'exact', allow: ['read'], deny: [] };
  f.source.resources = ['read'];
  Object.assign(f.row, { url: 'https://proxy.example.invalid/routes/owned', auth: 'per_run', credentialChangedAt: 1 });
  const status = await sourceToolConnections(f.store, 'source-agent', { configuration: { tools: [f.source] } });
  assert.deepEqual(status[0].requirement, f.source);
  assert.match(status[0].requirement_digest, /^[a-f0-9]{64}$/);
  const equivalent = { source_url: f.source.url, requirement_digest: status[0].requirement_digest, endpoint_fingerprint: mcpEndpointFingerprint(endpointKey, f.row) };
  await f.bind().then(() => assert.fail('different endpoints need an explicit owner attestation'), () => {});
  await bindEquivalent(f, equivalent);
  assert.equal((await sourceToolConnections(f.store, 'source-agent', { configuration: { tools: [f.source] } }))[0].ready, true);
  const prepared = await f.deps.tool(f.source);
  assert.deepEqual(prepared.tools, ['mcp:destination/read', 'mcp:destination/agentrun_read_resource']);
  assert.deepEqual(await f.deps.credentials(['SOURCE_ACCESS_TOKEN']), { resolved: ['SOURCE_ACCESS_TOKEN'] });
  assert.equal(prepared.mcpGuards[0].sealed, null);
  f.row.credentialChangedAt = 2;
  assert.equal((await f.deps.tool(f.source)).blockers[0].code, 'tool_connection');
});

test('route equivalence refuses anonymous/shared credentials, wrong source proof and missing selected tools', async () => {
  const f = mcpFixture([mcpTool('read')]);
  const [{ requirement_digest }] = await sourceToolConnections(f.store, 'source-agent', { configuration: { tools: [f.source] } });
  f.row.url = 'https://proxy.example.invalid/routes/owned';
  const equivalent = { source_url: f.source.url, requirement_digest, endpoint_fingerprint: mcpEndpointFingerprint(endpointKey, f.row) };
  for (const auth of ['none', 'header', 'oauth']) {
    f.row.auth = auth;
    await assert.rejects(bindEquivalent(f, equivalent), /per.run/i);
  }
  f.row.auth = 'per_run'; f.row.sealed = Uint8Array.of(1);
  await assert.rejects(bindEquivalent(f, equivalent), /per.run/i);
  f.row.sealed = null;
  await assert.rejects(bindEquivalent(f, { ...equivalent, source_url: 'https://other.example.invalid/mcp' }), /requirement/i);
  await assert.rejects(bindEquivalent(f, { ...equivalent, requirement_digest: '0'.repeat(64) }), /requirement/i);
  f.source.selection.allow = ['missing'];
  const [changed] = await sourceToolConnections(f.store, 'source-agent', { configuration: { tools: [f.source] } });
  await assert.rejects(bindEquivalent(f, { ...equivalent, requirement_digest: changed.requirement_digest }), /required.*tool/i);
});

test('an equivalent endpoint changed during initial or replacement binding is refused and cannot become ready', async () => {
  for (const replacing of [false, true]) {
    const f = mcpFixture([mcpTool('read')]);
    f.row.auth = 'per_run'; f.row.url = 'https://proxy.example.invalid/route/selected';
    const [{ requirement_digest }] = await sourceToolConnections(f.store, 'source-agent', { configuration: { tools: [f.source] } });
    const proof = { source_url: f.source.url, requirement_digest, endpoint_fingerprint: mcpEndpointFingerprint(endpointKey, f.row) };
    if (replacing) await bindEquivalent(f, proof);
    const put = f.store.settings.put;
    f.store.settings.put = async (...args) => { await put(...args); f.row.url = 'https://proxy.example.invalid/route/different'; };
    await assert.rejects(bindEquivalent(f, proof), error => error.code === 'precondition_failed');
    assert.equal((await sourceToolConnections(f.store, 'source-agent', { configuration: { tools: [f.source] } }))[0].ready, false);
    assert.equal((await f.deps.tool(f.source)).blockers[0].code, 'tool_connection');
  }
});

test('MCP selection: refreshed destination credentials or catalog require a new explicit binding', async () => {
  const f = mcpFixture([mcpTool('read')]); f.source.credentials = ['DOCS_ACCESS_TOKEN'];
  Object.assign(f.row, { auth: 'header', sealed: Uint8Array.of(1), credentialChangedAt: 1 });
  await f.bind(); assert.deepEqual((await f.deps.tool(f.source)).tools, ['mcp:destination/read']);
  f.row.tools.push(mcpTool('delete'));
  assert.equal((await f.deps.tool(f.source)).blockers[0].code, 'tool_connection');
  await f.bind(); f.row.credentialChangedAt = 2;
  assert.equal((await f.deps.tool(f.source)).blockers[0].code, 'tool_connection');
});

test('MCP selection: allowing resource access does not invent resources on a tools-only server', async () => {
  const f = mcpFixture([mcpTool('read')]); f.source.resources = ['list', 'templates', 'read'];
  await f.bind(); assert.deepEqual((await f.deps.tool(f.source)).tools, ['mcp:destination/read']);
});

test('MCP selection: zero selected tools and an empty upstream resource catalog grant nothing', async () => {
  const f = mcpFixture([mcpTool('delete')]); f.source.selection.allow = []; f.source.resources = ['list', 'templates', 'read'];
  await f.bind(); assert.deepEqual((await f.deps.tool(f.source)).tools, []);
});

const boxes = [{ id: 'docker', available: true, network: 'allowlist' }];
function snapshot(runtime = 'codex', capabilities = ['file_read', 'file_write']) {
  return { source: { runtime }, configuration: { tools: [], permissions: runtime === 'codex'
    ? { sandbox_mode: 'danger-full-access', approval_policy: 'never', web_search: 'disabled', project_trust: 'trusted' }
    : runtime === 'pi' ? { tools: ['read', 'write'], project_trust: 'trusted' }
    : { defaultMode: 'bypassPermissions', tools: ['Read', 'Write'] },
  native_tools: { version: runtime === 'codex' ? '0.171.0' : '2.1.322', complete: true, source: 'versioned-runtime', capabilities, disabled: [] } } };
}
test('Move refuses snapshots without complete native tool evidence', () => {
  const source = snapshot(); delete source.configuration.native_tools;
  assert.equal(sourcePolicy(source, boxes, []).blockers[0].code, 'native_tool_closure');
  source.configuration.native_tools = { complete: false, capabilities: [], disabled: [] };
  assert.equal(sourcePolicy(source, boxes, []).blockers[0].code, 'native_tool_closure');
});
test('a trusted explicitly portable source grants only its required host file tools', () => {
  const resolved = sourcePolicy(snapshot(), boxes, []);
  assert.equal(resolved.blockers, undefined, JSON.stringify(resolved));
  assert.deepEqual(resolved.tools, ['read', 'write']);
  assert.equal(resolved.toolSettings.bash, undefined);
});
test('an unsupported required builtin is a named prerequisite, never omitted', () => {
  const source = snapshot('codex', ['file_read', 'image_generate']);
  const resolved = sourcePolicy(source, boxes, []);
  assert.equal(resolved.blockers[0].code, 'native_capability');
  assert.match(resolved.blockers[0].message, /image_generate/);
});
test('subagent availability is checked against the actual selected harness tool registry', () => {
  const resolved = sourcePolicy(snapshot('codex', ['subagents']), boxes, []);
  assert.equal(resolved.blockers[0].code, 'native_capability');
  assert.match(resolved.blockers[0].message, /subagents/);
  const source = { ...snapshot('codex', ['file_read', 'subagents']), scope: 'setup', complete: true, blockers: [] }, before = structuredClone(source);
  assert.deepEqual(sourcePolicy(source, boxes, [], ['subagents']).tools, ['read']);
  assert.deepEqual(source, before, 'destination consent never rewrites source native evidence');
  for (const invalid of [[], ['unknown'], ['subagents', 'subagents']]) {
    if (!invalid.length) assert.equal(sourcePolicy(source, boxes, [], invalid).blockers[0].code, 'native_capability');
    else assert.throws(() => sourcePolicy(source, boxes, [], invalid), error => error.code === 'input_invalid');
  }
  for (const changed of [{ scope: 'project' }, { source: { runtime: 'claude-code' } }, { complete: false }])
    assert.throws(() => sourcePolicy({ ...source, ...changed }, boxes, [], ['subagents']), error => error.code === 'input_invalid');
  source.configuration.permissions.sandbox_mode = 'workspace-write';
  assert.equal(sourcePolicy(source, boxes, [], ['subagents']).blockers[0].code, 'policy_mapping', 'native consent cannot weaken source permissions');
});
test('Codex workspace-write cannot lose its protected-path policy in an unrestricted host shell', () => {
  const source = snapshot('codex', ['shell']); source.configuration.permissions.sandbox_mode = 'workspace-write';
  assert.equal(sourcePolicy(source, boxes, []).blockers[0].code, 'policy_mapping');
});
test('untrusted selected source projects cannot inherit a trusted destination policy', () => {
  const source = snapshot(); source.configuration.permissions.project_trust = 'untrusted';
  assert.equal(sourcePolicy(source, boxes, []).blockers[0].code, 'policy_mapping');
});
test('Claude bypass still asks before shell or destructive external operations', () => {
  const source = snapshot('claude-code', ['shell', 'file_read', 'file_write']);
  source.configuration.permissions.tools.push('Bash');
  const resolved = sourcePolicy(source, boxes, ['mcp:files/delete']);
  assert.equal(resolved.blockers, undefined, JSON.stringify(resolved));
  assert.equal(resolved.toolSettings.bash.permission, 'ask');
  assert.equal(resolved.toolSettings['mcp:files/delete'].permission, 'ask');
  assert.equal(resolved.toolSettings.read.permission, 'allow');
});
for (const [runtime, policy] of [
  ['opencode', { dialect: 'opencode', rules: { read: { '*': 'allow', '*.private': 'deny' } } }],
  ['cursor', { dialect: 'cursor', allow: ['Read(**)'], deny: ['Read(private/**)'] }],
  ['goose', { dialect: 'goose', mode: 'approve', user: { always_allow: [], ask_before: [], never_allow: ['developer__text_editor'] } }],
  ['antigravity', { dialect: 'antigravity', mode: 'strict', allow: [], ask: [], deny: ['read_file(private/**)'] }],
]) test(`${runtime} scoped native denial cannot become a generic destination allow or prompt`, () => {
  const source = snapshot(runtime, ['file_read']); source.configuration.permissions = policy;
  assert.equal(sourcePolicy(source, boxes, []).blockers[0].code, 'policy_mapping');
});
for (const [name, value, capabilities] of [
  ['glob', 'deny', ['shell', 'file_search']], ['external_directory', 'deny', ['shell']],
  ['doom_loop', 'deny', ['file_read']], ['skill', 'ask', ['skills']], ['question', 'ask', ['user_input']],
]) test(`OpenCode ${name} restriction cannot disappear at the managed tool boundary`, () => {
  const source = snapshot('opencode', capabilities);
  source.configuration.permissions = { dialect: 'opencode', rules: { [name]: value } };
  assert.equal(sourcePolicy(source, boxes, []).blockers[0].code, 'policy_mapping');
});
test('Antigravity MCP refusals remain in selected tools and strict mode asks for reads', () => {
  const source = snapshot('antigravity', ['file_read']);
  source.configuration.permissions = { dialect: 'antigravity', mode: 'strict', allow: ['mcp(docs/*)'], ask: [], deny: ['mcp(docs/delete)'] };
  source.configuration.tools = [{ name: 'docs', selection: { dialect: 'exact', allow: null, deny: [] } }];
  assert.equal(sourcePolicy(source, boxes, ['mcp:registered/delete']).blockers[0].code, 'policy_mapping');
  source.configuration.tools[0].selection.deny.push('delete');
  const result = sourcePolicy(source, boxes, ['mcp:registered/read']);
  assert.equal(result.blockers, undefined);
  assert.equal(result.toolSettings.read.permission, 'ask');
  assert.equal(result.toolSettings['mcp:registered/read'].permission, 'ask');
});
test('Cursor MCP deny policy must agree with its actual captured selection before granting destination tools', () => {
  const source = snapshot('cursor', ['file_read']);
  source.configuration.permissions = { dialect: 'cursor', allow: ['Mcp(docs:*)'], deny: ['Mcp(docs:delete)'] };
  source.configuration.tools = [{ name: 'docs', selection: { dialect: 'exact', allow: null, deny: [] } }];
  assert.equal(sourcePolicy(source, boxes, ['mcp:registered/delete']).blockers[0].code, 'policy_mapping');
  source.configuration.tools[0].selection.deny.push('delete');
  const result = sourcePolicy(source, boxes, ['mcp:registered/read']);
  assert.equal(result.blockers, undefined);
  assert.equal(result.toolSettings.read.permission, 'ask');
  assert.equal(result.toolSettings['mcp:registered/read'].permission, 'ask');
});
for (const runtime of ['claude-code', 'pi']) test(`a read-only ${runtime} allowlist never gets shell or write through generic defaults`, () => {
  const source = snapshot(runtime, ['file_read', 'image_read', 'session_end']);
  source.configuration.permissions.tools = runtime === 'pi' ? ['read'] : ['Read'];
  const resolved = sourcePolicy(source, boxes, []);
  assert.equal(resolved.blockers, undefined, JSON.stringify(resolved));
  assert.deepEqual(resolved.tools, ['read']);
});
test('source search and user input map to actual host tools without adding file mutation', () => {
  const source = snapshot('claude-code', ['web_search', 'web_fetch', 'user_input', 'session_end']);
  source.configuration.permissions.tools = ['WebSearch', 'WebFetch', 'AskUserQuestion'];
  const resolved = sourcePolicy(source, boxes, []);
  assert.equal(resolved.blockers, undefined, JSON.stringify(resolved));
  assert.deepEqual(resolved.tools, ['ask_person', 'web_fetch', 'web_search']);
});
test('file-search-only cannot gain a write-capable shell as an alleged equivalent', () => {
  assert.equal(sourcePolicy(snapshot('claude-code', ['file_search']), boxes, []).blockers[0].code, 'native_capability');
});

for (const capability of ['planning', 'context_management', 'feedback']) test(`native ${capability} operations need actual managed equivalents`, () => {
  assert.equal(sourcePolicy(snapshot('codex', [capability]), boxes, []).blockers[0].code, 'native_capability');
});

for (const [runtime, thinking] of [['codex', 'max'], ['codex', 'ultra'], ['pi', 'high'], ['opencode', undefined], ['goose', 'medium']]) test(`an exact ${runtime} source model and ${thinking ?? 'default'} effort outside the picker use the registered route and actual catalog`, async () => {
  const { destinationPreparation } = await import('../dist/source-sync/destination.js');
  const deps = destinationPreparation({}, 'source-agent', { env: () => ({ OPENAI_API_KEY: 'fake-test-key', ANTHROPIC_API_KEY: 'fake-test-key' }), boxes: () => boxes,
    projectExecution: async () => ({ storage: 'local', isolation: 'process' }), check: async () => ({ warnings: [], stamp: {} }) });
  const source = snapshot(runtime); source.configuration.model = runtime === 'goose' ? 'anthropic/claude-sonnet-5-5' : runtime === 'codex' ? 'gpt-5.5' : 'openai/gpt-5.5';
  if (thinking !== undefined) source.configuration.thinking = thinking;
  const result = await deps.model(source);
  assert.equal(result.blockers, undefined, JSON.stringify(result));
  assert.equal(result.model, runtime === 'goose' ? 'anthropic/claude-sonnet-5-5' : 'openai/gpt-5.5'); assert.equal(result.sourceModel, source.configuration.model);
  assert.equal(result.harness, runtime); assert.equal(result.thinking, thinking);
  source.configuration.model = 'gpt-nonexistent-fixture';
  assert.ok((await deps.model(source)).blockers?.length, 'ordinary catalog still refuses unknown exact IDs');
});

test('Move refuses local project mode rewriting before destination preparation', async () => {
  const { destinationPreparation } = await import('../dist/source-sync/destination.js');
  let execution = { storage: 'local', isolation: 'uid' }, checked = 0;
  const deps = destinationPreparation({}, 'source-agent', { env: () => ({}), boxes: () => boxes,
    projectExecution: async () => { checked++; return execution; }, check: async () => ({ warnings: [], stamp: {} }) });
  assert.equal((await deps.policy(snapshot(), [])).blockers?.[0]?.code, 'project_mode_fidelity');
  execution = { storage: 'local', isolation: 'process' };
  assert.equal((await deps.policy(snapshot(), [])).blockers, undefined);
  execution = { storage: 'archil', isolation: 'uid' };
  assert.equal((await deps.policy(snapshot(), [])).blockers, undefined, 'the separate Archil project is outside local run-folder ownership changes');
  assert.equal(checked, 3, 'each preparation checks its current destination rather than caching a permissive answer');
});

test('a failed isolation probe is a named prerequisite, never a permissive display fallback', async () => {
  const { destinationPreparation } = await import('../dist/source-sync/destination.js');
  const deps = destinationPreparation({}, 'source-agent', { env: () => ({}), boxes: () => boxes,
    projectExecution: async () => { throw new Error('private probe diagnostic'); }, check: async () => ({ warnings: [], stamp: {} }) });
  const result = await deps.policy(snapshot(), []);
  assert.equal(result.blockers?.[0]?.code, 'project_mode_fidelity');
  assert.equal(JSON.stringify(result).includes('private probe diagnostic'), false);
});

for (const runtime of ['codex', 'claude-code', 'pi']) test(`${runtime} shell family keeps its permission through the ordinary tool-settings validator`, async () => {
  const { settingsIssues } = await import('../dist/tool-plane.js');
  const { permissionFrom, SHELL_FAMILY, SHELL_WATCHERS } = await import('../dist/tool-gate.js');
  const source = snapshot(runtime, ['shell', 'file_read', 'file_write']);
  if (runtime === 'codex') {
    const resolved = sourceNativeTools({ runtime, version: '0.172.0', model: 'gpt-5.5', mcp: false, permissions: source.configuration.permissions,
      config: { agents: { enabled: false }, features: { apps: false, plugins: false, image_generation: false, goals: false }, cloud: { skills: { enabled: false } }, tools: { experimental_request_user_input: { enabled: false } } },
      modelCache: { client_version: '0.172.0', identity: 'fixture-account', models: [{ slug: 'gpt-5.5', shell_type: 'unified_exec', apply_patch_tool_type: 'freeform', multi_agent_version: null, use_responses_lite: false, experimental_supported_tools: [] }] } });
    assert.deepEqual(resolved.blockers, []);
    source.configuration.native_tools = resolved.tools;
  }
  const resolved = sourcePolicy(source, boxes, []);
  assert.equal(resolved.blockers, undefined);
  assert.deepEqual(settingsIssues(resolved.toolSettings, 'definition.tool_settings', 'agent'), [], 'the ordinary save/prepare validator accepts every emitted setting');
  for (const name of Object.keys(SHELL_FAMILY)) {
    assert.ok(resolved.tools.includes(name));
    assert.equal(permissionFrom(name, {}, resolved.toolSettings, resolved.approvals).permission,
      runtime !== 'claude-code' || SHELL_WATCHERS.has(name) ? 'allow' : 'ask');
  }
  assert.equal(Object.keys(resolved.toolSettings).filter(name => name.startsWith('bash')).length, 1);
});

for (const failure of [null, 'before-commit', 'after-commit']) test(`a moved connection stays non-ready until refresh completes and handles ${failure ?? 'success'}`, async t => {
  const { storeOn, agentWithRevision } = await import('./store-helpers.mjs');
  const { store } = await storeOn(t); await agentWithRevision(store);
  const source = { name: 'docs', transport: 'http', url: 'https://tools.example.invalid/mcp', credentials: [], selection: { dialect: 'exact', allow: null, deny: [] }, resources: [] };
  for (const name of ['old', 'new']) await store.mcp.put({ name, url: source.url, auth: 'none', sealed: null, tools: [mcpTool('read')] });
  const snapshot = { configuration: { tools: [source] } };
  await bindSourceTool(store, 'agent-1', source, 'old');
  const operation = bindSourceTool(store, 'agent-1', source, 'new', undefined, false, async () => {
    const selected = (await sourceToolConnections(store, 'agent-1', snapshot))[0];
    assert.equal(selected.ready, false, 'a staged account must not be advertised before its managed revision');
    if (failure === 'before-commit') throw new Error('destination refused');
    await store.agents.addRevision({ agentId: 'agent-1', id: 'new-destination', kind: 'agentic', ifCurrent: 'rev-1', body: { instructions: 'Managed.', tools: ['mcp:new/read'] } });
    if (failure === 'after-commit') throw new Error('acknowledgement lost');
  });
  if (failure) await assert.rejects(operation, failure === 'before-commit' ? /destination refused/ : /acknowledgement lost/); else await operation;
  const selected = (await sourceToolConnections(store, 'agent-1', snapshot))[0];
  assert.equal(selected.ready, failure !== 'after-commit');
  assert.equal(selected.selected, failure === 'before-commit' ? 'old' : failure === 'after-commit' ? undefined : 'new');
  if (failure === 'after-commit') {
    await bindSourceTool(store, 'agent-1', source, 'new', undefined, false, async () => {});
    assert.equal((await sourceToolConnections(store, 'agent-1', snapshot))[0].selected, 'new', 'retry finishes the committed destination');
  }
});
