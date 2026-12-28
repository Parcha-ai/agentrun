// The keeper of the computers that live as long as a coding task (src/task-computer-keeper.ts), over the real store and
// the computer package's Archil calls on its stand-in for the SDK (packages/computer/test/fake-archil-sandbox.mjs):
// what it asks of the vendor and in what order, what it does when an answer is lost, two servers at the same computer,
// and what its sweep pauses, stops and deletes. Nothing reaches Archil.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fakeArchil, KEY, REGION } from "../../computer/test/fake-archil-sandbox.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";

const { ArchilLasting } = await import("../../computer/dist/archil-lasting.js");
const { UnclearAnswer } = await import("../../computer/dist/lasting.js");
const { HostError } = await import("../../computer/dist/host.js");
const { TaskComputerKeeper } = await import("../dist/task-computer-keeper.js");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LEASE = 90_000;
const DENY = { egress: { default: "deny" } };
const TASK = { workspace: "ws-1", taskId: "task-1", cause: "test" };

/** Two servers on one store and one vendor account, with a template there; the clock moves only as the test says. */
async function setup(t, { settings, inside, change = (machines) => machines, rows = (all) => all, ...times } = {}) {
  const vendor = fakeArchil();
  t.after(() => vendor.cleanup());
  const template = vendor.seed({ name: "template-1", labels: { "example.template": "yes" }, status: "stopped" });
  const first = await storeOn(t);
  const second = await storeOn(t, { file: first.file, clock: first.clock, role: "runner" });
  const checked = [];
  const logs = [];
  const keeper = (store, holder) => {
    const lasting = new ArchilLasting(new vendor.Archil({ apiKey: KEY, region: REGION }), { pollMs: 2 });
    const made = new TaskComputerKeeper({
      rows: rows(store.taskComputers), machines: change(lasting, vendor), storeId: "store-1", holder, settings, leaseMs: LEASE, callMs: 100, againMs: 1, pollMs: 5, ...times,
      log: (line) => logs.push(line),
      inside: async (id, ctx) => {
        checked.push(id);
        vendor.calls.push(["inside", id]);
        await inside?.(id, ctx, vendor);
      },
    });
    t.after(() => made.idle());
    return made;
  };
  const [a, b] = [keeper(first.store, "server-a"), keeper(second.store, "server-b")];
  const row = await a.make({ ...TASK, template: template.id });
  vendor.calls.length = 0;
  return { vendor, template, a, b, id: row.id, row, rows: first.store.taskComputers, clock: first.clock, checked, logs };
}
/** `machines` with some calls replaced, each given the real one. */
const over = (calls) => (machines, vendor) =>
  new Proxy(machines, { get: (on, name) => (name in calls ? (...args) => calls[name](on[name].bind(on), vendor, ...args) : typeof on[name] === "function" ? on[name].bind(on) : on[name]) });
const forks = (vendor) => [...vendor.records.values()].filter((record) => record.forkedFrom !== undefined);
const live = (vendor) => forks(vendor).filter((record) => record.status !== "deleted");
/** The names of the calls that change something, in the order they reached the vendor. */
const CHANGES = new Set(["fork", "start", "stop", "pause", "resume", "updateNetwork", "setTimeout", "createPortToken", "deletePortToken", "delete", "inside"]);
const sent = (vendor) => vendor.calls.map(([name]) => name).filter((name) => CHANGES.has(name));
/** Its computer running, and the calls of that start forgotten. */
async function ready(setup) {
  const used = await setup.a.use(setup.id, "agent", "test");
  assert.equal(used.ok, true, used.error ?? used.why);
  setup.vendor.calls.length = 0;
  return { machine: setup.vendor.records.get(used.computer.machine.id), computer: used.computer };
}
async function paused(setup) {
  const { machine } = await ready(setup);
  setup.clock.now += 30 * MINUTE;
  await setup.a.sweep();
  assert.deepEqual([(await setup.rows.get(setup.id)).state, machine.status], ["paused", "paused"]);
  setup.vendor.calls.length = 0;
  return { machine };
}

test("a computer is let in only once its rule reads deny, its limit is set and the check from inside passed", async (t) => {
  const it = await setup(t);
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.equal(used.ok, true, used.error);
  const [machine, ...others] = forks(it.vendor);
  assert.deepEqual(others, []);
  assert.deepEqual([machine.name, machine.labels, machine.status], [`agentrun-task-${it.id}-1`, { "agentrun.task-computer": it.id, "agentrun.task-server": "store-1" }, "running"]);
  const order = sent(it.vendor);
  assert.deepEqual(order, ["fork", "setTimeout", "updateNetwork", "setTimeout", "inside"]);
  const names = it.vendor.calls.map(([name]) => name);
  assert.ok(names.lastIndexOf("getNetwork") > names.indexOf("updateNetwork") && names.lastIndexOf("getNetwork") < names.indexOf("inside"), "read back before anything of ours runs in it");
  assert.deepEqual([machine.network, machine.maxTtlSeconds, machine.idleTtlSeconds], [DENY, 6 * 3600, 0]);
  const row = await it.rows.get(it.id);
  assert.deepEqual([row.state, row.machine.id, row.runningSince, row.limitAt, row.change, row.error], ["ready", machine.id, T0, T0 + 6 * HOUR, null, null]);
  assert.deepEqual(used.computer, row);
  it.vendor.calls.length = 0;
  assert.equal((await it.b.use(it.id, "visitor", "a visit")).ok, true);
  assert.deepEqual(sent(it.vendor), [], "one that runs is used as it is");
});

