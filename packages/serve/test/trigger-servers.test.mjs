// Several servers on one store, which tell each other nothing: a time that one saved is fired by another when it has gone,
// within LOOK_MS; what is due is read soonest first, a part at a time; a server drives no more firings at once than it has
// places for, and one without a place stays due, no try counted. Each server is an engine of its own on a store of its own
// (storeOn's `file`), so on Postgres (npm run test:pg) each has its own connections. A start makes its run as the
// product's does (runs-over-store.ts startRun): under the firing's key, of which the store takes one, and one that finds
// the key taken answers the run that has it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreConstraint } from "../dist/store/index.js";
import { BACKOFF_MS, Triggers } from "../dist/triggers.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";
import { fakeClock, LOOK_MS, until } from "./trigger-support.mjs";

const PLACES = 50;
const at = (ms) => new Date(ms).toISOString();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let servers = 0;
/** A server on `file`'s store: the firings whose run it made (`did`), and `kill()`, after which nothing it still does
 *  reaches the store, and its timer never fires. A start waits for `before` to make its run, and for `after` to answer. */
async function server(t, file, { clock = fakeClock(at(T0)), wakes, before = () => undefined, after = () => undefined } = {}) {
  const name = `s${++servers}`;
  const opened = await storeOn(t, { file, ...(file ? { role: "runner" } : {}) });
  let dead = false;
  const alive = (part) => new Proxy(part, {
    get: (of, name) => (typeof of[name] !== "function" ? of[name] : (...args) => (dead ? new Promise(() => {}) : of[name](...args))),
  });
  const store = { triggers: alive(opened.store.triggers), runs: alive(opened.store.runs), agents: alive(opened.store.agents), runOfOrigin: (key) => (dead ? new Promise(() => {}) : opened.store.runOfOrigin(key)) };
  const [did, said] = [[], []];
  let [now, most] = [0, 0];
  const engine = new Triggers({
    store, clock, ...(wakes ? { wakes: true } : {}),
    targetIssues: async () => [],
    start: async (target, _input, origin) => {
      most = Math.max(most, ++now);
      try {
        const key = origin.firing_key;
        await before(key);
        let id = `run-${name}-${key}`;
        try {
          await store.runs.create({ id, agentId: target.agent_id, revisionId: "rev-1", origin: { key } });
          did.push(key);
        } catch (error) {
          if (!(error instanceof StoreConstraint)) throw error;
          id = (await store.runOfOrigin(key)).runId;
        }
        await after(key);
        return { run_id: id };
      } finally {
        now--;
      }
    },
    message: async (_target, _input, key) => void did.push(key),
    settings: () => ({ mint: () => "not-a-secret-minted", remove: () => {} }),
    statusOf: async () => "completed",
    runOf: async (key) => {
      const found = await store.runOfOrigin(key);
      return found ? { run_id: found.runId } : null;
    },
    notify: () => "queued",
    say: (line) => void said.push(line),
  });
  t.after(() => engine.close());
  return { store: opened.store, file: opened.file, clock, engine, did, said, most: () => most, kill: () => ((dead = true), engine.close()) };
}
const starts = (id, extra = {}) => ({ name: id, source: { kind: "schedule", at: at(T0 + 60_000) }, target: { kind: "start_run", agent_id: "agent-1", input: { content: "Say hello." }, max_cost_usd: 0.5 }, ...extra });
/** `n` triggers due at once, written as rows: a create through the engine reads and arms for each. */
async function dueRows(store, n, { nextAt = T0 + 60_000, name = "due", target, catchupWindowS = null } = {}) {
  const ids = Array.from({ length: n }, (_, i) => `trg-${name}-${String(i).padStart(5, "0")}`);
  const one = (id) => store.triggers.create({ id, agentId: "agent-1", name: id, enabled: true, catchupWindowS, source: { kind: "schedule", at: at(nextAt) }, target: target ?? starts(id).target, nextAt });
  for (let i = 0; i < n; i += 50) await Promise.all(ids.slice(i, i + 50).map(one));
}
/** How many firings stand in each status, and the triggers a failure turned off. */
async function counts(file) {
  const db = await raw(file, { readOnly: true });
  try {
    const rows = await db.all("SELECT status, COUNT(*) AS n, MAX(attempts) AS tries FROM trigger_firings GROUP BY status ORDER BY status");
    const runs = await db.get("SELECT COUNT(*) AS n FROM run_origins");
    const off = await db.get("SELECT COUNT(*) AS n FROM triggers WHERE failures_in_a_row > 0 OR disabled IS NOT NULL");
    return { by: Object.fromEntries(rows.map((r) => [r.status, Number(r.n)])), tries: Math.max(0, ...rows.map((r) => Number(r.tries))), off: Number(off.n), runs: Number(runs.n) };
  } finally {
    await db.close();
  }
}
const wake = (run) => ({ kind: "message_run", run_id: run, input: {}, wake: { by: "run", reason: "look again", until: at(T0 + 86_400_000) } });

