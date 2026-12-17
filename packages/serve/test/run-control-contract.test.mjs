// Real HTTP and store writes, with no runner racing the command reads.
import assert from "node:assert/strict";
import { request } from "node:http";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { ApiError } from "../dist/errors.js";
import { launchBody } from "../dist/run-launch.js";
import { openStore } from "../dist/store/index.js";
import { clientOwnerSession, serve } from "./support.mjs";

const now = Date.UTC(2026, 6, 1);
const requestId = "run-control";

async function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const server = await serve(t, { runner: false, ...options });
  const { store } = server;
  const auth = options.accounts ? await clientOwnerSession(server) : { authorization: "Bearer " + server.token };
  await store.agents.create({ id: "unit", name: "Unit" }, {
    id: "rev", kind: "agentic", body: { instructions: "Answer." },
  });

  async function seed(id, ended = false) {
    // A launch body as a start writes it: an approval reads the run's egress from it (run-egress.ts).
    await store.runs.create({ id, agentId: "unit", revisionId: "rev" }, { body: launchBody({ input: { message: "Hello" }, title: "t", place: { mode: "runner" } }) });
    if (!ended) return;
    const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0.125 });
    await store.release(claim);
  }

  async function wire(method, path, body) {
    const headers = { "x-request-id": requestId, ...auth };
    if (body) headers["content-type"] = "application/json";
    const res = await new Promise((resolve, reject) => {
      request(server.baseUrl + "/runs/" + path, { method, headers, agent: false }, resolve)
        .on("error", reject).end(body && JSON.stringify(body));
    });
    const bytes = await text(res);
    assert.equal(res.headers["x-request-id"], requestId);
    return { status: res.statusCode, headers: res.rawHeaders, bytes };
  }
  return { store, seed, wire };
}

function empty(reply) {
  assert.equal(reply.status, 204, reply.bytes);
  assert.equal(reply.bytes, "");
  const at = reply.headers.indexOf("cache-control");
  assert.deepEqual(reply.headers.slice(at, at + 4), ["cache-control", "no-store", "x-content-type-options", "nosniff"]);
}

function refused(reply, status, code, message, extra = {}) {
  assert.equal(reply.status, status, reply.bytes);
  assert.equal(reply.bytes, JSON.stringify({ error: { code, message, retryable: false, request_id: requestId, ...extra } }));
}

test("delete and cancel refuse a missing run, and a live run survives DELETE", async (t) => {
  const { seed, store, wire } = await fixture(t);
  refused(await wire("DELETE", "missing"), 404, "not_found", "no run missing");
  refused(await wire("POST", "missing/cancel"), 404, "not_found", "no run missing");
  await seed("live");
  refused(await wire("DELETE", "live"), 409, "run_not_final",
    "The run live has not ended: cancel it first (POST /v2/runs/live/cancel), then send the DELETE again. Nothing was purged.",
    { details: { runs: ["live"] } });
  assert.equal((await store.runs.get("live")).purgedAt, null);
  assert.deepEqual(await store.commands("live", 0), []);
});

test("repeat DELETE answers 204 again, keeps the tombstone and retains the run's spend", async (t) => {
  let db;
  const { seed, store, wire } = await fixture(t, {
    openStore: async (options) => (db = await openStore(options)),
  });
  await seed("done", true);
  const launch = t.mock.method(db.runs, "launch");
  for (let i = 0; i < 2; i++) {
    launch.mock.resetCalls();
    empty(await wire("DELETE", "done"));
    // A retry reads the tombstone directly. Rebuilding the live view would ask for the erased launch.
    if (i === 1) assert.equal(launch.mock.callCount(), 0);
    const row = await store.runs.get("done");
    assert.equal(row.purgedAt, now);
    assert.equal(row.costUsd, 0.125);
    assert.equal((await wire("GET", "done")).status, 410);
  }
});

test("a second DELETE waits in the same agent's turn before forgetting its run", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const next = Promise.withResolvers();
  const trace = [];
  const { seed, wire } = await fixture(t, {
    async agentDeleteAt(step, id) {
      if (step !== "run_forgotten") return;
      trace.push(id);
      if (id === "one") {
        entered.resolve();
        await release.promise;
      } else next.resolve("overtook");
    },
    deleteTurnQueued(agent, waiting) { next.resolve([agent, waiting]); },
  });
  await seed("one", true);
  await seed("two", true);
  const first = wire("DELETE", "one");
  assert.equal(await Promise.race([entered.promise, first]), undefined);
  const second = wire("DELETE", "two");
  const order = await Promise.race([next.promise, second]).finally(release.resolve);
  const replies = await Promise.all([first, second]);
  assert.deepEqual(order, ["unit", 1]);
  assert.deepEqual(trace, ["one", "two"]);
  replies.forEach(empty);
});

test("DELETE waits for purge failure and the next attempt can finish", async (t) => {
  let attempts = 0;
  const { seed, store, wire } = await fixture(t, {
    agentDeleteAt(step) {
      if (step === "run_forgotten" && ++attempts === 1) throw new ApiError("bad_request", "fixture interruption");
    },
  });
  await seed("retry", true);
  refused(await wire("DELETE", "retry"), 400, "bad_request", "fixture interruption");
  assert.equal((await store.runs.get("retry")).purgedAt, null);
  empty(await wire("DELETE", "retry"));
  assert.equal(attempts, 2);
});

test("a cancel answers with the status after its single command, even before pickup", async (t) => {
  const { seed, store, wire } = await fixture(t);
  await seed("active");
  assert.equal(JSON.parse((await wire("GET", "active")).bytes).status, "queued");
  const first = await wire("POST", "active/cancel");
  assert.equal(first.status, 202);
  assert.equal(first.bytes, '{"run_id":"active","cancel_requested":true,"already_terminal":false,"status":"cancelled"}');
  const next = await wire("POST", "active/cancel");
  assert.equal(next.status, 202);
  assert.equal(next.bytes, '{"run_id":"active","cancel_requested":false,"already_terminal":true,"status":"cancelled"}');
  assert.deepEqual(await store.commands("active", 0), [{
    id: 1, runId: "active", kind: "cancel", body: {}, createdAt: now, takenAt: null, refused: null, tries: 0,
  }]);
});

test("a completed run answers cancel without a command", async (t) => {
  const { seed, store, wire } = await fixture(t);
  await seed("ended", true);
  const reply = await wire("POST", "ended/cancel");
  assert.equal(reply.status, 202);
  assert.equal(reply.bytes, '{"run_id":"ended","cancel_requested":false,"already_terminal":true,"status":"completed"}');
  assert.deepEqual(await store.commands("ended", 0), []);
});

test("an approval answers with the same empty 204 and ordered headers as DELETE", async (t) => {
  const { seed, store, wire } = await fixture(t, { accounts: true, openSetup: true });
  await seed("waiting");
  const claim = await store.claim("waiting", "runner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const entry = {
    id: await journal.mintId(), conversationId: 1, kind: "agentrun.ask",
    data: { callId: "call", tool: "example", args: {}, requestedAt: new Date(now).toISOString() },
  };
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    { type: "entry", value: entry },
  ], BACKGROUND_CONTEXT);
  await store.release(claim);
  empty(await wire("POST", "waiting/approvals/call", { decision: "deny" }));
  assert.deepEqual((await store.commands("waiting", 0)).map((row) => row.kind), ["deny"]);
});
