// The computers that live as long as a coding task (store.taskComputers, src/store/task-computers.ts), on SQLite or on
// Postgres (store-target.mjs): one row a task, one change of it at a time however many servers ask, what a server that
// lost its hold may still write (nothing), the two counters, the running time, and the most that may run at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn, T0 } from "./store-helpers.mjs";
import { client, onPostgres, postgresOnly, raw, schemaOf, sqliteOnly } from "./store-target.mjs";

const HOUR = 3_600_000;
const LEASE = 60_000;
const nameOf = (id) => (count) => `agentrun-task-${id}-${count}`;

/** Two servers' stores on one place, on one clock the test moves. */
async function two(t) {
  const first = await storeOn(t);
  const second = await storeOn(t, { file: first.file, clock: first.clock, role: "runner" });
  return { a: first.store.taskComputers, b: second.store.taskComputers, clock: first.clock };
}
const fresh = (n, fields = {}) => ({ id: `c${n}`, workspace: "ws-1", taskId: `task-${n}`, label: `label${n}`, template: "template-1", limitMs: 6 * HOUR, cause: "test", ...fields });
const start = (id, fields = {}) => ({ id: `start-${id}`, kind: "start", holder: "server-a", leaseMs: LEASE, from: ["new", "failed"], cause: "agent", machineName: nameOf(id), mostRunning: 10, ...fields });
const pause = (fields = {}) => ({ id: "pause-1", kind: "pause", holder: "server-a", leaseMs: LEASE, from: ["ready"], cause: "idle", ...fields });
const wake = (fields = {}) => ({ id: "wake-1", kind: "wake", holder: "server-a", leaseMs: LEASE, from: ["paused"], cause: "visitor", mostRunning: 10, ...fields });
const close = (fields = {}) => ({ id: "close-1", kind: "close", holder: "server-a", leaseMs: LEASE, from: ["new", "starting", "ready", "pausing", "paused", "waking", "rebuilding", "closing", "failed"], cause: "task closed", ...fields });
/** Row `n`, its machine running. */
async function ready(store, n, fields) {
  await store.make(fresh(n, fields));
  const begun = await store.begin(`c${n}`, start(`c${n}`));
  assert.equal(begun.ok, true, begun.why);
  await store.found(`c${n}`, `start-c${n}`, `vendor-${n}`);
  await store.limited(`c${n}`, `start-c${n}`, { limitMs: fields?.limitMs ?? 6 * HOUR, sessionMs: 36 * HOUR });
  return store.end(`c${n}`, `start-c${n}`, { state: "ready", running: true });
}

test("a task has one computer, whoever asks and however often", async (t) => {
  const { a, b } = await two(t);
  const made = await Promise.all([a.make(fresh(1)), b.make(fresh(2, { taskId: "task-1" })), a.make(fresh(3, { taskId: "task-1" }))]);
  assert.equal(made.filter((one) => one.made).length, 1);
  assert.equal(new Set(made.map(({ row }) => row.id)).size, 1);
  const { row } = made[0];
  assert.deepEqual([row.state, row.runnerCount, row.computerCount, row.machine, row.runningSince, row.change], ["new", 0, 0, null, null, null]);
  assert.deepEqual(await b.ofTask("ws-1", "task-1"), row);
  assert.equal(await b.get("nobody"), undefined);
});

test("the same task name in two workspaces, and in none, is three tasks, and none finds or takes another's computer", async (t) => {
  const { a, b } = await two(t);
  const scopes = ["ws-1", "null", null];
  const made = await Promise.all(scopes.map((workspace, i) => (i % 2 ? a : b).make(fresh(i + 1, { workspace, taskId: "same" }))));
  assert.deepEqual(made.map((one) => [one.made, one.row.id, one.row.workspace]), [[true, "c1", "ws-1"], [true, "c2", "null"], [true, "c3", null]]);
  for (const [i, workspace] of scopes.entries()) {
    assert.equal((await a.make(fresh(9, { workspace, taskId: "same" }))).row.id, `c${i + 1}`, "asked again, each finds its own");
    assert.equal((await b.ofTask(workspace, "same")).id, `c${i + 1}`);
    for (const id of ["c1", "c2", "c3"]) {
      const taken = await a.takeOver(id, { workspace, runId: `run-${i}`, cause: "claimed" });
      assert.equal(taken?.id, id === `c${i + 1}` ? id : undefined);
    }
  }
  assert.equal(await a.ofTask("ws-3", "same"), undefined);
  for (const [i, id] of ["c1", "c2", "c3"].entries()) assert.deepEqual([(await a.get(id)).runnerCount, (await a.get(id)).runId], [1, `run-${i}`], "taken over once, by its own");
});

