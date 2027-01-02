// A trigger's firings in the store (one retry policy): recorded once per key, a due firing's room bounded, each settle
// one transaction with its trigger's streak (a failure counts toward auto-pause, a run started resets it), the history
// kept to its size with a sender's keys kept for their day, and a trigger's active runs read from its started firings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { embeddedPairingId, grantsEmbedded } from "../dist/workspace/embedded-grant.js";
import { storeOn, T0 } from "./store-helpers.mjs";

// Read off the module, so a store without it fails each test at its own assertion rather than the file at its load.
const storeModule = await import("../dist/store/store.js");

const DAY = 24 * 3600_000;
const target = { kind: "start_run", agent_id: "agent-1", input: { content: "Say hello." } };

async function withTrigger(t, extra = {}) {
  const opened = await storeOn(t);
  const { store } = opened;
  await store.agents.create({ id: "agent-1", name: "One" }, { id: "rev-1", kind: "agentic", body: {} });
  const trigger = await store.triggers.create({ id: "trg-1", agentId: "agent-1", name: "nightly", enabled: true, source: { kind: "schedule" }, target, nextAt: T0 + 60_000, catchupWindowS: 3600, ...extra });
  return { ...opened, trigger };
}
const due = (key, by = "schedule", extra = {}) => ({ key, by, nominalAt: T0, status: "due", ...extra });

test("a trigger made, read, changed and removed: its fields as the API keeps them", async (t) => {
  const { store, trigger } = await withTrigger(t, { maxActiveRuns: 2 });
  assert.deepEqual(
    { ...trigger },
    { id: "trg-1", agentId: "agent-1", name: "nightly", enabled: true, source: { kind: "schedule" }, target, nextAt: T0 + 60_000, lastRunId: null, catchupWindowS: 3600, failuresInARow: 0, disabled: null, maxActiveRuns: 2, createdAt: T0, updatedAt: T0, templateId: null },
  );
  const changed = await store.triggers.update("trg-1", { name: "daily", enabled: false, nextAt: null, disabled: { at: "x", reason: "auto_paused" } });
  assert.deepEqual([changed.name, changed.enabled, changed.nextAt, changed.disabled], ["daily", false, null, { at: "x", reason: "auto_paused" }]);
  assert.equal(await store.triggers.update("trg-none", { name: "x" }), undefined, "no such trigger");
  assert.deepEqual((await store.triggers.all()).map((row) => row.id), ["trg-1"]);
  await store.triggers.record("trg-1", [due("fir-1")]);
  await store.triggers.remove("trg-1");
  assert.equal(await store.triggers.get("trg-1"), undefined);
  assert.equal(await store.triggers.firing("trg-1", "fir-1"), undefined, "its firings gone with it");
});

test("a firing is recorded once per key; a due firing is refused, nothing written, while the trigger holds `room` due", async (t) => {
  const { store } = await withTrigger(t);
  assert.deepEqual(await store.triggers.record("trg-1", [due("fir-1", "webhook", { payload: "{}" })], { room: 2 }), { created: [true] });
  assert.deepEqual(await store.triggers.record("trg-1", [due("fir-1", "webhook")], { room: 2 }), { created: [false] }, "the same key again");
  await store.triggers.record("trg-1", [due("fir-2")], { room: 2 });
  await assert.rejects(store.triggers.record("trg-1", [due("fir-3")], { room: 2 }), (error) => typeof storeModule.TriggerFull === "function" && error instanceof storeModule.TriggerFull && error.due === 2);
  assert.equal(await store.triggers.firing("trg-1", "fir-3"), undefined, "nothing written");
  // A schedule's tick: its missed row, its firing and its next time in one write.
  await store.triggers.record("trg-1", [{ key: "fir-m", by: "schedule", nominalAt: T0, status: "missed", count: 3, reason: "down" }, due("fir-4", "schedule", { catchUp: true })], { patch: { nextAt: T0 + 120_000 } });
  assert.equal((await store.triggers.get("trg-1")).nextAt, T0 + 120_000);
  const fir4 = await store.triggers.firing("trg-1", "fir-4");
  assert.deepEqual([fir4.status, fir4.catchUp, fir4.attempts, fir4.retryAt, fir4.shown], ["due", true, 0, null, true]);
  assert.equal((await store.triggers.firing("trg-1", "fir-m")).count, 3);
  // An ignored delivery's key: kept for its day, never in the history.
  await store.triggers.record("trg-1", [{ key: "fir-ig", by: "webhook", nominalAt: T0, status: "ignored", reason: "not this event", shown: false, attrs: { event: "issues" } }]);
  assert.deepEqual((await store.triggers.firings("trg-1")).map((f) => f.key).includes("fir-ig"), false);
  assert.deepEqual((await store.triggers.firing("trg-1", "fir-ig")).attrs, { event: "issues" });
  assert.equal(await store.triggers.record("trg-none", [due("fir-x")]), undefined, "no such trigger");
});

