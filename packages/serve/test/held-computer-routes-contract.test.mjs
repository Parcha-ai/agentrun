// HTTP contract for held computers. Exercise the real run lookup, cap, sizing and
// response writer. At the provider boundary record the calls instead of renting a machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { join } from "node:path";
import { format } from "node:util";
import { heldSupport, liveUsageReady } from "./held-usage-ready.mjs";

const moduleOf = (source) => "data:text/javascript," + encodeURIComponent(source);
const shared = moduleOf("export const fixture = {}");
const { fixture } = await import(shared);
const overrides = new Map([
  ["computers-held", ["execStarted", "waitForExit", "heldComputersRoute"]],
  ["computer-held-routes", ["heldRoute"]],
  ["in-process", ["inProcess"]],
  ["computer-ports", ["portRoute"]],
  ["computers-push", ["pushAnswer"]],
].map(([file, names]) => [new URL("../dist/" + file + ".js", import.meta.url).href, names]));
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const names = overrides.get(resolved.url);
    if (!names || context.parentURL?.startsWith("data:")) return resolved;
    const original = JSON.stringify(resolved.url);
    const url = moduleOf([
      "export * from " + original,
      "import * as real from " + original,
      "import { fixture } from " + JSON.stringify(shared),
      // Exercise the exact boundary with a small archive instead of allocating 256 MiB.
      names.includes("pushAnswer") ? "export const MAX_PUSH_BYTES = 8" : "",
      ...names.map((name) => `export const ${name} = (...args) => (fixture.${name} ?? real.${name})(...args)`),
    ].join("\n"));
    return { shortCircuit: true, url };
  },
});
const { serve, scratch, withEnv, answered } = await heldSupport();
const { claimSeam, tableNow } = await import("./computers-held-fixture.mjs");
const { Webhooks } = await import("../dist/webhooks.js");
hooks.deregister();

const base = "/v2/computers/held";
const held = base + "/sample";
const token = randomBytes(24).toString("hex");
const marker = "synthetic-port-value";
const epoch = 0x019000000000;
const labels = {
  "agentrun.mcp": "computer",
  "agentrun.computer.walk": "01900000-0000-7000-8000-000000000001",
  "agentrun.computer.max_seconds": "60",
  "agentrun.computer.sized": '{"cpus":3,"memory_gb":1.5,"disk_gb":8,"name":"small"}',
};
const snapshot = { run_id: "sample", labels, computer: { held: { agent: false } } };
const first = "org:first";
const second = "org:second";
const processAnswer = { ok: true, value: { id: "job", pid: 31 } };
const failure = (code, message, extra) => ({ error: { code, message, retryable: false, request_id: "held", ...extra } });
const absent = failure("not_found", "no held computer sample: its id is one POST /v2/computers/held answered");
const expired = failure("computer_not_live", "computer sample reached its limits.max_seconds of 60 s and is let go: GET /v2/computers/held/sample reads how it ended");

function clean(value) {
  const text = JSON.stringify(value);
  for (const secret of [marker, token]) assert.ok(!text.includes(secret), "private fixture in diagnostics or unrelated reply");
}

