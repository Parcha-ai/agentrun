// The server writes commands without a runner consuming them. Fixed ids, dates and
// Host make both the full HTTP replies and the complete command rows comparable.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { answerFlow, serve } from "./support.mjs";

const now = Date.UTC(2026, 6, 1);
const host = "127.0.0.1:7340";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function seed(store, id, workflow = false) {
  const agentId = "agent-" + id;
  const revisionId = "rev-" + id;
  const kind = workflow ? "workflow" : "agentic";
  const body = workflow ? { workflow: answerFlow() } : { instructions: "Answer." };
  await store.agents.create({ id: agentId, name: agentId }, { id: revisionId, kind, body });
  await store.runs.create(
    { id, agentId, revisionId },
    { body: { input: workflow ? { question: "Six times seven?" } : { message: "Answer." } } },
  );
}

async function finish(store, id) {
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0 });
  await store.release(claim);
}

async function wire(server, method, path, status, { key, replayed = false } = {}) {
  const headers = { host, "x-request-id": "commands-1", authorization: "Bearer " + server.token };
  if (key) headers["idempotency-key"] = key;
  const res = await new Promise((resolve, reject) => {
    request(server.baseUrl + path, { method, headers, agent: false }, resolve).on("error", reject).end();
  });
  const bytes = await buffer(res);
  assert.equal(res.statusCode, status, path + ": " + bytes.toString());
  assert.equal(res.headers["content-type"], "application/json");
  assert.equal(res.headers["x-request-id"], "commands-1");
  assert.equal(res.headers["idempotent-replayed"], replayed ? "true" : undefined, path);
  return bytes;
}

const post = (server, path, status, options) => wire(server, "POST", "/runs/" + path, status, options);

async function answer(server, path, status, body, options) {
  const bytes = await post(server, path, status, options);
  assert.equal(bytes.toString(), JSON.stringify(body), path);
}

function row(id, runId, kind, body = {}) {
  return { id, runId, kind, body, createdAt: now, takenAt: null, refused: null, tries: 0 };
}

const missing = { error: { code: "not_found", message: "no run missing", retryable: false, request_id: "commands-1" } };

test("stop writes one command per request on a queued run and none after its end", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const server = await serve(t, { runner: false });
  await seed(server.store, "plain");
  await seed(server.store, "saved");
  await finish(server.store, "saved");

  const stopped = { run_id: "plain", stopped: true, status: "queued", state: "working" };
  await answer(server, "plain/stop", 200, stopped);
  assert.deepEqual(await server.store.commands("plain", 0), [row(1, "plain", "stop")]);
  await answer(server, "plain/stop", 200, stopped);
  assert.deepEqual(await server.store.commands("plain", 0), [row(1, "plain", "stop"), row(2, "plain", "stop")]);

  await answer(server, "saved/stop", 200, { run_id: "saved", stopped: false, status: "completed", state: "idle" });
  assert.deepEqual(await server.store.commands("saved", 0), []);
  await answer(server, "missing/stop", 404, missing);
});

const paused = { run_id: "flow", paused: true, status: "queued" };
const resumed = { run_id: "flow", paused: false, status: "queued" };

// The path is part of the slot. The two requests below use the very same key.
const pause = row(1, "flow", "pause", { key: "idk_dfe9a8cee5390ba888763d86533601cc" });
const resume = row(2, "flow", "resume", { key: "idk_e0dd25489dce4a328cf78a62e361e1d9" });

test("pause and resume keep distinct answers under the same key, including after restart", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const first = await serve(t, { runner: false });
  await seed(first.store, "flow", true);
  await answer(first, "flow/pause", 200, paused, { key: "same" });
  await answer(first, "flow/resume", 200, resumed, { key: "same" });
  await answer(first, "flow/pause", 200, paused, { key: "same", replayed: true });
  assert.deepEqual(await first.store.commands("flow", 0), [pause, resume]);
  await first.stop();

  const next = await serve(t, { runner: false, data: first.data });
  await answer(next, "flow/resume", 200, resumed, { key: "same", replayed: true });
  await answer(next, "flow/pause", 200, paused, { key: "same", replayed: true });
  assert.deepEqual(await next.store.commands("flow", 0), [pause, resume]);

  // Without a key every request writes, even two consecutive resumes.
  await answer(next, "flow/resume", 200, resumed);
  await answer(next, "flow/resume", 200, resumed);
  assert.deepEqual(await next.store.commands("flow", 0), [
    pause, resume, row(3, "flow", "resume"), row(4, "flow", "resume"),
  ]);
});

