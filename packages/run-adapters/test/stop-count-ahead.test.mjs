// A stop on a gateway that keeps no record of it (LiteLLM: gatewayKeepsNoStop) is booked at its input as the provider
// counts it, asked at the gateway. Asked only after the stop, that count had a second at most (STOP_COUNT_TIMEOUT_MS,
// inside the host's wait for a stopped turn's bookings), and a gateway's count of a long prompt often takes longer: the
// stop then booked its whole input bound. So the count is asked ahead (countAheadOf): as the request leaves on a gateway
// the host's configuration names, else as its first answer's headers show one (its call id), and the stop waits for it
// at most that second more.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { bookRequest } from "../dist/booking.js";
import { capRule } from "../dist/kernel/cap/index.js";
import { countAheadOf, startModelProxy, STOP_COUNT_TIMEOUT_MS } from "../dist/host/index.js";

const KEY = "session-key-for-tests";
const COUNTED = 12_500;
const policy = {
  id: "test",
  routes: [{ method: "POST", path: "/v1/test" }],
  keyOf: (headers) => { const auth = String(headers.authorization ?? ""); return auth.startsWith("Bearer ") ? auth.slice(7) : ""; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: "session-model" }),
  usageOf: () => undefined,
  countStoppedInput: { path: () => "/v1/test:count", body: (body) => body, tokensOf: (answer) => answer.tokens },
};

/** Waits for `signal` to abort, then rejects as fetch does. */
const untilAborted = (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

/**
 * A LiteLLM-like gateway. Its answer: with `firstChunk`, headers carrying its call id and one chunk, then nothing until the
 * proxy aborts (a stream still thinking); else nothing at all (before its first chunk, LiteLLM sends no headers); with
 * `answers`, a whole answer at once. Its count answers after `countMs`, unless the proxy cut it first (`cut`).
 */
const gateway = (seen, { firstChunk, answers, countMs }) => async (url, init) => {
  if (String(url).endsWith(":count")) {
    const at = Date.now();
    seen.counts.push(at);
    init.signal?.addEventListener("abort", () => seen.cut.push(Date.now() - at), { once: true });
    return Promise.race([untilAborted(init.signal), new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ tokens: COUNTED }), { status: 200 })), countMs))]);
  }
  seen.sentAt = Date.now();
  const headers = { "content-type": "text/event-stream", "x-litellm-call-id": "call-1" };
  if (answers) return new Response('data: {"text":"done"}\n\n', { status: 200, headers });
  if (!firstChunk) return untilAborted(init.signal);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"text":"thinking"}\n\n'));
      init.signal.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
    },
  });
  return new Response(body, { status: 200, headers });
};

