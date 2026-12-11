import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { nativeMachineId } from "../dist/native/discovery.js";
import { acknowledgeProjects, unresolvedProjects } from "../dist/source-sync/checkpoint-gate.js";
import { bindSourceTool, destinationPreparation } from "../dist/source-sync/destination.js";
import { LocalSources, sourceLocalConsent } from "../dist/source-sync/local.js";
import { SourceSync } from "../dist/source-sync/registry.js";
import { StoreConstraint } from "../dist/store/index.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { Connection } from "../dist/store/sqlite/connection.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";

const agent = "fixture-agent";
const registry = `source-sync.agent.${agent}`;
const consentKey = `source-sync.local.${agent}`;
const sha = value => createHash("sha256").update(value).digest("hex");
const ownerRefusal = { code: "forbidden", message: "This source does not own the agent's sync connection." };
const consentRefusal = { code: "forbidden", message: "Enable sync from this agent's original source machine and user profile." };

function traceNormalizer() {
  const generations = new Map(), scopes = new Map();
  const remember = (key, value) => {
    if (typeof value !== "string") return value;
    if (key === "generation" && /^[\w-]{32}$/.test(value) && !generations.has(value))
      generations.set(value, `<gen-${generations.size + 1}>`);
    if (key === "scope" && /^[a-f0-9]{64}$/.test(value) && !scopes.has(value))
      scopes.set(value, `<scope-${scopes.size + 1}>`);
    return value;
  };
  return (record, fixtureValues = []) => {
    let json = JSON.stringify(record, function (key, value) {
      // Discover tokens in durable rows in trace order, while retaining the original serialized row bytes.
      if (this === record && (key === "before" || key === "after"))
        for (const row of value) if (typeof row === "string") JSON.stringify(JSON.parse(row), remember);
      return value === undefined ? { $absent: true } : remember(key, value);
    });
    for (const [actual, alias] of [...generations, ...scopes])
      json = json.replaceAll(`"${actual}"`, `"${alias}"`).replaceAll(`\\"${actual}\\"`, `\\"${alias}\\"`);
    for (const [actual, alias] of fixtureValues) json = json.replaceAll(actual, alias);
    return json;
  };
}

const normalizeTransition = traceNormalizer();

test("source authority trace detects swapped generations and consent scope changes", () => {
  const before = [
    { generation: "a".repeat(32), scope: "1".repeat(64) },
    { generation: "b".repeat(32), scope: "2".repeat(64) },
  ];
  const [old, current] = before;
  const encoded = (expected, next) => traceNormalizer()({
    before: before.map(row => JSON.stringify(row)), calls: [["replaceIf", [consentKey, expected, next]]],
  });
  const observed = JSON.parse(encoded(old, current));
  assert.deepEqual(observed.before.map(row => JSON.parse(row)), [
    { generation: "<gen-1>", scope: "<scope-1>" }, { generation: "<gen-2>", scope: "<scope-2>" },
  ]);
  assert.deepEqual(observed.calls[0][1].slice(1), observed.before.map(row => JSON.parse(row)));
  const digest = (expected, next) => sha(encoded(expected, next));
  const expected = digest(old, current);
  assert.notEqual(digest({ ...old, generation: current.generation }, { ...current, generation: old.generation }), expected);
  assert.notEqual(digest(old, { ...current, scope: old.scope }), expected);
});

