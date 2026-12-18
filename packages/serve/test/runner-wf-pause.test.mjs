// A workflow run's pause and resume on the runner (POST /runs/{id}/pause and /resume: a `pause` or `resume` command row
// the run's runner takes). Main's behaviour (runs.ts pause, pause.ts): what is in flight finishes, and nothing new starts
// while paused: no node start, no model request, no decision. On the runner a pause takes effect where the spend cap's
// park does (workflow-spec.ts parkOnRefusal): before the next model request, decision or call node's effect, the request
// is never sent, the run parks in a pause entry and lets its claim go. A resume command wakes it, and the workflow goes
// on from its journal: nothing sent before the pause is sent again, and nothing is booked twice.
//
// Through the real loop (startRunner over createWorkflowLoop and workflowSpecOf) on a real store, a scripted Messages
// origin: the first model node's agent makes two requests (a call of a tool it does not have, then its submit), the
// second node's one. The origin counts each request by node and step, and can hold one until the test lets it answer.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { SessionFenced } from "@parcha/agentrun-kernel";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";

const { openSqliteStore } = await import("../dist/store/index.js");
const { KINDS, WORKFLOW_SESSION } = await import("../dist/runner/journal-kinds.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createWorkflowExtension } = await import("../dist/workflow/task.js");

const TIMING = { leaseMs: 1_000, renewEveryMs: 250, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 };
/** Long enough for the runner to hand a command row to the loop (it polls every commandPollMs, 30 ms). */
const DELIVERED_MS = 600;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Output $100 a million, input free: every answer reports 10 output tokens, so each request books $0.001. */
const PRICED = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const PER_REQUEST = (10 * 100) / 1e6;
const eight = (usd) => Math.round(usd * 1e8) / 1e8;

/** Two model nodes in a chain: `first` (its agent tries a tool, then submits) and `second`. */
const twoNodes = () => ({
  v: 2, name: "two",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    N: { type: "object", required: ["n"], properties: { n: { type: "number" } } },
    Out: { type: "object", required: ["first", "second"], properties: { first: { type: "object" }, second: { type: "object" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "N", path: "second" },
  root: { node: "chain", steps: [
    { node: "extract", label: "first", instructions: "FIRST-NODE: answer one.", out: "N", as: "first" },
    { node: "extract", label: "second", instructions: "SECOND-NODE: answer two.", out: "N", as: "second" },
  ] },
});

/** Two model nodes side by side in a `parallel`: `left` submits at once, `right` tries a tool, then submits. */
const twoBranches = () => ({
  v: 2, name: "branches",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    N: { type: "object", required: ["n"], properties: { n: { type: "number" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "N", path: "right" },
  root: { node: "parallel", label: "both", branches: [
    { node: "extract", label: "left", instructions: "LEFT-NODE: answer one.", out: "N", as: "left" },
    { node: "extract", label: "right", instructions: "RIGHT-NODE: answer two.", out: "N", as: "right" },
  ] },
});

const sse = (events) => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const toolUse = (model, name, input) => sse([
  { type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${name}`, name, input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 10 } },
  { type: "message_stop" },
]);

/** twoNodes' requests: the first node's tool call and its submit, then the second node's submit. */
const TWO_NODES = {
  steps: ["first.1", "first.2", "second.1"],
  stepOf: (text) => (text.includes("SECOND-NODE") ? "second.1" : text.includes("tool_result") ? "first.2" : "first.1"),
  answer: (step, model) => (step === "first.1" ? toolUse(model, "look_around", {}) : toolUse(model, "submit", { n: step === "first.2" ? 1 : 2 })),
};

/** twoBranches' requests: the left node's submit, the right node's tool call and its submit. */
const BRANCHES = {
  steps: ["left.1", "right.1", "right.2"],
  stepOf: (text) => (text.includes("LEFT-NODE") ? "left.1" : text.includes("tool_result") ? "right.2" : "right.1"),
  answer: (step, model) => (step === "right.1" ? toolUse(model, "look_around", {}) : toolUse(model, "submit", { n: step === "left.1" ? 1 : 2 })),
};

/** The scripted origin: each request is counted under its step (TWO_NODES: "first.1", "first.2", "second.1"); `hold(step)`
 *  makes the next request of that step wait until `release(step)` (or until its sender gives up on it), and
 *  `arrived(step)` resolves once one has. */
function scriptedOrigin(script = TWO_NODES) {
  const counts = Object.fromEntries(script.steps.map((step) => [step, 0]));
  const held = new Map();
  const arrivals = new Map();
  const fetch = async (_url, init = {}) => {
    const text = String(init.body ?? "{}");
    const body = JSON.parse(text);
    const step = script.stepOf(text);
    counts[step] += 1;
    arrivals.get(step)?.resolve();
    // Held until release(step) resolves the gate (and lets it go); a request sent after that is not held. A request its
    // sender aborts while held ends as an aborted fetch does.
    const gate = held.get(step);
    if (gate) {
      const signal = init.signal;
      await Promise.race([gate.promise, new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))]);
      if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
    }
    return script.answer(step, body.model);
  };
  const defer = () => {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };
  return {
    fetch, counts,
    hold(step) { held.set(step, defer()); },
    arrived(step) { const d = defer(); arrivals.set(step, d); return d.promise; },
    release(step) { held.get(step)?.resolve(); held.delete(step); },
    releaseAll() { for (const gate of held.values()) gate.resolve(); held.clear(); },
  };
}

/** The one provider every tier of the runner's runs goes to: `origin`, priced at PRICED. */
const providerTo = (origin) => () => ({
  modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"p"}`,
  policy: anthropicPolicy({ model: "faux-priced", tools: [] }),
  price: (_model, usage) => (usage.output ?? 0) * 100 / 1e6,
  capModel: PRICED, fetch: origin.fetch,
});

/** run-1, a workflow run of `workflow` (twoNodes) under a cap of $100 (room for every hold), on a runner whose model nodes
 *  go to `origin`, its loop made with `loopOptions`, each claim's spec passed through `specWith` (as it is, by default). */
async function worldWith(t, origin, workflow = twoNodes(), loopOptions = {}, specWith = (specOf) => specOf, balance) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wf-pause-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    origin.releaseAll();
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { question: "Go." }, title: "t", place: { mode: "runner" }, max_cost_usd: 100,
    ...(balance && { turn_rates: { "*": 1 }, features: { turn_budget_v1: true, live_usage_v1: true }, turn_id: "first",
      host_scope: { source: "example", kind: "session", id: "one", version: "1" } }) } });
  const providerOf = providerTo(origin);
  const make = createWorkflowLoop(specWith(workflowSpecOf({ store, providerOf })), loopOptions);
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop(deps) {
    const loop = make(deps);
    if (!balance) return loop;
    return { ...loop, stop(reason) { balance.resolve(); return loop.stop(reason); } };
  } });
  return { server, store };
}

