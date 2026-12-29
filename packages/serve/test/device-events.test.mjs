import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { openapiDocument } from "../dist/openapi.js";
import { DUE_KEPT } from "../dist/triggers.js";
import { schemaProblems } from "./schema-support.mjs";
import { base, k151, lab, other, board, second, sensor, thermometer } from "./device-support.mjs";
import { agent, FAUX, follow, printed, scratch, withEnv } from "./support.mjs";
import { fakeClock, hookServer, until } from "./trigger-support.mjs";

const source = { kind: "device", computer: sensor.computer, event: "sensor.reading", metric: "temperature", unit: "F", above: 85 };
const target = { kind: "start_run", agent_id: "monitor", input: { content: "Report." }, max_cost_usd: 0.5 };
const trigger = { name: "Warm", source, target };
const sample = (value, observed_at = Date.now()) => ({
  id: randomBytes(16).toString("hex"), type: "sensor.reading", metric: "temperature", unit: "F", value, observed_at,
});
const reporter = (host, token) => (body, headers) =>
  host.driver("POST", base + "/events", body, { authorization: "Bearer " + token, ...headers });
async function setup(t, options) {
  const hook = await hookServer(t);
  const secret = mintSecret();
  const host = await lab(t, { launchHook: { url: hook.url, secret }, ...options });
  return { ...host, hook, secret };
}
async function watch(host, body = trigger) {
  const response = await host.owner("POST", "/triggers", body);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return "/triggers/" + response.body.id;
}
async function keys(report, sample) {
  const result = await report(sample);
  assert.equal(result.status, 202, JSON.stringify(result.body));
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(result.body), ["firings"]);
  return result.body.firings.map((firing) => {
    assert.deepEqual(Object.keys(firing), ["key"]);
    assert.match(firing.key, /^fir_[a-f0-9]{32}$/);
    return firing.key;
  });
}
function start(owner, event) {
  return owner("POST", "/agents/" + event.agent_id + "/runs", { input: event.input, max_cost_usd: 0.5,
    trigger_firing: { trigger_id: event.trigger_id, firing_id: event.firing_id } });
}

test("an offline thermometer wakes a cloud-only agent exactly twice across retry, concurrency and restart", async (t) => {
  const data = await scratch(t);
  let route, token, above, first;
  await t.test("84, 85, 86, 87", async (t) => {
    const host = await setup(t, { data, runner: true });
    const { owner, hook, secret } = host;
    token = await host.enroll(sensor);
    const report = reporter(host, token);
    assert.equal((await owner("POST", "/agents", agent("monitor"))).status, 201);
    route = await watch(host);
    const now = Date.now() - 500;
    assert.deepEqual(await keys(report, sample(84, now)), []);
    assert.deepEqual(await keys(report, sample(85, now + 1)), []);
    above = sample(86, now + 2);
    const replies = await Promise.all([keys(report, above), keys(report, above)]);
    assert.equal(replies[0].length, 1);
    assert.deepEqual(replies[0], replies[1]);
    first = replies[0][0];
    assert.deepEqual(await keys(report, sample(87, now + 3)), []);
    await until(() => hook.got.length, 10000, "first crossing");
    const [{ headers, body, sent }] = hook.got;
    assert.equal(verify(secret, headers, body, Date.now()), undefined);
    assert.equal(sent.firing_id, first);
    assert.match(JSON.stringify(sent.input), /untrusted/);
    assert.match(sent.input.content, /from at or below 85 °F to above 85 °F/);
    assert.match(sent.input.content, /no device action/);
    assert.doesNotMatch(sent.input.content, /cmp-|_activation|_output/);
    assert.ok(JSON.stringify(sent.input).includes(above.id));
    const admitted = await start(owner, sent);
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
    assert.equal((await start(owner, sent)).body.run_id, admitted.body.run_id);
    const { last } = await follow(owner, admitted.body.run_id, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 60000 });
    assert.equal(last.status, "completed", JSON.stringify(last.error));
    assert.equal(hook.got.length, 1);
  });
  await t.test("already high, old low, duplicate, 85, 86", async (t) => {
    const host = await setup(t, { data });
    const report = reporter(host, token);
    const now = Date.now() - 100;
    assert.deepEqual(await keys(report, sample(83, above.observed_at - 1)), []);
    assert.deepEqual(await keys(report, above), [first]);
    assert.deepEqual(await keys(report, sample(89, now)), []);
    assert.deepEqual(await keys(report, sample(85, now + 1)), []);
    const next = await keys(report, sample(86, now + 2));
    assert.equal(next.length, 1);
    assert.notEqual(next[0], first);
    await until(() => host.hook.got.length, 10000, "second crossing");
    assert.equal(host.hook.got[0].sent.firing_id, next[0]);
    assert.equal((await start(host.owner, host.hook.got[0].sent)).status, 202);
    assert.equal((await host.owner("GET", route + "/firings")).body.firings.length, 2);
    assert.equal((await host.owner("GET", "/runs?agent=monitor")).body.runs.length, 2);
  });
});

