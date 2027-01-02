// Public responses that must survive a change to server startup or dispatch.
// Compare run reads byte for byte and the served OpenAPI document in key order.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { PRE_ROUTES } from "../dist/pre-routes.js";
import { ROUTES } from "../dist/server.js";
import { change, withChanges } from "./fixtures/timeline-changes.mjs";
import { checkServedOpenapi, response, servedOpenapi } from "./served-openapi.mjs";
import { answerFlow, serve } from "./support.mjs";

const now = Date.UTC(2026, 6, 1);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// No runner races these reads. One run awaits an approval, the other
// has a live claim held throughout the workflow graph read.
async function seed(store) {
  await store.agents.create(
    { id: "agent-1", name: "First agent" },
    { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } },
  );
  await store.runs.create(
    { id: "run-1", agentId: "agent-1", revisionId: "rev-1" },
    { body: { input: { message: "Fetch it." }, title: "One moment", place: { mode: "runner" } } },
  );
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const user = {
    id: await journal.mintId(),
    conversationId: 1,
    kind: "pi.user",
    model: [{ role: "user", content: "Fetch it.", timestamp: now }],
  };
  const call = {
    id: await journal.mintId(),
    conversationId: 1,
    kind: "pi.assistant",
    model: [{
      role: "assistant",
      stopReason: "tool_use",
      content: [{ type: "toolCall", id: "c1", name: "web_fetch", arguments: { url: "https://example.test" } }],
      usage: { cost: { total: 0 } },
      timestamp: now,
    }],
  };
  const ask = {
    id: await journal.mintId(),
    conversationId: 1,
    kind: "agentrun.ask",
    data: {
      callId: "c1",
      tool: "web_fetch",
      args: { url: "https://example.test" },
      requestedAt: new Date(now).toISOString(),
      price: 0.02,
    },
  };
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    { type: "entry", value: user },
    { type: "entry", value: call },
    { type: "entry", value: ask },
  ], BACKGROUND_CONTEXT);
  await store.release(claim);

  await store.agents.create(
    { id: "agent-2", name: "Workflow" },
    { id: "rev-2", kind: "workflow", body: { workflow: answerFlow() } },
  );
  await store.runs.create(
    { id: "run-2", agentId: "agent-2", revisionId: "rev-2" },
    { body: { input: { question: "Six times seven?" } } },
  );
  const held = await store.claim("run-2", "runner-b", { leaseMs: 60_000 });
  assert.equal(held.runId, "run-2");
}

test("dispatch keeps the order and match conditions of every route", () => {
  const routes = ROUTES.map(({ method, pattern, name, capability, raw }) => [
    method, pattern.source, pattern.flags, name, capability, raw,
  ]);
  assert.equal(routes.length, 299);
  const index = routes.findIndex(([, , , name]) => name === "importWorkspaceDiskFolder");
  assert.deepEqual(routes.splice(index - 1, 1), [
    ["POST", /^\/workspace\/disk\/runs\/switch$/.source, "", "switchWorkspaceDiskRuns", undefined, undefined],
  ]);
  assert.equal(routes.length, 298);
  assert.deepEqual(routes.filter(([, , , name]) => name.includes("KeptComputer")), [
    ["GET", /^\/kept-computers$/.source, "", "listKeptComputers", undefined, undefined],
    ["POST", /^\/runs\/([^/]+)\/kept-computer\/end$/.source, "", "endKeptComputer", undefined, undefined],
    ["POST", /^\/runs\/([^/]+)\/kept-computer\/until$/.source, "", "extendKeptComputer", undefined, undefined],
  ]);
  const inventory = routes.filter(([, , , name]) => name === "listEmbeddedReservations");
  assert.deepEqual(inventory, [["GET", /^\/embedded-device\/reservations$/.source, "", "listEmbeddedReservations", undefined, undefined]]);
  const handed = routes.filter(([, , , name]) => name === "handPullRequestEvent");
  assert.deepEqual(handed, [["POST", /^\/runs\/([^/]+)\/pull-request-events$/.source, "", "handPullRequestEvent", undefined, undefined]]);
  const heard = routes.filter(([, , , name]) => name === "handWakeEvent");
  assert.deepEqual(heard, [["POST", /^\/runs\/([^/]+)\/wake-events$/.source, "", "handWakeEvent", undefined, undefined]]);
  assert.equal(digest(JSON.stringify(routes)), "8264f566e50758203a55e26c8aad1638939530f7a315f8c8534f35803e2da539");
});

