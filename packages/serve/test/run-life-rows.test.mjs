// The store accepts state and outcome independently. These are storage cases, including pairs the runner
// would never write. A person's stop, the state a reader sees and permission to reopen are separate answers.
// Run this against the same ordinary, unpurged, non-learning runs on both databases.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runReadState } from "../dist/store-reads/runs.js";
import { RunFinal, stoppedByPerson } from "../dist/store/store.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

// state, outcome, revision kind, imported, stopped by a person, read state, can reopen
const rows = [
  ["queued", null, "agentic", false, false, "running", false],
  ["queued", null, "agentic", true, false, "running", false],
  ["queued", null, "workflow", false, false, "running", false],
  ["queued", null, "workflow", true, false, "running", false],
  ["queued", "completed", "agentic", false, false, "running", false],
  ["queued", "completed", "agentic", true, false, "running", false],
  ["queued", "completed", "workflow", false, false, "running", false],
  ["queued", "completed", "workflow", true, false, "running", false],
  ["queued", "escalated", "agentic", false, false, "running", false],
  ["queued", "escalated", "agentic", true, false, "running", false],
  ["queued", "escalated", "workflow", false, false, "running", false],
  ["queued", "escalated", "workflow", true, false, "running", false],
  ["queued", "stopped", "agentic", false, false, "running", false],
  ["queued", "stopped", "agentic", true, false, "running", false],
  ["queued", "stopped", "workflow", false, false, "running", false],
  ["queued", "stopped", "workflow", true, false, "running", false],
  ["queued", "cancelled", "agentic", false, false, "running", false],
  ["queued", "cancelled", "agentic", true, false, "running", false],
  ["queued", "cancelled", "workflow", false, false, "running", false],
  ["queued", "cancelled", "workflow", true, false, "running", false],

  ["running", null, "agentic", false, false, "running", false],
  ["running", null, "agentic", true, false, "running", false],
  ["running", null, "workflow", false, false, "running", false],
  ["running", null, "workflow", true, false, "running", false],
  ["running", "completed", "agentic", false, false, "running", false],
  ["running", "completed", "agentic", true, false, "running", false],
  ["running", "completed", "workflow", false, false, "running", false],
  ["running", "completed", "workflow", true, false, "running", false],
  ["running", "escalated", "agentic", false, false, "running", false],
  ["running", "escalated", "agentic", true, false, "running", false],
  ["running", "escalated", "workflow", false, false, "running", false],
  ["running", "escalated", "workflow", true, false, "running", false],
  ["running", "stopped", "agentic", false, false, "running", false],
  ["running", "stopped", "agentic", true, false, "running", false],
  ["running", "stopped", "workflow", false, false, "running", false],
  ["running", "stopped", "workflow", true, false, "running", false],
  ["running", "cancelled", "agentic", false, false, "running", false],
  ["running", "cancelled", "agentic", true, false, "running", false],
  ["running", "cancelled", "workflow", false, false, "running", false],
  ["running", "cancelled", "workflow", true, false, "running", false],

  ["parked", null, "agentic", false, false, "running", false],
  ["parked", null, "agentic", true, false, "running", false],
  ["parked", null, "workflow", false, false, "running", false],
  ["parked", null, "workflow", true, false, "running", false],
  ["parked", "completed", "agentic", false, false, "running", false],
  ["parked", "completed", "agentic", true, false, "running", false],
  ["parked", "completed", "workflow", false, false, "running", false],
  ["parked", "completed", "workflow", true, false, "running", false],
  ["parked", "escalated", "agentic", false, false, "running", false],
  ["parked", "escalated", "agentic", true, false, "running", false],
  ["parked", "escalated", "workflow", false, false, "running", false],
  ["parked", "escalated", "workflow", true, false, "running", false],
  ["parked", "stopped", "agentic", false, false, "running", false],
  ["parked", "stopped", "agentic", true, false, "running", false],
  ["parked", "stopped", "workflow", false, false, "running", false],
  ["parked", "stopped", "workflow", true, false, "running", false],
  ["parked", "cancelled", "agentic", false, false, "running", false],
  ["parked", "cancelled", "agentic", true, false, "running", false],
  ["parked", "cancelled", "workflow", false, false, "running", false],
  ["parked", "cancelled", "workflow", true, false, "running", false],

  ["ended", null, "agentic", false, false, "completed", true],
  ["ended", null, "agentic", true, false, "completed", false],
  ["ended", null, "workflow", false, false, "completed", false],
  ["ended", null, "workflow", true, false, "completed", false],
  ["ended", "completed", "agentic", false, false, "completed", true],
  ["ended", "completed", "agentic", true, false, "completed", false],
  ["ended", "completed", "workflow", false, false, "completed", false],
  ["ended", "completed", "workflow", true, false, "completed", false],
  ["ended", "escalated", "agentic", false, false, "escalated", true],
  ["ended", "escalated", "agentic", true, false, "escalated", false],
  ["ended", "escalated", "workflow", false, false, "escalated", false],
  ["ended", "escalated", "workflow", true, false, "escalated", false],
  ["ended", "stopped", "agentic", false, false, "completed", true],
  ["ended", "stopped", "agentic", true, false, "completed", false],
  ["ended", "stopped", "workflow", false, false, "completed", false],
  ["ended", "stopped", "workflow", true, false, "completed", false],
  ["ended", "cancelled", "agentic", false, false, "completed", true],
  ["ended", "cancelled", "agentic", true, false, "completed", false],
  ["ended", "cancelled", "workflow", false, false, "completed", false],
  ["ended", "cancelled", "workflow", true, false, "completed", false],

  ["stopped", null, "agentic", false, false, "stopped", false],
  ["stopped", null, "agentic", true, false, "stopped", false],
  ["stopped", null, "workflow", false, false, "stopped", false],
  ["stopped", null, "workflow", true, false, "stopped", false],
  ["stopped", "completed", "agentic", false, false, "stopped", false],
  ["stopped", "completed", "agentic", true, false, "stopped", false],
  ["stopped", "completed", "workflow", false, false, "stopped", false],
  ["stopped", "completed", "workflow", true, false, "stopped", false],
  ["stopped", "escalated", "agentic", false, false, "stopped", false],
  ["stopped", "escalated", "agentic", true, false, "stopped", false],
  ["stopped", "escalated", "workflow", false, false, "stopped", false],
  ["stopped", "escalated", "workflow", true, false, "stopped", false],
  ["stopped", "stopped", "agentic", false, true, "running", true],
  ["stopped", "stopped", "agentic", true, false, "stopped", false],
  ["stopped", "stopped", "workflow", false, false, "stopped", false],
  ["stopped", "stopped", "workflow", true, false, "stopped", false],
  ["stopped", "cancelled", "agentic", false, false, "stopped", false],
  ["stopped", "cancelled", "agentic", true, false, "stopped", false],
  ["stopped", "cancelled", "workflow", false, false, "stopped", false],
  ["stopped", "cancelled", "workflow", true, false, "stopped", false],

  ["failed", null, "agentic", false, false, "failed", false],
  ["failed", null, "agentic", true, false, "failed", false],
  ["failed", null, "workflow", false, false, "failed", false],
  ["failed", null, "workflow", true, false, "failed", false],
  ["failed", "completed", "agentic", false, false, "failed", false],
  ["failed", "completed", "agentic", true, false, "failed", false],
  ["failed", "completed", "workflow", false, false, "failed", false],
  ["failed", "completed", "workflow", true, false, "failed", false],
  ["failed", "escalated", "agentic", false, false, "failed", false],
  ["failed", "escalated", "agentic", true, false, "failed", false],
  ["failed", "escalated", "workflow", false, false, "failed", false],
  ["failed", "escalated", "workflow", true, false, "failed", false],
  ["failed", "stopped", "agentic", false, false, "failed", false],
  ["failed", "stopped", "agentic", true, false, "failed", false],
  ["failed", "stopped", "workflow", false, false, "failed", false],
  ["failed", "stopped", "workflow", true, false, "failed", false],
  ["failed", "cancelled", "agentic", false, false, "failed", false],
  ["failed", "cancelled", "agentic", true, false, "failed", false],
  ["failed", "cancelled", "workflow", false, false, "failed", false],
  ["failed", "cancelled", "workflow", true, false, "failed", false],
];

