import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Stable Audio 2.5 is billed per audio: fal's pricing API states it in "audios" (the weekly freshness check's keyed run,
// 2026-12-07, reported it per audios against a table that priced it per second). serve prices it in fal's unit and
// claims no length rule for it, so a job is held at fal's price for one audio whatever seconds_total it names.
const load = () => import("../dist/fal-price.js");
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

const STABLE_AUDIO = "fal-ai/stable-audio-25/text-to-audio";
/** One sample job: 30 seconds of audio. */
const job = { endpoint_id: STABLE_AUDIO, input: { prompt: "rain on a tin roof", seconds_total: 30 } };
/** fal's get_pricing for Stable Audio, faked: `unitPrice` in `unit`. */
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const signal = new AbortController().signal;

test("serve's table claims no per-second rule for Stable Audio 2.5, which fal bills per audio", async () => {
  const { falTable } = await load();
  const entry = falTable().endpoints.find((one) => one.endpoint === STABLE_AUDIO);
  assert.ok(!entry?.units?.some((unit) => unit === "seconds" || unit === "minutes"), `the table prices it by length: ${JSON.stringify(entry)}`);
});

test("a Stable Audio job is held at fal's price for one audio, whatever length it names", async () => {
  const { falMeter } = await load();
  const quote = await falMeter().quote("run_model", job, pricing(0.2, "audios"), signal);
  assert.equal(quote.unpriceable, undefined, quote.unpriceable);
  near(quote.holdUsd, 0.2, "one audio at fal's $0.20, not 30 × anything");
});

test("a per-second price for Stable Audio is refused, never held as 30 seconds: serve claims no length rule for it", async () => {
  const { falMeter } = await load();
  const { falLengthRules } = await import("../dist/fal-length-rule.js");
  // Nor does fal's OpenAPI give one: its length field is seconds_total, not duration (read 2026-12-08, recorded).
  const docs = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi.json", import.meta.url), "utf8"));
  const lengths = falLengthRules({ read: async (endpoint) => docs[endpoint] });
  // The table's old rule read seconds_total and held this job at 30 × $0.20 = $6.00, thirty times fal's per-audio price.
  const quote = await falMeter({ lengths }).quote("run_model", job, pricing(0.2, "seconds"), signal);
  assert.match(quote.unpriceable ?? "", /no rule here names the input that sets the length fal bills; none is derived, as fal's OpenAPI for it gives its input no duration field/, `not refused: held at ${quote.holdUsd}`);
  assert.equal(quote.holdUsd, 0, "nothing is held for a job that is refused");
});
