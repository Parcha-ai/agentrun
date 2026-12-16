import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { SourcePreparationError } from "../dist/source-sync/prepare.js";
import { SourceSync } from "../dist/source-sync/registry.js";
import { SnapshotError } from "../dist/source-sync/snapshots.js";
import { readToolBinding } from "../dist/source-sync/store.js";
import { call, serve, serverLog } from "./support.mjs";

const id = "notebook";
const path = "/v2/agents/" + id + "/source";
const url = "https://tools.example.invalid/mcp";
const source = { runtime: "codex", machine_id: "fixture", project: "/fixture/notes", selector: { kind: "project" } };
const tool = {
  name: "library", transport: "http", url, credentials: [], resources: [],
  selection: { dialect: "exact", allow: null, deny: [] },
};
const sha = text => createHash("sha256").update(text).digest("hex");

// Full response bodies, including property order and the server's refusal wording.
const bytes = {
  unlinked: "08c69198b5706e57adf73ed85c265b2b1b47fd918d842d8e84d6fef3cfd96d39",
  connector: "96a02b4ed98cf6986f0f853ac2249e543302ee3152c58dce14c8cad8748ddee4",
  workspace: "6f2e48c85f8aa0e46277ddd50ed67a706fb18365b8d822dff430d41d5919081c",
  syncing: "207d79798dd5f89b669c0bbec43ff1e054423e5449c57b87459dc9d36cd9bdd7",
  badToggle: "700f29e317cfa29e92d50ba3cdd878784366fb9df14dd49c78e86615ed8e9de9",
  paused: "0354e3e0c9e547289d3640819615a9ec77c6852d2ff367f185fd5ed17b1a7d83",
  emptyMove: "6f3114fa6ad22c94dca65f11de1a588c167bfcb2c49c96379b978581124714bc",
  badMove: "4eed4cbf6a2d39992ed7fca8c3732e78cb0dbf0c3aedd27d9e307894a46d427c",
  moved: "f80d9c4c24884b4f3089450b5b118895aacc841427b51978d1ceba47b3ac7c91",
  badResolve: "34544002930d6c9bc7a04110c19ea899b0eac2d3a1897073d1b8d7ad04ba808d",
  stale: "1d6f061c83399d504e28fedf948a00dc0d34a2ccc151284495461ce84706e162",
  resolved: "22c64ba0c4c7f776c7f10d4b760a9dbe707373c6712335539c61fdec68335f6e",
  prepare: "0c9645ea2c2b1f2632142b66c5af0d26bf4bcbeee02e9faa608331f9c5bced65",
  snapshot: "94276085d858b477ba2084ea48a2fe25dcaf6f35fc97a0b8a836f377c8619d51",
  other: "3f6a33908c9f11f37f1187566d082a998948f7075c9d3938c944a20847589f36",
  badTool: "30ddd13fbda0971cb60938182107cffc7ee714c65ebbb83c6aced46c7a6a5355",
  noSnapshot: "7163f0287949b82fcc88fe77a9db8a7f6ca607e0912fdcf286a0d7cf5b745924",
  missingTool: "eb56680eceb3bec82effc66a6a63835b2dea86af706500b69dbb701ccc41e4b3",
  missingDestination: "1cdae1945bd36e15109353b6c16c4ef09280e965fa82c0b4ed691cab5af89a9b",
  linked: "6d10dba21d93bd6be8919b6afa0e1eb5cf4e034685c0023457bb22738def0085",
  unmoved: "a86964db5f3532d4189a630e2454c36a2717bd9eaeff4d24adb82235de23fabb",
  reviewFields: "89d90a04f1cb6a2a3fcc3d98f7fcf70a3a20cab7cc2d6abcc8cc51ab71183c10",
  staleReceipt: "e8b4cdb627e132d908a9541da9113946a41d9a70beae1733ff632a955e0b99ac",
  issue: "99b18447c744cd8b3923c56e0f05a97b33194572b29d5d76b82e097fd6945509",
  reviewed: "86ecc7dbc3c5f96b052e50148860a6bc01f0ef6c31f753577b5f7e2161409b21",
};

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, 1) });
  const log = serverLog(t);
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const server = await serve(t, { runner: false, publicUrl: "https://notes.example" });
  const { store } = server;
  const privateValue = "synthetic-source-private-value";
  const hidden = [privateValue, server.token];
  function publicOnly(value) {
    for (const text of hidden) assert.ok(!value.includes(text), "private value in output");
  }
  t.after(() => publicOnly(log.text() + warnings.join("\n")));
  await store.agents.create({ id, name: id }, { id: "initial", kind: "agentic", body: { instructions: "Take notes." } });
  const trace = [];
  async function request(label, method, suffix, status, body, token = server.token) {
    trace.length = 0;
    const reply = await call(new URL(server.baseUrl).port, {
      method, path: path + suffix, body,
      headers: {
        authorization: "Bearer " + token, host: "127.0.0.1:7340", "content-type": "application/json",
        "x-request-id": "source-owner",
      },
    });
    publicOnly(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status, label);
    assert.equal(reply.headers["content-type"], "application/json");
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(sha(reply.text), bytes[label], label);
    return reply.json;
  }

  // Capture just this server's registry on its first status read. Substitute local
  // source and destination adapters, leaving its grant, writes and retry logic intact.
  const get = SourceSync.prototype.get;
  let sync;
  const capture = t.mock.method(SourceSync.prototype, "get", function (agent) {
    if (agent === id) sync = this;
    return get.call(this, agent);
  });
  await request("unlinked", "GET", "", 200);
  capture.mock.restore();
  const saved = new Map();
  const labels = new Map();
  const db = sync.store;
  await db.settings.put("test-source", { active: true, privateValue });
  Object.assign(sync.options, {
    authorize: async () => ({
      source, captureRevision: "initial", guards: [{ key: "test-source", fields: { active: true } }],
    }),
    persist: async (_, value) => saved.set(value.digest, value),
    read: async (agent, digest) => {
      assert.equal(agent, id);
      trace.push("read " + labels.get(digest));
      return saved.get(digest);
    },
    prepare: async (_, snapshot) => ({
      revision: { kind: "agentic", body: {
        instructions: snapshot.instructions.text, tools: [], skills: {}, learning: false, maxCostUsd: 0.125,
      } },
    }),
    verifyDestination: async () => {},
  });
  const grant = await sync.grant(id);
  async function publish(letter, tools = []) {
    const manifest = {
      version: 1, complete: true, source, entries: [], blobs: {}, skills: [],
      instructions: { text: "Take notes " + letter, layers: [] }, project: { git: null }, blockers: [],
      configuration: { model: null, tools, permissions: {}, credentials: [] },
    };
    const snapshot = { ...manifest, digest: sourceSnapshotDigest(manifest) };
    labels.set(snapshot.digest, letter);
    await sync.publish(id, { generation: grant.generation, sequence: saved.size, snapshot });
    return snapshot.digest;
  }
  // Fix only the generated revision id on its way into the real compare-and-set.
  const add = db.agents.addRevision.bind(db.agents);
  t.mock.method(db.agents, "addRevision", row => {
    const next = "notes-" + labels.get(row.body.sourceSync.snapshot);
    trace.push("commit " + next);
    return add({ ...row, id: next });
  });
  const counts = db.runs.counts.bind(db.runs);
  t.mock.method(db.runs, "counts", key => {
    trace.push("extra " + key);
    return counts(key);
  });
  t.mock.method(sync, "get", key => {
    trace.push("source " + key);
    return get.call(sync, key);
  });
  const revisions = async () => (await store.agents.revisions(id)).map(row => row.id).sort();
  return { request, publish, trace, sync, db, revisions, server, hidden };
}