async function withThermometer(t, room) {
  const computer = "cmp-abcdefghijkmnpqr";
  const source = { kind: "device", computer, event: "sensor.reading", metric: "temperature", unit: "F", above: 85 };
  const { store, dir, trigger: { id } } = await withTrigger(t, { source, nextAt: null });
  const { pairedComputers, triggers } = store;
  const grant = { workspace: "org:one", computer, profile: "thermometer.v1" };
  const pairingId = embeddedPairingId(grant);
  const hello = { protocol: "0.3", version: "0.3.0", os: "esp-idf", arch: "xtensa", kind: "embedded", groups: ["events"],
    device: { maker: "Lab", model: "Thermometer" }, features: { "events.temperature_f": true } };
  assert.equal(await pairedComputers.reserveCode(pairingId, "code-1", T0 + 60_000, computer), true);
  assert.equal(await pairedComputers.pair("code-1", { id: computer, name: "Thermometer", hello, labels: {}, tokenSha256: "token-1" }), true);
  async function report(key, ms, above) {
    const trigger = await triggers.get(id);
    const device = { trigger, computer, pairingId, reading: { observedAt: T0 + ms, above } };
    const { created } = await triggers.record(id, [due(key, "device", { attrs: { computer, event: source.event, _output: "" } })], { device, room });
    return created[0] ? (await triggers.firing(id, key)).status : "duplicate";
  }
  return { store, dir, triggers, id, source, grant, report };
}

test("a thermometer wakes only its workspace, cannot act as an output and stops after revocation", async (t) => {
  const { devicePermission } = await import("../dist/trigger-device.js");
  const { refuseInactiveDevice } = await import("../dist/runner/harness-loops.js");
  const { store, triggers, id, grant, report } = await withThermometer(t);
  const { workspace, computer } = grant;
  const output = { kind: "embedded", provider: computer };
  const trigger = await triggers.get(id);
  const other = "org:two";
  await store.agents.adoptWorkspace(trigger.agentId, workspace);
  await store.agents.create({ id: "foreign", name: "Foreign", workspace: other }, { id: "rev-2", kind: "agentic", body: {} });
  const foreign = { ...trigger, agentId: "foreign", target: { ...trigger.target, agent_id: "foreign" } };
  assert.equal(await devicePermission(store, [grant], foreign), undefined);
  assert.equal(grantsEmbedded([grant], workspace, output), false);
  await report("baseline", 1, false);
  await report("crossing", 2, true);
  const { attrs } = await triggers.firing(id, "crossing");
  const check = (run) => refuseInactiveDevice({ store, computerDeps: { embeddedGrant: [grant] } }, { trigger: { id, attrs } }, run);
  for (const owner of [workspace, other]) {
    await store.runs.create({ id: owner, agentId: trigger.agentId, revisionId: "rev-1", workspace: owner });
  }
  await check(workspace);
  await assert.rejects(check(other), /device subscription/);
  assert.equal(await store.pairedComputers.revoke(computer), true);
  await assert.rejects(check(workspace), /device subscription/);
});

test("a thermometer pairing cannot serve as the agent's computer even in the same workspace", async (t) => {
  const { computerForClaim, localWorkspace } = await import("../dist/workspace/index.js");
  const { runnerLoop } = await import("../dist/runner/main.js");
  const { store, dir, grant } = await withThermometer(t);
  const { workspace, computer: provider } = grant;
  await store.agents.adoptWorkspace("agent-1", workspace);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1", workspace });
  const deps = runnerLoop(store, dir, { AGENTRUN_EMBEDDED_GRANTS: JSON.stringify([grant]) }, Buffer.alloc(32)).computers;
  const launch = { runId: "run-1", agentId: "agent-1", epoch: 1, server: "0123456789ab", startedAt: T0, computer: { kind: "embedded", provider } };
  await assert.rejects(computerForClaim(launch, store, { ...deps, mode: 1, workspace: localWorkspace(dir),
    attached: { rows: () => store.pairedComputers.list() } }), { code: "computer_unavailable", message: /paired with this server/ });
});

for (const change of ["revoked", "disabled then enabled"]) test(`a device handoff rolls back the run when its subscription is ${change} before commit`, async (t) => {
  const { store, triggers, id, source, report } = await withThermometer(t);
  await report("low", 1, false);
  assert.equal(await report("crossing", 2, true), "due");
  const admittedAt = T0;
  await triggers.settle(id, "crossing", { status: "sent", startBy: T0 + 60_000 });
  if (change === "revoked") assert.equal(await store.pairedComputers.revoke(source.computer), true);
  else {
    await triggers.update(id, { enabled: false });
    await triggers.update(id, { enabled: true });
  }
  const firing = { triggerId: id, key: "crossing", admittedAt };
  await assert.rejects(store.runs.create({ id: "run-late", agentId: "agent-1", revisionId: "rev-1", firing }), storeModule.FiringMoved);
  assert.equal(await store.runs.get("run-late"), undefined);
  assert.equal((await triggers.firing(id, firing.key)).status, "sent");
});

