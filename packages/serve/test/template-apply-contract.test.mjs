import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAgent } from "../dist/agents-store.js";
import { invalid } from "../dist/errors.js";
import { openSqliteStore } from "../dist/store/index.js";
import { asOwner, call, scratch, serve, serverLog, withEnv } from "./support.mjs";

const id = "upload:notes";
const path = "/templates/upload%3Anotes/apply";
const key = { "idempotency-key": "apply-notes", "x-request-id": "apply" };
const hook = (name, stream = false) => ({
  name, source: { kind: "webhook", ...(stream ? { signature: "stream" } : {}) },
  target: { kind: "start_run", input: { content: "Read a note." } },
});
async function upload(server, triggers, version = "1.0.0") {
  const content = `---
name: notes
version: ${version}
description: Read a note.
tools: []
budget: { per_run_usd: 0.5 }
triggers: ${JSON.stringify(triggers)}
---
Read a note.
`;
  const stored = await server.api("POST", "/templates/import", { files: [{ path: "agent.md", content, encoding: "utf8" }] });
  assert.equal(stored.status, 201);
}

async function seed(server) {
  await createAgent(server.store, { definition: { id: "shared", version: 1, name: "notes", tools: [], instructions: "Before." } },
    { template: { id, version: "0.9.0", sha: null } });
}

test("the same agent and template on two servers have independent apply queues", { timeout: 60_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.signal.addEventListener("abort", release.resolve, { once: true });
  const a = await serve(t, { runner: false, templateApplyRead: () => {
    entered.resolve();
    return release.promise;
  } });
  const b = await serve(t, { runner: false });
  for (const server of [a, b]) {
    await upload(server, [hook("incoming")]);
    await seed(server);
  }
  const update = (server) => server.api("POST", path, { agent_id: "shared" });
  const first = update(a);
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("first update passed the read gate"))]);
    assert.equal((await update(b)).status, 200);
    assert.equal((await b.store.triggers.list("shared")).length, 1);
    assert.equal((await a.store.triggers.list("shared")).length, 0);
  } finally {
    release.resolve();
  }
  assert.equal((await first).status, 200);
});

test("one owner apply, replay and token keep webhook values out of the saved answer", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const log = serverLog(t);
  const server = await serve(t, { runner: false });
  const owner = asOwner(server);
  await upload(server, [hook("ring"), hook("deliver")]);
  const first = await owner("POST", path, {}, key);
  assert.equal(first.status, 201);
  const agent = first.body.agent_id;
  const location = "/v2/agents/" + agent;
  assert.equal(first.headers.get("location"), location);
  const secrets = first.body.webhook_secrets.map((one) => one.signing_secret);
  assert.ok(secrets.length === 2 && secrets.every((value) => typeof value === "string") && secrets[0] !== secrets[1]);
  assert.deepEqual(first.body.webhook_secrets.map((one) => one.trigger_id), first.body.triggers.map((one) => one.trigger_id));
  assert.deepEqual(first.body.warnings.map((one) => one.field), []);

  const again = await owner("POST", path, {}, key);
  assert.deepEqual([again.status, again.headers.get("idempotent-replayed"), again.headers.get("location")], [201, "true", location]);
  assert.deepEqual(again.body.triggers, first.body.triggers);
  assert.equal((await server.store.agents.list()).length, 1);
  assert.equal((await server.store.agents.revisions(agent)).length, 1);
  assert.equal((await server.store.triggers.list(agent)).length, 2);
  const token = await server.api("POST", path, {}, { authorization: "Bearer " + server.token });
  assert.equal(token.status, 201);
  for (const reply of [again, token]) {
    assert.ok(reply.body.webhook_secrets.every((one) => one.secret_set === true && !("signing_secret" in one)));
    assert.deepEqual(reply.body.warnings.map((one) => one.field), ["triggers.0.secret", "triggers.1.secret", ...(reply === token ? ["agent_id"] : [])]);
  }
  const saved = readFileSync(join(server.data, ".idempotency.json"), "utf8");
  assert.equal(JSON.parse(saved).entries.length, 1);
  const outside = saved + log.text() + JSON.stringify([again.body, token.body, ...[first, again, token].map((r) => [...r.headers])]);
  assert.ok(!outside.includes("whsec_") && secrets.every((value) => !outside.includes(value)));
});

