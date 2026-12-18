import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { ServerResponse } from "node:http";
import { test } from "node:test";
import { format } from "node:util";
import { ComposioTriggers } from "../dist/composio-triggers.js";
import { ApiError } from "../dist/errors.js";
import { holdApiOnlyMcpOrigins } from "../dist/mcp-api-only-origins.js";
import { McpServersOverStore } from "../dist/mcp-servers-store.js";
import { openStore } from "../dist/store/index.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { call, clientOwnerSession, cookieOf, serve, serverLog, withEnv } from "./support.mjs";

const root = "/v2/settings/mcp-servers/";
const callback = "oauth/callback";
const registry = McpServersOverStore.prototype;
const digest = (text) => createHash("sha256").update(text).digest("hex");
const bearer = (token) => ({ authorization: "Bearer " + token });
const refusal = (code, message, extra) =>
  JSON.stringify({ error: { code, message, retryable: false, request_id: "settings", ...extra } });

async function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 5, 1) });
  const log = serverLog(t);
  const messages = [];
  const privateValue = randomBytes(24).toString("hex");
  const hidden = [privateValue, ...(options.tokens ?? []).map((entry) => entry.token)];
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const clean = (text) => assert.ok(!hidden.some((item) => text.includes(item)), "a private value escaped");
  const errors = t.mock.method(ApiError.prototype, "body");
  t.mock.method(console, "warn", (...args) => messages.push(format(...args)));
  const warning = (error) => messages.push(error.message);
  process.on("warning", warning);
  t.after(() => {
    process.off("warning", warning);
    clean(log.text() + messages.join("\n") + errors.mock.calls.map((c) => c.this.message).join("\n"));
  });
  let store;
  const server = await serve(t, {
    runner: false, shed: false, log: (line) => messages.push(line),
    openStore: async (options) => (store = await openStore(options)),
    ...options,
  });
  if (server.token) hidden.push(server.token);
  const owner = options.apiOnly ? undefined : await clientOwnerSession(server);
  async function request(method, target, status, body, headers = owner) {
    const reply = await call(server.port, {
      method, path: root + target, body,
      headers: { ...headers, "content-type": "application/json", "x-request-id": "settings" },
    }).catch((error) => {
      clean(error.message);
      throw error;
    });
    clean(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status, method + " " + target);
    assert.equal(reply.headers["cache-control"], target === "oauth/client.json" ? "public, max-age=3600" : "no-store");
    return reply;
  }
  return { server, store, privateValue, request, token: bearer(server.token) };
}

// Record the actual header write. A response sent before the held catalog read completes
// must fail even if its bytes arrive at the test client only after the read is released.
function holdCatalog(t, store, path, trace) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const list = store.mcp.servers;
  t.mock.method(store.mcp, "servers", async function (...args) {
    trace.push("catalog");
    entered.resolve();
    await release.promise;
    const rows = await list.apply(this, args);
    trace.push("listed");
    return rows;
  });
  const write = ServerResponse.prototype.writeHead;
  t.mock.method(ServerResponse.prototype, "writeHead", function (...args) {
    if (this.req.url.split("?")[0] === root + path) trace.push("reply");
    return write.apply(this, args);
  });
  return async (pending, action) => {
    try {
      await Promise.race([entered.promise, pending]);
      assert.deepEqual(trace, [action, "catalog"]);
    } finally {
      release.resolve();
    }
    const result = await pending;
    assert.deepEqual(trace, [action, "catalog", "listed", "reply"]);
    return result;
  };
}

test("the public client document keeps its cache policy and reads the attached address", async (t) => {
  const { request, server } = await fixture(t);
  const path = "oauth/client.json";
  const reply = await request("GET", path, 200, undefined, {});
  const origin = new URL(server.baseUrl).origin;
  assert.equal(reply.text, JSON.stringify({
    client_id: origin + root + path,
    client_name: "agentrun",
    redirect_uris: [origin + root + callback],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }));
  assert.equal(reply.headers["set-cookie"], undefined);
});

