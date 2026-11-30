import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readFile, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { sourceSnapshotsFolder } from '../dist/workspace/paths.js';
import { sourceKey } from '../dist/source-sync/registry.js';
import { serve, client, agent, call, cookieOf, asOwner, withEnv, scratch } from './support.mjs';
import { KEY as MONID_FIXTURE_KEY } from './fixtures/faux-monid.mjs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { commitWrites } from '@earendil-works/pi-durable/testing';
import { sourceSnapshotDigest } from '../dist/native/source-snapshot-types.js';
import { mcpSourceKey, storedSource } from '../dist/mcp-sources.js';
import { composioMadeKey, storedMade } from '../dist/composio-made.js';
import { readToolSelection, toolSelectionDigest } from '../dist/source-sync/tool-selection.js';

const target = { runtime: 'codex', machine_id: 'fixture-machine', project: '/fixture/project', selector: { kind: 'project' },
  version: 'fixture', model: null, fingerprint: 'a'.repeat(64), configuration: [], skills: [], mcp_servers: [], connected: true,
  state: 'ready', issues: [], capabilities: { launch: true, learning: true, workflows: false, approval: 'unavailable', usage: true } };
const snapshot = (runtime = target.runtime) => {
  const value = { version: 1, complete: true, source: { runtime, machine_id: target.machine_id, project: target.project, selector: target.selector },
    entries: [], blobs: {}, instructions: { text: 'Keep the existing project.', layers: [] }, skills: [],
    configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  return { ...value, digest: sourceSnapshotDigest(value) };
};
async function connected(t, configSync = true, deploymentRuntime, options = {}) {
  const s = await serve(t, { runner: false, ...options });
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

for (const deploymentRuntime of [undefined, 'claude-code', 'codex', 'pi', 'opencode', 'goose', 'cursor', 'antigravity']) test(`${deploymentRuntime ?? 'native'} sync HTTP requires a source grant and complete bytes; pending deployment cannot run or lose its binding`, async t => {
  const s = await connected(t, true, deploymentRuntime);
  if (deploymentRuntime) {
    const capability = (await s.api('GET', '/capabilities')).body.source_deployment;
    assert.deepEqual(capability.runtimes, ['claude-code', 'codex', 'pi', 'opencode', 'goose', 'cursor', 'antigravity']);
    assert.equal(capability.version, 1);
    assert.deepEqual(capability.scopes, ['setup']);
    assert.deepEqual(capability.repository, { version: 1, provider: 'github', access: 'read' });
    assert.ok(capability.native_exclusions.includes('planning'), 'the public CLI must be able to preflight a reviewed native exclusion');
    const agentPath = `/agents/${s.agent}`;
    assert.equal((await s.api('GET', agentPath)).body.definition.native, undefined);
    const pending = await s.api('POST', `${agentPath}/runs`, { input: { content: 'Start before upload.' } });
    assert.equal(pending.status, 409, JSON.stringify(pending.body));
    assert.equal(pending.body.error.code, 'agent_not_runnable');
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
  withEnv(t, { OPENAI_API_KEY: 'fake-test-key' });
  const s = await connected(t, true, 'codex');
  const grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = snapshot();
  snap.configuration.model = 'gpt-5.5';
  snap.configuration.native_tools = { version: '0.172.0', complete: true, source: 'versioned-runtime', capabilities: ['file_read', 'subagents'], disabled: [] };
  snap.configuration.tools = [{ name: 'docs', transport: 'http', url: 'https://docs.example.invalid/mcp', credentials: [], selection: { dialect: 'exact', allow: [], deny: [] }, resources: [] }];
  snap.digest = sourceSnapshotDigest(snap);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap })).status, 200);
  const path = `/agents/${s.agent}/source/tools`;
  const stale = await s.api('POST', path, { tool: 'docs', server: 'destination', snapshot: 'f'.repeat(64) });
  assert.equal(stale.status, 412, JSON.stringify(stale.body));
  await s.store.mcp.put({ name: 'destination', url: 'https://proxy.example.invalid/route/owned', auth: 'per_run', tools: [], sealed: null });
  const row = await s.store.mcp.server('destination');
  const state = await s.api('GET', `/agents/${s.agent}/source`);
  assert.equal(state.body.blockers[0].code, 'native_capability', 'an unbound MCP connection cannot hide an unsupported native capability');
  assert.match(state.body.blockers[0].message, /subagents/);
  assert.equal(state.body.tool_connections[0].ready, false);
  assert.deepEqual(state.body.tool_connections[0].requirement, snap.configuration.tools[0]);
  assert.match(state.body.tool_connections[0].requirement_digest, /^[a-f0-9]{64}$/);
  const body = { tool: 'docs', server: 'destination', snapshot: snap.digest,
    equivalent: { source_url: snap.configuration.tools[0].url, requirement_digest: state.body.tool_connections[0].requirement_digest,
      endpoint_fingerprint: (await s.api('GET', '/settings/mcp-servers/destination')).body.endpoint_fingerprint } };
  assert.match(body.equivalent.endpoint_fingerprint, /^[A-Za-z0-9_-]{43}$/);
  const forbidden = await s.api('POST', path, body);
  assert.equal(forbidden.status, 403, 'a server token cannot attest a connection saved by the console owner');
  assert.equal((await s.worker('POST', path, body)).status, 401, 'source connector credentials never choose destination accounts');
  await s.store.settings.put(mcpSourceKey(row.name), storedSource({ source: 'url', toolkit: null }, row, false, true));
  const { endpoint_fingerprint: _, ...missingFingerprint } = body.equivalent;
  assert.equal((await s.api('POST', path, { ...body, equivalent: missingFingerprint })).status, 422);
  assert.equal((await s.api('POST', path, { ...body, equivalent: { ...body.equivalent, endpoint_fingerprint: 'x'.repeat(43) } })).status, 412);
  await s.store.mcp.put({ ...row, url: 'https://proxy.example.invalid/route/changed' });
  const raced = await s.api('POST', path, body);
  assert.equal(raced.status, 412, JSON.stringify(raced.body));
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.tool_connections[0].ready, false, 'a changed endpoint cannot acquire a ready binding');
  body.equivalent.endpoint_fingerprint = (await s.api('GET', '/settings/mcp-servers/destination')).body.endpoint_fingerprint;
  const bound = await s.api('POST', path, body);
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.equal(bound.body.tool_connections[0].ready, true);
  assert.equal(bound.body.state, 'needs_attention');
  assert.equal(bound.body.blockers[0].code, 'native_capability', 'connecting MCP cannot make unsupported source policy ready');
  await s.store.mcp.put({ ...row, url: 'https://proxy.example.invalid/route/changed-again' });
  assert.equal((await s.api('POST', path, body)).status, 412);
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.tool_connections[0].ready, false, 'a raced replacement never reports a ready connection');
  body.equivalent.endpoint_fingerprint = (await s.api('GET', '/settings/mcp-servers/destination')).body.endpoint_fingerprint;
  assert.equal((await s.api('POST', path, body)).status, 200);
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


