// A run's deaths are counted in the store, across runners (run_attempts.died, Claim.deaths), never in one runner's memory:
// a run whose process SIGKILLs itself at each start gets RUN_DEATH_RESUMES (2) resumes in a turn, however many runners
// claim it, and a runner's restart forgets nothing; the turn's third death ends it failed, naming the cause. Before, each
// runner kept its own count, so such a run had two resumes on every runner it landed on, and a restarted runner started
// again at 0. The count is per turn: a turn that ends (clean) leaves the next one its own two.
// On SQLite, and on Postgres (AGENTRUN_TEST_PG_URL: the server and its runners on a schema of the test's own).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ended, model, scratchDir, sleep, started } from "./run-death-support.mjs";
import { serve, startInProcessRunner } from "./support.mjs";
import { atTestEnd, freshSchema, PG_URL } from "./store-target.mjs";

/** A short lease, so a close or a hand-back is quick; the faux model's run starts in its own process each claim. */
const DEATH_TIMING = { leaseMs: 6_000, stopMarginMs: 2_000, renewEveryMs: 1_000, cleanupMs: 1_000, releaseMarginMs: 500 };

/** On Postgres, the server and every runner of the test on a schema of its own (AGENTRUN_STORE_URL and
 *  AGENTRUN_STORE_SCHEMA, as each reads them with no launcher), put back at the test's end. On SQLite, nothing. */
async function onTheStore() {
  if (!PG_URL) return;
  const schema = await freshSchema();
  const names = ["AGENTRUN_STORE_URL", "AGENTRUN_STORE_SCHEMA"];
  const before = names.map((name) => process.env[name]);
  Object.assign(process.env, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
  atTestEnd(() => names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i]))));
}

/** A runner of its own on `server`'s store, with its own child loops (so its own per-runner count, RunDeaths), its lines
 *  on `lines` under `name`; closed at the test's end if the test did not close it. */
async function runnerOn(t, server, faux, lines, name) {
  const close = await startInProcessRunner(server.data, { faux: faux.file, mcpOwn: server.own, serverFacts: server.serverFacts, runnerTiming: DEATH_TIMING, childRuns: { log: (line) => void lines.push(`${name}: ${line}`) } });
  let closing;
  const once = () => (closing ??= close());
  t.after(once);
  return once;
}

test("a run whose process dies at every start, claimed by two runners, ends failed after three deaths in all, not three a runner", { timeout: 240_000 }, async (t) => {
  await onTheStore();
  const faux = model(scratchDir("child-death-fleet-"), { death: "kill", at: "first", times: 99 });
  const lines = [];
  const server = await serve(t, { faux: faux.file, runnerTiming: DEATH_TIMING, childRuns: { log: (line) => void lines.push(`a: ${line}`) } });
  await runnerOn(t, server, faux, lines, "b");
  const runId = await started(server.api, "fleet");
  const view = await ended(server.api, runId, 150_000);
  assert.equal(view.status, "failed", `${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
  assert.match(view.error?.message ?? "", /the run's process died 3 times in this turn, the last by a signal: the run's process was killed by SIGKILL/, JSON.stringify(view));
  assert.match(view.error?.message ?? "", /resumed from its journal after each of the first 2/, JSON.stringify(view));
  await sleep(2_000);
  const died = lines.filter((line) => /its process died/.test(line));
  assert.equal(faux.marked().length, 3, `three processes in all, then no more on either runner: ${died.join("\n")}`);
  // Resumes 1 and 2 of the run, on whichever runner each death came: never a runner's own "1 of 2" twice.
  assert.deepEqual(lines.filter((line) => /handed back to resume from its journal/.test(line)).map((line) => /\(resume (\d) of 2\)/.exec(line)?.[1]).sort(), ["1", "2"], died.join("\n"));
});

test("a run's deaths are counted per turn: two deaths in its first turn, a clean second turn, then one death in its third is that turn's first, and the run resumes and completes", { timeout: 240_000 }, async (t) => {
  await onTheStore();
  const faux = model(scratchDir("child-death-turns-"), { death: "kill", at: "first", armed: true });
  const lines = [];
  const server = await serve(t, { faux: faux.file, runnerTiming: DEATH_TIMING, childRuns: { log: (line) => void lines.push(`a: ${line}`) } });
  // Each turn ends on the write's result, one answer a turn (the model's call after a tool result): the run completed
  // with `turns` answers.
  const turnsDone = async (runId, turns) => {
    let view;
    for (const end = Date.now() + 120_000; (view = (await server.api("GET", `/runs/${runId}`)).body).status !== "completed" || faux.rows().filter((row) => row.role === "toolResult").length < turns; await sleep(200)) {
      assert.ok(Date.now() < end && !["failed", "cancelled"].includes(view.status), `turn ${turns} never completed: ${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
    }
  };
  faux.arm(2);
  const runId = await started(server.api, "turns");
  await turnsDone(runId, 1);
  assert.equal(faux.marked().length, 2, "the first turn's two deaths, under its budget");
  const follow = async (content) => {
    const sent = await server.api("POST", `/runs/${runId}/messages`, { content });
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
  };
  await follow("Write it again.");
  await turnsDone(runId, 2);
  assert.equal(faux.marked().length, 2, "a clean second turn");
  faux.arm(1);
  await follow("And once more.");
  await turnsDone(runId, 3);
  assert.equal(faux.marked().length, 3, "the third turn's one death");
  const resumes = lines.filter((line) => /handed back to resume from its journal/.test(line)).map((line) => /\(resume (\d) of 2\)/.exec(line)?.[1]);
  assert.deepEqual(resumes, ["1", "2", "1"], `the third turn's death is its first: ${lines.join("\n").slice(-3000)}`);
});

test("a run whose process dies at every start ends after three deaths though a new runner takes it up after each: each counts the run's deaths from the store", { timeout: 240_000 }, async (t) => {
  await onTheStore();
  const faux = model(scratchDir("child-death-restart-"), { death: "kill", at: "first", times: 99 });
  const lines = [];
  // No runner beside the server: each death's runner closes once its death is said, and a new one takes the run up.
  const server = await serve(t, { faux: faux.file, runner: false });
  const runId = await started(server.api, "restarted");
  for (let runner = 1; runner <= 3; runner++) {
    const close = await runnerOn(t, server, faux, lines, `r${runner}`);
    for (const end = Date.now() + 90_000; !lines.some((line) => line.startsWith(`r${runner}: `) && /its process died/.test(line)); await sleep(100)) assert.ok(Date.now() < end, `runner ${runner} saw no death: ${lines.join("\n").slice(-2000)}`);
    // Closed right after its death was said: its hand-back (with the death) is written before its close is done.
    await close();
  }
  const view = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "failed", `the third runner ended it, at the run's third death: ${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
  assert.match(view.error?.message ?? "", /the run's process died 3 times in this turn/, JSON.stringify(view));
  assert.equal(faux.marked().length, 3);
});
