// Exercise the HTTP handlers with a local store. No installation or repository is contacted.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { GitHubConnect, GitHubConnection } from "../dist/github-connection.js";
import { openStore } from "../dist/store/index.js";
import { Suggestions } from "../dist/suggestions.js";
import { Triggers } from "../dist/triggers.js";
import { inWorkspace } from "../dist/workspace-scope.js";
import { connectable, startConnect } from "./github-support.mjs";
import { call, clientOwnerSession, serve } from "./support.mjs";

const root = "/integrations/github";
const scans = "/suggestions/scans";
const workspace = "org:east";
const repo = "example/widgets";
const app = { app_id: "42", slug: "widgets", installations: [] };
const sha = (s) => createHash("sha256").update(s).digest("hex");

async function fixture(t, scoped = false) {
  const token = randomUUID();
  const lines = [];
  let db;
  const server = await serve(t, {
    runner: false, log: (line) => lines.push(line),
    ...(scoped ? { apiOnly: true, tokens: [{ id: "tenant", token }], workspaceTokens: ["tenant"] } : {}),
    openStore: async (options) => (db = await openStore(options)),
  });
  const port = new URL(server.baseUrl).port;
  const clean = (value) => {
    for (const secret of [token, server.token]) {
      if (secret) assert.ok(!JSON.stringify(value).includes(secret), "a private value escaped");
    }
  };
  t.after(() => clean(lines));
  async function request(method, path, body, headers) {
    const reply = await call(port, { method, path: "/v2" + path, body, headers: {
      "x-request-id": "suggestions-contract", "content-type": "application/json",
      authorization: "Bearer " + (scoped ? token : server.token),
      ...(scoped ? { "agentrun-workspace": workspace } : {}), ...headers,
    } });
    clean(reply);
    return reply;
  }
  return { server, db, request, lines };
}

function answer(reply, status, expected, location) {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.text, JSON.stringify(expected));
  assert.equal(reply.headers.location, location);
}

test("each operator read repairs first with a fresh callback on the same receiver", async (t) => {
  const { request } = await fixture(t);
  const trace = [], callbacks = new Set(), receivers = new Set();
  t.mock.method(GitHubConnect.prototype, "reconcile", async function (turnOff) {
    receivers.add(this);
    callbacks.add(turnOff);
    trace.push("repair");
  });
  t.mock.method(GitHubConnection.prototype, "view", () => { trace.push("view"); return app; });
  const repos = { repositories: [], truncated: false, unread: [] };
  t.mock.method(GitHubConnect.prototype, "repositories", async function (signal) {
    receivers.add(this);
    trace.push("repositories");
    assert.equal(signal.aborted, false);
    return repos;
  });
  answer(await request("GET", root), 200, { connected: true, ...app });
  const listing = await request("GET", root + "/repositories");
  answer(listing, 200, repos);
  assert.equal(listing.headers["cache-control"], "no-store");
  const suggestions = await request("GET", "/suggestions?status=all");
  answer(suggestions, 200, {
    github: { connected: true, app: "widgets", installations: [], install_url: "https://github.com/apps/widgets/installations/new" },
    repositories: [], suggestions: [],
  });
  assert.equal(suggestions.headers["cache-control"], "no-store");
  assert.deepEqual(trace, ["repair", "view", "repair", "repositories", "repair", "view"]);
  assert.equal(receivers.size, 1);
  assert.equal(callbacks.size, 3);
});

test("a scoped read neither consults the operator App nor repairs or mints", async (t) => {
  const { request } = await fixture(t, true);
  const seen = [];
  for (const method of ["reconcile", "repositories", "repoInstallation", "tokenWith"]) {
    t.mock.method(GitHubConnect.prototype, method, async () => { seen.push(method); });
  }
  t.mock.method(GitHubConnection.prototype, "view", () => { seen.push("view"); return app; });
  answer(await request("GET", root), 200, { connected: false });
  answer(await request("GET", root + "/repositories"), 409, { error: {
    code: "github_not_connected", message: "a workspace doesn't use this server's GitHub App, so only public repositories are read",
    retryable: false, request_id: "suggestions-contract",
  } });
  answer(await request("GET", "/suggestions"), 200, {
    github: { connected: false, app: null, installations: [], install_url: null }, repositories: [], suggestions: [],
  });
  assert.deepEqual(seen, []);
});

