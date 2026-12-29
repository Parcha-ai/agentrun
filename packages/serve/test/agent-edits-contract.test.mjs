// Exercise the edit through HTTP and the same ports a package uses. Keep the
// revision store and its retry loop real, even when a listing is held.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Observe the existing boundaries without exposing test hooks on the server.
// The synthetic listing and placement use neither a provider nor a machine.
const moduleOf = (text) => "data:text/javascript," + encodeURIComponent(text);
const shared = moduleOf("export const watch = {}");
const { watch } = await import(shared);
const observers = new Map(Object.entries({
  "template-apply": "templateApply",
  "source-sync/skill-edits": "prepareProjectSkillEdit",
  "agent-delete": "agentWriteTurns",
  "workspace/index": "reconcileAgentComputer",
  "mcp-catalog": "mcpCatalog",
  place: "defaultPlaceOf",
}).map(([path, name]) => [new URL("../dist/" + path + ".js", import.meta.url).href, name]));
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const name = observers.get(resolved.url);
    if (!name || context.parentURL?.startsWith("data:")) return resolved;
    const url = moduleOf([
      "export * from " + JSON.stringify(resolved.url),
      "import { " + name + " as real } from " + JSON.stringify(resolved.url),
      "import { watch } from " + JSON.stringify(shared),
      "export const " + name + " = (...args) => watch." + name + "(real, ...args)",
    ].join("\n"));
    return { shortCircuit: true, url };
  },
});
const { createAgent, getAgent } = await import("../dist/agents-store.js");
const { ApiError } = await import("../dist/errors.js");
const { openStore } = await import("../dist/store/index.js");
const { agent, call, serve, serverLog, withEnv } = await import("./support.mjs");
hooks.deregister();

const clock = Date.UTC(2026, 6, 1, 12);
const tag = (id) => '"' + id + '"';
const tools = ["mcp:math/add"];
const listing = (price) => ({
  url: "https://math.example.test/mcp", prices: { add: price },
  tools: [{ name: "add", description: "Sum.", input_schema: { type: "object", properties: {} } }],
});

async function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: clock });
  const seal = randomBytes(32).toString("base64");
  withEnv(t, { AGENTRUN_SEAL_KEY: seal, AGENTRUN_BOXES: "none" });
  const lines = [], log = serverLog(t);
  const trace = [], source = {};
  let host, edits;
  watch.templateApply = (real, deps) => {
    edits = deps;
    return real(deps);
  };
  watch.prepareProjectSkillEdit = (real, ...args) => {
    const prepare = real(...args);
    return (...rows) => {
      trace.push("prepare");
      return prepare(...rows);
    };
  };
  watch.agentWriteTurns = (real, deps) => {
    // The first read is inside the acquired turn. A queued edit hasn't entered yet.
    const turns = real({
      ...deps,
      needAgent(id) {
        trace.push("enter " + id);
        return deps.needAgent(id);
      },
    });
    return {
      ...turns,
      agentWrite: (id, work) => turns.agentWrite(id, async () => {
        try { return await work(); } finally { trace.push("leave " + id); }
      }),
    };
  };
  watch.reconcileAgentComputer = (real, store, id, lookup) => {
    trace.push("reconcile " + id);
    return real(store, id, lookup);
  };
  watch.defaultPlaceOf = (real, ...args) => source.place ? source.place(...args) : real(...args);
  watch.mcpCatalog = (real, ...args) => ({
    ...real(...args),
    pinListingOf(name, signal, workspace) {
      trace.push(["list", name, workspace]);
      return source.list();
    },
  });
  const server = await serve(t, {
    runner: false, shed: false, log: (line) => lines.push(line), ...options,
    openStore: async (options) => (host = await openStore(options)),
  });
  const add = host.agents.addRevision;
  t.mock.method(host.agents, "addRevision", function (row) {
    trace.push("write " + row.agentId);
    return add.call(this, row);
  });
  const clean = (text) => assert.ok(!text.includes(seal) && !text.includes(server.token), "private value escaped");
  const message = ApiError.prototype.body;
  t.mock.method(ApiError.prototype, "body", function (id) {
    clean(this.message);
    return message.call(this, id);
  });
  t.after(() => clean(log.text() + lines.join("\n")));
  async function request(method, path, body, status, match) {
    const reply = await call(server.port, {
      method, path: "/v2" + path, body,
      headers: {
        authorization: "Bearer " + server.token, "content-type": "application/json",
        "x-request-id": "edit", host: "127.0.0.1:7340", "if-match": match,
      },
    });
    clean(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status, reply.json?.error?.message);
    if (method === "PUT" && status === 200) assert.equal(reply.headers.etag, tag(reply.json.revision));
    return reply;
  }
  const put = (body, status = 200, match) => request("PUT", "/agents/alpha/definition", body, status, match);
  return { store: server.store, edits, trace, source, request, put };
}

