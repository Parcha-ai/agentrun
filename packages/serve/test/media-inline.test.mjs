import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mock, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { uuidv7 } from "../dist/ids.js";
import { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } from "../dist/runner/script-jail.js";
import { agent, answered, follow, scratch, serve, withEnv } from "./support.mjs";

// fal's OpenAPI is never read here: an operator-priced job's quote before admission finds no default size for an input
// that names none, so the job is held at the operator's price and nothing leaves the test.
mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

const token = randomBytes(24).toString("hex");
const auth = { authorization: "Bearer " + token };
const scoped = (workspace) => ({ ...auth, "agentrun-workspace": workspace });
const key = { "idempotency-key": "render" };
const first = scoped("team:alpha");
const second = scoped("team:beta");
const replay = { ...key, "agentrun-replay-only": "true" };
const path = "/runs/media";
const make = () => ({
  run_id: uuidv7(), input: { content: "Count frames." }, model_key: "example-turn-key", max_cost_usd: 2,
  media_program: { version: 1, language: "javascript", code: "return { frames: 24 * 3 }" },
});
const options = { apiOnly: true, tokens: [{ id: "backend", token }] };

test("only a server token acting in a workspace may launch a media run", async (t) => {
  const { api } = await serve(t, { ...options, runner: false });
  const body = make();
  await answered(api("POST", path, body, { ...auth, ...key }), 403);
  await answered(api("POST", path, body, { ...key, authorization: "Bearer invalid" }), 401);
  for (const extra of [{ definition: {} }, { external: {} }, { tools: [] }, { agentless: true }, { hold: true }, { keys: [] }, { agent_id: "demo" }]) {
    await answered(api("POST", path, { ...body, ...extra }, { ...first, ...key }), 422);
  }
  for (const name of Object.keys(body)) {
    await answered(api("POST", path, { ...body, [name]: undefined }, { ...first, ...key }), 422);
  }
  await answered(api("POST", path, body, first), 400);
  await answered(api("POST", "/runs", {
    ...body,
    external: { source: "media", kind: "program", id: "reserved", version: 1 },
    definition: { name: "Other", instructions: "Answer.", tools: ["fal"] },
  }, { ...auth, ...key }), 403);
  await answered(api("POST", path, {}, { ...first, ...replay }), 404);
  assert.deepEqual((await answered(api("GET", "/agents", undefined, first), 200)).body.agents, []);
});