test("two servers and ten callers start one machine, and each caller gets it", async (t) => {
  const it = await setup(t);
  const used = await Promise.all(Array.from({ length: 10 }, (_, n) => (n % 2 ? it.a : it.b).use(it.id, n % 3 ? "visitor" : "agent", "at once")));
  assert.deepEqual([...new Set(used.map((one) => one.computer?.machine.id))], [forks(it.vendor)[0].id]);
  assert.equal(it.vendor.named("fork").length, 1);
  assert.deepEqual((await it.rows.events(it.id)).map(({ kind }) => kind), ["new", "starting", "machine", "limit", "ready"]);
});

// Every vendor call of each change, its answer lost once: before the vendor took it, and after.
const CALLS = {
  start: ["list", "fork", "get", "updateNetwork", "getNetwork", "setTimeout"],
  wake: ["get", "resume", "updateNetwork", "getNetwork", "setTimeout"],
  pause: ["get", "listPortTokens", "deletePortToken", "pause"],
  close: ["list", "get", "stop", "delete"],
};
for (const [kind, calls] of Object.entries(CALLS)) {
  test(`an answer lost once at any vendor call of a ${kind} changes nothing about how it ends`, async (t) => {
    for (const name of calls) for (const taken of [false, true]) for (const status of [undefined, 500]) {
      const it = await setup(t);
      const { machine } = kind === "start" ? {} : kind === "wake" ? await paused(it) : await ready(it);
      if (kind === "pause") {
        machine.tokens.set("t1", { id: "t1", port: 3000 });
        it.clock.now += 30 * MINUTE;
      }
      it.vendor.fail(name, { taken, status });
      const what = `${name}, ${taken ? "taken" : "not taken"}, ${status ?? "no status"}`;
      if (kind === "start" || kind === "wake") {
        const used = await it.a.use(it.id, "agent", "claimed");
        assert.equal(used.ok, true, `${what}: ${used.error ?? used.why}`);
        assert.deepEqual([live(it.vendor).length, live(it.vendor)[0].status], [1, "running"], what);
        if (machine) assert.equal(used.computer.machine.id, machine.id, what);
      } else if (kind === "pause") {
        await it.a.sweep().catch(() => it.a.sweep());
        assert.deepEqual([machine.status, machine.tokens.size, (await it.rows.get(it.id)).state], ["paused", 0, "paused"], what);
        assert.equal((await it.rows.get(it.id)).runningSince, null, what);
      } else {
        const row = await it.a.close(it.id, "the task closed");
        assert.deepEqual([row.state, live(it.vendor).length], ["closed", 0], what);
      }
      if (taken && ["fork", "resume", "pause", "stop", "delete"].includes(name)) assert.equal(it.vendor.named(name).length, 1, `${what}: sent again though it was done`);
    }
  });
}

test("a start whose answers stay lost ends unclear and still counts, and the next use goes on with the same machine", async (t) => {
  const it = await setup(t, { settings: { mostRunning: 1 } });
  it.vendor.fail("updateNetwork", { taken: true, times: 2 });
  it.vendor.fail("get", { times: 40, after: 2 });
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.deepEqual([used.ok, used.why], [false, "unclear"]);
  const row = await it.rows.get(it.id);
  assert.deepEqual([row.state, row.runningSince, row.change], ["starting", T0, null]);
  assert.ok(row.error);
  const other = await it.a.make({ ...TASK, taskId: "task-2", template: it.template.id });
  assert.equal((await it.b.use(other.id, "agent", "claimed")).why, "full", "the machine nobody is sure of takes the one place");
  // One more is lost, then Archil answers again.
  it.vendor.fail("get", { times: 1 });
  const again = await it.b.use(it.id, "agent", "claimed again");
  assert.equal(again.ok, true, again.error);
  assert.deepEqual([it.vendor.named("fork").length, again.computer.machine.id], [1, forks(it.vendor)[0].id]);
});

test("a call that hangs keeps the computer held until the vendor's client is done with it", async (t) => {
  const it = await setup(t);
  const answer = it.vendor.fail("fork", { taken: true, hang: true });
  const waiting = it.a.use(it.id, "agent", "claimed");
  await delay(150);
  assert.equal(it.vendor.named("fork").length, 1, "past its bound, and not sent again");
  assert.equal((await it.b.use(it.id, "agent", "claimed", { waitMs: 20 })).why, "busy");
  answer();
  assert.equal((await waiting).ok, true);
  assert.equal(it.vendor.named("fork").length, 1);
});

test("a caller that stops waiting leaves the start to end by itself", async (t) => {
  const it = await setup(t);
  const answer = it.vendor.fail("fork", { taken: true, hang: true });
  assert.deepEqual(await it.a.use(it.id, "agent", "claimed", { waitMs: 20 }).then(({ ok, why }) => [ok, why]), [false, "busy"]);
  const stopped = new AbortController();
  const waiting = it.b.use(it.id, "visitor", "a visit", { signal: stopped.signal });
  stopped.abort(new Error("the visitor left"));
  await assert.rejects(waiting, /abort|the visitor left/);
  answer();
  await it.a.idle();
  assert.equal((await it.rows.get(it.id)).state, "ready");
});

test("a fork whose rule reads anything but deny is stopped before anything of ours runs in it, and the task gets another", async (t) => {
  let bad = 1;
  const opened = [];
  const change = over({
    deny: async (deny, vendor, id, ctx) => {
      if (bad-- > 0) Object.assign(vendor.records.get(id), { keepsRule: true, network: { egress: { default: "allow" } } }), opened.push(id);
      return deny(id, ctx);
    },
  });
  const it = await setup(t, { change });
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.equal(used.ok, true, used.error);
  assert.deepEqual([used.computer.computerCount, used.computer.machine.name], [2, `agentrun-task-${it.id}-2`]);
  assert.equal(it.checked.includes(opened[0]), false);
  assert.deepEqual([it.vendor.records.get(opened[0]).status, live(it.vendor).length], ["deleted", 1], "nobody was let in, so nothing is kept of it");
  assert.ok(sent(it.vendor).indexOf("stop") < sent(it.vendor).lastIndexOf("fork"), "stopped before the next is asked for");
  assert.match((await it.rows.events(it.id)).find(({ kind }) => kind === "replaced").detail, /does not read "deny everything"/);
});

