// The end-of-run step, the end's patch and harnessReady on pi through the adapter loop (runner/adapter-loop.ts): the
// pi loop's cases (runner-end-of-run on the cutover base) on the one loop. The step (loop-contract.ts EndOfRunTurn) is
// asked once after the job's answer and before the end, the rows it returns landing in the end commit's one transaction, a lost claim writing no end and the next claim asking again; the
// end's patch (outcome, cost, metrics) rides in the end's commit; a mark committed through harnessReady's commit is
// fenced with the run's. On a real store and runner, the model a scripted origin behind pi's session proxy.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openSqliteStore } from "../dist/store/index.js";
import { startRunner } from "../dist/runner/runner.js";
import { reflectRequestId } from "../dist/runner/end-of-run.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { END_PATCH_MS } from "../dist/runner/loop.js";
import { fakeClock } from "./runner-support.mjs";
import { closeOpenSessions, openSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
/** A lease no stall of a loaded machine outlasts, for every case (none's point is the lease: a lost claim is the runner's
 *  close). On a short lease a stall of the box longer than it lets the claim lapse unrenewed, the runner takes the run
 *  back, and a step or a replay-safe tool runs again (a mark written twice, a step asked twice). */
const STEADY = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const WAIT_MS = 15_000;
const told = (marker) => ({ table: "channel_told", row: { channel: "learning:test", marker } });
after(closeOpenSessions);

async function setup(t, timing = STEADY) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-adapter-end-of-run-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const runners = [];
  const stores = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores) await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Reflects" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const start = async (createLoop, name) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const runner = startRunner({ store, createLoop, name, ...timing });
    runners.push(runner);
    return runner;
  };
  const until = async (test, what) => {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const row = await server.runs.get("run-1");
      if (test(row)) return row;
      if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(row)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const read = (sql, ...args) => {
    const db = new DatabaseSync(join(dir, "store.sqlite"), { readOnly: true });
    try {
      return db.prepare(sql).all(...args).map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  const toldRows = () => read("SELECT channel, run_id, marker FROM channel_told ORDER BY marker");
  const entriesOf = (kind) => read("SELECT COUNT(*) AS n FROM pi_entries WHERE run_id = ? AND json_extract(record, '$.kind') = ?", "run-1", kind)[0].n;
  const endEntries = () => entriesOf("agentrun.end");
  /** Each end entry of the run, its data. */
  const endsOf = () => read("SELECT json_extract(record, '$.data') AS data FROM pi_entries WHERE run_id = ? AND json_extract(record, '$.kind') = 'agentrun.end'", "run-1").map((row) => JSON.parse(row.data));
  /** The job's ends kept for the run's look-back (KINDS.jobEnd), oldest first. */
  const jobEndsOf = () => read("SELECT json_extract(record, '$.data') AS data FROM pi_entries WHERE run_id = ? AND json_extract(record, '$.kind') = 'agentrun.end-of-run.job'", "run-1").map((row) => JSON.parse(row.data));
  /** The run's command rows: kind, taken or not, and why refused. */
  const commandsOf = () => read("SELECT kind, taken_at IS NOT NULL AS taken, refused FROM commands WHERE run_id = ? AND kind <> 'closing' ORDER BY id", "run-1");
  const openRootInput = () => read(`SELECT request_id, status FROM pi_submissions
    WHERE run_id = ? AND conversation_id = ? AND status IN ('queued', 'placed') AND json_extract(record, '$.type') = 'input'
    ORDER BY id DESC LIMIT 1`, "run-1", Number(ROOT_CONVERSATION_ID))[0];
  return { server, start, until, toldRows, endEntries, entriesOf, endsOf, jobEndsOf, openRootInput, commandsOf };
}

/** The adapter loop on `spec`, its spec naming the run's agent and carrying `extra` (endPatch, harnessReady) and the
 *  end-of-run step `step.endOfRun` (a spec is where a run's step comes from), its deps given `journal(deps)`'s journal. */
const loopWith = (spec, extra = {}, step = {}, journal) => {
  const inner = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), agentId: "agent-1", ...(step.endOfRun ? { endOfRun: step.endOfRun } : {}), ...extra }));
  return (deps) => inner({ ...deps, ...(journal ? { journal: journal(deps) } : {}) });
};

