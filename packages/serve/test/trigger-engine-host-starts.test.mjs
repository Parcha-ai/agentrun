// The triggers' engine (triggers.ts) on host starts: admission, room and max_active_runs, repeated starts, two servers,
// and retries or drives racing a start being written.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { mintSecret } from "../dist/standard-webhooks.js";
import { withHeldFiles } from "../dist/runs-over-store.js";
import { FiringMoved, StoreConstraint, StoreLaunchMissing } from "../dist/store/store.js";
import { firingKey } from "../dist/triggers.js";
import { storeOn } from "./store-helpers.mjs";
import { armed, body, held, heldHost, heldStart, hookBody, hostRun, overStore, run9, settledThrough, storeReads, through, toRun9, until } from "./trigger-engine-support.mjs";

const { engine, shared } = overStore(storeOn);

/** A hand for `through` that adds one to `trap[name]` once each call answers while `when()` holds: by the test's next look
 *  the engine's code after that read has run. */
function tally(trap, name, when) {
  return (read) => (when() ? read().then((answer) => ((trap[name] += 1), answer)) : read());
}

// Each write the engine makes on a hook's answer, with the host's start landed right before it: after the read the write
// acts on (`on`: the firing's run, or for a failed try the firing's row) found the firing due with no run.
for (const [write, answer, on] of [["sent", 204, "runOf"], ["failed", 400, "runOf"], ["failed try", 503, "firing"]]) test(`a host start that lands between the engine's last read and its ${write} write leaves the firing started with that run: no trigger.failed, no failure counted, and max_active_runs counts the run`, { timeout: 60_000 }, async (t) => {
  const posts = [];
  const host = createServer((req, res) => {
    if (req.method === "POST") posts.push(req.url);
    req.resume();
    req.on("end", () => res.writeHead(req.method === "POST" ? answer : 404).end());
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    host.closeAllConnections();
    host.close(() => resolve());
  }));
  const opened = await shared(t, "2026-06-01T00:00:00Z");
  const ran = new Map();
  const told = [];
  const writes = [];
  const at = { id: undefined, read: false, landed: false };
  // The host's start as the API runs one for trigger_firing: handedStart, whose start writes its run under the firing's
  // key and starts the firing with it in the same write.
  const land = async (key) => {
    at.landed = true;
    const started = await triggers.handedStart({ trigger_id: at.id, firing_id: key }, "a", async (handed) => {
      assert.equal(handed.key, key, JSON.stringify(handed));
      await opened.store.runs.create({ id: "run-host", agentId: "a", revisionId: "rev-a", origin: { key }, firing: { triggerId: at.id, key } });
      ran.set(key, { run_id: "run-host" });
      return { run_id: "run-host" };
    });
    assert.deepEqual(started, { run_id: "run-host", replayed: false });
  };
  const runOf = async (key) => {
    const found = ran.get(key) ?? null;
    if (posts.length > 0 && !at.landed) {
      at.read = true;
      if (on === "runOf") await land(key);
    }
    return found;
  };
  const watched = through(opened.store, {
    triggers: {
      firing: async (read, id, key) => {
        const row = await read();
        if (on === "firing" && at.read && !at.landed) await land(key);
        return row;
      },
      settle: async (write, id, key, change) => {
        const settled = await write();
        if (at.landed) writes.push(change);
        return settled;
      },
    },
  });
  const { triggers } = await engine(t, {
    store: watched,
    runOf,
    notify: (failed) => (told.push(failed.firing_key), "queued"),
    launchHook: { url: `http://127.0.0.1:${host.address().port}/agentrun/firings`, secret: mintSecret() },
  }, { on: opened });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  at.id = made.id;
  const key = firingKey("webhook", made.id, "evt-1");
  await triggers.receive(made.id, "evt-1", "{}");
  await until(() => writes.some((change) => change.status === "sent" || change.status === "failed" || change.attempts !== undefined), `the engine's ${write} write`);
  const row = await opened.store.triggers.firing(made.id, key);
  assert.deepEqual([row.status, row.runId, row.attempts, row.error], ["started", "run-host", 0, null], JSON.stringify(row));
  assert.equal((await opened.store.triggers.get(made.id)).failuresInARow, 0, "no failure counted");
  assert.equal((await opened.store.triggers.roomTaken(made.id, opened.clocks.current.now())).length, 1, "the host's run counts toward max_active_runs");
  // The next firing is driven after this one's turn ends: it waits on the host's run, and nothing was told.
  await triggers.receive(made.id, "evt-2", "{}");
  const second = firingKey("webhook", made.id, "evt-2");
  await until(async () => /max_active_runs/.test((await opened.store.triggers.firing(made.id, second))?.reason ?? ""), "the next firing waits on the host's run");
  const next = await opened.store.triggers.firing(made.id, second);
  assert.deepEqual([next.status, next.waitsOn, posts.length], ["due", "run-host", 1], JSON.stringify(next));
  assert.deepEqual(told, [], "no trigger.failed");
});

test("host start admission uses the checked deadline and rolls back a fresh expired start", async (t) => {
  const { store, clocks } = await shared(t, "2026-06-01T00:00:00Z");
  const clock = clocks.current;
  const began = clock.now();
  const host = body({ kind: "webhook" });
  const { id: triggerId } = await store.triggers.create({ ...host, id: "trg-admission", agentId: "a", enabled: true, nextAt: null, catchupWindowS: 0 });
  const startBy = began + 600_000;
  const cases = [
    ["the deadline is inclusive", startBy, undefined, true],
    ["an in-window request can commit after the deadline", startBy + 1, startBy, true],
    ["a fresh start after the deadline leaves no run", startBy + 1, undefined, false],
    ["a request checked after the deadline leaves no run", startBy + 2, startBy + 1, false],
  ];
  for (const [index, [name, at, admittedAt, allowed]] of cases.entries()) await t.test(name, async () => {
    const key = `fir-admitted-${index}`;
    const conversation = `C:admitted:${index}`;
    const runId = `run-admitted-${index}`;
    clock.to(new Date(began).toISOString());
    await store.triggers.record(triggerId, [{ key, by: "webhook", nominalAt: began, status: "due", attrs: { conversation } }], { conversation: { key: conversation, was: null, opener: key, at: began } });
    await store.triggers.settle(triggerId, key, { status: "sent", startBy }, { reset: true });
    const before = await store.triggers.firing(triggerId, key);
    const triggerBefore = await store.triggers.get(triggerId);
    const opener = await store.triggers.conversation(triggerId, conversation);
    clock.to(new Date(at).toISOString());
    const start = store.runs.create({
      id: runId, agentId: "a", revisionId: "rev-a", origin: { key },
      firing: { triggerId, key, ...(admittedAt === undefined ? {} : { admittedAt }) },
    }, { body: { input: { content: "Answer the thread." } } });
    if (allowed) {
      assert.equal((await start).id, runId);
      assert.equal((await store.runs.launch(runId)).runId, runId);
      assert.deepEqual((await store.triggers.firing(triggerId, key)).state, { kind: "started", runId });
      const linked = await store.triggers.conversation(triggerId, conversation);
      assert.deepEqual([linked.opener, linked.runId], [null, runId]);
      return;
    }
    await assert.rejects(start, (error) => error instanceof FiringMoved);
    assert.equal(await store.runs.get(runId), undefined);
    assert.equal(await store.runOfOrigin(key), undefined);
    await assert.rejects(store.runs.launch(runId), (error) => error instanceof StoreLaunchMissing);
    assert.deepEqual(await store.triggers.firing(triggerId, key), before);
    assert.deepEqual(await store.triggers.get(triggerId), triggerBefore);
    assert.deepEqual(await store.triggers.conversation(triggerId, conversation), opener);
  });
});

