import assert from "node:assert/strict";
import { Hmac } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ComposioTriggers } from "../dist/composio-triggers.js";
import { ApiError } from "../dist/errors.js";
import { webhook } from "../dist/trigger-webhook.js";
import { startFakeComposio } from "./fixtures/fake-composio.mjs";
import { openStore } from "../dist/store/index.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { scratch, secretWritePath, serve, serverLog, withEnv } from "./support.mjs";
import { fakeClock } from "./trigger-support.mjs";

const token = "synthetic-parameter-for-preparation";
const modelKey = "synthetic-model-for-preparation";
const clean = (text) => {
  for (const value of [token, modelKey]) assert.ok(!text.includes(value), "fixture value escaped");
};

async function setup(t, extra, options = {}, instructions = "Read the note.") {
  withEnv(t, { AGENTRUN_SEAL_KEY: Buffer.alloc(32, 53).toString("base64") });
  const templates = await scratch(t);
  for (const name of ["note", "other"]) {
    mkdirSync(join(templates, name));
    writeFileSync(join(templates, name, "agent.md"), `---
name: ${name}
version: 1.0.0
description: Reads a note.
tools: []
${extra}
---
${instructions}
`);
  }
  const log = serverLog(t);
  t.after(() => clean(log.text()));
  const server = await serve(t, { templates, runner: false, triggerClock: fakeClock("2026-01-01T00:00:00Z"), ...options });
  const api = async (method, path, body, headers) => {
    const reply = await server.api(method, path, body, { "x-request-id": "prepare", ...headers });
    clean(JSON.stringify([reply.body, [...reply.headers]]));
    return reply;
  };
  const apply = async (body, status, headers, name = "note") => {
    const result = await api("POST", `/templates/${name}/apply`, body, headers);
    assert.equal(result.status, status, JSON.stringify(result.body).slice(0, 500));
    return result.body;
  };
  return { api, apply, store: server.store };
}

const daily = `budget: { per_run_usd: 0.5 }
triggers:
  - name: daily
    source: { kind: schedule, cron: "0 9 * * *", timezone: UTC }
    target: { kind: start_run, input: { content: "Read." } }`;

test("package and revision preconditions win before the update hook, which a plan never calls", async (t) => {
  const reads = [];
  const { api, apply } = await setup(t, daily, { templateApplyRead: async (id) => { reads.push(id); } });
  const absent = { agent_id: "absent" };
  assert.equal((await apply({ ...absent, sha: "a".repeat(40) }, 412)).error.code, "precondition_failed");
  assert.equal((await apply(absent, 404)).error.code, "not_found");
  const { agent_id } = await apply({}, 201);
  const wrong = await apply({ agent_id }, 422, {}, "other");
  assert.deepEqual(wrong.error.fields.map((one) => one.field), ["agent_id"]);
  const stale = await apply({ agent_id, revision: "stale" }, 412);
  assert.equal(stale.error.code, "precondition_failed");
  const planned = await apply({ agent_id, dry_run: true }, 200);
  assert.equal(planned.plan.action, "revise");
  assert.deepEqual(reads, []);
  const key = { "idempotency-key": "revise-note" };
  const updated = await apply({ agent_id }, 200, key);
  assert.deepEqual(await apply({ agent_id }, 200, key), updated);
  assert.deepEqual(reads, [agent_id]);
  assert.equal((await api("POST", `/agents/${agent_id}/archive`)).status, 200);
  assert.equal((await apply({ agent_id }, 409)).error.code, "agent_archived");
  assert.deepEqual(reads, [agent_id]);
});

