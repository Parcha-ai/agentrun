// AGENTRUN_RUN_GOES_ON on a server: what a turn's end asks of its reader and of the run's close, on pi and on the command
// line harnesses. The wake's row is the store's; here is what its close is told.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { agent, follow, scratch } from "./support.mjs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { goalTold } from "../dist/goal-told.js";
import { GOAL, runEntries, server as serverOf } from "./goes-on-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { firings } from "./trigger-support.mjs";

/** The server of goes-on-support.mjs, on the store this run of the file is for. */
const server = async (...given) => {
  await serverStoreOnTarget();
  return serverOf(...given);
};

for (const harness of [undefined, "claude-agent", "codex"]) {
  test(`${harness ?? "pi"}: a turn that ends with no wake set is read once, by a call that holds the goal and the turn alone, and the close sets the server's wake`, async (t) => {
    const { api, store, closes, asked, start, answers, lines } = await server(t, { answer: "not_yet", reason: "The list is old." }, { route: harness });
    const run = await start("keeper", { harness });
    const { rows } = await follow(api, run, ["completed"], { deadlineMs: 60_000 });
    const [request, ...others] = asked();
    assert.ok(request, lines.join("\n"));
    assert.equal(others.length, 0);
    // A run on one of the readers is read by its own model, any other by the first of them.
    if (harness) assert.match(request.model, harness === "codex" ? /gpt-6\.3-astra$/ : /claude-opus-5-6$/);
    assert.deepEqual(request.tools, ["answer"]);
    assert.deepEqual(request.messages.map(({ role }) => role), ["user"], "none of the session's history");
    const whole = JSON.stringify(request);
    assert.ok(whole.includes(GOAL) && whole.includes("Turn over."));
    assert.ok(!whole.includes("secret plan"), "none of the session's instructions");
    const [{ answer, reason, at, model }] = await answers(run);
    if (harness) assert.equal(model, request.model);
    assert.deepEqual([answer, reason], ["not_yet", "The list is old."]);
    if (harness === "claude-agent") {
      const { models } = (await store.runs.get(run)).metrics;
      assert.deepEqual(Object.entries(models).filter(([name]) => /opus/.test(name)).map(([, requests]) => requests), [1], `the reading is in the run's cost, by its model: ${JSON.stringify(models)}`);
    }
    assert.deepEqual(closes.map(({ wake }) => wake?.set && { ...wake.set, target: { run_id: wake.set.target.run_id, wake: wake.set.target.wake } }), [{ target: { run_id: run, wake: { by: "run", goal: true, reason: "The list is old." } }, nextAt: at }]);
    assert.ok(!JSON.stringify(rows).includes("The list is old."), "nothing of it stands on the Timeline");
  });
}

test("done, or only the person: the close takes the server's wake away, and the run ends as it always did", async (t) => {
  const { api, closes, start, answers, reads } = await server(t, { answer: "done", reason: "It is there." });
  for (const [id, given, kept] of [["a", "done", "done"], ["b", "only_the_person", "person"]]) {
    reads({ answer: given, reason: "x" });
    const run = await start(id);
    await follow(api, run, ["completed"], { deadlineMs: 60_000 });
    assert.equal((await answers(run))[0].answer, kept);
    assert.equal((await api("GET", `/runs/${run}`)).body.review ?? null, null);
  }
  assert.deepEqual(closes.map(({ wake }) => wake), [{ clear: true }, { clear: true }]);
});

test("a run called done that waited for its person after all goes on at their message, as any run does", async (t) => {
  const { api, asked, start, answers } = await server(t, { answer: "done", reason: "The time is over." });
  const run = await start("keeper", { more: "\nAsk me whether it went out." });
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "It went out late." })).status, 202);
  for (let i = 0; (await answers(run)).length < 2; i++) { assert.ok(i < 1200); await new Promise((resolve) => setTimeout(resolve, 50)); }
  const goal = JSON.stringify(asked().at(-1).messages);
  assert.ok(goal.includes("It went out late.") && goal.includes("whether it went out"), "the goal is both messages");
});

