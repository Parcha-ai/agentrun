import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { format } from "node:util";
import { ComposioTriggers } from "../dist/composio-triggers.js";
import { ApiError } from "../dist/errors.js";
import { McpServersOverStore } from "../dist/mcp-servers-store.js";
import { openStore } from "../dist/store/index.js";
import { startFakeComposio } from "./fixtures/fake-composio.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { call, clientOwnerSession, serve, serverLog, withEnv } from "./support.mjs";

const now = Date.UTC(2026, 5, 1);
const root = "/v2/settings/mcp-servers/";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const tools = [
  { slug: "add", name: "Add", description: "Adds numbers." },
  { slug: "paid", name: "Paid", description: "An action." },
];

function context(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const log = serverLog(t);
  const messages = [];
  const secrets = [];
  const clean = (text) => assert.ok(!secrets.some((secret) => text.includes(secret)), "a private value escaped");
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
  return async function setup({ scoped = false } = {}) {
    const apiKey = "fake-write-" + randomBytes(12).toString("hex");
    const service = await startFakeComposio({ apiKey, toolkits: { hackernews: { no_auth: true, tools } } });
    const plain = await startFakeMcp();
    t.after(() => Promise.all([service.close(), plain.close()]));
    const actor = randomBytes(24).toString("hex");
    secrets.push(apiKey, actor);
    if (scoped) withEnv(t, { COMPOSIO_API_KEY: apiKey });
    let host;
    const server = await serve(t, {
      runner: false, shed: false,
      composioControl: { baseUrl: service.baseUrl }, composioMcpOrigin: service.mcpOrigin,
      ...(scoped ? { apiOnly: true, tokens: [{ id: "client", token: actor }], workspaceTokens: ["client"] } : {}),
      log: (line) => messages.push(line),
      openStore: async (options) => (host = await openStore(options)),
    });
    const auth = scoped ? { authorization: "Bearer " + actor, "agentrun-workspace": "org:a" } : await clientOwnerSession(server);
    const token = { authorization: "Bearer " + server.token };
    async function request(method, target, status, body, headers = auth) {
      const reply = await call(server.port, {
        method, path: root + target, body,
        headers: { ...headers, "content-type": "application/json", "x-request-id": "write-1" },
      }).catch((error) => {
        clean(error.message);
        throw error;
      });
      clean(reply.text + JSON.stringify(reply.headers));
      assert.equal(reply.status, status, method + " " + target);
      assert.equal(reply.headers["cache-control"], "no-store");
      // Preserve every byte except the fake's random server id and loopback addresses.
      return reply.text
        .replaceAll(service.mcpId, "srv_fixture")
        .replaceAll(service.mcpOrigin, "https://example.invalid")
        .replaceAll(new URL(plain.url).origin, "https://plain.invalid")
        .replaceAll(encodeURIComponent(plain.url), encodeURIComponent("https://plain.invalid/mcp"))
        .replaceAll(new URL(server.baseUrl).origin, "https://local.invalid");
    }
    const preset = (name, body = {}, status = 200) => request("PUT", name + "/composio", status, {
      ...(scoped ? { api_key_env: "COMPOSIO_API_KEY" } : { api_key: apiKey }),
      toolkit: "hackernews", tools: ["paid", "add"], ...body,
    });
    const save = (name, status = 200) => request("PUT", name, status, { url: plain.url, auth: { type: "none" } });
    const remove = (name, status = 200, headers) => request("DELETE", name, status, undefined, headers);
    return { host, server, service, plain, request, preset, save, remove, token };
  };
}

