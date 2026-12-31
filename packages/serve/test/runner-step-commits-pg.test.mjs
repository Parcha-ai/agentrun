// A tool step's journal commits on Postgres: what each one waits for, and what a crash between them leaves. The real loop
// (startRunner over createDispatchLoop and the adapter spec pi really uses), the model a script, each claim's computer a
// sandbox over the run's folder whose processes run for real (fixtures/streaming-sandbox.mjs), the store Postgres.
//   - A tool step makes ~12 journal commits (the turn, the assistant's entry and tasks, pi's execute checkpoint, the
//     result, the generation task's moves, the request's marks). The store's contract (Store.flush, side-effects.ts) is
//     that a commit is the run's own at once and on the disk at the next flush, which comes before every call that must
//     not run twice and every model request: so a step's durable commits (each waiting for the WAL's fsync) are its
//     flushes, never its journal commits, as on SQLite's WAL at synchronous=NORMAL.
//   - A runner that dies after any one of a step's commits leaves every commit that returned in the store, and the next
//     claim ends the run with one answer, the tool run once.
// Postgres only (synchronous_commit is Postgres's; SQLite's commits already wait for no fsync): CI's serve-postgres job.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { release, runsOfLoops, stores, until } from "./runner-support.mjs";
import { postgresOnly, raw } from "./store-target.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { callsOf, journalRecords } = await import("../dist/runner/journal-reader.js");
const { runFolder } = await import("../dist/workspace/paths.js");
const { streamingSandbox } = await import("./fixtures/streaming-sandbox.mjs");
after(closeOpenSessions);

const PG = postgresOnly("synchronous_commit is Postgres's");
const FINAL = ["ended", "failed", "stopped"];
// A steady lease for the counting runs; a short one for the crashes, so the next claim comes in seconds.
const STEADY = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const SHORT = { leaseMs: 1_500, renewEveryMs: 250, stopMarginMs: 400, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const COMMAND = "echo ran >> count.txt";
const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

/**
 * A log of every transaction that writes a journal's namespace row (pi_metadata: one upsert per journal commit) or the
 * store's flush row (store_meta), with its `synchronous_commit` as the transaction ran it: a test-only trigger in the
 * test's schema. Returns a reader of the log: `[{ table, sync }]`, one per transaction, in order.
 */
async function logCommits(place) {
  const db = await raw(place);
  try {
    for (const sql of [
    "CREATE TABLE test_commit_log (n bigserial PRIMARY KEY, xid text NOT NULL, sync text NOT NULL, tbl text NOT NULL)",
    "CREATE FUNCTION test_commit_logged() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO test_commit_log (xid, sync, tbl) VALUES (pg_current_xact_id()::text, current_setting('synchronous_commit'), TG_TABLE_NAME); RETURN NULL; END $$",
    "CREATE TRIGGER test_commit_logged AFTER INSERT OR UPDATE ON pi_metadata FOR EACH STATEMENT EXECUTE FUNCTION test_commit_logged()",
    "CREATE TRIGGER test_commit_logged AFTER UPDATE ON store_meta FOR EACH STATEMENT EXECUTE FUNCTION test_commit_logged()",
    ]) await db.exec(sql);
  } finally {
    await db.close();
  }
  return async () => {
    const reader = await raw(place, { readOnly: true });
    const rows = await reader.all("SELECT xid, sync, tbl FROM test_commit_log ORDER BY n").finally(() => reader.close());
    const byXid = new Map();
    for (const row of rows) if (!byXid.has(row.xid)) byXid.set(row.xid, { table: row.tbl, sync: row.sync });
    return [...byXid.values()];
  };
}

/**
 * A store set for runs granted bash (agent-bash), `runners` runner stores, and the commit log. `run(id, { calls, wrap,
 * fetchOf })` makes run `id`, its model a script of `calls` bash calls then an answer, and gives its runners: `start(name,
 * store, timing)` starts one whose claims' computer is a sandbox over the run's folder; `wrap(journal, name)` stands
 * between a claim and its journal, `fetchOf(fetch, name)` wraps the script's fetch, each by the runner's name.
 */
async function setup(t, { runners = 1 } = {}) {
  const opened = await stores({ runners });
  const { server, file } = opened;
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-step-commits-"));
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
  const commits = await logCommits(file);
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
  return { ...opened, commits, run, killed, letGo };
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

/** The commits of run `id` of `calls` bash calls, on runner `name`, as the log counts them. */
async function countRun({ runners: [store], commits, run }, id, calls) {
  const before = (await commits()).length;
  const { start, ended, ran } = await run(id, { calls });
  const runner = start(`runner-${id}`, store, STEADY);
  const row = await ended();
  await runner.close();
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.equal(ran(), calls, "each call ran once");
  const log = (await commits()).slice(before);
  return {
    journal: log.filter((one) => one.table === "pi_metadata").length,
    durableJournal: log.filter((one) => one.table === "pi_metadata" && one.sync !== "off").length,
    flushes: log.filter((one) => one.table === "store_meta").length,
    durable: log.filter((one) => one.sync !== "off").length,
  };
}

test("on Postgres a tool step's journal commits wait for no fsync: its durable commits are its flushes, at most 2 per tool result", { ...PG, timeout: 180_000 }, async (t) => {
  const opened = await setup(t);
  // The step's own share: a run of four calls less a run of one, over the three steps between them (a run's start and
  // end make commits of their own, the same in both).
  const counted = { one: await countRun(opened, "run-one", 1), four: await countRun(opened, "run-four", 4) };
  const per = (key) => (counted.four[key] - counted.one[key]) / 3;
  const told = JSON.stringify({ ...counted, perToolResult: { journal: per("journal"), durable: per("durable"), flushes: per("flushes"), durableJournal: per("durableJournal") } });
  t.diagnostic(told);
  assert.ok(per("journal") >= 8, `a tool step still makes its journal commits, one at a time: ${told}`);
  assert.equal(per("durableJournal"), 0, `no journal commit of a tool step waits for the disk: ${told}`);
  assert.ok(per("durable") <= 2, `a tool step's durable commits are its flushes (before the call, before the next request): ${told}`);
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
    const runner = start("runner-reference", storeA, STEADY);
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
