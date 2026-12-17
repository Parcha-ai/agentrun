// A run's process that dies while its runner closes (the machine stopping: a runtime that signals every process in the
// container, not only the runner) is handed back for the next claim to resume, as a run its close stopped is: its
// attempt cut "drain", the run left running with no runner, and no death counted on it (run_attempts.died). It never
// ends the run failed. A process that dies while its runner goes on is the run's own death: handed back under the turn's
// death budget (cut retry, its death counted), and past that budget it ends the run failed.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { raw } from "./store-target.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { stopEnd } = await import("../dist/runner/loop-contract.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

const RUN = "run-1";

const until = async (done, what, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** A run's process that writes its pid to the file its one argument names and then waits, reading its channel and never
 *  answering its loop's start: a turn in flight, until something kills it. */
const WAITS = `const fs = require("node:fs"); const net = require("node:net"); new net.Socket({ fd: 3, readable: true, writable: false }).resume(); new net.Socket({ fd: 4, readable: true, writable: true }).resume(); fs.writeFileSync(process.argv.at(-1), String(process.pid));`;

/** A runner on a store of its own with one run queued, its runs each in a process running WAITS. `unheard`: the runner
 *  hears no command written (a store in another process) and its command poll's tick never comes, so a row sent is
 *  handed on by no delivery: only a read of the close's own finds it. */
async function runnerWithRun(t, extra = {}, childExtra = {}, { unheard = false, seed, before } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "drain-gone-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const events = [];
  const pidFile = join(dir, "pid");
  let runner;
  t.after(async () => {
    if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch {}
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Waits" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: [] } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi" } });
  await server.flush?.();
  // `before`: what happened to the run before this runner claims it, on the runner's store.
  await before?.(store);
  const deps = { env: { PATH: process.env.PATH, TMPDIR: dir }, data: dir, journal: (claim) => store.journal(claim), store, log: () => {} };
  const loops = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, subreaper: false, ...childExtra, argv: [process.execPath, "-e", WAITS, pidFile] });
  // `seed`: written to the claim's journal before its loop starts, as the run's process would have booked it.
  const createLoop = seed ? (...args) => {
    const loop = loops(...args);
    return new Proxy(loop, { get: (target, key) => (key === "start" ? async (claim, ...rest) => (await seed(store.journal(claim), claim), target.start(claim, ...rest)) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  } : loops;
  const watched = (listen) => store.watchCommands((event) => (event.what === "written" ? undefined : listen(event)));
  const claiming = unheard ? new Proxy(store, { get: (target, key) => (key === "watchCommands" ? watched : typeof target[key] === "function" ? target[key].bind(target) : target[key]) }) : store;
  runner = startRunner({ store: claiming, name: "runner-a", live: false, ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 5_000, createLoop, onEvent: (event) => events.push(event), ...extra, ...(unheard ? { commandPollMs: 600_000 } : {}) });
  const pid = await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")), "the run's process started");
  return { server, runner, pid, events, dir };
}

/** Each attempt's death (run_attempts.died), by epoch, as the store keeps it. */
async function deathsIn(dir) {
  const db = await raw(join(dir, "store.sqlite"), { readOnly: true, timeout: 10_000 });
  try {
    return (await db.all("SELECT died FROM run_attempts WHERE run_id = ? ORDER BY epoch", RUN)).map((row) => row.died);
  } finally {
    await db.close();
  }
}

const handedBack = (events) => events.filter((event) => event.type === "handed-back").map((event) => event.cause);

test("a run's process killed (SIGTERM) during its runner's drain is handed back, cut drain, and the drain ends with it: never failed", { timeout: 60_000 }, async (t) => {
  const { server, runner, pid, events, dir } = await runnerWithRun(t, { drainMs: 20_000 });
  const from = Date.now();
  const closing = runner.close();
  // The machine stopping: the runtime signals the run's process beside its runner.
  process.kill(pid, "SIGTERM");
  await closing;
  assert.ok(Date.now() - from < 10_000, "the drain ended when the run's process died, not at its bound");
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null], `handed back still running: ${JSON.stringify({ state: row.state, error: row.error ?? row.summary })}`);
  assert.deepEqual(handedBack(events), ["drain"]);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((one) => [one.runner, one.attempt, one.cut]), [["runner-a", 1, "drain"]]);
  assert.deepEqual(await deathsIn(dir), [null], "the close's, counted as no death of the run's");
});