async function observe(t, store, file, fixtureValues) {
  const db = await raw(file, { readOnly: true });
  t.after(() => db.close());
  let events;
  let interleave;
  for (const method of ["get", "all", "put", "putIfAbsent", "replaceIf", "remove", "removeIf"]) {
    const original = store.settings[method].bind(store.settings);
    t.mock.method(store.settings, method, async (...args) => {
      events?.push([method, structuredClone(args)]);
      if (method === "replaceIf" && interleave) {
        const race = interleave;
        interleave = undefined;
        await race();
      }
      return original(...args);
    });
  }
  const prototype = (onPostgres ? PgConnection : Connection).prototype;
  for (const method of ["transaction", "write"]) {
    const original = prototype[method];
    t.mock.method(prototype, method, async function (work, options) {
      if (!events) return original.apply(this, arguments);
      events.push([method, options, method === "write" ? work.length : undefined]);
      try {
        const value = await original.apply(this, arguments);
        events.push([method, "returned"]);
        return value;
      } catch (error) {
        events.push([method, "rejected", error.name, error.code]);
        throw error;
      }
    });
  }
  const row = async key => (await db.get("SELECT value FROM settings WHERE key = ?", key))?.value;
  return { row, race: fn => { interleave = fn; }, async event(name, keys, work, expected) {
    const before = await Promise.all(keys.map(row));
    events = [];
    let value, error;
    try { value = await work(); } catch (failure) { error = failure; }
    const calls = events;
    events = undefined;
    if (expected === undefined) assert.ifError(error);
    else assert.throws(() => { if (error) throw error; }, expected, name);
    const after = await Promise.all(keys.map(row));
    const outcome = error ? { name: error.name, code: error.code, message: error.message, details: error.details } : { value };
    if (process.env.SOURCE_AUTHORITY_TRANSITION_TRACE === "1")
      console.log("source-authority-transition", normalizeTransition({ name, keys, before, calls, outcome, after }, fixtureValues));
    return { value, before, after, calls };
  } };
}

const settingWrites = calls => calls.filter(([method]) => ["put", "putIfAbsent", "replaceIf"].includes(method));
const unchanged = ({ before, after, calls }) => {
  assert.deepEqual(after, before);
  assert.deepEqual(settingWrites(calls), []);
};