test("only a new crossing starts a firing, even when a reading is replayed or arrives late", async (t) => {
  const { triggers, id, report } = await withThermometer(t);
  assert.equal(await report("first", 1, true), "ignored");
  assert.equal(await report("low", 3, false), "ignored");
  assert.equal(await report("low", 4, true), "duplicate");
  assert.equal(await report("late", 2, true), "ignored");
  assert.equal(await report("tie", 3, true), "ignored");
  assert.equal(await report("crossing", 5, true), "due");
  assert.equal(await report("still-high", 6, true), "ignored");
  assert.equal((await triggers.firing(id, "crossing")).attrs._activation, "first");
  assert.deepEqual((await triggers.firings(id)).map((row) => row.key), ["crossing"]);
});

test("disabling or editing a temperature trigger retires its activation and baseline", async (t) => {
  const { triggers, id, source, report } = await withThermometer(t);
  let ms = 0;
  const edits = { enabled: false, source: { ...source, above: 90 }, target: { ...target, input: { content: "Alert." } } };
  for (const [field, value] of Object.entries(edits)) {
    assert.equal(await report("low-" + field, ++ms, false), "ignored");
    await triggers.update(id, { [field]: value });
    assert.equal(await triggers.deviceActivation(id), undefined);
    if (field === "enabled") await triggers.update(id, { enabled: true });
    assert.equal(await report(field, ++ms, true), "ignored");
    assert.equal(await triggers.deviceActivation(id), field);
  }
});

test("a full trigger rolls back the temperature crossing so the same reading can be retried", async (t) => {
  const { triggers, id, report } = await withThermometer(t, 1);
  assert.equal(await report("baseline", 1, false), "ignored");
  assert.equal(await report("busy", 2, true), "due");
  assert.equal(await report("low", 3, false), "ignored");
  await assert.rejects(report("high", 4, true), storeModule.TriggerFull);
  assert.equal(await triggers.firing(id, "high"), undefined);
  await triggers.settle(id, "busy", { status: "skipped" });
  assert.equal(await report("high", 4, true), "due");
});

test("a retry keeps attempts, the next try and the last error on the firing, and counts toward the streak; the fifth turns the trigger off", async (t) => {
  const { store } = await withTrigger(t);
  await store.triggers.enable("trg-1", [{ kind: "schedule", scope: "trg-1" }]);
  for (let n = 1; n <= 5; n++) await store.triggers.record("trg-1", [due(`fir-${n}`)]);
  const retried = await store.triggers.settle("trg-1", "fir-1", { attempts: 1, retryAt: T0 + 5_000, error: { code: "unavailable", message: "busy" }, reason: "busy" }, { failure: true, pauseAt: 5 });
  assert.deepEqual([retried.firing.status, retried.firing.attempts, retried.firing.retryAt, retried.firing.error, retried.paused], ["due", 1, T0 + 5_000, { code: "unavailable", message: "busy" }, false]);
  assert.equal((await store.triggers.get("trg-1")).failuresInARow, 1);
  for (let n = 2; n <= 4; n++) await store.triggers.settle("trg-1", `fir-${n}`, { status: "failed", error: { code: "internal", message: "boom" } }, { failure: true, pauseAt: 5 });
  const fifth = await store.triggers.settle("trg-1", "fir-5", { status: "failed", error: { code: "internal", message: "boom" } }, { failure: true, pauseAt: 5 });
  assert.equal(fifth.paused, true, "the fifth in a row turned it off");
  assert.equal(fifth.firing.paused, true);
  const off = await store.triggers.get("trg-1");
  assert.deepEqual([off.enabled, off.nextAt, off.failuresInARow, off.disabled.reason], [false, null, 5, "auto_paused"]);
  // A started run resets the streak; out of due, the firing keeps no retry, wait or payload.
  await store.triggers.update("trg-1", { enabled: true, failuresInARow: 0, disabled: null });
  await store.triggers.settle("trg-1", "fir-1", { attempts: 2, retryAt: T0 + 15_000 }, { failure: true, pauseAt: 5 });
  const run = await store.runs.create({ id: "0190-run-1", agentId: "agent-1", revisionId: "rev-1" });
  const started = await store.triggers.settle("trg-1", "fir-1", { status: "started", runId: run.id }, { reset: true });
  assert.deepEqual([started.firing.status, started.firing.attempts, started.firing.retryAt, started.firing.runId], ["started", 0, null, run.id]);
  assert.deepEqual([(await store.triggers.get("trg-1")).failuresInARow, (await store.triggers.get("trg-1")).lastRunId], [0, run.id]);
  assert.equal(await store.triggers.settle("trg-1", "fir-none", { status: "skipped" }), undefined, "a firing that is gone");
});