test('draft tool choices require current snapshot and revision, preserve inherited pools, and never activate the source', async t => {
  withEnv(t, { MONID_API_KEY: MONID_FIXTURE_KEY });
  const s = await connected(t, true, 'codex', { fauxMonid: new URL('./fixtures/faux-monid.mjs', import.meta.url).pathname }), grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = { ...snapshot(), scope: 'setup' };
  snap.configuration.tools = [{ name: 'docs', transport: 'http', url: 'https://docs.example.invalid/mcp', credentials: ['docs-account'], selection: { dialect: 'exact', allow: null, deny: [] }, resources: [] }];
  snap.digest = sourceSnapshotDigest(snap);
  await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap });
  const revision = (await s.store.agents.get(s.agent)).currentRevision, path = `/agents/${s.agent}/source/tool-selection`;
  const body = { snapshot: snap.digest, revision, source_tools: [{ name: 'docs', selected: true }], added_tools: [] };
  assert.equal((await s.worker('PUT', path, body)).status, 401);
  assert.equal((await s.api('PUT', path, { ...body, revision: 'stale' })).status, 412);
  const inherited = await s.api('PUT', path, body);
  assert.equal(inherited.status, 200, JSON.stringify(inherited.body));
  assert.deepEqual(inherited.body.tool_selection.source_tools, [{ name: 'docs', selected: true }]);
  assert.equal(inherited.body.tool_connections.length, 1);
  assert.notEqual(inherited.body.tool_selection.revision, revision, 'pending choices also advance the revision CAS token');
  assert.equal((await s.api('PUT', path, body)).status, 412, 'a stale pending edit cannot overwrite a newer choice');
  const disabled = await s.api('PUT', path, { ...body, revision: inherited.body.tool_selection.revision, source_tools: [{ name: 'docs', selected: true, tools: [] }] });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.deepEqual(disabled.body.tool_selection.source_tools, [{ name: 'docs', selected: false }]);
  assert.deepEqual(disabled.body.tool_connections, []);
  assert.equal(disabled.body.moved, false);
  assert.equal((await s.store.agents.revision(disabled.body.tool_selection.revision)).body.sourceDeployment.target_id, 'project');
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.snapshot, snap.digest);
  const catalogue = { ...body, revision: disabled.body.tool_selection.revision, source_tools: [{ name: 'docs', selected: false }], added_tools: ['monid:apollo/news_articles/search'], catalog_digest: 'e'.repeat(64) };
  assert.equal((await s.api('PUT', path, { ...catalogue, added_tools: ['monid:apollo/not-listed'] })).status, 422);
  assert.equal((await s.store.agents.get(s.agent)).currentRevision, catalogue.revision);
  const added = await s.api('PUT', path, catalogue);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.tool_selection.added_tools, catalogue.added_tools);
  assert.equal(added.body.tool_selection.catalog_digest, catalogue.catalog_digest);
  assert.equal(added.body.moved, false);
  const retry = await s.api('PUT', path, { ...catalogue, revision: added.body.tool_selection.revision });
  assert.equal(retry.body.tool_selection.revision, added.body.tool_selection.revision);
  const newer = structuredClone(snap); newer.configuration.tools.push({ ...newer.configuration.tools[0], name: 'new-source' }); newer.digest = sourceSnapshotDigest(newer);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 1, snapshot: newer })).status, 200);
  const review = (await s.api('GET', `/agents/${s.agent}/source`)).body;
  assert.equal(review.state, 'needs_attention');
  assert.equal(review.tool_selection.snapshot, newer.digest);
  assert.deepEqual(review.tool_selection.source_tools, [{ name: 'docs', selected: false }, { name: 'new-source', selected: true }]);
  assert.deepEqual(review.tool_selection.added_tools, catalogue.added_tools);
});

