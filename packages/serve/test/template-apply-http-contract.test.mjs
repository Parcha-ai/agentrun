import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { call, clientOwnerSession, serve, serverLog, withEnv } from "./support.mjs";

const path = "/templates/upload%3Anotes/apply";
const replayNote = "Its signing secret was shown once, in this apply's first answer; rotate it in the console for a new one.";
const tokenNote = "Open the console to see this trigger's signing secret once: rotate it there.";

function fixture(t) {
  withEnv(t, { AGENTRUN_SEAL_KEY: Buffer.alloc(32, 41).toString("base64"), AGENTRUN_BOXES: "none" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 1) });
}

async function upload(server, name, fields) {
  const content = `---
name: ${name}
version: 1.0.0
description: Reads a note.
${fields}
---
Read the note.
`;
  const result = await server.api("POST", "/templates/import", {
    files: [{ path: "agent.md", content, encoding: "utf8" }],
  });
  assert.equal(result.status, 201, result.body.error?.message);
  return result.body.template;
}

const notes = `tools: []
budget: { per_run_usd: 0.5 }
triggers:
  - name: incoming
    source: { kind: webhook }
    target: { kind: start_run, input: { content: Read. } }`;

async function post(server, key, body, owner = false) {
  const auth = owner ? await clientOwnerSession(server) : undefined;
  const reply = await call(server.port, {
    method: "POST", path: "/v2" + path, body,
    headers: {
      connection: "close", "content-type": "application/json", "x-request-id": "apply", "idempotency-key": key,
      ...(auth ? { cookie: auth.cookie, origin: auth.origin } : { authorization: "Bearer " + server.token }),
    },
  });
  assert.equal(reply.headers["cache-control"], "no-store");
  return reply;
}

function refused(reply, code, message, retryable) {
  assert.equal(reply.status, 409);
  assert.equal(reply.text, JSON.stringify({ error: {
    code, message, retryable, request_id: "apply", ...(retryable ? { retry_after_ms: 500 } : {}),
  } }));
}

function kept(data) {
  return readFileSync(join(data, ".idempotency.json"), "utf8");
}

// The retained answer has the metadata. The handler adds exactly one of two notes to each hidden value.
function checkHidden(reply, recorded, note) {
  assert.equal(reply.status, 201);
  assert.equal(reply.headers.location, "/v2/agents/" + recorded.agent_id);
  const webhook_secrets = recorded.webhook_secrets.map((one) => ({ ...one, secret_set: true, note }));
  assert.ok(reply.text === JSON.stringify({ ...recorded, webhook_secrets }), "unexpected bytes in the hidden answer");
}

test("a held owner apply keeps its own value while another caller applies, and neither replay shows it", async (t) => {
  fixture(t);
  const log = serverLog(t);
  const lines = [];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const records = [];
  const options = {
    runner: false, log: (line) => lines.push(line),
    beforeKeep(slot, answer) {
      records.push({ slot, body: structuredClone(answer) });
      if (records.length === 1) {
        entered.resolve();
        return release.promise;
      }
    },
  };
  const server = await serve(t, options);
  await upload(server, "notes", notes);
  const first = post(server, "one", {}, true);
  let busy, other;
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("apply bypassed beforeKeep"))]);
    assert.equal(records[0].slot, path);
    busy = await post(server, "one", {});
    refused(busy, "idempotency_in_progress", "the first request with this Idempotency-Key is still in flight", true);
    other = await post(server, "two", {});
    assert.equal(records.length, 2);
    checkHidden(other, records[1].body, tokenNote);
  } finally {
    release.resolve();
  }
  const eligible = await first;
  assert.equal(eligible.status, 201);
  const recorded = records[0].body;
  assert.equal(eligible.headers.location, "/v2/agents/" + recorded.agent_id);
  assert.equal(eligible.headers["idempotent-replayed"], undefined);
  assert.equal(recorded.webhook_secrets.length, 1);
  const value = eligible.json.webhook_secrets[0].signing_secret;
  assert.ok(typeof value === "string" && value.length > 0);
  assert.ok(eligible.text === JSON.stringify({
    ...recorded, webhook_secrets: [{ ...recorded.webhook_secrets[0], signing_secret: value }], warnings: [],
  }), "only the eligible first response shows the minted value");
  assert.deepEqual(recorded.warnings.map((one) => one.field), ["triggers.0.secret"]);
  const again = await post(server, "one", {});
  const ownerRetry = await post(server, "two", {}, true);
  checkHidden(again, recorded, replayNote);
  checkHidden(ownerRetry, records[1].body, replayNote);
  const mismatch = await post(server, "one", { parameters: {} });
  refused(mismatch, "idempotency_mismatch", "this Idempotency-Key was used with another body", false);

  const saved = kept(server.data);
  const entries = new Map(JSON.parse(saved).entries);
  assert.equal(entries.size, 2);
  assert.ok(JSON.stringify(entries.get(path + "\none").answer.body) === JSON.stringify(recorded));
  await server.close();
  const restarted = await serve(t, { ...options, data: server.data });
  const after = await post(restarted, "one", {}, true);
  checkHidden(after, recorded, replayNote);
  for (const reply of [again, ownerRetry, after]) assert.equal(reply.headers["idempotent-replayed"], "true");
  assert.equal(records.length, 2);
  assert.equal((await restarted.store.agents.list()).length, 2);
  for (const { body } of records) {
    assert.equal((await restarted.store.agents.revisions(body.agent_id)).length, 1);
    assert.equal((await restarted.store.triggers.list(body.agent_id)).length, 1);
  }
  const outside = JSON.stringify([eligible.headers, busy, other, mismatch, again, ownerRetry, after,
    records, saved, kept(restarted.data), lines, log.text()]);
  assert.ok(!outside.includes(value) && !outside.includes("whsec_") && !outside.includes("signing_secret"),
    "a signing value escaped the first owner answer");
});