test("what the launch hook told a firing's host is the lowest cap any hand told: a higher cap never raises it, a lower one lowers it, a number after a told null is kept under the agent's default, it outlives a failed try and the move to sent, and a firing that is gone has none", async (t) => {
  const { store } = await withTrigger(t);
  await store.triggers.record("trg-1", [due("fir-1"), due("fir-2")]);
  assert.equal((await store.triggers.firing("trg-1", "fir-1")).hooked, null, "a firing never handed was told nothing");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-1", { max_cost_usd: 0.5 }), { max_cost_usd: 0.5 });
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-1", { max_cost_usd: 5 }), { max_cost_usd: 0.5 }, "a higher cap never raises it");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-1", { max_cost_usd: 0.2 }), { max_cost_usd: 0.2 }, "a lower one lowers it");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-1", { max_cost_usd: 0.5 }), { max_cost_usd: 0.2 }, "and a cap raised back never raises it again");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-1", { max_cost_usd: null }), { max_cost_usd: 0.2 }, "nor does a target that has since dropped its cap");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-2", { max_cost_usd: null }), { max_cost_usd: null }, "a told null is kept as told");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-2", { max_cost_usd: 50 }), { max_cost_usd: 50, under_default: true }, "a cap told after a null is kept, still under the agent's default the null stood for");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-2", { max_cost_usd: 2 }), { max_cost_usd: 2, under_default: true });
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-2", { max_cost_usd: null }), { max_cost_usd: 2, under_default: true });
  await store.triggers.settle("trg-1", "fir-1", { attempts: 1, retryAt: T0 + 5_000, error: { code: "hook_failed", message: "500" } });
  const sent = await store.triggers.settle("trg-1", "fir-1", { status: "sent", reason: "handed", startBy: T0 + 600_000 });
  assert.deepEqual([sent.firing.status, sent.firing.hooked], ["sent", { max_cost_usd: 0.2 }]);
  assert.equal(await store.triggers.hooked("trg-1", "fir-none", { max_cost_usd: 0.5 }), undefined, "no such firing");
});

test("when a firing's host first asked for a moment is kept beside what it was told: the first time stands, and a time kept before any cap was told is never read as a told null", async (t) => {
  const { store } = await withTrigger(t);
  await store.triggers.record("trg-1", [due("fir-1"), due("fir-2")]);
  const asked = (key, at) => store.triggers.hooked("trg-1", key, { max_cost_usd: null, asked_later_at: at });
  assert.deepEqual(await asked("fir-1", T0), { max_cost_usd: null, no_cap_told: true, asked_later_at: T0 });
  assert.deepEqual(await asked("fir-1", T0 + 1_000), { max_cost_usd: null, no_cap_told: true, asked_later_at: T0 }, "the first time stands");
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-1", { max_cost_usd: 2 }), { max_cost_usd: 2, asked_later_at: T0 }, "the first cap told, under no default");
  await store.triggers.hooked("trg-1", "fir-2", { max_cost_usd: null });
  assert.deepEqual(await asked("fir-2", T0), { max_cost_usd: null, asked_later_at: T0 });
  assert.deepEqual(await store.triggers.hooked("trg-1", "fir-2", { max_cost_usd: 5 }), { max_cost_usd: 5, under_default: true, asked_later_at: T0 }, "a cap told after a null keeps the time");
  const off = (key, by) => store.triggers.hooked("trg-1", key, { max_cost_usd: null, off_by_person: by });
  await store.triggers.record("trg-1", [due("fir-3")]);
  assert.deepEqual(await off("fir-3", true), { max_cost_usd: null, no_cap_told: true, off_by_person: true }, "a person's off, before any hand told a cap");
  assert.deepEqual(await asked("fir-3", T0), { max_cost_usd: null, no_cap_told: true, off_by_person: true, asked_later_at: T0 });
  assert.deepEqual(await off("fir-3", false), { max_cost_usd: null, no_cap_told: true, off_by_person: false, asked_later_at: T0 }, "and on again");
  assert.deepEqual(await off("fir-2", true), { max_cost_usd: 5, under_default: true, asked_later_at: T0, off_by_person: true }, "beside what was told");
});