test('destination native omissions preserve an uploaded setup and existing tool choices under revision CAS', async t => {
  withEnv(t, { OPENAI_API_KEY: 'fake-test-key' });
  const s = await connected(t, true, 'codex'), grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = { ...snapshot(), scope: 'setup' };
  snap.configuration.model = 'gpt-5.5';
  snap.configuration.native_tools = { version: '0.172.0', complete: true, source: 'versioned-runtime', capabilities: ['file_read', 'subagents'], disabled: [] };
  snap.configuration.tools = [{ name: 'docs', transport: 'http', url: 'https://docs.example.invalid/mcp', credentials: [], selection: { dialect: 'exact', allow: null, deny: [] }, resources: [] }];
  const bytes = Buffer.from('---\nname: inspect\ndescription: Inspect the supplied input.\n---\nKeep these exact authored bytes.\n'), sha = createHash('sha256').update(bytes).digest('hex');
  snap.entries = [{ path: 'skills/inspect/SKILL.md', role: 'skill', type: 'file', mode: 0o644, bytes: bytes.length, sha256: sha }];
  snap.blobs = { [sha]: bytes.toString('base64') };
  snap.skills = [{ name: 'inspect', path: 'skills/inspect', source: '/fixture/skills/inspect' }];
  snap.digest = sourceSnapshotDigest(snap);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap })).status, 200);
  const path = `/agents/${s.agent}/source/native-exclusions`, initial = (await s.api('GET', `/agents/${s.agent}/source`)).body;
  const manifestPath = join(sourceSnapshotsFolder(s.data, s.agent), 'manifests', `${snap.digest}.json`), originalManifest = await readFile(manifestPath);
  assert.deepEqual((await s.api('GET', '/capabilities')).body.source_deployment.destination_native_exclusions, ['subagents']);
  const body = { snapshot: snap.digest, revision: initial.tool_selection.revision, native_exclusions: ['subagents'] };
  const original = structuredClone(await s.store.settings.get(sourceKey(s.agent)));
  const omitted = await s.api('PUT', path, body);
  assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
  assert.deepEqual(omitted.body.tool_selection.native_exclusions, ['subagents']);
  assert.notEqual(omitted.body.tool_selection.revision, body.revision);
  assert.equal(omitted.body.blockers[0].code, 'tool_connection', 'explicit native consent reveals the still-unbound MCP requirement without granting it');
  assert.deepEqual(await s.store.settings.get(sourceKey(s.agent)), original, 'source publication and immutable snapshot identity never change');
  const accepted = await readToolSelection(s.store, s.agent), digest = toolSelectionDigest(accepted);
  assert.equal((await s.api('PUT', path, body)).status, 412, 'an old revision cannot overwrite the accepted omission');
  assert.equal((await s.worker('PUT', path, { ...body, revision: omitted.body.tool_selection.revision })).status, 401);
  for (const native_exclusions of [['unknown'], ['subagents', 'subagents']])
    assert.equal((await s.api('PUT', path, { ...body, revision: omitted.body.tool_selection.revision, native_exclusions })).status, 422);
  const saved = await s.api('PUT', `/agents/${s.agent}/source/tool-selection`, { snapshot: snap.digest, revision: omitted.body.tool_selection.revision,
    source_tools: [{ name: 'docs', selected: true }], added_tools: [] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.tool_selection.native_exclusions, ['subagents'], 'an older Tools client cannot silently restore native capabilities');
  assert.equal(toolSelectionDigest(await readToolSelection(s.store, s.agent)), digest);
  const cleared = await s.api('PUT', path, { ...body, revision: saved.body.tool_selection.revision, native_exclusions: [] });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.tool_selection.native_exclusions, undefined);
  assert.equal(cleared.body.blockers[0].code, 'native_capability');
  assert.notEqual(toolSelectionDigest(await readToolSelection(s.store, s.agent)), digest);
  assert.deepEqual(await s.store.settings.get(sourceKey(s.agent)), original);
  assert.deepEqual(await readFile(manifestPath), originalManifest);
  assert.deepEqual(await readFile(join(sourceSnapshotsFolder(s.data, s.agent), 'blobs', sha)), bytes);
  const reapplied = await s.api('PUT', path, { ...body, revision: cleared.body.tool_selection.revision });
  assert.equal(reapplied.status, 200, JSON.stringify(reapplied.body));
  const newer = structuredClone(snap); newer.instructions.text += 'Updated source.'; newer.digest = sourceSnapshotDigest(newer);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 1, snapshot: newer })).status, 200);
  const review = (await s.api('GET', `/agents/${s.agent}/source`)).body;
  assert.equal(review.tool_selection.native_exclusions, undefined, 'a new snapshot does not inherit accepted native consent');
  assert.equal((await s.api('PUT', path, { ...body, snapshot: newer.digest, revision: review.tool_selection.revision })).status, 409, 'review stale tool choices before changing native consent');
  const reviewed = await s.api('PUT', `/agents/${s.agent}/source/tool-selection`, { snapshot: newer.digest, revision: review.tool_selection.revision,
    source_tools: [{ name: 'docs', selected: true }], added_tools: [], catalog_digest: 'e'.repeat(64) });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  assert.equal(reviewed.body.tool_selection.native_exclusions, undefined);
  const native = await s.api('PUT', path, { ...body, snapshot: newer.digest, revision: reviewed.body.tool_selection.revision });
  assert.equal(native.status, 200, JSON.stringify(native.body));
  assert.equal(native.body.tool_selection.catalog_digest, 'e'.repeat(64), 'a native-only edit retains broker catalogue identity');
  const beforeActive = await readToolSelection(s.store, s.agent);
  await s.store.runs.create({ id: 'active-native-choice', agentId: s.agent, revisionId: native.body.tool_selection.revision });
  assert.equal((await s.api('PUT', path, { ...body, snapshot: newer.digest, revision: native.body.tool_selection.revision, native_exclusions: [] })).status, 409);
  assert.deepEqual(await readToolSelection(s.store, s.agent), beforeActive, 'a running agent cannot partially publish a native omission change');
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
  const pendingRevision = (await s.store.agents.get(s.agent)).currentRevision;
  assert.notEqual(pendingRevision, revision, 'a draft repository choice advances the reviewed revision');
  assert.equal((await s.api('POST', path, { ...reviewed, remove: true })).status, 412, 'an older draft cannot replace the pending choice');
  reviewed.revision = pendingRevision;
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
  const boundRevision = (await s.store.agents.get(s.agent)).currentRevision;
  assert.notEqual(boundRevision, pendingRevision);
  assert.equal((await s.api('POST', path, { ...choice, repo: 'other' })).status, 412, 'an older tab cannot replace the reviewed repository');
  reviewed.revision = boundRevision; choice.revision = boundRevision;
  const changed = structuredClone(row); changed.tools[0].input_schema.properties.url = { type: 'string' };
  await s.store.mcp.put(changed);
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.repository.state, 'needs_attention');
  assert.equal((await s.api('POST', path, choice)).status, 422);
  const removed = await s.api('POST', path, { ...reviewed, remove: true });
  assert.equal(removed.status, 200); assert.equal(removed.body.repository, undefined);
  assert.equal(removed.body.snapshot, snap.digest);
  assert.notEqual((await s.store.agents.get(s.agent)).currentRevision, boundRevision);
  assert.equal((await s.api('POST', path, { ...reviewed, pending: true })).status, 412, 'an older tab cannot undo disconnect');
  const { configurationDigest } = await import('../dist/source-sync/registry.js');
  const source = await s.store.settings.get(sourceKey(s.agent));
  const managedBody = { instructions: 'Managed setup.', tools: ['read'], skills: {}, harness: 'codex', learning: false };
  await s.store.agents.addRevision({ agentId: s.agent, id: 'managed-repository', kind: 'agentic', ifCurrent: (await s.store.agents.get(s.agent)).currentRevision,
    body: { ...managedBody, sourceSync: { id: source.id, snapshot: snap.digest, project: 'd'.repeat(64), configuration: configurationDigest(managedBody) } } });
  reviewed.revision = 'managed-repository';
  assert.equal((await s.api('POST', path, { ...reviewed, pending: true })).status, 200);
  const pendingManaged = (await s.store.agents.get(s.agent)).currentRevision;
  assert.notEqual(pendingManaged, reviewed.revision, 'a moved setup also fences older tabs when repository choice becomes pending');
  assert.deepEqual((await s.store.agents.revision(pendingManaged)).body, (await s.store.agents.revision(reviewed.revision)).body, 'pending adds no executable grant or changes to the saved project');
  assert.equal((await s.api('POST', path, { ...reviewed, remove: true })).status, 412);
  assert.equal((await s.api('POST', `/agents/${s.agent}/runs`, { input: { content: 'Do not start with a pending repository.' } })).status, 409);
});