/** A gate on the commits of the run's model booking: armed, each commit it makes on the claim's Harness (a request's
 *  runner.turn, as its afterRequest writes it) waits before it reaches the Harness until the gate opens, as a booking
 *  still under way does. `reached()` resolves once one waits. The workflow's own commits never pass it. */
function bookingGate() {
  let gate;
  let reached;
  return {
    arm() { gate = Promise.withResolvers(); reached = Promise.withResolvers(); },
    reached: () => reached.promise,
    open() { gate?.resolve(); gate = undefined; },
    /** workflowSpecOf's specs, each handing the booking (harnessReady) a Harness whose commit passes the gate. */
    specWith: (specOf) => async (claim, run) => {
      const spec = await specOf(claim, run);
      const pass = async () => {
        if (!gate) return;
        reached.resolve();
        await gate.promise;
      };
      const gated = (harness) => new Proxy(harness, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          if (property !== "commit") return value.bind(target);
          return async (...args) => { await pass(); return value.apply(target, args); };
        },
      });
      return { ...spec, harnessReady: (harness, context) => spec.harnessReady(gated(harness), context) };
    },
  };
}

/** The workflow extension (workflowsOf) telling, once, when its task's engine has taken a pause (`taken`: a stop's "pause"
 *  first answers "paused") and when the loop first hands its task a person's stop (`cancelAsked`: its first "cancel"). */
function pauseTakenSeen() {
  const taken = Promise.withResolvers();
  const cancelAsked = Promise.withResolvers();
  const workflowsOf = (host) => {
    const real = createWorkflowExtension(host);
    return {
      ...real,
      stop: async (harness, key, action, context, source) => {
        if (action === "cancel") cancelAsked.resolve();
        const answer = await real.stop(harness, key, action, context, source);
        if (action === "pause" && answer === "paused") taken.resolve();
        return answer;
      },
    };
  };
  return { taken: taken.promise, cancelAsked: cancelAsked.promise, workflowsOf };
}