test("the sign-in start reads the live origin before parsing, and the callback waits for the catalog", async (t) => {
  const { request, server, store, privateValue } = await fixture(t);
  const path = "docs/oauth/start";
  const started = { authorization_url: "https://example.test/authorize?state=fixture" };
  const start = t.mock.method(registry, "oauthStart", async () => started);
  const trace = [];
  const redirect = "/#/settings/mcp";
  const finish = t.mock.method(registry, "oauthCallback", async function (query, signal) {
    assert.equal(query.get("state"), "fixture");
    assert.ok(signal instanceof AbortSignal);
    trace.push("callback");
    return redirect;
  });

  const other = "https://other.example.test";
  const origin = t.mock.getter(registry, "callbackOrigin", () => other);
  const refused = await request("POST", path, 409, "{");
  const page = other + "/#/settings/mcp";
  assert.equal(refused.text, refusal("wrong_origin",
    `This server's sign-in comes back to ${other}, and finishes only in a browser that started it there: open the console at ${page} and sign in from it.`,
    { details: { open: page } }));
  assert.equal(start.mock.callCount(), 0);
  origin.mock.restore();
  await request("POST", path, 400, "{");

  const target = callback + "?state=fixture";
  const denied = await request("GET", target, 403, undefined, {});
  assert.equal(denied.text, refusal("forbidden",
    "This sign-in was started in another browser, or its 10 minutes are over: start it again in Settings → MCP servers, in this browser."));
  assert.equal(finish.mock.callCount(), 0);
  const body = { url: "https://example.test/mcp", client_secret: privateValue };
  const opened = await request("POST", path, 200, body);
  assert.equal(opened.text, JSON.stringify(started));
  assert.equal(start.mock.callCount(), 1);
  assert.equal(start.mock.calls[0].arguments[0], "docs");
  assert.ok(start.mock.calls[0].arguments[1].client_secret === privateValue);
  const name = "agentrun-oauth-" + server.port + "-" + digest("fixture").slice(0, 16);
  const attrs = "; HttpOnly; SameSite=Lax; Path=" + root + callback + "; Max-Age=";
  assert.deepEqual(opened.headers["set-cookie"], [name + "=fixture" + attrs + "600"]);

  const wait = holdCatalog(t, store, callback, trace);
  const back = await wait(request("GET", target, 302, undefined, { cookie: cookieOf(opened) }), "callback");
  assert.equal(finish.mock.calls[0].this, start.mock.calls[0].this);
  assert.equal(back.headers.location, redirect);
  assert.equal(back.text, "");
  assert.deepEqual(back.headers["set-cookie"], [name + "=" + attrs + "0"]);
});

async function fake(t) {
  const service = await startFakeMcp({ token: () => true });
  t.after(() => service.close());
  return service;
}

test("refresh keeps listed prices and completes the catalog read before sending the answer", async (t) => {
  const mcp = await fake(t);
  const { request, store } = await fixture(t);
  const prices = { add: 0, delete_thing: 0.3, paid: 0.012345 };
  const save = t.mock.method(registry, "save");
  const saved = await request("PUT", "docs", 200, { url: mcp.url, auth: { type: "none" }, prices });
  const before = '{"add":0,"delete_thing":0.3,"paid":0.012345}';
  assert.equal(JSON.stringify(saved.json.prices), before);
  assert.equal(JSON.stringify((await store.mcp.server("docs")).prices), before);
  assert.deepEqual(saved.json.not_metered, ["slow_write"]);
  delete mcp.tools.delete_thing;
  mcp.tools.paid.description = "Updated description.";
  const trace = [];
  const refresh = registry.refresh;
  t.mock.method(registry, "refresh", async function (id, signal) {
    assert.equal(this, save.mock.calls[0].this);
    assert.equal(id, "docs");
    assert.equal(signal, save.mock.calls[0].arguments[2]);
    assert.ok(signal instanceof AbortSignal);
    const result = await refresh.call(this, id, signal);
    trace.push("refresh");
    return result;
  });
  const wait = holdCatalog(t, store, "docs/refresh", trace);
  const reply = await wait(request("POST", "docs/refresh", 200), "refresh");
  const after = '{"add":0,"paid":0.012345}';
  assert.equal(JSON.stringify(reply.json.server.prices), after);
  assert.equal(JSON.stringify((await store.mcp.server("docs")).prices), after);
  assert.deepEqual(reply.json.server.not_metered, ["slow_write"]);
  assert.deepEqual(reply.json.removed, ["delete_thing"]);
  assert.deepEqual(reply.json.changed, ["paid"]);
  assert.deepEqual(reply.json.added, []);
  const bytes = reply.text.replaceAll(new URL(mcp.url).origin, "https://fixture.invalid");
  // Keep every response byte except the fixture's random loopback origin.
  assert.equal(digest(bytes), "1cee7faadf08abfdcbb9bb9c7f91f1a47d0be53480960bb70e4e0346af326563");
});

