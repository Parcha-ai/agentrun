import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { ServerResponse } from "node:http";
import { test } from "node:test";
import { format } from "node:util";
import { createAgent } from "../dist/agents-store.js";
import { mcpSourceKey, storedSource } from "../dist/mcp-sources.js";
import { ApiError } from "../dist/errors.js";
import { McpServersOverStore } from "../dist/mcp-servers-store.js";
import { startFakeComposio } from "./fixtures/fake-composio.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { call, clientOwnerSession, serve, serverLog, withEnv } from "./support.mjs";

const root = "/settings/mcp-servers";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const value = () => randomBytes(24).toString("hex");
const bearer = (token) => ({ authorization: "Bearer " + token });

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 5, 1) });
  const log = serverLog(t);
  const messages = [];
  const apiKey = value(), credential = value(), operator = value(), client = value();
  const secrets = [apiKey, credential, operator, client];
  const clean = (text) => assert.ok(!secrets.some((secret) => text.includes(secret)), "a private value escaped");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), COMPOSIO_API_KEY: apiKey });
  t.mock.method(console, "warn", (...args) => messages.push(format(...args)));
  const errorBody = ApiError.prototype.body;
  t.mock.method(ApiError.prototype, "body", function (id) {
    messages.push(this.message);
    return errorBody.call(this, id);
  });
  const warn = (error) => messages.push(error.message);
  process.on("warning", warn);
  t.after(() => {
    process.off("warning", warn);
    clean(log.text() + messages.join("\n"));
  });
  async function start(options = {}) {
    const server = await serve(t, { runner: false, shed: false, log: (line) => messages.push(line), ...options });
    if (server.token) secrets.push(server.token);
    const owner = options.apiOnly ? bearer(operator) : await clientOwnerSession(server);
    async function request(method, path, status, body, headers = owner) {
      const reply = await call(server.port, {
        method, path: "/v2" + path, body,
        headers: { ...headers, "content-type": "application/json", "x-request-id": "read" },
      }).catch((error) => {
        clean(error.message);
        throw error;
      });
      clean(reply.text + JSON.stringify(reply.headers));
      assert.equal(reply.status, status, method + " " + path + " " + (reply.json?.error?.message ?? ""));
      assert.equal(reply.headers["cache-control"], "no-store");
      return reply;
    }
    return { ...server, request, owner };
  }
  const scoped = {
    apiOnly: true, tokens: [{ id: "client", token: client }, { id: "operator", token: operator }],
    workspaceTokens: ["client"],
  };
  const team = { ...bearer(client), "agentrun-workspace": "org:a" };
  const other = { ...team, "agentrun-workspace": "org:b" };
  return { start, apiKey, credential, team, other, scoped };
}

async function plain(t) {
  const fake = await startFakeMcp({ token: () => true });
  t.after(() => fake.close());
  return fake;
}

