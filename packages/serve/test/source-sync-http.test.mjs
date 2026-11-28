import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { serve, client, agent } from './support.mjs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { commitWrites } from '@earendil-works/pi-durable/testing';
import { sourceSnapshotDigest } from '../dist/native/source-snapshot-types.js';
import { mcpSourceKey, storedSource } from '../dist/mcp-sources.js';
import { composioMadeKey, storedMade } from '../dist/composio-made.js';

const target = { runtime: 'codex', machine_id: 'fixture-machine', project: '/fixture/project', selector: { kind: 'project' },
  version: 'fixture', model: null, fingerprint: 'a'.repeat(64), configuration: [], skills: [], mcp_servers: [], connected: true,
  state: 'ready', issues: [], capabilities: { launch: true, learning: true, workflows: false, approval: 'unavailable', usage: true } };
const snapshot = (runtime = target.runtime) => {
  const value = { version: 1, complete: true, source: { runtime, machine_id: target.machine_id, project: target.project, selector: target.selector },
    entries: [], blobs: {}, instructions: { text: 'Keep the existing project.', layers: [] }, skills: [],
    configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  return { ...value, digest: sourceSnapshotDigest(value) };
};
async function connected(t, configSync = true, deploymentRuntime) {
  const s = await serve(t, { runner: false });
  const cap = { native_execution: !deploymentRuntime, history_import: false, config_sync: configSync };
  const enrolled = await s.api('POST', '/connectors/enrollment', { capabilities: cap });
  assert.equal(enrolled.status, 200);
  const registration = await client(s.baseUrl, enrolled.body.enrollment_token)('POST', '/connectors', {
    installation_id: 'source-installation', operation_id: 'register', capabilities: cap,
  });
  assert.equal(registration.status, 200, JSON.stringify(registration.body));
  const id = registration.body.connector.id, api = client(s.baseUrl, registration.body.credential);
  const imported = await api('POST', `/connectors/${id}/import`, { target_id: 'project',
    target: deploymentRuntime ? { ...target, runtime: deploymentRuntime, sync_only: true } : target,
    ...(deploymentRuntime ? { deployment: true } : {}) });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  return { ...s, worker: api, id, agent: imported.body.agent_id, path: `/connectors/${id}/targets/project/sync` };
}

for (const deploymentRuntime of [undefined, 'claude-code', 'codex', 'pi']) test(`${deploymentRuntime ?? 'native'} sync HTTP requires a source grant and complete bytes; pending deployment cannot run or lose its binding`, async t => {
  const s = await connected(t, true, deploymentRuntime);
  if (deploymentRuntime) {
    assert.deepEqual((await s.api('GET', '/capabilities')).body.source_deployment, { version: 1, runtimes: ['claude-code', 'codex', 'pi'], scopes: ['setup'], repository: { version: 1, provider: 'github', access: 'read' } });
    const agentPath = `/agents/${s.agent}`;
    assert.equal((await s.api('GET', agentPath)).body.definition.native, undefined);
    const pending = await s.api('POST', `${agentPath}/runs`, { input: { content: 'Start before upload.' } });
    assert.equal(pending.status, 409, JSON.stringify(pending.body));
    assert.match(pending.body.error.message, /complete.*deploy/i);
    assert.equal((await s.api('PUT', `${agentPath}/definition`, { definition: { instructions: 'Remove pending state.', tools: [] } })).status, 409);
    const pendingAgent = await s.store.agents.get(s.agent);
    assert.equal((await s.api('POST', `${agentPath}/current`, { revision: pendingAgent.currentRevision })).status, 409);
    assert.equal((await s.worker('POST', `/connectors/${s.id}/poll`, { worker_id: 'worker' })).status, 403);
    assert.equal((await s.worker('POST', `/connectors/${s.id}/targets/project/history`, { sessions: [] })).status, 403);
    assert.equal((await s.api('GET', `${agentPath}/source`)).body.connection.connector_id, s.id);
  }
  const grant = await s.worker('POST', `${s.path}/grant`, {});
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  assert.equal(grant.body.enabled, true);
  const body = { generation: grant.body.generation, sequence: 0, snapshot: deploymentRuntime ? { ...snapshot(deploymentRuntime), scope: 'setup' } : snapshot() };
  body.snapshot.digest = sourceSnapshotDigest(body.snapshot);
  const check = { ...body, snapshot: body.snapshot.digest };
  const beforeCheck = (await s.api('GET', `/agents/${s.agent}/source`)).body;
  assert.equal((await s.worker('POST', `${s.path}/check`, check)).status, 200);
  assert.deepEqual((await s.api('GET', `/agents/${s.agent}/source`)).body, beforeCheck, 'upload preflight cannot create a snapshot or advance its sequence');
  assert.equal((await s.worker('POST', `${s.path}/check`, { ...check, generation: 'stale' })).status, 403);
  assert.equal((await s.worker('POST', `${s.path}/check`, { ...check, snapshot: 'invalid' })).status, 422);
  const accepted = await s.worker('POST', s.path, body);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.snapshot, body.snapshot.digest);
  assert.equal((await s.worker('POST', s.path, body)).status, 200);
  assert.equal((await s.worker('POST', `${s.path}/check`, check)).status, 200, 'identical upload replay remains authorized');
  assert.equal((await s.worker('POST', `${s.path}/check`, { ...check, snapshot: 'f'.repeat(64) })).status, 412, 'same sequence cannot be reused for different bytes');
  const malformed = { ...body, snapshot: { ...body.snapshot, entries: [{ path: '../escape' }] } };
  assert.equal((await s.worker('POST', s.path, malformed)).status, 422, 'a matching replay digest cannot bypass byte/path validation');
  const state = await s.api('GET', `/agents/${s.agent}/source`);
  assert.equal(state.status, 200, JSON.stringify(state.body));
  assert.equal(state.body.state, 'needs_attention');
  assert.equal(state.body.scope, deploymentRuntime ? 'setup' : 'project');
  assert.equal(state.body.blockers[0].code, 'model_mapping', 'a missing effective source model must not become the host default');
  assert.equal((await s.api('POST', `/agents/${s.agent}/source/move`, { snapshot: 'f'.repeat(64) })).status, 412, 'a different reviewed snapshot refuses before destination preparation');
  assert.equal((await s.api('POST', `/agents/${s.agent}/source/move`, { snapshot: body.snapshot.digest })).status, 409, 'an exact reviewed snapshot reaches destination prerequisite checks');
  assert.equal((await s.api('POST', `/agents/${s.agent}/source/move`, { snapshot: 'invalid' })).status, 422);
  assert.equal((await s.api('POST', `/agents/${s.agent}/source/move`, {})).status, 409);
  if (!deploymentRuntime) assert.equal((await s.api('GET', `/agents/${s.agent}`)).body.definition.native.remote.connector_id, s.id);
  assert.equal((await s.worker('PATCH', `/agents/${s.agent}/source`, { enabled: false })).status, 401, 'source credential has no owner controls');
});

