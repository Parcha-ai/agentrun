// A run create's `run_id` (POST /agents/{agent_id}/runs and POST /runs): a host that queues runs reserves the id before
// the launch, and the run is made under it. Absent, the server mints one, as always. Given, it is a lowercase UUIDv7 whose
// time is any time in the past and at most 5 minutes ahead (else 422 input_invalid at `run_id`); an id already taken is
// 409 run_exists, unless the same Idempotency-Key and body ask again (the first create's replay); the same key with
// another run_id is 409 idempotency_mismatch. The run is a queued row like any other, so the runner beside the server
// claims and finishes it, and capabilities say the server takes the field (features.caller_run_id).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { agent, follow, serve } from "./support.mjs";

const { uuidv7 } = await import("../dist/ids.js");

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A UUIDv7 whose time is `ms` from now. */
const idAt = (ms) => uuidv7({ at: Date.now() + ms });

const DEFINITION = { name: "Inline one", description: "Answers questions.", instructions: "Answer.", skills: [], tools: [] };
const inline = (content, extra = {}) => ({ external: { source: "host", kind: "expert", id: "inline-1", version: 1 }, definition: DEFINITION, input: { content }, ...extra });

async function server(t) {
  const s = await serve(t);
  assert.equal((await s.api("POST", "/agents", agent("plain"))).status, 201);
  return s;
}

test("a create without run_id mints a UUIDv7 for the run, as before", { timeout: 60_000 }, async (t) => {
  const { api } = await server(t);
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.match(run.body.run_id, UUIDV7);
});

test("a create with run_id makes the run under that id, and the runner beside the server claims and finishes it", { timeout: 120_000 }, async (t) => {
  const { api } = await server(t);
  const id = uuidv7();
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." }, run_id: id });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal(run.body.run_id, id);
  assert.equal(run.headers.get("location"), `/v2/runs/${id}`);
  const { last } = await follow(api, id, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${id}`)).body));
  assert.equal((await api("GET", `/runs/${id}`)).body.run_id, id);
});

test("an inline run (POST /runs) takes run_id too, and runs under it", { timeout: 120_000 }, async (t) => {
  const { api } = await server(t);
  const id = uuidv7();
  const run = await api("POST", "/runs", inline("Say hello.", { run_id: id }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal(run.body.run_id, id);
  const { last } = await follow(api, id, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  const taken = await api("POST", "/runs", inline("Again.", { run_id: id }));
  assert.deepEqual([taken.status, taken.body.error?.code], [409, "run_exists"], JSON.stringify(taken.body));
});

test("the same Idempotency-Key and run_id replay the first create; the key with another run_id is idempotency_mismatch; the id under another key or none is run_exists", { timeout: 60_000 }, async (t) => {
  const { api } = await server(t);
  const id = uuidv7();
  const body = { input: { content: "Say hello." }, run_id: id };
  const first = await api("POST", "/agents/plain/runs", body, { "idempotency-key": "key-1" });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal(first.body.run_id, id);
  const again = await api("POST", "/agents/plain/runs", body, { "idempotency-key": "key-1" });
  assert.deepEqual([again.status, again.body.run_id, again.headers.get("idempotent-replayed")], [202, id, "true"], JSON.stringify(again.body));
  const other = await api("POST", "/agents/plain/runs", { ...body, run_id: uuidv7() }, { "idempotency-key": "key-1" });
  assert.deepEqual([other.status, other.body.error?.code], [409, "idempotency_mismatch"], JSON.stringify(other.body));
  const anotherKey = await api("POST", "/agents/plain/runs", body, { "idempotency-key": "key-2" });
  assert.deepEqual([anotherKey.status, anotherKey.body.error?.code], [409, "run_exists"], JSON.stringify(anotherKey.body));
  assert.equal(anotherKey.body.error.retryable, false);
  const noKey = await api("POST", "/agents/plain/runs", body);
  assert.deepEqual([noKey.status, noKey.body.error?.code], [409, "run_exists"], JSON.stringify(noKey.body));
  const runs = (await api("GET", "/runs?agent=plain")).body.runs;
  assert.deepEqual(runs.map((run) => run.run_id), [id], "one run, under the id");
});

test("run_id is a lowercase UUIDv7 at most 5 minutes ahead: anything else is 422 input_invalid at run_id, nothing made; any time in the past is taken", { timeout: 60_000 }, async (t) => {
  const { api } = await server(t);
  const v7 = uuidv7();
  const refused = {
    "not a uuid": "not-a-run-id",
    "a number": 42,
    "a UUIDv4": randomUUID(),
    "an uppercase UUIDv7": v7.toUpperCase(),
    "a UUIDv7 with a wrong variant": `${v7.slice(0, 19)}c${v7.slice(20)}`,
    "a UUIDv7 ten minutes ahead": idAt(10 * MINUTE),
    "a UUIDv7 a year ahead": idAt(365 * DAY),
  };
  for (const [what, run_id] of Object.entries(refused)) {
    for (const [path, body] of [["/agents/plain/runs", { input: { content: "Hi." }, run_id }], ["/runs", inline("Hi.", { run_id })]]) {
      const answer = await api("POST", path, body);
      assert.equal(answer.status, 422, `${what} on ${path}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.error.code, "input_invalid");
      assert.deepEqual(answer.body.error.fields.map((f) => f.field), ["run_id"], `${what} on ${path}: ${JSON.stringify(answer.body)}`);
    }
  }
  assert.deepEqual((await api("GET", "/runs")).body.runs, [], "nothing made");
  for (const [what, ms] of [["three days old", -3 * DAY], ["a year old", -365 * DAY], ["four minutes ahead", 4 * MINUTE]]) {
    const id = idAt(ms);
    const taken = await api("POST", "/agents/plain/runs", { input: { content: "Hi." }, run_id: id });
    assert.deepEqual([taken.status, taken.body.run_id], [202, id], `${what}: ${JSON.stringify(taken.body)}`);
  }
});

test("capabilities say the server takes a caller's run_id: features.caller_run_id", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { runner: false });
  const caps = await api("GET", "/capabilities");
  assert.equal(caps.status, 200);
  assert.equal(caps.body.features?.caller_run_id, true, JSON.stringify(caps.body.features));
  assert.equal(caps.body.features?.workspace_disk_learns, false, "this server takes no workspace header, so no start names its workspace's disk");
});