test("the handlers ahead of dispatch keep their precedence and paths", () => {
  assert.deepEqual(PRE_ROUTES, [
    { name: "share", paths: ["/r/{...path}"] },
    { name: "owner", paths: ["/v2/setup", "/v2/setup/import", "/v2/setup/code", "/v2/auth/{...path}"] },
    { name: "mcp", paths: ["/v2/mcp"] },
    { name: "llms", paths: ["/llms.txt"] },
    { name: "skill", paths: ["/skills/agentrun-serve/SKILL.md", "/skills/agentrun-create/{...path}"] },
    { name: "page", paths: ["/", "/assets/{...path}", "/artifact-frame.html", "/console", "/console/", "/setup", "/sign-in", "/share/{...path}"] },
    { name: "observations", paths: ["/api/v2/control", "/api/v2/control/{...path}"] },
    { name: "fileContent", paths: ["/v2/files/{file_id}/content"] },
    { name: "live", paths: ["/v2/runs/{run_id}/computer/live/{...path}", "/v2/runs/{run_id}/browser/live/{...path}"] },
  ]);
});

// Compare bytes before parsing. Each check also names the part of the
// response a client depends on, so a digest failure can be investigated
// by replaying one named request with the fixed inputs above.
async function page(server, path, sha256) {
  const bytes = await response(server, path, 200);
  assert.equal(digest(withChanges(bytes.toString(), now)), sha256, path);
  return JSON.parse(bytes);
}

async function refusal(server, path, status, code, message, authenticated = true) {
  const bytes = await response(server, path, status, { authenticated });
  const error = { code, message, retryable: false, request_id: "extraction-1" };
  assert.equal(bytes.toString(), JSON.stringify({ error }), path);
}

async function checkRuns(server) {
  const waiting = await page(server, "/runs/run-1", "b5b52566b4cf1a8081f80f2a9643969f4c52044f73d4a4565e268be6f675e8c5");
  assert.deepEqual(waiting.lost_turns, []);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.pending.kind, "approval");
  assert.equal(waiting.pending.call_id, "c1");
  assert.equal(waiting.console_url, "http://127.0.0.1:7340/#/runs/run-1");

  const working = await page(server, "/runs/run-2", "e9cdf1151772c21077ccf6dc715fd8abdd1a602481004ce71c0f69970af508b1");
  assert.deepEqual(working.lost_turns, []);
  assert.equal(working.status, "working");
  assert.equal(working.ended_at, null);
  assert.equal(working.kind, "workflow");

  const first = await page(server, "/runs?limit=1", "f3b2954b4db2f8fa67df3213af8f48f790d43396344c96394107e3750ef59a67");
  assert.deepEqual(first.runs.map((row) => row.run_id), ["run-2"]);
  assert.equal(first.next_cursor, "MQ");

  // All three routes below should return the same last page, byte for byte.
  const lastPage = "765369f0c3364be64294024551f1041ca679b13d1a7be1e9c743af96b23ab73c";
  for (const path of [
    "/runs?limit=1&cursor=MQ",
    "/runs?agent=agent-1&revision=rev-1",
    "/agents/agent-1/runs",
  ]) {
    const last = await page(server, path, lastPage);
    assert.deepEqual(last.runs.map((row) => row.run_id), ["run-1"], path);
    assert.equal(last.next_cursor, null, path);
  }

  const emptyWindow = "/runs?source=live&from=2026-07-01T00:00:00Z&to=2026-07-01T00:00:00Z";
  const empty = await response(server, emptyWindow, 200);
  assert.equal(empty.toString(), '{"runs":[],"next_cursor":null}');

  const usage = await page(server, "/runs/run-1/usage", "9a45e8433bc587099ea2e496067011427ca0e335b514edd420a85f41e18898d9");
  assert.equal(usage.reason, "running");
  assert.equal(usage.total, null);
  assert.equal(usage.lines, null);
}