test("an id or a label in use makes no computer", async (t) => {
  const { a } = await two(t);
  await a.make(fresh(1));
  await assert.rejects(a.make(fresh(1, { taskId: "task-2", label: "label2" })), /unique|duplicate/i);
  await assert.rejects(a.make(fresh(2, { label: "label1" })), /unique|duplicate/i);
  assert.equal(await a.ofTask("ws-1", "task-2"), undefined);
});

test("two servers that ask for the same change get one yes, and the other is told it is busy", async (t) => {
  const { a, b } = await two(t);
  await a.make(fresh(1));
  const asked = await Promise.all([a.begin("c1", start("c1", { id: "one" })), b.begin("c1", start("c1", { id: "two", holder: "server-b" }))]);
  const [yes, no] = asked[0].ok ? asked : asked.toReversed();
  assert.equal(yes.ok, true);
  assert.deepEqual([no.ok, no.why], [false, "busy"]);
  const row = await a.get("c1");
  assert.deepEqual([row.state, row.computerCount, row.machine], ["starting", 1, { name: "agentrun-task-c1-1", id: null }], "one machine was asked for, under one name");
  assert.equal(row.change.id, yes.row.change.id);
});

test("a server whose hold ran out, and whose row another took, writes nothing more", async (t) => {
  const { a, b, clock } = await two(t);
  await a.make(fresh(1));
  await a.begin("c1", start("c1", { id: "old" }));
  clock.now += LEASE - 1;
  assert.equal((await b.begin("c1", start("c1", { id: "new", from: ["starting"] }))).why, "busy", "still held");
  assert.equal(await a.renew("c1", "old", LEASE), true);
  clock.now += LEASE - 1;
  assert.equal((await b.begin("c1", start("c1", { id: "new", from: ["starting"] }))).why, "busy", "renewed");
  clock.now += 1;
  const taken = await b.begin("c1", { id: "new", kind: "start", holder: "server-b", leaseMs: LEASE, from: ["starting"], cause: "taken over", mostRunning: 10 });
  assert.equal(taken.ok, true);
  assert.deepEqual([taken.row.computerCount, taken.row.machine.name], [1, "agentrun-task-c1-1"], "the machine the first server asked for is the one to look for");
  const before = await a.get("c1");
  assert.equal(await a.renew("c1", "old", LEASE), false);
  assert.equal(await a.found("c1", "old", "vendor-old"), false);
  assert.equal(await a.limited("c1", "old", { limitMs: HOUR, sessionMs: 36 * HOUR }), false);
  assert.equal(await a.replace("c1", "old", nameOf("c1"), "why"), undefined);
  assert.equal(await a.end("c1", "old", { state: "ready", running: true }), undefined);
  assert.deepEqual(await a.get("c1"), before);
});

test("a change begins only from the state and the revision its caller saw", async (t) => {
  const { a } = await two(t);
  const row = await ready(a, 1);
  assert.equal((await a.begin("c1", wake())).why, "moved");
  assert.equal((await a.begin("c1", pause({ revision: row.revision - 1 }))).why, "moved");
  assert.equal((await a.begin("c1", pause({ revision: row.revision }))).ok, true);
  assert.equal((await a.begin("nobody", pause())).why, "missing");
});

