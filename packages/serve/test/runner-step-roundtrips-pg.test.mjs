// A tool step's round trips to the store on Postgres, and what a crash between a step's commits leaves. The real loop
// (startRunner over createDispatchLoop and the adapter spec pi really uses), the model a script, each claim's computer a
// sandbox over the run's folder whose processes run for real (fixtures/streaming-sandbox.mjs), the store Postgres.
//   - On staging the store is a network hop away, so every round trip a step waits for is paid in latency: a step's
//     journal commits send their independent statements together (the fence's, the namespace read and the batch's checks
//     in one flight; its writes and the COMMIT in the next), so a tool step waits for a few dozen round trips, not ~190.
//     Counted at the wire: the runner's store goes through a TCP proxy that counts, per connection, each request sent
//     while none of that connection's earlier ones is unanswered (fixtures/round-trip-proxy.mjs).
//   - A runner that dies after any one of a step's commits leaves every commit that returned in the store, and the next
//     claim ends the run with one answer, the tool run once.
// Postgres only (the round trips are a network store's): CI's serve-postgres job.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { fakeClock, release, runsOfLoops, stores, until, within } from "./runner-support.mjs";
import { PG_URL, postgresOnly, raw } from "./store-target.mjs";

const { RUNNER_LOOPS, startRunner } = await import("../dist/runner/runner.js");
const { keepPresence } = await import("../dist/runner/presence.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { callsOf, journalRecords } = await import("../dist/runner/journal-reader.js");
const { runFolder } = await import("../dist/workspace/paths.js");
const { openPostgresStore } = await import("../dist/store/index.js");
const { streamingSandbox } = await import("./fixtures/streaming-sandbox.mjs");
const { roundTripProxy } = await import("./fixtures/round-trip-proxy.mjs");
after(closeOpenSessions);

const PG = postgresOnly("a tool step's round trips to a network store");
const FINAL = ["ended", "failed", "stopped"];
// The counting runs: no claim poll or command poll inside a run (the run is queued before the runner starts, and its
// first poll claims it), so what the runner's pool sends is the run's own work.
const QUIET = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 600_000, commandPollMs: 600_000, interruptBackoffMs: 20 };
// A short lease for the crashes, so the next claim comes in seconds.
const SHORT = { leaseMs: 1_500, renewEveryMs: 250, stopMarginMs: 400, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const COMMAND = "echo ran >> count.txt";
const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

/**
 * A store set for runs granted bash (agent-bash). `run(id, { calls, wrap, fetchOf })` makes run `id`, its model a script
 * of `calls` bash calls then an answer, and gives its runners: `start(name, store, timing)` starts one whose claims'
 * computer is a sandbox over the run's folder; `wrap(journal, name)` stands between a claim and its journal, `fetchOf(fetch,
 * name)` wraps the script's fetch, each by the runner's name.
 */
async function setup(t, { runners = 1 } = {}) {
  const opened = await stores({ runners });
  const { server } = opened;
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-step-roundtrips-"));
  const started = [];
  // Runners a test killed: dead, so never closed. Their runs end once what they wait on is let go.
  const killed = new Set();
  const runs = runsOfLoops();
  /** Fails what a killed runner's run waits on (its commits, its requests). */
  const letGo = [];
  t.after(async () => {
    // First, so that a runner that dies as it closes waits for nothing either.
    for (const fail of letGo) fail();
    for (const runner of started) if (!killed.has(runner)) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      await release({ server });
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-bash", name: "Bash" }, { id: "rev-bash", kind: "agentic", body: { instructions: "Run it, then say done.", tools: ["bash"] } });
  const run = async (id, { calls, wrap = (journal) => journal, fetchOf = (fetch) => fetch }) => {
    await server.runs.create({ id, agentId: "agent-bash", revisionId: "rev-bash" }, { body: { input: { content: "Go." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
    const folder = runFolder(dir, "agent-bash", id);
    mkdirSync(folder, { recursive: true });
    const requests = [];
    const origin = scriptedOrigin([...Array.from({ length: calls }, () => ({ call: "bash", args: { command: COMMAND } })), { say: "done" }], requests);
    const start = (name, store, timing) => {
      const route = {
        model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `not-a-secret-${"m"}` },
        fetch: fetchOf(origin, name), price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000,
      };
      const deps = {
        env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 3), routeOf: async () => route,
        computerForClaim: async () => streamingSandbox(folder),
      };
      // The runner's own journals (the ones it fences and hands its loops) through `wrap`.
      const seen = new Proxy(store, {
        get(target, key) {
          if (key === "journal") return (claim) => wrap(target.journal(claim), name);
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const runner = startRunner({ store: seen, name, ...timing, live: false, createLoop: runs.of(createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => createAdapterLoop((claim, row) => adapterRunSpecFromLaunch(given, row, deps, claim)) })) });
      started.push(runner);
      return runner;
    };
    const ended = () => until(async () => {
      const row = await server.runs.get(id);
      return FINAL.includes(row.state) && row.runner === null && row;
    }, `run ${id} ended and was released`, 60_000);
    const ran = () => lines(join(folder, "count.txt")).length;
    return { requests, start, ended, ran };
  };
  return { ...opened, run, killed, letGo };
}

/** `journal` with its commit replaced by `commit(original, ...args)`; every other member its own, bound to it (its class
 *  keeps private state). */
const withCommit = (journal, commit) => new Proxy(journal, {
  get(target, key) {
    if (key === "commit") return (...args) => commit((...given) => target.commit(...given), ...args);
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

/** Describe the first statement of a flight by its command and relation, omitting arguments and schema names. */
function firstStatement(type, sql) {
  const command = sql?.trimStart().match(/^[a-z]+\b/i)?.[0].toUpperCase();
  if (!command) return `wire ${type}`;
  if (command === "LISTEN") return "LISTEN <channel>";
  const shape = sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"/g, "?");
  const relation = /(?:\bFROM|\bINTO|^\s*UPDATE)\s+(?:[\w]+\.)?([a-z][\w]*)\b/i.exec(shape)?.[1];
  return relation ? `${command} ${relation}` : command;
}

function trafficSince(trace, before) {
  const roles = {};
  for (const [connection, statements] of trace) {
    const added = statements.slice(before.get(connection) ?? 0);
    if (added.length === 0) continue;
    const name = connection.app.split(":")[0] || "unnamed";
    const role = roles[name] ??= { trips: 0, firstStatements: {} };
    role.trips += added.length;
    for (const statement of added) role.firstStatements[statement] = (role.firstStatements[statement] ?? 0) + 1;
  }
  return roles;
}

/** Count the runner's work pool from start to close. Its listener and claim renewals have their own pools, and the
 *  fixture's direct store keeps its presence on the same schema away from the counting proxy. */
async function countRun({ run, schema, server }, proxy, trace, id, calls, beforeClose) {
  const { start, ended, ran } = await run(id, { calls });
  const store = await openPostgresStore({ url: proxy.url, schema, role: "runner", testClock: () => Date.now() });
  const name = `runner-${id}`;
  const presence = keepPresence(server.runners, name, null, { slots: RUNNER_LOOPS });
  try {
    const count = () => proxy.connections.filter(({ app }) => app === `agentrun-store:${schema}`).reduce((sum, connection) => sum + connection.trips, 0);
    const before = count();
    const tracedBefore = new Map([...trace].map(([connection, statements]) => [connection, statements.length]));
    // The final commit clears the row's runner before its answer reaches the loop. Closing in that gap
    // makes shutdown read commands for a still-active claim, adding a trip to just one of the two runs.
    const released = Promise.withResolvers();
    // As with claim and command polls, keep the independent five-second
    // search for parked resources out of both measurement windows. Otherwise
    // only the longer run can pay for a background SELECT unrelated to a step.
    const runner = start(name, store, { ...QUIET, presence, releasedTimeTimer: fakeClock(), onEvent(event) {
      if (event.type === "released" && event.runId === id) released.resolve(event.end);
    } });
    const [row, end] = await Promise.all([ended(), within(released.promise, `runner released ${id}`, 60_000)]);
    assert.equal(end, "ended");
    await beforeClose();
    assert.equal(runner.held().length, 0, "no claim still active when the counting runner closes");
    await runner.close();
    const trips = count() - before;
    assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
    assert.equal(ran(), calls, "each call ran once");
    return { trips, traffic: trafficSince(trace, tracedBefore) };
  } finally {
    await presence.close();
    await store.close();
  }
}

test("on Postgres a tool step waits for a few dozen store round trips, not one per statement", { ...PG, timeout: 180_000 }, async (t) => {
  const opened = await setup(t);
  const schema = opened.file.replace(/^pg:/, "");
  const listening = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  let reconnect = false;
  let listens = 0;
  const trace = new Map();
  const proxy = await roundTripProxy(t, PG_URL, {
    onReady(connection, close) {
      if (connection.app !== `agentrun-store-listen:${schema}` || !connection.log.at(-2)?.sql?.startsWith("LISTEN ")) return;
      listens++;
      if (reconnect && listens === 2) setImmediate(close);
      if (listens === 1) listening.resolve();
      if (listens === 3) reconnected.resolve();
    },
    onTrip(connection, type, sql) {
      let statements = trace.get(connection);
      if (!statements) trace.set(connection, statements = []);
      statements.push(firstStatement(type, sql));
    },
  });
  const waitForListen = (ack, what) => Promise.race([
    ack.promise,
    once(AbortSignal.timeout(15_000), "abort").then(() => assert.fail(`Postgres did not acknowledge ${what}`)),
  ]);
  // The step's own share: a run of four calls less a run of one, over the three steps between them (a run's start and
  // end make round trips of their own, the same in both).
  const one = await countRun({ ...opened, schema }, proxy, trace, "run-one", 1, () => waitForListen(listening, "the one-call LISTEN"));
  assert.equal(listens, 1, "the one-call runner subscribed once");
  reconnect = true;
  const four = await countRun({ ...opened, schema }, proxy, trace, "run-four", 4, () => waitForListen(reconnected, "the replacement LISTEN"));
  assert.equal(listens - 1, 2, "the four-call runner subscribed, then reconnected once");
  const perToolResult = (four.trips - one.trips) / 3;
  const told = JSON.stringify({ one: one.trips, four: four.trips, perToolResult });
  t.diagnostic(told);
  const traffic = JSON.stringify({ one: one.traffic, four: four.traffic });
  assert.ok(perToolResult > 0, `a tool step goes to the store: ${told}. Traffic: ${traffic}`);
  // ~190 once: each of a step's ~12 journal commits waited for each of its 11-25 statements in turn. Now 29: two per
  // journal commit, two per flush (the proof that the step's lazy commits held is read inside the flush, behind its BEGIN),
  // pi's entries read and the gate's settings read. 31 while that proof was a read of its own after the flush.
  assert.ok(perToolResult <= 29, `a tool step's round trips: ${told}. Traffic: ${traffic}`);
});

test("a runner that dies after any one of a tool step's journal commits leaves every commit that returned in the store, and the next claim ends the run with one answer, the call run once", { ...PG, timeout: 600_000 }, async (t) => {
  const { server, runners: [storeA, storeB], file, run, killed, letGo } = await setup(t, { runners: 2 });
  // Where the step's commits are: the journal commits made by the time each model request left, on a run no one stops.
  const reference = { commits: 0, atRequest: [] };
  {
    const wrap = (journal) => withCommit(journal, async (commit, ...args) => {
      const result = await commit(...args);
      reference.commits += 1;
      return result;
    });
    const fetchOf = (fetch) => async (...args) => (reference.atRequest.push(reference.commits), fetch(...args));
    const { start, ended } = await run("run-reference", { calls: 1, wrap, fetchOf });
    const runner = start("runner-reference", storeA, SHORT);
    assert.equal((await ended()).state, "ended");
    await runner.close();
  }
  const [first, second] = reference.atRequest;
  assert.ok(second - first >= 8, `the step makes its commits: ${JSON.stringify(reference)}`);
  const outcomes = [];
  for (let k = first + 1; k <= second; k += 1) {
    const id = `run-dies-${k - first}`;
    // runner-a's own: its commits counted, and once it dies, nothing of it goes on (its commits and requests hang, as a
    // dead process's never come, until the next claim has ended the run: then they fail, so its loops let go of what
    // they hold, and the claim it lost fences anything they try). runner-b's pass through.
    const a = { name: `a-${id}`, commits: 0, seq: 0, dead: false, kill: () => undefined };
    const hung = [];
    const never = () => (a.released ? Promise.reject(new Error(`${a.name} is dead`)) : new Promise((_, reject) => hung.push(reject)));
    const fail = () => {
      a.released = true;
      for (const reject of hung.splice(0)) reject(new Error(`${a.name} is dead`));
    };
    letGo.push(fail);
    const wrap = (journal, name) => (name !== a.name ? journal : withCommit(journal, async (commit, batches, receive, context) => {
      if (a.dead) return never();
      const result = await commit(batches, (index, seq) => ((a.seq = Math.max(a.seq, Number(seq))), receive(index, seq)), context);
      a.commits += 1;
      if (a.dead) return never();
      if (a.commits === k) {
        // The process dies here, where it stands: this commit returned; nothing after it is made.
        a.dead = true;
        a.kill();
        return never();
      }
      return result;
    }));
    const fetchOf = (fetch, name) => async (...args) => (name === a.name && a.dead ? never() : fetch(...args));
    const { requests, start, ended, ran } = await run(id, { calls: 1, wrap, fetchOf });
    const runnerA = start(a.name, storeA, SHORT);
    a.kill = () => {
      killed.add(runnerA);
      runnerA.kill();
    };
    await until(() => a.dead, `${a.name} died after commit ${k}`, 30_000);
    // Every commit that returned before the death is the store's: the namespace's next seq is past the last one.
    const db = await raw(file, { readOnly: true });
    const metadata = await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", id).finally(() => db.close());
    assert.equal(Number(metadata.next_seq), a.seq + 1, `${id}: the store holds every commit that returned (last seq ${a.seq})`);
    const ranBefore = ran();
    // The next claim, once runner-a's lease lapses.
    const runnerB = start(`b-${id}`, storeB, SHORT);
    const row = await ended();
    await runnerB.close();
    fail();
    assert.equal(row.state, "ended", JSON.stringify({ id, state: row.state, summary: row.summary }));
    const records = await journalRecords(server.journal({ runId: id, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
    const calls = callsOf(records).map((call) => call.status);
    assert.equal(calls.length, 1, `${id}: ${JSON.stringify(calls)}`);
    // The recovery rule: a call never runs twice. One whose intent (pi's execute checkpoint) was in the journal when its
    // runner died ends interrupted and is never run by the next claim; one with none yet is run there, once; one whose
    // result was in, done.
    assert.ok(ran() <= 1, `${id}: the call ran at most once (${ran()})`);
    if (calls[0] === "interrupted") assert.equal(ran(), ranBefore, `${id}: an interrupted call is not run again by the next claim`);
    else assert.deepEqual([calls[0], ran()], ["done", 1], `${id}: a call that is not interrupted is done, run once`);
    outcomes.push({ k: k - first, seq: a.seq, ranBefore, call: calls[0], requests: requests.length });
  }
  t.diagnostic(`outcomes: ${JSON.stringify(outcomes)}`);
});
