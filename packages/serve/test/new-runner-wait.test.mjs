// A run that waits for a runner of the server's build (store/new-runner-wait.ts). A deploy rolls the server before its
// runners: a computer that dials the server fetches the daemon its runner names, which the new server does not hold for an
// earlier runner. So a start or a command that makes such a run claimable, while an earlier runner is there, writes a
// backoff in the same transaction. An earlier build's claim rule (EARLIER, as it read before this change) leaves the run
// until that passes; this build's takes it at once.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { onPostgres } from "./store-target.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";
import { lostStartsKeyOf } from "../dist/store/lost-starts-key.js";

const [{ NEW_RUNNER_PREFIX, NEW_RUNNER_WAIT_MS, passedOnKey, wasPassedOn }, { runsDaemon, runDials }, { RUNNER_VERSION }, { DAEMON_VERSION }, { waitingForRunner }] = await Promise.all([
  import("../dist/store/new-runner-wait.js"), import("../dist/dial-runners.js"), import("../dist/runner/presence.js"), import("@parcha/agentrun-computer"), import("../dist/capacity.js"),
]);
const { KEEP_MS, keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const OLD = { runner: "old", incarnation: "i-old", refused: null, host: null, port: null, slots: 4, version: "0.1.0-beta.1", knows: null };
const NEW = { ...OLD, runner: "new", incarnation: "i-new", version: RUNNER_VERSION };
const DIALS = { kind: "sandbox", provider: "render" };
const LEASE = 30_000;

/** What an earlier build's runner may claim at `now`: its rule's branches for a run no claim holds. */
const EARLIER = `SELECT id FROM runs WHERE state = 'queued'
  OR (state = 'running' AND (runner IS NULL OR claimed_until < :now) AND (backoff_until IS NULL OR backoff_until <= :now))
  OR (state = 'parked' AND (runner IS NULL OR claimed_until < :now) AND (
    EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind IN ('stop', 'cancel'))
    OR (wake_at IS NOT NULL AND wake_at <= :now)
    OR ((backoff_until IS NULL OR backoff_until <= :now) AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL))))`;

async function fixture(t, { computer = DIALS, runners = [OLD] } = {}) {
  const on = await storeOn(t);
  const { store, clock, file } = on;
  await store.agents.create({ id: "a", name: "a" }, { id: "r", kind: "agentic", body: { instructions: "Answer.", ...(computer ? { computer } : {}) } });
  const there = async (...rows) => { for (const row of rows) await store.runners.put(row); };
  await there(...runners);
  const start = (id = "run-1") => store.runs.create({ id, agentId: "a", revisionId: "r" }, { body: {} });
  // Undefined on Postgres, where the earlier rule's text is not this one: the rows that read it say so.
  const earlier = () => {
    if (onPostgres) return undefined;
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare(EARLIER).all({ now: clock.now }).map((row) => row.id); } finally { db.close(); }
  };
  const left = (id = "run-1") => { const ids = earlier(); if (ids) assert.equal(ids.includes(id), false, "an earlier runner leaves it"); };
  const taken = (id = "run-1") => { const ids = earlier(); if (ids) assert.equal(ids.includes(id), true, "an earlier runner may take it"); };
  const mark = async (id = "run-1") => (await store.settings.get(NEW_RUNNER_PREFIX + id));
  const claim = (id = "run-1", by = "new") => store.claim(id, by, { leaseMs: LEASE }).then((claim) => claim ?? undefined);
  return { ...on, there, start, left, taken, mark, claim };
}

/** Run `run-1` claimed and parked on a person, released. */
async function parked({ start, claim, store }, release = {}) {
  await start();
  const held = await claim("run-1");
  await store.release(held, { state: "parked", ...release });
}

