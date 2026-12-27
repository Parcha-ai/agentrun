import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ServerResponse } from "node:http";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { pointerHash, saveSignIn } from "../dist/sign-ins-store.js";
import { openStore } from "../dist/store/index.js";
import { toolSettingsOverStore } from "../dist/tool-settings-store.js";
import { contexts, KEY } from "./fixtures/faux-browserbase-check.mjs";
import { agentWithRevision } from "./store-helpers.mjs";
import { call, clientOwnerSession, serve, serverLog, withEnv } from "./support.mjs";

const tools = "/v2/settings/tools";
const grants = "/v2/settings/secret-grants";
const defaults = { web_search: { provider: "auto" }, web_fetch: { provider: "auto" }, browser: { provider: "auto" } };
const reads = { "mcp:fake/*": { allow_reads: true } };
const refusal = (code, message, extra) =>
  JSON.stringify({ error: { code, message, retryable: false, request_id: "settings", ...extra } });

async function fixture(t, trace = [], clock = { ahead: 0 }) {
  const seal = randomBytes(32);
  const pointer = randomBytes(18).toString("hex");
  const hidden = [KEY, pointer, seal.toString("base64")];
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64"), BROWSERBASE_API_KEY: KEY, BROWSERBASE_PROJECT_ID: "fixture" });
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
  const server = await serve(t, {
    accounts: true, openSetup: true, runner: false, shed: false,
    fauxBrowserbase: new URL("./fixtures/faux-browserbase-check.mjs", import.meta.url).pathname,
    openStore: async (options) => (store = await openStore({ ...options, now: () => Date.now() + clock.ahead })),
    log: (line) => {
      messages.push(line);
      if (line.includes("event=tool_settings")) trace.push(line.slice(line.indexOf("event=")));
    },
  });
  const owner = await clientOwnerSession(server);
  hidden.push(server.token, owner.cookie);
  async function request(method, path, status, body, headers = owner) {
    const reply = await call(server.port, {
      method, path, body,
      headers: { ...headers, "content-type": "application/json", "x-request-id": "settings" },
    }).catch((error) => {
      clean(error.message);
      throw error;
    });
    clean(JSON.stringify(reply.headers) + reply.text);
    assert.equal(reply.status, status, method + " " + path);
    assert.equal(reply.headers["cache-control"], "no-store");
    return reply.text;
  }
  return { request, store, seal, pointer, token: { authorization: "Bearer " + server.token }, origin: owner.origin };
}

test("tool settings replace the whole map, reject invalid fields before writing and expose the new provider", async (t) => {
  const trace = [];
  const { request, store } = await fixture(t, trace);
  const list = t.mock.method(store.runs, "list");
  const put = t.mock.method(store.settings, "put");
  assert.equal(await request("GET", tools, 200), JSON.stringify(defaults));
  const fields = [
    { field: "web_search", reason: "wrong_type", message: "web_search is an object, {provider, permission}" },
    { field: "bash", reason: "wrong_type", message: "bash is an object, {permission}" },
  ];
  assert.equal(await request("PUT", tools, 422, { web_search: null, bash: [] }),
    refusal("input_invalid", fields[0].message, { fields }));
  assert.equal(put.mock.callCount(), 0);
  assert.equal(await request("PUT", tools, 400, "{"), refusal("bad_request", "the body is not JSON"));
  const changed = { web_search: { provider: "exa-keyless" } };
  const served = JSON.stringify({ ...defaults, ...changed });
  assert.equal(await request("PUT", tools, 200, changed), served);
  assert.equal(await request("GET", tools, 200), served);
  assert.equal(JSON.stringify(await store.settings.get("tool-settings")), JSON.stringify(changed));
  const capabilities = JSON.parse(await request("GET", "/v2/capabilities", 200));
  assert.equal(capabilities.tools.find((tool) => tool.name === "web_search").provider, "exa-keyless");
  assert.equal(await request("PUT", tools, 200, {}), JSON.stringify(defaults));
  assert.equal(list.mock.calls.filter((entry) => entry.arguments[0]?.state === "parked").length, 0);
  assert.deepEqual(trace, []);
});