/** A tool that runs until its call is aborted, telling the test when it started. */
function heldTool() {
  let started;
  const running = new Promise((resolve) => (started = resolve));
  const tool = { name: "slow", replaySafe: true, ask: false, run: (_args, signal) => (started(), new Promise((resolve) => signal.addEventListener("abort", () => resolve("cut"), { once: true }))) };
  return { tool, running };
}

test("pi through the adapter: the end-of-run step is asked once, after the job answered and before the end, with the turn's answer", async (t) => {
  const { start, until, endEntries } = await setup(t);
  const calls = [];
  const endOfRun = async (input) => {
    const answer = await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    calls.push({ runId: input.runId, agentId: input.agentId, outcome: input.outcome, answer });
    return undefined;
  };
  await start(loopWith(piAdapterSpec({ script: [{ say: "the job's answer" }, { say: "a note" }], tools: {}, hooks: quiet }), {}, { endOfRun }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  assert.deepEqual(calls, [{ runId: "run-1", agentId: "agent-1", outcome: "completed", answer: { ended: true, answer: "a note" } }], "asked once, with the turn's answer");
  assert.equal(endEntries(), 1, "one end, written after the step");
});

test("pi through the adapter: the rows the end-of-run step returns land with the end, in its one commit", async (t) => {
  const { start, until, toldRows } = await setup(t);
  const endOfRun = async (input) => {
    await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    return { also: [told("proposed")] };
  };
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { say: "a note" }], tools: {}, hooks: quiet }), {}, { endOfRun }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  assert.deepEqual(toldRows(), [{ channel: "learning:test", run_id: "run-1", marker: "proposed" }], "the step's row is stored with the end");
});

const FLOW = JSON.stringify({ v: 2, name: "find-policies", schemas: {}, root: { node: "chain", steps: [] } });
const BLOCK = `\`\`\`\`workflow find-policies\n---\ndescription: Find a store's refund policy\n---\n${FLOW}\n\`\`\`\``;
/** The learning hook over fake reads: a compile due, checks that refuse the drafts `refusals` lists first, and a commit
 *  that lands (`committed`, each merge asked for). */
async function compilingHook(committed, refusals = []) {
  const { createReflectHook } = await import("../dist/runner/reflect-hook.js");
  return createReflectHook({
    facts: async (runId) => ({ learns: runId === "run-1", costUsd: 0 }),
    feedback: async () => [],
    correctionRefused: async () => [],
    compileFacts: async () => ({ mode: "new", reference: "REF", traces: [], tools: [], judges: false }),
    checkDraft: async ({ draft }) => refusals.length ? { errors: [refusals.shift()] } : { errors: [], kept: { name: draft.name, files: [{ path: "workflows/find-policies/workflow.json", text: FLOW }] }, digest: "d1" },
    commit: async (input) => (committed.push(input), { ok: true, commit: "c1" }),
  });
}

test("pi through the adapter: the learning hook commits the compiled draft and keeps its learning with the end", async (t) => {
  const { server, start, until } = await setup(t);
  const committed = [];
  const hook = await compilingHook(committed);
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { say: BLOCK }], tools: {}, hooks: quiet }), {}, { endOfRun: hook }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  const kept = await server.learning.proposal("run-1");
  assert.equal(kept?.proposal?.state, "merged", JSON.stringify(kept?.proposal));
  assert.deepEqual(kept.proposal.workflows, [{ file: "workflows/find-policies/workflow.json", name: "find-policies" }]);
  assert.deepEqual(committed.map(({ runId, draft }) => [runId, draft?.name]), [["run-1", "find-policies"]], "one merge, by the run");
});

