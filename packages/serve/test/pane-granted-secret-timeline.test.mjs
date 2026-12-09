// A value granted to a pane from 1Password (onepassword/pane-secrets.ts) is cut by the RUNNER's redactor, from what the
// pane shows its CLI. The pane's mirror journals the CLI's own session files raw (runner/pane-loop.ts mirrorThreads: the
// next claim rebuilds them byte for byte), and the served timeline renders those files (store-reads/pane-transcript.ts)
// cut by the run's one cut (run-cut.ts runCutValues): the server's secrets (server.ts serverSecrets: its env's and its
// stores' — tokens, the gateway key, harness keys, email, calendar, webhooks, Slack, GitHub), the run's sign-in pointers,
// what its caller handed it and what a person said. No 1Password value is among them: the runner leases those in its own
// process. So a granted value a command printed into the CLI's session file is, as this test reads it, served raw.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { ROLLOUT } = await import("../dist/runner/pane-rollout.js");

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
/** Entries appended to run `runId`'s ROOT conversation under a claim, as the pane appends them (pane-loop.ts
 *  commitEntries): the conversation made with the first, each entry's id minted by the journal. */
async function appendAsPane(store, runId, entries) {
  const claim = await store.claim(runId, "runner-a");
  const journal = store.journal(claim);
  const writes = [];
  if (!(await journal.conversation(1, ctx))) writes.push({ type: "conversation", value: { id: 1 } });
  for (const { kind, data } of entries) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  const result = await journal.commit([writes], () => {}, ctx);
  if (result.kind === "refused") throw result.refused;
  await store.release(claim).catch(() => {});
}
const lines = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

test("a granted 1Password value (of no known secret shape) a pane's command printed into its Codex thread is cut on the served timeline", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "p1", agentId: "agent-1", revisionId: "rev-1", pane: true }, { body: { input: { content: "" }, pane: "codex" } });
  // What `agentrun-secret exec --keys DB_PASSWORD -- cat ...` printed: a 1Password value of no known secret shape (a
  // password). A value of a known shape (a ghp_ token) is cut by its shape whoever holds it (learn/secrets.ts
  // SECRET_SHAPES), so it would pass here and prove nothing about the cut's values.
  const granted = "zebra-lantern-marble-917-copper";
  const thread = lines([
    { type: "session_meta", timestamp: at(0), payload: { id: "thread-1", cwd: "/workspace", model_provider: "openai" } },
    { type: "turn_context", timestamp: at(1), payload: { model: "gpt-x", cwd: "/workspace" } },
    { type: "response_item", timestamp: at(2), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "print my database password" }] } },
    { type: "response_item", timestamp: at(3), payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "agentrun-secret exec --keys DB_PASSWORD -- printenv DB_PASSWORD"] }) } },
    { type: "response_item", timestamp: at(4), payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: `${granted}\n`, metadata: { exit_code: 0 } }) } },
    { type: "response_item", timestamp: at(5), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `The password is ${granted}.` }] } },
  ]);
  await appendAsPane(store, "p1", [{ kind: ROLLOUT, data: { path: "2026/12/01/rollout-2026-12-01T00-00-00-thread-1.jsonl", text: thread } }]);
  // The server's own secrets, none of which is a 1Password value (above).
  const deps = { serverSecrets: () => ["agentrun-server-token-0123456789"], sealKey: undefined, keyEnv: () => ({}) };
  const rows = await servedTimelineRows(deps, store, "p1", ctx, true);
  const served = JSON.stringify(rows);
  assert.ok(served.includes("print my database password"), `the thread is on the timeline: ${served.slice(0, 400)}`);
  assert.ok(!served.includes(granted), "the granted value is cut, never served raw");
});