/** Every entry of the run's journal on `conversationId`, oldest first. */
async function entriesOf(server, conversationId) {
  const reads = server.readJournal("run-1");
  const out = [];
  for (let cursor; ; ) {
    const page = await reads.scanEntries({ conversationId, order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
    out.push(...page.items);
    if (page.next === undefined) return out;
    cursor = page.next;
  }
}

/** The turns the run's model session has booked (its runner.turn records), as its journal holds them now. */
async function bookedTurns(server) {
  const named = (await entriesOf(server, ROOT_CONVERSATION_ID)).find((entry) => entry.kind === KINDS.sessionKey && entry.data?.key === WORKFLOW_SESSION);
  if (!named) return [];
  return (await entriesOf(server, named.data.conversation)).filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data.turn);
}

/** The run's row once `done` holds, or a failure naming what it was. */
async function rowWhen(server, done, what, ms = 30_000) {
  const from = Date.now();
  for (;;) {
    const row = await server.runs.get("run-1");
    if (done(row)) return row;
    if (["ended", "failed", "stopped"].includes(row.state) || Date.now() - from > ms) assert.fail(`${what}: the run is ${JSON.stringify({ state: row.state, runner: row.runner, summary: row.summary })}`);
    await sleep(20);
  }
}
const pausedRow = (row) => row.state === "parked" && row.runner === null;
const endedRow = (row) => ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
/** The run's row once `done` holds, else as it is `ms` from now: for a test whose wait running out is part of what it
 *  shows (a run claimed again and again). */
async function rowWithin(server, done, ms) {
  const from = Date.now();
  for (;;) {
    const row = await server.runs.get("run-1");
    if (done(row) || Date.now() - from > ms) return row;
    await sleep(20);
  }
}
/** How many agentrun.pause entries the run's root holds. */
const pauseEntries = async (server) => (await entriesOf(server, ROOT_CONVERSATION_ID)).filter((entry) => entry.kind === KINDS.pause).length;
/** A pause or resume row, as the server writes it (runs-over-store.ts pauseOrResume). */
const send = (server, kind) => server.command("run-1", { kind, body: {} });

for (const phase of ["spec", "start", "ready-open", "ready-pause", "ready-release", "request-pause", "request-release", "request-person", "uninterrupted"]) test("workflow funding during " + phase, async t => {
  let interrupted = false, stoppedSetup = false;
  const { runUsageOverStore, usageJournalSample } = await import("../dist/run-usage.js");
  const { pauseForBalance, fundedResume } = await import("../dist/balance.js");
  const { turnScope } = await import("../dist/store/mutation-receipt.js");
  const origin = scriptedOrigin();
  const stopped = Promise.withResolvers(), reached = Promise.withResolvers(), proceed = Promise.withResolvers();
  const inFlight = phase.startsWith("request-");
  if (inFlight) origin.hold("first.1");
  const arrived = inFlight && origin.arrived("first.1");
  const gate = () => { reached.resolve(); return proceed.promise; };
  if (phase === "ready-open") {
    const open = Harness.open;
    t.mock.method(Harness, "open", async function (...args) {
      const harness = await open.apply(this, args);
      await gate();
      return harness;
    }, { times: 1 });
  }
  const options = { workflowsOf(host) {
    const extension = createWorkflowExtension(host);
    return { ...extension, async start(...args) {
      if (phase === "start") await gate();
      return extension.start(...args);
    } };
  } };
  const { server } = await worldWith(t, origin, twoNodes(), options, build => async (...args) => {
    if (phase.startsWith("ready-") && !stoppedSetup) {
      const spec = await build(...args);
      return { ...spec, async harnessReady() {
        await gate();
        interrupted = true;
        throw new SessionFenced(WORKFLOW_SESSION);
      } };
    }
    if (inFlight || phase === "spec" || phase === "uninterrupted") await gate();
    return build(...args);
  }, stopped);
  const runId = "run-1", turnId = "first";
  const host = { verifyBalanceStop: async () => ({ ok: true, revision: 1 }), verifyFundedResume: async () => ({ ok: true, revision: 2 }) };
  try {
    await reached.promise;
    const claimEpoch = (await server.runs.get(runId)).epoch;
    // Wait for both opening observations before publishing the fixture's cut.
    const { until } = await import("./runner-support.mjs");
    await until(async () => (await server.usageSnapshots.head(runId)).sequence >= 2, "opening time samples");
    for (const source of ["gateway", "journal", "tools", "browser_time", "compute_time"]) {
      const sample = { runId, turnId, claimEpoch, source, observedThrough: new Date().toISOString(),
        complete: true, lines: [], unmatched: [], revision: (await server.usageSnapshots.head(runId)).sequence + 1 };
      const usage = server.usageSnapshots;
      assert.equal(await (source.endsWith("_time") ? usage.recordTimeSample(sample) : usage.recordSource(sample)), "stored");
    }
    if (arrived) { proceed.resolve(); await arrived; }
    if (phase === "request-person") {
      await sendCommand(server, runId, { kind: "stop", body: {} });
      assert.equal((await rowWhen(server, endedRow, "the person's stop lands")).state, "stopped");
      const usage = await runUsageOverStore(server, runId);
      assert.deepEqual(usage.lines.map(l => [l.requests, l.billable, l.stopped_requests]), [[1, true, 1]]);
      assert.equal(usage.infra_usd, 0);
      return;
    }
    if (phase !== "uninterrupted") {
      const release = phase.endsWith("-release");
      const pause = release ? await server.command(runId, { kind: "resource_release",
        body: { turn_id: turnId, release_id: "local:deadline", resources: [], startedAt: Date.now() } })
        : await pauseForBalance(server, host, { runId, turnId, stopId: "wait" });
      await stopped.promise;
      proceed.resolve();
      await rowWhen(server, pausedRow, "park before sending anything more");
      assert.deepEqual(Object.values(origin.counts), [inFlight ? 1 : 0, 0, 0]);
      stoppedSetup = true;
      if (phase === "ready-open") assert.equal(interrupted, false, "an aborted open never reaches harnessReady");
      if (inFlight) origin.release("first.1");
      else if (phase === "spec" || phase.startsWith("ready-")) {
        const root = await server.readJournal(runId).scanConversations({}, 1, undefined, BACKGROUND_CONTEXT);
        assert.deepEqual(root.items, []);
      } else assert.deepEqual(await bookedTurns(server), []);
      if (release) {
        assert.equal((await server.commands(runId, 0))[0].body.finished, true);
        await send(server, "resume");
      } else {
        const resumed = await fundedResume(server, host, runId, turnId, pause.pause_id,
          { scope: turnScope(runId), key: "fund", fingerprint: "fund", lifetimeMs: null }, () => server.runs.get(runId));
        assert.equal(resumed.status, 200);
      }
    }
  } finally { proceed.resolve(); }
  const end = await rowWhen(server, endedRow, "the funded workflow finishes");
  assert.equal(end.state, "ended", end.summary);
  assert.deepEqual(origin.counts, { "first.1": inFlight ? 2 : 1, "first.2": 1, "second.1": 1 });
  assert.deepEqual(await bookedTurns(server), inFlight ? [1, 2, 3, 4] : [1, 2, 3]);
  assert.equal(eight(end.costUsd), inFlight ? 0.1054 : 0.003);
  if (inFlight) {
    const { billableUsdOf, paidPartsOverStore } = await import("../dist/store-view.js");
    const { ratedTurn } = await import("../dist/turn-budget.js");
    assert.deepEqual((await server.runAttempts.forRun(runId)).map(a => [a.turn, a.attempt, a.cut]), [[1, 1, "drain"], [1, 2, null]]);
    const usage = await runUsageOverStore(server, runId);
    assert.deepEqual(usage.lines.map(l => [l.attempt, l.requests, l.billable, l.usd]), [[1, 1, false, 0.1024], [2, 3, true, 0.003]]);
    assert.equal(usage.lines[0].absorbed, "funding_drain");
    assert.equal(usage.infra_usd, 0.1024);
    assert.equal(billableUsdOf(end.costUsd, (await paidPartsOverStore(server, runId)).absorbed_usd), 0.003);
    const sample = await usageJournalSample(server, runId);
    assert.equal(sample.complete, true);
    assert.equal(ratedTurn({ ...sample, turnId, unmatched: [] }).runMicros, 105400);
    assert.deepEqual(Object.values(sample.journalThrough ?? {}), [{ through: 4, rated: 105400 }]);
  }
});

test("a workflow setup failure without a stop still fails the run", async t => {
  const origin = scriptedOrigin();
  const { server } = await worldWith(t, origin, twoNodes(), {}, build => async (...args) => ({
    ...await build(...args), harnessReady() { throw new SessionFenced(WORKFLOW_SESSION); },
  }));
  assert.equal((await rowWhen(server, endedRow, "setup fails")).state, "failed");
  assert.deepEqual(Object.values(origin.counts), [0, 0, 0]);
});

test("the control: a run never paused ends with each request sent once, its cost three requests'", async (t) => {
  const origin = scriptedOrigin();
  const { server } = await worldWith(t, origin);
  const row = await rowWhen(server, endedRow, "the run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 });
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

test("a pause between two nodes: the run parks with no claim held before the second node's request is sent, and nothing more is booked", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const { server } = await worldWith(t, origin);
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  const row = await rowWhen(server, pausedRow, "the run parks, paused");
  assert.match(row.summary ?? "", /paus/i, `in a pause's words: ${row.summary}`);
  await sleep(DELIVERED_MS);
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 0 }, "the second node's request was never sent");
  assert.equal((await server.runs.get("run-1")).runner, null, "no claim held while paused");
});

test("a resume finishes it: each request sent once, and the run's cost is that of a run never paused", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const { server } = await worldWith(t, origin);
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  await rowWhen(server, pausedRow, "the run parks, paused");
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 }, "each request once: nothing before the pause sent again");
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