test("which runners are earlier, and which computers dial", () => {
  assert.equal(runsDaemon(RUNNER_VERSION), true);
  assert.equal(runsDaemon(DAEMON_VERSION, "0.2.0-beta.1"), true, "a release that carries this daemon");
  assert.equal(runsDaemon("0.1.0-beta.1"), false);
  assert.equal(runsDaemon(null), false);
  for (const [setting, dials] of [[DIALS, true], [{ kind: "desktop", provider: "daytona" }, true], [{ kind: "sandbox", provider: "daytona" }, false], [{ kind: "sandbox", provider: "docker" }, false], [{ kind: "none" }, false]]) {
    assert.equal(runDials({ computer: setting }, null), dials, JSON.stringify(setting));
  }
  assert.equal(runDials({}, null), false, "no computer said");
});

test("a new run waits for a runner of this build, which takes it at once as any first claim", async (t) => {
  const f = await fixture(t);
  const made = await f.start();
  assert.equal(made.state, "queued", "its start answers as ever");
  f.left();
  const row = await f.store.runs.get("run-1");
  assert.deepEqual([row.state, row.epoch, row.runner, row.backoffUntil], ["running", 0, null, T0 + NEW_RUNNER_WAIT_MS]);
  assert.deepEqual(await f.mark(), { until: T0 + NEW_RUNNER_WAIT_MS, after: 0, daemon: DAEMON_VERSION, epoch: 0 });
  await f.there(NEW);
  f.clock.now += 1000;
  const [claim, ...more] = await f.store.runs.claimMany("new", 4, { leaseMs: LEASE });
  assert.deepEqual([claim.runId, claim.from, claim.epoch, claim.turn, claim.attempt, claim.lost], ["run-1", "queued", 1, 1, 1, undefined]);
  assert.equal(more.length, 0);
  assert.equal(await f.mark(), undefined, "the claim takes the mark with it");
  assert.equal(await f.claim("run-1", "new-2"), undefined, "one claim");
});

test("nothing waits: every runner of this build, no runner, or a computer that does not dial", async (t) => {
  for (const [name, options] of [["same build", { runners: [NEW] }], ["no runner", { runners: [] }], ["exec", { computer: { kind: "sandbox", provider: "daytona" } }], ["no computer", { computer: undefined }]]) {
    await t.test(name, async (t) => {
      const f = await fixture(t, options.computer === undefined && "computer" in options ? { ...options, computer: null } : options);
      await f.start();
      f.taken();
      const row = await f.store.runs.get("run-1");
      assert.deepEqual([row.state, row.backoffUntil, await f.mark()], ["queued", null, undefined]);
    });
  }
});

test("a runner gone quiet is no reason to wait", async (t) => {
  const f = await fixture(t);
  f.clock.now += 31_000;
  await f.start();
  f.taken();
});

test("the wait ends by itself, once: at its end any runner may take the run, and one does", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.clock.now += NEW_RUNNER_WAIT_MS - 1;
  f.left();
  f.clock.now += 1;
  f.taken();
  const claims = await Promise.all([f.claim("run-1", "new"), f.claim("run-1", "old"), f.claim("run-1", "new-2")]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(claims.find(Boolean).from, "queued");
});

test("a follow-up waits; a second message keeps the first moment, and both are there in order", async (t) => {
  const f = await fixture(t, { runners: [NEW] });
  await f.start();
  const first = await f.claim();
  await f.store.runs.update(first, { state: "ended", outcome: "completed", costUsd: 0.5 });
  await f.there(OLD);
  await f.store.runs.reopen("run-1", { kind: "steer", body: { content: "one" } });
  f.left();
  const until = (await f.mark()).until;
  f.clock.now += 60_000;
  await f.there(OLD);
  await f.store.command("run-1", { kind: "steer", body: { content: "two" } });
  assert.deepEqual([(await f.mark()).until, (await f.store.runs.get("run-1")).backoffUntil], [until, until]);
  f.left();
  const claim = await f.claim();
  assert.deepEqual([claim.from, claim.lost], ["running", undefined]);
  assert.deepEqual((await f.store.commands("run-1", 0)).map((row) => [row.body.content, row.takenAt]), [["one", null], ["two", null]]);
  assert.equal((await f.store.runs.get("run-1")).costUsd, 0.5, "the earlier turn's cost stands");
});

