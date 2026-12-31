import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommandRoutes } from "../dist/routes/run-commands.js";
import { WAKE_RESTS } from "../dist/run-wakes.js";
import { momentOverStore } from "../dist/store-view.js";
import { openStore } from "../dist/store/index.js";
import { startRowId, TEAM_STOPPED } from "../dist/team.js";
import { endTeam } from "../dist/team-stop.js";
import { agentWithRevision, queued } from "./store-helpers.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { scratch } from "./support.mjs";

const lead = "run-lead";
const message = (id, fields) => ({ kind: "steer", body: { message_id: id, text: "Continue.", ...fields } });
const fromLead = message("team", { answers: false, mid_turn: true, origin: { kind: "trigger", trigger_id: "send", source: "schedule", owner: false } });

async function team(t) {
  await serverStoreOnTarget();
  let now = Date.now();
  const store = await openStore({ dataDir: await scratch(t), now: () => now });
  t.after(() => store.close());
  await queued(store, lead);
  await agentWithRevision(store, "worker", "rev-worker");
  const routes = runCommandRoutes({
    store, env: {}, needRun: (id) => momentOverStore(store, id),
    triggers: { restWakes: async () => 0 }, runStatusState: async () => ({ state: "working" }),
    idempotent: (_req, _path, _body, work) => work(), send: (_res, status) => assert.equal(status, 200),
  });
  async function trigger(id, target, enabled = true) {
    await store.triggers.create({
      id, name: id, agentId: "worker", enabled, target, catchupWindowS: 0,
      source: { kind: "schedule", at: new Date(now).toISOString() }, nextAt: enabled ? now : null,
    });
  }
  async function worker(name, parent = lead) {
    const start = startRowId(parent, name);
    const id = `run-${name}`;
    const key = `fir-${name}`;
    await trigger(start, { kind: "start_run", agent_id: "worker", input: { content: "Count." }, team: { lead: parent, name, revision_id: "rev-worker" } }, false);
    await store.runs.create({ id, agentId: "worker", revisionId: "rev-worker", origin: { key }, labels: { started_by: parent, worker: name } });
    await store.triggers.record(start, [{ key, by: "schedule", nominalAt: now, status: "due" }]);
    await store.triggers.settle(start, key, { status: "started", runId: id });
    return id;
  }
  const stops = async (id) => (await store.commands(id, 0)).filter((row) => row.kind === "stop").map((row) => row.body);
  return {
    store, worker, trigger, stops,
    press: () => now++,
    stop: (at) => routes.stopAtComputer(lead, true, at),
    page: () => routes.stop({}, {}, new URL("http://localhost/stop"), lead),
  };
}

test("a person's message after Stop keeps the worker, its waiting message and its wake", async (t) => {
  const { store, worker, trigger, stops, press, stop } = await team(t);
  const id = await worker("stock");
  await trigger("send", { kind: "message_run", run_id: id, team: { lead, name: "stock", from: "lead" } });
  await store.triggers.record("send", [{ key: "waiting", by: "schedule", nominalAt: Date.now(), status: "due" }]);
  await trigger("wake", { kind: "message_run", run_id: id, wake: { by: "run", reason: "Count again." } });
  const rows = () => Promise.all([startRowId(lead, "stock"), "send", "wake"].map((key) => store.triggers.get(key)));
  const before = await rows();
  const at = press();
  await store.command(id, message("person"));
  await store.command(id, fromLead);
  await stop(at);
  assert.deepEqual(await stops(id), []);
  assert.deepEqual(await rows(), before);
  assert.equal((await store.triggers.pending("send"))[0].status, "due");
});

test("a message from the lead alone leaves the worker subject to Stop", async (t) => {
  const { store, worker, trigger, stops, press, stop } = await team(t);
  const id = await worker("stock");
  await trigger("wake", { kind: "message_run", run_id: id, wake: { by: "run", reason: "Count again." } });
  const at = press();
  await store.command(id, fromLead);
  await stop(at);
  assert.deepEqual(await stops(id), [{ by_team: true }]);
  assert.equal((await store.triggers.get(startRowId(lead, "stock"))).disabled.reason, TEAM_STOPPED);
  assert.equal((await store.triggers.get("wake")).disabled.reason, WAKE_RESTS);
});