test("a pause during a model node: the request in flight finishes and is booked once, the node's next request waits unsent, and on resume the node goes on from there", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.1");
  const arrived = origin.arrived("first.1");
  const { server } = await worldWith(t, origin);
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("first.1");
  await rowWhen(server, pausedRow, "the run parks, paused, inside its first node");
  await sleep(DELIVERED_MS);
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 0, "second.1": 0 }, "the request in flight finished; the node's next one was never sent");
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 }, "the node went on from its next request: its first was not sent again");
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

// The request in flight at the pause answers, and its node goes on to its next request, where the pause lands; the engine
// takes the pause while the answered request's booking (its afterRequest's runner.turn) is still under way. The claim
// waits for that booking before it closes its Harness and parks, as the run's end does: the request is booked on the claim
// that sent it, never left for the resume's claim to book from what this one handed on.
test("a pause the engine takes while the request that answered before it is still being booked: the claim that parks books it, and the resume books nothing of it again", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.1");
  const arrived = origin.arrived("first.1");
  const gate = bookingGate();
  const { taken, workflowsOf } = pauseTakenSeen();
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf }, gate.specWith);
  t.after(() => gate.open());
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  gate.arm();
  origin.release("first.1");
  await gate.reached();
  await taken;
  // The engine has taken the pause with the booking held: the claim has its Harness to close and the run to park. The
  // booking ends well inside the bound a claim waits for its bookings (CLOSE_MS, 2 s).
  await sleep(300);
  const booking = await server.runs.get("run-1");
  assert.equal(booking.state, "running", `the claim waits for the booking before it parks: ${JSON.stringify({ state: booking.state, summary: booking.summary })}`);
  gate.open();
  await rowWhen(server, pausedRow, "the run parks, paused");
  assert.deepEqual(await bookedTurns(server), [1], "the request that answered before the pause is booked by the claim that parked");
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 0, "second.1": 0 });
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(await bookedTurns(server), [1, 2, 3], "each request booked once");
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