test("source registry public transitions preserve proof, raw CAS and re-enable", async t => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store, agent, "capture");
  const proofKey = "fixture.connector-proof";
  const guard = { key: proofKey, fields: { generation: "connector-1" } };
  await store.settings.put(proofKey, guard.fields);
  const source = { runtime: "codex", machine_id: "machine", project: "/fixture/project", selector: { kind: "project" } };
  const connection = { connector_id: "connector", target_id: "target" };
  let persists = 0;
  const sync = new SourceSync(store, { authorize: async () => {
    if ((await store.settings.get(proofKey))?.generation !== guard.fields.generation) throw new ApiError("forbidden", "Fixture connector proof expired.");
    return { source, connection, captureRevision: "capture", guards: [guard] };
  }, persist: async () => { persists++; } });
  const trace = await observe(t, store, file);
  const event = (name, work, expected) => trace.event(name, [registry, proofKey], work, expected);
  const { value: created } = await event("registry absent × grant", () => sync.grant(agent));
  const repeat = await event("registry compatible × grant", () => sync.grant(agent));
  assert.deepEqual(repeat.value, created);
  assert.deepEqual(repeat.after, repeat.before);
  // A failure receipt hashes the input generation. Use a fixed generation for that exact byte check.
  const on = { ...created, generation: "source-grant" };
  await store.settings.put(registry, on);
  const snapshot = { source, complete: true, blockers: [], digest: "a".repeat(64) };
  const publish = sequence => sync.publish(agent, { generation: on.generation, sequence, snapshot });
  const published = await event("registry current × publish", () => publish(0));
  assert.deepEqual(settingWrites(published.calls).at(-1)[1].slice(3), [undefined, [guard]]);
  unchanged(await event("registry current × repeat snapshot", () => publish(0)));
  assert.equal(persists, 1);
  const failure = { generation: on.generation, sequence: 1, code: "source_changed" };
  trace.race(() => store.settings.put(proofKey, { generation: "connector-2" }));
  const refused = await event("registry connector changed × record failure", () => sync.failed(agent, failure), StoreConstraint);
  assert.equal(refused.after[0], refused.before[0]);
  await store.settings.put(proofKey, guard.fields);
  assert.equal((await event("registry current × record failure", () => sync.failed(agent, failure))).value.attempt.code, failure.code);
  const current = await store.settings.get(registry);
  const changed = { ...current, generation: "rival-grant" };
  trace.race(() => store.settings.put(registry, changed));
  const lost = await event("registry generation changed × publish loses CAS", () => publish(2), {
    code: "forbidden", message: "Source sync is off or its grant changed.",
  });
  assert.equal(lost.after[0], JSON.stringify(changed));
  unchanged(await event("registry old generation × record failure", () => sync.failed(agent, failure), {
    code: "forbidden", message: "Source sync is off or its grant changed.",
  }));
  const foreign = { ...on, agent_id: "other-agent" };
  await store.settings.put(registry, foreign);
  const wrongGrant = await event("registry wrong owner × grant", () => sync.grant(agent), { code: "forbidden", message: "This agent already has a different authorized source." });
  assert.deepEqual(wrongGrant.after, wrongGrant.before);

  for (const version of [0, 1]) {
    const bad = { ...on, enabled: "yes", version, opaque: "keep" };
    await store.settings.put(registry, bad);
    unchanged(await event(`registry invalid v${version} × publish`, () => publish(2), ownerRefusal));
    unchanged(await event(`registry invalid v${version} × enable`, () => sync.setEnabled(agent, true), ownerRefusal));
    const off = await event(`registry invalid v${version} × disable`, () => sync.setEnabled(agent, false));
    assert.deepEqual(settingWrites(off.calls), [["replaceIf", [registry, bad, off.value, undefined, undefined]]]);
    assert.equal(await trace.row(registry), JSON.stringify({ ...bad, enabled: false, generation: off.value.generation, sequence: -1 }));
    if (version === 0) unchanged(await event("registry disabled but invalid × enable", () => sync.setEnabled(agent, true), ownerRefusal));
    else {
      assert.equal((await sync.get(agent)).enabled, false);
      await store.settings.put(proofKey, { generation: "connector-2" });
      unchanged(await event("registry repaired off × enable without proof", () => sync.setEnabled(agent, true), { code: "forbidden", message: "Fixture connector proof expired." }));
      await store.settings.put(proofKey, guard.fields);
      assert.equal((await event("registry repaired off × enable with proof", () => sync.setEnabled(agent, true))).value.enabled, true);
    }
  }
});