test("the connector can register before the ordinary bearer check but cannot change owner settings", async t => {
  const { server, request, hidden, trace, sync } = await fixture(t);
  const capabilities = { native_execution: true, config_sync: true };
  const enrolled = await server.api("POST", "/connectors/enrollment", { capabilities });
  assert.equal(enrolled.status, 200);
  hidden.push(enrolled.body.enrollment_token);
  const registered = await call(new URL(server.baseUrl).port, {
    method: "POST", path: "/v2/connectors",
    headers: { authorization: "Bearer " + enrolled.body.enrollment_token, "content-type": "application/json" },
    body: { capabilities, installation_id: "notebook-test", operation_id: "connect" },
  });
  assert.equal(registered.status, 200);
  const credential = registered.json.credential;
  hidden.push(credential);
  await request("connector", "PATCH", "", 401, { enabled: false }, credential);
  assert.deepEqual(trace, []);
  assert.equal((await sync.get(id)).enabled, true);
});

test("a workspace token cannot reach an owner's source routes through the API-only surface", async t => {
  const token = "c".repeat(48);
  const server = await serve(t, {
    runner: false, apiOnly: true, tokens: [{ id: "scoped", token }], workspaceTokens: ["scoped"],
  });
  await server.store.agents.create({ id, name: id, workspace: "org:one" },
    { id: "initial", kind: "agentic", body: { instructions: "Take notes." } });
  const checked = t.mock.method(SourceSync.prototype, "get");
  for (const workspace of ["org:one", "org:two"]) {
    const reply = await call(new URL(server.baseUrl).port, {
      path, headers: { authorization: "Bearer " + token, "agentrun-workspace": workspace, "x-request-id": "source-owner" },
    });
    assert.equal(reply.status, 403);
    assert.equal(sha(reply.text), bytes.workspace);
  }
  assert.equal(checked.mock.callCount(), 0);
});

