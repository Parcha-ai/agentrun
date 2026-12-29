import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { openapiDocument } from "../dist/openapi.js";
import { schemaProblems } from "./schema-support.mjs";
import { scratch, serve } from "./support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { firings, hookServer, keyOf, made } from "./trigger-support.mjs";
import { boardClapOf } from "../dist/trigger-board.js";
import { readLaunchBody } from "../dist/run-launch.js";

const hello = {
  protocol: "0.3", version: "0.3.0", kind: "embedded", os: "esp-idf", arch: "xtensa", groups: ["wasm"],
  device: { maker: "M5Stack", model: "StackChan K151" }, features: { "wasm.named": true, "wasm.mic_event": true },
};
const clap = { type: "board.double_clap", id: "0123456789abcdef0123456789abcdef", gap_ms: 350, peak: 2200 };
test("the four clap fields must be the actual fields of the report", () => {
  assert.deepEqual(boardClapOf(clap), clap);
  const { peak, ...other } = clap;
  const missingPeak = Object.assign(Object.create({ peak }), other, { samples: [1] });
  assert.equal(boardClapOf(missingPeak), undefined);
});

const path = "/computers/events";
const trigger = (computer, agent_id = "clap") => ({
  name: "On clap", source: { kind: "device", computer, event: clap.type },
  target: { kind: "start_run", agent_id, input: { content: "Report." }, max_cost_usd: 0.5 },
});

async function board(api, overrides = {}) {
  const issued = await api("POST", "/computers/pairings", {});
  assert.equal(issued.status, 201);
  const paired = await api("POST", "/computers/pair", { code: issued.body.code, name: "Board", hello: { ...hello, ...overrides } });
  assert.equal(paired.status, 201, JSON.stringify(paired.body));
  const { computer, token } = paired.body;
  const authorization = `Bearer ${token}`;
  return { computer, authorization, send: (body = clap, headers = {}) => api("POST", path, body, { authorization, ...headers }) };
}

async function listening(api, computer) {
  await made(api, "clap");
  const created = await api("POST", "/triggers", trigger(computer));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body.source, trigger(computer).source);
  return created.body.id;
}

test("a paired board's concurrent retries start one run with untrusted measurements and reveal only the firing key", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const { computer, send } = await board(api);
  const id = await listening(api, computer);
  const key = keyOf("device", id, `${computer}/${clap.id}`);
  for (const response of await Promise.all([send(), send()])) {
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.deepEqual(response.body, { firings: [{ key }] });
  }
  const [firing] = await firings(api, id, 1);
  assert.equal(firing.key, key);
  assert.deepEqual([firing.by, firing.status], ["device", "started"]);
  const launch = readLaunchBody((await store.runs.launch(firing.run_id)).body);
  assert.deepEqual(launch.inputOrigin, { kind: "trigger", trigger_id: id, source: "device", owner: false });
  const { content } = launch.input;
  assert.match(content, /<trigger-payload source="device" [^>]*untrusted>/);
  assert.ok(content.includes(`\n${JSON.stringify(clap)}\n</trigger-payload>`), content);
  assert.deepEqual((await send({ ...clap, peak: 501 })).body, { firings: [{ key }] });
  assert.equal((await firings(api, id, 1)).length, 1);
  assert.equal((await api("PATCH", `/triggers/${id}`, { enabled: false })).status, 200);
  assert.deepEqual((await send()).body, { firings: [] });
});

test("only the trigger's paired microphone board can report a clap, until revoked", async (t) => {
  const { api } = await serve(t, { runner: false });
  const { computer, send } = await board(api);
  const id = await listening(api, computer);
  assert.equal((await api("POST", path, clap)).status, 401);
  assert.equal((await api("POST", `/hooks/${id}`, clap)).status, 401);
  const other = await board(api);
  assert.deepEqual((await other.send()).body, { firings: [] });
  assert.equal((await api("GET", "/computers", undefined, { authorization: other.authorization })).status, 401);
  assert.equal((await other.send({ ...clap, computer })).status, 400);
  for (const overrides of [
    { features: { "wasm.named": true } },
    { features: { "wasm.mic_event": false } },
    { device: { maker: "M5Stack", model: "Other" } },
    { kind: "desktop", os: "linux", arch: "x64", groups: ["screen", "input.pointer", "input.keys"] },
  ]) assert.equal((await (await board(api, overrides)).send()).status, 401);
  assert.equal((await api("DELETE", `/computers/${computer}`)).status, 204);
  assert.equal((await send()).status, 401);
  assert.deepEqual(await firings(api, id, 0), []);
});

