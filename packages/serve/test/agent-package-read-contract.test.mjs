import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createAgent } from "../dist/agents-store.js";
import { openStore } from "../dist/store/index.js";
import { saveSignIn } from "../dist/sign-ins-store.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { call, serve, serverLog, withEnv } from "./support.mjs";
import { fakeClock, schedule } from "./trigger-support.mjs";

const scoped = randomBytes(24).toString("hex");
const operator = randomBytes(24).toString("hex");
const pointer = "ctx/synthetic-transfer-pointer";
const credential = "fixture-package-list-only";
const workspace = "team:notes";
const at = "2036-02-03T04:05:06.000Z";

async function fixture(t, options = {}, prior) {
  const seal = prior?.seal ?? randomBytes(32);
  if (!prior) withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64") });
  const log = prior?.log ?? serverLog(t);
  const triggerClock = fakeClock("2036-02-03T04:00:00.000Z");
  const server = await serve(t, { runner: false, triggerClock, ...options });
  const clean = (text) => {
    for (const value of [pointer, credential, scoped, operator, server.token]) {
      if (value) assert.equal(text.includes(value), false, "a private fixture value escaped");
    }
  };
  if (!prior) t.after(() => clean(log.text()));
  const request = async (path, { token = server.token, scope, body, method = body ? "POST" : "GET" } = {}) => {
    const res = await call(server.port, { method, path: "/v2" + path, body, headers: {
      authorization: "Bearer " + token, "x-request-id": "package",
      "agentrun-workspace": scope, "content-type": body ? "application/json" : undefined,
    } });
    clean(res.text + JSON.stringify(res.headers));
    return res;
  };
  const read = async (id, options = {}, status = 200) => {
    const res = await request("/agents/" + id + "/package", options);
    assert.equal(res.status, status, res.text.slice(0, 190));
    assert.equal(res.headers["cache-control"], "no-store");
    return res;
  };
  return { ...server, request, read, triggerClock, seal, log };
}

async function notes(store, id, { tools = [], ...options } = {}) {
  return createAgent(store, {
    definition: { id, version: 1, name: id, instructions: "Summarize the note.", max_cost_usd: 0.125, tools },
    skills: { "note/SKILL.md": "---\nname: note\ndescription: Read a note.\n---\nRead the note.\n", "note/format.txt": "plain text\n" },
  }, options);
}

// Compare the actual HTTP body, including report, manifest and file order. The expected
// bytes come from the original read, independent of the package writer.
function expected(name, manifest, sha256, { blocked = [], remade = [] }) {
  return JSON.stringify({
    name,
    files: [
      { path: "agent.md", encoding: "utf8", content: manifest },
      { path: "skills/note/SKILL.md", encoding: "utf8", content: "---\nname: note\ndescription: Read a note.\n---\nRead the note.\n" },
      { path: "skills/note/format.txt", encoding: "utf8", content: "plain text\n" },
    ],
    sha256,
    report: { blocked, remade },
  });
}

function refused(code, message) {
  return JSON.stringify({ error: { code, message, retryable: false, request_id: "package" } });
}

test("the template comes from the agent's workspace and the server list from the request", async (t) => {
  const mcp = await startFakeMcp({ token: () => true });
  t.after(() => mcp.close());
  const { request, read, store, stop, data, seal, log } = await fixture(t, {
    apiOnly: true, tokens: [{ id: "scoped", token: scoped }, { id: "operator", token: operator }],
    workspaceTokens: ["scoped"], apiOnlyMcpOrigins: [new URL(mcp.url).origin],
  });
  const team = { token: scoped, scope: workspace };
  const admin = { token: operator };
  for (const [auth, tier, name] of [[team, "fast", "team"], [admin, "strong", "ops"]]) {
    const content = [
      "---", "name: summary", "version: 1.0.0", "description: Read a note.",
      "model: { tier: " + tier + " }", "tools: []", "---", "Summarize the note.", "",
    ].join("\n");
    const imported = await request("/templates/import", {
      ...auth, body: { files: [{ path: "agent.md", encoding: "utf8", content }] },
    });
    assert.equal(imported.status, 201, imported.text.slice(0, 164));
    const saved = await request("/settings/mcp-servers/" + name, {
      ...auth, method: "PUT", body: { url: mcp.url, auth: { type: "per_run", headers: { authorization: "Bearer " + credential } } },
    });
    assert.ok(saved.status < 300, saved.text.slice(0, 120));
  }
  await notes(store, "notes", { workspace, tools: ["mcp:team/add", "mcp:ops/add"],
    template: { id: "upload:summary", version: "1.0.0", sha: null, secrets: [] } });
  const manifest = `---
name: summary
display_name: notes
version: 1.0.0
description: notes
harness:
  - pi
model:
  tier: fast
tools: []
budget:
  per_run_usd: 0.125
approvals: ask
---

Summarize the note.
`;
  const local = "It is on this machine (127.0.0.1), which the target can't reach. Save a server the target reaches, with its own credential there, and grant its tools.";
  const missing = "It is not a saved MCP server here: a local (stdio) server the agent was given on its own machine stays there. Save it as a remote MCP server, or take its tools out of the agent.";
  const summary = (teamReason, opsReason) => expected("summary", manifest,
    "1ba1a984dc569e4f754a16af102a732b7f66172773794549ce7120b983ea0fc7", {
      blocked: [
        { kind: "mcp_server", name: "team", reason: teamReason },
        { kind: "mcp_server", name: "ops", reason: opsReason },
      ],
    });
  assert.equal((await read("notes", team)).text, summary(local, missing));
  const other = await read("notes", { ...team, scope: "team:elsewhere" }, 404);
  assert.equal(other.text, refused("not_found", "no agent notes"));

  // The unscoped package route is available on the full installation. On the same
  // data it sees the operator's MCP servers, but the agent's own fast tier.
  await stop();
  const full = await fixture(t, { data }, { seal, log });
  assert.equal((await full.read("notes")).text, summary(missing, local));
});