test("pi through the adapter: the end-of-run step's re-ask (again) is its own request in the same session: the model answers it anew", async (t) => {
  const { start, until } = await setup(t);
  const answers = [];
  const requests = [];
  const endOfRun = async (input) => {
    answers.push(await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 }));
    answers.push(await input.ask("Give the whole answer again in the format.", { origin: "reflect", deadlineMs: 10_000, again: true }));
    return undefined;
  };
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { say: "a note" }, { say: "the note again" }], tools: {}, hooks: quiet }, { requests }), {}, { endOfRun }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  assert.deepEqual(answers, [{ ended: true, answer: "a note" }, { ended: true, answer: "the note again" }], "the re-ask's answer is the model's second, never the first again");
  assert.equal(requests.length, 3, "three model requests: the job's, the turn's, the re-ask's");
  assert.match(JSON.stringify(requests[2].messages), /a note/, "the re-ask is in the same session: its request carries the first answer");
});

test("pi through the adapter: the learning hook asks again once when the checks refuse the draft, and commits the fixed one", async (t) => {
  const { server, start, until } = await setup(t);
  const committed = [];
  const hook = await compilingHook(committed, ["workflows/find-policies/workflow.json: its dry run failed"]);
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { say: BLOCK }, { say: BLOCK }], tools: {}, hooks: quiet }), {}, { endOfRun: hook }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  const kept = await server.learning.proposal("run-1");
  assert.equal(kept?.proposal?.state, "merged", JSON.stringify(kept?.proposal));
  assert.deepEqual(kept.proposal.compiled.attempts.map((attempt) => attempt.ok), [false, true], "every attempt recorded");
  assert.equal(committed.length, 1, "the fixed draft is committed once");
});

/** A journal that refuses the commit that writes the run's end, and every one after it: an end whose commit is fenced.
 *  `refused` counts the end commits it refused. */
function refusingTheEnd(journal, refused = { ends: 0 }) {
  let refusing = false;
  return new Proxy(journal, {
    get(target, key, receiver) {
      if (key === "commit") {
        return async (batches, receive, context) => {
          const isEnd = batches.some((batch) => batch.some((write) => write.type === "entry" && write.value.kind === "agentrun.end"));
          if (isEnd) refusing = true;
          if (refusing) {
            if (isEnd) refused.ends += 1;
            throw new Error("the store refused the end's commit");
          }
          return target.commit(batches, receive, context);
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("pi through the adapter: the end patch (outcome, cost, metrics) lands on the run in the end's own commit", async (t) => {
  const { start, until } = await setup(t);
  const endPatch = async (end) => ({ outcome: end.state === "ended" ? "escalated" : undefined, costUsd: 1.25, metrics: { requests: 3 } });
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }], tools: {}, hooks: quiet }), { endPatch }), "runner-a");
  const row = await until((r) => r.state === "ended" && r.runner === null, "the run did not end");
  assert.deepEqual([row.outcome, row.costUsd, row.metrics], ["escalated", 1.25, { requests: 3 }]);
});

