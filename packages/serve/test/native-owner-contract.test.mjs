import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Server } from "node:http";
import { test } from "node:test";
import { createAgent } from "../dist/agents-store.js";
import { ApiError } from "../dist/errors.js";
import { RemoteConnectors } from "../dist/native/remote.js";
import { LocalSources } from "../dist/source-sync/local.js";
import { SourceSync } from "../dist/source-sync/registry.js";
import { openStore } from "../dist/store/index.js";
import { isolatedNativeFixtures } from "./native-fixtures/setup.mjs";
import { agent, call, serve, withEnv } from "./support.mjs";

const fixture = isolatedNativeFixtures();
const marker = "synthetic-native-owner-setting";
const hash = (text) => createHash("sha256").update(text).digest("hex");

async function setup(t, options = {}) {
  const { project, env } = await fixture(t);
  const vars = ["PATH", "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "NATIVE_TEST_LOG"];
  withEnv(t, { ...Object.fromEntries(vars.map((name) => [name, env[name]])), AGENTRUN_NATIVE_MARKER: marker });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, 6) });
  const logs = [];
  const server = await serve(t, { runner: false, log: (line) => logs.push(line), ...options });
  const clean = (value) => assert.ok(!JSON.stringify(value).includes(marker), "fixture value escaped");
  t.after(() => clean(logs));
  const ask = async (path, body, status, digest) => {
    const reply = await call(new URL(server.baseUrl).port, {
      method: body === undefined ? "GET" : "POST", path: "/v2" + path, body,
      headers: { authorization: "Bearer " + server.token, host: "127.0.0.1:7340", "x-request-id": "native-owner", "content-type": "application/json" },
    });
    clean([reply.text, reply.headers, reply.json?.warnings, logs]);
    assert.equal(reply.status, status);
    assert.equal(reply.headers["cache-control"], "no-store");
    if (digest) assert.equal(hash(reply.text), digest);
    return reply.json;
  };
  return { server, ask, input: { project, runtime: "codex", selector: { kind: "project" } } };
}

test("owner discovery and local native reads use the isolated project and its CLI", async (t) => {
  const { ask, input, server } = await setup(t);
  await ask("/native/discover", { ...input, runtime: "unknown" }, 422, "82e8a51c323702961df0c774cd6f23e8c9970b72f61761099cd1dae9929d4269");
  const found = await ask("/native/discover", input, 200);
  assert.ok(found.targets.some((one) => one.project === input.project));
  await server.api("POST", "/agents", agent("plain"));
  await ask("/agents/plain/native", undefined, 200, "2f5c34cd3eefd151455e9fc82dcea65fae459a58141e4b6dfb766f91e14af30f");
  await ask("/agents/plain/native/disconnect", {}, 404, "2090cdc24e026fbf048c143aa57c1d19e0752cfd12a070e65440719b03217257");
  const first = await ask("/native/connect", input, 200);
  const id = first.agent.agent_id;
  assert.deepEqual(Object.keys(first), ["agent", "native"]);
  const again = await ask("/native/connect", input, 200);
  assert.equal(again.agent.agent_id, id);
  const path = "/agents/" + id + "/native";
  assert.deepEqual((await ask(path, undefined, 200)).native, again.native);
  const verified = await ask(path + "/verify", {}, 200);
  assert.equal(verified.native.state, "ready");
  assert.equal((await ask(path + "/disconnect", {}, 200)).native.connected, false);
});

test("a later non-loopback bind refuses discovery and local verification", async (t) => {
  // Only the reported address changes. The fixture actually listens on loopback.
  const address = Server.prototype.address;
  const bound = t.mock.method(Server.prototype, "address", function () {
    const at = address.call(this);
    return at && typeof at === "object" ? { ...at, address: "192.0.2.1" } : at;
  });
  const { server, ask } = await setup(t);
  bound.mock.restore();
  await ask("/native/discover", "{", 403, "513b899b9b4944276b606d163a6a714ab6c2f3dca6e3dab760812e23b3aeeb19");
  assert.equal((await server.api("POST", "/agents", agent("plain"))).status, 201);
  await ask("/agents/plain/native/verify", {}, 403, "edb6c4b914845c62abb6d6c3fc61877441c751abe83ba8becc3ed928c7d22ecc");
});

