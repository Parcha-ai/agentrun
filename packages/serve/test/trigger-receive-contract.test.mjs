// Keep the server's dispatch, sealed settings, body reader and push handler real. Script the
// firing engine so requests have fixed answers and never schedule a run.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { GitHubConnect } from "../dist/github-connection.js";
import { ROUTES } from "../dist/http-routes.js";
import { startServe } from "../dist/index.js";
import { sealedSettingsOverStore } from "../dist/sealed-settings-store.js";
import { headersRefusal, MIN_KEY_BYTES, verify } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { TRIGGER_ADAPTERS } from "../dist/trigger-adapters.js";
import { Triggers } from "../dist/triggers.js";
import { call, FAUX, NO_SLACK, scratch, serverLog, webhookLookup, withEnv } from "./support.mjs";

const { Webhook } = createRequire(import.meta.url)("standardwebhooks");
const at = "2026-09-15T10:00:00.000Z";
const id = "trg_inbox";
const launch = { url: "http://127.0.0.1:9/unused", secret: "inbox-launch-fixture" };
const attrs = { sender: "fixture" };
const conversation = { key: "thread", opens: true };
const refused = {
  error: {
    code: "unauthenticated", message: "this route needs a request signed by the webhook trigger's secret",
    retryable: false, request_id: "push",
  },
};

test("the hook route captures a raw segment and optional scope without shared match state", () => {
  const { pattern, method } = ROUTES.find((route) => route.name === "receiveHook");
  assert.equal(method, "POST");
  assert.equal(pattern.source, String.raw`^\/hooks\/([^/]+)(?:\/([^/]+))?$`);
  assert.equal(pattern.flags, "");
  assert.deepEqual(pattern.exec("/hooks/a%20b").slice(1), ["a%20b", undefined]);
  assert.deepEqual(pattern.exec("/hooks/a/b%20c").slice(1), ["a", "b%20c"]);
});

// The same signed envelope on a trigger's path and a source's scoped path.
function adapter(base) {
  const scoped = base.id === "github";
  return {
    ...base,
    settings: { scope: scoped ? "server" : "trigger", fields: { signing: { minBytes: MIN_KEY_BYTES } } },
    takes: undefined,
    push: {
      key: "signing", scoped, maxBodyBytes: 128, headers: headersRefusal, verify,
      async handshake(_headers, body, ctx) {
        const { notice } = JSON.parse(body);
        if (notice) return ctx.notice(notice, { account: 17 });
      },
      parse(_headers, body) {
        const { keys, ignore } = JSON.parse(body);
        if (ignore) return { ignored: "filtered", key: ignore };
        return keys.map((key) => ({ key, text: "note " + key, attrs, conversation }));
      },
    },
  };
}