test("the connection cookie binds the actual port and returned state", async (t) => {
  const server = await connectable(t, { runner: false });
  const { body, headers, status } = await startConnect(server);
  assert.equal(status, 200);
  const port = new URL(server.baseUrl).port;
  const state = body.state;
  assert.equal(headers.get("set-cookie"), "agentrun-github-" + port + "-" + sha(state).slice(0, 16) + "=" + state
    + "; HttpOnly; SameSite=Lax; Path=/v2/integrations/github/callback; Max-Age=3600; Secure");
  assert.ok(!JSON.stringify([body, headers.get("set-cookie"), server.lines]).includes(server.token));
});

test("disconnect removes the App before turning triggers off and logging", async (t) => {
  const { server, request, lines } = await fixture(t);
  const { cookie, origin } = await clientOwnerSession(server);
  const trace = [];
  t.mock.method(GitHubConnection.prototype, "view", () => app);
  t.mock.method(GitHubConnection.prototype, "settingsUrl", () => "https://example.test/settings");
  t.mock.method(GitHubConnection.prototype, "remove", async () => { trace.push("remove"); });
  t.mock.method(Triggers.prototype, "turnOff", async (kind, why) => {
    assert.equal(kind, "github");
    assert.equal(why, "GitHub was disconnected from this server: connect it again in Settings, then turn the trigger on.");
    assert.ok(!lines.some((line) => line.includes("github_disconnected")));
    trace.push("off");
    return 2;
  });
  answer(await request("DELETE", root, undefined, { authorization: undefined, cookie, origin }), 200, {
    disconnected: true, triggers_off: 2, note: "Delete the App itself on GitHub: https://example.test/settings",
  });
  assert.deepEqual(trace, ["remove", "off"]);
  assert.equal(lines.filter((line) => line.includes("github_disconnected")).length, 1);
  assert.ok(!JSON.stringify(lines).includes(cookie));
});

async function editedScout(store, id, workspace) {
  const revision = { kind: "agentic", body: { instructions: "Keep the edit.", tools: [] } };
  await store.agents.create({ id, name: id, workspace }, {
    ...revision, id: id + "-old", package: { id: "agent-scout", version: "0.0.1", sha: null },
  });
  await store.agents.addRevision({ ...revision, id: id + "-edit", agentId: id });
}

test("a host reservation preserves an edited scout, release has no location and binding has one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, 1) });
  const { request, server: { store }, lines } = await fixture(t);
  await editedScout(store, "scout");
  const reserve = async () => {
    const res = await request("POST", scans, { repo, start: "host" });
    const scan = res.json.scan;
    assert.match(scan, /^[a-f0-9-]{36}$/);
    answer(res, 200, { repo, agent_id: "scout", input: {
      content: "Scan https://github.com/example/widgets for the places in its app where an AI agent would do real work, as your scout skill says.",
    }, scan, status: "starting" });
    return scan;
  };
  const released = await reserve();
  answer(await request("POST", scans, { repo, scan: released }), 200, { repo, status: "released" });
  const scan = await reserve();
  assert.notEqual(scan, released);
  assert.deepEqual(await store.runs.list({ agentId: "scout" }), []);
  assert.equal((await store.agents.get("scout")).currentRevision, "scout-edit");
  assert.equal(lines.filter((line) => line.includes("scout_update_skipped")).length, 2);
  await store.runs.create({ id: "job", agentId: "scout", revisionId: "scout-edit" }, { body: { input: { content: "Scan." } } });
  for (let attempt = 0; attempt < 2; attempt++) {
    answer(await request("POST", scans, { repo, scan, run_id: "job" }), 202,
      { repo, run_id: "job", agent_id: "scout", status: "running", already_running: false }, "/v2/runs/job");
  }
});