test('owner validates setup bytes before external storage without publishing or accepting legacy project uploads', async t => {
  const s = await connected(t, true, 'codex'), path = `/agents/${s.agent}/source/validate`;
  const snap = { ...snapshot(), scope: 'setup' };
  snap.exclusions = [{ kind: 'skill', name: createHash('sha256').update('/fixture/excluded').digest('hex'), source: '/fixture/excluded' }];
  snap.digest = sourceSnapshotDigest(snap);
  assert.equal((await s.worker('POST', path, { snapshot: snap })).status, 401, 'connector credentials cannot use owner validation');
  const before = (await s.api('GET', `/agents/${s.agent}/source`)).body;
  const checked = await s.api('POST', path, { snapshot: snap });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.deepEqual(checked.body, { digest: snap.digest, scope: 'setup', complete: true });
  assert.deepEqual((await s.api('GET', `/agents/${s.agent}/source`)).body, before, 'validation never publishes or grants source sync');
  for (const bad of [snapshot(), { ...snap, digest: '0'.repeat(64) }, { ...snap, complete: false },
    { ...snap, entries: [{ path: 'project/source.py', role: 'project' }] }]) {
    assert.equal((await s.api('POST', path, { snapshot: bad })).status, 422, 'legacy, incomplete and corrupt bytes cannot be stored as validated setup');
  }
});

test('a source failure preserves last complete snapshot and only a later successful sequence clears it', async t => {
  const s = await connected(t), grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = snapshot();
  await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap });
  const failed = await s.worker('POST', `${s.path}/status`, { generation: grant.generation, sequence: 1, code: 'source_changed' });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.snapshot, snap.digest);
  assert.equal(failed.body.attempt.code, 'source_changed');
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap })).status, 412);
  const recovered = await s.worker('POST', s.path, { generation: grant.generation, sequence: 2, snapshot: snap });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.attempt.code, undefined);
  assert.deepEqual(recovered.body.attempt.blockers, []);
});

