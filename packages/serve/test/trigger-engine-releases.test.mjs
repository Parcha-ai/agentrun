// The triggers' engine (triggers.ts) on a host's release of a firing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firingKey } from "../dist/triggers.js";
import { storeOn } from "./store-helpers.mjs";
import { held, heldHost, heldStart, hookBody, hostRun, overStore, settledThrough, storeReads, until } from "./trigger-engine-support.mjs";

const { engine, shared } = overStore(storeOn);

/** Firing evt-a of a max_active_runs 1 webhook trigger, its host's hook answered 2xx with no run (sent), on an engine each
 *  of whose firing writes goes through `settle` (the test's hold on it). A release writes after its room check, so a
 *  host start can check and write between a release's read and its write on one server. `deps(on)` adds engine deps
 *  over the shared store `on` (its say, the server's reads of runs). */
async function sentFiring(t, settle = (write) => write(), deps = () => ({})) {
  const host = await heldHost(t);
  const told = [];
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const { clock, store, triggers } = await engine(t, { launchHook: host.launchHook, notify: (failed) => (told.push(failed.firing_key), "queued"), ...deps(on), store: settledThrough(on.store, settle) }, { on });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  await triggers.receive(made.id, "evt-a", "{}");
  const key = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 1, "the host has the POST");
  host.open[0].writeHead(200).end();
  await until(async () => (await store.triggers.firing(made.id, key)).status === "sent", "its host took it with no run");
  return { clock, triggers, id: made.id, key, told, store };
}
/** The 422 not_due a release is refused with once firing's run `runId` started: details run_started and the run. */
const runStarted = (runId) => (error) => {
  const [issue] = error?.extra?.fields ?? [];
  assert.deepEqual([error?.code, issue?.field, issue?.reason, error?.extra?.details], ["input_invalid", "firing_id", "not_due", { reason: "run_started", run_id: runId }], String(error?.stack ?? error));
  assert.match(issue.message, new RegExp(`its run ${runId} started`));
  return true;
};

test("a release that read its firing sent before the host's start wrote its run, and writes after that run, is refused: the run's write started the firing in the same transaction, so the release finds it moved and is not_due run_started, with no failure counted and no trigger.failed", async (t) => {
  const reached = held();
  const go = held();
  const wrote = held();
  const { triggers, id, key, told, store } = await sentFiring(t, async (write, change) => {
    if (change.status !== "failed") return write();
    reached.resolve();
    await go.promise;
    try {
      return await write();
    } finally {
      wrote.resolve();
    }
  });
  const released = triggers.release(id, key, { error: "The job failed at launch." }, (text) => text);
  // Its refusal can land before this start answers (on Postgres, each of the release's reads and writes is a round trip
  // that can finish ahead of the start's own): handled from now on, so the node:test runner never sees it as unhandled,
  // and asserted below.
  released.catch(() => {});
  // The release read the firing sent with no run under its key, and holds its write.
  await reached.promise;
  const started = await triggers.handedStart({ trigger_id: id, firing_id: key }, "a", async (handed) => {
    const run = await hostRun(store, key, "run-host")(handed);
    // The release's write lands after the run's, before this start goes on to start the firing with it.
    go.resolve();
    await wrote.promise;
    return run;
  });
  assert.deepEqual(started, { run_id: "run-host", replayed: false });
  await assert.rejects(released, runStarted("run-host"));
  const row = await store.triggers.firing(id, key);
  assert.deepEqual([row.status, row.runId, row.error], ["started", "run-host", null], JSON.stringify(row));
  assert.equal((await store.triggers.get(id)).failuresInARow, 0, "no failure counted");
  assert.deepEqual(told, [], "no trigger.failed");
});