test("replaying one signed thermometer crossing keeps the original host reference", async (t) => {
  withEnv(t, { AGENTRUN_TURN_BUDGET_V1: "1" });
  const host = await setup(t);
  const { owner, hook, secret } = host;
  assert.equal((await owner("POST", "/agents", agent("monitor"))).status, 201);
  const report = reporter(host, await host.enroll(sensor));
  await watch(host);
  const now = Date.now() - 500;
  assert.deepEqual(await keys(report, sample(85, now)), []);
  const [key] = await keys(report, sample(86, now + 1));
  await until(() => hook.got.length, 10000, "temperature crossing");
  const [{ headers, body, sent }] = hook.got;
  assert.equal(verify(secret, headers, body, Date.now()), undefined);
  assert.equal(sent.firing_id, key);
  assert.equal(sent.source_kind, "device");
  const scope = { source: "example", kind: "job", id: "sample-report", version: "1" };
  const launch = (host_scope) => owner("POST", "/agents/" + sent.agent_id + "/runs", {
    input: sent.input, max_cost_usd: 0.5, host_scope,
    trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id },
  });
  const first = await launch(scope);
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const replay = await launch(scope);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.run_id, first.body.run_id);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  const changed = await launch({ ...scope, id: "different-report" });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, "idempotency_mismatch");
  assert.deepEqual((await owner("GET", "/runs/" + first.body.run_id)).body.host_scope, scope);
  assert.equal(hook.got.length, 1);
});

