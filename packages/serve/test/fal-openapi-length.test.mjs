import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// A fal endpoint billed per second that no rule in fal-price.ts names has its length read from fal's public OpenAPI
// (fal-length-rule.ts), when the schema leaves one reading of it: one `duration` field, nothing that splits, extends,
// multiplies or re-rates the output, and no input media fal could bill instead (but on text-to-video, image-to-video and
// text-to-audio). Anything else is refused with words that say which condition failed. The documents are fal's own,
// read 2026-12-08 and trimmed to their submit request's input (fixtures/fal-openapi.json); no test reads the network.
const DOCS = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi.json", import.meta.url), "utf8"));
const load = async () => ({ ...(await import("../dist/fal-price.js")), ...(await import("../dist/fal-length-rule.js")) });
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const signal = new AbortController().signal;

/** Kling v4 flash text-to-video: `duration` an integer, 3 to 20; 720p only; no media, no shots. */
const FLASH = "kling/v4/flash/text-to-video";
/** Kling v4 text-to-video: `duration` beside `multi_prompt`, whose shots' durations sum to the video's. */
const V4 = "kling/v4/text-to-video";
/** Kling v2.1 master text-to-video: `duration` a string, "5" or "10". */
const MASTER = "fal-ai/kling-video/v2.1/master/text-to-video";
/** MMAudio v2: video-to-video, `duration` beside the `video_url` it scores. */
const MMAUDIO = "fal-ai/mmaudio-v2";
/** Kling 2.6 pro: `duration` beside generate_audio, which fal's model page bills at $0.07 a second off and $0.14 on. */
const KLING26 = "fal-ai/kling-video/v2.6/pro/text-to-video";
/** Mirelo SFX 2.0: `duration` beside num_samples, "billed per sample". */
const MIRELO = "mirelo-ai/sfx2.0/text-to-audio";
/** An endpoint with a hand rule (NAMED_LENGTH). */
const HAND = "fal-ai/kling-video/v2.5-turbo/pro/text-to-video";

/** A reader of the recorded documents that keeps each endpoint it reads; one with none recorded fails as fal's 404. */
const recorded = (docs = DOCS) => {
  const reads = [];
  return {
    reads,
    read: async (endpoint) => {
      reads.push(endpoint);
      if (!Object.hasOwn(docs, endpoint)) throw new Error("fal's OpenAPI answered 404");
      return structuredClone(docs[endpoint]);
    },
  };
};
/** fal's get_pricing, faked: `unitPrice` in `unit` for whichever endpoint is asked. */
const pricing = (unitPrice, unit = "seconds") => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
/** A quote of one run_model job of `endpoint` with `input`, at `unitPrice` per `unit`, its rules read through `rules`. */
async function quote(endpoint, input, { rules, reader = recorded(), unitPrice = 0.1, unit = "seconds" } = {}) {
  const { falMeter, falLengthRules } = await load();
  const lengths = rules ?? falLengthRules({ read: reader.read });
  return falMeter({ lengths }).quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice, unit), signal);
}

test("reported units need an unambiguous rate when duration is estimated", async () => {
  const q = await quote(KLING26, { duration: "abc" }, { unitPrice: 0.07 });
  const item = { status: "completed", request_id: "job", result: { duration: 5 } };
  const charge = (fields) => q.chargeOf({ structuredContent: { ...item, ...fields } });
  assert.equal(q.holdUsd, 1.4);
  assert.equal(charge({}), "unstated", "finished with no price stated: a video's duration alone is not its billable units");
  assert.equal(q.unitUsd, 0.14, "the model defaults to audio on");
  assert.equal(charge({ billable_units: 5 }), 0.7);
  assert.equal(charge({ billable_units: 5, result: { usage: { cost: 0.6 } } }), 0.6);
  const ambiguous = await quote(KLING26, { duration: "abc", generate_audio: "auto" }, { unitPrice: 0.07 });
  assert.equal(ambiguous.unitUsd, undefined, "an unlisted audio setting leaves the rate unknown");
  assert.equal(ambiguous.chargeOf({ structuredContent: { ...item, billable_units: 5 } }), null);
  const single = await quote(HAND, { duration: "abc" }, { unitPrice: 0.07 });
  assert.equal(single.unitUsd, 0.07);
  assert.equal(single.chargeOf({ structuredContent: { ...item, billable_units: 5 } }), 0.35);
});

