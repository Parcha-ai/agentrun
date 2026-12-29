// The log line of a runner's start/end event (print.ts runLine): an unknown cost stays unknown, and a cancel is no stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runLine } from "../dist/print.js";
import { endedStatus } from "../dist/runner/runner.js";

const fields = (line) => Object.fromEntries(line.split(" ").map((part) => part.split("=")));

test("an end whose cost is unknown says cost_usd=unknown, never 0", () => {
  const line = runLine({ type: "ended", runId: "r1", agent: "a", status: "ended", costUsd: null });
  assert.equal(fields(line).cost_usd, "unknown");
  assert.equal(fields(line).run_outcomes_v1, "1");
  assert.equal(fields(line).analytics, undefined);
  assert.equal(fields(runLine({ type: "ended", runId: "r1", agent: "a", status: "ended", costUsd: 0 })).cost_usd, "0");
});

test("an end whose stored cost is only the most it can have cost says cost_usd=unknown and the bound apart, cost_usd_at_most", () => {
  const said = fields(runLine({ type: "ended", runId: "r1", agent: "a", status: "ended", costUsd: null, costAtMostUsd: 0.26 }));
  assert.deepEqual([said.cost_usd, said.cost_usd_at_most], ["unknown", "0.26"]);
  assert.equal(fields(runLine({ type: "ended", runId: "r1", agent: "a", status: "ended", costUsd: 0.01 })).cost_usd_at_most, undefined);
});

test("endedStatus: a stop with outcome cancelled is a cancel; a person's stop and the other finals keep their state", () => {
  assert.equal(endedStatus({ state: "stopped", outcome: "cancelled" }), "cancelled");
  assert.equal(endedStatus({ state: "stopped", outcome: "stopped" }), "stopped");
  assert.equal(endedStatus({ state: "ended", outcome: "completed" }), "ended");
  assert.equal(endedStatus({ state: "failed", outcome: null }), "failed");
});

test("a cancelled run says status=cancelled, a stopped one status=stopped", () => {
  assert.equal(fields(runLine({ type: "ended", runId: "r1", agent: "a", status: "cancelled", costUsd: 0 })).status, "cancelled");
  assert.equal(fields(runLine({ type: "ended", runId: "r1", agent: "a", status: "stopped", costUsd: 0 })).status, "stopped");
});

test("hosted end logs carry a fixed reason, code and evidence of model phase", async () => {
  const { errorOfRow } = await import("../dist/run-failure.js");
  const { outcomeModelPhase } = await import("../dist/runner/outcome-fields.js");
  const hosted = { analytics: "hosted", harness: "codex", model: "gpt-6.1-terra", observesFirstRequest: true };
  const summary = "fixture workspace details remain private and never enter the log";
  const line = runLine({
    type: "ended", runId: "r1", agent: "a", status: "failed", cause: "internal", costUsd: null,
    hosted, failureCode: errorOfRow(summary).code, modelPhase: outcomeModelPhase(hosted, false, true),
  });
  const { analytics, harness, model, failure_code, cause, model_phase } = fields(line);
  assert.deepEqual({ analytics, harness, model, failure_code, cause, model_phase }, {
    analytics: "hosted", harness: "codex", model: "gpt-6.1-terra",
    failure_code: "run_failed", cause: "internal", model_phase: "no_model_request_seen",
  });
  assert.ok(!line.includes(summary));
  assert.equal(fields(line).observesFirstRequest, undefined);
  assert.equal(outcomeModelPhase(hosted, false, false), "unknown");
  assert.equal(outcomeModelPhase(hosted, undefined, true), "unknown");
  assert.equal(outcomeModelPhase({ ...hosted, harness: "pi", observesFirstRequest: undefined }, false, true), "unknown");
  assert.equal(outcomeModelPhase(hosted, true, false), "model_request_seen");
});