test("both commands survive losing the answer before it is kept, without undoing a later command", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const paths = [];
  const first = await serve(t, {
    runner: false,
    beforeKeep: async (path) => {
      paths.push(path);
      throw new Error("lost answer");
    },
  });
  await seed(first.store, "flow", true);
  const lost = { error: { code: "internal", message: "lost answer", retryable: true, request_id: "commands-1" } };
  await answer(first, "flow/pause", 500, lost, { key: "same" });
  await answer(first, "flow/resume", 500, lost, { key: "same" });
  assert.deepEqual(paths, ["/runs/flow/pause", "/runs/flow/resume"]);
  assert.deepEqual(await first.store.commands("flow", 0), [pause, resume]);
  await first.stop();

  const next = await serve(t, { runner: false, data: first.data });
  const newer = row(3, "flow", "pause", { key: "idk_858d57f43690cf0113593e9e090e8945" });
  await answer(next, "flow/pause", 200, paused, { key: "newer" });
  await answer(next, "flow/resume", 200, resumed, { key: "same", replayed: true });
  assert.deepEqual(await next.store.commands("flow", 0), [pause, resume, newer]);

  await answer(next, "flow/resume", 200, resumed);
  await answer(next, "flow/pause", 200, paused, { key: "same", replayed: true });
  assert.deepEqual(await next.store.commands("flow", 0), [pause, resume, newer, row(4, "flow", "resume")]);
});

test("pause and resume refuse non-workflows and completed workflows before writing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const server = await serve(t, { runner: false });
  await seed(server.store, "plain");
  await seed(server.store, "flow", true);
  await finish(server.store, "flow");
  for (const verb of ["pause", "resume"]) {
    await answer(server, "missing/" + verb, 404, missing);
    await answer(server, "plain/" + verb, 501, {
      error: {
        code: "unsupported_here",
        message: "Only a workflow run pauses here: an agentic run's turn is stopped with POST /runs/{id}/stop.",
        retryable: false,
        request_id: "commands-1",
        capability: "runs.pause",
      },
    });
    await answer(server, "flow/" + verb, 409, {
      error: {
        code: "not_continuable",
        message: "This run is finished. Start a new run of the agent.",
        retryable: false,
        request_id: "commands-1",
        next_action: { type: "request", method: "POST", path: "/agents/agent-flow/runs", caller_supplies: ["input", "Idempotency-Key"] },
      },
    });
  }
  for (const id of ["plain", "flow"]) assert.deepEqual(await server.store.commands(id, 0), []);
});

async function visible(server, archived) {
  const empty = "5dcbc9cbe0d9e75645a6d34060e5fb7c1c1cf22ed82c02ad595cec33baf0af6d";
  const listed = archived
    ? "7fedd1cf1795c3c9abc45aa8c9760e5c302bac6dd39d48e34d431dda78ab6e7e"
    : "769aac1f17a911ec61abfa1e5f9feb3c04314441ad544ee262eefeedabefec45";
  for (const list of ["/runs", "/agents/agent-saved/runs"]) {
    for (const query of ["", "?archived=true"]) {
      const bytes = await wire(server, "GET", list + query, 200);
      const shown = archived === Boolean(query);
      // The row names its agent since; without that one field the page is what it was, byte for byte.
      const page = bytes.toString(), name = ',"agent_name":"agent-saved"';
      assert.equal(page.split(name).length - 1, shown ? 1 : 0, list + query);
      assert.equal(digest(page.replace(name, "")), shown ? listed : empty, list + query);
      assert.deepEqual(JSON.parse(bytes).runs.map((run) => run.run_id), shown ? ["saved"] : [], list + query);
    }
  }
  assert.deepEqual(await server.store.commands("saved", 0), []);
}

test("archive and unarchive return the full view, change list visibility and write no commands", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const server = await serve(t, { runner: false });
  await seed(server.store, "saved");
  await finish(server.store, "saved");
  await visible(server, false);

  const archived = await post(server, "saved/archive", 200);
  assert.equal(digest(archived), "d2e250c60da6271fd396f053b84d7ec800c6418537fa799c9cac20ff4907c4f6");
  assert.equal(JSON.parse(archived).archived_at, "2026-07-01T00:00:00.000Z");
  assert.equal(JSON.parse(archived).archived_with, "run");
  assert.equal(JSON.parse(archived).console_url, "http://127.0.0.1:7340/#/runs/saved");
  await visible(server, true);

  t.mock.timers.tick(1000);
  assert.deepEqual(await post(server, "saved/archive", 200), archived, "a second archive keeps the first time");
  await visible(server, true);

  const restored = await post(server, "saved/unarchive", 200);
  assert.equal(digest(restored), "65146708e63f2587ec306877ad01dd92c4aa8fe9e873cd5f40058a9af5c4ace7");
  assert.equal(JSON.parse(restored).archived_at, null);
  assert.deepEqual(await post(server, "saved/unarchive", 200), restored);
  await visible(server, false);

  for (const verb of ["archive", "unarchive"]) await answer(server, "missing/" + verb, 404, missing);
});
