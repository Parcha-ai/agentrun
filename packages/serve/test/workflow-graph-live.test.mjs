// A workflow run's graph and status while it goes: GET /runs/{id}/graph shows each decision as it lands, and the run
// reads working, not queued, while a runner holds it. The fake decision provider holds the second item's decision in
// flight (AGENTRUN_SMOKE_DECISION_HOLD) until the test lets it go, so "while it goes" is a state, not a race.
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Two items judged one at a time: the first answers at once, the second (FAUX_HOLD in its text) waits on the hold. */
const judged = {
  v: 2, name: "judged",
  schemas: {
    In: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "string" } } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` name a real thing?" } } },
    Out: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      {
        node: "map", label: "each", itemsPath: "items", as: "verdicts", resultPath: "verdict", maxConcurrency: 1,
        body: { node: "judge", label: "check", state: { text: "{item}" }, out: "Verdict", as: "verdict" },
      },
      { node: "code", label: "result", code: "(s) => ({ result: { count: s.verdicts.length } })" },
    ],
  },
};

test("a workflow run's graph shows each decision as it lands, and the run reads working while it goes", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_MS: "50", AGENTRUN_SMOKE_DECISION_HOLD: hold }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  const { api } = await serve(t, { fauxJev: FAUX_DECISIONS });
  assert.equal((await api("POST", "/agents", flowAgent("judged", judged))).status, 201);
  const id = (await api("POST", "/agents/judged/runs", { input: { items: ["alpha", "bravo FAUX_HOLD"] } })).body.run_id;
  t.after(() => rm(hold, { force: true }));

  // The first decision lands on the run's timeline while the second is held, so the run cannot end before the reads below.
  const decisionRows = async () => (await api("GET", `/runs/${id}/timeline`)).body.rows.filter((row) => /decision/i.test(String(row.kind ?? row.type ?? ""))).length;
  for (const end = Date.now() + 60_000; ; ) {
    if ((await decisionRows()) >= 1) break;
    assert.ok(Date.now() < end, "the first item's decision lands within a minute");
    await sleep(100);
  }
  const graph = (await api("GET", `/runs/${id}/graph`)).body;
  assert.equal(graph.run.endedAt, null, "the run is still going: its second decision is held");
  assert.equal(graph.decisions.length, 1, "the graph shows the decision that landed, before the run ends");
  assert.equal(graph.nodes["/root/steps/0"].items[0].status, "done", "the first item reads done while the second waits");
  assert.equal(graph.nodes["/root/steps/0"].items[1].status, "working", "the second item reads working");
  assert.equal(graph.run.status, "working", "the graph's run reads working while a runner holds it");
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "working", "the run reads working while a runner holds it");

  await rm(hold);
  await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  const ended = (await api("GET", `/runs/${id}/graph`)).body;
  assert.equal(ended.decisions.length, 2, "both decisions once it ends");
});