test("a reader that gives no answer is asked once more, then the end is left unread and the wake comes", async (t) => {
  const { api, closes, asked, start, answers, lines } = await server(t, { text: "I think it is done." });
  const run = await start("keeper");
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  assert.equal(asked().length, 2, lines.join("\n"));
  assert.equal(lines.filter((line) => line.includes("the reader of its turn's end gave no answer")).length, 2);
  assert.equal((await answers(run))[0].answer, "unread");
  assert.ok(closes[0].wake.set);
});

test("a wake of the run's own stands: nobody is asked, and nothing is on the record", async (t) => {
  const { api, closes, asked, start, answers } = await server(t, { answer: "not_yet", reason: "x" });
  const run = await start("keeper", { more: `\nCalls ${JSON.stringify([["wake", { action: "set", reason: "look again", in_s: 3600 }]])}` });
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual([asked().length, (await answers(run)).length, closes.map(({ wake }) => wake)], [0, 0, [{ clear: true }]]);
});

test("a message that comes while the reader reads goes first: the answer is dropped, and the turn it starts is read", async (t) => {
  const hold = join(await scratch(t), "go");
  const { api, asked, start, answers, reads } = await server(t, { answer: "not_yet", reason: "dropped", hold });
  const run = await start("keeper");
  for (let i = 0; asked().length === 0; i++) { assert.ok(i < 1200); await new Promise((resolve) => setTimeout(resolve, 25)); }
  reads({ answer: "done", reason: "x" });
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "And the oats." })).status, 202);
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual((await answers(run)).map(({ answer }) => answer), ["done"]);
  assert.ok(JSON.stringify(asked().at(-1)).includes("And the oats."));
});

test("a stop while the reader reads is obeyed at once: the run ends stopped, with no wake and no answer", async (t) => {
  const hold = join(await scratch(t), "never");
  const { api, asked, closes, start, answers } = await server(t, { answer: "not_yet", reason: "x", hold });
  const run = await start("keeper");
  for (let i = 0; asked().length === 0; i++) { assert.ok(i < 1200); await new Promise((resolve) => setTimeout(resolve, 25)); }
  const from = Date.now();
  assert.ok((await api("POST", `/runs/${run}/stop`)).status < 300);
  await follow(api, run, ["input_required"], { deadlineMs: 20_000 });
  assert.ok(Date.now() - from < 15_000);
  assert.deepEqual([(await answers(run)).length, closes.filter(({ wake }) => wake?.set).length], [0, 0]);
});

test("a turn with no answer ends failed as it does today, unread, and its end sets the wake that opens it", async (t) => {
  const { api, asked, start, answers } = await server(t, { answer: "done", reason: "x" });
  const run = await start("keeper", { more: "\nSay nothing." });
  await follow(api, run, ["failed"], { deadlineMs: 60_000 });
  assert.deepEqual([asked().length, (await answers(run))[0].answer, (await api("GET", `/runs/${run}`)).body.goes_on], [0, "unanswered", true]);
});

test("a run a trigger started has no goal, so its end is as it always was; a person who writes in it later gives it theirs alone", async (t) => {
  const { api, asked, closes, answers } = await server(t, { answer: "not_yet", reason: "x" });
  assert.equal((await api("POST", "/agents", agent("orders", { tools: ["wake"] }))).status, 201);
  const made = await api("POST", "/triggers", { name: "orders", source: { kind: "webhook" }, target: { kind: "start_run", agent_id: "orders", input: { content: "Order 4 came in." }, max_cost_usd: 1 } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.ok((await api("POST", `/triggers/${made.body.id}/fire`, undefined, { "idempotency-key": "one" })).status < 300);
  const [{ run_id: run }] = await firings(api, made.body.id, 1);
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual([asked().length, (await answers(run)).length, closes.map(({ wake }) => wake)], [0, 0, [undefined]]);
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "Check the stock." })).status, 202);
  for (let i = 0; (await answers(run)).length === 0; i++) { assert.ok(i < 1200); await new Promise((resolve) => setTimeout(resolve, 50)); }
  const [request, ...others] = asked();
  assert.equal(others.length, 0);
  const goal = JSON.stringify(request.messages).split("THE SERVER SAYS")[0];
  assert.ok(goal.includes("Check the stock.") && !goal.includes("Order 4"));
});

