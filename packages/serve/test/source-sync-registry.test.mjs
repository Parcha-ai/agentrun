import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { SourceSync, sourceKey } from "../dist/source-sync/registry.js";
import { StoreConstraint } from "../dist/store/index.js";
import { commitAgent, getAgent } from "../dist/agents-store.js";
import { prepareSource } from "../dist/source-sync/prepare.js";
import { computerReadiness } from "../dist/workspace/resolve-computer.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { destinationPreparation, sourcePolicy } from "../dist/source-sync/destination.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { unresolvedProjects } from "../dist/source-sync/checkpoint-gate.js";
import { SnapshotError } from "../dist/source-sync/snapshots.js";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { guardedToolSelection, saveToolSelection, toolSelectionDigest, readToolSelection } from "../dist/source-sync/tool-selection.js";

const source = { runtime: "codex", machine_id: "fixture-machine", project: "/fixture/project", selector: { kind: "project" } };
const snapshot = (digit, extra = {}) => ({ version: 1, digest: digit.repeat(64), complete: true, source,
  entries: [], blobs: {}, instructions: { text: `Instructions ${digit}`, layers: [] }, skills: [],
  configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [], ...extra });

async function setup(t, overrides = {}) {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.settings.put("fixture-source", { active: true, generation: 1 });
  const saved = new Map();
  let preparations = 0;
  const sync = new SourceSync(store, {
    authorize: async () => ({ source, captureRevision: "rev-1", guards: [{ key: "fixture-source", fields: { active: true, generation: 1 } }] }),
    persist: async (_id, value) => { saved.set(value.digest, structuredClone(value)); },
    read: async (_id, digest) => structuredClone(saved.get(digest)),
    prepare: async (_entry, value) => { preparations++; return { revision: { id: "prepared", kind: "agentic",
      body: { instructions: value.instructions.text, tools: ["read"], skills: {}, harness: "codex", learning: false } } }; },
    ...overrides,
  });
  const grant = await sync.grant("agent-1");
  const push = (value, sequence = 0) => sync.publish("agent-1", { generation: grant.generation, sequence, snapshot: value });
  return { store, saved, sync, grant, push, preparations: () => preparations };
}

test("a new export grant defaults on; Move is idempotent and preserves identity and the retained capture revision", async (t) => {
  const x = await setup(t);
  assert.equal(x.grant.enabled, true);
  await x.push(snapshot("a"));
  const moved = await x.sync.move("agent-1");
  assert.equal(moved.agent.id, "agent-1");
  assert.equal(moved.revision.body.instructions, "Instructions a");
  assert.equal(moved.revision.body.sourceSync.snapshot, "a".repeat(64));
  assert.equal((await x.sync.get("agent-1")).capture_revision, "rev-1");
  assert.ok(await x.store.agents.revision("rev-1"));
  assert.equal((await x.sync.move("agent-1")).revision.id, moved.revision.id);
  assert.equal(x.preparations(), 1, "retry never provisions or cuts over twice");
});

test("destination tool choices reconcile the same snapshot, preserve managed project bytes and reject conflicting edits", async t => {
  let store, probes = 0, readiness = 0, reads = 0, unavailable = false;
  const x = await setup(t, { verifyDestination: async () => { probes++; }, verifyReadiness: async () => {
    readiness++; if (unavailable) throw new Error('destination unavailable');
  }, read: async (_id, digest) => { reads++; return structuredClone(x.saved.get(digest)); }, prepare: async (_entry, value) => {
    const { record, guards } = await guardedToolSelection(store, 'agent-1');
    return { revision: { id: 'prepared', kind: 'agentic', body: { instructions: value.instructions.text, skills: {}, tools: ['read', ...(record.selection?.added_tools ?? [])] } }, guards, toolSelection: toolSelectionDigest(record) };
  } }); store = x.store;
  const captured = snapshot('a', { scope: 'setup' }); await x.push(captured);
  const original = await x.sync.move('agent-1');
  assert.equal(probes, 1, 'initial activation still verifies destination file preparation');
  await store.agents.addRevision({ agentId: 'agent-1', id: 'checkpoint', kind: 'agentic', ifCurrent: original.revision.id,
    body: { ...original.revision.body, sourceSync: { ...original.revision.body.sourceSync, project: 'b'.repeat(64) } } });
  const choice = { snapshot: captured.digest, source_tools: [], added_tools: ['monid:apify/search'], catalog_digest: 'c'.repeat(64) };
  const request = x.sync.forRequest(); reads = 0;
  assert.deepEqual(await request.options.read('agent-1', captured.digest), captured);
  const refresh = async () => { if (await request.reconcile('agent-1', { destination: true, snapshot: captured.digest, toolsOnly: true }) === 'conflict') throw new Error('managed conflict'); };
  await saveToolSelection(store, 'agent-1', choice, {}, refresh);
  assert.deepEqual(await request.options.read('agent-1', captured.digest), captured);
  assert.equal(reads, 1, 'preflight, apply and response may reuse one request\'s verified immutable snapshot');
  assert.equal(probes, 1, 'changing tools must not stage and delete unchanged project files');
  assert.equal(readiness, 1, 'configuration-only refresh still checks the current destination');
  const selected = await getAgent(store, 'agent-1');
  assert.deepEqual(selected.revision.body.tools, ['read', 'monid:apify/search']);
  assert.equal(selected.revision.body.sourceSync.project, 'b'.repeat(64));
  assert.equal(selected.revision.body.sourceSync.snapshot, captured.digest);
  assert.equal(selected.revision.body.sourceSync.toolSelection, toolSelectionDigest(await readToolSelection(store, 'agent-1')));
  await saveToolSelection(store, 'agent-1', choice, {}, refresh);
  assert.equal((await getAgent(store, 'agent-1')).revision.id, selected.revision.id, 'retry creates no duplicate revision');
  unavailable = true;
  await assert.rejects(saveToolSelection(store, 'agent-1', { ...choice, added_tools: [] }, {}, refresh), /destination unavailable/);
  assert.equal((await getAgent(store, 'agent-1')).revision.id, selected.revision.id);
  assert.deepEqual((await readToolSelection(store, 'agent-1')).selection, choice, 'readiness refusal rolls back the staged choice');
  unavailable = false;
  await saveToolSelection(store, 'agent-1', { ...choice, catalog_digest: 'd'.repeat(64) }, {}, refresh);
  const remapped = await getAgent(store, 'agent-1');
  assert.notEqual(remapped.revision.id, selected.revision.id, 'two exact broker scopes with identical runtime grants still advance the choice token');
  await store.agents.addRevision({ agentId: 'agent-1', id: 'managed-edit', kind: 'agentic', ifCurrent: remapped.revision.id, body: { ...remapped.revision.body, instructions: 'Retain my managed instruction.' } });
  const before = await readToolSelection(store, 'agent-1');
  await assert.rejects(saveToolSelection(store, 'agent-1', { ...choice, added_tools: [] }, {}, refresh), /managed conflict/);
  assert.deepEqual(await readToolSelection(store, 'agent-1'), before, 'a refused reconciliation restores only its staged choice');
  assert.equal((await getAgent(store, 'agent-1')).revision.id, 'managed-edit');
  await assert.rejects(saveToolSelection(store, 'agent-1', { ...choice, added_tools: [] }, {}, async () => {
    await store.agents.addRevision({ agentId: 'agent-1', id: 'raced', kind: 'agentic', body: remapped.revision.body, ifCurrent: 'managed-edit',
      settingsGuards: [{ key: 'fixture-source', fields: { active: false } }] });
  }), error => error.code === 'precondition_failed');
  assert.deepEqual(await readToolSelection(store, 'agent-1'), before);
});

