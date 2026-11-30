import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { storeOn } from './store-helpers.mjs';
import { NativeProviderAccounts } from '../dist/native-provider-accounts.js';
import { NativeHarnessCredentials } from '../dist/harness-credential.js';
import { NativeProviderVerifications, nativeAccountVerified } from '../dist/native-provider-verification.js';
import { nativeCredentialVerified } from '../dist/harness-credential-verification.js';
import { getAgent } from '../dist/agents-store.js';
import { sourceCredentialModel } from '../dist/source-sync/harness-credential.js';

const SEAL = randomBytes(32), KEY = 'shared-provider-example-0123456789';
const scope = 'team:example', runtime = 'cursor';
const target = agentId => ({ agentId, runtime, revision: 'revision', sourceId: 'a'.repeat(64), snapshot: 'b'.repeat(64), fingerprint: 'c'.repeat(64) });
const create = () => ({ workspace_id: scope, runtime, label: 'Team account', expected_generation: null,
  request_id: randomUUID(), key: KEY, accept_external_provider_billing: true });
const binding = (at, account, previous) => ({ workspace_id: scope, snapshot: at.snapshot, revision: at.revision,
  expected_binding_id: previous?.binding_id ?? null, expected_generation: previous?.generation ?? null,
  account_id: account.account_id, account_generation: account.generation, request_id: randomUUID(), accept_external_provider_billing: true });
const fence = async () => {};
const conflict = error => error?.code === 'precondition_failed';

test('two explicitly bound agents share one sealed account generation; rotation fences both old grants without duplicating the key', async t => {
  const { store } = await storeOn(t), accounts = new NativeProviderAccounts(store, SEAL), keys = new NativeHarnessCredentials(store, SEAL);
  const id = randomUUID(), request = create(), account = await accounts.mutate(id, request, 'operator:test');
  const a = target('one'), b = target('two');
  const first = await keys.bindAccount(a, binding(a, account), 'operator:test', fence);
  const second = await keys.bindAccount(b, binding(b, account), 'operator:test', fence);
  assert.equal((await store.sealedKeys.all()).length, 1);
  assert.equal((await keys.open(a, first)).key, KEY);
  assert.equal((await keys.open(b, second)).key, KEY);
  await assert.rejects(keys.open(target('unbound'), first));
  assert.ok(!JSON.stringify([account, first, second]).includes(KEY));
  await accounts.mutate(id, { ...request, expected_generation: 1, request_id: randomUUID(), key: KEY + '-rotated' }, 'operator:test');
  await assert.rejects(keys.open(a, first)); await assert.rejects(keys.open(b, second));
  const fresh = await keys.status(a);
  assert.equal(fresh.binding_id, first.binding_id); assert.equal(fresh.generation, first.generation);
  assert.equal(fresh.account_generation, 2);
  assert.equal((await keys.open(a, fresh)).key, KEY + '-rotated');
});

test('shared account and agent binding scopes cannot be switched or inferred from another workspace', async t => {
  const { store } = await storeOn(t), accounts = new NativeProviderAccounts(store, SEAL), keys = new NativeHarnessCredentials(store, SEAL);
  const account = await accounts.mutate(randomUUID(), create(), 'operator:test'), at = target('one');
  await assert.rejects(accounts.read(account.account_id, 'team:foreign'), conflict);
  await assert.rejects(keys.bindAccount(at, { ...binding(at, account), workspace_id: 'team:foreign' }, 'operator:test', fence), conflict);
  const saved = await keys.bindAccount(at, binding(at, account), 'operator:test', fence);
  const other = await accounts.mutate(randomUUID(), { ...create(), workspace_id: 'team:foreign' }, 'operator:test');
  await assert.rejects(keys.bindAccount(at, { ...binding(at, other, saved), workspace_id: 'team:foreign' }, 'operator:test', fence), conflict);
  assert.equal((await keys.open(at, saved)).key, KEY);
  assert.deepEqual(await accounts.list('team:empty'), []);
});

