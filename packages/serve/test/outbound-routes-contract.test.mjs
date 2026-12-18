// Exercise the real dispatcher and secret-write gates. Script the two destinations so every
// response byte and the order of save, process discovery and reply are observable without a send.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ServerResponse } from "node:http";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { SlackPosts } from "../dist/slack.js";
import { openStore } from "../dist/store/index.js";
import { Webhooks } from "../dist/webhooks.js";
import { call, clientOwnerSession, serve, serverLog, withEnv } from "./support.mjs";

const minted = "orchard-pine-synthetic-signature";
const slackPath = "synthetic-chat-destination-1234";
const hook = { url: "https://receiver.example/one" };
const slack = { url: "https://hooks.slack.com/services/" + slackPath };
const shown = { configured: true, url: "https://receiver.example/…one", signing: "sealed" };
const chat = { configured: true, url: "https://hooks.slack.com/…1234", url_state: "sealed" };
const note = "Open Settings → Webhook in the console to rotate this webhook's signing secret and see the new one once.";
const error = (code, message, extra) => ({ error: { code, message, retryable: false, request_id: "outbound", ...extra } });
function forbidden(name) {
  const link = "http://127.0.0.1:7340/#/settings/" + name;
  const words = "Saving, replacing or removing a secret takes the owner's signed-in session in the console; the API token can't write secrets.";
  return error("forbidden", words + " Finish it in the console: " + link, { details: { console_url: link } });
}

async function fixture(t, options = {}) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const lines = [];
  const stderr = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (e) => lines.push(e.message);
  process.on("warning", warning);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  const privateValues = [minted, slackPath];
  function clean(value) {
    const text = JSON.stringify(value);
    for (const secret of privateValues) assert.ok(!text.includes(secret), "unexpected private value");
  }
  t.after(() => {
    process.off("warning", warning);
    clean([lines, stderr.text(), errors.mock.calls.map((c) => c.this.message)]);
  });

  async function start() {
    let store;
    const server = await serve(t, {
      runner: false, accounts: true, openSetup: true, log: (line) => lines.push(line),
      openStore: async (config) => (store = await openStore(config)),
      ...options,
    });
    const session = await clientOwnerSession(server);
    privateValues.push(server.token, session.cookie);
    const token = { authorization: "Bearer " + server.token, host: "127.0.0.1:7340" };
    async function request(method, path, status, expected, { body, asToken, headers } = {}) {
      const reply = await call(server.port, {
        path: "/v2/settings/" + path, method, body,
        headers: {
          "content-type": "application/json", "x-request-id": "outbound",
          ...(asToken ? token : session), ...headers,
        },
      });
      clean(reply.headers);
      if (!expected?.signing_secret) clean(reply.text);
      assert.equal(reply.status, status, method + " " + path);
      assert.equal(reply.text, expected === undefined ? "" : JSON.stringify(expected));
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.equal(reply.headers["x-request-id"], "outbound");
      assert.equal(reply.headers["content-type"], status === 204 ? undefined : "application/json");
    }
    return { request, store };
  }
  return { ...await start(), start, lines };
}

test("webhook settings give only the owner a newly minted value and never replay it", async (t) => {
  const { request } = await fixture(t);
  let previous;
  t.mock.method(Webhooks.prototype, "view", () => previous ? shown : { configured: false });
  t.mock.method(Webhooks.prototype, "save", async ({ url }) => {
    const result = { created: !previous, view: shown, secret: url === previous ? undefined : minted };
    previous = url;
    return result;
  });
  const headers = { "idempotency-key": "same-key" };
  await request("GET", "webhook", 200, { configured: false });
  await request("PUT", "webhook", 201, { ...shown, signing_secret: minted }, { body: hook, headers });
  await request("PUT", "webhook", 200, shown, { body: hook, headers });
  await request("PUT", "webhook", 200, { ...shown, note }, { asToken: true, body: { url: hook.url + "/two" } });
  await request("GET", "webhook", 200, shown, { asToken: true });
  await request("DELETE", "webhook", 403, forbidden("webhook"), { asToken: true });
});

test("rotation refuses both a nonempty body and empty chunked framing before rotating", async (t) => {
  const { request } = await fixture(t);
  const path = "webhook/secret";
  await request("POST", path, 404, error("not_found", "no webhook is set: PUT /v2/settings/webhook sets one"));
  const rotate = t.mock.method(Webhooks.prototype, "rotate", async () => ({ view: shown, secret: minted }));
  const message = "Rotating the webhook's secret takes no body: send none, and the new secret is made here.";
  const refusal = error("input_invalid", message, { fields: [{ field: "body", reason: "not_allowed", message }] });
  await request("POST", path, 422, refusal, { body: {} });
  await request("POST", path, 422, refusal, { headers: { "transfer-encoding": "chunked" } });
  await request("POST", path, 403, forbidden("webhook"), { asToken: true });
  assert.equal(rotate.mock.callCount(), 0);
  await request("POST", path, 200, { ...shown, signing_secret: minted });
  assert.equal(rotate.mock.callCount(), 1);
});

