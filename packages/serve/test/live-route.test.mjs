// GET /v2/live, the liveness check, answers from memory alone: 200 while the event loop turns, 503 once it was held past
// its bound within the last 5 s, and never a read of the store, so a store that fails every call, or a Postgres pool whose
// every client is held, leaves it 200. GET /v2/health, the readiness check, reads the store; on Postgres its reads take a
// connection of their own (Store.readiness), so it still answers 200 within its budget while the pool is full, and that
// connection is closed with the server.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { within } from "./runner-support.mjs";
import { serve } from "./support.mjs";
import { atTestEnd, client as pgClient, connectionsLeft, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { DEFAULT_LIVE_STALL_MS, LIVE_WINDOW_MS, liveStallMsOf, LoopWatch } = await import("../dist/liveness.js");
const { listenFirst } = await import("../dist/listen-first.js");
const { openStore } = await import("../dist/store/index.js");
const { HEALTH_STORE_MS } = await import("../dist/host.js");

/** A LoopWatch on a clock the test moves, ticked by the test (never started): `advance(ms)` moves the clock and ticks once,
 *  `steady(ms)` ticks every 250 ms over `ms` as a free loop's timer does. */
function watchOnClock(stallMs = 2_000) {
  let now = 0;
  const watch = new LoopWatch({ stallMs, now: () => now, tickMs: 250, windowMs: 5_000 });
  return {
    watch,
    advance(ms) {
      now += ms;
      watch.tick();
    },
    steady(ms) {
      for (let at = 0; at < ms; at += 250) this.advance(250);
    },
  };
}

/** GET `path` on `server`, with no credential: its status, body and how long it took (ms). */
async function get(server, path) {
  const started = performance.now();
  const answer = await fetch(`http://127.0.0.1:${server.port}${path}`, { signal: AbortSignal.timeout(30_000) });
  const text = await answer.text();
  return { status: answer.status, body: text ? JSON.parse(text) : undefined, ms: performance.now() - started };
}

test("the loop watch reads a hold of the loop past its bound as stalled for the window after it, and live again once it is past", () => {
  const clock = watchOnClock(2_000);
  clock.steady(1_000);
  assert.deepEqual(clock.watch.answer(), { status: "ok", checks: { event_loop: "ok" } });
  // A tick 1.5 s late: held under the bound.
  clock.advance(1_750);
  assert.equal(clock.watch.answer().status, "ok", "a hold under the bound is live");
  // A tick 3 s late: held past it.
  clock.advance(3_250);
  assert.deepEqual(clock.watch.answer(), { status: "failing", checks: { event_loop: "stalled" } });
  // Still within the window: still stalled.
  clock.steady(4_500);
  assert.equal(clock.watch.answer().status, "failing", "a stall counts for the whole window after it");
  // Past the window, the loop turning all along: live again.
  clock.steady(750);
  assert.deepEqual(clock.watch.answer(), { status: "ok", checks: { event_loop: "ok" } });
});

test("a hold still going when the answer is read counts, before the late tick comes", () => {
  let now = 0;
  const watch = new LoopWatch({ stallMs: 2_000, now: () => now, tickMs: 250, windowMs: 5_000 });
  now = 250;
  watch.tick();
  // The loop held since: no tick has come for 3 s.
  now = 3_250;
  assert.equal(watch.answer().status, "failing");
  assert.equal(watch.heldMs(), 2_750);
});

test("AGENTRUN_LIVE_STALL_MS sets the bound; unset, empty or not a number of 1 ms or more reads as the default", () => {
  assert.equal(DEFAULT_LIVE_STALL_MS, 2_000);
  assert.equal(LIVE_WINDOW_MS, 5_000);
  assert.equal(liveStallMsOf({}), DEFAULT_LIVE_STALL_MS);
  assert.equal(liveStallMsOf({ AGENTRUN_LIVE_STALL_MS: "" }), DEFAULT_LIVE_STALL_MS);
  assert.equal(liveStallMsOf({ AGENTRUN_LIVE_STALL_MS: "soon" }), DEFAULT_LIVE_STALL_MS);
  assert.equal(liveStallMsOf({ AGENTRUN_LIVE_STALL_MS: "0" }), DEFAULT_LIVE_STALL_MS);
  assert.equal(liveStallMsOf({ AGENTRUN_LIVE_STALL_MS: " 5000 " }), 5_000);
});

test("GET /v2/live answers 200 with no credential while the loop turns, 503 after a stall past its bound, and 200 again once the stall is past the window", { timeout: 120_000 }, async (t) => {
  const clock = watchOnClock(2_000);
  const server = await serve(t, { runner: false, loopWatch: clock.watch });
  clock.steady(1_000);
  const live = await get(server, "/v2/live");
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.deepEqual(live.body, { status: "ok", checks: { event_loop: "ok" } }, "a small body: no path, size or version");
  clock.advance(2_750);
  const stalled = await get(server, "/v2/live");
  assert.equal(stalled.status, 503, JSON.stringify(stalled.body));
  assert.deepEqual(stalled.body, { status: "failing", checks: { event_loop: "stalled" } });
  clock.steady(5_000);
  const again = await get(server, "/v2/live");
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(again.body, { status: "ok", checks: { event_loop: "ok" } });
});

test("GET /v2/live reads no store: with a store that throws on every call, health reads failing and live still answers 200", { timeout: 120_000 }, async (t) => {
  // The server's own store, through a double that passes every call through until `broken`, then throws on any: a call of
  // the store's own (claim, close) or of one of its parts (agents.get, runs.list).
  let broken = false;
  const requestCalls = new AsyncLocalStorage();
  const liveCalls = [];
  const healthCalls = [];
  const callsByPath = new Map([["/v2/live", liveCalls], ["/v2/health", healthCalls]]);
  const { promise: feedCanStart, resolve: allowFeed } = Promise.withResolvers();
  const { promise: feedReady, resolve: firstFeedReadDone } = Promise.withResolvers();
  const { promise: feedRead, resolve: feedReadStarted } = Promise.withResolvers();
  const deny = (what) => {
    requestCalls.getStore()?.push(what);
    if (what === "runs.changedSince") feedReadStarted();
    throw new Error(`the store was called: ${what}`);
  };
  const guarded = (what, fn, self) => (...args) => {
    if (broken) return deny(what);
    const result = fn.apply(self, args);
    if (what === "runs.changesHead") return result.then(async (head) => { await feedCanStart; return head; });
    if (what === "runs.changedSince") return result.then((page) => { firstFeedReadDone(); return page; });
    return result;
  };
  const throwing = async (options) => {
    const real = await openStore(options);
    // Every part, and every part of a part (the readiness reads' agents and runners on Postgres), its calls guarded.
    const part = (name, value) => new Proxy(value, {
      get(target, key) {
        const inner = Reflect.get(target, key);
        if (typeof inner === "function") return guarded(`${name}.${String(key)}`, inner, target);
        return inner !== null && typeof inner === "object" ? part(`${name}.${String(key)}`, inner) : inner;
      },
    });
    return new Proxy(real, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value === "function") return guarded(String(key), value, target);
        return value !== null && typeof value === "object" && value !== target ? part(String(key), value) : value;
      },
    });
  };
  if (PG_URL) await onPostgresSchema(4);
  t.after(() => allowFeed());
  const listener = await listenFirst({ host: "127.0.0.1", port: 0, data: tmpdir(), env: {} });
  assert.ok(listener);
  const server = await serve(t, { runner: false, openStore: throwing, listener }).catch((error) => {
    listener.close();
    throw error;
  });
  const [handle] = listener.listeners("request");
  listener.off("request", handle);
  listener.on("request", (req, res) => {
    const dispatch = () => requestCalls.run(callsByPath.get(req.url), () => handle(req, res));
    if (req.url !== "/v2/live") return dispatch();
    // Let startup finish before breaking the store, even when the live request arrived first.
    allowFeed();
    void feedReady.then(() => {
      broken = true;
      return feedRead;
    }).then(dispatch);
  });
  assert.equal((await get(server, "/v2/health")).status, 200, "health reads the store while it works");
  try {
    const [live] = await Promise.all([
      get(server, "/v2/live"),
      within(feedRead, "the run-change feed read the broken store during GET /v2/live", 10_000),
    ]);
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.deepEqual(live.body, { status: "ok", checks: { event_loop: "ok" } });
    assert.deepEqual(liveCalls, [], "live called nothing of the store");
    // The same double is the server's store: health, which reads it, fails.
    const health = await get(server, "/v2/health");
    assert.equal(health.status, 503, `health reads the double, and fails: ${JSON.stringify(health.body)}`);
    assert.equal(health.body.checks.store, "does_not_open");
    assert.ok(healthCalls.length > 0, "the double was called by health");
  } finally {
    // The server's stop closes the real store.
    broken = false;
  }
});

