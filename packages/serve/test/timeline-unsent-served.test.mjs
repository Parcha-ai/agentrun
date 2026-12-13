// A CLI run whose only model request its proxy refused unsent (MODEL_REQUEST_UNSENT) reads as $0 over no model request on
// the timeline the server serves (store-reads/journal.ts runTimeline), as the renderer reads it: its booking holds no
// request, and that is no reason to drop the usage row that says it sent none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";

const { runTimeline } = await import("../dist/store-reads/journal.js");
const { MODEL_REQUEST_UNSENT } = await import("../dist/timeline/index.js");

const WORDS = "the model is not this session's";
const ROOT = 1;

/** Run-1 of a claude-agent agent, its root journal `root` (kind, data, model), ended at `costUsd`; its served rows. */
async function servedRows(t, root, costUsd = 0) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "t", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  for (const [kind, data, model] of root) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, ...(data === undefined ? {} : { data }), ...(model === undefined ? {} : { model }) } });
  writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.end", data: { state: "failed", summary: "failed", costUsd } } });
  await commitWrites(journal, writes, ctx);
  await store.runs.update(claim, { state: "failed", summary: "failed", costUsd, endedAt: T0 + 10 });
  return runTimeline(store, "run-1", ctx, { settled: true, ended: true });
}

const person = ["agentrun.message", { role: "person", text: "go" }];
// Claude Code's own words for the proxy's 403, as its transcript keeps them: no price, no usage.
const cliError = (said) => ["pi.assistant", undefined, [{ role: "assistant", provider: "anthropic", model: "m", stopReason: "error", errorMessage: said, content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: {} } }]];

test("served: a CLI run whose one request the proxy refused unsent keeps its usage row, $0 over no model request", async (t) => {
  const rows = await servedRows(t, [person, [MODEL_REQUEST_UNSENT, { status: 403, message: WORDS, at: 1 }], cliError(`API Error: 403 ${WORDS}`)]);
  const usage = rows.filter((row) => row.kind === "usage");
  assert.deepEqual(usage.map((row) => [row.summary, row.usage]), [["no model request sent", { usd: 0, requests: 0 }]], JSON.stringify(rows.map((row) => [row.kind, row.summary])));
  assert.ok(rows.some((row) => row.kind === "error" && row.summary.startsWith("Not sent:")), JSON.stringify(rows.map((row) => [row.kind, row.summary])));
});

test("served: a CLI run whose provider failed with nothing booked and nothing refused gets no usage row of $0", async (t) => {
  const rows = await servedRows(t, [person, cliError("API Error: 529 Overloaded")], null);
  assert.ok(!rows.some((row) => row.kind === "usage" && row.usage?.usd === 0), JSON.stringify(rows.map((row) => [row.kind, row.summary, row.usage])));
});
