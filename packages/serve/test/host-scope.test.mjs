import assert from "node:assert/strict";
import { test } from "node:test";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { agent, answered, follow, serve, withEnv } from "./support.mjs";

const switches = {
  AGENTRUN_LIVE_USAGE_V1: "live_usage_v1",
  AGENTRUN_TOOL_ADMISSION_V1: "tool_admission_v1",
  AGENTRUN_TURN_BUDGET_V1: "turn_budget_v1",
};
const names = Object.keys(switches);
const input = { content: "Summarize." };
const scope = { source: "example", kind: "session", id: "scope-0042", version: "01" };
const saved = "/agents/summary/runs";
const inline = {
  external: { source: "example", kind: "writer", id: "shared", version: 1 },
  definition: { name: "Writer", instructions: "Answer.", skills: [], tools: [] },
};
const key = { "idempotency-key": "first" };

async function launch(store, runId) {
  const { body } = await store.runs.launch(runId);
  assert.deepEqual(body.host_scope, scope);
  assert.equal(Object.hasOwn(body, "features"), false);
  const read = readLaunchBody(body);
  assert.deepEqual(read.hostScope, scope);
  assert.deepEqual(launchBody(read).host_scope, scope);
  assert.deepEqual(read.input, input);
  return body;
}

test("a host scope belongs to one saved run and survives a restart and a guarded follow-up", async (t) => {
  // Any switch stores references. The turn switch also holds a host-scoped start to its readiness (run-feature-ready.test.mjs).
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1" }, names);
  const first = await serve(t);
  await answered(first.api("POST", "/agents", agent("summary")), 201);
  const body = { input, host_scope: scope };
  const start = await answered(first.api("POST", saved, body, key), 202);
  const id = start.body.run_id;
  assert.doesNotMatch(JSON.stringify(start.body), /scope-0042/);
  await follow(first.api, id, ["completed"]);
  await launch(first.store, id);
  await first.stop();
  const next = await serve(t, { data: first.data });
  const replay = await answered(next.api("POST", saved, body, key), 202);
  assert.equal(replay.body.run_id, id);
  const changed = { ...scope, id: "different" };
  const conflict = await answered(next.api("POST", saved, { ...body, host_scope: changed }, key), 409);
  assert.equal(conflict.body.error.code, "idempotency_mismatch");
  const path = "/runs/" + id;
  const view = await answered(next.api("GET", path), 200);
  assert.deepEqual(view.body.host_scope, scope);
  const delegated = await answered(next.api("GET", path, undefined, { "agentrun-caller": "reader" }), 200);
  assert.doesNotMatch(JSON.stringify(delegated.body), /scope-0042/);
  assert.ok(view.body.completed_turn);
  const message = { content: "Continue.", expect_mode: "follow_up", follow_up_after: view.body.completed_turn };
  const send = (fields) => next.api("POST", path + "/messages", { ...message, ...fields }, { "idempotency-key": "follow" });
  await answered(send({ host_scope: changed }), 422);
  await answered(send({}), 202);
  await follow(next.api, id, ["completed"]);
  await launch(next.store, id);
});

test("inline runs can share a definition while keeping separate host scopes", async (t) => {
  withEnv(t, { AGENTRUN_TOOL_ADMISSION_V1: "1" }, names);
  const { api, store } = await serve(t, { runner: false });
  const start = (host_scope) => answered(api("POST", "/runs", { ...inline, input, host_scope },
    { "idempotency-key": host_scope?.id ?? "plain" }), 202);
  const other = { ...scope, id: "other" };
  const one = await start(scope);
  const two = await start(other);
  assert.equal((await start(scope)).body.run_id, one.body.run_id);
  assert.equal(one.body.agent_id, two.body.agent_id);
  assert.notEqual(one.body.run_id, two.body.run_id);
  const queued = await answered(api("GET", "/runs/" + one.body.run_id), 200);
  assert.equal((await store.runs.get(one.body.run_id)).state, "queued");
  assert.deepEqual(queued.body.host_scope, scope);
  const raw = await launch(store, one.body.run_id);
  assert.deepEqual((await store.runs.launch(two.body.run_id)).body.host_scope, other);
  assert.equal(readLaunchBody({ ...raw, host_scope: { ...scope, version: null } }), undefined);
  const plain = await start(undefined);
  assert.equal(Object.hasOwn((await store.runs.launch(plain.body.run_id)).body, "host_scope"), false);
});

test("the trusted host alone supplies a closed, versioned scope at launch", async (t) => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1" }, names);
  const { api, store } = await serve(t, { runner: false });
  await answered(api("POST", "/agents", agent("summary")), 201);
  for (const [path, extra] of [[saved, {}], ["/runs", inline]]) {
    const start = (host_scope, headers) => api("POST", path, { ...extra, input, host_scope }, headers);
    await answered(start(scope, { "agentrun-caller": "reader" }), 403);
    await answered(api("POST", path, { ...extra, input, host_scope: scope, features: { live_usage_v1: true } }), 422);
    for (const invalid of [null, [], "opaque", {}, { ...scope, source: "invalid:source" },
      { ...scope, id: "" }, { ...scope, kind: "" }, { ...scope, id: "x".repeat(256) },
      { ...scope, version: 1 }, { ...scope, version: "v".repeat(129) }, { ...scope, extra: "x" }]) {
      const result = await answered(start(invalid), 422);
      assert.ok(result.body.error.fields.some(({ field }) => field.startsWith("host_scope")));
    }
    const started = await answered(start(scope), 202);
    await launch(store, started.body.run_id);
    // OpenAPI's maxLength counts characters: an astral character is one, though JavaScript's length counts it as two.
    const wide = { ...scope, id: "\u{1F600}".repeat(255), version: "\u{1F600}".repeat(128) };
    const fits = await answered(start(wide), 202);
    assert.deepEqual((await store.runs.launch(fits.body.run_id)).body.host_scope, wide);
    for (const over of [{ ...wide, id: "\u{1F600}".repeat(256) }, { ...wide, version: "\u{1F600}".repeat(129) }]) {
      const result = await answered(start(over), 422);
      assert.ok(result.body.error.fields.some(({ field }) => field.startsWith("host_scope")));
    }
  }
});