async function setup(t, options = {}) {
  const lines = [];
  const warn = (error) => lines.push(error.message);
  process.on("warning", warn);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  t.after(() => {
    process.off("warning", warn);
    for (const key of Object.keys(fixture)) delete fixture[key];
    clean(lines);
  });
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token }], workspaceTokens: ["v2"], log: (line) => lines.push(line), ...options });
  async function request(method, path, body, { workspace, key } = {}) {
    const headers = { authorization: "Bearer " + token, "x-request-id": "held" };
    if (workspace) headers["agentrun-workspace"] = workspace;
    if (key) headers["idempotency-key"] = key;
    if (body !== undefined) headers["content-type"] = Buffer.isBuffer(body) ? "application/x-tar" : "application/json";
    const res = await fetch(server.url + path, { method, headers, body: typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
    const text = await res.text();
    clean([...res.headers]);
    if (!path.endsWith("/ports") || !res.ok) clean(text);
    assert.equal(res.headers.get("x-request-id"), "held");
    return { status: res.status, text, cache: res.headers.get("cache-control") };
  }
  const post = (path, body, options) => request("POST", path, body, options);
  return { request, post, store: server.store };
}

function wire(answer, status, body, cache = "no-store") {
  assert.deepEqual(answer, { status, text: JSON.stringify(body), cache });
}

async function seed(store) {
  await store.agents.create({ id: "unit", name: "Unit" }, { id: "rev", kind: "agentic", body: { instructions: "Look." } });
  await store.runs.create({ id: "sample", agentId: "unit", revisionId: "rev" });
}

test("run lookup and harness precede parse, and only start checks the harness", async (t) => {
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "codex" });
  const { post, store } = await setup(t, { workspaceTokens: [], apiOnly: false });
  await seed(store);
  const seen = [];
  fixture.heldRoute = async (name, id, body, host, { context }) => {
    seen.push({ name, id, body, host, context });
    return { id, operation: name };
  };
  const run = "/v2/runs/sample";
  wire(await post(run + "/start", "{"), 409, failure("harness_not_allowed", "Harness pi is not offered on this server.", { details: { harness: "pi" } }));
  for (const [verb, name] of [["call", "callRunComputer"], ["release", "releaseRunComputer"]]) {
    wire(await post(run + "/computer/" + verb, { n: 1 }), 200, { id: "sample", operation: name });
  }
  process.env.AGENTRUN_SERVE_HARNESSES = "pi";
  wire(await post(run + "/start", {}), 200, { id: "sample", operation: "startRun" });
  assert.deepEqual(seen.map(({ name, body }) => [name, body]), [["callRunComputer", { n: 1 }], ["releaseRunComputer", { n: 1 }], ["startRun", {}]]);
  assert.ok(seen.every(({ host, context }) => host === seen[0].host && context === seen[0].context && context));
});

test("an ordinary run is not a held computer even with malformed input", async (t) => {
  const { post, store } = await setup(t, { workspaceTokens: [] });
  await seed(store);
  for (const suffix of ["ports", "call", "exec", "push"]) wire(await post(held + "/" + suffix, "{"), 404, absent);
  assert.deepEqual(await store.commands("sample", 0), []);
});

// The dispatch is a read as the current caller. Advance the clock inside that read.
async function computer(t, onRead = () => {}) {
  t.mock.timers.enable({ apis: ["Date"], now: epoch });
  const server = await setup(t);
  const calls = [];
  fixture.inProcess = (route, req, requestId, where) => {
    assert.equal(typeof route, "function");
    assert.equal(req.headers.authorization === "Bearer " + token, true);
    assert.deepEqual([req.headers["agentrun-workspace"], requestId, where], [first, "held", "request"]);
    return async (call) => {
      assert.deepEqual(call, { method: "GET", path: "/runs/sample" });
      await onRead();
      return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(snapshot)) };
    };
  };
  fixture.heldRoute = async (name, id, body) => {
    calls.push([name, id, body]);
    return processAnswer;
  };
  const send = (suffix, body) => server.post(held + "/" + suffix, body, { workspace: first });
  return { calls, send, store: server.store };
}

test("each specialized call samples time after lookup and refuses at equality before parse", async (t) => {
  let at;
  const { calls, send, store } = await computer(t, () => t.mock.timers.setTime(at));
  await seed(store);
  const before = await store.runs.get("sample");
  assert.ok(before);
  for (const suffix of ["ports", "call", "exec", "push"]) {
    at = epoch + 60_000;
    t.mock.timers.setTime(epoch);
    wire(await send(suffix, "{"), 409, expired);
    at++;
    wire(await send(suffix, "{"), 409, expired);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await store.commands("sample", 0), []);
  assert.deepEqual(await store.runs.get("sample"), before);
});

test("call and exec keep sizing, registration and the watcher in order", async (t) => {
  const { calls, send } = await computer(t);
  t.mock.method(Webhooks.prototype, "hears", (event) => event === "computer.process_exited");
  const events = [];
  let registered;
  fixture.execStarted = async (deps, run, id) => {
    registered ??= deps;
    assert.equal(deps === registered, true);
    events.push(["register", run.run_id, id]);
    await Promise.resolve();
    events.push(["kept", id]);
  };
  fixture.waitForExit = async (deps, run, id) => {
    events.push(["watch", run.run_id, id, deps === registered]);
  };
  const argv = ["example"];
  const params = { argv, env: { AGENTRUN_CPUS: "2", KEEP: "yes" } };
  const env = { AGENTRUN_CPUS: "2", AGENTRUN_MEMORY_MB: "1536", AGENTRUN_DISK_GB: "8", AGENTRUN_SIZE: "small", OMP_NUM_THREADS: "3", KEEP: "yes" };
  wire(await send("call", { method: "process.start", params }), 200, processAnswer);
  wire(await send("exec", params), 200, { id: "sample", process_id: "job", pid: 31 });
  assert.deepEqual(calls, Array(2).fill(["callRunComputer", "sample", { method: "process.start", params: { argv, env } }]));
  assert.deepEqual(events, [
    ["register", "sample", "job"], ["kept", "job"],
    ["register", "sample", "job"], ["kept", "job"], ["watch", "sample", "job", true],
  ]);
});