test("the scout reads the served status, failure text and end time for its run", async (t) => {
  const now = Date.UTC(2026, 6, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  let readRun;
  t.mock.method(Suggestions.prototype, "list", async function () { readRun = this.deps.readRun; return {}; });
  const { server: { store }, request } = await fixture(t);
  answer(await request("GET", "/suggestions"), 200, {});
  assert.equal(await readRun("missing"), undefined);
  await editedScout(store, "scout");
  await store.runs.create({ id: "broken", agentId: "scout", revisionId: "scout-edit" }, { body: { input: { content: "Scan." } } });
  const claim = await store.claim("broken", "local", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "failed", summary: "The model refused.", endedAt: now + 1000 });
  const reply = await request("GET", "/runs/broken");
  assert.equal(reply.status, 200);
  assert.equal(reply.json.status, "failed");
  assert.ok(reply.json.error.message);
  assert.deepEqual(await readRun("broken"), { status: "failed", error: reply.json.error.message, endedAt: now + 1000 });
});

test("scouts share work only in one workspace on one server and clear a failed lookup", async (t) => {
  // Observe the promises themselves. The two HTTP responses cannot show whether the work was shared.
  let deps;
  t.mock.method(Suggestions.prototype, "list", async function () { deps = this.deps; return {}; });
  async function capture() {
    const { request, db } = await fixture(t);
    answer(await request("GET", "/suggestions"), 200, {});
    return { db, scout: deps.scoutAgent };
  }
  const a = await capture(), b = await capture();
  await editedScout(a.db, "east", workspace);
  await editedScout(a.db, "west", "org:west");
  await editedScout(b.db, "other", workspace);
  const hold = Promise.withResolvers();
  const list = a.db.agents.list.bind(a.db.agents);
  let first = true;
  t.mock.method(a.db.agents, "list", async (options) => {
    if (first) { first = false; await hold.promise; }
    return list(options);
  });
  const pending = inWorkspace(workspace, a.scout);
  const rejected = assert.rejects(pending, /lookup refused/);
  try {
    assert.equal(inWorkspace(workspace, a.scout), pending);
    const west = inWorkspace("org:west", a.scout), other = inWorkspace(workspace, b.scout);
    assert.notEqual(west, pending);
    assert.notEqual(other, pending);
    assert.deepEqual(await Promise.all([west, other]), ["west", "other"]);
  } finally {
    hold.reject(new Error("lookup refused"));
    await rejected;
  }
  const retry = inWorkspace(workspace, a.scout);
  assert.notEqual(retry, pending);
  assert.equal(await retry, "east");
});

test("the suggestion handlers preserve the name, signal, response status and body", async (t) => {
  const { request } = await fixture(t);
  const signals = new Set();
  t.mock.method(Suggestions.prototype, "get", async (id, signal, name) => {
    signals.add(signal);
    return { id, name };
  });
  for (const method of ["discard", "restore"]) {
    t.mock.method(Suggestions.prototype, method, async (id) => ({ method, id }));
  }
  t.mock.method(Suggestions.prototype, "create", async (id, body, signal) => {
    signals.add(signal);
    return { status: 201, body: { id, ...body } };
  });
  answer(await request("GET", "/suggestions/one?name=Two%20words"), 200, { id: "one", name: "Two words" });
  for (const method of ["discard", "restore"]) {
    answer(await request("POST", "/suggestions/one/" + method, {}), 200, { method, id: "one" });
  }
  answer(await request("POST", "/suggestions/one/create", { name: "Agent" }), 201, { id: "one", name: "Agent" });
  assert.equal(signals.size, 1);
  assert.equal([...signals][0].aborted, false);
});