// The loop's end (ended, with the spec's end patch) is refused, and so is its failed end after it. The runner then ends the
// run itself (runner.ts endRun): failed with why, in an end entry of its own written through the store, never the loop's,
// and with none of the loop's patch. Waited for by the run's final state, never by a state the queued run already has; on
// a lease no stall outlasts, so the claim the loop ends under is the one the runner ends.
test("pi through the adapter: a fenced end writes neither the end nor its patch", async (t) => {
  const { start, until, endsOf } = await setup(t);
  const endPatch = async () => ({ outcome: "escalated", costUsd: 1.25, metrics: { requests: 3 } });
  const refused = { ends: 0 };
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: {}, hooks: quiet }, { price: () => 0.125 });
  await start(loopWith(spec, { endPatch }, {}, (deps) => (claim) => refusingTheEnd(deps.journal(claim), refused)), "runner-a");
  const row = await until((r) => r.state === "failed" && r.runner === null, "the runner did not end the run failed");
  assert.ok(refused.ends >= 1, `the loop's end was tried and refused: ${refused.ends}`);
  const ends = endsOf();
  assert.deepEqual(ends.map((end) => end.state), ["failed"], `one end: the runner's failed one, never the loop's ended one: ${JSON.stringify(ends)}`);
  assert.match(ends[0].summary ?? "", /refused the end's commit/, "saying why");
  assert.deepEqual([row.outcome, row.metrics], [null, null], "none of the loop's patch");
  assert.equal(row.costUsd, 0.125, "the runner's failed end takes the booking from the journal");
});

test("pi through the adapter: an end patch whose reader stalls cannot hold a person's stop: the run still ends stopped, its cost and metrics unknown", async (t) => {
  const { server, start, until } = await setup(t);
  // The end's bound is armed on this clock, which the stalled reader itself moves past it: it runs out while the reader
  // waits, never after a real wait.
  const clock = fakeClock();
  const endPatch = () => (clock.advance(END_PATCH_MS), new Promise(() => {}));
  const { tool, running } = heldTool();
  await start(loopWith(piAdapterSpec({ script: [{ call: "slow" }, { say: "done" }], tools: { slow: tool }, hooks: quiet }), { endPatch, endPatchTimer: clock }), "runner-a");
  await running;
  await server.command("run-1", { kind: "stop" });
  const row = await until((row) => row.state === "stopped" && row.runner === null, "the run did not stop");
  assert.deepEqual([row.costUsd, row.metrics], [null, null], "never left as an earlier end stored them, never $0");
});

// The end's patch waits (up to END_PATCH_MS) on its reads, after the job completed: a person's stop that comes then is
// the end's, never ignored for a completed end and then refused as a leftover.
test("pi through the adapter: a person's stop while the end waits on its patch ends the run stopped, its command taken, the patch's cost kept", async (t) => {
  const { server, start, until, endsOf, commandsOf } = await setup(t);
  let patchAsked;
  const asked = new Promise((resolve) => (patchAsked = resolve));
  let answerPatch;
  const answered = new Promise((resolve) => (answerPatch = resolve));
  const endPatch = async () => (patchAsked(), await answered, { costUsd: 0.5, metrics: { requests: 1 } });
  let stopSeen;
  const seen = new Promise((resolve) => (stopSeen = resolve));
  const loop = loopWith(piAdapterSpec({ script: [{ say: "done" }], tools: {}, hooks: quiet }), { endPatch });
  // The loop's stop, as the runner hands it on: told once the loop has it (its stop is recorded before its first await).
  const seeing = (deps) => {
    const inner = loop(deps);
    return { ...inner, stop: (reason) => { const stopping = inner.stop(reason); stopSeen(); return stopping; } };
  };
  await start(seeing, "runner-a");
  await asked;
  await server.command("run-1", { kind: "stop" });
  await seen;
  answerPatch();
  const row = await until((r) => r.runner === null && (r.state === "stopped" || r.state === "ended"), "the run did not end");
  assert.deepEqual([row.state, row.summary, row.outcome], ["stopped", "stopped by a person", "stopped"], `the stop's end, never a completed one: ${JSON.stringify(row)}`);
  assert.deepEqual([row.costUsd, row.metrics], [0.5, { requests: 1 }], "the patch read while the end waited");
  assert.deepEqual(endsOf().map((end) => end.state), ["stopped"], "one end, the stop's");
  assert.deepEqual(commandsOf(), [{ kind: "stop", taken: 1, refused: null }], "the stop taken by the end, never refused as a leftover");
});