test("a computer that is not let in twice fails with nothing running, and is left alone for a minute", async (t) => {
  let out = true;
  const it = await setup(t, { inside: async () => { if (out) throw Object.assign(new Error("something in it reaches the outside"), { code: "refused" }); } });
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.deepEqual([used.ok, used.why, used.error], [false, "failed", "something in it reaches the outside"]);
  assert.equal(it.checked.length, 2, "one check for each fork: what it found is not asked again");
  assert.deepEqual(live(it.vendor), []);
  const row = await it.rows.get(it.id);
  assert.deepEqual([row.state, row.runningSince, row.computerCount], ["failed", null, 2]);
  out = false;
  assert.equal((await it.b.use(it.id, "agent", "again")).why, "failed");
  assert.equal(it.vendor.named("fork").length, 2, "no caller makes it fork without end");
  it.clock.now += MINUTE;
  const again = await it.b.use(it.id, "agent", "a minute on");
  assert.deepEqual([again.ok, again.computer?.computerCount, again.computer?.label], [true, 3, it.row.label]);
});

test("a check from inside that could not be made is made once more before the computer is given up", async (t) => {
  let fails = 1;
  const it = await setup(t, { inside: async () => { if (fails-- > 0) throw new Error("connection closed"); } });
  assert.equal((await it.a.use(it.id, "agent", "claimed")).ok, true);
  assert.deepEqual([it.checked.length, it.vendor.named("fork").length], [2, 1]);
});

test("a template that is refused is not tried twice, and nothing is made", async (t) => {
  const it = await setup(t);
  it.template.status = "running";
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.deepEqual([used.why, forks(it.vendor).length, (await it.rows.get(it.id)).computerCount], ["failed", 0, 1]);
  assert.match(used.error, /is refused: it is running/);
});

test("a clear no from the vendor is no machine: the start fails, and counts nothing", async (t) => {
  const it = await setup(t);
  it.vendor.fail("fork", { status: 402, times: 9 });
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.deepEqual([used.why, (await it.rows.get(it.id)).runningSince, forks(it.vendor).length], ["failed", null, 0]);
});

test("a clear no after an answer that was lost does not say there is no machine: it still counts, and the next use goes on with it", async (t) => {
  let asked = 0;
  const change = over({
    fork: async (fork, _vendor, ...args) => {
      asked += 1;
      if (asked === 2) throw new HostError("denied", "the account is at its limit");
      const made = await fork(...args);
      if (asked === 1) throw new UnclearAnswer("the fork's answer was lost");
      return made;
    },
  });
  const it = await setup(t, { change });
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.deepEqual([used.ok, used.why, used.computer.state, used.computer.runningSince], [false, "unclear", "starting", T0]);
  const next = await it.b.use(it.id, "agent", "claimed");
  assert.equal(next.ok, true, next.error);
  assert.deepEqual([next.computer.computerCount, next.computer.machine.id, it.vendor.named("fork").length], [1, live(it.vendor)[0].id, 1]);
});

test("a wake brings the same machine back with its programs, held to what is left of the task's time", async (t) => {
  const it = await setup(t);
  const { machine } = await paused(it);
  it.clock.now += 5 * HOUR;
  const used = await it.b.use(it.id, "visitor", "a visit");
  assert.deepEqual([used.ok, used.computer.machine.id, used.computer.computerCount], [true, machine.id, 1]);
  assert.deepEqual(sent(it.vendor), ["resume", "updateNetwork", "setTimeout", "inside"]);
  assert.equal(machine.maxTtlSeconds, 5.5 * 3600, "it ran half an hour of its six");
  assert.equal(used.computer.limitAt, it.clock.now + 5.5 * HOUR);
});

test("a wake that finds the machine gone makes another at the same address, and one that can't be let in is started once more from its disk first", async (t) => {
  const lost = await setup(t);
  const { machine } = await paused(lost);
  machine.status = "deleted";
  const rebuilt = await lost.a.use(lost.id, "visitor", "a visit");
  assert.deepEqual([rebuilt.ok, rebuilt.computer.computerCount, rebuilt.computer.label], [true, 2, lost.row.label]);
  assert.ok((await lost.rows.events(lost.id)).some(({ kind, detail }) => kind === "replaced" && /no more/.test(detail)));

  let bad = 0;
  const it = await setup(t, { inside: async () => { if (bad-- > 0) throw Object.assign(new Error("a way out"), { code: "refused" }); } });
  const { machine: own } = await paused(it);
  bad = 1;
  const same = await it.a.use(it.id, "visitor", "a visit");
  assert.deepEqual([same.ok, same.computer.machine.id], [true, own.id]);
  assert.deepEqual(sent(it.vendor).filter((name) => ["resume", "stop", "start", "fork"].includes(name)), ["resume", "stop", "start"]);
  it.clock.now += 30 * MINUTE;
  await it.a.sweep();
  bad = 2;
  const refused = await it.a.use(it.id, "visitor", "a visit");
  assert.deepEqual([refused.ok, refused.why, refused.computer.computerCount, refused.computer.machine.id, own.status], [false, "failed", 1, own.id, "stopped"], "it keeps its machine, with what is on it");
});

