// Caller, fetch group and browser sends are checked on the raw path before
// workspace selection and before a start reads its body.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ROUTES } from "../dist/http-routes.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { agent, call, cookieOf, serve, withEnv } from "./support.mjs";

const caller = { "agentrun-caller": "reader@example.test" };
const group = { "agentrun-fetch-group": "team:one" };
const sends = { "agentrun-browser-sends": "run=3" };
const note = { "agentrun-browser-sends-note": "Ask the operator." };
const workspace = { "agentrun-workspace": "team:one" };
const badCaller = { "agentrun-caller": "two words" };
const badGroup = { "agentrun-fetch-group": "two words" };
const badSends = { "agentrun-browser-sends": "run=0" };
const wrong = "synthetic-wrong";
const requestId = "header-contract";
const named = "/v2/agents/reader/runs";
const inline = "/v2/runs";

const callerSyntax = "The AgentRun-Caller header is 1 to 128 letters, digits, ':', '.', '_', '@' or '-', sent once.";
const callerAuthority = "The AgentRun-Caller header is taken only on a request a server token (AGENTRUN_TOKENS) opens.";
const groupAuthority = "The AgentRun-Fetch-Group header is taken only on a request a server token (AGENTRUN_TOKENS) opens.";
const groupSyntax = "The AgentRun-Fetch-Group header is 1 to 128 letters, digits, ':', '.', '_' or '-', sent once.";
const groupRoute = "The AgentRun-Fetch-Group header is taken only on a run's start (POST /agents/{agent_id}/runs or POST /runs): send this request without it.";
const groupWorkspace = "The AgentRun-Fetch-Group header is taken only on a start that names no workspace: a workspace's runs are counted under the workspace (AgentRun-Workspace). Send one or the other.";
const sendsAuthority = "The AgentRun-Browser-Sends and AgentRun-Browser-Sends-Note headers are taken only on a request a server token (AGENTRUN_TOKENS) opens: a run's browser send limits are its operator's.";
const sendsRoute = "The AgentRun-Browser-Sends and AgentRun-Browser-Sends-Note headers are taken only on a run's start (POST /agents/{agent_id}/runs or POST /runs): send this request without them.";
const sendsSyntax = 'The AgentRun-Browser-Sends header is "run=<n>", "day=<n>" or both ("run=10; day=50"), each a whole number from 1 to 100,000, or "none" alone, sent once.';
const noteAlone = "The AgentRun-Browser-Sends-Note header is said after a refusal of the AgentRun-Browser-Sends limits: send it with them.";
const dayAlone = "A AgentRun-Browser-Sends day limit counts an account's runs together: name the account on the same start (AgentRun-Workspace or AgentRun-Fetch-Group), or send only a run limit.";

async function fixture(t, options = {}) {
  const logs = [];
  const server = await serve(t, { runner: false, log: (line) => logs.push(line), ...options });
  const credentials = [wrong, server.token];

  function checkPrivate(reply) {
    const text = JSON.stringify([reply, logs]);
    for (const value of credentials) assert.ok(!text.includes(value), "fixture credential escaped");
  }

  async function request(headers, { method = "POST", path = inline, token = server.token, body = "{" } = {}) {
    const start = logs.length;
    const reply = await call(server.port, {
      method, path,
      headers: {
        host: "127.0.0.1:7340",
        "x-request-id": requestId,
        "content-type": "application/json",
        authorization: token === null ? undefined : "Bearer " + token,
        ...headers,
      },
      body: method === "GET" ? undefined : body,
    });
    checkPrivate(reply);
    const failures = logs.slice(start)
      .filter((line) => line.includes(" event=auth_failed "))
      .map((line) => line.slice(line.indexOf("route=")));
    return { reply, failures };
  }

  async function refuse(headers, message, options, failures = []) {
    const result = await request(headers, options);
    assert.deepEqual(result.failures, failures);
    const { reply } = result;
    assert.equal(reply.status, 400, reply.text);
    assert.equal(reply.text, JSON.stringify({
      error: { code: "bad_request", message, retryable: false, request_id: requestId },
    }));
    const stable = Object.entries(reply.headers).filter(([key]) =>
      ["x-request-id", "content-type", "cache-control", "x-content-type-options", "agentrun-workspace"].includes(key));
    assert.deepEqual(stable, [
      ["x-request-id", requestId],
      ["content-type", "application/json"],
      ["cache-control", "no-store"],
      ["x-content-type-options", "nosniff"],
    ]);
  }

  async function noStarts() {
    const { status, body } = await server.api("GET", "/runs");
    assert.equal(status, 200);
    assert.deepEqual(body.runs, []);
  }
  return { server, request, refuse, noStarts, credentials };
}