/** A firing of trigger `id` for `event`, received, its hook's POST cut by hand once its host has it: due on its retry. */
async function timedOut(triggers, store, host, id, event) {
  const n = host.open.length;
  await triggers.receive(id, event, "{}");
  const key = firingKey("webhook", id, event);
  await until(() => host.open.length === n + 1, `the host has ${event}'s POST`);
  host.bounds[n].abort();
  await until(async () => (await store.triggers.firing(id, key)).attempts === 1, `${event}'s try failed`);
  return key;
}
/** The 422 not_due a host start is refused with, its words matching `words`. */
const notDue = (words) => (error) => {
  const [issue] = error?.extra?.fields ?? [];
  assert.deepEqual([issue?.field, issue?.reason], ["trigger_firing.firing_id", "not_due"], String(error?.stack ?? error));
  assert.match(issue.message, words);
  return true;
};

test("without max_active_runs, a host start for a firing waiting on its retry is refused while a firing of the same instant is mid-hand: the overlap check names the one being handed, and the trigger's one run is the handed firing's", async (t) => {
  const host = await heldHost(t);
  const { store, triggers } = await engine(t, { launchHook: host.launchHook });
  const made = await triggers.create(hookBody);
  // The clock stands still: both firings are recorded at the same instant, so neither is the other's earlier firing.
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  await triggers.receive(made.id, "evt-a", "{}");
  const a = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 2, "the host has a's POST, and holds its answer");
  assert.equal((await store.triggers.firing(made.id, a)).at, (await store.triggers.firing(made.id, b)).at, "the same instant");

  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b")), notDue(new RegExp(`${a}.*being handed`)));
  assert.equal(await store.runs.get("run-b"), undefined, "no run for the refused start");
  host.open[1].writeHead(200).end();
  await until(async () => (await store.triggers.firing(made.id, a)).status === "sent", "a's host took it");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", hostRun(store, a, "run-a")), { run_id: "run-a", replayed: false });
  assert.deepEqual([(await store.triggers.firing(made.id, a)).status, (await store.triggers.firing(made.id, b)).status], ["started", "due"]);
});

// The host starts the run as it answers: the hook's 2xx is written between the start's read of its firing, still due, and
// its room check, which then finds that firing held for its host.
for (const [room, cap] of [["without max_active_runs", {}], ["with max_active_runs 1", { max_active_runs: 1 }]]) for (const beside of [false, true]) {
  test(`${room}, a host start checked as its own hook's 2xx is written is ${beside ? "refused while another firing its host took holds the room" : "taken, and a second start of it answers that run"}`, async (t) => {
    const host = await heldHost(t);
    const opened = await shared(t, "2026-06-01T00:00:00Z");
    const { triggers: kept } = opened.store;
    const at = { id: undefined, key: undefined, played: false };
    const store = through(opened.store, { triggers: { hold: async (write, id, { key, kind }) => {
      if (kind === "start" && key === at.key && !at.played) {
        at.played = true;
        if (beside) assert.ok(await kept.settle(id, "fir-other", { status: "sent", startBy: opened.clocks.current.now() + 600_000 }));
        host.open[0].writeHead(200).end();
        await until(async () => (await kept.firing(id, key)).status === "sent", "the hook's 2xx is written");
      }
      return write();
    } } });
    const runOf = async () => ((await opened.store.runs.get("run-a")) ? { run_id: "run-a" } : null);
    const { triggers } = await engine(t, { store, runOf, launchHook: host.launchHook }, { on: opened });
    const made = await triggers.create({ ...hookBody, ...cap });
    // Recorded first, so the firing whose run starts is the newest its host took.
    if (beside) await kept.record(made.id, [{ key: "fir-other", by: "webhook", nominalAt: opened.clocks.current.now(), status: "due" }]);
    await triggers.receive(made.id, "evt-a", "{}");
    at.id = made.id;
    at.key = firingKey("webhook", made.id, "evt-a");
    await until(() => host.open.length === 1, "the host has the POST, and holds its answer");
    const start = () => triggers.handedStart({ trigger_id: at.id, firing_id: at.key }, "a", hostRun(opened.store, at.key, "run-a"));
    if (beside) {
      await assert.rejects(start(), notDue(cap.max_active_runs ? /max_active_runs 1/ : /The last firing, fir-other, was handed/));
      assert.equal(await opened.store.runs.get("run-a"), undefined, "no run for the refused start");
    } else {
      assert.deepEqual(await start(), { run_id: "run-a", replayed: false });
      assert.deepEqual(await start(), { run_id: "run-a", replayed: true });
      assert.equal((await kept.firing(at.id, at.key)).status, "started");
      assert.equal((await kept.roomTaken(at.id, opened.clocks.current.now())).length, 1, "one run");
    }
    assert.ok(at.played, "the moment was played");
  });
}

test("two host starts at once for two firings waiting on their retries, with max_active_runs 1: one starts and the other is refused not_due naming the cap, whichever the server checks first", async (t) => {
  const host = await heldHost(t);
  const { store, triggers } = await engine(t, { launchHook: host.launchHook });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  const c = await timedOut(triggers, store, host, made.id, "evt-c");
  const answers = await Promise.allSettled([b, c].map((key) => triggers.handedStart({ trigger_id: made.id, firing_id: key }, "a", hostRun(store, key, `run-${key}`))));
  assert.deepEqual(answers.map((one) => one.status).sort(), ["fulfilled", "rejected"], JSON.stringify(answers.map((one) => one.value ?? String(one.reason))));
  assert.ok(notDue(/max_active_runs 1/)(answers.find((one) => one.status === "rejected").reason));
  assert.equal((await store.triggers.roomTaken(made.id, Date.parse("2026-06-01T00:00:00Z"))).length, 1, "one run: the trigger's one place");
});

