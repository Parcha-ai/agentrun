// fal endpoints that are sessions, routers, or a soundtrack scored to the end of its video (fal's model pages and
// OpenAPI, read 2026-12-10):
// - realtime, websocket and agent session endpoints are hidden: never listed, never found by the gateway tool (estimates
//   on or off), and a job naming one is refused by name, nothing sent or booked;
// - the two OpenRouter video routers are refused by name: their price is the routed model's;
// - Sonilo's video-to-music and video-to-video-music, whose duration left out scores the rest of the input video, are held
//   and booked at 600 s, the most their duration takes, where estimates are on.
// get_pricing and fal's catalog are faked; no live fal call.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BOUNDED_BY, falHidden, falMeter, falPricedBy, falQuote, falRateDecided, falTable } from "../dist/fal-price.js";
import { falModelOptions, forgetFalCatalog, offerOf } from "../dist/fal-catalog.js";
import { falFind, falJob } from "../dist/fal-gateway.js";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";

const signal = new AbortController().signal;
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const entry = (endpoint_id, category) => ({ endpoint_id, metadata: { display_name: endpoint_id, category, kind: "inference" }, retires_at: null, replacement: null });

const REALTIME = [
  "bria/video/background-removal/realtime",
  "decart/lucy-2-5/realtime",
  "decart/lucy-2-6/realtime",
  "decart/lucy2-vton/realtime",
  "kotoba-technologies/kotoba-streaming-stt/v1/realtime",
  "kotoba-technologies/kotoba-sts/v1/realtime_voice",
  "vast/eden-live-14b-video",
  "vast/eden-live-5b-video",
  "xai/grok-voice/realtime",
];
const AGENTS = ["fal-ai/heygen/v2/video-agent", "fal-ai/heygen/v3/video-agent"];
const HIDDEN = [...REALTIME, ...AGENTS];
const ROUTERS = ["openrouter/router/video", "openrouter/router/video/enterprise"];
const SONILO = ["sonilo/v1.1/video-to-music", "sonilo/v1.1/video-to-video-music"];
const VIDEO = "https://v3.fal.media/files/v.mp4";

test("the hidden map: the 11 realtime and agent session endpoints, each with why, and nothing else", () => {
  const entries = falTable().endpoints.filter((entry) => entry.named.includes("HIDDEN"));
  assert.deepEqual(entries.map((entry) => entry.endpoint).sort(), [...HIDDEN].sort());
  // In no other table: nothing prices or holds one.
  for (const entry of entries) assert.deepEqual(entry.named, ["HIDDEN"], entry.endpoint);
  for (const id of REALTIME) assert.match(falHidden(id) ?? "", /^a realtime session endpoint, not a job: /, id);
  for (const id of AGENTS) assert.match(falHidden(id) ?? "", /^an agent session endpoint, not a job: /, id);
  // One-shot queue jobs the plan grouped with them stay as they are: refused where unpriceable, never hidden.
  for (const id of ["veed/fabric-1.0/text", "fal-ai/moondream-next/detection", "blackforestlabs/flux-3/draft-enhance", ...ROUTERS, ...SONILO, "fal-ai/flux/schnell"]) assert.equal(falHidden(id), undefined, id);
});

test("a hidden endpoint has no rate, is priced by nothing, and is offered by no listing", () => {
  for (const id of HIDDEN) {
    assert.equal(falRateDecided(id), false, id);
    assert.equal(falPricedBy(id), undefined, id);
    for (const category of ["speech-to-text", "speech-to-speech", "video-to-video", "text-to-video", "text-to-image"]) assert.equal(offerOf({ id, name: id, category }), undefined, `${id} as ${category}`);
  }
});

test("a hidden endpoint is quoted by nothing, estimates on or off: refused by name, never held at a worst case", async () => {
  for (const id of HIDDEN) {
    for (const estimate of [false, true]) {
      const quote = await falQuote(id, { prompt: "hello", sdp: "v=0" }, { unit: "seconds", unitPrice: 0.05 }, { estimate });
      assert.ok("unpriceable" in quote, `${id} estimate ${estimate}: ${JSON.stringify(quote)}`);
      assert.match(quote.unpriceable, /session endpoint, not a job/, id);
      assert.doesNotMatch(quote.unpriceable, /estimated/, id);
    }
    const metered = await falMeter({ estimate: true }).quote("run_model", { endpoint_id: id, input: { prompt: "hello" } }, pricing(0.05, "seconds"), signal);
    assert.match(metered.unpriceable ?? "", /session endpoint, not a job/, `${id}: ${JSON.stringify(metered)}`);
  }
});