test('source tool binding checks the reviewed snapshot and limits token attestation to token-owned per-run connections', async t => {
  const s = await connected(t, true, 'codex');
  const grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = snapshot();
  snap.configuration.tools = [{ name: 'docs', transport: 'http', url: 'https://docs.example.invalid/mcp', credentials: [], selection: { dialect: 'exact', allow: [], deny: [] }, resources: [] }];
  snap.digest = sourceSnapshotDigest(snap);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap })).status, 200);
  const path = `/agents/${s.agent}/source/tools`;
  const stale = await s.api('POST', path, { tool: 'docs', server: 'destination', snapshot: 'f'.repeat(64) });
  assert.equal(stale.status, 412, JSON.stringify(stale.body));
  await s.store.mcp.put({ name: 'destination', url: 'https://proxy.example.invalid/route/owned', auth: 'per_run', tools: [], sealed: null });
  const row = await s.store.mcp.server('destination');
  const state = await s.api('GET', `/agents/${s.agent}/source`);
  assert.deepEqual(state.body.tool_connections[0].requirement, snap.configuration.tools[0]);
  assert.match(state.body.tool_connections[0].requirement_digest, /^[a-f0-9]{64}$/);
  const body = { tool: 'docs', server: 'destination', snapshot: snap.digest,
    equivalent: { source_url: snap.configuration.tools[0].url, requirement_digest: state.body.tool_connections[0].requirement_digest } };
  const forbidden = await s.api('POST', path, body);
  assert.equal(forbidden.status, 403, 'a server token cannot attest a connection saved by the console owner');
  assert.equal((await s.worker('POST', path, body)).status, 401, 'source connector credentials never choose destination accounts');
  await s.store.settings.put(mcpSourceKey(row.name), storedSource({ source: 'url', toolkit: null }, row, false, true));
  const bound = await s.api('POST', path, body);
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.equal(bound.body.tool_connections[0].ready, true);
  await s.store.settings.put(mcpSourceKey(row.name), storedSource({ source: 'url', toolkit: null }, row));
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.tool_connections[0].ready, false, 'owner reclamation invalidates the token attestation');
});

test('owner pause and connector revocation cannot be undone by the source grant endpoint', async t => {
  const s = await connected(t), grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const paused = await s.api('PATCH', `/agents/${s.agent}/source`, { enabled: false });
  assert.equal(paused.status, 200);
  assert.equal((await s.worker('POST', `${s.path}/check`, { generation: grant.generation, sequence: 0, snapshot: snapshot().digest })).status, 403);
  assert.equal((await s.worker('POST', `${s.path}/grant`, {})).body.enabled, false);
  assert.equal((await s.worker('POST', `${s.path}/grant`, { source_consent: true })).status, 422);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snapshot() })).status, 403);
  await s.api('DELETE', `/connectors/${s.id}`);
  assert.equal((await s.worker('POST', `${s.path}/grant`, {})).status, 401);
  assert.equal((await s.api('PATCH', `/agents/${s.agent}/source`, { enabled: true })).status, 403);
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.state, 'paused');
});

test('legacy connector capabilities do not acquire project export authority', async t => {
  const s = await connected(t, false);
  assert.equal((await s.worker('POST', `${s.path}/grant`, {})).status, 403);
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.state, 'needs_connection');
});

test('a connector can revoke its own epoch and receives its successful revocation receipt', async t => {
  const s = await connected(t);
  const revoked = await s.worker('DELETE', `/connectors/${s.id}`);
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.connector.status, 'revoked');
  assert.equal((await s.worker('POST', `${s.path}/grant`, {})).status, 401);
});

