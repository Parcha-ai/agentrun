// Exercise the real HTTP dispatcher, including the two computer routes ahead of bearer auth.
// Stand in for the driver, provider calls and run answers, without a machine or an external provider.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { format } from "node:util";

// Wrap only the exports used by these requests. Keep the real attach lifecycle, settings
// dispatch, running list and store. Each file has its own test process.
const moduleOf = (source) => "data:text/javascript," + encodeURIComponent(source);
const registry = moduleOf("export const fixture = {}");
const { fixture } = await import(registry);
const wraps = new Map([
  ["computer-attach", ["createAttachRoutes", "(options) => Object.assign(real(options), fixture.attach)"]],
  ["routes/run-read", ["runReadRoutes", "(deps) => ({ ...real(deps), runRead: fixture.read })"]],
  ["computers", ["settingsComputerRoute", "(routes, name, request) => fixture.settings(real, routes, name, request)"]],
].map(([file, spec]) => [new URL("../dist/" + file + ".js", import.meta.url).href, spec]));
const dist = new URL("../dist/", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const wrap = wraps.get(resolved.url);
    if (!wrap || !context.parentURL?.startsWith(dist)) return resolved;
    const [name, make] = wrap;
    const from = JSON.stringify(resolved.url);
    return {
      shortCircuit: true,
      url: moduleOf([
        "export * from " + from,
        "import { " + name + " as real } from " + from,
        "import { fixture } from " + JSON.stringify(registry),
        "export const " + name + " = " + make,
      ].join("\n")),
    };
  },
});
const { call, clientOwnerSession, scratch, serve, serverLog, withEnv } = await import("./support.mjs");
const { ApiError } = await import("../dist/errors.js");
const { openStore } = await import("../dist/store/index.js");
hooks.deregister();

const issue = (code, message) => ({ error: { code, message, retryable: code === "unavailable", request_id: "computers" } });
const badBody = issue("bad_request", "the body is not JSON");
const providerKey = "stone-fruit-provider-fixture";
const machine = "orchard-machine-fixture";
const pairing = { id: "pair_one", code: "pear-pear", expires_at: "2026-09-03T10:00:00.000Z", runs_refused: null };
const paired = { computer: "cmp_one", token: "plum-driver-fixture", runs_refused: null };
const arch = "?arch=arm64";
const workspace = "org:mine";
const absent = "test/fixtures/missing-computerd";
const binary = "fixture\0build\n";

