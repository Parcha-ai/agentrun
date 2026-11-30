import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { NativeHarnessCredentials, harnessCredentialKey, harnessCredentialMutation, harnessCredentialGrant, hasExternalModelPayment } from "../dist/harness-credential.js";
import { openRunLaunch, sealRunLaunch } from "../dist/store/seal.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { NativeCredentialVerifications, NativeCredentialWorkers, nativeCredentialVerified, runNativeCredentialVerification } from "../dist/harness-credential-verification.js";
import { storeSecrets } from "../dist/runner/store-secrets.js";
import { nativeCredentialEnvironment } from "../dist/source-sync/harness-credential.js";
import { savedIn, withSecrets } from "../dist/secrets.js";
import { withEnv } from "./support.mjs";

const SEAL = randomBytes(32), VALUE = "native-provider-example-0123456789", MODEL = "antigravity/verified-model";
const target = (agentId = "agent-one", runtime = "cursor") => ({ agentId, runtime, sourceId: "a".repeat(64),
  snapshot: "b".repeat(64), fingerprint: (runtime === "cursor" ? "c" : "d").repeat(64), revision: "revision-one" });
const mutation = (at, prior, key = VALUE) => ({ snapshot: at.snapshot, revision: at.revision,
  expected_binding_id: prior?.binding_id ?? null, expected_generation: prior?.generation ?? null,
  request_id: randomUUID(), key, accept_external_provider_billing: true });
const fence = async () => {};
const conflict = error => error?.code === "precondition_failed";
const refused = error => error?.code === "agent_not_runnable";

test("native credential scoping preserves saved tool keys and symbols without enumerating secrets or retaining another native key", t => {
  const names = ["PARALLEL_API_KEY", "CURSOR_API_KEY", "ANTIGRAVITY_GEMINI_API_KEY", "GEMINI_API_KEY"];
  withEnv(t, {}, names);
  const toolKey = "saved-tool-example-0123456789", mark = Symbol("host-environment");
  const env = withSecrets({ PATH: "/usr/bin" }, "all", name => names.includes(name) ? name === "PARALLEL_API_KEY" ? toolKey : VALUE + "-host" : undefined);
  Object.defineProperty(env, mark, { value: "retained", enumerable: false });
  const scoped = nativeCredentialEnvironment(env, "cursor", VALUE);
  assert.equal(scoped.PARALLEL_API_KEY, toolKey, "selected tools still read the host's saved tool key");
  assert.ok(savedIn(scoped).has("PARALLEL_API_KEY"));
  assert.equal(scoped[mark], "retained");
  assert.equal(scoped.PATH, env.PATH);
  assert.equal(scoped.CURSOR_API_KEY, VALUE);
  for (const name of ["ANTIGRAVITY_GEMINI_API_KEY", "GEMINI_API_KEY"]) assert.equal(scoped[name], undefined);
  assert.ok(!JSON.stringify(scoped).includes(toolKey));
  assert.ok(!JSON.stringify(scoped).includes(VALUE));
  assert.equal(({ ...scoped }).PARALLEL_API_KEY, undefined);
  assert.equal(env.CURSOR_API_KEY, VALUE + "-host", "scoping leaves the host environment unchanged");
  assert.deepEqual(Object.getOwnPropertyDescriptor(scoped, "PARALLEL_API_KEY"), Object.getOwnPropertyDescriptor(env, "PARALLEL_API_KEY"));
});

test("external model payment requires exact host launch provenance and the sealed grant cannot move between runs", () => {
  const grant = { ...target(), version: 1, runId: "native-run", model: "cursor/auto", model_payment: "external_provider", binding_id: randomUUID(), generation: 1 };
  assert.equal(harnessCredentialGrant(grant), grant);
  assert.equal(hasExternalModelPayment({ harnessCredential: grant }), true);
  for (const value of [{}, { harness: "cursor" }, { billing: "plan" }, { harnessCredential: { ...grant, generation: 0 } }, { harnessCredential: { ...grant, model_payment: "platform" } }, { harnessCredential: { ...grant, extra: "forged" } }]) assert.equal(hasExternalModelPayment(value), false);
  const launch = { input: "hi", title: "hi", place: { mode: "runner" }, harnessCredential: grant };
  assert.deepEqual(readLaunchBody(launchBody(launch)).harnessCredential, grant);
  assert.equal(readLaunchBody({ ...launchBody(launch), harness_credential: { ...grant, snapshot: "bad" } }), undefined);
  const sealed = sealRunLaunch(SEAL, grant.runId, { harness: grant });
  assert.deepEqual(openRunLaunch(SEAL, grant.runId, sealed), { harness: grant });
  assert.equal(openRunLaunch(SEAL, "other-run", sealed), undefined);
  assert.throws(() => sealRunLaunch(SEAL, "other-run", { harness: grant }));
});

