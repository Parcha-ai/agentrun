import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { format } from "node:util";
import { ApiKeys, API_KEY_SETTING } from "../dist/api-keys.js";
import { ApiError } from "../dist/errors.js";
import { openStore } from "../dist/store/index.js";
import { call, clientOwnerSession, launchFor, serve, serverLog, withEnv } from "./support.mjs";

const caller = "/v2/caller";
const keys = "/v2/settings/api-keys";
const bearer = (token) => ({ authorization: "Bearer " + token });
const refusal = (code, message) => JSON.stringify({ error: { code, message, retryable: false, request_id: "caller-1" } });
const loginWords = "Claude Code's login on this machine is on, and a Claude plan is one person's: an API key would let an app start runs on it. Turn the login off under Settings → Model keys first.";
const sessionWords = "A signed-in session is not revoked here: sign out to end it. DELETE /caller revokes an API key, sent as the request's bearer.";
const tokenWords = "This request carries the server's own token (AGENTRUN_TOKEN or AGENTRUN_TOKENS), which is not revoked here: change it where the server is started.";
const session = '{"kind":"session","key":null,"workspace":null}';

async function fixture(t, options = { accounts: true, openSetup: true }) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const hidden = (options.tokens ?? []).map((entry) => entry.token);
  const clean = (text) => assert.ok(!hidden.some((value) => text.includes(value)), "a private value escaped");
  const log = serverLog(t);
  const messages = [];
  const errors = t.mock.method(ApiError.prototype, "body");
  t.mock.method(console, "warn", (...args) => messages.push(format(...args)));
  const warning = (error) => messages.push(error.message);
  process.on("warning", warning);
  t.after(() => {
    process.off("warning", warning);
    clean(log.text() + messages.join("\n") + errors.mock.calls.map((c) => c.this.message).join("\n"));
  });
  let store;
  const server = launchFor(await serve(t, {
    runner: false, shed: false, log: (line) => messages.push(line),
    openStore: async (options) => (store = await openStore(options)),
    ...options,
  }));
  if (server.token) hidden.push(server.token);
  const owner = options.apiOnly ? undefined : await clientOwnerSession(server);
  if (owner) hidden.push(owner.cookie);

  async function request(method, path, status, headers = owner, body) {
    const reply = await call(server.port, {
      method, path, body,
      headers: { ...headers, "content-type": "application/json", "x-request-id": "caller-1" },
    }).catch((error) => {
      clean(error.message);
      throw error;
    });
    clean(JSON.stringify(reply.headers));
    clean(reply.text);
    assert.equal(reply.status, status, method + " " + path);
    assert.equal(reply.headers["cache-control"], "no-store");
    return reply;
  }

  async function make(name) {
    const headers = { ...owner, "idempotency-key": "make-" + name };
    const reply = await request("POST", keys, 201, headers, { name: "  " + name + "  " });
    const { id, created_at, api_key } = reply.json;
    assert.ok(typeof api_key === "string" && api_key.length > 0);
    assert.equal(typeof id, "string");
    assert.equal(new Date(created_at).toISOString(), created_at);
    hidden.push(api_key);
    clean(JSON.stringify(reply.headers));
    const view = {
      id, name, created_at, last_used_at: null,
      secret: { name: "api-key:" + id, set: true, source: "console", changed_at: created_at },
    };
    const normalized = reply.text.replaceAll(api_key, "[shown once]");
    assert.equal(normalized, JSON.stringify({ ...view, api_key: "[shown once]" }));
    const kept = await readFile(join(server.data, ".idempotency.json"), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    clean(kept);
    assert.ok(!kept.includes(headers["idempotency-key"]));
    clean(JSON.stringify(await store.settings.all({ prefix: API_KEY_SETTING })));
    return { id, view, headers: bearer(api_key) };
  }

  return { request, make, store, token: bearer(server.token) };
}

async function unauthorized(request, headers, method = "GET") {
  const reply = await request(method, caller, 401, headers);
  assert.equal(reply.headers["www-authenticate"], "Bearer");
  assert.equal(reply.text, refusal("unauthenticated", "this route needs Authorization: Bearer <the token in the data directory>"));
}

