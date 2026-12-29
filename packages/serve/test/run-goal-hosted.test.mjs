// The server's own wake (store/goal-row.ts) as a launch hook's host is handed it: whose words each part of it is, by id and
// word for word, and that the run says it goes on for as long as the wake is to come.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { goalTarget } from "../dist/run-wakes.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { atHost, hostedOn, iso, keep, MINUTE, T, TAKEN } from "./run-wake-host-support.mjs";
import { follow, withEnv } from "./support.mjs";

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
const goesOn = async (at) => (await at.api("GET", `/runs/${at.run}`)).body.goes_on;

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
  assert.equal(await goesOn(at), true, "its host said keep");
  at.host.say = TAKEN;
  await at.on(T + 2 * MINUTE, 2);
  assert.deepEqual(at.hands()[1], { ...sent, fired_at: at.hands()[1].fired_at }, "the same wake");
  await atHost(at, goalId(at.run));
  assert.equal(await goesOn(at), true, "its host has it");
  assert.equal((await at.deliver(at.hands()[1])).status, 202);
  await at.messages(3);
  assert.equal(await goesOn(at), undefined, "the turn ended and nothing is set");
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

for (const [what, slept] of [["with the server's wake to come", true], ["that no server's wake was ever set for (done, or only the person)", false]]) {
  test(`after a Stop of a sleeping run ${what}, the goal is what the person writes next, and what stood before it is background`, { timeout: 120_000 }, async (t) => {
    withEnv(t, { AGENTRUN_RUN_GOES_ON: "granted" });
    const at = await hosted(t);
    // The time of a person's words is the machine's own.
    const begin = Math.ceil(Date.now() / 1000) * 1000;
    at.clock.to(iso(begin));
    if (slept) await goalWake(at, begin + 10 * MINUTE);
    assert.equal((await at.api("POST", `/runs/${at.run}/stop`)).status, 200);
    assert.equal(await goesOn(at), undefined);
    const stopped = await at.row(goalId(at.run));
    assert.deepEqual([stopped.enabled, stopped.nextAt, stopped.target.wake.stopped], [false, null, begin]);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, begin - Date.now()) + 20));
    const id = await write(at, "Only list the titles.");
    await at.messages(2);
    await goalWake(at, begin + MINUTE);
    await at.on(begin + MINUTE, 1);
    const [sent] = at.hands();
    assert.deepEqual(sent.goal, { messages: [{ message_id: id, text: "Only list the titles." }], before_stop: [{ message_id: null, text: FIRST }] });
    without(sent);
  });
}

test("with the server not keeping runs going, a Stop of a sleeping run writes nothing", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  assert.equal((await at.api("POST", `/runs/${at.run}/stop`)).status, 200);
  assert.equal((await at.row(goalId(at.run))) ?? null, null);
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
  assert.equal(await goesOn(at), undefined);
});