test("a run opened again whose computer a runner still there keeps gets no wait, and that runner takes it", async (t) => {
  const f = await fixture(t, { runners: [NEW] });
  await f.start();
  const held = await f.claim();
  const { startedAt } = await f.store.runs.get("run-1");
  await f.store.release(held, { state: "parked" });
  await f.store.settings.put(keptKeyOf("run-1"), { provider: "render", kind: "sandbox", id: "s1", name: "s1", epoch: held.epoch, until: T0 + KEEP_MS, started: startedAt, runner: "old", incarnation: "i-old" });
  await f.there(OLD);
  await f.store.command("run-1", { kind: "stop" });
  await f.store.runs.update(await f.claim(), { state: "stopped", outcome: "stopped" });
  await f.store.runs.reopen("run-1", { kind: "steer", body: { content: "one" } });
  assert.equal(await f.mark(), undefined, "no wait");
  assert.equal((await f.store.runs.get("run-1")).backoffUntil, null);
  assert.equal(await f.claim(), undefined, "another runner leaves it");
  assert.equal((await f.claim("run-1", "old")).from, "running");

  // Its keeper gone: it waits as any follow-up does.
  const gone = await fixture(t, { runners: [NEW, OLD] });
  await gone.start();
  const first = await gone.claim();
  await gone.store.release(first, { state: "parked" });
  await gone.store.settings.put(keptKeyOf("run-1"), { provider: "render", kind: "sandbox", id: "s1", name: "s1", epoch: first.epoch, until: T0 + KEEP_MS, started: (await gone.store.runs.get("run-1")).startedAt, runner: "left", incarnation: "i-left" });
  await gone.store.command("run-1", { kind: "stop" });
  await gone.store.runs.update(await gone.claim(), { state: "stopped", outcome: "stopped" });
  await gone.store.runs.reopen("run-1", { kind: "steer", body: { content: "one" } });
  assert.equal((await gone.mark()).daemon, DAEMON_VERSION);
});

test("each wait has its own time: a mark an earlier wait left is not read again", async (t) => {
  const f = await fixture(t, { runners: [NEW] });
  await f.start();
  await f.store.runs.update(await f.claim(), { state: "ended", outcome: "completed" });
  await f.there(OLD);
  await f.store.settings.put(NEW_RUNNER_PREFIX + "run-1", { until: f.clock.now + 5, after: 0, daemon: DAEMON_VERSION, epoch: 0 });
  await f.store.runs.reopen("run-1", { kind: "steer", body: { content: "again" } });
  assert.equal((await f.mark()).until, f.clock.now + NEW_RUNNER_WAIT_MS);
});

test("an answer or a raise to a parked run waits with it; its own backoff is neither shortened nor cleared", async (t) => {
  for (const kind of ["approve", "raise", "steer"]) {
    await t.test(kind, async (t) => {
      const f = await fixture(t);
      await parked(f);
      await f.store.command("run-1", { kind, body: {} });
      f.left();
      assert.equal((await f.store.runs.get("run-1")).state, "parked");
      assert.equal((await f.claim()).from, "parked");
    });
  }
  await t.test("a retry's backoff ahead", async (t) => {
    const f = await fixture(t);
    await parked(f, { backoffUntil: T0 + 60_000 });
    await f.store.command("run-1", { kind: "approve", body: {} });
    f.left();
    assert.equal(await f.claim(), undefined, "a runner of this build waits for it too");
    f.clock.now = T0 + 60_000;
    f.left();
    assert.ok(await f.claim());
  });
  await t.test("a retry's backoff with no mark is not taken for a wait", async (t) => {
    const f = await fixture(t, { runners: [NEW] });
    await f.start();
    await f.store.release(await f.claim(), { state: "running", backoffUntil: T0 + 60_000 });
    assert.equal(await f.claim(), undefined);
  });
});