test("a host start at its firing's start_by holds the room through its start: start_by is pushed out before the run is written, so a firing driven while it is written past the old start_by waits on it, and is never handed", async (t) => {
  const posts = [];
  const host = createServer((req, res) => {
    req.resume();
    if (req.method === "POST") posts.push(req.url);
    req.on("end", () => res.writeHead(req.method === "POST" ? 200 : 404).end());
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    host.closeAllConnections();
    host.close(() => resolve());
  }));
  const { clock, store, triggers } = await engine(t, { launchHook: { url: `http://127.0.0.1:${host.address().port}/agentrun/firings`, secret: mintSecret() } });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  await triggers.receive(made.id, "evt-a", "{}");
  const a = firingKey("webhook", made.id, "evt-a");
  await until(async () => (await store.triggers.firing(made.id, a)).status === "sent", "a's host took it with no run");
  const { startBy } = await store.triggers.firing(made.id, a);
  clock.to(new Date(startBy).toISOString());

  const c = firingKey("webhook", made.id, "evt-c");
  let during;
  const started = await triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", async (handed) => {
    // The start began at a's start_by; its run is written a millisecond past it, and a later firing is driven meanwhile.
    clock.to(new Date(startBy + 1).toISOString());
    await triggers.receive(made.id, "evt-c", "{}");
    await until(async () => {
      const f = await store.triggers.firing(made.id, c);
      return f && (f.waitsOn !== null || f.status !== "due");
    }, "c decided");
    during = await store.triggers.firing(made.id, c);
    return hostRun(store, a, "run-a")(handed);
  });
  assert.deepEqual(started, { run_id: "run-a", replayed: false });
  assert.deepEqual([during.status, during.waitsOn], ["due", a], `the later firing waits on a, which holds the room through its start: ${JSON.stringify(during)}`);
  assert.equal(posts.length, 1, "the later firing was never handed");
  assert.deepEqual([(await store.triggers.firing(made.id, a)).status, (await store.triggers.firing(made.id, a)).runId], ["started", "run-a"]);
});

test("a firing held by both its open hook and its host's start holds the room until both let go: with max_active_runs 1 its hook timing out mid-start leaves the room held, and another firing's host start is refused until that start has written its run", async (t) => {
  const host = await heldHost(t);
  const { store, triggers } = await engine(t, { launchHook: host.launchHook });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  await triggers.receive(made.id, "evt-a", "{}");
  const a = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 2, "the host has a's POST, and holds its answer");
  const startA = heldStart(triggers, store, made.id, a, "run-a");
  await until(() => startA.entered, "a's host start is writing its run");
  // a's hook times out while its host's start is still writing: the hand lets go, the start does not.
  host.bounds[1].abort();
  await until(async () => (await store.triggers.firing(made.id, a)).attempts === 1, "a's try failed");
  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b")), notDue(/max_active_runs 1/));
  startA.writing.resolve();
  assert.deepEqual(await startA.done, { run_id: "run-a", replayed: false });
  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b")), notDue(/max_active_runs 1/));
  assert.equal(await store.runs.get("run-b"), undefined, "one run: the trigger's one place");
});

/** With max_active_runs 1, firing a's host took it with no run, and its host's start begins (`atStartBy`: at a's
 *  start_by, so the start pushes it out) and is still writing its run an hour past any start_by: another firing's host
 *  start is refused, and a's run is the one. */
async function slowStart(t, atStartBy) {
  const host = await heldHost(t);
  const { clock, store, triggers } = await engine(t, { launchHook: host.launchHook });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  await triggers.receive(made.id, "evt-a", "{}");
  const a = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 2, "the host has a's POST");
  host.open[1].writeHead(200).end();
  await until(async () => (await store.triggers.firing(made.id, a)).status === "sent", "a's host took it with no run");
  const { startBy } = await store.triggers.firing(made.id, a);
  if (atStartBy) clock.to(new Date(startBy).toISOString());
  const startA = heldStart(triggers, store, made.id, a, "run-a");
  await until(() => startA.entered, "a's host start is writing its run");
  if (atStartBy) assert.equal((await store.triggers.firing(made.id, a)).startBy, startBy + 60_000, "the start pushed a's start_by out");
  // Past start_by and any push of it: only the start itself still holds the room.
  clock.to(new Date(startBy + 3_600_000).toISOString());
  assert.equal((await store.triggers.roomTaken(made.id, clock.now())).length, 0, "the store holds nothing for a by now");
  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b")), notDue(/max_active_runs 1/));
  startA.writing.resolve();
  assert.deepEqual(await startA.done, { run_id: "run-a", replayed: false });
  assert.equal(await store.runs.get("run-b"), undefined, "one run: the trigger's one place");
}

test("a host start of a sent firing holds the room until its run is written, however long that takes: with max_active_runs 1 and the run still being written an hour past start_by, another firing's host start is refused", (t) => slowStart(t, false));

test("a host start at a sent firing's start_by pushes it out and holds the room until its run is written, however long that takes: with max_active_runs 1 and the run still being written an hour past the pushed start_by, another firing's host start is refused", (t) => slowStart(t, true));

test("the room count takes a firing both mid-hand and in the store's runs in progress once: with max_active_runs 2, a firing whose run started while its hook is still open fills one place, and another firing's host start is taken", async (t) => {
  const host = await heldHost(t);
  const { clock, store, triggers } = await engine(t, { launchHook: host.launchHook });
  const made = await triggers.create({ ...hookBody, max_active_runs: 2 });
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  await triggers.receive(made.id, "evt-a", "{}");
  const a = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 2, "the host has a's POST, and holds its answer");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", hostRun(store, a, "run-a")), { run_id: "run-a", replayed: false });
  assert.deepEqual([(await store.triggers.firing(made.id, a)).status, (await store.triggers.roomTaken(made.id, clock.now())).length], ["started", 1], "a's run is in progress, and its hook is still open");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b")), { run_id: "run-b", replayed: false }, "a counts once: one of two places taken");
  assert.equal((await store.triggers.roomTaken(made.id, clock.now())).length, 2);
  host.open[1].writeHead(200).end();
});

/** Two host starts of firing a (a host's retry), the second's read of a run under a's key made before the first wrote
 *  its run and answered only once the first has started a with it (`sent`: a's host took it with no run; else a waits on
 *  its retry after its hook timed out). The second answers the first's run, replayed, and writes none. The held read is
 *  armed only once the engine's own turn on a has ended: its hand reads under a's key again after writing a sent, and
 *  on Postgres that write can show to the test before the engine's await of it returns, so armed at sent, the engine's
 *  read could take it and the second start would read unheld. */
