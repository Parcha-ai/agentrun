import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_KEYS } from "../dist/model.js";
import { openStore } from "../dist/store/index.js";
import { saveSignIn } from "../dist/sign-ins-store.js";
import { randomBytes } from "node:crypto";
import { call, serve, serverLog, withEnv } from "./support.mjs";
import { checkedOf, landWorkflows, putPromotions } from "./learned-workflow-seed-support.mjs";

const modelKey = "synthetic-openai-learning-value";
const pointer = "ctx/synthetic-learning-browser";
const base = "/agents/read/learning";

async function fixture(t) {
  const seal = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64"), AGENT_MODEL: "openai/gpt-6.1-terra" }, ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_ARCHIL_S3_URL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_BASE_URL",
    "AGENT_MODEL_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", ...MODEL_KEYS.map((key) => key.field)]);
  const log = serverLog(t);
  const reads = { placement: 0, refuseAudit: false, refused: 0 };
  const server = await serve(t, { runner: false, harnesses: false, faux: undefined, openStore: async (options) => {
    const store = await openStore(options);
    const get = store.settings.get.bind(store.settings);
    store.settings.get = (key) => {
      if (key === "archil") reads.placement++;
      return get(key);
    };
    const records = store.learning.records.bind(store.learning);
    store.learning.records = async (id, kind, ...rest) => {
      if (reads.refuseAudit && kind === "audit") {
        reads.refused++;
        throw new Error("audit unavailable");
      }
      return records(id, kind, ...rest);
    };
    return store;
  } });
  const { port, token, store } = server;
  const clean = (text) => {
    for (const value of [modelKey, pointer]) assert.equal(text.includes(value), false, "a private value escaped");
  };
  t.after(() => clean(log.text()));
  const read = async (path, status = 200) => {
    const got = await call(port, { path: "/v2" + path, headers: { authorization: "Bearer " + token, "x-request-id": "learn" } });
    clean(got.text + JSON.stringify(got.headers));
    assert.equal(got.status, status, path + " " + got.text.slice(0, 200));
    assert.equal(got.headers["cache-control"], "no-store");
    return got;
  };
  await store.agents.create({ id: "read", name: "read" }, { id: "rev-read", kind: "agentic",
    body: { instructions: "Answer.", tools: [], learning: { draft_after: 2, serve_after: 5 } } });
  return { ...server, read, reads, seal };
}

async function ended(store, id, metrics, patch = {}, proposal) {
  const body = { input: { content: "Go." }, title: "t", place: { mode: "runner" },
    learning: { given: [], seed: "a".repeat(40), section: "", seedNotes: 0 } };
  await store.runs.create({ id, agentId: "read", revisionId: "rev-read" }, { body });
  const claim = await store.claim(id, "reader", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", costUsd: 0.5, metrics, ...patch },
    proposal ? { also: [{ table: "learning_proposals", row: { turn: {}, proposal } }] } : undefined);
}

test("the model reflects each settings change for the same agent", async (t) => {
  const { api, read, reads } = await fixture(t);
  const expect = async (ready) => {
    reads.placement = 0;
    const got = await read(base);
    assert.ok(reads.placement > 0, "each model lookup resolves placement again");
    assert.equal(got.text, JSON.stringify({
      agent: "read", main: null, corrections: "", workflows: [], log: { items: [], total: 0, next_cursor: null },
      counts: { merged: 0, dropped: {}, in_progress: 0 }, impact: null,
      learning_model: { location: "server", ready, model: "openai/gpt-6.1-terra", needs: ready ? null : "key",
        reason: ready ? null : "No OpenAI key here for openai/gpt-6.1-terra: add one in Settings → API Keys, or set OPENAI_API_KEY where AgentRun starts." },
    }));
  };
  await expect(false);
  assert.equal((await api("PUT", "/settings/tool-keys/openai", { values: { OPENAI_API_KEY: modelKey } })).status, 204);
  await expect(true);
  assert.equal((await api("DELETE", "/settings/tool-keys/openai")).status, 204);
  await expect(false);
});

test("each learning read checks its own resource first", async (t) => {
  const { read } = await fixture(t);
  for (const path of ["/agents/missing/learning", "/agents/missing/learning/promotions", "/agents/missing/learning/audits",
    "/agents/missing/learning/loop", "/runs/missing/learning", "/runs/missing/learning/diff"]) {
    const resource = path.startsWith("/agents/") ? "agent" : "run";
    assert.equal((await read(path, 404)).text, JSON.stringify({ error: {
      code: "not_found", message: "no " + resource + " missing", retryable: false, request_id: "learn",
    } }));
  }
});