test("expanded body limit precedes trigger ownership, and a refused update never computes a parameter digest", async (t) => {
  const { api, apply, store } = await setup(t, `${daily}
parameters:
  text: { type: string, description: A note. }
  api_token: { type: string, description: Service token. }`, {}, "${parameters.text}\n\n${parameters.text}");
  const parameters = { text: "short", api_token: token };
  const { agent_id } = await apply({ parameters }, 201);
  const [trigger] = await store.triggers.list(agent_id);
  await store.triggers.update(trigger.id, { templateId: "other" });
  const rows = async () => [(await api("GET", `/agents/${agent_id}`)).body.revision, await store.triggers.list(agent_id)];
  const before = await rows();

  // Count only the domain label. Neither the digest key nor the data is recorded.
  const update = Hmac.prototype.update;
  let digests = 0;
  t.mock.method(Hmac.prototype, "update", function (part, ...rest) {
    if (part === "agentrun template parameters digest v1") digests++;
    return update.call(this, part, ...rest);
  });
  for (const dry_run of [true, false]) {
    const body = { agent_id, dry_run, parameters };
    const big = await apply({ ...body, parameters: { ...parameters, text: "x".repeat(600 * 1024) } }, 413);
    assert.equal(big.error.code, "payload_too_large");
    const refused = await apply(body, 409);
    const message = "The agent's trigger daily is another template package's (other), not the note template's. Nothing was changed: rename or delete that trigger, then apply the template again.";
    assert.deepEqual(refused.error, {
      code: "name_taken", message, retryable: false, request_id: "prepare",
      fields: [{ field: "triggers.0.name", reason: "not_allowed", message }],
    });
    assert.deepEqual(await rows(), before);
    assert.equal(digests, 0);
  }
  await store.triggers.update(trigger.id, { templateId: "note" });
  const accepted = await apply({ dry_run: true, parameters }, 200);
  assert.equal(digests, 1);
  assert.deepEqual(accepted.plan.twins, [agent_id]);
  const different = await apply({ dry_run: true, parameters: { ...parameters, text: "different" } }, 200);
  assert.deepEqual(different.plan.twins, []);
});

test("the same choice sees a model key saved and removed between applies", async (t) => {
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "codex" }, ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AGENT_MODEL", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY"]);
  const { api, apply } = await setup(t, `harness: [pi]
model:
  tier: balanced
  choices:
    - { id: luna, label: Luna, model: openai/gpt-6-luna, harness: pi }`,
  { faux: undefined, harnesses: false });
  // The allow list is read on each request. The list of offers changes on the key refresh.
  process.env.AGENTRUN_SERVE_HARNESSES = "pi";
  const body = { overrides: { choice: "luna" } };
  const first = await apply(body, 409);
  assert.equal(first.error.fields[0].field, "overrides.choice");
  assert.match(first.error.message, /pi is not available here/);
  const path = "/settings/tool-keys/openai";
  assert.equal((await api("PUT", path, { values: { OPENAI_API_KEY: modelKey } })).status, 204);
  const { agent_id } = await apply(body, 201);
  const agent = (await api("GET", `/agents/${agent_id}`)).body;
  assert.equal(agent.definition.model, "openai/gpt-6-luna");
  assert.equal((await api("DELETE", path)).status, 204);
  const last = await apply(body, 409);
  assert.equal(last.error.fields[0].field, "overrides.choice");
  assert.match(last.error.message, /OpenAI key/);
  assert.deepEqual((await api("GET", "/agents")).body.agents.map((one) => one.agent_id), [agent_id]);
});

test("a plan lists missing keys and unmatched grants in order while an apply refuses before writing", async (t) => {
  withEnv(t, {}, ["MONID_API_KEY", "PARALLEL_API_KEY"]);
  const { api, apply } = await setup(t, `${daily}
secrets: [PARALLEL_API_KEY, MONID_API_KEY]
mcp:
  - { source: url, toolkit: fake, tools: [add], required: true }`, { runKeys: true });
  const body = { grants: ["mcp:fake/add"] };
  const { plan } = await apply({ ...body, dry_run: true }, 200);
  assert.deepEqual(plan.missing_secrets, ["MONID_API_KEY"]);
  assert.deepEqual(plan.mcp_tools, [{ tool: "mcp:fake/add", toolkit: "fake", required: true, granted: false }]);
  assert.deepEqual(plan.triggers.map(({ name, action }) => [name, action]), [["daily", "skip"]]);
  assert.deepEqual(plan.warnings.map((w) => w.field), ["secrets.PARALLEL_API_KEY", "mcp.fake"]);
  const { error } = await apply(body, 409);
  assert.deepEqual(error.fields.map((f) => f.field), ["secrets.MONID_API_KEY", "mcp.fake"]);
  assert.deepEqual((await api("GET", "/agents")).body.agents, []);
  assert.deepEqual((await api("GET", "/triggers")).body.triggers, []);
});