// Exercise the dated responses before any real-time key creation. UUIDv7
// keeps the previous millisecond if the clock goes backwards.
for (const [path, day, digest] of [
  [named, 1, "2a145dd593a19d6a231350320b1bdb9845a436602cbc76417f3daa85c8a204c6"],
  [inline, 2, "cc540a731bb44d2d36a3939e6202fd329cdd27e21a825318d7864b55811d3de9"],
]) {
  test(`${path} keeps the caller, group and send limits on the first start and replay`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 7, day) });
    const random = crypto.getRandomValues.bind(crypto);
    t.mock.method(crypto, "getRandomValues", (bytes) =>
      bytes instanceof Uint8Array && bytes.length === 16 ? bytes.fill(41) : random(bytes));
    const { server, request } = await fixture(t);
    if (path === named) {
      const made = await server.api("POST", "/agents", agent("reader", { tools: [] }));
      assert.equal(made.status, 201);
    }
    const runId = `018f7d21-5af1-72ad-8000-00000000000${day}`;
    const body = {
      run_id: runId,
      input: { content: "Hello" },
      ...(path === inline && {
        external: { source: "fixture", kind: "expert", id: "reader", version: 1 },
        definition: { name: "Reader", instructions: "Answer.", tools: [] },
      }),
    };
    const headers = {
      ...caller,
      ...group,
      "agentrun-browser-sends": "run=3; day=15",
      ...note,
      "idempotency-key": "start",
    };
    const options = { path: path + "?view=brief", body };
    const first = await request(headers, options);
    assert.deepEqual(first.failures, []);
    assert.equal(first.reply.status, 202, first.reply.text);
    assert.equal(first.reply.headers.location, inline + "/" + runId);
    assert.equal(first.reply.headers["idempotent-replayed"], undefined);
    assert.equal(createHash("sha256").update(first.reply.text).digest("hex"), digest);

    const retry = await request(headers, options);
    assert.deepEqual(retry.failures, []);
    assert.equal(retry.reply.status, 202);
    assert.equal(retry.reply.headers.location, first.reply.headers.location);
    assert.equal(retry.reply.headers["idempotent-replayed"], "true");
    assert.equal(retry.reply.text, first.reply.text);

    const runs = server.store.runs;
    assert.deepEqual(await runs.fetchScope(runId), { name: "team:one", by: "group" });
    const launch = readLaunchBody((await runs.launch(runId)).body);
    assert.equal(launch.caller, "token:" + server.tokenIds[0] + "/reader@example.test");
    assert.deepEqual(launch.browserSends, { per_run: 3, per_day: 15, note: "Ask the operator." });
  });
}

test("a wrong bearer is logged only at the first refusing header, without the query", async (t) => {
  const { refuse, noStarts } = await fixture(t);
  const options = { path: inline + "?view=brief", token: wrong };
  const once = ["route=/v2/runs reason=wrong_token"];
  await refuse({ ...caller, ...group, ...sends }, callerAuthority, options, once);
  await refuse({ ...group, ...sends }, groupAuthority, options, once);
  await refuse(sends, sendsAuthority, options, once);
  await refuse({ ...badCaller, ...group, ...sends }, callerSyntax, options);
  await noStarts();
});

