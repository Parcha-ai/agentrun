import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { icsLines, startIcsFaux } from "../dist/calendar/ics-faux.js";
import { ApiError } from "../dist/errors.js";
import { McpServersOverStore } from "../dist/mcp-servers-store.js";
import { ollamaClock } from "../dist/ollama-provider.js";
import { ServerSecrets } from "../dist/server-secrets.js";
import { openStore } from "../dist/store/index.js";
import { accountBody, ADDRESS, mailbox } from "./email-support.mjs";
import { fakeOllama } from "./fixtures/fake-ollama.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { call, clientOwnerSession, serve, withEnv } from "./support.mjs";

const off = [
  "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY",
  "AGENT_MODEL_GATEWAY_IDS", "AGENT_MODEL_PRICE", "AGENTRUN_SERVE_GRADE_MODEL", "AGENTRUN_FREE_MODEL_REQUESTS",
  "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY", "OPENROUTER_API_KEY", "PARTICLE_API_KEY", "OLLAMA_HOST", "AGENTRUN_RUN_USER",
];
const email = "/email", calendar = "/calendar", gateway = "/model-gateway", local = "/local-model";
const fakeKey = "fixture-gateway-private-value";
const tag = "qwen3:8b";
const machine = { platform: "linux", arch: "x64", ram_bytes: 32 * 1024 ** 3, gpu: { kind: "unknown" } };

function fixture(t) {
  withEnv(t, {}, off);
  const secrets = [fakeKey];
  const logs = [];
  t.mock.method(console, "warn", (...args) => logs.push(args.join(" ")));
  const errors = t.mock.method(ApiError.prototype, "body");
  function clean(...parts) {
    const text = JSON.stringify(parts);
    assert.ok(!secrets.some((value) => text.includes(value)), "a private fixture value escaped");
  }
  t.after(() => clean(logs, errors.mock.calls.map((c) => c.this.message)));
  async function start(options = {}) {
    const server = await serve(t, {
      runner: false, shed: false, machine: async () => machine, log: (line) => logs.push(line), ...options,
    });
    const { cookie, origin } = await clientOwnerSession(server);
    secrets.push(server.token);
    async function request(method, path, body, status = 200, headers = {}) {
      const reply = await call(server.port, { method, path: "/v2/settings" + path, body, headers: {
        ...("authorization" in headers ? {} : { cookie, origin }),
        "content-type": "application/json", "x-request-id": "settings-1", ...headers,
      } });
      clean(reply.headers, reply.text);
      assert.equal(reply.status, status, method + " " + path);
      assert.equal(reply.headers["cache-control"], "no-store");
      return reply;
    }
    async function token(method, path, body, status = 403) {
      const reply = await request(method, path, body, status, { authorization: "Bearer " + server.token });
      if (status === 403) {
        const page = path.startsWith(email) ? "/#/settings/email" : path.startsWith(local) ? "/#/"
          : path.startsWith(gateway) ? "/#/settings/keys" : undefined;
        const message = "Saving, replacing or removing a secret takes the owner's signed-in session in the console; the API token can't write secrets.";
        const link = page && origin + page;
        wire(reply, { error: {
          code: "forbidden", message: link ? message + " Finish it in the console: " + link : message,
          retryable: false, request_id: "settings-1", ...(link ? { details: { console_url: link } } : {}),
        } });
      }
      return reply;
    }
    return { server, request, token };
  }
  return { start, secrets, clean };
}

function wire(reply, expected) {
  assert.equal(reply.text, expected === undefined ? "" : JSON.stringify(expected));
}

async function schedule(t) {
  const feed = await startIcsFaux({ text: icsLines([
    "BEGIN:VCALENDAR", "VERSION:2.0", "X-WR-CALNAME:Work", "X-WR-TIMEZONE:America/New_York",
    "BEGIN:VEVENT", "UID:fixture", "DTSTART:20210101T120000Z", "DTEND:20210101T130000Z",
    "SUMMARY:Past", "END:VEVENT", "END:VCALENDAR",
  ]) });
  t.after(() => feed.close());
  return feed;
}