test("switched off, by a run that set no wake where only those that did go on, or without the tool: as it always was", async (t) => {
  for (const [goes, tools] of [["", ["wake"]], ["wakes", ["wake"]], ["granted", []]]) {
    await t.test(`${goes || "off"}, ${tools.length} tools`, async (t) => {
      const { api, asked, closes, start, answers } = await server(t, { answer: "not_yet", reason: "x" }, { goes });
      const run = await start("keeper", { tools });
      await follow(api, run, ["completed"], { deadlineMs: 60_000 });
      assert.deepEqual([asked().length, (await answers(run)).length, closes.map(({ wake }) => wake)], [0, 0, [undefined]]);
    });
  }
});

test("on pi, what a run asks of its subagent is no word of its person's: neither the wake nor what the host is told holds it, before a stop or after it", async (t) => {
  const { api, store, start, answers } = await server(t, { answer: "not_yet", reason: "The list is old." });
  const task = "Look up the oat price.";
  const first = `${GOAL}\nCalls ${JSON.stringify([["subagent", { prompt: task }]])}`;
  const run = await start("keeper", { tools: ["wake", "subagent"], more: first.slice(GOAL.length) });
  const told = async (turns) => {
    for (let i = 0; (await answers(run)).length < turns || (await api("GET", `/runs/${run}`)).body.status !== "completed"; i++) { assert.ok(i < 1200); await new Promise((resolve) => setTimeout(resolve, 50)); }
    const { mark, shown } = await goalTold(store, run, BACKGROUND_CONTEXT);
    assert.ok(![...shown.messages, ...shown.before].some(({ text }) => text === task));
    return mark;
  };
  const write = async (content) => (await api("POST", `/runs/${run}/messages`, { content })).body.message_id;
  await told(1);
  assert.ok((await runEntries(store, run)).some(({ conversationId, kind, model }) => conversationId !== 1 && kind === "pi.user" && JSON.stringify(model).includes(task)), "the subagent had it");
  const oats = { message_id: await write("And the oats."), text: "And the oats." };
  assert.ok(oats.message_id);
  assert.deepEqual(await told(2), { messages: [{ message_id: null, text: first }, oats] });
  assert.ok((await api("POST", `/runs/${run}/stop`)).status < 300);
  const rye = { message_id: await write("Now the rye."), text: "Now the rye." };
  assert.deepEqual(await told(3), { messages: [rye], before_stop: [{ message_id: null, text: first }, oats] });
});

for (const [what, features, goes] of [["a budget for each turn, which no wake may open", { turn_budget_v1: true }, false], ["no such budget", undefined, true]]) {
  test(`a run on ${what}, its goal open: ${goes ? "it goes on, and its wake is set" : "it ends as it always did, nobody asked and no wake promised"}`, async (t) => {
    const { api, store, asked, closes, answers } = await server(t, { answer: "not_yet", reason: "The list is old." }, {
      inProcess: true,
      // The turn's counter, as a usage cut would read it: this store keeps no cut to read.
      opening: ({ runs }) => { if (features) runs.turnBudget = async () => ({ guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, turnId: "one", baselineSequence: 0 }); },
    });
    assert.equal((await api("POST", "/agents", agent("keeper", { tools: ["wake"] }))).status, 201);
    const { currentRevision: revisionId } = await store.agents.get("keeper");
    await store.runs.create({ id: "run-1", agentId: "keeper", revisionId }, { body: {
      input: { content: GOAL }, title: "Prices", place: { mode: "runner" }, max_cost_usd: 1,
      ...(features ? { features, host_scope: { source: "example", kind: "session", id: "scope-42", version: "1" }, turn_id: "one", turn_rates: { "*": 1 } } : {}),
    } });
    await follow(api, "run-1", ["completed"], { deadlineMs: 60_000 });
    const { goes_on } = (await api("GET", "/runs/run-1")).body;
    assert.deepEqual([asked().length, (await answers("run-1")).length, closes.filter(({ wake }) => wake?.set).length, goes_on ?? false], goes ? [1, 1, 1, true] : [0, 0, 0, false]);
  });
}