test("a worker requested after Stop goes on", async (t) => {
  const { store, worker, stops, press, stop } = await team(t);
  const at = press();
  const id = await worker("late");
  await stop(at);
  assert.deepEqual(await stops(id), []);
  assert.equal((await store.triggers.get(startRowId(lead, "late"))).disabled, null);
});

test("a person's answer to a question or message declining a call after Stop keeps the worker", async (t) => {
  const { store, worker, stops, press, stop } = await team(t);
  const first = await worker("first");
  const second = await worker("second");
  const at = press();
  await store.command(first, message("answer", { answers: [{ id: "item", text: "Pears" }], reopens: false }));
  await store.command(second, { kind: "deny", body: { approval: "call", by: "message", message_id: "decline", note: "Count again." } });
  await stop(at);
  assert.deepEqual([await stops(first), await stops(second)], [[], []]);
});

test("a worker a person wrote to after Stop goes on with its own worker", async (t) => {
  const { store, worker, stops, press, stop } = await team(t);
  const parent = await worker("stock");
  const child = await worker("fruit", parent);
  const at = press();
  await store.command(parent, message("person"));
  await stop(at);
  assert.deepEqual([await stops(parent), await stops(child)], [[], []]);
  assert.equal((await store.triggers.get(startRowId(parent, "fruit"))).disabled, null);
});

test("a person's message between the read and the stop write wins", async (t) => {
  const { store, worker, trigger, stops, press, stop } = await team(t);
  const id = await worker("stock");
  await trigger("wake", { kind: "message_run", run_id: id, wake: { by: "run", reason: "Count again." } });
  const other = await worker("fruit");
  const at = press();
  const write = store.command.bind(store);
  let sent = false;
  t.mock.method(store, "command", async (run, command, options) => {
    if (run === id && command.kind === "stop" && !sent) {
      sent = true;
      await write(id, message("person"));
    }
    return write(run, command, options);
  });
  await stop(at);
  assert.ok(sent);
  assert.deepEqual(await stops(id), []);
  assert.equal((await store.triggers.get(startRowId(lead, "stock"))).disabled, null);
  assert.equal((await store.triggers.get("wake")).enabled, true);
  assert.deepEqual(await stops(other), [{ by_team: true }]);
});

test("a page stop ends the workers including later starts and messages", async (t) => {
  const { store, worker, stops, press, page } = await team(t);
  const first = await worker("stock");
  const second = await worker("fruit");
  press();
  await store.command(first, message("person"));
  await store.command(second, fromLead);
  const third = await worker("late");
  await page();
  for (const run of [first, second, third]) assert.deepEqual(await stops(run), [{ by_team: true }]);
});

test("a message at the press, automated words and commands with no known writer leave the worker subject to Stop", async (t) => {
  const { store, worker, stops, press, stop } = await team(t);
  const id = await worker("stock");
  await store.command(id, message("before"));
  const at = press();
  await store.command(id, message("wake", { origin: { kind: "trigger", trigger_id: "wake", source: "run", owner: true } }));
  await store.command(id, message("server", { origin: { kind: "server", reason: "continue" } }));
  await store.command(id, message("feedback", { feedback: "grade" }));
  await store.command(id, { kind: "approve", body: { approval: "call" } });
  await store.command(id, { kind: "raise", body: { capUsd: 2 } });
  await stop(at);
  assert.deepEqual(await stops(id), [{ by_team: true }]);
});

test("the earlier replay time limits the workers a computer stop reaches", async (t) => {
  const { store, worker, stops, press } = await team(t);
  const early = await worker("early");
  const replay = press();
  const late = await worker("late");
  await endTeam(store, lead, Date.now(), undefined, replay, press());
  assert.deepEqual(await stops(early), [{ by_team: true }]);
  assert.deepEqual(await stops(late), []);
});

const fromWake = message("wake", { answers: false, origin: { kind: "trigger", trigger_id: "wake", source: "run", owner: true } });