test("scope refusal wins before refresh when the workspace origin is no longer listed", async (t) => {
  const mcp = await fake(t);
  const actor = randomBytes(24).toString("hex");
  const { request, store, privateValue } = await fixture(t, {
    apiOnly: true, apiOnlyMcpOrigins: [new URL(mcp.url).origin],
    tokens: [{ id: "client", token: actor }], workspaceTokens: ["client"],
  });
  const workspace = { ...bearer(actor), "agentrun-workspace": "org:a" };
  await request("PUT", "docs", 200, {
    url: mcp.url, auth: { type: "per_run", headers: bearer(privateValue) },
  }, workspace);
  await holdApiOnlyMcpOrigins(store, true, ["https://other.example.test"]);
  const refresh = t.mock.method(registry, "refresh");
  const reached = mcp.log.length;
  const path = "docs/refresh";
  const reply = await request("POST", path, 404, undefined, workspace);
  assert.equal(reply.text, refusal("not_found",
    "this server serves the run API only (AGENTRUN_API_ONLY=1): " + root + path + " is not served here"));
  assert.equal(refresh.mock.callCount(), 0);
  assert.equal(mcp.log.length, reached);
});

test("failed refresh leaves the catalog alone and returns the original refusal", async (t) => {
  const { request, store } = await fixture(t);
  const list = t.mock.method(store.mcp, "servers");
  t.mock.method(registry, "refresh", async () => { throw new ApiError("not_found", "No such server."); });
  const reply = await request("POST", "docs/refresh", 404);
  assert.equal(reply.text, refusal("not_found", "No such server."));
  assert.equal(list.mock.callCount(), 0);
});

test("subscription rotation and removal call the named operation on the same service", async (t) => {
  const { request, token } = await fixture(t);
  const rotate = t.mock.method(ComposioTriggers.prototype, "rotate", async () => ({ rotated: true }));
  const forget = t.mock.method(ComposioTriggers.prototype, "forget", async () => ({ deleted: true }));
  const rotation = "docs/composio/rotate-secret", removal = "docs/composio/subscription";
  await request("POST", rotation, 403, undefined, token);
  await request("DELETE", removal, 403, undefined, token);
  assert.equal(rotate.mock.callCount() + forget.mock.callCount(), 0);
  assert.equal((await request("POST", rotation, 200)).text, '{"rotated":true}');
  assert.equal((await request("DELETE", removal, 200)).text, '{"deleted":true}');
  for (const method of [rotate, forget]) {
    assert.equal(method.mock.callCount(), 1);
    assert.deepEqual(method.mock.calls[0].arguments, ["docs"]);
  }
  assert.ok(rotate.mock.calls[0].this instanceof ComposioTriggers);
  assert.equal(rotate.mock.calls[0].this, forget.mock.calls[0].this);
});

test("private hosts use the live registry and a refused replacement leaves its list intact", async (t) => {
  const { request, token } = await fixture(t);
  const path = "oauth/private-hosts";
  const list = t.mock.method(registry, "privateHosts");
  const save = t.mock.method(registry, "setPrivateHosts");
  const read = async () => (await request("GET", path, 200, undefined, token)).text;
  assert.equal(await read(), '{"hosts":[]}');
  await request("PUT", path, 403, "{", token);
  await request("PUT", path, 400, "{");
  assert.equal(save.mock.callCount(), 0);
  const body = { hosts: ["AS.Corp.test."] };
  const saved = await request("PUT", path, 200, body);
  assert.equal(saved.text, '{"hosts":["as.corp.test"]}');
  assert.deepEqual(save.mock.calls[0].arguments, [body]);
  assert.equal(list.mock.calls[0].this, save.mock.calls[0].this);
  assert.equal(await read(), saved.text);
  const bad = await request("PUT", path, 422, { hosts: ["*.corp.test"] });
  assert.equal(bad.json.error.code, "input_invalid");
  assert.equal(bad.json.error.fields[0].field, "hosts[0]");
  assert.equal(await read(), saved.text);
  assert.equal((await request("PUT", path, 200, { hosts: [] })).text, '{"hosts":[]}');
});