for (const wakes of [true, false]) test(`a time one server saved, and then it was killed: another fires it within ${LOOK_MS / 1000} s of the time, once (run wakes ${wakes ? "on" : "off"})`, async (t) => {
  const clock = fakeClock(at(T0));
  const b = await server(t, undefined, { clock, wakes });
  await agentWithRevision(b.store);
  await b.engine.start();
  await until(() => clock.timer !== null, 5_000, "B armed with nothing to do");
  assert.ok(clock.timer.at - T0 <= LOOK_MS, `B looks again in ${clock.timer.at - T0} ms`);
  const a = await server(t, b.file, { wakes });
  await a.engine.start();
  const { id } = await a.engine.create(starts("saved"));
  a.kill();
  // B's own timer alone, moved from look to look: nothing told it of the row.
  for (let n = 0; n < 5 && b.did.length === 0; n++) {
    const next = clock.timer.at;
    clock.to(at(next));
    await until(() => clock.timer !== null && clock.timer.at > next, 5_000, "B armed again");
    if (next >= T0 + 60_000) await until(() => b.did.length > 0, 2_000);
  }
  assert.equal(b.did.length, 1);
  assert.ok(clock.t <= T0 + 60_000 + LOOK_MS, `fired at ${clock.t - T0} ms`);
  await until(async () => (await b.store.triggers.firings(id))[0]?.status === "started", 5_000, "its firing started");
  assert.equal((await b.store.triggers.firings(id)).length, 1);
  assert.deepEqual(a.did, []);
});

/** Two servers with a clock each, on one store with agent-1, and one trigger due at T0 + 60 s. */
async function pair(t, a = {}, b = {}) {
  const one = await server(t, undefined, a);
  await agentWithRevision(one.store);
  const two = await server(t, one.file, b);
  await dueRows(one.store, 1);
  return [one, two];
}
const TRIGGER = "trg-due-00000";
/** The time a server's hand on a firing lasts once it has gone (triggers.ts HOLD_MS), and a look more. */
const HELD_MS = 120_000 + LOOK_MS;
/** `one`'s clock moved look by look until `done()`, at most `ms` of it. */
async function looks(one, ms, done) {
  for (const end = one.clock.t + ms; one.clock.t < end && !(await done()); await pause(20)) {
    await until(() => one.clock.timer !== null, 5_000, "armed");
    one.clock.to(at(Math.min(end, Math.max(one.clock.t, one.clock.timer.at))));
  }
}
/** TRIGGER's newest firing started by `one`: at once, or at its next look, when it found the other server's hand on it only
 *  after its clock's last move (the store's answers come in real time) and left it for that look. */
async function settled(one) {
  const started = async () => (await one.store.triggers.firings(TRIGGER))[0]?.status === "started";
  if (!(await until(started, 500))) await looks(one, LOOK_MS, started);
  await until(started, 10_000, "the firing started");
}
/** TRIGGER's newest firing started by one of two servers that look at once: at once, or, when each found the other's hand on
 *  it and left it, at a next look. */