async function repeatedStart(t, sent) {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const stale = { next: null, entered: false };
  // The engine's read of the run under a firing's key, as the server's (runOfOrigin); `stale.next` makes the next one a
  // read that found no run, its answer held until the test lets it go.
  const runOf = async (key) => {
    const gate = stale.next;
    if (gate) {
      stale.next = null;
      stale.entered = true;
      await gate.promise;
      return null;
    }
    const found = await on.store.runOfOrigin(key);
    return found ? { run_id: found.runId } : null;
  };
  const host = await heldHost(t);
  const said = [];
  const { store, triggers } = await engine(t, { launchHook: host.launchHook, runOf, say: (fields) => said.push(fields) }, { on });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  let a;
  if (sent) {
    await triggers.receive(made.id, "evt-a", "{}");
    a = firingKey("webhook", made.id, "evt-a");
    await until(() => host.open.length === 1, "the host has a's POST");
    host.open[0].writeHead(200).end();
    await until(() => said.some((fields) => fields.condition === "trigger_handed" && fields.firing === a), "a's hand has ended: its host took it with no run");
    assert.equal((await store.triggers.firing(made.id, a)).status, "sent");
  } else a = await timedOut(triggers, store, host, made.id, "evt-a");

  const read = held();
  stale.next = read;
  const second = triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", async () => assert.fail("the repeated start writes no run"));
  await until(() => stale.entered, "the second start has read no run under a's key");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", hostRun(store, a, "run-a")), { run_id: "run-a", replayed: false });
  assert.deepEqual([(await store.triggers.firing(made.id, a)).status, (await store.triggers.firing(made.id, a)).runId], ["started", "run-a"]);
  read.resolve();
  assert.deepEqual(await second, { run_id: "run-a", replayed: true }, "the repeated start answers the first's run");
  assert.equal((await store.runs.list({ agentId: "a" })).length, 1, "one run under a's key");
}

test("a host's repeated start of a firing waiting on its retry, whose first read found no run, answers the run the first start wrote meanwhile: replayed, never refused, no second run", (t) => repeatedStart(t, false));

test("a host's repeated start of a firing its host took, whose first read found no run, answers the run the first start wrote meanwhile: replayed, never refused, no second run", (t) => repeatedStart(t, true));

/** Firings a and b of a trigger (`body`), both waiting on their retries; b's host start reads the trigger, then its read
 *  of a run under b's key waits while a's host start writes a's run, starts a with it and lets go; then b's check runs. */
async function staleRead(t, body) {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const gate = {};
  const host = await heldHost(t);
  const { store, triggers } = await engine(t, { launchHook: host.launchHook, ...storeReads(on, gate) }, { on });
  const made = await triggers.create(body);
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  const wait = held();
  gate.next = wait;
  const late = triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b"));
  // Refused once its wait ends, maybe before the caller asserts it: handled from now on, asserted by the caller.
  late.catch(() => {});
  await until(() => gate.entered, "b's start has read the trigger, with no last run, and waits on its next read");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", hostRun(store, a, "run-a")), { run_id: "run-a", replayed: false });
  assert.equal((await store.triggers.get(made.id)).lastRunId, "run-a");
  wait.resolve();
  return { late, store };
}

test("a host start whose read of the trigger is older than another firing's start is checked on the trigger as it is: with max_active_runs 1, firing b's start, its trigger read before a's run started, is refused not_due naming the cap, and a's run is the one", async (t) => {
  const { late, store } = await staleRead(t, { ...hookBody, max_active_runs: 1 });
  await assert.rejects(late, notDue(/max_active_runs 1/));
  assert.equal(await store.runs.get("run-b"), undefined, "one run: the trigger's one place");
});

test("a host start whose read of the trigger is older than another firing's start is checked on the trigger as it is: without max_active_runs, firing b's start, its trigger read before a's run started, is skipped by the overlap check naming a's run", async (t) => {
  const { late, store } = await staleRead(t, hookBody);
  await assert.rejects(late, notDue(/run-a/));
  assert.equal(await store.runs.get("run-b"), undefined, "one run at a time: the overlap check's");
});

test("with max_active_runs 1, a firing started between a host start's trigger read and its count of runs in progress still fills the room: the start waits on that firing, never takes the place", async (t) => {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  const trap = { armed: false };
  const elsewhere = async (id, key) => {
    // Firing `key` started with its run, written to the store in that gap: the trigger's last run is set in that write.
    await on.store.runs.create({ id: "run-a", agentId: "a", revisionId: "rev-a", origin: { key } });
    await on.store.triggers.settle(id, key, { status: "started", runId: "run-a" }, { reset: true });
  };
  const counted = through(on.store, {
    triggers: {
      roomTaken: async (count) => {
        if (trap.armed) {
          trap.armed = false;
          await elsewhere(trap.id, trap.key);
        }
        return count();
      },
    },
  });
  const { store, triggers } = await engine(t, { launchHook: host.launchHook, store: counted, ...storeReads(on) }, { on });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  Object.assign(trap, { armed: true, id: made.id, key: a });
  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b")), notDue(/max_active_runs 1/));
  assert.equal(trap.armed, false, "a started between b's trigger read and its count");
  assert.equal(await store.runs.get("run-b"), undefined, "one run: the trigger's one place");
});

test("a host start of a sent firing that writes no run leaves its start_by where it was: a host retrying failed starts within a minute of start_by never keeps the firing past its window plus one push", async (t) => {
  const host = await heldHost(t);
  const { clock, store, triggers } = await engine(t, { launchHook: host.launchHook });
  const made = await triggers.create(hookBody);
  await triggers.receive(made.id, "evt-a", "{}");
  const a = firingKey("webhook", made.id, "evt-a");
  await until(() => host.open.length === 1, "the host has a's POST");
  host.open[0].writeHead(200).end();
  await until(async () => (await store.triggers.firing(made.id, a)).status === "sent", "a's host took it with no run");
  const { startBy } = await store.triggers.firing(made.id, a);
  const seen = [];
  const failing = async () => {
    seen.push((await store.triggers.firing(made.id, a)).startBy);
    throw new Error("the host's start failed");
  };
  clock.to(new Date(startBy - 30_000).toISOString());
  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", failing), /the host's start failed/);
  assert.deepEqual(seen, [startBy + 30_000], "the start held the room a minute past its own beginning while it wrote");
  assert.equal((await store.triggers.firing(made.id, a)).startBy, startBy, "no run written: start_by as it was");
  clock.to(new Date(startBy + 20_000).toISOString());
  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", failing), notDue(/have passed/));
  assert.equal(seen.length, 1, "the start past the window never began");
});

/** The server's reads of runs over `on` (storeReads), each lookup under a key counted in `looked.n` once it answered. A
 *  host start whose lookup found no run goes on to its room check before any timer runs, so once `until` sees it
 *  counted, that start follows a start of the same firing already writing its run. */