test("caller syntax wins before authority and the other header checks", async (t) => {
  const { refuse, noStarts } = await fixture(t);
  for (const value of ["", "x".repeat(129), ["reader", "other"]]) {
    await refuse({ "agentrun-caller": value, ...badGroup, ...badSends }, callerSyntax, { token: null });
  }
  await refuse({ ...caller, ...badGroup, ...badSends }, callerAuthority, { token: null });
  await refuse({ ...group, ...sends }, groupAuthority, { token: null });
  await refuse(note, sendsAuthority, { token: null });
  await noStarts();
});

test("a console key opens the API but cannot set caller, fetch group or browser sends", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: Buffer.alloc(32, 41).toString("base64") });
  const { server, credentials, refuse, noStarts } = await fixture(t, { accounts: true, openSetup: true });
  const origin = `http://127.0.0.1:${server.port}`;
  const headers = { origin, "content-type": "application/json" };
  const setup = await call(server.port, {
    method: "POST", path: "/v2/setup", headers, body: { password: "not-a-secret" },
  });
  assert.equal(setup.status, 201);
  const key = await call(server.port, {
    method: "POST", path: "/v2/settings/api-keys",
    headers: { ...headers, cookie: cookieOf(setup) },
    body: { name: "client" },
  });
  assert.equal(key.status, 201);
  const token = key.json.api_key;
  credentials.push(token);
  const who = await call(server.port, {
    path: "/v2/caller", headers: { authorization: "Bearer " + token },
  });
  assert.equal(who.json.kind, "workspace_key");
  await refuse(caller, callerAuthority, { token });
  await refuse(group, groupAuthority, { token });
  await refuse(sends, sendsAuthority, { token });
  await noStarts();
});

test("only POST on a raw start path can name a group or send limits", async (t) => {
  const { refuse, noStarts } = await fixture(t);
  for (const options of [
    { method: "GET", path: inline },
    { method: "PUT", path: named },
    { path: "/runs" },
    { path: "/v2/elsewhere" },
    { path: "/v2/other/%2E%2E/runs" },
    { path: "/v2/other/../runs" },
  ]) {
    await refuse(badGroup, groupRoute, options);
    await refuse(note, sendsRoute, options);
  }
  await noStarts();
});

test("fetch group wins over browser sends, then sends still run after a valid group", async (t) => {
  const { refuse, noStarts } = await fixture(t);
  for (const path of [named, inline]) {
    const options = { path: path + "?detail=full" };
    await refuse({ ...caller, ...badGroup, ...badSends }, groupSyntax, options);
    await refuse({ ...caller, ...group, ...badSends }, sendsSyntax, options);
    await refuse({ ...caller, ...group, ...note }, noteAlone, options);
    await refuse(note, noteAlone, options);
    await refuse({ "agentrun-browser-sends": "day=4" }, dayAlone, options);
  }
  await noStarts();
});

test("each present run-start header looks up its own operation until the first refusal", async (t) => {
  const { refuse } = await fixture(t);
  const pattern = ROUTES.find((route) => route.name === "createInlineRun").pattern;
  const matches = t.mock.method(pattern, "test");
  await refuse({ ...badCaller, ...group, ...badSends }, callerSyntax);
  assert.equal(matches.mock.callCount(), 0);
  await refuse({ ...badGroup, ...badSends }, groupSyntax);
  assert.equal(matches.mock.callCount(), 1);
  matches.mock.resetCalls();
  await refuse({ ...group, ...badSends }, sendsSyntax);
  assert.deepEqual(matches.mock.calls.map((c) => c.arguments), [["/runs"], ["/runs"]]);
});

test("group and workspace conflict before workspace handling, even without a valid body", async (t) => {
  for (const apiOnly of [false, true]) {
    const { refuse, noStarts } = await fixture(t, { apiOnly });
    const headers = { ...workspace, ...badGroup, ...badSends };
    await refuse(headers, groupWorkspace);
    await refuse(headers, groupWorkspace, { token: null });
    await refuse(headers, groupRoute, { method: "GET" });
    await refuse({ ...workspace, ...badSends }, sendsSyntax);
    await noStarts();
  }
});
