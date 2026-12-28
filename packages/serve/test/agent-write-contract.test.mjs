// Compare complete HTTP bodies as well as the writes behind them. All fixtures
// use a private store, a fixed clock and a server without a runner.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { startServe } from "../dist/server.js";
import { openStore } from "../dist/store/index.js";
import { agent, call, FAUX, withEnv } from "./support.mjs";
import { fakeClock } from "./trigger-support.mjs";

const now = "2026-07-01T12:00:00Z";
const tag = (id) => '"' + id + '"';
const fixtureKey = "fixture-hook-value".repeat(3);

// Status, raw body SHA-256 and calls in order. The read of the upload keys
// is the last call on each DELETE, including refusals and retries.
const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const created = "70b236d35f0e6e8ce5d270230cf9c30c9489671632b707086692f87a8c45c472";
const expected = {
  create: [201, created, ["create"]],
  replay: [201, created, []],
  mismatch: [409, "3ddc70580bcd53121a08ba8857d731d49fa5cfea4b4f342f7a5962e08f970af0", []],
  stale: [412, "c486278bd786ae9d8d912cae1d48714f05fc8aedb1469ff62ecec27faa50e87d", []],
  missing: [412, "9c9eb06f9995295e283395aecf9015d49f3f0909754fc2c88fc45f1096428cdc", []],
  version: [422, "f956e4f077eae00ca20b813c846000e3dfe9eca85d47a6efd2197cca3b12bb75", []],
  edit: [200, "0570dea4e1bc5cf0bff292517d4146f8a75971ba4f1775e01f23b53fe3d56035", ["addRevision"]],
  foreign: [422, "e47c0a3b7fe6c91ce9d9e01915100afc41534271fb09065c4208c36bd37f27c0", []],
  restore: [200, "a27afb3a04fbf46c82a8e5cc336c0257c850941857517bf21d21c2b6a6050a4a", ["setCurrent"]],
  archive: [200, "f43373d10bdbf86dfbef424ce756b6f29018a914a67d7e7190d2b40f2d347631", ["archive true"]],
  off: [200, "d9ae6f707601c2aa6a9541a94a50885f8a68698c9d09d3b1754dbaaf3461742e", ["archive false"]],
  rearchive: [200, "92c93ff3f5cb7aa9b4d3c82184ebae116e80fbfe2b0cde09887f9ed01470cd1c", ["archive true"]],
  on: [200, "c4aaa889f897d2e9a329de5a3f927d0c30a90b8375de1b89bd0015bffe8432e4", ["archive false"]],
  active: [409, "8cf548196d48a9e28b133ff56cead84f3cbeee1612e50466307eaf4c4f82cd6b", ["keys"]],
  archiveLocal: [200, "260ec38ed85278c739ef65e1d6b7504600395b49b6869757a2132316bfaaad85", ["archive true"]],
  failure: [503, "e75fb7883ed5ecdc13b49968175ab75be36ca1746a5580778ee886bcb636f971", ["purge", "keys"]],
  retry: [204, empty, ["purge", "keys"]],
  again: [204, empty, ["keys"]],
  gone: [410, "a6ddddf08b8dee1d5561c1d3dc7ddcb34474ed08f42ec139ef6ca049cc3cf303", []],
  remove: [204, empty, ["archive true", "remove", "keys"]],
  absent: [404, "47b816021cb8785a080e172d7939df1396728a948959c39c1d74bf40be53805c", ["keys"]],
};