test("owner status, pause and resume read back the saved choice", async t => {
  const { request, sync, trace, revisions } = await fixture(t);
  await request("syncing", "GET", "", 200);
  await request("badToggle", "PATCH", "", 422, { enabled: 1 });
  assert.deepEqual(trace, []);
  assert.equal((await sync.get(id)).enabled, true);
  await request("paused", "PATCH", "", 200, { enabled: false });
  assert.equal((await sync.get(id)).enabled, false);
  await request("paused", "GET", "", 200);
  await request("syncing", "PATCH", "", 200, { enabled: true });
  assert.equal((await sync.get(id)).enabled, true);
  assert.deepEqual(await revisions(), ["initial"]);
});

test("move, retry and resolve read the agent before source status and commit once per version", async t => {
  const { request, publish, trace, revisions } = await fixture(t);
  await request("emptyMove", "POST", "/move", 409, {});
  const first = await publish("a");
  await request("badMove", "POST", "/move", 422, { extra: 1 });
  assert.deepEqual(trace, []);
  assert.deepEqual(await revisions(), ["initial"]);
  const moved = await request("moved", "POST", "/move", 200, {});
  assert.deepEqual(trace, ["read a", "commit notes-a", "extra notebook", "source notebook", "read a"]);
  assert.equal(moved.agent.definition.max_cost_usd, 0.125);
  assert.equal(moved.source.state, "moved");
  await request("moved", "POST", "/move", 200, {});
  assert.deepEqual(trace, ["extra notebook", "source notebook", "read a"]);
  const snapshot = await publish("b");
  const reviewed = { revision: "notes-a", snapshot };
  await request("badResolve", "POST", "/resolve", 422, { ...reviewed, extra: 1 });
  assert.deepEqual(trace, []);
  for (const stale of [{ ...reviewed, revision: "initial" }, { ...reviewed, snapshot: first }]) {
    await request("stale", "POST", "/resolve", 412, stale);
    assert.deepEqual(trace, ["source notebook"]);
  }
  assert.deepEqual(await revisions(), ["initial", "notes-a"]);
  const chosen = await request("resolved", "POST", "/resolve", 200, reviewed);
  assert.deepEqual(trace, ["source notebook", "read b", "commit notes-b", "extra notebook", "source notebook", "read b"]);
  assert.equal(chosen.agent.revision, "notes-b");
  assert.equal(chosen.source.current_snapshot, snapshot);
  await request("stale", "POST", "/resolve", 412, reviewed);
  assert.deepEqual(await revisions(), ["initial", "notes-a", "notes-b"]);
});

