// Exercise the HTTP owner routes with a private data directory and no runner.
// A controlled import worker supplies only synthetic project summaries.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { beforeEach, test } from "node:test";
import threads from "node:worker_threads";
import { OpenViewers } from "../dist/browser-live.js";
import { ApiError } from "../dist/errors.js";
import { Owner, SignInLimit } from "../dist/owner.js";
import { call, cookieOf, scratch, serve } from "./support.mjs";

const password = randomUUID();
const requestId = "owner-contract";
const now = Date.UTC(2026, 11, 1);
beforeEach((t) => t.mock.timers.enable({ apis: ["Date"], now }));

async function fixture(t, options = {}) {
  const messages = [];
  const privateValues = [password];
  const record = (warning) => messages.push(String(warning));
  process.on("warning", record);
  t.after(() => {
    process.off("warning", record);
    for (const value of privateValues) assert.ok(!messages.join("\n").includes(value));
  });
  const { port } = await serve(t, {
    accounts: true, openSetup: true, runner: false, log: record,
    sessionsHome: { home: await scratch(t) }, ...options,
  });
  const origin = `http://127.0.0.1:${port}`;
  async function request(method, path, body, headers) {
    const reply = await call(port, {
      method, path: "/v2" + path, body,
      headers: { "x-request-id": requestId, "content-type": "application/json", origin, ...headers },
    });
    assert.equal(reply.headers["x-request-id"], requestId);
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.ok(!JSON.stringify([reply.text, reply.headers]).includes(password));
    for (const line of reply.headers["set-cookie"] ?? []) {
      const value = line.split(";")[0].split("=")[1];
      if (value) privateValues.push(value);
    }
    for (const value of privateValues) assert.ok(!reply.text.includes(value));
    return reply;
  }
  return {
    port, messages,
    get: (path, headers) => request("GET", path, undefined, headers),
    post: (path, body, headers) => request("POST", path, body, headers),
  };
}

function answer(reply, status, body) {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.text, JSON.stringify(body));
}

function refusal(reply, status, code, message, extra = {}) {
  answer(reply, status, { error: { code, message, retryable: status === 429, request_id: requestId, ...extra } });
  assert.equal(reply.headers["set-cookie"], undefined);
}

test("owner methods, page checks and field issues keep their order", async (t) => {
  const { get, post } = await fixture(t);
  const wrong = await post("/auth/session", "{");
  refusal(wrong, 405, "method_not_allowed", "POST is not a method of /v2/auth/session");
  assert.equal(wrong.headers.allow, "GET");
  const read = await get("/setup");
  refusal(read, 405, "method_not_allowed", "GET is not a method of /v2/setup");
  assert.equal(read.headers.allow, "POST");
  refusal(await get("/setup/import", { origin: undefined }), 403, "forbidden", "this read must come from this server's page");
  for (const path of ["/setup", "/auth/sign-in", "/auth/sign-out", "/auth/sign-out-everywhere"]) {
    refusal(await post(path, {}, { origin: undefined }), 403, "forbidden", "this write must come from this server's page");
    refusal(await post(path, {}, { "content-type": "text/plain" }), 415, "unsupported_media_type", "the body must be application/json");
  }
  const message = "The body keeps no field typo.";
  refusal(await post("/setup", { typo: true, password: "short" }), 422, "input_invalid", message, {
    fields: [
      { field: "typo", reason: "not_allowed", message },
      { field: "password", reason: "invalid", message: "password is 12 characters or more" },
    ],
  });
  refusal(await post("/auth/sign-in", { password: "short" }), 403, "forbidden",
    "this server has no password yet: set it on the setup page");
});

test("setup code expiry and session facts are read afresh for each server", async (t) => {
  const owner = await fixture(t);
  const other = await fixture(t, { accounts: false });
  const facts = { accounts: true, password_set: false, signed_in: false, secrets_writable: false, secrets_reason: "sign_in", setup_code: false };
  answer(await owner.get("/auth/session"), 200, facts);
  answer(await other.get("/auth/session"), 200, { accounts: false, secrets_writable: false, secrets_reason: "sign_in" });
  t.mock.method(Owner.prototype, "renewSetupCode", () => ({ printed: false, until: now + 60000 }));
  answer(await owner.post("/setup/code", {}, { origin: undefined }), 200, { printed: false, expires_at: "2026-12-01T00:01:00.000Z" });
  const made = await owner.post("/setup", { password });
  answer(made, 201, { signed_in: true });
  answer(await owner.get("/auth/session", { cookie: cookieOf(made) }), 200,
    { accounts: true, password_set: true, signed_in: true, secrets_writable: true });
  refusal(await owner.post("/setup/code"), 403, "forbidden", "this server has its owner: sign in");
  answer(await other.get("/auth/session"), 200, { accounts: false, secrets_writable: false, secrets_reason: "sign_in" });
});

