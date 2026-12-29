// LiteLLM holds a stream's headers back until its first chunk: a request stopped before its first token has no
// x-litellm-call-id to read. The host's configuration says its gateway is LiteLLM (ModelProxyOptions.gateway), which keeps
// no record of a stopped stream: such a stop is booked at what was seen (no unshown reasoning, no allowance) and its input
// counted at the gateway, never at its bound, however long it was open before the stop. A header the host sends says
// nothing of the gateway: a host sends its spend metadata to any gateway it has.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { bookRequest } from "../dist/booking.js";
import { capRule } from "../dist/kernel/cap/index.js";
import { gatewayKeepsNoStop, startModelProxy, STOP_COUNT_TIMEOUT_MS } from "../dist/host/index.js";

const KEY = "session-key-for-tests";
const METADATA = { "x-litellm-spend-logs-metadata": '{"agentrun_run_id":"r1"}' };
const policy = {
  id: "test",
  routes: [{ method: "POST", path: "/v1/test" }],
  keyOf: (headers) => { const auth = String(headers.authorization ?? ""); return auth.startsWith("Bearer ") ? auth.slice(7) : ""; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: "session-model" }),
  usageOf: () => undefined,
  // Its reasoning is unshown, at a speed a test can see in a fraction of a second.
  reasoningHidden: () => 1_000_000,
  outputTokensPerSecondMost: () => 10_000,
};
const counter = { path: () => "/v1/test:count", body: (body) => body, tokensOf: (answer) => answer.tokens };

/** Waits for `signal` to abort, then rejects as fetch does. */
const untilAborted = (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

/** A gateway that answers nothing (no headers, as LiteLLM before its first chunk) until the proxy aborts the request. Its
 *  count answers after `countMs`, or when the proxy gives up on it. */
const silent = (counted, countMs) => async (url, init) => {
  if (!String(url).endsWith(":count")) return untilAborted(init.signal);
  counted.push(String(url));
  if (countMs === undefined) return new Response(JSON.stringify({ tokens: 12_500 }), { status: 200 });
  return Promise.race([untilAborted(init.signal), new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ tokens: 12_500 }), { status: 200 })), countMs))]);
};

async function stoppedAfter(t, ms, { gateway, headers, counting, countMs } = {}) {
  const after = [];
  const counted = [];
  const used = counting ? { ...policy, countStoppedInput: counter } : policy;
  const p = await startModelProxy({ policy: used, model: "session-model", origin: "https://gateway.invalid", credential: () => "gateway-key", price: () => 0.001, ...(gateway ? { gateway } : {}), ...(headers ? { headers } : {}), hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => { after.push({ usage, ended }); } }, fetch: silent(counted, countMs) }, KEY);
  t.after(() => p.close());
  let stoppedAt = 0;
  await new Promise((resolve) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: "POST", path: "/v1/test", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` } });
    req.on("error", () => resolve());
    req.end(JSON.stringify({ model: "session-model", input: "hi" }));
    setTimeout(() => { stoppedAt = Date.now(); req.destroy(); resolve(); }, ms);
  });
  for (let i = 0; i < 500 && after.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(after.length, 1);
  return { ...after[0], counted, settledMs: Date.now() - stoppedAt };
}

test("a stop before the first token, on a gateway the host's configuration says is LiteLLM, counts no unshown reasoning however long it was open", async (t) => {
  for (const ms of [100, 400]) {
    const { ended, usage } = await stoppedAfter(t, ms, { gateway: "litellm" });
    assert.deepEqual(ended, { end: "stopped", streamedTokens: 0, writtenTokens: 0, seenOnly: true }, `stopped after ${ms} ms`);
    assert.equal(usage.stoppedHiddenTokens, undefined);
  }
});

test("a stop before the first token on LiteLLM has its input counted at the gateway", async (t) => {
  const { ended, counted } = await stoppedAfter(t, 150, { gateway: "litellm", counting: true });
  assert.equal(counted.length, 1);
  assert.deepEqual(ended, { end: "stopped", streamedTokens: 0, writtenTokens: 0, input: { input: 12_500, cacheRead: 0 }, inputCounted: true, seenOnly: true });
});

test("a count slower than the stop's deadline keeps the bound, and the stop is booked inside the host's wait for it", async (t) => {
  // serve waits CLOSE_MS (2 s) for a stopped turn's bookings before it books what is left at its hold.
  assert.ok(STOP_COUNT_TIMEOUT_MS <= 1_000, String(STOP_COUNT_TIMEOUT_MS));
  const { ended, counted, settledMs } = await stoppedAfter(t, 100, { gateway: "litellm", counting: true, countMs: 5_000 });
  assert.equal(counted.length, 1);
  assert.deepEqual(ended, { end: "stopped", streamedTokens: 0, writtenTokens: 0, seenOnly: true });
  assert.ok(settledMs < 2_000, `booked ${settledMs} ms after the stop`);
});

test("with no such configuration the stop keeps its bound, whatever LiteLLM header the host sends: its unshown reasoning grows with the time it was open", async (t) => {
  for (const headers of [undefined, METADATA]) {
    const short = await stoppedAfter(t, 100, { headers });
    const long = await stoppedAfter(t, 400, { headers });
    assert.equal(short.ended.seenOnly, undefined);
    assert.ok(long.ended.streamedTokens > short.ended.streamedTokens + 1_000, `${short.ended.streamedTokens} then ${long.ended.streamedTokens}`);
  }
});

test("the gateway is LiteLLM by the host's configuration or by its call id, and by nothing else", () => {
  assert.equal(gatewayKeepsNoStop(undefined, true), true);
  assert.equal(gatewayKeepsNoStop({ "x-litellm-call-id": "c" }), true);
  assert.equal(gatewayKeepsNoStop({ "x-request-id": "r" }, false), false);
  assert.equal(gatewayKeepsNoStop(undefined), false);
});

test("the three measured agy stops before the first token (0.19 s, 1.96 s, 3.33 s open) booked $0.2027, $0.2377 and $0.2649 at 1.2; seen-only they book one figure", () => {
  // gemini-4-neon at list: $3.30 in, $16.50 out a million tokens; reasoning unshown at 1,000 tokens a second. An input
  // bound of 45,106 (a token a byte) reproduces the measured three: bound, allowance and the reasoning of the time open.
  const NEON = { id: "gemini-4-neon", api: "gemini-generate", price: { input: 3.3, output: 16.5, cacheRead: 0.165 }, outputCeiling: 65_536, reasoning: true };
  const judged = capRule.judge({ kind: "model", id: "r1", model: NEON, inputTokens: 45_106, outputAsked: 9_216 }, { capUsd: 1.1, spentUsd: 0, heldUsd: 0 });
  const priced = { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd };
  const measured = [[191, 0.202677], [1_958, 0.237652], [3_332, 0.264849]];
  for (const [unseen, billed] of measured) {
    const before = bookRequest({ end: "stopped", streamedTokens: unseen }, priced);
    assert.ok(Math.abs(before.usd * 1.2 - billed) < 2e-5, `${unseen}: ${before.usd * 1.2} vs ${billed}`);
    const seen = bookRequest({ end: "stopped", streamedTokens: 0, seenOnly: true }, priced);
    assert.ok(Math.abs(seen.usd - 45_106 * 3.3e-6) < 1e-12, String(seen.usd));
  }
});
