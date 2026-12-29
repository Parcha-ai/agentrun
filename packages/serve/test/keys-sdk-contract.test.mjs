import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { archivePlatform } from "../dist/harness-archive.js";
import { MODEL_KEYS } from "../dist/model.js";
import { SdkRuns } from "../dist/sdk/runs.js";
import { KEY } from "./fixtures/faux-monid.mjs";
import { call, clientOwnerSession, scratch, serve, withEnv } from "./support.mjs";

const body = { runtime: "eve", input: "Check status.", instructions: "Answer normally." };
const route = "/agents/example/sdk-runs";
const json = { "content-type": "application/json", "x-request-id": "example" };
const owner = async (s) => {
  const { cookie, origin } = await clientOwnerSession(s);
  return { ...json, cookie, origin, "idempotency-key": "write" };
};
const harness = "/settings/harness-keys";
const tool = "/settings/tool-keys";
const fake = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;

async function recipe(t) {
  const file = join(await scratch(t), "recipe.json");
  const archive = { url: "https://example.invalid/agent.tar.bz2", format: "tar.bz2", sha256: "0".repeat(64), cmd: "./agent" };
  await writeFile(file, JSON.stringify({
    id: "model-agent", label: "Model Agent", keys: ["MODEL_AGENT_API_KEY"],
    release: { registry: "model-agent", version: "1.0.0", archives: { [archivePlatform()]: archive } },
    env: { MODEL_AGENT_MODEL: "vendor-model" }, declares: { load: true, mcp: "http" },
    model: { billing: "plan", maxTurns: 8, maxToolCalls: 8, hosts: ["127.0.0.1:9"] },
  }));
  return file;
}

async function register(s, learning) {
  const definition = { id: "example", name: "Example", instructions: body.instructions, sdk: { runtime: "eve" }, learning, tools: [] };
  assert.equal((await s.api("POST", "/agents", { definition })).status, 201);
}

function isolated(t) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, [
    "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY",
    "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "MONID_API_KEY", ...MODEL_KEYS.map(key => key.field),
  ]);
}

const response = (code, message, extra = {}) => JSON.stringify({
  error: { code, message, retryable: false, request_id: "example", ...extra },
});

function guarded(t, secrets) {
  const lines = [];
  const log = line => lines.push(String(line));
  const warning = error => log(error.message);
  process.on("warning", warning);
  const clean = text => {
    for (const secret of secrets) assert.ok(!text.includes(secret), "a fixture value reached a public surface");
  };
  t.after(() => {
    process.off("warning", warning);
    clean(lines.join("\n"));
  });
  const request = async (s, method, path, headers, body) => {
    try {
      const answer = await call(s.port, { path: "/v2" + path, method, headers, body });
      clean(answer.text + JSON.stringify(answer.headers));
      return answer;
    } catch (error) {
      clean(error.message);
      throw error;
    }
  };
  return { log, request, clean };
}

function empty(answer) {
  assert.deepEqual([answer.status, answer.text, answer.headers["cache-control"]], [204, "", "no-store"]);
}