test("running time is counted over every session, and never past the vendor's own limit", async (t) => {
  const { a, clock } = await two(t);
  assert.equal((await ready(a, 1)).runningSince, T0);
  clock.now += 2 * HOUR;
  await a.begin("c1", pause());
  clock.now += 1_000;
  const paused = await a.end("c1", "pause-1", { state: "paused", running: false });
  assert.deepEqual([paused.ranMs, paused.runningSince, paused.limitAt], [2 * HOUR + 1_000, null, null]);
  clock.now += 5 * HOUR;
  await a.begin("c1", wake());
  await a.limited("c1", "wake-1", { limitMs: 4 * HOUR - 1_000, sessionMs: 36 * HOUR });
  await a.end("c1", "wake-1", { state: "ready", running: true });
  // The vendor paused it at its limit, and no server was there to see it for a day.
  clock.now += 24 * HOUR;
  await a.begin("c1", pause({ id: "pause-2" }));
  assert.equal((await a.end("c1", "pause-2", { state: "paused", running: false })).ranMs, 6 * HOUR);
});

test("a limit set late in a session ends with the session, however long it was asked for", async (t) => {
  const { a, clock } = await two(t);
  await a.make(fresh(1, { limitMs: 100 * HOUR }));
  await a.begin("c1", start("c1", { leaseMs: 100 * HOUR }));
  clock.now += 35 * HOUR;
  await a.limited("c1", "start-c1", { limitMs: 6 * HOUR, sessionMs: 36 * HOUR });
  assert.equal((await a.get("c1")).limitAt, T0 + 36 * HOUR);
});

test("a computer whose wake failed keeps the machine it names, unless none is its own", async (t) => {
  const { a } = await two(t);
  const { machine } = await ready(a, 1);
  assert.equal(machine.id, "vendor-1");
  await a.begin("c1", pause());
  await a.end("c1", "pause-1", { state: "paused", running: false });
  assert.equal((await a.begin("c1", wake())).ok, true);
  assert.deepEqual((await a.end("c1", "wake-1", { state: "failed", running: false, error: "refused" })).machine, machine);
  assert.equal((await a.begin("c1", wake({ id: "wake-2", from: ["failed"] }))).ok, true);
  const none = await a.end("c1", "wake-2", { state: "failed", running: false, error: "refused", noneOfItsOwn: true });
  assert.deepEqual(none.machine, { name: machine.name, id: null });
});

test("a machine nobody could read as stopped goes on counting as running", async (t) => {
  const { a, clock } = await two(t);
  await ready(a, 1);
  clock.now += HOUR;
  await a.begin("c1", pause());
  const failed = await a.end("c1", "pause-1", { state: "failed", running: true, error: "the vendor did not say" });
  assert.deepEqual([failed.state, failed.error, failed.runningSince, failed.ranMs], ["failed", "the vendor did not say", T0, 0]);
});

test("a machine found running that the record had as paused counts from when that was written", async (t) => {
  const { a, clock } = await two(t);
  await ready(a, 1);
  await a.begin("c1", pause());
  await a.end("c1", "pause-1", { state: "paused", running: false });
  clock.now += HOUR;
  await a.begin("c1", pause({ id: "found", from: ["paused"], cause: "found running" }));
  const unsure = await a.end("c1", "found", { state: "pausing", running: true, error: "no clear answer" });
  assert.deepEqual([unsure.state, unsure.runningSince, unsure.ranMs], ["pausing", T0 + HOUR, 0]);
  await a.make(fresh(2));
  assert.equal((await a.begin("c2", start("c2", { mostRunning: 1 }))).why, "full", "it takes a place");
});

test("a change that may start a machine says how many may run, and is not begun without it", async (t) => {
  const { a } = await two(t);
  await ready(a, 1);
  const before = await a.get("c1");
  for (const kind of ["start", "wake", "rebuild"]) {
    for (const mostRunning of [undefined, null, Number.NaN]) await assert.rejects(a.begin("c1", { ...pause(), kind, mostRunning }), /how many may run/);
  }
  assert.deepEqual(await a.get("c1"), before);
});

test("a task whose machines ran for its whole limit gets none started, by a start, a wake or a rebuild, and is told why", async (t) => {
  const { a, clock } = await two(t);
  await ready(a, 1, { limitMs: HOUR });
  clock.now += HOUR - 1;
  await a.begin("c1", pause());
  await a.end("c1", "pause-1", { state: "paused", running: false });
  const last = await a.begin("c1", wake());
  assert.equal(last.ok, true, "a millisecond is left");
  await a.end("c1", "wake-1", { state: "waking", running: true, error: "no clear answer" });
  clock.now += 1;
  assert.equal((await a.begin("c1", wake({ id: "wake-2", from: ["waking"] }))).why, "time_up", "one that is still at it is told the same");
  assert.equal((await a.begin("c1", pause({ id: "pause-2", from: ["waking"] }))).ok, true, "a pause is still taken");
  await a.end("c1", "pause-2", { state: "failed", running: false });
  for (const change of [start("c1"), start("c1", { kind: "rebuild" }), wake({ from: ["failed"], mostRunning: 0 })]) assert.equal((await a.begin("c1", change)).why, "time_up");
  assert.equal((await a.begin("c1", close())).ok, true, "and a close");
});