const NOT_WOKEN = [
  ["its resume is refused for a while (429)", "paused", (it) => it.vendor.fail("resume", { status: 429, times: 4 })],
  ["its resume is refused for want of funds (402)", "paused", (it) => it.vendor.fail("resume", { status: 402, times: 4 })],
  ["its resume and any fork are refused (402)", "paused", (it) => (it.vendor.fail("resume", { status: 402, times: 4 }), it.vendor.fail("fork", { status: 402, times: 1 }))],
  ["the check from inside can't connect", "stopped", (it) => (it.checks.error = new Error("connection closed"))],
  ["the check from inside finds a way out, each time", "stopped", (it) => (it.checks.error = Object.assign(new Error("a way out"), { code: "refused" }))],
];
for (const [what, status, spoil] of NOT_WOKEN) {
  test(`a wake that does not work keeps the task's own machine, and the next one brings it back: ${what}`, async (t) => {
    const checks = {};
    const it = Object.assign(await setup(t, { inside: async () => { if (checks.error) throw checks.error; } }), { checks });
    const { machine } = await paused(it);
    const as = async () => {
      const row = await it.rows.get(it.id);
      return [row.state, row.machine.id, row.computerCount, row.runningSince, row.change, machine.status, forks(it.vendor).length];
    };
    const kept = ["failed", machine.id, 1, null, null, status, 1];
    spoil(it);
    const used = await it.a.use(it.id, "visitor", "a visit", { waitMs: 5_000 });
    assert.deepEqual([used.ok, used.why], [false, "failed"], "it is told, and does not wake it over and over");
    assert.ok(used.error);
    assert.deepEqual(await as(), kept);
    // Left alone for a minute, whoever asks, and by the sweep: a paused one keeps its programs.
    it.vendor.calls.length = 0;
    assert.deepEqual([(await it.b.use(it.id, "agent", "at once")).why, (await it.a.use(it.id, "visitor", "at once")).error], ["failed", used.error]);
    await it.b.sweep();
    assert.deepEqual([sent(it.vendor), await as()], [[], kept]);
    // Not woken once more: still the same machine.
    it.clock.now += MINUTE;
    spoil(it);
    assert.equal((await it.b.use(it.id, "agent", "a minute on")).why, "failed");
    assert.deepEqual(await as(), kept);
    delete checks.error;
    it.vendor.fail("fork", { status: 402, times: 9 });
    it.clock.now += MINUTE;
    const back = await it.b.use(it.id, "visitor", "all is well again");
    assert.deepEqual([back.ok, back.computer?.machine.id, back.computer?.computerCount, machine.status, forks(it.vendor).length], [true, machine.id, 1, "running", 1]);
  });
}

test("a computer whose wake failed is paused, not stopped, where the vendor runs it after all, and gets another machine only once the vendor lost its own", async (t) => {
  const it = await setup(t);
  const { machine } = await paused(it);
  const refuse = () => it.vendor.fail("resume", { status: 402, times: 4 });
  refuse();
  assert.equal((await it.a.use(it.id, "visitor", "a visit")).why, "failed");
  machine.status = "running";
  await it.b.sweep();
  assert.deepEqual([machine.status, (await it.rows.get(it.id)).state], ["paused", "paused"]);
  refuse();
  assert.equal((await it.a.use(it.id, "visitor", "a visit")).why, "failed");
  machine.status = "failed";
  it.clock.now += MINUTE;
  const used = await it.a.use(it.id, "visitor", "a visit");
  assert.deepEqual([used.ok, used.computer?.computerCount, used.computer?.machine.id === machine.id], [true, 2, false]);
});

test("a machine nobody was let in to is never woken later, also where it could not be deleted", async (t) => {
  let out = true;
  const it = await setup(t, { inside: async () => { if (out) throw Object.assign(new Error("a way out"), { code: "refused" }); } });
  it.vendor.fail("delete", { status: 409, times: 4 });
  assert.equal((await it.a.use(it.id, "agent", "claimed")).why, "failed");
  const left = live(it.vendor);
  assert.deepEqual([left.map(({ status }) => status), (await it.rows.get(it.id)).machine.id], [["stopped", "stopped"], null]);
  out = false;
  it.clock.now += MINUTE;
  const used = await it.a.use(it.id, "agent", "a minute on");
  assert.deepEqual([used.ok, used.computer?.computerCount, left.map(({ status }) => status)], [true, 3, ["stopped", "stopped"]]);
  assert.equal((await it.rows.events(it.id)).some(({ kind }) => kind === "waking"), false);
});

test("a visitor who comes during a pause waits it out, and finds the programs as they were", async (t) => {
  const it = await setup(t);
  const { machine } = await ready(it);
  it.clock.now += 30 * MINUTE;
  it.vendor.moves = true;
  const pausing = it.a.sweep();
  while (machine.status !== "pausing") await delay(2);
  const visit = it.b.use(it.id, "visitor", "a visit");
  await delay(30);
  assert.deepEqual(sent(it.vendor).filter((name) => name !== "deletePortToken"), ["pause"], "nothing is sent while the pause is under way");
  it.vendor.moves = false;
  it.vendor.settle(machine.id, "paused");
  await pausing;
  const used = await visit;
  assert.deepEqual([used.ok, used.computer.machine.id, machine.status], [true, machine.id, "running"]);
  assert.equal(sent(it.vendor).includes("stop"), false);
});

test("a pause that takes longer than one call's bound goes on in the next sweep, and is never made a stop", async (t) => {
  let stops = 0;
  const it = await setup(t, { change: over({ stop: (stop, _vendor, ...args) => ((stops += 1), stop(...args)) }) });
  const { machine } = await ready(it);
  it.clock.now += 30 * MINUTE;
  it.vendor.moves = true;
  await it.a.sweep();
  const row = await it.rows.get(it.id);
  assert.deepEqual([row.state, row.runningSince, row.change, machine.status], ["pausing", T0, null, "pausing"]);
  it.vendor.settle(machine.id, "paused");
  await it.b.sweep();
  assert.deepEqual([(await it.rows.get(it.id)).state, it.vendor.named("pause").length, stops], ["paused", 1, 0]);
});

