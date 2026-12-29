import { createHash } from "node:crypto";
import assert from "node:assert/strict";
export const fixtureTime = Date.UTC(2026, 0, 5, 12);

const input = "Read the fixture.";
const answer = "The fixture was read.";
const stamp = (offset) => new Date(fixtureTime + offset).toISOString();
const user = { kind: "pi.user", model: [{ role: "user", content: input, timestamp: fixtureTime }] };
const finalAnswer = { kind: "pi.assistant", model: [{
  role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }],
  usage: { cost: { total: 0.01 } }, timestamp: fixtureTime + 1_000,
}] };
const toolCall = (name, args) => ({ kind: "pi.assistant", model: [{
  role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "call-1", name, arguments: args }],
  timestamp: fixtureTime + 1_000,
}] });
const question = "Which page should I read?";
const target = { url: "https://example.test/page" };
const workflow = {
  v: 2, name: "fixture",
  schemas: { Input: { type: "object" }, Output: { type: "object" } },
  input: { schemaId: "Input" }, output: { schemaId: "Output", path: "answer" },
  root: { node: "chain", steps: [{ node: "extract", label: "answer", instructions: input, out: "Output", as: "answer" }] },
};

const native = {
  runtime: "claude-code", project: "/fixture/project", selector: { kind: "project" },
  machine_id: "fixture-machine", version: null, model: null, fingerprint: "fixture-fingerprint",
  configuration: [], skills: [], mcp_servers: [], issues: [],
  state: "ready", connected: true, verified_at: stamp(0),
  capabilities: { launch: true, learning: false, workflows: false, approval: "native", usage: true },
};
const digest = (value) => createHash("sha256").update(value).digest("hex");
// Keep the source tool in canonical key order, as the shipped binding writer hashes it.
const sourceTool = { credentials: [], name: "fixture-mcp", resources: [], selection: { allow: null, deny: [], dialect: "exact" },
  transport: "http", url: "https://tools.example.test/mcp" };
const settings = Object.entries({
  "agent.purging.fixture-removed": true,
  "agent.run_learning.agent-fixture.run-completed": { run: "run-completed", at: fixtureTime },
  "agent_computer:agent-fixture": { provider: "docker", kind: "desktop", id: "fixture-computer", state: "kept" },
  approvers: { approvers: [] },
  archil: { diskId: "dsk-0000000000000001", region: "us-east-1", s3Url: "https://s3.example.test" },
  "archil.agent.agent-fixture": { diskId: "dsk-0000000000000001" },
  "archil.run.run-queued": { diskId: "dsk-0000000000000002" },
  "archil.workspace-disk": { diskId: "dsk-0000000000000003" },
  "browser_hold:run-held-person": { session: "browser-1", at: stamp(1_000), epoch: 1 },
  "browser_wait_ended:run-parked-question": { at: stamp(2_000), why: "The fixture browser closed." },
  claude_login: { enabled: false },
  "computer_kept:run-parked-budget": { provider: "docker", kind: "desktop", id: "fixture-parked", epoch: 1, until: fixtureTime + 60_000 },
  "harness-keys": { v: 1, rows: {} },
  "idempotency.at_work.fixture.start": fixtureTime,
  "learning.reset-at.agent-fixture": { at: fixtureTime },
  "learning_ask:fixture": { event_id: "fixture", run_id: "run-completed", at: stamp(0) },
  learning_judge: { v: 1, judged: [], relay: [] },
  "mcp.api_only_origins": { origins: ["https://tools.example.test"] },
  "mcp.composio-account/fixture-mcp": { of: fixtureTime, state: "disconnected", checked_at: stamp(0) },
  "mcp.composio/fixture-mcp": { of: fixtureTime, toolkit: "fixture" },
  "mcp.private_oauth_hosts": { hosts: ["tools.example.test"] },
  "mcp.server_own": { own: ["fixture-mcp"] },
  "mcp.source/fixture-mcp": { of: fixtureTime, by: "fixture" },
  model_gateway: { base_url: "https://models.example.test" },
  "native.remote.command.fixture": { connector_id: "fixture", command_id: "fixture", target_id: "fixture", state: "complete", batches: [] },
  ["native.remote.enrollment." + digest("fixture-enrollment")]: { expires: fixtureTime + 60_000, label: "Fixture machine" },
  "native.remote.target.fixture.fixture": { target_id: "fixture", agent_id: "native-fixture", name: "Fixture", target: native },
  run_listing_folders: {},
  run_listing_keys: {},
  "sdk-run:run-imported": { run_id: "run-imported", batches: [] },
  "server.data_root": { v: 1, id: "fixture-data" },
  "server.run_env": { v: 1, names: [] },
  server_id: "fixture-server",
  ["source-sync.checkpoint.native-fixture." + digest("run-native")]: { run_id: "run-native", entry_id: null, attempt_epoch: 1, status: "uncertain" },
  ["source-sync.tool.native-fixture." + digest(JSON.stringify(sourceTool.name))]: { requirement: digest(JSON.stringify(sourceTool)), server: "fixture-mcp",
    stamp: { url: sourceTool.url, auth: "none", credential: null, sealedHash: null, tools: digest("[]") } },
  "suggestions.item.fixture": { id: "fixture", status: "dismissed" },
  "suggestions.scan.example/fixture": { at: stamp(0), items: [] },
  "tool-key-checks": { v: 1, checks: {}, seals: {} },
  "tool-settings": { web_search: { provider: "off" } },
  "webhook-out": { enabled: false },
}).sort(([a], [b]) => a.localeCompare(b, "en"));