test("the package changes at the one-shot boundary and includes only this agent's triggers and sign-in names", async (t) => {
  const { store, request, read, triggerClock, seal } = await fixture(t);
  for (const id of ["notes", "other"]) {
    await notes(store, id);
    const made = await request("/triggers", { body: schedule(id, { at }, { name: id + "-once" }) });
    assert.equal(made.status, 201, made.text.slice(0, 150));
    await saveSignIn(store, seal, { agentId: id, provider: "browserbase", pointer: pointer + "-" + id });
  }
  const start = `---
name: notes
display_name: notes
version: 1.0.0
description: notes
harness:
  - pi
tools: []
budget:
  per_run_usd: 0.125
approvals: ask
`;
  const once = `triggers:
  - name: notes-once
    source:
      kind: schedule
      at: 2036-02-03T04:05:06Z
    target:
      kind: start_run
      input:
        content: Say hello.
      max_cost_usd: 0.5
`;
  const end = "---\n\nSummarize the note.\n";
  const signIn = {
    kind: "sign_in", name: "browserbase",
    reason: "The browser sign-in default is saved on this server: sign in again on the target.",
  };
  const elapsed = {
    kind: "trigger", name: "notes-once",
    reason: "It fired once, at 2036-02-03T04:05:06Z, which has passed: give it a new time on the target.",
  };
  const before = expected("notes", start + once + end,
    "9bfba27aaddb6dd09fe0f5d7a6e9489cb724e690a52f431545ad8a6e6a398803", { remade: [signIn] });
  const after = expected("notes", start + end,
    "b60adfd1a8ebe4f69a91631b77c9e6dac54f2c47b4979775f39bb8faf5edbe00", { remade: [elapsed, signIn] });
  assert.equal((await read("notes")).text, before);
  // Only advance the read clock. Do not fire the scheduler.
  triggerClock.t = Date.parse(at) - 1;
  assert.equal((await read("notes")).text, before);
  triggerClock.t++;
  assert.equal((await read("notes")).text, after);
});

// Track only the agent-specific list calls. Neither is needed for a refusal.
async function recordLists(options, events) {
  const store = await openStore(options);
  for (const family of ["triggers", "signIns"]) {
    const list = store[family].list.bind(store[family]);
    store[family].list = (...args) => {
      events.push([family, args[0]]);
      return list(...args);
    };
  }
  return store;
}

test("native ownership takes precedence over SDK ownership and workflow export has its own refusal", async (t) => {
  const events = [];
  const { store, read } = await fixture(t, { openStore: (options) => recordLists(options, events) });
  await store.agents.create({ id: "outside", name: "outside" }, {
    id: "outside-rev", kind: "agentic", body: { native: { runtime: "claude-code" }, sdk: { runtime: "eve" } },
  });
  await store.agents.create({ id: "workflow", name: "workflow" }, {
    id: "workflow-rev", kind: "workflow", body: {},
  });
  await notes(store, "portable");
  events.length = 0;
  assert.equal((await read("outside", {}, 409)).text, refused("not_exportable",
    "The agent outside is a native agent, which its project on its own machine defines: export it from there."));
  assert.equal((await read("workflow", {}, 409)).text, refused("not_exportable",
    "The agent workflow is a workflow, and an export writes an agentic package only: a workflow template's agent is its template, applied again."));
  assert.equal((await read("missing", {}, 404)).text, refused("not_found", "no agent missing"));
  assert.deepEqual(events, []);

  await read("portable");
  assert.deepEqual(events, [
    ["triggers", "portable"],
    ["signIns", "portable"],
  ]);
});