test('tools-only refresh still stages changed setup or non-tool configuration and never caches across requests or agents', async t => {
  let probes = 0, readiness = 0, revision = 0, extra = {}, reads = [];
  const x = await setup(t, {
    verifyDestination: async () => { probes++; }, verifyReadiness: async () => { readiness++; },
    read: async (id, digest) => { reads.push([id, digest]); return structuredClone(x.saved.get(digest)); },
    prepare: async (_entry, value) => ({ revision: { id: 'prepared', kind: 'agentic',
      body: { instructions: value.instructions.text, tools: [`mcp:fixture/tool${revision}`], skills: {}, ...extra } } }),
  });
  const first = snapshot('a', { scope: 'setup' }); await x.push(first); await x.sync.move('agent-1');
  for (const changed of [{ instructions: 'new' }, { computer: { kind: 'sandbox', provider: 'changed' } }, { place: { mode: 'runner' } },
    { model: 'other' }, { thinking: 'high' }, { harness: 'pi' }, { skills: { 'task/SKILL.md': 'a'.repeat(64) } }]) {
    extra = changed; revision++;
    const before = probes;
    assert.equal(await x.sync.forRequest().reconcile('agent-1', { destination: true, snapshot: first.digest, toolsOnly: true }), 'applied');
    assert.equal(probes, before + 1, 'a non-tool change retains full destination verification');
  }
  assert.equal(readiness, 0);
  const later = snapshot('b', { scope: 'setup' }); await x.push(later, 1); revision++;
  const before = probes;
  await x.sync.forRequest().reconcile('agent-1', { destination: true, snapshot: later.digest, toolsOnly: true });
  assert.equal(probes, before + 1, 'changed immutable setup cannot reuse physical preparation');
  reads = [];
  const request = x.sync.forRequest();
  await Promise.all([request.options.read('agent-1', later.digest), request.options.read('agent-1', later.digest)]);
  await request.options.read('agent-2', later.digest);
  await request.options.read('agent-1', first.digest);
  await x.sync.forRequest().options.read('agent-1', later.digest);
  assert.deepEqual(reads, [['agent-1', later.digest], ['agent-2', later.digest], ['agent-1', first.digest], ['agent-1', later.digest]]);
  x.saved.set(first.digest, later);
  await assert.rejects(x.sync.forRequest().options.read('agent-1', first.digest), error => error instanceof SnapshotError && error.code === 'corrupt');
});