for (const [verb, operation] of [["move", "move"], ["resolve", "useSource"]]) {
  test(verb + " maps only preparation and snapshot errors, through the last status read", async t => {
    const { request, trace, sync, publish, revisions } = await fixture(t);
    await publish("a");
    if (verb === "resolve") await request("moved", "POST", "/move", 200, {});
    const body = verb === "move" ? {} : { revision: "notes-a", snapshot: await publish("b") };
    const before = await revisions();
    for (const [label, error, status] of [
      ["prepare", new SourcePreparationError([{ code: "model_mapping", message: "Choose another model." }]), 409],
      ["snapshot", new SnapshotError("missing", "Missing setup."), 409],
      ["other", new ApiError("precondition_failed", "Revision changed."), 412],
    ]) {
      const attempt = t.mock.method(sync, operation, async (agent, expected) => {
        trace.push([operation, agent, expected]);
        throw error;
      });
      await request(label, "POST", "/" + verb, status, body);
      assert.deepEqual(trace, [[operation, id, verb === "move" ? undefined : body]]);
      attempt.mock.restore();
    }
    assert.deepEqual(await revisions(), before);
    // Fail after a successful write, when the handler asks for source status.
    const original = sync.get.bind(sync);
    const get = t.mock.method(sync, "get", key => {
      if (!trace.includes("extra notebook")) return original(key);
      trace.push("status");
      throw new SnapshotError("missing", "Missing setup.");
    });
    await request("snapshot", "POST", "/" + verb, 409, body);
    assert.deepEqual(trace.slice(-2), ["extra notebook", "status"]);
    get.mock.restore();
  });
}

test("binding reads the recorded snapshot, chooses the named tool and stores only a matching destination", async t => {
  const { request, publish, db, trace } = await fixture(t);
  const choice = { tool: tool.name, server: "catalog" };
  const binding = () => readToolBinding(db.settings, id, tool.name);
  await request("badTool", "POST", "/tools", 422, { tool: 7 });
  assert.deepEqual(trace, ["source notebook"]);
  await request("noSnapshot", "POST", "/tools", 409, choice);
  await db.mcp.put({ name: choice.server, url, auth: "none", sealed: null,
    tools: [{ name: "lookup", input_schema: { type: "object" } }] });
  await publish("a", [tool]);
  await request("missingTool", "POST", "/tools", 422, { ...choice, tool: "absent" });
  assert.deepEqual(trace, ["source notebook", "read a"]);
  await request("missingDestination", "POST", "/tools", 422, { ...choice, server: "absent" });
  assert.equal((await binding()).status, "absent");
  const linked = await request("linked", "POST", "/tools", 200, choice);
  assert.deepEqual(trace, ["source notebook", "read a", "source notebook", "read a"]);
  assert.equal((await binding()).row.server, choice.server);
  assert.equal(linked.tool_connections[0].selected, choice.server);
});

test("review reconciles before checking receipts, acknowledges only the current issue and then reads status", async t => {
  const { request, publish, db, trace, revisions } = await fixture(t);
  await request("unmoved", "POST", "/project-review", 422, {});
  await publish("a");
  await request("moved", "POST", "/move", 200, {});
  const receipt = { run_id: "project-note", entry_id: 3 };
  t.mock.method(db.runs, "projectCheckpoints", async () => {
    trace.push("checkpoints");
    return [{ runId: receipt.run_id, entryId: receipt.entry_id, revisionId: "notes-a" }];
  });
  await request("reviewFields", "POST", "/project-review", 422, { wrong: [] });
  assert.deepEqual(trace, []);
  await request("reviewFields", "POST", "/project-review", 422, { receipts: [] });
  assert.deepEqual(trace, ["checkpoints"]);
  await request("staleReceipt", "POST", "/project-review", 412, { receipts: [{ ...receipt, entry_id: 2 }] });
  const issue = await request("issue", "GET", "", 200);
  assert.deepEqual(issue.project_issues.map(row => row.run_id), [receipt.run_id]);
  const reviewed = await request("reviewed", "POST", "/project-review", 200, { receipts: [receipt] });
  assert.deepEqual(trace, ["checkpoints", "checkpoints", "source notebook", "checkpoints", "read a"]);
  assert.equal(reviewed.state, "moved");
  await request("reviewed", "GET", "", 200);
  assert.deepEqual(await revisions(), ["initial", "notes-a"]);
});
