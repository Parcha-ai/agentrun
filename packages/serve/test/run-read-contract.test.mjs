// Fixed dates, run ids, journal entries and Host. No runner is consuming the fixtures.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { format } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { ApiError } from "../dist/errors.js";
import { KeptAnswers } from "../dist/kept-answers.js";
import { ROLLOUT } from "../dist/runner/pane-rollout.js";
import { scrub } from "../dist/secret-cut.js";
import { call, serve, serverLog, withEnv } from "./support.mjs";

const start = Date.UTC(2026, 6, 1);
const held = "violet-harbor-meadow-copper-pebble";
const model = "claude-sonnet-5-5";
const failure = (code, message) =>
  JSON.stringify({ error: { code, message, retryable: false, request_id: "reads" } });

async function fixture(t, { scoped = false, ...options } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: start + 10_000 });
  withEnv(t, { RUN_READ_FIXTURE_API_KEY: held });
  const token = randomBytes(24).toString("hex");
  const lines = [];
  const log = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (error) => lines.push(error.message);
  process.on("warning", warning);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  function clean(value) {
    const text = JSON.stringify(value);
    assert.ok(!text.includes(held) && !text.includes(token), "fixture value outside the run");
  }
  t.after(() => {
    process.off("warning", warning);
    clean([log.text(), lines, errors.mock.calls.map((c) => c.this.message)]);
  });
  const server = await serve(t, {
    runner: false, log: (line) => lines.push(line), tokens: [{ id: "reader", token }],
    ...(scoped ? { apiOnly: true, workspaceTokens: ["reader"] } : {}),
    ...options,
  });
  const { store } = server;
  async function get(path, status = 200, workspace) {
    const reply = await call(server.port, {
      path: "/v2" + path,
      headers: {
        host: "127.0.0.1:7340", "x-request-id": "reads", authorization: "Bearer " + token,
        ...(workspace ? { "agentrun-workspace": workspace } : {}),
      },
    });
    clean([reply.headers, reply.text]);
    assert.equal(reply.status, status, path + " " + reply.text.slice(0, 200));
    assert.equal(reply.headers["x-request-id"], "reads");
    assert.equal(reply.headers["cache-control"], "no-store");
    if (status !== 500) {
      assert.equal(reply.headers["x-content-type-options"], "nosniff");
      assert.equal(reply.headers["content-type"], "application/json");
      assert.equal(reply.text, JSON.stringify(reply.json));
    }
    return reply;
  }
  async function seed(id, { workspace, pane = false, offset = 0, withheld = false, imported } = {}) {
    const agentId = "agent-" + id;
    const revisionId = "revision-" + id;
    await store.agents.create({ id: agentId, name: "Café " + id, workspace }, {
      id: revisionId, kind: "agentic", body: { instructions: "Answer." },
    });
    const row = { id, agentId, revisionId, startedAt: start + offset };
    const body = { input: { message: "Hi." }, title: "Café", place: { mode: "runner" }, ...(pane ? { pane: "codex" } : {}) };
    if (withheld) body.plane = { browser: "browserbase" };
    const launch = { body };
    if (imported) return store.importRun({ ...row, importedFrom: { source: "pi", session: id }, launch, transcript: [] });
    await store.runs.create({ ...row, workspace, pane }, launch);
  }
  return { store, server, get, seed, lines };
}

async function append(store, id, entries, costUsd, withheld) {
  const claim = await store.claim(id, "local", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: 1 } }];
  for (const entry of entries) {
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, ...entry } });
  }
  if (costUsd !== undefined) {
    // The usage read takes its amounts from the harness session, independently of the trace.
    const conversationId = await journal.mintId();
    const entry = async (conversationId, kind, data) =>
      ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
    writes.push({ type: "conversation", value: { id: conversationId } });
    writes.push(await entry(1, "agentrun.session.key", { key: "harness", conversation: conversationId }));
    writes.push(await entry(conversationId, "runner.request", { turn: 1, model }));
    if (costUsd !== null) writes.push(await entry(conversationId, "runner.turn", {
      turn: 1, usd: costUsd, bookedUsd: costUsd, tableUsd: costUsd, rule: "answered", usage: { input: 20, output: 4 },
    }));
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  if (withheld) await store.runs.update(claim, { signInHanded: ["a".repeat(64)] });
  if (costUsd === undefined) return store.release(claim);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Café.", costUsd, endedAt: start + 2000 });
}