test("a host start that checked its firing sent before a release wrote it, and writes its run after, is refused naming the release: the run and the firing's start are one conditional write, so no run is left, the firing stays failed host_released, and one trigger.failed goes out", async (t) => {
  const reached = held();
  const go = held();
  const { triggers, id, key, told, store } = await sentFiring(t, async (write, change) => {
    if (change.status !== "failed") return write();
    reached.resolve();
    await go.promise;
    return write();
  });
  const releasing = triggers.release(id, key, { error: "The job failed at launch." }, (text) => text);
  // Handled from here (a refusal can land before the test awaits it), and asserted below.
  releasing.catch(() => {});
  // The release read the firing sent with no run, and holds its write: the host's start checks its room meanwhile.
  await reached.promise;
  const writing = held();
  const at = { entered: false };
  const start = triggers.handedStart({ trigger_id: id, firing_id: key }, "a", async (handed) => {
    at.entered = true;
    await writing.promise;
    return hostRun(store, key, "run-host")(handed);
  });
  start.catch(() => {});
  await until(() => at.entered, "the host's start checked its room and is writing its run");
  go.resolve();
  const released = await releasing;
  assert.deepEqual([released.status, released.error?.code], ["failed", "host_released"], JSON.stringify(released));
  writing.resolve();
  await assert.rejects(start, (error) => {
    const [issue] = error?.extra?.fields ?? [];
    assert.deepEqual([error?.code, issue?.field, issue?.reason, error?.extra?.details], ["input_invalid", "trigger_firing.firing_id", "not_due", { reason: "host_released" }], String(error?.stack ?? error));
    assert.match(error.message, /its host released it: The job failed at launch\./);
    return true;
  });
  assert.equal(await store.runs.get("run-host"), undefined, "no run written");
  const row = await store.triggers.firing(id, key);
  assert.deepEqual([row.status, row.runId, row.error?.code], ["failed", null, "host_released"], JSON.stringify(row));
  await until(() => told.length > 0, "the release's trigger.failed");
  assert.deepEqual(told, [key], "one trigger.failed");
});

test("a host start whose start answers a run its own write never linked, and whose firing a release fails between handedRan's read and its write, leaves the firing released: the start answers its run, the firing is never overwritten to started, and the log says so", async (t) => {
  const releaseHeld = held();
  const startReached = held();
  const releaseWrote = held();
  const said = [];
  const { triggers, id, key, store } = await sentFiring(t, async (write, change) => {
    if (change.status === "failed") {
      // The release read the firing sent with no run, and writes once handedRan has read it too.
      releaseHeld.resolve();
      await startReached.promise;
      try {
        return await write();
      } finally {
        releaseWrote.resolve();
      }
    }
    if (change.status === "started") {
      // handedRan read the firing sent with no run, and writes its start once the release's write has landed.
      startReached.resolve();
      await releaseWrote.promise;
    }
    return write();
  }, () => ({ say: (fields) => said.push(fields) }));
  const releasing = triggers.release(id, key, { error: "The job failed at launch." }, (text) => text);
  releasing.catch(() => {});
  await releaseHeld.promise;
  // A run under the firing's key alone, as startRun's re-delivery or constraint fallback answers one: the firing's start
  // is handedRan's own write after it.
  const start = triggers.handedStart({ trigger_id: id, firing_id: key }, "a", async () => (await store.runs.create({ id: "run-apart", agentId: "a", revisionId: "rev-a", origin: { key } }), { run_id: "run-apart" }));
  const released = await releasing;
  assert.deepEqual([released.status, released.error?.code], ["failed", "host_released"], JSON.stringify(released));
  assert.deepEqual(await start, { run_id: "run-apart", replayed: false }, "the run exists: its start is answered, never refused");
  const row = await store.triggers.firing(id, key);
  assert.deepEqual([row.status, row.runId, row.error?.code], ["failed", null, "host_released"], JSON.stringify(row));
  assert.deepEqual(said.filter((f) => f.firing === key && f.run).map((f) => [f.condition, f.run]), [["trigger_run_after_release", "run-apart"]], JSON.stringify(said));
});

test("a host start whose start answers a run its own write never linked has the firing started with that run: handedRan links it, and the log says it fired once", async (t) => {
  const said = [];
  const { triggers, id, key, store } = await sentFiring(t, undefined, () => ({ say: (fields) => said.push(fields) }));
  // A run under the firing's key alone, as startRun's re-delivery or constraint fallback answers one.
  const apart = async () => (await store.runs.create({ id: "run-apart", agentId: "a", revisionId: "rev-a", origin: { key } }), { run_id: "run-apart" });
  assert.deepEqual(await triggers.handedStart({ trigger_id: id, firing_id: key }, "a", apart), { run_id: "run-apart", replayed: false });
  const row = await store.triggers.firing(id, key);
  assert.deepEqual([row.status, row.runId], ["started", "run-apart"], JSON.stringify(row));
  assert.deepEqual(said.filter((f) => f.firing === key && f.run).map((f) => [f.condition, f.run]), [["trigger_fired", "run-apart"]], JSON.stringify(said));
});