test("a webhook from the environment refuses writes before the secret gate or body read", async (t) => {
  const { request } = await fixture(t, { envWebhook: { url: hook.url, secret: minted } });
  const fields = ["AGENTRUN_WEBHOOK_URL", "AGENTRUN_WEBHOOK_SECRET"];
  const message = "This server is started with AGENTRUN_WEBHOOK_URL and AGENTRUN_WEBHOOK_SECRET: its webhook is changed where the server is started, not here.";
  const refusal = error("key_set_by_server", message, { details: { fields } });
  for (const asToken of [true, false]) {
    await request("PUT", "webhook", 409, refusal, { asToken, body: "{" });
    await request("POST", "webhook/secret", 409, refusal, { asToken, body: {} });
    await request("DELETE", "webhook", 409, refusal, { asToken });
  }
});

test("Slack uses its shortened view and accepts a token's events-only change", async (t) => {
  const { request } = await fixture(t);
  const bodies = [];
  t.mock.method(SlackPosts.prototype, "saveSlack", async (body) => {
    bodies.push(body);
    return { created: bodies.length === 1, view: chat };
  });
  t.mock.method(SlackPosts.prototype, "slackView", () => chat);
  const update = { events: { "trigger.failed": false } };
  await request("PUT", "slack", 403, forbidden("slack"), { body: slack, asToken: true });
  await request("PUT", "slack", 201, chat, { body: slack });
  await request("GET", "slack", 200, chat);
  await request("PUT", "slack", 200, chat, { body: update, asToken: true });
  await request("DELETE", "slack", 403, forbidden("slack"), { asToken: true });
  assert.deepEqual(bodies, [slack, update]);
});

// The next turn releases the fake operation. Record the actual response write, independent
// of when the client reads its socket.
function replies(t, trace) {
  const write = ServerResponse.prototype.writeHead;
  t.mock.method(ServerResponse.prototype, "writeHead", function (status, ...args) {
    trace.push(status);
    return write.call(this, status, ...args);
  });
}

test("only a new listener scans running rows and its reply precedes a failed scan", async (t) => {
  const { request, store, lines } = await fixture(t);
  const trace = [];
  replies(t, trace);
  let listening = false;
  let fail = false;
  t.mock.method(Webhooks.prototype, "hears", (type) => {
    if (type !== "computer.process_exited") return false;
    trace.push("listen");
    return listening;
  });
  t.mock.method(Webhooks.prototype, "save", async () => {
    trace.push("save");
    if (fail) throw new ApiError("bad_request", "save refused");
    listening = true;
    return { created: false, view: shown, secret: minted };
  });
  const scan = Promise.withResolvers();
  const list = store.runs.list.bind(store.runs);
  t.mock.method(store.runs, "list", (filter) => {
    if (filter?.state !== "running") return list(filter);
    trace.push(filter);
    setImmediate(() => {
      trace.push("reject");
      scan.reject(new Error("list unavailable"));
    });
    return scan.promise;
  });
  const saved = { ...shown, signing_secret: minted };
  await request("PUT", "webhook", 200, saved, { body: hook });
  await new Promise(setImmediate);
  assert.deepEqual(trace.splice(0), ["listen", "save", { state: "running" }, 200, "reject"]);
  const logged = lines.filter((line) => line.includes("process_list_unread"));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /list unavailable/);
  await request("PUT", "webhook", 200, saved, { body: hook });
  assert.deepEqual(trace.splice(0), ["listen", "save", 200]);
  listening = false;
  fail = true;
  await request("PUT", "webhook", 400, error("bad_request", "save refused"), { body: hook });
  assert.deepEqual(trace, ["listen", "save", 400]);
});

test("each destination keeps its receiver across delivery calls and waits for removal", async (t) => {
  const first = await fixture(t);
  const second = await first.start();
  const trace = [];
  replies(t, trace);
  const receivers = new Set();
  let current;
  const channel = (receiver) => receiver instanceof SlackPosts ? "slack" : "webhook";
  const attempt = (name) => ({ webhook_id: "msg_" + name, status_code: 200 });
  t.mock.method(Webhooks.prototype, "test", async function () {
    current = this;
    receivers.add(this);
    return attempt(channel(this));
  });
  t.mock.method(Webhooks.prototype, "attemptsView", async function () {
    assert.ok(this === current, "same destination as the test message");
    return { attempts: [attempt(channel(this)), { webhook_id: "older" }] };
  });
  t.mock.method(Webhooks.prototype, "redeliver", async function (id) {
    assert.ok(this === current, "same destination as the test message");
    if (id !== "msg_" + channel(this)) throw new ApiError("not_found", "no such message");
    return { webhook_id: id, redelivery: true };
  });
  t.mock.method(Webhooks.prototype, "remove", async function () {
    assert.ok(this === current, "same destination as the test message");
    await new Promise(setImmediate);
    trace.push("removed " + channel(this));
  });

  for (const { request } of [first, second]) {
    for (const name of ["webhook", "slack"]) {
      const { webhook_id } = attempt(name);
      const other = name === "slack" ? "webhook" : "slack";
      await request("POST", name + "/test", 200, attempt(name));
      await request("GET", name + "/deliveries", 200, { attempts: [attempt(name), { webhook_id: "older" }] });
      await request("POST", name + "/deliveries/" + webhook_id + "/redeliver", 200, { webhook_id, redelivery: true });
      await request("POST", name + "/deliveries/msg_" + other + "/redeliver", 404, error("not_found", "no such message"));
      await request("DELETE", name, 204);
      assert.deepEqual(trace.splice(0), [200, 200, 200, 404, "removed " + name, 204]);
    }
  }
  assert.equal(receivers.size, 4);
});
