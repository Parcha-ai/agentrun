// Fixed store rows and request metadata make complete response bytes comparable.
// Count reads on the server handle. The fixture's own handle seeds the rows.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { call, serve, withEnv } from "./support.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const tool = "mcp:fixture/lookup";
const inspect = "mcp:fixture/inspect";
const endpoint = "https://example.invalid/mcp";
const synthetic = "synthetic-agent-read-fixture";
const skills = { "cite/SKILL.md": "# Cite\n", "cite/data.txt": "a & b\n" };
const pinned = { fixture: { url: endpoint, tools: [{ name: "lookup", annotations: { readOnlyHint: true } }] } };
const revision = (id, body = {}) => ({ id, kind: "agentic", body: { instructions: "Answer.", tools: [], ...body } });

async function fixture(t, scoped = false) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, 1) });
  withEnv(t, { AGENTRUN_BOXES: "none", AGENTRUN_SEAL_KEY: Buffer.alloc(32, 31).toString("base64") },
    ["PARALLEL_API_KEY", "FIRECRAWL_API_KEY", "EXA_API_KEY"]);
  const reads = [], writes = [], logs = [];
  const token = "a".repeat(48);
  const server = await serve(t, {
    runner: false, log: (line) => logs.push(line),
    ...(scoped ? { apiOnly: true, tokens: [{ id: "scoped", token }], workspaceTokens: ["scoped"] } : {}),
    openStore: async (options) => {
      const db = await openStore(options);
      await db.mcp.put({ name: "fixture", url: endpoint, auth: "per_run", sealed: null,
        tools: [{ name: "lookup", annotations: { readOnlyHint: false } }, { name: "inspect", annotations: { readOnlyHint: true } }] });
      for (const method of ["get", "revision", "revisions", "workspace", "list"]) {
        const original = db.agents[method].bind(db.agents);
        t.mock.method(db.agents, method, (arg) => {
          reads.push(method === "list" ? "list" : method + " " + arg);
          return original(arg);
        });
      }
      for (const method of ["put", "create", "archive", "addRevision", "setCurrent", "pinOnce", "remove", "purge", "adoptWorkspace"]) {
        writes.push(t.mock.method(db.agents, method));
      }
      return db;
    },
  });
  const agents = server.store.agents;
  const create = (id, rev, workspace) => agents.create({ id, name: id, workspace }, rev);
  await create("alpha", { ...revision("a1"), skills, note: "original" }, "org:one");
  await agents.addRevision({ ...revision("a2", { tools: [tool, "web_search"], maxCostUsd: 0.125 }),
    mcpPin: pinned, agentId: "alpha", note: "selected" });
  await agents.addRevision({ ...revision("a3"), agentId: "alpha", advance: false, note: "draft" });
  await create("bravo", revision("b1", { tools: [tool, inspect] }), "org:two");
  await create("closed", revision("c1"), "org:one");
  await agents.archive("closed", true);
  await create("gone", revision("g1"), "org:one");
  await agents.archive("gone", true);
  await agents.purge("gone");

  async function read(path, status, digest, trace = [], etag) {
    reads.length = 0;
    const reply = await call(new URL(server.baseUrl).port, {
      path: "/v2/agents" + path,
      headers: {
        host: "127.0.0.1:7340", authorization: "Bearer " + (scoped ? token : server.token),
        "x-request-id": "agent-read", ...(scoped ? { "agentrun-workspace": "org:one" } : {}),
      },
    });
    assert.ok(!reply.text.includes(synthetic) && !reply.text.includes(endpoint));
    assert.ok(writes.every((writer) => writer.mock.callCount() === 0));
    assert.equal(reply.status, status, path);
    assert.equal(reply.headers.etag, etag, path);
    assert.deepEqual(reads, trace, path);
    // How its runs stand has rows of its own (agent-standing.test.mjs); none of these agents has a run. The rest is held byte for byte.
    assert.equal(sha(reply.text.replaceAll(NO_RUNS, "")), digest, path);
    return reply.json;
  }
  t.after(() => assert.ok(logs.every((line) => !line.includes(synthetic))));
  return { read, api: server.api };
}