test("native credentials seal exact generations per agent and remain absent from every public metadata value", async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target();
  assert.equal((await keys.status(at)).state, "missing");
  const view = await keys.mutate(at, mutation(at), "operator:test", fence);
  assert.equal(view.state, "configured"); assert.equal(view.generation, 1);
  assert.equal(JSON.stringify(view).includes(VALUE), false);
  const record = await keys.record(at.agentId), sealed = await store.sealedKeys.get(record.keyRow);
  assert.equal(JSON.stringify(record).includes(VALUE), false);
  assert.equal(Buffer.from(sealed).includes(Buffer.from(VALUE)), false);
  assert.equal((await keys.open(at, view)).key, VALUE);
  assert.ok((await storeSecrets(store, SEAL)).some(value => value.includes(VALUE)), "the actual key participates in the secret census");
  await assert.rejects(keys.open(target("agent-two"), view), refused);
  await assert.rejects(keys.open(target(at.agentId, "antigravity"), view), refused);
  await assert.rejects(keys.open({ ...at, fingerprint: "e".repeat(64) }, view), refused);
  assert.equal((await keys.status({ ...at, revision: "checkpoint-two" })).state, "configured", "a noncredential revision change does not require key reentry");
});

test("credential mutation CAS and request commitments refuse stale generations or changed retries without replacing the active key", async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target(), request = mutation(at);
  const first = await keys.mutate(at, request, "operator:test", fence);
  assert.deepEqual(await keys.mutate(at, request, "operator:test", fence), first);
  await assert.rejects(keys.mutate(at, { ...request, key: VALUE + "changed" }, "operator:test", fence), conflict);
  await assert.rejects(keys.mutate(at, mutation(at), "operator:test", fence), conflict);
  await assert.rejects(keys.mutate({ ...at, revision: "revision-two" }, request, "operator:test", fence), conflict);
  const second = await keys.mutate(at, mutation(at, first, VALUE + "two"), "operator:test", fence);
  assert.equal(second.generation, 2); assert.equal(second.binding_id, first.binding_id);
  await assert.rejects(keys.open(at, first), refused);
  assert.equal((await keys.open(at, second)).key, VALUE + "two");
});

test("concurrent duplicate replacements cannot overwrite the winning generation's sealed bytes", async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target();
  const first = await keys.mutate(at, mutation(at), "operator:test", fence);
  let arrived = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  const oldPut = store.sealedKeys.put.bind(store.sealedKeys);
  store.sealedKeys.put = async (...args) => { await oldPut(...args); if (++arrived === 2) release(); await barrier; };
  const request = mutation(at, first, VALUE + "replacement");
  const results = await Promise.allSettled([keys.mutate(at, request, "operator:test", fence), keys.mutate(at, request, "operator:test", fence)]);
  assert.ok(results.some(result => result.status === "fulfilled"));
  const current = await keys.status(at);
  assert.equal(current.state, "configured");
  assert.equal((await keys.open(at, current)).key, VALUE + "replacement");
});