test('sealed account custody rejects ciphertext and whole-row reference transplants across account generations and workspaces', async t => {
  const { store } = await storeOn(t), accounts = new NativeProviderAccounts(store, SEAL);
  const first = await accounts.mutate(randomUUID(), create(), 'operator:test');
  const foreign = await accounts.mutate(randomUUID(), { ...create(), workspace_id: 'team:foreign', key: KEY + '-foreign' }, 'operator:test');
  const own = await accounts.read(first.account_id, scope), other = await accounts.read(foreign.account_id, 'team:foreign');
  const setting = `native-provider.account.${first.account_id}`;
  const reference = { account_id: first.account_id, account_generation: first.generation };
  await store.settings.put(setting, { ...own, keyRow: other.keyRow, ciphertext: other.ciphertext });
  await assert.rejects(accounts.open(scope, reference, runtime), conflict, 'a foreign AAD row cannot supply this account');
  await store.settings.put(setting, own);
  const originalBytes = await store.sealedKeys.get(own.keyRow), foreignBytes = await store.sealedKeys.get(other.keyRow);
  await store.sealedKeys.put(own.keyRow, foreignBytes);
  await store.settings.put(setting, { ...own, ciphertext: other.ciphertext });
  await assert.rejects(accounts.open(scope, reference, runtime), conflict, 'copying ciphertext cannot defeat row AAD');
  await store.sealedKeys.put(own.keyRow, originalBytes); await store.settings.put(setting, own);
  await accounts.mutate(first.account_id, { ...create(), expected_generation: 1 }, 'operator:test');
  const rotated = await accounts.read(first.account_id, scope);
  await store.settings.put(setting, { ...rotated, keyRow: own.keyRow, ciphertext: own.ciphertext });
  await assert.rejects(accounts.open(scope, { ...reference, account_generation: 2 }, runtime), conflict, 'an old generation cannot replace the current sealed key');
  await store.settings.put(setting, rotated);
  assert.equal((await accounts.open(scope, { ...reference, account_generation: 2 }, runtime)).key, KEY);
  await accounts.mutate(first.account_id, { workspace_id: scope, runtime, expected_generation: 2, request_id: randomUUID() }, 'operator:test', true);
  const revoked = await accounts.read(first.account_id, scope);
  assert.equal(revoked.keyRow, ''); assert.equal(revoked.ciphertext, '');
  assert.ok(await store.sealedKeys.get(rotated.keyRow), 'revocation retains encrypted custody history');
});

test('account tombstones fence late first saves and historical mutation IDs never rotate a later generation', async t => {
  const { store } = await storeOn(t), accounts = new NativeProviderAccounts(store, SEAL), id = randomUUID(), request = create();
  const { key: _key, label: _label, accept_external_provider_billing: _billing, ...revoke } = create();
  const removed = await accounts.mutate(id, revoke, 'operator:test', true);
  assert.equal(removed.state, 'revoked'); assert.equal(removed.generation, 1);
  await assert.rejects(accounts.mutate(id, request, 'operator:test'), conflict);
  const replace = { ...request, expected_generation: 1, request_id: randomUUID() };
  const saved = await accounts.mutate(id, replace, 'operator:test');
  assert.equal(saved.generation, 2);
  assert.deepEqual(await accounts.mutate(id, replace, 'operator:test'), saved);
  await accounts.mutate(id, { ...replace, expected_generation: 2, request_id: randomUUID() }, 'operator:test');
  await assert.rejects(accounts.mutate(id, { ...replace, expected_generation: 3 }, 'operator:test'), conflict);
});