test("while the server is still starting, GET /v2/live answers 200 and health still answers warming", { timeout: 60_000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), "agentrun-live-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const listener = await listenFirst({ host: "127.0.0.1", port: 0, data, env: {} });
  t.after(() => new Promise((done) => listener.close(done)));
  const server = { port: listener.address().port };
  const live = await get(server, "/v2/live");
  assert.equal(live.status, 200);
  assert.deepEqual(live.body, { status: "ok", checks: { event_loop: "ok" } });
  const health = await get(server, "/v2/health");
  assert.equal(health.status, 503);
  assert.equal(health.body.status, "warming");
  assert.equal(health.body.checks.store, "opening");
});

/** A server on its own Postgres schema (AGENTRUN_STORE_URL and AGENTRUN_STORE_SCHEMA, as it reads them with no launcher),
 *  its pool `poolSize` clients: the schema's name. Both variables are put back, and the schema dropped, at the test's end. */
async function onPostgresSchema(poolSize) {
  const schema = await freshSchema();
  const names = ["AGENTRUN_STORE_URL", "AGENTRUN_STORE_SCHEMA", "AGENTRUN_STORE_POOL_SIZE"];
  const before = names.map((name) => process.env[name]);
  Object.assign(process.env, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema, AGENTRUN_STORE_POOL_SIZE: String(poolSize) });
  atTestEnd(async () => {
    names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
  });
  return schema;
}