for (const [runtime, harness, permissions] of [
  ['claude-code', 'claude-agent', { defaultMode: 'bypassPermissions', tools: ['Read'] }],
  ['codex', 'codex', { sandbox_mode: 'danger-full-access', approval_policy: 'never', web_search: 'disabled', project_trust: 'trusted' }],
  ['pi', 'pi', { tools: ['read'], project_trust: 'trusted' }],
  ['opencode', 'opencode', { dialect: 'opencode', rules: { read: 'allow', task: 'deny', todowrite: 'deny' } }],
  ['goose', 'goose', { dialect: 'goose', mode: 'approve', user: { always_allow: [], ask_before: [], never_allow: [] } }],
  ['cursor', 'cursor', { dialect: 'cursor', allow: [], deny: [] }],
  ['antigravity', 'antigravity', { dialect: 'antigravity', mode: 'request-review', allow: [], ask: [], deny: [] }],
]) test(`${runtime} Move prepares its source policy, requires the reviewed snapshot and retries without another revision`, async t => {
  const selected = { ...source, runtime };
  let preparations = 0;
  const x = await setup(t, {
    authorize: async () => ({ source: selected, captureRevision: 'rev-1', guards: [{ key: 'fixture-source', fields: { active: true, generation: 1 } }] }),
    prepare: async (_entry, value) => {
      preparations++;
      // Only independently configured destination services are fixtures; source validation,
      // policy mapping, revision preparation and the serialized Move all use production code.
      return prepareSource(value, {
        model: async current => ({ sourceModel: current.configuration.model, model: 'fixture-provider/explicit-model', harness }),
        tool: async () => { throw new Error('A read-only fixture requested an external tool.'); },
        policy: async (current, external) => sourcePolicy(current, [{ id: 'docker', available: true, network: 'allowlist' }], external),
        credentials: async names => ({ resolved: names }),
        check: async () => ({ warnings: [], stamp: {} }),
      });
    },
  });
  const captured = digit => {
    const value = snapshot(digit, { scope: 'setup', source: selected, configuration: {
      model: 'explicit-model', permissions, tools: [], credentials: [],
      native_tools: { version: 'fixture', complete: true, source: 'versioned-runtime', capabilities: ['file_read'], disabled: [] },
    } });
    return { ...value, digest: sourceSnapshotDigest(value) };
  };
  const reviewed = captured('a'), newer = captured('b');
  await x.push(reviewed);
  await x.push(newer, 1);
  await assert.rejects(x.sync.move('agent-1', { snapshot: reviewed.digest }), error => error.code === 'precondition_failed');
  assert.equal((await x.store.agents.get('agent-1')).currentRevision, 'rev-1');
  assert.equal(preparations, 0, 'a stale approval cannot prepare the newer setup');
  const moved = await x.sync.move('agent-1', { snapshot: newer.digest });
  assert.equal(moved.agent.id, 'agent-1');
  assert.equal(moved.revision.body.harness, harness);
  assert.equal(moved.revision.body.instructions, 'Instructions b');
  assert.deepEqual(moved.revision.body.tools, ['read']);
  assert.equal(moved.revision.body.sourceSync.snapshot, newer.digest);
  assert.equal(moved.revision.body.sourceSync.project, newer.digest);
  assert.equal(moved.revision.body.maxCostUsd, undefined);
  assert.equal((await x.sync.move('agent-1', { snapshot: newer.digest })).revision.id, moved.revision.id);
  assert.equal(preparations, 1, 'retry cannot prepare or transfer ownership twice');
  await assert.rejects(x.sync.move('agent-1', { snapshot: reviewed.digest }), error => error.code === 'precondition_failed');
});

test('a snapshot published during Move preparation cannot cross the reviewed snapshot transaction fence', async t => {
  let publish;
  const x = await setup(t, { prepare: async () => {
    await publish();
    return { revision: { id: 'prepared', kind: 'agentic', body: { instructions: 'Reviewed setup.' } } };
  } });
  await x.push(snapshot('a'));
  publish = () => x.push(snapshot('b'), 1);
  await assert.rejects(x.sync.move('agent-1', { snapshot: 'a'.repeat(64) }), StoreConstraint);
  assert.equal((await x.store.agents.get('agent-1')).currentRevision, 'rev-1');
  assert.equal((await x.store.agents.revisions('agent-1')).length, 1);
});

test("incomplete, stale, duplicate and wrong-target uploads preserve the last complete version", async (t) => {
  const x = await setup(t);
  await x.push(snapshot("a"));
  await x.push(snapshot("b", { complete: false, blockers: [{ code: "missing-tool", message: "Connect the required tool." }] }), 1);
  assert.equal((await x.sync.get("agent-1")).snapshot, "a".repeat(64));
  await assert.rejects(x.sync.move("agent-1"), /Connect the required tool/);
  await assert.rejects(x.push(snapshot("c"), 0), /changed while syncing/);
  await assert.rejects(x.push(snapshot("c"), 1), /changed while syncing/);
  await assert.rejects(x.push(snapshot("c", { source: { ...source, project: "/different" } }), 2), /different source target/);
  await x.push(snapshot("c"), 2);
  const same = await x.push(snapshot("c"), 2);
  assert.equal(same.sequence, 2);
  assert.equal((await x.store.agents.revisions("agent-1")).length, 1, "sync before Move writes no execution revisions");
});

test("revocation during persistence cannot publish the completed snapshot", async (t) => {
  let revoke;
  const x = await setup(t, { persist: async () => revoke() });
  revoke = () => x.store.settings.put("fixture-source", { active: false, generation: 2 });
  await assert.rejects(x.push(snapshot("a")), StoreConstraint);
  assert.equal((await x.sync.get("agent-1")).snapshot, undefined);
  assert.equal((await x.store.agents.get("agent-1")).currentRevision, "rev-1");
});

test("owner disabling during preparation fences Move and keeps the original agent usable", async (t) => {
  let disable;
  const x = await setup(t, { prepare: async () => { await disable(); return { revision: { id: "prepared", kind: "agentic", body: { instructions: "Managed." } } }; } });
  disable = () => x.sync.setEnabled("agent-1", false);
  await x.push(snapshot("a"));
  await assert.rejects(x.sync.move("agent-1"), StoreConstraint);
  assert.equal((await x.store.agents.get("agent-1")).currentRevision, "rev-1");
  await assert.rejects(x.push(snapshot("b"), 1), /off or its grant changed/);
  assert.ok(await x.store.settings.get(sourceKey("agent-1")), "disabled ownership is retained");
});