test('only the owner or operator can restore an accepted setup cache, retaining pending setup and all source metadata', async t => {
  const s = await connected(t, true, 'codex'), path = `/agents/${s.agent}/source/restore`;
  const grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = { ...snapshot(), scope: 'setup' }; snap.digest = sourceSnapshotDigest(snap);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap })).status, 200);
  const original = await s.store.settings.get(sourceKey(s.agent)), agentBefore = await s.store.agents.get(s.agent);
  const folder = sourceSnapshotsFolder(s.data, s.agent), manifest = join(folder, 'manifests', `${snap.digest}.json`);
  await rm(folder, { recursive: true });
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.blockers[0].code, 'snapshot_missing');
  assert.equal((await s.worker('POST', path, { snapshot: snap })).status, 401);
  const launched = await call(s.port, { path: `/?launch=${s.launchCode}` });
  const cookie = await call(s.port, { method: 'POST', path: `/v2${path}`, headers: { 'content-type': 'application/json', cookie: cookieOf(launched), origin: `http://127.0.0.1:${s.port}` }, body: { snapshot: snap } });
  assert.equal(cookie.status, 403, 'a token-derived page cookie is not an operator credential');
  for (const extra of [{ scope: 'project' }, { source: { ...snap.source, project: '/foreign' } }, { instructions: { text: 'different', layers: [] } }]) {
    const bad = { ...snap, ...extra }; bad.digest = sourceSnapshotDigest(bad);
    assert.ok([403, 412, 422].includes((await s.api('POST', path, { snapshot: bad })).status));
  }
  const restored = await s.api('POST', path, { snapshot: snap });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(restored.body, { digest: snap.digest, scope: 'setup', restored: true });
  assert.equal((await s.api('GET', '/capabilities')).body.source_deployment.setup_restore, 1);
  assert.deepEqual(await s.store.settings.get(sourceKey(s.agent)), original);
  assert.deepEqual(await s.store.agents.get(s.agent), agentBefore);
  assert.equal((await s.api('GET', `/agents/${s.agent}/source`)).body.moved, false);
  assert.equal((await s.api('POST', path, { snapshot: snap })).status, 200);
  const bytes = await readFile(manifest); await writeFile(manifest, '{}');
  assert.equal((await s.api('POST', path, { snapshot: snap })).status, 422, 'corrupt retained content must never be silently replaced');
  assert.equal(await readFile(manifest, 'utf8'), '{}');
  await writeFile(manifest, bytes);
  const owned = await connected(t, true, 'codex', { accounts: true, openSetup: true });
  const ownedGrant = (await owned.worker('POST', `${owned.path}/grant`, {})).body;
  await owned.worker('POST', owned.path, { generation: ownedGrant.generation, sequence: 0, snapshot: snap });
  const made = await asOwner(owned)('POST', '/settings/api-keys', { name: 'integration' });
  assert.equal(made.status, 201);
  const keyed = client(owned.baseUrl, made.body.api_key), ownedPath = `/agents/${owned.agent}/source/restore`;
  assert.equal((await keyed('GET', `/agents/${owned.agent}/source`)).status, 200, 'the stored API key is recognized for ordinary reads');
  assert.equal((await keyed('POST', ownedPath, { snapshot: snap })).status, 403, 'an authenticated integration key cannot restore cache');
  assert.equal((await asOwner(owned)('POST', ownedPath, { snapshot: snap })).status, 200, 'the owner password session retains restore authority');
});