const flow = (name, label) => ({ name, description: "Report " + name, status: "active",
  workflow: { v: 2, name, root: { node: "extract", label, instructions: "Read the answer." } } });

test("the champion is the checked revision, and ten served runs stop it without a baseline", async (t) => {
  const { store, read, reads } = await fixture(t);
  const answer = flow("answer", "checked");
  const [record] = checkedOf([answer]);
  const checked = await landWorkflows(store, "read", [answer]);
  await landWorkflows(store, "read", [answer, flow("draft", "wait")]);
  await putPromotions(store, "read", [record]);
  const view = (await read(base)).json;
  assert.deepEqual(view.workflows.map(({ name, status, needs_runs }) => [name, status, needs_runs]), [
    ["answer", "serving", undefined], ["draft", "checking", 5],
  ]);
  await landWorkflows(store, "read", [flow("answer", "newer"), flow("draft", "wait")]);
  const metrics = { path: "workflow", workflow: "answer", workflow_digest: record.digest };
  for (let i = 1; i <= 9; i++) await ended(store, "serve-" + i, metrics);
  const expected = (state) => JSON.stringify({ agent: "read", promotions: [record], serving: [{
    workflow: "answer", digest: record.digest, replaying: null, state, check: { n: 1, agreed: 1, alone: 1, attempt: 1 },
    audit: { window: 10, disagree: 3, rows: 0, disagreed: 0 }, audits_off: null, not_auditable: 0,
    champion: { digest: record.digest, commit: checked, nodes: [
      { path: "root", kind: "extract", label: "checked", tier: "agent", checks: [] },
    ], check: record.check },
  }] });
  assert.equal((await read(base + "/promotions")).text, expected("serving"));
  await ended(store, "serve-10", metrics);
  assert.equal((await read(base + "/promotions")).text, expected("stopped"));
  assert.equal((await read(base)).json.workflows.find((one) => one.name === "answer").status, "stopped");
  assert.equal((await read(base + "/audits")).text, '{"agent":"read","audits":[]}');
  reads.refuseAudit = true;
  assert.equal((await read(base + "/promotions")).text, expected("stopped"));
  assert.ok(reads.refused > 0, "promotions tried to read the audit ledger");
});

test("a compile and both run views use only the requested run's cut", async (t) => {
  const { store, read, seal } = await fixture(t);
  await saveSignIn(store, seal, { agentId: "read", provider: "browserbase", pointer });
  await ended(store, "known", { path: "agent" }, {}, { draft_errors: ["no draft"] });
  await ended(store, "unknown", { path: "agent" }, { signInHanded: ["f".repeat(64)] }, { draft_errors: ["hidden " + pointer] });
  const at = async (id) => new Date((await store.learning.proposal(id)).createdAt).toISOString();
  const { json } = await read(base + "/loop");
  const byRun = new Map(json.compiles.map((item) => [item.run_id, item]));
  assert.deepEqual(byRun.get("known").draft_errors, ["no draft"]);
  assert.equal(byRun.get("known").withheld, false);
  assert.deepEqual(byRun.get("unknown").draft_errors, []);
  assert.equal(byRun.get("unknown").withheld, true);
  for (const suffix of ["", "/diff"]) {
    const got = await read("/runs/unknown/learning" + suffix, 403);
    assert.equal(got.text, JSON.stringify({ error: {
      code: "forbidden", message: "This server can't read the run's browser sign-in (its seal key changed or is missing, or the sign-in is damaged), so nothing the run said is shown.",
      retryable: false, request_id: "learn",
    } }));
  }
  const seed = "a".repeat(40);
  assert.equal((await read("/runs/known/learning")).text, JSON.stringify({
    run: "known", state: "dropped", reason: null, detail: null, at: await at("known"), workflows: [], corrections: 0,
    dropped_lines: 0, correction_applies: null, seed, seed_failed: null, seed_waited: null, learned_chars: 0, withheld: [],
    merged: null, problems: [], compiled: null, draft_errors: ["no draft"], compile: null, used: { workflows: [] },
  }));
  assert.equal((await read("/runs/known/learning/diff")).text, JSON.stringify({ base: seed, head: null, files: [] }));
});
