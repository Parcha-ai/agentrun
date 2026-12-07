// What a workflow run's page says it waits on while a decision is asked: the decision, by where the run asks it, so a
// reader names it by its node's label in the run's graph. Never its receipt id, a sha256 the booking names it by. The
// fake decision provider holds the second item's decision in flight (AGENTRUN_SMOKE_DECISION_HOLD) until the test lets
// it go.
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A sha256 in hex, anywhere in a text: what a decision's receipt id is. */
const HASH = /[0-9a-f]{64}/;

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

test("a decision in flight is named by where the run asks it, which the run's graph labels, never by its receipt id", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_MS: "50", AGENTRUN_SMOKE_DECISION_HOLD: hold }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  const { api } = await serve(t, { fauxJev: FAUX_DECISIONS });
  assert.equal((await api("POST", "/agents", flowAgent("judged", judged))).status, 201);
  const id = (await api("POST", "/agents/judged/runs", { input: { items: ["alpha", "bravo FAUX_HOLD"] } })).body.run_id;
  t.after(() => rm(hold, { force: true }));

  // The second item's decision is held: the first has landed, and the page lists the second as in flight.
  let page;
  for (const end = Date.now() + 60_000; ; ) {
    page = (await api("GET", `/runs/${id}/timeline`)).body;
    const landed = page.rows.filter((row) => row.kind === "decision").length;
    if (landed >= 1 && (page.in_flight ?? []).length >= 1) break;
    assert.ok(Date.now() < end, `the first decision lands and the second is held within a minute: ${JSON.stringify({ landed, in_flight: page.in_flight })}`);
    await sleep(100);
  }
  assert.doesNotMatch(JSON.stringify(page.in_flight), HASH, "no receipt id in what the run waits on");
  const deciding = page.in_flight.filter((f) => f.kind === "model");
  assert.equal(deciding.length, 1, `one decision in flight: ${JSON.stringify(page.in_flight)}`);
  assert.equal(deciding[0].name, "decision", "a decision's request names no model: it is a decision");
  assert.equal(deciding[0].execution_path, "/root/steps/0/items/1/body", "asked for the second item of the map");
  assert.ok(Date.parse(deciding[0].started_at) > 0, `from when it was sent: ${deciding[0].started_at}`);

  // The run's graph names the node that path runs: its label is what a reader shows.
  const graph = (await api("GET", `/runs/${id}/graph`)).body;
  assert.equal(graph.graph.nodes.find((n) => n.path === "/root/steps/0/body")?.label, "check");

  await rm(hold);
  await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual((await api("GET", `/runs/${id}/timeline`)).body.in_flight, [], "nothing in flight once the run is over");
});

/** A value this server keeps secret (a secret-named setting's), and a route whose branch it names: the branch's name is in
 *  the execution path of every decision asked inside it. */
const HELD_BRANCH = "route-branch-held-7f3c9a";
const routed = {
  v: 2, name: "routed",
  schemas: {
    In: { type: "object", required: ["pick", "text"], properties: { pick: { type: "string" }, text: { type: "string" } } },
    Verdict: judged.schemas.Verdict,
    Out: judged.schemas.Out,
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      {
        // By value, so no model is asked which: `pick` names "open", anything else takes the secret's branch.
        node: "route", label: "which", valuePath: "pick", otherwise: HELD_BRANCH,
        branches: Object.fromEntries(["open", HELD_BRANCH].map((name) => [name, { body: { node: "judge", label: `check ${name === "open" ? "open" : "held"}`, state: { text: "{text}" }, out: "Verdict", as: "verdict" } }])),
      },
      { node: "code", label: "result", code: "(s) => ({ result: { count: 1 } })" },
    ],
  },
};

test("a decision in flight inside a branch a secret names is not placed: the page never sends the secret", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_MS: "50", AGENTRUN_SMOKE_DECISION_HOLD: hold, ROUTE_BRANCH_SECRET: HELD_BRANCH }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  const { api } = await serve(t, { fauxJev: FAUX_DECISIONS });
  assert.equal((await api("POST", "/agents", flowAgent("routed", routed))).status, 201);
  const start = async (pick) => (await api("POST", "/agents/routed/runs", { input: { pick, text: "FAUX_HOLD" } })).body.run_id;
  const open = await start("open");
  const secret = await start("elsewhere");
  t.after(() => rm(hold, { force: true }));

  /** Run `id`'s page once its one decision is in flight, held. */
  const deciding = async (id) => {
    for (const end = Date.now() + 60_000; ; ) {
      const page = (await api("GET", `/runs/${id}/timeline`)).body;
      const asked = (page.in_flight ?? []).filter((f) => f.kind === "model");
      if (asked.length >= 1) return { page, asked };
      assert.ok(Date.now() < end, `run ${id}'s decision is held within a minute: ${JSON.stringify(page.in_flight)}`);
      await sleep(100);
    }
  };
  // Beside it, the same decision in a branch of a plain name is placed: the run's saved progress places a route's branch.
  const plain = await deciding(open);
  assert.deepEqual(plain.asked.map((f) => [f.name, f.execution_path]), [["decision", "/root/steps/0/branches/open/body"]]);
  // In the secret's branch it is a decision, at no place the page could send.
  const cut = await deciding(secret);
  assert.deepEqual(cut.asked.map((f) => [f.name, f.execution_path]), [["decision", undefined]], `no place for a decision the cut would change: ${JSON.stringify(cut.asked)}`);
  assert.ok(!JSON.stringify(cut.page).includes(HELD_BRANCH), "the secret is nowhere on the page");

  await rm(hold);
  for (const id of [open, secret]) await follow(api, id, ["completed"], { deadlineMs: 60_000 });
});