test("no more run at once than may, whichever servers start them", async (t) => {
  const { a, b, clock } = await two(t);
  for (const n of [1, 2, 3, 4]) await a.make(fresh(n));
  const asked = await Promise.all([1, 2, 3, 4].map((n) => (n % 2 ? a : b).begin(`c${n}`, start(`c${n}`, { mostRunning: 2 }))));
  assert.deepEqual(asked.filter((one) => !one.ok).map(({ why }) => why), ["full", "full"]);
  const [started] = asked.filter((one) => one.ok).map(({ row }) => row);
  const [waiting] = asked.filter((one) => !one.ok).map(({ row }) => row);
  await a.end(started.id, `start-${started.id}`, { state: "ready", running: true });
  assert.equal((await b.begin(waiting.id, start(waiting.id, { mostRunning: 2 }))).why, "full", "one that is ready runs");
  await a.begin(started.id, pause());
  assert.equal((await b.begin(waiting.id, start(waiting.id, { mostRunning: 2 }))).why, "full", "one on its way to a pause may still run");
  clock.now += 1_000;
  await a.end(started.id, "pause-1", { state: "paused", running: false });
  assert.equal((await b.begin(waiting.id, start(waiting.id, { mostRunning: 2 }))).ok, true);
  assert.equal((await a.begin(started.id, wake({ mostRunning: 2 }))).why, "full", "a wake is held to it too");
});

test("a start taken over keeps the place it has, though fewer may run by now", async (t) => {
  const { a, b, clock } = await two(t);
  await ready(a, 1);
  await a.make(fresh(2));
  await a.begin("c2", start("c2"));
  clock.now += LEASE;
  const { machineName: _, ...again } = start("c2", { id: "again", from: ["starting"], mostRunning: 1 });
  const taken = await b.begin("c2", again);
  assert.deepEqual([taken.ok, taken.row?.runningSince, taken.row?.machine.name], [true, T0, "agentrun-task-c2-1"]);
});

test("another machine of the task has another count and another name, and the running time goes on", async (t) => {
  const { a, clock } = await two(t);
  await ready(a, 1);
  clock.now += HOUR;
  const again = start("c1", { id: "again", kind: "rebuild", from: ["ready", "failed"] });
  assert.equal((await a.begin("c1", again)).why, "running", "the one it has may still run");
  await a.begin("c1", pause());
  await a.end("c1", "pause-1", { state: "failed", running: true, error: "no clear answer" });
  assert.equal((await a.begin("c1", again)).why, "running", "failed says nothing of whether it runs");
  assert.deepEqual([(await a.get("c1")).computerCount, (await a.get("c1")).runningSince], [1, T0], "it still counts");
  await a.begin("c1", pause({ id: "pause-2", from: ["failed"] }));
  await a.end("c1", "pause-2", { state: "failed", running: false });
  clock.now += HOUR;
  const begun = await a.begin("c1", again);
  assert.deepEqual([begun.row.state, begun.row.computerCount, begun.row.machine, begun.row.ranMs, begun.row.runningSince], ["rebuilding", 2, { name: "agentrun-task-c1-2", id: null }, HOUR, T0 + 2 * HOUR]);
  assert.equal(begun.row.label, "label1", "the address stays");
  clock.now += 1_000;
  const replaced = await a.replace("c1", "again", nameOf("c1"), "its rule did not read deny");
  assert.deepEqual([replaced.computerCount, replaced.machine, replaced.change.id, replaced.ranMs], [3, { name: "agentrun-task-c1-3", id: null }, "again", HOUR + 1_000]);
});