async function ready(t, withModel = true, prices = { "demo/edit": 0.125 }) {
  const launcher = join(await scratch(t), "launch");
  await writeFile(launcher, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
  withEnv(t, {
    AGENT_MODEL_BASE_URL: "http://127.0.0.1:9",
    ...(withModel ? { AGENT_MODEL: "demo", AGENT_MODEL_PRICE: "1,2,1" } : {}),
    AGENT_FAL_PRICES: JSON.stringify(prices),
    [SCRIPT_JAIL_PATH_ENV]: process.env[SCRIPT_JAIL_PATH_ENV] || launcher, [SCRIPT_JAIL_ENV]: "required",
  }, ["AGENT_MODEL", "AGENT_MODEL_PRICE"]);
  t.after(() => keepWarmChild(false));
  const { api, store } = await serve(t, { ...options, faux: undefined });
  const inFirst = (method, path, body, headers) => api(method, path, body, { ...first, ...headers });
  const deadline = Date.now() + 30_000;
  while (!(await answered(inFirst("GET", "/capabilities"), 200)).body.features.media_program) {
    assert.ok(Date.now() < deadline, "the runner reports a ready script host");
    await wait(100);
  }
  assert.equal((await inFirst("GET", "/capabilities")).body.features.inline_media_program, true);
  return { api, store, inFirst };
}

test("a server media program can complete without a configured text model", async (t) => {
  const { inFirst } = await ready(t, false);
  const body = make();
  await answered(inFirst("POST", path, body, key), 202);
  await follow(inFirst, body.run_id, ["completed", "failed"]);
  const result = await answered(inFirst("GET", "/runs/" + body.run_id), 200);
  assert.equal(result.body.status, "completed", JSON.stringify(result.body.error));
  assert.deepEqual(result.body.result.output, { frames: 72 });
});

test("a media run has the caller's workspace and cap, replays by key, and leaves no workspace agent", async (t) => {
  const { api, store, inFirst } = await ready(t);
  const body = make();
  const [started, concurrent] = await Promise.all([
    answered(inFirst("POST", path, body, key), 202),
    answered(inFirst("POST", path, { ...make(), input: {} }, { "idempotency-key": "second" }), 202),
  ]);
  assert.equal(started.headers.get("agentrun-workspace"), "team:alpha");
  assert.equal(concurrent.body.agent_id, started.body.agent_id);
  assert.notEqual(concurrent.body.run_id, started.body.run_id);
  assert.equal(started.body.run_id, body.run_id);
  assert.equal(started.body.cost.cap_usd, 2);
  const launch = (await store.runs.launch(body.run_id)).body;
  assert.deepEqual(launch.media_program, body.media_program);
  assert.equal(launch.hold, undefined);
  await answered(api("GET", "/runs/" + body.run_id, undefined, second), 404);
  await answered(api("POST", path, {}, { ...second, ...replay }), 404);
  const again = await answered(inFirst("POST", path, {}, replay), 202);
  assert.equal(again.body.run_id, body.run_id);
  assert.equal(again.headers.get("agentrun-workspace"), "team:alpha");
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  assert.equal((await answered(inFirst("POST", path, body, key), 202)).body.run_id, body.run_id);
  await answered(inFirst("POST", path, make(), key), 409);
  const other = await answered(api("POST", path, { ...make(), input: { format: "png" }, labels: { job: "demo" } }, { ...second, ...key }), 202);
  assert.notEqual(other.body.agent_id, started.body.agent_id);
  assert.deepEqual((await store.runs.launch(other.body.run_id)).body.input, { format: "png" });
  await answered(inFirst("GET", "/agents/" + started.body.agent_id), 404);
  assert.deepEqual((await inFirst("GET", "/agents")).body.agents, []);
  await follow(inFirst, body.run_id, ["completed", "failed"]);
  const result = await answered(inFirst("GET", "/runs/" + body.run_id), 200);
  assert.equal(result.body.status, "completed", JSON.stringify(result.body.error));
  assert.deepEqual(result.body.result.output, { frames: 72 });
  assert.equal(result.body.cost.usd, 0);
});

test("one paid call has the same cap, gateway usage and refusal on a saved agent and a server media start", (t) => paidRun(t, true));
test("the gateway still meters a server media program without a text model", (t) => paidRun(t, false));

async function paidRun(t, withModel) {
  const { inFirst } = await ready(t, withModel);
  if (withModel) await answered(inFirst("POST", "/agents", agent("frames", { tools: ["fal"] })), 201);
  const steps = [];
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit" }] });
    if (pathname === "/fal-submit/demo/edit") {
      steps.push(searchParams.get("media_step"));
      return Response.json({ request_id: "request-" + steps.length }, { headers: { "x-litellm-response-cost": "0.10" } });
    }
    if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
    if (pathname === "/fal-requests/demo/edit/requests/request-" + steps.length) return Response.json({ text: "done" });
    return new Response(null, { status: 404 });
  });

  async function run(route, max) {
    const request = make();
    request.media_program.code = 'return (await media.run({model:"demo/edit",input:{prompt:"first"}})).data.text';
    request.max_cost_usd = max;
    const headers = { "idempotency-key": request.run_id };
    const start = await answered(inFirst("POST", route, request, headers), 202);
    const id = start.body.run_id;
    // A retry can carry a fresh turn key. It still answers the original run and submits no second job.
    const retry = await answered(inFirst("POST", route, { ...request, model_key: "replacement-turn-key" }, headers), 202);
    assert.equal(retry.headers.get("idempotent-replayed"), "true");
    assert.equal(retry.body.run_id, id);
    await follow(inFirst, id, ["completed", "failed"]);
    const { body: result } = await answered(inFirst("GET", "/runs/" + id), 200);
    assert.equal(result.cost.cap_usd, max);
    const { body: usage } = await answered(inFirst("GET", "/runs/" + id + "/usage"), 200);
    const lines = usage.lines.filter((line) => line.meter === "tools");
    assert.equal((await answered(inFirst("POST", route, {}, { ...headers, "agentrun-replay-only": "true" }), 202)).body.run_id, id);
    return { status: result.status, usd: result.cost.usd, code: result.error?.code, lines: lines.map((line) =>
      [line.charged_by, line.quantity, line.usd, line.on_model_key]) };
  }
  const routes = withModel ? [path, "/agents/frames/runs"] : [path];
  for (const route of routes) {
    assert.deepEqual(await run(route, 1), { status: "completed", usd: 0.1, code: undefined, lines: [["fal", 1, 0.1, true]] });
    assert.deepEqual(await run(route, 0.05), { status: "failed", usd: 0, code: "media_failed", lines: [] });
  }
  assert.equal(steps.length, routes.length);
  assert.equal(new Set(steps).size, routes.length);
}

