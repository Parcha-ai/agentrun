// A helper's request refused for the run's key, on a turn of an ACP agent behind Grok's proxy: the turn ends in the host's
// words and the run's record of the refusal is filled. The agent is the fake ACP agent and the gateway a scripted origin:
// no vendor program runs here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { modelPortFor } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { GROK_COMPACTION, GROK_PROXY_ENV, grokProxy } from "@parcha/agentrun-harness-acp";
import { gatewayRefusalOf, refusalSentence, refusalsOfTurn } from "../dist/gateway-refusal.js";
import { fakeAnthropic } from "../../run-adapters-acp/test/fake-anthropic.mjs";
import { fakeRecipe, openSession, scratch, tool, until } from "../../run-adapters-acp/test/helpers.mjs";

process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = "off";

const GROK = JSON.parse(readFileSync(new URL("../../run-adapters-acp/test/fixtures/grok-requests.json", import.meta.url), "utf8"));
const SPENT = JSON.stringify({ error: { message: "Budget has been exceeded! Current cost: 1.2, Max budget: 1.0", type: "budget_exceeded" } });
// A spent budget is answered 422, and 400 is kept for other releases: every row runs at both.
const price = (model, u) => (u.input + u.output * 5) / 1e6;
const { tools: _, tool_choice: __, ...step } = { ...GROK.turn.body, model: "grok-4.7" };
const summary = { ...step, temperature: 1, max_tokens: 500_000, system: [{ type: "text", text: `${GROK_COMPACTION} You MUST follow the instructions.` }], messages: [{ role: "user", content: [{ type: "text", text: "the transcript" }] }] };

/** A turn of the fake agent doing `script`, its proxy Grok's on a LiteLLM gateway that answers its nth request by
 *  `refused(n)`, the refusals held as the run's loop holds them. */
async function turnRefusing(REFUSED, t, script, refused, { hold } = {}) {
  let n = 0;
  const origin = await fakeAnthropic({ step: async () => {
    const nth = ++n;
    await hold?.(nth);
    return refused(nth) ? { refusal: REFUSED } : { text: "done" };
  } });
  t.after(() => origin.close());
  const store = memorySessionStore();
  const writer = await store.open("s1");
  const seen = [];
  const booking = await modelPortFor(writer, { key: "s1", onEvent: (event) => event.type === "request_end" && seen.push({ usd: event.usage.usd, output: event.usage.output, cut: event.usage.cut }) });
  booking.seen = seen;
  const refusals = refusalsOfTurn();
  const models = { ...booking.models, refusalWords: (said, conversation) => {
    if (said === undefined) return void refusals.sent(conversation);
    const refusal = gatewayRefusalOf(said);
    refusals.heard(refusal, conversation);
    return refusalSentence(refusal);
  } };
  const factory = grokProxy({ model: "grok-4.7", provider: { origin: origin.url, credential: () => "dummy-provider-secret", gateway: "litellm" }, price, log: () => {}, caller: async () => undefined });
  let made;
  const proxy = async (drive) => (made = await factory({ ...drive, models, tools: ["echo"] }));
  let waiting = 0;
  const wait = tool("wait", (_args, context) => new Promise((_, reject) => {
    waiting += 1;
    context?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  }));
  const recipe = fakeRecipe(scratch(), { script }, { billing: { kind: "proxy" } });
  const { session, events } = await openSession(t, recipe, { store, writer, models: booking.models, tools: [wait], options: { proxy } });
  await session.send("go");
  const ended = session.turnEnd().then((end) => end, (error) => ({ status: "failed", error: String(error?.message ?? error) }));
  const post = async (body) => {
    const headers = Object.fromEntries(Object.entries(GROK.turn.headers).map(([k, v]) => [k, v.replace("<key>", made.env[GROK_PROXY_ENV.key]).replace("<model>", "grok-4.7")]));
    const answer = await fetch(`${made.env[GROK_PROXY_ENV.url]}/messages`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: answer.status, text: await answer.text() };
  };
  return { session, origin, booking, refusals, events, ended, post, waiting: (times = 1) => until(() => waiting >= times, "the turn to be in its call") };
}

const SENTENCE = refusalSentence(gatewayRefusalOf("Budget has been exceeded!"));
const times = (text) => String(text).split(SENTENCE).length - 1;

