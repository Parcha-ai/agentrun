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

for (const [runtime, harness, permissions] of [
  ['claude-code', 'claude-agent', { defaultMode: 'bypassPermissions', tools: ['Read'] }],
  ['codex', 'codex', { sandbox_mode: 'danger-full-access', approval_policy: 'never', web_search: 'disabled', project_trust: 'trusted' }],
  ['pi', 'pi', { tools: ['read'], project_trust: 'trusted' }],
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