for (const [who, sent] of [["lead", fromLead], ["wake", fromWake]]) {
  test(`the worker stops and its wake rests when the ${who}'s message beats the stop write`, async (t) => {
    const { store, worker, trigger, press, stop } = await team(t);
    const id = await worker("stock");
    await trigger("wake", { kind: "message_run", run_id: id, wake: { by: "run", reason: "Count again." } });
    const at = press();
    const write = store.command.bind(store);
    let delivered = false;
    t.mock.method(store, "command", async (run, command, options) => {
      if (run === id && command.kind === "stop" && !delivered) {
        delivered = true;
        await write(id, sent);
      }
      return write(run, command, options);
    });
    await stop(at);
    assert.deepEqual((await store.commands(id, 0)).map((row) => row.kind), ["steer", "stop"]);
    assert.equal((await store.triggers.get("wake")).disabled.reason, WAKE_RESTS);
    assert.equal((await store.triggers.get(startRowId(lead, "stock"))).disabled.reason, TEAM_STOPPED);
  });
}

// Deliver through the store while the firing is still due, just before its row is turned off.
async function duringStop(t, { send = false, asleep = false, person = false } = {}) {
  const { store, worker, trigger, press, stop } = await team(t);
  const id = await worker("stock");
  const sent = send ? fromLead : fromWake;
  const firing = { triggerId: sent.body.origin.trigger_id, key: sent.body.message_id };
  const target = send ? { team: { lead, name: "stock", from: "lead" } } : { wake: { by: "run", reason: "Count again." } };
  await trigger(firing.triggerId, { kind: "message_run", run_id: id, ...target });
  const due = () => store.triggers.record(firing.triggerId, [{ key: firing.key, by: "schedule", nominalAt: Date.now(), status: "due" }]);
  if (send) await due();
  if (asleep) await store.runs.update(await store.claim(id, "runner", { leaseMs: 30_000 }), { state: "ended", outcome: "completed" });
  const at = press();
  const update = store.triggers.update.bind(store.triggers);
  t.mock.method(store.triggers, "update", async (row, patch, ...args) => {
    if (row === firing.triggerId && patch.enabled === false) {
      if (!send) await due();
      if (asleep) await store.runs.reopen(id, sent, { firing });
      else await store.triggers.message(firing, id, sent, { max: 5, reason: "full" });
    }
    return update(row, patch, ...args);
  });
  if (person) {
    // A person writes just as the stop of the wake's turn is about to land.
    const write = store.command.bind(store);
    let attempts = 0;
    t.mock.method(store, "command", async (run, command, options) => {
      if (run === id && command.kind === "stop" && ++attempts === 2) await write(id, message("person"));
      return write(run, command, options);
    });
  }
  await stop(at);
  assert.equal((await store.triggers.firing(firing.triggerId, firing.key)).status, "sent");
  assert.equal((await store.triggers.get(firing.triggerId)).disabled.reason, send ? TEAM_STOPPED : WAKE_RESTS);
  return (await store.commands(id, 0)).map(({ kind, body }) => kind === "steer" ? body.message_id : kind);
}

test("a wake delivered between the worker's stop and its rest has its turn stopped too", async (t) => {
  assert.deepEqual(await duringStop(t), ["stop", "wake", "stop"]);
});

test("a worker asleep at Stop has the turn its wake opens before resting stopped", async (t) => {
  assert.deepEqual(await duringStop(t, { asleep: true }), ["wake", "stop"]);
});

test("a person who writes just after the wake keeps the worker going", async (t) => {
  assert.deepEqual(await duringStop(t, { person: true }), ["stop", "wake", "person"]);
});

test("a waiting message the lead delivers between the worker's stop and the row turning off has its turn stopped too", async (t) => {
  assert.deepEqual(await duringStop(t, { send: true }), ["stop", "team", "stop"]);
});

test("a stop that keeps racing team messages reports the last conflict after three tries", async (t) => {
  const { store, worker, stops, press, stop } = await team(t);
  const id = await worker("stock");
  const at = press();
  const write = store.command.bind(store);
  let attempts = 0;
  t.mock.method(store, "command", async (run, command, options) => {
    if (run === id && command.kind === "stop") {
      assert.ok(++attempts <= 3);
      await write(id, message(`team-${attempts}`, { answers: false, origin: fromLead.body.origin }));
    }
    return write(run, command, options);
  });
  await assert.rejects(stop(at), { code: "precondition_failed", extra: { details: { reason: "newer_message", last_message_id: "team-3" } } });
  assert.equal(attempts, 3);
  assert.deepEqual(await stops(id), []);
});