function countedReads(on) {
  const reads = storeReads(on);
  const looked = { n: 0 };
  const runOf = async (key) => {
    const found = await reads.runOf(key);
    looked.n += 1;
    return found;
  };
  return { looked, deps: { ...reads, runOf } };
}

/** Two servers (engines) on one store, over one launch hook host: `later(ms)` moves the store's clock and the second
 *  server's, never the first's, whose start is the one held, and fires no timer: the second server's own look at the due
 *  firings is trigger-servers.test.mjs's. `took` answers the host's POST `n` with no run. */
async function twoServers(t, trigger) {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  const deps = { launchHook: host.launchHook, ...storeReads(on) };
  const one = await engine(t, deps, { on });
  const two = await engine(t, deps, { on });
  const { store } = on;
  const { id } = await one.triggers.create({ ...hookBody, ...trigger });
  const sent = async (event) => {
    const n = host.open.length;
    await one.triggers.receive(id, event, "{}");
    const key = firingKey("webhook", id, event);
    await until(() => host.open.length === n + 1, `the host has ${event}'s POST`);
    host.open[n].writeHead(200).end();
    await until(async () => (await store.triggers.firing(id, key)).status === "sent", `${event}'s host took it with no run`);
    return key;
  };
  const due = (event) => timedOut(one.triggers, store, host, id, event);
  const start = (server, key, runId, write = hostRun(store, key, runId)) => server.triggers.handedStart({ trigger_id: id, firing_id: key }, "a", write);
  const later = (ms) => void (two.clock.t += ms);
  const refusedWith = (start) => start.then((ran) => assert.fail(`started ${JSON.stringify(ran)}`), (error) => (notDue(/./)(error), error.message));
  return { on, host, store, one, two, id, sent, due, start, later, refusedWith };
}

/** Nothing of a refused start of `key` is in the store: no run, launch, claim or origin, and the firing as it was. */
async function nothingLeft({ on, store, id }, key, runId, before) {
  assert.equal(await store.runs.get(runId), undefined, "no run");
  await assert.rejects(store.runs.launch(runId), StoreLaunchMissing, "no launch");
  assert.ok(!(await store.runs.claimable()).includes(runId), "no run for a server to claim");
  assert.equal(await store.claim(runId, "runner-1"), null, "no claim");
  const probe = { key: "probe", holder: "probe", kind: "drive" };
  await until(async () => {
    const holds = await store.triggers.hold(id, probe, { now: 0, until: 1 });
    await store.triggers.letGo(id, probe);
    return !holds.some((hold) => hold.key === key);
  }, "the start's own hold on its firing is let go");
  assert.equal(await on.store.runOfOrigin(key), undefined, "no run under the firing's key");
  assert.deepEqual(await store.triggers.firing(id, key), before, "the firing is as it was");
}

for (const atStartBy of [false, true]) test(`two servers, max_active_runs 1: a host start that lands after its firing's start_by${atStartBy ? ", pushed out as it began," : ""} is refused as late once the other server started another firing in its place, and leaves nothing`, async (t) => {
  const s = await twoServers(t, { max_active_runs: 1 });
  const b = await s.due("evt-b");
  const a = await s.sent("evt-a");
  const before = await s.store.triggers.firing(s.id, a);
  const window = before.startBy - s.one.clock.now();
  if (atStartBy) {
    s.one.clock.to(new Date(before.startBy).toISOString());
    s.later(window);
  }
  const slow = heldStart(s.one.triggers, s.store, s.id, a, "run-a");
  await until(() => slow.entered, "a's start is writing its run");
  s.later(atStartBy ? 60_001 : window + 1);
  assert.deepEqual(await s.start(s.two, b, "run-b"), { run_id: "run-b", replayed: false }, "a's place is free past its start_by");
  slow.writing.resolve();
  const words = await s.refusedWith(slow.done);
  await nothingLeft(s, a, "run-a", before);
  assert.equal(words, await s.refusedWith(s.start(s.two, a, "run-a")), "the early check's own words");
  assert.match(words, new RegExp(`start_by ${new Date(before.startBy).toISOString()}`));
  assert.deepEqual((await s.store.triggers.roomTaken(s.id, s.two.clock.now())).map((one) => one.id), ["run-b"], "one run: the trigger's one place");
});

test("two servers, max_active_runs 1: a due firing's host start that lands after the other server's start took the room is refused in the early check's words, and leaves nothing", async (t) => {
  const s = await twoServers(t, { max_active_runs: 1 });
  const b = await s.due("evt-b");
  const a = await s.due("evt-a");
  const before = await s.store.triggers.firing(s.id, b);
  const slow = heldStart(s.one.triggers, s.store, s.id, b, "run-b");
  await until(() => slow.entered, "b's start is writing its run");
  await assert.rejects(s.start(s.two, a, "run-a"), notDue(/max_active_runs 1/), "b's hold stands");
  s.later(121_000);
  assert.deepEqual(await s.start(s.two, a, "run-a"), { run_id: "run-a", replayed: false }, "b's hold ran out");
  slow.writing.resolve();
  const words = await s.refusedWith(slow.done);
  await nothingLeft(s, b, "run-b", before);
  assert.equal(words, await s.refusedWith(s.start(s.two, b, "run-b")), "the early check's own words");
  assert.deepEqual((await s.store.triggers.roomTaken(s.id, s.two.clock.now())).map((one) => one.id), ["run-a"]);
});

