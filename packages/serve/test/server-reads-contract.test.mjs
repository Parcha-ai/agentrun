import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { shadowRunId } from "../dist/learn/audit.js";
import { openStore } from "../dist/store/index.js";
import { STORE_FILE } from "../dist/store/sqlite/store.js";
import { seedRuns } from "./store-helpers.mjs";
import { call, cookieOf, scratch, serve, serverLog, withEnv } from "./support.mjs";

const now = Date.UTC(2026, 6, 6, 12);
const privateText = "reporting-fixture-private";
const hash = (text) => createHash("sha256").update(text).digest("hex");

async function reporting(t, options = {}) {
  withEnv(t, { TZ: "UTC" });
  t.mock.timers.enable({ apis: ["Date"], now });
  const log = serverLog(t);
  const home = await scratch(t);
  const server = await serve(t, { runner: false, sessionsHome: { home, temp: home }, ...options });
  const clean = (text) => {
    for (const value of [privateText, server.token, home]) assert.ok(!text.includes(value), "private fixture value escaped");
  };
  t.after(() => clean(log.text()));

  // Raw HTTP over a fixed Host and request id. The hashes include field order and refusal words.
  async function read(path, status, digest, { body, headers } = {}) {
    const reply = await call(server.port, {
      path: "/v2" + path,
      method: body === undefined ? "GET" : "POST",
      headers: {
        host: "127.0.0.1:7340",
        "x-request-id": "reporting-1",
        authorization: "Bearer " + server.token,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body,
    });
    clean(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status, path);
    assert.equal(hash(reply.text), digest);
    if (status === 200 && path.includes("/fal/")) assert.equal(reply.headers["cache-control"], "no-store");
    return reply.json;
  }
  return { read, server, home };
}

test("capacity validates before reading and counts held work even for a runner that left", async (t) => {
  const windows = [];
  const { read } = await reporting(t, {
    openStore: async (options) => {
      const store = await openStore(options);
      t.mock.method(store.runners, "capacity", async (ms) => {
        windows.push(ms);
        return { at: now, queued: 2, handBacks: 1, held: new Map([["active", 2], ["gone", 1]]) };
      });
      t.mock.method(store.runners, "live", async () => [
        { runner: "active", version: "1", seenAt: now, slots: 3, refused: null },
        { runner: "refused", version: "2", seenAt: now, slots: 5, refused: privateText },
      ]);
      return store;
    },
  });
  assert.equal((await read("/stats", 200, "0adf64191e21fd767781a447db998f088269fb902951dee1f344ded2c10dd334")).cost.usd, null);
  await read("/capacity?window=0", 400, "edb5671ce0b8257c4c6564056839cfca32d649cb7d035ca7bc1ed7dfb5c72568");
  await read("/capacity?window=90000", 400, "d2a66c15b9c7e6e322e1dc948a675043b1e7a3083f4a648743f605b8332e757b");
  assert.deepEqual(windows, []);
  const result = await read("/capacity?window=7", 200, "b4bc71c625ef8264117f24d1cf961f0d54b3be4c6ee9b61d9524e236ce0ebfc1");
  assert.deepEqual(windows, [420000]);
  assert.deepEqual(result.runs, { queued: 2, executing: 3 });
  assert.equal(result.free_slots, 1);
});

test("Wrapped checks the live console key count and loopback Host before the year", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: Buffer.alloc(32, 38).toString("base64") });
  const { read, server } = await reporting(t, { accounts: true, openSetup: true, allowHosts: ["tunnel.example.test"] });
  const origin = "http://127.0.0.1:" + server.port;
  const headers = { "content-type": "application/json", origin };
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers, body: { password: privateText } });
  assert.equal(setup.status, 201);
  const page = { ...headers, cookie: cookieOf(setup) };
  const path = "/v2/settings/api-keys";
  const bad = "/wrapped?year=bad";
  await read(bad, 403, "3daa5e32f4d18c522d29e5ff42cd3ae2f1ee8f0e52c5aa181aa9020ef0157951", { headers: { host: "tunnel.example.test" } });
  await read(bad, 400, "0eaa79cac02cd2f656eafddd1f33fb42f4079ef924765da14c23254a10f6c049");
  await read("/wrapped?year=2027", 400, "ebc8025711778c077e1cc96d2fd45d0ce86b8abc0b27534f55265bfa6b233f35");
  const made = await call(server.port, { method: "POST", path, headers: page, body: { name: "app" } });
  assert.equal(made.status, 201);
  await read(bad, 403, "c382755b3bb31401ff364c39882fdfed171705a707fd967ce859d7cc804254ca");
  const revoked = await call(server.port, { method: "DELETE", path: path + "/" + made.json.id, headers: page });
  assert.equal(revoked.status, 204);
  await read(bad, 400, "0eaa79cac02cd2f656eafddd1f33fb42f4079ef924765da14c23254a10f6c049");
});

