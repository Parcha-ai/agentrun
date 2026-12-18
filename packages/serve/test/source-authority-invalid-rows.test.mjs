import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { getAgent } from "../dist/agents-store.js";
import { RemoteConnectors } from "../dist/native/remote.js";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { launchBody } from "../dist/run-launch.js";
import { startRun } from "../dist/runs-over-store.js";
import { acknowledgeProjects, unresolvedProjects } from "../dist/source-sync/checkpoint-gate.js";
import { projectCandidate } from "../dist/source-sync/checkpoints.js";
import { SourceSync, sourceKey } from "../dist/source-sync/registry.js";
import { checkpointAckPrefix } from "../dist/source-sync/store.js";
import { storeOn, T0 } from "./store-helpers.mjs";

const native = {
  runtime: "codex", machine_id: "fixture-machine", project: "/fixture/project", selector: { kind: "project" },
  version: "fixture", model: null, fingerprint: "a".repeat(64), configuration: [], skills: [], mcp_servers: [], connected: true,
  state: "ready", issues: [], capabilities: { launch: true, learning: true, workflows: false, approval: "unavailable", usage: true },
};

function trace(kind, value) {
  if (process.env.SOURCE_AUTHORITY_TRACE === "1") console.log(`authority ${kind}`, JSON.stringify(value));
}

async function registryFixture(t) {
  const { store } = await storeOn(t);
  const broker = new RemoteConnectors(store, () => T0);
  const capabilities = { native_execution: true, config_sync: true };
  const enrollment = await broker.enroll({ capabilities });
  const { connector, credential } = await broker.register(enrollment.enrollment_token, {
    installation_id: "fixture-installation", operation_id: "register", capabilities,
  });
  await broker.authenticate(connector.id, credential);
  const targetId = "fixture-target";
  const { agent_id: agentId } = await broker.importTarget(connector.id, { target_id: targetId, target: native });
  const calls = [];
  const sync = new SourceSync(store, {
    authorize: async requested => {
      const scope = await broker.syncAuthority(connector.id, targetId);
      assert.equal(scope.agentId, requested);
      const names = { [agentId]: "<agent>", [connector.id]: "<connector>" };
      const guards = scope.authority.guards.map(({ key, fields }) => ({
        key: key.replace(connector.id, names[connector.id]),
        fields: Object.fromEntries(Object.entries(fields).map(([field, value]) => [
          field, field === "credential_hash" ? "<credential-hash>" : names[value] ?? value,
        ])),
      }));
      calls.push(["authorize", guards]);
      return scope.authority;
    },
    persist: async (_agent, snapshot) => { calls.push(["persist", snapshot.digest]); },
    read: async () => assert.fail("publish does not read a snapshot back"),
    prepare: async () => assert.fail("publish does not prepare Move"),
  });
  const grant = await sync.grant(agentId), key = sourceKey(agentId);
  const snapshotOf = text => {
    const snapshot = {
      version: 1, complete: true, source: grant.source, entries: [], blobs: {},
      instructions: { text, layers: [] }, skills: [],
      configuration: { model: null, tools: [], permissions: {}, credentials: [] },
      project: { git: null }, blockers: [],
    };
    return { ...snapshot, digest: sourceSnapshotDigest(snapshot) };
  };
  const publish = (sequence, snapshot) => sync.publish(agentId, { generation: grant.generation, sequence, snapshot });
  return { store, sync, broker, connector, targetId, agentId, key, grant, calls, publish, snapshotOf };
}

const wrongOwner = { code: "forbidden", message: "This source does not own the agent's sync connection." };