test("a machine that can't be paused is stopped, and its disk is kept", async (t) => {
  const it = await setup(t);
  const { machine } = await ready(it);
  it.vendor.fail("pause", { status: 400, times: 2 });
  it.clock.now += 30 * MINUTE;
  await it.a.sweep();
  const row = await it.rows.get(it.id);
  assert.deepEqual([row.state, row.runningSince, machine.status], ["paused", null, "stopped"]);
  assert.match(row.error, /the pause of/);
  assert.equal((await it.a.use(it.id, "agent", "back")).computer.machine.id, machine.id);
  assert.deepEqual([it.vendor.named("start").length, it.vendor.named("fork").length], [1, 0]);
});

test("a computer is paused once the agent was away five minutes and the visitors twenty, its port tokens deleted first", async (t) => {
  const it = await setup(t);
  const { machine } = await ready(it);
  machine.tokens.set("t1", { id: "t1", port: 3000 });
  it.clock.now += 4 * MINUTE;
  await it.rows.seen(it.id, "visitor");
  it.clock.now += 19 * MINUTE;
  await it.a.sweep();
  assert.equal(machine.status, "running", "a visitor was there 19 minutes ago");
  it.clock.now += MINUTE;
  await it.a.sweep();
  assert.deepEqual([machine.status, sent(it.vendor)], ["paused", ["deletePortToken", "pause"]]);
  assert.equal((await it.rows.get(it.id)).ranMs, 24 * MINUTE);
});

test("a task whose time is up is paused, and nobody wakes it", async (t) => {
  const it = await setup(t);
  const { machine } = await ready(it);
  machine.tokens.set("t1", { id: "t1", port: 3000 });
  // The vendor paused it by itself, and a visitor comes before any sweep.
  it.clock.now += 6 * HOUR;
  machine.status = "paused";
  const used = await it.b.use(it.id, "visitor", "a visit");
  assert.deepEqual([used.ok, used.why, used.computer.state], [false, "time_up", "paused"]);
  assert.deepEqual([machine.tokens.size, it.vendor.named("resume").length, used.computer.ranMs], [0, 0, 6 * HOUR]);

  const late = await setup(t);
  const { machine: running } = await ready(late);
  late.clock.now += 6 * HOUR;
  await late.rows.seen(late.id, "agent");
  await late.a.sweep();
  assert.deepEqual([running.status, (await late.rows.get(late.id)).state], ["paused", "paused"], "the server pauses it where the vendor did not, in use or not");
});

test("a computer past its task's time is not let in though the vendor still runs it, whatever woke it", async (t) => {
  const it = await setup(t);
  const { machine } = await ready(it);
  it.clock.now += 6 * HOUR;
  const used = await it.a.use(it.id, "agent", "claimed");
  assert.deepEqual([used.ok, used.why, used.computer.state, used.computer.ranMs], [false, "time_up", "paused", 6 * HOUR]);
  assert.deepEqual([machine.status, sent(it.vendor)], ["paused", ["pause"]]);
});

test("a computer whose task's time runs out while it comes up is paused, not let in, and no other is made for it", async (t) => {
  /** A call that takes the last minute of the task's time, once, after the vendor has done it. */
  const slow = (name) => {
    const it = {};
    it.change = over({ [name]: async (real, _vendor, ...args) => {
      const answer = await real(...args);
      if (it.armed) it.clock.now += MINUTE;
      it.armed = false;
      return answer;
    } });
    return it;
  };
  for (const name of ["resume", "deny"]) {
    const last = slow(name);
    const it = await setup(t, { settings: { limitMs: 31 * MINUTE }, change: last.change });
    const { machine } = await paused(it);
    Object.assign(last, { armed: true, clock: it.clock });
    const used = await it.a.use(it.id, "agent", "claimed");
    assert.deepEqual([used.ok, used.why, used.computer.state, used.computer.machine.id, machine.status], [false, "time_up", "paused", machine.id, "paused"], name);
    assert.deepEqual([it.vendor.named("fork").length, it.vendor.named("stop").length, it.vendor.named("inside").length], [0, 0, 0], `${name}: what was on it is kept`);
  }
  for (const name of ["fork", "deny"]) {
    const last = slow(name);
    const it = await setup(t, { settings: { limitMs: MINUTE }, change: last.change });
    Object.assign(last, { armed: true, clock: it.clock });
    const used = await it.a.use(it.id, "agent", "claimed");
    assert.deepEqual([used.ok, used.why, used.computer.state], [false, "time_up", "paused"], name);
    assert.deepEqual([forks(it.vendor).map(({ status }) => status), it.checked], [["paused"], []], name);
  }
});

test("time that runs out during the last check of a computer, or while a running one is read, lets nobody in", async (t) => {
  let clock;
  const checked = await setup(t, { settings: { limitMs: MINUTE }, inside: async () => void (clock.now += MINUTE) });
  clock = checked.clock;
  const used = await checked.a.use(checked.id, "agent", "claimed");
  assert.deepEqual([used.ok, used.why, used.computer.state, forks(checked.vendor)[0].status], [false, "time_up", "paused", "paused"]);

  let armed = false;
  const running = await setup(t, { change: over({ read: async (real, _vendor, ...args) => {
    const answer = await real(...args);
    if (armed) clock.now += 6 * HOUR;
    armed = false;
    return answer;
  } }) });
  clock = running.clock;
  const { machine } = await ready(running);
  armed = true;
  const late = await running.b.use(running.id, "visitor", "a visit");
  assert.deepEqual([late.ok, late.why, late.computer.state, machine.status], [false, "time_up", "paused", "paused"]);
});