test('a paid shared verification is reusable only for its exact account generation, installation and model, and historical requests never dispatch again', async t => {
  const { store } = await storeOn(t), accounts = new NativeProviderAccounts(store, SEAL), checks = new NativeProviderVerifications(store, accounts, 'boot-one'), keys = new NativeHarnessCredentials(store, SEAL);
  const account = await accounts.mutate(randomUUID(), { ...create(), runtime: 'antigravity' }, 'operator:test');
  const identity = { account_id: account.account_id, workspace_id: scope, generation: 1, runtime: 'antigravity', installation_fingerprint: 'c'.repeat(64), model: 'antigravity/native-model' };
  const request = { workspace_id: scope, expected_generation: 1, request_id: randomUUID(), agent_id: 'one', snapshot: 'b'.repeat(64), revision: 'revision',
    expected_binding_id: randomUUID(), expected_binding_generation: 1, model: identity.model, accept_external_provider_billing: true };
  const record = await checks.begin(identity, request, 'operator:test', fence);
  assert.equal(await checks.begin(identity, request, 'operator:test', fence), undefined);
  let paid = 0;
  await checks.execute(record, { signal: new AbortController().signal, fence, execute: async () => { paid++; return true; } });
  assert.equal(paid, 1); assert.equal(await nativeAccountVerified(store, identity), true);
  for (const agentId of ['one', 'another-explicit-agent']) {
    const at = { ...target(agentId), runtime: 'antigravity' }, saved = await keys.bindAccount(at, binding(at, account), 'operator:test', fence);
    assert.equal(await nativeCredentialVerified(store, at, saved, identity.model), true, 'an explicit agent binding can reuse exactly the checked account/model tuple');
    assert.equal(await nativeCredentialVerified(store, at, saved, 'antigravity/other'), false);
  }
  const sourceSync = { id: 'a'.repeat(64), snapshot: request.snapshot, project: request.snapshot, configuration: 'd'.repeat(64) };
  const source = { digest: request.snapshot, source: { runtime: 'antigravity' }, configuration: { model: 'native-model' } };
  const definition = { instructions: 'Read the reference.', harness: 'antigravity', model: identity.model, sourceSync };
  await store.agents.create({ id: 'one', name: 'Editable native model' }, { id: 'revision', kind: 'agentic', body: definition });
  await store.agents.addRevision({ agentId: 'one', id: 'model-edited', kind: 'agentic', body: { ...definition, model: 'antigravity/other' }, ifCurrent: 'revision' });
  const edited = await getAgent(store, 'one'), editedTarget = { ...target('one'), runtime: 'antigravity', revision: 'model-edited' };
  const currentBinding = await keys.status(editedTarget);
  assert.equal(await nativeCredentialVerified(store, editedTarget, currentBinding, sourceCredentialModel(edited, source, 'antigravity')), false,
    'a model edit cannot use the imported model verification during admission');
  assert.equal(sourceCredentialModel(edited, source, 'antigravity'), 'antigravity/other', 'explicit account verification targets the model this revision runs');
  assert.equal(sourceCredentialModel(edited, source, 'antigravity', true), identity.model, 'source preparation checks the incoming source model');
  assert.equal(sourceCredentialModel(edited, { ...source, digest: 'e'.repeat(64), configuration: { model: 'updated-source-model' } }, 'antigravity'), 'antigravity/updated-source-model',
    'a newly uploaded snapshot is verified for preparation before replacing the managed revision');
  await store.agents.addRevision({ agentId: 'one', id: 'model-omitted', kind: 'agentic', body: { ...definition, model: undefined }, ifCurrent: 'model-edited' });
  assert.equal(sourceCredentialModel(await getAgent(store, 'one'), source, 'antigravity'), null, 'a managed revision with no explicit model cannot inherit an old verification');
  assert.equal(await nativeCredentialVerified(store, { ...target('never-authorized'), runtime: 'antigravity' },
    { binding_id: request.expected_binding_id, generation: 1, account_id: account.account_id, account_generation: 1 }, identity.model), false);
  for (const change of [{ account_id: randomUUID() }, { workspace_id: 'team:other' }, { generation: 2 }, { installation_fingerprint: 'd'.repeat(64) }, { model: 'antigravity/other' }])
    assert.equal(await nativeAccountVerified(store, { ...identity, ...change }), false);
  assert.equal(await checks.begin(identity, request, 'operator:test', fence), undefined);
  const second = await checks.begin(identity, { ...request, request_id: randomUUID(), agent_id: 'two' }, 'operator:test', fence);
  await checks.execute(second, { signal: new AbortController().signal, fence, execute: async () => true });
  await assert.rejects(checks.begin(identity, request, 'operator:test', fence), conflict);
  await accounts.mutate(account.account_id, { ...create(), runtime: 'antigravity', expected_generation: 1 }, 'operator:test');
  await assert.rejects(checks.begin(identity, { ...request, request_id: randomUUID() }, 'operator:test', fence), conflict);
});