test("two servers, max_active_runs 1: a due firing's host start that lands while the other server is handing another firing over in its place is refused, and leaves nothing", async (t) => {
  const s = await twoServers(t, { max_active_runs: 1 });
  const b = await s.due("evt-b");
  const before = await s.store.triggers.firing(s.id, b);
  const slow = heldStart(s.one.triggers, s.store, s.id, b, "run-b");
  await until(() => slow.entered, "b's start is writing its run");
  s.later(121_000);
  await s.two.triggers.receive(s.id, "evt-c", "{}");
  await until(() => s.host.open.length === 2, "the host has c's POST from the second server");
  slow.writing.resolve();
  assert.match(await s.refusedWith(slow.done), /1 of this trigger's runs have not ended \(max_active_runs 1\)/);
  await nothingLeft(s, b, "run-b", before);
});

test("two servers, max_active_runs 1, both writing a start: the one that lands first has the room, and the other is refused", async (t) => {
  const s = await twoServers(t, { max_active_runs: 1 });
  const b = await s.due("evt-b");
  const a = await s.due("evt-a");
  const first = heldStart(s.one.triggers, s.store, s.id, b, "run-b");
  await until(() => first.entered, "b's start is writing its run");
  s.later(121_000);
  const second = heldStart(s.two.triggers, s.store, s.id, a, "run-a");
  await until(() => second.entered, "a's start is writing its run");
  first.writing.resolve();
  assert.deepEqual(await first.done, { run_id: "run-b", replayed: false });
  second.writing.resolve();
  assert.match(await s.refusedWith(second.done), /max_active_runs 1/);
  assert.equal(await s.store.runs.get("run-a"), undefined);
});

test("a host start refused as it lands undoes what was prepared for its run: its project's placement is undone, and its hold settled", async (t) => {
  const s = await twoServers(t, { max_active_runs: 1 });
  const b = await s.due("evt-b");
  const a = await s.due("evt-a");
  const hex = (c) => c.repeat(64);
  const revision = { id: "rev-a", kind: "agentic", body: { sourceSync: { id: hex("c"), snapshot: hex("a"), project: hex("b"), configuration: hex("d") } } };
  const kept = { computers: 0, holds: 0 };
  const project = {
    hold: async () => (kept.holds++, { settled: async () => void kept.holds-- }),
    place: async ({ launch }) => {
      kept.computers++;
      return { launch: { ...launch, sourceProject: { version: 1, sourceId: hex("c"), digest: hex("b"), receipt: hex("e"), baselineRevision: "rev-a" } }, admitted: async () => {}, undo: async () => void kept.computers-- };
    },
  };
  const writing = held();
  let prepared = false;
  const slow = s.start(s.one, b, "run-b", async (handed) => {
    await withHeldFiles(s.store, { project }, "run-b", "a", revision, { input: {} }, async () => {
      prepared = true;
      await writing.promise;
      await hostRun(s.store, b, "run-b")(handed);
      return s.store.runs.get("run-b");
    });
    return { run_id: "run-b" };
  });
  await until(() => prepared, "b's run is prepared, and its write held");
  assert.deepEqual(kept, { computers: 1, holds: 1 });
  s.later(121_000);
  await s.start(s.two, a, "run-a");
  writing.resolve();
  await s.refusedWith(slow);
  assert.deepEqual(kept, { computers: 0, holds: 0 });
});

test("two servers: a retry of a host start already made answers the same run on either, past its start_by and with the room full", async (t) => {
  const s = await twoServers(t, { max_active_runs: 1 });
  const a = await s.sent("evt-a");
  assert.deepEqual(await s.start(s.one, a, "run-a"), { run_id: "run-a", replayed: false });
  s.later(3_600_000);
  for (const server of [s.one, s.two]) assert.deepEqual(await s.start(server, a, "run-again", async () => assert.fail("no second write")), { run_id: "run-a", replayed: true });
  await assert.rejects(s.store.runs.create({ id: "run-again", agentId: "a", revisionId: "rev-a", origin: { key: a }, firing: { triggerId: s.id, key: a } }), StoreConstraint, "the write names the key taken, which startRun answers with its run");
});

test("two servers, max_active_runs 1: a slow host start whose place nobody took still starts, its hold or its start_by past", async (t) => {
  for (const kind of ["due", "sent"]) await t.test(kind, async (t) => {
    const s = await twoServers(t, { max_active_runs: 1 });
    const a = await s[kind]("evt-a");
    const slow = heldStart(s.one.triggers, s.store, s.id, a, "run-a");
    await until(() => slow.entered, "a's start is writing its run");
    s.later(3_600_000);
    slow.writing.resolve();
    assert.deepEqual(await slow.done, { run_id: "run-a", replayed: false });
  });
});

test("two servers, no max_active_runs: a slow host start is not refused as it lands, another run of its trigger in progress", async (t) => {
  for (const kind of ["due", "sent"]) await t.test(kind, async (t) => {
    const s = await twoServers(t, {});
    const a = await s[kind]("evt-a");
    const slow = heldStart(s.one.triggers, s.store, s.id, a, "run-a");
    await until(() => slow.entered, "a's start is writing its run");
    s.later(3_600_000);
    await s.store.triggers.record(s.id, [{ key: "fir-other", by: "webhook", nominalAt: s.two.clock.now(), status: "due" }]);
    await s.store.runs.create({ id: "run-other", agentId: "a", revisionId: "rev-a", origin: { key: "fir-other" }, firing: { triggerId: s.id, key: "fir-other" } });
    slow.writing.resolve();
    assert.deepEqual(await slow.done, { run_id: "run-a", replayed: false });
  });
});

test("two host starts of one firing at once start one run: the second waits on the first's and answers it, replayed, with no start of its own", async (t) => {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  const reads = countedReads(on);
  const { store, triggers } = await engine(t, { launchHook: host.launchHook, ...reads.deps }, { on });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  const first = heldStart(triggers, store, made.id, a, "run-a");
  await until(() => first.entered, "the first start is writing a's run");
  const looked = reads.looked.n;
  // Settled as a value at once: a second start that runs its own start fails the deepEqual below, not as an unhandled
  // rejection while the first is still held.
  const second = triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", async () => assert.fail("the second start writes no run"))
    .then((ok) => ok, (error) => ({ refused: error?.message }));
  await until(() => reads.looked.n > looked, "the second start found no run under a's key and follows the first");
  first.writing.resolve();
  assert.deepEqual(await first.done, { run_id: "run-a", replayed: false });
  assert.deepEqual(await second, { run_id: "run-a", replayed: true });
});

test("two host starts of one firing at once, the first writing no run: the second, following it, gets no run to answer and starts its own, not replayed", async (t) => {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  const reads = countedReads(on);
  const { store, triggers } = await engine(t, { launchHook: host.launchHook, ...reads.deps }, { on });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  const failing = held();
  const at = { entered: false };
  const first = triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", async () => {
    at.entered = true;
    await failing.promise;
    throw new Error("the host's start failed");
  });
  first.catch(() => {});
  await until(() => at.entered, "the first start is writing a's run");
  const looked = reads.looked.n;
  const second = triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", hostRun(store, a, "run-b"));
  await until(() => reads.looked.n > looked, "the second start found no run under a's key and follows the first");
  failing.resolve();
  await assert.rejects(first, /the host's start failed/);
  assert.deepEqual(await second, { run_id: "run-b", replayed: false });
  const row = await store.triggers.firing(made.id, a);
  assert.deepEqual([row.status, row.runId], ["started", "run-b"], JSON.stringify(row));
});

/** Firing a of a trigger (`body`), waiting on its retry, its host's start writing its run when that retry comes due
 *  (`before` runs first, on the engine). Returns once the tick that came due has run, a drive of a it began has decided,
 *  and the timer is armed again; `end(writes)` then lets the start write a's run, or fail with none. `trap` counts the
 *  engine's settles of a waiting on its own key. */