test("a wake whose machine is gone goes on with another, and the record says it is being rebuilt", async (t) => {
  const { a, clock } = await two(t);
  await ready(a, 1);
  await a.begin("c1", pause());
  await a.end("c1", "pause-1", { state: "paused", running: false });
  await a.begin("c1", wake());
  clock.now += 1_000;
  const replaced = await a.replace("c1", "wake-1", nameOf("c1"), "the vendor has it no more");
  assert.deepEqual([replaced.state, replaced.computerCount, replaced.change.id, replaced.runningSince], ["rebuilding", 2, "wake-1", T0 + 1_000]);
});

test("a pause for idleness does not begin when the agent or a visitor came back meanwhile", async (t) => {
  const { a, b, clock } = await two(t);
  await ready(a, 1);
  const quiet = { agentMs: 5 * 60_000, visitorMs: 20 * 60_000 };
  clock.now += 6 * 60_000;
  await b.seen("c1", "visitor");
  assert.equal((await a.begin("c1", pause({ quiet }))).why, "active");
  clock.now += 19 * 60_000;
  await b.seen("c1", "agent");
  clock.now += 60_000;
  assert.equal((await a.begin("c1", pause({ quiet }))).why, "active", "the visitor left 20 minutes ago, the agent one");
  clock.now += 4 * 60_000;
  assert.equal((await a.begin("c1", pause({ quiet }))).ok, true);
  assert.equal((await a.get("c1")).state, "pausing");
});

test("each runner that takes the computer over gets a higher count, and the machine stays", async (t) => {
  const { a, b } = await two(t);
  const row = await ready(a, 1);
  const counts = (await Promise.all([a.takeOver("c1", { workspace: "ws-1", runId: "run-1", cause: "claimed" }), b.takeOver("c1", { workspace: "ws-1", runId: "run-1", cause: "claimed again" })])).map((one) => one.runnerCount);
  assert.deepEqual(counts.toSorted(), [1, 2]);
  const after = await a.get("c1");
  assert.deepEqual([after.runId, after.runnerCount, after.computerCount, after.machine, after.state], ["run-1", 2, 1, row.machine, "ready"]);
});

test("once its task has closed, nothing but a close takes the computer", async (t) => {
  const { a, b, clock } = await two(t);
  await ready(a, 1);
  await a.begin("c1", pause());
  await b.close("c1", "the task closed");
  const asked = (await b.get("c1")).closingAt;
  clock.now += 1_000;
  assert.equal((await b.close("c1", "again")).closingAt, asked);
  assert.equal((await b.begin("c1", close())).why, "busy", "the pause under way ends first");
  await a.end("c1", "pause-1", { state: "paused", running: false });
  assert.equal((await a.begin("c1", wake())).why, "closing");
  assert.equal(await a.takeOver("c1", { workspace: "ws-1", runId: "run-2", cause: "claimed" }), undefined);
  assert.equal((await b.begin("c1", close())).ok, true);
  await b.end("c1", "close-1", { state: "closed", running: false });
  assert.deepEqual((await a.open()).rows, []);
  assert.equal((await a.make(fresh(9, { taskId: "task-1" }))).row.state, "closed", "the task's label and record are never used again");
});

test("every write says what was done, who asked and in what order", async (t) => {
  const { a } = await two(t);
  await ready(a, 1);
  await a.takeOver("c1", { workspace: "ws-1", runId: "run-1", cause: "claimed" });
  const events = await a.events("c1");
  assert.deepEqual(events.map(({ kind }) => kind), ["new", "starting", "machine", "limit", "ready", "taken_over"]);
  assert.deepEqual(events.map(({ revision }) => revision), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([events[1].cause, events[1].detail, events[2].detail], ["agent", "start-c1", "vendor-1"]);
  assert.equal((await a.get("c1")).revision, 6);
});

/** Asks while another writer holds computer c1's row, and lets it go 100 ms later with the clock moved on by `ms`. */
async function heldUp(t, { file, clock }, ms, ask) {
  const writer = await raw(file);
  let open = true;
  const letGo = async () => {
    if (open) await writer.run("ROLLBACK");
    open = false;
  };
  t.after(async () => {
    await letGo();
    await writer.close();
  });
  await writer.run(onPostgres ? "BEGIN" : "BEGIN IMMEDIATE");
  if (onPostgres) await writer.get("SELECT id FROM task_computers WHERE id = ? FOR UPDATE", "c1");
  const asked = ask();
  await new Promise((done) => setTimeout(done, 100));
  clock.now += ms;
  await letGo();
  return asked;
}

test("a renewal that waited for another writer holds the row from when it was written, not from when it was asked", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const a = store.taskComputers;
  await a.make(fresh(1));
  await a.begin("c1", start("c1", { id: "one" }));
  assert.equal(await heldUp(t, { file, clock }, 2 * LEASE, () => a.renew("c1", "one", LEASE)), true);
  assert.equal((await a.get("c1")).change.until, T0 + 3 * LEASE);
  assert.equal((await a.begin("c1", start("c1", { id: "two", from: ["starting"] }))).why, "busy", "the hold it was told it has is a hold");
});