test("a saved server pick remaps the grant, preserves a deny and leaves the fix in package names", async (t) => {
  let approverReads = 0;
  const { api, apply } = await setup(t, `approvals: ask
parameters:
  api_token: { type: string, description: Service token. }
mcp:
  - { source: url, toolkit: fake, tools: [add, delete_thing], required: true }`, {
    accounts: false,
    openStore: async (config) => {
      const store = await openStore(config);
      const get = store.settings.get.bind(store.settings);
      t.mock.method(store.settings, "get", (key) => {
        if (key === "approvers") approverReads++;
        return get(key);
      });
      return store;
    },
  });
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  for (const name of ["left", "right"]) {
    const saved = await api("PUT", `/settings/mcp-servers/${name}`, { url: fake.url, auth: { type: "none" }, toolkit: "fake" });
    assert.equal(saved.status, 200);
  }
  const body = { parameters: { api_token: token }, grants: ["mcp:fake/add"] };
  assert.equal((await apply(body, 422)).error.fields[0].field, "servers.fake");
  const chosen = { ...body, servers: { fake: "right" } };
  const tool = "mcp:right/add";
  assert.equal((await api("PUT", "/settings/tools", { [tool]: { permission: "deny" } })).status, 200);
  approverReads = 0;
  await apply({ ...chosen, overrides: { approvals: "never" }, dry_run: true }, 200);
  assert.equal(approverReads, 0);
  const { plan } = await apply({ ...chosen, dry_run: true }, 200);
  assert.equal(approverReads, 1);
  const { agent_id, warnings } = await apply(chosen, 201);
  for (const list of [plan.warnings, warnings]) {
    assert.deepEqual(list.map((one) => one.field), ["grants", `grants.${tool}`]);
    assert.match(list[0].fix, /--grant mcp:fake\/add --grant mcp:fake\/delete_thing/);
    assert.match(list[0].fix, /api_token/);
  }
  const { definition } = (await api("GET", `/agents/${agent_id}`)).body;
  assert.deepEqual(definition.tools, [tool]);
  assert.equal(definition.tool_settings?.[tool]?.permission, undefined);
});

test("a skipped trigger ignores a foreign row even when the names match", async (t) => {
  withEnv(t, {}, ["PARALLEL_API_KEY"]);
  const { api, apply, store } = await setup(t, `${daily}
secrets: [PARALLEL_API_KEY]
mcp:
  - { source: url, toolkit: missing, tools: [add], required: false }`, { runKeys: true });
  const path = "/settings/tool-keys/parallel";
  assert.equal((await api("PUT", path, { values: { PARALLEL_API_KEY: token } })).status, 204);
  const body = { grants: ["mcp:missing/add"] };
  const { agent_id } = await apply(body, 201);
  const [row] = await store.triggers.list(agent_id);
  await store.triggers.update(row.id, { templateId: "other" });
  assert.equal((await api("DELETE", path)).status, 204);
  const { plan } = await apply({ ...body, agent_id, dry_run: true }, 200);
  assert.deepEqual(plan.triggers.map((one) => one.action), ["skip"]);
  assert.deepEqual(plan.mcp_tools.map((one) => one.granted), [false]);
  await apply({ ...body, agent_id }, 200);
  const [kept] = await store.triggers.list(agent_id);
  assert.deepEqual([kept.id, kept.templateId], [row.id, "other"]);
});

test("a same-kind unmarked trigger is adopted and a removed owned name disappears on update", async (t) => {
  const { apply, store } = await setup(t, daily);
  const { agent_id } = await apply({}, 201);
  const [row] = await store.triggers.list(agent_id);
  await store.triggers.update(row.id, { templateId: null });
  await apply({ agent_id }, 200);
  const [adopted] = await store.triggers.list(agent_id);
  assert.deepEqual([adopted.id, adopted.templateId], [row.id, "note"]);
  await store.triggers.update(row.id, { name: "previous" });
  const { plan } = await apply({ agent_id, dry_run: true }, 200);
  assert.deepEqual(plan.triggers.map(({ name, action }) => [name, action]), [["daily", "create"], ["previous", "remove"]]);
  const headers = { "idempotency-key": "replace-name" };
  const first = await apply({ agent_id }, 200, headers);
  assert.deepEqual(await apply({ agent_id }, 200, headers), first);
  const saved = await store.triggers.list(agent_id);
  assert.deepEqual(saved.map(({ name }) => name), ["daily"]);
  assert.notEqual(saved[0].id, row.id);
});

