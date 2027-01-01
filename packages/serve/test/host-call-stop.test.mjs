// A person's stop of a run with a host call still out waits for that call to settle, on every harness, for at most
// HOST_CALL_STOP_MS: a paid call (monid) told to stop reads its run back for what it used (STOP_READ_MS) and books that,
// so an end that let it go first would leave the call unbooked, absorbed with no receipt. A stop with no call out ends
// at once, and a call that ignores its abort is let go at the bound.
//
// Each harness through the runner and the adapter loop, as the conformance suite runs it, with monid's faux /winds-down:
// its stop taken, then read RUNNING for 12 s (past a 5 s grace and a 3 s cancel before it, inside monid's 15 s read) before it reads STOPPED at
// $0.001, what it used.
//
// These rows are nearly all waiting, so those of one kind wait side by side, each on its own program. A row has its own
// store, server and run, and its monid call names the row (monidLookup's `who`), so no row reads another's. Two things
// are the process's: how long /winds-down takes, set around the one group that needs it longer, and the claude-agent
// stand-in's sessions folder, so a group holds one claude-agent row. The groups, and the rows that say a stop ends at
// once, run one after the other.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { closeOpenSessions as closePi, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { closeOpenSessions as closeCodex, codexSpec, scriptedResponses as codexResponses } from "./conformance-codex.mjs";
import { claudeAgentSpec, closeOpenSessions as closeClaude } from "./conformance-claude-agent.mjs";
import { acpSpec, closeOpenSessions as closeAcp } from "./conformance-acp.mjs";
import { closeOpenSessions as closeOpenCode, openCodeSpec, scriptedResponses as openCodeResponses } from "./conformance-opencode.mjs";

const { HOST_CALL_STOP_MS } = await import("@parcha/agentrun-kernel");
const { STOP_READ_MS } = await import("../dist/monid.js");
const { STOP_SETTLE_MS } = await import("../dist/runner/loop.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { refusedMessagesOf } = await import("../dist/store-view.js");
const { genAiTracing } = await import("../dist/otel/tracer.js");
const { InMemorySpanExporter } = await import("@opentelemetry/sdk-trace");
const { monidForClaim } = await import("../dist/runner/monid-run.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { KEY, calls: monidCalls } = await import("./fixtures/faux-monid.mjs");
after(async () => {
  for (const close of [closePi, closeCodex, closeClaude, closeAcp, closeOpenCode]) await close().catch(() => {});
});

const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
const MONID_ENV = { AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_MONID: FAUX_MONID, MONID_API_KEY: KEY };
/** How long /winds-down reads RUNNING after its stop is taken (its fixture's default). */
const WIND_DOWN_MS = 12_000;
/** How many rows wait side by side: one for each program. */
const AT_ONCE = 5;
const ACP_MODE = { load: true, http: true, style: "goose", askMcp: true };
const HOSTS = {
  pi: (setup) => piAdapterSpec(setup),
  codex: (setup, options) => codexSpec(setup, options),
  "claude-agent": (setup) => claudeAgentSpec(setup),
  acp: (setup) => acpSpec(setup, ACP_MODE),
  opencode: (setup, options) => openCodeSpec(setup, options),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run-1 on `host` with the script `script` and the host tools `tools`, a person's stop sent once `ready()` holds. Its
 *  usage and paid-tools records at its end, its row, and the milliseconds from the stop to its end. With `exporter`, the
 *  claim's trace goes there (in memory; the endpoint only turns tracing on), and its spans come back once it has ended.
 *  With `waiting`, a person's message for the turn in flight alone is sent once `ready()` holds and the stop 2 s later:
 *  the reasons it was refused for come back too. */
async function stoppedRun(t, host, { script = [{ call: "lookup" }, { say: "done" }], tools, ready, options, exporter, waiting }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `agentrun-host-stop-${host}-`));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Stopped" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const spec = HOSTS[host]({ script, tools: tools(dir), hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } }, options);
  let traceEnded = false;
  const tracing = exporter && genAiTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" }, { exporter, log: () => {} }).then((tracer) => tracer && {
    content: tracer.content,
    flush: () => tracer.flush(),
    open: (opened) => {
      const run = tracer.open(opened);
      return { known: (facts) => run.known(facts), request: (model, route) => run.request(model, route), event: (event) => run.event(event), end: (why) => run.end(why).finally(() => { traceEnded = true; }) };
    },
  });
  const trace = { provider: "faux", serverAddress: "faux.invalid", model: "faux-1", routes: new Map(), agent: { id: "agent-1", name: "Stopped" } };
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), runCap: { capUsd: () => undefined, modelOf: () => undefined }, ...(tracing ? { trace } : {}) }), { restartLimit: MAX_RESTARTS, ...(tracing ? { tracing } : {}) });
  runner = startRunner({ store, createLoop: loop, name: "runner-a", leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 });
  const deadline = Date.now() + 90_000;
  let stoppedAt;
  for (;;) {
    const row = await server.runs.get("run-1");
    if (stoppedAt === undefined && (await ready())) {
      if (waiting) await server.command("run-1", { kind: "steer", body: { text: waiting, message_id: "m-waiting", reopens: false } }), await sleep(2_000);
      stoppedAt = Date.now();
      await sendCommand(server, "run-1", { kind: "stop", body: {} });
    }
    if (["ended", "stopped", "failed"].includes(row.state) && row.runner === null) {
      assert.ok(stoppedAt !== undefined, `the run ended before its stop: ${JSON.stringify(row)}`);
      const took = Date.now() - stoppedAt;
      if (tracing && (await tracing)) for (const until = Date.now() + 10_000; !traceEnded; await sleep(20)) if (Date.now() > until) throw new Error("the claim's trace never ended");
      const refused = refusedMessagesOf((await server.commands("run-1", 0)).filter((one) => one.refused !== null), (text) => text).map((one) => one.reason);
      return { row, took, refused, usage: await runUsageOverStore(server, "run-1"), records: await paidRecordsOf(store), spans: exporter?.getFinishedSpans() ?? [] };
    }
    if (Date.now() > deadline) throw new Error(`the run did not end: ${JSON.stringify(row)}`);
    await sleep(20);
  }
}