test("preset action prices preserve exact stored bytes including zero, absence and a retained price", async (t) => {
  const { preset, server, service } = await context(t)();
  const stored = async (name) => JSON.stringify((await server.store.mcp.server(name)).prices);
  const priced = await preset("priced", { price_usd: 0.012345 });
  assert.equal(digest(priced), "0644ecd277c933f1bf6d5d982786a6f3e59de1ad62a95d6d3dd89a643ce5d142");
  assert.equal(await stored("priced"), '{"paid":0.012345,"add":0.012345}');
  const zero = await preset("free", { price_usd: 0 });
  assert.equal(digest(zero), "a25d858f50243bdc415f08dd3656d30758f5f58f5cf6d0296f80cad725b745a0");
  assert.equal(await stored("free"), '{"paid":0,"add":0}');
  const absent = await preset("unpriced");
  assert.equal(digest(absent), "76b915f208666381ddc74701696289a03412dc5c3eb66ddef3fd4f4a59c7381e");
  assert.equal(await stored("unpriced"), "null");
  const again = await preset("priced");
  assert.equal(digest(again), "1cb0bf91f1eaa66bad3959b71a3a61c3c85c226fe2e92c81f21c3579a113e3ed");
  assert.equal(await stored("priced"), '{"paid":0.012345,"add":0.012345}');
  const before = service.calls.length;
  const refused = await preset("bad", { price_usd: -1 }, 422);
  assert.equal(digest(refused), "bcd1c4fc1e2f353ad624afd0144bde99bc466f369c378daa5afb27eae69f6606");
  assert.equal(service.calls.length, before);
  assert.equal(await server.store.mcp.server("bad"), undefined);
});

test("workspace and API-only checks refuse invalid saves before any remote call", async (t) => {
  const { preset, request, service, plain } = await context(t)({ scoped: true });
  const refused = await preset("wrong", { user_id: "other", auth_config_id: "ac_bad" }, 422);
  assert.equal(digest(refused), "7913ce502a9c1f261beb0cab115b77124e4a0c4c1002dcb6f5281fcc5f162529");
  assert.deepEqual(JSON.parse(refused).error.fields.map(({ field }) => field), ["user_id", "auth_config_id"]);
  const outside = await request("PUT", "another", 404, { url: plain.url, auth: { type: "none" } });
  assert.equal(digest(outside), "fe1e432426ba64ddf3940c89143ff5e0dcd2cdb3e650f4a944edd18221b2b1ba");
  assert.deepEqual(service.calls, []);
  assert.equal(plain.log.length, 0);
});

test("the token's checked delete keeps a changed row and the owner's delete returns no body", async (t) => {
  const { request, token, plain, remove, server, service } = await context(t)();
  const invalid = await request("PUT", "bad%20name/composio", 422, "{");
  assert.equal(digest(invalid), "aac579de84999bd815f4cc938b9faa91d845e2fdaed0bde2ebc160fe1ca75b58");
  const body = { url: plain.url, auth: { type: "none" } };
  const created = await request("PUT", "plain", 200, body, token);
  assert.equal(digest(created), "c4f8cf07b220a3974d51136c6cefd582f5b79896843a032a94668901f3697deb");
  const denied = await request("PUT", "blocked", 403, { url: plain.url, auth: { type: "bearer", token: service.apiKey } }, token);
  assert.equal(digest(denied), "25936b400333fde60efe2d11c116c62c4b9924a44ebe5b8acd22bc0356965aab");
  const original = McpServersOverStore.prototype.remove;
  let checked = false;
  t.mock.method(McpServersOverStore.prototype, "remove", async function (name, mark, byToken) {
    assert.equal(byToken, true);
    assert.equal(mark.auth, "none");
    checked = true;
    const row = await server.store.mcp.server(name);
    await server.store.mcp.put({ ...row, auth: "bearer", credentialChangedAt: now + 10 });
    return original.call(this, name, mark, byToken);
  }, { times: 1 });
  const refused = await remove("plain", 412, token);
  assert.equal(digest(refused), "06d624aebdb82a7628ec14151a09b1039d6720cd68f3b3892f0ac000631dc4f6");
  assert.equal(checked, true);
  assert.ok(await server.store.mcp.server("plain"));
  assert.equal(await remove("plain", 204), "");
  assert.equal(await server.store.mcp.server("plain"), undefined);
  assert.equal(service.calls.length, 0);
});