test("a due firing waits on its run's turn end with no try counted; pending lists the due and the failures not yet told", async (t) => {
  const { store } = await withTrigger(t);
  await store.triggers.record("trg-1", [due("fir-1"), due("fir-2")]);
  const run = await store.runs.create({ id: "0190-run-1", agentId: "agent-1", revisionId: "rev-1" });
  const waiting = await store.triggers.settle("trg-1", "fir-1", { waitsOn: run.id, retryAt: null, reason: "working" });
  assert.deepEqual([waiting.firing.status, waiting.firing.attempts, waiting.firing.waitsOn, waiting.firing.retryAt], ["due", 0, run.id, null]);
  assert.equal((await store.triggers.get("trg-1")).failuresInARow, 0, "a wait is no failure");
  await store.triggers.settle("trg-1", "fir-2", { status: "failed", error: { code: "x", message: "y" } }, { failure: true, pauseAt: 5 });
  assert.deepEqual((await store.triggers.pending()).map((f) => [f.key, f.status]), [["fir-1", "due"], ["fir-2", "failed"]]);
  await store.triggers.settle("trg-1", "fir-2", { notified: true });
  assert.deepEqual((await store.triggers.pending()).map((f) => f.key), ["fir-1"], "a told failure is not pending");
  assert.equal(await store.triggers.soonest(), T0 + 60_000);
});