test("push passes raw protocol answers, bytes and repeated query fields up to the limit", async (t) => {
  const { calls, send } = await computer(t);
  const archive = Buffer.from([0, 255, 2, 3, 4, 5, 6, 7]);
  fixture.pushAnswer = async (client, settings, id, bytes, query) => {
    assert.equal(typeof settings.get, "function");
    assert.equal(id, "sample");
    assert.deepEqual(bytes, archive);
    assert.deepEqual(query.getAll("path"), ["a/b", "c"]);
    return client.call("tar.push", { count: bytes.length });
  };
  wire(await send("push?path=a%2Fb&path=c", archive), 200, processAnswer);
  wire(await send("push", Buffer.alloc(9)), 413, failure("payload_too_large", "the body is over 8 bytes", { details: { limit: "max_body_bytes" } }));
  assert.deepEqual(calls, [["callRunComputer", "sample", { method: "tar.push", params: { count: 8 } }]]);
});

test("a provider's private port answer stays out of caches and diagnostics", async (t) => {
  const { send } = await computer(t);
  fixture.portRoute = async (store, id, runId, body) => {
    assert.equal(typeof store.commands, "function");
    assert.deepEqual([id, runId, body], ["sample", "sample", { port: 8123 }]);
    return { port: 8123, token: marker };
  };
  wire(await send("ports", { port: 8123 }), 200, { port: 8123, token: marker });
  wire(await send("ports", "{"), 400, failure("bad_request", "the body is not JSON"));
});

test("the eight other operations keep one dependency object, query, key and response headers", async (t) => {
  const { request } = await setup(t, { workspaceTokens: [] });
  let sharedDeps;
  fixture.heldComputersRoute = async (name, call, deps, { id, query, body, key, processId }) => {
    sharedDeps ??= deps;
    assert.equal(sharedDeps === deps && typeof deps.ready === "function", true);
    assert.equal(typeof call, "function");
    return { status: 201, body: { name, id, query: [...query], key, body, processId }, headers: { "cache-control": "private, no-store" } };
  };
  const ask = { kind: "desktop", hold_minutes: 5 };
  for (const [method, path, name, id = "", body, processId] of [
    ["GET", "/v2/computers/providers", "listComputerProviders"],
    ["POST", base, "startHeldComputer", undefined, ask],
    ["GET", base, "listHeldComputers"],
    ["GET", held, "getHeldComputer", "sample"],
    ["DELETE", held, "releaseHeldComputer", "sample"],
    ["GET", held + "/exec/task%252F3", "getHeldComputerExec", "sample", undefined, "task%2F3"],
    ["GET", "/v2/computers/volumes", "listComputerVolumes"],
    ["DELETE", "/v2/computers/volumes/cache", "deleteComputerVolume", "cache"],
  ]) {
    const key = method === "POST" ? "retry-held" : undefined;
    const answer = await request(method, path + "?a=1&a=2", body, { key });
    wire(answer, 201, { name, id, query: [["a", "1"], ["a", "2"]], key, body, processId }, "private, no-store");
  }
});

test("workspace calls and release reach only the claimed faux desktop", async (t) => {
  const seam = claimSeam(await scratch(t));
  const { request, post, store } = await setup(t, { runner: true, computerForClaim: seam.computerForClaim, mcpRouteTable: tableNow() });
  const start = await post(base, { kind: "desktop", hold_minutes: 5 }, { workspace: first });
  assert.equal(start.status, 201, start.text);
  const { id } = JSON.parse(start.text);
  const path = base + "/" + id;
  const body = { method: "exec.run", params: { argv: ["true"], timeoutMs: 5000 } };
  const rows = async () => (await store.commands(id, 0)).map((row) => row.kind);
  const before = await rows();
  const count = seam.boxes[0].calls.length;
  wire(await post(path + "/call", body, { workspace: second }), 404, failure("not_found", `no held computer ${id}: its id is one POST /v2/computers/held answered`));
  assert.deepEqual(await rows(), before);
  assert.equal(seam.boxes[0].calls.length, count);
  const ran = await post(path + "/call", body, { workspace: first });
  wire(ran, 200, { ok: true, value: { exitCode: 0, stdout: Buffer.from("ran true\n").toString("base64"), stderr: "", timedOut: false, truncated: false } });
  const volumes = await request("GET", "/v2/computers/volumes", undefined, { workspace: second });
  assert.deepEqual(JSON.parse(volumes.text).volumes, []);
  const released = await request("DELETE", path, undefined, { workspace: first });
  assert.equal(released.status, 200, released.text);
  assert.equal(JSON.parse(released.text).released, true);
  // Release also cancels a run if its runner hasn't ended it by the next read.
  const added = (await rows()).slice(before.length);
  assert.deepEqual(added.slice(0, 2), ["computer_call", "computer_release"]);
  assert.deepEqual(added.slice(2), added.length === 2 ? [] : ["cancel"]);
});