test("local consent public transitions preserve CLI guards and raw revoke", async t => {
  const { store, file, dir } = await storeOn(t);
  const project = join(dir, "project"), machine = await nativeMachineId();
  await mkdir(project);
  const source = { runtime: "codex", machine_id: machine, project, selector: { kind: "project" } };
  const cliKey = "cli-learning-connection:fixture";
  const cli = { connection_id: "fixture", agent_id: agent, runtime: "codex", project, active: true, generation: "cli-1", native: source };
  const cliGuard = { key: cliKey, fields: { active: true, generation: "cli-1", agent_id: agent } };
  await store.agents.create({ id: agent, name: agent }, { id: "capture", kind: "agentic", body: {
    instructions: "Source.", cli_learning: { runtime: "codex", project, connection_id: "fixture" },
  } });
  await store.settings.put(cliKey, cli);
  const env = { HOME: dir };
  const local = new LocalSources(store, { env: () => env, selected: async () => source,
    serverFacts: () => ({ env: {}, apiOnly: false, host: "127.0.0.1", tokens: 1 }) });
  const consent = await sourceLocalConsent(source, env);
  const trace = await observe(t, store, file, [[dir, "<folder>"], [machine, "<machine>"]]);
  const event = (name, work, expected) => trace.event(name, [consentKey, cliKey], work, expected);
  await event("consent absent × grant", () => local.grant(agent, consent));
  unchanged(await event("consent matching × grant", () => local.grant(agent, consent)));
  const on = await store.settings.get(consentKey);
  for (const version of [0, 1]) {
    const bad = { ...on, active: "yes", version, opaque: "keep" };
    await store.settings.put(consentKey, bad);
    unchanged(await event(`consent invalid v${version} × authorize`, () => local.authorize(agent), consentRefusal));
    unchanged(await event(`consent invalid v${version} × grant`, () => local.grant(agent, consent), consentRefusal));
    const revoked = await event(`consent invalid v${version} × revoke`, () => local.revoke(agent));
    const off = await store.settings.get(consentKey);
    assert.deepEqual(settingWrites(revoked.calls), [["replaceIf", [consentKey, bad, off]]]);
    assert.equal(await trace.row(consentKey), JSON.stringify({ ...bad, active: false, generation: off.generation }));
    unchanged(await event(`consent revoked v${version} × authorize`, () => local.authorize(agent), consentRefusal));
    if (version === 0) unchanged(await event("consent revoked but invalid × re-grant", () => local.grant(agent, consent), consentRefusal));
    else {
      trace.race(() => store.settings.put(cliKey, { ...cli, active: false }));
      const raced = await event("consent repaired off × CLI revoke during grant", () => local.grant(agent, consent), StoreConstraint);
      assert.equal(raced.after[0], raced.before[0]);
      unchanged(await event("consent repaired off × grant without CLI proof", () => local.grant(agent, consent), consentRefusal));
      await store.settings.put(cliKey, cli);
      const enabled = await event("consent repaired off × grant with proof", () => local.grant(agent, consent));
      assert.deepEqual(settingWrites(enabled.calls)[0][1].slice(3), [undefined, [cliGuard]]);
    }
  }
});

test("tool binding public transitions preserve binding eligibility and the Move guard", async t => {
  const { store, file } = await storeOn(t);
  const tool = { name: "fixture-tool", transport: "http", url: "https://tools.example.invalid/mcp", credentials: [],
    selection: { dialect: "exact", allow: null, deny: [] }, resources: [] };
  const key = `source-sync.tool.${agent}.${sha(JSON.stringify(tool.name))}`;
  const mcp = await store.mcp.put({ name: "fixture", url: tool.url, auth: "none", tools: [], sealed: null });
  const trace = await observe(t, store, file);
  const event = (name, work, expected) => trace.event(name, [key], work, expected);
  const bind = value => bindSourceTool(store, agent, value, mcp.name);
  const move = destinationPreparation(store, agent, {});
  const first = await event("binding absent × bind", () => bind(tool));
  assert.equal(settingWrites(first.calls).length, 1);
  const stable = await event("binding current × bind", () => bind(tool));
  assert.deepEqual(stable.after, stable.before);
  const changed = { ...tool, url: "https://other.example.invalid/mcp" };
  unchanged(await event("binding current × refuse mismatched destination", () => bind(changed), {
    code: "input_invalid", message: "This source tool needs a verified destination equivalent before it can move.",
  }));
  const saved = await store.settings.get(key);
  await store.settings.put(key, { ...saved, requirement: "stale" });
  const stale = await event("binding stale × prepare Move", () => move.tool(tool));
  assert.equal(stale.value.blockers[0].code, "tool_connection");
  unchanged(stale);
  assert.deepEqual((await event("binding stale × explicit rebind", () => bind(tool))).after, first.after);
});

