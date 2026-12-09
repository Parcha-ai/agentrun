// A claim's renew on Postgres while this process's own event loop is held (a run's long synchronous step on its runner).
// The renew is one statement on its own on the lease connection (PgConnection.leaseAll): one sent before a hold lands in
// the database, and its answer, come during the hold, is read once the hold ends, even past the renew's deadline. Its
// fences are the ones the transaction kept: a stale epoch neither renews nor takes the run, of a revive and a claim racing
// for a lapsed lease exactly one wins, and a hold longer than the lease loses the claim to the next runner, never to two.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { openPostgresStore } from "../dist/store/index.js";
import { Fenced } from "../dist/store/store.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const ONLY = postgresOnly("a claim renew on Postgres as one statement");

/** Holds this process's event loop for `ms`: synchronous work, as a run's long step on its runner is. */
function hold(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

/** A link to the test Postgres that passes each chunk on `ms` later, each way, in a process of its own: unlike
 *  store-target.mjs's farLink it goes on passing chunks while this process's event loop is held, as the network to a
 *  database does. Its URL; the process ends with the test. */
async function remoteLink(t, ms) {
  const target = new URL(PG_URL);
  const script = `
    const { createServer, connect } = require("node:net");
    const [host, port, ms] = process.argv.slice(1);
    const server = createServer((socket) => {
      const upstream = connect(Number(port), host);
      for (const [from, to] of [[socket, upstream], [upstream, socket]]) {
        from.setNoDelay(true);
        from.on("error", () => undefined);
        from.on("data", (chunk) => setTimeout(() => to.writable && to.write(chunk), Number(ms)));
        from.on("close", () => setTimeout(() => to.destroy(), Number(ms)));
      }
    });
    server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\\n"));`;
  const link = spawn(process.execPath, ["-e", script, target.hostname, target.port || "5432", String(ms)], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => link.kill());
  const port = await new Promise((resolve, reject) => {
    link.stdout.once("data", (data) => resolve(Number(String(data).trim())));
    link.once("exit", (code) => reject(new Error(`the link exited ${code}`)));
  });
  const url = new URL(PG_URL);
  url.host = `127.0.0.1:${port}`;
  return url.toString();
}

/** A store on a fresh schema over a remote link of `ms` each way, on the wall clock, holding queued run run-1. The schema
 *  is made, and the run queued, over a direct connection first: the link's round trips are for the claims. */
async function remoteStore(t, ms) {
  const schema = await freshSchema();
  t.after(() => dropSchema(schema));
  const direct = await openPostgresStore({ url: PG_URL, schema, role: "server" });
  await queued(direct);
  await direct.close();
  const url = await remoteLink(t, ms);
  const store = await openPostgresStore({ url, schema, role: "server" });
  t.after(() => store.close());
  return store;
}

const row = async (store) => {
  const run = await store.runs.get("run-1");
  return { runner: run.runner, epoch: run.epoch, until: run.claimedUntil };
};

test("a renew sent before a hold of the event loop longer than its deadline lands, and is read as renewed once the hold ends", ONLY, async (t) => {
  const store = await remoteStore(t, 50);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  // The lease connection opened by a first renew, so the next one is written at once.
  const [warm] = await store.renewMany([claim], { leaseMs: 30_000 });
  assert.equal(warm.kind, "renewed");
  const renewing = store.renewMany([warm], { leaseMs: 30_000, deadlineMs: 1_000 });
  renewing.catch(() => undefined);
  // Sent; its answer comes back about 100 ms on, while the loop is held past the renew's 1 s deadline (a run's long
  // synchronous step, as a runner's 12 s holds past the 8 s LEASE_DEADLINE_MS were), well inside the 30 s lease.
  // The hold runs in the check phase (setImmediate), as a run's work does outside the timers phase: once it ends, the
  // loop's next turn runs the overdue deadline before it reads the socket, so the answer is read only if the late
  // deadline gives it that turn (wallBound).
  await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setImmediate(() => resolve(hold(1_500))));
  const [renewed] = await renewing;
  assert.equal(renewed.kind, "renewed", "the database took the renew: a held loop never throws its answer away");
  assert.ok(renewed.until > warm.until, `the lease moved on: ${warm.until} -> ${renewed.until}`);
  assert.deepEqual(await row(store), { runner: "runner-a", epoch: 1, until: renewed.until });
});

test("a renew under a stale epoch neither renews nor takes the run back, held or revived: the next claim's lease stands", ONLY, async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const stale = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  clock.now += 2_000;
  const taken = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  assert.equal(taken.epoch, 2);
  const before = await row(store);
  for (const revive of [false, true]) {
    const [answer] = await store.renewMany([stale], { leaseMs: 30_000, revive });
    assert.ok(answer instanceof Fenced, `revive ${revive}: ${JSON.stringify(answer)}`);
    assert.deepEqual(await row(store), before, `revive ${revive}: the run is runner-b's, its lease as it was`);
  }
  // The same claim under its own runner's name with another's epoch: fenced too.
  const [forged] = await store.renewMany([{ ...stale, runner: "runner-b" }], { leaseMs: 30_000, revive: true });
  assert.ok(forged instanceof Fenced);
  const [own] = await store.renewMany([taken], { leaseMs: 30_000 });
  assert.equal(own.kind, "renewed", "the claim that holds the run renews");
});

test("a revive and a claim racing for a lapsed lease: exactly one wins, and the run is that one's", ONLY, async (t) => {
  const { store, clock } = await storeOn(t);
  for (let i = 0; i < 20; i++) {
    const runId = `race-${i}`;
    await queued(store, runId);
    const lapsed = await store.claim(runId, "runner-a", { leaseMs: 1_000 });
    clock.now += 2_000;
    const [[revived], claimed] = await Promise.all([store.renewMany([lapsed], { leaseMs: 30_000, revive: true }), store.claim(runId, "runner-b", { leaseMs: 30_000 })]);
    const aWon = revived.kind === "renewed";
    const bWon = claimed !== null;
    assert.equal(Number(aWon) + Number(bWon), 1, `race ${i}: revive ${revived.kind ?? revived.name}, claim ${claimed ? `epoch ${claimed.epoch}` : "none"}`);
    const run = await store.runs.get(runId);
    assert.deepEqual([run.runner, run.epoch], aWon ? ["runner-a", 1] : ["runner-b", 2], `race ${i}: the run is the winner's`);
  }
});

test("a hold longer than the lease loses the claim cleanly: the next runner takes the run, and the held one's renews are fenced", ONLY, async (t) => {
  const store = await remoteStore(t, 5);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 600 });
  const [warm] = await store.renewMany([claim], { leaseMs: 600 });
  // Held past the whole lease with nothing sent: the run's lease lapses in the database.
  hold(1_200);
  const taken = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  assert.equal(taken?.epoch, 2, "the next runner takes the lapsed run");
  for (const revive of [false, true]) {
    const [answer] = await store.renewMany([warm], { leaseMs: 30_000, revive });
    assert.ok(answer instanceof Fenced, `the held runner's renew (revive ${revive}) is fenced: ${JSON.stringify(answer)}`);
  }
  assert.deepEqual(await row(store).then(({ runner, epoch }) => [runner, epoch]), ["runner-b", 2], "one owner: the run is runner-b's");
});