async function eitherStarts(one, two) {
  const started = async () => (await one.store.triggers.firings(TRIGGER)).some((f) => f.status === "started");
  await until(started, 500);
  for (const each of [one, two]) await looks(each, LOOK_MS, started);
  await until(started, 10_000, "the firing started");
}

test("two servers look at one due trigger at the same moment: one firing, one run", async (t) => {
  const [one, two] = await pair(t);
  for (const each of [one, two]) each.clock.t = T0 + 60_000;
  await Promise.all([one.engine.start(), two.engine.start()]);
  await eitherStarts(one, two);
  for (const each of [one, two]) await looks(each, HELD_MS, () => false);
  assert.deepEqual(await counts(one.file), { by: { started: 1 }, tries: 0, off: 0, runs: 1 });
  assert.equal(one.did.length + two.did.length, 1);
});

for (const when of ["before", "after"]) test(`a server killed with a firing in hand, ${when} its run was made: the other finishes it, with one run`, async (t) => {
  const hand = Promise.withResolvers();
  const [one, two] = await pair(t, { [when]: (key) => (hand.resolve(key), new Promise(() => {})) });
  one.clock.t = T0 + 60_000;
  await one.engine.start();
  await hand.promise;
  one.kill();
  two.clock.t = T0 + 60_000;
  await two.engine.start();
  await pause(100);
  assert.deepEqual(two.did, [], "still in the first one's hand");
  await looks(two, HELD_MS, async () => (await two.store.triggers.firings(TRIGGER))[0].status === "started");
  await settled(two);
  assert.deepEqual(await counts(two.file), { by: { started: 1 }, tries: 0, off: 0, runs: 1 });
  assert.deepEqual([one.did.length, two.did.length], when === "before" ? [0, 1] : [1, 0]);
});

test("a firing whose next try has come and that another server has in hand is looked at again after the first wait, and is started once that server is gone", async (t) => {
  const hand = Promise.withResolvers();
  const [one, two] = await pair(t, { before: () => (hand.resolve(), new Promise(() => {})) });
  await one.store.triggers.record(TRIGGER, [{ key: "fir_tried_once", by: "schedule", nominalAt: T0, status: "due" }], { patch: { nextAt: null } });
  await one.store.triggers.settle(TRIGGER, "fir_tried_once", { attempts: 1, retryAt: T0 + 5_000, reason: "busy" });
  one.clock.t = two.clock.t = T0 + 60_000;
  await one.engine.start();
  await hand.promise;
  await two.engine.start();
  for (let look = 1; look <= 3; look++) {
    // Armed for the next look at large while it looks, and for this firing once it has left it.
    const wait = () => two.clock.timer && two.clock.timer.at - two.clock.t;
    await until(() => wait() === BACKOFF_MS[0], 10_000).then((come) => assert.ok(come, `after look ${look}: ${wait()} ms`));
    two.clock.to(at(two.clock.timer.at));
  }
  assert.deepEqual(two.did, [], "still in the first one's hand");
  one.kill();
  await looks(two, HELD_MS, async () => (await two.store.triggers.firings(TRIGGER))[0].status === "started");
  await settled(two);
  assert.deepEqual(await counts(two.file), { by: { started: 1 }, tries: 0, off: 0, runs: 1 });
  assert.deepEqual([one.did.length, two.did.length], [0, 1]);
});

for (const when of ["before", "after"]) test(`a server that is slow, not gone, comes back ${when} it made the run, another having finished the firing: one run, and nothing is fired again`, async (t) => {
  const [hand, back] = [Promise.withResolvers(), Promise.withResolvers()];
  const [one, two] = await pair(t, { [when]: () => (hand.resolve(), back.promise) });
  one.clock.t = T0 + 60_000;
  await one.engine.start();
  await hand.promise;
  two.clock.t = T0 + 60_000;
  await two.engine.start();
  await looks(two, HELD_MS, async () => (await two.store.triggers.firings(TRIGGER))[0].status === "started");
  await settled(two);
  const [{ runId }] = await two.store.triggers.firings(TRIGGER);
  one.clock.t = two.clock.t;
  back.resolve();
  await pause(200);
  for (const each of [one, two]) await looks(each, HELD_MS, () => false);
  assert.deepEqual(await counts(two.file), { by: { started: 1 }, tries: 0, off: 0, runs: 1 });
  assert.equal((await two.store.triggers.firings(TRIGGER))[0].runId, runId);
  assert.equal(one.did.length + two.did.length, 1);
});

