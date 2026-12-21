import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { IncomingMessage } from "node:http";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { GitHubConnect } from "../dist/github-connection.js";
import { RemoteConnectors } from "../dist/native/remote.js";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { SourcePreparationError } from "../dist/source-sync/prepare.js";
import { SourceSync } from "../dist/source-sync/registry.js";
import { connectable, startConnect } from "./github-support.mjs";
import { call, serve, serverLog } from "./support.mjs";

const now = Date.UTC(2026, 5, 1);
const extra = "fixture-secondary-token-for-the-callback-contract";
const root = "/v2/connectors";
const target = {
  runtime: "codex", machine_id: "fixture-machine", project: "/fixture/project", selector: { kind: "project" },
  version: "fixture", model: null, fingerprint: "a".repeat(64), configuration: [], skills: [], mcp_servers: [],
  connected: true, state: "ready", issues: [],
  capabilities: { launch: true, learning: true, workflows: false, approval: "unavailable", usage: true },
};

function guard(t, secrets) {
  const warnings = [];
  const errors = t.mock.method(ApiError.prototype, "body");
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  function clean(...values) {
    const text = JSON.stringify(values);
    assert.ok(!secrets.some((value) => text.includes(value)), "fixture value escaped");
  }
  t.after(() => clean(warnings, errors.mock.calls.map((c) => c.this.message)));
  return clean;
}

test("browser callbacks keep the two cookies ordered and bind only the initiating browser", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const server = await connectable(t, { runner: false, shed: false });
  const { github, port } = server;
  const clean = guard(t, [server.token, github.app.webhook_secret, github.app.client_secret, github.app.pem.split("\n")[1]]);
  t.after(() => clean(server.lines));
  const installed = t.mock.method(GitHubConnect.prototype, "installed");
  github.installations.clear();
  const start = await startConnect(server);
  const state = start.body.state;
  const prefix = "/v2/integrations/github/";
  const settings = "https://agents.example.test/#/settings/github?github=";
  function cookie(value, path, age) {
    const suffix = createHash("sha256").update(value).digest("hex").slice(0, 16);
    return "agentrun-github-" + port + "-" + suffix + "=" + (age ? value : "") +
      "; HttpOnly; SameSite=Lax; Path=" + prefix + path + "; Max-Age=" + age + "; Secure";
  }
  async function redirect(path, given) {
    const { headers, status, text } = await call(port, {
      path: prefix + path, headers: { cookie: given, "x-forwarded-proto": "https" },
    });
    clean(headers, text);
    assert.deepEqual([status, text, headers["cache-control"]], [302, "", "no-store"]);
    return [headers.location, headers["set-cookie"]];
  }
  const back = "callback?code=code-1&state=" + state;
  const invalid = settings + "error&reason=state_invalid";
  assert.deepEqual(await redirect(back), [invalid, undefined]);
  const first = start.headers.get("set-cookie").split(";")[0];
  const [location, cookies] = await redirect(back, first);
  const install = new URL(location).searchParams.get("state");
  assert.match(install, /^[A-Za-z0-9_-]{32,}$/);
  assert.equal(location, "https://github.com/apps/agentrun-test-app/installations/new?state=" + install);
  const clear = cookie(state, "callback", 0);
  const next = cookie(install, "installed", 3600);
  assert.deepEqual(cookies, [clear, next]);
  assert.deepEqual(await redirect(back, first), [invalid, [clear]]);

  github.installations.set(777, { account: "acme", suspended_at: null });
  const path = "installed?installation_id=777&state=" + install;
  assert.deepEqual(await redirect(path, first), [settings + "connected", undefined]);
  assert.equal(github.requests.filter((r) => r.url === "/app/installations/777").length, 0);
  assert.deepEqual(await redirect(path, next.split(";")[0]), [settings + "connected", [cookie(install, "installed", 0)]]);
  assert.deepEqual(installed.mock.calls.map((c) => c.arguments.slice(0, 2)), [["777", null], ["777", install]]);
  assert.equal(github.requests.filter((r) => r.url === "/app/installations/777").length, 1);
});

