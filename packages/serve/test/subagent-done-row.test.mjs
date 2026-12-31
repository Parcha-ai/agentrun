// A finished sub-agent's row reads its `answer` from the whole of what it said, however much the answer's preview clips.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { storeOn, T0 } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { timelineOverStore } = await import("../dist/store-view.js");

const KEY = "fake-test-key";
const SOURCES = Array.from({ length: 80 }, (_, i) => `https://example.com/page/${i}/a-source-with-a-long-name`);
const fenced = (value) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

/** The done row of a run whose harness's sub-agent last said `said`, as the run's view and its Timeline read it. */
async function doneRows(t, said) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Work." }, title: "Work", place: { mode: "runner" } } });
  const journal = store.journal(await store.claim("run-1", "runner-a", { leaseMs: 600_000 }));
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data: { ...data, at: T0 } } });
  const child = { id: "child-1", title: "add", conversation: 1000 };
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    { type: "conversation", value: { id: 1000 } },
    await entry(1, KINDS.message, { role: "person", text: "Add them up" }),
    await entry(1, KINDS.child, { ...child, state: "running" }),
    await entry(1000, KINDS.message, { role: "model", text: said }),
    await entry(1, KINDS.child, { ...child, state: "idle" }),
  ], BACKGROUND_CONTEXT);
  const deps = { serverSecrets: () => [KEY], sealKey: undefined };
  const reads = {
    view: await timelineOverStore(store, "run-1", { ...deps, origin: "https://run.test" }),
    timeline: await servedTimelineRows({ ...deps, keyEnv: () => ({}) }, store, "run-1", BACKGROUND_CONTEXT),
  };
  return Object.entries(reads).map(([read, rows]) => [read, rows.find((row) => row.kind === "subagent_completed")]);
}

test("a done row shows the answer of a reply whose sources run past what a preview reads", async (t) => {
  for (const said of [fenced({ answer: "1500500", sources: SOURCES }), JSON.stringify({ answer: "1500500", sources: SOURCES })]) {
    assert.ok(said.length > 4000);
    for (const [read, row] of await doneRows(t, said)) assert.equal(row.summary, "Subagent done: 1500500", read);
  }
});

test("a key inside that answer stays redacted, also one that only the answer's later lines or length would show", async (t) => {
  for (const [answer, shown] of [
    [`the key is ${KEY}, keep it`, "Subagent done: the key is [redacted], keep it"],
    [`1500500\nthen ${KEY}`, "Subagent done: 1500500"],
  ]) {
    for (const [read, row] of await doneRows(t, fenced({ answer, sources: SOURCES }))) {
      assert.equal(row.summary, shown, read);
      assert.ok(!JSON.stringify(row).includes(KEY), read);
    }
  }
  // A long answer is clipped as a summary is, the key near its cut never in part.
  for (const [read, row] of await doneRows(t, fenced({ answer: `${"a ".repeat(240)}${KEY} ${"b ".repeat(2000)}`, sources: SOURCES }))) {
    assert.ok(row.summary.length <= 500 && row.summary.startsWith("Subagent done: a a "), read);
    assert.ok(!row.summary.includes("fake"), read);
  }
});

test("a long reply that is no such answer reads as before on the done row", async (t) => {
  for (const [read, row] of await doneRows(t, fenced({ total: 1500500, sources: SOURCES }))) {
    assert.ok(row.summary.startsWith('Subagent done: { "total": 1500500, "sources": [ "https://example.com/page/0/'), `${read}: ${row.summary}`);
    assert.equal(row.summary.length, 500, read);
  }
  for (const [read, row] of await doneRows(t, `found ${KEY}\n${"more\n".repeat(1000)}`)) assert.equal(row.summary, "Subagent done: found [redacted]", read);
});
