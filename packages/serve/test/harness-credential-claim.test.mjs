import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test } from 'node:test';
import { NativeHarnessCredentials, harnessCredentialKey } from '../dist/harness-credential.js';
import { NativeProviderAccounts } from '../dist/native-provider-accounts.js';
import { claimNativeCredential, nativeCredentialCurrent } from '../dist/runner/harness-credential.js';
import { launchBody } from '../dist/run-launch.js';
import { sealRunLaunch } from '../dist/store/seal.js';
import { sourceKey } from '../dist/source-sync/registry.js';
import { settingReadable, heldFor, runChannel, storeCall } from '../dist/runner/run-child-host.js';
import { Channel } from '../dist/runner/run-channel.js';
import { nativeCredentialInstallation } from '../dist/harness-credential-install.js';
import { heldRedactor } from '../dist/runner/redact.js';
import { claimSecrets } from '../dist/runner/claim-secrets.js';
import { capModelOf } from '../dist/runner/cli-run-spec.js';
import { toolLedger } from './support.mjs';
import { storeOn } from './store-helpers.mjs';
import { fauxEnvOf } from '../dist/server.js';
import { besideRunEnv } from '../dist/runner/main.js';

async function fixture(t, realInstall = false, shared = false) {
  const { store, dir: data, clock } = await storeOn(t), sealKey = randomBytes(32);
  const target = { agentId: 'agent', runtime: 'cursor', revision: 'revision', sourceId: 'a'.repeat(64), snapshot: 'b'.repeat(64), fingerprint: 'c'.repeat(64) };
  if (realInstall) {
    await mkdir(join(data, 'harnesses'), { recursive: true });
    await symlink(process.env.AGENTRUN_TEST_CURSOR, join(data, 'harnesses', 'cursor'));
    const installed = await nativeCredentialInstallation('cursor', data, {});
    assert.equal(installed.checked, true); target.fingerprint = installed.fingerprint;
  }
  const sourceSync = { id: target.sourceId, snapshot: target.snapshot, project: target.snapshot, configuration: 'd'.repeat(64) };
  const body = { instructions: '', model: 'cursor/auto', harness: 'cursor', sourceSync };
  await store.agents.create({ id: 'agent', name: 'Isolated native key' }, { id: 'revision', kind: 'agentic', body });
  await store.settings.put(sourceKey('agent'), { id: target.sourceId, snapshot: target.snapshot, enabled: true });
  const keys = new NativeHarnessCredentials(store, sealKey), value = 'agent-only-native-token-123456';
  const accounts = new NativeProviderAccounts(store, sealKey);
  const account = shared ? await accounts.mutate(randomUUID(), { workspace_id: 'team:example', runtime: 'cursor', label: 'Native account', expected_generation: null,
    request_id: randomUUID(), key: value, accept_external_provider_billing: true }, 'operator:test') : undefined;
  const mutation = { snapshot: target.snapshot, revision: target.revision, expected_binding_id: null, expected_generation: null, request_id: randomUUID(), accept_external_provider_billing: true };
  const saved = shared ? await keys.bindAccount(target, { ...mutation, workspace_id: account.workspace_id, account_id: account.account_id, account_generation: account.generation }, 'operator:test', async () => {})
    : await keys.mutate(target, { ...mutation, key: value }, 'operator:test', async () => {});
  const grant = { ...target, version: 1, model: body.model, runId: 'run', model_payment: 'external_provider', binding_id: saved.binding_id, generation: saved.generation,
    ...(account ? { account_id: account.account_id, account_generation: account.generation, workspace_id: account.workspace_id } : {}) };
  const launch = { input: { content: 'Read the reference.' }, title: 'Native', place: { mode: 'runner' }, harness: 'cursor', model: { provider: 'cursor', modelId: 'auto' }, harnessCredential: grant };
  await store.runs.create({ id: 'run', agentId: 'agent', revisionId: 'revision' }, { body: launchBody(launch), sealed: sealRunLaunch(sealKey, 'run', { harness: grant }) });
  const claim = await store.claim('run', 'runner', { leaseMs: 1000 });
  const options = { data, sealKey, env: { AGENTRUN_HOST_HARNESS_CREDENTIALS: '1' } };
  return { store, clock, data, claim, launch, options, keys, target, saved, value, body, accounts, account };
}