test("a dry run ignores a bad key and spends no valid key, then a keyed update replays its 200 bytes", async (t) => {
  fixture(t);
  const server = await serve(t, { runner: false });
  await upload(server, "notes", "tools: []");
  const dry = { dry_run: true };
  const preview = await post(server, "x".repeat(256), dry);
  assert.equal(preview.status, 200);
  assert.equal(preview.text, JSON.stringify({ plan: {
    action: "create", agent_id: null, current_revision_id: null, twins: [], missing_secrets: [],
    unmatched_mcp: [], mcp_tools: [], triggers: [], computer: null, warnings: [],
  } }));
  assert.equal((await post(server, "create", dry)).text, preview.text);
  assert.equal((await server.store.agents.list()).length, 0);
  const create = await post(server, "create", {});
  assert.equal(create.status, 201);
  const body = { agent_id: create.json.agent_id };
  const update = await post(server, "update", body);
  const replay = await post(server, "update", body);
  const entries = new Map(JSON.parse(kept(server.data)).entries);
  assert.equal(entries.size, 2);
  for (const reply of [create, update, replay]) {
    const isCreate = reply === create;
    const row = entries.get(path + (isCreate ? "\ncreate" : "\nupdate")).answer;
    assert.equal(reply.status, isCreate ? 201 : 200);
    assert.equal(reply.headers.location, "/v2/agents/" + body.agent_id);
    assert.equal(reply.headers["idempotent-replayed"], reply === replay ? "true" : undefined);
    assert.equal(reply.text, JSON.stringify(row.body));
  }
  assert.equal((await server.store.agents.revisions(body.agent_id)).length, 1);
});

for (const dry_run of ["true", 1]) {
  test(`a non-boolean dry_run of ${JSON.stringify(dry_run)} is refused and leaves the key free for a corrected apply`, async (t) => {
    fixture(t);
    const server = await serve(t, { runner: false });
    await upload(server, "notes", "tools: []");
    const invalid = await post(server, "create", { dry_run });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.json.error.code, "input_invalid");
    assert.deepEqual(invalid.json.error.fields.map(({ field, reason }) => [field, reason]), [["dry_run", "wrong_type"]]);
    assert.equal((await server.store.agents.list()).length, 0);

    const body = { dry_run: false };
    const first = await post(server, "create", body);
    assert.equal(first.status, 201);
    assert.equal(first.headers["idempotent-replayed"], undefined);
    assert.deepEqual((await server.store.agents.list()).map((one) => one.id), [first.json.agent_id]);
    const entries = new Map(JSON.parse(kept(server.data)).entries);
    assert.deepEqual(entries.get(path + "\ncreate").answer.body, first.json);

    // Only literal true skips the key check. A different body under the spent key
    // fails before the package can reject dry_run again.
    const mismatch = await post(server, "create", { dry_run });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.error.code, "idempotency_mismatch");
    const replay = await post(server, "create", body);
    assert.equal(replay.status, 201);
    assert.equal(replay.headers["idempotent-replayed"], "true");
    assert.equal(replay.text, first.text);
    assert.deepEqual((await server.store.agents.list()).map((one) => one.id), [first.json.agent_id]);
  });
}