// Only the two parked calls are stand-ins. The route, the settings row, the permission
// comparison and the decision from each pinned tool's effect all run as they do in service.
function parked(t, store, trace, wake) {
  const list = store.runs.list;
  t.mock.method(store.runs, "list", function (filter) {
    if (filter?.state !== "parked") return list.call(this, filter);
    trace.push("parked");
    return ["read", "write"].map((id) => ({ id, revisionId: "rev" }));
  });
  t.mock.method(store, "readJournal", (id) => ({
    scanConversations: async () => ({ items: [{ id: 1 }] }),
    scanEntries: async () => ({ items: [{
      id: 1, conversationId: 1, kind: "agentrun.ask",
      data: { callId: "call", tool: "mcp:fake/" + id, args: {}, requestedAt: "" },
    }] }),
    scanTasks: async () => ({ items: [] }),
    scanSubmissions: async () => ({ items: [] }),
  }));
  t.mock.method(store.agents, "revision", async () => ({ body: {} }));
  t.mock.method(store.mcp, "pin", async (id) => {
    trace.push("pin " + id);
    const tools = [
      { name: "read", annotations: { readOnlyHint: true } },
      { name: "write", annotations: { readOnlyHint: false, destructiveHint: false } },
    ];
    return { body: { fake: { url: "https://mcp.invalid/mcp", tools } } };
  });
  t.mock.method(store.runs, "wake", async (id) => {
    trace.push("wake " + id);
    await wake.wait();
    trace.push("woken " + id);
    return true;
  });
}

function gate() {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return {
    entered: entered.promise,
    wait() {
      entered.resolve();
      return release.promise;
    },
    release: release.resolve,
  };
}

test("a permission change flushes, recomposes, rereads and wakes before logging and answering", async (t) => {
  const trace = [];
  const { request, store } = await fixture(t, trace);
  const flush = gate();
  const wake = gate();
  parked(t, store, trace, wake);
  const original = store.flush;
  t.mock.method(store, "flush", async function () {
    trace.push("flush");
    await flush.wait();
    await original.call(this);
    trace.push("flushed");
  });
  const get = store.settings.get;
  t.mock.method(store.settings, "get", async function (key) {
    const row = await get.call(this, key);
    if (key === "tool-settings") trace.push(row ? "reread" : "prior row");
    return row;
  });
  // The snapshot reads are before put, in put's return, in compose and in the final answer.
  const prototype = Object.getPrototypeOf(toolSettingsOverStore(store));
  const snapshot = prototype.get;
  t.mock.method(prototype, "get", function () {
    const map = snapshot.call(this);
    trace.push(map["mcp:fake/*"] ? "new" : "old");
    return map;
  });
  const write = ServerResponse.prototype.writeHead;
  t.mock.method(ServerResponse.prototype, "writeHead", function (...args) {
    if (this.req.url === tools) trace.push("reply");
    return write.apply(this, args);
  });

  const pending = request("PUT", tools, 200, reads);
  const start = ["old", "prior row", "flush"];
  const beforeWake = [...start, "flushed", "new", "new", "reread", "parked", "pin read", "wake read"];
  try {
    await Promise.race([flush.entered, pending]);
    assert.deepEqual(trace, start);
    flush.release();
    await Promise.race([wake.entered, pending]);
    assert.deepEqual(trace, beforeWake);
  } finally {
    flush.release();
    wake.release();
  }
  assert.equal(await pending, JSON.stringify({ ...reads, ...defaults }));
  assert.deepEqual(trace, [
    ...beforeWake, "woken read", "pin write", "event=tool_settings condition=runs_woken runs=read", "new", "reply",
  ]);
});

test("a second save during wake is visible in the first answer", async (t) => {
  const trace = [];
  const { request, store } = await fixture(t, trace);
  const wake = gate();
  parked(t, store, trace, wake);
  const first = request("PUT", tools, 200, reads);
  const replacement = { ...reads, web_search: { provider: "parallel" } };
  const current = JSON.stringify({ ...reads, ...defaults, ...replacement });
  try {
    await Promise.race([wake.entered, first]);
    assert.equal(await request("PUT", tools, 200, replacement), current);
  } finally {
    wake.release();
  }
  assert.equal(await first, current);
  assert.equal(trace.filter((step) => step === "parked").length, 1);
});

test("a failed wake reaches the router after the settings have been saved", async (t) => {
  const trace = [];
  const { request, store } = await fixture(t, trace);
  parked(t, store, trace, { wait: async () => { throw new ApiError("unavailable", "wake refused"); } });
  const error = await request("PUT", tools, 503, reads);
  assert.equal(error, '{"error":{"code":"unavailable","message":"wake refused","retryable":true,"request_id":"settings"}}');
  assert.deepEqual(trace, ["parked", "pin read", "wake read"]);
  assert.equal(await request("GET", tools, 200), JSON.stringify({ ...reads, ...defaults }));
});