test("source publish refuses a different embedded agent before persisting or comparing a row", async t => {
  const { store, agentId, key, calls, publish, snapshotOf } = await registryFixture(t);
  const replace = store.settings.replaceIf;
  t.mock.method(store.settings, "replaceIf", (...args) => {
    if (args[0] === key) {
      calls.push(["replaceIf", args.length, args[1].agent_id === agentId, args[2].agent_id === agentId, args[4].length]);
    }
    return replace.call(store.settings, ...args);
  });
  calls.length = 0;
  const ordinary = await publish(0, snapshotOf("First publication."));
  assert.equal(ordinary.agent_id, agentId);
  assert.equal(ordinary.sequence, 0);
  trace("clean", { probe: "registry-publish", sequence: ordinary.sequence,
    snapshot: ordinary.snapshot, enabled: ordinary.enabled, stored: captureRow(await store.settings.get(key), ordinary), calls });

  const changed = { ...ordinary, agent_id: "different-agent" };
  await store.settings.put(key, changed);
  calls.length = 0;
  const corruptedPublish = await publish(1, snapshotOf("Publication after the mismatch.")).then(
    value => ({ kind: "published", agent: value.agent_id, sequence: value.sequence, snapshot: value.snapshot }),
    error => ({ kind: "refused", code: error.code, message: error.message }),
  );
  const stored = await store.settings.get(key);
  trace("probe", {
    probe: "registry-owner", requestedAgentMatchesConnector: true, embeddedAgentDiffers: stored.agent_id !== agentId,
    outcome: corruptedPublish, sequence: [changed.sequence, stored.sequence], snapshotChanged: changed.snapshot !== stored.snapshot, calls,
  });
  assert.deepEqual(corruptedPublish, { kind: "refused", ...wrongOwner }, "a wrong embedded agent must not publish");
  assert.deepEqual(calls.filter(([op]) => op !== "authorize"), []);
  assert.deepEqual(stored, changed);
});

function captureRow(row, grant) {
  // These values are minted by enrollment and grant. Compare every other field as stored.
  return JSON.parse(JSON.stringify(row)
    .replaceAll(grant.agent_id, "<agent>").replaceAll(grant.id, "<source>")
    .replaceAll(grant.generation, "<generation>").replaceAll(grant.capture_revision, "<revision>")
    .replaceAll(grant.connection.connector_id, "<connector>"));
}

test("source authorization refuses to re-enable a grant with a different embedded agent", async t => {
  const { store, sync, agentId, key, grant } = await registryFixture(t);
  const changed = { ...grant, agent_id: "different-agent", enabled: false };
  await store.settings.put(key, changed);
  const replace = t.mock.method(store.settings, "replaceIf").mock;
  await assert.rejects(sync.setEnabled(agentId, true), wrongOwner);
  assert.equal(replace.callCount(), 0);
  assert.deepEqual(await store.settings.get(key), changed);
});

test("source grant refuses an existing row with a different embedded agent", async t => {
  const { store, sync, agentId, key, grant } = await registryFixture(t);
  const changed = { ...grant, agent_id: "different-agent" };
  await store.settings.put(key, changed);
  const insert = t.mock.method(store.settings, "putIfAbsent").mock;
  await assert.rejects(sync.grant(agentId), { code: "forbidden", message: "This agent already has a different authorized source." });
  assert.equal(insert.callCount(), 1, "the existing row wins the ordinary insert-if-absent");
  assert.deepEqual(await store.settings.get(key), changed);
});

test("a publish retry refuses a different embedded agent found after its first CAS loses", async t => {
  const { store, agentId, key, grant, calls, publish, snapshotOf } = await registryFixture(t);
  const changed = { ...grant, agent_id: "different-agent" };
  const replace = store.settings.replaceIf;
  const cas = [];
  t.mock.method(store.settings, "replaceIf", async (...args) => {
    assert.equal(args[0], key);
    if (!cas.length) await store.settings.put(key, changed);
    const applied = await replace.call(store.settings, ...args);
    cas.push([args[1].agent_id, applied]);
    return applied;
  });
  calls.length = 0;
  await assert.rejects(publish(0, snapshotOf("Concurrent publication.")), {
    code: "forbidden", message: "The snapshot belongs to a different source target.",
  });
  assert.deepEqual(cas, [[agentId, false]], "only the healthy observation reached the compare-and-set");
  assert.equal(calls.filter(([op]) => op === "persist").length, 1);
  assert.deepEqual(await store.settings.get(key), changed);
});