test("what holds the room: the runs its started firings name that have not ended, each with its firing's key", async (t) => {
  const { store } = await withTrigger(t);
  for (const n of [1, 2, 3]) {
    await store.triggers.record("trg-1", [due(`fir-${n}`)]);
    await store.triggers.fire({ triggerId: "trg-1", key: `fir-${n}` }, { id: `run-${n}`, agentId: "agent-1", revisionId: "rev-1" });
  }
  assert.equal((await store.triggers.roomTaken("trg-1", Date.now())).length, 3);
  const claim = await store.claim("run-2", "runner-a", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended" });
  assert.equal((await store.triggers.roomTaken("trg-1", Date.now())).length, 2, "an ended run is not active");
  assert.deepEqual((await store.triggers.roomTaken("trg-1", Date.now())).sort((a, b) => a.id.localeCompare(b.id)), [{ id: "run-1", keys: ["fir-1"] }, { id: "run-3", keys: ["fir-3"] }], "each run with the key of the firing that started it");
  assert.equal((await store.triggers.firing("trg-1", "fir-1")).status, "started", "fire moved the due firing to started");
});

test("prune: the history kept to its size, a sender's keys kept for their day, never a due firing, an untold failure or an active run", async (t) => {
  const { store, clock } = await withTrigger(t);
  const keepByKey = (by) => by === "manual" || by === "webhook";
  await store.triggers.record("trg-1", [due("fir-due")]);
  await store.triggers.record("trg-1", [due("fir-act")]);
  await store.triggers.fire({ triggerId: "trg-1", key: "fir-act" }, { id: "run-act", agentId: "agent-1", revisionId: "rev-1" });
  await store.triggers.record("trg-1", [due("fir-untold")]);
  await store.triggers.settle("trg-1", "fir-untold", { status: "failed", error: { code: "x", message: "y" } });
  clock.now += 1;
  await store.triggers.record("trg-1", [{ key: "fir-manual", by: "manual", nominalAt: T0, status: "skipped" }, { key: "fir-clock", by: "schedule", nominalAt: T0, status: "skipped" }]);
  clock.now += 1;
  await store.triggers.record("trg-1", [{ key: "fir-new", by: "schedule", nominalAt: T0, status: "skipped" }]);
  await store.triggers.prune("trg-1", { history: 1, dayMs: DAY, keepByKey, now: clock.now });
  const shown = (await store.triggers.firings("trg-1")).map((f) => f.key).sort();
  assert.deepEqual(shown, ["fir-act", "fir-due", "fir-new", "fir-untold"], "past the history: only what must stay");
  assert.equal((await store.triggers.firing("trg-1", "fir-manual")).shown, false, "a run now's key kept for its day");
  assert.equal(await store.triggers.firing("trg-1", "fir-clock"), undefined, "a clock's firing past the history is gone");
  clock.now += DAY + 1;
  await store.triggers.prune("trg-1", { history: 1, dayMs: DAY, keepByKey, now: clock.now });
  assert.equal(await store.triggers.firing("trg-1", "fir-manual"), undefined, "gone past its day");
});

test("a firing its launch hook's host took with no run keeps its start_by (never a retry), is never pending, and stays in the history, attrs and all, until its start_by has passed", async (t) => {
  const { store, clock } = await withTrigger(t);
  const keepByKey = (by) => by === "manual" || by === "webhook";
  const startBy = T0 + 600_000;
  await store.triggers.record("trg-1", [due("fir-pushed", "webhook", { attrs: { event: "push" } }), due("fir-clock")]);
  for (const key of ["fir-pushed", "fir-clock"]) {
    const sent = await store.triggers.settle("trg-1", key, { status: "sent", reason: "handed", startBy }, { reset: true });
    // Its reason and its attrs both kept in one write: on Postgres, an update that names a column twice is refused.
    assert.deepEqual([sent.firing.status, sent.firing.reason, sent.firing.startBy, sent.firing.retryAt, sent.firing.attempts], ["sent", "handed", startBy, null, 0], `${key}: its reason and start_by kept, never read as a retry`);
  }
  assert.deepEqual((await store.triggers.pending()).map((f) => f.key), [], "neither is pending: never driven, never handed again");
  assert.equal(await store.triggers.soonest(), T0 + 60_000, "the soonest time is the trigger's next one, never a start_by");
  clock.now += 1;
  await store.triggers.record("trg-1", [{ key: "fir-new", by: "schedule", nominalAt: T0, status: "skipped" }]);

  await store.triggers.prune("trg-1", { history: 1, dayMs: DAY, keepByKey, now: startBy });
  assert.deepEqual((await store.triggers.firings("trg-1")).map((f) => f.key).sort(), ["fir-clock", "fir-new", "fir-pushed"], "past the history, within their start_by: both stay");
  assert.deepEqual((await store.triggers.firing("trg-1", "fir-pushed")).attrs, { event: "push" }, "its attrs kept for the run its host starts late");

  await store.triggers.prune("trg-1", { history: 1, dayMs: DAY, keepByKey, now: startBy + 1 });
  const pushed = await store.triggers.firing("trg-1", "fir-pushed");
  assert.deepEqual([pushed.shown, pushed.attrs], [false, null], "past its start_by, a pushed one's key is kept for its day as any");
  assert.equal(await store.triggers.firing("trg-1", "fir-clock"), undefined, "and a clock's goes");

  // A start_by is the hook's alone: no other settle out of due keeps a time.
  await store.triggers.record("trg-1", [due("fir-skip")]);
  const skipped = await store.triggers.settle("trg-1", "fir-skip", { status: "skipped", reason: "x" });
  assert.deepEqual([skipped.firing.startBy, skipped.firing.retryAt], [null, null]);
});

test("a run waits for one it started while a trigger of that source is on, whatever others are", async (t) => {
  const { store } = await withTrigger(t);
  await store.triggers.create({ id: "trg-hook", agentId: "agent-1", name: "hook", enabled: true, source: { kind: "webhook" }, target, nextAt: null, catchupWindowS: 3600 });
  assert.equal(await store.triggers.awaited(), false);
  await store.triggers.create({ id: "trg-team", agentId: "agent-1", name: "team", enabled: true, source: { kind: "run", run: "any" }, target, nextAt: null, catchupWindowS: 3600 });
  assert.equal(await store.triggers.awaited(), true);
  await store.triggers.update("trg-team", { enabled: false });
  assert.equal(await store.triggers.awaited(), false);
});

test("a recovered start settles only the firing it read: a release or another start that won meanwhile stands", async (t) => {
  const { store } = await withTrigger(t);
  await store.triggers.record("trg-1", [due("fir-sent", "webhook"), due("fir-released", "webhook"), due("fir-ran", "webhook")]);
  for (const key of ["fir-sent", "fir-released", "fir-ran"]) await store.triggers.settle("trg-1", key, { status: "sent", reason: "handed", startBy: T0 + 600_000 }, { reset: true });
  await store.triggers.settle("trg-1", "fir-released", { status: "failed", error: { code: "host_released", message: "Failed at launch." }, receipt: { kind: "awaiting_host_start", startBy: T0 + 600_000 } });
  for (const id of ["run-1", "run-2", "run-3"]) await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });
  await store.triggers.settle("trg-1", "fir-ran", { status: "started", runId: "run-3", from: "awaiting_host_start" });
  const start = (key, from, runId) => store.triggers.settle("trg-1", key, { status: "started", runId, from }, { reset: true });

  assert.equal(await start("fir-released", "awaiting_host_start", "run-1"), undefined, "released meanwhile: not written");
  const released = await store.triggers.firing("trg-1", "fir-released");
  assert.deepEqual([released.status, released.runId, released.error?.code], ["failed", null, "host_released"]);
  assert.equal(await start("fir-ran", "awaiting_host_start", "run-2"), undefined, "a firing with a run keeps it");
  assert.equal((await store.triggers.firing("trg-1", "fir-ran")).runId, "run-3");
  const started = await start("fir-sent", "awaiting_host_start", "run-1");
  assert.deepEqual([started?.firing.status, started?.firing.runId], ["started", "run-1"], "sent with no run: written");
});