for (const [kind, options] of [["owner", { accounts: true, openSetup: true }], ["console", {}]]) {
  test(kind + " session precedes the server token and neither can revoke itself", async (t) => {
    const { request, token } = await fixture(t, options);
    const list = t.mock.method(ApiKeys.prototype, "list");
    const revoke = t.mock.method(ApiKeys.prototype, "revoke");
    await unauthorized(request, {});
    assert.equal((await request("GET", caller, 200)).text, session);
    assert.equal((await request("DELETE", caller, 403)).text, refusal("forbidden", sessionWords));
    assert.equal((await request("DELETE", caller, 409, token)).text, refusal("key_set_by_server", tokenWords));
    assert.equal((await request("GET", caller, 200)).text, session);
    assert.equal((await request("GET", caller, 200, token)).text,
      '{"kind":"server_token","key":{"id":"default","name":"default"},"workspace":null}');
    assert.equal(list.mock.callCount(), 0);
    assert.equal(revoke.mock.callCount(), 0);
  });
}

test("configured token and workspace follow the current request", async (t) => {
  const tokens = ["v2", "ops"].map((id) => ({ id, token: randomBytes(32).toString("hex") }));
  const { request } = await fixture(t, { apiOnly: true, tokens, workspaceTokens: ["v2"] });
  const [scoped, operator] = tokens;
  for (const [{ id, token }, scope] of [[scoped, "org:a"], [operator, "org:b"], [operator, null], [scoped, "org:c"]]) {
    const headers = bearer(token);
    if (scope) headers["agentrun-workspace"] = scope;
    const reply = await request("GET", caller, 200, headers);
    const workspace = scope && { id: scope, name: scope };
    assert.equal(reply.text, JSON.stringify({ kind: "server_token", key: { id, name: id }, workspace }));
  }
});

test("caller reads the current name from this server's list and keeps the kind without metadata", async (t) => {
  const { make, request } = await fixture(t);
  const create = t.mock.method(ApiKeys.prototype, "create");
  const first = await make("first");
  const second = await make("second");
  const listed = await request("GET", keys, 200);
  assert.equal(listed.text, JSON.stringify({ keys: [first.view, second.view], limit: 50 }));

  const original = ApiKeys.prototype.list;
  let name = "second";
  const list = t.mock.method(ApiKeys.prototype, "list", function (...args) {
    const view = original.apply(this, args);
    const key = view.keys.find((row) => row.id === second.id);
    if (name === undefined) view.keys = [first.view];
    else key.name = name;
    return view;
  });
  for (name of ["second", "updated", undefined]) {
    const key = name === undefined ? null : { id: second.id, name };
    const reply = await request("GET", caller, 200, second.headers);
    assert.equal(reply.text, JSON.stringify({ kind: "workspace_key", key, workspace: null }));
  }
  assert.equal(list.mock.callCount(), 3);
  for (const call of list.mock.calls) assert.ok(call.this === create.mock.calls[0].this);
});

test("two servers keep separate key services and caller metadata", async (t) => {
  const { make, request } = await fixture(t);
  const other = await serve(t, { runner: false, shed: false });
  const list = t.mock.method(ApiKeys.prototype, "list");
  const first = await make("local");
  const before = await request("GET", caller, 200, first.headers);
  const second = await call(other.port, { path: keys, headers: bearer(other.token) });
  assert.equal(second.status, 200);
  assert.equal(second.text, '{"keys":[],"limit":50}');
  assert.equal((await request("GET", caller, 200, first.headers)).text, before.text);
  const receivers = list.mock.calls.map((entry) => entry.this);
  assert.equal(receivers.length, 3);
  assert.ok(receivers[0] === receivers[2]);
  assert.ok(receivers[0] !== receivers[1]);
});