test("Wrapped keeps one read across retries and reports only imports in the year", { timeout: 120_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const row = { agent: "alpha", state: "completed", startedMs: now, endedMs: now + 1 };
  await seedRuns(data, [["alpha", "Alpha"]], [
    row, { ...row, source: "codex" }, { ...row, startedMs: Date.UTC(2025, 5), source: "claude-code" },
  ]);
  const { read, home } = await reporting(t, { data, wrappedWaitMs: 0 });
  const dir = join(home, ".claude", "projects", "-work-fixture");
  await mkdir(dir, { recursive: true });
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const entry = { sessionId, type: "user", timestamp: new Date(now).toISOString(), cwd: "/work/fixture", uuid: "u1", message: { role: "user", content: privateText } };
  await writeFile(join(dir, sessionId + ".jsonl"), JSON.stringify(entry) + "\n");

  // Hold delivery of the worker's exit. Both timeouts happen while that same answer is pending.
  const exit = Promise.withResolvers();
  const release = Promise.withResolvers();
  const workers = new Set();
  const once = Worker.prototype.once;
  t.mock.method(Worker.prototype, "once", function (event, listener) {
    if (event !== "exit") return once.call(this, event, listener);
    workers.add(this);
    return once.call(this, event, (code) => {
      exit.resolve();
      void release.promise.then(() => listener.call(this, code));
    });
  });
  const path = "/wrapped?year=2026";
  try {
    await read(path, 503, "a980b2013445c373bee2cd738168c3dbabdfcb52dcef9f6f353c9204e31097b7");
    await exit.promise;
    await read(path, 503, "a980b2013445c373bee2cd738168c3dbabdfcb52dcef9f6f353c9204e31097b7");
    assert.equal(workers.size, 1);
  } finally {
    release.resolve();
  }
  const answer = await read(path, 200, "6b23ccb711d5e6c732d2ab223c3782841ea4ce38680efab917a0de6b2832042d");
  assert.deepEqual(answer.imported, [{ source: "codex", runs: 1 }]);
  assert.equal(workers.size, 1);
});

test("stats distinguishes unknown cost from zero and filters learning independently of totals", async (t) => {
  const data = join(await scratch(t), "agents");
  const row = { agent: "alpha", state: "completed", startedMs: now, endedMs: now + 1 };
  await seedRuns(data, [["alpha", "Alpha"]], [
    { ...row, costUsd: 0 }, { ...row, startedMs: now + 1, costUsd: null },
    { agent: "alpha", state: "running", startedMs: now + 2 },
  ]);
  const db = new DatabaseSync(join(data, STORE_FILE));
  try {
    const proposal = { state: "merged", merged: "note", detail: privateText };
    db.prepare("INSERT INTO learning_proposals (run_id, round, agent_id, turn, proposal, created_at) VALUES (?, 1, ?, 1, ?, ?)")
      .run("run-0", "alpha", JSON.stringify(proposal), now + 1);
  } finally {
    db.close();
  }
  const { read } = await reporting(t, { data });
  await read("/stats?from=no&agent=!", 400, "0ea78ae06efdb54824da8c613bd869db31dc55e8ed01af23d5a020f9584e114b");
  const at = new Date(now).toISOString();
  const before = await read("/stats?to=" + at, 200, "1ecc757054a75677f4a215244c1fea53f7bc970370c29960562fb0e396d5f9d3");
  const since = await read("/stats?from=" + at, 200, "bc7ccaa06962b6eac88095891ff7750775461001b7ef63fe14aee92d697726a2");
  assert.equal(before.learning.runs, 0);
  assert.equal(since.learning.merged, 1);
  assert.equal(since.cost.usd, 0);
  assert.equal(since.cost.unknown_runs, 2);
  assert.deepEqual(before.runs, since.runs);
  const { active, needs_input, status_unknown } = since.runs;
  assert.equal(active + needs_input + status_unknown, 1);
  await read("/stats?from=" + at, 200, "bc7ccaa06962b6eac88095891ff7750775461001b7ef63fe14aee92d697726a2");
});

test("stats keeps a paid audit even when the audited run is unpriced", async (t) => {
  const data = join(await scratch(t), "agents");
  const row = { agent: "alpha", state: "completed", startedMs: now, endedMs: now + 1 };
  await seedRuns(data, [["alpha", "Alpha"]], [
    { ...row, id: "audited", costUsd: null },
    { ...row, id: shadowRunId("audited"), costUsd: 0.6 },
  ]);
  const { read } = await reporting(t, { data });
  const paid = await read("/stats", 200, "bbe435fa03e6a7eb94fe2b136eaff3160467de8d146089c378cfd54c02863e65");
  assert.equal(paid.cost.usd, 0.6);
  assert.equal(paid.cost.unknown_runs, 1);
});

