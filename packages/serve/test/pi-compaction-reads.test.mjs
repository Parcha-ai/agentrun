// What pi's tool results still bring back around a summary (the kernel's summaryRoom and resultsEnd), by window: a job of
// forty reads gets none cut to nothing, its summaries are few and each paid for once, and a cap reached on the way rests it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { capRun, quiet, specCap } from "./adapter-pi-cap-support.mjs";
import { hostTools } from "./conformance-pi-adapter.mjs";
import { stores } from "./runner-support.mjs";

const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");

const PRICE = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 };
const tokens = (count) => "word ".repeat(Math.round((count * 3.5) / 5));
const textOf = (content) => (typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));
/** How long a summary is, in tokens, when a job does not say. */
const SUMMARY = 2_860;

/** A run whose model reads `reads` times, `together` calls an answer, `size` tokens each. `system`: how long the system
 *  prompt is, in tokens; `longest`: each summary takes all it may. `sent`: each request, with what the reads new in it
 *  brought back; `held` and `booked`: the run's records of its requests. */
async function job(t, { window, size, reads = 40, together = 1, capUsd, system = 10, longest = false }) {
  const sent = [];
  const known = new Set();
  let served = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(String(init.body));
    const summary = !body.tools?.length;
    const input = Math.ceil(JSON.stringify(body.messages).length / 3.5);
    const most = body.max_tokens ?? body.max_completion_tokens;
    const back = body.messages.filter((one) => one.role === "tool" && !known.has(one.tool_call_id));
    for (const one of back) known.add(one.tool_call_id);
    const go = !summary && served < reads;
    const output = summary ? (longest ? most : SUMMARY) : 20;
    sent.push({ summary, input, most, output, back: back.map((one) => textOf(one.content)) });
    const calls = go ? Array.from({ length: together }, (_, index) => ({ index, id: `call_${sent.length}_${index}`, type: "function", function: { name: "read", arguments: "{}" } })) : [];
    served += calls.length;
    const base = { id: `c${sent.length}`, created: 0, model: body.model, object: "chat.completion.chunk" };
    const chunks = [
      { ...base, choices: [{ index: 0, delta: { role: "assistant", ...(go ? { tool_calls: calls } : { content: summary ? tokens(output) : "Done." }) }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: go ? "tool_calls" : "stop" }], usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } },
    ];
    return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  // GPT-4.1 takes 1,047,576 tokens itself, so the session's window alone decides.
  const route = await routeOf("openrouter/openai/gpt-4.1", { OPENROUTER_API_KEY: "not-a-secret-x" }, "default", PI_WIRES, fetch);
  const tools = hostTools({ read: { name: "read", replaySafe: true, run: async () => tokens(size) } });
  const specOf = () => (_claim, run) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: route.model, provider: route.provider, like: { ...route.like, contextWindow: window }, price: route.price, fetch: route.fetch }),
    session: { key: "root", label: "root", system: [tokens(system)], tools, context: "fresh", contextWindow: window },
    input: "Read the file in parts.",
    hooks: quiet,
    gate: () => "allow",
  });
  const { server, runners: [store] } = await stores();
  // The agent the run is on is there already (runner-support.mjs).
  const place = { store, server: new Proxy(server, { get: (target, name) => (name === "agents" ? { create: async () => {} } : Reflect.get(target, name, target)) }) };
  const { row } = await capRun(t, { specOf, storesOf: async () => place, ...(capUsd === undefined ? {} : { cap: specCap(capUsd) }), runCap: { capUsd: () => capUsd, modelOf: () => ({ id: "openai/gpt-4.1", api: "openai-completions", price: PRICE, outputCeiling: 32_000 }) }, ms: 100_000 });
  const { entries } = await journalRecords(server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const of = (kind) => entries.filter((entry) => entry.kind === kind).map((entry) => entry.data);
  return { row, sent, held: of("runner.request"), booked: of("runner.turn"), back: sent.flatMap((one) => one.back), summaries: sent.filter((one) => one.summary).length };
}
const lengths = (back) => back.map((text) => text.length).join(" ");
const nothing = (back) => back.filter((text) => text.startsWith("[not shown:")).length;
const usdOf = (list) => list.reduce((sum, one) => sum + one.usd, 0);