test('claim credential custody requires exact sealed run, source, model, generation and live lease before opening bytes', async t => {
  const f = await fixture(t), open = (claim = f.claim, launch = f.launch) => claimNativeCredential(f.store, claim, launch, f.options, false);
  // Installation has its own pinned-binary suite; this test exercises the real SQLite/seal/claim boundary.
  for (const [name, env] of [
    ['numeric switch', f.options.env],
    ['text switch', { AGENTRUN_HOST_HARNESS_CREDENTIALS: 'true' }],
    ['normalized text switch', { AGENTRUN_HOST_HARNESS_CREDENTIALS: ' TRUE ' }],
    ['programmatic server option', besideRunEnv({}, fauxEnvOf({ data: f.data, hostHarnessCredentials: true }))],
  ]) await t.test(name, async () => {
    assert.deepEqual(await claimNativeCredential(f.store, f.claim, f.launch, { ...f.options, env }, false), { CURSOR_API_KEY: f.value });
  });
  const disabled = besideRunEnv(f.options.env, fauxEnvOf({ data: f.data, hostHarnessCredentials: false }));
  await assert.rejects(claimNativeCredential(f.store, f.claim, f.launch, { ...f.options, env: disabled }, false));
  for (const change of [{ agentId: 'other-agent' }, { revision: 'other-revision' }, { model: 'cursor/other' }, { snapshot: 'e'.repeat(64) }, { generation: 2 }])
    await assert.rejects(open(f.claim, { ...f.launch, harnessCredential: { ...f.launch.harnessCredential, ...change } }));
  await assert.rejects(open({ ...f.claim, runner: 'other-runner' }));
  await assert.rejects(claimNativeCredential(f.store, f.claim, f.launch, { ...f.options, env: {} }, false));
  f.clock.now += 2000;
  await assert.rejects(open(), /authorization/);
});

test('generation revocation fences both a live native process and a later key read while private metadata remains inaccessible', async t => {
  const f = await fixture(t);
  assert.equal(settingReadable(harnessCredentialKey('agent'), { agentId: 'agent', claim: f.claim, revisionId: 'revision' }), false);
  await nativeCredentialCurrent(f.store, f.launch);
  await f.keys.mutate(f.target, { snapshot: f.target.snapshot, revision: f.target.revision, expected_binding_id: f.saved.binding_id,
    expected_generation: f.saved.generation, request_id: randomUUID() }, 'operator:test', async () => {}, true);
  await assert.rejects(nativeCredentialCurrent(f.store, f.launch));
  await assert.rejects(claimNativeCredential(f.store, f.claim, f.launch, f.options, false));
});

test('shared-account claims pin both authorities; account rotation or agent ungrant fences the live run and never opens another workspace key', async t => {
  const f = await fixture(t, false, true), open = launch => claimNativeCredential(f.store, f.claim, launch, f.options, false);
  assert.deepEqual(await open(f.launch), { CURSOR_API_KEY: f.value });
  for (const change of [{ workspace_id: 'team:other' }, { account_id: randomUUID() }, { account_generation: 2 }])
    await assert.rejects(open({ ...f.launch, harnessCredential: { ...f.launch.harnessCredential, ...change } }));
  for (const key of [`native-provider.account.${f.account.account_id}`, `native-provider.agent-scope.${f.target.agentId}`])
    assert.equal(settingReadable(key, { agentId: f.target.agentId, claim: f.claim, revisionId: f.target.revision }), false);
  await f.accounts.mutate(f.account.account_id, { workspace_id: f.account.workspace_id, runtime: 'cursor', label: f.account.label,
    expected_generation: 1, request_id: randomUUID(), key: f.value + '-rotated', accept_external_provider_billing: true }, 'operator:test');
  await assert.rejects(nativeCredentialCurrent(f.store, f.launch)); await assert.rejects(open(f.launch));
  const current = await f.keys.status(f.target);
  assert.equal(current.account_generation, 2); assert.equal(current.generation, f.saved.generation);
  await f.keys.bindAccount(f.target, { workspace_id: f.account.workspace_id, snapshot: f.target.snapshot, revision: f.target.revision,
    expected_binding_id: current.binding_id, expected_generation: current.generation, request_id: randomUUID() }, 'operator:test', async () => {}, true);
  const revoked = await f.keys.status(f.target);
  assert.equal(revoked.state, 'revoked'); assert.equal(revoked.account_id, undefined);
  await assert.rejects(f.keys.open(f.target, current));
});