const written = ["enter alpha", "prepare", "write alpha", "leave alpha", "reconcile alpha"];
const digest = (text) => createHash("sha256").update(text).digest("hex");

test("wrapped no-op and flat conditional edits preserve exact answers, turns and ETags", async (t) => {
  const { store, put, trace } = await fixture(t);
  const body = agent("alpha", { max_cost_usd: 0.25 });
  const first = await createAgent(store, body);
  const id = first.revision.id;
  const unchanged = await put(body);
  assert.equal(unchanged.json.revision, id);
  assert.deepEqual(trace.splice(0), ["enter alpha", "leave alpha", "reconcile alpha"]);
  const flat = { ...body.definition, version: 2, instructions: "Edit." };
  const edit = await put(flat, 200, tag(id));
  assert.deepEqual(trace.splice(0), written);
  const next = edit.json.revision;
  assert.notEqual(next, id);
  const stale = await put({ ...flat, version: 3 }, 412, tag(id));
  const rename = await put({ definition: { ...flat, name: "other" } }, 422);
  assert.equal(rename.json.error.fields[0].reason, "not_allowed");
  assert.equal((await getAgent(store, "alpha")).revision.id, next);
  assert.deepEqual(trace, []);
  // Normalize only the two generated revision identifiers.
  const bytes = [unchanged, edit, stale, rename].map(({ text }) => digest(text.replaceAll(id, "<old>").replaceAll(next, "<new>")));
  assert.deepEqual(bytes, [
    "cc7b2f4f2df3f1df0321714c15a1e2c674c570ef4386b9fa83d1c2154e96c3b0",
    "4ee1f4af2a0d4c58c614462638896cdb8c5e2974e3b85ad3e220119d3a5ad533",
    "961c7c641339d00a7f4dcb0b4d7028bf4f7b8386657dedc63f2c3d8a1ba7d05f",
    "58b580f50b3107c303ccc44f32d9a9c81f8db0f2502d4ae735df55bb98ec6b3d",
  ]);
});

test("a package keeps identity and description and only supplies defaults for omitted tools", async (t) => {
  const { edits, source } = await fixture(t);
  const sandbox = { mode: "sandbox", box: "example" };
  const runner = { mode: "runner" };
  const entry = { agent: { name: "original", description: "Edited." }, revision: { kind: "agentic", body: { place: sandbox } } };
  const definition = { name: "package", description: "From package.", instructions: "New." };
  const empty = { instructions: "New.", tools: [] };
  const shell = ["bash", "bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"];
  const asked = [];
  source.place = (kind, tools) => {
    asked.push([kind, tools]);
    return sandbox;
  };
  assert.deepEqual(await edits.updateDefinition(entry, definition), { instructions: "New.", tools: shell });
  assert.deepEqual(await edits.updateDefinition(entry, { ...definition, tools: [] }), empty);
  const workflow = { revision: { kind: "workflow", body: {} } };
  const unchanged = { workflow: { nodes: [] } };
  assert.deepEqual(await edits.updateDefinition(workflow, unchanged), unchanged);
  assert.deepEqual(await edits.updateDefinition(workflow, { ...definition, place: runner }), { instructions: "New.", place: runner });
  assert.deepEqual(asked, []);
  assert.deepEqual(await edits.updateDefinition(workflow, definition), { instructions: "New.", tools: shell, place: sandbox });
  assert.deepEqual(await edits.updateDefinition(workflow, { ...definition, tools: [] }), { ...empty, place: sandbox });
  assert.deepEqual(asked, [["agentic", shell], ["agentic", []]]);
});

