// The server can spot a possible wait from a run row alone. The wait's view and the
// browser cleanup path both know more about the run. Exercise those decisions separately.
import assert from "node:assert/strict";
import { test } from "node:test";
import { waitEndedKey } from "../dist/browser-wait-ended.js";
import { Waits } from "../dist/held-waits.js";
import { runReadState } from "../dist/store-reads/runs.js";
import { SQLITE } from "../dist/store/dialect.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { storeOver } from "../dist/store/sqlite/store.js";
import { RunFinal, StoreConstraint } from "../dist/store/store.js";
import { KEEP_MS, keptKeyOf, readKept } from "../dist/workspace/computer-kept.js";
import { agentWithRevision, queued, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

// Keep startHolding's original stopRow as the oracle, including its lack of a kind check.
const stopRow = (row) => row.state === "stopped" && row.outcome === "stopped" && row.importedFrom === null;

const origin = { source: "claude-code", session: "previous" };
const cases = [];
for (const state of ["queued", "running", "parked", "ended", "failed", "stopped"]) {
  for (const outcome of [null, "completed", "escalated", "stopped", "cancelled"]) {
    for (const kind of ["agentic", "workflow"]) {
      for (const importedFrom of [null, origin]) {
        const id = [state, outcome ?? "none", kind, importedFrom ? "import" : "local"].join("-");
        cases.push({ row: { id, state, outcome, importedFrom }, kind });
      }
    }
  }
}

test("stopRow and isStopCandidate agree on all 120 rows before the revision is known", async () => {
  const { isStopCandidate } = await import("../dist/store/run-life.js");
  const candidates = [];
  assert.equal(cases.length, 120);
  for (const { row } of cases) {
    const fields = [];
    const candidate = isStopCandidate(new Proxy(row, {
      get(target, key) {
        fields.push(key);
        return target[key];
      },
    }));
    assert.equal(candidate, stopRow(row), row.id);
    const expected = ["state"];
    if (row.state === "stopped") {
      expected.push("outcome");
      if (row.outcome === "stopped") expected.push("importedFrom");
    }
    assert.deepEqual(fields, expected, row.id);
    if (candidate) candidates.push(row.id);
  }
  assert.deepEqual(candidates, ["stopped-stopped-agentic-local", "stopped-stopped-workflow-local"]);
});

test("a stopped turn asks the view before sending a wait, once per marker", async () => {
  const { isStopCandidate } = await import("../dist/store/run-life.js");
  const calls = [];
  const waits = new Waits({
    async view(id) {
      calls.push(["view", id]);
      if (id === "workflow") return { status: "cancelled" };
      return { status: "input_required", state: "idle", pending: { kind: "stopped" }, title: "Continue" };
    },
    async timeline(id) { calls.push(["timeline", id]); return []; },
    async agentName(id) { calls.push(["agent", id]); return "Example"; },
    subscribers: [{
      hears: () => true,
      tell(notice, wait, marker) { calls.push(["tell", notice, wait, marker]); },
    }],
    async toldAll(_id, tell) {
      for (const send of tell) await send();
      return true;
    },
    shadow: () => false,
    unread: (_id, error) => assert.fail(String(error)),
    rereadMs: 1000,
  });
  const row = {
    agentId: "agent", state: "stopped", outcome: "stopped", importedFrom: null,
    epoch: 2, runner: null, summary: "stopped", endedAt: T0,
  };
  for (let pass = 0; pass < 2; pass++) {
    for (const run of [
      { ...row, id: "agentic" },
      { ...row, id: "workflow" },
      { ...row, id: "import", importedFrom: origin },
      { ...row, id: "cancel", outcome: "cancelled" },
    ]) {
      if (isStopCandidate(run)) assert.equal(await waits.tell(run), true);
    }
  }
  const pending = { kind: "stopped" };
  assert.deepEqual(calls, [
    ["view", "agentic"], ["timeline", "agentic"], ["agent", "agent"],
    ["tell", {
      run_id: "agentic", agent_id: "agent", agent_name: "Example",
      status: "input_required", title: "Continue", pending,
    }, pending, "stopped:" + new Date(T0).toISOString()],
    ["view", "workflow"],
  ]);
});

// Record the whole screen transaction. A second revision read, a missing cancel check,
// or a delete moved outside the transaction changes this trace.
const selectRun = `SELECT state, outcome, imported_from, COALESCE((SELECT kind FROM revisions WHERE id = runs.revision_id), 'agentic') AS kind
               FROM runs WHERE id = ? AND purged_at IS NULL`;
const selectCancel = "SELECT 1 FROM commands WHERE run_id = ? AND kind = 'cancel' AND refused IS NULL LIMIT 1";
const remove = "DELETE FROM settings WHERE key = ? AND value = ?";

function screenTrace(dialect, result, cancel) {
  const calls = [];
  const db = {
    dialect,
    async transaction(fn) {
      calls.push("begin");
      const answer = await fn({
        async get(sql, ...args) {
          calls.push([sql, ...args]);
          return sql === selectCancel ? cancel : result;
        },
        async runCounted(sql, ...args) {
          calls.push([sql, ...args]);
          return 1;
        },
      });
      calls.push("commit");
      return answer;
    },
  };
  const { settings } = storeOver(db, () => T0, 19);
  return { calls, screen: (id) => settings.moveBrowserWait(id, { kind: "screen", expected: "saved" }) };
}

for (const dialect of [SQLITE, postgresDialect("test")]) {
  test(`${dialect.name} screens browser waits from the locked row and checks cancel only when needed`, async () => {
    const query = selectRun + (dialect.name === "postgres" ? " FOR UPDATE" : "");
    const absent = screenTrace(dialect, undefined, {});
    assert.equal(await absent.screen("missing"), false);
    assert.deepEqual(absent.calls, ["begin", [query, "missing"], "commit"]);

    // The old reader parses the origin only for stopped rows. Other states
    // need no origin to decide whether the browser wait ended.
    for (const [state, final] of [["queued", false], ["ended", true]]) {
      const legacy = screenTrace(dialect, { state, outcome: null, imported_from: "{", kind: "agentic" });
      assert.equal(await legacy.screen("legacy"), final);
    }

    for (const { row, kind } of cases) {
      const { id, state, outcome, importedFrom } = row;
      const stored = { state, outcome, kind, imported_from: importedFrom && JSON.stringify(importedFrom) };
      const final = state === "ended" || state === "failed" ||
        (state === "stopped" && !(outcome === "stopped" && kind === "agentic" && importedFrom === null));
      for (const cancel of [undefined, {}]) {
        const { calls, screen } = screenTrace(dialect, stored, cancel);
        const deleted = final || cancel !== undefined;
        assert.equal(await screen(id), deleted, id);
        const expected = ["begin", [query, id]];
        if (!final) expected.push([selectCancel, id]);
        if (deleted) expected.push([remove, waitEndedKey(id), "saved"]);
        expected.push("commit");
        assert.deepEqual(calls, expected, id);
      }
    }
  });
}

async function mark(store, id) {
  const key = waitEndedKey(id);
  await store.settings.put(key, { at: new Date(T0).toISOString(), why: "released" });
  const expected = await store.settings.browserWaitText(id);
  assert.equal(typeof expected, "string");
  return expected;
}

test("screen keeps a local agentic stop and clears workflow, imported and cancelled stops", async t => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store, "agent", "agentic");
  await store.agents.addRevision({
    agentId: "agent", id: "workflow", kind: "workflow",
    body: { workflow: { name: "w", nodes: [] } },
  });
  const db = await raw(file);
  try {
    for (const [id, revision, outcome, imported] of [
      ["local", "agentic", "stopped", null],
      ["workflow", "workflow", "stopped", null],
      ["imported", "agentic", "stopped", JSON.stringify(origin)],
      ["cancelled", "agentic", "cancelled", null],
      ["legacy", "agentic", null, null],
    ]) {
      await db.run(`INSERT INTO runs (id, agent_id, revision_id, state, outcome, imported_from, started_at, ended_at)
        VALUES (?, 'agent', ?, 'stopped', ?, ?, ?, ?)`, id, revision, outcome, imported, T0, T0);
    }
  } finally {
    await db.close();
  }
  for (const id of ["local", "workflow", "imported", "cancelled", "legacy"]) {
    const expected = await mark(store, id);
    const clear = await store.settings.moveBrowserWait(id, { kind: "screen", expected });
    assert.equal(clear, id !== "local", id);
    assert.equal(await store.settings.browserWaitText(id), id === "local" ? expected : undefined, id);
  }
});

