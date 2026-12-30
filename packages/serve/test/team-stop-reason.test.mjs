import assert from "node:assert/strict";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { openapiDocument } from "../dist/openapi.js";
import { openStore } from "../dist/store/index.js";
import { endTeam } from "../dist/team-stop.js";
import { startRowId } from "../dist/team.js";
import { Triggers } from "../dist/triggers.js";
import { agentWithRevision } from "./store-helpers.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { scratch } from "./support.mjs";

const lead = "run-lead";
const id = startRowId(lead, "stock");
const archived = { at: "2026-11-18T10:00:00Z", reason: "agent_archived", detail: "The agent is archived." };
const stoppedAt = Date.parse(archived.at) + 1000;

async function start(t) {
  await serverStoreOnTarget();
  const store = await openStore({ dataDir: await scratch(t) });
  t.after(() => store.close());
  await agentWithRevision(store, "worker");
  const nextAt = Date.now() + 60_000;
  await store.triggers.create({
    id, name: "stock", agentId: "worker", enabled: true, nextAt, catchupWindowS: 0,
    source: { kind: "schedule", at: new Date(nextAt).toISOString() },
    target: { kind: "start_run", agent_id: "worker", input: { content: "Count stock." }, team: { lead, name: "stock", revision_id: "rev-1" } },
  });
  return store;
}

test("stopping a team twice keeps the archive that prevented a worker's start", async (t) => {
  const store = await start(t);
  await store.agents.archive("worker", true, archived);
  for (const now of [stoppedAt, stoppedAt + 1000]) {
    await endTeam(store, lead, now);
    const { disabled } = await store.triggers.get(id);
    assert.equal(disabled.reason, "team_stopped");
    assert.deepEqual(disabled.before, archived);
  }
});

test("a start still on when the team stops has no earlier reason", async (t) => {
  const store = await start(t);
  await endTeam(store, lead, stoppedAt);
  const row = await store.triggers.get(id);
  assert.equal(row.enabled, false);
  assert.equal(row.nextAt, null);
  assert.equal(row.disabled.reason, "team_stopped");
  assert.equal("before" in row.disabled, false);
});

test("unarchiving the agent cannot restart a worker whose team stopped", async (t) => {
  const store = await start(t);
  await store.agents.archive("worker", true, archived);
  await endTeam(store, lead, stoppedAt);
  const triggers = new Triggers({ store, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => triggers.close());
  assert.deepEqual(await triggers.agentUnarchived("worker", () => true), []);
  const row = await store.triggers.get(id);
  assert.equal(row.enabled, false);
  assert.equal(row.nextAt, null);
  assert.equal(row.disabled.reason, "team_stopped");
});

test("GET /triggers accepts a team stop with or without an earlier reason", () => {
  const reply = openapiDocument(() => undefined).paths["/triggers"].get.responses[200].content["application/json"].schema;
  const valid = new Ajv2020({ validateFormats: false }).compile(reply.properties.triggers.items.properties.disabled);
  const stop = { at: new Date(stoppedAt).toISOString(), reason: "team_stopped", detail: "Its lead stopped it." };
  assert.ok(valid(stop));
  assert.ok(valid({ ...stop, before: archived }));
  assert.ok(valid({ ...stop, before: { at: archived.at, reason: "turned_off_by_person" } }));
  assert.ok(!valid({ ...stop, before: stop }));
});
