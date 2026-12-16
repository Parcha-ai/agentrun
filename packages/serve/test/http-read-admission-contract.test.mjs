import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request, ServerResponse } from "node:http";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { LoopWatch } from "../dist/liveness.js";
import { DEFAULT_SHED, LoadShed } from "../dist/load-shed.js";
import { openStore } from "../dist/store/index.js";
import { call, clientOwnerSession, launchFor, serve, serverLog, withEnv } from "./support.mjs";

const bearer = (token) => ({ authorization: "Bearer " + token });
const caller = "/v2/caller";
const runs = "/v2/runs";
const person = { "agentrun-caller": "team:one" };
const light = runs + "?status=working&view=light";
const host = { kind: "host", key: "default", source: "host" };

// Record the arguments where the HTTP layer hands a read to the limiter. The limiter still owns
// its in-flight counts and the release function that the response is supposed to call.
function admissions(t) {
  const admit = LoadShed.prototype.admit;
  const seen = [];
  t.mock.method(LoadShed.prototype, "admit", function (lane, counted) {
    seen.push({ instance: this, lane, counted });
    return admit.call(this, lane, counted);
  });
  return seen;
}

async function start(t, options = {}) {
  const loopWatch = new LoopWatch({ now: () => 0 });
  const server = launchFor(await serve(t, { runner: false, loopWatch, shed: DEFAULT_SHED, ...options }));
  const send = (path, headers = bearer(server.token), method = "GET", body) => call(server.port, {
    method, path, headers: { "x-request-id": "read-1", ...headers }, body,
  });
  return { server, send };
}

for (const [kind, options] of [["owner", { accounts: true, openSetup: true }], ["console", {}]]) {
  test(kind + " session takes priority over the server token on a page read", async (t) => {
    const { server, send } = await start(t, options);
    const session = await clientOwnerSession(server);
    const seen = admissions(t);
    const page = await send(caller, session);
    assert.equal(page.text, '{"kind":"session","key":null,"workspace":null}');
    assert.equal((await send(caller)).status, 200);
    assert.deepEqual(seen.map(({ lane }) => lane), [
      { kind: "host", key: "session", source: "session" }, host,
    ]);
  });
}

test("a key made in the console uses its current ID in both the lane and caller view", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { server, send } = await start(t, { accounts: true, openSetup: true });
  const owner = await clientOwnerSession(server);
  const seen = admissions(t);
  for (const name of ["first", "second"]) {
    const reply = await send("/v2/settings/api-keys", {
      ...owner, "content-type": "application/json", "idempotency-key": "make-" + name,
    }, "POST", { name });
    assert.equal(reply.status, 201);
    const { id, api_key } = reply.json;
    const view = await send(caller, bearer(api_key));
    assert.equal(view.text, JSON.stringify({ kind: "workspace_key", key: { id, name }, workspace: null }));
    assert.deepEqual(seen.splice(0).map(({ lane }) => lane), [{ kind: "caller", key: "key " + id, source: "key" }]);
  }
});

test("workspace before person, person before sweep, with the token ID sampled on every read", async (t) => {
  const tokens = ["one", "two"].map((id) => ({ id, token: randomBytes(32).toString("hex") }));
  const { send } = await start(t, { apiOnly: true, tokens });
  const seen = admissions(t);
  for (const { id, token } of tokens) {
    const named = { ...bearer(token), ...person };
    const scoped = await send(caller, { ...named, "agentrun-workspace": "org:blue" });
    assert.equal(scoped.text, JSON.stringify({
      kind: "server_token", key: { id, name: id }, workspace: { id: "org:blue", name: "org:blue" },
    }));
    assert.equal((await send(light, named)).status, 200);
    assert.equal((await send(light, bearer(token))).status, 200);
    assert.equal((await send(runs, bearer(token))).status, 200);
    assert.deepEqual(seen.splice(0).map(({ lane }) => lane), [
      { kind: "caller", key: "workspace org:blue", source: "workspace" },
      { kind: "caller", key: "person " + id + " team:one", source: "person" },
      { kind: "sweep", key: id, source: "sweep" },
      { kind: "host", key: id, source: "host" },
    ]);
  }
});