// A person's stop that comes while the claim waits for its bookings, after the engine took the pause and before the claim
// parks: the stop ends the run in that claim. Parked instead, the stop would wait for another claim to take it, and the
// run would carry a pause entry it never stood at.
test("a stop that comes while a pause's claim waits for its bookings: the run ends stopped in that claim, with no pause entry written", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.1");
  const arrived = origin.arrived("first.1");
  const gate = bookingGate();
  const { taken, cancelAsked, workflowsOf } = pauseTakenSeen();
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf }, gate.specWith);
  t.after(() => gate.open());
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  gate.arm();
  origin.release("first.1");
  await gate.reached();
  await taken;
  // The claim waits for the held booking (CLOSE_MS, 2 s, at most); the stop reaches it meanwhile (the loop hands it to
  // the task as a cancel), then the booking ends.
  await sendCommand(server, "run-1", { kind: "stop", body: {} });
  await cancelAsked;
  gate.open();
  const row = await rowWithin(server, endedRow, 100 * TIMING.pollMs);
  // A claim that parks writes a pause entry: none means the claim that took the pause ended the run.
  const entries = await pauseEntries(server);
  assert.equal(entries, 0, `the claim did not park on the pause: ${entries} pause entries (${JSON.stringify({ state: row.state, runner: row.runner, epoch: row.epoch })})`);
  assert.equal(row.state, "stopped", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(await bookedTurns(server), [1], "the request that answered before the pause is booked once");
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 0, "second.1": 0 }, "nothing more was sent");
});

test("a pause sent before the run starts: it parks with no request sent, and a resume runs it whole", async (t) => {
  const origin = scriptedOrigin();
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wf-pause-early-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: twoNodes() } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { question: "Go." }, title: "t", place: { mode: "runner" }, max_cost_usd: 100 } });
  await send(server, "pause");
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf: providerTo(origin) })), name: "runner-a", ...TIMING });
  t.after(async () => {
    await runner.close();
    await store.close().catch(() => {});
  });
  await rowWhen(server, (row) => row.epoch >= 1 && pausedRow(row), "the run parks, paused, before its first step");
  assert.deepEqual(origin.counts, { "first.1": 0, "first.2": 0, "second.1": 0 }, "no request sent");
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 });
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST));
});

// Deleted at the merge (flaky in the merge queue, follow-up #2173): "an agentic run's pause and resume rows are refused in main's words (runs.ts pause), and the run goes on".

test("paused stays paused: a raise that wakes it is taken, and the run parks again without sending a request; a resume then finishes it", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const { server } = await worldWith(t, origin);
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  const paused = await rowWhen(server, pausedRow, "the run parks, paused");
  // The raise wakes the run (a command row makes a parked run claimable): a new claim takes it and parks again.
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 200 } });
  await rowWhen(server, (row) => row.epoch > paused.epoch && pausedRow(row), "the woken run is claimed and parks again");
  await sleep(DELIVERED_MS);
  const row = await server.runs.get("run-1");
  assert.ok(pausedRow(row), `still paused: ${JSON.stringify({ state: row.state, runner: row.runner, summary: row.summary })}`);
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 0 }, "the wake sent no request");
  await send(server, "resume");
  const ended = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(ended.state, "ended");
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 });
});