async function checkTimeline(server) {
  // The server numbers changes from its start time. Follow the actual
  // cursor while checking the change it names on each page, including the
  // gap between the last row's change and the page's state watermark.
  const pages = [
    ["user_message", 1782864000000002, "27c19535d83ed0c0ce741b61435ff8a72c84eb31564d073a5f9c281f05610a7a"],
    ["tool_use", 1782864000000003, "949f4100c77478f09443ef96c90330a76ae9f6c5dd8d7273e8d5096a583459bd"],
    ["tool_approval_requested", 1782864000000004, "4623193acd790e4fd4809fa1137053907c92379b5563424af54e37577e0042f2"],
    ["usage", 1782864000000006, "729dadc9bece9b13ed14e45732436202c00ca2b7c0a582d89b6171a4183d44d7"],
  ];
  let after = "";
  for (const [index, [kind, next, hash]] of pages.entries()) {
    const path = `/runs/run-1/timeline?limit=1${after}`;
    const current = await page(server, path, hash);
    assert.deepEqual(current.rows.map((row) => row.kind), [kind], path);
    assert.equal(change(current.next_after, now), next, path);
    assert.equal(current.reset, index === 0, path);
    assert.equal(current.has_more, index < pages.length - 1, path);
    after = `&after=${current.next_after}`;
  }

  const caughtUp = await page(
    server, `/runs/run-1/timeline?limit=1${after}`,
    "88ee379799aae5415feb28837fb920aa8f93eb96cc16aebab49a88111234ef52",
  );
  assert.deepEqual(caughtUp.rows, []);
  assert.equal(caughtUp.unchanged, true);
  assert.equal(caughtUp.has_more, false);
  assert.equal(caughtUp.poll_after_ms, 1000);

  const reset = await page(server, "/runs/run-1/timeline?after=99", "2c4a06d29b93a628e257f7409ee2a6d7f34ddf273adca7aa47a112457ac4a969");
  assert.equal(reset.reset, true);
  assert.deepEqual(reset.rows.map((row) => row.kind), pages.map(([kind]) => kind));

  const whole = await page(server, "/runs/run-1/timeline?calls=whole", "ac2702bcb2c7857c2587b89da5437b8c25b2732a30d60e70f394b1da02549a57");
  assert.equal(whole.reset, true);
  assert.equal(Object.hasOwn(reset.rows[1], "tool_input"), false);
  assert.deepEqual(whole.rows[1].tool_input, { url: "https://example.test" });
  assert.equal(change(whole.next_after, now), 1782864000000012);
}

async function checkHead(server, restricted) {
  // HEAD follows GET's route matching, including authentication, profile
  // exclusions and errors. None of these replies should carry a body.
  for (const [path, status, authenticated] of [
    ["/runs/run-1", 200, true],
    ["/runs?limit=1", 200, true],
    ["/runs/missing", 404, true],
    ["/runs/run-1", 401, false],
    ["/openapi.json", restricted ? 404 : 200, false],
    ["/runs/run-2/graph", restricted ? 404 : 200, true],
  ]) {
    const body = await response(server, path, status, { method: "HEAD", authenticated });
    assert.equal(body.length, 0, path);
  }
}

async function checkRefusals(server) {
  for (const path of ["/runs", "/runs/run-1"]) {
    await refusal(server, path, 401, "unauthenticated",
      "this route needs Authorization: Bearer <the token in the data directory>", false);
  }
  await refusal(server, "/runs/missing", 404, "not_found", "no run missing");

  for (const [path, message] of [
    ["/runs?limit=0", "limit is an integer from 1 to 100"],
    ["/runs?archived=x", "archived is true or false"],
    ["/runs/run-1/timeline?limit=0", "limit is an integer from 1 to 500"],
    ["/runs?model=x&model=y", "model is one model as a run's metrics name it (provider/model); once"],
    ["/runs?source=live&source=live", "source is one source's name (claude-code, codex, ...), or live; once"],
    ["/runs?from=invalid", "from is one RFC 3339 date-time with its zone (2026-11-01T00:00:00Z, or an offset such as +01:00), to the millisecond; once"],
  ]) {
    await refusal(server, path, 400, "bad_request", message);
  }
}