test("a run admitted during destination preparation refuses Move without sacrificing the run", async (t) => {
  let admit;
  const x = await setup(t, { prepare: async () => { await admit(); return { revision: { id: "prepared", kind: "agentic", body: { instructions: "Managed." } } }; } });
  admit = () => x.store.runs.create({ id: "source-run", agentId: "agent-1", revisionId: "rev-1", expectedCurrent: "rev-1" });
  await x.push(snapshot("a"));
  await assert.rejects(x.sync.move("agent-1"), error => error.code === "agent_not_runnable" && error.status === 409 && /active runs/.test(error.message));
  assert.equal((await x.store.runs.get("source-run")).state, "queued");
  assert.equal((await x.store.agents.get("agent-1")).currentRevision, "rev-1");
});

test("native omission reconciliation refuses a concurrent run and cannot overwrite a newer tool selection", async t => {
  let store, admit = async () => {};
  const x = await setup(t, { prepare: async (_entry, value) => {
    await admit();
    const { record, guards } = await guardedToolSelection(store, 'agent-1');
    return { revision: { id: 'prepared', kind: 'agentic', body: { instructions: value.instructions.text, tools: ['read'] } }, guards, toolSelection: toolSelectionDigest(record) };
  } }); store = x.store;
  const captured = snapshot('a', { scope: 'setup' }); await x.push(captured);
  const moved = await x.sync.move('agent-1');
  const choice = { snapshot: captured.digest, source_tools: [], added_tools: [], native_exclusions: ['subagents'] };
  const before = await readToolSelection(store, 'agent-1');
  admit = () => store.runs.create({ id: 'concurrent-native-run', agentId: 'agent-1', revisionId: moved.revision.id, expectedCurrent: moved.revision.id });
  await assert.rejects(saveToolSelection(store, 'agent-1', choice, {}, () => x.sync.reconcile('agent-1', {
    destination: true, snapshot: captured.digest, toolsOnly: true, ifNoActiveRuns: true,
  }), before), error => error.code === 'agent_not_runnable');
  assert.equal((await store.runs.get('concurrent-native-run')).state, 'queued');
  assert.equal((await store.agents.get('agent-1')).currentRevision, moved.revision.id);
  assert.deepEqual(await readToolSelection(store, 'agent-1'), before);
  await saveToolSelection(store, 'agent-1', { ...choice, native_exclusions: [], added_tools: ['monid:apify/search'] }, {});
  const newer = await readToolSelection(store, 'agent-1');
  await assert.rejects(saveToolSelection(store, 'agent-1', choice, {}, undefined, before), error => error.code === 'precondition_failed');
  assert.deepEqual(await readToolSelection(store, 'agent-1'), newer, 'a native-only edit cannot discard concurrently saved catalogue choices');
});

test("sync applies once after Move, and a managed edit pauses future setup changes", async (t) => {
  const x = await setup(t);
  await x.push(snapshot("a"));
  await x.sync.move("agent-1");
  await x.push(snapshot("b"), 1);
  assert.equal(await x.sync.reconcile("agent-1"), "applied");
  const synced = await getAgent(x.store, "agent-1");
  assert.equal(synced.revision.body.instructions, "Instructions b");
  assert.equal(await x.sync.reconcile("agent-1"), "unchanged");
  const edited = await commitAgent(x.store, synced, { definition: { instructions: "Keep my managed instructions." } });
  assert.deepEqual(edited.revision.body.sourceSync, synced.revision.body.sourceSync, "ordinary edits retain provenance and its prior baseline");
  await x.push(snapshot("c"), 2);
  assert.equal(await x.sync.reconcile("agent-1"), "conflict");
  assert.equal((await getAgent(x.store, "agent-1")).revision.body.instructions, "Keep my managed instructions.");
});

test("destination preparation failure makes no half-move or new revision", async (t) => {
  const failure = new Error("Sign in to the destination model.");
  const x = await setup(t, { prepare: async () => { throw failure; } });
  await x.push(snapshot("a"));
  await assert.rejects(x.sync.move("agent-1"), (error) => error === failure);
  assert.equal((await x.store.agents.revisions("agent-1")).length, 1);
  assert.equal((await x.sync.get("agent-1")).snapshot, "a".repeat(64));
});

test('source project and skill asset updates do not silently bypass a managed project checkpoint', async t => {
  const x = await setup(t);
  const initial = snapshot('a', { entries: [{ path: 'skills/task/script.sh', role: 'skill', type: 'file', mode: 493, bytes: 3, sha256: '1'.repeat(64) }] });
  await x.push(initial);
  const moved = await x.sync.move('agent-1');
  const body = { ...moved.revision.body, sourceSync: { ...moved.revision.body.sourceSync, project: 'd'.repeat(64) } };
  await x.store.agents.addRevision({ agentId: 'agent-1', id: 'checkpoint', kind: 'agentic', body, ifCurrent: moved.revision.id });
  await x.push(snapshot('b', { entries: [{ ...initial.entries[0], sha256: '2'.repeat(64) }] }), 1);
  assert.equal(await x.sync.reconcile('agent-1'), 'conflict');
  assert.equal((await x.store.agents.get('agent-1')).currentRevision, 'checkpoint');
  await assert.rejects(x.sync.useSource('agent-1', { revision: moved.revision.id, snapshot: 'b'.repeat(64) }), error => error.code === 'precondition_failed');
  const chosen = await x.sync.useSource('agent-1', { revision: 'checkpoint', snapshot: 'b'.repeat(64) });
  assert.equal(chosen.revision.body.sourceSync.project, 'b'.repeat(64));
  assert.equal((await x.store.agents.revision('checkpoint')).body.sourceSync.project, 'd'.repeat(64), 'the managed version stays in history');
});