test("only authenticated GET and HEAD reads enter, and only a waiting timeline is uncounted", async (t) => {
  const { server, send } = await start(t);
  const seen = admissions(t);
  assert.equal((await send(runs, {})).status, 401);
  assert.equal((await send("/v2/health")).status, 200);
  await send(runs + "/missing/cancel", bearer(server.token), "POST");
  assert.equal(seen.length, 0);
  const stream = { ...bearer(server.token), accept: "text/event-stream" };
  const timeline = runs + "/missing/timeline";
  for (const [path, headers, counted] of [
    [timeline, stream, false],
    [timeline + "?wait_ms=1", undefined, false],
    [timeline + "?wait_ms=0", undefined, true],
    [timeline, undefined, true],
    [runs + "/missing", stream, true],
    [runs + "?wait_ms=1", undefined, true],
    [caller + "?view=light", undefined, true],
  ]) {
    await send(path, headers);
    assert.deepEqual(seen.splice(0).map(({ lane, counted }) => [lane, counted]), [[host, counted]], path);
  }
  const head = await send(caller, undefined, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.text, "");
  assert.deepEqual(seen.map(({ lane, counted }) => [lane, counted]), [[host, true]]);
});

test("a route shares the outer read, but a tool's internal read gets its own admission", async (t) => {
  const { server, send } = await start(t);
  const seen = admissions(t);
  assert.equal((await send("/v2/computers/providers")).status, 200);
  assert.deepEqual(seen.map(({ lane }) => lane), [host]);
  const tool = await send("/v2/mcp", {
    ...bearer(server.token), "content-type": "application/json", accept: "application/json, text/event-stream",
  }, "POST", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "runs_get", arguments: { run_id: "run-missing" } },
  });
  assert.equal(tool.status, 200);
  assert.deepEqual(seen.map(({ lane }) => lane), [host, host]);
  assert.ok(seen[0].instance === seen[1].instance);
});

// Why a read was refused, the wait it names, why in words, and its status and code: the caller's own reads in flight
// are its doing (429), a server behind or full is not (503).
const refusals = [
  ["loop_behind", 10000, "this server is behind on its work", 503, "unavailable"],
  ["server_busy", 1000, "this server has as many reads under way as it takes", 503, "unavailable"],
  ["caller_busy", 1000, "this caller has as many reads under way as it takes", 429, "rate_limited"],
];

test("each refusal has the same wire envelope and stops before a run read or release", async (t) => {
  const lines = [];
  const log = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  const warning = (e) => lines.push(e.message);
  process.on("warning", warning);
  t.after(() => process.off("warning", warning));
  let reads = 0;
  const { server, send } = await start(t, {
    log: (line) => lines.push(line),
    openStore: async (options) => {
      const store = await openStore(options);
      const get = store.runs.get.bind(store.runs);
      store.runs.get = (id, ...rest) => {
        if (id === "run-refused") reads++;
        return get(id, ...rest);
      };
      return store;
    },
  });
  const privateCaller = "person:private-fixture";
  const clean = (text) => {
    assert.ok(!text.includes(server.token) && !text.includes(privateCaller), "private input in output");
  };
  const headers = { ...bearer(server.token), "agentrun-caller": privateCaller };
  const pending = [...refusals, refusals[0]];
  t.mock.method(LoadShed.prototype, "admit", () => {
    const [refused, retryAfterMs] = pending.shift();
    return { refused, retryAfterMs };
  });
  for (const [reason, ms, why, status, code] of refusals) {
    const reply = await send(runs + "/run-refused", headers);
    clean(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status);
    assert.equal(reply.headers["retry-after"], String(ms / 1000));
    assert.equal(reply.headers["cache-control"], "no-store");
    const message = why + "; nothing was read: try again in " + ms / 1000 + " s. Starting, messaging, stopping and cancelling a run are still served.";
    assert.equal(reply.text, JSON.stringify({ error: {
      code, message, retryable: true, request_id: "read-1", retry_after_ms: ms, details: { reason },
    } }));
  }
  const head = await send(runs + "/run-refused", headers, "HEAD");
  assert.equal(head.status, 503);
  assert.equal(head.headers["retry-after"], "10");
  assert.equal(head.text, "");
  assert.equal(reads, 0);
  assert.equal(pending.length, 0);
  clean(log.text() + lines.join("\n") + errors.mock.calls.map((c) => c.this.message).join("\n"));
});