test('an accepted HTTP run stays replayable after an uncertain project receipt blocks new runs', async t => {
  const s = await serve(t, { runner: false });
  assert.equal((await s.api('POST', '/agents', agent('project-retry'))).status, 201);
  const path = '/agents/project-retry/runs', input = { input: { content: 'Keep working.' } };
  const accepted = await s.api('POST', path, input, { 'Idempotency-Key': 'original' });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const runId = accepted.body.run_id, claim = await s.store.claim(runId, 'fixture', { leaseMs: 60_000 });
  const journal = s.store.journal(claim);
  await commitWrites(journal, [{ type: 'conversation', value: { id: 1 } }], BACKGROUND_CONTEXT);
  const entryId = await journal.mintId();
  journal.stage({ run: { state: 'ended' }, effect: entryId });
  await commitWrites(journal, [{ type: 'entry', value: { id: entryId, conversationId: 1, kind: 'agentrun.end', data: {
    state: 'ended', projectCheckpoint: { version: 1, status: 'uncertain', sourceId: 'a'.repeat(64), runId, epoch: 1, reason: 'project_capture_failed' },
  } } }], BACKGROUND_CONTEXT);
  await journal.close();
  const current = await s.store.agents.get('project-retry'), revision = await s.store.agents.revision(current.currentRevision);
  await s.store.agents.addRevision({ agentId: current.id, id: 'moved', kind: revision.kind, ifCurrent: current.currentRevision,
    body: { ...revision.body, sourceSync: { id: 'a'.repeat(64), snapshot: 'b'.repeat(64), project: 'b'.repeat(64), configuration: 'c'.repeat(64) } } });
  const replay = await s.api('POST', path, input, { 'Idempotency-Key': 'original' });
  assert.equal(replay.status, 202, JSON.stringify(replay.body));
  assert.equal(replay.body.run_id, runId, 'recovery returns the original admission without another dispatch');
  const next = await s.api('POST', path, input, { 'Idempotency-Key': 'next' });
  assert.equal(next.status, 409, JSON.stringify(next.body));
  assert.equal(next.body.error.code, 'agent_not_runnable');
  assert.equal(next.body.error.details.project_issues[0].run_id, runId);
});

test('a moved-source rebind refuses incomplete destination preparation and restores the prior account selection', async t => {
  const { configurationDigest, sourceKey } = await import('../dist/source-sync/registry.js');
  const s = await connected(t, true, 'codex'), grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = { ...snapshot(), scope: 'setup' };
  snap.exclusions = [{ kind: 'skill', name: createHash('sha256').update('/fixture/excluded').digest('hex'), source: '/fixture/excluded' }];
  snap.configuration.tools = [{ name: 'docs', transport: 'http', url: 'https://docs.example.invalid/mcp', credentials: [], selection: { dialect: 'exact', allow: null, deny: [] }, resources: [] }];
  snap.digest = sourceSnapshotDigest(snap);
  await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap });
  for (const name of ['old', 'new']) await s.store.mcp.put({ name, url: snap.configuration.tools[0].url, auth: 'none', tools: [{ name: 'read', input_schema: { type: 'object', properties: {} } }], sealed: null });
  const path = `/agents/${s.agent}/source/tools`;
  assert.equal((await s.api('POST', path, { tool: 'docs', server: 'old', snapshot: snap.digest })).status, 200);
  const row = await s.store.agents.get(s.agent), source = await s.store.settings.get(sourceKey(s.agent));
  const body = { instructions: 'Managed.', tools: ['mcp:old/read'], skills: {}, harness: 'codex', learning: false };
  await s.store.agents.addRevision({ agentId: s.agent, id: 'managed', kind: 'agentic', ifCurrent: row.currentRevision,
    body: { ...body, sourceSync: { id: source.id, snapshot: snap.digest, project: 'd'.repeat(64), configuration: configurationDigest(body) } } });
  const response = await s.api('POST', path, { tool: 'docs', server: 'new', snapshot: snap.digest });
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal((await s.store.agents.get(s.agent)).currentRevision, 'managed');
  const status = (await s.api('GET', `/agents/${s.agent}/source`)).body;
  assert.equal(status.tool_connections[0].selected, 'old');
  assert.equal(status.scope, 'setup'); assert.equal(status.current_project, 'd'.repeat(64));
  assert.deepEqual(status.exclusions, snap.exclusions, 'connected resume retains the reviewed skill selection without the source machine');
  assert.equal(status.current_snapshot, snap.digest, 'managed skill changes are visible separately from the imported setup identity');
  assert.deepEqual((await s.store.agents.revision('managed')).body.tools, ['mcp:old/read']);
  const { bindSourceTool } = await import('../dist/source-sync/destination.js');
  await assert.rejects(bindSourceTool(s.store, s.agent, snap.configuration.tools[0], 'new', undefined, false, async () => {
    const pending = (await s.api('GET', `/agents/${s.agent}/source`)).body;
    assert.equal(pending.tool_connections[0].ready, false);
    assert.equal(pending.state, 'needs_attention', 'self-hosted readiness must also fail closed during the staged binding');
    assert.equal(pending.blockers[0].code, 'tool_connection');
    throw new Error('fixture preparation refused');
  }), /fixture preparation refused/);
  await s.store.agents.addRevision({ agentId: s.agent, id: 'managed-edit', kind: 'agentic', ifCurrent: 'managed',
    body: { ...(await s.store.agents.revision('managed')).body, instructions: 'Keep this managed edit.' } });
  const conflict = await s.api('POST', path, { tool: 'docs', server: 'new', snapshot: snap.digest });
  assert.equal(conflict.status, 412, JSON.stringify(conflict.body));
  assert.equal((await s.store.agents.get(s.agent)).currentRevision, 'managed-edit');
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.tool_connections[0].selected, 'old');
});