async function setup(t, { scoped = false, read } = {}) {
  const data = await scratch(t);
  const file = join(data, "fixture-daemon");
  await writeFile(file, binary);
  const trace = [], logs = [], signals = [];
  const stderr = serverLog(t);
  t.mock.method(console, "warn", (...args) => logs.push(format(...args)));
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (error) => logs.push(error.message);
  process.on("warning", warning);
  t.after(() => process.off("warning", warning));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  fixture.read = read;
  fixture.attach = {
    async createPairing() {
      trace.push("create");
      return pairing;
    },
    async pair(body, client) {
      trace.push(["pair", body.name, body.code === pairing.code, client]);
      return paired;
    },
    async daemon(header, requested) {
      trace.push(["daemon", requested]);
      if (header !== "Bearer " + machine) throw new ApiError("unauthenticated", "machine required");
      if (requested === "absent") return absent;
      if (requested !== "arm64") throw new ApiError("bad_request", "wrong architecture");
      return file;
    },
    async remove(id) {
      trace.push(["remove", id]);
    },
  };
  fixture.settings = (dispatch, routes, name, request) => {
    assert.equal(typeof routes.view, "function");
    trace.push([name, request.provider, request.scoped]);
    signals.push(request.signal);
    const fake = {
      view: async ({ scoped }) => ({ paired: scoped ? [] : ["mine"] }),
      saveKeys: async (id, body) => {
        if (id === "missing") return undefined;
        return { id, saved: body.FAUX_SANDBOX_KEY === providerKey };
      },
      test: async (id, signal) => ({ id, ok: signal === request.signal }),
      choices: async (id, signal) => ({ id, choices: signal === request.signal ? [] : null }),
    };
    return dispatch(fake, name, request);
  };
  let store;
  const server = await serve(t, {
    data, runner: false, apiOnly: scoped, accounts: !scoped, openSetup: !scoped,
    openStore: async (config) => (store = await openStore(config)),
    log: (line) => {
      logs.push(line);
      if (line.includes("event=boxes ")) trace.push("reread");
    },
  });
  const owner = scoped ? undefined : await clientOwnerSession(server);
  trace.length = 0;
  const write = ServerResponse.prototype.writeHead;
  t.mock.method(ServerResponse.prototype, "writeHead", function (status, ...args) {
    trace.push(status);
    return write.call(this, status, ...args);
  });
  function clean(value) {
    const text = JSON.stringify(value);
    for (const secret of [server.token, providerKey, machine, pairing.code, paired.token]) {
      assert.ok(!text.includes(secret), "unexpected private value");
    }
  }
  t.after(() => {
    clean([stderr.text(), logs, errors.mock.calls.map((c) => c.this.message)]);
    delete fixture.attach;
    delete fixture.settings;
    delete fixture.read;
  });
  async function request(method, suffix, status, expected, { body, auth = "token", host, scope = scoped } = {}) {
    const headers = auth === "page" ? owner : auth === "anonymous" ? {} : { authorization: "Bearer " + (auth === "machine" ? machine : server.token) };
    const reply = await call(server.port, {
      method, path: "/v2/computers" + suffix, body,
      headers: {
        ...headers, "x-request-id": "computers", "content-type": "application/json",
        ...(scope ? { "agentrun-workspace": workspace } : {}), ...(host ? { host } : {}),
      },
    });
    clean(reply.headers);
    if (expected !== pairing && expected !== paired) clean(reply.text);
    assert.equal(reply.status, status, method + " " + suffix + " " + reply.json?.error?.code);
    assert.equal(reply.text, typeof expected === "string" ? expected : JSON.stringify(expected));
    assert.equal(reply.headers["x-request-id"], "computers");
    assert.equal(reply.headers["cache-control"], "no-store");
    if (suffix.startsWith("/daemon") && status === 200) {
      assert.equal(reply.headers["content-type"], "application/octet-stream");
      assert.equal(reply.headers["content-length"], String(Buffer.byteLength(binary)));
      assert.equal(reply.headers["x-content-type-options"], "nosniff");
    } else {
      assert.equal(reply.headers["content-type"], status === 204 ? undefined : "application/json");
    }
  }
  return { request, logs, trace, signals, store };
}

test("a driver pairs before the bearer check, while the owner creates and removes the pairing", async (t) => {
  const { request, trace } = await setup(t);
  const auth = "anonymous";
  await request("POST", "/pairings", 401, issue("unauthenticated", "this route needs Authorization: Bearer <the token in the data directory>"), { auth });
  await request("POST", "/pairings", 201, pairing, { auth: "page" });
  await request("POST", "/pair", 400, badBody, { auth, body: "{" });
  await request("POST", "/pair", 201, paired, { auth, body: { name: "bench", code: pairing.code } });
  await request("GET", "/attach", 400, issue("bad_request", "/v2/computers/attach is the attach WebSocket: a paired computer's driver dials it with Upgrade: websocket and its own token"));
  await request("DELETE", "/cmp_one", 204, "", { auth: "page" });
  assert.deepEqual(trace, [401, "create", 201, 400, ["pair", "bench", true, "127.0.0.1"], 201, 400, ["remove", "cmp_one"], 204]);
});

test("the daemon route sends the requested build and the same length on HEAD", async (t) => {
  const { request, trace } = await setup(t);
  const options = { auth: "machine" };
  await request("GET", "/daemon" + arch, 200, binary, options);
  await request("HEAD", "/daemon" + arch, 200, "", options);
  assert.deepEqual(trace, [["daemon", "arm64"], 200, ["daemon", "arm64"], 200]);
});

