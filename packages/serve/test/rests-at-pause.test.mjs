// Whether a run rests, read from its record alone: its last pause has nothing of a turn after it, and no call is at work.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { restsAtPause, STALE_USAGE } from "../dist/runner/loop/turn-messages.js";

const REQUEST = ["agentrun.request_started", {}];
const ASK = ["agentrun.ask", { callId: "a" }];
const CAP = ["agentrun.budget", { pending: {} }];
const STALE = ["agentrun.phase", { summary: STALE_USAGE }];
const QUESTION = ["agentrun.person.asked", { callId: "q" }];
const HELD = ["agentrun.person.asked", { callId: "q", inClaim: true, at: 1 }];
const ANSWERED = ["agentrun.person.asked", { callId: "q", inClaim: true, answered: true }];
const call = (id, phase, status = "running", input = { callId: `call-${id}` }) => ({ id, kind: "pi.tool", conversationId: 1, input, state: { status, checkpoint: { phase } } });
/** A call nested in call `parent`. */
const nested = (id, phase, parent, callId) => call(id, phase, "running", { kind: "nested", parent, call: { id: callId } });
/** A run's record: the root's entries in order, pi's tasks, and the task whose sub-agent has a conversation. */
const record = ({ entries, tasks = [], childOf }) => {
  const all = (items) => async () => ({ items });
  return {
    scanConversations: all([{ id: 1 }, ...(childOf === undefined ? [] : [{ id: 2, owner: { taskId: childOf } }])]),
    scanEntries: async ({ conversationId }) => ({ items: conversationId === 1 ? entries.map(([kind, data], at) => ({ id: at + 1, conversationId: 1, kind, data })) : [] }),
    scanTasks: all(tasks),
    scanSubmissions: all([]),
  };
};

for (const [what, given, rests] of [
  ["an approval", { entries: [REQUEST, ASK] }, true],
  ["a question", { entries: [REQUEST, QUESTION] }, true],
  ["a question held in its claim", { entries: [REQUEST, HELD] }, true],
  ["a question held in its claim, a message placed since", { entries: [REQUEST, HELD, ["pi.user"]] }, false],
  ["its cap", { entries: [REQUEST, CAP] }, true],
  ["stale usage", { entries: [REQUEST, STALE] }, true],
  ["a message placed since", { entries: [REQUEST, ASK, ["pi.user"]] }, true],
  ["an approval given", { entries: [REQUEST, ASK, ["agentrun.answer", { callId: "a", approved: true }]] }, false],
  ["a question answered", { entries: [REQUEST, QUESTION, ANSWERED] }, false],
  ["a question, a message placed since", { entries: [REQUEST, QUESTION, ["pi.user"]] }, false],
  ["a question, a message placed before it", { entries: [REQUEST, ["pi.user"], QUESTION] }, true],
  ["a cap raised", { entries: [REQUEST, CAP, ["agentrun.raise", { capUsd: 50 }]] }, false],
  ["a cap lowered", { entries: [REQUEST, CAP, ["agentrun.raise", { capUsd: 1, lowers: true }]] }, true],
  ["a request since", { entries: [REQUEST, ASK, REQUEST] }, false],
  ["an end since", { entries: [REQUEST, ASK, ["agentrun.end", { state: "stopped" }]] }, false],
  ["no pause", { entries: [REQUEST] }, false],
  ["nothing to do", { entries: [REQUEST, ["agentrun.phase", { summary: IDLE_PAUSED_WORDS }]] }, false],
  ["an approval, a call at its gate beside it", { entries: [REQUEST, ASK], tasks: [call(5, "call")] }, true],
  ["an approval, a call that ended beside it", { entries: [REQUEST, ASK], tasks: [call(5, "execute", "terminal")] }, true],
  ["an approval, a call that runs beside it", { entries: [REQUEST, ASK], tasks: [call(5, "call"), call(6, "execute")] }, false],
  ["a nested call's approval", { entries: [REQUEST, ASK], tasks: [call(5, "execute"), nested(6, "execute", 5, "b"), nested(7, "call", 6, "a")] }, true],
  ["a nested call's approval, a call that runs beside the outer one", { entries: [REQUEST, ASK], tasks: [call(5, "execute"), nested(7, "call", 5, "a"), call(8, "execute")] }, false],
  ["a nested call's approval, a call that runs beside it", { entries: [REQUEST, ASK], tasks: [call(5, "execute"), nested(7, "call", 5, "a"), nested(8, "execute", 5, "b")] }, false],
  ["a nested call's question", { entries: [REQUEST, QUESTION], tasks: [call(5, "execute"), nested(6, "execute", 5, "q")] }, true],
  ["an approval, a script that went on after its answered question", { entries: [REQUEST, HELD, ANSWERED, ASK], tasks: [call(5, "execute"), { ...nested(6, "execute", 5, "q"), state: { status: "terminal" } }] }, false],
  ["an approval, a script that went on after the message its question waited for", { entries: [REQUEST, HELD, ["pi.user"], ASK], tasks: [call(5, "execute"), { ...nested(6, "execute", 5, "q"), state: { status: "terminal" } }] }, false],
  ["an approval, a script at its open question beside it", { entries: [REQUEST, HELD, ASK], tasks: [call(5, "execute"), { ...nested(6, "execute", 5, "q"), state: { status: "terminal" } }] }, true],
  ["a sub-agent's approval", { entries: [REQUEST, ASK], tasks: [call(6, "execute"), { ...call(7, "call", "running", { callId: "a" }), conversationId: 2 }], childOf: 6 }, true],
  ["a sub-agent's approval, a call of its own that runs beside it", { entries: [REQUEST, ASK], tasks: [call(6, "execute"), { ...call(7, "call", "running", { callId: "a" }), conversationId: 2 }, { ...call(8, "execute"), conversationId: 2 }], childOf: 6 }, false],
  ["an approval, a sub-agent at work beside it", { entries: [REQUEST, ASK], tasks: [call(6, "execute")], childOf: 6 }, false],
  ["its cap, its sub-agent waiting too", { entries: [REQUEST, CAP], tasks: [call(6, "execute")], childOf: 6 }, true],
  ["its cap, a call that runs beside its sub-agent", { entries: [REQUEST, CAP], tasks: [call(6, "execute"), call(7, "execute")], childOf: 6 }, false],
]) test(`${what}: ${rests ? "at rest" : "not at rest"}`, async () => {
  assert.equal(await restsAtPause(record(given), BACKGROUND_CONTEXT), rests);
});