test("a run's process killed just before its runner's close begins (the runner's own signal handled a moment later) is handed back too", { timeout: 60_000 }, async (t) => {
  const { server, runner, pid, events } = await runnerWithRun(t, { drainMs: 20_000 });
  process.kill(pid, "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await runner.close();
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null], `handed back still running: ${JSON.stringify({ state: row.state, error: row.error ?? row.summary })}`);
  assert.deepEqual(handedBack(events), ["drain"]);
});

test("a run's process that dies while its runner goes on is the run's own death: handed back cut retry with the death counted, and resumed", { timeout: 60_000 }, async (t) => {
  const { server, runner, pid, events, dir } = await runnerWithRun(t, { drainMs: 20_000 });
  process.kill(pid, "SIGTERM");
  const attempts = await until(async () => {
    const now = await server.runAttempts.forRun(RUN);
    return now.length >= 2 && now;
  }, "the run claimed again");
  assert.deepEqual(attempts.slice(0, 2).map((one) => [one.attempt, one.cut]), [[1, "retry"], [2, null]]);
  assert.deepEqual((await deathsIn(dir)).slice(0, 2), ["signal", null], "its death counted on the attempt it ended");
  assert.deepEqual(handedBack(events), ["interrupted"]);
  assert.equal((await server.runs.get(RUN)).state, "running");
  // Its resumed process, stopped with its runner as a machine's stop would: the close's, so the drain ends with it.
  const again = await until(() => {
    const now = existsSync(join(dir, "pid")) && Number(readFileSync(join(dir, "pid"), "utf8"));
    return now && now !== pid && now;
  }, "the resumed process started");
  const closing = runner.close();
  process.kill(again, "SIGTERM");
  await closing;
  assert.deepEqual(handedBack(events), ["interrupted", "drain"]);
});

test("a run's process that dies while its runner goes on, past the turn's death budget, ends the run failed in words that name its death", { timeout: 60_000 }, async (t) => {
  const { server, pid, events } = await runnerWithRun(t, {}, { deathResumes: 0 });
  process.kill(pid, "SIGTERM");
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state !== "running" && now;
  }, "the run ended");
  assert.equal(row.state, "failed");
  assert.match(JSON.stringify(row), /the run's process died once in this turn, the last by a signal: the run's process was killed by SIGTERM/);
  assert.deepEqual(handedBack(events), []);
});

test("a run's process that dies past the turn's death budget while its runner closes is the close's too: handed back cut drain, never failed", { timeout: 60_000 }, async (t) => {
  const { server, runner, pid, events, dir } = await runnerWithRun(t, { drainMs: 20_000 }, { deathResumes: 0 });
  const closing = runner.close();
  process.kill(pid, "SIGTERM");
  await closing;
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null], `handed back still running: ${JSON.stringify({ state: row.state, error: row.error ?? row.summary })}`);
  assert.deepEqual(handedBack(events), ["drain"]);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((one) => one.cut), ["drain"]);
  assert.deepEqual(await deathsIn(dir), [null], "counted as no death of the run's");
});