test('guarded saved-setup review returns its exact acknowledgment without publishing a pending checkpoint', async t => {
  const s = await connected(t, true, 'pi'), agentPath = `/agents/${s.agent}`;
  const grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = { ...snapshot('pi'), scope: 'setup' }; snap.digest = sourceSnapshotDigest(snap);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap })).status, 200);
  const record = await s.store.settings.get(sourceKey(s.agent));
  const binding = { id: record.id, snapshot: snap.digest, project: snap.digest, configuration: 'c'.repeat(64) };
  await s.store.agents.addRevision({ agentId: s.agent, id: 'reviewed-setup', kind: 'agentic', body: { instructions: 'Keep.', sourceSync: binding } });
  async function ended(id, checkpoint) {
    await s.store.runs.create({ id, agentId: s.agent, revisionId: 'reviewed-setup' }, { body: { input: { content: 'Read.' }, title: 'Read', place: { mode: 'runner' }, source_project: { version: 1, sourceId: record.id, baselineRevision: 'reviewed-setup', digest: snap.digest, receipt: 'd'.repeat(64) } } });
    const claim = await s.store.claim(id, 'fixture-runner', { leaseMs: 60000 }), journal = s.store.journal(claim);
    await commitWrites(journal, [{ type: 'conversation', value: { id: 1 } }], BACKGROUND_CONTEXT);
    const entry = await journal.mintId(); journal.stage({ run: { state: 'ended' }, effect: entry });
    await commitWrites(journal, [{ type: 'entry', value: { id: entry, conversationId: 1, kind: 'agentrun.end', data: { state: 'ended', projectCheckpoint: checkpoint } } }], BACKGROUND_CONTEXT);
    await journal.close(); return { run_id: id, entry_id: entry };
  }
  const receipt = await ended('review-failed', { version: 1, status: 'uncertain', sourceId: record.id, runId: 'review-failed', epoch: 1, reason: 'project_not_settled' });
  const path = `${agentPath}/source/project-review`, state = (await s.api('GET', `${agentPath}/source`)).body;
  assert.deepEqual(state.tool_connections, []);
  assert.equal(state.project_review.can_continue, true);
  assert.deepEqual(state.project_review.receipts, [receipt]);
  const body = { snapshot: snap.digest, current_project: snap.digest, revision: 'reviewed-setup', receipts: [receipt], request_id: randomUUID() };
  assert.equal((await s.worker('POST', path, body)).status, 401, 'a source upload credential has no customer recovery authority');
  assert.equal((await s.api('POST', path, { ...body, revision: 'stale' })).status, 412);
  const reviewed = await s.api('POST', path, body);
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  assert.deepEqual(reviewed.body.project_review.last_review, body);
  assert.deepEqual((await s.api('GET', `${agentPath}/source`)).body.project_review.last_review, body, 'a lost response has an exact positive read witness');
  assert.equal((await s.store.agents.get(s.agent)).currentRevision, body.revision);
  const { projectCandidate } = await import('../dist/source-sync/checkpoints.js');
  const candidate = projectCandidate({ sourceId: record.id, runId: 'pending-review', epoch: 1, baselineRevision: body.revision, baselineDigest: snap.digest, digest: 'f'.repeat(64) });
  const pending = await ended('pending-review', candidate);
  const refusal = await s.api('POST', path, { ...body, request_id: randomUUID(), receipts: [pending] });
  assert.equal(refusal.status, 412, JSON.stringify(refusal.body));
  assert.equal((await s.store.agents.get(s.agent)).currentRevision, body.revision);
  assert.equal(await s.store.agents.revision(candidate.revision), undefined, 'review never publishes a pending candidate');
  assert.deepEqual((await s.api('GET', `${agentPath}/source`)).body.project_review.last_review, body);
});