async function connector(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const log = serverLog(t);
  const server = await serve(t, { runner: false, shed: false, token: "fixture-primary-token-for-the-callback-contract",
    tokens: [{ id: "second", token: extra }] });
  const secrets = [server.token, extra];
  const clean = guard(t, secrets);
  t.after(() => clean(log.text()));
  async function request(path, token, body, status = 200, method = "POST", headers = {}) {
    const reply = await call(server.port, { method, path, body, headers: {
      authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": "callback-1", ...headers,
    } });
    clean(reply.headers);
    const { enrollment_token, credential, ...publicFields } = reply.json ?? {};
    if (credential || enrollment_token) {
      assert.ok(path === root || path === root + "/enrollment");
      secrets.push(credential ?? enrollment_token);
      clean(publicFields);
    } else clean(reply.text);
    assert.equal(reply.status, status, path);
    assert.equal(reply.headers["cache-control"], "no-store");
    return reply;
  }
  const capabilities = { native_execution: true, history_import: true, config_sync: true };
  const enrollment = await request(root + "/enrollment", server.token, { label: "fixture", capabilities });
  const enroll = enrollment.json.enrollment_token;
  const registration = { installation_id: "source", operation_id: "register", capabilities };
  const registered = await request(root, enroll, registration);
  const { credential, connector: { id } } = registered.json;
  const expected = {
    connector: { id, connector_id: id, label: "fixture", created_at: "2026-06-01T00:00:00.000Z", last_seen_at: null,
      status: "offline", capabilities: { observe: true, ...capabilities }, targets: [] },
    credential, credential_expires_at: "2026-07-01T00:00:00.000Z",
  };
  assert.ok(registered.text === JSON.stringify(expected), "registration wire format");
  assert.ok((await request(root, enroll, registration)).text === registered.text, "registration replay");
  const post = (path, body, status, headers, token = credential) =>
    request(root + "/" + id + path, token, body, status, "POST", headers);
  const input = { target_id: "project", target };
  const imported = await post("/import", input);
  assert.equal((await post("/import", input)).text, imported.text);
  return { id, server, post, request, clean, credential, agent: imported.json.agent_id };
}

function refusal(code, message, fields = {}) {
  return JSON.stringify({ error: { code, message, retryable: code === "unavailable", request_id: "callback-1", ...fields } });
}

test("each connector request authenticates its own receiver and preserves history and command bytes", async (t) => {
  const methods = RemoteConnectors.prototype;
  const auth = t.mock.method(methods, "authenticate");
  const imports = t.mock.method(methods, "importTarget");
  const { id, server, post, request, credential, agent, clean } = await connector(t);
  assert.ok(imports.mock.calls[0].arguments[2] !== imports.mock.calls[1].arguments[2]);
  await request("/v2/agents", credential, undefined, 401, "GET");
  const poll = t.mock.method(methods, "poll");
  assert.equal((await post("/poll", { worker_id: "worker" })).text,
    JSON.stringify({ commands: [], cancelled: [], server_time: now, lease_ttl_ms: 30000 }));
  const history = t.mock.method(methods, "importHistory");
  const packet = {
    source: "codex", id: "source-session", startedAt: "2026-01-01T09:00:00Z", endedAt: "2026-01-01T09:01:00Z",
    state: "completed", model: "fixture", activeMs: 60000, firstPrompt: "Inspect the project.",
    turns: [{ role: "user", text: [server.token, extra, credential].join(" "), at: Date.parse("2026-01-01T09:00:00Z") }],
  };
  const historyPath = "/targets/project/history";
  const page = await post(historyPath, { sessions: [packet] });
  assert.equal(page.json.imported, 1);
  assert.equal((await post(historyPath, { sessions: [packet] })).json.already, 1);
  assert.ok(JSON.stringify(history.mock.calls[0].arguments[3]) === JSON.stringify([server.token, extra, credential]));
  const rows = await server.store.runs.list({ agentId: agent });
  assert.equal(rows.length, 1);
  clean(rows);
  const events = t.mock.method(methods, "events", async (_id, command, body) => ({ command, body }));
  const complete = t.mock.method(methods, "complete", async (_id, command, body) => ({ command, body }));
  const command = "/commands/task%2D1";
  const batch = { sequence: 1, events: [{ type: "message", text: "working" }] };
  assert.equal((await post(command + "/events", batch)).text, JSON.stringify({ command: "task-1", body: batch }));
  for (const cost_usd of [null, 0, 0.012345]) {
    const body = { result: "ok", usage: { cost_usd } };
    for (let i = 0; i < 2; i++) {
      assert.equal((await post(command + "/complete", body)).text, JSON.stringify({ command: "task-1", body }));
    }
  }
  const revoke = t.mock.method(methods, "revoke");
  const gone = await request(root + "/" + id, credential, undefined, 200, "DELETE");
  assert.equal(gone.json.connector.status, "revoked");
  const calls = [imports, poll, history, events, complete, revoke].flatMap((method) => method.mock.calls);
  assert.equal(auth.mock.calls.length, calls.length);
  assert.equal(new Set(calls.map((c) => c.this)).size, calls.length);
  calls.forEach((c, i) => {
    assert.ok(c.this === auth.mock.calls[i].this);
    assert.equal(c.arguments[0], id);
  });
  await post("/poll", {}, 401);
});