test("revocation retains a tombstone and old redaction custody while refusing old grants and late reads", async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target();
  const saved = await keys.mutate(at, mutation(at), "operator:test", fence);
  const { key: _key, accept_external_provider_billing: _billing, ...revoke } = mutation(at, saved);
  const revoked = await keys.mutate(at, revoke, "operator:test", fence, true);
  assert.equal(revoked.state, "revoked"); assert.equal(revoked.generation, 2); assert.equal(revoked.binding_id, saved.binding_id);
  await assert.rejects(keys.open(at, saved), refused);
  assert.ok((await storeSecrets(store, SEAL)).some(value => value.includes(VALUE)));
  const replacement = await keys.mutate(at, mutation(at, revoked, VALUE + "new"), "operator:test", fence);
  let checked = 0;
  await assert.rejects(keys.open(at, replacement, async () => { if (++checked === 2) throw new Error("expired claim"); }), /expired claim/);
  const oldGet = store.sealedKeys.get.bind(store.sealedKeys);
  store.sealedKeys.get = async row => {
    const sealed = await oldGet(row), now = await keys.record(at.agentId);
    await store.settings.replaceIf(harnessCredentialKey(at.agentId), now, { ...now, revoked: true });
    return sealed;
  };
  await assert.rejects(keys.open(at, replacement), refused);
});

test("credential inputs refuse generic key maps, absent external-billing consent and copied or unreadable ciphertext", async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target();
  for (const extra of [{ accept_external_provider_billing: false }, { key: "short" }, { key: "contains spaces" }, { keys: { CURSOR_API_KEY: VALUE } }])
    assert.throws(() => harnessCredentialMutation({ ...mutation(at), ...extra }));
  const first = await keys.mutate(at, mutation(at), "operator:test", fence);
  const other = target("agent-two"), second = await keys.mutate(other, mutation(other, undefined, VALUE + "other"), "operator:test", fence);
  const a = await keys.record(at.agentId), b = await keys.record(other.agentId);
  await store.sealedKeys.put(a.keyRow, await store.sealedKeys.get(b.keyRow));
  await assert.rejects(keys.open(at, first), refused);
  assert.equal((await keys.status(at)).state, "requires_reentry");
  assert.equal((await new NativeHarnessCredentials(store, randomBytes(32)).status(other)).state, "requires_reentry");
  assert.equal((await keys.open(other, second)).key, VALUE + "other");
});

test("paid native verification has one durable request identity and never repeats an interrupted or completed request", async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target("verify-agent", "antigravity");
  const saved = await keys.mutate(at, mutation(at), "operator:test", fence);
  const checks = new NativeCredentialVerifications(store, keys, "server-one");
  const { key: _key, ...request } = mutation(at, saved);
  const started = await checks.begin(at, request, "operator:test", fence, MODEL);
  assert.equal(started.state, "pending");
  assert.equal(await checks.begin(at, request, "operator:test", fence, MODEL), undefined, "same request cannot initiate another provider check");
  await assert.rejects(checks.begin(at, { ...request, request_id: randomUUID() }, "operator:test", fence, MODEL), conflict);
  await assert.rejects(checks.begin(at, { ...request, revision: "changed" }, "operator:test", fence, MODEL), conflict);
  const restarted = new NativeCredentialVerifications(store, keys, "server-two");
  assert.deepEqual((await restarted.status(at, saved, MODEL)).verification, { request_id: request.request_id, state: "failed", reason: "verification_interrupted" });
  assert.equal(await restarted.begin(at, request, "operator:test", fence, MODEL), undefined);
  const next = { ...request, request_id: randomUUID() }, second = await restarted.begin(at, next, "operator:test", fence, MODEL);
  await restarted.finish(second, true);
  assert.equal((await restarted.status(at, saved, MODEL)).verification.state, "passed");
  assert.equal(await nativeCredentialVerified(store, at, saved, "antigravity/other-model"), false, "a saved pass cannot authorize an edited model");
  assert.equal((await restarted.status(at, saved, "antigravity/other-model")).verification, undefined);
  assert.equal(await nativeCredentialVerified(store, at, saved), false, "unknown model never reuses verification");
  assert.equal(await nativeCredentialVerified(store, { ...at, revision: "unrelated-settings-edit" }, saved, MODEL), true);
  await assert.rejects(restarted.begin(at, next, "operator:test", fence, "antigravity/other-model"), conflict, "the old paid request cannot verify another model");
  const verifiedKey = `native-provider.verification.${at.agentId}`, verified = await store.settings.get(verifiedKey);
  const { model: _model, ...legacy } = verified;
  await store.settings.put(verifiedKey, legacy);
  assert.equal(await nativeCredentialVerified(store, at, saved, MODEL), false, "legacy checks without a model need explicit verification");
  assert.equal((await restarted.status(at, saved, MODEL)).verification, undefined);
  await store.settings.put(verifiedKey, verified);
  assert.equal(await restarted.begin(at, next, "operator:test", fence, MODEL), undefined);
  assert.equal(await restarted.begin(at, request, "operator:test", fence, MODEL), undefined, "a historical request cannot run again after a later verification replaces the visible outcome");
  const third = await restarted.begin(at, { ...next, request_id: randomUUID() }, "operator:test", fence, MODEL);
  const replacement = await keys.mutate(at, mutation(at, saved, VALUE + "new"), "operator:test", fence);
  await restarted.finish(third, true);
  assert.equal((await restarted.status(at, replacement, MODEL)).verification, undefined, "an old key check cannot validate a replacement generation");
  const privateKey = `native-provider.verification.${at.agentId}`, original = await store.settings.get(privateKey);
  for (const corrupt of [{ ...original, reason: "provider-secret-response" }, { ...original, state: "unknown-state" }, { ...original, key: VALUE }]) {
    await store.settings.put(privateKey, corrupt);
    await assert.rejects(restarted.status(at, saved, MODEL), conflict, "private corruption never becomes user-visible provider text or verification authority");
  }
});