function accountReads(t) {
  const trace = [];
  const readers = [];
  const add = ServerSecrets.prototype.add;
  t.mock.method(ServerSecrets.prototype, "add", function (name, read, ...rest) {
    if (name === "email" || name === "calendar") {
      trace.push("add " + name);
      readers.push(read);
    }
    return add.call(this, name, read, ...rest);
  });
  function storeFor(fail = false) {
    return async (options) => {
      const store = await openStore(options);
      const get = store.sealedKeys.get;
      t.mock.method(store.sealedKeys, "get", async function (key) {
        const name = { "email.default.account": "email", "calendar.default.address": "calendar" }[key];
        if (name) {
          trace.push("read " + name);
          if (fail) throw new Error("fixture read failed");
        }
        return get.call(this, key);
      });
      return store;
    };
  }
  return { trace, readers, storeFor };
}

test("account readers register in order even on failed reads, and give each server fresh copies", async (t) => {
  const { start } = fixture(t);
  const { readers, trace, storeFor } = accountReads(t);
  await start({ openStore: storeFor(true) });
  assert.deepEqual(trace, ["read email", "add email", "read calendar", "add calendar"]);
  assert.equal(readers.length, 2);
  for (const read of readers) {
    const copy = read();
    copy.push("local change");
    assert.deepEqual(read(), []);
  }
});