test("the owner's grants replace in order and a refused request leaves the list intact", async (t) => {
  const { request, store, token, origin } = await fixture(t);
  const none = '{"grants":[]}';
  assert.equal(await request("GET", grants, 200), none);
  const list = { grants: [
    { agent: "beta", name: "FIXTURE", reference: "op://Synthetic/B/value" },
    { agent: "*", name: "FIXTURE", reference: "op://Synthetic/A/value" },
  ] };
  const put = t.mock.method(store.settings, "put");
  const link = origin + "/#/settings/keys";
  const words = "Saving, replacing or removing a secret takes the owner's signed-in session in the console; the API token can't write secrets.";
  for (const body of [list, "{"]) {
    const denied = await request("PUT", grants, 403, body, token);
    assert.equal(denied, refusal("forbidden", words + " Finish it in the console: " + link, { details: { console_url: link } }));
  }
  assert.equal(await request("PUT", grants, 400, "{"), refusal("bad_request", "the body is not JSON"));
  assert.equal(put.mock.callCount(), 0);
  assert.equal(await request("PUT", grants, 200, list), JSON.stringify(list));
  assert.equal(put.mock.callCount(), 1);
  assert.ok(put.mock.calls[0].this === store.settings);
  const message = "FIXTURE is granted to beta twice.";
  const invalid = await request("PUT", grants, 422, { grants: [list.grants[0], list.grants[0]] });
  assert.equal(invalid, refusal("input_invalid", message, { fields: [{ field: "grants[1].name", reason: "duplicate", message }] }));
  assert.equal(put.mock.callCount(), 1);
  assert.equal(await request("GET", grants, 200), JSON.stringify(list));
  assert.equal(await request("PUT", grants, 200, { grants: [] }), none);
  assert.equal(await request("GET", grants, 200), none);
});

test("forget checks the agent before decoding the sign-in key exactly once", async (t) => {
  const { request, store } = await fixture(t);
  const path = "/v2/agents/alpha/sign-ins/";
  const malformed = path + "%ZZ";
  assert.equal(await request("DELETE", malformed, 404), refusal("not_found", "no agent alpha"));
  await agentWithRevision(store, "alpha", "rev");
  const list = t.mock.method(store.signIns, "list");
  assert.equal(await request("DELETE", malformed, 400), refusal("bad_request", "the sign-in's key is not a valid path segment"));
  assert.equal(list.mock.callCount(), 0);
  const missing = await request("DELETE", path + "team%252Fone", 404);
  assert.equal(missing, refusal("not_found", "The agent alpha has no sign-in team%2Fone."));
  assert.equal(list.mock.callCount(), 1);
});

test("forget refuses a held sign-in, then removes one sign-in at the fake provider", async (t) => {
  const clock = { ahead: 0 };
  const { request, store, seal, pointer } = await fixture(t, [], clock);
  await agentWithRevision(store, "alpha", "rev");
  contexts.add(pointer);
  t.after(() => contexts.delete(pointer));
  await saveSignIn(store, seal, { agentId: "alpha", name: "team/one", provider: "browserbase", pointer });
  await saveSignIn(store, seal, { agentId: "alpha", name: "other", provider: "kernel", pointer: "other" });
  await store.runs.create({ id: "held", agentId: "alpha", revisionId: "rev" });
  const claim = await store.claim("held", "fixture");
  assert.ok(claim);
  await store.runs.update(claim, { signInHanded: [pointerHash(pointer)] });
  const path = "/v2/agents/alpha/sign-ins/team%2Fone";
  const words = "The sign-in team/one was handed to the run held, which is still going: forget it once that run ends.";
  assert.equal(await request("DELETE", path, 409), refusal("sign_in_held", words, { details: { handed_to: "held" } }));
  assert.ok(contexts.has(pointer));
  assert.ok(await store.signIns.get("alpha", "browserbase"));
  await store.runs.update(claim, { state: "ended" });
  clock.ahead = 10_001; // past Browserbase's settle window
  const removed = await request("DELETE", path, 200);
  assert.equal(removed, '{"key":"team/one","removed":[{"provider":"browserbase","at_vendor":"deleted"}]}');
  assert.ok(!contexts.has(pointer));
  assert.ok(await store.signIns.get("alpha", "kernel"));
  assert.equal(await request("DELETE", path, 404), refusal("not_found", "The agent alpha has no sign-in team/one."));
});