test("connector authentication precedes the four bounded body reads", async (t) => {
  const { post } = await connector(t);
  const read = IncomingMessage.prototype[Symbol.asyncIterator];
  const sizes = [];
  // Drain the real request, then report a single over-limit chunk without allocating a full snapshot.
  const descriptor = Object.getOwnPropertyDescriptor(IncomingMessage.prototype, Symbol.asyncIterator);
  t.after(() => {
    if (descriptor) Object.defineProperty(IncomingMessage.prototype, Symbol.asyncIterator, descriptor);
    else delete IncomingMessage.prototype[Symbol.asyncIterator];
  });
  IncomingMessage.prototype[Symbol.asyncIterator] = function () {
    const size = Number(this.headers["x-fixture-size"]);
    const chunks = read.call(this);
    if (!size) return chunks;
    sizes.push(size);
    return (async function* () {
      for await (const _ of chunks) { /* drain */ }
      yield { length: size };
    })();
  };
  for (const [path, limit] of [
    ["/poll", 1048576], ["/targets/project/history", 2000000],
    ["/commands/task/complete", 4000000], ["/targets/project/sync", 134217728],
  ]) {
    const headers = { "x-fixture-size": String(limit + 1) };
    const before = sizes.length;
    const refused = await post(path, {}, 401, headers, "ar_connector_invalid");
    assert.equal(refused.text, refusal("unauthenticated", "The connector credential is invalid, expired or revoked."));
    assert.equal(sizes.length, before);
    const over = await post(path, {}, 413, headers);
    assert.equal(over.text, refusal("payload_too_large", "the body is over " + limit + " bytes", { details: { limit: "max_body_bytes" } }));
    assert.equal(sizes.length, before + 1);
  }
});

const sync = "/targets/project/sync";
const grant = sync + "/grant";
function snapshot() {
  const { runtime, machine_id, project, selector } = target;
  const value = {
    version: 1, complete: true, source: { runtime, machine_id, project, selector }, entries: [], blobs: {},
    instructions: { text: "Keep the existing project.", layers: [] }, skills: [],
    configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [],
  };
  return { ...value, digest: sourceSnapshotDigest(value) };
}