export async function seedStore(store, { commitWrites, BACKGROUND_CONTEXT }) {
  await store.agents.create({ id: "agent-fixture", name: "Fixture" }, {
    id: "rev-agent", kind: "agentic", body: { instructions: input },
  });
  await store.agents.create({ id: "flow-fixture", name: "Workflow fixture" }, {
    id: "rev-flow", kind: "workflow", body: { workflow },
  });
  await store.agents.create({ id: "native-fixture", name: "Native fixture" }, {
    id: "rev-native", kind: "agentic", body: { instructions: input, native },
  });

  const keptCompleted = { state: "ended", outcome: "completed", summary: answer, costUsd: 0.01 };
  const parked = { state: "parked" };
  const backoff = { state: "running", backoffUntil: fixtureTime + 60_000 };
  const runs = [
    { name: "queued" },
    { name: "claimed", claim: true },
    { name: "reopened", end: keptCompleted, entries: [finalAnswer], reopen: true },
    { name: "backoff", release: backoff },
    { name: "end-retry", release: { ...backoff, cut: "retry" }, command: "stop" },
    { name: "parked-question", release: parked, entries: [
      toolCall("ask_person", { question }),
      { kind: "pi.tool-result", model: [{ role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "ok" }], timestamp: fixtureTime + 2_000 }] },
    ] },
    { name: "parked-approval", release: parked, entries: [
      toolCall("web_fetch", target),
      { kind: "agentrun.ask", data: { callId: "call-1", tool: "web_fetch", args: target, requestedAt: stamp(2_000), price: 0.01 } },
    ] },
    { name: "parked-budget", release: parked, launch: { max_cost_usd: 0.5 }, entries: [
      { kind: "agentrun.budget", data: { pending: { kind: "budget", cap_usd: 0.5, spent_usd: 0.4, held_usd: 0.05, needs_usd: 0.2, least_cap_usd: 0.65, suggested_cap_usd: 1 }, words: "Out of budget." } },
    ] },
    { name: "parked-pause", revision: "flow", patch: { state: "parked", summary: "Paused." }, release: parked, entries: [{ kind: "agentrun.pause", data: { takes: [] } }] },
    { name: "native-busy", revision: "native", launch: { native }, patch: { state: "parked", summary: "Waiting for the other native job in this source project." }, release: { ...parked, wakeAt: fixtureTime + 60_000 }, entries: [
      { kind: "agentrun.native.waiting", data: { project: native.project } },
    ] },
    { name: "held-person", claim: true, entries: [
      { kind: "agent.handover", data: { state: "waiting", id: "handover-1", session: "browser-1", instruction: "Choose a page.", completion_condition: "The page is selected.", asked_at: stamp(1_000), expires_at: stamp(3_600_000) } },
    ] },
    { name: "completed", end: keptCompleted, entries: [finalAnswer, { kind: "agentrun.end", data: keptCompleted }] },
    { name: "completed-workflow", revision: "flow", end: keptCompleted, entries: [
      { kind: "agentrun.end", data: { ...keptCompleted, output: { answer } } },
    ] },
    { name: "escalated", revision: "flow", end: { state: "ended", outcome: "escalated" }, entries: [
      { kind: "agentrun.end", data: { state: "ended", outcome: "escalated", review: { kind: "review", node: null, reason: "Check the selected page." } } },
    ] },
    { name: "person-stopped", command: "stop", end: { state: "stopped", outcome: "stopped", summary: "Stopped by the person." } },
    { name: "cli-interrupted", launch: { harness: "codex" }, end: { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" }, entries: [
      { kind: "agentrun.turn.start", data: { at: fixtureTime } },
      { kind: "agentrun.turn.end", data: { status: "interrupted" } },
    ] },
    { name: "learning", launch: { harness: "learning", input: { runId: "run-completed" } } },
    { name: "native", revision: "native", launch: { native } },
    { name: "workflow", revision: "flow" },
    { name: "cancelled", command: "cancel", end: { state: "stopped", outcome: "cancelled", summary: "cancelled" } },
    { name: "failed", end: { state: "failed", summary: "The fixture could not read the page." } },
    { name: "purged", end: keptCompleted, purge: true },
  ];

  for (const row of runs.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const id = `run-${row.name}`;
    const revision = row.revision ?? "agent";
    const place = { mode: "runner" };
    await store.runs.create({ id, agentId: `${revision}-fixture`, revisionId: `rev-${revision}` }, {
      body: { input: revision === "flow" ? {} : { content: input }, title: row.name, place, ...row.launch },
    });
    if (!row.claim && !row.end && !row.release) continue;

    const claim = await store.claim(id, "fixture-runner", { leaseMs: 60_000 });
    assert.ok(claim, id);
    const journal = store.journal(claim);
    const writes = [{ type: "conversation", value: { id: 1 } }];
    const entries = row.entries ?? [];
    const missingEnd = row.end && !entries.some(({ kind }) => kind === "agentrun.end");
    for (const entry of [user, ...entries, ...(missingEnd ? [{ kind: "agentrun.end", data: row.end }] : [])]) {
      writes.push({ type: "entry", value: { ...entry, id: await journal.mintId(), conversationId: 1 } });
    }
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    const command = row.command ? await store.command(id, { kind: row.command }) : undefined;
    if (row.patch || row.end) await store.runs.update(claim, row.patch ?? row.end, row.end && command ? { take: [command.id] } : undefined);
    if (row.release) await store.release(claim, row.release);
    if (row.reopen) await store.runs.reopen(id, { kind: "steer", body: { text: "Read the next page." } });
    if (row.purge) await store.runs.purge(id, { meters: {}, spend: { usd: 0.01 }, learning: null });
  }

  await store.importRun({
    id: "run-imported", agentId: "agent-fixture", revisionId: "rev-agent",
    importedFrom: { source: "codex", session: "fixture-imported-session" },
    launch: { body: { input: { content: input }, title: "Imported fixture", place: { mode: "runner" } } },
    startedAt: fixtureTime, endedAt: fixtureTime + 1_000, summary: answer, costUsd: 0.01,
    transcript: [[
      { type: "conversation", value: { id: 1 } },
      { type: "entry", value: { ...user, id: 2, conversationId: 1 } },
      { type: "entry", value: { ...finalAnswer, id: 3, conversationId: 1 } },
    ]],
  });
  for (const [key, value] of settings) await store.settings.put(key, value);
}