test("a schedule due four times while no server looked: two servers start its latest time once, to catch up, and the three before it are one missed row", async (t) => {
  const one = await server(t);
  await agentWithRevision(one.store);
  const two = await server(t, one.file);
  const every = { kind: "schedule", every_s: 600, start_at: at(T0) };
  await one.store.triggers.create({ id: TRIGGER, agentId: "agent-1", name: "often", enabled: true, catchupWindowS: null, source: every, target: starts("x").target, nextAt: T0 + 600_000 });
  for (const each of [one, two]) each.clock.t = T0 + 2_460_000;
  await Promise.all([one.engine.start(), two.engine.start()]);
  await eitherStarts(one, two);
  for (const each of [one, two]) await looks(each, LOOK_MS, () => false);
  const rows = (await one.store.triggers.firings(TRIGGER)).map((f) => [f.status, f.nominalAt - T0, f.count ?? null]).sort();
  assert.deepEqual(rows, [["missed", 600_000, 3], ["started", 2_400_000, null]]);
  assert.equal((await counts(one.file)).runs, 1);
  assert.equal((await one.store.triggers.get(TRIGGER)).nextAt, T0 + 3_000_000);
});

test("due triggers are read soonest first, a part at a time, never all of them", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await dueRows(store, 3, { name: "late", nextAt: T0 + 2_000 });
  await dueRows(store, 3, { name: "early", nextAt: T0 + 1_000 });
  await dueRows(store, 1, { name: "not-yet", nextAt: T0 + 9_000 });
  const first = await store.triggers.due(T0 + 5_000, 4);
  assert.deepEqual(first.map((row) => row.id), ["trg-early-00000", "trg-early-00001", "trg-early-00002", "trg-late-00000"]);
  const rest = await store.triggers.due(T0 + 5_000, 4, first.at(-1));
  assert.deepEqual(rest.map((row) => row.id), ["trg-late-00001", "trg-late-00002"]);
  await store.triggers.update("trg-early-00000", { enabled: false });
  assert.equal((await store.triggers.due(T0 + 5_000, 9)).length, 5, "one turned off is not due");
});

for (const down of [false, true]) test(`250 triggers with no catch-up window, over a minute between one read of a hundred and the next: ${down ? "due while the server was down, each is missed" : "due while it ran, none is missed and each fires once"}`, async (t) => {
  const one = await server(t);
  await agentWithRevision(one.store);
  await dueRows(one.store, 250, { catchupWindowS: 0 });
  one.clock.t = T0 + 60_000 + (down ? 61_000 : 0);
  await one.engine.start();
  for (let n = 0; n < 4; n++) {
    await until(() => one.clock.timer !== null, 60_000, "armed");
    one.clock.to(at(one.clock.t + 61_000));
  }
  await until(async () => ((by) => (by.started ?? 0) + (by.missed ?? 0))((await counts(one.file)).by) === 250, 60_000, "every one started or missed");
  assert.deepEqual(await counts(one.file), { by: { [down ? "missed" : "started"]: 250 }, tries: 0, off: 0, runs: down ? 0 : 250 });
});

test("a server with no place left leaves the rest due, no try counted, and drives them as places come free, oldest first", async (t) => {
  let open;
  const held = new Promise((resolve) => (open = resolve));
  const one = await server(t, undefined, { before: () => held });
  await agentWithRevision(one.store);
  await dueRows(one.store, PLACES + 30);
  one.clock.t = T0 + 60_000;
  await one.engine.start();
  await until(async () => (await counts(one.file)).by.due === PLACES + 30, 20_000, "every one recorded due");
  // Longer than all the tries of a failing firing take: five minutes pass, look by look.
  for (let n = 0; n < 12; n++) {
    await until(() => one.clock.timer !== null, 5_000, "armed");
    one.clock.to(at(one.clock.t + LOOK_MS));
    await pause(20);
  }
  assert.equal(one.most(), PLACES, "no more at once than there are places");
  assert.deepEqual(await counts(one.file), { by: { due: PLACES + 30 }, tries: 0, off: 0, runs: 0 });
  open();
  await until(async () => (await counts(one.file)).by.started === PLACES + 30, 20_000, "every one started");
  assert.deepEqual(await counts(one.file), { by: { started: PLACES + 30 }, tries: 0, off: 0, runs: PLACES + 30 });
  assert.equal(new Set(one.did).size, one.did.length);
});

