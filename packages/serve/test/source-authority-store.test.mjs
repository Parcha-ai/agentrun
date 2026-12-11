import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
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
  const { StoreConstraint } = await import("../dist/store/index.js");
  const { SourceSync } = await import("../dist/source-sync/registry.js");
  const { LocalSources, sourceLocalConsent } = await import("../dist/source-sync/local.js");
  const { nativeMachineId } = await import("../dist/native/discovery.js");
  const { bindSourceTool, destinationPreparation } = await import("../dist/source-sync/destination.js");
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

  const rival = { ...first, generation: "concurrent" };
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