test("a package sees the last complete catalog during refresh, independent of a second server", async (t) => {
  const { start } = fixture(t);
  const { url } = await plain(t);
  const save = (s, name) => s.request("PUT", root + "/" + name, 200, { url, auth: { type: "none" } });
  const names = ["alpha", "beta", "third"];
  async function setup() {
    const s = await start();
    await createAgent(s.store, { definition: {
      id: "notes", version: 1, name: "notes", instructions: "Summarize the note.", max_cost_usd: 0.125,
      tools: names.map((name) => "mcp:" + name + "/add"),
    } });
    return s;
  }
  const one = await setup();
  const two = await setup();
  const read = async (s, local) => {
    const reply = await s.request("GET", "/agents/notes/package", 200);
    assert.deepEqual(reply.json.report.blocked.map(({ name, reason }) => [name, reason.startsWith("It is on this machine")]),
      names.map((name) => [name, local.includes(name)]));
    return reply.text;
  };
  await save(one, "alpha");
  await save(one, "beta");
  const before = await read(one, ["alpha", "beta"]);
  await read(two, []);

  const held = Promise.withResolvers(), release = Promise.withResolvers(), third = Promise.withResolvers();
  const proto = McpServersOverStore.prototype;
  const { keyEnvOf, sourceOf } = proto;
  const refreshing = new WeakSet();
  t.mock.method(proto, "keyEnvOf", async function (row) {
    refreshing.add(row);
    if (row.name === "alpha") {
      held.resolve();
      await release.promise;
    }
    return keyEnvOf.call(this, row);
  });
  t.mock.method(proto, "sourceOf", async function (row) {
    const result = await sourceOf.call(this, row);
    if (row.name === "third" && refreshing.has(row)) third.resolve();
    return result;
  });
  const saving = save(one, "third");
  try {
    await Promise.race([Promise.all([held.promise, third.promise]), saving.then(() => assert.fail("refresh escaped"))]);
    await save(two, "beta");
    await read(two, ["beta"]);
    assert.equal(await read(one, ["alpha", "beta"]), before);
  } finally {
    release.resolve();
    await saving;
  }
  assert.notEqual(await read(one, names), before);
  await read(two, ["beta"]);
});

test("scoped reads, preview and pins distinguish shared, shadowing and absent prices", async (t) => {
  const { start, credential, team, other, scoped } = fixture(t);
  const shared = await plain(t), mine = await plain(t);
  const origins = [shared, mine].map(({ url }) => new URL(url).origin);
  const server = await start({ ...scoped, apiOnlyMcpOrigins: origins });
  const { request, store } = server;
  const path = root + "/mail";
  const save = (name, url, prices, who) => request("PUT", root + "/" + name, 200, {
    url, auth: { type: "per_run", headers: bearer(credential) }, prices,
  }, who);
  const get = (path, who = team, status = 200) => request("GET", path, status, undefined, who);
  const names = "/settings/mcp-server-names";
  const history = [];
  async function pin(url, prices) {
    const made = await request("POST", "/agents", 201, { definition: {
      version: 1, name: "Expert " + history.length, instructions: "Answer.", tools: ["mcp:mail/add"],
      tool_settings: { "mcp:mail/add": { permission: "allow" } }, harness: "pi",
    } }, team);
    const id = made.json.agent_id;
    const { revision } = (await get("/agents/" + id)).json;
    const pinned = (await store.agents.revision(revision)).mcpPin.mail;
    assert.equal(pinned.url, url);
    assert.equal(JSON.stringify(pinned.prices), prices);
    const blocked = (await get("/agents/" + id + "/package")).json.report.blocked;
    assert.equal(blocked[0].name, "mail");
    assert.equal(blocked[0].reason.startsWith("It is on this machine"), url === mine.url);
    history.push([revision, prices]);
  }
  const paid = '{"add":0.012345}', free = '{"add":0}';
  const missing = await get(path + "/composio-id", team, 404);
  assert.equal(missing.text, '{"error":{"code":"not_found","message":"No MCP server named mail is saved here.","retryable":false,"request_id":"read"}}');
  await save("mail", shared.url, { add: 0.012345 });
  await save("private", mine.url, { add: 0.012345 }, other);
  assert.equal(JSON.stringify((await get(root + "/private", other)).json.prices), paid);
  await pin(shared.url, paid);
  await save("mail", mine.url, { add: 0 }, team);
  await save("alpha", mine.url, undefined, team);
  assert.equal((await get(names)).text, '{"names":["alpha","mail"]}');
  assert.equal((await get(names, other)).text, '{"names":["mail","private"]}');
  assert.equal((await get(path + "/composio-id")).text, '{"name":"mail","composio_server_id":null}');
  const detail = await get(path);
  assert.equal(JSON.stringify(detail.json.prices), free);
  // Normalize only the fake MCP origin. Keep the order of the tools, prices and unmetered names.
  const list = await get(root);
  assert.equal(list.text.includes("private"), false);
  assert.equal(digest(list.text.replaceAll(origins[1], "https://own.invalid")), "8363f9feda779496370fd819b5191f0cc06e008b51a3b8ca9c9cc3440e208813");
  assert.equal(digest(detail.text.replaceAll(origins[1], "https://own.invalid")), "e4171434906c54dfe498c69f6647dad09f6f708333881cf87173a288da9e5207");
  await pin(mine.url, free);
  await request("POST", path + "/refresh", 200, undefined, team);
  await pin(mine.url, free);
  assert.equal((await get(path)).text, detail.text);
  await request("DELETE", path, 204, undefined, team);
  await pin(shared.url, paid);
  await save("mail", mine.url, undefined, team);
  await pin(mine.url, undefined);
  assert.equal(Object.hasOwn((await get(path)).json, "prices"), false);
  for (const [revision, prices] of history) {
    assert.equal(JSON.stringify((await store.agents.revision(revision)).mcpPin.mail.prices), prices);
  }
  const preview = root + "/preview";
  const probe = t.mock.method(McpServersOverStore.prototype, "preview");
  const rows = await store.mcp.servers();
  const good = await request("POST", preview, 200, { name: "mail" }, team);
  assert.equal(digest(good.text.replaceAll(origins[1], "https://own.invalid")), "64971aad5f6273cde83027055371ee2a21eb2530b4aaba3a7f3bb4cad6303f8c");
  assert.equal(probe.mock.calls[0].arguments[2], true);
  assert.deepEqual(await store.mcp.servers(), rows);
  await server.stop();
  const reopened = await start({ ...scoped, data: server.data, apiOnlyMcpOrigins: [origins[0]] });
  const sent = mine.log.length;
  const refused = await reopened.request("POST", preview, 404, { name: "mail" }, team);
  assert.equal(digest(refused.text), "a91339d71d4268bca259848482150634893f1b2078def6898fd78d7f887c15b0");
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(mine.log.length, sent);
  assert.deepEqual(await reopened.store.mcp.servers(), rows);
});