async function fixture(t, { stderr = false, beforeMatch } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const seal = randomBytes(32);
  const token = randomBytes(24).toString("hex");
  const signing = "whsec_" + randomBytes(32).toString("base64");
  const signer = new Webhook(signing);
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64") });
  const lines = [];
  const printed = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const warn = (warning) => lines.push(warning.message);
  process.on("warning", warn);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  function clean(value) {
    const text = JSON.stringify(value);
    for (const secret of [token, seal.toString("base64"), signing, signing.slice(6), launch.secret]) {
      assert.ok(!text.includes(secret), "a private fixture appeared in an answer or diagnostic");
    }
  }
  t.after(() => {
    process.off("warning", warn);
    clean([lines, printed.text(), errors.mock.calls.map(({ this: error }) => error.message)]);
  });

  const adapters = TRIGGER_ADAPTERS.map((a) => ["github", "webhook"].includes(a.id) ? adapter(a) : a);
  const options = {
    data: await scratch(t), port: 0, token, faux: FAUX, webhookLookup, slackTarget: NO_SLACK,
    probeContainer: { where: "host" }, triggerAdapters: adapters,
    ...(stderr ? {} : { log: (line) => lines.push(line) }),
    async openStore(config) {
      const store = await openStore(config);
      for (const [kind, scope] of [["webhook", id], ["github", "org_17"]]) {
        const spec = adapters.find((a) => a.id === kind).settings;
        const settings = sealedSettingsOverStore(store, kind, spec, seal, () => {});
        await settings.load();
        await settings.set(scope, "signing", signing);
      }
      return store;
    },
  };
  const server = await startServe(options);
  t.after(() => server.close());
  const trace = [];
  const recorded = new Set();
  const engine = Triggers.prototype;
  t.mock.method(engine, "pushedSource", async function (name, takes) {
    assert.ok(this instanceof Triggers);
    trace.push(["source", name]);
    if (beforeMatch) await beforeMatch();
    if (name === id && (!takes || takes("webhook", "start_run"))) return { source: { kind: "webhook" }, on: true };
  });
  t.mock.method(engine, "ignored", async function (name, key) {
    assert.ok(this instanceof Triggers);
    trace.push(["ignored", name, key]);
  });
  t.mock.method(engine, "scoped", async function (kind, scope) {
    assert.ok(this instanceof Triggers);
    trace.push(["scope", kind, scope]);
    return [id];
  });
  t.mock.method(engine, "receive", async function (...args) {
    assert.ok(this instanceof Triggers);
    trace.push(["receive", ...args]);
    const [name, key] = args;
    const created = !recorded.has(key);
    recorded.add(key);
    return { created, settled: key === "settled", firing: { trigger: name, key } };
  });

  async function post(path, doc, status, answer, replay = false) {
    const body = JSON.stringify(doc);
    const reply = await call(server.port, {
      method: "POST", path: "/v2/hooks/" + path, body,
      headers: {
        "x-request-id": "push", "webhook-id": "evt", "webhook-timestamp": String(Date.now() / 1000),
        "webhook-signature": signer.sign("evt", new Date(), body),
      },
    });
    clean([reply.text, reply.headers]);
    assert.equal(reply.status, status, path + " " + reply.text);
    assert.equal(reply.text, JSON.stringify(answer));
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["content-type"], "application/json");
    assert.equal(reply.headers["x-request-id"], "push");
    assert.equal(reply.headers["idempotent-replayed"], replay ? "true" : undefined);
    return reply.headers;
  }
  return { post, options, trace, lines, printed, recorded, adapters };
}

test("signed delivery before bearer, a single firing on replay and an already settled event", async (t) => {
  const { post, trace, recorded } = await fixture(t);
  const answer = { trigger: id, key: "one" };
  await post(id, { keys: ["one"] }, 202, answer);
  await post(id, { keys: ["one"] }, 200, answer, true);
  assert.deepEqual([...recorded], ["one"]);
  assert.deepEqual(trace, [
    ["source", id], ["receive", id, "one", "note one", attrs, conversation],
    ["source", id], ["receive", id, "one", "note one", attrs, conversation],
  ]);
  await post(id, { keys: ["settled"] }, 200, { trigger: id, key: "settled" });
});

test("delivery order and conversation fields survive a batch", async (t) => {
  const { post, trace } = await fixture(t);
  await post(id, { keys: ["z", "a"] }, 202, { firings: [{ trigger: id, key: "z" }, { trigger: id, key: "a" }] });
  assert.deepEqual(trace, [
    ["source", id], ["receive", id, "z", "note z", attrs, conversation],
    ["receive", id, "a", "note a", attrs, conversation],
  ]);
});

test("a source scope is decoded once and the API-only profile excludes server settings", async (t) => {
  const { post, trace, options } = await fixture(t);
  await post("github/org%5F17", { keys: ["abc"] }, 202, { firings: [{ trigger: id, key: "abc" }] });
  assert.deepEqual(trace, [["scope", "github", "org_17"], ["receive", id, "abc", "note abc", attrs, undefined]]);
  options.apiOnly = true;
  options.launchHook = launch;
  // The profile gate only serves single-segment hooks. A server adapter's name
  // on that path must now go through the trigger lookup like any other id.
  await post("github/org_17", {}, 404, {
    error: {
      code: "not_found",
      message: "this server serves the run API only (AGENTRUN_API_ONLY=1): /v2/hooks/github/org_17 is not served here",
      retryable: false, request_id: "push",
    },
  });
  await post("github", {}, 401, refused);
  assert.deepEqual(trace.slice(2), [["source", "github"]]);
});