test("email and calendar read back before replying, retain replaced forms and isolate restarts", async (t) => {
  const { start, secrets, clean } = fixture(t);
  const { readers, storeFor } = accountReads(t);
  const { server, request, token } = await start({ openStore: storeFor() });
  const first = await mailbox(t), second = await mailbox(t);
  const a = await schedule(t), b = await schedule(t);
  const forms = (feed) => {
    const path = new URL(feed.address).pathname;
    return [feed.address, path, decodeURIComponent(path), path.split("/").find((part) => part.startsWith("private-"))];
  };
  secrets.push(first.password, second.password, ...forms(a), ...forms(b));
  const account = (mail) => ({
    configured: true, preset: "other", address: ADDRESS, user: mail.user,
    imap: mail.imap, smtp: mail.smtp, password_unreadable: false,
  });
  const view = (feed) => ({
    configured: true, host: new URL(feed.origin).host, name: "Work", time_zone: "America/New_York",
  });
  const empty = { configured: false, preset: null, address: null, user: null, imap: null, smtp: null, password_unreadable: false };
  const none = { configured: false, host: null, name: null, time_zone: null };
  for (const [path, body] of [[email, accountBody(first)], [calendar, { url: a.address }]]) {
    await token("GET", path);
    await token("PUT", path, body);
    await token("POST", path + "/test", body);
    await token("DELETE", path);
  }
  wire(await request("GET", email), empty);
  wire(await request("GET", calendar), none);
  const bad = await request("PUT", email, accountBody(first, { preset: "outlook" }), 422);
  assert.equal(bad.json.error.fields[0].message, "Outlook needs Microsoft sign-in, which this server doesn't do yet.");
  await request("PUT", calendar, { url: "http://example.test/private-abc/basic.ics" }, 422);
  assert.deepEqual(readers.map((read) => read().length), [0, 0]);
  const sameKey = { "idempotency-key": "account-edit" };
  for (const [mail, feed] of [[first, a], [second, b]]) {
    wire(await request("PUT", email, accountBody(mail), 200, sameKey), account(mail));
    assert.ok(readers[0]().includes(mail.password));
    wire(await request("GET", email), account(mail));
    wire(await request("PUT", calendar, { url: feed.address }, 200, sameKey), view(feed));
    assert.ok(forms(feed).every((form) => readers[1]().includes(form)));
    wire(await request("GET", calendar), view(feed));
  }
  wire(await request("POST", email + "/test", {}), {
    ok: true, imap: { ok: true, message: "Signed in to 127.0.0.1. INBOX has 0 messages." },
    smtp: { ok: true, message: "Signed in to 127.0.0.1." },
  });
  wire(await request("POST", calendar + "/test", {}), {
    ok: true, message: "Work: 1 event, time zone America/New_York, nothing in the next 62 days",
  });
  assert.deepEqual(second.sent(), []);
  const sibling = await start();
  assert.deepEqual(readers.slice(2).map((read) => read().length), [0, 0]);
  await sibling.server.stop();
  assert.ok(readers[0]().includes(first.password) && forms(a).every((form) => readers[1]().includes(form)));
  const kept = await readFile(join(server.data, ".idempotency.json"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  clean(kept);
  assert.ok(!kept.includes("account-edit"));
  await server.stop();
  const again = await start({ data: server.data });
  const [passwords, addresses] = readers.slice(-2);
  assert.ok(passwords().length === 1 && passwords()[0] === second.password);
  assert.ok(!addresses().includes(a.address) && forms(b).every((form) => addresses().includes(form)));
  wire(await again.request("DELETE", email, undefined, 204));
  wire(await again.request("DELETE", calendar, undefined, 204));
  wire(await again.request("GET", email), empty);
  wire(await again.request("GET", calendar), none);
  assert.ok(passwords().includes(second.password) && addresses().includes(b.address));
});

test("calendar reads follow the body and combine both stop signals, shutdown refuses saves before work", async (t) => {
  const { start } = fixture(t);
  const { request } = await start();
  const reach = t.mock.method(McpServersOverStore.prototype, "outboundReach");
  const combine = t.mock.method(AbortSignal, "any");
  const malformed = await request("PUT", calendar, "{", 400);
  assert.equal(malformed.json.error.message, "the body is not JSON");
  assert.equal(reach.mock.callCount(), 0);
  await request("GET", calendar);
  assert.equal(reach.mock.callCount(), 1);
  const outbound = await reach.mock.calls[0].result;
  const pair = combine.mock.calls.find((c) => c.arguments[0][0] === outbound.signal);
  assert.ok(pair);
  const [network, stopping] = pair.arguments[0];
  assert.ok(stopping && network !== stopping);
  // Observe the exact signal used at the route without closing the socket carrying the request.
  Object.defineProperty(stopping, "aborted", { value: true, configurable: true });
  try {
    for (const [path, words] of [[email, "account was not saved"], [calendar, "calendar was not saved"],
      [gateway, "model gateway was not changed"]]) {
      const reply = await request("PUT", path, {}, 503);
      wire(reply, { error: { code: "unavailable", message: "The server is shutting down: the " + words + ".",
        retryable: true, request_id: "settings-1" } });
    }
    await request("DELETE", gateway, undefined, 503);
    await request("PUT", calendar, "{", 400);
    assert.equal(reach.mock.callCount(), 1);
  } finally {
    delete stopping.aborted;
  }
});

const model = "gpt-6.1-sol";
async function fakeGateway(t) {
  const gw = await startFauxGateway({ models: [model], key: fakeKey });
  t.after(() => gw.close());
  return { base_url: gw.url + "/v1", api_key: fakeKey, models: { default: model } };
}

test("the gateway reads live inputs, distinguishes absent and chunked bodies, and refreshes only on writes", async (t) => {
  const { start, secrets } = fixture(t);
  const { request, token } = await start();
  const form = await fakeGateway(t);
  const empty = {
    source: null, base_url: null, ids: "as_named", models: { fast: null, default: null, strong: null },
    set_at_start: [], secret: { name: "model:gateway", set: false, source: null, changed_at: null }, problem: null,
  };
  wire(await token("GET", gateway, undefined, 200), empty);
  await token("PUT", gateway, form);
  await token("DELETE", gateway);
  await token("POST", gateway + "/test", form);
  const other = "synthetic-owner-model-key";
  secrets.push(other);
  process.env.AGENT_MODEL_API_KEY = other;
  wire(await request("GET", gateway), { ...empty, set_at_start: ["AGENT_MODEL_API_KEY"] });
  delete process.env.AGENT_MODEL_API_KEY;
  wire(await request("GET", gateway), empty);
  await request("PUT", gateway, undefined, 400);
  const ok = { ok: true, models: [model] };
  const listed = await request("POST", gateway + "/test", { base_url: form.base_url, api_key: fakeKey }, 200,
    { "transfer-encoding": "chunked" });
  wire(listed, ok);
  wire(await request("GET", gateway), empty);
  const saved = await request("PUT", gateway, form);
  const changed = saved.json.secret.changed_at;
  assert.match(changed, /^\d{4}-\d\d-\d\dT/);
  const current = {
    ...empty, source: "console", base_url: form.base_url, models: { ...empty.models, default: model },
    secret: { name: "model:gateway", set: true, source: "console", changed_at: changed },
  };
  wire(saved, current);
  wire(await request("GET", gateway), current);
  wire(await request("POST", gateway + "/test"), ok);
  await request("PUT", gateway, { ...form, base_url: "invalid" }, 422);
  wire(await request("GET", gateway), current);
  wire(await request("DELETE", gateway), empty);
});

async function localHost(t, options = {}) {
  const f = fixture(t);
  ollamaClock(() => 1_000_000);
  t.after(() => ollamaClock());
  const pulled = { name: tag, capabilities: ["completion", "tools"], family: "fixture", context_length: 40960 };
  const ollama = await fakeOllama(t, { models: [], pullable: { [tag]: pulled }, ...options });
  withEnv(t, { OLLAMA_HOST: ollama.host }, ["AGENTRUN_SERVE_FAUX_NO_OLLAMA"]);
  return { ...f, ollama };
}

const available = {
  machine, ollama: { asked: true, reachable: true, version: "0.40.17" },
  recommended: { tag, why: "qwen3:8b fits this machine's 32.0 GiB of memory (it needs 15 GiB).", pulled: false },
  pull: null, can_pull: true, refused: null,
};

test("a key change between construction and pull is seen, and the machine memo belongs to one server", async (t) => {
  const { start, ollama } = await localHost(t);
  const read = t.mock.fn(async () => machine);
  const { request, token, server } = await start({ faux: undefined, machine: read });
  const form = await fakeGateway(t);
  await token("GET", local);
  await token("POST", local + "/pull", { tag });
  assert.equal(read.mock.callCount(), 0);
  wire(await request("GET", local), available);
  const sibling = await start({ faux: undefined, machine: async () => ({ ...machine, arch: "arm64" }) });
  assert.equal((await sibling.request("GET", local)).json.machine.arch, "arm64");
  await request("PUT", gateway, form);
  const models = async () => (await server.api("GET", "/capabilities")).body.models;
  assert.equal((await models()).source, "gateway");
  const why = "This server sends every model to its model gateway (AGENT_MODEL_BASE_URL), so a local model would not run here.";
  wire(await request("POST", local + "/pull", { tag }, 403), {
    error: { code: "forbidden", message: why, retryable: false, request_id: "settings-1" },
  });
  wire(await request("GET", local), {
    machine, ollama: { asked: false, reachable: false, version: null },
    recommended: { tag: null, why, pulled: false }, pull: null, can_pull: false, refused: why,
  });
  assert.deepEqual(ollama.got.pull, []);
  // The pull takes its deps before awaiting the body. Removing the gateway during that read
  // changes the next request, while the request already in progress keeps its refusal.
  const reading = Promise.withResolvers(), release = Promise.withResolvers();
  const prototype = IncomingMessage.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, Symbol.asyncIterator);
  const readBody = prototype[Symbol.asyncIterator];
  prototype[Symbol.asyncIterator] = function () {
    const reader = readBody.call(this);
    if (!this.headers["x-hold-pull"]) return reader;
    return (async function* () {
      reading.resolve();
      await release.promise;
      yield* reader;
    })();
  };
  const held = request("POST", local + "/pull", { tag }, 403, { "x-hold-pull": "yes" });
  try {
    await Promise.race([reading.promise, held]);
    await request("DELETE", gateway);
  } finally {
    if (descriptor) Object.defineProperty(prototype, Symbol.asyncIterator, descriptor);
    else delete prototype[Symbol.asyncIterator];
    release.resolve();
  }
  assert.equal((await held).json.error.message, why);
  wire(await request("GET", local), available);
  assert.equal(read.mock.callCount(), 1);
});

for (const listed of [true, false]) {
  test("a held pull waits for the sixth listing to " + (listed ? "succeed" : "fail"), async (t) => {
    const hold = Promise.withResolvers();
    const ended = Promise.withResolvers();
    let tries = 0;
    const { start, clean } = await localHost(t, {
      pullHold: hold.promise, refuseOn: (route) => route === "show" && (++tries < 6 || !listed),
    });
    const { request, server } = await start({ faux: undefined, log(line) {
      clean(line);
      if (/local_model_pull_(end|failed)/.test(line)) ended.resolve();
    } });
    try {
      wire(await request("GET", local), available);
      const started = await request("POST", local + "/pull", { tag }, 202);
      assert.equal(started.json.pull.tag, tag);
      assert.equal(started.json.pull.state, "pulling");
      const busy = await request("POST", local + "/pull", { tag }, 409);
      wire(busy, { error: {
        code: "local_model_pulling",
        message: "A pull of qwen3:8b is under way here: one at a time. Its progress is on GET /settings/local-model.",
        retryable: false, request_id: "settings-1",
      } });
      assert.equal(tries, 0);
    } finally {
      hold.resolve();
    }
    await ended.promise;
    assert.equal(tries, 6);
    const after = await request("GET", local);
    assert.equal(after.json.pull.state, listed ? "done" : "failed");
    assert.equal(after.json.recommended.pulled, listed);
    if (listed) {
      assert.equal((await server.api("GET", "/capabilities")).body.models.default, "ollama/" + tag);
    } else {
      assert.equal(after.json.pull.error, "Ollama finished pulling qwen3:8b but does not list it yet. Press Pull again.");
    }
  });
}