test("a queued create reads the login in its turn and list reads it before listing", async (t) => {
  const { request, store, make } = await fixture(t);
  const list = t.mock.method(ApiKeys.prototype, "list");
  assert.equal((await request("GET", keys, 200)).text, '{"keys":[],"limit":50}');
  const service = list.mock.calls[0].this;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const create = ApiKeys.prototype.create;
  const trace = [];
  const get = store.settings.get;
  t.mock.method(store.settings, "get", async function (key, ...rest) {
    const value = await get.call(this, key, ...rest);
    if (key === "claude_login") trace.push("login");
    return value;
  });
  const asked = t.mock.method(service, "create", function (body, refused) {
    trace.push("create");
    entered.resolve();
    return create.call(this, body, refused);
  });
  const original = service.list;
  t.mock.method(service, "list", function (...args) {
    trace.push("list");
    return original.apply(this, args);
  });
  const bad = await request("POST", keys, 400, undefined, "{");
  assert.equal(bad.text, refusal("bad_request", "the body is not JSON"));
  assert.equal(asked.mock.callCount(), 0);
  const held = service.inTurn(() => release.promise);
  const pending = request("POST", keys, 403, undefined, { name: "queued" });
  try {
    await Promise.race([entered.promise, pending]);
    assert.deepEqual(trace, ["create"]);
    assert.equal(typeof asked.mock.calls[0].arguments[1], "function");
    await store.settings.put("claude_login", { v: 1, place: "agentrun", only_me: true });
  } finally {
    release.resolve();
    await held;
  }
  assert.equal((await pending).text, refusal("forbidden", loginWords));
  assert.equal((await request("GET", keys, 200)).text, JSON.stringify({ keys: [], limit: 50, refused: loginWords }));
  assert.deepEqual(trace, ["create", "login", "login", "list"]);
  assert.equal((await store.settings.all({ prefix: API_KEY_SETTING })).length, 0);
  await store.settings.remove("claude_login");
  await make("allowed");
  assert.deepEqual(trace.slice(-2), ["create", "login"]);
});

for (const byCaller of [true, false]) {
  test((byCaller ? "caller" : "owner") + " revoke answers only after removal and leaves the sibling alone", async (t) => {
    const { request, store, make } = await fixture(t);
    const create = t.mock.method(ApiKeys.prototype, "create");
    const revoke = t.mock.method(ApiKeys.prototype, "revoke");
    const leaving = await make("leaving");
    const sibling = await make("staying");
    const path = byCaller ? caller : keys + "/" + leaving.id;
    const headers = byCaller ? leaving.headers : undefined;
    const trace = [];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const remove = store.settings.remove;
    t.mock.method(store.settings, "remove", async function (key) {
      if (key !== API_KEY_SETTING + leaving.id) return remove.call(this, key);
      trace.push("remove");
      entered.resolve();
      await release.promise;
      const result = await remove.call(this, key);
      trace.push("removed");
      return result;
    });
    // Observe the write itself. Delivery to the client could lag behind a premature reply.
    const write = ServerResponse.prototype.writeHead;
    t.mock.method(ServerResponse.prototype, "writeHead", function (...args) {
      if (this.req.url === path && this.req.method === "DELETE") trace.push("reply");
      return write.apply(this, args);
    });
    const pending = request("DELETE", path, 204, headers);
    try {
      await Promise.race([entered.promise, pending]);
      assert.deepEqual(trace, ["remove"]);
    } finally {
      release.resolve();
    }
    assert.equal((await pending).text, "");
    assert.deepEqual(trace, ["remove", "removed", "reply"]);
    assert.ok(revoke.mock.calls[0].this === create.mock.calls[0].this);
    assert.deepEqual(revoke.mock.calls[0].arguments, [leaving.id]);
    await unauthorized(request, leaving.headers);
    if (byCaller) await unauthorized(request, leaving.headers, "DELETE");
    else {
      const again = await request("DELETE", path, 404);
      assert.equal(again.text, refusal("not_found", "No API key has that id: it was revoked, or never created."));
    }
    assert.equal((await request("GET", keys, 200)).text, JSON.stringify({ keys: [sibling.view], limit: 50 }));
    const active = await request("GET", caller, 200, sibling.headers);
    assert.equal(active.text, JSON.stringify({ kind: "workspace_key", key: { id: sibling.id, name: "staying" }, workspace: null }));
  });
}
