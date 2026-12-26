// A request for a summary made to fit its model's window (src/host/summary-fit.ts): what is shortened, in which order, and
// how often a client is told to ask again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { refusedForLength, shortenedInput, SUMMARY_KEPT_MAX, SUMMARY_TOO_LONG, summaryFit, withNewItems } from "../dist/host/index.js";
import { middleOut } from "../dist/process/index.js";

const said = (role, text) => ({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
const call = (id, text) => ({ type: "function_call", call_id: id, name: "write", arguments: JSON.stringify({ text }) });
const result = (id, output) => ({ type: "function_call_output", call_id: id, output });
const ask = said("user", "SUMMARIZE NOW");
const never = () => false;
const size = (value) => JSON.stringify(value).length;
const LEFT_OUT = /\[\.\.\. [\d,]+ characters left out \.\.\.\]/;

test("middleOut counts what it leaves out and never halves a character pair", () => {
  assert.equal(middleOut("abcdef".repeat(100), 100), `${"abcdef".repeat(100).slice(0, 50)}\n[... 500 characters left out ...]\n${"abcdef".repeat(100).slice(-50)}`);
  // A pair stands across the end of the kept beginning, and one across the start of the kept end.
  const text = `${"a".repeat(49)}😀${"b".repeat(300)}😀${"c".repeat(49)}`;
  const cut = middleOut(text, 100);
  assert.ok(cut.isWellFormed());
  assert.equal(cut, `${"a".repeat(49)}\n[... 304 characters left out ...]\n${"c".repeat(49)}`);
  assert.equal(middleOut("short", 100), "short");
  assert.equal(middleOut("a".repeat(110), 100), "a".repeat(110), "a text the line would make longer stays");
});

test("only as much is shortened as it takes, the oldest calls first; the rest is the same", () => {
  const input = [said("user", "TASK"), call("1", "x".repeat(9_000)), result("1", "ok"), call("2", "y".repeat(9_000)), result("2", "ok"), said("assistant", "done"), ask];
  const cut = shortenedInput(input, size(input) - 5_000, never);
  assert.ok(size(cut) <= size(input) - 5_000);
  assert.match(cut[1].arguments, LEFT_OUT);
  assert.equal(typeof JSON.parse(cut[1].arguments).text, "string", "a call's arguments stay JSON");
  assert.deepEqual(cut.toSpliced(1, 1), input.toSpliced(1, 1));
});

test("the order: calls, answers, results, whole old calls, the person's messages, an earlier summary, the first and newest message", () => {
  const long = (letter) => letter.repeat(5_000);
  const input = [said("user", long("a")), said("user", `EARLIER ${long("b")}`), said("user", long("c")), call("1", long("d")), result("1", long("e")), said("assistant", long("f")), said("user", long("g")), ask];
  const names = ["first", "earlier", "between", "call", "result", "answer", "newest"];
  const isEarlier = (item) => JSON.stringify(item).includes("EARLIER");
  const order = [];
  for (let most = size(input); most > 1_000; most -= 250) {
    const cut = shortenedInput(input, most, isEarlier);
    if (!cut) break;
    assert.ok(size(cut) <= most);
    assert.deepEqual(cut.at(-1), ask, "what asks for the summary is never touched");
    for (const [at, name] of names.entries()) if (!order.includes(name) && !cut.some((item) => size(item) === size(input[at]))) order.push(name);
    const letters = JSON.stringify(cut);
    for (const [at, letter] of [..."abcdefg"].entries()) if (!order.includes(names[at]) && !letters.includes(long(letter))) order.push(names[at]);
  }
  assert.deepEqual(order, ["call", "answer", "result", "between", "earlier", "first", "newest"]);
});

test("many short calls: whole old calls go with their results, one line in their place; one still open stays", () => {
  const input = [said("user", "TASK"), ...Array.from({ length: 400 }, (_, i) => [call(`c${i}`, "z".repeat(300)), result(`c${i}`, "ok ".repeat(100))]).flat(), call("open", "z".repeat(300)), ask];
  const cut = shortenedInput(input, 60_000, never);
  assert.ok(size(cut) <= 60_000);
  assert.deepEqual(cut[0], input[0]);
  assert.match(cut[1].content[0].text, /^\[\.\.\. \d+ calls with their results left out, [\d,]+ characters \.\.\.\]$/);
  assert.equal(cut.filter((item) => item.role === "user").length, 3, "one line for all of them");
  assert.deepEqual(cut.at(-2), input.at(-2));
  const ids = (type) => cut.filter((item) => item.type === type).map((item) => item.call_id);
  assert.deepEqual(ids("function_call").filter((id) => id !== "open"), ids("function_call_output"), "no call without its result, no result without its call");
});

test("the host's instructions are never touched, and what cannot fit is said so", () => {
  const input = [{ role: "system", content: "s".repeat(5_000) }, { role: "developer", content: "d".repeat(5_000) }, said("user", "u".repeat(5_000)), ask];
  const cut = shortenedInput(input, 11_500, never);
  assert.deepEqual(cut.slice(0, 2), input.slice(0, 2));
  assert.equal(shortenedInput(input, 9_000, never), undefined);
});

test("a secret is cut before a text is shortened", () => {
  const secret = "sk-THE-WHOLE-SECRET";
  const input = [said("user", "TASK"), call("1", `${"x".repeat(985)}${secret}${"y".repeat(9_000)}`), result("1", "ok"), said("assistant", "ok"), ask];
  const cut = JSON.stringify(shortenedInput(input, 4_000, never, (text) => text.replaceAll(secret, "[cut]")));
  assert.match(cut, LEFT_OUT);
  assert.doesNotMatch(cut, /sk-THE/);
});

test("withNewItems: the refused input, and a message sent since, before what asks for the summary", () => {
  const kept = [said("user", "ONE"), call("1", "x"), result("1", "y"), said("user", "go on"), said("user", "go on"), ask];
  const more = said("user", "SENT SINCE");
  assert.deepEqual(withNewItems(kept, kept.slice(1)), kept, "the client dropped its oldest item");
  assert.deepEqual(withNewItems(kept, [...kept.slice(2, -1), more, ask]), [...kept.slice(0, -1), more, ask]);
  assert.deepEqual(withNewItems(kept, [...kept.slice(0, -1), said("user", "go on"), ask]).filter((item) => size(item) === size(said("user", "go on"))).length, 3, "the same words said once more are kept");
});

test("refusedForLength: a refusal for length by its code or its words, never a rate limit", () => {
  const of = (error) => refusedForLength(JSON.stringify({ error }));
  assert.ok(of({ code: "context_length_exceeded", message: "" }));
  assert.ok(of({ message: "Your input exceeds the context window of this model." }));
  assert.ok(refusedForLength(JSON.stringify({ type: "response.failed", response: { error: { code: "context_length_exceeded" } } })));
  assert.ok(refusedForLength(JSON.stringify({ type: "error", code: "context_length_exceeded", message: "" })));
  assert.ok(!of({ code: "rate_limit_exceeded", message: "Request too large for the context window: tokens per min" }));
  assert.ok(!of({ code: "server_is_overloaded", message: "Try again." }));
  assert.ok(!refusedForLength("<html>"));
});

const REFUSED = () => new Response(JSON.stringify({ error: { code: "context_length_exceeded", message: "too long" } }), { status: 400, headers: { "content-type": "application/json" } });
const made = (more = {}) => {
  let shortened = 0;
  const fit = summaryFit({ window: 20_000, drops: true, isSummary: (body) => JSON.stringify(body.input.at(-1)) === JSON.stringify(ask), of: (body) => ({ conversation: body.of ?? "one", turn: body.turn ?? "t" }), isEarlier: never, again: { error: { code: "ask_again" }, headers: { "x-should-retry": "true" } }, shortened: () => { shortened += 1; }, ...more });
  /** One request: the body it goes out as and what its client reads of `upstream`. */
  const send = async (body, upstream = () => new Response("fine")) => {
    const context = {};
    const out = await fit.fit(body, body, context);
    const { answer, said } = await fit.answered(context, upstream(), () => {});
    fit.settled(context);
    return { out, said, status: answer.status, headers: answer.headers, text: await answer.text() };
  };
  return { fit, send, shortened: () => shortened };
};
// A model whose tokens are not counted here: at most 3 characters a token, at least 8.
const body = (characters, more = {}) => ({ model: "someone-elses", input: [said("user", "TASK"), call("1", "x".repeat(characters)), result("1", "ok"), said("assistant", "ok"), ask], ...more });

test("a summary's request goes out as it is; refused for its length, the client asks once more and that one fits", async () => {
  const { send, shortened } = made();
  const long = body(90_000);
  const first = await send(long, REFUSED);
  assert.equal(first.out, long);
  assert.equal(first.status, 400);
  assert.equal(JSON.parse(first.text).error.code, "ask_again");
  assert.equal(first.headers.get("x-should-retry"), "true");
  const second = await send({ ...long, input: long.input.slice(1) });
  assert.ok(size(second.out) / 3 < 20_000);
  assert.deepEqual(second.out.input[0], long.input[0], "the item its client dropped is back");
  assert.equal(second.text, "fine");
  assert.equal(shortened(), 1);
});

test("refused twice: words on which no client asks again, and nothing is kept", async () => {
  const { send } = made();
  const long = body(90_000);
  await send(long, REFUSED);
  const second = await send(long, REFUSED);
  assert.equal(second.status, 400);
  assert.equal(JSON.parse(second.text).error.message, SUMMARY_TOO_LONG);
  assert.equal(second.headers.get("x-should-retry"), null);
  assert.equal((await send(long)).out, long, "a new summary begins again");
});

test("certainly past the window: shortened at once, and that is the only request", async () => {
  const { send } = made();
  const first = await send(body(400_000), REFUSED);
  assert.ok(size(first.out) / 3 < 20_000);
  assert.equal(JSON.parse(first.text).error.message, SUMMARY_TOO_LONG);
});

test("a busy provider neither uses up the second request nor sets it off", async () => {
  const { send } = made();
  const long = body(90_000);
  for (const status of [429, 503]) {
    const busy = await send(long, () => new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "context window tokens per min" } }), { status }));
    assert.equal(busy.status, status);
    assert.equal(busy.out, long);
  }
  await send(long, REFUSED);
  assert.equal((await send(long, () => new Response("busy", { status: 503 }))).status, 503);
  const after = await send(long);
  assert.ok(size(after.out) / 3 < 20_000, "still the second request of this summary");
});