test("a run woken with no command waits for its wake", async (t) => {
  const f = await fixture(t);
  await parked(f);
  assert.equal(await f.store.runs.wake("run-1"), true);
  f.left();
  assert.equal((await f.claim()).from, "parked");
});

test("a message, then a wake, in one wait share its one time", async (t) => {
  const f = await fixture(t);
  await parked(f);
  await f.store.command("run-1", { kind: "steer", body: { content: "an answer" } });
  const until = (await f.mark()).until;
  f.clock.now += 60_000;
  await f.there(OLD);
  assert.equal(await f.store.runs.wake("run-1"), true);
  const run = await f.store.runs.get("run-1");
  assert.deepEqual([(await f.mark()).until, run.backoffUntil, run.wakeAt], [until, until, until]);
  f.left();
  assert.equal((await f.claim()).from, "parked");
});

test("a stop makes nothing wait, and an earlier runner never takes a waiting run for one", async (t) => {
  const f = await fixture(t);
  await f.start();
  for (const kind of ["stop", "cancel"]) await f.store.command("run-1", { kind });
  f.left();
  const claim = await f.claim();
  assert.equal(claim.from, "queued", "a runner of this build ends it with no loop");
  const g = await fixture(t);
  await parked(g);
  await g.store.command("run-1", { kind: "stop" });
  g.taken();
  assert.equal(await g.mark(), undefined);
});

test("a run a claim holds, and one whose claim ran out as it ran, are left as they are", async (t) => {
  const f = await fixture(t);
  await f.start();
  const held = await f.claim("run-1", "new");
  await f.store.command("run-1", { kind: "steer", body: { content: "more" } });
  assert.equal((await f.store.runs.get("run-1")).backoffUntil, null);
  f.clock.now = held.until + 1;
  await f.there(OLD);
  await f.store.command("run-1", { kind: "steer", body: { content: "more" } });
  assert.equal((await f.store.runs.get("run-1")).backoffUntil, null);
  assert.ok((await f.claim("run-1", "new-2")).lost);
});

test("a run no runner took in its whole wait does not wait again for what comes after, and is told once", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.deepEqual(await f.store.runs.newRunnerWaitsOver(), [], "still waiting");
  f.clock.now += NEW_RUNNER_WAIT_MS;
  await f.there(OLD);
  await f.store.command("run-1", { kind: "steer", body: { content: "more" } });
  assert.equal((await f.store.runs.get("run-1")).backoffUntil, T0 + NEW_RUNNER_WAIT_MS, "the first moment stands");
  f.taken();
  const told = await Promise.all([f.store.runs.newRunnerWaitsOver(), f.store.runs.newRunnerWaitsOver()]);
  assert.deepEqual(told.flat(), ["run-1"]);
  assert.ok(await f.mark(), "kept while no runner has the run, so that a later message still finds its wait over");
  assert.ok(await f.claim());
  assert.equal(await f.mark(), undefined);
});

test("a run an earlier runner claimed at the end of its wait is told once, and its row goes", async (t) => {
  const f = await fixture(t);
  await f.start();
  const left = await f.mark();
  f.clock.now += NEW_RUNNER_WAIT_MS;
  await f.claim("run-1", "old");
  // An earlier build's claim does not know the row.
  await f.store.settings.put(NEW_RUNNER_PREFIX + "run-1", left);
  assert.deepEqual(await f.store.runs.newRunnerWaitsOver(), ["run-1"]);
  assert.equal(await f.mark(), undefined);
  assert.deepEqual(await f.store.runs.newRunnerWaitsOver(), []);
});