test('binding publication checks the account in its real store CAS, and an empty ungrant fences a delayed first authorization', async t => {
  const { store, file } = await storeOn(t), second = await storeOn(t, { file, role: 'runner' });
  const accounts = new NativeProviderAccounts(store, SEAL), competing = new NativeProviderAccounts(second.store, SEAL), keys = new NativeHarnessCredentials(store, SEAL);
  const account = await accounts.mutate(randomUUID(), create(), 'operator:test'), at = target('race');
  const original = store.settings.replaceIf.bind(store.settings);
  let rotated = false;
  store.settings.replaceIf = async (key, ...rest) => {
    if (!rotated && key === 'native-provider.agent.race') {
      rotated = true;
      await competing.mutate(account.account_id, { ...create(), expected_generation: 1, key: KEY + '-rotated' }, 'operator:test');
    }
    return original(key, ...rest);
  };
  await assert.rejects(keys.bindAccount(at, binding(at, account), 'operator:test', fence));
  assert.equal((await keys.status(at)).state, 'revoked', 'a failed first publication leaves only an inert tombstone');
  store.settings.replaceIf = original;
  const another = target('delayed');
  const removed = await keys.bindAccount(another, { workspace_id: scope, snapshot: another.snapshot, revision: another.revision,
    expected_binding_id: null, expected_generation: null, request_id: randomUUID() }, 'operator:test', fence, true);
  assert.equal(removed.state, 'revoked'); assert.equal(removed.account_id, undefined);
  const current = await accounts.read(account.account_id, scope);
  await assert.rejects(keys.bindAccount(another, binding(another, { ...current, generation: 2 }), 'operator:test', fence), conflict);
  await assert.rejects(keys.mutate(another, { snapshot: another.snapshot, revision: another.revision, expected_binding_id: removed.binding_id,
    expected_generation: removed.generation, request_id: randomUUID(), key: KEY, accept_external_provider_billing: true }, 'operator:test', fence), conflict,
    'a shared binding tombstone cannot fall back to standalone key custody');
});

test('revoke during a shared paid verification drains the actual executor and cannot publish a reusable passed fact', async t => {
  const { store } = await storeOn(t), accounts = new NativeProviderAccounts(store, SEAL), checks = new NativeProviderVerifications(store, accounts, 'boot-one');
  const account = await accounts.mutate(randomUUID(), { ...create(), runtime: 'antigravity' }, 'operator:test');
  const identity = { account_id: account.account_id, workspace_id: scope, generation: 1, runtime: 'antigravity', installation_fingerprint: 'c'.repeat(64), model: 'antigravity/native-model' };
  const record = await checks.begin(identity, { workspace_id: scope, expected_generation: 1, request_id: randomUUID(), agent_id: 'one', snapshot: 'b'.repeat(64), revision: 'revision',
    expected_binding_id: randomUUID(), expected_binding_generation: 1, model: identity.model, accept_external_provider_billing: true }, 'operator:test', fence);
  const entered = Promise.withResolvers(), drain = Promise.withResolvers(), controller = new AbortController();
  let ended = false;
  const pending = checks.execute(record, { signal: controller.signal, fence, execute: async signal => {
    entered.resolve(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); await drain.promise; ended = true; return true;
  } });
  await entered.promise;
  await accounts.mutate(account.account_id, { workspace_id: scope, runtime: 'antigravity', expected_generation: 1, request_id: randomUUID() }, 'operator:test', true);
  controller.abort();
  assert.equal((await checks.views(account.account_id, scope, 1))[0].state, 'pending'); assert.equal(ended, false);
  drain.resolve(); await pending;
  assert.equal(await nativeAccountVerified(store, identity), false);
  assert.equal((await checks.views(account.account_id, scope, 1))[0].reason, 'credential_changed');
});
