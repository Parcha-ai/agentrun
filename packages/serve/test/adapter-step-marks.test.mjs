// pi through the adapter loop, its step marks on the loop's log (step-marks.ts): loop.model.request is the session's own
// first model request and loop.model.response its first answer the model gave, both timed from that request:
// - a side request through the session's model port before it (a client's title call on a smaller model) is never the
//   first request: the marks time from the main one;
// - an attempt whose stream the provider ended in an error event (an answer with the error label: the client drops it and
//   asks again) is no answer: the response is the retry's.
// - the request's booking says when it left (runner.request `at`, a trace's model span's start): at or before the mark,
//   which the loop says once the booking let it leave.
// The origin is a script (no network).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { stepMarksOf } from "../scripts/run-steps.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop, MODEL_RETRY } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const PRICE = 0.25;
const SIDE = 0.125;
/** How long the side request stands before the session's own: past any clock's rounding. */
const SIDE_GAP_MS = 300;
const FAST = { ...MODEL_RETRY, baseDelayMs: 10, maxAgentDelayMs: 10 };
after(closeOpenSessions);

/** A 200 stream the provider ends in an error event after its start, no output in it: an answer with the error label. */
const erroredStream = () => {
  const start = { type: "message_start", message: { id: "msg_err", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } };
  const error = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
  return new Response(`event: message_start\ndata: ${JSON.stringify(start)}\n\nevent: error\ndata: ${JSON.stringify(error)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
};

/** One run of `script` through pi on the adapter loop, its log kept: `fails` first requests answered `failing()`;
 *  `opened(models)`, run as the session opens, before its first request. The provider's requests' times, the step marks,
 *  the run's row, and when the loop told its runner its first model request (LoopDeps.modelAsked, `asked`). */
async function run(t, script, { failing, fails = 0, opened, stall = 0 } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-adapter-step-marks-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Marks" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const origin = scriptedOrigin(script);
  let failed = 0;
  const at = [];
  const fetch = async (url, init) => {
    at.push(Date.now());
    if (failed < fails) {
      failed += 1;
      return failing();
    }
    return origin(url, init);
  };
  const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch, price: () => PRICE });
  const spec = async (claim, given) => {
    const session = await base(claim, given);
    const open = session.adapter.open;
    return { ...session, adapter: { ...session.adapter, open: async (sessionSpec, io) => {
      await opened?.(io.models);
      return open(sessionSpec, io);
    } } };
  };
  const lines = [];
  const asked = [];
  // `stall`: the process held up for that long right after it logs the request's mark, as a loaded machine's scheduler
  // can hold it between any two lines.
  const log = (line) => {
    lines.push(line);
    if (stall && /\bstep=loop\.model\.request\b/.test(line)) for (const until = performance.now() + stall; performance.now() < until; );
  };
  const loops = createAdapterLoop(spec, { restartLimit: MAX_RESTARTS, retry: FAST, log });
  // Each telling: when (the marks' clock) and whether the request's mark was on the log by then.
  const createLoop = (deps) => loops({ ...deps, modelAsked: () => {
    asked.push({ at: performance.timeOrigin + performance.now(), marked: lines.some((line) => /\bstep=loop\.model\.request\b/.test(line)) });
    deps.modelAsked?.();
  } });
  runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING });
  const deadline = Date.now() + 20_000;
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (row.state !== "running" && row.state !== "queued" && row.runner === null) break;
    if (Date.now() > deadline) throw new Error(`the run did not end: ${JSON.stringify(row)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const marks = stepMarksOf(lines.join("\n"));
  const one = (step) => {
    const found = marks.filter((mark) => mark.step === step);
    assert.equal(found.length, 1, `${step} once:\n${lines.join("\n")}`);
    return found[0];
  };
  return { at, row, one, asked, requests: await ownRequestsOf(store) };
}

/** Each runner.request of run-1's own (never a side call's, the host's or a paid step's), every session read. */
async function ownRequestsOf(store) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    const out = [];
    for (const key of await sessions.keys()) {
      for (const record of await sessions.read(key)) {
        const data = record.data ?? {};
        if (record.kind === "runner.request" && data.side !== true && data.host === undefined && data.paid === undefined) out.push(data);
      }
    }
    return out;
  } finally {
    await harness.close(ctx);
  }
}