async function control(t, apiKey, credential) {
  const fake = await startFakeComposio({
    apiKey,
    toolkits: { github: { name: "GitHub", no_auth: false, tools: [{ slug: "add", name: "Add", description: "Adds numbers." }] } },
    authConfigs: { github: [{ id: "ac_managed", is_composio_managed: true }] },
    active: ["github"],
    accounts: { github: [{ id: "ca_gh0000001", status: "ACTIVE", auth_config: "ac_managed", user: "default",
      shown: { alias: "Work", state: { val: { access_token: credential } } } }] },
    fail: { path: "/webhook_subscriptions", status: 400, times: 1 },
  });
  t.after(() => fake.close());
  return { composioControl: { baseUrl: fake.baseUrl }, composioMcpOrigin: fake.mcpOrigin };
}

test("only the owner sees connected accounts, events and subscription fallback keep their wire shape", async (t) => {
  const { start, apiKey, credential, scoped, team } = fixture(t);
  const options = await control(t, apiKey, credential);
  const { request } = await start(options);
  const backend = await start({ ...options, ...scoped });
  const path = root + "/composio/";
  const key = { api_key: apiKey };
  const catalog = await request("POST", path + "toolkits", 200, key);
  assert.equal(catalog.text, '{"toolkits":[{"slug":"github","name":"GitHub"}],"connected":[{"toolkit":"github","user_id":"default","auth_config_id":"ac_managed","account_id":"ca_gh0000001","label":"Work"}]}');
  const listed = await backend.request("POST", path + "toolkits", 200, { api_key_env: "COMPOSIO_API_KEY" }, team);
  assert.equal(listed.text, '{"toolkits":[{"slug":"github","name":"GitHub"}]}');
  const input = { ...key, toolkit: "github" };
  const tools = await request("POST", path + "tools", 200, input);
  assert.equal(tools.text, '{"toolkit":"github","no_auth":false,"tools":[{"slug":"add","name":"Add","description":"Adds numbers."}]}');
  const saved = root + "/gh/composio";
  await request("PUT", saved, 200, { ...input, tools: ["add"], user_id: "default" });
  assert.equal(digest((await request("GET", saved + "/events", 200)).text), "299d69915e816dbe0d09f6beeaaae6777726ad0ac7d9e4ab6cb0b30ebad3e822");
  assert.equal(digest((await request("GET", saved + "/triggers", 200)).text), "f0443b1335d16bac1d95cd4d617d9aada202075b1c0c5b88db10b0f9056a00e8");
  assert.equal((await request("GET", saved + "/triggers", 200)).text, '{"triggers":[],"subscription":null}');
});