for (const [name, version] of [["unsupported", 0], ["missing", undefined], ["string", "1"]]) {
  test(`source publish refuses the ${name} stored grant version`, async t => {
    const { store, key, calls, publish, snapshotOf } = await registryFixture(t);
    const { version: _version, ...ordinary } = await publish(0, snapshotOf("First publication."));
    const malformed = version === undefined ? ordinary : { ...ordinary, version };
    await store.settings.put(key, malformed);
    const stored = JSON.stringify(await store.settings.get(key));
    calls.length = 0;
    const replace = t.mock.method(store.settings, "replaceIf").mock;
    await assert.rejects(publish(1, snapshotOf("Publication with an unsupported grant version.")), wrongOwner);
    assert.deepEqual(calls.filter(([operation]) => operation !== "authorize"), []);
    assert.equal(replace.callCount(), 0);
    assert.equal(JSON.stringify(await store.settings.get(key)), stored);
    assert.equal((await store.settings.get(key)).sequence, 0);
  });
}

test("owner disable compares the raw corrupt grant and leaves it off", async t => {
  const { store, sync, broker, connector, targetId, agentId, key, grant, calls, snapshotOf } = await registryFixture(t);
  const check = await broker.syncAuthority(connector.id, targetId);
  const independentlyAuthorized = new SourceSync(store, { ...sync.options, authorize: async () => check.authority });
  const malformed = { ...grant, version: 0, opaque: "keep the raw witness" };
  await store.settings.put(key, malformed);
  const operations = [];
  const get = store.settings.get.bind(store.settings);
  t.mock.method(store.settings, "get", (...args) => { operations.push(["get", args.length]); return get(...args); });
  const replace = t.mock.method(store.settings, "replaceIf").mock;
  const disabled = await sync.setEnabled(agentId, false);
  const next = { ...malformed, enabled: false, generation: disabled.generation, sequence: -1 };
  assert.notEqual(disabled.generation, malformed.generation);
  assert.deepEqual(disabled, next);
  assert.deepEqual(replace.calls.map(call => call.arguments), [[key, malformed, next, undefined, undefined]]);
  assert.deepEqual(operations, [["get", 1]]);
  assert.equal(JSON.stringify(await get(key)), JSON.stringify(next));
  trace("clean", { probe: "disable-invalid", operations, arity: replace.calls[0].arguments.length,
    before: captureRow(malformed, grant), after: captureRow(next, { ...grant, generation: disabled.generation }) });
  assert.deepEqual(await sync.setEnabled(agentId, false), next);
  assert.equal(replace.callCount(), 1, "an already disabled grant gets no second write");

  await t.test("an owner-disabled corrupt grant cannot authorise source operations", async () => {
    calls.length = 0;
    for (const operation of [
      () => sync.publish(agentId, { generation: disabled.generation, sequence: 0, snapshot: snapshotOf("No export.") }),
      () => sync.move(agentId), () => broker.syncAuthority(connector.id, targetId),
      () => independentlyAuthorized.setEnabled(agentId, true),
      () => independentlyAuthorized.grant(agentId),
    ]) await assert.rejects(operation(), { code: "forbidden" });
    assert.deepEqual(calls.filter(([operation]) => operation === "persist"), []);
    assert.equal(replace.callCount(), 1);
    assert.equal(JSON.stringify(await get(key)), JSON.stringify(next));
  });
});

