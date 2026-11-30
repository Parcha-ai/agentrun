import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeOn } from './store-helpers.mjs';
import { sourcePreparationMaterialization } from '../dist/source-sync/preparation-mode.js';
import { claimKinds } from '../dist/workspace/computer-deps.js';
import { KINDS } from './workspace-kinds-fixture.mjs';

test('setup staging follows the selected sandbox folder and current keys, never a provider name or a legacy project', async t => {
  const { store } = await storeOn(t);
  const source = { scope: 'setup', project: { git: null } };
  const revision = { kind: 'agentic', body: { computer: { kind: 'sandbox', provider: 'daytona' } } };
  const env = { AGENTRUN_ARCHIL_REGION: 'aws-us-east-1', DAYTONA_API_KEY: 'fake-test-key' };
  const options = { env, kinds: claimKinds({}) };
  assert.equal(await sourcePreparationMaterialization(store, revision, source, {}, options), 'sync');
  for (const snapshot of [{ ...source, scope: 'project' }, { ...source, scope: undefined }, { ...source, project: { git: {} } }])
    assert.equal(await sourcePreparationMaterialization(store, revision, snapshot, {}, options), undefined);
  assert.equal(await sourcePreparationMaterialization(store, revision, source, {}, { ...options, env: { DAYTONA_API_KEY: 'fake-test-key' } }), undefined);
  assert.equal(await sourcePreparationMaterialization(store, { kind: 'agentic', body: { computer: { kind: 'none' } } }, source, {}, options), undefined);
  await assert.rejects(sourcePreparationMaterialization(store, revision, source, {}, { ...options, env: { AGENTRUN_ARCHIL_REGION: env.AGENTRUN_ARCHIL_REGION } }), error => error.code === 'agent_not_runnable');
  await assert.rejects(sourcePreparationMaterialization(store, { ...revision, body: { computer: { kind: 'sandbox', provider: 'missing' } } }, source, {}, options), error => error.code === 'agent_not_runnable');
  const inherited = { kind: 'agentic', body: { place: { mode: 'sandbox', box: 'daytona' } } };
  assert.equal(await sourcePreparationMaterialization(store, inherited, source, {}, options), 'sync');
  assert.equal(await sourcePreparationMaterialization(store, inherited, source, { place: { mode: 'runner' } }, options), 'sync', 'the revision place precedes a different launch place');
  assert.equal(await sourcePreparationMaterialization(store, { kind: 'agentic', body: { place: { mode: 'runner' } } }, source, { place: { mode: 'sandbox', box: 'daytona' } }, options), undefined, 'the launch place must not replace the revision computer');
  assert.deepEqual(await store.settings.all(), [], 'selection and readiness must not create storage or preparation receipts');
});

test('a synced desktop uses the same staged setup representation as a synced sandbox', async t => {
  const { store } = await storeOn(t);
  const kinds = { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map(entry => entry.id === 'e2b' ? { ...entry, mounts: ['sync'] } : entry) };
  const result = await sourcePreparationMaterialization(store, { kind: 'agentic', body: { computer: { kind: 'desktop', provider: 'e2b' } } },
    { scope: 'setup', project: { git: null } }, {}, { env: { AGENTRUN_ARCHIL_REGION: 'aws-us-east-1', E2B_API_KEY: 'fake-test-key' }, kinds });
  assert.equal(result, 'sync');
});