function bookedOnce({ sent, held, booked }) {
  assert.deepEqual([held.length, booked.length, new Set(booked.map((one) => one.turn)).size], [sent.length, sent.length, sent.length], "each request held once and booked once");
  const used = sent.reduce((sum, one) => sum + (one.input * PRICE.input + one.output * PRICE.output) / 1e6, 0);
  assert.ok(Math.abs(usdOf(booked) - used) < 1e-6, `booked $${usdOf(booked)}, used $${used}`);
}

// The window, the tokens a read, at least so many of the forty whole, at most so many summaries.
for (const [window, size, whole, most] of [
  [32_000, 1_500, 40, 5],
  [32_000, 4_000, 25, 14],
  [65_536, 1_500, 40, 2],
  [65_536, 4_000, 40, 6],
  [72_818, 4_000, 40, 6],
  [128_000, 4_000, 40, 2],
  [131_071, 4_000, 40, 2],
  [131_072, 4_000, 40, 2],
]) {
  test(`forty reads of ${size} tokens on a window of ${window}: none comes back with nothing, ${whole} at least whole, each request booked once`, { timeout: 150_000 }, async (t) => {
    const made = await job(t, { window, size });
    const { row, sent, back, summaries } = made;
    assert.equal(row.state, "ended", String(row.summary));
    assert.equal(back.length, 40);
    assert.equal(nothing(back), 0, lengths(back));
    const kept = back.filter((text) => text === tokens(size)).length;
    assert.ok(kept >= whole, `${kept} whole: ${lengths(back)}`);
    assert.ok(summaries >= 1 && summaries <= most, `${summaries} summaries`);
    assert.equal(sent.length, 41 + summaries, "one request a read, the answer, and the summaries");
    bookedOnce(made);
  });
}

for (const [together, reads] of [[1, 8], [4, 32]]) {
  test(`reads larger than a window of 32,000, ${together} an answer: each cut and saying so, a step between any two summaries, and none empty past the second answer`, { timeout: 150_000 }, async (t) => {
    const made = await job(t, { window: 32_000, size: 32_000, reads, together });
    const { row, sent, back, summaries } = made;
    assert.equal(row.state, "ended", String(row.summary));
    assert.equal(back.length, reads);
    // Four at once fill the window in the first answer, which a summary cannot drop: the four after it find no room.
    assert.equal(nothing(back.slice(2 * together)), 0, lengths(back));
    assert.ok(nothing(back) < together, lengths(back));
    for (const text of back) if (!text.startsWith("[not shown:")) assert.match(text, /\n\[kept \d+ of \d+ characters: [^\n]*\]$/, text.slice(-200));
    assert.ok(summaries >= 1 && summaries <= 8, `${summaries} summaries`);
    assert.ok(sent.every((one, at) => !one.summary || !sent[at + 1]?.summary), "a step after each summary");
    for (const one of sent) assert.ok(one.input + one.most <= 32_000, `${one.input} and ${one.most}`);
    bookedOnce(made);
  });
}

test("the longest summaries beside a system prompt of 4,000 tokens on a window of 32,000: a step between any two, and the job ends", { timeout: 150_000 }, async (t) => {
  const made = await job(t, { window: 32_000, size: 1_500, system: 4_000, longest: true });
  const { row, sent, back, summaries } = made;
  t.diagnostic(`${summaries} summaries, $${usdOf(made.booked).toFixed(2)}, reads: ${lengths(back)}`);
  assert.equal(row.state, "ended", String(row.summary));
  assert.equal(back.length, 40);
  assert.equal(nothing(back), 0, lengths(back));
  assert.ok(sent.every((one, at) => !one.summary || !sent[at + 1]?.summary), "a step after each summary");
  bookedOnce(made);
});

test("a cap reached during the summaries of a small window: the run rests, nothing is sent after it, and nothing stays held", { timeout: 150_000 }, async (t) => {
  const whole = await job(t, { window: 32_000, size: 4_000, capUsd: 100 });
  // Room for what came before the third summary, and too little for that one.
  const third = whole.sent.flatMap((one, at) => (one.summary ? [at] : []))[2];
  const capUsd = usdOf(whole.booked.slice(0, third)) + whole.held[third].heldUsd / 2;
  const cut = await job(t, { window: 32_000, size: 4_000, capUsd });
  assert.equal(cut.row.state, "parked", JSON.stringify(cut.row));
  assert.match(String(cut.row.summary), /^Not sent: this run has spent /);
  assert.equal(cut.summaries, 2, "the third summary was not sent");
  assert.ok(cut.back.length < 40);
  bookedOnce(cut);
  assert.ok(usdOf(cut.booked) < capUsd);
});