test("a sender change checks the incoming webhook before the previous one, on every plan", async (t) => {
  const { apply, store } = await setup(t, daily.replace(/source: .*/, "source: { kind: webhook, signature: stream }"));
  const { agent_id } = await apply({}, 201);
  const [row] = await store.triggers.list(agent_id);
  const order = [];
  const given = webhook.givenSecret;
  t.mock.method(webhook, "givenSecret", (source) => {
    order.push(source.signature);
    return given(source);
  });
  const kept = await apply({ agent_id, dry_run: true }, 200);
  assert.deepEqual(kept.plan.triggers.map(({ action }) => action), ["update"]);
  assert.deepEqual(order.splice(0), ["stream", "stream"]);
  await store.triggers.update(row.id, { source: { kind: "webhook", signature: "github" } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const { plan } = await apply({ agent_id, dry_run: true }, 200);
    assert.deepEqual(plan.triggers.map(({ action }) => action), ["create"]);
    assert.deepEqual(order.splice(0), ["stream", "github"]);
  }
  await store.triggers.update(row.id, { templateId: null });
  const refused = await apply({ agent_id }, 409);
  assert.equal(refused.error.code, "name_taken");
  assert.equal((await store.triggers.list(agent_id))[0].id, row.id);
});

test("Composio checks the prior source, id and incoming source in order and only remakes on invalid input", async (t) => {
  const fake = await startFakeComposio({
    apiKey: token,
    toolkits: { github: { no_auth: false, tools: [{ slug: "GITHUB_LIST_ISSUES", name: "Issues", description: "Lists issues." }] } },
    authConfigs: { github: [{ id: "ac_managed", is_composio_managed: true }] }, active: ["github"],
  });
  t.after(() => fake.close());
  const { api, apply, store } = await setup(t, `budget: { per_run_usd: 0.5 }
mcp:
  - { source: composio, toolkit: github, tools: [GITHUB_LIST_ISSUES], required: true }
triggers:
  - name: additions
    source: { kind: composio, server: github, event: GITHUB_ISSUE_ADDED_EVENT, config: { owner: example, repo: notes } }
    target: { kind: start_run, input: { content: "Read." } }`, {
    publicUrl: "https://example.invalid", composioControl: { baseUrl: fake.baseUrl },
  });
  secretWritePath(["PUT"], /^\/settings\/mcp-servers\/issues\/composio$/);
  await api("PUT", "/settings/mcp-servers/issues/composio", {
    api_key: fake.apiKey, toolkit: "github", tools: ["GITHUB_LIST_ISSUES"], user_id: "fixture",
  });
  const { agent_id } = await apply({}, 201);
  const [row] = await store.triggers.list(agent_id);
  const original = ComposioTriggers.prototype.resent;
  let failure;
  const calls = [];
  t.mock.method(ComposioTriggers.prototype, "resent", function (was, id, incoming) {
    calls.push([this instanceof ComposioTriggers, was.instance_id, id, incoming.instance_id]);
    if (failure) throw new ApiError(failure, "Cannot compare sources.");
    return original.call(this, was, id, incoming);
  });
  const body = { agent_id, dry_run: true };
  assert.equal((await apply(body, 200)).plan.triggers[0].action, "update");
  failure = "input_invalid";
  assert.equal((await apply(body, 200)).plan.triggers[0].action, "create");
  failure = "forbidden";
  for (const dry_run of [true, false]) {
    assert.equal((await apply({ agent_id, dry_run }, 403)).error.message, "Cannot compare sources.");
  }
  assert.ok(row.source.instance_id);
  assert.deepEqual(calls, Array(4).fill([true, row.source.instance_id, row.id, undefined]));
  assert.deepEqual(await store.triggers.list(agent_id), [row]);
});
