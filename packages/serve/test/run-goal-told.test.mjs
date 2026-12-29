// What a wake the server sets says of the sleep behind it (goal-told.ts): that what ran on the run's computer is over, only
// where the computer went with the turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { goalTold } from "../dist/goal-told.js";
import { COMPUTER_GONE, wakeInput } from "../dist/run-wakes.js";

const page = (items) => ({ items });
/** A store of one run of an agent whose computer is `computer`. */
const storeOf = (computer) => ({
  readJournal: () => ({
    scanConversations: async () => page([{ id: 1 }]),
    scanEntries: async () => page([{ id: 1, conversationId: 1, kind: "agentrun.message", data: { role: "person", text: "Build it.", at: 1 } }]),
    scanSubmissions: async () => page([]), scanTasks: async () => page([]),
  }),
  commands: async () => [],
  triggers: { get: async () => undefined },
  runs: { get: async () => ({ revisionId: "rev-1" }), launch: async () => ({ body: { input: "Build it.", place: { mode: "runner" } } }) },
  agents: { revision: async () => ({ body: computer ? { computer } : {} }) },
});
const wake = { id: "trg_1", source: "schedule", reason: "The build is not there.", times: ["2026-12-29T10:00:00Z"], goal: true };

for (const [what, computer, gone] of [
  ["a sandbox of the run's own", { kind: "sandbox", provider: "e2b" }, true],
  ["a computer the agent keeps", { kind: "desktop", provider: "orgo", persistent: true }, false],
  ["a person's paired computer", { kind: "desktop", provider: "paired" }, false],
  ["no computer", { kind: "none" }, false],
  ["none named", undefined, false],
]) {
  test(`${what}: the wake ${gone ? "says" : "does not say"} that what ran there is over, after the goal and before the reason`, async () => {
    const goal = await goalTold(storeOf(computer), "run-1", BACKGROUND_CONTEXT);
    assert.equal(goal.computerGone, gone);
    assert.deepEqual(goal.mark, { messages: [{ message_id: null, text: "Build it." }] });
    const { content } = wakeInput([wake], goal.shown, goal.computerGone);
    assert.equal(content.includes(COMPUTER_GONE), gone);
    if (gone) assert.ok(content.lastIndexOf("Build it.") < content.indexOf(COMPUTER_GONE) && content.indexOf(COMPUTER_GONE) < content.indexOf(wake.reason), content);
  });
}