test("the host can scope two media runs independently of their shared definition", async (t) => {
  withEnv(t, { AGENTRUN_TOOL_ADMISSION_V1: "1" });
  const { inFirst, store } = await ready(t);
  const scope = { source: "example", kind: "session", id: "media-one", version: "1" };
  const one = { ...make(), host_scope: scope };
  const two = { ...make(), host_scope: { ...scope, id: "media-two" } };
  await answered(inFirst("POST", path, one, { ...key, "agentrun-caller": "reader" }), 403);
  const rewritten = { ...one, host_scope: { ...scope, id: one.model_key } };
  const refused = await answered(inFirst("POST", path, rewritten, { "idempotency-key": "rewritten" }), 422);
  assert.ok(refused.body.error.fields.some(({ field }) => field === "host_scope"));
  const firstRun = await answered(inFirst("POST", path, one, key), 202);
  const secondRun = await answered(inFirst("POST", path, two, { "idempotency-key": "second" }), 202);
  assert.equal(firstRun.body.agent_id, secondRun.body.agent_id);
  for (const body of [one, two]) {
    assert.deepEqual((await store.runs.launch(body.run_id)).body.host_scope, body.host_scope);
  }
  await answered(inFirst("POST", path, { ...one, host_scope: two.host_scope }, key), 409);
  assert.equal((await answered(inFirst("POST", path, {}, replay), 202)).body.run_id, one.run_id);
});

// A media program's fal job on the model gateway whose submit answer was lost (its charge unknown): with the server's
// switch on (AGENTRUN_FAL_GATEWAY_METERED_CLOSE) its close marks it and reads it at $0 to the run's tool debit, the
// gateway billing the run's key; off (the default), the run's cost stays unknown, as before.
for (const on of [true, false]) test(`a media run's lost fal job on the model gateway: ${on ? "the switch on, its close reads it at $0, its line says it is the key's" : "the switch off, its cost stays unknown"}`, async (t) => {
  withEnv(t, on ? { AGENTRUN_FAL_GATEWAY_METERED_CLOSE: "on" } : {}, on ? [] : ["AGENTRUN_FAL_GATEWAY_METERED_CLOSE"]);
  const { inFirst } = await ready(t, false);
  let posts = 0;
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    const { pathname } = new URL(url);
    if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit" }] });
    if (pathname === "/fal-submit/demo/edit") return (posts += 1, new Response("upstream unavailable", { status: 503 }));
    return new Response(null, { status: 404 });
  });
  const request = make();
  request.media_program.code = 'return (await media.run({model:"demo/edit",input:{prompt:"first"}})).data.text';
  const id = (await answered(inFirst("POST", path, request, { "idempotency-key": request.run_id }), 202)).body.run_id;
  await follow(inFirst, id, ["completed", "failed"]);
  const { body: result } = await answered(inFirst("GET", "/runs/" + id), 200);
  const { body: usage } = await answered(inFirst("GET", "/runs/" + id + "/usage"), 200);
  const lines = usage.lines.filter((line) => line.meter === "tools");
  assert.equal(posts, 1, "sent once");
  assert.equal(lines.length, 1, JSON.stringify(usage.lines));
  assert.equal(lines[0].on_model_key, true);
  if (on) {
    assert.equal(result.cost.usd, 0, JSON.stringify(result.cost));
    assert.deepEqual([lines[0].usd, lines[0].key_metered_unknown_calls], [0, 1]);
  } else {
    assert.equal(result.cost.usd, null, JSON.stringify(result.cost));
    assert.deepEqual([lines[0].usd, lines[0].key_metered_unknown_calls], [null, undefined]);
  }
});

