// A pane's host starts it with a small cap. Only the runner taking a raise gives the pane more room.
// These tests leave the runner off so the commands accepted and refused by HTTP are visible separately.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, serve } from "./support.mjs";
import { paneServer } from "./pane-server.mjs";
import { launchOf } from "../dist/handed-values.js";

function refused(response, field, reason) {
  assert.equal(response.status, 422, JSON.stringify(response.body));
  assert.deepEqual(response.body.error.fields.map((issue) => [issue.field, issue.reason]), [[field, reason]]);
}

test("a pane takes a positive ceiling beside its launch cap, without spending the ceiling at launch", async (t) => {
  const { server: { api, store }, pane: start } = await paneServer(t);
  refused(await start({ ceiling_usd: 3 }), "ceiling_usd", "not_allowed");
  refused(await start({ max_cost_usd: 2, ceiling_usd: 1 }), "ceiling_usd", "invalid");
  const below = await start({ max_cost_usd: 2, ceiling_usd: 2 - 1e-10 });
  refused(below, "ceiling_usd", "invalid");
  assert.match(below.body.error.fields[0].message, /1\.9999999999/, "the refusal shows the unrounded ceiling");
  refused(await start({ max_cost_usd: 1, ceiling_usd: "3" }), "ceiling_usd", "wrong_type");
  refused(await start({ max_cost_usd: 1, ceiling_usd: 0 }), "ceiling_usd", "wrong_type");
  const created = await start({ max_cost_usd: 1, ceiling_usd: 3 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const launch = await launchOf(store, created.body.run_id);
  assert.deepEqual([launch.pane, launch.maxCostUsd, launch.ceilingUsd], ["codex", 1, 3]);
  assert.equal(created.body.cost.cap_usd, 1);
  assert.equal((await api("GET", `/runs/${created.body.run_id}`)).body.cost.cap_usd, 1);
});

test("PATCH can raise a pane to its ceiling but cannot exceed it, replace it with a larger one or clear it", async (t) => {
  const { server: { api, store }, pane: start } = await paneServer(t);
  const created = await start({ max_cost_usd: 1, ceiling_usd: 3 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const id = created.body.run_id;
  const raise = (budget) => api("PATCH", `/runs/${id}`, budget);
  refused(await raise({ ceiling_usd: 3 }), "max_cost_usd", "missing");
  refused(await raise({ max_cost_usd: 2, ceiling_usd: 1 }), "ceiling_usd", "invalid");
  refused(await raise({ max_cost_usd: 2, ceiling_usd: 2 - 1e-10 }), "ceiling_usd", "invalid");
  refused(await raise({ max_cost_usd: 2, ceiling_usd: 4 }), "ceiling_usd", "invalid");
  refused(await raise({ max_cost_usd: 4, ceiling_usd: 4 }), "max_cost_usd", "invalid");
  refused(await raise({ max_cost_usd: 4 }), "max_cost_usd", "invalid");
  const first = await raise({ max_cost_usd: 2, ceiling_usd: 3 });
  assert.deepEqual([first.status, first.body.max_cost_usd, first.body.resumed], [200, 2, false], JSON.stringify(first.body));
  const last = await raise({ max_cost_usd: 3 });
  assert.deepEqual([last.status, last.body.max_cost_usd], [200, 3], JSON.stringify(last.body));
  refused(await raise({ max_cost_usd: 3.000001 }), "max_cost_usd", "invalid");
  const rows = (await store.commands(id, 0)).filter((row) => row.kind === "raise");
  assert.deepEqual(rows.map((row) => row.body), [{ capUsd: 2, ceilingUsd: 3 }, { capUsd: 3, ceilingUsd: 3 }], "each accepted command carries the bound");
  assert.equal((await api("GET", `/runs/${id}`)).body.cost.cap_usd, 1, "the runner has taken neither command yet");
});

test("a pane's queued raise can tighten its ceiling before the runner takes it", async (t) => {
  const { server: { api, store }, pane } = await paneServer(t);
  const created = await pane({ pane: "pi", max_cost_usd: 1, ceiling_usd: 5 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const id = created.body.run_id;
  const raise = (budget) => api("PATCH", `/runs/${id}`, budget);
  assert.equal((await raise({ max_cost_usd: 2, ceiling_usd: 3 })).status, 200);
  assert.equal((await raise({ max_cost_usd: 2 })).status, 200, "an identical cap is a retry");
  refused(await raise({ max_cost_usd: 1.5 }), "max_cost_usd", "invalid");
  refused(await raise({ max_cost_usd: 4 }), "max_cost_usd", "invalid");
  refused(await raise({ max_cost_usd: 3, ceiling_usd: 5 }), "ceiling_usd", "invalid");
  assert.equal((await raise({ max_cost_usd: 3 })).status, 200);
  const rows = (await store.commands(id, 0)).filter((row) => row.kind === "raise");
  assert.deepEqual(rows.map((row) => row.body), [{ capUsd: 2, ceilingUsd: 3 }, { capUsd: 3, ceilingUsd: 3 }]);
});

test("two competing pane raises cannot both lower the ceiling and raise past it", async (t) => {
  const { server: { api, store }, pane } = await paneServer(t);
  const created = await pane({ max_cost_usd: 1, ceiling_usd: 5 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const id = created.body.run_id;
  const results = await Promise.all([
    api("PATCH", `/runs/${id}`, { max_cost_usd: 2, ceiling_usd: 3 }),
    api("PATCH", `/runs/${id}`, { max_cost_usd: 4 }),
  ]);
  const winner = results.findIndex((result) => result.status === 200);
  assert.notEqual(winner, -1);
  const loser = results[1 - winner];
  // The second writer either saw the winner's raise or lost the conditional write.
  assert.ok([412, 422].includes(loser.status), JSON.stringify(loser.body));
  const rows = (await store.commands(id, 0)).filter((row) => row.kind === "raise");
  assert.deepEqual(rows.map((row) => row.body), [winner === 0 ? { capUsd: 2, ceilingUsd: 3 } : { capUsd: 4, ceilingUsd: 5 }]);
});

test("joining a pane does not replace its launch ceiling", async (t) => {
  const { server: { api }, pane: start } = await paneServer(t);
  const first = await start({ max_cost_usd: 2, ceiling_usd: 2 });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const joined = await start({ max_cost_usd: 5, ceiling_usd: 10 });
  assert.deepEqual([joined.status, joined.body.existing, joined.body.run_id], [200, true, first.body.run_id]);
  refused(await api("PATCH", `/runs/${joined.body.run_id}`, { max_cost_usd: 3 }), "max_cost_usd", "invalid");
});

test("a pane with only a cap can still raise it without a ceiling", async (t) => {
  const { server: { api, store }, pane: start } = await paneServer(t);
  const created = await start({ max_cost_usd: 1 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const id = created.body.run_id;
  assert.equal((await launchOf(store, id)).ceilingUsd, undefined);
  const raised = await api("PATCH", `/runs/${id}`, { max_cost_usd: 50 });
  assert.deepEqual([raised.status, raised.body.max_cost_usd], [200, 50], JSON.stringify(raised.body));
  assert.deepEqual((await store.commands(id, 0)).find((row) => row.kind === "raise").body, { capUsd: 50 });
});

test("a pane with no cap still cannot acquire one through a raise", async (t) => {
  const { server: { api, store }, pane } = await paneServer(t);
  const created = await pane();
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const id = created.body.run_id;
  refused(await api("PATCH", `/runs/${id}`, { max_cost_usd: 2 }), "max_cost_usd", "not_allowed");
  assert.equal((await store.commands(id, 0)).some((row) => row.kind === "raise"), false);
});

test("an ordinary run keeps its existing wrap-up ceiling semantics", async (t) => {
  const { api } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("writer"))).status, 201);
  const run = await api("POST", "/agents/writer/runs", { input: { content: "Write." }, max_cost_usd: 1, ceiling_usd: 2 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const raised = await api("PATCH", `/runs/${run.body.run_id}`, { max_cost_usd: 3, ceiling_usd: 4 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
});