const { raw } = await import("./store-target.mjs");
const path = "/computers/held";
const key = { "idempotency-key": "capacity-retry" };
const plain = { kind: "desktop", hold_minutes: 5 };
const request = { ...plain, host_scope: { source: "example", kind: "held_computer", id: "opaque", version: "01" },
  features: { live_usage_v1: true } };
const enable = (t, on = true) => withEnv(t, { AGENTRUN_LIVE_USAGE_V1: on ? "1" : "0" }, ["AGENTRUN_LIVE_USAGE_V1"]);

// Once the first provider refuses capacity the next read can start the second.
// Exercise that transition and a keyed retry against an older persisted launch.
async function afterCapacity(t, body, damage) {
  const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
  const { api, store, data } = await serve(t, { computerForClaim: seam.computerForClaim, mcpRouteTable: tableNow() });
  const { body: { id } } = await answered(api("POST", path, { ...body, wait: false }, key), 202);
  while ((await store.runs.get(id)).endedAt === null) await new Promise(resolve => setTimeout(resolve, 50));
  // Model a retained run view. Without it the run reader needs the launch
  // itself to establish that this is an agentless walk and refuses it first.
  const view = await answered(api("GET", "/runs/" + id), 200);
  assert.equal(view.body.computer.held.agent, false);
  const { inProcess } = await import("../dist/in-process.js");
  fixture.inProcess = (...args) => {
    const call = inProcess(...args);
    return req => req.method === "GET" && req.path === "/runs/" + id
      ? Promise.resolve({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(view.body)), tooBig: false })
      : call(req);
  };
  t.after(() => { delete fixture.inProcess; });
  const db = await raw(join(data, "store.sqlite"));
  try {
    const launch = (await store.runs.launch(id)).body;
    if (damage === "missing") {
      assert.equal((await db.run("DELETE FROM run_launch WHERE run_id = ?", id)).changes, 1);
    } else {
      if (damage === "scope") {
        assert.ok(launch.held_usage_digest);
        delete launch.host_scope;
      } else {
        delete launch.place;
      }
      assert.equal((await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify(launch), id)).changes, 1);
    }
  } finally {
    await db.close();
  }
  return { id, api, seam };
}

for (const on of [false, true]) {
  for (const damage of ["missing", "older"]) {
    test(`legacy held fallback and keyed replay with ${damage} launch data, live usage ${on ? "on" : "off"}`, { timeout: 120_000 }, async t => {
      liveUsageReady(t);
      enable(t, on);
      const { id, api, seam } = await afterCapacity(t, plain, damage);
      await answered(api("GET", path + "/" + id), 202);
      const replay = await answered(api("POST", path, plain, key), 201);
      assert.equal(replay.headers.get("idempotent-replayed"), "true");
      assert.equal(replay.body.provider, "faux-desktop");
      assert.equal(replay.body.tried[0].run_id, id);
      assert.deepEqual(seam.opened, { "faux-desktop": 1 });
      await answered(api("GET", "/runs/" + replay.body.id + "/usage/live"), 404);
      await answered(api("DELETE", path + "/" + replay.body.id), 200);
    });
  }
}

test("a negotiated launch missing its scope cannot replay or fall back without its binding", { timeout: 120_000 }, async t => {
  liveUsageReady(t);
  enable(t);
  const { id, api, seam } = await afterCapacity(t, request, "scope");
  await answered(api("GET", path + "/" + id), 500);
  await answered(api("POST", path, { ...request, wait: false }, key), 500);
  assert.deepEqual(seam.opened, {});
});