test("a person's run now is not behind the line: it is answered with its run while every place is taken", async (t) => {
  let open;
  const held = new Promise((resolve) => (open = resolve));
  let person = false;
  const one = await server(t, undefined, { before: () => (person ? undefined : held) });
  await agentWithRevision(one.store);
  const { id } = await one.engine.create(starts("mine", { source: { kind: "schedule", every_s: 86_400, start_at: at(T0 + 80_000_000) } }));
  await dueRows(one.store, PLACES + 5);
  one.clock.t = T0 + 60_000;
  await one.engine.start();
  await until(() => one.most() === PLACES, 10_000, "every place taken");
  person = true;
  const { firing } = await one.engine.fire(id, "now-1");
  assert.equal(firing.status, "started", JSON.stringify(firing));
  open();
  await until(async () => (await counts(one.file)).by.started === PLACES + 6, 20_000, "the rest started");
});

test("with run wakes off, a wake that has come stays as it is, and a hundred of them take no other trigger's place", async (t) => {
  const one = await server(t);
  await agentWithRevision(one.store);
  await one.store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  await dueRows(one.store, 150, { name: "asleep", nextAt: T0 + 1_000, target: wake("run-1") });
  await dueRows(one.store, 1, { name: "plain", nextAt: T0 + 60_000 });
  const before = await one.store.triggers.get("trg-asleep-00000");
  one.clock.t = T0 + 60_000;
  await one.engine.start();
  await until(async () => (await counts(one.file)).by.started === 1, 5_000, "the other trigger fired");
  assert.deepEqual((await counts(one.file)).by, { started: 1 }, "no firing of a wake");
  assert.deepEqual(await one.store.triggers.get("trg-asleep-00000"), before);
  await until(() => one.clock.timer !== null, 5_000, "armed");
  assert.equal(one.clock.timer.at - one.clock.t, LOOK_MS, "nor is the timer kept busy by them");
});

test(`a wake behind a run that waits for a person is looked at every ${LOOK_MS / 1000} s, one behind a run at work every half second, and it is told once the run is over`, async (t) => {
  const one = await server(t, undefined, { wakes: true });
  await agentWithRevision(one.store);
  const db = await raw(one.file);
  t.after(() => db.close());
  const stands = (state) => db.run("UPDATE runs SET state = ? WHERE id = 'run-1'", state);
  await one.store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  await stands("parked");
  await dueRows(one.store, 1, { name: "behind", nextAt: T0 + 1_000, target: wake("run-1") });
  one.clock.t = T0 + 1_000;
  await one.engine.start();
  const firing = async () => (await one.store.triggers.firings("trg-behind-00000"))[0];
  const armedFor = (ms) => until(() => one.clock.timer !== null && one.clock.timer.at - one.clock.t === ms, 5_000, `armed for ${ms} ms`);
  /** The timer that is armed now fires, and the tick it begins ends. */
  const next = async () => {
    const { at: time } = one.clock.timer;
    one.clock.to(at(time));
    await until(() => one.clock.timer !== null && one.clock.timer.at > time, 5_000, "armed again");
  };
  await until(async () => (await firing())?.waitsOn === "turn:run-1", 5_000, "it waits for the run's turn");
  // The wait itself is followed by one soon look: it reads where the run stands.
  await armedFor(500);
  await next();
  await armedFor(LOOK_MS);
  await next();
  await armedFor(LOOK_MS);
  assert.deepEqual(one.did, []);
  // The person answered: the run works again.
  await stands("running");
  await next();
  await armedFor(500);
  await next();
  await armedFor(500);
  assert.deepEqual(one.did, []);
  await stands("ended");
  const over = one.clock.timer.at;
  one.clock.to(at(over));
  await until(() => one.did.length === 1, 5_000, "told once the run is over");
  assert.equal(one.did[0], (await firing()).key);
  assert.equal(one.clock.t, over);
});