test("a package plan does not write and applying it replaces the package's omitted settings", async (t) => {
  const { store, trace, request } = await fixture(t);
  const content = "---\nname: notes\nversion: 1.0.0\ndescription: A note.\ntools: []\n---\nRead.\n";
  await request("POST", "/templates/import", { files: [{ path: "agent.md", content, encoding: "utf8" }] }, 201);
  const apply = (body, status) => request("POST", "/templates/upload%3Anotes/apply", body, status);
  const fresh = await apply({}, 201);
  const id = fresh.json.agent_id;
  const change = { definition: { instructions: "Changed.", tools: [], description: "Mine.", max_cost_usd: 0.75 } };
  await request("PUT", "/agents/" + id + "/definition", change, 200);
  const before = await getAgent(store, id);
  assert.equal(before.revision.body.maxCostUsd, 0.75);
  trace.length = 0;
  const plan = await apply({ agent_id: id, dry_run: true }, 200);
  assert.deepEqual(trace, []);
  assert.equal((await getAgent(store, id)).revision.id, before.revision.id);
  const answer = await apply({ agent_id: id }, 200);
  const after = await getAgent(store, id);
  assert.equal(after.agent.description, "Mine.");
  assert.equal(after.agent.name, before.agent.name);
  assert.equal(after.revision.body.maxCostUsd, undefined);
  assert.deepEqual(answer.json.warnings, plan.json.plan.warnings);
  assert.deepEqual(trace, written.map((word) => word.replace("alpha", id)));
});

test("the unnamed-tools check can refuse a package before any write or reconcile", async (t) => {
  const { store, edits, trace } = await fixture(t);
  const entry = await createAgent(store, agent("alpha"));
  const body = { definition: { instructions: "Unnamed.", tools: [] } };
  await assert.rejects(edits.reviseAgentOf(entry, body, { toolsUnnamed: true }), (error) => error.code === "input_invalid");
  assert.equal((await getAgent(store, "alpha")).revision.id, entry.revision.id);
  assert.deepEqual(trace, []);
});

test("the listing belongs to the agent's workspace even for an unscoped caller", async (t) => {
  const { store, edits, trace, source } = await fixture(t);
  const entry = await createAgent(store, agent("alpha"), { workspace: "team" });
  source.list = () => listing(0.125);
  const result = await edits.reviseAgentOf(entry, { definition: { instructions: "Sum.", tools } });
  assert.deepEqual(trace, [["list", "math", "team"], ...written]);
  assert.equal(result.entry.revision.mcpPin.math.prices.add, 0.125);
});

for (const conditional of [true, false]) {
  test(conditional ? "a competing commit makes the checked If-Match stale" : "a retry carries the newer price pin and successful warnings", async (t) => {
    const { store, put, trace, source } = await fixture(t, { learning: "off" });
    const original = await createAgent(store, agent("alpha"));
    const listed = Promise.withResolvers(), resume = Promise.withResolvers();
    let calls = 0;
    source.list = () => {
      if (++calls === 1) {
        listed.resolve();
        return resume.promise;
      }
      if (calls === 2) return listing(0.375);
      throw new ApiError("agent_not_runnable", "listing unavailable");
    };
    const definition = { instructions: "Held.", tools };
    const waiting = put({ definition }, conditional ? 412 : 200, conditional ? tag(original.revision.id) : undefined);
    await Promise.race([listed.promise, waiting.then(() => assert.fail("edit skipped the listing"))]);
    try {
      // Only a retry built on the competing edit sees the learning warning.
      await put({ definition: { ...definition, instructions: "First.", learning: true } });
    } finally {
      resume.resolve(listing(0));
    }
    const reply = await waiting;
    const current = await getAgent(store, "alpha");
    const list = ["list", "math", null];
    const lost = ["enter alpha", "leave alpha"];
    assert.deepEqual(trace, [list, list, ...written, ...lost, ...(conditional ? [] : [list, ...written])]);
    assert.equal(current.revision.body.instructions, conditional ? "First." : "Held.");
    assert.equal(current.revisions, conditional ? 2 : 3);
    assert.equal(current.revision.mcpPin.math.prices.add, 0.375);
    if (!conditional) {
      assert.equal(current.revision.id, reply.json.revision);
      assert.deepEqual(reply.json.warnings, [
        {
          field: "definition.learning", reason: "not_allowed",
          message: "This server's learning is off (--learning, AGENTRUN_SERVE_LEARNING): the agent is saved with its learning setting, and its runs learn nothing until the server's learning is on.",
        },
        {
          field: "definition.tools[0]", reason: "not_set_up_here",
          message: "mcp:math/add asks for the owner's approval at each call, and this server has no owner sign-in, so no one can give it: each call is refused and not run. Set mcp:math/add to allow or deny in the agent's Tools.",
        },
      ]);
    }
  });
}