test('destination rebind applies the same snapshot once, keeps managed project checkpoints and refuses managed setting conflicts', async t => {
  let server = 'old';
  const x = await setup(t, { prepare: async (_entry, value) => ({ revision: { id: 'prepared', kind: 'agentic',
    body: { instructions: value.instructions.text, tools: [`mcp:${server}/read`], skills: {}, harness: 'codex', learning: false } } }) });
  await x.push(snapshot('a'));
  const moved = await x.sync.move('agent-1');
  await x.store.agents.addRevision({ agentId: 'agent-1', id: 'managed-checkpoint', kind: 'agentic', ifCurrent: moved.revision.id,
    body: { ...moved.revision.body, sourceSync: { ...moved.revision.body.sourceSync, project: 'd'.repeat(64) } } });
  server = 'new';
  assert.equal(await x.sync.reconcile('agent-1', { destination: true }), 'applied');
  const updated = await getAgent(x.store, 'agent-1');
  assert.deepEqual(updated.revision.body.tools, ['mcp:new/read']);
  assert.equal(updated.revision.body.sourceSync.snapshot, 'a'.repeat(64));
  assert.equal(updated.revision.body.sourceSync.project, 'd'.repeat(64));
  assert.equal(await x.sync.reconcile('agent-1', { destination: true }), 'unchanged');
  assert.equal((await getAgent(x.store, 'agent-1')).revision.id, updated.revision.id);
  const later = snapshot('b', { instructions: snapshot('a').instructions });
  await x.push(later, 1);
  assert.equal(await x.sync.reconcile('agent-1', { destination: true, snapshot: later.digest }), 'applied', 'new source provenance must advance even when prepared settings are identical');
  const advanced = await getAgent(x.store, 'agent-1');
  assert.equal(advanced.revision.body.sourceSync.snapshot, later.digest);
  assert.equal(advanced.revision.body.sourceSync.project, 'd'.repeat(64));
  await commitAgent(x.store, advanced, { definition: { instructions: 'Keep managed instructions.', tools: ['mcp:new/read'] } });
  server = 'third';
  assert.equal(await x.sync.reconcile('agent-1', { destination: true }), 'conflict');
  const kept = await getAgent(x.store, 'agent-1');
  assert.equal(kept.revision.body.instructions, 'Keep managed instructions.');
  assert.deepEqual(kept.revision.body.tools, ['mcp:new/read']);
});

test('source publication preflight checks the same grant, sequence and digest without persisting or changing execution', async t => {
  const x = await setup(t), input = { generation: x.grant.generation, sequence: 0, snapshot: 'a'.repeat(64) };
  assert.deepEqual(await x.sync.checkPublish('agent-1', input), x.grant);
  assert.deepEqual(await x.sync.get('agent-1'), x.grant);
  assert.equal(x.saved.size, 0); assert.equal(x.preparations(), 0);
  assert.equal((await x.store.agents.get('agent-1')).currentRevision, 'rev-1');
  await x.push(snapshot('a'));
  const published = await x.sync.get('agent-1');
  assert.deepEqual(await x.sync.checkPublish('agent-1', input), published, 'exact replay remains eligible');
  await x.sync.checkPublish('agent-1', { ...input, sequence: 1, snapshot: 'b'.repeat(64) });
  assert.deepEqual(await x.sync.get('agent-1'), published); assert.equal(x.saved.size, 1);
  for (const bad of [{ ...input, snapshot: 'b'.repeat(64) }, { ...input, sequence: -1 }, { ...input, snapshot: 'invalid' }, { ...input, generation: 'old' }]) {
    await assert.rejects(x.sync.checkPublish('agent-1', bad));
  }
  await x.sync.setEnabled('agent-1', false);
  await assert.rejects(x.sync.checkPublish('agent-1', { ...input, sequence: 1, snapshot: 'b'.repeat(64) }), /off or its grant changed/);
  await assert.rejects(x.push(snapshot('b'), 1), /off or its grant changed/, 'a successful earlier preflight cannot authorize a later publication');
  assert.equal(x.saved.size, 1);
});

test('publication preflight refuses a different source authority or revoked durable guard before any storage write', async t => {
  let selected = source;
  const x = await setup(t, { authorize: async () => ({ source: selected, captureRevision: 'rev-1', guards: [{ key: 'fixture-source', fields: { active: true, generation: 1, context: { workspace: 'fixture-team', scopes: ['setup'] }, optional: undefined } }] }) });
  const input = { generation: x.grant.generation, sequence: 0, snapshot: 'a'.repeat(64) };
  await x.store.settings.put('fixture-source', { active: true, generation: 1, context: { scopes: ['setup'], workspace: 'fixture-team' } });
  assert.deepEqual(await x.sync.checkPublish('agent-1', input), x.grant, 'JSON object field order does not change durable guard meaning');
  await x.store.settings.put('fixture-source', { active: true, generation: 1, context: { scopes: ['setup'], workspace: 'fixture-team' }, optional: null });
  await assert.rejects(x.sync.checkPublish('agent-1', input), 'a missing guarded field must not silently become explicit null');
  selected = { ...source, project: '/another/target' };
  await assert.rejects(x.sync.checkPublish('agent-1', input), /does not own/);
  selected = source;
  await x.store.settings.put('fixture-source', { active: false, generation: 2 });
  await assert.rejects(x.sync.checkPublish('agent-1', input));
  await assert.rejects(x.push(snapshot('a')));
  assert.equal(x.saved.size, 0); assert.deepEqual(await x.sync.get('agent-1'), x.grant);
});