/** One request through the proxy, stopped by its client `stopMs` after it was sent (never, with `answers`). */
async function run(t, { stopMs, gatewayKind, ...shape }) {
  const after = [];
  const said = [];
  const seen = { counts: [], cut: [], sentAt: 0 };
  const p = await startModelProxy({ policy, model: "session-model", origin: "https://gateway.invalid", credential: () => "gateway-key", price: () => 0.001, ...(gatewayKind ? { gateway: gatewayKind } : {}), log: (message) => said.push(message), hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => { after.push({ usage, ended }); } }, fetch: gateway(seen, shape) }, KEY);
  t.after(() => p.close());
  let stoppedAt = 0;
  await new Promise((resolve) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: "POST", path: "/v1/test", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` } }, (res) => {
      res.resume();
      res.on("end", resolve);
    });
    req.on("error", () => resolve());
    req.end(JSON.stringify({ model: "session-model", input: "hi" }));
    if (stopMs !== undefined) setTimeout(() => { stoppedAt = Date.now(); req.destroy(); resolve(); }, stopMs);
  });
  for (let i = 0; i < 500 && after.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(after.length, 1);
  return { ...after[0], seen, said, settledMs: stoppedAt ? Date.now() - stoppedAt : 0 };
}

test("a stop after the first chunk is booked at the counted input when the count takes longer than the stop's second", async (t) => {
  // Asked at the stop, a 1.5 s count missed the second it had there and the stop counted its bound.
  const { ended, seen } = await run(t, { firstChunk: true, countMs: 1_500, stopMs: 2_500 });
  assert.equal(seen.counts.length, 1);
  assert.ok(seen.counts[0] - seen.sentAt < 500, `asked ${seen.counts[0] - seen.sentAt} ms after it was sent`);
  assert.equal(ended.end, "stopped");
  assert.equal(ended.seenOnly, true);
  assert.deepEqual(ended.input, { input: COUNTED, cacheRead: 0 });
});

test("on a gateway the host's configuration says is LiteLLM, a stop before the first chunk has its count asked as it left", async (t) => {
  const { ended, seen, said } = await run(t, { gatewayKind: "litellm", countMs: 1_500, stopMs: 2_000 });
  assert.equal(seen.counts.length, 1);
  assert.ok(seen.counts[0] - seen.sentAt < 100, `asked ${seen.counts[0] - seen.sentAt} ms after it was sent`);
  assert.deepEqual(ended, { end: "stopped", streamedTokens: 0, writtenTokens: 0, input: { input: COUNTED, cacheRead: 0 }, inputCounted: true, seenOnly: true });
  assert.ok(said.some((line) => line.includes("counted by its provider through the gateway")), said.join(" | "));
});

test("a count still out a second after the stop keeps the bound, says so, and the stop is booked inside the host's wait", async (t) => {
  assert.ok(STOP_COUNT_TIMEOUT_MS <= 1_000, String(STOP_COUNT_TIMEOUT_MS));
  const { ended, seen, said, settledMs } = await run(t, { firstChunk: true, countMs: 5_000, stopMs: 300 });
  assert.equal(seen.counts.length, 1);
  assert.equal(ended.input, undefined);
  assert.equal(seen.cut.length, 1);
  assert.ok(settledMs < 2_000, `booked ${settledMs} ms after the stop`);
  assert.ok(said.some((line) => line.includes("had not come back")), said.join(" | "));
});

test("an answered request drops the count asked for it, and says nothing of it", async (t) => {
  const { ended, seen, said } = await run(t, { answers: true, countMs: 1_000 });
  assert.equal(ended.end, "answered");
  assert.equal(seen.counts.length, 1);
  assert.equal(seen.cut.length, 1);
  assert.ok(!said.some((line) => line.includes("count")), said.join(" | "));
});

test("countAheadOf: one ask however often started, its lines said only when a stop reads it; none asked ahead is asked at the stop", async () => {
  const asks = [];
  const lines = [];
  const ahead = countAheadOf(async (heard, timeoutMs) => { asks.push(timeoutMs); heard("counted"); return 7; }, (line) => lines.push(line), "test", 200);
  ahead.start();
  ahead.start();
  assert.equal(asks.length, 1);
  assert.deepEqual(lines, []);
  assert.equal(await ahead.atStop(), 7);
  assert.deepEqual(lines, ["counted"]);
  const none = countAheadOf(async (_say, timeoutMs) => { asks.push(timeoutMs); return 9; }, () => {}, "test", 200);
  assert.equal(await none.atStop(), 9);
  assert.equal(asks.at(-1), 200);
});

test("six measured agy stops after the first chunk: booked at the bound where the count missed, at the counted input where it landed", () => {
  // gemini-4-neon at list ($3.30 in, $16.50 out a million tokens). Each row: the request's input bound, the turn's held
  // figure (the stop priced on its bound: its input bound and what it streamed) and the figure it was booked at. In four
  // the count missed and the booking is the held figure; in two it landed and the input is far below the bound.
  const NEON = { id: "gemini-4-neon", api: "gemini-generate", price: { input: 3.3, output: 16.5, cacheRead: 0.165 }, outputCeiling: 65_536, reasoning: true };
  const rows = [
    { bound: 45_981, held: 0.1651, booked: 0.0449 },
    { bound: 45_981, held: 0.2125, booked: 0.2125 },
    { bound: 115_884, held: 0.4883, booked: 0.4883 },
    { bound: 115_884, held: 0.4884, booked: 0.3893 },
    { bound: 130_828, held: 0.4559, booked: 0.4559 },
    { bound: 130_828, held: 0.4807, booked: 0.4807 },
  ];
  let missed = 0;
  for (const { bound, held, booked } of rows) {
    const judged = capRule.judge({ kind: "model", id: "r1", model: NEON, inputTokens: bound, outputAsked: 9_216 }, { capUsd: 5, spentUsd: 0, heldUsd: 0 });
    const priced = { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd };
    // What it streamed, from its held figure: seen-only, no allowance and no unshown reasoning beside its bound.
    const streamed = Math.round((held - bound * 3.3e-6) / 16.5e-6);
    assert.ok(streamed >= 0, `${bound}: ${streamed}`);
    const atBound = bookRequest({ end: "stopped", streamedTokens: streamed, seenOnly: true }, priced);
    assert.ok(Math.abs(atBound.usd - held) < 1e-4, `${bound}: ${atBound.usd} vs held ${held}`);
    if (booked === held) {
      missed += 1;
      continue;
    }
    const input = Math.round((booked - streamed * 16.5e-6) / 3.3e-6);
    assert.ok(input > 0 && input < bound, `${bound}: counted ${input}`);
    const atCount = bookRequest({ end: "stopped", streamedTokens: streamed, input: { input, cacheRead: 0 }, seenOnly: true }, priced);
    assert.ok(Math.abs(atCount.usd - booked) < 1e-4, `${bound}: ${atCount.usd} vs booked ${booked}`);
  }
  assert.equal(missed, 4);
});
