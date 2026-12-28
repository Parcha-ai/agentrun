// A runner whose event loop is held longer than a lease (a long synchronous step: a cut of a long text, a garbage
// collection over a large heap) keeps its claims when its renew keeper (renew-keeper.ts) renews them meanwhile, from a
// thread of its own. Without one, its leases run out during the hold, another runner claims the run within a poll, and
// the held runner loses it when its loop comes back. A hold longer than the keeper covers (maxHoldMs) still lets the run
// go, as before: a runner whose loop never comes back does not keep its runs.
//
// The hold is this test's own thread held (Atomics.wait), the runner's loop with it. The other runner is a thread of its
// own that tries to claim the run every 100 ms through the hold, as a free runner polls. Where that runner is to get the
// run, the hold lasts until it has it: a held runner back before then renews a lapsed claim nobody took.
// Runs only on Postgres (AGENTRUN_TEST_PG_URL; `npm run test:pg`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { startRunner } from "../dist/runner/runner.js";
import { startRenewKeeper } from "../dist/runner/renew-keeper.js";
import { fauxLoops, observed, queue, recorder, stores, until } from "./runner-support.mjs";
import { PG_URL, postgresOnly } from "./store-target.mjs";

const PG = postgresOnly("a renew keeper's own connection to the runner's Postgres store");
const LEASE_MS = 6_000;
const RENEW_EVERY_MS = 2_000;
const MARGIN_MS = 1_000;
const TIMING = { leaseMs: LEASE_MS, renewEveryMs: RENEW_EVERY_MS, stopMarginMs: MARGIN_MS, pollMs: 50, commandPollMs: 50 };
/** Longer than a lease: without a keeper, the run's lease runs out during it. */
const HOLD_MS = 10_000;
/** The longest a hold waits for the other runner to claim the run: only a fault reaches it. */
const CLAIM_BOUND_MS = 60_000;
const WAIT_MS = 15_000;

/** Holds this thread's event loop for `ms`, as a long synchronous step does. */
const holdLoop = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const STORE = new URL("../dist/store/index.js", import.meta.url).href;
/** Runner B, in a thread of its own: tries to claim `runId` every 100 ms for `ms`. `answer` is the epoch it claimed, or null.
 *  `claimed[0]` turns 1, and is notified, as soon as it has the run, for a held thread to wait on. */