test("destination repository rebind and later source sync retain original tools and keep earlier run revisions scoped", async t => {
  const { bindSourceRepository, repositoryAddition, sourceRepository, repositoryRunGuards } = await import('../dist/source-sync/repository.js');
  const { mcpSourceKey, storedSource } = await import('../dist/mcp-sources.js');
  const { composioMadeKey, storedMade } = await import('../dist/composio-made.js');
  let x, count = 0;
  x = await setup(t, { prepare: async (_entry, value) => {
    const addon = await repositoryAddition(x.store, 'agent-1');
    assert.equal(addon.blockers, undefined);
    return { revision: { id: `prepared-${++count}`, kind: 'agentic', body: { instructions: value.instructions.text,
      tools: ['read', 'mcp:original/lookup', ...addon.tools], toolSettings: addon.toolSettings, skills: {}, harness: 'codex', learning: false } }, guards: addon.guards, mcpGuards: addon.mcpGuards };
  } });
  await x.store.mcp.put({ name: 'github', url: 'https://backend.composio.dev/mcp/fixture', auth: 'headers', sealed: null,
    tools: [{ name: 'GITHUB_GET_REPOSITORY_CONTENT', input_schema: { type: 'object', required: ['owner','repo','path'], properties: Object.fromEntries(['owner','repo','path','ref'].map(key => [key, { type: 'string' }])) } }] });
  const row = await x.store.mcp.server('github');
  await x.store.settings.put(mcpSourceKey(row.name), storedSource({ source: 'composio', toolkit: 'github' }, row, false, true));
  await x.store.settings.put(composioMadeKey(row.name), storedMade({ user: 'per_run', auth_config: null, accounts: [], per_run: true, key_env: 'COMPOSIO_API_KEY' }, row));
  const choice = { server: 'github', owner: 'acme', repo: 'widgets', ref: 'a'.repeat(40) };
  await bindSourceRepository(x.store, 'agent-1', choice, true);
  const repository = destinationPreparation(x.store, 'agent-1', { env: () => ({}), boxes: () => [],
    check: async () => ({ warnings: [], stamp: {} }), projectExecution: async () => ({ storage: 'local', isolation: 'process' }) });
  for (const disallowedTools of [['mcp__*'], 'Bash, mcp__*', ['mcp__github__GITHUB_GET_REPOSITORY_CONTENT']]) {
    const denied = await repository.additions({ source: { runtime: 'claude-code' }, configuration: { tools: [], permissions: { disallowedTools } } });
    assert.equal(denied.blockers?.[0].code, 'tool_selection', 'a verified repository connection cannot bypass the source deny');
  }
  const aliasedSource = { name: 'github-src', transport: 'http', url: row.url, credentials: [],
    selection: { dialect: 'claude', allow: null, deny: ['mcp__github-src__GITHUB_GET_REPOSITORY_CONTENT'] }, resources: [] };
  for (const selected of [true, false]) {
    await x.store.settings.put('source-sync.tool-selection.agent-1', { selection: { snapshot: 'a'.repeat(64),
      source_tools: [{ name: aliasedSource.name, selected }], added_tools: [] } });
    const aliased = await repository.additions({ source: { runtime: 'claude-code' }, configuration: {
      tools: [aliasedSource], permissions: { disallowedTools: aliasedSource.selection.deny } } });
    assert.equal(aliased.blockers?.[0].code, 'tool_selection', 'repository aliases cannot restore denied or deselected source operations');
  }
  await x.store.settings.remove('source-sync.tool-selection.agent-1');
  const allowed = await repository.additions({ source: { runtime: 'claude-code' }, configuration: { tools: [], permissions: { disallowedTools: ['mcp__docs__*'] } } });
  assert.deepEqual(allowed.tools, ['mcp:github/GITHUB_GET_REPOSITORY_CONTENT']);
  await x.push(snapshot('a')); const first = await x.sync.move('agent-1');
  const key = 'mcp:github/GITHUB_GET_REPOSITORY_CONTENT';
  assert.equal(first.revision.body.toolSettings[key].pin.ref, choice.ref);
  await bindSourceRepository(x.store, 'agent-1', { ...choice, ref: 'b'.repeat(40) }, true, async () => {
    assert.equal((await sourceRepository(x.store, 'agent-1')).state, 'needs_attention');
    assert.notEqual(await x.sync.reconcile('agent-1', { destination: true, snapshot: 'a'.repeat(64) }), 'conflict');
  });
  assert.equal((await x.store.agents.revision(first.revision.id)).body.toolSettings[key].pin.ref, choice.ref);
  await assert.rejects(repositoryRunGuards(x.store, 'agent-1', first.revision.body), /repository/);
  await x.push(snapshot('b'), 1); await x.sync.reconcile('agent-1');
  let current = await getAgent(x.store, 'agent-1');
  assert.deepEqual(current.revision.body.tools, ['read', 'mcp:original/lookup', key]);
  assert.equal(current.revision.body.toolSettings[key].pin.ref, 'b'.repeat(40));
  await bindSourceRepository(x.store, 'agent-1', { remove: true }, true, () => x.sync.reconcile('agent-1', { destination: true, snapshot: 'b'.repeat(64) }));
  current = await getAgent(x.store, 'agent-1');
  assert.deepEqual(current.revision.body.tools, ['read', 'mcp:original/lookup']);
  assert.equal(await sourceRepository(x.store, 'agent-1'), undefined);
  await assert.rejects(repositoryRunGuards(x.store, 'agent-1', first.revision.body), /repository/);
  assert.ok((await repositoryRunGuards(x.store, 'agent-1', current.revision.body)).length);
  await bindSourceRepository(x.store, 'agent-1', { pending: true }, true);
  await assert.rejects(repositoryRunGuards(x.store, 'agent-1', current.revision.body), /repository/);
});