test("target authority precedes grant checks, and even a matching snapshot replay must validate", async (t) => {
  const { id, post, server, agent } = await connector(t);
  const authority = t.mock.method(RemoteConnectors.prototype, "syncAuthority");
  const grants = t.mock.method(SourceSync.prototype, "grant");
  const publishes = t.mock.method(SourceSync.prototype, "publish");
  const reconcile = t.mock.method(SourceSync.prototype, "reconcile");
  const bad = await post(grant, { extra: true }, 422);
  assert.equal(bad.text, refusal("input_invalid", "A sync grant takes an empty object; export authority comes from connector enrollment."));
  assert.deepEqual(authority.mock.calls.map((c) => c.arguments), [[id, "project"]]);
  assert.equal(grants.mock.callCount(), 0);
  const granted = await post(grant, {});
  assert.equal(granted.json.enabled, true);
  assert.equal(reconcile.mock.callCount(), 1);
  const generation = granted.json.generation;
  const body = { generation, sequence: 0, snapshot: snapshot() };
  const accepted = await post(sync, body);
  assert.equal(accepted.json.snapshot, body.snapshot.digest);
  assert.equal((await post(sync, body)).text, accepted.text);
  const invalid = { ...body.snapshot, entries: [{ path: "../escape" }] };
  const malformed = await post(sync, { ...body, snapshot: invalid }, 422);
  assert.equal(malformed.text, refusal("input_invalid", "A snapshot path must remain inside its namespace."));
  assert.equal(publishes.mock.callCount(), 2);
  assert.equal(reconcile.mock.callCount(), 3);
  const failure = { generation, sequence: 1, code: "source_changed" };
  const failed = await post(sync + "/status", failure);
  assert.equal(failed.json.snapshot, body.snapshot.digest);
  assert.equal(failed.json.attempt.code, failure.code);
  const view = await server.api("GET", "/agents/" + agent + "/source");
  assert.equal(view.body.blockers[0].code, failure.code);
  assert.equal(reconcile.mock.callCount(), 3);
  const recovered = await post(sync, { ...body, sequence: 2 });
  assert.equal(recovered.json.snapshot, body.snapshot.digest);
  assert.equal(recovered.json.attempt.code, undefined);
  assert.equal(reconcile.mock.callCount(), 4);
});

test("grant and publish reconcile inside the write turn, propagating a server failure on either path", async (t) => {
  const { post, agent } = await connector(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const authorized = Promise.withResolvers();
  const trace = [];
  const original = RemoteConnectors.prototype.syncAuthority;
  let second = false;
  t.mock.method(RemoteConnectors.prototype, "syncAuthority", async function (...args) {
    const result = await original.apply(this, args);
    if (second) authorized.resolve();
    return result;
  });
  const grantRecord = { grant: true };
  const publishRecord = { saved: true };
  t.mock.method(SourceSync.prototype, "grant", async () => {
    trace.push("grant");
    return grantRecord;
  });
  t.mock.method(SourceSync.prototype, "publish", async () => {
    trace.push("publish");
    return publishRecord;
  });
  let failure;
  const reconcile = t.mock.method(SourceSync.prototype, "reconcile", async (id) => {
    assert.equal(id, agent);
    trace.push("reconcile");
    entered.resolve();
    await release.promise;
    trace.push("release");
    if (failure) throw failure;
  });
  const body = { generation: "fixture", sequence: 0, snapshot: snapshot() };
  const first = post(grant, {});
  // If reconciliation is omitted altogether, the first reply must fail this test instead of leaving it waiting.
  await Promise.race([entered.promise, first]);
  assert.deepEqual(trace, ["grant", "reconcile"]);
  second = true;
  const next = post(sync, body);
  try {
    await Promise.race([authorized.promise, next]);
    assert.deepEqual(trace, ["grant", "reconcile"]);
  } finally {
    release.resolve();
  }
  assert.equal((await first).text, '{"grant":true}');
  assert.equal((await next).text, '{"saved":true}');
  assert.deepEqual(trace, ["grant", "reconcile", "release", "publish", "reconcile", "release"]);
  for (const [path, input, result] of [[grant, {}, grantRecord], [sync, body, publishRecord]]) {
    for (const error of [new SourcePreparationError([]), new ApiError("input_invalid", "fixture preparation")]) {
      failure = error;
      assert.equal((await post(path, input)).text, JSON.stringify(result));
    }
    failure = new ApiError("unavailable", "fixture unavailable");
    assert.equal((await post(path, input, 503)).text, refusal("unavailable", failure.message));
    failure = new Error("fixture failure");
    const unexpected = await post(path, input, 500);
    assert.equal(unexpected.json.error.code, "internal");
  }
  assert.equal(reconcile.mock.callCount(), 10);
});