test("no runner may take any run: a waiting one fails with the queued ones", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.deepEqual(await f.store.runs.failUnclaimed("refused"), ["run-1"]);
  assert.equal((await f.store.runs.get("run-1")).state, "failed");
});

test("a waiting run says it waits for a runner, and counts in the backlog", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.equal((await f.store.runners.capacity(60_000)).queued, 1);
  const waiting = await waitingForRunner(f.store, "run-1", 20_000);
  assert.equal(waiting?.for, "runner");
});

/** Run `run-1` claimed by a runner of this build and passed on in that claim's release. */
async function passedOn(f) {
  await f.start();
  await f.store.release(await f.claim("run-1", "new"), { passOn: true, cut: "drain" });
}
/** The mark as another build's runner reads it: the daemon it leaves out is not that runner's own. */
const forAnother = async (f) => f.store.settings.put(NEW_RUNNER_PREFIX + "run-1", { ...(await f.mark()), besides: "0.0.1" });

test("a run passed on waits for a runner of another daemon, which takes it at once; one of the same daemon only past the wait", async (t) => {
  const f = await fixture(t, { runners: [NEW] });
  await passedOn(f);
  const row = await f.store.runs.get("run-1");
  assert.deepEqual([row.state, row.runner, row.backoffUntil], ["running", null, T0 + NEW_RUNNER_WAIT_MS]);
  assert.deepEqual(await f.mark(), { until: T0 + NEW_RUNNER_WAIT_MS, after: 0, besides: DAEMON_VERSION, epoch: row.epoch });
  f.left();
  assert.equal(await f.claim("run-1", "new"), undefined, "not to a runner of the same daemon");
  assert.equal(await wasPassedOn(f.store.settings, "run-1"), true);
  await forAnother(f);
  const claim = await f.claim("run-1", "newer");
  assert.deepEqual([claim.from, claim.turn, claim.lost], ["running", 1, undefined], "its turn goes on");
  assert.equal(await f.mark(), undefined, "the claim takes the mark with it");
  assert.equal(await wasPassedOn(f.store.settings, "run-1"), true, "said for the run's life");
  await f.store.runs.update(claim, { state: "ended", outcome: "completed" });
  await f.store.settings.put(lostStartsKeyOf("run-1"), { failed: 2 });
  const notes = ["command_result:run-1", "computer_reasons:run-1", "command_copy_missing:run-1"];
  for (const key of notes) await f.store.settings.put(key, { words: "run content" });
  await f.store.runs.purge("run-1");
  assert.equal(await f.store.settings.get(passedOnKey("run-1")), undefined, "gone with its content");
  assert.equal(await f.store.settings.get(lostStartsKeyOf("run-1")), undefined, "its count of failed starts too");
  assert.deepEqual(await Promise.all(notes.map(key => f.store.settings.get(key))), [undefined, undefined, undefined]);

  const g = await fixture(t, { runners: [NEW] });
  await passedOn(g);
  g.clock.now += NEW_RUNNER_WAIT_MS - 1;
  assert.equal(await g.claim("run-1", "new"), undefined);
  g.clock.now += 1;
  assert.equal((await g.claim("run-1", "new")).from, "running", "at its end any runner may");
});

test("a message to a run passed on keeps its one wait; a stop or a cancel lets any runner take it to end it", async (t) => {
  for (const kind of ["stop", "cancel"]) {
    const f = await fixture(t, { runners: [NEW, OLD] });
    await passedOn(f);
    const { until } = await f.mark();
    f.clock.now += 5_000;
    await f.there(NEW, OLD);
    await f.store.command("run-1", { kind: "steer", body: { content: "more" } });
    assert.deepEqual([(await f.mark()).until, (await f.store.runs.get("run-1")).backoffUntil], [until, until]);
    assert.equal(await f.claim("run-1", "new"), undefined);
    await f.store.command("run-1", { kind });
    assert.equal((await f.claim("run-1", "new")).from, "running", kind);
  }
});