for (const runtime of ['claude-code', 'codex', 'pi']) test(`${runtime} source Move checks the actual Daytona folder mode before activation or project preparation`, async t => {
  let mode = 1, projectPreparations = 0;
  const selected = { ...source, runtime };
  const permissions = runtime === 'claude-code' ? { defaultMode: 'bypassPermissions', tools: ['Read'] }
    : runtime === 'codex' ? { sandbox_mode: 'danger-full-access', approval_policy: 'never', web_search: 'disabled', project_trust: 'trusted' }
      : { tools: ['read'], project_trust: 'trusted' };
  const x = await setup(t, {
    authorize: async () => ({ source: selected, captureRevision: 'rev-1', guards: [{ key: 'fixture-source', fields: { active: true, generation: 1 } }] }),
    prepare: async (_entry, value) => prepareSource(value, {
      model: async current => ({ sourceModel: current.configuration.model, model: 'fixture-provider/explicit-model', harness: runtime === 'claude-code' ? 'claude-agent' : runtime }),
      tool: async () => { throw new Error('No external tools in this fixture.'); },
      policy: async (current, external) => sourcePolicy(current, [{ id: 'daytona', available: true, network: 'allowlist' }], external),
      credentials: async names => ({ resolved: names }),
      // The production computer resolver performs its real mount/key check; it cannot launch a computer.
      check: async revision => {
        const result = await computerReadiness(revision.body.computer ?? { kind: 'none' }, mode, KINDS,
          async name => name === 'DAYTONA_API_KEY' ? 'fake-test-key' : undefined);
        return { warnings: 'refused' in result ? [{ field: 'definition.computer', reason: 'not_set_up_here', message: result.refused }] : [], stamp: {} };
      },
    }),
    verifyDestination: async () => { projectPreparations++; },
  });
  const value = snapshot('a', { scope: 'setup', source: selected, configuration: { model: 'explicit-model', permissions, tools: [], credentials: [],
    native_tools: { version: 'fixture', complete: true, source: 'versioned-runtime', capabilities: ['file_read'], disabled: [] } } });
  value.digest = sourceSnapshotDigest(value);
  await x.push(value);
  await assert.rejects(x.sync.move('agent-1', { snapshot: value.digest }), /Mode 1 runs a sandbox only on Docker/);
  assert.equal((await x.store.agents.get('agent-1')).currentRevision, 'rev-1', 'a refused Move cannot activate a managed revision');
  assert.equal(projectPreparations, 0, 'a refused destination cannot prepare a project');
  assert.equal((await x.sync.get('agent-1')).snapshot, value.digest, 'the uploaded setup remains available');
  mode = 2;
  const moved = await x.sync.move('agent-1', { snapshot: value.digest });
  assert.deepEqual(moved.revision.body.computer, { kind: 'sandbox', provider: 'daytona' });
  assert.deepEqual(moved.revision.body.place, { mode: 'sandbox', box: 'daytona' });
  assert.equal(moved.revision.body.sourceSync.snapshot, value.digest);
  assert.equal(projectPreparations, 1, 'supported Mode 2 prepares once and keeps the reviewed setup');
});


test('accepted setup cache restore retains exact source ownership and managed revision, and refuses changed project or corrupt cache', async t => {
  let writes = 0, afterWrite = async () => {};
  const saved = new Map();
  const x = await setup(t, {
    persist: async (_id, value) => { writes++; saved.set(value.digest, structuredClone(value)); await afterWrite(); },
    read: async (_id, digest) => { if (!saved.has(digest)) throw new SnapshotError('missing', 'Missing fixture cache.'); return structuredClone(saved.get(digest)); },
  });
  const value = snapshot('a', { scope: 'setup' }); value.digest = sourceSnapshotDigest(value);
  await x.push(value);
  const moved = await x.sync.move('agent-1'), original = await x.sync.get('agent-1');
  const revision = structuredClone(moved.revision);
  await x.store.runs.create({ id: 'interrupted', agentId: 'agent-1', revisionId: revision.id }, { body: { input: { content: 'Work.' }, title: 'Work', place: { mode: 'runner' },
    source_project: { version: 1, sourceId: original.id, baselineRevision: revision.id, digest: value.digest, receipt: 'd'.repeat(64) } } });
  const claim = await x.store.claim('interrupted', 'fixture-runner', { leaseMs: 60_000 }), journal = x.store.journal(claim);
  await commitWrites(journal, [{ type: 'conversation', value: { id: 1 } }], BACKGROUND_CONTEXT);
  const end = await journal.mintId(); journal.stage({ run: { state: 'ended' }, effect: end });
  await commitWrites(journal, [{ type: 'entry', value: { id: end, conversationId: 1, kind: 'agentrun.end', data: { state: 'ended',
    projectCheckpoint: { version: 1, status: 'uncertain', sourceId: original.id, runId: 'interrupted', epoch: claim.epoch, reason: 'project_not_settled' } } } }], BACKGROUND_CONTEXT);
  await journal.close();
  const issues = await unresolvedProjects(x.store, 'agent-1'); assert.equal(issues.length, 1);
  saved.clear(); writes = 0;
  assert.deepEqual(await x.sync.restore('agent-1', value), { digest: value.digest, scope: 'setup', restored: true });
  assert.deepEqual(await x.sync.get('agent-1'), original);
  assert.deepEqual((await getAgent(x.store, 'agent-1')).revision, revision);
  assert.deepEqual(await unresolvedProjects(x.store, 'agent-1'), issues, 'cache hydration cannot acknowledge or hide an interrupted project receipt');
  assert.equal(writes, 1);
  await x.sync.restore('agent-1', value);
  assert.equal(writes, 1, 'an identical existing cache needs no write');
  for (const extra of [{ source: { ...source, project: '/other' } }, { scope: 'project' }, { instructions: { text: 'unaccepted', layers: [] } }]) {
    const bad = { ...value, ...extra }; bad.digest = sourceSnapshotDigest(bad);
    await assert.rejects(x.sync.restore('agent-1', bad));
  }
  await assert.rejects(x.sync.restore('agent-1', { ...value, digest: '0'.repeat(64) }));
  await assert.rejects(x.sync.restore('agent-other', value));
  assert.equal(writes, 1, 'invalid or unaccepted bytes are refused before storage');
  const entry = await getAgent(x.store, 'agent-1');
  await x.store.agents.addRevision({ agentId: 'agent-1', id: 'edited-project', kind: 'agentic', ifCurrent: entry.revision.id, body: { ...entry.revision.body,
    sourceSync: { ...entry.revision.body.sourceSync, project: 'f'.repeat(64) } } });
  saved.clear();
  await assert.rejects(x.sync.restore('agent-1', value));
  assert.equal(writes, 1, 'restoring the original upload cannot overwrite a newer managed checkpoint');
});