test("the gateway tool finds no hidden endpoint, estimates on or off, and reads no catalog for one", async () => {
  const real = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async () => {
    reads += 1;
    throw new Error("no catalog read for a hidden endpoint");
  };
  try {
    for (const id of HIDDEN) {
      for (const estimate of [false, true]) {
        const found = await falFind(id, undefined, estimate);
        assert.ok("why" in found, `${id} estimate ${estimate}`);
        assert.equal(found.why, `it is ${falHidden(id)}`);
      }
    }
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(reads, 0);
});

test("a job naming a hidden endpoint is refused by name, nothing sent or booked: listed, priced by the operator, or found", async () => {
  for (const id of HIDDEN) {
    const calls = [];
    const admits = [];
    const deps = {
      base: "https://gw-hidden.example",
      key: () => "sk-run-key-hidden",
      wait: async () => {},
      fetch: async (url, init = {}) => (calls.push(`${init.method ?? "GET"} ${url}`), json({ detail: "no such route" }, 404)),
      work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-hidden-"))),
      models: [id],
      prices: { prices: new Map([[id, 0.5]]) },
      estimate: true,
      find: async () => ({ found: true }),
    };
    const answer = await bookedIn({ call: "call-1", paid: { admit: async (request) => (admits.push(request), {}), settle: async () => {} } }, () => falJob({ model: id, input: { prompt: "hello" } }, deps));
    assert.equal(answer.ok, false, id);
    assert.equal(answer.refused, `refused: ${id} is ${falHidden(id)}. Nothing was sent.`);
    assert.deepEqual(calls, [], `${id}: nothing read or sent`);
    assert.equal(admits.length, 0, `${id}: nothing booked`);
  }
});

test("the listing leaves out a hidden endpoint fal's catalog lists or the operator prices", async () => {
  forgetFalCatalog();
  const page = json({ models: [entry("kotoba-technologies/kotoba-streaming-stt/v1/realtime", "speech-to-text"), entry("xai/grok-voice/realtime", "speech-to-speech"), entry("fal-ai/flux/schnell", "text-to-image")], has_more: false });
  const env = { AGENT_MODEL_BASE_URL: "https://gw.example", AGENT_FAL_PRICES: JSON.stringify({ "decart/lucy-2-6/realtime": 0.5, "fal-ai/flux/dev": 0.025 }) };
  const answer = await falModelOptions(new URLSearchParams("q=a"), env, { fetch: async () => page });
  const ids = answer.models.map((model) => model.id);
  assert.ok(ids.includes("fal-ai/flux/schnell") && ids.includes("fal-ai/flux/dev"), ids.join(", "));
  for (const id of HIDDEN) assert.ok(!ids.includes(id), id);
  forgetFalCatalog();
});

test("the OpenRouter video routers are refused by name: their price is the routed model's, never held at a worst case", async () => {
  const noBound = falTable().endpoints.filter((entry) => entry.named.includes("NO_BOUND")).map((entry) => entry.endpoint);
  // Topaz's 7, Clarity, Kandinsky, LTX 2.5's 4, MiniMax H3 Max's 3, Gemini Omni Flash v1.2 reference-to-video, and the
  // 2 routers.
  assert.equal(noBound.length, 19);
  for (const id of ROUTERS) {
    assert.ok(noBound.includes(id), id);
    assert.equal(falRateDecided(id), false, id);
    assert.equal(falPricedBy(id), undefined, id);
    assert.equal(falHidden(id), undefined, `${id} is refused, not hidden`);
    for (const estimate of [false, true]) {
      const quote = await falQuote(id, { prompt: "describe", model: "google/gemini-2.5-flash", video_urls: [VIDEO] }, { unit: "units", unitPrice: 1 }, { estimate });
      assert.ok("unpriceable" in quote, id);
      assert.match(quote.unpriceable, /the model its `model` field routes to/, id);
      assert.doesNotMatch(quote.unpriceable, /estimated/, id);
    }
  }
});

for (const id of SONILO) {
  test(`${id}: a job that leaves out duration is held and booked at 600 s, the most its duration takes, with estimates on`, async () => {
    assert.deepEqual(falPricedBy(id), { length: BOUNDED_BY });
    // $0.009 per second of output and per sample (its model page), 600 s.
    for (const [input, usd] of [
      [{ video_url: VIDEO }, 5.4],
      [{ video_url: VIDEO, num_samples: 3 }, 16.2],
      [{ video_url: VIDEO, start_offset: 30 }, 5.4],
      [{ video_url: VIDEO, duration: null, num_samples: 2 }, 10.8],
    ]) {
      const quote = await falQuote(id, input, { unit: "seconds", unitPrice: 0.009 }, { estimate: true });
      assert.ok("usd" in quote, `${JSON.stringify(input)}: ${quote.unpriceable}`);
      assert.equal(quote.usd, usd, JSON.stringify(input));
      // 600 s for each sample: fal's unit is a second of output per sample.
      assert.equal(quote.units, 600 * (input.num_samples ?? 1));
      assert.match(quote.words, /^estimated: /);
      assert.match(quote.words, /600 s/);
    }
    // Estimates off: refused as before.
    const off = await falQuote(id, { video_url: VIDEO }, { unit: "seconds", unitPrice: 0.009 });
    assert.ok("unpriceable" in off);
    assert.match(off.unpriceable, /rest of the input video/);
    // A duration named is priced exactly, never at 600 s.
    const named = await falQuote(id, { video_url: VIDEO, duration: 30 }, { unit: "seconds", unitPrice: 0.009 }, { estimate: true });
    assert.equal(named.usd, 0.27);
    assert.doesNotMatch(named.words, /estimated/);
    // A raised unit price raises the hold.
    assert.equal((await falQuote(id, { video_url: VIDEO }, { unit: "seconds", unitPrice: 0.018 }, { estimate: true })).usd, 10.8);
    // Booked at the hold, whatever length its output states.
    const metered = await falMeter({ estimate: true }).quote("run_model", { endpoint_id: id, input: { video_url: VIDEO } }, pricing(0.009, "seconds"), signal);
    assert.equal(metered.holdUsd, 5.4);
    const done = text({ request_id: "00000000-0000-4000-8000-0000000000d2", status: "completed", result: { audio: { url: VIDEO, duration: 12 } } });
    assert.equal(metered.chargeOf(done), 5.4);
  });
}