// A person's stop or cancel sent before the close that no delivery has handed on, when the run's process dies of the
// machine's stop under the turn's death budget (its loop's end `died`, `byStop`): the close's read finds it
// (runner.ts closesUnder) and the run ends stopped on it at that close. Its row is taken, one end is written, the death
// is counted on no attempt and the attempt is cut no retry: never handed back for the next claim to start again.
for (const [kind, order] of [["stop", "close, then the signal"], ["stop", "the signal, then the close"], ["cancel", "close, then the signal"]]) {
  test(`a ${kind} no delivery handed on, when a run's process dies of the machine's stop (${order}) under the death budget, ends the run at that close: never handed back`, { timeout: 60_000 }, async (t) => {
    const { server, runner, pid, events, dir } = await runnerWithRun(t, { drainMs: 20_000 }, {}, { unheard: true });
    const sent = await sendCommand(server, RUN, { kind });
    if (order.startsWith("close")) {
      const closing = runner.close();
      process.kill(pid, "SIGTERM");
      await closing;
    } else {
      process.kill(pid, "SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 300));
      await runner.close();
    }
    const row = await server.runs.get(RUN);
    const ended = stopEnd(kind === "cancel");
    assert.deepEqual([row.state, row.outcome, row.summary, row.runner], [ended.state, ended.outcome, ended.summary, null], `the ${kind} ends the run at the close: ${JSON.stringify(row)}`);
    const taken = (await server.commands(RUN, 0)).find((one) => one.id === sent.id);
    assert.ok(taken.takenAt !== null && taken.refused === null, `its row is taken by the end: ${JSON.stringify(taken)}`);
    const ends = (await journalEntries(server.readJournal(RUN), BACKGROUND_CONTEXT)).filter((entry) => entry.kind === KINDS.end);
    assert.equal(ends.length, 1, "its end is written once");
    assert.deepEqual(handedBack(events), [], "never handed back");
    assert.deepEqual((await server.runAttempts.forRun(RUN)).map((one) => one.cut ?? null), [null], "its attempt is cut no retry");
    assert.deepEqual(await deathsIn(dir), [null], "the machine's stop counted as no death of the run's");
  });
}

// The same stop or cancel, when the run's process had booked a request ($0.03) and had another out at its death, held at
// $0.50: the end at the close books the cut request once, at its hold, and keeps the run's booking as its cost
// (runner.ts bookedOf), as every end with no loop does. No next claim runs to book it, and a cost an earlier end left on
// the row (a run reopened by a follow-up) is never its final cost.
const { commitWrites } = await import("@earendil-works/pi-durable/testing");
const HARNESS_SESSION = "harness";
/** Appends, under the claim that holds `journal`, a request answered at `usd` for each of `answered`, then one sent and
 *  never answered, held at `heldUsd`: the run's conversations and its session first, when `fresh`. */
async function book(journal, { fresh, session, from, answered = [], heldUsd }) {
  const writes = [];
  const id = session ?? (await journal.mintId());
  if (fresh) writes.push({ type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id } }, { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.session.key", data: { key: HARNESS_SESSION, conversation: id } } });
  let turn = from;
  for (const usd of answered) {
    turn += 1;
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: id, kind: "runner.request", data: { turn, model: "m", heldUsd: usd } } });
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: id, kind: "runner.turn", data: { turn, usd, bookedUsd: usd, tableUsd: usd, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, rule: "answered" } } });
  }
  if (heldUsd !== undefined) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: id, kind: "runner.request", data: { turn: turn + 1, model: "m", heldUsd } } });
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  return id;
}

/** The run's runner.turn records, by turn, as its journal keeps them. */
const bookingsOf = async (server) => (await journalEntries(server.readJournal(RUN), BACKGROUND_CONTEXT)).filter((entry) => entry.kind === "runner.turn").map((entry) => [entry.data.turn, entry.data.rule ?? null]);

for (const kind of ["stop", "cancel"]) {
  test(`a ${kind} no delivery handed on, when a run's process that booked a request and had another out dies of the machine's stop, ends the run at that close: the cut request booked once, at its hold, and the run's booking its cost`, { timeout: 60_000 }, async (t) => {
    const seed = (journal) => book(journal, { fresh: true, from: 0, answered: [0.03], heldUsd: 0.5 });
    const { server, runner, pid, events } = await runnerWithRun(t, { drainMs: 20_000 }, {}, { unheard: true, seed });
    await sendCommand(server, RUN, { kind });
    const closing = runner.close();
    process.kill(pid, "SIGTERM");
    await closing;
    const row = await server.runs.get(RUN);
    const ended = stopEnd(kind === "cancel");
    assert.deepEqual([row.state, row.outcome], [ended.state, ended.outcome], `the ${kind} ends the run at the close: ${JSON.stringify(row)}`);
    assert.deepEqual(await bookingsOf(server), [[1, "answered"], [2, "cut"]], "the request out at the death booked once, cut");
    assert.deepEqual([row.costUsd, row.costAtMostUsd], [null, 0.53], `its cost is what it booked, the cut request at its hold: at most $0.53: ${JSON.stringify(row)}`);
    assert.deepEqual(handedBack(events), [], "never handed back");
  });
}