test("what was kept is for the same conversation and turn, and for a summary alone", async () => {
  const long = body(90_000);
  const next = { ...long, input: long.input.slice(1) };
  for (const [name, between] of Object.entries({ turn: { ...next, turn: "later" }, conversation: { ...next, of: "other" } })) {
    const { send } = made();
    await send(long, REFUSED);
    assert.equal((await send(between)).out, between, name);
  }
  const { send } = made();
  await send(long, REFUSED);
  const other = { ...long, input: long.input.slice(0, -1) };
  assert.equal((await send(other)).out, other);
  assert.equal((await send(next)).out, next, "another request of the conversation ended it");
  const big = body(SUMMARY_KEPT_MAX);
  const fresh = made({ window: 5_000_000 });
  await fresh.send(big, REFUSED);
  assert.ok(!JSON.stringify((await fresh.send({ ...big, input: big.input.slice(1) })).out).includes("TASK"), "over the limit nothing is kept");
});

test("the second request waits until the first is booked", async () => {
  const { fit } = made();
  const long = body(90_000);
  const first = {};
  await fit.fit(long, long, first);
  await fit.answered(first, REFUSED(), () => {});
  let out;
  const second = fit.fit(long, long, {}).then((made) => { out = made; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(out, undefined);
  fit.settled(first);
  await second;
  assert.ok(out);
});

const stream = (...events) => () => new Response(new ReadableStream({ start(controller) { for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)); controller.close(); } }), { headers: { "content-type": "text/event-stream" } });

test("a refusal inside the stream reads as a refusal; every other stream passes whole", async () => {
  const opening = [{ type: "response.created", response: {} }, { type: "response.in_progress", response: {} }];
  const refusals = [{ type: "response.failed", response: { error: { code: "context_length_exceeded", message: "" } } }, { type: "error", code: "context_length_exceeded", message: "" }];
  for (const event of refusals) assert.equal(JSON.parse((await made().send(body(10), stream(...opening, event))).text).error.code, "ask_again");
  const others = [[...opening, { type: "response.output_text.delta", delta: "😀 context window" }, { type: "response.completed" }], [...opening, { type: "response.failed", response: { error: { code: "server_error", message: "Try again." } } }], opening, []];
  for (const events of others) assert.equal((await made().send(body(10), stream(...events))).text, await stream(...events)().text());
});

test("the host's own requests pass", async () => {
  const { fit } = made();
  const long = body(400_000);
  assert.equal(await fit.fit(long, long, { host: "learned_workflow" }), long);
  assert.equal(await fit.fit(long, long, undefined), long);
});