async function monitorWithoutChannel(t, options = {}) {
  fixture(t);
  const { api } = await serve(t, { runner: false, mcpStandIns: true, ...options });
  const slack = await startFakeMcp({ name: "slack" });
  t.after(() => slack.close());
  slack.tools.SLACK_SEND_MESSAGE = {
    description: "Send a note.",
    input: { type: "object", properties: { channel: { type: "string" } } },
    run: () => assert.fail("apply must not send a message"),
  };
  const saved = await api("PUT", "/settings/mcp-servers/slack", {
    url: slack.url, auth: { type: "none" }, source: "composio", toolkit: "slack",
  });
  assert.equal(saved.status, 200);
  const tool = "mcp:slack/SLACK_SEND_MESSAGE";
  const body = { parameters: { competitors: "Example (example.invalid)" }, grants: [tool] };
  const apply = (args) => api("POST", "/templates/market-monitor/apply", args);
  const plan = await apply({ ...body, dry_run: true });
  const commit = await apply(body);
  assert.deepEqual([plan.status, commit.status], [200, 201]);
  return { tool, planned: plan.body.plan.warnings, applied: commit.body.warnings };
}

test("plan and commit give the same warning for an omitted destination after the missing toolkit", async (t) => {
  const { tool, planned, applied } = await monitorWithoutChannel(t);
  for (const warnings of [planned, applied]) {
    assert.deepEqual(warnings.slice(0, 2).map((one) => one.field), ["mcp.gmail", "pins." + tool]);
    assert.deepEqual(warnings[1], {
      field: "pins." + tool, reason: "not_set_up_here",
      message: tool + "'s arguments are fixed by the channel parameter, which was not given, so the agent was made with " +
        tool + " set to deny: it can't call it at all. Apply again with channel set to let it.",
    });
  }
});

test("plan and commit warn about an omitted pin before the capped agent's unpriced model", async (t) => {
  // The gateway model is absent from the catalog. No run starts or contacts the gateway.
  withEnv(t, {
    AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "not-a-catalog-model",
    AGENT_MODEL_API_KEY: randomUUID(),
  }, ["AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const { tool, planned, applied } = await monitorWithoutChannel(t, { faux: undefined });
  for (const [stage, warnings] of [["plan", planned], ["commit", applied]]) {
    const fields = warnings.map((one) => one.field);
    const pin = fields.indexOf("pins." + tool);
    const model = warnings.findIndex((one) => one.field === "definition.model" && one.message.includes("has no price here"));
    assert.ok(pin >= 0 && pin < model, `${stage}: expected pin before model warning, got ${fields.join(", ")}`);
  }
});

test("a mixed listing waits for the regular shell before asking for a sandbox", async () => {
  const { templateCatalogRoutes } = await import("../dist/routes/template-catalog.js");
  const shell = { name: "reader", computer: ["shell"], mcp: [], skills: {} };
  const film = { ...shell, name: "film", needs: ["ffmpeg"] };
  const calls = [];
  const catalog = templateCatalogRoutes({
    registry: { list: () => [film, shell] },
    async shellHere(...args) {
      calls.push(args);
      await Promise.resolve();
      calls.push("answered");
      return { none: "no shell" };
    },
    tiersHere: async () => () => null,
    send: (_, status, body) => ({ status, body }),
  });
  const reply = await catalog.listTemplates();
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.templates.map((one) => one.name), ["film", "reader"]);
  assert.deepEqual(calls, [[], "answered", [{ sandbox: true }], "answered"]);
});

test("import, detail and a mixed list agree on no box, shell fallback and a sandbox requirement", async (t) => {
  fixture(t);
  const server = await serve(t, { runner: false });
  const plain = await upload(server, "plain", "tools: []");
  const fallback = await upload(server, "fallback", "tools: [read, bash]\ncomputer: [shell, none]");
  const sandbox = await upload(server, "film", "tools: [read, bash]\ncomputer: [shell]\nneeds: [ffmpeg]");
  const listed = (await server.api("GET", "/templates")).body.templates;
  assert.equal(plain.computer_here, null);
  assert.deepEqual({ ...fallback.computer_here, note: null }, {
    entry: "none", computer: { kind: "none" }, shell: null, dropped: ["bash"], note: null,
  });
  assert.match(fallback.computer_here.note, /without bash/);
  assert.deepEqual({ ...sandbox.computer_here, note: null }, {
    entry: null, computer: null, shell: null, dropped: [], note: null,
  });
  assert.match(sandbox.computer_here.note, /^The film template needs a sandbox that has ffmpeg,/);
  for (const pkg of [plain, fallback, sandbox]) {
    const detail = await server.api("GET", "/templates/" + encodeURIComponent(pkg.id));
    const line = listed.find((one) => one.id === pkg.id);
    assert.equal(detail.status, 200);
    assert.equal(JSON.stringify(line.computer_here), JSON.stringify(pkg.computer_here));
    assert.equal(JSON.stringify(detail.body.template.computer_here), JSON.stringify(pkg.computer_here));
  }
});