test("only a daemon 401 logs a machine-token refusal, with the route and no query", async (t) => {
  const { request, logs } = await setup(t);
  await request("GET", "/daemon" + arch, 401, issue("unauthenticated", "machine required"), { auth: "anonymous" });
  await request("GET", "/daemon?arch=other", 400, issue("bad_request", "wrong architecture"), { auth: "machine" });
  await request("GET", "/daemon?arch=absent", 503, issue("unavailable", "this server has no computerd build at " + absent + ": run pnpm --filter @parcha/agentrun-computer run build:daemon where it runs"), { auth: "machine" });
  const failed = logs.filter((line) => line.includes("reason=machine_token"));
  assert.equal(failed.length, 1);
  assert.match(failed[0], /event=auth_failed route=\/v2\/computers\/daemon reason=machine_token/);
});

test("the running list projects only visible computers, with the request origin and receipt bytes", async (t) => {
  const origin = "http://127.0.0.1:7428";
  const computer = { kind: "desktop", provider: "faux-desktop", state: "ready" };
  const views = {
    first: { run_id: "first", created_at: "2026-09-01", computer, cost: { learning_usd: 0 }, learning_receipt: null },
    latest: { run_id: "latest", created_at: "2026-09-02", computer, cost: { learning_usd: 0.125 }, learning_receipt: { cost_usd: 0.125 } },
    gone: { run_id: "gone", computer: { state: "ended" } },
  };
  const calls = [];
  const { request, store } = await setup(t, { scoped: true, read: async (id, from) => {
    calls.push([id, from]);
    return views[id];
  } });
  const filters = [];
  t.mock.method(store.runs, "list", async (filter) => {
    filters.push(filter);
    return filter.state === "running" ? Object.keys(views).concat(filter.workspace ? [] : ["other"]).map((id) => ({ id, revisionId: "desk" })) : [];
  });
  t.mock.method(store.agents, "revision", async () => ({ body: { computer } }));
  await request("GET", "/running", 200, { runs: [views.latest, views.first] }, { host: "127.0.0.1:7428" });
  assert.deepEqual(filters, ["queued", "running", "parked"].map((state) => ({ state, workspace })));
  assert.deepEqual(calls, Object.keys(views).map((id) => [id, origin]));
});

test("provider settings use a fresh close signal and parse a body only on save", async (t) => {
  const { request, trace, signals } = await setup(t);
  await request("GET", "", 200, { paired: ["mine"] });
  await request("POST", "/bench/test", 200, { id: "bench", ok: true }, { body: "{" });
  await request("GET", "/bench/choices", 200, { id: "bench", choices: [] });
  assert.deepEqual(trace, [
    ["listComputers", undefined, false], 200,
    ["testComputer", "bench", false], 200,
    ["listComputerChoices", "bench", false], 200,
  ]);
  assert.equal(new Set(signals).size, 3);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});

test("a scoped provider list omits the operator's paired computers", async (t) => {
  const { request, trace } = await setup(t, { scoped: true });
  await request("GET", "", 200, { paired: [] });
  assert.deepEqual(trace, [["listComputers", undefined, true], 200]);
});

test("key saves reread boxes before success or refusal, but a malformed body never starts a save", async (t) => {
  const { request, trace } = await setup(t);
  const auth = "page";
  const body = { FAUX_SANDBOX_KEY: providerKey };
  await request("PUT", "/bench/keys", 400, badBody, { auth, body: "{" });
  assert.deepEqual(trace.splice(0), [400]);
  await request("PUT", "/bench/keys", 200, { id: "bench", saved: true }, { auth, body });
  assert.deepEqual(trace.splice(0), [["saveComputerKeys", "bench", false], "reread", 200]);
  await request("PUT", "/missing/keys", 404, issue("not_found", 'this server has no computer provider "missing": GET /v2/computers lists them'), { auth, body });
  assert.deepEqual(trace, [["saveComputerKeys", "missing", false], "reread", 404]);
});