const NO_RUNS = ',"asks":0,"waiting":0,"working":0,"queued":0,"last_at":null,"top":null';
const missing = "55e48f3f5451e67bc0bb74f1c6c711b599cf2da608e9720c34885ec6ca49a1fd";
const gone = "092be9fd17c70dec4f6a874a63d85e159e71ba41188c1deaa1b0305a06933e1c";
const original = "4f2274e3e1da458dc261433d9a017316a9256963cb67831c84cb30ade329fce7";
const entry = ["get alpha", "get alpha", "revisions alpha"];

test("agent pages and revision history preserve filter order, versions and read order", async (t) => {
  const { read } = await fixture(t);
  const limit = "a184e8a7411fd09d414f345e2c6d356a97886344bdeae6a602aaa667f64285ed";
  const cursor = "aeaefcb4cc5b90f9e24ef127be5ad4a1f0a43e0a33d0a23ba1a3a89ce4510c73";
  await read("?limit=0&cursor=eA&archived=bad", 400, limit);
  await read("?cursor=eA&archived=bad", 400, cursor);
  await read("?archived=bad", 400, "d2e1ed296913c2cd045c85a5b43756407614e3a4de3de7359f1fca17521e20e4");
  const list = ["list", "get alpha", "get bravo", "revisions alpha", "revisions bravo"];
  const page = await read("?limit=1", 200, "a496719378ce5ceb89d520ccf2c388db117a411e7831f77d254b31c130ea799d", list);
  assert.equal(page.next_cursor, "MQ");
  assert.deepEqual(page.agents.map((agent) => agent.agent_id), ["alpha"]);
  const next = await read(`?limit=1&cursor=${page.next_cursor}`, 200, "261bfee3f4d8548583abe3afd316f065ebc1a191352e8b383bb03968b2daf3a3", list);
  assert.deepEqual(next.agents.map((agent) => agent.agent_id), ["bravo"]);
  assert.equal(next.next_cursor, null);
  const archived = await read("?archived=true", 200, "5e5191428b41c27609feb3b17c753ca5b75c82dada33ee3d395c93f5ed9481a6",
    ["list", "get closed", "revisions closed"]);
  assert.deepEqual(archived.agents.map((agent) => agent.agent_id), ["closed"]);

  // The route checks existence before parsing a page. Purge precedes both.
  await read("/missing/revisions?limit=0", 404, missing, ["get missing", "get missing"]);
  await read("/gone/revisions?limit=0", 410, gone, ["get gone"]);
  await read("/alpha/revisions?limit=0&cursor=eA", 400, limit, entry);
  await read("/alpha/revisions?cursor=eA", 400, cursor, entry);
  const revisions = [...entry, "get alpha", "revisions alpha"];
  const history = await read("/alpha/revisions?limit=2", 200, "dceafe40f3205d068436b7e3b62f23fd4aae7c8a7a85a0b8a35840acd212ce4d", revisions);
  assert.deepEqual(history.revisions.map((r) => [r.revision, r.version, r.parent, r.current]),
    [["a3", 3, "a2", false], ["a2", 2, "a1", true]]);
  const last = await read(`/alpha/revisions?limit=2&cursor=${history.next_cursor}`, 200,
    "8b8ccfe62647e53b1575cbacf56ca24e7bd176fecb35eac413ca43a7e573921a", revisions);
  assert.deepEqual(last.revisions.map((r) => r.revision), ["a1"]);
  assert.equal(last.next_cursor, null);
});

