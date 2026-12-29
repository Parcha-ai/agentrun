import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { getAgent } from "../dist/agents-store.js";
import { RemoteConnectors } from "../dist/native/remote.js";
import { SdkRuns } from "../dist/sdk/runs.js";
import { cliCaptureOf } from "../dist/source-sync/capture.js";
import { StoreConstraint } from "../dist/store/index.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

test("source authority settings keys have one owner", async () => {
  const matches = [];
  const src = new URL("../src/", import.meta.url);
  for (const file of (await readdir(src, { recursive: true })).sort()) {
    if (!file.endsWith(".ts") || file === "source-sync/store.ts") continue;
    const source = await readFile(new URL(file, src), "utf8");
    for (const match of source.matchAll(/["'`]source-sync\.(?:agent|local|tool|checkpoint)\./g)) {
      const line = source.slice(0, match.index).split("\n").length;
      matches.push(`${file}:${line} ${match[0].slice(1)}`);
    }
  }
  assert.deepEqual(matches, []);
});

const id = "agent.one";
const registry = `source-sync.agent.${id}`;
const localKey = `source-sync.local.${id}`;
const connection = "cli-learning-connection:fixture";
const sha = value => createHash("sha256").update(value).digest("hex");
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

test("source authority keeps its setting bytes, guards and conditional writes", async t => {
  const { SourceSync } = await import("../dist/source-sync/registry.js");
  const { LocalSources, sourceLocalConsent } = await import("../dist/source-sync/local.js");
  const { nativeMachineId } = await import("../dist/native/discovery.js");
  const { bindSourceTool, destinationPreparation, sourceToolConnections } = await import("../dist/source-sync/destination.js");
  const { acknowledgeProjects, unresolvedProjects } = await import("../dist/source-sync/checkpoint-gate.js");
  const { store, dir, file } = await storeOn(t);
  const sql = await raw(file, { readOnly: true });
  t.after(() => sql.close());
  const project = join(dir, "project");
  await mkdir(project);
  const source = { runtime: "codex", machine_id: await nativeMachineId(), project, selector: { kind: "project" } };
  const env = { HOME: dir };
  await store.agents.create({ id, name: id }, { id: "capture", kind: "agentic", body: {
    instructions: "Source.", cli_learning: { runtime: "codex", project, connection_id: "fixture" },
  } });
  const cli = { connection_id: "fixture", agent_id: id, runtime: "codex", project, active: true, generation: "cli-1", native: source };
  const settings = store.settings;
  await settings.put(connection, cli);
  const local = new LocalSources(store, { env: () => env, selected: async () => source,
    serverFacts: () => ({ env: {}, apiOnly: false, host: "127.0.0.1", tokens: 1 }) });
  const consent = await sourceLocalConsent(source, env);
  const cliGuard = { key: connection, fields: { active: true, generation: "cli-1", agent_id: id } };
  const replace = settings.replaceIf.bind(settings);
  let beforeReplace;
  const writes = t.mock.method(settings, "replaceIf", async (...args) => {
    const before = beforeReplace;
    beforeReplace = undefined;
    await before?.();
    return replace(...args);
  }).mock;
  const calls = () => writes.calls.map(call => call.arguments);
  const sameRow = async (key, expected) => {
    const row = await sql.get("SELECT value FROM settings WHERE key = ?", key);
    assert.equal(row?.value, JSON.stringify(expected), key);
  };

  const grant = await local.grant(id, consent);
  const first = await settings.get(localKey);
  const localRow = { version: 1, agent_id: id, active: true, generation: first.generation, scope: consent.scope,
    source, capture_revision: "capture", cli: { connection_id: "fixture", generation: "cli-1" } };
  await sameRow(localKey, localRow);
  assert.deepEqual(grant.guards, [{ key: localKey, fields: { active: true, generation: first.generation, scope: consent.scope } }, cliGuard]);

  await t.test("a non-boolean active field cannot authorize local consent", async () => {
    const malformed = { ...first, active: "yes" };
    await settings.put(localKey, malformed);
    try {
      const outcome = await local.authorize(id).then(
        allowed => ({ kind: "authorized", guards: allowed.guards.length }),
        error => ({ kind: "refused", code: error.code, message: error.message }),
      );
      if (process.env.SOURCE_AUTHORITY_TRACE === "1") console.log("malformed local consent", JSON.stringify(outcome));
      assert.deepEqual(outcome, { kind: "refused", code: "forbidden", message: "Enable sync from this agent's original source machine and user profile." });
      await sameRow(localKey, malformed);
    } finally { await settings.put(localKey, first); }
  });

  await t.test("local revoke compares the raw corrupt consent and leaves it off", async leg => {
    const malformed = { ...first, version: 0, active: "yes", opaque: "keep the raw witness" };
    await settings.put(localKey, malformed);
    try {
      const get = leg.mock.method(settings, "get").mock;
      await local.revoke(id);
      assert.deepEqual(get.calls.map(call => call.arguments), [[localKey]]);
      const revoked = await settings.get(localKey);
      assert.notEqual(revoked.generation, malformed.generation);
      const next = { ...malformed, active: false, generation: revoked.generation };
      assert.deepEqual(calls(), [[localKey, malformed, next]]);
      await sameRow(localKey, next);
      await assert.rejects(local.authorize(id), { code: "forbidden" });
      await sameRow(localKey, next);
      dumpAuthority("revoke invalid consent", { before: { ...malformed, generation: "before", scope: "<scope>", source: { ...source, project: "<project>" } },
        after: { ...revoked, generation: "after", scope: "<scope>", source: { ...source, project: "<project>" } }, arity: calls()[0].length });
      await local.revoke(id);
      assert.equal(writes.callCount(), 1, "an already revoked consent gets no second write");
      await leg.test("revoked corrupt consent cannot reauthorise", async () => {
        await assert.rejects(local.grant(id, consent), { code: "forbidden" });
        await sameRow(localKey, next);
      });
    } finally {
      writes.resetCalls();
      await settings.put(localKey, first);
    }
  });

  await t.test("revoking flag-only malformed consent requires the normal fresh proof to re-grant", async leg => {
    const get = leg.mock.method(settings, "get").mock;
    const restarted = new LocalSources(store, local.options);
    async function revokeAndRegrant(active) {
      const initial = { ...first, active };
      await settings.put(localKey, initial);
      if (active !== true) {
        await assert.rejects(local.authorize(id), { code: "forbidden" });
        await assert.rejects(local.grant(id, consent), { code: "forbidden" });
        await sameRow(localKey, initial);
      }
      writes.resetCalls();
      await local.revoke(id);
      const off = await settings.get(localKey);
      const expected = { ...initial, active: false, generation: off.generation };
      assert.deepEqual(calls(), [[localKey, initial, expected]]);
      await sameRow(localKey, expected);

      await settings.put(connection, { ...cli, active: false });
      try {
        await assert.rejects(restarted.grant(id, consent), { code: "forbidden" });
      } finally { await settings.put(connection, cli); }
      await assert.rejects(restarted.grant(id, { ...consent, scope: "0".repeat(64) }), { code: "forbidden" });
      assert.equal(writes.callCount(), 1, "neither stale CLI authority nor a wrong scope can re-grant");
      await sameRow(localKey, off);

      get.resetCalls();
      writes.resetCalls();
      const fresh = await sourceLocalConsent(source, env);
      const result = await restarted.grant(id, fresh);
      const readArgs = get.calls.map(call => call.arguments);
      const row = await settings.get(localKey);
      assert.equal(row.active, true);
      assert.deepEqual(calls().map(args => args.slice(3)), [[undefined, [cliGuard]]]);
      const generations = new Map([[off.generation, "off"], [row.generation, "on"]]);
      return JSON.stringify({ off, reads: readArgs, writes: calls(), result, row },
        (field, value) => field === "generation" ? generations.get(value) ?? value : value);
    }
    try { assert.equal(await revokeAndRegrant("yes"), await revokeAndRegrant(true)); }
    finally {
      writes.resetCalls();
      await settings.put(localKey, first);
    }
  });

  const rival = { ...first, generation: "concurrent", extra: "opaque witness" };
  beforeReplace = () => settings.put(localKey, rival);
  await local.revoke(id);
  const revoked = await settings.get(localKey);
  assert.equal(revoked.active, false);
  assert.notEqual(revoked.generation, rival.generation);
  assert.deepEqual(calls().map(args => [args[0], args[1], args.length]), [[localKey, first, 3], [localKey, rival, 3]]);
  beforeReplace = () => settings.put(connection, { ...cli, active: false });
  await assert.rejects(local.grant(id, consent), StoreConstraint);
  assert.deepEqual(calls().at(-1).slice(3), [undefined, [cliGuard]]);
  await sameRow(localKey, revoked);
  await settings.put(connection, cli);
  await local.grant(id, consent);

  const tool = { name: "docs__v2", transport: "http", url: "https://tools.example.invalid/mcp", credentials: [],
    selection: { dialect: "exact", allow: null, deny: [] }, resources: [] };
  const mcp = await store.mcp.put({ name: "docs", url: tool.url, auth: "none", tools: [], sealed: null });
  const bindingKey = `source-sync.tool.${id}.${sha(JSON.stringify(tool.name))}`;
  const binding = { requirement: sha(canonical(tool)), server: mcp.name, stamp: { url: mcp.url, auth: mcp.auth,
    credential: mcp.credentialChangedAt, sealedHash: null, tools: sha(canonical(mcp.tools)) } };
  const deps = destinationPreparation(store, id, {});
  await bindSourceTool(store, id, tool, mcp.name);
  await sameRow(bindingKey, binding);
  const toolSnapshot = { configuration: { tools: [tool] } };
  for (const wrong of [{ ...binding, requirement: sha("another tool") }, { ...binding, stamp: { ...binding.stamp, credential: 17 } }]) {
    await settings.put(bindingKey, wrong);
    assert.equal((await sourceToolConnections(store, id, toolSnapshot))[0].ready, false);
    assert.equal((await deps.tool(tool)).blockers?.[0]?.code, "tool_connection");
    await sameRow(bindingKey, wrong);
  }
  await settings.put(bindingKey, binding);

  const snapshot = { source, complete: true, blockers: [], digest: "a".repeat(64) };
  let beforeMove;
  const sync = new SourceSync(store, { authorize: agentId => local.authorize(agentId), persist: async () => {}, read: async () => snapshot,
    prepare: async () => ({ ...await deps.tool(tool), revision: { id: "prepared", kind: "agentic", body: { instructions: "Managed." } } }),
    verifyDestination: async () => beforeMove?.() });
  const record = await sync.grant(id);
  const firstRecord = { version: 1, id: sha(canonical({ agentId: id, source })), agent_id: id, source,
    capture_revision: "capture", generation: record.generation, enabled: true, sequence: -1 };
  await sameRow(registry, firstRecord);
  const currentGuards = (await local.authorize(id)).guards;
  const failure = { generation: record.generation, sequence: 0, code: "source_changed" };
  beforeReplace = () => settings.put(connection, { ...cli, active: false });
  await assert.rejects(sync.failed(id, failure), StoreConstraint);
  assert.deepEqual(calls().at(-1).slice(3), [undefined, currentGuards]);
  await sameRow(registry, firstRecord);
  await settings.put(connection, cli);
  const concurrent = { ...firstRecord, sequence: 1 };
  beforeReplace = () => settings.put(registry, concurrent);
  const disabled = await sync.setEnabled(id, false);
  assert.deepEqual(calls().slice(-2).map(args => [args[1], ...args.slice(3)]), [[firstRecord, undefined, undefined], [concurrent, undefined, undefined]]);
  await sameRow(registry, { ...concurrent, enabled: false, generation: disabled.generation, sequence: -1 });
  beforeReplace = () => settings.put(connection, { ...cli, active: false });
  await assert.rejects(sync.setEnabled(id, true), StoreConstraint);
  assert.deepEqual(calls().at(-1).slice(3), [undefined, currentGuards]);
  await sameRow(registry, disabled);
  await settings.put(connection, cli);
  const enabled = await sync.setEnabled(id, true);
  const published = await sync.publish(id, { generation: enabled.generation, sequence: 0, snapshot });
  await sameRow(registry, { ...enabled, sequence: 0, snapshot: snapshot.digest, attempt: { digest: snapshot.digest, blockers: [] } });
  assert.deepEqual(calls().at(-1), [registry, enabled, published, undefined, currentGuards]);
  beforeReplace = () => settings.put(connection, { ...cli, active: false });
  await assert.rejects(sync.publish(id, { generation: enabled.generation, sequence: 1, snapshot }), StoreConstraint);
  await sameRow(registry, published);
  await settings.put(connection, cli);

  const moved = t.mock.method(store.agents, "addRevision").mock;
  beforeMove = () => settings.put(bindingKey, { ...binding, requirement: "changed" });
  await assert.rejects(sync.move(id), StoreConstraint);
  assert.equal((await store.agents.get(id)).currentRevision, "capture");
  const writesForMove = moved.calls[0].arguments[0];
  assert.deepEqual(writesForMove.settingsGuards, [{ key: registry, fields: { id: record.id, generation: enabled.generation,
    enabled: true, snapshot: snapshot.digest, sequence: 0 } }, ...currentGuards,
  { key: bindingKey, fields: binding }]);
  await bindSourceTool(store, id, tool, mcp.name);
  beforeMove = () => store.mcp.put({ ...mcp, url: `${mcp.url}/changed` });
  await assert.rejects(sync.move(id), StoreConstraint);
  assert.equal((await store.agents.get(id)).currentRevision, "capture");
  assert.deepEqual(writesForMove.mcpGuards, [{ name: mcp.name, url: mcp.url, auth: mcp.auth,
    credentialChangedAt: mcp.credentialChangedAt, tools: mcp.tools, sealed: mcp.sealed }]);

  const receipt = { run_id: "run.one", entry_id: 4 };
  const read = async () => [{ runId: receipt.run_id, entryId: receipt.entry_id, status: "conflict", reason: "fixture" }];
  await acknowledgeProjects(store, id, [receipt], read);
  await sameRow(`source-sync.checkpoint.${id}.${sha(receipt.run_id)}`, { ...receipt, status: "conflict", reason: "fixture" });
  assert.deepEqual(await unresolvedProjects(store, id, read), []);
});

// Record the arguments on the real Settings object, including writes that fail before reaching the database.
function authorityCalls(t, settings, selects, before = () => {}) {
  const calls = [];
  for (const method of ["get", "all", "put", "putIfAbsent", "replaceIf", "remove", "removeIf"]) {
    const original = settings[method];
    t.mock.method(settings, method, (...args) => {
      if (selects(args[0]?.prefix ?? args[0])) {
        calls.push([method, ...structuredClone(args)]);
        before(method, args);
      }
      return original.call(settings, ...args);
    });
  }
  return calls;
}

// The same fixture records can be compared across builds without the test runner's timings or generated run IDs.
function dumpAuthority(name, data) {
  if (process.env.SOURCE_AUTHORITY_TRACE === "1") console.log("source-authority", JSON.stringify([name, data]));
}

const prefixFor = (family, agentId) => `source-sync.${family}.${agentId}.`;
const belongsToAuthority = key => typeof key === "string" && /^source-sync\.(agent|local|tool|checkpoint)\./.test(key);
const keysFor = agentId => [
  `source-sync.agent.${agentId}`, `source-sync.local.${agentId}`,
  prefixFor("tool", agentId) + sha('"tool"'), prefixFor("checkpoint", agentId) + sha("run"),
];

async function deletionAgent(store, agentId, external) {
  if (external) {
    const runId = "external-run";
    await store.runs.createInline({
      agent: { id: agentId, name: agentId, ref: "fixture:agent:external" },
      revision: { id: "external-rev", version: "1", kind: "agentic", body: { instructions: "Answer." } },
      run: { id: runId },
      launch: { body: { input: { content: "Answer." }, place: { mode: "runner" } } },
    });
    const claim = await store.claim(runId, "fixture-runner", { leaseMs: 30_000 });
    assert.ok(claim);
    await store.runs.update(claim, { state: "ended" });
    return;
  }
  await agentWithRevision(store, agentId, "local-rev");
  await store.agents.archive(agentId, true);
}

for (const external of [true, false]) {
  const operation = external ? "external delete" : "archived purge";
  test(`${operation} removes only exact source authority keys and retries a partial removal`, async t => {
    const { startServe, client, FAUX } = await import("./support.mjs");
    let server;
    t.after(() => server?.close());
    const { store, dir, file } = await storeOn(t);
    const agentId = "authority-owner", path = `/agents/${agentId}`;
    await deletionAgent(store, agentId, external);
    const [source, local, tool, checkpoint] = keysFor(agentId);
    const toolPrefix = prefixFor("tool", agentId), checkpointPrefix = prefixFor("checkpoint", agentId);
    const spared = [
      ...keysFor(`${agentId}.sibling`), ...keysFor("unrelated-owner"),
      toolPrefix + "A".repeat(64), checkpointPrefix + "g".repeat(64), checkpointPrefix + "b".repeat(63),
    ];
    const keys = [source, local, tool, checkpoint, ...spared];
    for (const [ordinal, key] of keys.entries()) await store.settings.put(key, { version: 1, ordinal, note: "kept bytes" });
    const sql = await raw(file, { readOnly: true });
    t.after(() => sql.close());
    async function values() {
      return Promise.all(keys.map(async key => (await sql.get("SELECT value FROM settings WHERE key = ?", key))?.value ?? null));
    }
    const original = await values();
    let failRemoval = true;
    const calls = authorityCalls(t, store.settings, belongsToAuthority, (method, [key]) => {
      if (method === "remove" && key === tool && failRemoval) {
        failRemoval = false;
        throw new Error("fixture source removal failed before it wrote");
      }
    });
    // The whole store, its own methods too, but for its end: the test reads it after the server's.
    const keptOpen = new Proxy(store, {
      get: (target, key) => key === "close" ? async () => {} : typeof target[key] === "function" ? target[key].bind(target) : target[key],
    });
    server = await startServe({
      data: dir, port: 0, faux: FAUX, openStore: async () => keptOpen,
    });
    const api = client(server.baseUrl, server.token);
    calls.length = 0;
    const refused = await api("DELETE", path);
    assert.deepEqual([refused.status, refused.body.error?.code], [500, "internal"]);
    const failedCalls = calls.splice(0);
    const toolScan = ["all", { prefix: toolPrefix }], checkpointScan = ["all", { prefix: checkpointPrefix }];
    assert.deepEqual(failedCalls, [["remove", source], ["remove", local], toolScan, ["remove", tool]]);
    const partial = await values();
    assert.deepEqual(partial, [null, null, ...original.slice(2)], "failure keeps remaining rows byte for byte");
    const marked = await store.agents.get(agentId);
    assert.ok(marked.archivedAt !== null);
    assert.equal(marked.purgedAt, null);
    assert.equal(await store.settings.get(`agent.purging.${agentId}`), external ? undefined : true);

    const retry = await api("DELETE", path);
    assert.equal(retry.status, 204, JSON.stringify(retry.body));
    assert.equal(await store.settings.get(`agent.purging.${agentId}`), undefined);
    const finished = await store.agents.get(agentId);
    if (external) assert.equal(finished, undefined);
    else assert.ok(finished.purgedAt !== null);
    assert.deepEqual(calls, [...failedCalls, checkpointScan, ["remove", checkpoint]]);
    const remaining = await values();
    assert.deepEqual(remaining, [null, null, null, null, ...original.slice(4)], "the sibling and invalid suffixes stay");
    dumpAuthority(operation, { failedCalls, refusal: refused.body.error, partial, calls, remaining, status: retry.status });
  });
}

const connector = "fixture-connector", targetId = "fixture-target", connectionId = "capture-connection";
const captureRevision = "capture-revision", managedRevision = "managed-revision";
const identity = { runtime: "codex", machine_id: "fixture-machine", project: "/fixture/project", selector: { kind: "project" } };
const connectionKey = `cli-learning-connection:${connectionId}`;
const connectorKey = `native.remote.connector.${connector}`;
const targetKey = `native.remote.target.${connector}.${targetId}`;
const sourceId = "a".repeat(64);

async function retainedAuthority(t) {
  const { store, dir } = await storeOn(t);
  const agentId = "retained-agent", [key] = keysFor(agentId);
  const binding = { runtime: identity.runtime, project: identity.project, connection_id: connectionId };
  const retained = { id: captureRevision, kind: "agentic", body: { instructions: "Answer.", cli_learning: binding } };
  await store.agents.create({ id: agentId, name: agentId }, retained);
  await store.agents.addRevision({
    id: managedRevision, kind: "agentic", agentId, ifCurrent: captureRevision,
    body: { instructions: "Managed.", learning: false,
      sourceSync: { id: sourceId, snapshot: "b".repeat(64), project: "b".repeat(64), configuration: "c".repeat(64) } },
  });
  const row = {
    version: 1, id: sourceId, agent_id: agentId, source: identity, capture_revision: captureRevision,
    connection: { connector_id: connector, target_id: targetId }, generation: "source-generation", enabled: true, sequence: 0,
  };
  await store.settings.put(key, row);
  const cli = { ...binding, active: true, generation: "capture-generation", agent_id: agentId };
  await store.settings.put(connectionKey, cli);
  return { store, dir, agentId, key, row, cli, binding, entry: await getAgent(store, agentId) };
}

test("moved capture and both connector reads keep their order, results and guards", async t => {
  const { store, agentId, key, row, cli, binding, entry } = await retainedAuthority(t);
  const target = {
    ...identity, version: "fixture", model: null, fingerprint: "d".repeat(64), configuration: [],
    skills: [], mcp_servers: [], connected: true, state: "ready", issues: [],
    capabilities: { launch: true, learning: true, workflows: false, approval: "unavailable", usage: true },
  };
  const connectorRow = { id: connector, native_execution: true, config_sync: true, revoked: false,
    expires: T0 + 60_000, credential_hash: sha("fixture-connector-credential") };
  const targetRow = { agent_id: agentId, target_id: targetId, target: { ...target, remote: row.connection },
    name: "Source project", owner_disconnected: false, cli_connection_id: connectionId };
  await store.settings.put(connectorKey, connectorRow);
  await store.settings.put(targetKey, targetRow);
  const broker = new RemoteConnectors(store, () => T0);
  const calls = authorityCalls(t, store.settings, setting => [key, connectorKey, targetKey, connectionKey].includes(setting));
  const captured = await cliCaptureOf(store, entry);
  assert.equal(captured.revision.id, captureRevision);
  assert.deepEqual(captured.binding, binding);
  assert.deepEqual(captured.source, row);
  assert.deepEqual(calls.splice(0), [["get", key]]);

  const refresh = await broker.importTarget(connector, { target_id: targetId, target, name: targetRow.name });
  const refreshCalls = calls.splice(0);
  assert.equal(refresh.agent_id, agentId);
  assert.equal((await store.agents.get(agentId)).currentRevision, managedRevision);
  assert.deepEqual(refreshCalls.map(([method, setting]) => [method, setting]), [
    ["get", connectorKey], ["get", targetKey], ["get", key], ["get", key], ["replaceIf", targetKey],
  ]);

  const allowed = await broker.syncAuthority(connector, targetId);
  const authorizationCalls = calls.splice(0);
  assert.deepEqual(authorizationCalls, [
    ["get", connectorKey], ["get", targetKey], ["get", key], ["get", key], ["get", connectionKey],
  ]);
  assert.deepEqual(allowed, { agentId, authority: {
    source: identity, connection: row.connection, captureRevision,
    guards: [
      { key: connectorKey, fields: { revoked: false, config_sync: true, credential_hash: connectorRow.credential_hash, expires: connectorRow.expires } },
      { key: targetKey, fields: { agent_id: agentId, owner_disconnected: false, cli_connection_id: connectionId } },
      { key: connectionKey, fields: { active: true, generation: cli.generation, agent_id: agentId } },
    ],
  } });

  await store.settings.put(key, { ...row, connection: { ...row.connection, target_id: "other-target" } });
  calls.length = 0;
  const refused = [];
  for (const [attempt, message] of [
    [() => broker.importTarget(connector, { target_id: targetId, target }), "The managed agent no longer has this source association."],
    [() => broker.syncAuthority(connector, targetId), "This connector no longer owns the agent’s source association."],
  ]) {
    await assert.rejects(attempt, { code: "forbidden", message });
    const readOrder = calls.splice(0);
    assert.deepEqual(readOrder, [["get", connectorKey], ["get", targetKey], ["get", key], ["get", key]]);
    refused.push({ code: "forbidden", message, readOrder });
  }
  dumpAuthority("capture and connector", { binding, row, refresh, refreshCalls, authorizationCalls, allowed, refused });

  for (const [field, value] of [["version", 0], ["enabled", "yes"]]) await t.test(`an invalid ${field} cannot keep a moved connector association`, async () => {
    const malformed = { ...row, [field]: value };
    await store.settings.put(key, malformed);
    calls.length = 0;
    const outcome = async (promise) => promise.then(() => ({ kind: "authorized" }),
      error => ({ kind: "refused", code: error.code, message: error.message }));
    const captured = (await cliCaptureOf(store, entry)) !== undefined;
    const refreshed = await outcome(broker.importTarget(connector, { target_id: targetId, target }));
    const authorized = await outcome(broker.syncAuthority(connector, targetId));
    if (process.env.SOURCE_AUTHORITY_TRACE === "1") console.log("malformed moved source", JSON.stringify({ captured, refreshed, authorized, calls }));
    assert.equal(captured, false);
    assert.deepEqual(refreshed, { kind: "refused", code: "forbidden", message: "The managed agent no longer has this source association." });
    assert.deepEqual(authorized, { kind: "refused", code: "forbidden", message: "This connector no longer owns the agent’s source association." });
    assert.ok(calls.every(([method]) => method === "get"));
    assert.deepEqual(await store.settings.get(key), malformed);
  });
});

test("retained capture leaves mismatched and absent registry rows untouched", async t => {
  const { store, key, row, entry } = await retainedAuthority(t);
  const trace = [];
  for (const [state, value] of [
    ["different source", { ...row, id: "f".repeat(64) }],
    ["different owner", { ...row, agent_id: "other-agent" }],
    ["missing revision", { ...row, capture_revision: "deleted-revision" }],
    ["absent", undefined],
  ]) {
    if (value) await store.settings.put(key, value);
    else await store.settings.remove(key);
    assert.equal(await cliCaptureOf(store, entry), undefined, state);
    const stored = await store.settings.get(key);
    assert.deepEqual(stored, value);
    trace.push({ state, stored });
  }
  dumpAuthority("unavailable capture", trace);
});

for (const field of ["id", "capture_revision", "generation"]) {
  test(`SDK retained capture guard when ${field} changes at admission`, async t => {
    const { store, dir, agentId, key, row, cli, binding, entry } = await retainedAuthority(t);
    const sdk = new SdkRuns(store, dir, "fixture-sdk-key", () => [], [], "cli");
    const calls = authorityCalls(t, store.settings, setting => setting === key || setting === connectionKey);
    const replacement = { ...row, [field]: field === "id" ? "e".repeat(64) : `next-${field}` };
    const create = store.runs.create;
    let attemptedRun;
    t.mock.method(store.runs, "create", async (run, ...args) => {
      attemptedRun = run.id;
      calls.push(["create", run.agentId, run.revisionId, run.expectedCurrent, structuredClone(run.settingsGuards)]);
      await store.settings.put(key, replacement);
      return create.call(store.runs, run, ...args);
    });
    const start = () => sdk.start(
      entry, { runtime: binding.runtime, input: "Check the retained revision.", instructions: "Read its project." },
      { pinnedOf: async selected => ({ revision: selected.revision, version: 1 }) },
      undefined, { check: async () => {} }, "https://console.example",
      { ...binding, connection_generation: cli.generation, policy_complete: true },
    );
    let outcome;
    if (field === "generation") {
      const receipt = await start();
      assert.equal(receipt.run_id, attemptedRun);
      assert.equal((await store.runs.get(attemptedRun)).revisionId, captureRevision);
      outcome = "admitted";
    } else {
      const message = "The source grant changed before the write committed.";
      await assert.rejects(start, error => error instanceof StoreConstraint && error.message === message);
      assert.ok(attemptedRun);
      assert.equal(await store.runs.get(attemptedRun), undefined, "the guard refuses before a run is written");
      outcome = message;
    }
    assert.deepEqual(calls, [
      ["get", key],
      ["create", agentId, captureRevision, managedRevision, [
        { key: connectionKey, fields: { active: true, generation: cli.generation, agent_id: agentId } },
        { key, fields: { id: sourceId, capture_revision: captureRevision } },
      ]],
      ["put", key, replacement],
    ]);
    dumpAuthority(`SDK race ${field}`, { outcome, calls });
  });
}