test("screen observes an unrefused cancel and deletes only the value it read", async t => {
  const { store } = await storeOn(t);
  await queued(store);
  const expected = await mark(store, "run-1");
  const screen = value => store.settings.moveBrowserWait("run-1", { kind: "screen", expected: value });
  assert.equal(await screen(expected), false);
  await store.command("run-1", { kind: "stop" });
  assert.equal(await screen(expected), false);
  await store.command("run-1", { kind: "cancel" });
  assert.equal(await screen("different"), false);
  assert.equal(await store.settings.browserWaitText("run-1"), expected);
  assert.equal(await screen(expected), true);
  assert.equal(await store.settings.browserWaitText("run-1"), undefined);
});

test("a refused cancellation leaves the browser wait in place", async t => {
  const { store, file } = await storeOn(t);
  await queued(store);
  const expected = await mark(store, "run-1");
  const cancel = await store.command("run-1", { kind: "cancel" });
  const db = await raw(file);
  try {
    await db.run("UPDATE commands SET taken_at = ?, refused = ? WHERE id = ?", T0, "refused", cancel.id);
  } finally {
    await db.close();
  }
  assert.equal(await store.settings.moveBrowserWait("run-1", { kind: "screen", expected }), false);
  assert.equal(await store.settings.browserWaitText("run-1"), expected);
});