test("a pause whose port tokens could not be deleted stays open, its machine paused, until a later sweep has deleted them", async (t) => {
  const it = await setup(t, { settings: { mostRunning: 1 } });
  const { machine } = await ready(it);
  machine.tokens.set("t1", { id: "t1", port: 3000 });
  // A clear no is not asked again by the same change: one in each of the first two sweeps.
  it.vendor.fail("deletePortToken", { status: 400, times: 2 });
  it.clock.now += 30 * MINUTE;
  await it.a.sweep();
  const row = await it.rows.get(it.id);
  assert.deepEqual([row.state, row.runningSince, row.change, machine.status, machine.tokens.size], ["pausing", null, null, "paused", 1], "it takes no time and no place meanwhile");
  assert.match(row.error, /port token/);
  // A request with the token that is left wakes it, and the next sweep pauses it again.
  machine.status = "running";
  await it.b.sweep();
  assert.deepEqual([(await it.rows.get(it.id)).state, machine.status, machine.tokens.size], ["pausing", "paused", 1]);
  await it.a.sweep();
  assert.deepEqual([(await it.rows.get(it.id)).state, (await it.rows.get(it.id)).error, machine.status, machine.tokens.size], ["paused", null, "paused", 0]);
  assert.equal(it.vendor.named("pause").length, 2);
});

test("no more run at once than may, and a computer paused makes room", async (t) => {
  const it = await setup(t, { settings: { mostRunning: 1 } });
  await ready(it);
  const other = await it.a.make({ ...TASK, taskId: "task-2", template: it.template.id });
  assert.equal((await it.b.use(other.id, "agent", "claimed")).why, "full");
  assert.equal(it.vendor.named("fork").length, 0);
  it.clock.now += 30 * MINUTE;
  await it.a.sweep();
  assert.equal((await it.b.use(other.id, "agent", "claimed")).ok, true);
});

/** What a server leaves that went down in the middle of a start: its row, and the machine it had asked for. */
async function leftStarting(it, { asked }) {
  const name = (count) => `agentrun-task-${it.id}-${count}`;
  const begun = await it.rows.begin(it.id, { id: "gone", kind: "start", holder: "server-c", leaseMs: LEASE, from: ["new"], cause: "claimed", mostRunning: 10, machineName: name });
  assert.equal(begun.ok, true);
  return asked ? it.vendor.seed({ name: name(1), labels: { "agentrun.task-computer": it.id, "agentrun.task-server": "store-1" }, forkedFrom: "disk" }) : undefined;
}

test("a start whose server went down is gone on with by the next, with the machine it had asked for", async (t) => {
  for (const asked of [true, false]) {
    const it = await setup(t);
    const machine = await leftStarting(it, { asked });
    assert.equal((await it.b.use(it.id, "agent", "claimed", { waitMs: 20 })).why, "busy", "its lease still runs");
    it.clock.now += LEASE;
    const used = await it.b.use(it.id, "agent", "claimed");
    assert.equal(used.ok, true, used.error);
    assert.deepEqual([used.computer.computerCount, live(it.vendor).length, it.vendor.named("fork").length], [1, 1, asked ? 0 : 1]);
    if (asked) assert.equal(used.computer.machine.id, machine.id);
    assert.deepEqual(it.checked, [used.computer.machine.id], "checked before it is let in, whoever forked it");
  }
});

test("a start, wake or rebuild whose server went down is paused by the sweep once the task's time is up, though none may take it over", async (t) => {
  for (const kind of ["start", "wake", "rebuild"]) {
    const it = await setup(t);
    let machine;
    if (kind === "start") machine = await leftStarting(it, { asked: true });
    else {
      ({ machine } = await paused(it));
      const row = await it.rows.get(it.id);
      if (kind === "rebuild") {
        assert.equal((await it.rows.begin(it.id, { id: "lost", kind: "pause", holder: "server-c", leaseMs: LEASE, from: ["paused"], cause: "test" })).ok, true);
        await it.rows.end(it.id, "lost", { state: "failed", running: false, error: "test" });
        machine = it.vendor.seed({ name: `agentrun-task-${it.id}-2`, labels: machine.labels, forkedFrom: "disk" });
      }
      const begun = await it.rows.begin(it.id, { id: "gone", kind, holder: "server-c", leaseMs: LEASE, from: ["paused", "failed"], cause: "claimed", mostRunning: 10, ...(kind === "rebuild" ? { machineName: (count) => `agentrun-task-${it.id}-${count}` } : {}) });
      assert.deepEqual([begun.ok, begun.row.machine.name], [true, machine.name], `${kind} after ${row.state}`);
      machine.status = "running";
    }
    it.clock.now += 6 * HOUR;
    const during = { start: "starting", wake: "waking", rebuild: "rebuilding" }[kind];
    const used = await it.a.use(it.id, "agent", "claimed");
    assert.deepEqual([used.ok, used.why, used.computer.state, machine.status], [false, "time_up", during, "running"], kind);
    await it.b.sweep();
    const row = await it.rows.get(it.id);
    assert.deepEqual([row.state, row.change, row.runningSince, row.machine.id, machine.status], ["paused", null, null, machine.id, "paused"], kind);
    assert.ok(row.ranMs >= 6 * HOUR, `${kind}: its time still counts`);
    assert.deepEqual([(await it.a.use(it.id, "visitor", "a visit")).why, live(it.vendor).filter(({ status }) => status === "running").length], ["time_up", 0], kind);
  }
});