test("Composio identity uses the workspace row first and falls back to the shared row", async (t) => {
  const { start, scoped, team, other } = fixture(t);
  const { store, request } = await start(scoped);
  for (const [name, id] of [["mail", "srv_shared"], ["org:a/mail", "srv_own"]]) {
    await store.mcp.put({ name, url: "https://example.invalid/v3/mcp/" + id + "/mcp", auth: "headers", tools: [], sealed: null });
    const row = await store.mcp.server(name);
    await store.settings.put(mcpSourceKey(name), storedSource({ source: "composio", toolkit: "github" }, row, false, false));
  }
  const read = async (who) => (await request("GET", root + "/mail/composio-id", 200, undefined, who)).text;
  assert.equal(await read(team), '{"name":"mail","composio_server_id":"srv_own"}');
  assert.equal(await read(other), '{"name":"mail","composio_server_id":"srv_shared"}');
});

test("one listing stops on response close while the other stays live until shutdown", async (t) => {
  const { start, scoped, team } = fixture(t);
  const held = [Promise.withResolvers(), Promise.withResolvers()];
  const release = Promise.withResolvers();
  const signals = [];
  const server = await start({ ...scoped, composioControl: {
    fetch: async (_url, { signal }) => {
      signals.push(signal);
      held[signals.length - 1].resolve();
      await release.promise;
      signal.throwIfAborted();
      return Response.json({ items: [] });
    },
  } });
  const closed = Promise.withResolvers();
  const emit = ServerResponse.prototype.emit;
  t.mock.method(ServerResponse.prototype, "emit", function (event, ...args) {
    const result = emit.call(this, event, ...args);
    if (event === "close" && this.req?.headers["x-request-id"] === "listing") closed.resolve();
    return result;
  });
  const client = new AbortController();
  const path = "/v2" + root + "/composio/";
  const listing = (name, signal) => fetch("http://127.0.0.1:" + server.port + path + name, {
    method: "POST", signal,
    headers: { ...team, "content-type": "application/json", "x-request-id": name === "tools" ? "listing" : "second" },
    body: JSON.stringify({ api_key_env: "COMPOSIO_API_KEY", toolkit: name === "tools" ? "github" : undefined }),
  }).then((reply) => reply.status, (error) => error.name);
  const first = listing("tools", client.signal);
  const finished = (status) => assert.fail("listing returned early: " + status);
  let second;
  try {
    await Promise.race([held[0].promise, first.then(finished)]);
    second = listing("toolkits");
    await Promise.race([held[1].promise, second.then(finished)]);
    assert.deepEqual(signals.map((signal) => signal.aborted), [false, false]);
    client.abort();
    assert.equal(await first, "AbortError");
    await closed.promise;
    assert.deepEqual(signals.map((signal) => signal.aborted), [true, false]);
    const stopped = Promise.withResolvers();
    signals[1].addEventListener("abort", stopped.resolve, { once: true });
    const stop = server.stop();
    await Promise.race([stopped.promise, stop]);
    assert.equal(signals[1].aborted, true);
  } finally {
    release.resolve();
    await Promise.all([first, second, server.stop()]);
  }
});