test("a pinned wake belongs to its runner until a stop or cancel makes it claimable elsewhere", async t => {
  const { store, clock } = await storeOn(t);
  const owner = "owner";
  const other = "other";
  const incarnation = "here";
  assert.equal(await store.runners.put({ runner: owner, incarnation, refused: null }), true);
  for (const kind of ["stop", "cancel"]) {
    const id = "park-" + kind;
    await queued(store, id);
    const claim = await store.claim(id, owner, { leaseMs: 30_000 });
    await store.release(claim, { state: "parked" });
    await store.settings.put(keptKeyOf(id), {
      provider: "docker", kind: "desktop", id, name: id,
      runner: owner, incarnation, epoch: claim.epoch, until: clock.now + KEEP_MS,
    });
    const forRunner = runner => store.runs.claimable({ runner });
    const parked = await store.runs.get(id);
    assert.deepEqual(await forRunner(owner), []);
    assert.equal(await store.runs.wake(id), true);
    assert.deepEqual(await forRunner(owner), [id]);
    assert.deepEqual(await forRunner(other), []);
    assert.deepEqual(await store.runs.claimMany(other, 1), []);
    assert.equal((await store.runs.get(id)).epoch, parked.epoch);

    await store.command(id, { kind });
    assert.deepEqual(await forRunner(other), [id]);
    const [taken] = await store.runs.claimMany(other, 1);
    assert.deepEqual([taken.runId, taken.runner, taken.from, taken.epoch], [id, other, "parked", parked.epoch + 1]);
    assert.equal((await readKept(store.settings, id)).runner, owner);
  }
});

test("the store refuses commands and can purge a stopped turn that still reads running", async t => {
  const { store } = await storeOn(t);
  const id = "turn";
  const receipt = { meters: null, spend: { usd: 0.25 } };
  await queued(store, id);
  const claim = await store.claim(id, "runner", { leaseMs: 30_000 });
  await assert.rejects(store.runs.purge(id, receipt), StoreConstraint);
  await store.runs.update(claim, {
    state: "stopped", outcome: "stopped", summary: "stopped by a person", costUsd: 0.25,
  });
  const before = await store.runs.get(id);
  assert.equal(before.runner, null);
  assert.equal(runReadState(before, "agentic"), "running");
  await assert.rejects(store.command(id, { kind: "steer" }), RunFinal);
  assert.deepEqual(await store.commands(id, 0), []);
  assert.deepEqual(await store.runs.get(id), before);

  await store.runs.purge(id, receipt);
  const after = await store.runs.get(id);
  assert.deepEqual([after.state, after.purgedAt, after.costUsd], ["stopped", T0, 0.25]);
  await assert.rejects(store.runs.reopen(id, { kind: "steer" }), RunFinal);
  assert.deepEqual(await store.commands(id, 0), []);
});