test("only an enabled matching subscription may send the signed handoff or admit it later", async (t) => {
  const host = await setup(t);
  const { owner, hook, enroll, revoke } = host;
  const report = reporter(host, await enroll(sensor));
  const clap = { type: "board.double_clap", id: sample(0).id, gap_ms: 380, peak: 1800 };
  const clapReport = reporter(host, await enroll(board));
  assert.equal((await owner("POST", "/agents", agent("monitor"))).status, 201);
  const member = { "agentrun-caller": "person" };
  // A real, compatible pairing in a different workspace is still not this agent's source.
  const foreign = reporter(host, await enroll(other));
  assert.equal((await owner("POST", "/triggers", trigger, member)).status, 422);
  for (const patch of [{ computer: other.computer }, { computer: board.computer }, { unit: "C" }, { metric: "other" },
    { above: "80" }, { above: 251 }, { above: -101 }, { extra: true }, { event: clap.type }]) {
    assert.equal((await owner("POST", "/triggers", { ...trigger, source: { ...source, ...patch } })).status, 422);
  }
  const route = await watch(host, { ...trigger, enabled: false });
  assert.equal((await owner("PATCH", route, { enabled: true }, member)).status, 422);
  assert.equal((await owner("PATCH", route, { max_active_runs: 2 }, member)).status, 422);
  assert.equal((await owner("PATCH", route, { max_active_runs: 2 })).status, 200);
  assert.equal((await owner("POST", route + "/fire", {}, { "idempotency-key": "manual" })).status, 422);
  const now = Date.now() - 1000;
  assert.deepEqual(await keys(report, sample(84, now)), []);
  assert.equal((await owner("PATCH", route, { enabled: true })).status, 200);
  assert.deepEqual(await keys(foreign, sample(84, now - 2)), []);
  assert.deepEqual(await keys(foreign, sample(86, now - 1)), []);
  assert.deepEqual((await owner("GET", route + "/firings")).body.firings, []);
  assert.equal(hook.got.length, 0, "another workspace's crossing must not reach this subscription");
  assert.deepEqual(await keys(report, sample(87, now + 1)), [], "first reading high is only a baseline");
  assert.equal((await report(clap)).status, 400);
  assert.equal((await clapReport(sample(82))).status, 400);
  for (const bad of [{ id: "a" }, { value: "86" }, { provider: sensor.computer }, { metric: "altitude" }, { unit: "C" },
    { observed_at: now - 120000 }, { observed_at: now + 60000 }, { observed_at: now + 0.5 }]) {
    assert.equal((await report({ ...sample(86), ...bad })).status, 400);
  }
  assert.equal((await report(sample(86), member)).status, 400);
  assert.equal((await report(sample(86), { "agentrun-workspace": sensor.workspace })).status, 400);
  const low = sample(85, now + 2);
  assert.deepEqual(await keys(report, low), []);
  assert.deepEqual(await keys(report, { ...low, value: 86, observed_at: now + 3 }), [], "same id cannot change the baseline");
  assert.equal((await keys(report, sample(86, now + 4))).length, 1);
  await until(() => hook.got.length, 10000, "crossing");
  assert.equal((await owner("PATCH", route, { enabled: false })).status, 200);
  assert.equal((await start(owner, hook.got[0].sent)).status, 422);
  assert.equal((await owner("PATCH", route, { enabled: true })).status, 200);
  assert.deepEqual(await keys(report, sample(88, now + 5)), [], "reactivation starts a new baseline");
  assert.equal((await start(owner, hook.got[0].sent)).status, 422, "reactivation cannot restore an older handoff");
  assert.equal((await revoke(sensor)).status, 204);
  assert.equal((await report(sample(95))).status, 401);
  const clapRoute = await watch(host, { name: "Clapped", target, source: { kind: "device", computer: board.computer, event: clap.type } });
  const [one, duplicate] = await Promise.all([keys(clapReport, clap), keys(clapReport, clap)]);
  assert.equal(one.length, 1);
  assert.deepEqual(duplicate, one);
  await until(() => hook.got.length === 2, 10000, "independent clap event");
  assert.equal((await owner("GET", clapRoute + "/firings")).body.firings.length, 1);
  assert.equal((await revoke(board)).status, 204);
  assert.equal((await start(owner, hook.got[1].sent)).status, 422);
});