test("a firing in line here whose try failed on another server is not tried here before its next try", async (t) => {
  let open;
  const held = new Promise((resolve) => (open = resolve));
  const one = await server(t, undefined, { before: () => held });
  await agentWithRevision(one.store);
  await dueRows(one.store, PLACES + 1);
  one.clock.t = T0 + 60_000;
  await one.engine.start();
  await until(async () => one.most() === PLACES && (await counts(one.file)).by.due === PLACES + 1, 10_000, "one in line");
  const last = `trg-due-${String(PLACES).padStart(5, "0")}`;
  const [{ key }] = await one.store.triggers.pending(last);
  await one.store.triggers.settle(last, key, { attempts: 1, retryAt: one.clock.t + 5_000, reason: "busy" });
  open();
  await until(async () => (await counts(one.file)).by.started === PLACES, 10_000, "the others started");
  await pause(100);
  assert.equal((await one.store.triggers.firing(last, key)).status, "due");
  one.clock.to(at(one.clock.t + 5_000));
  await until(async () => (await one.store.triggers.firing(last, key)).status === "started", 5_000, "started at its next try");
});

// The number on Postgres is the design's; on one SQLite file the two servers share one writer, so fewer show the same.
// How long each half may take at most: a bound for one that hangs, not what it takes (that is written into the output).
const LONGEST_MS = 240_000;
const MANY = Number(process.env.AGENTRUN_TEST_DUE_ROWS) || (onPostgres ? 10_000 : 1_000);
test(`${MANY} triggers due in one second, two servers, one killed midway: each fires once, none fails, none is turned off`, { timeout: 2 * LONGEST_MS + 60_000 }, async (t) => {
  // Real time, so that what the killed server had in hand runs out as it does; the holds are read on this clock.
  let ahead = 0;
  const clock = () => {
    const mine = { now: () => T0 + 60_000 + ahead + (Date.now() - began), arm(fire, ms) { const timer = setTimeout(fire, ms); return { clear: () => clearTimeout(timer) }; } };
    return mine;
  };
  let began = Date.now();
  const a = await server(t, undefined, { clock: clock() });
  await agentWithRevision(a.store);
  const filling = Date.now();
  await dueRows(a.store, MANY);
  t.diagnostic(`${MANY} rows written in ${Date.now() - filling} ms`);
  const b = await server(t, a.file, { clock: clock() });
  began = Date.now();
  // The one to be killed first, and the other once it has fired: on a busy machine the other could fire them all before
  // it. The kill waits for no start of the other, so the rest is left to it.
  await a.engine.start();
  await until(() => a.did.length > 0, LONGEST_MS, "the first server fired one");
  const joined = b.engine.start();
  await until(() => a.did.length + b.did.length >= MANY / 2, LONGEST_MS, "half of them started");
  a.kill();
  await joined;
  // What it had in hand is free once its hold has run out: that time passes here at once.
  ahead = 121_000;
  // Read now and then only: each read counts every row.
  for (const end = Date.now() + LONGEST_MS; (await counts(a.file)).by.started !== MANY; await pause(500)) assert.ok(Date.now() < end, "every one started");
  const took = Date.now() - began;
  assert.deepEqual(await counts(a.file), { by: { started: MANY }, tries: 0, off: 0, runs: MANY });
  const runs = [...a.did, ...b.did];
  assert.equal(new Set(runs).size, runs.length, "none started twice");
  assert.ok(a.did.length > 0 && b.did.length > 0, `A ${a.did.length}, B ${b.did.length}`);
  t.diagnostic(`${MANY} fired in ${took} ms: A ${a.did.length} before it was killed, B ${b.did.length}`);
});