test("capture precedes connect, the grants run in order and the sweep does not hold the reply", { timeout: 30_000 }, async (t) => {
  const steps = [];
  let refuse = true;
  const local = Promise.withResolvers(), sync = Promise.withResolvers(), sweep = Promise.withResolvers();
  const granting = Promise.withResolvers(), syncing = Promise.withResolvers();
  t.signal.addEventListener("abort", () => sweep.resolve(), { once: true });
  t.mock.method(LocalSources.prototype, "mayCapture", async () => {
    steps.push("capture");
    if (refuse) throw new ApiError("forbidden", "No local capture.");
  });
  t.mock.method(LocalSources.prototype, "grant", async (id, consent) => {
    steps.push(["local", id, consent]);
    granting.resolve(id);
    await local.promise;
  });
  t.mock.method(SourceSync.prototype, "grant", async (id) => {
    steps.push(["sync", id]);
    if (!steps.some((step) => step[0] === "local")) throw new Error("sync grant before local");
    syncing.resolve();
    await sync.promise;
  });
  t.mock.method(LocalSources.prototype, "publisher", () => ({
    tick: () => { steps.push("sweep"); return sweep.promise; },
  }));
  const { ask, input, server } = await setup(t);
  const consent = { enabled: true };
  const connect = (status) => ask("/native/connect", { ...input, source_sync: consent }, status);
  await connect(403);
  assert.deepEqual(steps, ["capture"]);
  assert.deepEqual(await server.store.agents.list({}), []);
  refuse = false;
  const reply = connect(200);
  try {
    const id = await Promise.race([granting.promise, reply]);
    assert.ok(await server.store.agents.get(id));
    assert.deepEqual(steps, ["capture", "capture", ["local", id, consent]]);
    local.resolve();
    await Promise.race([syncing.promise, reply]);
    assert.deepEqual(steps.at(-1), ["sync", id]);
    sync.resolve();
    assert.equal((await reply).agent.agent_id, id);
    assert.deepEqual(steps.slice(3), [["sync", id], "sweep"]);
  } finally {
    local.resolve();
    sync.resolve();
    sweep.resolve();
  }
});

test("remote verification uses the connector and disconnect stops at the first failure", async (t) => {
  const steps = [];
  let fail;
  function record(step) {
    steps.push(step);
    if (fail === step) throw new ApiError("forbidden", "Stopped at " + step);
  }
  t.mock.method(LocalSources.prototype, "revoke", async () => record("revoke"));
  t.mock.method(RemoteConnectors.prototype, "request", async (binding, type) => {
    record(type);
    return { target: { ...binding, version: "prepared" }, instructions: { text: "", files: [], truncated: false, codexConfigurationChecked: true } };
  });
  t.mock.method(RemoteConnectors.prototype, "disconnectTarget", async (binding) => {
    assert.equal(binding.connected, fail === "disconnect");
    record("disconnect");
  });
  const { ask, server } = await setup(t, {
    publicUrl: "https://example.invalid",
    openStore: async (options) => {
      const store = await openStore(options);
      const add = store.agents.addRevision.bind(store.agents);
      t.mock.method(store.agents, "addRevision", (row) => {
        record("update");
        return add(row);
      });
      return store;
    },
  });
  const native = {
    runtime: "codex", machine_id: "fixture-machine", project: "/fixture/project", selector: { kind: "project" },
    version: "fixture", model: null, fingerprint: "a".repeat(64), configuration: [], skills: [], mcp_servers: [],
    connected: true, state: "ready", issues: [], remote: { connector_id: "rc_" + "1".repeat(32), target_id: "fixture" },
    capabilities: { launch: true, learning: true, workflows: false, approval: "unavailable", usage: true },
  };
  await createAgent(server.store, { definition: {
    id: "remote", name: "Remote", instructions: "", harness: "codex", place: { mode: "runner" }, tools: [], learning: false, native,
  } });
  const path = "/agents/remote/native";
  const read = await ask(path, undefined, 200, "3ac233275d50424852c7161ed76138673148e155e03e48cfc8b6a3e03677b83f");
  assert.equal(read.native.remote.target_id, "fixture");
  await ask(path + "/verify", {}, 200, "99d9f909cc539bbb9f588cd529e69f3f9808c54022c03a91b569e4b95f4261f9");
  assert.deepEqual(steps, ["prepare", "update"]);
  const order = ["revoke", "update", "disconnect"];
  for (fail of [...order, undefined]) {
    steps.length = 0;
    const answer = await ask(path + "/disconnect", {}, fail ? 403 : 200);
    // A failed remote disconnect leaves the local update committed. Retrying it adds no revision.
    assert.deepEqual(steps, fail ? order.slice(0, order.indexOf(fail) + 1) : ["revoke", "disconnect"]);
    if (!fail) assert.equal(answer.native.connected, false);
  }
});