// A media run of two durable steps on the model gateway, neither priced by the operator: the first's result states its
// cost ($0.42, booked once), the second's states none, and its first status reads find it still in progress, so the run
// parks with it. Live and parked, with the switch off or on, the evidence-free job is unknown at its hold: the run's
// cost and its line say no figure. Collected, it stays unknown at the close with the switch off; with it on, the final
// close reads it at $0 to the run's debit, marked on its line beside the known $0.42. Either way its provider cost was
// never measured: its line is unknown or marked, the two shapes a host's usage cut reads as no provider measurement and
// an incomplete cut, mixed line included (fal-key-metered-close.test.mjs, host coverage).
for (const on of [false, true]) test(`a media run's durable evidence-free fal job beside a stated one, the switch ${on ? "on" : "off"}: unknown live and parked, ${on ? "marked $0 only at its final close" : "unknown at its close"}; provider coverage incomplete`, async (t) => {
  withEnv(t, on ? { AGENTRUN_FAL_GATEWAY_METERED_CLOSE: "on" } : {}, on ? [] : ["AGENTRUN_FAL_GATEWAY_METERED_CLOSE"]);
  const { inFirst } = await ready(t, false, {});
  let posts = 0;
  let released = false;
  let polled = 0;
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    const { pathname } = new URL(url);
    if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit" }, { id: "demo/stated" }] });
    if (pathname === "/fal-pricing") return Response.json({ prices: [], has_more: false });
    if (pathname === "/fal-submit/demo/stated") return (posts += 1, Response.json({ request_id: "request-s" }));
    if (pathname === "/fal-submit/demo/edit") return (posts += 1, Response.json({ request_id: "request-e" }));
    if (pathname === "/fal-requests/demo/stated/requests/request-s/status") return Response.json({ status: "COMPLETED" });
    if (pathname === "/fal-requests/demo/stated/requests/request-s") return Response.json({ text: "first", usage: { cost: 0.42 } });
    if (pathname === "/fal-requests/demo/edit/requests/request-e/status") return (polled += 1, Response.json({ status: released ? "COMPLETED" : "IN_PROGRESS" }));
    if (pathname === "/fal-requests/demo/edit/requests/request-e") return released ? Response.json({ text: "done" }) : new Response(null, { status: 202 });
    return new Response(null, { status: 404 });
  });
  const request = make();
  request.media_program.code = 'await media.run({model:"demo/stated",input:{prompt:"first"}}); return (await media.run({model:"demo/edit",input:{prompt:"second"}})).data.text';
  const id = (await answered(inFirst("POST", path, request, { "idempotency-key": request.run_id }), 202)).body.run_id;
  const deadline = Date.now() + 30_000;
  while (polled === 0) {
    assert.ok(Date.now() < deadline, "the evidence-free job is submitted and read in progress");
    await wait(50);
  }
  const live = (await answered(inFirst("GET", "/runs/" + id), 200)).body;
  assert.notEqual(live.status, "completed");
  assert.equal(live.cost?.usd ?? null, null, "live or parked: unknown, " + JSON.stringify(live.cost));
  released = true;
  await follow(inFirst, id, ["completed", "failed"]);
  const { body: result } = await answered(inFirst("GET", "/runs/" + id), 200);
  const { body: usage } = await answered(inFirst("GET", "/runs/" + id + "/usage"), 200);
  const lines = usage.lines.filter((line) => line.meter === "tools");
  assert.equal(posts, 2, "each job sent once");
  assert.equal(result.status, "completed", JSON.stringify(result.error));
  assert.equal(lines.length, 1, JSON.stringify(usage.lines));
  if (on) {
    assert.ok(Math.abs(result.cost.usd - 0.42) < 1e-9, JSON.stringify(result.cost));
    assert.ok(Math.abs(lines[0].usd - 0.42) < 1e-9, JSON.stringify(lines[0]));
    assert.equal(lines[0].key_metered_unknown_calls, 1);
  } else {
    assert.equal(result.cost.usd, null, JSON.stringify(result.cost));
    assert.equal(lines[0].usd, null, JSON.stringify(lines[0]));
    assert.equal(lines[0].key_metered_unknown_calls, undefined);
  }
});