test("disabled switches keep ordinary starts unchanged and reject an unnegotiated scope", async (t) => {
  withEnv(t, { AGENTRUN_TOOL_ADMISSION_V1: "0", AGENTRUN_LIVE_USAGE_V1: "false" }, names);
  const { api } = await serve(t, { runner: false });
  await answered(api("POST", "/agents", agent("summary")), 201);
  process.env.AGENTRUN_TOOL_ADMISSION_V1 = "1"; // Changing the environment cannot enable an already running server.
  await answered(api("POST", saved, { input, host_scope: scope }), 422);
  await answered(api("POST", saved, { input }), 202);
  const caps = await answered(api("GET", "/capabilities"), 200);
  for (const feature of Object.values(switches)) assert.equal(Object.hasOwn(caps.body.features, feature), false);
});

test("switches alone cannot advertise unimplemented features", async (t) => {
  withEnv(t, Object.fromEntries(names.map(name => [name, "1"])));
  const { api } = await serve(t, { runner: false });
  const caps = await answered(api("GET", "/capabilities"), 200);
  for (const feature of Object.values(switches)) assert.equal(Object.hasOwn(caps.body.features, feature), false);
});

test("the API describes a closed host scope on each start and true-only features", async (t) => {
  const { api } = await serve(t, { runner: false });
  const { schemas } = (await answered(api("GET", "/openapi.json"), 200)).body.components;
  for (const name of ["RunCreate", "RunCreateInline", "RunCreateMedia"]) {
    const field = schemas[name].properties.host_scope;
    assert.equal(field.additionalProperties, false);
    assert.deepEqual(field.required.sort(), ["id", "kind", "source", "version"]);
    assert.equal(field.properties.version.type, "string");
    assert.ok(!schemas[name].required.includes("host_scope"));
  }
  for (const name of Object.values(switches)) {
    assert.deepEqual(schemas.Features.properties[name].enum, [true]);
    assert.ok(!schemas.Features.required.includes(name));
  }
});

test("the launch pins only negotiated true bits and keeps them across a switch rollback", () => {
  const base = { input, title: "Example", place: { mode: "runner" }, hostScope: scope };
  const features = { tool_admission_v1: true, live_usage_v1: true };
  const stored = launchBody({ ...base, features });
  assert.deepEqual(stored.features, features);
  assert.deepEqual(readLaunchBody(stored).features, features);
  assert.ok(!Object.hasOwn(launchBody(base), "features"));
  for (const bad of [{}, null, [], { unknown: true }, { tool_admission_v1: false }, { live_usage_v1: "true" }]) {
    assert.equal(readLaunchBody({ ...stored, features: bad }), undefined);
  }
  assert.equal(readLaunchBody({ ...stored, host_scope: undefined }), undefined);
});

for (const state of ["queued", "ended"]) test(`the host sees a named error for a damaged scope while the run is ${state}`, async (t) => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1" }, names);
  const { api, store, data } = await serve(t, { runner: false });
  const { raw } = await import("./store-target.mjs");
  const { join } = await import("node:path");
  const db = await raw(join(data, "store.sqlite"));
  t.after(() => db.close());
  await answered(api("POST", "/agents", agent("summary")), 201);
  const start = await answered(api("POST", saved, { input, host_scope: scope }), 202);
  const id = start.body.run_id;
  if (state === "ended") {
    const claim = await store.claim(id, "runner", { leaseMs: 30000 });
    await store.runs.update(claim, { state: "ended", outcome: "completed", costUsd: 0 });
    assert.deepEqual((await answered(api("GET", "/runs/" + id), 200)).body.host_scope, scope);
  }
  const launch = (await store.runs.launch(id)).body;
  launch.host_scope.version = null;
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify(launch), id);
  const failure = await answered(api("GET", "/runs/" + id), 503);
  assert.equal(failure.body.error.details.reason, "invalid_host_scope");
  assert.doesNotMatch(JSON.stringify(failure.body), /scope-0042/);
});

test("only the host can stamp turn rates and only on a protected turn", async t => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1" }, names);
  const { api } = await serve(t, { runner: false });
  await answered(api("POST", "/agents", agent("summary")), 201);
  for (const [path, extra] of [[saved, {}], ["/runs", inline], ["/runs/media", {}]]) {
    const body = { ...extra, input, turn_rates: { example: 1.2 } };
    await answered(api("POST", path, body, { "agentrun-caller": "reader" }), 403);
    if (path === "/runs/media") continue;
    await answered(api("POST", path, body), 422);
    await answered(api("POST", path, { ...body, host_scope: scope }), 422);
  }
});
