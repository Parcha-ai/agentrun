// A child of otel-every-loop.test.mjs: one whole workflow run (an `llm` call node, one model request through the run's
// model proxy) on the workflow loop with no OTEL_* in its env, every module it resolves watched (module.registerHooks).
// It prints, as its last line, how the run ended and every @opentelemetry module the run resolved (none, as tracing is
// off).
import { registerHooks } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const loaded = [];
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@opentelemetry/")) loaded.push(specifier);
    return next(specifier, context);
  },
});

const { anthropicPolicy } = await import("@parcha/agentrun-harness-claude");
const { openSqliteStore } = await import("../../dist/store/index.js");
const { startRunner } = await import("../../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../../dist/runner/workflow-spec.js");

const said = (model) => new Response([
  { type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

const workflow = {
  v: 2, name: "say",
  schemas: { In: { type: "object", additionalProperties: true }, Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } } },
  input: { schemaId: "In" },
  output: { schemaId: "Llm", path: "said" },
  root: { node: "chain", steps: [{ node: "call", label: "say", via: "tool", tool: "llm", args: { prompt: "Say ok." }, out: "Llm", as: "said", deadline_s: 60 }] },
};
const PRICED = { id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 };

const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-otel-off-workflow-"));
const server = await openSqliteStore({ dataDir: dir, role: "server" });
const store = await openSqliteStore({ dataDir: dir, role: "runner" });
await server.agents.create({ id: "agent-1", name: "Say" }, { id: "rev-1", kind: "workflow", body: { workflow, tools: ["llm"] } });
await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "t", place: { mode: "runner" }, max_cost_usd: 100 } });
const providerOf = () => ({
  modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"c"}`,
  policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: (_model, usage) => (usage.output ?? 0) * 100 / 1e6, capModel: PRICED,
  fetch: async (_url, init = {}) => said(JSON.parse(String(init.body ?? "{}")).model),
});
const runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf })), name: "runner-a", leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 1_000, pollMs: 20, commandPollMs: 30 });
let row;
for (const from = Date.now(); ; ) {
  row = await server.runs.get("run-1");
  if (["ended", "failed", "stopped"].includes(row.state) && row.runner === null) break;
  if (Date.now() - from > 30_000) break;
  await new Promise((resolve) => setTimeout(resolve, 20));
}
await runner.close();
await store.close().catch(() => {});
await server.close().catch(() => {});
rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ state: row.state, summary: row.summary, loaded: [...new Set(loaded)] }));
process.exit(0);