/** Run-1's paid-tools session's records (runner.request and runner.turn), as a reader of its journal sees them. */
async function paidRecordsOf(store) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    return (await sessions.keys()).includes("paid-tools") ? (await sessions.read("paid-tools")).map((record) => ({ kind: record.kind, data: record.data })) : [];
  } finally {
    await harness.close(ctx);
  }
}

/** A `lookup` tool that calls monid's `endpoint` (a faux one) about `who` and answers its words. */
const monidLookup = (endpoint, who) => (dir) => {
  const { tools: [monid] } = monidForClaim({ [`monid:faux${endpoint}`]: { description: "A run monid winds down.", input: { type: "object" }, usd: 0.003 } }, MONID_ENV, () => localWorkspace(dir));
  return { lookup: { name: "lookup", replaySafe: false, run: async (_args, signal) => (await monid.call({ body: { name: who } }, { signal, attempt: 0 })).text } };
};
/** Whether monid was asked to run the call about `who`. */
const monidAsked = (who) => monidCalls.some((call) => call.path === "/v1/run" && call.body.input.body.name === who);

test("the wait for a host call is longer than monid's read after a stop, and shorter than the loop's own bound on a stop", () => {
  assert.ok(STOP_READ_MS < HOST_CALL_STOP_MS, `monid reads its run back for ${STOP_READ_MS} ms after a stop, within the ${HOST_CALL_STOP_MS} ms a harness waits`);
  assert.ok(HOST_CALL_STOP_MS < STOP_SETTLE_MS, `a harness's wait (${HOST_CALL_STOP_MS} ms) ends inside the loop's bound on a stop (${STOP_SETTLE_MS} ms)`);
});

describe("a stop waits for a monid call to read its run back", { concurrency: AT_ONCE }, () => {
  for (const host of Object.keys(HOSTS)) {
    test(`${host}: a person's stop with a monid call out waits for the call to read its run back: booked once at monid's figure, absorbed nowhere`, { timeout: 120_000 }, async (t) => {
      const who = `${host}, read back`;
      const { took, usage, records } = await stoppedRun(t, host, { tools: monidLookup("/winds-down", who), ready: () => monidAsked(who) });
      const turns = records.filter((record) => record.kind === "runner.turn");
      assert.equal(turns.length, 1, `the call's settle was booked once, before the end: ${JSON.stringify(records)}`);
      assert.equal(turns[0].data.usd, 0.001, `at what monid read it used: ${JSON.stringify(turns[0].data)}`);
      assert.equal(usage.lines.find((line) => line.absorbed === "cut_unpriced"), undefined, `absorbed nowhere: ${JSON.stringify(usage.lines)}`);
      const line = usage.lines.find((one) => one.meter === "tools" && one.charged_by === "monid");
      assert.deepEqual([line?.usd, line?.billable], [0.001, true], JSON.stringify(usage.lines));
      assert.ok(took >= WIND_DOWN_MS - 500 && took < HOST_CALL_STOP_MS, `the end waited for the read back, within the bound: ${took} ms after the stop`);
    });
  }
});