test("a run a follow-up reopened, stopped at a close when its process dies of the machine's stop, ends with its whole booking as its cost, never the cost its earlier end left", { timeout: 60_000 }, async (t) => {
  let session;
  let steer;
  let runnerStore;
  const before = async (store) => {
    runnerStore = store;
    // Its first turn: $0.25 booked, ended with that cost, then reopened by a person's follow-up.
    const claim = await store.claim(RUN, "runner-0", { leaseMs: 30_000 });
    session = await book(store.journal(claim), { fresh: true, from: 0, answered: [0.25] });
    await store.runs.update(claim, { state: "ended", summary: "The first answer.", costUsd: 0.25 });
    steer = await store.runs.reopen(RUN, { kind: "steer", body: { text: "And one more thing." } });
    await store.flush?.();
  };
  // Its second turn takes the follow-up, as its loop would, and books under the new claim.
  const seed = async (journal, claim) => {
    await runnerStore.take(claim, steer.id);
    await book(journal, { session, from: 1, answered: [0.03], heldUsd: 0.5 });
  };
  const { server, runner, pid, events } = await runnerWithRun(t, { drainMs: 20_000 }, {}, { unheard: true, seed, before });
  await sendCommand(server, RUN, { kind: "stop" });
  const closing = runner.close();
  process.kill(pid, "SIGTERM");
  await closing;
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.outcome], ["stopped", "stopped"], `the stop ends the run at the close: ${JSON.stringify(row)}`);
  assert.deepEqual(await bookingsOf(server), [[1, "answered"], [2, "answered"], [3, "cut"]], "each request booked once");
  assert.deepEqual([row.costUsd, row.costAtMostUsd], [null, 0.78], `its cost is its whole booking, never the earlier end's $0.25: ${JSON.stringify(row)}`);
  assert.deepEqual(handedBack(events), [], "never handed back");
});

test("a run's process gone whose loop throws only after the drain's bound has stopped it for the shutdown (its cleanup outlasting the drain) is handed back too", { timeout: 60_000 }, async (t) => {
  const { RunProcessGone } = await import("../dist/runner/loop-contract.js");
  const { queue, STEADY_LEASE, stores } = await import("./runner-support.mjs");
  const { server, runners: [store] } = await stores();
  await queue(server, RUN);
  const events = [];
  const stops = [];
  let started;
  const begun = new Promise((resolve) => (started = resolve));
  let die;
  const gone = new Promise((resolve) => (die = resolve));
  // The process host's order: the process dies, its cleanup runs, and only then does start() throw; the close's stop for
  // the shutdown lands while the cleanup runs.
  const createLoop = () => ({
    async start() {
      started();
      await gone;
      throw new RunProcessGone("the run's process ended with its run: it broke its channel: the channel's socket closed");
    },
    async command() {
      return { taken: true };
    },
    async stop(reason) {
      stops.push(reason.kind);
    },
  });
  const runner = startRunner({ store, createLoop, name: "runner-a", live: false, ...STEADY_LEASE, pollMs: 25, commandPollMs: 20, drainMs: 50, onEvent: (event) => events.push(event) });
  t.after(() => runner.close());
  await begun;
  const closing = runner.close();
  await until(() => stops.includes("shutdown"), "the drain's bound stopped the loop for the shutdown");
  die();
  await closing;
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null], `handed back still running: ${JSON.stringify({ state: row.state, error: row.error ?? row.summary })}`);
  assert.deepEqual(handedBack(events), ["drain"]);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((one) => one.cut), ["drain"]);
});
