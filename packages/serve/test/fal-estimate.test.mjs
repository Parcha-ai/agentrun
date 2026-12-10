// fal-price.ts estimatedJob: a fal job serve can't price from its input is held at an estimate rather than refused, when
// the operator leaves estimates on (AGENT_FAL_ESTIMATE, falEstimating): fal's own unit price for it times ten seconds of a
// unit of time, or one of any other unit, booked at that hold whatever its output states. A job serve can price is priced
// as before; a price of $0, or a model fal bills by its tokens, stays unpriceable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { falEstimating, falMeter, falQuote } from "../dist/fal-price.js";
import { AGENTRUN_ENV } from "../dist/runner/run-env.js";

const MULTI_SHOT = { endpoint: "fal-ai/kling-video/v3/pro/text-to-video", input: { prompt: "a fox", duration: "5", multi_prompt: [{ prompt: "runs", duration: "5" }, { prompt: "sleeps", duration: "10" }] } };
const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

test("the operator's switch: estimates are on unless AGENT_FAL_ESTIMATE is off", () => {
  assert.equal(falEstimating({}), true);
  assert.equal(falEstimating({ AGENT_FAL_ESTIMATE: "on" }), true);
  assert.equal(falEstimating({ AGENT_FAL_ESTIMATE: "off" }), false);
  assert.equal(falEstimating({ AGENT_FAL_ESTIMATE: " OFF " }), false);
});

test("the switch reaches the run's process, where its fal tool holds each job", () => {
  assert.ok(AGENTRUN_ENV.includes("AGENT_FAL_ESTIMATE"));
});

test("a job serve can't price from its input is held at ten seconds of fal's price per second, in words that say it is an estimate", async () => {
  const price = { unit: "seconds", unitPrice: 0.14 };
  assert.ok("unpriceable" in (await falQuote(MULTI_SHOT.endpoint, MULTI_SHOT.input, price)), "estimates are the caller's choice: off by default");
  const quote = await falQuote(MULTI_SHOT.endpoint, MULTI_SHOT.input, price, { estimate: true });
  assert.ok(near(quote.usd, 1.4), JSON.stringify(quote));
  assert.equal(quote.units, 10);
  assert.equal(quote.unit, "seconds");
  assert.match(quote.words, /^estimated: /);
  assert.match(quote.words, /multi_prompt/);
});

test("an estimate holds ten seconds of any unit of time and one of every other unit", async () => {
  const cases = [
    { unit: "minutes", unitPrice: 0.6, usd: 0.1 },
    { unit: "compute seconds", unitPrice: 0.001, usd: 0.01 },
    { unit: "input seconds", unitPrice: 0.02, usd: 0.2 },
    { unit: "5 seconds", unitPrice: 0.5, usd: 1 },
    { unit: "30 seconds", unitPrice: 0.3, usd: 0.1 },
    { unit: "16 frames", unitPrice: 0.04, usd: 0.04 },
    { unit: "videos", unitPrice: 0.5, usd: 0.5 },
    { unit: "1000 characters", unitPrice: 0.3, usd: 0.3 },
  ];
  for (const one of cases) {
    const quote = await falQuote("fal-ai/some/model", { prompt: "x" }, { unit: one.unit, unitPrice: one.unitPrice }, { estimate: true });
    assert.ok(near(quote.usd, one.usd), `${one.unit}: ${JSON.stringify(quote)}`);
    assert.match(quote.words, /^estimated: /);
  }
});

test("a job serve can price is priced from its input, estimates on or off", async () => {
  const input = { prompt: "a chair", num_images: 3 };
  const price = { unit: "images", unitPrice: 0.04 };
  const exact = await falQuote("fal-ai/recraft/v3/text-to-image", input, price);
  const withEstimates = await falQuote("fal-ai/recraft/v3/text-to-image", input, price, { estimate: true });
  assert.deepEqual(withEstimates, exact);
  assert.ok(near(exact.usd, 0.12));
});

test("a price of $0 and a model fal bills by its tokens stay unpriceable with estimates on", async () => {
  const free = await falQuote("fal-ai/flux/schnell", { prompt: "x" }, { unit: "megapixels", unitPrice: 0 }, { estimate: true });
  assert.match(free.unpriceable ?? "", /\$0 per megapixel/);
  const tokens = await falQuote("fal-ai/some/llm", { prompt: "x" }, { unit: "units", unitPrice: 0.000002 }, { estimate: true });
  assert.ok("unpriceable" in tokens, JSON.stringify(tokens));
});

test("the run's meter holds an estimated job at its estimate and books it there, whatever units its output states", async () => {
  const ask = async () => ({ structuredContent: { prices: [{ endpoint_id: MULTI_SHOT.endpoint, unit_price: 0.14, unit: "seconds", currency: "USD" }] } });
  const signal = new AbortController().signal;
  const off = await falMeter({ onlyFalMedia: true }).quote("run_model", { endpoint_id: MULTI_SHOT.endpoint, input: MULTI_SHOT.input }, ask, signal);
  assert.ok(off.unpriceable, "off by default: refused");
  const quote = await falMeter({ onlyFalMedia: true, estimate: true }).quote("run_model", { endpoint_id: MULTI_SHOT.endpoint, input: MULTI_SHOT.input }, ask, signal);
  assert.equal(quote.unpriceable, undefined);
  assert.ok(near(quote.holdUsd, 1.4), JSON.stringify(quote));
  assert.match(quote.basis, /^estimated: /);
  const done = { structuredContent: { request_id: "r-1", status: "completed", result: { video: { url: "https://v3.fal.media/files/x.mp4", duration: 15 } } } };
  assert.ok(near(quote.chargeOf(done), 1.4), `booked at its hold: ${quote.chargeOf(done)}`);
});

test("the fal tool tells the agent a job its input can't price is estimated where estimates are on, refused where they are off", async () => {
  const { falDescription } = await import("../dist/fal-gateway.js");
  assert.match(falDescription([], "gateway", undefined, false, true), /held and charged at an estimate, fal's price for ten seconds/);
  assert.doesNotMatch(falDescription([], "gateway", undefined, false, true), /refused unsent/);
  assert.match(falDescription([], "gateway"), /a job whose price can't be read from its input is refused unsent/);
});