test("prices reflect a change in this process between requests", async (t) => {
  const name = "AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA";
  withEnv(t, { [name]: "0.000014" }, Object.keys(process.env).filter((key) => /^AGENTRUN_(COMPUTE|BROWSER)_USD_/.test(key)));
  const { read } = await reporting(t);
  await read("/settings/prices", 200, "eecbfd9f12a1835a4dc3e988cfc6a43e499358977923fb1666a84c04ba519c38");
  process.env[name] = "0";
  await read("/settings/prices", 200, "503fe1523acf03a5ed85ac855c0997e46a59eaf54719e191cb463b1a1c3585f6");
});

// Record which close listener actually aborted each controller. Other HTTP cleanup listeners do not abort one.
function observeClose(t) {
  const closed = [];
  let target;
  for (const [name, prototype] of [["request", IncomingMessage.prototype], ["response", ServerResponse.prototype]]) {
    const emit = prototype.emit;
    t.mock.method(prototype, "emit", function (event, ...args) {
      if (event !== "close") return emit.call(this, event, ...args);
      target = name;
      try {
        return emit.call(this, event, ...args);
      } finally {
        target = undefined;
      }
    });
  }
  const abort = AbortController.prototype.abort;
  t.mock.method(AbortController.prototype, "abort", function (...args) {
    if (target) closed.push({ target, controller: this });
    return abort.apply(this, args);
  });
  return closed;
}

test("fal listing closes with the request and quotes with the response, with live prices and estimates", async (t) => {
  const model = "fal-ai/flux/schnell";
  const price = (usd) => JSON.stringify({ [model]: usd });
  withEnv(t, { AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: price(0.003) }, ["FAL_KEY", "AGENT_FAL_ESTIMATE"]);
  const docs = JSON.parse(await readFile(new URL("./fixtures/fal-openapi-worst.json", import.meta.url), "utf8"));
  const { read, server } = await reporting(t);
  const db = new DatabaseSync(join(server.data, STORE_FILE), { readOnly: true });
  t.after(() => db.close());
  const version = () => db.prepare("PRAGMA data_version").get().data_version;
  const before = version();
  const closed = observeClose(t);
  const models = [{ endpoint_id: model, metadata: { display_name: model, category: "text-to-image", kind: "inference" } }];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    calls.push(url.hostname);
    if (url.hostname === "api.fal.ai") return Response.json({ models, has_more: false });
    assert.equal(url.hostname, "fal.ai");
    return Response.json(docs[url.searchParams.get("endpoint_id")]);
  });
  const listing = "/settings/fal/models";
  const quote = "/fal/quote";
  await read(quote, 403, "6b9156348f3fe9222f882bad755967dbd8a219e5403fc1e27978a60e5d7d540d", { body: "bad", headers: { "AgentRun-Caller": "user:1" } });
  await read(quote, 400, "ab6c2d31e9e44451c7d7bf2f84602ac48225e3d967f757ed9b1c00aeaa3550d2", { body: "bad" });
  assert.deepEqual(calls, []);
  await read(listing, 200, "ba1091f806f5d7ce8664e47c09d89e93d2f22e8a777546482149474fae40dba1");
  process.env.AGENT_FAL_PRICES = price(0.005);
  const list = await read(listing, 200, "139a91434a4444bfa3cee2c42735789c13167bcaddb19937cefd826171ce1b60");
  assert.equal(list.models[0].price_usd, 0.005);
  assert.match(list.pricing, /a job without a quote runs at the charge the gateway states/);
  const flux = {
    endpoint: model, input: { prompt: privateText, image_size: "square_hd", num_images: 2 },
    price: { unit: "megapixels", unit_price: 0.003 },
  };
  const direct = await read(quote, 200, "9a55f763ffacae4c0e50dc454cc9a6215ea6859a102c49703fb697fef85f60f0", { body: flux });
  assert.equal(direct.usd, 0.006);
  const shots = {
    endpoint: "fal-ai/kling-video/v3/pro/text-to-video",
    input: { prompt: privateText, duration: "10", multi_prompt: [{ prompt: "a", duration: "5" }] },
    price: { unit: "seconds", unit_price: 0.14 },
  };
  const estimate = await read(quote, 200, "c33b4211fc592aaca93ea1d364b1e6f71ad59b92b6b54a5834d7142534d50d6a", { body: shots });
  assert.equal(estimate.usd, 2.52);
  process.env.AGENT_FAL_ESTIMATE = "off";
  const refused = await read(quote, 200, "8c741fd416bc8a57c3040901f693e65ecb170671019deca510ef3df72817f657", { body: shots });
  assert.match(refused.unpriceable, /multi_prompt/);
  assert.deepEqual(closed.map(({ target }) => target), ["request", "request", "response", "response", "response"]);
  assert.equal(version(), before, "listing and quoting wrote no rows");
  assert.equal(new Set(closed.map(({ controller }) => controller)).size, 5);
});
