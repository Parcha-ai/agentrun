// Exercise the loops through start and stop. Hold the last pane mirror and the workflow's
// settlement open so a later stop arrives at a known point in each loop.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { FAUX_ENV, runModels } from "../dist/model.js";
import { codexDriver } from "../dist/runner/pane-drivers.js";
import { createPaneLoop } from "../dist/runner/pane-loop.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { SpecHolds } from "../dist/runner/spec-holds.js";
import { createWorkflowLoop } from "../dist/runner/workflow-loop.js";
import { createWorkflowExtension } from "../dist/workflow/task.js";
import { storeOn } from "./store-helpers.mjs";
import { answerFlow, FAUX } from "./support.mjs";

const shutdown = { kind: "shutdown" };

async function fixture(t, revision, launch) {
  const { store, dir } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Example" }, { id: "rev", ...revision });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, launch && { body: launch });
  const claim = await store.claim("run", "runner", { leaseMs: 60_000 });
  const events = [];
  const mirroring = Promise.withResolvers();
  const mirrored = Promise.withResolvers();
  const journal = () => {
    const real = store.journal(claim);
    const stage = real.stage.bind(real);
    const commit = real.commit.bind(real);
    real.stage = patch => {
      events.push(patch);
      return stage(patch);
    };
    real.commit = async (batches, ...args) => {
      for (const write of batches.flat()) {
        if (write.type !== "entry") continue;
        const { kind, data } = write.value;
        if (kind === "agentrun.pane.rollout") {
          mirroring.resolve();
          await mirrored.promise;
        }
        events.push({ kind, data });
      }
      return commit(batches, ...args);
    };
    return real;
  };
  const command = async kind => {
    const { id } = await store.command("run", { kind, body: {} });
    return { kind: "command", commandId: id, ...(kind === "cancel" ? { cancel: true } : {}) };
  };
  const deps = { journal, flush: () => store.flush(), signal: new AbortController().signal,
    redact: heldRedactor(text => text) };
  return { store, dir, claim, events, deps, command, mirroring, mirrored };
}

function observeStart(loop, claim) {
  const start = loop.start(claim);
  const waits = [];
  start.catch = function (...args) {
    waits.push(this);
    return Promise.prototype.catch.apply(this, args);
  };
  const reached = gate => Promise.race([gate.promise, start.then(end => assert.fail(JSON.stringify(end)))]);
  return { start, reached, waits };
}

async function pane(t) {
  const launch = { pane: "codex", input: { content: "" }, title: "pane", place: { mode: "runner" } };
  const setup = await fixture(t, { kind: "agentic", body: { instructions: "Code." } }, launch);
  const { store, dir, claim, events, deps } = setup;
  const opened = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const released = Promise.withResolvers();
  t.mock.method(codexDriver, "model", async () => ({ name: "fixture", model: {} }));
  t.mock.method(codexDriver, "start", async ({ home }) => {
    opened.resolve();
    return {
      ended: Promise.withResolvers().promise,
      async stop(why) {
        events.push(why);
        await mkdir(join(home, "sessions"), { recursive: true });
        await writeFile(join(home, "sessions", "turn.jsonl"), "last line\n");
      },
    };
  });
  const passed = SpecHolds.prototype.releasePassed;
  t.mock.method(SpecHolds.prototype, "releasePassed", function () {
    events.push("release passed");
    passed.call(this);
  });
  const release = SpecHolds.prototype.release;
  t.mock.method(SpecHolds.prototype, "release", async function (...args) {
    events.push("release");
    releasing.resolve();
    await released.promise;
    const result = await release.apply(this, args);
    events.push("released");
    return result;
  });
  const loop = createPaneLoop(launch, {
    data: dir, store, sealKey: Buffer.alloc(32), env: {}, paneCodex: { binary: "unused" },
    paneTimes: { mirrorMs: 60_000 },
  })(deps);
  const observed = observeStart(loop, claim);
  await observed.reached(opened);
  return { ...setup, ...observed, loop, releasing, released };
}