test('setup cache restoration refuses state drift during persistence and corrupt readback without publishing a new cursor', async t => {
  for (const drift of ['source', 'revision', 'readback', 'corrupt']) await t.test(drift, async t => {
    let saved, during = async () => {}, writes = 0, corrupt = false;
    const x = await setup(t, {
      persist: async (_id, value) => { writes++; saved = structuredClone(value); await during(); },
      read: async () => { if (corrupt) throw new SnapshotError('corrupt', 'Invalid fixture cache.'); if (!saved) throw new SnapshotError('missing', 'Missing fixture cache.'); return saved; },
    });
    const value = snapshot('a', { scope: 'setup' }); value.digest = sourceSnapshotDigest(value);
    await x.push(value); const before = await x.sync.get('agent-1'); saved = undefined; writes = 0;
    if (drift === 'corrupt') corrupt = true;
    during = async () => {
      if (drift === 'source') await x.sync.setEnabled('agent-1', false);
      if (drift === 'revision') await commitAgent(x.store, await getAgent(x.store, 'agent-1'), { definition: { instructions: 'Edited.' } });
      if (drift === 'readback') saved = { ...saved, instructions: { text: 'changed', layers: [] } };
    };
    await assert.rejects(x.sync.restore('agent-1', value));
    assert.equal(writes, drift === 'corrupt' ? 0 : 1);
    assert.equal((await x.sync.get('agent-1')).snapshot, before.snapshot);
    assert.equal((await x.sync.get('agent-1')).sequence, drift === 'source' ? -1 : before.sequence, 'only the concurrent explicit pause changes the cursor');
    assert.equal(x.preparations(), 0, 'cache restoration never prepares or activates execution');
  });
});

for (const replacing of [false, true]) test(`a ${replacing ? "replacement" : "first"} source account bind cannot overwrite a concurrent accepted choice`, async t => {
  const { bindSourceTool, sourceToolConnections } = await import('../dist/source-sync/destination.js');
  const first = await storeOn(t), { store: other } = await storeOn(t, { file: first.file, role: "runner", clock: first.clock });
  const source = { name: 'docs', transport: 'http', url: 'https://docs.example.test/mcp', credentials: [],
    selection: { dialect: 'exact', allow: ['read'], deny: [] }, resources: [] };
  for (const name of ['old', 'accepted', 'late']) await first.store.mcp.put({ name, url: source.url, auth: 'none', sealed: null,
    tools: [{ name: 'read', input_schema: { type: 'object', properties: {} } }] });
  if (replacing) await bindSourceTool(first.store, 'agent-1', source, 'old');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const get = first.store.settings.get.bind(first.store.settings); let waited = false;
  const waiting = { ...first.store, settings: { ...first.store.settings, get: async key => {
    const value = await get(key);
    if (!waited && key.startsWith('source-sync.tool.agent-1.')) { waited = true; entered.resolve(); await release.promise; }
    return value;
  } } };
  const late = bindSourceTool(waiting, 'agent-1', source, 'late');
  await entered.promise;
  await bindSourceTool(other, 'agent-1', source, 'accepted');
  const rejected = assert.rejects(late, error => error.code === 'precondition_failed');
  release.resolve(); await rejected;
  const [status] = await sourceToolConnections(first.store, 'agent-1', { configuration: { tools: [source] } });
  assert.equal(status.selected, 'accepted');
});


test('a source account rebind refuses malformed previous server identity without changing the record', async t => {
  const { bindSourceTool } = await import('../dist/source-sync/destination.js');
  const { store } = await storeOn(t);
  const source = { name: 'docs', transport: 'http', url: 'https://docs.example.test/mcp', credentials: [],
    selection: { dialect: 'exact', allow: ['read'], deny: [] }, resources: [] };
  await store.mcp.put({ name: 'docs', url: source.url, auth: 'none', sealed: null,
    tools: [{ name: 'read', input_schema: { type: 'object', properties: {} } }] });
  await bindSourceTool(store, 'agent-1', source, 'docs');
  const [row] = await store.settings.all({ prefix: 'source-sync.tool.agent-1.' });
  for (const server of [undefined, null, '', 'bad/name']) {
    const malformed = { ...row.value, server }; delete malformed.retired;
    await store.settings.put(row.key, malformed);
    const before = await store.settings.get(row.key);
    await assert.rejects(bindSourceTool(store, 'agent-1', source, 'docs'), error => error.code === 'agent_not_runnable');
    assert.deepEqual(await store.settings.get(row.key), before, 'a malformed prior identity is never extended or replaced');
  }
});