test("pi through the adapter: a mark committed through harnessReady's commit is in the run's journal, and refused once the run's claim is gone", async (t) => {
  const { start, until, entriesOf } = await setup(t);
  let commit;
  const marked = [];
  const mark = (n) => commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "test.mark", data: { n } }), BACKGROUND_CONTEXT);
  const slow = {
    name: "slow", replaySafe: true, ask: false,
    run: async () => {
      marked.push(await mark(1).then(() => "ok", (error) => `refused: ${error.message}`));
      return "slow done";
    },
  };
  await start(loopWith(piAdapterSpec({ script: [{ call: "slow" }, { say: "done" }], tools: { slow }, hooks: quiet }), { harnessReady: (c) => (commit = c) }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  assert.deepEqual(marked, ["ok"], "the mark was committed through the run's own Harness");
  assert.equal(entriesOf("test.mark"), 1, "and it is in the run's journal");
  await assert.rejects(mark(2), undefined, "a commit after the run let its claim go is refused");
  assert.equal(entriesOf("test.mark"), 1, "and wrote nothing");
});

test("pi through the adapter: a run's release is called once, after its session closed, when the run ends; one that throws leaves the end standing", async (t) => {
  const { start, until } = await setup(t);
  // The end's commit is the run's release in the store (its row reads ended, its runner null), and the loop closes the
  // session and calls the release after it, in its pass's finally: the row can read ended before the release is called.
  // So the test waits for the release itself, by its event (its own bound fails one never called), never at the row.
  let releaseCalled = () => {};
  const called = new Promise((resolve) => (releaseCalled = resolve));
  const released = [];
  const release = async () => {
    released.push({ sessionsOpen: openSessions.size });
    releaseCalled();
    throw new Error("the cleanup failed");
  };
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }], tools: {}, hooks: quiet }), { release }), "runner-a");
  const row = await until((r) => r.state === "ended" && r.runner === null, "the run did not end");
  assert.equal(row.state, "ended", "a release that throws leaves the end standing");
  let timer;
  await Promise.race([called, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the run's release was never called")), 10_000)))]);
  clearTimeout(timer);
  assert.deepEqual(released, [{ sessionsOpen: 0 }], "released once, with the session already closed");
});

/** A journal that refuses every commit after the one that wrote the run's end: the fault between two commits. */
function refusingAfterEnd(journal) {
  let ended = false;
  return new Proxy(journal, {
    get(target, key, receiver) {
      if (key === "commit") {
        return async (batches, receive, context) => {
          if (ended) throw new Error("the store refused a commit after the run's end");
          const result = await target.commit(batches, receive, context);
          if (batches.some((batch) => batch.some((write) => write.type === "entry" && write.value.kind === "agentrun.end"))) ended = true;
          return result;
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("pi through the adapter: the end and the step's rows land together or not at all, even when a commit after the end is refused", async (t) => {
  const { start, until, toldRows, endEntries } = await setup(t);
  const endOfRun = async (input) => {
    await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    return { also: [told("kept")] };
  };
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { say: "a note" }], tools: {}, hooks: quiet }), {}, { endOfRun }, (deps) => (claim) => refusingAfterEnd(deps.journal(claim))), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  assert.equal(endEntries(), 1, "the end is stored");
  assert.deepEqual(toldRows().map((row) => row.marker), ["kept"], "the step's rows are stored with the end, in its one commit");
});

test("pi through the adapter: a run whose step returns nothing stores no row beside its end", async (t) => {
  const { start, until, toldRows } = await setup(t);
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { say: "" }], tools: {}, hooks: quiet }), {}, { endOfRun: async () => undefined }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  assert.deepEqual(toldRows(), [], "no row");
});

