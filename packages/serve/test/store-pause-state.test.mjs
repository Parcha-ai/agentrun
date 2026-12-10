import assert from "node:assert/strict";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";

test("the latest accepted pause request is one bounded indexed read", async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store, "run-target");
  await queued(store, "run-other");

  await store.command("run-target", { kind: "pause", body: {} });
  await store.command("run-target", { kind: "steer", body: { text: "between" } });
  await store.command("run-target", { kind: "resume", body: {} });
  await store.command("run-target", { kind: "steer", body: { text: "newer but unrelated" } });

  const direct = await raw(file);
  t.after(() => direct.close());
  const digits = "WITH d(x) AS (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9))";
  await direct.exec(`${digits} INSERT INTO commands (run_id, kind, body, created_at) SELECT 'run-other', 'steer', '{}', 0 FROM d a, d b, d c, d e LIMIT 4096`);
  await direct.exec("ANALYZE commands");

  assert.equal(await store.pauseRequest("run-target"), "resume");
  assert.equal(await store.pauseRequest("run-other"), "none");
  assert.equal(await store.pauseRequest("missing"), "none");

  const { LATEST_PAUSE_REQUEST_SQL } = await import("../dist/store/sqlite/store.js");
  assert.deepEqual(await direct.all(LATEST_PAUSE_REQUEST_SQL, "run-target"), [{ kind: "resume" }], "the production selection returns one row, never the history");

  const plan = onPostgres
    ? await direct.all(`EXPLAIN (ANALYZE, FORMAT JSON) ${LATEST_PAUSE_REQUEST_SQL}`, "run-target")
    : await direct.all(`EXPLAIN QUERY PLAN ${LATEST_PAUSE_REQUEST_SQL}`, "run-target");
  const text = JSON.stringify(plan);
  assert.match(text, /commands_by_run/, "the existing (run_id, id) index serves the latest request");
  if (onPostgres) {
    const scans = [];
    const visit = (node) => {
      if (node?.["Index Name"] === "commands_by_run") scans.push(node);
      for (const child of node?.Plans ?? []) visit(child);
    };
    visit(plan[0]["QUERY PLAN"][0].Plan);
    assert.equal(scans.length, 1, "one indexed command scan");
    assert.ok(scans.every((scan) => scan["Actual Rows"] <= 1), "the scan returns at most the latest row");
  } else {
    assert.ok(plan.every((row) => !row.detail.includes("USE TEMP B-TREE")), "the index also provides newest-first order");
  }
  t.diagnostic(JSON.stringify({ dialect: direct.kind, plan }));
});

test("pause state has one transition table for accepted requests, applied events and finish", async () => {
  const { movePause, pauseState } = await import("../dist/run-pause-state.js");
  const N_R = { requested: "none", applied: "running" };
  const N_P = { requested: "none", applied: "paused" };
  const P_R = { requested: "pause", applied: "running" };
  const P_P = { requested: "pause", applied: "paused" };
  const R_R = { requested: "resume", applied: "running" };
  const R_P = { requested: "resume", applied: "paused" };
  const F = "finished";
  const events = ["accept_pause", "accept_resume", "apply_pause", "apply_resume", "finish"];
  const rows = [
    [N_R, [P_R, R_R, N_P, N_R, F]],
    [N_P, [P_P, R_P, N_P, N_R, F]],
    [P_R, [P_R, R_R, P_P, P_R, F]],
    [P_P, [P_P, R_P, P_P, P_R, F]],
    [R_R, [P_R, R_R, R_P, R_R, F]],
    [R_P, [P_P, R_P, R_P, R_R, F]],
    [F, [F, F, F, F, F]],
  ];
  for (const [state, expected] of rows) {
    assert.deepEqual(events.map((event) => movePause(state, event)), expected, JSON.stringify(state));
  }

  assert.deepEqual(pauseState("resume", "paused", false), R_P, "a resume can be accepted before its paused run is reclaimed");
  assert.deepEqual(pauseState("pause", "running", false), P_R, "a pause can be accepted while work is still in flight");
  assert.deepEqual(pauseState("pause", "paused", true), N_R, "finish masks accepted and applied pause state");
});
