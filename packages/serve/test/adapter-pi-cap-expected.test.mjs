// pi through the adapter on a run whose cap prices "expected" (RunCreate `cap_pricing`, the kernel cap's capPricing): a
// request that carries the session's last billed request whole is priced with that request's cache read and write at
// the cache-read rate, so a run's last steps fit what they will cost, where at the worst case they park with most of the
// cap unspent. A miss of that cache can book the run past its cap: the run is not failed for it. Its next model request
// finds no room and parks it for a raise, in the figures a raise reads; and a turn that answered past the cap ends as it
// ended. A paid call settled above its hold still stops a run, as on any run (adapter-loop.ts overCap).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools, MODEL } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, rootEntries, SONNET, specCap } from "./adapter-pi-cap-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
after(closeOpenSessions);

/** The run's cap: three of its first request's step-0 figures, so no note goes on request 0 and the wrap-up's note goes
 *  on request 1, one that read request 0's cache. */
const CAP = 0.68;
/** A long system prompt: request 0 writes it to the cache, each later request reads it back. */
const SYSTEM = "You follow the script exactly and read before you answer. ".repeat(700);
/** Sonnet's list price as the provider bills it, in this test only. */
const price = (_model, usage) => ((usage.input ?? 0) * 3 + (usage.cacheWrite ?? 0) * 3.75 + (usage.cacheRead ?? 0) * 0.3 + (usage.output ?? 0) * 15) / 1e6;
const costOf = (usage) => price(undefined, { input: usage.input_tokens, cacheWrite: usage.cache_creation_input_tokens, cacheRead: usage.cache_read_input_tokens, output: usage.output_tokens });

const sse = (events) => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
/** One Anthropic answer of `step` billed at `usage`: a call of the read tool while `step` is under `calls`, else "done". */
function answer(body, step, calls, usage) {
  const start = { type: "message_start", message: { id: `msg_${step}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1, cache_read_input_tokens: usage.cache_read_input_tokens, cache_creation_input_tokens: usage.cache_creation_input_tokens } } };
  const calling = step < calls;
  const block = calling
    ? [{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${step}`, name: "read", input: {} } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }]
    : [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }];
  return sse([start, ...block, { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: calling ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }, { type: "message_stop" }]);
}
/** The provider. Request 0 writes its whole prompt to the cache and answers at length (20,000 tokens), so the run's
 *  typical step is dear and the note comes due on request 1. Each later request hits the cache (its earlier bytes read,
 *  the rest written) or, where `missAt` says, misses (its whole input written, its whole output limit billed). Request 1
 *  answers at a length that leaves request 2 halfway between its two prices: more than its expected least, less than its
 *  worst. The read tool is called until step `calls`. */
function origin(sent, { calls, missAt = -1 }) {
  let earlierBytes = 0;
  let spent = 0;
  return async (_url, init = {}) => {
    const text = String(init.body ?? "{}");
    const body = JSON.parse(text);
    sent.push(body);
    const bytes = Buffer.byteLength(text, "utf8");
    const step = (body.messages ?? []).filter((message) => message.role === "assistant").length;
    const most = body.max_tokens ?? 10;
    let usage;
    if (step === 0) usage = { input_tokens: 3, cache_creation_input_tokens: bytes - 3, cache_read_input_tokens: 0, output_tokens: Math.min(20_000, most) };
    else if (step === missAt) usage = { input_tokens: 0, cache_creation_input_tokens: bytes, cache_read_input_tokens: 0, output_tokens: most };
    else {
      usage = { input_tokens: 0, cache_creation_input_tokens: bytes - earlierBytes, cache_read_input_tokens: earlierBytes, output_tokens: 10 };
      if (step === 1) {
        // Request 2's least is about its bytes at $0.30 (expected) or $3.75 (worst) a million, and 1,024 tokens at $15:
        // what is left for it is set halfway between.
        const left = (bytes * (0.3 + 3.75)) / 2 / 1e6 + (1_024 * 15) / 1e6;
        const answerUsd = CAP - spent - left - costOf({ ...usage, output_tokens: 0 });
        usage.output_tokens = Math.max(10, Math.min(most, Math.floor((answerUsd * 1e6) / 15)));
      }
    }
    spent += costOf(usage);
    earlierBytes = bytes;
    return answer(body, step, calls, usage);
  };
}

const read = { name: "read", replaySafe: true, ask: false, run: async () => "read" };
const specOf = (fetch) => (_claim, run) => ({
  adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` }, fetch, price }),
  session: { key: "root", label: "root", system: [SYSTEM], tools: hostTools({ read }), context: "fresh" },
  input: "Follow the script.",
  hooks: quiet,
  gate: () => "allow",
});
/** A run of `script` under CAP, its cap pricing `capPricing`: its row, what the cap was asked, what was sent, its pauses. */
async function run(t, script, capPricing) {
  const ran = await capRun(t, { specOf: (sent) => specOf(origin(sent, script)), cap: specCap(CAP), runCap: { capUsd: () => CAP, modelOf: () => SONNET, ...(capPricing ? { capPricing } : {}) } });
  const sent = ran.asked.filter((a) => a.answer && !("refuse" in a.answer));
  return { ...ran, admitted: sent, budgets: await rootEntries(ran.server, "agentrun.budget") };
}

test("the worst case parks a run whose next step's whole input, uncached, does not fit; priced expected, the step reads its cache and the run ends", async (t) => {
  const worst = await run(t, { calls: 2 });
  assert.equal(worst.row.state, "parked", JSON.stringify(worst.row));
  assert.equal(worst.admitted.length, 2, "request 2 refused at its worst case");
  const expected = await run(t, { calls: 2 }, "expected");
  assert.equal(expected.row.state, "ended", JSON.stringify({ state: expected.row.state, summary: expected.row.summary }));
  assert.equal(expected.admitted.length, 3, `request 2 admitted: ${JSON.stringify(expected.asked.map((a) => a.answer))}`);
  assert.equal(expected.asked[1].request.noted, true, "the note went on request 1");
  assert.ok(expected.asked[2].request.inputTokensCached > 30_000, `request 2's cache, what request 1 read before its note: ${expected.asked[2].request.inputTokensCached}`);
});

test("priced expected, a miss books the run past its cap and its next request parks it for a raise, never failed", async (t) => {
  const missed = await run(t, { calls: 3, missAt: 2 }, "expected");
  assert.equal(missed.row.state, "parked", JSON.stringify({ state: missed.row.state, summary: missed.row.summary }));
  assert.equal(missed.admitted.length, 3, "requests 0 to 2 went; request 3 found no room");
  const refused = missed.asked.at(-1).answer;
  assert.equal(refused.forGood, false, JSON.stringify(refused));
  assert.ok(refused.figures.spentUsd > CAP, `booked past the cap by the miss: $${refused.figures.spentUsd}`);
  assert.ok(refused.figures.leastCapUsd > refused.figures.spentUsd, "a raise above what it spent sends it");
  assert.equal(missed.budgets.length, 1, `one pause: ${JSON.stringify(missed.budgets)}`);
});

test("priced expected, a turn whose answer missed past the cap ends as it ended: answered, not failed", async (t) => {
  const answered = await run(t, { calls: 2, missAt: 2 }, "expected");
  assert.equal(answered.row.state, "ended", JSON.stringify({ state: answered.row.state, summary: answered.row.summary }));
  assert.equal(answered.admitted.length, 3);
});