test("a separate CLI runner rechecks queued subscriptions before any model work", { timeout: 180000 }, async (t) => {
  // After-hooks run in registration order. Stop the CLI before the server removes its data.
  let stopRunner;
  t.after(() => stopRunner?.());
  const host = await setup(t, { runnerApart: true });
  const { owner, server, hook } = host;
  const report = reporter(host, await host.enroll(sensor));
  const clapReport = reporter(host, await host.enroll(board));
  for (const name of ["monitor", "cancelled", "revoked"]) {
    assert.equal((await owner("POST", "/agents", agent(name))).status, 201);
  }
  await watch(host);
  const cancel = await watch(host, { ...trigger, target: { ...target, agent_id: "cancelled" } });
  const now = Date.now() - 100;
  await keys(report, sample(84, now));
  assert.equal((await keys(report, sample(86, now + 1))).length, 2);
  await watch(host, { name: "Clapped", target: { ...target, agent_id: "revoked" },
    source: { kind: "device", computer: board.computer, event: "board.double_clap" } });
  assert.equal((await keys(clapReport, { type: "board.double_clap", id: sample(0).id, gap_ms: 380, peak: 1700 })).length, 1);
  await until(() => hook.got.length === 3, 10000, "three independent subscriptions");
  const runs = {};
  for (const { sent } of hook.got) {
    const run = await start(owner, sent);
    assert.equal(run.status, 202, JSON.stringify(run.body));
    runs[sent.agent_id] = run.body.run_id;
  }
  assert.equal((await owner("PATCH", cancel, { enabled: false })).status, 200);
  assert.equal((await host.revoke(board)).status, 204);
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const runner = spawn(process.execPath, [cli, "runner", "--data", server.data, "--faux", FAUX], {
    env: { ...process.env, AGENTRUN_TELEMETRY: "0", AGENTRUN_PUBLIC_URL: server.url }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = once(runner, "exit");
  stopRunner = async () => { runner.kill(); await exit; };
  await printed(runner, /^Runner .* ready: /m);
  const finish = (run) => follow(owner, run, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 60000 });
  const [permitted, cancelled, revoked] = await Promise.all([finish(runs.monitor), finish(runs.cancelled), finish(runs.revoked)]);
  assert.equal(permitted.last.status, "completed", JSON.stringify(permitted.last.error));
  const modelOutput = (row) => ["text_block", "final_answer", "tool_result"].includes(row.kind);
  assert.ok(permitted.rows.some(modelOutput));
  for (const [id, refused] of [[runs.cancelled, cancelled], [runs.revoked, revoked]]) {
    assert.equal(refused.last.status, "failed");
    const detail = await owner("GET", "/runs/" + id);
    assert.match(JSON.stringify([refused.rows, detail.body]), /device subscription/i);
    assert.ok(!refused.rows.some(modelOutput));
  }
});

test("OpenAPI exposes exact sensor variants, source, reports and opaque firing keys", () => {
  const doc = openapiDocument(() => undefined);
  const request = (route) => doc.paths[route].post.requestBody.content["application/json"].schema;
  const problems = (route, body) => schemaProblems(doc, request(route), body);
  const pair = (hello) => problems(base + "/pair", { name: "Fixture", code: "ABCD-EFGH", hello });
  assert.deepEqual(pair(k151), []);
  assert.deepEqual(pair(thermometer), []);
  assert.deepEqual(pair({ ...thermometer, os: "macos", arch: "arm64" }), []);
  for (const change of [{ os: "linux" }, { arch: "arm64" }, { features: k151.features }, { extra: 2 }]) {
    assert.ok(pair({ ...thermometer, ...change }).length);
  }
  assert.equal(doc.paths[base].get.parameters.find((param) => param.name === "provider").in, "query");
  assert.deepEqual(problems("/triggers", trigger), []);
  assert.ok(problems("/triggers", { ...trigger, source: { ...source, above: -101 } }).length);
  const route = base + "/events";
  assert.deepEqual(problems(route, sample(86.5)), []);
  assert.ok(problems(route, { ...sample(85), raw: "no" }).length);
  const answer = doc.paths[route].post.responses["202"].content["application/json"].schema;
  const key = "fir_" + "a".repeat(32);
  assert.deepEqual(schemaProblems(doc, answer, { firings: [{ key }] }), []);
  assert.deepEqual(schemaProblems(doc, answer, { accepted: true }), []);
  assert.ok(schemaProblems(doc, answer, { firings: [{ key, run_id: "private" }] }).length);
});

test("a caller cannot start a device firing on behalf of the workspace backend", async (t) => {
  const host = await setup(t);
  const { owner, hook } = host;
  const report = reporter(host, await host.enroll(sensor));
  assert.equal((await owner("POST", "/agents", agent("monitor"))).status, 201);
  await watch(host);
  const now = Date.now() - 100;
  await keys(report, sample(84, now));
  await keys(report, sample(86, now + 1));
  await until(() => hook.got.length, 10000, "crossing");
  const member = (method, path, body) => owner(method, path, body, { "agentrun-caller": "member" });
  assert.equal((await start(member, hook.got[0].sent)).status, 422);
  assert.equal((await start(owner, hook.got[0].sent)).status, 202);
});

test("archive and automatic pauses retire the baseline and outstanding device handoff", async (t) => {
  const host = await setup(t);
  const { owner, server, hook } = host;
  const report = reporter(host, await host.enroll(sensor));
  assert.equal((await owner("POST", "/agents", agent("monitor"))).status, 201);
  const route = await watch(host);
  const id = route.split("/").at(-1);
  let time = Date.now() - 100;
  const send = (value) => keys(report, sample(value, time++));
  assert.deepEqual(await send(84), []);
  assert.equal((await send(86)).length, 1);
  await until(() => hook.got.length, 10000, "handoff before archive");
  assert.deepEqual(await send(82), []);
  const { agents, triggers } = server.store;
  await agents.archive("monitor", true);
  await agents.archive("monitor", false);
  assert.equal((await owner("PATCH", route, { enabled: true })).status, 200);
  assert.deepEqual(await send(87), [], "an archive discards the pre-archive low");
  assert.equal((await start(owner, hook.got[0].sent)).status, 422);
  assert.deepEqual(await send(81), []);
  await triggers.disable(id, { reason: "auto_paused", at: new Date().toISOString() });
  assert.equal((await owner("PATCH", route, { enabled: true })).status, 200);
  assert.deepEqual(await send(87), [], "an automatic pause also discards the old low");
  assert.equal(hook.got.length, 1);
});

test("one clap signed for three targets carries only each target's authorized context", async (t) => {
  const host = await setup(t);
  const { owner, hook, enroll, revoke } = host;
  const report = reporter(host, await enroll(board));
  await enroll(second);
  const event = { type: "board.double_clap", id: sample(1).id, gap_ms: 335, peak: 1700 };
  const source = { kind: "device", computer: board.computer, event: event.type };
  for (const [id, output] of [["same", board], ["different", second], ["none", null]]) {
    const body = agent(id, output ? {
      computer: { kind: "embedded", provider: output.computer }, place: { mode: "runner" },
      tool_settings: { embedded: { permission: "allow" } },
    } : {});
    assert.equal((await owner("POST", "/agents", body)).status, 201);
    await watch(host, { name: "Notification", source, target: { ...target, agent_id: id } });
  }
  assert.equal((await keys(report, event)).length, 3);
  await until(() => hook.got.length === 3, 10000, "three handoffs");
  const sent = Object.fromEntries(hook.got.map(({ sent, headers, body }) => {
    assert.equal(verify(host.secret, headers, body, Date.now()), undefined);
    assert.doesNotMatch(sent.input.content, /cmp-|_output|_activation/);
    assert.ok(sent.input.content.includes(event.id));
    return [sent.agent_id, sent];
  }));
  assert.match(sent.same.input.content, /event id and peak/);
  assert.match(sent.different.input.content, /Do not read.*microphone/);
  assert.match(sent.none.input.content, /no device action/);
  assert.equal((await revoke(second)).status, 204);
  assert.equal((await start(owner, sent.different)).status, 422, "losing the output invalidates its signed handoff");
  assert.equal((await start(owner, sent.none)).status, 202, "the source still authorizes the plain agent");
});

test("a full subscription leaves the crossing retryable without starving later subscriptions", async (t) => {
  const host = await setup(t, { triggerClock: fakeClock(new Date().toISOString()) });
  const report = reporter(host, await host.enroll(sensor));
  assert.equal((await host.owner("POST", "/agents", agent("monitor"))).status, 201);
  await watch(host);
  await watch(host, { ...trigger, name: "Also warm" });
  const { triggers } = host.server.store;
  const [first, second] = await triggers.all();
  const now = Date.now() - 500;
  assert.deepEqual(await keys(report, sample(84, now)), []);
  await fillQueue(triggers, first.id, now);
  const crossing = sample(86, now + 1);
  assert.equal((await report(crossing)).status, 429);
  const [accepted] = await triggers.firings(second.id);
  assert.ok(accepted, "the next subscription received the crossing");
  assert.equal((await report(crossing)).status, 429);
  await triggers.settle(first.id, "waiting-0", { status: "skipped", reason: "Room available" });
  const retry = await keys(report, crossing);
  assert.equal(retry.length, 2);
  assert.ok(retry.includes(accepted.key));
  assert.equal((await triggers.firings(second.id)).length, 1);
});

async function fillQueue(triggers, id, now) {
  const waiting = Array.from({ length: DUE_KEPT }, (_, i) => ({
    key: "waiting-" + i, by: "device", nominalAt: now, status: "due",
  }));
  await triggers.record(id, waiting);
}

test("a clap accepted by another subscription still receives the microphone acknowledgement", async (t) => {
  const host = await setup(t, { triggerClock: fakeClock(new Date().toISOString()) });
  const report = reporter(host, await host.enroll(board));
  assert.equal((await host.owner("POST", "/agents", agent("monitor"))).status, 201);
  const source = { kind: "device", computer: board.computer, event: "board.double_clap" };
  await watch(host, { name: "First", source, target });
  await watch(host, { name: "Second", source, target });
  const { triggers } = host.server.store;
  const [first, second] = await triggers.all();
  await fillQueue(triggers, first.id, Date.now());
  const event = { type: source.event, id: sample(1).id, gap_ms: 300, peak: 2000 };
  const accepted = await keys(report, event);
  assert.equal(accepted.length, 1);
  assert.deepEqual(await keys(report, event), accepted);
  await fillQueue(triggers, second.id, Date.now());
  assert.equal((await report({ ...event, id: sample(2).id })).status, 429);
});