test("provider refusal, key changes and recipe deletion preserve the owner responses and never keep a replay", async t => {
  isolated(t);
  const wrong = randomUUID(), first = randomUUID(), second = randomUUID();
  const { request, log, clean } = guarded(t, [wrong, first, second, KEY]);
  const options = { runner: false, log, fauxMonid: fake };
  const s = await serve(t, { ...options, harnessRecipes: [await recipe(t)] });
  const headers = await owner(s);
  const ask = (method, path, body) => request(s, method, path, headers, body);
  const caps = async () => (await ask("GET", "/capabilities")).json.features.harness_keys;
  const initialCaps = await caps();
  assert.deepEqual(initialCaps.harnesses, ["model-agent"]);
  const monid = async () => (await ask("GET", tool)).json.keys.find(key => key.id === "monid");
  const put = value => ask("PUT", tool + "/monid", { values: { MONID_API_KEY: value } });
  const before = await monid();
  const refused = await put(wrong);
  const message = "Monid refused this key (401: Missing or invalid API key)";
  assert.equal(refused.status, 422);
  assert.equal(refused.text, response("input_invalid", message, {
    fields: [{ field: "values.MONID_API_KEY", reason: "refused_by_provider", message }],
  }));
  assert.deepEqual(await monid(), before);
  empty(await put(KEY));
  assert.equal((await monid()).check.state, "accepted");
  assert.deepEqual(await caps(), initialCaps);
  empty(await ask("DELETE", tool + "/monid"));
  assert.deepEqual(await monid(), before);

  const missing = response("not_found", "No harness recipe billed to its vendor's plan is named unknown on this server, and no key is kept for it: its keys are saved for a recipe the server is started with (--harness-recipe).");
  for (const answer of [await ask("PUT", harness + "/unknown/X", "{"), await ask("DELETE", harness + "/unknown/%")]) {
    assert.equal(answer.status, 404);
    assert.equal(answer.text, missing);
  }
  const path = harness + "/model-agent/MODEL_AGENT_API_KEY";
  const name = "harness:model-agent:MODEL_AGENT_API_KEY";
  const initial = await ask("GET", harness);
  assert.equal(initial.text, JSON.stringify({ harnesses: [{
    id: "model-agent", label: "Model Agent", named: true,
    keys: [{ name, set: false, source: null, changed_at: null }], kept: [], ready: false, reenter: [],
  }] }));
  for (const value of [first, second]) {
    empty(await ask("PUT", path, { value }));
    const row = (await ask("GET", harness)).json.harnesses[0];
    assert.deepEqual([row.ready, row.keys[0].source], [true, "console"]);
    assert.ok(await s.store.sealedKeys.get(name));
  }
  await s.stop();
  const restarted = await serve(t, { ...options, data: s.data });
  const again = await owner(restarted);
  assert.equal((await request(restarted, "GET", harness, again)).json.harnesses[0].named, false);
  empty(await request(restarted, "DELETE", path, again));
  assert.equal((await request(restarted, "GET", harness, again)).text, '{"harnesses":[]}');
  const kept = await readFile(join(s.data, ".idempotency.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  clean(kept);
  assert.ok(!kept.includes("/settings/"));
});

test("SDK and CLI run reads reach scoped authentication before the server bearer check", async t => {
  isolated(t);
  const s = await serve(t, { runner: false });
  const { request } = guarded(t, []);
  const cli = "/cli-learning/connections";
  for (const [method, path, message] of [
    ["GET", "/sdk-runs/example", "This credential is scoped to a different SDK run."],
    ["POST", cli + "/missing/runs", "This credential is not a CLI learning connection."],
    ["POST", route, "this route needs Authorization: Bearer <the token in the data directory>"],
  ]) {
    const answer = await request(s, method, path, json);
    assert.equal(answer.status, 401);
    assert.equal(answer.text, response("unauthenticated", message));
  }
  const headers = { ...json, authorization: "Bearer " + s.token };
  assert.equal((await request(s, "GET", cli, headers)).text, '{"connections":[]}');
  const days = await request(s, "GET", "/observations?days=32", headers);
  assert.equal(days.status, 422);
  assert.equal(days.text, response("input_invalid", "Choose an observation window from 1 to 31 days."));

  await register(s, false);
  const trace = [];
  for (const method of ["start", "receipt"]) {
    const original = SdkRuns.prototype[method];
    t.mock.method(SdkRuns.prototype, method, function (...args) {
      trace.push(method);
      return original.apply(this, args);
    });
  }
  const start = () => request(s, "POST", route, { ...headers, "idempotency-key": "same" }, body);
  const answer = await start();
  assert.equal(answer.status, 201);
  assert.deepEqual(trace.splice(0), ["start", "receipt", "receipt"]);
  const { run_id, token } = answer.json;
  assert.ok(run_id && token);
  const expected = JSON.stringify({
    run_id, agent_id: "example", console_url: "http://127.0.0.1:" + s.port + "/#/runs/" + run_id,
    token, learning: { enabled: false, revision: null, context: "", workflows: [] },
  });
  assert.ok(answer.text === expected, "receipt field order and bytes");
  const replay = await start();
  assert.equal(replay.status, 201);
  assert.equal(replay.headers["idempotent-replayed"], "true");
  assert.ok(replay.text === expected, "the same receipt, byte for byte");
  assert.deepEqual(trace, ["receipt"]);
  const status = await request(s, "GET", "/sdk-runs/" + run_id, { authorization: "Bearer " + token });
  assert.equal(status.status, 200);
  assert.ok(Object.hasOwn(status.json, "learning"));
  assert.ok(!status.text.includes(token));
});

test("SDK admission checks the learning model on a new start and still replays after key removal", async t => {
  isolated(t);
  const key = randomUUID();
  const { request, log } = guarded(t, [key]);
  const s = await serve(t, { runner: false, harnesses: false, faux: undefined, log });
  await register(s, true);
  const start = key => request(s, "POST", route, { ...json, authorization: "Bearer " + s.token, "idempotency-key": key }, body);
  const noModel = response("agent_not_runnable", "Self-improving SDK runs need a server model and its model key to compile workflows. Configure the model or turn self-improving off.");
  const refused = await start("missing");
  assert.equal(refused.status, 409);
  assert.equal(refused.text, noModel);
  const headers = await owner(s);
  empty(await request(s, "PUT", tool + "/openai", headers, { values: { OPENAI_API_KEY: key } }));
  const ready = async () => (await request(s, "GET", "/capabilities", headers)).json.learning_model.ready;
  assert.equal(await ready(), true);
  const first = await start("admitted");
  assert.equal(first.status, 201);
  empty(await request(s, "DELETE", tool + "/openai", headers));
  assert.equal(await ready(), false);
  const replay = await start("admitted");
  assert.equal(replay.headers["idempotent-replayed"], "true");
  assert.ok(replay.text === first.text, "same admission receipt after settings changed");
  assert.equal((await start("new")).text, noModel);
  assert.equal((await s.store.runs.list({ agentId: "example" })).length, 1);
});

test("SDK admission refuses a configured gateway without its own learning key", async t => {
  isolated(t);
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "openai/gpt-6.1-sol" });
  const s = await serve(t, { runner: false, harnesses: false, faux: undefined });
  await register(s, true);
  const { request } = guarded(t, []);
  const refused = await request(s, "POST", route, {
    ...json, authorization: "Bearer " + s.token, "idempotency-key": "gateway",
  }, body);
  assert.equal(refused.status, 409);
  assert.equal(refused.text, response("agent_not_runnable", "Add a server-owned model gateway key in Settings → API Keys. A connected agent's background learning is tied to no run, so it cannot use a run's own key."));
  assert.equal((await s.store.runs.list({ agentId: "example" })).length, 0);
});