test("outcome labels admit hosted workspace runs and fixed configured dimensions only", async () => {
  const { hostedOutcomeFields } = await import("../dist/runner/outcome-fields.js");
  const run = { id: "r1", agentId: "a", importedFrom: null, purgedAt: null };
  const createStore = ({ workspace = "user:private", externalRef = null, purgedAt = null, launch } = {}) => ({
    runs: { workspace: async () => workspace, launch: async () => ({ body: launch }) },
    agents: { get: async () => ({ externalRef, purgedAt }) },
  });
  const revision = { kind: "agentic", body: { harness: "codex", model: "agent-model/gpt-6.1-terra" } };
  assert.deepEqual(await hostedOutcomeFields(createStore(), run, revision), {
    analytics: "hosted", harness: "codex", model: "gpt-6.1-terra",
  });
  assert.equal(await hostedOutcomeFields(createStore({ workspace: null }), run, revision), undefined);
  assert.equal(await hostedOutcomeFields(createStore({ externalRef: "grep:user:one" }), run, revision), undefined);
  assert.equal(await hostedOutcomeFields(createStore({ purgedAt: 123 }), run, revision), undefined);
  assert.equal(await hostedOutcomeFields(createStore(), { ...run, importedFrom: {} }, revision), undefined);
  assert.deepEqual(await hostedOutcomeFields(createStore(), run, {
    kind: "agentic", body: { harness: "private-workspace-harness", model: "private/model-id" },
  }), { analytics: "hosted", harness: "unknown", model: "unknown" });
  assert.deepEqual(await hostedOutcomeFields(createStore(), run, {
    kind: "agentic", body: { native: { runtime: "codex", model: "gpt-6.1-terra" } },
  }), { analytics: "hosted", harness: "codex", model: "gpt-6.1-terra" });
  assert.equal((await hostedOutcomeFields(createStore(), run, {
    kind: "agentic", body: { harness: "pi", model: "agent-model/glm-5.4" },
  })).model, "glm-5.4");
  // Fireworks' own ids write a version's dot as `p`.
  assert.equal((await hostedOutcomeFields(createStore(), run, {
    kind: "agentic", body: { harness: "codex", model: "accounts/fireworks/models/deepseek-v4p1-flash-1214" },
  })).model, "deepseek-v4.1-flash-1214");
  assert.deepEqual(await hostedOutcomeFields(createStore(), run, { kind: "workflow", body: {} }), {
    analytics: "hosted", harness: "workflow", model: "unknown",
  });
});

test("outcome model uses the public pinned model and pane claims have no negative phase signal", async () => {
  const { hostedOutcomeFields, outcomeModelPhase } = await import("../dist/runner/outcome-fields.js");
  const launch = { harness: "codex", model: { modelId: "anthropic/claude-sonnet-5.5" } };
  const store = (body) => ({
    runs: { workspace: async () => "org:fixture", launch: async () => ({ body }) },
    agents: { get: async () => ({ externalRef: null, purgedAt: null }) },
  });
  const run = { id: "r1", agentId: "a", importedFrom: null, purgedAt: null };
  const revision = { kind: "agentic", body: { model: "gpt-6.1-terra" } };
  const managed = await hostedOutcomeFields(store(launch), run, revision);
  assert.equal(managed.harness, "codex");
  assert.equal(managed.model, "claude-sonnet-5-5");
  assert.equal(outcomeModelPhase(managed, false, true), "no_model_request_seen");
  const attached = await hostedOutcomeFields(store({ cli_learning: { runtime: "codex-cli", model: "gpt-6.1-terra" } }), run, revision);
  assert.equal(attached.harness, "codex");
  assert.equal(outcomeModelPhase(attached, false, true), "unknown");
  const pane = await hostedOutcomeFields(store({ ...launch, pane: "codex" }), run, revision);
  assert.equal(outcomeModelPhase(pane, false, true), "unknown");
  assert.equal(outcomeModelPhase(pane, true, true), "model_request_seen");
});
