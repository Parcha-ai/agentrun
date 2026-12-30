// The server's own wake (store/goal-row.ts) as a launch hook's host is handed it: whose words each part of it is, by id and
// word for word.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { goalTarget } from "../dist/run-wakes.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { atHost, hostedOn, iso, keep, MINUTE, T, TAKEN, waits } from "./run-wake-host-support.mjs";
import { follow } from "./support.mjs";

const hosted = hostedOn(serverStoreOnTarget);
const FIRST = "Say hello.";
const goalId = (run) => `trg_${createHash("sha256").update(`goal\n${run}`).digest("hex").slice(0, 24)}`;
/** The server's wake of the run, due at `due`, as its close writes it: set for the first time, or moved. */
async function goalWake(at, due, reason = "The greeting is not sent yet.") {
  const id = goalId(at.run), { triggers } = at.store();
  const row = { enabled: true, source: { kind: "schedule", at: iso(due) }, target: goalTarget(at.run, reason, false), nextAt: due };
  const before = await triggers.get(id);
  if (!before) await triggers.create({ id, agentId: "chat", name: "goal", catchupWindowS: 3_600, ...row });
  else await triggers.update(id, { ...row, target: { ...row.target, wake: { ...row.target.wake, ...(before.target.wake.stopped ? { stopped: before.target.wake.stopped } : {}) } }, disabled: null });
  return id;
}
/** The words left of a wake's text once each message of its mark is taken out, one place each, in the mark's order. */
function without({ input: { content }, goal }) {
  let from = 0, left = "";
  for (const { text } of [...(goal.before_stop ?? []), ...goal.messages]) {
    const place = content.indexOf(text, from);
    assert.ok(place >= 0, `word for word, in order: ${text.slice(0, 80)}`);
    left += content.slice(from, place);
    from = place + text.length;
  }
  return { before: left, after: content.slice(from) };
}
const write = async (at, content) => {
  const sent = await at.api("POST", `/runs/${at.run}/messages`, { content });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  return sent.body.message_id;
};

test("the host is told whose words a server's wake repeats: the first input under no id, each later message under its own, and a second wake says the same", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const later = "Then say it in \"French\".\n  Two lines, \u00e9\u{1f600}.";
  const id = await write(at, later);
  await at.messages(2);
  // The reason repeats a message of the person's whole: the place that counts is the goal's, before it.
  await goalWake(at, T + MINUTE, `Still open: ${FIRST}`);
  at.host.say = keep(60);
  await at.on(T + MINUTE, 1);
  const [sent] = at.hands();
  assert.equal(sent.made_by_run, true);
  assert.deepEqual(sent.goal, { messages: [{ message_id: null, text: FIRST }, { message_id: id, text: later }] });
  const { before, after } = without(sent);
  assert.ok(!before.includes("Still open") && after.includes(`Still open: ${FIRST}`), sent.input.content);
  // Its host's seconds count from when the server takes them in: the clock stands until then.
  await waits(at, goalId(at.run), T + 2 * MINUTE);
  at.host.say = TAKEN;
  await at.on(T + 2 * MINUTE, 2);
  assert.deepEqual(at.hands()[1], { ...sent, fired_at: at.hands()[1].fired_at }, "the same wake");
  await atHost(at, goalId(at.run));
  assert.equal((await at.deliver(at.hands()[1])).status, 202);
  await at.messages(3);
  await goalWake(at, T + 10 * MINUTE);
  await at.on(T + 10 * MINUTE, 3);
  assert.deepEqual(at.hands()[2].goal, sent.goal, "a server's wake adds nothing to the goal");
});

test("a message too long to repeat is in neither the text nor the mark, never cut; the text says that one is left out", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const id = await write(at, "x".repeat(15_000));
  await at.messages(2);
  await goalWake(at, T + MINUTE);
  await at.on(T + MINUTE, 1);
  const [{ goal, input }] = at.hands();
  assert.deepEqual(goal.messages, [{ message_id: null, text: FIRST }]);
  assert.ok(!JSON.stringify(goal).includes(id) && !input.content.includes("xxx") && input.content.length < 18_000);
  assert.match(input.content, /One message of theirs is too long to repeat/);
});

test("a wake of the run's own has no such mark when it is due together with the server's", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await goalWake(at, T + MINUTE);
  await at.on(T + MINUTE, 1);
  const [both] = at.hands();
  assert.equal("goal" in both, false);
  assert.match(both.input.content, /^You are awake again because of a wake you set yourself\. /);
  assert.equal((await at.deliver(both)).status, 202);
  await follow(at.api, at.run, ["completed"]);
});