async function fixture(t, { interrupt = false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  withEnv(t, { AGENTRUN_BOXES: "none", AGENTRUN_SEAL_KEY: Buffer.alloc(32, 32).toString("base64") });
  const data = await mkdtemp(join(tmpdir(), "agent-w-"));
  const writes = [], logs = [];
  let store;
  const options = {
    data, port: 0, faux: FAUX, triggerClock: fakeClock(now), probeContainer: { where: "host" },
    log: (line) => logs.push(line),
    openStore: async (config) => {
      store = await openStore(config);
      function trace(owner, method, skip) {
        const original = owner[method].bind(owner);
        t.mock.method(owner, method, (...args) => {
          if (!skip?.()) writes.push(method === "archive" ? "archive " + args[1] : method);
          if (method === "purge" && interrupt) {
            interrupt = false;
            throw new ApiError("unavailable", "Fixture interrupted the purge.");
          }
          return original(...args);
        });
      }
      for (const method of ["create", "addRevision", "setCurrent", "archive", "remove", "purge"]) trace(store.agents, method);
      // Exclude background reads from the settings follower so its look cannot land in a write's trace.
      trace(store.importedTemplates, "keys", () => /settings-follow\.js\b/.test(new Error().stack ?? ""));
      return store;
    },
  };
  const server = await startServe(options);
  t.after(async () => {
    await server.close();
    await rm(data, { recursive: true, force: true });
    assert.ok(logs.every((line) => !line.includes(fixtureKey)));
  });
  async function send(method, path, body, headers = {}) {
    const reply = await call(server.port, { method, path: "/v2" + path, body, headers: {
      authorization: "Bearer " + server.token, host: "127.0.0.1:7340", "x-request-id": "agent-write",
      "content-type": "application/json", ...headers,
    } });
    assert.ok(!reply.text.includes(fixtureKey));
    return reply;
  }
  async function check(name, method, path, body, headers) {
    writes.length = 0;
    const reply = await send(method, "/agents" + path, body, headers);
    const [status, digest, calls] = expected[name];
    assert.equal(reply.status, status, name);
    assert.equal(reply.headers.etag, status === 200 || status === 201 ? tag(reply.json.revision) : undefined, name);
    assert.equal(reply.headers.location, status === 201 ? "/v2/agents/alpha" : undefined, name);
    if (status === 204) {
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.equal(reply.headers["x-content-type-options"], "nosniff");
    }
    assert.deepEqual(writes, calls, name);
    assert.equal(createHash("sha256").update(reply.text).digest("hex"), digest, name);
    return reply.json;
  }
  return { store, options, send, check };
}

test("create replay, edit preconditions and restore preserve the revision and cost limit", async (t) => {
  const { check, store } = await fixture(t);
  // Fix UUIDv7 tails only. The clock and counter still distinguish revisions.
  const random = crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto, "getRandomValues", (bytes) => bytes instanceof Uint8Array && bytes.length === 16 ? bytes.fill(32) : random(bytes));
  const key = { "idempotency-key": "create" };
  const body = agent("alpha", { max_cost_usd: 0.125 });
  const first = await check("create", "POST", "", body, key);
  assert.equal(first.definition.max_cost_usd, 0.125);
  assert.deepEqual(await check("replay", "POST", "", body, key), first);
  await check("mismatch", "POST", "", agent("beta"), key);
  const next = { ...body.definition, instructions: "Answer briefly.", version: 2 };
  const put = (name, value, match) => check(name, "PUT", "/alpha/definition", value, match && { "if-match": match });
  await put("stale", next, '"stale"');
  await put("missing", next);
  await put("version", { ...next, version: 1 }, tag(first.revision));
  const edited = await put("edit", next, tag(first.revision));
  assert.equal(edited.definition.version, 2);
  assert.equal(edited.definition.max_cost_usd, 0.125);
  await store.agents.create({ id: "other", name: "other" }, { id: "foreign", kind: "agentic", body: {} });
  await check("foreign", "POST", "/alpha/current", { revision: "foreign" });
  const restored = await check("restore", "POST", "/alpha/current", { revision: first.revision });
  assert.equal(restored.revision, first.revision);
  assert.equal((await store.agents.get("alpha")).currentRevision, first.revision);
});

test("unarchive reads the schedule policy again on the same instance", async (t) => {
  const { check, store, options } = await fixture(t);
  const id = "trg_000000000000000000000001";
  await store.agents.create({ id: "alpha", name: "alpha" }, { id: "r1", kind: "agentic", body: { tools: [] } });
  await store.triggers.create({ id, agentId: "alpha", name: "hourly", enabled: true,
    source: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" }, target: { kind: "start_run", agent_id: "alpha", input: { content: "Answer." } },
    nextAt: null, catchupWindowS: 0 });
  const off = [{ id, name: "hourly" }];
  assert.deepEqual((await check("archive", "POST", "/alpha/archive")).triggers_off, off);
  assert.deepEqual((await check("off", "POST", "/alpha/unarchive")).triggers_off, off);
  // Only the route sees this change. No hook is started or called.
  options.apiOnly = true;
  options.launchHook = { url: "https://example.invalid/hook", secret: fixtureKey };
  await check("rearchive", "POST", "/alpha/archive");
  assert.deepEqual((await check("on", "POST", "/alpha/unarchive")).triggers_off, []);
  assert.equal((await store.triggers.list("alpha"))[0].enabled, true);
});

test("DELETE cleans up after failure, retries once and distinguishes purge from removal", async (t) => {
  const { store, check, send } = await fixture(t, { interrupt: true });
  // A registered upload forces the finally block to read importedTemplates.keys
  // even when the purge fails. Keep it unrelated so every retry must check it.
  const content = "---\nname: draft\nversion: 1.0.0\ndescription: Answers questions.\nbudget: { per_run_usd: 1 }\ntools: []\n---\nAnswer.\n";
  assert.equal((await send("POST", "/templates/import", { files: [{ path: "agent.md", encoding: "utf8", content }] })).status, 201);
  await store.agents.create({ id: "local", name: "local" }, { id: "r1", kind: "agentic", body: { tools: [] } });
  await check("active", "DELETE", "/local");
  await check("archiveLocal", "POST", "/local/archive");
  await check("failure", "DELETE", "/local");
  assert.equal((await store.agents.get("local")).purgedAt, null);
  await check("retry", "DELETE", "/local");
  assert.ok((await store.agents.get("local")).purgedAt);
  await check("again", "DELETE", "/local");
  await check("gone", "POST", "/local/unarchive");
  await store.runs.createInline({
    agent: { id: "external", name: "owned", description: null, ref: "fixture:expert:1" },
    revision: { id: "r2", version: "1", kind: "agentic", body: { tools: [] }, skills: {} },
    run: { id: "run-a" }, launch: { body: { input: { content: "Answer." }, title: "Test", place: { mode: "runner" } } },
  });
  const claim = await store.claim("run-a", "runner-a", { leaseMs: 60000 });
  await store.runs.update(claim, { state: "ended" }, {});
  await check("remove", "DELETE", "/external");
  await check("absent", "DELETE", "/external");
});