test("pi through the adapter: a lost claim during the end-of-run turn writes no end; the next claim asks again, and the end is written once", async (t) => {
  // The steady lease: the claim is lost by the runner's close, never by a stall of a loaded box lapsing a short one (which
  // let runner-a take the run back and ask its step a second time, CI 11-11).
  const { start, until, toldRows, endEntries } = await setup(t, STEADY);
  // Every request the model got, on both claims: the end-of-run turn's reaches it once, the next claim's ask answered
  // from its submission, never a second paid turn.
  const requests = [];
  const script = [{ say: "done" }, { say: "a note" }];
  const fetch = scriptedOrigin(script, requests);
  let asked;
  const firstAsked = new Promise((resolve) => (asked = resolve));
  const seen = [];
  const first = async (input) => {
    seen.push("first");
    await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    asked();
    // Held until the claim's signal aborts (the runner closing): the step never finishes on this claim.
    await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
    throw new Error("aborted");
  };
  const runnerA = await start(loopWith(piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch }), {}, { endOfRun: first }), "runner-a");
  await firstAsked;
  await runnerA.close();
  assert.equal(endEntries(), 0, "no end while the step was cut off");
  assert.deepEqual(toldRows(), [], "nothing of the step was stored");
  const second = async (input) => {
    seen.push("second");
    const answer = await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    assert.deepEqual(answer, { ended: true, answer: "a note" }, "the resumed turn's answer is the one already given");
    return { also: [told("second")] };
  };
  await start(loopWith(piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch }), {}, { endOfRun: second }), "runner-b");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end on the next claim");
  assert.deepEqual(seen, ["first", "second"], "asked again on the next claim");
  const reflect = requests.filter((body) => JSON.stringify(body.messages ?? []).includes("What did you learn?"));
  assert.equal(reflect.length, 1, `the end-of-run request reached the model once, across both claims: ${requests.length} requests`);
  assert.equal(endEntries(), 1, "one end");
  assert.deepEqual(toldRows().map((row) => row.marker), ["second"], "only the finished step's row");
});