test("the served contract and run reads stay stable with accounts and in API-only mode", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  // A second start must not append default_place again to places.required (openapi-repeat-starts.test.mjs).
  const { accounts, document } = await servedOpenapi(t);
  await checkServedOpenapi(document);
  const { schemas, securitySchemes } = document.components;
  const { paths } = document;
  for (const [path, method, operation] of [
    ["/embedded-device", "get", "getEmbeddedDevice"],
    ["/embedded-device/reservations", "get", "listEmbeddedReservations"],
    ["/embedded-device/pairings", "post", "createEmbeddedPairing"],
    ["/embedded-device/pair", "post", "pairEmbeddedDevice"],
    ["/embedded-device/attach", "get", "attachEmbeddedDevice"],
    ["/embedded-device/{provider}", "delete", "deleteEmbeddedDevice"],
    ["/embedded-device/events", "post", "receiveEmbeddedEvent"],
    ["/computers/events", "post", "receiveBoardEvent"],
  ]) assert.equal(paths[path][method].operationId, operation, path);
  for (const path of ["/embedded-device", "/embedded-device/reservations", "/embedded-device/attach"]) {
    const { responses } = paths[path].get;
    assert.deepEqual(responses[429], { $ref: "#/components/responses/RateLimited" }, path);
    assert.deepEqual(responses[503], { $ref: "#/components/responses/Unavailable" }, path);
  }
  const inventory = paths["/embedded-device/reservations"].get.responses[200].content["application/json"].schema;
  assert.equal(inventory.additionalProperties, false);
  assert.deepEqual(inventory.required, ["devices"]);
  const { minItems, maxItems, items } = inventory.properties.devices;
  assert.deepEqual([minItems, maxItems], [1, 16]);
  assert.equal(items.additionalProperties, false);
  assert.deepEqual(items.required, ["provider", "profile", "status"]);
  assert.deepEqual(Object.keys(items.properties), items.required);
  assert.deepEqual(items.properties.profile.enum, ["board.v1", "thermometer.v1"]);
  assert.deepEqual(items.properties.status.enum, ["unpaired", "online", "offline", "retired", "unavailable"]);

  const harnesses = schemas.Capabilities.properties.harnesses;
  assert.equal(harnesses["x-agentrun-serve"], "harness/7");
  assert.equal(schemas.Effort["x-agentrun-serve"], "effort/2");
  assert.deepEqual(schemas.Effort.enum, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(harnesses.items.properties.effort_levels.items.$ref, "#/components/schemas/Effort");
  assert.equal(harnesses.items.properties.model_effort_levels.additionalProperties.items.$ref, "#/components/schemas/Effort");

  const reserved = paths["/embedded-device/events"].post;
  const paired = paths["/computers/events"].post;
  const events = reserved.requestBody.content["application/json"].schema.oneOf;
  assert.equal(events.length, 2);
  const [event, reading] = events;
  assert.deepEqual(paired.requestBody.content["application/json"].schema, event);
  assert.equal(event.additionalProperties, false);
  assert.deepEqual(event.required, ["id", "type", "gap_ms", "peak"]);
  assert.deepEqual(Object.keys(event.properties), event.required);
  assert.equal(event.properties.type.const, "board.double_clap");
  assert.equal(reading.additionalProperties, false);
  assert.deepEqual(reading.required, ["id", "type", "metric", "unit", "value", "observed_at"]);
  assert.deepEqual(Object.keys(reading.properties), reading.required);
  assert.equal(reading.properties.type.const, "sensor.reading");
  assert.equal(reading.properties.metric.const, "temperature");
  assert.equal(reading.properties.unit.const, "F");
  assert.equal(reading.properties.value.type, "number");
  assert.equal(reading.properties.observed_at.type, "integer");
  // A single legacy grant still gets only an acknowledgement. A profile returns matching firing keys.
  const responses = reserved.responses[202].content["application/json"].schema.oneOf;
  assert.equal(responses.length, 2);
  const [legacy, profiled] = responses;
  assert.deepEqual(legacy.properties, { accepted: { const: true } });
  assert.equal(profiled.additionalProperties, false);
  assert.deepEqual(profiled.required, ["firings"]);
  assert.deepEqual(profiled.properties.firings.items, {
    type: "object", additionalProperties: false, required: ["key"],
    properties: { key: { type: "string", pattern: "^fir_[0-9a-f]{32}$" } },
  });
  assert.deepEqual(paired.responses[202].content["application/json"].schema.required, ["firings"]);
  const settings = schemas.DefinitionInput.properties.tool_settings.properties;
  const updating = paths["/settings/tools"].put.requestBody.content["application/json"].schema.properties;
  for (const fields of [settings, updating]) {
    const permission = fields.embedded.properties.permission;
    assert.deepEqual(permission.enum, ["allow", "deny"]);
    assert.equal(permission.description, fields.read.properties.permission.description);
  }
  assert.ok(schemas.Capabilities.required.includes("page_guard"));
  assert.ok(schemas.Capabilities.required.includes("result_guard"));
  assert.deepEqual(schemas.Capabilities.properties.result_guard.properties.injection.enum, ["off", "direct", "operator_gateway", "unavailable"]);
  assert.deepEqual(schemas.Capabilities.properties.page_guard.properties.route.enum, ["direct", "operator_gateway", "unavailable"]);
  assert.ok(schemas.RunErrorCode.enum.includes("media_failed"));
  assert.equal(schemas.Features.properties.operator_system.type, "boolean");
  assert.equal(schemas.Features.properties.inline_media_program.type, "boolean");
  assert.equal(schemas.RunCreateMedia.additionalProperties, false);
  assert.equal(schemas.RunCreateMedia.properties.definition, undefined);
  assert.equal(schemas.Features.properties.messages.properties.durable_steer.type, "boolean");
  assert.equal(schemas.Features.properties.messages.properties.durable_follow_up.type, "boolean");
  assert.equal(schemas.Features.properties.messages.properties.durable_answer.type, "boolean");
  assert.equal(schemas.Features.properties.messages.properties.durable_after_message.type, "boolean");
  assert.equal(schemas.MessageCreate.properties.follow_up_after.type, "string");
  assert.equal(schemas.Run.properties.completed_turn.type, "string");
  assert.equal(schemas.MessageCreate.properties.resolve_only.const, true);
  assert.equal(schemas.RunCreate.properties.operator_system.type, "string");
  assert.equal(schemas.RunCreateInline.properties.operator_system.type, "string");
  assert.equal(securitySchemes.ownerSession.name, "agentrun-7340-session");
  assert.deepEqual(schemas.Capabilities.properties.places.required, ["modes", "boxes", "allow", "default_place"]);

  // Start both servers before reading either timeline. A ChangeClock
  // starts above the last change that any server in this process issued.
  const apiOnly = await serve(t, { runner: false, apiOnly: true });
  for (const [profile, server] of [["accounts", accounts], ["API-only", apiOnly]]) {
    await seed(server.store);
    await t.test(`${profile} checks the same routes and credentials for HEAD`, () => checkHead(server, server === apiOnly));
    await t.test(`${profile} reads the held and waiting runs and both list pages`, () => checkRuns(server));
    await t.test(`${profile} follows the timeline and resets an old cursor`, () => checkTimeline(server));
    await t.test(`${profile} refuses anonymous reads and invalid filters`, () => checkRefusals(server));
  }

  await t.test("accounts serves the owner session and the held workflow graph", async () => {
    const session = await response(accounts, "/auth/session", 200, { authenticated: false });
    assert.equal(session.toString(),
      '{"accounts":true,"password_set":false,"signed_in":false,"secrets_writable":false,"secrets_reason":"sign_in","setup_code":false}');

    const graph = await page(accounts, "/runs/run-2/graph", "8fd287bf653750a7898fb68093e1875c15b143c608c2e1be55fa89f3e01502e8");
    assert.equal(graph.run.id, "run-2");
    assert.equal(graph.run.status, "working");
    assert.equal(graph.run.endedAt, null);
    assert.equal(graph.nodes["/root/steps/0"].status, "pending");
    assert.deepEqual(graph.effects, []);
    assert.deepEqual(graph.decisions, []);
    await refusal(accounts, "/runs/run-1/graph", 404, "not_found",
      "the run run-1 is an agentic run; only a workflow run has a graph");
  });

  await t.test("API-only refuses the document, owner session and graph before their handlers", async () => {
    for (const path of ["/openapi.json", "/auth/session", "/runs/run-1/graph", "/runs/run-2/graph"]) {
      await refusal(apiOnly, path, 404, "not_found",
        `this server serves the run API only (AGENTRUN_API_ONLY=1): /v2${path} is not served here`, path.startsWith("/runs/"));
    }
  });
});