test("checkpoint acknowledgement public transitions check a whole batch before writing", async t => {
  const { store, file } = await storeOn(t);
  const first = { run_id: "first", entry_id: 1 }, second = { run_id: "second", entry_id: 2 };
  const keys = [first, second].map(receipt => `source-sync.checkpoint.${agent}.${sha(receipt.run_id)}`);
  const checkpoints = [
    { runId: first.run_id, entryId: 1, status: "conflict", reason: "fixture conflict" },
    { runId: second.run_id, entryId: 2, status: "pending" },
  ];
  const read = async () => checkpoints;
  const trace = await observe(t, store, file);
  const event = (name, work, expected) => trace.event(name, keys, work, expected);
  const ack = (...receipts) => acknowledgeProjects(store, agent, receipts, read);
  const refused = { code: "precondition_failed", message: "The project receipts changed. Refresh and review them before continuing." };
  unchanged(await event("ack conflict and pending × refuse entire batch", () => ack(first, second), refused));
  unchanged(await event("ack duplicate × refuse", () => ack(first, first), { code: "input_invalid", message: "Choose each run receipt once." }));
  checkpoints[1] = { ...checkpoints[1], status: "uncertain" };
  unchanged(await event("ack changed receipt × refuse entire batch", () => ack(first, { ...second, entry_id: 3 }), refused));
  const accepted = await event("ack conflict and uncertain × write in order", () => ack(second, first));
  assert.deepEqual(settingWrites(accepted.calls).map(([, [key]]) => key), keys);
  assert.deepEqual(await unresolvedProjects(store, agent, read), []);
  checkpoints[1] = { ...checkpoints[1], entryId: 3 };
  const later = await event("ack earlier valid row × later issue remains", () => unresolvedProjects(store, agent, read));
  assert.deepEqual(later.value, [{ run_id: second.run_id, entry_id: 3, status: "uncertain" }]);
  unchanged(later);
});

const authorityStore = await import("../dist/source-sync/store.js");
const directSource = { runtime: "codex", machine_id: "fixture-machine", project: "/fixture/project", selector: { kind: "project" } };

test("registry transition table refuses an invalid grant except raw turn-off", async t => {
  const { store: { settings } } = await storeOn(t);
  const guard = { key: "fixture.generation-proof", fields: { generation: "current" } };
  await settings.put(guard.key, guard.fields);
  const authority = { source: directSource, captureRevision: "capture", guards: [guard] };
  const move = event => authorityStore.transitionSource(settings, agent, event);
  const on = await move({ kind: "grant", authority });
  assert.deepEqual(await move({ kind: "grant", authority }), on);
  await assert.rejects(move({ kind: "grant", authority: { ...authority, source: { ...directSource, project: "/other" } } }), {
    code: "forbidden", message: "This agent already has a different authorized source.",
  });
  const publish = { kind: "publish", stored: await authorityStore.readSource(settings, agent), guards: [guard],
    input: { generation: on.generation, sequence: 0, snapshot: { source: directSource, complete: true, blockers: [], digest: "fixture" } } };
  await settings.put(guard.key, { generation: "revoked" });
  await assert.rejects(move(publish), StoreConstraint, "the connector changed before the publish CAS");
  assert.deepEqual(await settings.get(registry), on);
  await settings.put(guard.key, guard.fields);
  const bad = { ...on, enabled: "yes", opaque: "preserve witness" };
  await settings.put(registry, bad);
  const invalid = await authorityStore.readSource(settings, agent);
  for (const event of [
    { kind: "toggle", enabled: true, guards: [guard] },
    { kind: "publish", input: { generation: on.generation, sequence: 0, snapshot: { source: directSource } }, guards: [guard] },
    { kind: "failed", input: { generation: on.generation, sequence: 0, code: "source_changed" }, guards: [guard] },
  ]) await assert.rejects(move({ ...event, stored: invalid }), ownerRefusal, event.kind);
  assert.deepEqual(await settings.get(registry), bad);
  const off = await move({ kind: "toggle", stored: invalid, enabled: false });
  assert.ok(off, "disable must compare the complete stored row");
  assert.deepEqual(await settings.get(registry), { ...bad, enabled: false, generation: off.generation, sequence: -1 });
  const stored = await authorityStore.readSource(settings, agent);
  assert.equal(stored.status, "valid");
  await assert.rejects(move({ kind: "toggle", stored, enabled: true }), /durable revocation guard/);
  assert.equal((await move({ kind: "toggle", stored, enabled: true, guards: [guard] })).enabled, true);
});