test("the native event accepts only four bounded firmware fields, never samples", async (t) => {
  const { api } = await serve(t, { runner: false });
  const { send } = await board(api);
  for (const patch of [
    { samples: [1] }, { id: "a" }, { id: clap.id.toUpperCase() }, { type: "clap" }, { peak: undefined },
    { gap_ms: 139 }, { gap_ms: 751 }, { gap_ms: 350.5 }, { peak: "500" }, { peak: 499 }, { peak: 32769 }, { peak: 500.1 },
  ]) assert.equal((await send({ ...clap, ...patch })).status, 400, JSON.stringify(patch));
  assert.equal((await send({ ...clap, samples: "0".repeat(512) })).status, 413);
  assert.equal((await send(clap, { "content-type": "text/plain" })).status, 415);
  for (const [gap_ms, peak] of [[140, 500], [750, 32768]]) assert.equal((await send({ ...clap, gap_ms, peak })).status, 202);
});

test("Local device sources are closed and an agent adopted by a workspace cannot receive or subscribe to board events", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const { computer, send } = await board(api);
  const id = await listening(api, computer);
  const body = trigger(computer);
  for (const patch of [
    { extra: 0 }, { computer: "bad" }, { event: "clap" }, { kind: "board" },
    { event: "sensor.reading", metric: "temperature", unit: "F", above: 55 },
  ]) {
    assert.equal((await api("POST", "/triggers", { ...body, source: { ...body.source, ...patch } })).status, 422);
  }
  await made(api, "other");
  const other = (await api("POST", "/triggers", trigger(computer, "other"))).body.id;
  await store.agents.adoptWorkspace("clap", "workspace-a");
  assert.equal((await api("POST", "/triggers", body)).status, 422);
  assert.equal((await api("PATCH", `/triggers/${other}`, { target: body.target })).status, 422);
  assert.equal((await api("PATCH", `/triggers/${other}`, { enabled: false })).status, 200);
  assert.deepEqual((await send()).body, { firings: [] });
  assert.deepEqual(await firings(api, id, 0), []);
});

async function messageTrigger(api, computer) {
  await made(api, "chat");
  const run = await api("POST", "/agents/chat/runs", { input: { content: "Say hello." }, max_cost_usd: 1 });
  assert.equal(run.status, 202);
  const { run_id } = run.body;
  const target = { kind: "message_run", run_id, input: { content: "Another clap." } };
  const body = { ...trigger(computer), target };
  const created = await api("POST", "/triggers", body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { id: created.body.id, run_id, body };
}

test("a message target receives a board event only while its agent belongs to the operator", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const { computer, send } = await board(api);
  const { id, run_id, body } = await messageTrigger(api, computer);
  assert.equal((await send()).status, 202);
  const [sent] = await firings(api, id, 1);
  assert.deepEqual([sent.status, sent.run_id], ["sent", run_id]);
  await store.agents.adoptWorkspace("chat", "workspace-a");
  assert.equal((await api("POST", "/triggers", { ...body, name: "Another", enabled: false })).status, 422);
  assert.deepEqual((await send({ ...clap, id: "b".repeat(32) })).body, { firings: [] });
  assert.equal((await firings(api, id, 1)).length, 1);
});

test("revoking a board blocks an outstanding message handoff but preserves a delivered replay", async (t) => {
  const hook = await hookServer(t);
  const { api } = await serve(t, { runner: false, launchHook: { url: hook.url, secret: mintSecret() } });
  const { computer, send } = await board(api);
  const { id, run_id } = await messageTrigger(api, computer);
  const deliver = (sent) => api("POST", `/runs/${run_id}/messages`, {
    content: sent.input.content, trigger_firing: { trigger_id: id, firing_id: sent.firing_id },
  });
  assert.equal((await send()).status, 202);
  await firings(api, id, 1);
  const first = hook.got[0].sent;
  assert.equal((await deliver(first)).status, 202);
  assert.equal((await send({ ...clap, id: "b".repeat(32) })).status, 202);
  const [pending] = await firings(api, id, 2);
  assert.equal(pending.status, "sent");
  assert.equal((await api("DELETE", `/computers/${computer}`)).status, 204);
  const replay = await deliver(first);
  assert.deepEqual([replay.status, replay.headers.get("idempotent-replayed")], [202, "true"]);
  const refused = await deliver(hook.got[1].sent);
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error.fields[0].reason, "not_allowed");
});