test('API-only capability does not advertise source deployment routes that the profile refuses', async t => {
  const s = await serve(t, { apiOnly: true, runner: false });
  assert.equal((await s.api('GET', '/capabilities')).body.source_deployment, false);
  assert.equal((await s.api('POST', '/connectors/enrollment', {})).status, 404);
});


test('repository opt-in is separate from the snapshot, CAS-bound, and cannot use another account or a broader operation', async t => {
  const s = await connected(t, true, 'codex'), grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = { ...snapshot(), scope: 'setup' }; snap.digest = sourceSnapshotDigest(snap);
  await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap });
  const path = `/agents/${s.agent}/source/repository`, revision = (await s.store.agents.get(s.agent)).currentRevision;
  const reviewed = { snapshot: snap.digest, revision };
  assert.equal((await s.api('POST', path, { ...reviewed, pending: true })).status, 200);
  let status = (await s.api('GET', `/agents/${s.agent}/source`)).body;
  assert.equal(status.repository.state, 'pending');
  assert.equal(status.blockers[0].code, 'repository_connection');
  assert.equal((await s.api('POST', `/agents/${s.agent}/source/move`, { snapshot: snap.digest })).status, 409);
  const row = { name: 'repository', url: 'https://backend.composio.dev/mcp/fixture', auth: 'headers', sealed: null,
    tools: [{ name: 'GITHUB_GET_REPOSITORY_CONTENT', input_schema: { type: 'object', required: ['owner', 'repo', 'path'], properties: Object.fromEntries(['owner', 'repo', 'path', 'ref'].map(name => [name, { type: 'string' }])) } }, { name: 'GITHUB_DELETE_REPOSITORY', input_schema: { type: 'object', properties: {} } }] };
  await s.store.mcp.put(row); const saved = await s.store.mcp.server(row.name);
  await s.store.settings.put(composioMadeKey(row.name), storedMade({ user: 'per_run', auth_config: null, accounts: [], per_run: true, key_env: 'COMPOSIO_API_KEY' }, saved));
  await s.store.settings.put(mcpSourceKey(row.name), storedSource({ source: 'composio', toolkit: 'github' }, saved));
  const choice = { ...reviewed, server: row.name, owner: 'acme', repo: 'widgets', ref: 'a'.repeat(40) };
  assert.equal((await s.api('POST', path, choice)).status, 403);
  assert.equal((await s.worker('POST', path, choice)).status, 401);
  await s.store.settings.put(mcpSourceKey(row.name), storedSource({ source: 'composio', toolkit: 'github' }, saved, false, true));
  assert.equal((await s.api('POST', path, { ...choice, revision: 'stale' })).status, 412);
  assert.equal((await s.api('POST', path, { ...choice, snapshot: 'f'.repeat(64) })).status, 412);
  assert.equal((await s.api('POST', path, { ...choice, ref: 'main' })).status, 422);
  const bound = await s.api('POST', path, choice); assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual(bound.body.repository, { provider: 'github', access: 'read', state: 'ready', server: row.name, owner: 'acme', repo: 'widgets', ref: 'a'.repeat(40) });
  assert.equal(bound.body.snapshot, snap.digest);
  const changed = structuredClone(row); changed.tools[0].input_schema.properties.url = { type: 'string' };
  await s.store.mcp.put(changed);
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.repository.state, 'needs_attention');
  assert.equal((await s.api('POST', path, choice)).status, 422);
  const removed = await s.api('POST', path, { ...reviewed, remove: true });
  assert.equal(removed.status, 200); assert.equal(removed.body.repository, undefined);
  assert.equal(removed.body.snapshot, snap.digest);
});