function workers(t, trace) {
  const { Worker } = threads;
  const started = { plan: Promise.withResolvers(), import: Promise.withResolvers() };
  threads.Worker = class extends EventEmitter {
    constructor(file, options) {
      super();
      if (!String(file).endsWith("/import-worker.js")) return new Worker(file, options);
      const { task, projects } = options.workerData;
      trace.push([task, projects]);
      started[task].resolve(this);
    }
    finish(message) {
      this.emit("message", message);
      this.emit("exit", 0);
    }
    postMessage(message) {
      trace.push(message);
      this.finish({ stopped: true });
    }
    terminate() { this.emit("exit", 1); }
  };
  syncBuiltinESMExports();
  t.after(() => { threads.Worker = Worker; syncBuiltinESMExports(); });
  return started;
}

const project = "imp-" + "a".repeat(32);
const next = "imp-" + "b".repeat(32);

test("a pending setup count becomes the completed offer without starting a second count", async (t) => {
  const trace = [];
  const started = workers(t, trace);
  const { get } = await fixture(t);
  const count = () => get("/setup/import", { origin: undefined, "sec-fetch-site": "same-origin" });
  answer(await count(), 202, { counting: true });
  answer(await count(), 202, { counting: true });
  const candidates = [{ id: project, name: "Example", sessions: 2 }];
  (await started.plan.promise).finish({ projects: 1, sessions: 2, candidates });
  answer(await count(), 200, { projects: 1, sessions: 2, candidates });
  assert.deepEqual(trace, [["plan", undefined]]);
});

test("a failed setup count answers with null totals and stays failed", async (t) => {
  const trace = [];
  const started = workers(t, trace);
  const { get } = await fixture(t);
  answer(await get("/setup/import"), 202, { counting: true });
  (await started.plan.promise).emit("exit", 1);
  answer(await get("/setup/import"), 200, { projects: null, sessions: null });
  answer(await get("/setup/import"), 200, { projects: null, sessions: null });
  assert.deepEqual(trace, [["plan", undefined]]);
});

test("setup waits for the owner, stops the count, and answers while import is running", async (t) => {
  const trace = [];
  const started = workers(t, trace);
  const { get, post } = await fixture(t);
  answer(await get("/setup/import"), 202, { counting: true });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const setFirst = Owner.prototype.setFirst;
  t.mock.method(Owner.prototype, "setFirst", async function (...args) {
    entered.resolve();
    await release.promise;
    const result = await setFirst.apply(this, args);
    trace.push("set");
    return result;
  });
  t.mock.method(OpenViewers.prototype, "recheck", () => trace.push("recheck"));
  const session = Owner.prototype.session;
  t.mock.method(Owner.prototype, "session", function () {
    trace.push("session");
    return session.call(this);
  });
  const posted = post("/setup", { password, import: [next, project, next] });
  try {
    assert.equal(await Promise.race([entered.promise, posted]), undefined);
    assert.deepEqual(trace, [["plan", undefined]]);
  } finally {
    release.resolve();
  }
  const worker = await started.import.promise;
  try {
    assert.deepEqual(trace, [["plan", undefined], "set", "recheck", "stop", "session", ["import", [next, project]]]);
    const reply = await posted;
    answer(reply, 201, { signed_in: true, importing: true });
    answer(await get("/setup/import", { cookie: cookieOf(reply) }), 200, { state: "running" });
    refusal(await get("/setup/import"), 404, "not_found", "no route /v2/setup/import");
  } finally {
    worker.finish({ took: { agents: ["example"], runs: 2, skipped: 0 } });
    await posted;
  }
});

