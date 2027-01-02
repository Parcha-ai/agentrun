// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a pane start for an agent whose pane of the same CLI is live joins that
// pane before any check of a new run's (runs-over-store.ts startRun). Who may start the agent's runs at all is never
// skipped: a request from another workspace, or a scoped token that names none, or no token, is refused as it is for any
// start, live pane or not, and nothing is made.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "1";
const { serve } = await import("./support.mjs");
const { launchBody } = await import("../dist/run-launch.js");

const SCOPED = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const W2 = "org:other-2";

async function send(server, path, { workspace, token = SCOPED, body }) {
  const res = await fetch(`${server.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(workspace ? { "agentrun-workspace": workspace } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, body: json };
}

test("a pane start for an agent with a live pane joins it only for a caller who may start its runs: another workspace gets the 404 a missing agent gets, a scoped token naming none 403, no token 401 (400 with a workspace named), and nothing is made", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }], workspaceTokens: ["v2"] });
  const made = await send(server, "/v2/agents", { workspace: W1, body: { definition: { version: 1, name: "w1 agent", instructions: "Answer.", skills: [], tools: [] } } });
  assert.equal(made.status, 201, made.text);
  const agentId = made.body.agent_id;
  const current = await server.store.agents.get(agentId);
  // The agent's live pane, as a pane start made it (Runs.create `pane`, its launch naming the CLI).
  await server.store.runs.create({ id: "pane-live-1", agentId, revisionId: current.currentRevision, pane: true }, { body: launchBody({ input: {}, title: "Codex session", place: { mode: "runner" }, pane: "codex" }) });
  const start = { input: { content: "Codex session" }, pane: "codex", max_cost_usd: 0.01 };

  // Its own workspace joins it: the route reaches the join, and the join answers the live pane.
  const own = await send(server, `/v2/agents/${agentId}/runs`, { workspace: W1, body: start });
  assert.deepEqual([own.status, own.body?.run_id, own.body?.existing], [200, "pane-live-1", true], own.text);

  // Another workspace: the agent is not there, so the same 404 as an agent that does not exist.
  const other = await send(server, `/v2/agents/${agentId}/runs`, { workspace: W2, body: start });
  const missing = await send(server, `/v2/agents/${agentId.slice(0, -1)}x/runs`, { workspace: W2, body: start });
  assert.equal(other.status, 404, other.text);
  assert.equal(other.body?.error?.code, missing.body?.error?.code, "the code a missing agent gets");
  assert.ok(!other.text.includes("pane-live-1"), "nothing of the live pane is said");
  // A token that must name a workspace, naming none; and no token.
  const none = await send(server, `/v2/agents/${agentId}/runs`, { body: start });
  assert.equal(none.status, 403, none.text);
  const anon = await send(server, `/v2/agents/${agentId}/runs`, { token: "", body: start });
  assert.equal(anon.status, 401, anon.text);
  // A workspace named with no token: refused before any token is read.
  const headerOnly = await send(server, `/v2/agents/${agentId}/runs`, { token: "", workspace: W1, body: start });
  assert.equal(headerOnly.status, 400, headerOnly.text);

  const runs = await server.store.runs.list({ agentId });
  assert.deepEqual(runs.map((row) => row.id), ["pane-live-1"], "no run is made by any of them");
});
