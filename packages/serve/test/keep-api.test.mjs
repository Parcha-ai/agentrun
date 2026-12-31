import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { serve, withEnv } from "./support.mjs";
import { started } from "./offload-support.mjs";

test("the run read, workspace list and End share run access and expose only public fields", async t => {
  withEnv(t, { AGENTRUN_KEEP: "1" });
  const token = randomBytes(32).toString("hex");
  const server = await serve(t, { apiOnly: true, tokens: [{ id: "scoped", token }], workspaceTokens: ["scoped"], runner: false });
  await started(server.store);
  const key = "offload_keep:run-1";
  const row = { id: "keep_" + "a".repeat(26), run: "run-1", workspace: "ws-1", state: "living", name: "demo", because: "Try it.", made_at: Date.now(), until: Date.now() + 60000, cpus: 2, memory_mb: 4096, usd_per_hour: "1", computer: "private", paid_to: Date.now() + 60000 };
  await server.store.settings.putIfAbsent(key, row);
  const request = async (path, ws = "ws-1", id) => {
    const res = await fetch(server.url + "/v2/" + path, { headers: { authorization: "Bearer " + token, "AgentRun-Workspace": ws, "content-type": "application/json" }, ...(id ? { method: "POST", body: JSON.stringify({ id }) } : {}) });
    return [res.status, await res.json()];
  };
  const [status, read] = await request("runs/run-1");
  assert.equal(status, 200);
  assert.equal(read.kept_computer.id, row.id);
  assert.equal(read.kept_computer.computer, undefined);
  const { cpus, memory_mb, usd_per_hour } = read.kept_computer;
  assert.deepEqual([cpus, memory_mb, usd_per_hour], [2, 4096, 1]);
  assert.deepEqual(await request("kept-computers"), [200, { kept_computers: [{ ...read.kept_computer, run_id: row.run }] }]);
  assert.deepEqual(await request("kept-computers", "other"), [200, { kept_computers: [] }]);
  assert.doesNotMatch(JSON.stringify(await request("runs")), /kept_computer/);
  const end = "runs/run-1/kept-computer/end";
  assert.equal((await request(end, "other", row.id))[0], 404);
  assert.equal((await request(end, "ws-1", "old"))[0], 409);
  for (let i = 0; i < 2; i++) {
    const [status, body] = await request(end, "ws-1", row.id);
    assert.equal(status, 202);
    assert.equal(body.state, "ending");
  }
});

async function completed(t) {
  const server = await serve(t, { runner: false });
  await started(server.store);
  const claim = await server.store.claim("run-1", "runner-test", { leaseMs: 60000 });
  await server.store.runs.update(claim, { state: "ended", metrics: { path: "agent" } });
  const until = Date.now() + 600000;
  await server.store.settings.putIfAbsent("offload_keep:run-1", {
    id: "keep_" + "b".repeat(26), run: "run-1", name: "preview", because: "Test the page.", workspace: "ws-1",
    made_at: Date.now(), state: "living", latest: until, paid_to: until, until, computer: "second", provider: "modal",
  });
  return server;
}

test("a server restart keeps a completed run's computer and MCP reads omit it", async t => {
  const first = await completed(t);
  await first.stop();
  const server = await serve(t, { runner: false, data: first.data });
  const path = "/runs/run-1";
  assert.equal((await server.api("GET", path)).body.kept_computer.name, "preview");
  const response = await fetch(server.baseUrl + "/mcp", { method: "POST",
    headers: { authorization: "Bearer " + server.token, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "runs_get", arguments: { run_id: "run-1" } } }) });
  const result = (await response.json()).result;
  assert.equal(result.structuredContent.run_id, "run-1");
  assert.doesNotMatch(JSON.stringify(result), /kept_computer/);
  assert.equal((await server.api("POST", path + "/archive")).status, 200);
  assert.equal((await server.api("GET", path)).body.kept_computer.state, "ending");
});

for (const path of ["/runs/run-1", "/agents/agent-1"]) test("purge blanks the kept words and leaves deletion proof pending for " + path, async t => {
  const server = await completed(t);
  assert.equal((await server.api("POST", path + "/archive")).status, 200);
  const row = () => server.store.settings.get("offload_keep:run-1");
  assert.equal((await row()).why, path.startsWith("/agents") ? undefined : "archived");
  assert.equal((await server.api("DELETE", path)).status, 204);
  const left = await row();
  assert.deepEqual([left.name, left.because, left.state, left.computer], ["", "", "ending", "second"]);
});

test("explicit teardown ends even a reservation whose create was never issued", async t => {
  const server = await serve(t, { runner: false });
  await started(server.store);
  const key = "offload_keep:run-1";
  const until = Date.now() + 600000;
  await server.store.settings.putIfAbsent(key, { id: "keep_x", run: "run-1", state: "making", made_at: Date.now(), latest: until, paid_to: until, until });
  await server.close({ teardown: true });
  assert.equal((await server.store.settings.get(key)).state, "ended");
});

test("only the host can extend the current computer, forward up to one day", async t => {
  const { store, api } = await completed(t);
  const key = "offload_keep:run-1";
  const row = await store.settings.get(key);
  const until = row.until + 60000;
  const extend = (at, id = row.id, headers) => api("POST", "/runs/run-1/kept-computer/until", { id, until: at }, headers);
  assert.equal((await extend(until, row.id, { "AgentRun-Caller": "user:test" })).status, 403);
  assert.equal((await extend(until, "stale")).status, 409);
  const first = await extend(until);
  assert.equal(first.status, 200);
  assert.equal(first.body.until, until);
  assert.equal(first.body.usd_per_hour, null);
  assert.deepEqual((await extend(row.until)).body, first.body);
  assert.equal((await extend(until + 86400000)).body.until, row.made_at + 86400000);
  await api("POST", "/runs/run-1/kept-computer/end", { id: row.id });
  assert.equal((await extend(until)).status, 409);
  const ending = await store.settings.get(key);
  await store.settings.replaceIf(key, ending, { ...ending, state: "ended" });
  assert.equal((await extend(until)).status, 409);
});

for (const mode of ["off", "absent", "failed"]) test("a run without a readable kept computer is unchanged, " + mode, async t => {
  withEnv(t, { AGENTRUN_KEEP: mode === "off" ? "0" : "1" });
  const { openSqliteStore } = await import("../dist/store/index.js");
  const lines = [];
  let reads = 0;
  const server = await serve(t, { runner: false, log: line => lines.push(line), openStore: async opts => {
    const store = await openSqliteStore(opts);
    const get = store.settings.get.bind(store.settings);
    store.settings.get = async key => {
      if (key === "offload_keep:run-1") {
        reads++;
        if (mode === "failed") throw Error("unavailable");
      }
      return get(key);
    };
    return store;
  } });
  await started(server.store);
  const result = await server.api("GET", "/runs/run-1");
  assert.equal(result.status, 200);
  assert.equal("kept_computer" in result.body, false);
  assert.equal(reads, mode === "off" ? 0 : 1);
  assert.equal(lines.filter(line => line.includes("kept computer")).length, mode === "failed" ? 1 : 0);
});