test("turning off a flag-only malformed grant requires the normal fresh proof to re-enable", async t => {
  const { store, sync, connector, agentId, key, grant, publish, snapshotOf } = await registryFixture(t);
  const { settings } = store;
  const connectorKey = `native.remote.connector.${connector.id}`;
  const connectorRow = await settings.get(connectorKey);
  const get = settings.get.bind(settings);
  const reads = t.mock.method(settings, "get").mock;
  const writes = t.mock.method(settings, "replaceIf").mock;
  const snapshot = snapshotOf("Fresh scope required.");

  async function turnOffAndReenable(enabled) {
    const initial = { ...grant, enabled };
    await settings.put(key, initial);
    if (enabled !== true) {
      await assert.rejects(publish(0, snapshot), wrongOwner);
      await assert.rejects(sync.move(agentId), wrongOwner);
      await assert.rejects(sync.setEnabled(agentId, true), wrongOwner);
      await assert.rejects(sync.grant(agentId), { code: "forbidden", message: "This agent already has a different authorized source." });
      assert.deepEqual(await get(key), initial);
    }
    writes.resetCalls();
    const off = await sync.setEnabled(agentId, false);
    const expected = { ...initial, enabled: false, generation: off.generation, sequence: -1 };
    assert.deepEqual(writes.calls.map(call => call.arguments), [[key, initial, expected, undefined, undefined]]);
    assert.equal(JSON.stringify(await get(key)), JSON.stringify(expected));

    const restart = new SourceSync(store, sync.options);
    await settings.put(connectorKey, { ...connectorRow, revoked: true });
    try {
      await assert.rejects(restart.setEnabled(agentId, true), { code: "unauthenticated" });
      assert.equal(writes.callCount(), 1, "a revoked connector cannot enable the grant");
      assert.equal(JSON.stringify(await get(key)), JSON.stringify(off));
    } finally { await settings.put(connectorKey, connectorRow); }

    reads.resetCalls();
    writes.resetCalls();
    const result = await restart.setEnabled(agentId, true);
    const row = await get(key);
    assert.equal(result.enabled, true);
    assert.equal(writes.callCount(), 1);
    assert.equal(writes.calls[0].arguments[4].length, 2, "both connector and target guards protect re-enable");
    const generations = new Map([[off.generation, "off"], [result.generation, "on"]]);
    return JSON.stringify({ off, reads: reads.calls.map(call => call.arguments), writes: writes.calls.map(call => call.arguments), result, row },
      (field, value) => field === "generation" ? generations.get(value) ?? value : value);
  }

  assert.equal(await turnOffAndReenable("yes"), await turnOffAndReenable(true));
});

const agentId = "checkpoint-agent";
const prior = "prior";
const project = {
  version: 1, sourceId: "a".repeat(64), baselineRevision: "baseline",
  digest: "b".repeat(64), receipt: "c".repeat(64),
};
const input = { input: { content: "Continue the project." } };