/** The test database's backends named `name` (an application_name), waiting on a lock or not. */
async function backends(admin, name, { waiting = false } = {}) {
  const { rows } = await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1${waiting ? " AND wait_event_type = 'Lock'" : ""}`, [name]);
  return rows[0].n;
}

/** A server on its own Postgres schema whose pool of `POOL` clients is held whole while `check` runs: reads of the runs
 *  table, which the test locks, wait on that lock (up to the store's busy wait, 10 s), each holding its client, with more
 *  reads than clients so some wait in the pool's queue too. The lock is let go after `check`, and the held reads then
 *  answer (404: no such run). */
async function whilePoolHeld(t, check) {
  const POOL = 4;
  const schema = await onPostgresSchema(POOL);
  const server = await serve(t, { runner: false });
  // `locker` holds the lock in its transaction; `admin` reads pg_stat_activity, which a transaction reads once.
  const locker = await pgClient(schema);
  const admin = await pgClient();
  t.after(() => Promise.all([locker.end(), admin.end()]));
  await locker.query("BEGIN");
  await locker.query("LOCK TABLE runs IN ACCESS EXCLUSIVE MODE");
  const reads = [];
  try {
    for (let i = 0; i < POOL + 4; i++) {
      // The server's own store, through its API: a run read takes one of the pool's clients and waits on the lock.
      reads.push(fetch(`${server.baseUrl}/runs/run_${String(i).padStart(26, "0")}`, { headers: { authorization: `Bearer ${server.token}` }, signal: AbortSignal.timeout(60_000) }).then((r) => r.status, () => "failed"));
    }
    const held = () => backends(admin, `agentrun-store:${schema}`, { waiting: true });
    const until = Date.now() + 20_000;
    while ((await held()) < POOL) {
      assert.ok(Date.now() < until, "the reads hold every client of the pool");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await check({ server, schema, admin });
    assert.equal(await held(), POOL, "the pool was held all along");
  } finally {
    await locker.query("ROLLBACK");
  }
  for (const status of await Promise.all(reads)) assert.equal(status, 404);
}

test("on Postgres, with every client of the store's pool held, GET /v2/live answers 200 at once", { ...postgresOnly("the store's pool"), timeout: 180_000 }, async (t) => {
  await whilePoolHeld(t, async ({ server }) => {
    for (let i = 0; i < 5; i++) {
      const live = await get(server, "/v2/live");
      assert.equal(live.status, 200, JSON.stringify(live.body));
      assert.ok(live.ms < 1_000, `live answered in ${Math.round(live.ms)} ms`);
    }
  });
});

test("on Postgres, with every client of the store's pool held, GET /v2/health answers 200 within its budget on the readiness connection", { ...postgresOnly("the store's readiness connection"), timeout: 180_000 }, async (t) => {
  await whilePoolHeld(t, async ({ server, schema, admin }) => {
    for (let i = 0; i < 3; i++) {
      const health = await get(server, "/v2/health");
      assert.equal(health.status, 200, JSON.stringify(health.body));
      assert.deepEqual(health.body, { status: "ok", checks: { store: "ok", disk: "ok" }, read_ahead: { missed: 0, failed: 0 } }, "the same body as ever");
      assert.ok(health.ms < HEALTH_STORE_MS, `health answered in ${Math.round(health.ms)} ms, within its ${HEALTH_STORE_MS} ms`);
    }
    assert.equal(await backends(admin, `agentrun-store-ready:${schema}`), 1, "health read on the readiness connection");
  });
});

test("on Postgres, the readiness connection is opened by health's read and closed with the server", { ...postgresOnly("the store's readiness connection"), timeout: 180_000 }, async (t) => {
  const schema = await onPostgresSchema(4);
  const server = await serve(t, { runner: false });
  const admin = await pgClient();
  t.after(() => admin.end());
  assert.equal((await get(server, "/v2/health")).status, 200);
  assert.equal(await backends(admin, `agentrun-store-ready:${schema}`), 1, "one readiness connection, kept");
  assert.equal((await get(server, "/v2/health")).status, 200);
  assert.equal(await backends(admin, `agentrun-store-ready:${schema}`), 1, "the same one again: a pool of one");
  await server.stop();
  assert.deepEqual((await connectionsLeft([schema])).filter((line) => line.includes("agentrun-store")), [], "no connection of the server's store is left open, the readiness one among them");
});