function end(store, id, usd = 0.012345, withheld = false) {
  const usage = { input: 20, output: 4, cacheRead: 2, cacheWrite: 0, cost: { total: usd } };
  return append(store, id, [
    { kind: "pi.user", model: [{ role: "user", content: "Read.", timestamp: start }] },
    { kind: "pi.assistant", model: [{
      role: "assistant", model, provider: "agentrun-session", stopReason: "toolUse", timestamp: start + 200, durationMs: 100,
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "notes" } }], usage,
    }] },
    { kind: "pi.tool-result", model: [{
      role: "toolResult", toolCallId: "c1", toolName: "read", timestamp: start + 500, durationMs: 170,
      content: [{ type: "text", text: "Read " + held }],
    }] },
    { kind: "agentrun.tool_cost", data: { tool: "read", charged_by: "parallel", call: "c1", usd: 0.001 } },
    { kind: "pi.assistant", model: [{
      role: "assistant", model, provider: "agentrun-session", stopReason: "stop", timestamp: start + 900,
      content: [{ type: "text", text: "Café." }], usage: { ...usage, cost: { total: 0 } },
    }] },
  ], usd, withheld);
}

// Observe only requests that actually build an answer. Counting the source read distinguishes
// a build over the recorded store from one that only happens to produce the same bytes.
function observe(t) {
  const builds = [];
  const read = KeptAnswers.prototype.read;
  t.mock.method(KeptAnswers.prototype, "read", function (id, key, build) {
    return read.call(this, id, key, async (from) => {
      let recorded = false;
      const answer = await build({ ...from, get store() { recorded = true; return from.store; } });
      builds.push({ id, key, recorded, final: answer.final });
      return answer;
    });
  });
  return builds;
}

test("usage reads the recorded store only on a miss and bypasses it for a live run", async (t) => {
  const { get, seed, store, server } = await fixture(t);
  const builds = observe(t);
  await seed("one");
  const live = await get("/runs/one/usage");
  assert.equal(live.json.reason, "running");
  assert.equal(live.json.total, null);
  assert.deepEqual(builds, []);
  await end(store, "one");
  const first = await get("/runs/one/usage");
  assert.equal(first.json.total.usd, 0.012345);
  assert.equal((await get("/runs/one/usage")).text, first.text);
  assert.deepEqual(builds, [{ id: "one", key: "usage", recorded: true, final: true }]);
  assert.equal((await server.api("DELETE", "/runs/one")).status, 204);
  const gone = await get("/runs/one/usage");
  assert.deepEqual(gone.json, { ...first.json, purged: true, purged_at: new Date(Date.now()).toISOString() });
  assert.equal(builds.length, 1);
  assert.equal((await get("/runs/one/trace", 410)).json.error.code, "purged");
});

test("usage never keeps an open computer interval", async (t) => {
  const { get, seed, store } = await fixture(t);
  const builds = observe(t);
  await seed("open");
  await end(store, "open");
  await store.computerIntervals.opened({
    runId: "open", provider: "e2b", providerId: "device", kind: "sandbox", startedAt: start,
    gpuType: null, gpuCount: null, cpus: 2, memoryMb: 512, diskGb: null,
  });
  const first = await get("/runs/open/usage");
  assert.equal(first.json.computer_intervals[0].ended_at, null);
  t.mock.timers.tick(2000);
  const second = await get("/runs/open/usage");
  assert.notEqual(second.text, first.text);
  assert.deepEqual(builds.map((b) => b.final), [false, false]);
});

test("usage keeps zero, unknown and not booked distinct", async (t) => {
  const { get, seed, store } = await fixture(t);
  await seed("zero");
  await end(store, "zero", 0);
  assert.equal((await get("/runs/zero/usage")).json.total.usd, 0);
  await seed("unknown");
  await append(store, "unknown", [{ kind: "pi.user", model: [{ role: "user", content: "Hi", timestamp: start }] }], null);
  assert.equal((await get("/runs/unknown/usage")).json.total?.usd, null);
  await seed("imported", { imported: true });
  const unbooked = await get("/runs/imported/usage");
  assert.equal(unbooked.json.reason, "not_booked");
  assert.equal(unbooked.json.total, null);
});

test("export looks up the run before parsing restore and passes API errors through", async (t) => {
  const { get, seed } = await fixture(t);
  const missing = await get("/runs/missing/export?restore=bad", 404);
  assert.equal(missing.text, failure("not_found", "no run missing"));
  await seed("live");
  const invalid = await get("/runs/live/export?restore=bad", 400);
  assert.equal(invalid.text, failure("bad_request", "restore takes cut ids (c_ and 16 hex digits), comma-separated, as the bundle's cuts name them"));
  const live = await get("/runs/live/export", 409);
  assert.equal(live.text, failure("run_not_final", "The run live has not ended: a run exports once it has."));
});