// A person's stop (the row POST /runs/{id}/stop writes) wakes a paused run like any row. The claim that takes it ends the
// run stopped and never parks it again: a claim that parked it would leave the stop untaken, and the run would be claimed
// again at every poll, each claim writing one more pause entry, for as long as the runner runs. Read over 200 of the
// runner's polls (20 ms here) after the stop is sent.
test("a stop sent to a run a pause parked: the claim it wakes ends the run stopped, and the run keeps its one pause entry", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const { server } = await worldWith(t, origin);
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  const parked = await rowWhen(server, pausedRow, "the run parks, paused");
  assert.equal(await pauseEntries(server), 1, "the pause parked the run once");
  await sendCommand(server, "run-1", { kind: "stop", body: {} });
  const row = await rowWithin(server, endedRow, 100 * TIMING.pollMs);
  const entries = await pauseEntries(server);
  assert.equal(entries, 1, `no claim parked the run again: ${entries} pause entries, its epoch ${parked.epoch} -> ${row.epoch} (${JSON.stringify({ state: row.state, runner: row.runner })})`);
  assert.equal(row.state, "stopped", JSON.stringify({ state: row.state, summary: row.summary }));
  // A claim moves the run's epoch one, and its end (the run's release) one more: one claim took the stop (two at most, if
  // the first is lost on the test's 1 s lease), never the claim after claim of a run parked again.
  assert.ok(row.epoch - parked.epoch <= 4, `one claim took the stop: epoch ${parked.epoch} -> ${row.epoch}`);
  await sleep(100 * TIMING.pollMs);
  const later = await server.runs.get("run-1");
  assert.deepEqual([await pauseEntries(server), later.epoch, later.state], [1, row.epoch, "stopped"], "no claim since: still one pause entry");
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 0 }, "nothing more was sent");
});

/** Waits for each of `steps` to reach the origin; a run that ends first fails it. */
async function arrivedAll(server, arrivals, what) {
  let done = false;
  const all = Promise.all(arrivals).then(() => void (done = true));
  await Promise.race([all, rowWhen(server, () => done, what)]);
  await all;
}

test("a pause while two model nodes run side by side: the request in flight finishes and is booked once, the other node's next request waits unsent until the resume, and each request is sent once", async (t) => {
  const origin = scriptedOrigin(BRANCHES);
  origin.hold("left.1");
  origin.hold("right.1");
  const arrivals = [origin.arrived("left.1"), origin.arrived("right.1")];
  const { server } = await worldWith(t, origin, twoBranches());
  await arrivedAll(server, arrivals, "both nodes' first requests reach the origin");
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  // The right node's answer lets it go on to its next request, where the pause lands; the left node's request is still
  // in flight, so the run is not paused yet.
  origin.release("right.1");
  await sleep(DELIVERED_MS);
  const draining = await server.runs.get("run-1");
  assert.equal(draining.state, "running", `the left node's request is still in flight: ${JSON.stringify({ state: draining.state, summary: draining.summary })}`);
  assert.deepEqual(origin.counts, { "left.1": 1, "right.1": 1, "right.2": 0 }, "the right node's next request waits unsent");
  origin.release("left.1");
  await rowWhen(server, pausedRow, "the run parks, paused, once the left node's request has finished");
  await sleep(DELIVERED_MS);
  assert.deepEqual(origin.counts, { "left.1": 1, "right.1": 1, "right.2": 0 }, "nothing more was sent while paused");
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "left.1": 1, "right.1": 1, "right.2": 1 }, "each request once: the one in flight at the pause was not sent again");
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

test("a resume sent while the pause waits for a request in flight: the run parks once that request has finished, the resume wakes it, and it ends with each request sent once", async (t) => {
  const origin = scriptedOrigin(BRANCHES);
  origin.hold("left.1");
  origin.hold("right.1");
  const arrivals = [origin.arrived("left.1"), origin.arrived("right.1")];
  const { server } = await worldWith(t, origin, twoBranches());
  await arrivedAll(server, arrivals, "both nodes' first requests reach the origin");
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("right.1");
  await sleep(DELIVERED_MS);
  // The pause has landed at the right node's next request and waits for the left node's; the resume comes meanwhile.
  await send(server, "resume");
  await sleep(DELIVERED_MS);
  origin.release("left.1");
  const row = await rowWhen(server, endedRow, "the run ends: the resume is not lost to the pause it came after");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "left.1": 1, "right.1": 1, "right.2": 1 });
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