test("a source with a per-trigger filter records ignored keys before delivering to its next listener", async (t) => {
  const { post, trace, adapters } = await fixture(t);
  adapters.find((a) => a.id === "github").takes = (source) => source.skip ? "filtered" : undefined;
  t.mock.method(Triggers.prototype, "listening", async function (kind) {
    assert.ok(this instanceof Triggers);
    trace.push(["listening", kind]);
    return [{ id: "first", source: { skip: true } }, { id, source: {} }];
  });
  await post("github/org_17", { keys: ["abc"] }, 202, { firings: [{ trigger: id, key: "abc" }] });
  assert.deepEqual(trace, [
    ["listening", "github"], ["ignored", "first", "abc"],
    ["receive", id, "abc", "note abc", attrs, undefined],
  ]);
});

test("malformed escapes and a twice encoded scope keep the same refusal and original route", async (t) => {
  const { post, trace, lines } = await fixture(t);
  for (const path of ["bad%ZZ", "github/org%255F17"]) {
    await post(path, {}, 401, refused);
    assert.ok(lines.includes("at=" + at + " event=auth_failed route=/v2/hooks/" + path + " reason=malformed_path"));
  }
  assert.deepEqual(trace, []);
});

test("launch eligibility is sampled after the source read, inside takes", async (t) => {
  const read = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { post, options } = await fixture(t, {
    beforeMatch() {
      read.resolve();
      return resume.promise;
    },
  });
  options.apiOnly = true;
  options.launchHook = launch;
  const sent = post(id, { keys: ["now"] }, 401, refused);
  await Promise.race([sent, read.promise]);
  delete options.launchHook;
  resume.resolve();
  await sent;
  options.launchHook = launch;
  await post(id, { keys: ["now"] }, 202, { trigger: id, key: "now" });
});

test("a verified installation notice uses the connection and turns off its source in order", async (t) => {
  const { post, trace } = await fixture(t);
  t.mock.method(GitHubConnect.prototype, "installationEvent", async function (body, disconnect) {
    assert.ok(this instanceof GitHubConnect);
    trace.push(["installation", body]);
    await disconnect("gone");
    return { status: 200, body: { accepted: true } };
  });
  t.mock.method(Triggers.prototype, "turnOff", async function (...args) {
    assert.ok(this instanceof Triggers);
    trace.push(["off", ...args]);
  });
  await post("github/org_17", { notice: "installation" }, 200, { accepted: true });
  assert.deepEqual(trace, [["installation", { account: 17 }], ["off", "github", "gone"]]);
});

test("a filtered event keeps its key and the same trigger log line", async (t) => {
  const { post, trace, lines } = await fixture(t);
  await post(id, { ignore: "skip-1" }, 200, { ok: "ignored" });
  assert.deepEqual(trace, [["source", id], ["ignored", id, "skip-1"]]);
  assert.deepEqual(lines.filter((line) => line.includes("event=trigger ")), [
    "at=" + at + " event=trigger condition=hook_ignored source=webhook route=/v2/hooks/" + id + " trigger=" + id + " reason=filtered",
  ]);
});

test("without a log callback, an empty delivery writes one line to stderr", async (t) => {
  const { post, printed } = await fixture(t, { stderr: true });
  await post(id, { keys: [] }, 200, { firings: [] });
  assert.deepEqual(printed.text().split("\n").filter((line) => line.includes("event=trigger ")), [
    "agentrun-serve: at=" + at + " event=trigger condition=hook_unparsed source=webhook route=/v2/hooks/" + id,
  ]);
});

test("the current body deadline reaches the reader and a cut finishes its answer before closing", async (t) => {
  const { post, options } = await fixture(t);
  const trace = [];
  const timer = setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 13131) trace.push("deadline");
    return timer(fn, ms, ...args);
  });
  const closed = Promise.withResolvers();
  const head = ServerResponse.prototype.writeHead;
  t.mock.method(ServerResponse.prototype, "writeHead", function (status, ...args) {
    if (status === 413) {
      this.once("finish", () => trace.push("finish"));
      this.socket.once("close", () => { trace.push("close"); closed.resolve(); });
    }
    return head.call(this, status, ...args);
  });
  options.hookBodyMs = 13131;
  const headers = await post(id, { padding: "x".repeat(129) }, 413, {
    error: {
      code: "payload_too_large", message: "the body is over 128 bytes", retryable: false, request_id: "push",
      details: { limit: "max_body_bytes" },
    },
  });
  assert.equal(headers.connection, "close");
  await closed.promise;
  assert.deepEqual(trace, ["deadline", "finish", "close"]);
});