async function midStartRetry(t, body, before) {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  const trap = { a: null, watching: false, aReads: 0, waiting: 0, pending: 0, selfWaits: 0 };
  const watching = () => trap.watching;
  const counted = through(on.store, {
    triggers: {
      settle: (write, id, key, change) => {
        if (trap.a && key === trap.a && change?.waitsOn === trap.a) trap.selfWaits += 1;
        return write();
      },
      firing: (read, id, key) => (trap.watching && key === trap.a ? tally(trap, "aReads", watching)(read) : read()),
      waiting: tally(trap, "waiting", watching),
      pending: tally(trap, "pending", watching),
    },
  });
  const { clock, store, triggers } = await engine(t, { launchHook: host.launchHook, store: counted, statusOf: async () => "working" }, { on });
  const made = await triggers.create(body);
  await before?.({ triggers, store, host, made });
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  trap.a = a;
  const posts = host.open.length;
  const { retryAt } = await store.triggers.firing(made.id, a);
  await armed(clock, new Date(retryAt).toISOString());
  const go = held();
  const at = { entered: false };
  const start = triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", async (handed) => {
    at.entered = true;
    if (!(await go.promise)) throw new Error("the host's start failed");
    return hostRun(store, a, "run-a")(handed);
  });
  await until(() => at.entered, "a's host start is writing its run");
  trap.watching = true;
  clock.to(new Date(retryAt).toISOString());
  // The tick's read of waiting firings comes after it began any drive of a; its timer is armed after its second read of
  // the pending ones. A drive of a has decided once it read a in its check (its second read of a).
  await until(() => trap.waiting >= 1 && trap.pending >= 2 && (trap.aReads === 0 || trap.aReads >= 2), "the tick, and any drive of a, done");
  trap.watching = false;
  return { clock, store, triggers, host, made, a, posts, retryAt, trap, end: (writes) => (go.resolve(writes), start) };
}

test("a firing whose host's start is writing its run is not handed again: its retry comes due meanwhile, and it keeps its retry, writes no wait on itself, and arms no timer already due; the start writes the run, and the firing is started with no second POST", async (t) => {
  const { clock, store, host, made, a, posts, retryAt, trap, end } = await midStartRetry(t, hookBody);
  const row = await store.triggers.firing(made.id, a);
  assert.deepEqual([row.status, row.waitsOn, row.retryAt, host.open.length, trap.selfWaits], ["due", null, retryAt, posts, 0], "as it was before the tick");
  assert.ok(clock.timer === null || clock.timer.at > clock.now(), "no timer due again at once while the start is writing");
  assert.deepEqual(await end(true), { run_id: "run-a", replayed: false });
  assert.deepEqual([(await store.triggers.firing(made.id, a)).status, (await store.triggers.firing(made.id, a)).runId, host.open.length], ["started", "run-a", posts]);
});

test("a webhook with accept and no max_active_runs: a firing whose retry came due while its host's start was writing, and whose start then failed with no run, is handed again at once, while another of the trigger's runs still works", async (t) => {
  const long = async ({ triggers, store, host, made }) => {
    await triggers.receive(made.id, "evt-c", "{}");
    const c = firingKey("webhook", made.id, "evt-c");
    await until(() => host.open.length === 1, "the host has c's POST");
    host.open[0].writeHead(200).end();
    await until(async () => (await store.triggers.firing(made.id, c)).status === "sent", "c's host took it with no run");
    assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: c }, "a", hostRun(store, c, "run-c")), { run_id: "run-c", replayed: false });
  };
  const { clock, store, host, made, a, posts, trap, end } = await midStartRetry(t, { ...hookBody, source: { kind: "webhook", accept: [{ event: "push" }] } }, long);
  await assert.rejects(end(false), /the host's start failed/);
  await armed(clock, new Date(clock.now()).toISOString());
  clock.to(new Date(clock.now()).toISOString());
  await until(() => host.open.length === posts + 1, "a handed again");
  assert.equal(trap.selfWaits, 0, "never a wait on itself");
  assert.equal((await store.runs.get("run-c")).id, "run-c", "run-c still works");
  assert.notEqual((await store.triggers.firing(made.id, a)).waitsOn, a);
});

test("a tick while a firing's host start is writing its run leaves the firing to that start: its retry comes due, the start writes the run, the agent is archived after, and the firing stays started with that run, never skipped over it", async (t) => {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  // While the start writes, the store's calls: a drive of a calls for a's firing, then reads its agent's archive, which
  // waits at `gate` until the test lets it read.
  const trap = { a: null, watching: false, aCalls: 0, waiting: 0, pending: 0 };
  const gate = { entered: false, read: held() };
  const watching = () => trap.watching;
  const counted = through(on.store, {
    triggers: {
      firing: (read, id, key) => {
        if (trap.watching && key === trap.a) trap.aCalls += 1;
        return read();
      },
      waiting: tally(trap, "waiting", watching),
      pending: tally(trap, "pending", watching),
    },
    agents: {
      get: (read) => {
        if (!trap.watching || gate.entered) return read();
        gate.entered = true;
        return gate.read.promise.then(read);
      },
    },
  });
  const { clock, store, triggers } = await engine(t, { launchHook: host.launchHook, store: counted }, { on });
  const made = await triggers.create(hookBody);
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  trap.a = a;
  const { retryAt } = await store.triggers.firing(made.id, a);
  await armed(clock, new Date(retryAt).toISOString());
  const start = heldStart(triggers, store, made.id, a, "run-a");
  await until(() => start.entered, "a's host start is writing its run");
  trap.watching = true;
  clock.to(new Date(retryAt).toISOString());
  // A drive of a the tick began has called for a's firing before the tick's read of waiting firings answers.
  await until(() => trap.waiting >= 1 && trap.pending >= 2 && (trap.aCalls === 0 || gate.entered), "the tick done, and any drive of a at its archive read");
  const drove = gate.entered;
  start.writing.resolve();
  assert.deepEqual(await start.done, { run_id: "run-a", replayed: false });
  await store.agents.archive("a", true, { at: "2026-06-01T00:00:00.000Z", reason: "agent_archived", detail: "The agent a is archived." });
  // A drive of a now reads the archive; its turn's end arms the timer again (a read of the pending firings).
  const pending = trap.pending;
  gate.read.resolve();
  if (drove) await until(() => trap.pending > pending, "a's drive done");
  trap.watching = false;
  const row = await store.triggers.firing(made.id, a);
  assert.deepEqual([row.status, row.runId, row.reason], ["started", "run-a", null], JSON.stringify(row));
  assert.equal(drove, false, "no drive of a while its host's start wrote its run");
});

/** Firing a of a webhook trigger (hookBody), due on its retry: the tick's drive of a reads no run under a's key and its
 *  answer is held; a's host start then begins, writes run-a and starts a with it, and `between` runs. Answers once the
 *  drive, let go, has written what it decided (or, `done`, done what else it decided), with the firing then, what the
 *  store's message queued meanwhile and the host's open requests. */