test('agent native credential authority is explicitly delegated: ordinary bearer, page cookie and scoped key cannot obtain it', async t => {
  const plain = await connected(t, true, 'pi');
  assert.equal((await plain.api('GET', '/capabilities')).body.source_deployment.harness_credentials, undefined);
  assert.equal((await plain.api('GET', `/agents/${plain.agent}/source/harness-credential`)).status, 403);
  await assert.rejects(serve(t, { runner: false, hostHarnessCredentials: true, accounts: true }), /requires accounts off/);
  const s = await connected(t, true, 'pi', { hostHarnessCredentials: true }), path = `/agents/${s.agent}/source/harness-credential`;
  assert.equal((await s.api('GET', '/capabilities')).body.source_deployment.harness_credentials, 1);
  const inlineRun = await s.api('POST', '/runs', {
    external: { source: 'host', kind: 'expert', id: 'inline-provider-free', version: 1 },
    definition: { name: 'Inline agent', instructions: 'Answer.', tools: [], skills: [] },
    input: { content: 'Explain setup.' },
  });
  assert.equal(inlineRun.status, 202, 'an inline agent without imported source state needs no native account');

  assert.equal((await s.api('GET', path)).status, 200);
  assert.equal((await s.worker('GET', path)).status, 401);
  const launched = await call(s.port, { path: `/?launch=${s.launchCode}` });
  const headers = { 'content-type': 'application/json', cookie: cookieOf(launched), origin: `http://127.0.0.1:${s.port}` };
  for (const [method, suffix] of [['GET', ''], ['PUT', ''], ['DELETE', ''], ['POST', '/verify']]) {
    const answer = await call(s.port, { method, path: `/v2${path}${suffix}`, headers: { ...headers, ...(method === 'GET' ? {} : { 'content-length': '2' }) }, ...(method === 'GET' ? {} : { body: {} }) });
    assert.equal(answer.status, 403, `${method} refuses a token-derived page cookie`);
  }
  const made = await asOwner(s)('POST', '/settings/api-keys', { name: 'integration' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const keyed = client(s.baseUrl, made.body.api_key);
  assert.equal((await keyed('GET', path)).status, 403, 'stored integration keys never become host-native authorities');
  assert.equal((await keyed('PUT', path, {})).status, 403);
  const account = `/native-provider/accounts/${randomUUID()}`;
  assert.equal((await plain.api('GET', '/native-provider/accounts?workspace_id=team:example')).status, 403);
  assert.equal((await s.api('GET', '/capabilities')).body.source_deployment.harness_accounts, 1);
  for (const [method, route] of [['GET', '/native-provider/accounts?workspace_id=team:example'], ['GET', `${account}?workspace_id=team:example`], ['PUT', account], ['DELETE', account], ['POST', `${account}/verify`], ['PUT', `/agents/${s.agent}/source/harness-account`], ['DELETE', `/agents/${s.agent}/source/harness-account`]]) {
    assert.equal((await keyed(method, route, method === 'GET' ? undefined : {})).status, 403, 'scoped keys cannot enumerate or grant shared provider accounts');
    assert.equal((await s.worker(method, route, method === 'GET' ? undefined : {})).status, 401, 'connectors have no account authority');
    const answer = await call(s.port, { method, path: `/v2${route}`, headers: { ...headers, ...(method === 'GET' ? {} : { 'content-length': '2' }) }, ...(method === 'GET' ? {} : { body: {} }) });
    assert.equal(answer.status, 403, 'a token-derived page cookie cannot manage shared accounts');
  }
});


for (const shared of [false, true]) test(`a delegated host saves ${shared ? 'and explicitly binds a shared account' : 'a draft native key'} without provider work; exact CAS, write-only status, revoke and missing-cache recovery hold`, { skip: !process.env.AGENTRUN_TEST_CURSOR && 'set AGENTRUN_TEST_CURSOR to the pinned Cursor installation', timeout: 120_000 }, async t => {
  const fixture = await scratch(t), bin = join(fixture, 'bin'), state = join(fixture, 'docker');
  await mkdir(bin); await mkdir(state);
  const fake = new URL('./fixtures/fake-docker.mjs', import.meta.url).pathname;
  await writeFile(join(bin, 'docker'), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${fake}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { AGENTRUN_RUN_USER: 'same', AGENTRUN_BOXES: 'docker', PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state }, ['AGENTRUN_BOX_ALLOW', 'AGENTRUN_DOCKER_IMAGE']);
  const s = await connected(t, true, 'cursor', { hostHarnessCredentials: true }), path = `/agents/${s.agent}/source/harness-credential`;
  await mkdir(join(s.data, 'harnesses'), { recursive: true });
  await symlink(process.env.AGENTRUN_TEST_CURSOR, join(s.data, 'harnesses', 'cursor'));
  const grant = (await s.worker('POST', `${s.path}/grant`, {})).body;
  const snap = { ...snapshot('cursor'), scope: 'setup' };
  snap.configuration.model = 'auto'; snap.configuration.permissions = { dialect: 'cursor', allow: [], deny: [] };
  snap.configuration.native_tools = { version: '2026.05.10-14a2f16', complete: true, source: 'versioned-runtime', capabilities: ['file_read'], disabled: [] };
  snap.digest = sourceSnapshotDigest(snap);
  assert.equal((await s.worker('POST', s.path, { generation: grant.generation, sequence: 0, snapshot: snap })).status, 200);
  const before = (await s.api('GET', path)).body;
  assert.equal(before.harness_credential.state, 'missing', JSON.stringify(before));
  const body = { snapshot: snap.digest, revision: before.harness_credential.revision, expected_binding_id: null, expected_generation: null,
    request_id: randomUUID(), key: 'agent-native-example-only-credential', accept_external_provider_billing: true };
  const accountId = randomUUID(), workspace_id = 'team:example', accountPath = `/native-provider/accounts/${accountId}`;
  if (shared) {
    const account = await s.api('PUT', accountPath, { workspace_id, runtime: 'cursor', label: 'Native account', expected_generation: null, request_id: randomUUID(), key: body.key, accept_external_provider_billing: true });
    assert.equal(account.status, 200, JSON.stringify(account.body));
    assert.deepEqual(account.body.bindings, [], 'saving an account authorizes no agent');
    assert.equal((await s.api('GET', path)).body.harness_credential.state, 'missing');
    assert.equal((await s.api('GET', `${accountPath}?workspace_id=team:foreign`)).status, 412);
  }
  const savePath = shared ? `/agents/${s.agent}/source/harness-account` : path;
  const { key: _secret, ...withoutKey } = body;
  const saveBody = shared ? { ...withoutKey, workspace_id, account_id: accountId, account_generation: 1 } : body;
  const first = await s.api('PUT', savePath, saveBody);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.harness_credential.state, 'configured');
  assert.equal(first.body.moved, false, 'key storage never activates or starts an agent');
  assert.ok(!JSON.stringify(first.body).includes(body.key));
  assert.equal((await s.api('PUT', savePath, saveBody)).body.harness_credential.generation, 1, 'same explicit request is idempotent');
  assert.equal((await s.api('PUT', savePath, { ...saveBody, request_id: randomUUID() })).status, 412);
  assert.equal((await s.api('PUT', savePath, { ...saveBody, revision: 'stale' })).status, 412);
  const moved = await s.api('POST', `/agents/${s.agent}/source/move`, { snapshot: snap.digest });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const runs = `/agents/${s.agent}/runs`, input = { input: { content: 'Do not execute; the test runner is disabled.' } };
  assert.equal((await s.api('POST', runs, input)).status, 409, 'missing host carrier never falls back to an ambient key');
  const reference = { binding_id: first.body.harness_credential.binding_id, generation: 1, ...(shared ? { account_id: accountId, account_generation: 1 } : {}) };
  const started = await s.api('POST', runs, { ...input, harness_credential: reference }, { 'Idempotency-Key': 'native-once' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const launched = await s.store.runs.launch(started.body.run_id);
  assert.equal(launched.body.harness_credential.binding_id, reference.binding_id);
  assert.equal(launched.body.harness_credential.agentId, s.agent);
  assert.equal(launched.body.harness_credential.runId, started.body.run_id);
  assert.ok(launched.sealed, 'the private grant is sealed with the new run');
  assert.ok(!JSON.stringify(launched.body).includes(body.key));
  if (shared) {
    assert.equal(launched.body.harness_credential.workspace_id, workspace_id);
    const account = (await s.api('GET', `${accountPath}?workspace_id=${workspace_id}`)).body;
    assert.deepEqual(account.bindings, [{ agent_id: s.agent, binding_id: reference.binding_id, generation: 1, revoked: false }]);
    assert.equal((await s.store.sealedKeys.all()).filter(row => row.name.startsWith('native-provider-account:')).length, 1);
    const rotated = await s.api('PUT', accountPath, { workspace_id, runtime: 'cursor', label: 'Native account', expected_generation: 1, request_id: randomUUID(), key: body.key + '-new', accept_external_provider_billing: true });
    assert.equal(rotated.status, 200); assert.equal(rotated.body.generation, 2);
    assert.equal((await s.api('POST', runs, { ...input, harness_credential: reference })).status, 412, 'account CAS refuses an old grant before a new run');
  }
  const { key: _key, accept_external_provider_billing: _consent, ...revoke } = body;
  Object.assign(revoke, { revision: moved.body.source.harness_credential.revision, request_id: randomUUID(), expected_binding_id: first.body.harness_credential.binding_id, expected_generation: 1 });
  const removed = await s.api('DELETE', savePath, { ...revoke, ...(shared ? { workspace_id } : {}) });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.harness_credential.state, 'revoked');
  assert.equal(removed.body.harness_credential.generation, 2);
  if (!shared) assert.equal((await s.api('POST', `${path}/verify`, { ...revoke, expected_generation: 2, request_id: randomUUID(), accept_external_provider_billing: true })).status, 409, 'Cursor storage does not trigger an Antigravity paid check');
  assert.equal((await s.api('POST', runs, { ...input, harness_credential: reference })).status, 409, 'revoked generation refuses a new start');
  const lookup = await s.api('POST', runs, input, { 'Idempotency-Key': 'native-once' });
  assert.equal(lookup.status, 202, JSON.stringify(lookup.body)); assert.equal(lookup.body.run_id, started.body.run_id, 'a secret-free lost-send lookup can only recover the original accepted run');
  await rm(sourceSnapshotsFolder(s.data, s.agent), { recursive: true });
  const missing = await s.api('GET', `/agents/${s.agent}/source`);
  assert.equal(missing.status, 200);
  assert.ok(missing.body.blockers.some(blocker => blocker.code === 'snapshot_missing'), 'credential enrichment cannot hide the recoverable cache-missing signal');
});