// An unpriced media job on the model gateway (no operator price), collected with a result that states no price evidence:
// an empty result is no proof the provider charged nothing (the gateway bills the run's key for it), so with the
// server's switch off the job and the run's cost stay unknown at its hold, and only the switch's key-metered close reads
// it at $0 to the run's debit, marked on its line (key_metered_unknown_calls), so its provider cost stays unmeasured.
// Its submit's answer lost instead: the same, unknown with the switch off and marked $0 with it on.
for (const [what, lost, on, usd] of [
  ["collected with no price evidence, the switch off: unknown at its hold, never $0", false, false, null],
  ["collected with no price evidence, the switch on: the close reads it at $0, marked", false, true, 0],
  ["its submit's answer lost, the switch off: unmarked, the run's cost unknown", true, false, null],
  ["its submit's answer lost, the switch on: the close reads it at $0", true, true, 0],
]) test(`a media run's unpriced fal job on the model gateway, ${what}`, async (t) => {
  withEnv(t, on ? { AGENTRUN_FAL_GATEWAY_METERED_CLOSE: "on" } : {}, on ? [] : ["AGENTRUN_FAL_GATEWAY_METERED_CLOSE"]);
  const { inFirst } = await ready(t, false, {});
  let posts = 0;
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    const { pathname } = new URL(url);
    if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit" }] });
    if (pathname === "/fal-pricing") return Response.json({ prices: [], has_more: false });
    if (pathname === "/fal-submit/demo/edit") return (posts += 1, lost ? new Response("upstream unavailable", { status: 503 }) : Response.json({ request_id: "request-1" }));
    if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
    if (pathname === "/fal-requests/demo/edit/requests/request-1") return Response.json({ text: "done" });
    return new Response(null, { status: 404 });
  });
  const request = make();
  request.media_program.code = 'return (await media.run({model:"demo/edit",input:{prompt:"first"}})).data.text';
  const id = (await answered(inFirst("POST", path, request, { "idempotency-key": request.run_id }), 202)).body.run_id;
  await follow(inFirst, id, ["completed", "failed"]);
  const { body: result } = await answered(inFirst("GET", "/runs/" + id), 200);
  const { body: usage } = await answered(inFirst("GET", "/runs/" + id + "/usage"), 200);
  const lines = usage.lines.filter((line) => line.meter === "tools");
  assert.equal(posts, 1, "sent once");
  assert.equal(result.status, lost ? "failed" : "completed", JSON.stringify(result.error));
  assert.equal(result.cost.usd, usd, JSON.stringify(result.cost));
  assert.equal(lines.length, 1, JSON.stringify(usage.lines));
  assert.equal(lines[0].usd, usd);
  assert.equal(lines[0].key_metered_unknown_calls, on ? 1 : undefined);
});