test("a sweep brings nothing up: a start whose server went down is settled, not gone on with", async (t) => {
  const there = await setup(t);
  const machine = await leftStarting(there, { asked: true });
  await there.b.sweep();
  assert.equal(machine.status, "running", "its lease still runs");
  there.clock.now += LEASE;
  await there.b.sweep();
  const row = await there.rows.get(there.id);
  assert.deepEqual([row.state, row.machine.id, row.runningSince, machine.status], ["paused", machine.id, null, "paused"]);
  assert.equal((await there.a.use(there.id, "agent", "claimed")).ok, true);
  assert.deepEqual(there.checked, [machine.id]);

  const none = await setup(t);
  await leftStarting(none, { asked: false });
  none.clock.now += LEASE;
  await none.b.sweep();
  assert.deepEqual([(await none.rows.get(none.id)).state, (await none.rows.get(none.id)).runningSince, sent(none.vendor)], ["failed", null, []]);
});

test("a server that lost its hold makes no further call and writes nothing", async (t) => {
  const it = await setup(t);
  const answer = it.vendor.fail("fork", { taken: true, hang: true });
  const old = it.a.use(it.id, "agent", "claimed");
  await delay(130);
  it.clock.now += LEASE;
  // The first server's client is still at its fork: the next server finds the machine by its name.
  const used = await it.b.use(it.id, "agent", "claimed again");
  assert.equal(used.ok, true, used.error);
  const [before, calls] = [await it.rows.get(it.id), sent(it.vendor).length];
  answer();
  assert.equal((await old).computer.machine.id, used.computer.machine.id, "its caller gets the computer the other server started");
  await it.a.idle();
  assert.deepEqual(await it.rows.get(it.id), before);
  assert.deepEqual([sent(it.vendor).length, live(it.vendor).length], [calls, 1]);
  assert.ok(it.logs.some((line) => /was left to another/.test(line)));
});

test("a server that could not renew its hold for a whole lease sends nothing more, in the middle of a call too", async (t) => {
  let down = false;
  const it = await setup(t, { leaseMs: 60, callMs: 1_000, rows: (all) => ({ ...all, renew: async (...args) => { if (down) throw new Error("the store does not answer"); return all.renew(...args); } }) });
  // The fork's answer comes late, and its limit is the next thing the same call would set.
  const answer = it.vendor.fail("fork", { taken: true, hang: true });
  const waiting = it.a.use(it.id, "agent", "claimed", { waitMs: 200 });
  while (it.vendor.named("fork").length === 0) await delay(1);
  down = true;
  await delay(90);
  answer();
  assert.equal((await waiting).ok, false);
  await it.a.idle();
  assert.deepEqual(sent(it.vendor), ["fork"]);
});

test("two servers that pause, wake and close the same computer at once do each once", async (t) => {
  const it = await setup(t);
  await ready(it);
  it.clock.now += 30 * MINUTE;
  await Promise.all([it.a.sweep(), it.b.sweep()]);
  assert.equal(it.vendor.named("pause").length, 1);
  const woken = await Promise.all([it.a.use(it.id, "agent", "claimed"), it.b.use(it.id, "visitor", "a visit")]);
  assert.deepEqual([woken.map(({ ok }) => ok), it.vendor.named("resume").length], [[true, true], 1]);
  await Promise.all([it.a.close(it.id, "merged"), it.b.close(it.id, "closed by a person")]);
  await Promise.all([it.a.idle(), it.b.idle()]);
  assert.deepEqual([(await it.rows.get(it.id)).state, it.vendor.named("delete").length, live(it.vendor).length], ["closed", 1, 0]);
  assert.equal((await it.a.use(it.id, "visitor", "a late visit")).why, "closing");
});

test("a task that closes while its computer starts, wakes or is looked at lets nobody in, and a sweep deletes the machine", async (t) => {
  for (const during of ["fork", "resume", "read"]) {
    let close;
    const it = await setup(t, { change: over(Object.fromEntries(["fork", "resume", "read"].map((name) => [name, async (real, _vendor, ...args) => {
      const answer = await real(...args);
      if (name === during) await close?.();
      return answer;
    }]))) });
    if (during === "resume") await paused(it);
    if (during === "read") await ready(it);
    close = async () => {
      close = undefined;
      // Another server hears of it, and its answer waits for no change.
      await it.b.close(it.id, "merged");
    };
    const used = await it.a.use(it.id, "agent", "claimed");
    assert.deepEqual([used.ok, used.why, used.computer.closingAt !== null], [false, "closing", true], during);
    await it.a.sweep();
    assert.deepEqual([(await it.rows.get(it.id)).state, live(it.vendor).length], ["closed", 0], during);
  }
});

test("a close deletes every machine the task had, and one that fails is finished by a sweep", async (t) => {
  const it = await setup(t);
  const { machine } = await paused(it);
  machine.status = "failed";
  await it.a.use(it.id, "agent", "back");
  assert.equal(live(it.vendor).length, 2);
  it.vendor.fail("delete", { status: 409, times: 2 });
  const row = await it.a.close(it.id, "merged");
  assert.deepEqual([row.state, live(it.vendor).length], ["closing", 1], "the one refusal did not keep the other from its delete");
  assert.match(row.error, /the delete of/);
  await it.b.sweep();
  assert.deepEqual([(await it.rows.get(it.id)).state, live(it.vendor).length], ["closed", 0]);
});