test("closing an unanswered read releases only its server's lane and does so once", async (t) => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const shed = { ...DEFAULT_SHED, hostReads: 1 };
  const other = await start(t, { shed });
  const { server, send } = await start(t, {
    shed,
    openStore: async (options) => {
      const store = await openStore(options);
      const get = store.runs.get.bind(store.runs);
      store.runs.get = async (id, ...rest) => {
        if (id === "run-held") {
          entered.resolve();
          await resume.promise;
        }
        return get(id, ...rest);
      };
      return store;
    },
  });
  const admit = LoadShed.prototype.admit;
  const once = t.mock.method(ServerResponse.prototype, "once");
  const receivers = [];
  let release;
  let releases = 0;
  t.mock.method(LoadShed.prototype, "admit", function (lane, counted) {
    receivers.push(this);
    const verdict = admit.call(this, lane, counted);
    if (receivers.length !== 1) return verdict;
    release = () => {
      releases++;
      verdict.release();
      closed.resolve();
    };
    return { release };
  });
  const held = request({ host: "127.0.0.1", port: server.port, path: runs + "/run-held", headers: bearer(server.token) });
  held.on("error", entered.reject);
  held.on("response", (res) => {
    res.resume();
    entered.reject(new Error("held read answered before reaching the store"));
  });
  held.end();
  try {
    await entered.promise;
    const registration = once.mock.calls.filter(({ arguments: [, fn] }) => fn === release);
    assert.deepEqual(registration.map(({ arguments: [event] }) => event), ["close"]);
    assert.equal((await send(caller)).json.error.details.reason, "caller_busy");
    assert.equal((await other.send(caller)).status, 200);
    assert.ok(receivers[0] === receivers[1] && receivers[0] !== receivers[2]);
    assert.equal(releases, 0);
    held.destroy();
    await closed.promise;
    assert.equal((await send(caller)).status, 200);
    assert.equal(releases, 1);
  } finally {
    held.destroy();
    resume.resolve();
  }
});

test("a workspace's fifth read in flight is 429 with Retry-After, another workspace still reads, a full server is 503", async (t) => {
  const token = randomBytes(32).toString("hex");
  // Six reads in flight on the server, four of them a caller's.
  const { send } = await start(t, { apiOnly: true, tokens: [{ id: "grep", token }], shed: { ...DEFAULT_SHED, reads: 6 } });
  const of = (workspace) => ({ ...bearer(token), "agentrun-workspace": workspace });
  const seen = admissions(t);
  assert.equal((await send(caller, of("org:blue"))).status, 200);
  const shed = seen[0].instance;
  // Reads under way in a workspace, held in the server's own limiter as an unanswered read holds them.
  const held = [];
  const hold = (workspace) => {
    const verdict = shed.admit({ kind: "caller", key: "workspace " + workspace, source: "workspace" });
    assert.ok("release" in verdict, workspace);
    held.push(verdict.release);
  };
  t.after(() => held.forEach((release) => release()));
  for (let n = 0; n < 4; n++) hold("org:blue");

  const fifth = await send(runs + "/run-x", of("org:blue"));
  assert.equal(fifth.status, 429);
  assert.equal(fifth.headers["retry-after"], "1");
  assert.equal(fifth.json.error.code, "rate_limited");
  assert.equal(fifth.json.error.retryable, true);
  assert.equal(fifth.json.error.retry_after_ms, 1000);
  assert.deepEqual(fifth.json.error.details, { reason: "caller_busy" });

  assert.equal((await send(caller, of("org:green"))).status, 200, "another workspace's read is let in");

  hold("org:green");
  hold("org:green");
  for (const workspace of ["org:yellow", "org:blue"]) {
    const full = await send(runs + "/run-x", of(workspace));
    assert.equal(full.status, 503, workspace);
    assert.equal(full.headers["retry-after"], "1");
    assert.equal(full.json.error.code, "unavailable");
    assert.deepEqual(full.json.error.details, { reason: "server_busy" });
  }
  assert.ok(seen.every(({ instance }) => instance === shed), "one limiter");
});
