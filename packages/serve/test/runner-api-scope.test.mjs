// A run's store calls through the runner API (claim-scope.ts, the one table the run's fd 4 channel reads too): a call is
// made under a claim's token and checked against that claim's run, claim or agent. A call aimed at another run, claim or
// agent is refused, as is any call the table does not name, and a refused call is counted. The journal routes reach the
// claim's own journal alone. On SQLite, and on Postgres with AGENTRUN_TEST_PG_URL (npm run test:pg).
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiOver } from "./runner-api-support.mjs";
import { queue, stores } from "./runner-support.mjs";

/** Two runs of two agents, each claimed through the API: their claims and tokens. */
async function twoAgents(t) {
  const { server } = await stores({ runners: 0 });
  await server.agents.create({ id: "agent-2", name: "Agent two" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer." } });
  const { call, api } = await apiOver(t, server);
  await queue(server, "mine");
  await server.runs.create({ id: "theirs", agentId: "agent-2", revisionId: "rev-2" });
  const answer = await call("POST", "/v2/runner/claims:wait", { body: { free: 2 } });
  const byRun = Object.fromEntries(answer.body.claims.map((one) => [one.claim.runId, { ...one.claim, token: one.token, run: one.run }]));
  assert.deepEqual(Object.keys(byRun).sort(), ["mine", "theirs"]);
  const as = (runId) => ({ token: byRun[runId].token, epoch: byRun[runId].epoch });
  const store = (runId, method, args) => call("POST", `/v2/runner/claims/${runId}/store/${method}`, { ...as(runId), body: { args } });
  return { server, call, api, byRun, as, store };
}

test("a claim's store call reaches its own run, claim and agent, and is refused for another run's, another claim's or another agent's, or for a call the claim's scope does not name; each refusal is counted", async (t) => {
  const { byRun, store, api } = await twoAgents(t);
  assert.deepEqual(byRun.mine.run, { agentId: "agent-1", revisionId: "rev-1" }, "the claim names its run's agent and revision");
  const passes = [
    ["runs.get", ["mine"]],
    ["agents.get", ["agent-1"]],
    ["agents.revision", ["rev-1"]],
    ["runs.list", [{ agentId: "agent-1" }]],
    ["settings.get", ["tool-settings"]],
    ["commands", ["mine", 0]],
    ["runs.workspace", ["mine"]],
  ];
  for (const [method, args] of passes) {
    const answer = await store("mine", method, args);
    assert.equal(answer.status, 200, `${method}(${JSON.stringify(args)}): ${JSON.stringify(answer.body)}`);
  }
  assert.equal((await store("mine", "runs.get", ["mine"])).body.answer.agentId, "agent-1");
  // The store's own refusal of an allowed call (this run has no launch record) reaches the runner as the store's error.
  const noLaunch = await store("mine", "runs.launch", ["mine"]);
  assert.deepEqual([noLaunch.status, noLaunch.body.error.code], [422, "store_error"]);
  assert.match(noLaunch.body.error.message, /has no launch record/);
  const refused = [
    ["runs.get", ["theirs"], "another run's row"],
    ["runs.launch", ["theirs"], "another run's launch"],
    ["commands", ["theirs", 0], "another run's commands"],
    ["agents.get", ["agent-2"], "another agent"],
    ["agents.revision", ["rev-2"], "another agent's revision, by its id"],
    ["runs.list", [{ agentId: "agent-2" }], "another agent's runs"],
    ["runs.list", [{}], "every agent's runs"],
    ["runs.update", [{ runId: "theirs", epoch: byRun.theirs.epoch }, { summary: "x" }], "another claim's write"],
    ["settings.get", ["archil.run.theirs"], "another run's setting"],
    ["readJournal", ["theirs", "scanEntries", [{}, 10, null]], "another run's journal"],
    ["sealedSecrets.all", [], "every tenant's sealed rows: no claim's call"],
    ["runs.claimMany", ["runner-1", 5], "a claim of more runs: no claim's call"],
  ];
  for (const [method, args, what] of refused) {
    const answer = await store("mine", method, args);
    assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.error.code, "claim_scope");
  }
  assert.equal(api.refusals.get("claim_scope"), refused.length);
  // Their own calls still pass for the other claim, under its own token.
  assert.equal((await store("theirs", "agents.get", ["agent-2"])).status, 200);
});

test("a claim's journal routes reach its own run's journal: what one claim commits, the other claim's journal does not hold", async (t) => {
  const { call, as } = await twoAgents(t);
  const minted = await call("POST", "/v2/runner/claims/mine/journal:mintId", { ...as("mine") });
  assert.equal(minted.status, 200);
  const committed = await call("POST", "/v2/runner/claims/mine/journal:commit", { ...as("mine"), body: { staged: [], batches: [[{ type: "conversation", value: { id: minted.body.id } }]] } });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(committed.body.result.stored, 1);
  const read = (runId) => call("POST", `/v2/runner/claims/${runId}/journal:read`, { ...as(runId), body: { method: "scanConversations", args: [{}, 10, { $: "u" }] } });
  assert.deepEqual((await read("mine")).body.answer.items.map((one) => one.id), [minted.body.id]);
  assert.deepEqual((await read("theirs")).body.answer.items, []);
  // A journal of the other run is not reached through this claim's token.
  const crossed = await call("POST", "/v2/runner/claims/theirs/journal:commit", { ...as("mine"), body: { staged: [], batches: [[{ type: "conversation", value: { id: minted.body.id + 1 } }]] } });
  assert.equal(crossed.status, 409);
  const unknown = await call("POST", "/v2/runner/claims/mine/journal:read", { ...as("mine"), body: { method: "commit", args: [] } });
  assert.equal(unknown.status, 403, "a journal read that is no read is refused");
});

test("a staged run patch goes with its commit, in that commit's transaction: the run's end lands with the entry it names", async (t) => {
  const { server, call, as } = await twoAgents(t);
  const root = (await call("POST", "/v2/runner/claims/mine/journal:mintId", { ...as("mine") })).body.id;
  const entry = (await call("POST", "/v2/runner/claims/mine/journal:mintId", { ...as("mine") })).body.id;
  const committed = await call("POST", "/v2/runner/claims/mine/journal:commit", { ...as("mine"), body: { staged: [{ run: { state: "ended", summary: "done" }, effect: entry }], batches: [[{ type: "conversation", value: { id: root } }, { type: "entry", value: { id: entry, conversationId: root, kind: "message" } }]] } });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const row = await server.runs.get("mine");
  assert.deepEqual([row.state, row.summary, row.runner], ["ended", "done", null]);
  // Its claim ended with the run: the token holds nothing more.
  assert.equal((await call("POST", "/v2/runner/claims/mine/journal:mintId", { ...as("mine") })).status, 409);
});