test("pane takes the latest command during the last mirror and waits through release", async t => {
  const { store, events, command, loop, start, waits, reached, mirroring, mirrored, releasing, released } = await pane(t);
  // A cancel closes the session. A plain stop during its final mirror wins the summary
  // and command take. Both end a pane permanently, with a cancelled outcome.
  const first = loop.stop(await command("cancel"));
  await reached(mirroring);
  const last = await command("stop");
  const second = loop.stop(last);
  mirrored.resolve();
  await reached(releasing);
  assert.equal(waits.length, 2);
  for (const promise of waits) assert.strictEqual(promise, start);
  events.push("allow release");
  released.resolve();
  assert.deepEqual(await Promise.all([start, first, second]), [{ state: "stopped" }, undefined, undefined]);
  const end = { state: "stopped", summary: "stopped by a person", outcome: "cancelled" };
  assert.deepEqual(events, [
    { code: 1000, reason: "the run ended" },
    { kind: "agentrun.pane.rollout", data: { path: "turn.jsonl", text: "last line\n" } },
    { effect: 3, run: { ...end, costUsd: 0 }, take: [{ command: last.commandId, effect: 3 }] },
    { kind: "agentrun.end", data: end },
    "release passed", "release", "allow release", "released",
  ]);
  assert.equal((await store.runs.get("run")).outcome, "cancelled");
});

test("pane shutdown drains the last mirror without taking a later command", async t => {
  const { store, events, command, loop, start, waits, reached, mirroring, mirrored, releasing, released } = await pane(t);
  const first = loop.stop(shutdown);
  await reached(mirroring);
  // The loop already selected interruption. A command during this drain waits for the
  // next claim even though the loop records it as the latest reason.
  const late = await command("stop");
  const second = loop.stop(late);
  mirrored.resolve();
  await reached(releasing);
  released.resolve();
  assert.deepEqual(await Promise.all([start, first, second]), [{ state: "interrupted" }, undefined, undefined]);
  assert.equal(waits.length, 2);
  for (const promise of waits) assert.strictEqual(promise, start);
  assert.deepEqual(events, [
    { code: 1001, reason: "the session stopped" },
    { kind: "agentrun.pane.rollout", data: { path: "turn.jsonl", text: "last line\n" } },
    "release passed", "release", "released",
  ]);
  const [row] = await store.commands("run", 0);
  assert.equal(row.id, late.commandId);
  assert.equal(row.takenAt, null);
  assert.equal((await store.runs.get("run")).state, "running");
});

test("pane claim loss leaves the last line for the new owner and writes no end", async t => {
  const { store, events, loop, start, waits, reached, mirrored, releasing, released } = await pane(t);
  // Let an unexpected mirror complete so it fails the trace rather than blocking the test.
  mirrored.resolve();
  const lost = loop.stop({ kind: "claim-lost" });
  await reached(releasing);
  assert.equal(waits.length, 1);
  assert.strictEqual(waits[0], start);
  released.resolve();
  assert.deepEqual(await start, { state: "interrupted" });
  await lost;
  assert.deepEqual(events, [
    { code: 1001, reason: "the session stopped" },
    "release passed", "release", "released",
  ]);
  assert.equal((await store.runs.get("run")).state, "running");
});

async function workflowAtEnd(t, endPatch = async () => ({})) {
  const workflow = answerFlow();
  const { store, claim, events, deps, command } = await fixture(t, { kind: "workflow", body: { workflow } });
  const running = Promise.withResolvers();
  const outcome = Promise.withResolvers();
  const settling = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const { models } = await runModels({ [FAUX_ENV]: FAUX }, undefined, ["default"]);
  const loop = createWorkflowLoop(() => ({
    workflow, models, tools: [], input: { question: "Test?" }, agentId: "agent", revisionId: "rev",
    build: () => ({ extensions: [], host: {} }),
    harnessReady(harness) {
      const close = harness.close.bind(harness);
      harness.close = (...args) => {
        events.push("close");
        return close(...args);
      };
    },
    settle() {
      settling.resolve();
      return settled.promise;
    },
    endPatch: async data => { events.push(["patch", data.state, data.outcome]); return endPatch(data); },
    release: async () => { events.push("release"); },
  }), {
    tracing: Promise.resolve(),
    workflowsOf: host => ({
      ...createWorkflowExtension(host),
      start: async () => ({ wait() { running.resolve(); return outcome.promise; } }),
      stop: async (_harness, _key, action) => { events.push(action); return "answered"; },
    }),
  })(deps);
  const observed = observeStart(loop, claim);
  await observed.reached(running);
  const settle = async () => {
    outcome.resolve({ status: "complete", output: null });
    await observed.reached(settling);
  };
  return { store, events, loop, command, settle, settled, ...observed };
}