async function driveReadBeforeStart(t, between, done = (trap) => trap.settles >= 1) {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  const gate = { armed: false, entered: false, answer: held() };
  const trap = { a: null, watching: false, waiting: 0, pending: 0, settles: 0, reads: 0 };
  const queued = [];
  const armedGate = () => gate.armed;
  const counted = through(on.store, {
    triggers: {
      settle: (write, id, key) => (trap.watching && key === trap.a ? tally(trap, "settles", () => true)(write) : write()),
      firing: (read, id, key) => (trap.watching && key === trap.a ? tally(trap, "reads", () => true)(read) : read()),
      waiting: tally(trap, "waiting", armedGate),
      pending: tally(trap, "pending", armedGate),
    },
  });
  const { clock, store, triggers } = await engine(t, {
    launchHook: host.launchHook,
    store: counted,
    // The server's lookup of a run under a firing's key: the first once `gate` is armed (the drive's) reads, then
    // answers what it read when the test lets it.
    runOf: async (key) => {
      const found = await on.store.runOfOrigin(key);
      if (gate.armed && !gate.entered) {
        gate.entered = true;
        await gate.answer.promise;
      }
      return found ? { run_id: found.runId } : null;
    },
    // The server's message: its command row queued with the firing marked sent, in one store write, only while it is due.
    message: async (target, input, key, from, bound) => {
      const done = await on.store.triggers.message({ triggerId: from.trigger_id, key }, target.run_id, { kind: "message", body: { content: input.content, origin: from, answers: false } }, bound);
      queued.push(done);
      return done && "skipped" in done ? { skipped: done.skipped } : undefined;
    },
  }, { on });
  const made = await triggers.create(hookBody);
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  trap.a = a;
  const { retryAt } = await store.triggers.firing(made.id, a);
  await armed(clock, new Date(retryAt).toISOString());
  gate.armed = true;
  clock.to(new Date(retryAt).toISOString());
  await until(() => gate.entered && trap.waiting >= 1 && trap.pending >= 2, "the tick done, its drive of a holding its read of no run");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", hostRun(store, a, "run-a")), { run_id: "run-a", replayed: false });
  const started = await store.triggers.firing(made.id, a);
  assert.deepEqual([started.status, started.runId], ["started", "run-a"], "the host's start started a with its run");
  await between({ store, triggers, made });
  trap.watching = true;
  gate.answer.resolve();
  await until(() => done(trap), "a's drive wrote what it decided");
  return { row: await on.store.triggers.firing(made.id, a), queued, posts: host.open.length };
}

test("a drive whose read found no run before a host start began, answered after that start wrote its run and the agent was archived, leaves the firing started with that run, never skipped over it", async (t) => {
  const { row } = await driveReadBeforeStart(t, ({ store }) => store.agents.archive("a", true, { at: "2026-06-01T00:00:00.000Z", reason: "agent_archived", detail: "The agent a is archived." }));
  assert.deepEqual([row.status, row.runId, row.reason], ["started", "run-a", null], JSON.stringify(row));
});

test("a drive whose read found no run before a host start began, answered after that start wrote its run and the trigger was moved to a message_run target, hands no message and leaves the firing started with that run, never sent", async (t) => {
  // With the launch hook a message firing is handed to the host, never sent here: the drive reads the firing again
  // before the hand, finds it started, and hands nothing.
  const { row, queued, posts } = await driveReadBeforeStart(t, async ({ store, triggers, made }) => {
    await run9(store);
    assert.equal((await triggers.update(made.id, { target: toRun9 })).target.kind, "message_run");
  }, (trap) => trap.reads >= 1);
  assert.deepEqual([row.status, row.runId, row.reason], ["started", "run-a", null], JSON.stringify(row));
  assert.deepEqual(queued, [], "no message sent here");
  assert.equal(posts, 1, "the host got a's start alone, never a message for it");
});

test("a host start whose run is written apart from its firing's start, which then does not write (the store did not answer), has the firing started with its run by the engine's next turn, not left due and uncounted", async (t) => {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const host = await heldHost(t);
  const gate = { settle: 0 };
  const { store, triggers } = await engine(t, { launchHook: host.launchHook, ...storeReads(on) }, { on, gate });
  const made = await triggers.create({ ...hookBody, max_active_runs: 1 });
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  gate.settle = 1;
  // A run written under the firing's key alone: the firing's start is the engine's own write after it.
  const apart = async () => (await store.runs.create({ id: "run-a", agentId: "a", revisionId: "rev-a", origin: { key: a } }), { run_id: "run-a" });
  await assert.rejects(triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", apart), /did not answer/);
  assert.ok(await store.runs.get("run-a"), "a's run was written");
  await until(async () => (await store.triggers.firing(made.id, a)).status === "started", "a started with its run");
  assert.equal((await store.triggers.firing(made.id, a)).runId, "run-a");
});

test("a drive whose overlap check skipped its firing, its write landing after the last run ended and the host's start of that firing started it with its run, leaves the firing started with that run, never skipped over it", async (t) => {
  const host = await heldHost(t);
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const states = new Map();
  const skips = [];
  const reached = held();
  const go = held();
  const wrote = held();
  const { clock, store, triggers } = await engine(t, {
    launchHook: host.launchHook,
    statusOf: async (id) => states.get(id) ?? null,
    // The drive's write of its overlap skip, held until the test lets it go.
    store: settledThrough(on.store, async (write, change) => {
      if (change.status !== "skipped") return write();
      skips.push(change.reason);
      reached.resolve();
      await go.promise;
      try {
        return await write();
      } finally {
        wrote.resolve();
      }
    }),
  }, { on });
  const made = await triggers.create(hookBody);
  const a = await timedOut(triggers, store, host, made.id, "evt-a");
  const b = await timedOut(triggers, store, host, made.id, "evt-b");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: a }, "a", hostRun(store, a, "run-a")), { run_id: "run-a", replayed: false });
  states.set("run-a", "running");
  // b's retry comes due: its drive finds run-a still running, and holds its skip.
  const { retryAt } = await store.triggers.firing(made.id, b);
  await armed(clock, new Date(retryAt).toISOString());
  clock.to(new Date(retryAt).toISOString());
  await reached.promise;
  assert.match(skips[0], /run-a.*still running/);
  // run-a ends, and b's host start finds the room free: its run's write starts b.
  states.set("run-a", "completed");
  assert.deepEqual(await triggers.handedStart({ trigger_id: made.id, firing_id: b }, "a", hostRun(store, b, "run-b")), { run_id: "run-b", replayed: false });
  go.resolve();
  await wrote.promise;
  const row = await store.triggers.firing(made.id, b);
  assert.deepEqual([row.status, row.runId, row.reason], ["started", "run-b", null], JSON.stringify(row));
});