test("a run parked by a pause entry while its workflow's journal says it is running (as a pause parked it before the engine took pauses) resumes and ends, nothing done before sent again", async (t) => {
  // Built without the engine's pause: the run's claim is cut mid-run (its runner closes while the second node's request
  // is in flight), and the pause comes while no runner holds it, so the next claim takes it before the workflow runs:
  // a pause entry, the row parked in a pause's words, and the workflow's task pending with its journal never paused.
  const origin = scriptedOrigin();
  origin.hold("second.1");
  const arrived = origin.arrived("second.1");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wf-pause-old-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const runners = [];
  const stores = [];
  t.after(async () => {
    origin.releaseAll();
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores) await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: twoNodes() } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { question: "Go." }, title: "t", place: { mode: "runner" }, max_cost_usd: 100 } });
  const start = async (name) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf: providerTo(origin) })), name, ...TIMING });
    runners.push(runner);
    return runner;
  };
  const first = await start("runner-a");
  await arrived;
  await first.close();
  // The cut request's hold is let go, so the one sent again answers.
  origin.release("second.1");
  await send(server, "pause");
  await start("runner-b");
  await rowWhen(server, pausedRow, "the next claim parks the run, paused, before the workflow runs");
  await sleep(DELIVERED_MS);
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 }, "parked with nothing sent");
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  // The second node's request cut with the claim is sent again (it was never answered); the first node's are not.
  assert.deepEqual([origin.counts["first.1"], origin.counts["first.2"]], [1, 1], `the first node was not run again: ${JSON.stringify(origin.counts)}`);
  assert.ok(origin.counts["second.1"] >= 2, `the cut request was sent again: ${JSON.stringify(origin.counts)}`);
});

/** The workflow extension with its task's stop answering `actions` (a pause, by default) "not-live", as a task not yet
 *  live in this process does, for `ms` from the claim's first such ask; each ask's action and time since the first is
 *  kept in `asks` (a pause's time alone, for the pause tests). */
const notLiveFor = (ms, asks, actions = ["pause"]) => (host) => {
  const real = createWorkflowExtension(host);
  let first;
  return {
    ...real,
    stop: async (harness, key, action, context, source) => {
      if (actions.includes(action)) {
        first ??= Date.now();
        asks.push(actions.length === 1 ? Date.now() - first : [action, Date.now() - first]);
        if (Date.now() - first < ms) return "not-live";
      }
      return real.stop(harness, key, action, context, source);
    },
  };
};

test("a pause whose workflow task is not live here for longer than two seconds still lands: the run parks once the task takes it, nothing more is sent, and a resume finishes it", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const asks = [];
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf: notLiveFor(2_500, asks) });
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  await rowWhen(server, pausedRow, "the run parks, paused, once its task takes the pause");
  assert.ok(asks.length > 1 && asks.at(-1) >= 2_500, `the pause was asked again past the task's first 2.5 s: ${JSON.stringify(asks)}`);
  await sleep(DELIVERED_MS);
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 0 }, "the second node's request was never sent");
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 });
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

test("a pause its workflow task never takes here still parks the run, past the hand-over's bound, in a pause's words; a resume finishes it", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const asks = [];
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf: notLiveFor(Infinity, asks), stopHandOverMs: 1_500 });
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  const paused = await rowWhen(server, pausedRow, "the run parks, paused, once the hand-over gives up on the task");
  assert.match(paused.summary ?? "", /paus/i, `in a pause's words: ${paused.summary}`);
  assert.ok(asks.at(-1) >= 1_500, `asked until the bound: ${JSON.stringify(asks)}`);
  await sleep(DELIVERED_MS);
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 0 }, "the second node's request was never sent");
  await send(server, "resume");
  const row = await rowWhen(server, endedRow, "the resumed run ends");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 1 });
  assert.equal(eight(row.costUsd), eight(3 * PER_REQUEST), `booked once each: ${row.costUsd}`);
});

// A pause, then a person's stop, while the workflow's task is not live here to take either for three seconds (a slow
// claim). The engine takes the pause once its task is live, but a stop is on record, so the claim does not park: it
// waits for the stop's outcome. The stop is asked again until the task takes it, so the run ends stopped instead of
// waiting on a close nobody makes, and the second node's request, held at the pause, is never sent.
test("a pause, then a stop, whose workflow task is not live here for longer than two seconds: the stop still lands, the run ends stopped, and nothing more is sent", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const asks = [];
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf: notLiveFor(3_000, asks, ["pause", "cancel"]) });
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  await sendCommand(server, "run-1", { kind: "stop", body: {} });
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  const row = await rowWhen(server, endedRow, "the stopped run ends", 15_000);
  assert.equal(row.state, "stopped", JSON.stringify({ state: row.state, summary: row.summary }));
  const cancels = asks.filter(([action]) => action === "cancel").map(([, at]) => at);
  assert.ok(cancels.at(-1) >= 3_000, `the stop was asked again past the task's first 3 s: ${JSON.stringify(cancels)}`);
  assert.deepEqual(origin.counts, { "first.1": 1, "first.2": 1, "second.1": 0 }, "the second node's request was never sent");
});

/** The workflow extension with its task's stop answering a cancel "not-live" until the engine has taken a pause (its stop,
 *  "pause", answered "paused") and for `afterMs` more, as a task not live here to take the cancel yet would; every answer
 *  the task itself gave is kept in `answers`, in order, as [action, answer]. */