test("an endpoint whose OpenAPI leaves one length field is priced at the duration the job names", async () => {
  const reader = recorded();
  const flash = await quote(FLASH, { prompt: "a fox in the snow", duration: 8 }, { reader, unitPrice: 0.07 });
  assert.equal(flash.unpriceable, undefined, flash.unpriceable);
  near(flash.holdUsd, 0.56, "8 s at $0.07");
  assert.match(flash.basis, /\$0\.07 per second × 8 \(duration, the length field fal's OpenAPI names\)/);
  assert.deepEqual(reader.reads, [FLASH]);
  // Its image-to-video takes a start image as a reference: the length billed is the output's.
  const { falLengthRuleOf } = await load();
  assert.deepEqual(falLengthRuleOf(DOCS[FLASH], FLASH), { rule: { field: "duration", type: "integer", minimum: 3, maximum: 20, category: "text-to-video" } });
});

test("a duration typed as a string enum of seconds is read from the job's value", async () => {
  for (const [duration, seconds] of [["5", 5], ["10", 10]]) {
    const priced = await quote(MASTER, { prompt: "a fox", duration }, { unitPrice: 0.28 });
    assert.equal(priced.unpriceable, undefined, priced.unpriceable);
    near(priced.holdUsd, 0.28 * seconds, `duration ${duration}`);
  }
});

test("a duration the OpenAPI does not take is refused: outside the enum, outside the bounds, a fraction of a whole second", async () => {
  for (const [endpoint, duration, words] of [
    [MASTER, "7", /names duration "7", not one of the values fal's OpenAPI lists \("5", "10"\)/],
    [MASTER, 10, /names duration 10, not one of the values/],
    [FLASH, 25, /outside the 3 to 20 seconds fal's OpenAPI takes/],
    [FLASH, 1, /outside the 3 to 20 seconds/],
    [FLASH, 5.5, /fal's OpenAPI takes whole seconds/],
    [FLASH, "8", /not a number as fal's OpenAPI types it/],
  ]) {
    const refused = await quote(endpoint, { prompt: "a fox", duration });
    assert.match(refused.unpriceable ?? "", words, `${endpoint} ${JSON.stringify(duration)}: ${refused.unpriceable}`);
    assert.equal(refused.holdUsd, 0);
  }
});

test("a job that names no duration is refused, never priced at the schema's default", async () => {
  const refused = await quote(FLASH, { prompt: "a fox" });
  assert.match(refused.unpriceable ?? "", /names no length \(its duration; the model's default is not priced\)/);
});

// Kling v4 text-to-video, Kling 2.6 pro and Mirelo SFX 2.0 are priced from rate tables (fal-rate-tables.ts), which
// win over a derived rule, so their schemas are read here by falLengthRuleOf alone.
test("a schema with multi_prompt is refused whatever the job sends: its shots may set the length billed", async () => {
  const { falLengthRuleOf } = await load();
  assert.match(falLengthRuleOf(DOCS[V4], V4).why ?? "", /^gives its input multi_prompt, which can split or extend the output past its duration/);
});

test("a video-to-video schema with a video_url is refused: fal could bill the input's length", async () => {
  const refused = await quote(MMAUDIO, { prompt: "rain", video_url: "https://v3.fal.media/files/a/clip.mp4", duration: 8 });
  assert.match(refused.unpriceable ?? "", /gives its input video_url, media whose length fal could bill, and its category is video-to-video/, refused.unpriceable);
});

test("a schema with a setting that moves the rate, or a count of outputs, is refused", async () => {
  const { falLengthRuleOf } = await load();
  assert.match(falLengthRuleOf(DOCS[KLING26], KLING26).why ?? "", /gives its input generate_audio, a setting fal bills per-second models at their own rates by/);
  assert.match(falLengthRuleOf(DOCS[MIRELO], MIRELO).why ?? "", /gives its input num_samples, which can ask for more than one output/);
});

test("an OpenAPI read that fails is refused with words, and is not kept: the next job reads again", async () => {
  const { falLengthRules } = await load();
  const reader = recorded({});
  const rules = falLengthRules({ read: reader.read });
  for (let at = 0; at < 2; at += 1) {
    const refused = await quote(FLASH, { prompt: "a fox", duration: 5 }, { rules });
    assert.match(refused.unpriceable ?? "", /no rule here names the input that sets the length fal bills; none is derived, as fal's OpenAPI for it could not be read \(fal's OpenAPI answered 404\)/, refused.unpriceable);
    assert.equal(refused.holdUsd, 0);
  }
  assert.equal(reader.reads.length, 2);
  // A document that is no OpenAPI, or another endpoint's, gives no rule.
  const { falLengthRuleOf } = await load();
  assert.match(falLengthRuleOf("<html>", FLASH).why, /is not an OpenAPI document/);
  assert.match(falLengthRuleOf(DOCS[MASTER], FLASH).why, /describes "fal-ai\/kling-video\/v2.1\/master\/text-to-video", not this endpoint/);
});

test("a hand rule wins: an endpoint in NAMED_LENGTH never reads the OpenAPI", async () => {
  const reader = recorded();
  const priced = await quote(HAND, { prompt: "a fox", duration: "10" }, { reader, unitPrice: 0.07 });
  near(priced.holdUsd, 0.7, "10 s at $0.07, by its hand rule");
  assert.match(priced.basis, /× 10 \(duration\)/);
  assert.deepEqual(reader.reads, []);
  const { derivesLength } = await load();
  // A hand length rule, input media, a talking head, compose's timeline, and a rate priced by settings here (RATE_TIERS).
  for (const endpoint of [HAND, "fal-ai/elevenlabs/dubbing", "veed/fabric-1.0", "fal-ai/ffmpeg-api/compose", "fal-ai/veo3.1/image-to-video"]) assert.equal(derivesLength(endpoint, "seconds"), false, endpoint);
  assert.equal(derivesLength(FLASH, "seconds"), true);
  assert.equal(derivesLength(FLASH, "minutes"), false, "only per-second endpoints");
});

test("no read for a job refused before its length: a family billed by its settings, a unit other than seconds", async () => {
  const reader = recorded();
  const tiered = await quote("fal-ai/kling-video/v3/pro/new-variant", { duration: "5" }, { reader });
  assert.match(tiered.unpriceable ?? "", /fal bills fal-ai\/kling-video\/v3 by its settings/);
  const perVideo = await quote(FLASH, { prompt: "a fox", duration: 5 }, { reader, unit: "videos" });
  assert.ok(perVideo.unpriceable);
  assert.deepEqual(reader.reads, []);
});

test("a reading is kept an hour, a rule or why there is none, for at most so many endpoints", async () => {
  const { falLengthRules, FAL_SCHEMA_TTL_MS } = await load();
  let clock = 0;
  const reader = recorded();
  const rules = falLengthRules({ read: reader.read, now: () => clock, max: 2 });
  await quote(FLASH, { duration: 5 }, { rules });
  await quote(FLASH, { duration: 6 }, { rules });
  await quote(MMAUDIO, { duration: 5 }, { rules });
  await quote(MMAUDIO, { duration: 5 }, { rules });
  assert.deepEqual(reader.reads, [FLASH, MMAUDIO], "each read once: the rule and the refusal are both kept");
  clock = FAL_SCHEMA_TTL_MS;
  await quote(FLASH, { duration: 5 }, { rules });
  assert.deepEqual(reader.reads, [FLASH, MMAUDIO, FLASH], "read again after an hour");
  await quote(MASTER, { duration: "5" }, { rules });
  await quote(MMAUDIO, { duration: 5 }, { rules });
  assert.deepEqual(reader.reads.slice(3), [MASTER, MMAUDIO], "past two endpoints the oldest kept goes");
});

test("fal's OpenAPI is read on fal's host alone: https, no redirect followed, no key, under a byte cap", async () => {
  const { readFalOpenApi, FAL_SCHEMA_MAX_BYTES } = await load();
  const calls = [];
  const answer = (status, body, headers = {}) => async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers });
  };
  const doc = await readFalOpenApi(answer(200, JSON.stringify(DOCS[FLASH])))(FLASH, signal);
  assert.deepEqual(doc, DOCS[FLASH]);
  const url = new URL(calls[0].url);
  assert.equal(url.origin, "https://fal.ai");
  assert.equal(url.pathname, "/api/openapi/queue/openapi.json");
  assert.equal(url.searchParams.get("endpoint_id"), FLASH);
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(Object.keys(calls[0].init.headers).some((name) => name.toLowerCase() === "authorization"), false);
  await assert.rejects(readFalOpenApi(answer(404, "nope"))(FLASH, signal), /fal's OpenAPI answered 404/);
  await assert.rejects(readFalOpenApi(answer(200, "x".repeat(FAL_SCHEMA_MAX_BYTES + 1)))(FLASH, signal), /larger than/);
  await assert.rejects(readFalOpenApi(answer(200, "{not json"))(FLASH, signal), /not JSON/);
  calls.length = 0;
  await assert.rejects(readFalOpenApi(answer(200, "{}"))("../../evil", signal), /endpoint id/);
  assert.equal(calls.length, 0, "an id that is not a fal model id is never read");
});

test("jobs that ask at once share one read of an endpoint's OpenAPI", async () => {
  const { falLengthRules } = await load();
  const reads = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const rules = falLengthRules({ read: async (endpoint) => { reads.push(endpoint); await gate; return structuredClone(DOCS[endpoint]); } });
  const asked = [1, 2, 3].map(() => rules.ruleFor(FLASH, signal));
  release();
  const answers = await Promise.all(asked);
  assert.deepEqual(reads, [FLASH], "one read for three jobs");
  for (const answer of answers) assert.equal(answer.rule?.field, "duration");
});

test("a shared read its first job cancelled is read again for a job still live", async () => {
  const { falLengthRules } = await load();
  const reads = [];
  const rules = falLengthRules({
    read: (endpoint, given) => {
      reads.push(endpoint);
      // The first read waits until its job is cancelled; a later one answers.
      if (reads.length > 1) return Promise.resolve(structuredClone(DOCS[endpoint]));
      return new Promise((_resolve, reject) => given.addEventListener("abort", () => reject(new Error("the job was cancelled")), { once: true }));
    },
  });
  const first = new AbortController();
  const cancelled = rules.ruleFor(FLASH, first.signal);
  const live = rules.ruleFor(FLASH, signal);
  first.abort();
  assert.match((await cancelled).why ?? "", /could not be read \(this job was cancelled while it was read\)/);
  assert.equal((await live).rule?.field, "duration", "the live job reads for itself");
  assert.equal(reads.length, 2);
});

test("a job cancelled while it waits on another job's read stops waiting, gets no rule, and leaves the read to the live job", async () => {
  const { falLengthRules } = await load();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const reads = [];
  const rules = falLengthRules({ read: async (endpoint) => { reads.push(endpoint); await gate; return structuredClone(DOCS[endpoint]); } });
  const live = rules.ruleFor(FLASH, signal);
  const waiting = new AbortController();
  const cancelled = rules.ruleFor(FLASH, waiting.signal);
  waiting.abort();
  // Answered before the shared read ends: the read is still held at the gate.
  assert.match((await cancelled).why ?? "", /cancelled/);
  release();
  assert.equal((await live).rule?.field, "duration", "the live job still gets the shared read's rule");
  assert.deepEqual(reads, [FLASH]);
  // A job whose own signal has already ended is refused at once, never handed a rule.
  assert.match((await rules.ruleFor(V4, AbortSignal.abort())).why ?? "", /cancelled/);
});
