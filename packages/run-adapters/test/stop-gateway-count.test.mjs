// A request its client stops behind a gateway that keeps no record of it (LiteLLM) and that reported no input is priced
// at its input as its provider counts it, asked at the gateway once the stop is in (ProviderPolicy.countStoppedInput),
// never at its input bound, which counts a token a byte. A count that fails, or one the gateway estimated itself, keeps
// the bound, and says so: a stop is never priced below its bound on a guess.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { bookRequest } from "../dist/booking.js";
import { capRule } from "../dist/kernel/cap/index.js";
import { startModelProxy } from "../dist/host/index.js";

const KEY = "session-key-for-tests";
const ORIGIN = "https://gateway.invalid/api";
/** One streamed route and its counting endpoint at the gateway; a count is the provider's when it says so. */
const counter = {
  path: (path) => (path === "/v1/test" ? "/v1/test:count" : undefined),
  body: (body) => ({ input: body.input }),
  tokensOf: (answer) => (answer?.source === "provider" ? answer.tokens : undefined),
};
const policy = {
  id: "test",
  routes: [{ method: "POST", path: "/v1/test" }],
  keyOf: (headers) => { const auth = String(headers.authorization ?? ""); return auth.startsWith("Bearer ") ? auth.slice(7) : ""; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: "session-model" }),
  usageOf: () => undefined,
  countStoppedInput: counter,
};
const piece = 'data: {"delta":"The answer is"}\n\n';

/** A gateway: the route streams `piece` with `headers` and holds until aborted; the counting endpoint answers `count`. */
const gateway = (headers, count, asked) => async (url, init) => {
  if (String(url).endsWith(":count")) {
    asked.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return typeof count === "function" ? count() : new Response(JSON.stringify(count), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(piece)); init.signal.addEventListener("abort", () => c.error(new Error("aborted")), { once: true }); },
  }), { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
};
const stopAt = (url, body) => new Promise((resolve) => {
  const { hostname, port } = new URL(url);
  const req = request({ host: hostname, port, method: "POST", path: "/v1/test", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` } }, (res) => {
    res.once("data", () => { req.destroy(); resolve(); });
    res.on("error", resolve);
  });
  req.on("error", () => resolve());
  req.end(JSON.stringify(body));
});

async function stopped(t, { headers = { "x-litellm-call-id": "call-1" }, count = { source: "provider", tokens: 12_500 }, policy: used = policy } = {}) {
  const after = [];
  const asked = [];
  const logged = [];
  const p = await startModelProxy({ policy: used, model: "session-model", origin: ORIGIN, credential: () => "gateway-key", price: () => 0.001, log: (message, detail) => logged.push({ message, ...detail }), hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => { after.push({ usage, ended }); } }, fetch: gateway(headers, count, asked) }, KEY);
  t.after(() => p.close());
  await stopAt(p.url, { model: "session-model", input: "a prompt of some length" });
  for (let i = 0; i < 300 && after.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(after.length, 1);
  return { ...after[0], asked, logged };
}

test("a stopped request behind LiteLLM that reported no input is priced at its provider's count, asked at the gateway with the request's own credential", async (t) => {
  const { ended, asked, logged } = await stopped(t);
  assert.deepEqual(ended, { end: "stopped", streamedTokens: Buffer.byteLength(piece), writtenTokens: Math.ceil(Buffer.byteLength(piece) / 4), input: { input: 12_500, cacheRead: 0 }, inputCounted: true, seenOnly: true });
  assert.equal(asked.length, 1, "asked once");
  assert.equal(asked[0].url, `${ORIGIN}/v1/test:count`);
  assert.equal(asked[0].headers.authorization, "Bearer gateway-key");
  assert.deepEqual(asked[0].body, { input: "a prompt of some length" }, "the request's body as it was sent");
  assert.ok(logged.some((line) => line.message.includes("counted by its provider through the gateway") && line.tokens === 12_500), JSON.stringify(logged));
});

test("a count the gateway estimated itself, a failed count and an unreachable one keep the input bound, and say so", async (t) => {
  for (const count of [{ source: "local_estimate", tokens: 9_000 }, () => new Response("no", { status: 500 }), () => { throw new Error("connection refused"); }]) {
    const { ended, asked, logged } = await stopped(t, { count });
    assert.equal(asked.length, 1);
    assert.equal(ended.input, undefined, "no input read: its bound prices it");
    assert.equal(ended.seenOnly, true);
    assert.ok(logged.some((line) => line.message.includes("the stop counts its input bound")), JSON.stringify(logged));
  }
});

test("a stop not behind such a gateway, or on a policy with no counter, asks for no count", async (t) => {
  const direct = await stopped(t, { headers: { "x-request-id": "req-1" } });
  assert.equal(direct.asked.length, 0);
  assert.equal(direct.ended.input, undefined);
  const { countStoppedInput: _none, ...plain } = policy;
  const none = await stopped(t, { policy: plain });
  assert.equal(none.asked.length, 0);
  assert.equal(none.ended.input, undefined);
});

test("the measured agy stop: priced at its input bound it books $0.155 ($0.309 at a 2.0 margin); at its provider's count, $0.041", () => {
  // gemini-4-neon at list: $3.30 in, $16.50 out a million tokens. The measured stops booked about $0.1547 with almost
  // nothing streamed: an input bound near 46,870 (a token a byte). A whole run of the same agent averaged about 12,500
  // input tokens a request as Gemini counted them; this takes that as the first request's count.
  const NEON = { id: "gemini-4-neon", api: "gemini-generate", price: { input: 3.3, output: 16.5, cacheRead: 0.165 }, outputCeiling: 65_536, reasoning: true };
  const judged = capRule.judge({ kind: "model", id: "r1", model: NEON, inputTokens: 46_868, outputAsked: 9_216 }, { capUsd: 1.1, spentUsd: 0, heldUsd: 0 });
  const priced = { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd };
  const bound = bookRequest({ end: "stopped", streamedTokens: 0, seenOnly: true }, priced);
  assert.ok(Math.abs(bound.usd - 46_868 * 3.3e-6) < 1e-12, String(bound.usd));
  const counted = bookRequest({ end: "stopped", streamedTokens: 0, input: { input: 12_500, cacheRead: 0 }, seenOnly: true }, priced);
  assert.ok(Math.abs(counted.usd - 12_500 * 3.3e-6) < 1e-12, String(counted.usd));
  assert.ok(counted.usd * 2 < 0.1, `billed at 2.0: ${counted.usd * 2}`);
});