test("a held cleanup serializes deletes on one server only, and a plain save bypasses it", async (t) => {
  const setup = context(t);
  const first = await setup();
  const other = await setup();
  await first.preset("old");
  await first.save("next");
  await other.save("second");
  const events = [];
  const deleting = ComposioTriggers.prototype.deleting;
  t.mock.method(ComposioTriggers.prototype, "deleting", function (name, work) {
    events.push(name);
    return deleting.call(this, name, work);
  });
  const held = first.service.hold("/api/v3.1/mcp/" + first.service.mcpId, "DELETE");
  const removing = first.remove("old");
  let waiting;
  try {
    assert.equal(await Promise.race([held.reached.then(() => "held"), removing]), "held");
    assert.equal(await first.server.store.mcp.server("old"), undefined);
    waiting = first.remove("next", 204);
    const independent = await other.remove("second", 204);
    assert.equal(independent, "");
    await first.save("ordinary");
    assert.ok(await first.server.store.mcp.server("ordinary"));
    assert.ok(await first.server.store.mcp.server("next"));
    assert.deepEqual(events, ["old", "second"]);
  } finally {
    held.release();
    await Promise.all([removing, waiting]);
  }
  const removed = await removing;
  assert.equal(digest(removed), "2f0eca956933d89dbc91f3362ae8546019f9991433ab7a100f4b956d6d90173b");
  assert.equal(await waiting, "");
  assert.deepEqual(events, ["old", "second", "next"]);
  assert.equal(first.service.mcpLive.size, 0);
});

test("both save guards check triggers inside the turn and a refusal releases the queue", async (t) => {
  const { server, service, preset, save } = await context(t)();
  const events = [];
  const proto = ComposioTriggers.prototype;
  const turn = proto.inTurnOf;
  t.mock.method(proto, "inTurnOf", function (name, work) {
    return turn.call(this, name, async () => {
      events.push("enter");
      try { return await work(); } finally { events.push("leave"); }
    });
  });
  const check = t.mock.method(proto, "inUse", async (name, words) => {
    events.push([name, words]);
    throw new ApiError("forbidden", "Fixture trigger active.");
  });
  await preset("busy");
  assert.deepEqual(events.splice(0), ["enter", "leave"]);
  const before = await server.store.mcp.server("busy");
  for (const attempt of [() => save("busy", 403), () => preset("busy", { user_id: "another" }, 403)]) {
    const refused = await attempt();
    assert.equal(digest(refused), "34d8174617ba877d5fb31b9cff72ed448163708ad12656d011ac2032ad84b71e");
    assert.deepEqual(events.splice(0), ["enter", ["busy", "then save the server again"], "leave"]);
    assert.equal((await server.store.mcp.server("busy")).url, before.url);
    assert.ok(service.mcpLive.has(service.mcpId));
  }
  check.mock.restore();
  const moved = await save("busy");
  assert.equal(digest(moved), "bdd9b48788d4f79af61deecec8c7ac6ed01f676bde3f570a83978479efd74888");
  assert.equal(service.mcpLive.has(service.mcpId), false);
});

test("metadata refresh follows the write and keeps its position relative to remote cleanup", async (t) => {
  const { host, preset, save, remove, service } = await context(t)();
  const events = [];
  const list = host.mcp.servers;
  t.mock.method(host.mcp, "servers", function (...args) {
    events.push(service.calls.filter((call) => call.method === "DELETE").length);
    return list.apply(this, args);
  });
  await save("plain");
  assert.deepEqual(events.splice(0), [0]);
  // The preset's cleanup inventory also lists rows. Count previous DELETE calls at each read.
  await preset("edited");
  assert.deepEqual(events.splice(0), [0, 0]);
  await preset("edited");
  assert.deepEqual(events.splice(0), [0, 0]);
  await save("edited");
  assert.deepEqual(events.splice(0), [1, 2]);
  await preset("gone");
  events.length = 0;
  await remove("gone");
  assert.deepEqual(events, [2, 2]);
  assert.equal(service.calls.filter((call) => call.method === "DELETE").length, 3);
});

test("deleting a preset with an unreadable key forgets the row and reports manual cleanup", async (t) => {
  const { server, service, preset, remove } = await context(t)();
  await preset("lost");
  const row = await server.store.mcp.server("lost");
  await server.store.mcp.put({ ...row, url: row.url.replace(new URL(row.url).origin, "http://127.0.0.1:1") });
  const before = service.calls.length;
  const answer = await remove("lost");
  assert.equal(digest(answer), "bfe84851cfc73b1f756b3d8bcbc398801c3e6d755369877e40309e68d7797e88");
  assert.equal(service.calls.length, before);
  assert.equal(await server.store.mcp.server("lost"), undefined);
});