/** A side request before the session's own, then the session's: the marks and the runner's telling are the main one's. */
async function sideFirst(t, stall) {
  let sideDone;
  const opened = async (models) => {
    const side = await models.beforeRequest({ model: "side-model", side: true });
    await models.afterRequest({ input: 10, output: 5, usd: SIDE }, side, { end: "answered" });
    sideDone = Date.now();
    await new Promise((resolve) => setTimeout(resolve, SIDE_GAP_MS));
  };
  const { at, row, one, asked } = await run(t, [{ say: "done" }], { opened, stall });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(at.length, 1, "the session's one request reached the provider");
  const request = one("loop.model.request");
  const response = one("loop.model.response");
  assert.ok(request.start >= sideDone + SIDE_GAP_MS - 50, `the request mark is the main request's, after the side one: ${request.start - sideDone}ms after the side request`);
  assert.ok(request.start <= at[0] + 5, `and at or before it reached the provider: ${at[0] - request.start}ms`);
  assert.equal(response.start, request.start, "the response is timed from the main request");
  // Its runner is told once, at the session's own first request, never at the side one: the claim reserve
  // (memory-pressure.ts claimReserve) lets go of the run then. Told by order, not by a distance in ms: after the side
  // request, after the main request's mark is on the log, and before that request reached the provider. A loaded
  // machine can hold the process any time between the mark and the telling.
  assert.equal(asked.length, 1, `told once: ${JSON.stringify(asked)}`);
  const [told] = asked;
  assert.ok(told.at >= sideDone + SIDE_GAP_MS - 50, `told after the side request: ${told.at - sideDone}ms after it`);
  assert.ok(told.marked, "told after the main request's mark was on the log");
  // The mark's start is read to the ms (stepMarks), the telling to the fraction.
  assert.ok(told.at >= request.start - 1, `told no sooner than the mark: ${told.at - request.start}ms from it`);
  assert.ok(told.at <= at[0] + 5, `told before the request reached the provider: ${at[0] - told.at}ms before`);
}

test("pi through the adapter: a side request before the session's own first request is not it: loop.model.request and its response time from the main request", (t) => sideFirst(t, 0));

test("pi through the adapter: the runner is told at the main request's mark though the process stalls between the two (a loaded machine)", (t) => sideFirst(t, 20));

test("pi through the adapter: an attempt the provider ended in an error event is no answer: loop.model.response marks the retry's answer", async (t) => {
  const { at, row, one } = await run(t, [{ say: "done" }], { failing: erroredStream, fails: 1 });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(at.length, 2, "the errored attempt and its retry reached the provider");
  const request = one("loop.model.request");
  const response = one("loop.model.response");
  assert.ok(request.start <= at[0] + 5, "the request is the session's first");
  assert.ok(response.end >= at[1] - 5, `the response is the retry's answer, ended after the retry left: ${response.end - at[1]}ms`);
  assert.equal(response.start, request.start, "timed from the session's first request");
});

test("pi through the adapter: the request's booking says when it left (runner.request `at`), at or before loop.model.request: a trace's model span never starts after the mark", async (t) => {
  const { at, row, one, requests } = await run(t, [{ say: "done" }]);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(at.length, 1, "the session's one request reached the provider");
  assert.equal(requests.length, 1, `one own request booked: ${JSON.stringify(requests)}`);
  const left = Date.parse(requests[0].at);
  assert.ok(Number.isFinite(left), `its booking says when it left: ${JSON.stringify(requests[0])}`);
  const request = one("loop.model.request");
  // The mark reads performance.timeOrigin + performance.now(), the booking Date.now(): a few ms between the two clocks.
  assert.ok(left <= request.start + 5, `the booking's \`at\` is at or before the mark: ${request.start - left}ms before it`);
  assert.ok(left <= at[0] + 5, `and at or before it reached the provider: ${at[0] - left}ms`);
});