test("OpenAPI describes the native report, matching keys and closed device trigger source", () => {
  const doc = openapiDocument(() => undefined);
  const post = doc.paths[path].post;
  const request = post.requestBody.content["application/json"].schema;
  const answer = post.responses["202"].content["application/json"].schema;
  assert.deepEqual(schemaProblems(doc, request, clap), []);
  for (const patch of [{ samples: [] }, { peak: 499 }, { gap_ms: 751 }, { id: "bad" }]) {
    assert.ok(schemaProblems(doc, request, { ...clap, ...patch }).length);
  }
  const key = keyOf("device", "trigger", clap.id);
  assert.deepEqual(schemaProblems(doc, answer, { firings: [{ key }] }), []);
  assert.ok(schemaProblems(doc, answer, { firings: [{ key, run_id: "private" }] }).length);
  const create = doc.paths["/triggers"].post.requestBody.content["application/json"].schema;
  const body = trigger("cmp-abcdefghijklmnop");
  assert.deepEqual(schemaProblems(doc, create, body), []);
  assert.ok(schemaProblems(doc, create, { ...body, source: { ...body.source, samples: [] } }).length);
});

test("on restart a queued clap cannot follow a changed board or outlive revocation or workspace adoption", async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data, runner: false });
  const { api, store } = first;
  const active = await board(api);
  const other = await board(api);
  const removed = await board(api);
  const pending = [];
  for (const [agent, computer, sender] of [
    ["changed", other.computer, active.computer],
    ["revoked", removed.computer, removed.computer],
    ["adopted", active.computer, active.computer],
    ["unchanged", active.computer, active.computer],
  ]) {
    await made(api, agent);
    const { body, status } = await api("POST", "/triggers", trigger(computer, agent));
    assert.equal(status, 201);
    pending.push({ id: body.id, sender, agent });
  }
  await first.close();
  // A crash after recording but before dispatch left these events due.
  for (const { id, sender } of pending) {
    const key = keyOf("device", id, `${sender}/${clap.id}`);
    await store.triggers.record(id, [{ key, by: "device", nominalAt: Date.now(), status: "due",
      attrs: { computer: sender, event: clap.type }, payload: JSON.stringify(clap) }], {
      device: { trigger: await store.triggers.get(id), computer: sender, pairingId: (await store.pairedComputers.get(sender)).pairingId },
    });
    assert.equal(await store.triggers.deviceActivation(id), key);
  }
  await store.agents.adoptWorkspace("adopted", "workspace-a");
  assert.ok(await store.pairedComputers.revoke(removed.computer));
  const second = await serve(t, { data, runner: false });
  for (const { id, agent } of pending) {
    const [firing] = await firings(second.api, id, 1);
    if (agent === "unchanged") assert.equal(firing.status, "started");
    else assert.deepEqual([firing.status, firing.run_id], ["skipped", null]);
  }
});

for (const edit of ["retarget", "pause and resume"]) {
  test("a pending operator clap cannot survive a " + edit, async (t) => {
    const hook = await hookServer(t);
    const { api } = await serve(t, { runner: false, launchHook: { url: hook.url, secret: mintSecret() } });
    const { computer, send } = await board(api);
    const { id, run_id, body } = await messageTrigger(api, computer);
    assert.equal((await send()).status, 202);
    await firings(api, id, 1);
    const patch = async (change) => assert.equal((await api("PATCH", "/triggers/" + id, change)).status, 200);
    if (edit === "retarget") {
      await patch({ target: { ...body.target, input: { content: "New instruction." } } });
    } else {
      await patch({ enabled: false });
      await patch({ enabled: true });
    }
    const sent = hook.got[0].sent;
    const delivery = await api("POST", "/runs/" + run_id + "/messages", {
      content: sent.input.content, trigger_firing: { trigger_id: id, firing_id: sent.firing_id },
    });
    assert.equal(delivery.status, 422);
    assert.equal(delivery.body.error.fields[0].reason, "not_allowed");
  });
}