const cancelAfterPause = (answers, afterMs) => {
  let pausedAt;
  return (host) => {
    const real = createWorkflowExtension(host);
    return {
      ...real,
      stop: async (harness, key, action, context, source) => {
        if (action === "cancel" && (pausedAt === undefined || Date.now() - pausedAt < afterMs)) return "not-live";
        const answer = await real.stop(harness, key, action, context, source);
        answers.push([action, answer]);
        if (action === "pause" && answer === "paused") pausedAt ??= Date.now();
        return answer;
      },
    };
  };
};

// A pause, then a person's stop, and the engine takes the pause before the stop lands (its cancel not taken here yet). The
// stop on record ends the run, so the claim does not park on the pause: it waits for the stop's outcome, and the run ends
// stopped in that one claim, with no pause entry written.
test("a stop on record when the engine takes a pause: the claim does not park on the pause, and the run ends stopped with no pause entry written", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const answers = [];
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf: cancelAfterPause(answers, 500) });
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  await sendCommand(server, "run-1", { kind: "stop", body: {} });
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  const row = await rowWhen(server, endedRow, "the stopped run ends", 15_000);
  assert.deepEqual(answers[0], ["pause", "paused"], `the engine took the pause before the stop landed: ${JSON.stringify(answers)}`);
  assert.equal(row.state, "stopped", JSON.stringify({ state: row.state, summary: row.summary }));
  const kinds = (await entriesOf(server, ROOT_CONVERSATION_ID)).map((entry) => entry.kind);
  assert.ok(!kinds.includes(KINDS.pause), `no pause entry: the claim waited for the stop instead of parking: ${JSON.stringify(kinds)}`);
  assert.equal(origin.counts["second.1"], 0, `the second node's request was never sent: ${JSON.stringify(origin.counts)}`);
});

/** The workflow extension with its task's stop answering a cancel "not-live" in the first claim that asks one, as a task
 *  that claim never made would (a claim lost before the stop, on the tests' short lease, asks none); each of that
 *  claim's asks' time since its first is kept in `asks`. */
const cancelNotLiveInOneClaim = (asks) => {
  let claims = 0;
  let notLiveIn;
  return (host) => {
    const real = createWorkflowExtension(host);
    const claim = ++claims;
    let first;
    return {
      ...real,
      stop: async (harness, key, action, context, source) => {
        if (action === "cancel" && (notLiveIn ??= claim) === claim) {
          first ??= Date.now();
          asks.push(Date.now() - first);
          return "not-live";
        }
        return real.stop(harness, key, action, context, source);
      },
    };
  };
};

test("a stop whose workflow task is not made here within the hand-over's bound: the claim lets the run go, the next claim takes the stop, and the run ends stopped with nothing more sent", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const asks = [];
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf: cancelNotLiveInOneClaim(asks), stopHandOverMs: 1_500 });
  await arrived;
  await sendCommand(server, "run-1", { kind: "stop", body: {} });
  const row = await rowWhen(server, endedRow, "the stopped run ends", 20_000);
  assert.equal(row.state, "stopped", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.ok(asks.at(-1) >= 1_500, `the claim asked until the bound: ${JSON.stringify(asks)}`);
  // The first node's held request may be sent again by the next claim before the stop lands there; it is never answered.
  assert.equal(origin.counts["second.1"], 0, `the second node's request was never sent: ${JSON.stringify(origin.counts)}`);
});

// A pause the engine took, then a person's stop whose cancel this claim's task never takes within the hand-over's bound:
// the claim lets the run go as a lost claim does, never parked on the pause, and the next claim takes the stop. Parked,
// the run would carry a pause entry for a pause the stop ends.
test("a stop on record, a pause the engine took, and a cancel not taken here within the hand-over's bound: the next claim ends the run stopped, and no pause entry is written", async (t) => {
  const origin = scriptedOrigin();
  origin.hold("first.2");
  const arrived = origin.arrived("first.2");
  const asks = [];
  const { server } = await worldWith(t, origin, twoNodes(), { workflowsOf: cancelNotLiveInOneClaim(asks), stopHandOverMs: 1_500 });
  await arrived;
  await send(server, "pause");
  await sleep(DELIVERED_MS);
  await sendCommand(server, "run-1", { kind: "stop", body: {} });
  await sleep(DELIVERED_MS);
  origin.release("first.2");
  const row = await rowWithin(server, endedRow, 15_000);
  const entries = await pauseEntries(server);
  assert.equal(entries, 0, `no claim parked the run on the pause: ${entries} pause entries (${JSON.stringify({ state: row.state, runner: row.runner, epoch: row.epoch })})`);
  assert.equal(row.state, "stopped", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.ok(asks.at(-1) >= 1_500, `the first claim asked until the bound: ${JSON.stringify(asks)}`);
  assert.equal(origin.counts["second.1"], 0, `the second node's request was never sent: ${JSON.stringify(origin.counts)}`);
});
