// Learning reads and owner replays over fixed learning saves, with no runner to claim a reservation.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { promotionsOf } from "../dist/learn/promote.js";
import { putLearning } from "./learn-support.mjs";
import { putPromotions } from "./learned-workflow-seed-support.mjs";
import { answerFlow, call, cookieOf, serve, withEnv } from "./support.mjs";

const secret = "synthetic-learning-fixture-value";
const file = "workflows/answer/workflow.json";
const flow = answerFlow();
flow.schemas.In = { type: "object", required: ["content"], properties: { content: { type: "string" } } };
const text = JSON.stringify(flow);
const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
const root = "/v2/agents/source/learning";
const revisions = root + "/workflows/answer/revisions";
const replays = revisions + "/" + digest + "/replays";

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
  withEnv(t, { LEARNING_TEST_SECRET: secret }, ["AGENTRUN_TEST_FAUX_CALLS", "TYPESAFE_API_KEY", "OPENROUTER_API_KEY",
    "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG"]);
  const password = randomUUID();
  const logs = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (chunk, ...args) => {
    logs.push(String(chunk));
    return write(chunk, ...args);
  });
  const { store, port, token } = await serve(t, { accounts: true, openSetup: true, learning: "on", runner: false, log: (line) => logs.push(line) });
  const clean = (value) => {
    const sent = JSON.stringify(value);
    for (const word of [secret, password, token]) assert.ok(!sent.includes(word), "a fixture secret escaped");
  };
  t.after(() => clean(logs));
  const headers = { origin: "http://127.0.0.1:" + port, "content-type": "application/json", "x-request-id": "learning-contract" };
  const setup = await call(port, { method: "POST", path: "/v2/setup", headers, body: { password } });
  clean(setup);
  assert.equal(setup.status, 201);
  const owner = { cookie: cookieOf(setup) };
  async function request(path, status, body, auth = owner, method = body === undefined ? "GET" : "POST") {
    const reply = await call(port, { method, path, headers: { ...headers, ...auth }, body });
    clean(reply);
    assert.equal(reply.status, status, reply.text);
    return reply;
  }

  await store.agents.create({ id: "source", name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: [], learning: true } });
  async function ended(id, patch, proposal) {
    const body = { input: { content: "Question " + id }, title: id, place: { mode: "runner" } };
    await store.runs.create({ id, agentId: "source", revisionId: "rev-1" }, { body });
    await store.runs.update(await store.claim(id, "runner-a", { leaseMs: 60_000 }), { state: "ended", metrics: { path: "agent" }, ...patch },
      proposal && { also: [{ table: "learning_proposals", row: { turn: {}, proposal } }] });
    t.mock.timers.tick(1000);
  }
  await ended("priced", { costUsd: 0.12 }, { state: "dropped", reason: "empty", detail: "nothing to keep",
    answered_at: new Date().toISOString(), job_cost_usd: 0.1, look_back_usd: 0.02 });
  await ended("unknown", { costUsd: null });
  await ended("bounded", { costUsd: 0.03, costUpperBound: true });
  await ended("zero", { costUsd: 0 });
  await putLearning(store, "source", { [file]: text + "\n" }, { runId: "priced" });
  const commit = await putLearning(store, "source", {
    [file]: text,
    "workflows/answer/README.md": "---\nname: answer\ndescription: Answers a question as a number; use when the person asks for the answer\n---\n",
  }, { runId: "zero", reason: "saved " + secret });
  const records = async () => [await promotionsOf(store.learning, "source"), (await store.runs.list({ agentId: "source" })).map((row) => row.id).sort()];
  async function refused(status, body, path = replays, auth) {
    const before = await records();
    const reply = await request(path, status, body, auth);
    assert.deepEqual(await records(), before, "no reservation or new run");
    return reply;
  }
  return { store, request, commit, token, refused };
}

test("cost pages keep the whole bill and CSV distinguishes unknown, bounded and zero", async (t) => {
  const { request } = await fixture(t);
  const full = await request(root + "/cost", 200);
  const { total_runs, unknown_cost_runs, bill } = full.json;
  assert.deepEqual([total_runs, unknown_cost_runs, bill.booked_usd, bill.learning_usd, bill.withheld], [4, 2, 0.12, 0.02, 2]);
  const page = await request(root + "/cost?limit=1", 200);
  assert.equal(page.text, JSON.stringify({ ...full.json, runs: full.json.runs.slice(-1) }));
  const csv = await request(root + "/cost?format=csv", 200);
  assert.equal(csv.headers["content-type"], "text/csv; charset=utf-8");
  assert.equal(csv.headers["content-disposition"], 'attachment; filename="source-cost-per-run.csv"');
  assert.equal(csv.headers["cache-control"], "no-store");
  assert.equal(csv.headers["x-content-type-options"], "nosniff");
  assert.equal(csv.text, [
    "n,run_id,started_at,path,workflow,digest,audited,cost_usd,cost_upper_bound,learning_usd,total_usd",
    "1,priced,2026-01-01T00:00:00.000Z,agent,,,false,0.1,false,0.02,0.12",
    "2,unknown,2026-01-01T00:00:01.000Z,agent,,,false,,false,0,",
    "3,bounded,2026-01-01T00:00:02.000Z,agent,,,false,,true,0,",
    "4,zero,2026-01-01T00:00:03.000Z,agent,,,false,0,false,0,0",
    "",
  ].join("\r\n"));
});