function otherRunner(schema, runId, ms) {
  const claimed = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { openPostgresStore } = await import(workerData.STORE);
      const store = await openPostgresStore({ url: workerData.url, schema: workerData.schema, role: "runner", poolSize: 1, env: {} });
      parentPort.postMessage("ready");
      const end = Date.now() + workerData.ms;
      let epoch = null;
      while (Date.now() < end && epoch === null) {
        const claim = await store.claim(workerData.runId, "runner-b", { leaseMs: 60_000 }).catch(() => null);
        if (claim) {
          epoch = claim.epoch;
          Atomics.store(workerData.claimed, 0, 1);
          Atomics.notify(workerData.claimed, 0);
        }
        else await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await store.close();
      parentPort.postMessage({ epoch });
    })().catch((error) => parentPort.postMessage({ error: String(error) }));
  `, { eval: true, workerData: { STORE, url: PG_URL, schema, runId, ms, claimed } });
  let ready;
  const started = new Promise((resolve) => (ready = resolve));
  const answer = new Promise((resolve, reject) => {
    worker.on("message", (said) => (said === "ready" ? ready() : said.error ? reject(new Error(said.error)) : resolve(said.epoch)));
    worker.on("error", reject);
  });
  return { started, answer, claimed };
}

/** Runner A holding run-1, its loop committing; its keeper started (unless `keeper: false`) and ready. */
async function held(t, { keeper: keep = true, maxHoldMs } = {}) {
  const opened = await stores({ runners: 1 });
  // stores() names its Postgres schema in its file: `pg:<schema>`.
  opened.schema = opened.file.replace(/^pg:/, "");
  const record = recorder();
  await queue(opened.server, "run-1");
  const lines = [];
  const keeper = keep ? startRenewKeeper({ url: PG_URL, schema: opened.schema, leaseMs: LEASE_MS, renewEveryMs: RENEW_EVERY_MS, slackMs: 500, tickMs: 100, ...(maxHoldMs ? { maxHoldMs } : {}), onLine: (line) => lines.push(line) }) : undefined;
  if (keeper) {
    t.after(() => keeper.close());
    await until(() => lines.some((line) => line.kind === "ready" || line.kind === "error"), "the keeper opened its connection", WAIT_MS);
    assert.deepEqual(lines, [{ kind: "ready" }]);
  }
  const faux = fauxLoops({ turns: 100_000, turnMs: 50 });
  const events = [];
  const runner = startRunner({ store: observed(opened.runners[0], record), createLoop: faux.createLoop, name: "runner-a", onEvent: (event) => events.push(event), ...TIMING, ...(keeper ? { keeper } : {}) });
  t.after(() => runner.close());
  await until(() => record.commits.some((commit) => commit.epoch === 1), "runner A commits under its claim", WAIT_MS);
  return { opened, record, events, lines };
}

const lost = (events) => events.filter((event) => event.type === "claim-lost");

test("without a keeper, a hold longer than the lease loses the run: another runner claims it during the hold", PG, async (t) => {
  const { opened, events } = await held(t, { keeper: false });
  const other = otherRunner(opened.schema, "run-1", HOLD_MS + 2_000);
  await other.started;
  holdLoop(HOLD_MS);
  assert.equal(await other.answer, 2, "runner B claimed the run at the next epoch while runner A's loop was held");
  await until(() => lost(events).length > 0, "runner A loses its claim once its loop is back", WAIT_MS);
});

test("with a keeper, a hold longer than the lease keeps the run: no other runner claims it, and the held runner goes on under its claim", PG, async (t) => {
  const { opened, record, events, lines } = await held(t);
  const other = otherRunner(opened.schema, "run-1", HOLD_MS + 2_000);
  await other.started;
  holdLoop(HOLD_MS);
  assert.equal(await other.answer, null, "runner B never claimed the run");
  await until(() => events.some((event) => event.type === "claim-revived"), "runner A's late deadline renews its claim", WAIT_MS);
  assert.deepEqual(lost(events), [], "runner A lost nothing");
  const kept = lines.filter((line) => line.kind === "kept");
  assert.ok(kept.length >= 2, `the keeper renewed in the held loop's place, once per renew interval: ${JSON.stringify(kept)}`);
  assert.ok(kept.every((line) => line.renewed === 1 && line.fenced === 0), "each renewed run-1's live lease");
  const commits = record.commits.length;
  await until(() => record.commits.length > commits && record.commits.at(-1).epoch === 1, "runner A commits again under epoch 1", WAIT_MS);
  const run = await opened.server.runs.get("run-1");
  assert.equal(run.epoch, 1);
  assert.equal(run.runner, "runner-a");
});

for (let n = 1; n <= 20; n++) // temporary
test(`a hold longer than the keeper covers lets the run go: the keeper stops, the lease runs out, and another runner claims it (${n})`, PG, async (t) => { // temporary
  const { opened, events, lines } = await held(t, { maxHoldMs: 3_000 });
  const other = otherRunner(opened.schema, "run-1", CLAIM_BOUND_MS + 2_000);
  await other.started;
  const hold = Atomics.wait(other.claimed, 0, 0, CLAIM_BOUND_MS);
  assert.notEqual(hold, "timed-out", `runner B never got the run: runner A's loop was held ${CLAIM_BOUND_MS} ms for it`);
  assert.equal(await other.answer, 2, "runner B claimed the run at the next epoch");
  await until(() => lost(events).length > 0, "runner A loses its claim", WAIT_MS);
  assert.ok(lines.filter((line) => line.kind === "kept").every((line) => line.heldMs <= 3_000), "the keeper renewed only within its bound");
});

// temporary
test("temporary: a hold that ends before the lease does leaves the run with the held runner", PG, async (t) => {
  const { opened, record, events } = await held(t, { maxHoldMs: 3_000 });
  const other = otherRunner(opened.schema, "run-1", 12_000);
  await other.started;
  // The hold starts just after a renew of runner A's, so its lease ends about 8.5 s into the hold whatever the machine.
  const renews = () => record.calls.filter((call) => call.op === "renew").length;
  const before = renews();
  await until(() => renews() > before, "runner A renews", WAIT_MS);
  holdLoop(7_000);
  assert.equal(await other.answer, null, "runner B never claimed the run");
  assert.ok(events.some((event) => event.type === "claim-revived"), "runner A's late deadline renewed its claim");
  assert.deepEqual(lost(events), [], "runner A lost nothing");
});