// Observe the cancel argument exactly where the loop evaluates stopEnd, before writeEnd
// reads the patch. A shutdown that won first must skip that read altogether.
function observeCancel(events, reason) {
  return {
    kind: "command", commandId: reason.commandId,
    get cancel() {
      events.push(["read cancel", reason.cancel]);
      return reason.cancel;
    },
  };
}

for (const during of [false, true]) {
  test(`workflow keeps a command received ${during ? "during" : "before"} settlement and still closes on shutdown`, async t => {
    const { store, events, loop, command, settle, settled, start, waits } = await workflowAtEnd(t);
    if (during) await settle();
    const reason = await command(during ? "stop" : "cancel");
    const first = loop.stop(observeCancel(events, reason));
    assert.deepEqual(events, ["cancel"]);
    // Normal cleanup could hide a missing close if we checked only after settlement.
    const second = loop.stop(shutdown);
    assert.deepEqual(events, ["cancel", "close"]);
    if (!during) await settle();
    settled.resolve();
    assert.deepEqual(await Promise.all([start, first, second]), [{ state: "stopped" }, undefined, undefined]);
    assert.equal(waits.length, 2);
    for (const promise of waits) assert.strictEqual(promise, start);
    const end = during
      ? { state: "stopped", summary: "stopped by a person", outcome: "stopped" }
      : { state: "stopped", summary: "cancelled", outcome: "cancelled" };
    assert.deepEqual(events, [
      "cancel", "close", ["read cancel", during ? undefined : true], ["patch", "stopped", end.outcome],
      { run: end, effect: 2, take: [{ command: reason.commandId, effect: 2 }] },
      { kind: "agentrun.end", data: end },
      "release",
    ]);
    assert.equal((await store.runs.get("run")).outcome, end.outcome);
    const [row] = await store.commands("run", 0);
    assert.equal(row.id, reason.commandId);
    assert.notEqual(row.takenAt, null);
  });
}

test("workflow shutdown before a command skips the cancel read and leaves the task outcome intact", async t => {
  const { events, loop, command, settle, settled, start } = await workflowAtEnd(t);
  const first = loop.stop(shutdown);
  const second = loop.stop(observeCancel(events, await command("stop")));
  assert.deepEqual(events, ["close"]);
  await settle();
  settled.resolve();
  const end = await start;
  await Promise.all([first, second]);
  assert.deepEqual(end, { state: "ended" });
  const run = { state: "ended", summary: "completed before any node completed" };
  assert.deepEqual(events, [
    "close", ["patch", "ended", undefined],
    { run, effect: 2 },
    { kind: "agentrun.end", data: { ...run, output: null } },
    "release",
  ]);
});

// A workflow's stop is final, a person's too (store/run-life.ts reads it stopped, never idle): no message opens it again
// and no later close carries its decision. With the key-metered switch on, its close keeps the mark it decided and the
// cost read by it, as any final close does, never the unmarked figure an agentic run's reopenable stop stores.
test("workflow: a person's stop with the key-metered switch on keeps its close's mark and the cost read by it", async t => {
  const mark = { rule: "key-metered/1", turns: ["9:1"] };
  const { store, events, loop, command, settle, settled, start } = await workflowAtEnd(t, async () => ({
    costUsd: 0.03, costUpperBound: false, keyMetered: mark, unmarked: { costUsd: null, costUpperBound: false },
  }));
  await settle();
  const stopped = loop.stop(await command("stop"));
  settled.resolve();
  assert.deepEqual(await start, { state: "stopped" });
  await stopped;
  const [end] = events.filter(event => event.kind === "agentrun.end");
  assert.equal(end.data.outcome, "stopped", "a person's stop");
  assert.deepEqual(end.data.keyMetered, mark, "its mark is kept");
  assert.equal(end.data.costUsd, 0.03, "the cost read by the mark, as the final close it is");
  const row = await store.runs.get("run");
  assert.equal(row.outcome, "stopped");
  assert.equal(row.costUsd, 0.03);
});
