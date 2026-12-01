// A claim's envelope and its seal-backed calls (design T3, T7): the server opens a claim's own material for the runner that
// holds it, and nothing of another tenant's. Two agents' runs each hold their own canaries sealed in their launch (a model
// key, a tool key, an MCP credential). A's envelope, its redaction set and every Held answer under A's token hold none of
// B's, though the store's whole secret set (what a runner on the store holds for its redaction today) holds both. A sealed
// write under A's token reaches A's rows alone. On SQLite, and on Postgres with AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { apiOver } from "./runner-api-support.mjs";
import { stores } from "./runner-support.mjs";

const { sealRunLaunch, openRunLaunch } = await import("../dist/store/seal.js");
const { storeSecrets } = await import("../dist/runner/store-secrets.js");

const canaries = (who) => ({ model: `sk-canary-model-${who}-${"m".repeat(24)}`, tool: `canary-tool-${who}-${"t".repeat(24)}`, mcp: `Bearer canary-mcp-${who}-${"c".repeat(24)}` });
const launchBody = { input: { content: "Hello." }, place: { mode: "runner" }, title: "Hello." };

async function twoTenants(t) {
  const { server } = await stores({ runners: 0 });
  const sealKey = randomBytes(32);
  await server.agents.create({ id: "agent-2", name: "Agent two" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer." } });
  const A = canaries("a");
  const B = canaries("b");
  const sealedFor = (runId, c) => sealRunLaunch(sealKey, runId, { model: { key: c.model, origin: "https://gateway.example" }, keys: { MONID_API_KEY: c.tool }, mcp: { docs: { headers: { authorization: c.mcp }, origin: "https://mcp.example" } } });
  await server.runs.create({ id: "run-a", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody, sealed: sealedFor("run-a", A) });
  await server.runs.create({ id: "run-b", agentId: "agent-2", revisionId: "rev-2" }, { body: launchBody, sealed: sealedFor("run-b", B) });
  const { call } = await apiOver(t, server, { opens: { sealKey, env: { AGENT_MODEL_BASE_URL: "https://gateway.example/v1" }, data: "/nonexistent" } });
  const answer = await call("POST", "/v2/runner/claims:wait", { body: { free: 2 } });
  const byRun = Object.fromEntries(answer.body.claims.map((one) => [one.claim.runId, { token: one.token, epoch: one.claim.epoch }]));
  return { server, sealKey, call, byRun, A, B };
}

const holdsAny = (value, c) => Object.values(c).filter((secret) => JSON.stringify(value).includes(secret.replace(/^Bearer /, "")));

test("T3: a claim's envelope, its redaction set and its Held answers hold its own run's sealed material and none of another tenant's, though the store's whole secret set holds both", async (t) => {
  const { server, sealKey, call, byRun, A, B } = await twoTenants(t);
  // What a runner on the store holds for its redaction today: every tenant's sealed secrets.
  const everyTenant = await storeSecrets(server, sealKey);
  assert.ok(holdsAny(everyTenant, B).length > 0, "the store's whole set holds B's canaries (the runner's redaction set before this design)");
  const envelope = await call("POST", "/v2/runner/claims/run-a/envelope", { ...byRun["run-a"] });
  assert.equal(envelope.status, 200, JSON.stringify(envelope.body));
  assert.deepEqual(holdsAny(envelope.body, B), [], "A's envelope holds none of B's canaries");
  assert.equal(envelope.body.envelope.keyed, true, "A's own model key opened for A");
  const modelKey = await call("POST", "/v2/runner/claims/run-a/held/runModelKey", { ...byRun["run-a"], body: { args: [] } });
  assert.equal(modelKey.status, 200, JSON.stringify(modelKey.body));
  assert.equal(modelKey.body.answer.key, A.model, "A's Held answers A's own model key");
  assert.deepEqual(holdsAny(modelKey.body, B), []);
  // B's material is never reached under A's token: its run's routes refuse it.
  assert.equal((await call("POST", "/v2/runner/claims/run-b/envelope", { ...byRun["run-a"] })).status, 409);
  assert.equal((await call("POST", "/v2/runner/claims/run-b/held/runModelKey", { ...byRun["run-a"], body: { args: [] } })).status, 409);
  // A Held call the server does not serve is refused, never answered with a handle.
  const plan = await call("POST", "/v2/runner/claims/run-a/held/plan", { ...byRun["run-a"], body: { args: [] } });
  assert.deepEqual([plan.status, plan.body.error.code], [403, "claim_scope"]);
});

test("T7: a sealed write under a claim's token reaches its own run's rows alone: a hand-on of another run's launch is answered with nothing, and of its own with its own launch sealed for the hand", async (t) => {
  const { server, sealKey, call, byRun, B } = await twoTenants(t);
  const own = await call("POST", "/v2/runner/claims/run-a/held/handOn", { ...byRun["run-a"], body: { args: ["run-a", "child-1", true] } });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.answer.$, "bytes", "its own launch, sealed again for the hand");
  const crossed = await call("POST", "/v2/runner/claims/run-a/held/handOn", { ...byRun["run-a"], body: { args: ["run-b", "child-1", true] } });
  assert.equal(crossed.status, 200);
  assert.deepEqual(crossed.body.answer, { $: "u" }, "B's launch is never sealed for A's hand");
  // B's own launch is still B's alone, unchanged.
  const launch = await server.runs.launch("run-b");
  assert.equal(openRunLaunch(sealKey, "run-b", launch.sealed).model.key, B.model);
});