test("a host start whose start_by push finds the firing moved, because its run was written meanwhile, reads it again and answers that run, replayed, with no start of its own", async (t) => {
  const trap = { armed: false };
  const reached = held();
  const go = held();
  const { clock, triggers, id, key, store } = await sentFiring(t, async (write, change) => {
    if (!trap.armed || change.status !== "sent" || change.holdsAt === undefined) return write();
    reached.resolve();
    await go.promise;
    return write();
  }, (on) => storeReads(on));
  const { startBy } = await store.triggers.firing(id, key);
  // Under a minute before start_by: the start's check pushes start_by out a minute before its run is written.
  clock.to(new Date(startBy - 30_000).toISOString());
  trap.armed = true;
  const start = triggers.handedStart({ trigger_id: id, firing_id: key }, "a", async () => assert.fail("this start writes no run of its own"));
  await reached.promise;
  // Its check read the firing sent with no run and holds its push: the firing's run is written and starts it meanwhile.
  await store.runs.create({ id: "run-b", agentId: "a", revisionId: "rev-a", origin: { key }, firing: { triggerId: id, key } });
  go.resolve();
  const answer = await start.catch((error) => assert.fail(`the start refused (${error?.code}, ${error?.extra?.fields?.[0]?.reason}) where it reads the moved firing again and answers its run`));
  assert.deepEqual(answer, { run_id: "run-b", replayed: true });
  const row = await store.triggers.firing(id, key);
  assert.deepEqual([row.status, row.runId], ["started", "run-b"], JSON.stringify(row));
});

test("a release that lands while the engine is still writing its hook's 2xx waits for that write, and fails the firing host_released: never refused not_due as a firing not handed yet, and its trigger's room is free for the next firing", async (t) => {
  const host = await heldHost(t);
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const said = [];
  const reached = held();
  const go = held();
  const { store, triggers } = await engine(t, {
    launchHook: host.launchHook,
    say: (fields) => said.push(fields),
    // The engine's write of its hook's 2xx (sent), held until the test lets it go.
    store: settledThrough(on.store, async (write, change) => {
      if (change.status !== "sent") return write();
      reached.resolve();
      await go.promise;
      return write();
    }),
  }, { on });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  await triggers.receive(made.id, "evt-a", "{}");
  const key = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 1, "the host has the POST");
  host.open[0].writeHead(200).end();
  // The engine read the 2xx and holds its write: the firing is still due, in the engine's turn.
  await reached.promise;
  assert.equal((await store.triggers.firing(made.id, key)).status, "due");
  const releasing = triggers.release(made.id, key, { error: "The job failed at launch." }, (text) => text);
  const answered = { done: false };
  // Handled from here (a refusal can land before the test awaits it), and asserted below.
  releasing.then(() => (answered.done = true), () => (answered.done = true));
  await until(() => answered.done || said.some((f) => f.condition === "trigger_release_waits" && f.firing === key), "the release answered, or waits on the engine's turn");
  go.resolve();
  const released = await releasing;
  assert.deepEqual([released.status, released.error?.code], ["failed", "host_released"], JSON.stringify(released));
  const row = await store.triggers.firing(made.id, key);
  assert.deepEqual([row.status, row.runId, row.error?.code], ["failed", null, "host_released"], JSON.stringify(row));
  await triggers.receive(made.id, "evt-c", "{}");
  await until(() => host.open.length === 2, "the next firing handed to the host: the released one holds no room");
});

/** The 422 not_due a release is refused with, its words matching `words`. */
const releaseRefused = (words) => (error) => {
  const [issue] = error?.extra?.fields ?? [];
  assert.deepEqual([error?.code, issue?.field, issue?.reason], ["input_invalid", "firing_id", "not_due"], String(error?.stack ?? error));
  assert.match(issue.message, words);
  return true;
};

const CANCELLED = { error: "Its owner cancelled the job.", reason: "cancelled" };