test('concurrent copies of a paid verification reserve one dispatch and an interrupted reservation never replays', async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target('verify-race', 'antigravity');
  const saved = await keys.mutate(at, mutation(at), 'operator:test', fence), checks = new NativeCredentialVerifications(store, keys, 'server');
  const { key: _key, ...request } = mutation(at, saved), arrived = Promise.withResolvers();
  let count = 0;
  const put = store.settings.putIfAbsent.bind(store.settings);
  store.settings.putIfAbsent = async (key, value, ...rest) => {
    if (key.startsWith('native-provider.verification-request.')) { if (++count === 2) arrived.resolve(); await arrived.promise; }
    return put(key, value, ...rest);
  };
  const results = await Promise.all([checks.begin(at, request, 'operator:test', fence, MODEL), checks.begin(at, request, 'operator:test', fence, MODEL)]);
  assert.equal(results.filter(Boolean).length, 1, 'only the reservation winner may dispatch a provider check');
  store.settings.putIfAbsent = put;
  await store.settings.remove(`native-provider.verification.${at.agentId}`);
  const restarted = new NativeCredentialVerifications(store, keys, 'another-boot');
  assert.equal(await restarted.begin(at, request, 'operator:test', fence, MODEL), undefined, 'loss of the visible outcome cannot erase the durable no-replay reservation');
  await assert.rejects(restarted.begin(at, request, 'different-authorizer', fence, MODEL), conflict);
});

for (const revoke of [true, false]) test(`native verification ${revoke ? 'revocation' : 'replacement'} drains only its agent's aborted provider session before acknowledgement`, async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target("check-revocation", "antigravity");
  const saved = await keys.mutate(at, mutation(at), "operator:test", fence), checks = new NativeCredentialVerifications(store, keys, "server");
  const { key: _key, ...request } = mutation(at, saved), started = await checks.begin(at, request, "operator:test", fence, MODEL);
  let began, aborted, drain, drained = false;
  const beganPromise = new Promise(resolve => began = resolve), abortedPromise = new Promise(resolve => aborted = resolve), drainPromise = new Promise(resolve => drain = resolve);
  const workers = new NativeCredentialWorkers(), other = Promise.withResolvers(); let otherAborted = false;
  workers.start({ ...started, agentId: 'another-agent' }, async signal => { signal.addEventListener('abort', () => { otherAborted = true; other.resolve(); }); await other.promise; });
  workers.start(started, signal => runNativeCredentialVerification(checks, started, { signal, fence, pollMs: 60_000,
    execute: async signal => { signal.addEventListener("abort", aborted, { once: true }); began(); await abortedPromise; await drainPromise; drained = true; return true; } }));
  await beganPromise;
  const { key: _drop, accept_external_provider_billing: _accept, ...remove } = mutation(at, saved);
  const changed = await keys.mutate(at, revoke ? remove : mutation(at, saved, VALUE + 'new'), "operator:test", fence, revoke);
  let acknowledged = false;
  const acknowledgment = workers.drainOlder(at.agentId, changed.binding_id, changed.generation).then(() => { acknowledged = true; });
  await abortedPromise;
  assert.equal((await store.settings.get(`native-provider.verification.${at.agentId}`)).state, "pending", "no terminal outcome while provider cleanup is still running");
  assert.equal(acknowledged, false, 'recovery cannot claim success while the provider session is still draining');
  assert.equal(otherAborted, false, 'the same request UUID on another agent is independent');
  drain(); await acknowledgment;
  assert.equal(drained, true);
  const finished = await store.settings.get(`native-provider.verification.${at.agentId}`);
  assert.equal(finished.state, "failed"); assert.equal(finished.reason, "credential_changed");
  await workers.close(); assert.equal(otherAborted, true, 'shutdown also drains all surviving checks');
});