// Record the trigger engine's writes in order, including the owner condition on a change or removal.
async function traced(t) {
  const data = join(await scratch(t), "agents");
  await (await openSqliteStore({ dataDir: data, role: "server" })).close();
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const writes = [];
  const names = new Map();
  const triggers = new Proxy(store.triggers, {
    get(target, method) {
      const fn = Reflect.get(target, method, target);
      if (typeof fn !== "function") return fn;
      if (!["create", "update", "remove"].includes(method)) return fn.bind(target);
      return (...args) => {
        if (method === "create") {
          const row = args[0];
          names.set(row.id, row.name);
          writes.push(["create", row.name, row.enabled]);
          if (row.name === "refuse") throw invalid([{ field: "source", reason: "not_allowed", message: "Refused in the fixture." }]);
        } else {
          const condition = method === "update" ? args[3] : args[1];
          writes.push([method, names.get(args[0]), condition?.ifAgent]);
        }
        return fn.apply(target, args);
      };
    },
  });
  const server = await serve(t, { runner: false, data, store: { agents: store.agents, runs: store.runs, triggers } });
  t.after(() => store.close());
  return { ...server, writes };
}

test("trigger reconciliation keeps the owner condition, disabled flag and sender warning order", async (t) => {
  const server = await traced(t);
  const { api, writes } = server;
  await upload(server, [hook("stay"), hook("switch"), hook("gone")]);
  const first = await api("POST", path, {});
  assert.equal(first.status, 201);
  const [stay, switched] = first.body.triggers;
  const agent = first.body.agent_id;
  assert.equal((await api("PATCH", "/triggers/" + switched.trigger_id, { enabled: false })).status, 200);
  await upload(server, [hook("stay"), hook("switch", true), hook("new")], "1.1.0");
  writes.length = 0;
  const updated = await api("POST", path, { agent_id: agent }, key);
  assert.equal(updated.status, 200);
  assert.deepEqual(writes, [
    ["update", "stay", agent], ["remove", "switch", agent], ["create", "switch", false],
    ["create", "new", true], ["remove", "gone", agent],
  ]);
  assert.equal(updated.body.triggers[0].trigger_id, stay.trigger_id);
  assert.notEqual(updated.body.triggers[1].trigger_id, switched.trigger_id);
  assert.deepEqual(updated.body.triggers.map((one) => [one.name, one.enabled]), [["stay", true], ["switch", false], ["new", true]]);
  const warnings = updated.body.warnings;
  assert.deepEqual(warnings.map((one) => one.field), ["triggers.0.secret", "triggers.1", "triggers.1.secret", "triggers.2.secret"]);
  assert.match(warnings[1].message, /comes from Stream/);
  writes.length = 0;
  const replay = await api("POST", path, { agent_id: agent }, key);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(replay.body.triggers, updated.body.triggers);
  assert.deepEqual(writes, []);
  assert.equal((await server.store.agents.revisions(agent)).length, 2);
});

test("a refused trigger undoes only new triggers in reverse and archives only a fresh agent", async (t) => {
  const server = await traced(t);
  const { writes, store } = server;
  await seed(server);
  await upload(server, [hook("a"), hook("b"), hook("refuse")]);
  for (const body of [{ agent_id: "shared" }, {}]) {
    writes.length = 0;
    const failed = await call(server.port, {
      method: "POST", path: "/v2" + path, body,
      headers: { ...key, "content-type": "application/json", authorization: "Bearer " + server.token },
    });
    assert.equal(failed.status, 422);
    assert.equal(failed.text, JSON.stringify({ error: {
      code: "input_invalid", message: "Refused in the fixture.", retryable: false, request_id: "apply",
      fields: [{ field: "triggers.2.source", reason: "not_allowed", message: "Refused in the fixture." }],
    } }));
    assert.deepEqual(writes, [
      ["create", "a", true], ["create", "b", true], ["create", "refuse", true],
      ["remove", "b", undefined], ["remove", "a", undefined],
    ]);
    assert.equal((await store.agents.get("shared")).archivedAt, null);
    assert.equal((await store.triggers.list("shared")).length, 0);
  }
  const rows = await store.agents.list({ archived: true });
  assert.equal(rows.filter((row) => row.archivedAt !== null).length, 1);
});