/** A fetch answering the script that holds its first request open until its signal aborts: a model request out, no
 *  host call. `fetches` counts the requests. */
const heldFirst = (scripted, fetches) => async (url, init = {}) => {
  if (fetches.n++ === 0) await new Promise((_, refuse) => (init.signal?.aborted ? refuse(init.signal.reason) : init.signal?.addEventListener("abort", () => refuse(init.signal.reason), { once: true })));
  return scripted(url, init);
};

for (const [host, scripted] of [["codex", codexResponses], ["opencode", openCodeResponses]]) {
  test(`${host}: a person's stop with no host call out ends at once`, { timeout: 60_000 }, async (t) => {
    const fetches = { n: 0 };
    const script = [{ say: "done" }];
    const { took } = await stoppedRun(t, host, { script, tools: () => ({}), ready: () => fetches.n > 0, options: { fetch: heldFirst(scripted(script), fetches) } });
    assert.ok(took < 3_000, `ended ${took} ms after the stop`);
  });
}

/** A `lookup` tool that ignores its abort and never answers until the test ends; `out()` once it was called. */
function neverAnswers(t) {
  const gone = new AbortController();
  t.after(() => gone.abort());
  let runs = 0;
  const tools = () => ({ lookup: { name: "lookup", replaySafe: false, run: () => ((runs += 1), new Promise((resolve) => gone.signal.addEventListener("abort", () => resolve("never"), { once: true }))) } });
  return { tools, out: () => runs > 0, runs: () => runs };
}