test("revision skills read only the requested row and keep the two missing cases distinct", async (t) => {
  const { read } = await fixture(t);
  const absent = await read("/missing/revisions/a1/skills", 404, missing, ["get missing", "get missing"]);
  assert.equal(absent.error.message, "no agent missing");
  const lookup = (id) => ["get alpha", "get alpha", "revision " + id];
  for (const id of ["unknown", "b1"]) {
    const refused = await read(`/alpha/revisions/${id}/skills`, 404, "552ffb80df8bfd9e9c51cbdb69ad3ee0d606e2c270a803f7cf55c88cc420e902", lookup(id));
    assert.equal(refused.error.message, "no such revision for this agent");
  }
  const old = await read("/alpha/revisions/a1/skills", 200, original, lookup("a1"));
  assert.deepEqual(old, { revision: "a1", skills });
  const empty = await read("/alpha/revisions/a2/skills", 200, "ca6e50ff5df92012faf331aa53c4feff76c463813b27c274af428e3c0165c78f", lookup("a2"));
  assert.deepEqual(empty, { revision: "a2", skills: {} });
});

test("agent detail reads the pin or the saved listing, and refreshes tool settings and keys", async (t) => {
  const { read, api } = await fixture(t);
  const detail = [...entry, "workspace alpha"];
  const alpha = (digest) => read("/alpha", 200, digest, detail, '"a2"');
  const before = await alpha("c96137ac3b9bd143fe8fb3808d449cd5367fb6fa0971a0e1902855a152c8b024");
  assert.equal(before.definition.max_cost_usd, 0.125);
  assert.equal(before.tools.find((v) => v.name === tool).permission, "ask");

  // The same tool was read-only when alpha pinned it. The current listing
  // calls it a write. Only the agent without a pin uses that listing.
  const settings = { "mcp:fixture/*": { allow_reads: true }, web_search: { provider: "parallel" } };
  assert.equal((await api("PUT", "/settings/tools", settings)).status, 200);
  const selected = await alpha("11fa9100dcc2a5eea6313e758ea01247e1de03996a1149fc9d6d8aedcc9057a8");
  assert.equal(selected.tools.find((v) => v.name === tool).permission, "allow");
  // A run starts without a Parallel pick it has no key for, its launch saying why, so nothing refuses one: run_blockers
  // stays null, and the page reads why web_search does not run here from the tool's own resolution.
  assert.equal(selected.run_blockers, null);
  assert.equal(selected.tools.find((v) => v.name === "web_search").resolved, "unavailable: parallel picked, no PARALLEL_API_KEY");
  const live = await read("/bravo", 200, "d586572a911fd3ac8a14fdab9908e0daa600284dee8a8f7c7f107090fa790a41",
    ["get bravo", "get bravo", "revisions bravo"], '"b1"');
  assert.deepEqual(live.tools.map((v) => [v.name, v.permission]), [[tool, "ask"], [inspect, "allow"]]);

  // The faux server never calls the provider. Saving the fixture key replaces
  // the environment and recomposes capabilities on the same server.
  assert.equal((await api("PUT", "/settings/tool-keys/parallel", { values: { PARALLEL_API_KEY: synthetic } })).status, 204);
  const refreshed = await alpha("e0e29a9abb8526c3ac186c6f9d7dc2491897f16b18ab65bf021a7c91f4c906ee");
  assert.equal(refreshed.tools.find((v) => v.name === "web_search").resolved, "parallel");
  assert.equal(refreshed.run_blockers, null);
});

test("workspace checks precede agent reads and purge checks", async (t) => {
  const { read } = await fixture(t, true);
  const hidden = "e282deba4208a79c5ace05a111ebd3732d87c44c4dcb4595762f900f7c56c8d5";
  await read("/bravo", 404, hidden, ["workspace bravo"]);
  await read("/bravo/revisions?limit=0", 404, hidden, ["workspace bravo"]);
  await read("/gone/revisions/g1/skills", 410, gone, ["workspace gone", "get gone"]);
  await read("/alpha/revisions/a1/skills", 200, original, ["workspace alpha", "get alpha", "get alpha", "revision a1"]);
});