function legacyLookBackJournal(journal) {
  return new Proxy(journal, {
    get(target, key, receiver) {
      if (key === "commit") return (batches, receive, context) => target.commit(
        batches.map((batch) => batch.filter((write) => write.type !== "entry" || write.value.kind !== KINDS.jobEnd)),
        receive,
        context,
      );
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

for (const legacy of [false, true]) test(legacy
  ? "pi look-back recovery reports a missing job end in an older journal"
  : "pi look-back recovery finishes on the kept job end after a lost claim", async (t) => {
  const { start, until, endsOf, jobEndsOf, openRootInput } = await setup(t);
  const { tool, running } = heldTool();
  const prompt = "What did you learn?";
  const script = [{ say: "The job's answer" }, { call: "slow" }, { say: "A note" }];
  const requests = [];
  const fetch = scriptedOrigin(script, requests);
  const started = loopWith(piAdapterSpec({ script, tools: { slow: tool }, hooks: quiet }, { fetch }), {}, {
    endOfRun: async (input) => { await input.ask(prompt, { origin: "reflect", deadlineMs: 30_000 }); },
  }, legacy ? (deps) => (claim) => legacyLookBackJournal(deps.journal(claim)) : undefined);
  const first = await start(started, "runner-a");
  await running;
  await first.close();
  assert.deepEqual(openRootInput(), { request_id: JSON.stringify(reflectRequestId("run-1")), status: "placed" });
  assert.deepEqual(endsOf(), [], "the first claim has no final end");
  const kept = jobEndsOf();
  assert.equal(kept.length, legacy ? 0 : 1, "the two fixtures differ by the kept job end");
  assert.equal(requests.length, 2, "one job request and one look-back request before takeover");

  const outcomes = [];
  const answers = [];
  const resumed = piAdapterSpec({ script, tools: { slow: { ...tool, run: async () => "found" } }, hooks: quiet }, { fetch });
  await start(loopWith(resumed, {}, { endOfRun: async (input) => {
    outcomes.push({ outcome: input.outcome, cut: input.cut });
    if (!input.cut) answers.push(await input.ask(prompt, { origin: "reflect", deadlineMs: 30_000 }));
  } }), "runner-b");
  const row = await until((run) => ["ended", "failed"].includes(run.state) && run.runner === null, "the takeover did not finish");
  const ends = endsOf();
  assert.equal(ends.length, 1, "the takeover writes one end");
  if (legacy) {
    assert.equal(row.state, "failed");
    assert.match(ends[0].summary, /the end-of-run turn is open, but the job's end was never kept before it/);
    assert.deepEqual(outcomes, [{ outcome: "failed", cut: "faulted" }]);
    assert.equal(requests.length, 2, "the missing end fails before another model call");
  } else {
    assert.deepEqual(outcomes, [{ outcome: "completed", cut: undefined }], "the next claim runs look-back on the job that already answered");
    assert.equal(row.state, kept[0].end.state);
    assert.equal(row.endedAt, kept[0].endedAt);
    assert.deepEqual(ends[0], kept[0].end);
    assert.deepEqual(answers, [{ ended: true, answer: "A note" }], "the in-flight look-back finishes");
    assert.equal(requests.length, 3, "only the in-flight reflection continues");
    assert.ok(requests.slice(1).every((request) => JSON.stringify(request.messages).includes(prompt)), "no second job turn");
  }
});

test("pi through the adapter: a person's stop during the job: the stopped end carries the step's rows for a cut run, and nothing is asked", async (t) => {
  const { server, start, until, toldRows } = await setup(t);
  const calls = [];
  const endOfRun = async (input) => {
    calls.push(input.cut);
    if (input.cut) return { also: [told(`cut:${input.cut}`)] };
    await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    return { also: [told("asked")] };
  };
  const { tool, running } = heldTool();
  await start(loopWith(piAdapterSpec({ script: [{ call: "slow" }, { say: "done" }], tools: { slow: tool }, hooks: quiet }), {}, { endOfRun }), "runner-a");
  await running;
  await server.command("run-1", { kind: "stop" });
  await until((row) => row.state === "stopped" && row.runner === null, "the run did not stop");
  assert.deepEqual(calls, ["stopped"], "the step asked once, told the run was cut by a stop");
  assert.deepEqual(toldRows(), [{ channel: "learning:test", run_id: "run-1", marker: "cut:stopped" }], "its rows stored with the stopped end");
});

// The job's end is kept before the end-of-run turn looks back (keepJobEnd), and every reader serves it from then on: a
// cancel that reaches the runner then cuts only the look-back, and the run ends with its job's end, at its time.
test("pi through the adapter: a cancel that reaches the runner during the end-of-run turn cuts only the look-back: the run ends with its job's end, the cut step's rows with it", async (t) => {
  const { server, start, until, toldRows, commandsOf, endsOf, jobEndsOf } = await setup(t);
  const calls = [];
  const endOfRun = async (input) => {
    calls.push(input.cut ?? "asked");
    if (input.cut) return { also: [told(`cut:${input.cut}`)] };
    await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 30_000 });
    return { also: [told("asked")] };
  };
  // The job answers; the end-of-run turn calls `slow`, which runs until its call is aborted.
  const { tool, running } = heldTool();
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { call: "slow" }, { say: "a note" }], tools: { slow: tool }, hooks: quiet }), {}, { endOfRun }), "runner-a");
  await running;
  // The job's end, kept before the end-of-run turn asked (keepJobEnd), so before the cancel below.
  const [kept] = jobEndsOf();
  assert.ok(kept?.endedAt, `the job's end is kept with its time: ${JSON.stringify(jobEndsOf())}`);
  await server.command("run-1", { kind: "cancel" });
  const row = await until((r) => r.state !== "running" && r.runner === null, "the run did not end");
  assert.equal(row.state, "ended", `the job's end: ${JSON.stringify(row)}`);
  assert.notEqual(row.summary, "cancelled", "never a cancel's end");
  assert.equal(row.endedAt, kept.endedAt, "at its job's end, kept before the cancel");
  assert.deepEqual(jobEndsOf(), [kept], "kept once");
  assert.deepEqual(endsOf().map((end) => end.state), [kept.end.state], "one end, the job's");
  assert.deepEqual(commandsOf().map((each) => [each.kind, each.taken]), [["cancel", 1]], "the cancel is taken by the end");
  assert.deepEqual(calls, ["asked", "stopped-looking"], "asked once, then told the run was cut while it looked back");
  assert.deepEqual(toldRows().map((each) => each.marker), ["cut:stopped-looking"], "the cut step's rows stored with the job's end");
});

