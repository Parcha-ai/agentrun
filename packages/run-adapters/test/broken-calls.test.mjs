// The end of a turn whose model keeps sending a broken tool call: the model proxy counts the answers in a row that hold
// only such calls, read from the request itself, and refuses the sixth try unsent and unbooked. No network, no agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BROKEN_CALLS, BROKEN_CALLS_CODE, messagesBrokenRow, responsesBrokenRow, startModelProxy } from "@parcha/agentrun-kernel/host";

const KEY = "session-key-for-tests";
const user = (text = "go") => ({ role: "user", content: text });
const out = (id = "c") => ({ type: "function_call_output", call_id: id, output: "not run" });
const call = (args, id = "c") => ({ type: "function_call", call_id: id, name: "bash", arguments: args });
const said = (text = "Trying again.") => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const CUT = '{"command":"echo a; echo b';
const WHOLE = '{"command":"echo a"}';
const broken = (n, cut = () => CUT) => Array.from({ length: n }, (_, i) => [call(cut(i)), out()]).flat();
const rowIn = (...input) => responsesBrokenRow({ input });

test("Responses: only an answer whose calls are all broken counts, and a whole call or an answer in words alone ends the row", () => {
  assert.equal(rowIn(user(), ...broken(5)), 5);
  assert.equal(rowIn(user(), ...broken(3, (i) => `{"command":"${"x".repeat(i)}`)), 3, "different broken calls");
  assert.equal(rowIn(user(), said(), call(CUT), out(), said(), call(CUT), out()), 2, "words beside the call");
  assert.equal(rowIn(user(), ...broken(4), call(WHOLE), out(), ...broken(2)), 2, "a whole call between");
  assert.equal(rowIn(user(), ...broken(4), said(), user(), ...broken(1)), 1, "an answer in words between");
  assert.equal(rowIn(user(), call(CUT, "a"), call(CUT, "b"), out("a"), out("b")), 1, "two broken calls of one answer");
  assert.equal(rowIn(user(), ...broken(2), call(CUT, "a"), call(WHOLE, "b"), out("a"), out("b")), 0, "a whole call beside a broken one");
  assert.equal(rowIn(user(), ...broken(2), { type: "reasoning" }, call(CUT), out()), 3, "reasoning is no words");
  assert.equal(rowIn(user(), ...broken(2), user("a note"), call(CUT), out()), 3, "a note between");
});

test("Responses: a call that reads whole is never counted, whatever became of it", () => {
  for (const args of [WHOLE, "", "{}", '{"wrong":1}', "[]"]) assert.equal(rowIn(user(), ...broken(10, () => args)), 0, args);
  assert.equal(rowIn(user(), ...broken(3), { type: "custom_tool_call", call_id: "s", name: "exec", input: "await tools.bash({" }, { type: "custom_tool_call_output", call_id: "s", output: "SyntaxError" }), 0, "a script has no form to be broken");
  assert.equal(responsesBrokenRow({}), 0);
});

test("Messages: a call is broken by its client's own mark", () => {
  const mark = (block) => block.input?.marked === true;
  const use = (input) => ({ role: "assistant", content: [{ type: "text", text: "Trying." }, { type: "tool_use", id: "t", name: "bash", input }] });
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "not run", is_error: true }] };
  const rowOf = (...messages) => messagesBrokenRow({ messages }, mark);
  assert.equal(rowOf(user(), use({ marked: true }), result, use({ marked: true }), result), 2);
  assert.equal(rowOf(user(), use({ marked: true }), result, use({ command: "x" }), result), 0);
  assert.equal(rowOf(user(), use({ marked: true }), result, { role: "assistant", content: "Done." }, user()), 0);
});

/** A session's proxy whose client sends `ask(input, child)`; what was sent, booked and told. */
async function session(t, { ends = true } = {}) {
  const seen = { sent: 0, asked: 0, booked: 0, told: [] };
  const policy = {
    id: "test", routes: [{ method: "POST", path: "/v1/test" }],
    keyOf: (headers) => String(headers.authorization ?? "").replace(/^Bearer /, ""),
    authHeaders: () => ({}), apply: (body) => ({ ...body, model: "m" }), answers: (body) => body.side !== true,
    conversationFrom: (body) => body.child, taskOf: ({ headers }) => headers["x-task"], brokenCalls: (body) => responsesBrokenRow(body), usageOf: () => ({ input: 1, output: 1 }),
  };
  const proxy = await startModelProxy({
    policy, model: "m", origin: "https://provider.invalid", credential: () => "secret", price: () => 0.01, log: () => {},
    hooks: { beforeRequest: async () => void seen.asked++, afterRequest: async () => void seen.booked++ },
    ...(ends ? { onFinal: (message, code) => seen.told.push([message, code]) } : {}),
    fetch: async () => (seen.sent++, new Response("{}", { status: seen.status ?? 200, headers: { "content-type": "application/json" } })),
  }, KEY);
  t.after(() => proxy.close());
  const ask = async (input, { task, ...more } = {}) => {
    const answer = await fetch(`${proxy.url}/v1/test`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, ...(task ? { "x-task": task } : {}) }, body: JSON.stringify({ input, ...more }) });
    return { status: answer.status, text: await answer.text() };
  };
  return { proxy, seen, ask };
}