test("a cancelled release that read its firing sent before the host's start wrote its run, and writes after that run, is refused run_started: the firing stays started with its run", { timeout: 30_000 }, async (t) => {
  const reached = held();
  const go = held();
  const wrote = held();
  const { triggers, id, key, told, store } = await sentFiring(t, async (write, change) => {
    if (change.status !== "skipped") return write();
    reached.resolve();
    await go.promise;
    try {
      return await write();
    } finally {
      wrote.resolve();
    }
  });
  const released = triggers.release(id, key, CANCELLED, (text) => text);
  released.catch(() => {});
  // The release holds its write; one refused before it ends the test here.
  await Promise.race([reached.promise, released]);
  const started = await triggers.handedStart({ trigger_id: id, firing_id: key }, "a", async (handed) => {
    const run = await hostRun(store, key, "run-host")(handed);
    go.resolve();
    await wrote.promise;
    return run;
  });
  assert.deepEqual(started, { run_id: "run-host", replayed: false });
  await assert.rejects(released, runStarted("run-host"));
  const row = await store.triggers.firing(id, key);
  assert.deepEqual([row.status, row.runId, row.error], ["started", "run-host", null], JSON.stringify(row));
  assert.deepEqual(told, [], "no trigger.failed");
});

test("a host start that checked its firing sent before a cancelled release wrote it, and writes its run after, is refused naming the release: no run is left, the firing stays skipped, and no trigger.failed goes out", { timeout: 30_000 }, async (t) => {
  const reached = held();
  const go = held();
  const { triggers, id, key, told, store } = await sentFiring(t, async (write, change) => {
    if (change.status !== "skipped") return write();
    reached.resolve();
    await go.promise;
    return write();
  });
  const releasing = triggers.release(id, key, CANCELLED, (text) => text);
  releasing.catch(() => {});
  // The release holds its write while the host's start checks its room; one refused before it ends the test here.
  await Promise.race([reached.promise, releasing]);
  const start = heldStart(triggers, store, id, key, "run-host");
  start.done.catch(() => {});
  await until(() => start.entered, "the host's start checked its room and is writing its run");
  go.resolve();
  const released = await releasing;
  assert.deepEqual([released.status, released.error?.code], ["skipped", "cancelled"], JSON.stringify(released));
  start.writing.resolve();
  await assert.rejects(start.done, (error) => {
    assert.deepEqual(error?.extra?.details, { reason: "host_released" }, String(error?.stack ?? error));
    return true;
  });
  assert.equal(await store.runs.get("run-host"), undefined, "no run written");
  const row = await store.triggers.firing(id, key);
  assert.deepEqual([row.status, row.runId, row.error?.code], ["skipped", null, "cancelled"], JSON.stringify(row));
  assert.deepEqual(told, [], "no trigger.failed");
});

test("two releases with different reasons that both read their firing sent: the first write takes it, and the other answers the firing as that one left it", { timeout: 30_000 }, async (t) => {
  for (const winner of ["skipped", "failed"]) await t.test(`the ${winner === "failed" ? "failed" : "cancelled"} one writes first`, async (t) => {
    const both = held();
    const won = held();
    const writes = new Set();
    const { triggers, id, key, told, store } = await sentFiring(t, async (write, change) => {
      if (change.status !== "skipped" && change.status !== "failed") return write();
      writes.add(change.status);
      if (writes.size === 2) both.resolve();
      await both.promise;
      if (change.status !== winner) await won.promise;
      try {
        return await write();
      } finally {
        if (change.status === winner) won.resolve();
      }
    });
    await store.triggers.update(id, { failuresInARow: 2 });
    const releases = [CANCELLED, { error: "The job failed at launch.", reason: "failed" }].map((body) => triggers.release(id, key, body, (text) => text));
    const [cancelled, failed] = await Promise.all(releases);
    const ends = winner === "failed" ? ["failed", "host_released", "The job failed at launch."] : ["skipped", "cancelled", CANCELLED.error];
    const first = winner === "failed" ? failed : cancelled;
    assert.deepEqual([first.status, first.error?.code, first.error?.message], ends, JSON.stringify(first));
    assert.deepEqual(cancelled, failed, "the same answer");
    const row = await store.triggers.firing(id, key);
    assert.deepEqual([row.status, row.error?.code, row.error?.message, row.runId], [...ends, null], JSON.stringify(row));
    assert.deepEqual(told, winner === "failed" ? [key] : [], "trigger.failed for a failure alone");
    assert.equal((await store.triggers.get(id)).failuresInARow, winner === "failed" ? 3 : 2);
  });
});

