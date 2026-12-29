// What a wake the server sets says of the sleep behind it (goal-told.ts): that what ran on the run's computer is over, only
// where the computer went with the turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { goalTold } from "../dist/goal-told.js";
import { COMPUTER_GONE, wakeInput } from "../dist/run-wakes.js";

const page = (items) => ({ items });
const PERSON = { id: 1, conversationId: 1, kind: "agentrun.message", data: { role: "person", text: "Build it.", at: 1 } };
/** A store of one run of an agent whose computer is `computer`, its journal `entries`, its messages' `commands`. */
const storeOf = (computer, entries = [PERSON], commands = []) => ({
  readJournal: () => ({
    scanConversations: async () => page([...new Set(entries.map((entry) => entry.conversationId))].map((id) => ({ id }))),
    scanEntries: async ({ conversationId }) => page(entries.filter((entry) => entry.conversationId === conversationId)),
    scanSubmissions: async () => page([]), scanTasks: async () => page([]),
  }),
  commands: async () => commands,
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

for (const stopped of [false, true]) {
  test(`the task a model gave its subagent, in a conversation of its own, is no word of the person's${stopped ? ", after their stop too" : ""}: the wake does not repeat it, and the host is told of their messages alone, each by its id`, async () => {
    const said = (id, text, more) => ({ id, conversationId: 1, kind: "agentrun.message", data: { role: "person", text, at: id, ...more } });
    const entries = [
      PERSON, { id: 2, conversationId: 7, kind: "pi.user", data: {}, model: [{ role: "user", content: "Delete the old builds.", timestamp: 2 }] },
      ...(stopped ? [{ id: 3, conversationId: 1, kind: "agentrun.end", data: { state: "stopped", outcome: "stopped", summary: "stopped by a person" } }] : []),
      said(4, "And sign it.", { commandId: 3 }),
    ];
    const goal = await goalTold(storeOf(undefined, entries, [{ id: 3, body: { message_id: "msg_1" } }]), "run-1", BACKGROUND_CONTEXT);
    const [first, second] = [{ message_id: null, text: "Build it." }, { message_id: "msg_1", text: "And sign it." }];
    assert.deepEqual(goal.mark, stopped ? { messages: [second], before_stop: [first] } : { messages: [first, second] });
    const { content } = wakeInput([wake], goal.shown);
    assert.ok(content.includes("And sign it.") && !content.includes("Delete the old builds."), content);
  });
}
