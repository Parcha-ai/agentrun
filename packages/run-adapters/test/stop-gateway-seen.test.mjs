// A request its client stops behind a gateway that keeps no record of a stopped stream (LiteLLM, which writes no spend
// row for it) is booked at what was seen of it: its input and the content that streamed, at list. Never the stop's
// bound (the allowance, and the reasoning it did not show at its model's fastest speed): with no row, the host's figure
// is the one billed, so a bound there bills the ceiling. Elsewhere a stop books as before.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { bookRequest } from "../dist/booking.js";
import { capRule, STOP_ALLOWANCE_TOKENS } from "../dist/kernel/cap/index.js";
import { gatewayKeepsNoStop, startModelProxy } from "../dist/host/index.js";

/** gemini-4-neon at its list price behind the gateway: $3.30 in, $16.50 out, $0.165 a cache read, a million tokens. */
const NEON = Object.freeze({ id: "gemini-4-neon", api: "gemini-generate", price: { input: 3.3, output: 16.5, cacheRead: 0.165 }, outputCeiling: 65_536, reasoning: true });
/** The margin of the rate card the measured case was billed at. */
const MARGIN = 1.8;
const close = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);

test("a stopped request behind a gateway that keeps no record of it is booked at its input and what streamed, never the stop's bound: the measured case books $0.151 at its margin, where the bound billed $0.425 against $0.209 for a whole 6-request run", () => {
  // The measured case (an internal test deployment): agy's first request on gemini-4-neon, stopped about 22 s in with nothing streamed, billed $0.425049
  // ($0.2361381 x 1.8) with no gateway row, where a whole completed 6-request run on the same model billed $0.209. Its
  // split is not on record; this one gives the same figure: a 25,477-token input bound, sent with 9,216 output tokens,
  // its reasoning unshown.
  const stopped = { kind: "model", id: "r1", model: NEON, inputTokens: 25_477, outputAsked: 9_216 };
  const judged = capRule.judge(stopped, { capUsd: 1, spentUsd: 0, heldUsd: 0 });
  close(judged.heldUsd, 0.2361381, "its hold");
  // An 8,192-token reasoning budget unshown (the model's fastest speed passes it in 22 s) and the allowance: the hold.
  const unseen = 8_192;
  const bound = bookRequest({ end: "stopped", streamedTokens: unseen }, { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd });
  assert.deepEqual(bound, { usd: judged.heldUsd, rule: "stopped", atMost: true }, "the stop's bound: its hold");
  close(bound.usd * MARGIN, 0.42504858, "billed at the margin, as measured");

  // Seen only: its input (its bound, none reported) and nothing streamed, at list.
  const seen = bookRequest({ end: "stopped", streamedTokens: 0, seenOnly: true }, { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd });
  assert.equal(seen.rule, "stopped");
  assert.equal(seen.atMost, undefined);
  close(seen.usd, 25_477 * 3.3e-6, "its input at list");
  assert.ok(seen.usd * MARGIN < 0.209, `below a whole 6-request run at the margin: ${seen.usd * MARGIN}`);

  // What streamed counts, at the output price, with no allowance; an input it reported counts as reported.
  const streamed = bookRequest({ end: "stopped", streamedTokens: 600, input: { input: 9_000, cacheRead: 3_000 }, seenOnly: true }, { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd });
  close(streamed.usd, 9_000 * 3.3e-6 + 3_000 * 0.165e-6 + 600 * 16.5e-6, "reported input and what streamed");
  // The same stop not behind such a gateway keeps its allowance, as before.
  const elsewhere = bookRequest({ end: "stopped", streamedTokens: 600, input: { input: 9_000, cacheRead: 3_000 } }, { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd });
  close(elsewhere.usd, 9_000 * 3.3e-6 + 3_000 * 0.165e-6 + (600 + STOP_ALLOWANCE_TOKENS) * 16.5e-6, "with the allowance");
});

test("the gateway that keeps no record of a stop is LiteLLM's, by its call id among the response's ids", () => {
  assert.equal(gatewayKeepsNoStop({ "x-litellm-call-id": "c-1", "llm_provider-request-id": "p-1" }), true);
  assert.equal(gatewayKeepsNoStop({ "x-request-id": "req-1" }), false);
  assert.equal(gatewayKeepsNoStop(undefined), false);
});

const KEY = "session-key-for-tests";
/** One route, a bearer key; a body's `hidden` is its unshown reasoning budget, and no model reaches its speed. */
const policy = {
  id: "test",
  routes: [{ method: "POST", path: "/v1/test" }],
  keyOf: (headers) => { const auth = String(headers.authorization ?? ""); return auth.startsWith("Bearer ") ? auth.slice(7) : ""; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: "session-model" }),
  usageOf: () => undefined,
  reasoningHidden: (body) => (typeof body.hidden === "number" ? body.hidden : 0),
  outputTokensPerSecondMost: () => 1e12,
};
/** A provider that streams `text` with `headers` and holds the stream open until the proxy aborts it. */
const holdingStream = (text, headers) => async (_url, init) => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(text)); init.signal.addEventListener("abort", () => c.error(new Error("aborted")), { once: true }); },
}), { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
/** A client that sends `body` and leaves at the first byte. */
const stopAt = (url, body) => new Promise((resolve) => {
  const { hostname, port } = new URL(url);
  const req = request({ host: hostname, port, method: "POST", path: "/v1/test", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` } }, (res) => {
    res.once("data", () => { req.destroy(); resolve(); });
    res.on("error", resolve);
  });
  req.on("error", () => resolve());
  req.end(JSON.stringify(body));
});

async function stoppedThrough(t, headers) {
  const after = [];
  const p = await startModelProxy({ policy, model: "session-model", origin: "https://provider.invalid", credential: () => "provider-secret", price: () => 0.001, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => { after.push({ usage, ended }); } }, fetch: holdingStream(piece, headers) }, KEY);
  t.after(() => p.close());
  await stopAt(p.url, { model: "session-model", input: "hi", hidden: 8_192 });
  for (let i = 0; i < 300 && after.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(after.length, 1);
  return after[0];
}
const piece = 'data: {"delta":"The answer is"}\n\n';

test("the proxy marks a stop answered through LiteLLM seen-only: what streamed, no unshown reasoning; one through any other origin counts that reasoning as before", async (t) => {
  const bytes = Buffer.byteLength(piece);
  const litellm = await stoppedThrough(t, { "x-litellm-call-id": "call-1" });
  assert.deepEqual(litellm.ended, { end: "stopped", streamedTokens: bytes, writtenTokens: 9, seenOnly: true });
  assert.equal(litellm.usage.stoppedAfterBytes, bytes);
  assert.equal(litellm.usage.stoppedHiddenTokens, undefined, "no unshown reasoning told");
  assert.deepEqual(litellm.usage.providerIds, { "x-litellm-call-id": "call-1" });

  const direct = await stoppedThrough(t, { "x-request-id": "req-1" });
  assert.deepEqual(direct.ended, { end: "stopped", streamedTokens: bytes + 8_192, writtenTokens: 9 + 8_192 });
  assert.equal(direct.usage.stoppedHiddenTokens, 8_192);
});