test("the sixth try is not sent, admitted or booked, the turn ends once in our words, and the next message has all five tries", async (t) => {
  const { proxy, seen, ask } = await session(t);
  for (let n = 0; n < 5; n++) assert.equal((await ask([user(), ...broken(n)])).status, 200);
  const refused = await ask([user(), ...broken(5)]);
  assert.equal(refused.status, 400);
  assert.ok(refused.text.includes(BROKEN_CALLS));
  assert.equal((await ask([user(), ...broken(5)])).status, 400, "asked again in the same turn");
  assert.deepEqual([seen.sent, seen.asked, seen.booked, seen.told], [5, 5, 5, [[BROKEN_CALLS, BROKEN_CALLS_CODE]]]);
  proxy.openTurn();
  for (let n = 0; n < 5; n++) assert.equal((await ask([user(), ...broken(5), user("again"), ...broken(n)])).status, 200, `try ${n + 1} after the message`);
  assert.equal((await ask([user(), ...broken(5), user("again"), ...broken(5)])).status, 400);
  assert.equal(seen.sent, 10);
});

test("a message in the middle of a turn starts the count again, and a whole call takes back what was not counted", async (t) => {
  const { proxy, seen, ask } = await session(t);
  await ask([user(), ...broken(3)]);
  proxy.message();
  for (let n = 3; n < 8; n++) assert.equal((await ask([user(), ...broken(3), user("wait"), ...broken(n - 3)])).status, 200);
  assert.equal((await ask([user(), ...broken(3), user("wait"), ...broken(5)])).status, 400);
  proxy.openTurn();
  const past = [user(), ...broken(8), user("again")];
  await ask(past);
  await ask([...past, call(WHOLE), out()]);
  for (let n = 1; n < 5; n++) assert.equal((await ask([...past, call(WHOLE), out(), ...broken(n)])).status, 200);
  assert.equal((await ask([...past, call(WHOLE), out(), ...broken(5)])).status, 400, "five after the whole call, not ten");
  assert.equal(seen.told.length, 2);
});

test("a process that takes the conversation up counts on from what it holds, up to a message it is given", async (t) => {
  const lost = await session(t);
  assert.equal((await lost.ask([user(), ...broken(4)])).status, 200);
  assert.equal((await lost.ask([user(), ...broken(5)])).status, 400);
  const later = await session(t);
  later.proxy.message();
  for (let n = 5; n < 10; n++) assert.equal((await later.ask([user(), ...broken(5), user("again"), ...broken(n - 5)])).status, 200);
  assert.equal((await later.ask([user(), ...broken(5), user("again"), ...broken(5)])).status, 400);
});

test("a sub-agent's five are its own: the turn goes on, and its next task or a person's message gives it all five tries", async (t) => {
  const { proxy, seen, ask } = await session(t);
  const child = { child: "agent-1", task: "t1" };
  for (let n = 0; n < 5; n++) await ask([user(), ...broken(n)], child);
  assert.equal((await ask([user(), ...broken(5)], child)).status, 400);
  assert.equal((await ask([user(), ...broken(5)], child)).status, 400, "asked again");
  assert.deepEqual([seen.sent, seen.told], [5, []], "the turn is not ended");
  assert.equal((await ask([user(), call(WHOLE), out()])).status, 200, "the main conversation goes on");
  assert.deepEqual([seen.sent, seen.booked], [6, 6]);
  const next = [
    [{ ...child, task: "t2" }, () => {}],
    [{ ...child, task: "t2" }, () => proxy.message("agent-1")],
    [{ ...child, task: "t2" }, () => proxy.message()],
  ];
  for (const [i, [who, give]] of next.entries()) {
    const past = [user(), ...broken(5 * (i + 1)), user("next task")];
    give();
    for (let n = 0; n < 5; n++) assert.equal((await ask([...past, ...broken(n)], who)).status, 200, `${i} ${n}`);
    assert.equal((await ask([...past, ...broken(5)], who)).status, 400, String(i));
  }
  proxy.message("agent-2");
  assert.equal((await ask([user(), ...broken(5)], next[0][0])).status, 400, "a message to another sub-agent is not its own");
});

test("a side call is never counted, and without onFinal the refusal alone ends the asking", async (t) => {
  const { seen, ask } = await session(t, { ends: false });
  assert.equal((await ask([user(), ...broken(4)])).status, 200);
  assert.equal((await ask([user(), ...broken(9)], { side: true })).status, 200);
  assert.equal((await ask([user(), ...broken(5)])).status, 400);
  assert.equal((await ask([user(), ...broken(5)])).status, 400);
  assert.equal(seen.sent, 2);
});

test("a client that writes the refusal down, goes on by itself or sums up, and asks again is still refused", async (t) => {
  const { proxy, seen, ask } = await session(t);
  const refusals = [[said(`API Error: 400 ${BROKEN_CALLS}`)], [user(`Error: ${BROKEN_CALLS}`)], [said(BROKEN_CALLS), user(BROKEN_CALLS)], [user("Continue from where you left off.")]];
  for (const more of [{}, { child: "agent-1" }]) {
    assert.equal((await ask([user(), ...broken(4)], more)).status, 200);
    assert.equal((await ask([user(), ...broken(5)], more)).status, 400);
    for (const written of refusals) assert.equal((await ask([user(), ...broken(5), ...written], more)).status, 400, JSON.stringify([written, more]));
    assert.equal((await ask([user("A summary."), ...broken(1)], more)).status, 400, "its own summary");
  }
  assert.equal(seen.sent, 2);
  proxy.openTurn();
  assert.equal((await ask([user(), ...broken(5), said(BROKEN_CALLS), user("again")])).status, 200);
});

test("an answer the provider refused in between neither counts nor starts the count again", async (t) => {
  const { seen, ask } = await session(t);
  assert.equal((await ask([user(), ...broken(4)])).status, 200);
  seen.status = 429;
  for (let n = 0; n < 6; n++) assert.equal((await ask([user(), ...broken(4)])).status, 429);
  seen.status = undefined;
  assert.equal((await ask([user(), ...broken(4)])).status, 200);
  assert.equal((await ask([user(), ...broken(5)])).status, 400);
  assert.equal(seen.sent, 8);
});
