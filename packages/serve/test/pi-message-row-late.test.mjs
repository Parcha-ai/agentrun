// A person's message that a turn of Pi's had, its row still untaken when that turn is over: the next claim takes the row as
// it is. Nothing is sent, and the run ends as it had. Only the message's id says so, never its words. Through the real
// store, runner and loop, against a stand-in model on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { model, PROGRAMS, RUN, SECOND, until, WORDS } from "./message-programs.mjs";
import { release, runsOfLoops, stores } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
after(closeOpenSessions);

const LEASE_MS = 10_000;

/** A run whose first answer makes the calls of `round`, its write never ending on the first runner. The messages of `had`
 *  are sent while it runs, those of `later` once that runner is lost and the next one goes on: that one's first read of
 *  the run's rows is done only once the run's end is written, or once `sent` requests are and the run has parked. Request n + 2 gets `then[n]`.
 *  `clients`: the run's session is one that clients attach to, none there now. `stopped`: the first runner's turn is stopped
 *  with the messages of `had` unread, so the first of them opens the next turn, which `then[0]` gives its call that never
 *  ends, and the others join that one. */
async function lateRow(t, { round, had = [], later = [], then = [], sent, clients = false, stopped = false }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "row-late-"));
  const opened = await stores({ runners: 2, t });
  const { server } = opened;
  const runners = [];
  const hung = [];
  const computers = { claimed: 0, released: 0 };
  const runs = runsOfLoops();
  // Before the clean-up, so that it closes first: a killed runner's run ends once the request it waits on is gone.
  const llm = await model(t, [round, ...then]);
  t.after(async () => {
    for (const letGo of hung) letGo();
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      await release(opened);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness: "pi", tools: ["read", "write", "ask_person"], toolSettings: { write: { permission: "allow" } } } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness: "pi", model: PROGRAMS.pi.model, max_cost_usd: 5 } });
  await server.flush?.();
  const recordOf = async () => (await journalRecords(server.readJournal(RUN), ctx)).entries;
  const startOne = (n, late) => {
    const store = opened.runners[n];
    if (late) {
      const plainRows = store.commands.bind(store);
      let held;
      store.commands = async (...args) => {
        const rows = await plainRows(...args);
        if (!rows.length || held) return rows;
        await (held = late());
        return plainRows(...args);
      };
    }
    const deps = {
      env: { [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 8192 }),
      computerForClaim: async () => {
        if (n > 0) computers.claimed += 1;
        return { release: async () => void (n > 0 && (computers.released += 1)) };
      },
    };
    const createLoop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === "pi" ? createAdapterLoop(async (claim, run) => {
      const plain = await PROGRAMS.pi.spec(given, run, deps, claim);
      const spec = clients ? { ...plain, attached: { held: () => false, used: () => {} } } : plain;
      if (n > 0) return sent ? spec : { ...spec, stopSettleMs: 3_000 };
      return { ...spec, session: { ...spec.session, tools: spec.session.tools.map((tool) => (tool.name === "write" ? { ...tool, call: (_, { signal }) => new Promise((resolve) => {
        hung.push(() => resolve({ text: "let go" }));
        if (stopped && hung.length === 1) signal.addEventListener("abort", hung[0]);
      }) } : tool)) } };
    }) : undefined) });
    runners.push(startRunner({ store, name: `runner-${n}`, leaseMs: LEASE_MS, renewEveryMs: 1_000, stopMarginMs: 2_000, createLoop: runs.of(createLoop) }));
  };
  const send = async (messages) => {
    const rows = [];
    for (const [id, text] of messages) rows.push((await sendCommand(server, RUN, { kind: "steer", body: { text, message_id: id } })).id);
    await server.flush?.();
    return rows;
  };
  // In pi's queue behind the call in flight, on the record: what its runner is lost with. `again`: a stop took the message
  // back once, so pi has it under a new id.
  const queued = async (rows, again = "") => {
    const { epoch, state } = await server.runs.get(RUN);
    const journal = server.journal({ runId: RUN, runner: "test-reader", epoch, until: 0, from: state });
    for (const row of rows) await until(async () => (await journal.submissionByRequest(ROOT_CONVERSATION_ID, `agentrun:command:${row}${again}`, ctx))?.status === "queued", `command ${row}${again} queued in pi`);
  };
  startOne(0);
  await until(() => llm.seen.length >= 1, "the first request");
  llm.go();
  await until(async () => hung.length > 0 && (!round.includes("ask-1") || (await runTimeline(server, RUN, ctx)).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person")), "the call running");
  const sentRows = await send(had);
  await queued(sentRows);
  if (stopped) {
    await sendCommand(server, RUN, { kind: "stop" });
    await until(() => hung.length === 2, "the first message's own turn, its call running");
    await queued(sentRows.slice(1), ":again");
  }
  const count = async (kind) => (await recordOf()).filter((one) => one.kind === kind).length;
  const [resumed, ended] = [await count("agentrun.run_resumed"), await count("agentrun.end")];
  runners[0].kill();
  // The lost claim runs out on the store's clock, as time would have it, with nothing written.
  opened.clock.skewMs += LEASE_MS;
  const goesOn = () => until(async () => (await count("agentrun.run_resumed")) > resumed, "the next runner goes on");
  startOne(1, had.length > 0 && (async () => {
    await goesOn();
    await send(later);
    await until(async () => (sent ? llm.seen.length === sent && (await server.runs.get(RUN)).state === "parked" : (await count("agentrun.end")) > ended), "the turn over");
  }));
  if (!had.length) {
    await goesOn();
    await send(later);
  }
  let last;
  let quiet = 0;
  await until(async () => {
    last = await server.runs.get(RUN);
    const now = last.state !== "running" && last.runner === null;
    quiet = now ? quiet || Date.now() : 0;
    return now && Date.now() - quiet >= 1_500;
  }, () => `at rest: ${JSON.stringify([last?.state, last?.summary, last?.runner, llm.seen.length])}`, 60_000);
  const record = await recordOf();
  const view = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  const rows = (await server.commands(RUN, 0)).map((row) => (row.refused ? `refused: ${row.refused}` : row.takenAt === null ? "untaken" : "taken"));
  // A run that waits has no cost of its own yet: its record's bookings are its figure.
  const cost = last.costUsd ?? record.filter((one) => one.kind === "runner.turn").reduce((sum, one) => sum + (one.data.usd ?? 0), 0);
  const times = (words) => llm.seen.map((body) => body.split(words).length - 1);
  t.diagnostic(JSON.stringify({ state: last.state, summary: last.summary, cost, sent: llm.seen.length, rows, words: times(WORDS), second: times(SECOND), pending: view.pending?.question, computers }));
  assert.equal(hung.length, stopped ? 2 : 1, "each call ran once");
  assert.equal(computers.released, computers.claimed, "the computer is let go");
  assert.equal(record.filter((one) => one.kind === "runner.request").length, llm.seen.length, "each request is on the record once");
  assert.ok(Math.abs(cost - 0.1 * llm.seen.filter((_, n) => then[n - 1] !== "fail").length) < 1e-9, `each answered request is booked once: ${cost}`);
  return { state: last.state, sent: llm.seen.length, rows, times, view, ends: record.filter((one) => one.kind === "agentrun.end").map((one) => [one.data.state, one.data.outcome, one.data.summary]) };
}

describe("pi: a message whose turn is over as its row comes", { concurrency: 2 }, () => {
  for (const [what, round] of [["an answer to the run's question", ["ask-1", "write-1"]], ["a message no question asked for", ["write-1"]]]) {
    test(`${what}: its row is taken, nothing is sent again, the run ends as it had`, { timeout: 120_000 }, async (t) => {
      const run = await lateRow(t, { round, had: [["m-1", WORDS]] });
      assert.deepEqual([run.state, run.sent, run.times(WORDS), run.rows], ["ended", 2, [0, 1], ["taken"]]);
      for (const end of run.ends) assert.deepEqual(end, run.ends[0], "it ends as it had");
    });
    test(`${what}, its turn failed: nothing is sent again, the run ends failed`, { timeout: 120_000 }, async (t) => {
      const run = await lateRow(t, { round, had: [["m-1", WORDS]], then: ["fail"] });
      assert.deepEqual([run.state, run.sent, run.times(WORDS)], ["failed", 2, [0, 1]]);
      assert.notEqual(run.rows[0], "untaken");
      assert.equal(run.ends.at(-1)[0], "failed");
    });
    test(`${what}, and one that no turn had: that one is the next turn`, { timeout: 120_000 }, async (t) => {
      const run = await lateRow(t, { round, had: [["m-1", WORDS]], later: [["m-2", SECOND]] });
      assert.deepEqual([run.state, run.sent, run.times(WORDS).at(-1), run.times(SECOND), run.rows], ["ended", 3, 1, [0, 0, 1], ["taken", "taken"]]);
    });
  }
  test("a client's message, its session one that clients attach to: its row is taken, nothing is sent again", { timeout: 120_000 }, async (t) => {
    const run = await lateRow(t, { round: ["write-1"], had: [["11111111-2222-4333-8444-555555555555", WORDS]], clients: true });
    assert.deepEqual([run.state, run.sent, run.times(WORDS), run.rows], ["ended", 2, [0, 1], ["taken"]]);
  });
  test("a client's message a stop took back, placed again in the next turn: its row is taken, nothing is sent again", { timeout: 120_000 }, async (t) => {
    const run = await lateRow(t, { round: ["write-1"], had: [["11111111-2222-4333-8444-555555555555", WORDS], ["22222222-2222-4333-8444-555555555555", SECOND]], then: [["write-2"]], clients: true, stopped: true });
    assert.deepEqual([run.state, run.sent, run.times(WORDS), run.times(SECOND), run.rows], ["ended", 3, [0, 1, 1], [0, 0, 1], ["taken", "taken", "taken"]]);
  });
  test("the same words sent again, no turn holding that message: the model gets it", { timeout: 120_000 }, async (t) => {
    const run = await lateRow(t, { round: ["ask-1", "write-1"], had: [["m-1", WORDS]], later: [["m-2", WORDS]] });
    assert.deepEqual([run.state, run.sent, run.times(WORDS), run.rows], ["ended", 3, [0, 1, 2], ["taken", "taken"]]);
  });
  test("only a message no turn had: the model gets it, once", { timeout: 120_000 }, async (t) => {
    const run = await lateRow(t, { round: ["ask-1", "write-1"], later: [["m-1", WORDS]] });
    assert.deepEqual([run.state, run.sent, run.times(WORDS), run.rows], ["ended", 2, [0, 1], ["taken"]]);
  });
  test("the turn that had the answer asked again: the run waits on the new question, the old answer answers nothing", { timeout: 120_000 }, async (t) => {
    const run = await lateRow(t, { round: ["ask-1", "write-1"], had: [["m-1", WORDS]], then: [["ask-2"]], sent: 2 });
    assert.deepEqual([run.state, run.sent, run.view.status, run.view.pending?.question, run.rows], ["parked", 2, "input_required", "Which ask-2?", ["taken"]]);
  });
});