async function startWithPendingCheckpoint(t, seed) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: agentId, name: agentId }, { id: project.baselineRevision, kind: "agentic", body: {
    instructions: "Answer.", tools: [], skills: {},
    sourceSync: { id: project.sourceId, snapshot: project.digest, project: project.digest, configuration: "d".repeat(64) },
  } });
  await store.runs.create({ id: prior, agentId, revisionId: project.baselineRevision }, {
    body: launchBody({ input: input.input, title: "Prior", place: { mode: "runner" }, sourceProject: project }),
  });
  const claim = await store.claim(prior, "fixture-runner", { leaseMs: 60_000 });
  assert.ok(claim);
  const journal = store.journal(claim);
  t.after(() => journal.close());
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const entryId = await journal.mintId();
  const checkpoint = projectCandidate({ sourceId: project.sourceId, runId: prior, epoch: claim.epoch,
    baselineRevision: project.baselineRevision, baselineDigest: project.digest, digest: "e".repeat(64) });
  const acknowledgement = { run_id: prior, entry_id: entryId, status: "pending" };
  const key = checkpointAckPrefix(agentId) + createHash("sha256").update(prior).digest("hex");
  const seeded = seed === "pending" ? acknowledgement : seed === "earlier"
    ? { run_id: prior, entry_id: entryId - 1, status: "conflict" }
    : undefined;
  if (seeded) await store.settings.put(key, seeded);

  const calls = [];
  const read = store.runs.projectCheckpoints;
  let finished = false;
  t.mock.method(store.runs, "projectCheckpoints", async function (...args) {
    const rows = await read.call(this, ...args);
    calls.push(["checkpoint-read", rows.map(row => row.entryId)]);
    if (!finished) {
      finished = true;
      assert.deepEqual(rows, [], "start's reconciliation read occurs before the terminal commit");
      journal.stage({ run: { state: "ended" }, effect: entryId });
      await commitWrites(journal, [{ type: "entry", value: { id: entryId, conversationId: 1,
        kind: "agentrun.end", data: { state: "ended", projectCheckpoint: checkpoint } } }], BACKGROUND_CONTEXT);
      calls.push(["prior-end", entryId, claim.epoch]);
    }
    return rows;
  });
  const entry = await getAgent(store, agentId);
  const run = await startRun(store, {
    newRunId: () => "next", runBodyIssues: () => [], pinnedOf: async selected => ({ revision: selected.revision, version: 1 }),
    inputIssuesOf: async () => [], explainRun: async issues => issues, told: error => error, runnable: async () => {},
    readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }), workflowTitle: name => name,
    serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}),
    modelOf: () => ({ provider: "fixture", modelId: "fixture" }),
    project: { place: async ({ launch, revision }) => {
      calls.push(["place", revision.id]);
      return { launch: { ...launch, sourceProject: project }, undo: async () => {} };
    } },
  }, entry, input).then(
    value => ({ kind: "admitted", state: value.state, revision: value.revisionId }),
    error => ({ kind: "refused", code: error.code, message: error.message, details: error.extra?.details }),
  );
  const atStart = calls.splice(0);
  assert.deepEqual(atStart.slice(0, 3), [["checkpoint-read", []], ["prior-end", entryId, claim.epoch], ["checkpoint-read", [entryId]]]);
  const unresolved = await unresolvedProjects(store, agentId);
  const storedNext = await store.runs.get("next");
  const saved = await store.settings.get(key);
  if (seed !== "pending") {
    assert.deepEqual(unresolved, [acknowledgement]);
    await assert.rejects(acknowledgeProjects(store, agentId, [{ run_id: prior, entry_id: entryId }]), {
      code: "precondition_failed", message: "The project receipts changed. Refresh and review them before continuing.",
    });
    assert.deepEqual(await store.settings.get(key), seeded);
  }
  return { atStart, run, unresolved, saved, storedNext: storedNext?.state ?? null,
    candidateRevisionExists: (await store.agents.revision(checkpoint.revision)) !== undefined };
}

test("launch refuses when the exact pending issue has a stored acknowledgement", async t => {
  const control = await startWithPendingCheckpoint(t);
  assert.equal(control.run.kind, "refused");
  assert.equal(control.run.code, "agent_not_runnable");
  assert.deepEqual(control.run.details, { project_issues: control.unresolved });
  assert.equal(control.storedNext, null);
  const earlier = await startWithPendingCheckpoint(t, "earlier");
  assert.deepEqual(earlier.run, control.run);
  assert.deepEqual(earlier.unresolved, control.unresolved);
  assert.equal(earlier.storedNext, null);
  trace("clean", { probe: "pending-controls", control, earlier });
  const seeded = await startWithPendingCheckpoint(t, "pending");
  trace("probe", { probe: "pending-acknowledgement", seeded });
  assert.equal(seeded.run.kind, "refused", "a pending candidate must block launch until its project settles");
  assert.deepEqual(seeded.run, control.run, "launch reports the same refusal and issue details");
  assert.deepEqual(seeded.unresolved, control.unresolved);
  assert.deepEqual(seeded.saved, control.unresolved[0]);
  assert.deepEqual(seeded.atStart, control.atStart);
  assert.equal(seeded.candidateRevisionExists, false);
  assert.equal(seeded.storedNext, null);
});