test("a visitor whose sign waited for another writer was here when it was written", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const a = store.taskComputers;
  await a.make(fresh(1));
  await heldUp(t, { file, clock }, LEASE, () => a.seen("c1", "visitor"));
  assert.equal((await a.get("c1")).visitorSeenAt, T0 + LEASE);
});

/** Runs both asks so that each has got as far as it can before either ends: nothing writes an event until both wait. */
async function together(t, file, asks) {
  const hold = await client(schemaOf(file));
  t.after(() => hold.end());
  await hold.query("BEGIN");
  await hold.query("LOCK TABLE task_computer_events IN SHARE MODE");
  const { rows: [{ pid }] } = await hold.query("SELECT pg_backend_pid() AS pid");
  const asked = Promise.all(asks.map((ask) => ask()));
  const waiting = async (pids) => (await hold.query("SELECT pid FROM pg_stat_activity WHERE pg_blocking_pids(pid) && $1::int[]", [pids])).rows.map((row) => row.pid);
  const until = Date.now() + 10_000;
  for (;;) {
    const first = await waiting([pid]);
    if (new Set([...first, ...(first.length ? await waiting(first) : [])]).size >= asks.length) break;
    assert.ok(Date.now() < until, "both asks wait");
    await new Promise((done) => setTimeout(done, 10));
  }
  await hold.query("COMMIT");
  return asked;
}

test("two servers in the middle of the same change: one yes", postgresOnly("SQLite has one writer at a time"), async (t) => {
  const first = await storeOn(t);
  const { store: second } = await storeOn(t, { file: first.file, clock: first.clock, role: "runner" });
  const [a, b] = [first.store.taskComputers, second.taskComputers];
  await ready(a, 1);
  const asked = await together(t, first.file, [() => a.begin("c1", pause({ id: "one" })), () => b.begin("c1", pause({ id: "two" }))]);
  assert.deepEqual(asked.map((one) => (one.ok ? "yes" : one.why)).toSorted(), ["busy", "yes"]);
  assert.equal((await a.get("c1")).change.id, asked.find((one) => one.ok).row.change.id);
});

test("two servers in the middle of starting two machines, with room for one: one yes", postgresOnly("SQLite has one writer at a time"), async (t) => {
  const first = await storeOn(t);
  const { store: second } = await storeOn(t, { file: first.file, clock: first.clock, role: "runner" });
  const [a, b] = [first.store.taskComputers, second.taskComputers];
  await a.make(fresh(1));
  await a.make(fresh(2));
  const asked = await together(t, first.file, [() => a.begin("c1", start("c1", { mostRunning: 1 })), () => b.begin("c2", start("c2", { mostRunning: 1 }))]);
  assert.deepEqual(asked.map((one) => (one.ok ? "yes" : one.why)).toSorted(), ["full", "yes"]);
});

test("a store file from before these tables gets them at the server's open", sqliteOnly("Postgres gets them by its migration"), async (t) => {
  const { store, file } = await storeOn(t);
  await store.close();
  const db = await raw(file);
  for (const table of ["task_computers", "task_computer_events"]) await db.run(`DROP TABLE ${table}`);
  await db.close();
  const { store: again } = await storeOn(t, { file });
  assert.equal((await again.taskComputers.make(fresh(1))).made, true);
  assert.equal((await again.taskComputers.events("c1")).length, 1);
});