test("an already canceled verification never reaches the provider and a changed source fence cannot record success", async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target("check-aborted", "antigravity");
  const saved = await keys.mutate(at, mutation(at), "operator:test", fence), checks = new NativeCredentialVerifications(store, keys, "server");
  const { key: _key, ...request } = mutation(at, saved), started = await checks.begin(at, request, "operator:test", fence, MODEL);
  let providerCalls = 0;
  await runNativeCredentialVerification(checks, started, { signal: AbortSignal.abort(), fence, execute: async () => { providerCalls++; return true; } });
  assert.equal(providerCalls, 0);
  assert.equal((await checks.status(at, saved, MODEL)).verification.reason, "verification_interrupted");
  const next = await checks.begin(at, { ...request, request_id: randomUUID() }, "operator:test", fence, MODEL);
  let reads = 0;
  await runNativeCredentialVerification(checks, next, { signal: new AbortController().signal, fence: async () => { if (++reads > 1) throw new Error("source changed"); }, execute: async () => true });
  assert.equal((await checks.status(at, saved, MODEL)).verification.state, "failed");
  const queued = await checks.begin(at, { ...request, request_id: randomUUID() }, 'operator:test', fence, MODEL);
  const { key: _drop, accept_external_provider_billing: _accept, ...remove } = mutation(at, saved);
  await keys.mutate(at, remove, 'operator:test', fence, true);
  await runNativeCredentialVerification(checks, queued, { signal: new AbortController().signal, fence, execute: async () => { providerCalls++; return true; } });
  assert.equal(providerCalls, 0, 'a revoked queued verification never initiates its provider request');
});

test('explicit revocation creates an empty-generation fence and a late uncertain Save cannot publish over it', async t => {
  const { store } = await storeOn(t), keys = new NativeHarnessCredentials(store, SEAL), at = target('empty-revoke');
  const request = mutation(at), { key: _key, accept_external_provider_billing: _accept, ...remove } = mutation(at);
  const arrived = Promise.withResolvers(), finish = Promise.withResolvers(), original = store.settings.putIfAbsent.bind(store.settings);
  store.settings.putIfAbsent = async (key, value, ...rest) => {
    if (key === harnessCredentialKey(at.agentId) && value.revoked === false) { arrived.resolve(); await finish.promise; }
    return original(key, value, ...rest);
  };
  const saving = keys.mutate(at, request, 'operator:test', fence); saving.catch(() => {});
  await arrived.promise;
  try {
    const revoked = await keys.mutate(at, remove, 'operator:test', fence, true);
    assert.equal(revoked.state, 'revoked'); assert.equal(revoked.generation, 1); assert.ok(revoked.binding_id);
    finish.resolve(); await assert.rejects(saving, conflict);
    assert.equal((await keys.status(at)).state, 'revoked');
    assert.equal((await keys.mutate(at, remove, 'operator:test', fence, true)).generation, 1, 'the exact recovery request is idempotent');
    await assert.rejects(keys.mutate(at, mutation(at), 'operator:test', fence), conflict);
    const replaced = await keys.mutate(at, mutation(at, revoked), 'operator:test', fence);
    assert.equal(replaced.binding_id, revoked.binding_id); assert.equal(replaced.generation, 2);
    await assert.rejects(keys.mutate(at, { ...remove, request_id: randomUUID() }, 'operator:test', fence, true), conflict, 'a stale absence observation cannot delete a newer saved generation');
  } finally { finish.resolve(); await saving.catch(() => {}); }
});