const cases = rows.map(([state, outcome, kind, imported, person, read, reopen]) => ({
  id: [state, outcome ?? "null", kind, imported ? "imported" : "local"].join("-"),
  state, outcome, kind, imported, person, read, reopen,
}));

test("run life covers every stored state, outcome, revision kind and origin exactly once", () => {
  const ids = new Set(cases.map(({ id }) => id));
  assert.equal(cases.length, 120);
  for (const state of ["queued", "running", "parked", "ended", "stopped", "failed"]) {
    for (const outcome of ["null", "completed", "escalated", "stopped", "cancelled"]) {
      for (const kind of ["agentic", "workflow"]) {
        for (const origin of ["local", "imported"]) {
          const id = [state, outcome, kind, origin].join("-");
          assert.ok(ids.has(id), id);
        }
      }
    }
  }
});

async function seed(store, file) {
  await agentWithRevision(store, "agent", "agentic");
  await store.agents.addRevision({ agentId: "agent", id: "workflow", kind: "workflow", body: { workflow: { name: "w", nodes: [] } } });
  const db = await raw(file);
  try {
    const values = cases.map(({ id, state, outcome, kind, imported }) => [
      id, kind, state, outcome, imported ? JSON.stringify({ source: "claude-code", session: id }) : null, T0,
    ]);
    const insert = "INSERT INTO runs (id, agent_id, revision_id, state, outcome, imported_from, started_at)";
    const slots = values.map(() => "(?, 'agent', ?, ?, ?, ?, ?)").join(", ");
    const { changes } = await db.run(`${insert} VALUES ${slots}`, ...values.flat());
    assert.equal(changes, 120, "all combinations are storable");
  } finally {
    await db.close();
  }
}

test("run life reads each stored row and reopens only the six eligible local turns", async (t) => {
  const { store, file } = await storeOn(t);
  await seed(store, file);
  for (const { id, state, outcome, kind, imported, person, read, reopen } of cases) {
    const row = await store.runs.get(id);
    assert.deepEqual([row.state, row.outcome, row.revisionId, row.importedFrom !== null], [state, outcome, kind, imported], id);
    assert.equal(stoppedByPerson(row, kind), person, `${id} person stop`);
    assert.equal(runReadState(row, kind), read, `${id} read state`);

    const message = { kind: "steer", body: { text: "Continue." } };
    const attempt = store.runs.reopen(id, message);
    if (reopen) {
      const command = await attempt;
      assert.equal(command.takenAt, null, id);
      const after = await store.runs.get(id);
      assert.deepEqual([after.state, after.outcome, after.runner], ["running", null, null], id);
      assert.deepEqual((await store.commands(id, 0)).map((item) => item.body), [message.body], id);
    } else {
      await assert.rejects(attempt, RunFinal, `${id} must refuse reopen`);
      assert.deepEqual(await store.runs.get(id), row, id);
      assert.deepEqual(await store.commands(id, 0), [], id);
    }
  }
});