for (const status of [400, 422]) {
  const turn = turnRefusing.bind(null, { status, body: SPENT });

  test(`${status}: a helper refused first, the turn's own request never asked: the turn fails once in the host's words, and the refusal is recorded`, { timeout: 60_000 }, async (t) => {
    const { origin, refusals, events, ended, post, waiting } = await turn(t, [{ call: "wait", args: {} }], () => true);
    await waiting();
    await post(summary);
    const end = await ended;
    assert.notEqual(end.status, "completed", JSON.stringify(end));
    assert.equal(times(end.error), 1, JSON.stringify(end));
    assert.deepEqual(events.filter((event) => event.type === "turn_end").map((event) => event.status), ["failed"], "the turn ends once");
    assert.equal(origin.requests.length, 1);
    const record = refusals.record({ state: "failed", summary: end.error }, true);
    assert.equal(record?.refusal?.state, "over", JSON.stringify(record));
  });

  test(`${status}: an answer finished, then a helper refused while the turn still runs: the turn fails in the host's words, and the answer is counted once`, { timeout: 60_000 }, async (t) => {
    const { origin, booking, refusals, ended, post, waiting } = await turn(t, [{ call: "wait", args: {} }], (n) => n === 2);
    await waiting();
    assert.equal((await post({ ...GROK.turn.body, model: "grok-4.7" })).status, 200);
    const spent = booking.spentUsd();
    await post(summary);
    const end = await ended;
    assert.notEqual(end.status, "completed", JSON.stringify(end));
    assert.equal(times(end.error), 1, JSON.stringify(end));
    assert.equal(booking.spentUsd(), spent);
    assert.equal(spent, price("", { input: 1000, output: 100 }));
    assert.equal(origin.requests.length, 2);
    assert.equal(refusals.record({ state: "failed", summary: end.error }, true)?.refusal?.state, "over");
  });

  test(`${status}: an answer finished and the turn over, then a helper refused: the turn stays completed and records no refusal`, { timeout: 60_000 }, async (t) => {
    const { origin, refusals, events, ended, post } = await turn(t, [{ say: "done" }], () => true);
    const end = await ended;
    assert.equal(end.status, "completed", JSON.stringify(end));
    const helper = await post(summary).then((answer) => answer.text, (error) => `no proxy: ${error.cause?.code}`);
    assert.ok(helper.includes("gateway_refusal"), helper);
    assert.equal(origin.requests.length, 1);
    assert.deepEqual(events.filter((event) => event.type === "turn_end").map((event) => event.status), ["completed"]);
    assert.deepEqual(refusals.record({ state: "ended" }, true), { refusal: null });
  });

  test(`${status}: a request already under way when the refusal lands: the halt ends the turn once, and the request is booked once`, { timeout: 60_000 }, async (t) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const { origin, booking, events, ended, post, waiting } = await turn(t, [{ call: "wait", args: {} }], (n) => n === 2, { hold: (n) => (n === 1 ? held : undefined) });
    await waiting();
    const first = post({ ...GROK.turn.body, model: "grok-4.7" }).then((answer) => answer, (error) => ({ cut: String(error.cause?.code ?? error.message) }));
    await until(() => origin.requests.length === 1, "the first request at the gateway");
    await post(summary);
    const end = await ended;
    release();
    const answer = await first;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(answer.status, 200, "the halt does not cut it here: it finishes after the turn ended");
    assert.deepEqual(booking.seen.map((each) => each.usd), [0, price("", { input: 1000, output: 100 })], "the refused one at nothing, this one once");
    assert.deepEqual(events.filter((event) => event.type === "turn_end").map((event) => event.status), ["failed"]);
  });

  test(`${status}: the next turn after a halt asks the gateway again, hears one refusal and ends once`, { timeout: 60_000 }, async (t) => {
    const { session, origin, events, ended, post, waiting } = await turn(t, [{ call: "wait", args: {} }, { call: "wait", args: {} }], () => true);
    await waiting();
    await post(summary);
    await ended;
    await session.send("and on");
    const next = session.turnEnd().then((end) => end, (error) => ({ status: "failed", error: String(error?.message ?? error) }));
    await waiting(2);
    await post({ ...GROK.turn.body, model: "grok-4.7" });
    const end = await next;
    assert.equal(times(end.error), 1, JSON.stringify(end));
    assert.equal(origin.requests.length, 2);
    assert.deepEqual(events.filter((event) => event.type === "turn_end").map((event) => event.status), ["failed", "failed"]);
  });
}