test("log and workflow revisions cut secrets and the file carries its own ETag", async (t) => {
  const { request, commit } = await fixture(t);
  const log = (await request(root + "/log?limit=1", 200)).json;
  assert.deepEqual(log.items.map((item) => [item.commit, item.reason]), [[commit, "saved [redacted]"]]);
  assert.equal(log.total, 2);
  const page = (await request(revisions + "?limit=1", 200)).json;
  assert.deepEqual([page.total, page.truncated], [2, false]);
  assert.deepEqual(page.revisions.map((item) => [item.commit, item.digest, item.text, item.reason]), [[commit, digest, text, "saved [redacted]"]]);
  const read = await request(root + "/files/" + encodeURIComponent(file), 200);
  assert.equal(read.text, text);
  assert.equal(read.headers.etag, '"98c6c1412eeeaecc42ab875af69f51d72b6f58b3"');
  assert.equal(read.headers["content-security-policy"], "sandbox");
  assert.equal(read.headers["x-content-type-options"], "nosniff");
});

test("replay refusals leave no reservation and read the current gateway setting", async (t) => {
  const { request, store, token, refused } = await fixture(t);
  const bad = replays.replace(digest, "%ZZ");
  await refused(401, {}, replays, {});
  await refused(403, {}, replays, { authorization: "Bearer " + token });
  await refused(422, { extra: true }, bad);
  assert.match((await refused(400, { inputs: 0 }, bad)).json.error.message, /^inputs is "held"/);
  const malformed = '{"error":{"code":"bad_request","message":"the path is not percent-encoded right","retryable":false,"request_id":"learning-contract"}}';
  assert.equal((await refused(400, {}, bad)).text, malformed);
  assert.equal((await request(bad + "/missing", 400)).text, malformed);
  await request(bad.replace("source", "missing") + "/missing", 404);
  await refused(404, {}, replays.replace("answer", "missing"));
  await store.agents.archive("source", true);
  assert.equal((await refused(409, { extra: true }, bad)).json.error.code, "agent_not_runnable");
  await store.agents.archive("source", false);
  const gateway = { base_url: "http://127.0.0.1:9", api_key: null, models: { default: "gpt-6-luna" } };
  await request("/v2/settings/model-gateway", 200, gateway, undefined, "PUT");
  assert.equal((await refused(409, {})).json.error.code, "not_continuable");
  assert.equal((await refused(400, {}, bad)).text, malformed);
});

for (const inputs of ["held", 1]) test("replay reservations and reads on " + inputs + " inputs", async (t) => {
  const { store, request, commit, refused } = await fixture(t);
  const held = ["priced", "zero"];
  const record = { workflow: "answer", digest, at: new Date().toISOString(), decided: "hold", reason: "held " + secret,
    inputs: held, commit, runs: ["first", "second"], replay_id: "prior", check: { compile_after: 2, agree_min: 0.8, alone_min: 0.7,
      attempt: 1, n: 2, agreed: 1, agent_agreed: 2, alone: 2, of: held, cost_usd: 0.01, outcomes: { answered: 2, handed_back: 0, failed: 0, skipped_write: 0 } } };
  await putPromotions(store, "source", [record]);
  const prior = await request(replays + "/prior", 200);
  assert.equal(prior.text, JSON.stringify({ replay: "prior", workflow: "answer", digest, status: "done", inputs: 2,
    outcomes: record.check.outcomes, score: { n: 2, agree: 1, agent_acc: 1, wf_acc: 0.5, delta: -0.5, handed_back: 0 },
    cost_usd: 0.01, decided: "hold", reason: "held [redacted]" }));
  const start = await request(replays, 202, inputs === "held" ? {} : { inputs });
  assert.equal(start.json.inputs, inputs === "held" ? 2 : 1);
  assert.equal(start.headers.location, replays + "/" + start.json.replay);
  const reserved = (await promotionsOf(store.learning, "source")).at(-1);
  assert.deepEqual([reserved.replay_id, reserved.decided, reserved.inputs], [start.json.replay, "replaying", inputs === "held" ? held : ["zero"]]);
  assert.equal(reserved.runs.length, start.json.inputs);
  const running = await request(start.headers.location, 200);
  assert.equal(running.text, JSON.stringify({ replay: start.json.replay, workflow: "answer", digest, status: "running", inputs: start.json.inputs,
    outcomes: { answered: 0, handed_back: 0, failed: 0, skipped_write: 0 },
    score: { n: 0, agree: 0, agent_acc: 0, wf_acc: 0, delta: 0, handed_back: 0 }, cost_usd: null }));
  assert.equal((await refused(409, {})).json.error.code, "replay_conflict");
});