test("pi through the adapter: a cut step that never answers (its store stalled) cannot hold a person's stop: the run still ends stopped", async (t) => {
  const { server, start, until } = await setup(t);
  const endOfRun = async (input) => (input.cut ? new Promise(() => {}) : undefined);
  const { tool, running } = heldTool();
  await start(loopWith(piAdapterSpec({ script: [{ call: "slow" }, { say: "done" }], tools: { slow: tool }, hooks: quiet }), {}, { endOfRun }), "runner-a");
  await running;
  await server.command("run-1", { kind: "stop" });
  await until((row) => row.state === "stopped" && row.runner === null, "the run did not stop");
});

test("pi through the adapter: a person's steer during the end-of-run turn is not swallowed by it: left untaken for the end, which opens the run again with it as a new turn of its own, as main's", async (t) => {
  const { server, start, until, endEntries } = await setup(t);
  // The end-of-run turn calls `slow`; the steer is sent once that call runs, and the call returns once the steer is in.
  let started;
  const reflectCallRuns = new Promise((resolve) => (started = resolve));
  let sent;
  const steerIn = new Promise((resolve) => (sent = resolve));
  const slow = { name: "slow", replaySafe: true, ask: false, run: async () => (started(), await steerIn, "slow done") };
  let steerRow;
  // The person sends one message, during the first end-of-run turn. The step is asked again at the reopened run's own end
  // (its turn answered from its submission then): it sends nothing more.
  let steered = false;
  const endOfRun = async (input) => {
    if (input.cut) return undefined;
    const first = !steered;
    steered = true;
    const steering = (async () => {
      if (!first) return;
      await reflectCallRuns;
      steerRow = await server.command("run-1", { kind: "steer", body: { text: "one more thing" } });
      sent();
    })();
    const answer = await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    await steering;
    return { also: [told("ended" in answer ? `answered:${answer.answer}` : "timed-out")] };
  };
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { call: "slow" }, { say: "a note" }], tools: { slow }, hooks: quiet }), {}, { endOfRun }), "runner-a");
  // The first end opens the run again with the steer (run-patch.ts refuseLeftovers); the run ends once more after its turn.
  await until((row) => row.state === "ended" && row.runner === null && endEntries() === 2, "the run did not end twice");
  const rows = await server.commands("run-1", 0);
  const steer = rows.find((row) => row.id === steerRow.id);
  assert.ok(steer.takenAt !== null && steer.refused === null, `the steer is taken as a turn of its own after the end, never by the end-of-run turn nor refused: ${JSON.stringify(steer)}`);
});

test("pi through the adapter: an end-of-run turn past its deadline is aborted and answers timedOut; the run still ends", async (t) => {
  const { start, until, endEntries } = await setup(t);
  let answer;
  const { tool } = heldTool();
  const endOfRun = async (input) => {
    answer = await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 300 });
    return undefined;
  };
  await start(loopWith(piAdapterSpec({ script: [{ say: "done" }, { call: "slow" }, { say: "late" }], tools: { slow: tool }, hooks: quiet }), {}, { endOfRun }), "runner-a");
  await until((row) => row.state === "ended" && row.runner === null, "the run did not end");
  assert.deepEqual(answer, { timedOut: true });
  assert.equal(endEntries(), 1);
});