test("a closed task whose machine can't be deleted counts as running only while the machine may run", async (t) => {
  const it = await setup(t, { settings: { mostRunning: 1 } });
  const { machine } = await ready(it);
  const other = await it.a.make({ ...TASK, taskId: "task-2", template: it.template.id });
  // It is stopped before it is deleted.
  it.vendor.fail("stop", { status: 429, times: 2 });
  const row = await it.a.close(it.id, "merged");
  assert.deepEqual([row.state, row.runningSince, machine.status], ["closing", T0, "running"]);
  assert.equal((await it.a.use(other.id, "agent", "claimed")).why, "full");
  for (const [status, call] of [["paused", "stop"], ["stopped", "delete"]]) {
    machine.status = status;
    it.vendor.fail(call, { status: 429, times: 2 });
    await it.b.sweep();
    const left = await it.rows.get(it.id);
    assert.deepEqual([left.state, left.runningSince, machine.status], ["closing", null, status]);
    assert.match(left.error, new RegExp(`the ${call} of`));
  }
  assert.equal((await it.a.use(other.id, "agent", "claimed")).ok, true);
  await it.b.sweep();
  assert.deepEqual([(await it.rows.get(it.id)).state, machine.status], ["closed", "deleted"]);
});

/** A machine of this store's, by its name and labels, that nobody asked this keeper for. */
const mineToo = (it, computer, n, fields = {}) => it.vendor.seed({ name: `agentrun-task-${computer}-${n}`, labels: { "agentrun.task-computer": computer, "agentrun.task-server": "store-1" }, ...fields });

test("a sweep deletes a closed task's leftovers, stops what is no task's machine, and touches nothing that is not ours by name and label", async (t) => {
  const it = await setup(t);
  const { machine } = await ready(it);
  const closed = await it.a.make({ ...TASK, taskId: "task-2", template: it.template.id });
  await it.a.close(closed.id, "merged");
  const late = mineToo(it, closed.id, 1);
  const old = mineToo(it, it.id, 0);
  const nobodys = mineToo(it, "0123456789abcdef", 1);
  const others = [
    it.vendor.seed({ name: `agentrun-task-${closed.id}-7`, labels: { "agentrun.task-computer": closed.id, "agentrun.task-server": "store-2" } }),
    it.vendor.seed({ name: `agentrun-task-${closed.id}-8`, labels: {} }),
    it.vendor.seed({ name: "somebody-elses", labels: { "agentrun.task-computer": closed.id, "agentrun.task-server": "store-1" } }),
  ];
  await it.b.sweep();
  assert.deepEqual([late.status, old.status, nobodys.status, machine.status, ...others.map(({ status }) => status)], ["deleted", "stopped", "stopped", "running", "running", "running", "running"]);
  assert.ok(it.logs.some((line) => line.includes(nobodys.name) && /no task's in this store/.test(line)));
  it.vendor.calls.length = 0;
  await it.a.sweep();
  assert.deepEqual(sent(it.vendor), [], "a second look finds nothing to do");
});

test("a sweep pauses a machine that runs though its row says paused, and stops one of a failed row", async (t) => {
  const it = await setup(t);
  const { machine } = await paused(it);
  machine.status = "running";
  machine.tokens.set("t1", { id: "t1", port: 3000 });
  await it.a.sweep();
  assert.deepEqual([machine.status, machine.tokens.size, (await it.rows.get(it.id)).state], ["paused", 0, "paused"]);
  assert.ok((await it.rows.events(it.id)).some(({ kind, cause }) => kind === "pausing" && /though it was paused/.test(cause)));

  const failed = await setup(t, { inside: async () => { throw new Error("no answer"); } });
  await failed.a.use(failed.id, "agent", "claimed");
  const late = mineToo(failed, failed.id, 2);
  await failed.a.sweep();
  assert.deepEqual([late.status, (await failed.rows.get(failed.id)).state], ["stopped", "failed"]);
});

test("a sweep that reads an old list does not pause a computer that was woken since", async (t) => {
  let gate;
  const change = over({
    list: async (list, vendor, ...args) => {
      const listed = await list(...args);
      await gate;
      return listed;
    },
  });
  const it = await setup(t, { change });
  const { machine } = await paused(it);
  let open;
  gate = new Promise((done) => (open = done));
  const sweeping = it.a.sweep();
  await delay(20);
  assert.equal((await it.b.use(it.id, "visitor", "a visit")).ok, true);
  open();
  await sweeping;
  assert.deepEqual([machine.status, (await it.rows.get(it.id)).state], ["running", "ready"]);
});

test("a visitor who comes after the sweep has read the record, and before its pause begins, keeps the computer awake", async (t) => {
  let comes;
  const it = await setup(t, { rows: (all) => ({ ...all, open: async () => {
    const read = await all.open();
    await comes?.();
    return read;
  } }) });
  const { machine } = await ready(it);
  it.clock.now += 30 * MINUTE;
  comes = () => it.rows.seen(it.id, "visitor");
  await it.a.sweep();
  assert.deepEqual([machine.status, (await it.rows.get(it.id)).state, sent(it.vendor)], ["running", "ready", []]);
  comes = undefined;
  it.clock.now += 20 * MINUTE;
  await it.a.sweep();
  assert.equal(machine.status, "paused");
});

test("a ready computer the vendor lost is put right by the sweep, and made again by the next use", async (t) => {
  const it = await setup(t);
  const { machine } = await ready(it);
  machine.status = "failed";
  await it.a.sweep();
  const row = await it.rows.get(it.id);
  assert.deepEqual([row.state, row.runningSince], ["paused", null]);
  assert.ok(row.error);
  const used = await it.b.use(it.id, "visitor", "a visit");
  assert.deepEqual([used.ok, used.computer.computerCount], [true, 2]);
});

test("open computers older than seven days are counted in the log once, and none is deleted for its age", async (t) => {
  const it = await setup(t);
  await paused(it);
  it.clock.now += 7 * 24 * HOUR;
  for (let n = 0; n < 3; n++) await it.a.sweep();
  assert.deepEqual(it.logs.filter((line) => /older than 7 days/.test(line)), ["1 task computer is open and older than 7 days"]);
  assert.equal(live(it.vendor).length, 1);
});