test("sign-in checks the body before taking a place and always releases it", async (t) => {
  const { post, messages } = await fixture(t);
  answer(await post("/setup", { password }), 201, { signed_in: true });
  const trace = [];
  t.mock.method(SignInLimit.prototype, "allow", function () {
    assert.ok(this instanceof SignInLimit);
    trace.push("allow");
    return { ok: true, done(wrong) { trace.push(["done", wrong]); } };
  });
  let stopped = false;
  t.mock.method(Owner.prototype, "check", async function () {
    assert.ok(this instanceof Owner);
    if (stopped) throw new ApiError("forbidden", "Fixture stopped.");
    trace.push("check");
    return false;
  });
  const message = "password is text, at most 1024 bytes";
  refusal(await post("/auth/sign-in", {}), 422, "input_invalid", message,
    { fields: [{ field: "password", reason: "missing", message }] });
  assert.deepEqual(trace, []);
  refusal(await post("/auth/sign-in", { password }), 401, "unauthenticated", "that is not the password");
  assert.deepEqual(trace, ["allow", "check", ["done", true]]);
  assert.ok(messages.some((line) => line.includes("wrong_password")));
  stopped = true;
  refusal(await post("/auth/sign-in", { password }), 403, "forbidden", "Fixture stopped.");
  assert.deepEqual(trace.slice(3), ["allow", ["done", false]]);
});

test("a busy sign-in rounds up both the response and the retry header", async (t) => {
  const { post } = await fixture(t);
  answer(await post("/setup", { password }), 201, { signed_in: true });
  t.mock.method(SignInLimit.prototype, "allow", () => ({ ok: false, by: "address", retryAfterMs: 1001 }));
  const reply = await post("/auth/sign-in", { password });
  refusal(reply, 429, "rate_limited", "too many sign-ins from this address; try again in 2 s", { retry_after_ms: 1001 });
  assert.equal(reply.headers["retry-after"], "2");
});

test("the two sign-outs keep their own effects, recheck order and cookie lists", async (t) => {
  const { get, post, port } = await fixture(t);
  const made = await post("/setup", { password });
  answer(made, 201, { signed_in: true });
  const other = await post("/auth/sign-in", { password });
  answer(other, 200, { signed_in: true });
  const suffix = "; HttpOnly; SameSite=Strict; Path=/; Max-Age=";
  for (const reply of [made, other]) {
    assert.equal(reply.headers["set-cookie"].length, 1);
    assert.ok(reply.headers["set-cookie"][0].endsWith(suffix + "2592000"));
  }
  const trace = [];
  for (const [receiver, name] of [[Owner, "revoke"], [Owner, "signOutEverywhere"], [OpenViewers, "recheck"]]) {
    const original = receiver.prototype[name];
    t.mock.method(receiver.prototype, name, function (...args) {
      trace.push(name);
      return original.apply(this, args);
    });
  }
  const signedOut = { accounts: true, password_set: true, signed_in: false, secrets_writable: false, secrets_reason: "sign_in" };
  const signedIn = { accounts: true, password_set: true, signed_in: true, secrets_writable: true };
  const clear = (p) => `agentrun-${p}-session=${suffix}0`;
  const secondPort = port === 7340 ? 7341 : 7340;
  const first = cookieOf(made);
  const also = first.replace(`-${port}-`, `-${secondPort}-`);
  const one = await post("/auth/sign-out", {}, { cookie: also + "; " + first });
  answer(one, 200, { signed_out: true });
  assert.deepEqual(one.headers["set-cookie"], [clear(port), clear(secondPort)]);
  assert.deepEqual(trace, ["revoke", "revoke", "recheck"]);
  answer(await get("/auth/session", { cookie: first }), 200, signedOut);
  answer(await get("/auth/session", { cookie: cookieOf(other) }), 200, signedIn);
  const all = await post("/auth/sign-out-everywhere", {}, { cookie: cookieOf(other) });
  answer(all, 200, { signed_out: true });
  assert.deepEqual(all.headers["set-cookie"], [clear(port)]);
  assert.deepEqual(trace.slice(3), ["signOutEverywhere", "recheck"]);
  answer(await get("/auth/session", { cookie: cookieOf(other) }), 200, signedOut);
  for (const path of ["/auth/sign-out", "/auth/sign-out-everywhere"]) {
    refusal(await post(path, {}), 401, "unauthenticated", "this browser is not signed in");
  }
});