test("local transition table refuses invalid re-grant and keeps its raw revoke", async t => {
  const { store: { settings } } = await storeOn(t);
  const guard = { key: "fixture.cli-proof", fields: { active: true } };
  await settings.put(guard.key, guard.fields);
  const grant = { kind: "grant", consent: { scope: "fixture", source: directSource, capture_revision: "capture" }, guards: [guard] };
  const move = event => authorityStore.transitionLocal(settings, agent, event);
  await move({ ...grant, stored: await authorityStore.readLocal(settings, agent) });
  const on = await settings.get(consentKey);
  const bad = { ...on, active: "yes", opaque: "preserve witness" };
  await settings.put(consentKey, bad);
  const invalid = await authorityStore.readLocal(settings, agent);
  await assert.rejects(move({ ...grant, stored: invalid }), consentRefusal);
  assert.deepEqual(await settings.get(consentKey), bad);
  assert.equal(await move({ kind: "revoke", stored: invalid }), true);
  const off = await authorityStore.readLocal(settings, agent);
  assert.deepEqual(off.row, { ...bad, active: false, generation: off.row.generation });
  await settings.put(guard.key, { active: false });
  await assert.rejects(move({ ...grant, stored: off }), StoreConstraint);
  assert.deepEqual(await settings.get(consentKey), off.raw);
  await settings.put(guard.key, guard.fields);
  await move({ ...grant, stored: off });
  assert.equal((await settings.get(consentKey)).active, true);
});

test("tool transition table binds only an eligible destination", async t => {
  const { store } = await storeOn(t);
  const tool = { name: "fixture", transport: "http", url: "https://tools.example.invalid/mcp", credentials: [],
    selection: { dialect: "exact", allow: null, deny: [] }, resources: [] };
  const row = await store.mcp.put({ name: "fixture", url: tool.url, auth: "none", tools: [], sealed: null });
  const bind = (source, destination) => authorityStore.transitionToolBinding(store.settings, agent, source, row.name, destination);
  const read = () => authorityStore.readToolBinding(store.settings, agent, tool.name);
  await assert.rejects(bind(tool, undefined), { code: "input_invalid", message: "Connect and verify the destination tool server first." });
  assert.equal((await read()).status, "absent");
  await bind(tool, row);
  const before = await read();
  assert.equal(before.row.server, row.name);
  await assert.rejects(bind({ ...tool, url: "https://other.example.invalid/mcp" }, row), {
    code: "input_invalid", message: "This source tool needs a verified destination equivalent before it can move.",
  });
  assert.deepEqual(await read(), before);
});

test("acknowledgement transition table validates the whole set before writing", async t => {
  const { store: { settings } } = await storeOn(t);
  const conflict = { run_id: "first", entry_id: 1, status: "conflict" };
  const pending = { run_id: "second", entry_id: 2, status: "pending" };
  const wanted = new Set([JSON.stringify(["second", 2, null]), JSON.stringify(["first", 1, null])]);
  const move = issues => authorityStore.transitionCheckpointAcks(settings, agent, wanted, issues);
  const check = id => authorityStore.readCheckpointAck(settings, agent, id);
  for (const issues of [[conflict, pending], [conflict, { ...pending, entry_id: 3, status: "uncertain" }]]) {
    await assert.rejects(move(issues), { code: "precondition_failed", message: "The project receipts changed. Refresh and review them before continuing." });
    assert.equal((await check(conflict.run_id)).status, "absent");
    assert.equal((await check(pending.run_id)).status, "absent");
  }
  const uncertain = { ...pending, status: "uncertain" };
  await move([conflict, uncertain]);
  assert.deepEqual((await check(conflict.run_id)).raw, conflict);
  assert.deepEqual((await check(uncertain.run_id)).raw, uncertain);
});