describe("a stop lets a host call that ignores its abort go at the bound", { concurrency: AT_ONCE }, () => {
  for (const host of Object.keys(HOSTS)) {
    test(`${host}: a person's stop with a host call that ignores its abort lets the call go at the bound: the run ends stopped, nothing booked or absorbed`, { timeout: 90_000 }, async (t) => {
      const lookup = neverAnswers(t);
      const { took, row, usage, records } = await stoppedRun(t, host, { tools: lookup.tools, ready: lookup.out });
      assert.ok(took >= HOST_CALL_STOP_MS - 1_000 && took < HOST_CALL_STOP_MS + 1_000, `let go at the ${HOST_CALL_STOP_MS} ms bound: ${took} ms after the stop`);
      assert.equal(row.state, "stopped", `ended as stopped, not failed at the loop's ${STOP_SETTLE_MS} ms bound: ${row.summary}`);
      assert.deepEqual(usage.lines.filter((line) => line.meter === "tools" || line.absorbed), [], JSON.stringify(usage.lines));
      assert.deepEqual(records, []);
    });
  }

  // Codex takes a message into its turn once the calls in flight are in: one waiting for that never holds the stop's end.
  test("codex: a person's stop with a message waiting behind a host call that ignores its abort: the run ends stopped at the bound, the message refused once", { timeout: 90_000 }, async (t) => {
    const lookup = neverAnswers(t);
    const { took, row, refused } = await stoppedRun(t, "codex", { tools: lookup.tools, ready: lookup.out, waiting: "and one more thing" });
    assert.ok(took >= HOST_CALL_STOP_MS - 1_000 && took < HOST_CALL_STOP_MS + 1_000, `let go at the ${HOST_CALL_STOP_MS} ms bound: ${took} ms after the stop`);
    assert.equal(row.state, "stopped", row.summary);
    assert.deepEqual(refused, ["the run was stopped before this message was taken, so it did not run: send it again"]);
    assert.equal(lookup.runs(), 1);
  });

  test("pi: the call a person's stop let go ends its trace span interrupted, never as a tool error", { timeout: 90_000 }, async (t) => {
    const lookup = neverAnswers(t);
    const exporter = new InMemorySpanExporter();
    const { row, spans } = await stoppedRun(t, "pi", { tools: lookup.tools, ready: lookup.out, exporter });
    assert.equal(row.state, "stopped", row.summary);
    const calls = spans.filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
    assert.deepEqual(calls.map((span) => [span.name, span.attributes["error.type"]]), [["execute_tool lookup", "interrupted"]], "the stopped turn closed the call, with no end of its own");
  });

  test("opencode: the server's own stop with a host call that ignores its abort lets the call go at the bound, and the next runner resumes the turn with each model request booked once", { timeout: 150_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-host-stop-server-"));
    const server = await openSqliteStore({ dataDir: dir, role: "server" });
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    const runners = [];
    t.after(async () => {
      for (const runner of runners) await runner.close().catch(() => {});
      await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    });
    await server.agents.create({ id: "agent-1", name: "Stopped" }, { id: "rev-1", kind: "agentic", body: {} });
    await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
    const lookup = neverAnswers(t);
    const requests = [];
    /** Each session's close() settling, the drive's end included: when the first runner's let its call go. */
    const closed = [];
    const loopOn = () => {
      const spec = openCodeSpec({ script: [{ call: "lookup" }, { say: "done" }], tools: lookup.tools(dir), hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } }, { requests, price: () => 0.0001 });
      return createAdapterLoop(async (claim, run) => {
        const made = await spec(claim, run);
        const open = made.adapter.open;
        const adapter = { ...made.adapter, open: async (...args) => {
          const session = await open(...args);
          const close = session.close.bind(session);
          session.close = async () => { await close(); closed.push(Date.now()); };
          return session;
        } };
        return { ...made, adapter, runCap: { capUsd: () => undefined, modelOf: () => undefined } };
      }, { restartLimit: MAX_RESTARTS });
    };
    const start = (name) => {
      const runner = startRunner({ store, createLoop: loopOn(), name, leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 });
      runners.push(runner);
      return runner;
    };
    const first = start("runner-a");
    for (const until = Date.now() + 60_000; !lookup.out(); await sleep(20)) if (Date.now() > until) throw new Error("the call never went out");
    const stoppedAt = Date.now();
    await first.close();
    for (const until = Date.now() + 60_000; closed.length === 0; await sleep(20)) if (Date.now() > until) throw new Error("the stopped session never closed");
    const let_go = closed[0] - stoppedAt;
    assert.ok(let_go >= HOST_CALL_STOP_MS - 1_000 && let_go < HOST_CALL_STOP_MS + 1_500, `the stopped drive let its call go at the ${HOST_CALL_STOP_MS} ms bound: its session closed ${let_go} ms after the stop`);
    assert.equal((await server.runs.get("run-1")).state, "running", "the server's own stop leaves the run to the next runner");

    start("runner-b");
    let row;
    for (const until = Date.now() + 60_000; !(["ended", "stopped", "failed"].includes((row = await server.runs.get("run-1")).state) && row.runner === null); await sleep(20)) if (Date.now() > until) throw new Error(`the run did not end: ${JSON.stringify(row)}`);
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.equal(lookup.runs(), 1, "the resume reports the call, never runs it again");
    const usage = await runUsageOverStore(server, "run-1");
    const model = usage.lines.filter((line) => line.meter === "tokens");
    // The same fetch carries the harness's own reads of OpenCode's local server (no body): only the model requests count.
    const asked = requests.filter((body) => Array.isArray(body.input)).length;
    assert.ok(asked >= 2, `the call's request and the resumed turn's: ${asked}`);
    assert.equal(model.reduce((n, line) => n + (line.requests ?? 0), 0), asked, `each of the ${asked} model requests booked once across the resume: ${JSON.stringify(model)}`);
    assert.deepEqual(usage.lines.filter((line) => line.absorbed), [], JSON.stringify(usage.lines));
  });
});

describe("a stop with a monid call whose figure comes after its read", { concurrency: AT_ONCE }, () => {
  before(() => { process.env.AGENTRUN_TEST_FAUX_MONID_WIND_DOWN_MS = "25000"; });
  after(() => { delete process.env.AGENTRUN_TEST_FAUX_MONID_WIND_DOWN_MS; });
  for (const host of Object.keys(HOSTS)) {
    test(`${host}: a person's stop with a monid call whose figure comes after its read: absorbed once, never billable, and the run ends stopped`, { timeout: 120_000 }, async (t) => {
      const who = `${host}, after the read`;
      const { took, row, usage, records } = await stoppedRun(t, host, { tools: monidLookup("/winds-down", who), ready: () => monidAsked(who) });
      assert.equal(row.state, "stopped", row.summary);
      assert.ok(took < HOST_CALL_STOP_MS, `monid gave up its read at ${STOP_READ_MS} ms, inside the bound: ${took} ms after the stop`);
      const tools = usage.lines.filter((line) => line.meter === "tools");
      assert.deepEqual(tools.map((line) => [line.charged_by, line.usd, line.billable, line.absorbed]), [["monid", null, false, "cut_unpriced"]], JSON.stringify(usage.lines));
      assert.deepEqual(records.filter((record) => record.kind === "runner.turn").map((record) => record.data.usd ?? null), [null], JSON.stringify(records));
    });
  }
});