test("export keeps UTF-8 bytes, the budget refusal and an empty failure response", async (t) => {
  let mode = "ok";
  const { get, seed, store, lines } = await fixture(t, {
    shareScrub: async (text, opts) => mode === "ok" ? scrub(text, opts) : { ok: false, counts: {}, overBudget: mode === "budget" },
  });
  await seed("bundle");
  await end(store, "bundle");
  const first = await get("/runs/bundle/export");
  assert.equal(first.json.format, "agentrun.share/1");
  assert.equal(first.json.agent.name, "Café bundle");
  assert.ok(Buffer.byteLength(first.text) > first.text.length);
  assert.equal(Number(first.headers["content-length"]), Buffer.byteLength(first.text));
  assert.equal((await get("/runs/bundle/export")).text, first.text);
  mode = "budget";
  assert.equal((await get("/runs/bundle/export", 413)).json.error.code, "export_too_large");
  mode = "failed";
  const empty = await get("/runs/bundle/export", 500);
  assert.equal(empty.text, "");
  assert.equal(empty.headers["content-length"], "0");
  assert.equal(lines.filter((line) => line.includes("export_failed")).length, 1);
});

test("unreadable launch data withholds usage, trace and export", async (t) => {
  const { get, seed, store } = await fixture(t);
  await seed("hidden", { withheld: true });
  await end(store, "hidden", 0, true);
  for (const path of ["usage", "trace", "export"]) {
    const reply = await get("/runs/hidden/" + path, 403);
    assert.equal(reply.json.error.code, "forbidden");
  }
});

test("rollout listing reads the workspace on each request", async (t) => {
  const { get, seed } = await fixture(t, { scoped: true });
  const one = "org:one", two = "org:two";
  await seed("old", { workspace: one, pane: true });
  await seed("recent", { workspace: one, pane: true, offset: 200 });
  await seed("other", { workspace: two, pane: true, offset: 300 });
  const first = await get("/rollouts?limit=1", 200, one);
  assert.deepEqual(first.json.runs.map((r) => r.run_id), ["recent"]);
  assert.equal(first.json.has_more, true);
  const next = await get("/rollouts?after=" + first.json.cursor, 200, one);
  assert.deepEqual(next.json.runs.map((r) => r.run_id), ["old"]);
  assert.equal(next.json.has_more, false);
  const other = await get("/rollouts?since=" + new Date(start).toISOString(), 200, two);
  assert.deepEqual(other.json.runs.map((r) => r.run_id), ["other"]);
  await get("/runs/other/rollouts", 404, one);
  assert.equal((await get("/rollouts?after=bad", 422, two)).json.error.fields[0].field, "after");
});

test("run rollout cursor skips delivered pieces and cuts a value split across pieces", async (t) => {
  const { get, seed, store } = await fixture(t);
  await seed("plain");
  await get("/runs/plain/rollouts", 404);
  await seed("pane", { pane: true });
  const path = "/runs/pane/rollouts";
  assert.deepEqual((await get(path)).json.rollouts, []);
  const split = 15;
  const texts = ["one\n", "head " + held.slice(0, split), held.slice(split) + " tail\n"];
  await append(store, "pane", texts.map((text) => ({ kind: ROLLOUT, data: { path: "a.jsonl", text } })));
  const first = await get(path + "?limit=1");
  assert.equal(first.json.has_more, true);
  assert.deepEqual(first.json.rollouts.map((piece) => piece.text), ["one\n"]);
  const next = await get(path + "?after=" + first.json.cursor);
  assert.deepEqual(next.json.rollouts.map((piece) => piece.text), ["head [redacted]", "[redacted] tail\n"]);
  const empty = await get(path + "?after=" + next.json.cursor);
  assert.deepEqual(empty.json.rollouts, []);
  assert.equal(empty.json.cursor, next.json.cursor);
  assert.equal((await get(path + "?after=no", 422)).json.error.fields[0].field, "after");
});

test("trace returns the model and tool spans in order with the run's cut", async (t) => {
  const { get, seed, store } = await fixture(t);
  await seed("spans");
  await end(store, "spans");
  const trace = await get("/runs/spans/trace");
  assert.deepEqual(Object.keys(trace.json), ["run_id", "model_requests", "spans", "dropped"]);
  assert.equal(trace.json.run_id, "spans");
  assert.equal(trace.json.model_requests, "priced");
  const [first, tool, last] = trace.json.spans;
  assert.deepEqual([first.usd, tool.usd, last.usd], [0.012345, 0.001, 0]);
  assert.deepEqual(first.tokens, { input: 20, cache_read: 2, cache_write: 0, output: 4 });
  assert.equal(tool.tokens, null);
  assert.equal(tool.parent_id, first.id);
  assert.equal(tool.result_preview, "Read [redacted]");
  assert.equal((await get("/runs/spans/trace")).text, trace.text);
});