test("a settle with holdsAt is written only while the firing holds its trigger's room at that time: sent with no run and its start_by not passed; else nothing is written", async (t) => {
  const { store } = await withTrigger(t);
  const startBy = T0 + 600_000;
  await store.triggers.record("trg-1", [due("fir-held", "webhook", { attrs: { event: "push" } }), due("fir-due")]);
  await store.triggers.settle("trg-1", "fir-held", { status: "sent", reason: "handed", startBy }, { reset: true });
  const pushOut = (key, at) => store.triggers.settle("trg-1", key, { status: "sent", reason: "handed", startBy: at + 60_000, startByWas: startBy, holdsAt: at });

  assert.equal(await pushOut("fir-held", startBy + 1), undefined, "past its start_by it holds nothing: not written");
  assert.equal((await store.triggers.firing("trg-1", "fir-held")).startBy, startBy, "its start_by as it was");
  assert.equal(await pushOut("fir-due", startBy), undefined, "a due firing holds no room");
  assert.equal((await store.triggers.firing("trg-1", "fir-due")).status, "due");

  const pushed = await pushOut("fir-held", startBy);
  assert.deepEqual([pushed?.firing.status, pushed?.firing.startBy, pushed?.firing.reason, pushed?.firing.attrs], ["sent", startBy + 60_000, "handed", { event: "push" }], "at its start_by it still holds: its start_by pushed out, its reason and attrs kept");
  assert.deepEqual(await store.triggers.roomTaken("trg-1", startBy + 30_000), [{ id: "fir-held", keys: ["fir-held"] }], "it holds the room through the new start_by, by its key");

  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1", origin: { key: "fir-held" } });
  await store.triggers.settle("trg-1", "fir-held", { status: "started", runId: "run-1", from: "awaiting_host_start" });
  assert.equal(await pushOut("fir-held", startBy), undefined, "a started firing holds by its run, never by a start_by");
  assert.deepEqual([(await store.triggers.firing("trg-1", "fir-held")).status, (await store.triggers.firing("trg-1", "fir-held")).runId], ["started", "run-1"]);
});

