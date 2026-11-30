import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentWithRevision, storeOn } from './store-helpers.mjs';
import { sourceService } from '../dist/source-sync/service.js';
import { SnapshotError } from '../dist/source-sync/snapshots.js';
import { sourceKey } from '../dist/source-sync/registry.js';
import { configurationDigest } from '../dist/source-sync/registry.js';
import { SourcePreparationError } from '../dist/source-sync/prepare.js';

async function setup(t, error) {
  const { store } = await storeOn(t); await agentWithRevision(store);
  await store.settings.put(sourceKey('agent-1'), { version: 1, id: 'a'.repeat(64), agent_id: 'agent-1', enabled: true, generation: 'fixture', sequence: 0, snapshot: 'b'.repeat(64), capture_revision: 'rev-1' });
  const service = sourceService(store, { data: '/fixture/private-data', sealKey: new Uint8Array(32), env: {} }, async () => { throw Error('No preparation expected'); });
  service.sync.options.read = async () => { throw error; };
  return service;
}
test('a missing committed snapshot is a visible prerequisite, never ready or an empty setup', async t => {
  const service = await setup(t, new SnapshotError('missing', 'The complete source snapshot has not been committed.'));
  const status = await service.status('agent-1');
  assert.equal(status.state, 'needs_attention'); assert.equal(status.moved, false);
  assert.equal(status.blockers[0].code, 'snapshot_missing');
  assert.match(status.blockers[0].message, /snapshot/);
});
test('unexpected snapshot read failures remain operational failures', async t => {
  const error = new Error('fixture backend failed'); const service = await setup(t, error);
  await assert.rejects(service.status('agent-1'), candidate => candidate === error);
});

test('a moved source rechecks current destination readiness without regenerating configuration or probing execution', async t => {
  const { store } = await storeOn(t), digest = 'b'.repeat(64), id = 'a'.repeat(64);
  const body = { instructions: 'Managed owner edits stay here.', model: 'owner/current-model', computer: { kind: 'sandbox', provider: 'current' } };
  await store.agents.create({ id: 'agent-1', name: 'Source' }, { id: 'rev-1', kind: 'agentic', body: {
    ...body, sourceSync: { id, snapshot: digest, project: digest, configuration: configurationDigest(body) },
  } });
  const source = { runtime: 'pi', machine_id: 'fixture', project: '/fixture/project', selector: { kind: 'project' } };
  const record = { version: 1, id, agent_id: 'agent-1', source, enabled: true, generation: 'fixture', sequence: 0, snapshot: digest, capture_revision: 'rev-1' };
  await store.settings.put(sourceKey('agent-1'), record);
  let unavailable = false, checked = 0, reads = 0;
  const service = sourceService(store, { data: '/fixture/private-data', sealKey: undefined, env: {} },
    async () => assert.fail('A status read must not regenerate source configuration'),
    async () => assert.fail('A status read must not execute a destination probe'),
    async () => ({ source, guards: [], captureRevision: 'rev-1' }),
    async entry => {
      checked++; assert.equal(entry.revision.body.model, body.model);
      assert.deepEqual(entry.revision.body.computer, body.computer);
      if (unavailable) throw new SourcePreparationError([{ code: 'execution_environment', message: 'Selected destination is unavailable.' }]);
    });
  service.sync.options.read = async () => { reads++; return { digest, scope: 'setup', source, entries: [], skills: [], configuration: { tools: [] } }; };
  const request = service.sync.forRequest();
  await request.options.read('agent-1', digest);
  assert.equal((await service.status('agent-1', request.options.read)).state, 'moved');
  assert.equal(reads, 1, 'a save response reuses only its already verified immutable bytes');
  unavailable = true;
  const refused = await service.status('agent-1');
  assert.equal(refused.moved, true); assert.equal(refused.state, 'needs_attention');
  assert.equal(refused.blockers[0].code, 'execution_environment');
  unavailable = false;
  assert.equal((await service.status('agent-1')).state, 'moved');
  assert.equal(checked, 3);
  assert.equal(reads, 3, 'later requests still read current storage and destination readiness');
  assert.equal((await store.agents.get('agent-1')).currentRevision, 'rev-1');
  assert.deepEqual(await store.settings.get(sourceKey('agent-1')), record);
});