test("two releases that land while the engine is still writing its hook's 2xx both wait for that write and answer the same 200: one fails the firing host_released, the other finds it released, with one release said and one trigger.failed", { timeout: 30_000 }, async (t) => {
  const host = await heldHost(t);
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const said = [];
  const told = [];
  const reached = held();
  const go = held();
  // Each release's write, held until both releases have read the firing sent: the store's conditional write takes one.
  const both = held();
  let releaseWrites = 0;
  const { store, triggers } = await engine(t, {
    launchHook: host.launchHook,
    say: (fields) => said.push(fields),
    notify: (failed) => (told.push(failed.firing_key), "queued"),
    store: settledThrough(on.store, async (write, change) => {
      if (change.status === "sent") {
        reached.resolve();
        await go.promise;
      } else if (change.status === "failed") {
        if (++releaseWrites === 2) both.resolve();
        await both.promise;
      }
      return write();
    }),
  }, { on });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  await triggers.receive(made.id, "evt-a", "{}");
  const key = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 1, "the host has the POST");
  host.open[0].writeHead(200).end();
  await reached.promise;
  const answers = Promise.allSettled([1, 2].map(() => triggers.release(made.id, key, { error: "The job failed at launch." }, (text) => text)));
  const answered = { done: false };
  void answers.then(() => (answered.done = true));
  const waits = () => said.filter((f) => f.condition === "trigger_release_waits" && f.firing === key).length;
  await until(() => answered.done || waits() === 2, "both releases answered, or both wait on the engine's turn");
  go.resolve();
  const [one, two] = await answers;
  assert.deepEqual([one.status, two.status], ["fulfilled", "fulfilled"], String(one.reason?.stack ?? two.reason?.stack));
  assert.deepEqual([one.value.status, one.value.error?.code], ["failed", "host_released"], JSON.stringify(one.value));
  assert.deepEqual(two.value, one.value, "the same answer");
  const row = await store.triggers.firing(made.id, key);
  assert.deepEqual([row.status, row.runId, row.error?.code], ["failed", null, "host_released"], JSON.stringify(row));
  assert.equal(said.filter((f) => f.condition === "trigger_firing_released" && f.firing === key).length, 1, "one release said");
  assert.deepEqual(told, [key], "one trigger.failed");
  assert.equal((await store.triggers.get(made.id)).failuresInARow, 1, "one failure counted");
});

// The hook's try ends with no 2xx while a release waits on its turn: an answer the engine retries, or no answer in time.
for (const [what, endTry] of [["answers 503", (host) => host.open[0].writeHead(503).end()], ["is cut at its timeout", (host) => host.bounds[0].abort()]]) test(`a release that lands while the launch hook is still open waits for the engine's turn, and when the hook ${what} the firing stays due on its retry and the release is refused not_due as not handed yet: a firing the engine tries again is never released`, { timeout: 30_000 }, async (t) => {
  const host = await heldHost(t);
  const said = [];
  const told = [];
  const { store, triggers } = await engine(t, { launchHook: host.launchHook, say: (fields) => said.push(fields), notify: (failed) => (told.push(failed.firing_key), "queued") });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  await triggers.receive(made.id, "evt-a", "{}");
  const key = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 1, "the host has the POST, and holds its answer");
  const releasing = triggers.release(made.id, key, { error: "The job failed at launch." }, (text) => text);
  const answered = { done: false };
  // Handled from here (a refusal can land before the test awaits it), and asserted below.
  releasing.then(() => (answered.done = true), () => (answered.done = true));
  await until(() => answered.done || said.some((f) => f.condition === "trigger_release_waits" && f.firing === key), "the release answered, or waits on the engine's turn");
  assert.equal(answered.done, false, "the release waits while the hook is open");
  endTry(host);
  await assert.rejects(releasing, releaseRefused(/not been handed/));
  const row = await store.triggers.firing(made.id, key);
  assert.deepEqual([row.status, row.attempts, row.retryAt !== null, row.error?.code === "host_released"], ["due", 1, true, false], JSON.stringify(row));
  assert.equal((await store.triggers.get(made.id)).failuresInARow, 0, "no failure counted");
  assert.deepEqual(told, [], "no trigger.failed");
});