for (const detach of ["purge", "remove"]) test(`${detach} of a delivery recipient cannot give its firing a host start`, async (t) => {
  const { store, trigger, clock } = await withTrigger(t);
  const recipient = "run-recipient";
  const pending = "fir-pending-delivery";
  const ended = await store.runs.create({ id: recipient, agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim(ended.id, "runner", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", costUsd: 0 });
  await store.triggers.record(trigger.id, [
    due("fir-start", "webhook", { attrs: { conversation: "a new thread" } }),
    due(pending, "webhook", { payload: "{}", attrs: { conversation: "old thread" } }),
    due("fir-delivered"),
    due("fir-started"),
  ]);
  const startBy = clock.now + 600_000;
  const start = await store.triggers.settle(trigger.id, "fir-start", { status: "sent", startBy });
  await store.triggers.settle(trigger.id, pending, { status: "sent", runId: recipient, startBy });
  const delivered = await store.triggers.settle(trigger.id, "fir-delivered", { status: "sent", runId: recipient });
  const started = await store.triggers.settle(trigger.id, "fir-started", { status: "started", runId: recipient });
  assert.ok((await store.triggers.roomTaken(trigger.id, clock.now)).some(({ id, keys }) => id === recipient && keys.includes(pending)));

  if (detach === "purge") await store.runs.purge(recipient, { meters: null, spend: { usd: 0 } });
  else await store.runs.remove(recipient);

  const retired = await store.triggers.firing(trigger.id, pending);
  const room = await store.triggers.roomTaken(trigger.id, clock.now);
  const attempt = await store.runs.create({
    id: "run-wrong-kind", agentId: "agent-1", revisionId: "rev-1", firing: { triggerId: trigger.id, key: pending },
  }).then(() => "started", (error) => error.name);
  assert.deepEqual({ attempt, room }, { attempt: "FiringMoved", room: [{ id: "fir-start", keys: ["fir-start"] }] });
  assert.equal(await store.runs.get("run-wrong-kind"), undefined);
  assert.deepEqual([retired.status, retired.runId, retired.startBy, retired.payload, retired.attrs, retired.reason],
    ["skipped", null, null, null, null, "its run was deleted"]);
  assert.deepEqual(await store.triggers.firing(trigger.id, "fir-start"), start.firing);
  assert.deepEqual(await store.triggers.firing(trigger.id, "fir-delivered"), { ...delivered.firing, runId: null, state: { kind: "delivered", runId: null } });
  assert.deepEqual(await store.triggers.firing(trigger.id, "fir-started"), { ...started.firing, runId: null, state: { kind: "started", runId: null } });
});

test("the firing state keeps a host window separate from a due retry, including after expiry", async (t) => {
  const { store, trigger, clock } = await withTrigger(t);
  const { id } = trigger;
  const recipient = "run-host-recipient";
  await store.runs.create({ id: recipient, agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim(recipient, "runner", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed" });
  await store.triggers.record(id, ["fir-retry", "fir-host-start", "fir-host-delivery", "fir-delivered"].map((key) => due(key)));
  const startBy = T0 + 600_000;
  await store.triggers.settle(id, "fir-retry", { retryAt: startBy });
  await store.triggers.settle(id, "fir-host-start", { status: "sent", startBy });
  await store.triggers.settle(id, "fir-host-delivery", { status: "sent", startBy, runId: recipient });
  await store.triggers.settle(id, "fir-delivered", { status: "sent", runId: recipient });

  const state = async (key) => (await store.triggers.firing(id, key)).state;
  const room = async () => (await store.triggers.roomTaken(id, clock.now)).map(({ id }) => id).sort();
  for (clock.now of [startBy - 1, startBy]) {
    assert.deepEqual(await room(), ["fir-host-start", recipient], "both host windows still hold room");
  }
  clock.now = startBy + 1;
  assert.deepEqual(await room(), []);
  assert.deepEqual((await store.triggers.pending()).map(({ key }) => key), ["fir-retry"]);
  assert.deepEqual(await state("fir-host-start"), { kind: "awaiting_host_start", startBy });
  assert.deepEqual(await state("fir-host-delivery"), { kind: "awaiting_host_delivery", startBy, runId: recipient });
  assert.deepEqual(await state("fir-retry"), { kind: "due", retryAt: startBy, waitsOn: null });
  assert.deepEqual(await state("fir-delivered"), { kind: "delivered", runId: recipient });
});

test("settlement refuses the wrong event or stale receipt without moving the firing or streak", async (t) => {
  const { store, trigger } = await withTrigger(t);
  const { id } = trigger;
  const runId = "run-recipient";
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" });
  const startBy = T0 + 600_000;
  const error = { code: "host_released", message: "The host released its firing." };
  const start = { status: "sent", startBy };
  const delivery = { ...start, runId };
  const retry = { retryAt: T0 + 5_000, attempts: 1 };
  const refused = { status: "skipped", reason: "Run refused the delivery.", receipt: { kind: "awaiting_host_delivery", runId, startBy } };
  const released = { status: "failed", error, receipt: { kind: "awaiting_host_start", startBy } };
  const restore = { ...start, startBy: startBy - 1, startByWas: startBy };
  const extend = { ...delivery, startByWas: startBy, startBy: T0 + 45 * 60_000 };
  const cases = [
    ["a due retry lands", undefined, retry, true],
    ["a retry cannot overwrite a host start deadline", start, retry, false],
    ["a delivery refusal cannot retire a host start", start, refused, false],
    ["a delivery refusal can retire its own receipt", delivery, refused, true],
    ["a release cannot retire a pending delivery", delivery, released, false],
    ["a release can retire the start it read", start, released, true],
    ["a stale restore cannot move the start deadline", start, { ...restore, startByWas: startBy + 1 }, false],
    ["a restore can replace the deadline it read", start, restore, true],
    ["a restore cannot change a pending delivery", delivery, restore, false],
    ["extend the pending delivery read", delivery, extend, true],
    ["a stale deadline cannot extend a delivery", delivery, { ...extend, startByWas: startBy - 1 }, false],
    ["another run cannot extend a delivery", delivery, { ...extend, runId: "other" }, false],
    ["an extension cannot shorten a delivery", delivery, { ...extend, startBy: startBy - 1 }, false],
    ["an extension cannot overwrite delivery", { status: "sent", runId }, extend, false],
    ["an extension cannot take a due firing", undefined, extend, false],
    ["an extension cannot take a start", start, extend, false],
    ["a refusal cannot retire a different recipient's receipt", delivery, { ...refused, receipt: { ...refused.receipt, runId: "another-run" } }, false],
    ["an archive skip cannot erase a started receipt", { status: "started", runId }, { status: "skipped", reason: "Agent archived." }, false],
    ["a notification cannot mark a delivered receipt", { status: "sent", runId }, { notified: true }, false],
  ];
  for (const [index, [name, before, event, allowed]] of cases.entries()) await t.test(name, async () => {
    const key = `fir-settlement-${index}`;
    await store.triggers.record(id, [due(key, "webhook", { attrs: { event: "push" }, payload: "{}" })]);
    if (before) await store.triggers.settle(id, key, before);
    const saved = await store.triggers.firing(id, key);
    const triggerBefore = await store.triggers.get(id);
    const result = await store.triggers.settle(id, key, event, event.status === "failed" ? { failure: true, pauseAt: 5 } : undefined);
    assert.equal(result !== undefined, allowed, name);
    if (!allowed) {
      assert.deepEqual(await store.triggers.firing(id, key), saved);
      assert.deepEqual(await store.triggers.get(id), triggerBefore);
    }
  });
});