test('an authenticated native grant carries no shared provider key into tool or child environments and platform paid calls retain their cap', async t => {
  const f = await fixture(t), revision = await f.store.agents.revision('revision');
  const scoped = await claimNativeCredential(f.store, f.claim, f.launch, f.options, false);
  assert.deepEqual(Object.keys(scoped), ['CURSOR_API_KEY']);
  const initial = await claimSecrets({ store: f.store, sealKey: f.options.sealKey, redact: heldRedactor(text => text),
    env: { ...f.options.env, CURSOR_API_KEY: 'YOUR_CURSOR_API_KEY', ANTIGRAVITY_GEMINI_API_KEY: 'YOUR_ANTIGRAVITY_API_KEY', GEMINI_API_KEY: 'YOUR_GEMINI_API_KEY' } }, revision, f.launch, 'run');
  for (const name of ['CURSOR_API_KEY', 'ANTIGRAVITY_GEMINI_API_KEY', 'GEMINI_API_KEY']) assert.equal(initial[name], undefined);
  assert.ok(!JSON.stringify(initial).includes(f.value), 'the scoped provider key is not a tool environment value');
  const model = capModelOf(f.launch.harnessCredential.model, 'cursor', undefined, true, true);
  const paid = await toolLedger(0.02, { model });
  const native = await paid.modelRequest(100_000);
  assert.ok(native && !('refuse' in native), 'the platform cap is not represented as a provider spending limit');
  await paid.admit({ id: 'selected-tool-one', name: 'paid selected tool', holdUsd: 0.015, basis: 'fixture provider price' });
  await paid.settle('selected-tool-one', 0.015);
  assert.equal(paid.spentUsd(), 0.015);
  let sent = false;
  await assert.rejects((async () => { await paid.admit({ id: 'selected-tool-two', name: 'paid selected tool', holdUsd: 0.01, basis: 'fixture provider price' }); sent = true; })());
  assert.equal(sent, false, 'the next platform tool is refused before provider dispatch');
});

test('the real isolated channel opens only its captured agent key after pinned install and lease checks, without exposing sealed storage', { skip: !process.env.AGENTRUN_TEST_CURSOR && 'set AGENTRUN_TEST_CURSOR to the pinned Cursor installation' }, async t => {
  const f = await fixture(t, true), cut = heldRedactor(text => text), row = await f.store.runs.get('run');
  const side = heldFor({ store: f.store, data: f.data, sealKey: f.options.sealKey, env: f.options.env },
    { claim: f.claim, run: row, launch: f.launch, revision: await f.store.agents.revision('revision'), claimed: {}, signal: new AbortController().signal }, cut, () => {});
  const [hostEnd, childEnd] = duplexPair(), host = runChannel(hostEnd, () => {}), child = new Channel(childEnd);
  const bound = { claim: f.claim, agentId: 'agent', revisionId: 'revision' };
  host.expose('store', (method, args) => storeCall(f.store, method, args, bound, () => {}));
  host.expose('held', (method, args) => side.held[method](...args));
  try {
    const held = child.remote('held'), remoteStore = child.remote('store');
    await assert.rejects(remoteStore.sealedKeys.get('foreign-agent'), /call|allowed|held|store/i);
    await assert.rejects(held.nativeHarnessCredential({ agentId: 'foreign' }), /no arguments/);
    assert.deepEqual(await held.nativeHarnessCredential(), { CURSOR_API_KEY: f.value });
    assert.ok(!cut(f.value).includes(f.value), 'the host redactor holds the exact key before delivery');
    await assert.rejects(held.harnessKeys('any-recipe'), /agent-scoped/);
    f.clock.now += 2000;
    await assert.rejects(held.nativeHarnessCredential(), /authorization/);
  } finally { child.close(); host.close(); await side.release(); }
});

test('the held native credential accessor accepts no authority arguments and an expired claim refuses before install or provider access', async t => {
  const f = await fixture(t), row = await f.store.runs.get('run'), redact = heldRedactor(text => text);
  const host = heldFor({ store: f.store, data: f.data, sealKey: f.options.sealKey, env: f.options.env },
    { claim: f.claim, run: row, launch: f.launch, revision: { kind: 'agentic', body: f.body }, claimed: {}, signal: new AbortController().signal }, redact, () => {});
  t.after(() => host.release());
  await assert.rejects(host.held.nativeHarnessCredential({ agentId: 'other-agent' }), /no arguments/);
  f.clock.now += 2000;
  await assert.rejects(host.held.nativeHarnessCredential(), /authorization/);
});
