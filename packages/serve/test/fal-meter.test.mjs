// fal's jobs are counted like any priced tool call (mcp-gateway.ts sent, fal-price.ts): a job of a fal MCP server is held
// on the run's one ledger at fal's unit price (the server's own get_pricing) times the job's billed units before it is
// sent, refused unsent when the cap can't take it, and settled at what its reply says of it. A fake MCP server stands in
// for fal's, with fal's tool names, its get_pricing answers for these endpoints (read 2026-11-20) and its reply shapes.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import zlib, { gzipSync } from "node:zlib";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { mcpGateway, mcpPinOf } from "../dist/mcp-gateway.js";
import { keepText } from "../dist/runner/redact.js";
import { bookedIn, paidStep } from "../dist/paid-calls.js";
import { falResults, FAL_OMITTED_PRICES } from "../dist/fal-price.js";
import { givingBackTwice } from "../dist/fal-batch.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { falLengthRules } from "../dist/fal-length-rule.js";
import { SAMPLES } from "./fixtures/media-samples.mjs";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");
const { sessionSpendOf } = await import("../../run-adapters/dist/runner.js");
const { bookedSpend, costWordsOf } = await import("../dist/runner/metrics.js");
const TOKEN = "mcp-token";
/** fal's OpenAPI for some endpoints, read 2026-12-08 and trimmed to their input. */
const OPENAPI = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi.json", import.meta.url), "utf8"));
const T0 = Date.parse("2026-11-20T12:00:00Z");
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

/** fal's get_pricing answers, by endpoint: [unit_price, unit]. */
const PRICES = {
  "google/nano-banana-3": [1, "units"],
  "fal-ai/ideogram/v3": [0.03, "images"],
  "fal-ai/flux/schnell": [0.003, "megapixels"],
  "fal-ai/elevenlabs/tts/eleven-v3": [0.1, "1000 characters"],
  "fal-ai/kling-video/v2.5-turbo/pro/text-to-video": [0.07, "seconds"],
  "fal-ai/latentsync": [0.005, "seconds"],
  "fal-ai/sync-lipsync/v2": [3, "minutes"],
  "fal-ai/elevenlabs/speech-to-text": [0.03, "minutes"],
  "fal-ai/whisper": [0.001111111, "compute seconds"],
  "fal-ai/elevenlabs/dubbing": [0.6, "minutes"],
  "fal-ai/elevenlabs/music": [0.6, "minutes"],
  "fal-ai/kling-video/v3/pro/image-to-video": [0.14, "seconds"],
  "fal-ai/nano-banana-pro": [0.15, "images"],
  "fal-ai/nano-banana-pro/edit": [0.15, "images"],
  "fal-ai/ideogram/character": [0.05, "images"],
  "fal-ai/veo3.1/ultra": [0.5, "seconds"],
  "fal-ai/gemini-3-pro-image-preview": [0.15, "images"],
  "fal-ai/nano-banana-2": [0.08, "images"],
  "ideogram/v4/tiling": [0.04, "images"],
  "veed/fabric-1.0": [0.08, "seconds"],
  "fal-ai/bytedance/omnihuman/v1.5": [0.16, "seconds"],
  "fal-ai/infinitalk": [0.2, "seconds"],
  "fal-ai/ffmpeg-api/merge-audio-video": [0.0002, "seconds"],
};
const KLING = "fal-ai/kling-video/v2.5-turbo/pro/text-to-video";
const TTS = "fal-ai/elevenlabs/tts/eleven-v3";
const FABRIC = "veed/fabric-1.0";
const OMNIHUMAN = "fal-ai/bytedance/omnihuman/v1.5";
/** The byte cap a talking head's voice is read under (fal-price.ts VOICE_MAX_BYTES). */
const VOICE_MAX_BYTES = 32 * 1024 * 1024;

/** A run_model reply as fal's reads: `status`, the job's handles, and its result when completed. */
const reply = (args, { status = "completed", result, replayed = false } = {}) => ({
  content: [{ type: "text", text: JSON.stringify({ status, ...(args.submission_key ? { submission_key: args.submission_key } : {}), submission_replayed: replayed, submission_journal_status: "confirmed", endpoint_id: args.endpoint_id, request_id: "01a1fa6e-6585-7862-9e90-77c1ea3097af", status_url: "https://queue.fal.run/x/requests/01a1fa6e-6585-7862-9e90-77c1ea3097af/status", response_url: "https://queue.fal.run/x/requests/01a1fa6e-6585-7862-9e90-77c1ea3097af", ...(result ? { result, has_result: true } : {}) }) }],
});

/** A fake fal server, a gateway pinned to it and the run's ledger. `capUsd`: the run's cap (null: none). `entry`:
 *  what the pin holds of the server beside its URL and tools. `run`: what a job answers. `pricing`: what get_pricing
 *  answers (a function of its arguments), by default PRICES. `gate`: the fake's own (a transport failure). `ends`: what
 *  wait_for_jobs and get_submission answer (a function of their arguments and the tool), by default no job.
 *  `settleRefusals`: how many of the first settles of each step the ledger refuses (a number or a function of the settle options), the later ones
 *  booked. `turnWriteFailures`: how many of the ledger's first writes of a settled step (its runner.turn) its store
 *  refuses, inside the run's own ledger, the later ones written. */
async function setup(t, { gatewayOptions, priceGateway, gateway: onGateway, server = "fal", booking, omitCallId, resultGuard, redact = keepText, store = memorySessionStore(), capUsd = 1, entry = { meter: "fal" }, runId, run, pricing, gate, media, upload, put, now = () => T0, url, worstFor, ledger = true, ends, settleRefusals = 0, turnWriteFailures = 0, verifiedUnits, stopped, waitStallMs, receiptAs = (receipt) => receipt } = {}) {
  const fake = await startFakeMcp({ token: TOKEN, ...(gate ? { gate } : {}) });
  t.after(() => fake.close());
  const asked = { pricing: [], jobs: [], media: [], reads: [], uploads: [], puts: [] };
  // get_pricing takes exactly { endpoint_id }: the fake refuses any other argument, as an eval's fake matches by equality.
  fake.tools.get_pricing = {
    description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false },
    run: (args) => {
      asked.pricing.push(args);
      if (pricing) return pricing(args);
      const price = PRICES[args.endpoint_id];
      return { content: [{ type: "text", text: JSON.stringify(price ? { prices: [{ endpoint_id: args.endpoint_id, unit_price: price[0], unit: price[1], currency: "USD" }], next_cursor: null, has_more: false } : { status: "not_found", endpoint_id: args.endpoint_id, suggestions: [] }) }] };
    },
  };
  for (const tool of ["run_model", "submit_job", "submit_jobs", "get_model_schema"]) {
    fake.tools[tool] = { description: tool, input: { type: "object", properties: {} }, run: (args) => (asked.jobs.push({ tool, args }), run ? run(args, tool) : reply(args)) };
  }
  // upload_file takes a file's bytes (data, base64) and its name, and answers the copy's cdn_url on fal's media (fal's MCP
  // docs); `upload` answers in its place (a function of its arguments).
  fake.tools.upload_file = {
    description: "Upload a file to fal's CDN.", input: { type: "object", properties: {} },
    run: (args) => {
      asked.uploads.push(args);
      if (upload) return upload(args);
      return { content: [{ type: "text", text: JSON.stringify({ cdn_url: `https://v3.fal.media/files/up/${asked.uploads.length}-${args.file_name}` }) }] };
    },
  };
  for (const tool of ["wait_for_jobs", "get_submission"]) {
    fake.tools[tool] = { description: tool, input: { type: "object", properties: {} }, run: (args) => (ends ? ends(args, tool) : { content: [{ type: "text", text: JSON.stringify({ status: "resolved", all_terminal: true, jobs: [] }) }] }) };
  }
  const work = await mkdtemp(join(tmpdir(), "fal-meter-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const inner = await store.open(cap.TOOL_SESSION);
  let turnWritesLeft = turnWriteFailures;
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (turnWritesLeft > 0 && records.some((r) => r.kind === "runner.turn")) {
      turnWritesLeft -= 1;
      throw new Error("the store could not write the step's turn");
    }
    await inner.append(records);
  } };
  const tools = await cap.runCap({ sessions: store, capUsd: () => capUsd ?? undefined, now: () => T0, modelOf: () => undefined, ...(stopped && { stopped }), ...(waitStallMs && { waitStallMs }) }).tools(writer);
  const admits = [];
  // Each settle the gateway asks, by its step's id: a second for one step is never asked (the ledger refuses it anyway).
  const settles = [];
  const refused = new Map();
  const paid = {
    amend: tools.amend,
    rememberCharge: (id, receipt) => tools.rememberCharge(id, receiptAs(receipt)),
    admit: (request) => (admits.push(request), tools.admit(request)),
    settle: (id, usd, options) => {
      settles.push(id);
      const left = refused.get(id) ?? (typeof settleRefusals === "function" ? settleRefusals(options) : settleRefusals);
      if (left > 0) {
        refused.set(id, left - 1);
        return Promise.reject(new Error("the ledger could not write the settle"));
      }
      return tools.settle(id, usd, options?.awaitingCharge ? { ...options, awaitingCharge: receiptAs(options.awaitingCharge) } : options);
    },
  };
  const root = [];
  const pinned = url ?? fake.url;
  const gateway = mcpGateway({
    resultGuard,
    run: runId,
    ...gatewayOptions,
    redact,
    pin: { [server]: { url: pinned, tools: ["run_model", "submit_job", "submit_jobs", "get_model_schema", "wait_for_jobs", "get_submission"].map((name) => ({ name, inputSchema: { type: "object" } })), ...entry } },
    credentials: { [server]: { url: pinned, ...(onGateway && { gateway: true, at: fake.url }), headers: { authorization: `Bearer ${TOKEN}` } } },
    work: () => work,
    commit: () => async (change) => change({ appendEntry: async (_conversation, value) => void root.push(value) }),
    capped: capUsd !== null,
    now,
    ...(verifiedUnits ? { falVerifiedUnits: verifiedUnits } : {}),
    // fal's OpenAPI, as recorded (fixtures/fal-openapi.json): an endpoint with none recorded can't be read.
    falLengths: worstFor ? { worstFor, ruleFor: async () => ({ why: "no rule" }) } : falLengthRules({ read: async (endpoint) => { if (!Object.hasOwn(OPENAPI, endpoint)) throw new Error("fal's OpenAPI answered 404"); return OPENAPI[endpoint]; } }),
    // A pin at fal's own address is sent to the fake.
    ...(url ? { fetch: (input, init) => fetch(String(input instanceof Request ? input.url : input).replace(url, fake.url), init) } : {}),
    ...priceGateway?.(fake),
    media: async (at, _signal, read) => {
      asked.media.push(at);
      asked.reads.push(read ?? null);
      if (!media || !(at in media)) throw new Error("the host answered 404");
      // A function serves each read anew: a host that answers a second fetch with other bytes.
      return typeof media[at] === "function" ? media[at]() : media[at];
    },
    // The PUT of a copy's bytes to the signed URL upload_file prepared: recorded, then `put` answers (it throws for a
    // PUT that failed). `put: null`: the gateway has no way to PUT.
    ...(put === null ? {} : { upload: async (at, bytes, signal) => {
      asked.puts.push({ url: at, bytes: [...bytes] });
      if (put) await put(at, bytes, signal);
    } }),
  });
  let calls = 0;
  const call = (tool, args, sending, callId = omitCallId ? undefined : `c${(calls += 1)}`) => {
    const send = () => gateway.call(server, tool, args, { signal: new AbortController().signal, callId, sending });
    return ledger ? bookedIn({ call: callId, paid: booking ?? paid }, send) : send();
  };
  const records = async () => store.read(cap.TOOL_SESSION);
  const turns = async () => (await records()).filter((r) => r.kind === "runner.turn" && !r.data.givenBack).map((r) => r.data.usd ?? null);
  const received = (tool) => fake.log.filter((one) => one.method === "tools/call" && one.tool === tool).length;
  // The claim letting the run go (the spec's beforeRelease): each job a submit left running settled at its hold. A
  // gateway with no such hook settled each submit at its reply already.
  const settleOpen = async () => gateway.settleOpen?.();
  return { gateway, work, fake, call, asked, admits, settles, root, records, turns, received, settleOpen, spent: () => tools.spentUsd(), capSpent: () => tools.capSpentUsd(), cost: async () => sessionSpendOf(await records()).cost };
}
const textOf = (result) => result.content.map((block) => block.text).join("");

async function sentUnpriced(run, tool, job, why) {
  const before = run.received(tool);
  await run.call(tool, job);
  assert.equal(run.received(tool), before + 1, why);
  assert.deepEqual(run.asked.jobs.at(-1).args.input, JSON.parse(JSON.stringify(job.input)), why);
  assert.equal(run.admits.at(-1).holdUsd, 3, why);
  assert.equal(run.admits.at(-1).least.usd, 0.01, why);
  if (tool === "submit_job") await run.settleOpen();
  assert.equal((await run.turns()).at(-1), null, why);
}

test("a fal image job is held before it is sent and booked at fal's price per image times its images", async (t) => {
  const run = await setup(t);
  const result = await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "a share card", image_size: "landscape_16_9", num_images: 2 }, submission_key: "card-1" });
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(JSON.parse(textOf(result)).status, "completed", "the model reads fal's reply");
  near(run.spent(), 0.06, "$0.03 an image, 2 images");
  assert.deepEqual(run.asked.pricing, [{ endpoint_id: "fal-ai/ideogram/v3" }], "get_pricing was asked for the job's endpoint, with exactly that argument");
  assert.equal(run.admits.length, 1, "one paid step: the price's read is not booked");
  const [held] = run.admits;
  assert.deepEqual({ name: held.name, holdUsd: held.holdUsd, call: held.call, chargedBy: held.chargedBy }, { name: "mcp:fal/run_model", holdUsd: 0.06, call: "c1", chargedBy: "fal" });
  assert.equal(held.basis, "fal's price for fal-ai/ideogram/v3: $0.03 per image × 2 (num_images), from get_pricing at 2026-11-20T12:00:00.000Z");
  const requests = (await run.records()).filter((r) => r.kind === "runner.request").map((r) => r.data);
  assert.deepEqual(requests.map(({ model, heldUsd, call, charged_by }) => ({ model, heldUsd, call, charged_by })), [{ model: "paid:mcp:fal/run_model", heldUsd: 0.06, call: "c1", charged_by: "fal" }], "its record names its call and who charged");
  assert.deepEqual(run.root, [], "a counted job is not marked not metered, and the price's read leaves no record");
});

test("a job that returns fewer images than it asked for is booked at the images it returned", async (t) => {
  const run = await setup(t, { run: (args) => reply(args, { result: { images: [{ url: "https://v3.fal.media/1.png" }, { url: "https://v3.fal.media/2.png" }, { url: "https://v3.fal.media/3.png" }] } }) });
  await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 4 } });
  near(run.admits[0].holdUsd, 0.12, "held at 4 images");
  near(run.spent(), 0.09, "booked at the 3 it returned");
});

test("flux/schnell is booked per megapixel, each image rounded up to a whole one", async (t) => {
  const run = await setup(t, { run: (args) => reply(args, { result: { images: Array.from({ length: args.input.num_images ?? 1 }, () => ({ url: "https://v3.fal.media/i.jpg", ...(args.input.image_size === "square_hd" ? { width: 1024, height: 1024 } : { width: 1024, height: 768 }), content_type: "image/jpeg" })) } }) });
  await run.call("run_model", { endpoint_id: "fal-ai/flux/schnell", input: { prompt: "a lighthouse", image_size: "landscape_4_3", num_images: 1 } });
  near(run.spent(), 0.003, "1024x768: 0.75 of fal's megapixel (1024x1024 pixels), rounded up to 1 at $0.003");
  assert.equal(run.admits[0].basis, "fal's price for fal-ai/flux/schnell: $0.003 per megapixel × 1 (image_size landscape_4_3, 1 image), from get_pricing at 2026-11-20T12:00:00.000Z");
  await run.call("run_model", { endpoint_id: "fal-ai/flux/schnell", input: { prompt: "a lighthouse", image_size: "square_hd", num_images: 2 } });
  near(run.admits[1].holdUsd, 0.006, "1024x1024 is fal's megapixel, 1 each, 2 images");
  near(run.spent(), 0.003 + 0.006, "both jobs");
});

test("a voiceover is booked per 1000 characters of its text", async (t) => {
  const run = await setup(t, { run: (args) => reply(args, { result: { audio: { url: "https://v3.fal.media/o.mp3", content_type: "audio/mpeg", file_size: 367848 }, timestamps: null } }) });
  await run.call("run_model", { endpoint_id: TTS, input: { text: "a".repeat(1500), voice: "Aria", stability: 0.4 } });
  near(run.spent(), 0.2, "1500 characters, 2 thousands begun at $0.10");
  assert.equal(run.admits[0].basis, `fal's price for ${TTS}: $0.1 per 1000 characters × 2 (the 1500 characters of its text, held in whole thousands), from get_pricing at 2026-11-20T12:00:00.000Z`);
});

test("a job is held and booked at the rate its settings are billed at: get_pricing's rate times the model page's ratio, a default included", async (t) => {
  // fal's model pages (read 2026-11-23), against get_pricing's one rate: Ideogram v3 renders at BALANCED by default,
  // $0.06 an image against TURBO's $0.03; Kling v3 pro image-to-video makes audio by default, $0.168 a second against
  // $0.14, and $0.196 with voice control; a Nano Banana Pro web search adds $0.015, held and booked per image; Fabric at 720p is $0.15 a second
  // against 480p's $0.08.
  const run = await setup(t, { capUsd: 5, media: TALKING_MEDIA, run: (args) => reply(args, { status: "processing" }) });
  await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "a logo" } });
  near(run.admits[0].holdUsd, 0.06, "no rendering_speed: BALANCED, its default, twice get_pricing's rate");
  assert.equal(run.admits[0].basis, `fal's price for fal-ai/ideogram/v3: $0.03 per image × 2 for rendering_speed "BALANCED", its default (fal's model page: $0.06 against $0.03) × 1 (1 image by default), from get_pricing at 2026-11-20T12:00:00.000Z`);
  await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "a logo", rendering_speed: "TURBO" } });
  near(run.admits[1].holdUsd, 0.03, "TURBO: get_pricing's rate");
  const kling3 = "fal-ai/kling-video/v3/pro/image-to-video";
  const start = { start_image_url: "https://media.example/i.png", duration: "5" };
  await run.call("run_model", { endpoint_id: kling3, input: start });
  near(run.admits[2].holdUsd, 0.168 * 5, "no generate_audio: audio on, its default");
  await run.call("run_model", { endpoint_id: kling3, input: { ...start, generate_audio: false } });
  near(run.admits[3].holdUsd, 0.112 * 5, "audio off: the page's $0.112, as fal bills it");
  await run.call("run_model", { endpoint_id: kling3, input: { ...start, elements: [{ voice_id: "v1" }] } });
  near(run.admits[4].holdUsd, 0.196 * 5, "voice control");
  await run.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "a poster", enable_web_search: true } });
  near(run.admits[5].holdUsd, 0.15 + 0.015, "a web search adds $0.015");
  assert.equal(run.admits[5].basis, "fal's price for fal-ai/nano-banana-pro: $0.15 per image plus $0.015 per image for a web search × 1 (1 image by default), from get_pricing at 2026-11-20T12:00:00.000Z");
  await run.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "a poster", num_images: 4, resolution: "4K", enable_web_search: true } });
  near(run.admits[6].holdUsd, 4 * (0.3 + 0.015), "4 images at 4K, each with the web search's $0.015");
  await run.call("run_model", head(FABRIC, { resolution: "720p" }));
  near(run.admits[7].holdUsd, 0.15 * 4, "Fabric at 720p, the 4 s voice");
  await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "a logo", rendering_speed: "turbo" } });
  near(run.admits[8].holdUsd, 0.09, "no rate for this spelling, held at the highest tier");
  assert.equal((await run.turns())[8], null);
  // The variants: Nano Banana Pro edit at Nano Banana Pro's rates; Ideogram character at its page's rates, $0.15 an image
  // at BALANCED (its default) against get_pricing's $0.05; a variant of a family billed by its settings that is not
  // decided here has no known charge.
  const variants = await setup(t, { capUsd: 20, run: (args) => reply(args, { status: "processing" }) });
  await variants.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro/edit", input: { prompt: "a poster", image_urls: ["https://v3.fal.media/files/i.png"], num_images: 4, resolution: "4K", enable_web_search: true } });
  near(variants.admits[0].holdUsd, 4 * (0.3 + 0.015), "edit: 4 images at 4K, each with the web search's $0.015");
  await variants.call("run_model", { endpoint_id: "fal-ai/ideogram/character", input: { prompt: "a mascot", reference_image_urls: ["https://v3.fal.media/files/r.png"] } });
  near(variants.admits[1].holdUsd, 0.15, "character: BALANCED, its default, at the page's $0.15");
  // Nano Banana Pro under another id at its rates; Nano Banana 2 at 4K; Ideogram v4 tiling at its page's per-megapixel
  // rate. A prompt that can ask for more images than num_images has no known charge.
  await variants.call("run_model", { endpoint_id: "fal-ai/gemini-3-pro-image-preview", input: { prompt: "a poster", num_images: 4, resolution: "4K", enable_web_search: true } });
  near(variants.admits[2].holdUsd, 1.26, "Gemini 3 Pro: 4 images at 4K, each with the web search's $0.015");
  await variants.call("run_model", { endpoint_id: "fal-ai/nano-banana-2", input: { prompt: "a poster", resolution: "4K" } });
  near(variants.admits[3].holdUsd, 0.16, "Nano Banana 2: 1 image at 4K, double its $0.08");
  await variants.call("run_model", { endpoint_id: "ideogram/v4/tiling", input: { prompt: "a pattern", expansion_model: "None" } });
  near(variants.admits[4].holdUsd, 0.24, "Ideogram v4 tiling: square_hd, its default, held at 4 megapixels at BALANCED's $0.06");
  await variants.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "4 separate variations", num_images: 1, limit_generations: false } });
  assert.match(variants.admits[5].basis, /additional generations/);
  assert.equal((await variants.turns())[5], null);
  await sentUnpriced(variants, "run_model", { endpoint_id: "fal-ai/veo3.1/ultra", input: { prompt: "a sunrise", duration: "8s" } });
  // Settled at the images returned, at the same rate, the web search's charge per image.
  const done = await setup(t, { capUsd: 5, run: (args) => reply(args, { result: { images: [{ url: "https://v3.fal.media/1.png" }, { url: "https://v3.fal.media/2.png" }] } }) });
  await done.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "a logo", num_images: 2 } });
  near(done.spent(), 0.12, "2 images at BALANCED");
  await done.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "a poster", num_images: 2, resolution: "4K", enable_web_search: true } });
  near(done.spent(), 0.12 + 2 * (0.3 + 0.015), "2 images at 4K, each with the web search's charge");
});

test("a job fal bills in whole minutes is held and booked at its length rounded up to the minute", async (t) => {
  // fal's model page (read 2026-11-23): ElevenLabs Music "will be rounded up to the closest minute", so 30 s is billed
  // as 1 minute.
  const run = await setup(t, { capUsd: 5, run: (args) => reply(args, { result: { audio: { url: "https://v3.fal.media/m.mp3", duration: 30 } } }) });
  await run.call("run_model", { endpoint_id: "fal-ai/elevenlabs/music", input: { prompt: "a bed", music_length_ms: 90_000 } });
  near(run.admits[0].holdUsd, 2 * 0.6, "90 s held as 2 whole minutes");
  assert.equal(run.admits[0].basis, "fal's price for fal-ai/elevenlabs/music: $0.6 per minute × 2 (music_length_ms, in whole minutes), from get_pricing at 2026-11-20T12:00:00.000Z");
  near(run.spent(), 0.6, "settled at the 30 s its reply states, billed as 1 whole minute");
  // A length a hair over a whole minute from a float conversion is that minute.
  await run.call("run_model", { endpoint_id: "fal-ai/elevenlabs/music", input: { prompt: "a bed", music_length_ms: 60_000 } });
  near(run.admits[1].holdUsd, 0.6, "60 s is 1 minute");
});

test("a video job is held at its input's duration; still processing, it is booked at that hold", async (t) => {
  const run = await setup(t, { run: (args) => reply(args, { status: "processing" }) });
  for (const tool of ["run_model", "submit_job"]) await run.call(tool, { endpoint_id: KLING, input: { prompt: "a wave", duration: "5" } });
  assert.deepEqual(run.admits.map((one) => one.holdUsd), [0.35, 0.35], "5 s at $0.07 a second, each");
  // The submitted job is settled by the answer that says how it ended; none came, so at the claim's release.
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.35, 0.35], "booked at the hold: fal's reply states no units");
});

test("a job whose hold passes the run's cap is refused before it is submitted", async (t) => {
  const run = await setup(t, { capUsd: 0.2 });
  const result = await run.call("run_model", { endpoint_id: KLING, input: { prompt: "a wave", duration: "5" } });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^spend_cap_reached: Not sent: this run has spent \$0 of its \$0\.20 cap, and the next step, mcp:fal\/run_model, could cost up to \$0\.35 \(fal's price for fal-ai\/kling-video\/v2\.5-turbo\/pro\/text-to-video: \$0\.07 per second × 5 \(duration\), from get_pricing at 2026-11-20T12:00:00\.000Z\)/);
  assert.equal(run.received("run_model"), 0, "fal never received the job");
  assert.equal(run.received("get_pricing"), 1, "only its price was read");
  near(run.spent(), 0, "nothing booked");
  assert.deepEqual(await run.records(), [], "no step");
});

test("a replayed submission is booked $0: the job was booked when it was first sent", async (t) => {
  const seen = new Set();
  const run = await setup(t, { run: (args) => { const replayed = seen.has(args.submission_key); seen.add(args.submission_key); return reply(args, { replayed, result: { images: [{ url: "https://v3.fal.media/1.png" }] } }); } });
  const job = { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 }, submission_key: "card-go122-1" };
  await run.call("run_model", job);
  await run.call("run_model", job);
  assert.equal(run.received("run_model"), 2, "both calls reached fal");
  assert.deepEqual(await run.turns(), [0.03, 0], "the first at its price, the replay at $0");
  near(run.spent(), 0.03, "one job");
});

test("a reply that carries no job was never billed: booked $0; a job that failed after it was accepted is booked at its hold", async (t) => {
  // fal validates the input before any charge: its refusal is an error with no request_id.
  const refused = await setup(t, { run: () => ({ content: [{ type: "text", text: JSON.stringify({ status: "error", error: { type: "validation_error", message: "Input validation failed", field_errors: [{ field: "image_size", message: "expected one of square_hd, square" }] } }) }], isError: true }) });
  const result = await refused.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", image_size: "poster", num_images: 1 } });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /validation_error/, "the model reads fal's refusal");
  assert.equal(refused.received("run_model"), 1, "it reached fal");
  assert.deepEqual(await refused.turns(), [0], "booked $0");
  // An error that names the job it accepted: fal may have billed it.
  const failed = await setup(t, { run: (args) => ({ ...reply(args, { status: "failed" }), isError: true }) });
  await failed.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } });
  assert.deepEqual(await failed.turns(), [0.03], "booked at its hold");
  // An error in words alone says nothing a program can read: at its hold, never $0.
  const prose = await setup(t, { run: () => ({ content: [{ type: "text", text: "Something went wrong." }], isError: true }) });
  await prose.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } });
  assert.deepEqual(await prose.turns(), [0.03], "booked at its hold");
  // A structured error with no request_id that is not a refusal of the input (a timeout after the request left): the
  // job may exist, so at its hold, never $0.
  const timedOut = await setup(t, { run: () => ({ content: [{ type: "text", text: JSON.stringify({ status: "error", error: { type: "upstream_timeout", message: "the queue closed before its reply arrived" } }) }], isError: true }) });
  await timedOut.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } });
  assert.deepEqual(await timedOut.turns(), [0.03], "a timeout is booked at its hold");
});

test("a reply lost after the job left is booked at its hold, the price it was sent at; unknown only for a job that had none", async (t) => {
  const lost = (_url, message) => (message?.method === "tools/call" && message.params?.name === "run_model" ? { status: 500, body: { error: "upstream" } } : undefined);
  const run = await setup(t, { gate: lost });
  const result = await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } });
  assert.equal(result.isError, true);
  assert.deepEqual(await run.turns(), [0.03], "$0.03 an image, 1 image: its hold, never $0");
  const cost = await run.cost();
  assert.equal(cost.usd, 0.03, `the run's tool cost is the hold: ${JSON.stringify(cost)}`);

  const open = await setup(t, { capUsd: null, gate: lost });
  const unpriced = await open.call("run_model", { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } });
  assert.equal(unpriced.isError, true);
  assert.deepEqual(await open.turns(), [null], "no price to settle at: unknown, never $0");
  assert.equal((await open.cost()).usd, null);
});

test("a job with unknown units runs under a cap and without one, with unknown charge", async (t) => {
  const job = { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } };
  const capped = await setup(t);
  await capped.call("run_model", job);
  assert.equal(capped.received("run_model"), 1);
  assert.deepEqual(await capped.turns(), [null]);
  assert.equal((await capped.cost()).usd, null);
  assert.equal(capped.admits[0].holdUsd, 3);
  assert.equal(capped.admits[0].least.usd, 0.01);
  assert.equal(capped.spent(), 1, "counts the room it held toward the cap");
  assert.match(capped.admits[0].basis, /could not be worked out/);

  const open = await setup(t, { capUsd: null, run: (args) => reply(args, { result: { text: "hello" } }) });
  const result = await open.call("run_model", job);
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(open.received("run_model"), 1, "with no cap it runs");
  assert.deepEqual(await open.turns(), [null], "an unknown charge, never $0");
  assert.equal((await open.cost()).usd, null, "the run's tool cost reads unknown");
  assert.deepEqual(open.root, [], "never marked not metered: fal bills it");
});

test("a price that can't be read makes the job unpriceable: get_pricing failing, or listing no price for the endpoint", async (t) => {
  const failing = await setup(t, { pricing: () => ({ content: [{ type: "text", text: "rate limited" }], isError: true }) });
  await sentUnpriced(failing, "run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "x" } });

  const unlisted = await setup(t);
  await sentUnpriced(unlisted, "run_model", { endpoint_id: "fal-ai/not-a-model", input: { prompt: "x" } });

  const noEndpoint = await setup(t);
  assert.match(textOf(await noEndpoint.call("run_model", { input: { prompt: "x" } })), /^mcp:fal\/run_model was not sent: this job names no endpoint_id to price/);
  assert.equal(noEndpoint.received("get_pricing"), 0);

  const open = await setup(t, { capUsd: null, pricing: () => ({ content: [{ type: "text", text: "rate limited" }], isError: true }) });
  await open.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "x" } });
  assert.equal(open.received("run_model"), 1, "with no cap it runs");
  assert.deepEqual(await open.turns(), [null], "an unknown charge");
});

test("a job billed by the media it is given is priced at the length its media play, read before the call: the longest", async (t) => {
  const media = { "https://v3.fal.media/files/voice.mp3": SAMPLES.mp3Info.bytes, "https://v3.fal.media/files/voice.wav": SAMPLES.wav.bytes, "https://v3.fal.media/files/page.html": new TextEncoder().encode("<html></html>") };
  // A cap over the $3 whole minute sync-lipsync v2 is held at.
  const run = await setup(t, { capUsd: 10, media, run: (args) => reply(args, { result: { video: { url: "https://v3.fal.media/o.mp4" } } }) });
  const job = { endpoint_id: "fal-ai/sync-lipsync/v2", input: { video_url: "https://v3.fal.media/files/voice.wav", audio_url: "https://v3.fal.media/files/voice.mp3" } };
  await run.call("run_model", job);
  assert.deepEqual(run.asked.media.sort(), ["https://v3.fal.media/files/voice.mp3", "https://v3.fal.media/files/voice.wav"], "each was read");
  assert.deepEqual(run.asked.reads, [{ httpsOnly: true, maxRedirects: 0 }, { httpsOnly: true, maxRedirects: 0 }], "fal's own media read https only, following no redirect");
  assert.deepEqual(run.asked.uploads, [], "media already on fal's media is not copied");
  assert.deepEqual(run.asked.jobs[0].args.input, job.input, "and fal is sent the job as the agent made it");
  // fal's page states $3 a minute of video and no fractional or per-second billing, so it is held in whole minutes.
  near(run.spent(), 3, "the 3.096 s voice, longer than the 2 s one, as 1 whole minute at $3 a minute");
  // A length its input names is not what fal bills: the media are, read before the call.
  await run.call("run_model", { ...job, input: { ...job.input, duration: 0.001 } });
  near(run.admits.at(-1).holdUsd, 3, "held at the 3.096 s voice, a whole minute, not the 0.001 s it names");
  run.admits.pop();
  assert.equal(run.admits[0].basis, "fal's price for fal-ai/sync-lipsync/v2: $3 per minute × 1 (the longest of its input media, 3.096 s read before the call, in whole minutes), from get_pricing at 2026-11-20T12:00:00.000Z");
  await run.call("run_model", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://v3.fal.media/files/voice.wav" } });
  near(run.admits[1].holdUsd, 0.03, "2 s at $0.03 a minute, a whole minute");
  assert.match(run.admits[1].basis, /× 1 \(its input media's length, 2 s read before the call, in whole minutes\)/);

  // Media whose length can't be read as it plays (not media, not there): the job is unpriceable.
  for (const audio_url of ["https://v3.fal.media/files/page.html", "https://v3.fal.media/files/gone.mp3"]) {
    await sentUnpriced(run, "run_model", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url } });
  }
});

test("media on another host is priced at the length it plays, never a length its header states, and an mp4 there runs unpriced", async (t) => {
  const { voiceSeconds } = await import("../dist/media-duration.js");
  const played = voiceSeconds(SAMPLES.mp3Info.bytes);
  const media = { "https://media.example/forged.mp3": forgedMp3(), "https://media.example/clip.mp4": SAMPLES.mp4.bytes };
  const run = await setup(t, { media, run: (args) => reply(args, { status: "processing" }) });
  // The forged Info header claims 1 frame (26 ms); the file plays 3.096 s.
  await run.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/forged.mp3" } });
  near(run.admits[0].holdUsd, 0.03, "held at the frames it plays, a whole minute");
  assert.match(run.admits[0].basis, new RegExp(`its input media's length, ${Math.round(played * 1e6) / 1e6} s read before the call`), "the frames it plays, not its header's 1 frame");
  // An mp4's only length is the one its movie header states: whoever sends the job made the file, so it is not priced.
  await sentUnpriced(run, "submit_job", { endpoint_id: "fal-ai/elevenlabs/dubbing", input: { video_url: "https://media.example/clip.mp4", target_lang: "es" } });
  assert.equal(run.asked.uploads.length, 1, "and only its media was copied: a file whose length can't be read is never uploaded");
});

test("media on another host is read once and copied to fal's storage, and the job leaves naming fal's copy: the bytes priced are the bytes fal processes", async (t) => {
  // The host answers its first fetch with a 2 s WAV and any later one with a 3.096 s MP3.
  let fetches = 0;
  const media = { "https://media.example/voice": () => (fetches += 1) === 1 ? SAMPLES.wav.bytes : SAMPLES.mp3Info.bytes };
  const run = await setup(t, { media, run: (args) => reply(args, { status: "processing" }) });
  const result = await run.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/voice", language_code: "en" } });
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(fetches, 1, "the host was fetched once");
  assert.deepEqual(run.asked.reads, [{ maxBytes: VOICE_MAX_BYTES, httpsOnly: true, maxRedirects: 0 }], "read https only, under the byte cap, following no redirect");
  assert.deepEqual(run.asked.uploads, [{ data: Buffer.from(SAMPLES.wav.bytes).toString("base64"), file_name: "input.wav" }], "the bytes read were the bytes uploaded");
  assert.deepEqual(run.asked.jobs.map((job) => job.args.input), [{ audio_url: "https://v3.fal.media/files/up/1-input.wav", language_code: "en" }], "fal was sent its own copy, never the host's URL");
  near(run.admits[0].holdUsd, 0.03, "held at the 2 s that were read and copied, a whole minute");
  assert.match(run.admits[0].basis, /its input media's length, 2 s read before the call, in whole minutes/);

  // submit_jobs: each job's own media copied, a job on fal's media left as it is; the same file in two fields, once.
  const many = await setup(t, { capUsd: 10, media: { "https://media.example/a.wav": SAMPLES.wav.bytes, "https://v3.fal.media/files/voice.mp3": SAMPLES.mp3Info.bytes }, run: (args) => reply(args, { status: "processing" }) });
  await many.call("submit_jobs", { requests: [
    { index: 0, endpoint_id: "fal-ai/sync-lipsync/v2", input: { video_url: "https://media.example/a.wav", audio_url: "https://media.example/a.wav" } },
    { index: 1, endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://v3.fal.media/files/voice.mp3" } },
  ] });
  assert.equal(many.asked.uploads.length, 1, "one copy of the one file off fal's media");
  assert.deepEqual(many.asked.jobs[0].args.requests.map((request) => request.input), [
    { video_url: "https://v3.fal.media/files/up/1-input.wav", audio_url: "https://v3.fal.media/files/up/1-input.wav" },
    { audio_url: "https://v3.fal.media/files/voice.mp3" },
  ]);
});

test("media on another host whose copy to fal's storage fails runs unpriced under a cap", async (t) => {
  const media = { "https://media.example/voice.wav": SAMPLES.wav.bytes };
  const job = { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/voice.wav" } };
  for (const [answer, why] of [
    [() => ({ isError: true, content: [{ type: "text", text: "upload failed" }] }), "upload_file answered an error"],
    [() => ({ content: [{ type: "text", text: JSON.stringify({ cdn_url: "https://media.example/copy.wav" }) }] }), "upload_file answered https://media.example/copy.wav, not an https URL on fal.media"],
    [() => ({ content: [{ type: "text", text: "uploaded" }] }), "upload_file answered no URL"],
  ]) {
    const run = await setup(t, { media, upload: answer });
    await sentUnpriced(run, "run_model", job, why);
    assert.equal(run.asked.uploads.length, 1, "one copy tried, never again");
  }
  // upload_file gives no answer at all.
  const silent = await setup(t, { media, gate: (_url, message) => (message?.method === "tools/call" && message.params?.name === "upload_file" ? { status: 502, body: { error: "bad gateway" } } : undefined) });
  await sentUnpriced(silent, "run_model", job);
  // With no cap the job runs as it was made, booked as an unknown charge, as any job that can't be priced is.
  const open = await setup(t, { capUsd: null, media, upload: () => ({ isError: true, content: [{ type: "text", text: "upload failed" }] }), run: (args) => reply(args, { result: { text: "hello" } }) });
  await open.call("run_model", job);
  assert.deepEqual(open.asked.jobs.map((sent) => sent.args.input), [job.input], "sent as the agent made it");
  assert.deepEqual(await open.turns(), [null], "an unknown charge");
});

/** A PCM WAV of `seconds` of silence, 4 kHz mono 8-bit: 4,000 bytes a second after its 44-byte header. */
function silentWav(seconds) {
  const samples = seconds * 4000;
  const b = Buffer.alloc(44 + samples, 128);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(36 + samples, 4);
  b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(4000, 24);
  b.writeUInt32LE(4000, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36, "latin1");
  b.writeUInt32LE(samples, 40);
  return new Uint8Array(b);
}
/** fal's prepare_upload answer: the signed URL its bytes are PUT to, and the URL the file has on fal's media once they are. */
const prepared = (fileUrl = "https://v3.fal.media/files/up/big-input.wav", uploadUrl = "https://storage.fal.example/put/big-input.wav?sig=1") => ({ content: [{ type: "text", text: JSON.stringify({ upload_url: uploadUrl, file_url: fileUrl }) }] });

test("media on another host over 64 KB is copied through a signed PUT: upload_file prepares it, its bytes as read go to the upload_url, and the job leaves naming the file_url", async (t) => {
  // 20 s of WAV: 80,044 bytes, over the 64 KB upload_file takes as base64 data.
  const big = silentWav(20);
  const run = await setup(t, { media: { "https://media.example/long.wav": big }, upload: (args) => (args.prepare_upload ? prepared() : { isError: true, content: [{ type: "text", text: "over 64KB: use prepare_upload" }] }), run: (args) => reply(args, { status: "processing" }) });
  const result = await run.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/long.wav", language_code: "en" } });
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(run.asked.uploads, [{ prepare_upload: true, file_name: "input.wav", file_size: big.byteLength }], "upload_file was asked to prepare a PUT of the file's size, its bytes not sent as data");
  assert.deepEqual(run.asked.puts, [{ url: "https://storage.fal.example/put/big-input.wav?sig=1", bytes: [...big] }], "the bytes read were the bytes PUT, to the URL fal signed");
  assert.deepEqual(run.asked.jobs.map((job) => job.args.input), [{ audio_url: "https://v3.fal.media/files/up/big-input.wav", language_code: "en" }], "fal was sent its own copy, never the host's URL");
  near(run.admits[0].holdUsd, 0.03, "held at the 20 s that were read and copied, a whole minute");
  assert.match(run.admits[0].basis, /its input media's length, 20 s read before the call, in whole minutes/);

  // A file at the base64 limit still goes as data, no PUT.
  const small = await setup(t, { media: { "https://media.example/short.wav": SAMPLES.wav.bytes }, run: (args) => reply(args, { status: "processing" }) });
  await small.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/short.wav" } });
  assert.deepEqual(small.asked.uploads.map((args) => Object.keys(args).sort()), [["data", "file_name"]]);
  assert.deepEqual(small.asked.puts, []);
});

test("a copy over 64 KB whose signed PUT can't be made or fails runs unpriced under a cap, and the bytes go nowhere fal did not sign", async (t) => {
  const big = silentWav(20);
  const media = { "https://media.example/long.wav": big };
  const job = { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/long.wav" } };
  for (const [options, why, puts] of [
    [{ put: null }, `the file is ${big.byteLength} bytes, over the 64000 upload_file takes as data, and this server can't PUT it to fal's storage`, 0],
    [{ upload: () => ({ isError: true, content: [{ type: "text", text: "no" }] }) }, "upload_file answered an error", 0],
    [{ upload: () => ({ content: [{ type: "text", text: JSON.stringify({ file_url: "https://v3.fal.media/files/up/x.wav" }) }] }) }, "upload_file answered no upload_url to PUT the file to", 0],
    [{ upload: () => prepared("https://media.example/copy.wav") }, "upload_file answered https://media.example/copy.wav, not an https URL on fal.media", 0],
    [{ upload: () => ({ content: [{ type: "text", text: JSON.stringify({ upload_url: "https://storage.fal.example/put/x?sig=1" }) }] }) }, "upload_file answered no URL", 0],
    [{ upload: () => prepared(), put: async () => { throw new Error("the host answered 403"); } }, "the PUT to upload_file's upload_url failed: the host answered 403", 1],
  ]) {
    const run = await setup(t, { media, ...options });
    await sentUnpriced(run, "run_model", job, why);
    assert.equal(run.asked.puts.length, puts, why);
  }
});

test("calls that copy the same bytes at once share one copy, and a copy that failed is tried again", async (t) => {
  const media = { "https://media.example/a.wav": SAMPLES.wav.bytes, "https://other.example/b.wav": SAMPLES.wav.bytes };
  const stt = (url) => ({ endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: url } });
  // fal gives each file it stores its own path; this upload takes a moment, so the two calls overlap.
  let made = 0;
  const upload = async () => {
    const n = (made += 1);
    await new Promise((done) => setTimeout(done, 50));
    return { content: [{ type: "text", text: JSON.stringify({ cdn_url: `https://v3.fal.media/files/up/${n}-input.wav` }) }] };
  };
  const run = await setup(t, { capUsd: 5, media, upload, run: (args) => reply(args, { result: { text: "hello" } }) });
  await Promise.all([run.call("run_model", stt("https://media.example/a.wav")), run.call("run_model", stt("https://other.example/b.wav"))]);
  assert.equal(made, 1, "the same bytes are uploaded once");
  assert.deepEqual(run.asked.jobs.map((sent) => sent.args.input.audio_url), ["https://v3.fal.media/files/up/1-input.wav", "https://v3.fal.media/files/up/1-input.wav"], "both leave naming the one copy");
  // A copy that failed is not kept: the next call of the same bytes copies them again.
  let fails = 1;
  const flaky = await setup(t, { capUsd: 4, media, upload: () => (fails-- > 0 ? { isError: true, content: [{ type: "text", text: "upload failed" }] } : { content: [{ type: "text", text: JSON.stringify({ cdn_url: "https://v3.fal.media/files/up/again.wav" }) }] }), run: (args) => reply(args, { result: { text: "hello" } }) });
  await sentUnpriced(flaky, "run_model", stt("https://media.example/a.wav"));
  await flaky.call("run_model", stt("https://media.example/a.wav"));
  assert.equal(flaky.asked.uploads.length, 2, "a failed copy is tried again");
  assert.deepEqual(flaky.asked.jobs.map((sent) => sent.args.input.audio_url), ["https://media.example/a.wav", "https://v3.fal.media/files/up/again.wav"]);
});

test("only an endpoint fal bills by the length of the media it is given is priced from that length; another billed per second whose input names none is unpriceable", async (t) => {
  const media = { "https://media.example/clip.mp4": SAMPLES.mp4.bytes, "https://media.example/voice.mp3": SAMPLES.mp3Info.bytes };
  const dub = await setup(t, { media, run: (args) => reply(args, { status: "processing" }) });
  await dub.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/dubbing", input: { audio_url: "https://media.example/voice.mp3", target_lang: "es" } });
  // fal bills dubbing by the minute, rounded up (its model page, read 2026-11-23): the 3.096 s voice is a whole minute.
  near(dub.admits[0].holdUsd, 0.6, "dubbing: the 3.096 s voice, billed as 1 whole minute, at $0.60 a minute");
  assert.equal(dub.admits[0].basis, "fal's price for fal-ai/elevenlabs/dubbing: $0.6 per minute × 1 (its input media's length, 3.096 s read before the call, in whole minutes), from get_pricing at 2026-11-20T12:00:00.000Z");
  // LatentSync bills per second of its output video, with a minimum up to 40 s that get_pricing does not state;
  // infinitalk and merge-audio-video bill an output no input states either.
  const capped = await setup(t, { media, capUsd: 20 });
  for (const [endpoint_id, input] of [
    ["fal-ai/latentsync", { video_url: "https://media.example/clip.mp4", audio_url: "https://media.example/voice.mp3" }],
    ["fal-ai/infinitalk", { image_url: "https://media.example/face.png", audio_url: "https://media.example/voice.mp3", prompt: "a host speaks" }],
    ["fal-ai/ffmpeg-api/merge-audio-video", { video_url: "https://media.example/clip.mp4", audio_url: "https://media.example/voice.mp3" }],
  ]) {
    await sentUnpriced(capped, "run_model", { endpoint_id, input });
    await sentUnpriced(capped, "run_model", { endpoint_id, input: { ...input, duration: 0.001 } });
  }
  assert.deepEqual(capped.asked.media, [], "their media were never read");
  const open = await setup(t, { capUsd: null, media, run: (args) => reply(args, { result: { video: { url: "https://v3.fal.media/o.mp4" } } }) });
  await open.call("run_model", { endpoint_id: "fal-ai/latentsync", input: { video_url: "https://media.example/clip.mp4", audio_url: "https://media.example/voice.mp3" } });
  assert.equal(open.received("run_model"), 1, "with no cap it runs");
  assert.deepEqual(await open.turns(), [null], "booked as an unknown charge");
});

test("a music job naming a 10 s length beside a 10 min composition plan runs unpriced under a cap; the plan alone is held at its sections", async (t) => {
  const plan = { positive_global_styles: [], negative_global_styles: [], sections: Array.from({ length: 5 }, () => ({ duration_ms: 120_000 })) };
  const capped = await setup(t, { capUsd: 100 });
  await sentUnpriced(capped, "run_model", { endpoint_id: "fal-ai/elevenlabs/music", input: { music_length_ms: 10_000, composition_plan: plan } });
  await sentUnpriced(capped, "run_model", { endpoint_id: "fal-ai/elevenlabs/music", input: { composition_plan: plan, respect_sections_durations: false } });
  const held = await setup(t, { capUsd: 100, run: (args) => reply(args, { status: "processing" }) });
  await held.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/music", input: { composition_plan: plan } });
  near(held.admits[0].holdUsd, 6, "10 minutes at $0.60 a minute");
});

// A talking head (veed/fabric-1.0, fal-ai/bytedance/omnihuman/v1.5) makes a video as long as the voice it is given: fal
// bills it per second of that video, in whole seconds. Its hold is that voice's length, read from the audio at its
// audio_url alone (never its image, never a length its input states), https only, on fal's own media (fal.media), and
// under a byte cap.
/** The sample MP3 with its Info header edited to claim 1 frame; the sample WAV with its byte rate 60 times what it plays. */
const forgedMp3 = () => { const bytes = Uint8Array.from(SAMPLES.mp3Info.bytes); new DataView(bytes.buffer).setUint32(Buffer.from(bytes).indexOf("Info") + 8, 1); return bytes; };
const forgedWav = () => { const bytes = Uint8Array.from(SAMPLES.wav.bytes); new DataView(bytes.buffer).setUint32(Buffer.from(bytes).indexOf("fmt ") + 16, 4000 * 60, true); return bytes; };
/** 125 MPEG-1 Layer III frames at 48 kHz, 24 ms each: 3 s, which a sum of 125 times 0.024 reads a hair over. */
const threeSeconds = new Uint8Array(Array.from({ length: 125 }, () => [0xff, 0xfb, (1 << 4) | (1 << 2), 0x00, ...new Array(92).fill(0)]).flat());
const TALKING_MEDIA = {
  "https://v3.fal.media/files/face.png": SAMPLES.mp4.bytes,
  "https://v3.fal.media/files/voice.mp3": SAMPLES.mp3Info.bytes,
  "https://v3.fal.media/files/voice.wav": SAMPLES.wav.bytes,
  "https://v3.fal.media/files/page.html": new TextEncoder().encode("<html></html>"),
  "https://v3.fal.media/files/forged.mp3": forgedMp3(),
  "https://v3.fal.media/files/forged.wav": forgedWav(),
  "https://v3.fal.media/files/voice.m4a": SAMPLES.m4a.bytes,
  "https://v3.fal.media/files/three.mp3": threeSeconds,
  "https://media.example/voice.mp3": SAMPLES.mp3Info.bytes,
};
const head = (endpoint_id, input) => ({ endpoint_id, input: { image_url: "https://v3.fal.media/files/face.png", audio_url: "https://v3.fal.media/files/voice.mp3", ...input } });

test("a talking head is held at the next whole second past its voice's length, read before the call from its audio_url alone, https only, under the voice's byte cap", async (t) => {
  const run = await setup(t, { media: TALKING_MEDIA, run: (args) => reply(args, { result: { video: { url: "https://v3.fal.media/o.mp4", content_type: "video/mp4" } } }) });
  const fabric = await run.call("run_model", head(FABRIC, { resolution: "480p" }));
  assert.equal(fabric.isError, undefined, textOf(fabric));
  assert.deepEqual(run.asked.media, ["https://v3.fal.media/files/voice.mp3"], "only the voice was read, never the image");
  assert.deepEqual(run.asked.reads, [{ maxBytes: VOICE_MAX_BYTES, httpsOnly: true, maxRedirects: 0 }], "read https only, under the voice's cap, following no redirect");
  near(run.admits[0].holdUsd, 4 * 0.08, "the 3.096 s voice, held at 4 whole seconds, at $0.08 a second");
  assert.equal(run.admits[0].basis, "fal's price for veed/fabric-1.0: $0.08 per second × 4 (its voice at audio_url, 3.096 s read before the call, to the next whole second past it, in whole seconds), from get_pricing at 2026-11-20T12:00:00.000Z");
  // Fabric's output states no length: it is booked at its hold, the voice's length.
  near(run.spent(), 0.32, "booked at the hold");

  const omni = await setup(t, { media: TALKING_MEDIA, run: (args) => reply(args, { result: { video: { url: "https://v3.fal.media/o.mp4" }, duration: 2.4 } }) });
  // A length its input states is not what fal bills: the voice is.
  await omni.call("run_model", head(OMNIHUMAN, { audio_url: "https://v3.fal.media/files/voice.wav", duration: 1 }));
  assert.deepEqual(omni.asked.media, ["https://v3.fal.media/files/voice.wav"], "only the voice was read");
  // A video's last frame can run past its audio: a voice of exactly 2 s is held at 3.
  near(omni.admits[0].holdUsd, 3 * 0.16, "the 2 s voice, held at 3 s at $0.16 a second, not the 1 s its input states");
  // OmniHuman's output states the length fal billed ("Duration of audio input/video output as used for billing"): it
  // settles there, in whole seconds.
  near(omni.spent(), 3 * 0.16, "settled at the 2.4 s it states, billed as 3 whole seconds");

  // The voice's length is what plays, never what its header states: an Info header claiming 1 frame is not read.
  const forged = await setup(t, { media: TALKING_MEDIA, run: (args) => reply(args, { result: { video: { url: "https://v3.fal.media/o.mp4" } } }) });
  await forged.call("run_model", head(FABRIC, { resolution: "480p", audio_url: "https://v3.fal.media/files/forged.mp3" }));
  near(forged.admits[0].holdUsd, 4 * 0.08, "the forged MP3's frames, 4 whole seconds, not its header's 1 frame");
  // A length a hair over a whole second from summing its frames is that whole second, held at the next one past it.
  await forged.call("run_model", head(FABRIC, { resolution: "480p", audio_url: "https://v3.fal.media/files/three.mp3" }));
  near(forged.admits[1].holdUsd, 4 * 0.08, "125 frames of 24 ms: 3 s, held at 4");
});

test("a talking head whose voice can't be read, or whose rate get_pricing doesn't state, runs unpriced under a cap", async (t) => {
  // No named rate for this resolution. Hold the highest at the voice's measured length.
  for (const resolution of [undefined, "480", "1080p"]) {
    const tier = await setup(t, { media: TALKING_MEDIA });
    await tier.call("run_model", head(FABRIC, resolution === undefined ? {} : { resolution }));
    near(tier.admits[0].holdUsd, 4 * 0.15, "highest rate for the measured voice");
    assert.deepEqual(await tier.turns(), [null]);
  }
  const run = await setup(t, { media: TALKING_MEDIA, capUsd: 50 });
  // A voice that is not at an https URL is never read.
  for (const audio_url of ["http://media.example/voice.mp3", "ftp://media.example/voice.mp3", "", 3, undefined]) {
    await sentUnpriced(run, "run_model", head(OMNIHUMAN, { audio_url }));
  }
  // A readable voice off fal's own media is never read either: fal fetches it again, and another host could serve fal a
  // longer voice than the one this read measured.
  await sentUnpriced(run, "run_model", head(FABRIC, { resolution: "480p", audio_url: "https://media.example/voice.mp3" }));
  assert.deepEqual(run.asked.media, [], "never read");
  // A voice whose length can't be read: not there, not media, a WAV whose fields disagree, an ISO file (whose only
  // length is the one its header states), or refused by the reader (too big, a private host, its deadline): fail closed.
  for (const audio_url of ["https://v3.fal.media/files/gone.mp3", "https://v3.fal.media/files/page.html", "https://v3.fal.media/files/forged.wav", "https://v3.fal.media/files/voice.m4a"]) {
    await sentUnpriced(run, "run_model", head(FABRIC, { resolution: "480p", audio_url }));
  }

  // A hold over the cap: refused unsent, its voice read and its price stated.
  const small = await setup(t, { capUsd: 0.3, media: TALKING_MEDIA });
  const over = await small.call("run_model", head(FABRIC, { resolution: "480p" }));
  assert.match(textOf(over), /^spend_cap_reached: Not sent: this run has spent \$0 of its \$0\.30 cap, and the next step, mcp:fal\/run_model, could cost up to \$0\.32 \(fal's price for veed\/fabric-1\.0: \$0\.08 per second × 4 \(its voice at audio_url, 3\.096 s read before the call, to the next whole second past it, in whole seconds\)/);
  assert.equal(small.received("run_model"), 0, "fal never received the job");
  near(small.spent(), 0, "nothing booked");

  // With no cap a talking head whose voice can't be read runs, booked as an unknown charge, never $0.
  const open = await setup(t, { capUsd: null, media: TALKING_MEDIA, run: (args) => reply(args, { result: { video: { url: "https://v3.fal.media/o.mp4" } } }) });
  await open.call("run_model", head(FABRIC));
  assert.equal(open.received("run_model"), 1, "with no cap it runs");
  assert.deepEqual(await open.turns(), [null], "an unknown charge");
});

test("a talking head whose voice comes cut, gzip with no content-length, is sent unpriced through the real media read, never priced at the part that came", async (t) => {
  // The voice's host sends it gzip-encoded and delimited by its connection's close, then closes the connection halfway
  // through: the read is a read to make again, so the voice is unread and the job goes on as one whose voice can't be read.
  const { publicMedia } = await import("../dist/fal-price.js");
  const { fetch: undiciFetch } = createRequire(fileURLToPath(import.meta.resolve("@parcha/pi-browser")))("undici");
  const gz = gzipSync(SAMPLES.mp3Info.bytes);
  const voiceFrom = async (body) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.end(Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\ncontent-type: audio/mpeg\r\ncontent-encoding: gzip\r\nconnection: close\r\n\r\n"), body])));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const read = publicMedia(async () => ({ lookup: async () => ["93.184.216.34"], fetchImpl: (url, init) => undiciFetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, init) }));
    const box = {};
    box.run = await setup(t, { capUsd: 50, media: { ...TALKING_MEDIA, "https://v3.fal.media/files/voice.mp3": () => read("https://v3.fal.media/files/voice.mp3", new AbortController().signal, box.run.asked.reads.at(-1)) } });
    return box.run;
  };
  // Whole: held at its 3.096 s, to the next whole second past it.
  const whole = await voiceFrom(gz);
  await whole.call("run_model", head(FABRIC, { resolution: "480p" }));
  near(whole.admits[0].holdUsd, 4 * 0.08, "the whole voice, read through the real media read");
  // Cut halfway: unread, sent unpriced; never held at the part of the voice that came.
  await sentUnpriced(await voiceFrom(gz.subarray(0, gz.length >> 1)), "run_model", head(FABRIC, { resolution: "480p" }), "a cut voice");
});

test("a talking head whose voice comes zstd with a window over 8 MiB is sent unpriced through the real media read, never refused for it", async (t) => {
  // The voice's host sends it zstd-encoded, its frame declaring a window of 2^24 bytes: the media read refuses it (the
  // window is over undici's limit), and that refusal is the voice's alone, never the job's. The voice is unread, so the
  // job goes on as one whose voice can't be read. A window of exactly 2^23 reads, and the job is held at its voice.
  const { publicMedia } = await import("../dist/fal-price.js");
  const { fetch: undiciFetch } = createRequire(fileURLToPath(import.meta.resolve("@parcha/pi-browser")))("undici");
  const windowed = (log) => new Promise((resolve, reject) => {
    const out = [];
    const encoder = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_windowLog]: log } });
    encoder.on("data", (bytes) => out.push(bytes)).on("end", () => resolve(Buffer.concat(out))).on("error", reject);
    encoder.end(SAMPLES.mp3Info.bytes);
  });
  const voiceFrom = async (body) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: audio/mpeg\r\ncontent-encoding: zstd\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`), body])));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const read = publicMedia(async () => ({ lookup: async () => ["93.184.216.34"], fetchImpl: (url, init) => undiciFetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, init) }));
    const box = {};
    box.run = await setup(t, { capUsd: 50, media: { ...TALKING_MEDIA, "https://v3.fal.media/files/voice.mp3": () => read("https://v3.fal.media/files/voice.mp3", new AbortController().signal, box.run.asked.reads.at(-1)) } });
    return box.run;
  };
  const within = await voiceFrom(await windowed(23));
  await within.call("run_model", head(FABRIC, { resolution: "480p" }));
  near(within.admits[0].holdUsd, 4 * 0.08, "a window of 2^23: the voice read, held at its 3.096 s to the next whole second");
  await sentUnpriced(await voiceFrom(await windowed(24)), "run_model", head(FABRIC, { resolution: "480p" }), "a window over 8 MiB: the voice unread, the job sent unpriced");
});

test("submit_jobs is held at the sum of its jobs; a mixed batch holds the priced jobs under a cap", async (t) => {
  const run = await setup(t, { run: (args) => ({ content: [{ type: "text", text: JSON.stringify({ results: args.requests.map((one) => ({ index: one.index, endpoint_id: one.endpoint_id, status: "submitted", request_id: `r${one.index}`, submission_replayed: false })) }) }] }) });
  const requests = [
    { index: 0, endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } },
    { index: 1, endpoint_id: TTS, input: { text: "a".repeat(1000), voice: "Aria" } },
    { index: 2, endpoint_id: KLING, input: { prompt: "a wave", duration: "10" } },
    { index: 3, endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "y", num_images: 2 } },
  ];
  await run.call("submit_jobs", { requests });
  near(run.admits[0].holdUsd, 0.03 + 0.1 + 0.7 + 0.06, "the sum of its four jobs");
  await run.settleOpen();
  near(run.spent(), 0.89, "booked at the sum");
  assert.deepEqual(run.asked.pricing, [{ endpoint_id: "fal-ai/ideogram/v3" }, { endpoint_id: TTS }, { endpoint_id: KLING }], "each endpoint's price read once, one endpoint a call");
  assert.match(run.admits[0].basis, /^fal's price for fal-ai\/ideogram\/v3: \$0\.03 per image × 1 \(num_images\); fal's price for fal-ai\/elevenlabs\/tts\/eleven-v3: /);

  const lines = safetyLog(t);
  const mixed = [...requests.slice(0, 1), { index: 1, endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } }];
  await run.call("submit_jobs", { requests: mixed });
  assert.equal(run.received("submit_jobs"), 2);
  assert.deepEqual(run.asked.jobs[1].args.requests, mixed);
  const mixedHold = run.admits.find((item) => item.call === "c2" && item.hold);
  near(mixedHold.holdUsd, 3.03, "priced job plus room for one unknown");
  near(mixedHold.least.usd, 0.01, "enough to send one item");
  await run.settleOpen();
  assert.deepEqual((await run.turns()).slice(-2), [0.03, null]);
  const short = await setup(t, { capUsd: 0.02 });
  await short.call("submit_jobs", { requests: mixed });
  assert.deepEqual(short.asked.jobs[0].args.requests, [mixed[1]]);
  const admission = "event=fal_unpriced run=unknown route=mcp jobs=1 model=fal-ai/whisper reason=unit_unknown";
  assert.deepEqual(lines, [admission, "event=fal_unpriced_end run=unknown route=mcp model=fal-ai/whisper stated=unread",
    admission, "event=fal_unpriced_end run=unknown route=mcp model=fal-ai/whisper stated=unread"]);
});

test("an unpriced MCP job logs after approval and before the server answers", async (t) => {
  const lines = safetyLog(t);
  const job = { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/voice.mp3" } };
  let atServer;
  const run = await setup(t, { runId: "kite-run", run: (args) => {
    atServer = lines.slice();
    return reply(args);
  } });
  await run.call("run_model", job, async () => "approval declined");
  assert.equal(run.received("run_model"), 0);
  assert.deepEqual(lines, []);
  await run.call("run_model", job);
  assert.deepEqual(atServer, ["event=fal_unpriced run=kite-run route=mcp jobs=1 model=fal-ai/whisper reason=unit_unknown"]);
  assert.deepEqual(lines, [...atServer, "event=fal_unpriced_end run=kite-run route=mcp model=fal-ai/whisper stated=none"]);
});

const NB3 = "google/nano-banana-3";
for (const [name, endpoint_id, price, input, model, reason] of [
  ["a price fal does not answer", "fal-ai/unlisted", undefined, {}, "fal-ai/unlisted", "no_price_read read=not_listed"],
  ["an id that is no model id", "a prompt, by mistake", undefined, {}, "unknown", "no_price_read read=not_listed"],
  ["a family's undecided variant", `${NB3}/video-to-image`, [1, "units"], {}, `${NB3}/video-to-image`, "no_table"],
  ["fal's generic unit with no table", "fal-ai/unlisted", [1, "units"], {}, "fal-ai/unlisted", "no_table"],
  ["characters with no counted field", "fal-ai/unlisted", [0.1, "1000 characters"], {}, "fal-ai/unlisted", "no_table"],
  ["a unit counted after the job", "fal-ai/unlisted", [0.1, "compute seconds"], {}, "fal-ai/unlisted", "unit_unknown"],
  ["another unit than its table's", NB3, [1, "images"], {}, NB3, "unit_unknown"],
  ["another unit than its bound's", "alibaba/happy-wan/prime/reference-to-video", [1, "videos"], {}, "alibaba/happy-wan/prime/reference-to-video", "unit_unknown"],
  ["a count that is no number", NB3, [1, "units"], { num_images: "two" }, NB3, "input_not_countable"],
  ["a setting held at an estimate", NB3, [1, "units"], { enable_web_search: true }, NB3, "input_not_countable"],
]) {
  test(`an unpriced job logs its model and reason: ${name}`, async (t) => {
    const lines = safetyLog(t);
    const pricing = () => ({ content: [{ type: "text", text: JSON.stringify({ prices: price ? [{ endpoint_id, unit_price: price[0], unit: price[1], currency: "USD" }] : [] }) }] });
    const run = await setup(t, { capUsd: 10, pricing });
    await run.call("run_model", { endpoint_id, input: { prompt: "private words", ...input } });
    assert.equal(run.received("run_model"), 1);
    assert.deepEqual(lines, [`event=fal_unpriced run=unknown route=mcp jobs=1 model=${model} reason=${reason}`,
      `event=fal_unpriced_end run=unknown route=mcp model=${model} stated=none`]);
  });
}

test("a batch logs one line for each model and reason, for the unpriced jobs it sends", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { capUsd: 10, run: (args) => ({ content: [{ type: "text", text: JSON.stringify({ results: args.requests.map((_, index) => ({ index, status: "submitted", request_id: `r${index}` })) }) }] }) });
  const whisper = { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } };
  await run.call("submit_jobs", { requests: [whisper, imageJob, { endpoint_id: "fal-ai/unlisted", input: {} }, whisper] });
  assert.deepEqual(lines, [
    "event=fal_unpriced run=unknown route=mcp jobs=2 model=fal-ai/whisper reason=unit_unknown",
    "event=fal_unpriced run=unknown route=mcp jobs=1 model=fal-ai/unlisted reason=no_price_read read=other_shape",
  ]);
});

const unlistedJob = { endpoint_id: "fal-ai/unlisted", input: { prompt: "private input" } };
const unlistedLine = "event=fal_unpriced run=unknown route=mcp jobs=1 model=fal-ai/unlisted reason=no_price_read";
const endLine = "event=fal_unpriced_end run=unknown route=mcp model=fal-ai/unlisted stated=";
const loseReply = (tool) => (_url, message) => message?.params?.name === tool ? { status: 502, body: {} } : undefined;
const zeroPrice = { endpoint_id: unlistedJob.endpoint_id, unit_price: 0, currency: "USD", unit: "images" };

for (const [read, pricing] of [
  ["no_answer", undefined],
  ["error", () => ({ isError: true, content: [{ type: "text", text: "private error https://example.org" }] })],
  ["unreadable", () => ({ content: [{ type: "text", text: "private text" }] })],
  ["other_shape", () => asText({ prices: [{ ...zeroPrice, currency: "EUR" }] })],
  ["not_listed", () => asText({ prices: [{ ...zeroPrice, endpoint_id: "fal-ai/other" }] })],
  ["zero", () => asText({ prices: [zeroPrice] })],
]) test(`MCP unpriced admission and booking with read=${read}`, async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { capUsd: 10, pricing, gate: pricing ? undefined : loseReply("get_pricing") });
  await run.call("run_model", unlistedJob);
  assert.equal(run.admits[0].holdUsd, 3);
  assert.deepEqual(await run.turns(), [null]);
  assert.deepEqual(lines, [`${unlistedLine} read=${read}`, endLine + "none"]);
});

for (const [name, entry, stated, booked] of [
  ["cost before units", { result: { usage: { cost: 0.25 } }, billable_units: 3 }, "cost", 0.25],
  ["zero cost", { result: { usage: { cost: 0 } } }, "cost", 0],
  ["units beside result", { billable_units: 0.5 }, "units", null],
  ["units in result", { result: { billable_units: 4 } }, "units", null],
  ["zero units", { billable_units: 0 }, "none", null],
  ["text units", { billable_units: "3" }, "none", null],
  ["lost reply", undefined, "unread", null],
  ["failed", { status: "failed" }, undefined, null],
  ["rejected", { status: "rejected" }, undefined, 0],
  ["replayed", { submission_replayed: true }, undefined, 0],
]) test(`MCP unpriced ending and booking with ${name}`, async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { capUsd: 10, gate: entry ? undefined : loseReply("run_model"),
    run: () => asText({ status: "completed", request_id: "job", result: {}, ...entry }) });
  await run.call("run_model", unlistedJob);
  assert.equal(run.admits[0].holdUsd, 3);
  assert.deepEqual(await run.turns(), [booked]);
  assert.deepEqual(lines, [unlistedLine + " read=other_shape", ...(stated ? [endLine + stated] : [])]);
});

for (const refusal of ["JSON-RPC", "HTTP 403"]) test(`MCP unpriced run_model has no end line after refusal via ${refusal}`, async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { capUsd: 10, gate: (_url, message) => {
    if (message?.params?.name !== "run_model") return;
    return refusal === "JSON-RPC"
      ? { status: 200, body: { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "invalid arguments" } } }
      : { status: 403, body: {} };
  } });
  const result = await run.call("run_model", unlistedJob);
  assert.equal(result.isError, true);
  assert.match(textOf(result), refusal === "JSON-RPC" ? /invalid arguments/ : /refused its credential/);
  assert.equal(run.admits[0].holdUsd, 3);
  assert.deepEqual(await run.turns(), [null]);
  assert.deepEqual(lines, [unlistedLine + " read=other_shape"]);
});

for (const later of [false, true]) test(`MCP unpriced run_model logs upstream_timeout once (later answer=${later})`, async (t) => {
  const lines = safetyLog(t);
  const submission_key = "unlisted-job";
  const run = await setup(t, { capUsd: 10,
    run: () => ({ ...asText({ status: "error", error: { type: "upstream_timeout" } }), isError: true }),
    ends: () => asText({ submission_key, request_id: "job", status: "completed", result: { usage: { cost: 0.25 } } }),
  });
  const result = await run.call("run_model", { ...unlistedJob, submission_key });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /upstream_timeout/);
  assert.equal(run.admits[0].holdUsd, 3);
  assert.deepEqual(await run.turns(), [null]);
  if (later) {
    const answer = await run.call("get_submission", { submission_key });
    assert.match(textOf(answer), /completed/);
    await run.settleOpen();
  }
  assert.deepEqual(lines, [unlistedLine + " read=other_shape", endLine + "unread"]);
});

test("MCP counts two unpriced submissions together and logs each ending once", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { capUsd: 10, run: () => batchReply(["one", unlistedJob.endpoint_id], ["two", unlistedJob.endpoint_id]),
    ends: () => waitedReply({ request_id: "one", status: "completed", result: { billable_units: 2 } }) });
  await run.call("submit_jobs", { requests: [unlistedJob, unlistedJob] });
  for (let i = 0; i < 2; i++) await run.call("wait_for_jobs", { request_ids: ["one"] });
  await run.settleOpen();
  await run.settleOpen();
  assert.deepEqual(lines, [
    "event=fal_unpriced run=unknown route=mcp jobs=2 model=fal-ai/unlisted reason=no_price_read read=other_shape",
    endLine + "units", endLine + "unread",
  ]);
});

test("MCP separates different price reads for the same model and matches immediate endings by index", async (t) => {
  const lines = safetyLog(t);
  const prices = [[], [zeroPrice]];
  const run = await setup(t, { capUsd: 10, pricing: () => asText({ prices: prices.shift() }),
    run: () => asText({ results: [
      { index: 1, status: "completed", result: { usage: { cost: 0 } } },
      { index: 0, status: "completed", result: {} },
    ] }) });
  await run.call("submit_jobs", { requests: [unlistedJob, unlistedJob] });
  assert.deepEqual(lines, [unlistedLine + " read=not_listed", unlistedLine + " read=zero", endLine + "none", endLine + "cost"]);
});

test("MCP logs neither line when a fallback price covers an omitted model", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { pricing: () => asText({ prices: [] }) });
  await run.call("run_model", { ...imageJob, endpoint_id: "fal-ai/flux-pro" });
  assert.equal(run.received("run_model"), 1);
  assert.deepEqual(lines, []);
});

test("MCP logs neither line for a priced job", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t);
  await run.call("run_model", imageJob);
  assert.equal(run.received("run_model"), 1);
  assert.deepEqual(lines, []);
});

test("estimates for settings reserve room without changing the request or billing the estimate", async (t) => {
  const worstFor = async () => ({ seconds: { seconds: 10, from: "duration" }, outputs: { n: 4, from: "num_images" } });
  for (const [endpoint_id, input, expected] of [
    ["fal-ai/ideogram/v3", { rendering_speed: "turbo", num_images: 2 }, 0.18],
    ["fal-ai/nano-banana-pro", { limit_generations: false, num_images: 1 }, 2 * 4 * 0.15],
    [KLING, { duration: "long" }, 0.7],
  ]) {
    const meter = await setup(t, { capUsd: 10, worstFor });
    await meter.call("run_model", { endpoint_id, input });
    assert.deepEqual(meter.asked.jobs[0].args.input, input);
    near(meter.admits[0].holdUsd, expected, endpoint_id);
    assert.deepEqual(await meter.turns(), [null]);
    assert.equal((await meter.cost()).usd, null);
    const short = await setup(t, { capUsd: expected - 0.001, worstFor });
    assert.equal((await short.call("run_model", { endpoint_id, input })).isError, true);
    assert.equal(short.received("run_model"), 0);
  }
});

test("search on a token-priced image uses twice the list estimate only at admission and books the full reported cost", async (t) => {
  const run = await setup(t, { capUsd: 20, run: (args) => reply(args, { result: { usage: { cost: 5 } } }) });
  const endpoint_id = "google/nano-banana-3";
  const input = { prompt: "a kite" };
  await run.call("run_model", { endpoint_id, input });
  await run.call("run_model", { endpoint_id, input: { ...input, enable_web_search: true } });
  near(run.admits[1].holdUsd, run.admits[0].holdUsd * 2, "search estimate");
  assert.equal(run.asked.jobs[1].args.input.enable_web_search, true);
  assert.deepEqual(await run.turns(), [5, 5], "a stated charge can exceed either hold");
  const turns = (await run.records()).filter((r) => r.kind === "runner.turn");
  for (const [i, turn] of turns.entries()) near(turn.data.overHoldUsd, 5 - run.admits[i].holdUsd, "overage on the same turn");
});

test("a capped unpriced call needs one cent of room for each job, even at exact exhaustion", async (t) => {
  const job = { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } };
  const full = await setup(t, { capUsd: 0.03 });
  await full.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "kite", rendering_speed: "TURBO" } });
  assert.equal(full.spent(), 0.03);
  assert.equal((await full.call("run_model", job)).isError, true);
  assert.equal(full.received("run_model"), 1);
  const requests = [0, 1].map((index) => ({ index, ...job }));
  for (const capUsd of [0.019, 0.02, 7]) {
    const pair = await setup(t, { capUsd });
    await pair.call("submit_jobs", { requests });
    assert.equal(pair.received("submit_jobs"), 1);
    assert.equal(pair.asked.jobs[0].args.requests.length, capUsd < 0.02 ? 1 : 2);
    await pair.settleOpen();
    assert.equal(pair.spent(), Math.min(capUsd, 6));
    assert.equal((await pair.cost()).usd, null);
    assert.deepEqual(await pair.turns(), capUsd < 0.02 ? [null] : [null, null]);
  }
});

const unknownJob = { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } };
const smallJob = { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x" } };
const submittedBatch = ({ requests }) => asText({ results: requests.map(({ index }, at) =>
  ({ index: index ?? at, status: "submitted", request_id: "batch-" + (index ?? at) })).reverse() });

test("a batch reserves each unknown cent before priced items and keeps indices and keys in one send", async (t) => {
  for (const reverse of [false, true]) {
    const questions = [];
    const resultGuard = { mode: reverse ? "shadow" : "gate", runId: "run-a", agentId: "agent-a", check: async q => { questions.push(q); return { verdict: "allow" }; } };
    const completed = ({ requests }) => asText({ results: requests.map(({ index }) =>
      ({ index, status: "completed", request_id: "batch-" + index, result: { text: "TEXT-A" } })).reverse() });
    const run = await setup(t, { capUsd: 0.04, run: completed, resultGuard });
    const requests = [{ index: 7, ...smallJob }, { index: 5, ...unknownJob }, { index: 3, ...unknownJob }]
      .map((job) => ({ ...job, submission_key: "k" + job.index }));
    if (reverse) requests.reverse();
    let approvals = 0;
    const answer = await run.call("submit_jobs", { submission_key: "batch", requests }, async () => { approvals++; });
    assert.equal(approvals, 1);
    assert.equal(run.received("submit_jobs"), 1);
    assert.deepEqual(run.asked.jobs[0].args, { submission_key: "batch", requests: requests.filter((r) => r.index !== 7) });
    assert.deepEqual(questions.map(q => q.arguments), [{ submission_key: "batch", requests }]);
    assert.equal(questions[0].result_text, textOf(answer), "result moderation sees the reply with the skipped job restored");
    const { results } = JSON.parse(textOf(answer));
    assert.deepEqual(results.map((r) => r.index), requests.map((r) => r.index));
    const skip = results.find((r) => r.index === 7);
    assert.equal(skip.status, "rejected");
    assert.equal(skip.error.type, "budget_exceeded");
    assert.match(skip.error.message, /0\.03.*0\.02/);
    assert.equal(skip.request_id, undefined);
    assert.deepEqual(run.admits.filter((r) => !r.hold).map((r) => r.holdUsd), [0.03, 0.01]);
    await run.settleOpen();
    near(run.spent(), 0, "both finished with no price stated");
  }
});

/** The run's paid-tools session as its journal reads it back (journal-reader.ts folds each charge into its turn): the
 *  session's key, then its records in its own conversation. */
async function journalOf(run) {
  const { reportedTurns } = await import("@parcha/agentrun-kernel");
  const entries = reportedTurns(await run.records()).map((r, i) => ({ ...r, id: String(i + 1), conversationId: 9 }));
  return [{ id: "0", conversationId: 1, kind: "agentrun.session.key", data: { key: "paid-tools", conversation: 9 } }, ...entries];
}

async function batchUsage(run) {
  const { usageLinesOf } = await import("../dist/run-usage.js");
  const { lines } = usageLinesOf(await journalOf(run));
  assert.equal(lines.length, 1);
  return lines[0];
}

test("a costly first item can be skipped, with one call, known subtotal and unknown count", async (t) => {
  const run = await setup(t, { capUsd: 0.05, run: submittedBatch });
  const requests = [{ endpoint_id: TTS, input: { text: "a".repeat(1000) } }, smallJob, unknownJob];
  const answer = await run.call("submit_jobs", { requests });
  const { results } = JSON.parse(textOf(answer));
  assert.deepEqual(results.map((r) => r.index), [0, 1, 2]);
  assert.equal(results[0].error.type, "budget_exceeded");
  assert.equal(run.asked.jobs[0].args.requests.length, 2);
  assert.deepEqual(run.admits.filter((r) => !r.hold).map((r) => r.holdUsd), [0.03, 0.02]);
  await run.settleOpen();
  const usage = await batchUsage(run);
  assert.equal(usage.quantity, 1);
  assert.equal(usage.usd, null);
  assert.equal(usage.so_far_usd, 0.03);
  assert.equal(usage.unpriced, 1);
});

test("ambiguous indices fail before holding, and a declined subset returns every hold", async (t) => {
  const run = await setup(t, { capUsd: 0.03, run: submittedBatch });
  for (const index of [1, -1, "7", 1.5]) {
    const answer = await run.call("submit_jobs", { requests: [{ ...unknownJob, index }, smallJob] });
    assert.equal(answer.isError, true);
  }
  assert.equal(run.admits.length, 0);
  const args = { requests: [smallJob, unknownJob] };
  await run.call("submit_jobs", args, async () => "declined");
  assert.equal(run.received("submit_jobs"), 0);
  assert.deepEqual(await run.turns(), []);
  await run.call("submit_jobs", args);
  assert.equal(run.received("submit_jobs"), 1);
  await run.settleOpen();
  near(run.spent(), 0.03);
});

test("a batch validates even a key on a job that would be skipped", async (t) => {
  const run = await setup(t, { capUsd: 0.01, runId: "key-check", url: "https://mcp.fal.ai/mcp" });
  const answer = await run.call("submit_jobs", { requests: [unknownJob, { ...smallJob, submission_key: "k".repeat(112) }] });
  assert.equal(answer.isError, true);
  assert.match(textOf(answer), /submission_key/);
  assert.equal(run.admits.length, 0);
  assert.equal(run.received("submit_jobs"), 0);
});

test("a batch retries a temporary reservation release once before approval and sends once", async (t) => {
  const run = await setup(t, { capUsd: 0.06, run: submittedBatch, settleRefusals: (options) => options?.givenBack ? 1 : 0 });
  let approvals = 0;
  await run.call("submit_jobs", { requests: [smallJob, smallJob] }, async () => {
    approvals++;
    assert.deepEqual(run.settles, [run.admits[0].id, run.admits[0].id]);
  });
  assert.equal(approvals, 1);
  assert.equal(run.received("submit_jobs"), 1);
  assert.equal(run.asked.jobs[0].args.requests.length, 2);
  assert.equal(run.admits.length, 3);
  await run.settleOpen();
  near(run.spent(), 0.06);
  assert.equal((await batchUsage(run)).quantity, 1);
});

test("a batch stops before approval if its temporary reservation cannot be released", async (t) => {
  const run = await setup(t, { capUsd: 1, settleRefusals: 2 });
  let approvals = 0;
  const answer = await run.call("submit_jobs", { requests: [smallJob, smallJob] }, async () => { approvals++; });
  assert.equal(answer.isError, true);
  assert.equal(approvals, 0);
  assert.equal(run.admits.length, 1);
  assert.deepEqual(run.settles, [run.admits[0].id, run.admits[0].id]);
  assert.equal(run.received("submit_jobs"), 0);
  near(run.spent(), 0);
});

test("a refused booking write for an immediate batch result is retried without another submit", async (t) => {
  const run = await setup(t, {
    settleRefusals: (options) => options?.givenBack ? 0 : 1,
    run: () => asText({ results: [0, 1].map((index) => ({ index, status: "rejected", error: { type: "validation_error" } })) }),
  });
  await run.call("submit_jobs", { requests: [smallJob, smallJob] });
  assert.equal(run.received("submit_jobs"), 1);
  assert.deepEqual(await run.turns(), [0, 0]);
});

test("declining approval releases all admitted batch items before the next call", async (t) => {
  const run = await setup(t, { capUsd: 0.05, run: submittedBatch });
  const args = { requests: [smallJob, unknownJob, unknownJob] };
  const declined = await run.call("submit_jobs", args, async () => "declined");
  assert.equal(declined.isError, true);
  assert.equal(run.received("submit_jobs"), 0);
  assert.deepEqual(run.settles, run.admits.map((r) => r.id));
  assert.deepEqual(await run.turns(), []);
  await run.call("submit_jobs", args);
  assert.deepEqual(run.asked.jobs[0].args.requests, args.requests);
  await run.settleOpen();
  near(run.spent(), 0.05);
  const usage = await batchUsage(run);
  assert.equal(usage.quantity, 1, "only the second call counts");
  assert.equal(usage.unpriced, 2);
  assert.equal(usage.so_far_usd, 0.03);
});

test("declining approval retries each refused release once, and the next call has its room back", async (t) => {
  const run = await setup(t, { capUsd: 0.05, run: submittedBatch, settleRefusals: (options) => options?.givenBack ? 1 : 0 });
  const args = { requests: [smallJob, unknownJob, unknownJob] };
  const declined = await run.call("submit_jobs", args, async () => "declined");
  assert.equal(declined.isError, true);
  assert.equal(run.received("submit_jobs"), 0);
  assert.deepEqual(run.settles, run.admits.flatMap((r) => [r.id, r.id]), "each release refused once, then written");
  assert.deepEqual(await run.turns(), []);
  await run.call("submit_jobs", args);
  assert.deepEqual(run.asked.jobs[0].args.requests, args.requests, "the whole room is back for the next call");
  await run.settleOpen();
  near(run.spent(), 0.05);
});

test("the batch's booking writes a refused give-back a second time, and any other settle once, its refusal passed on", async () => {
  const writes = [];
  const admits = [];
  let refusals = 0;
  const booking = givingBackTwice({
    admit: async (request) => (admits.push(request.id), {}),
    settle: async (id, usd, options) => {
      writes.push([id, usd, options?.givenBack === true]);
      if (refusals > 0) { refusals--; throw new Error("the write was refused"); }
      return usd;
    },
  });
  await booking.admit({ id: "a" });
  assert.deepEqual(admits, ["a"], "an admission goes through once");
  refusals = 1;
  await assert.rejects(booking.settle("charge", 0.25), /the write was refused/);
  assert.deepEqual(writes, [["charge", 0.25, false]], "a charge's settle is written once, never retried: its refusal is the caller's");
  writes.length = 0;
  refusals = 1;
  await booking.settle("hold", 0, { givenBack: true });
  assert.deepEqual(writes, [["hold", 0, true], ["hold", 0, true]], "a give-back refused once is written again");
  writes.length = 0;
  refusals = 2;
  await assert.rejects(booking.settle("hold", 0, { givenBack: true }), /the write was refused/);
  assert.deepEqual(writes, [["hold", 0, true], ["hold", 0, true]], "twice at most");
});

test("a batch at exact exhaustion submits nothing, and a batch at exactly the floors admits every unknown", async (t) => {
  const run = await setup(t, { capUsd: 0.03, run: submittedBatch });
  const requests = [unknownJob, smallJob, unknownJob, unknownJob];
  let approvals = 0;
  const send = () => run.call("submit_jobs", { requests }, async () => { approvals++; });
  const { results } = JSON.parse(textOf(await send()));
  assert.deepEqual(results.map((item) => item.status), ["submitted", "rejected", "submitted", "submitted"]);
  assert.equal(results[1].error.type, "budget_exceeded");
  assert.deepEqual(run.admits.slice(1).map((r) => r.holdUsd), [0.01, 0.01, 0.01]);
  await run.settleOpen();
  assert.equal((await send()).isError, true);
  assert.equal(run.received("submit_jobs"), 1);
  assert.equal(approvals, 1);
  near(run.spent(), 0.03);
});

test("a long answer of a filed paid tool: its first part filed, its summary, then the pending receipts whole", async (t) => {
  const questions = [];
  const resultGuard = { mode: "gate", runId: "run-a", agentId: "agent-a", check: async q => { questions.push(q.result_text); return { verdict: "allow" }; } };
  const run = await setup(t, { resultGuard, gatewayOptions: { filed: () => ({ folder: "made", show: [] }) }, run: () => asText({ results: [
    { index: 0, status: "completed", request_id: receiptId(0), result: { text: "z".repeat(70_000) } },
    { index: 1, status: "submitted", request_id: receiptId(1) },
  ] }) });
  const lines = textOf(await run.call("submit_jobs", { requests: [{ index: 0, ...smallJob }, { index: 1, ...smallJob }] })).split("\n");
  assert.equal(lines.length, 4, "the summary's three lines, then the receipts");
  const [, path] = /^submit_jobs answered [0-9,]+ characters, and only its first part was read: 64,000 characters are filed at (made\/submit_jobs-\S+-first-part\.txt) /.exec(lines[0]);
  assert.equal(await readFile(join(run.work, path), "utf8"), questions[0]);
  assert.deepEqual(JSON.parse(lines[3]).results.map((row) => row.request_id), [receiptId(1)]);
  assert.ok(!lines.join("").includes("zzzz"));
  await run.settleOpen();
});

for (const bound of [40_000, 30_000]) test("within " + bound + " bytes, a checked start gives way to its note and the pending receipts after it, both whole", async (t) => {
  const questions = [];
  const resultGuard = { mode: "gate", runId: "run-a", agentId: "agent-a", check: async q => { questions.push(q.result_text); return { verdict: "allow" }; } };
  const run = await setup(t, { resultGuard, gatewayOptions: { resultMaxBytes: bound }, run: () => asText({ results: [
    { index: 0, status: "completed", request_id: receiptId(0), result: { text: "\u6f22".repeat(70_000) } },
    { index: 1, status: "submitted", request_id: receiptId(1) },
  ] }) });
  const answer = textOf(await run.call("submit_jobs", { requests: [{ index: 0, ...smallJob }, { index: 1, ...smallJob }] }));
  const note = "\nThe rest of this result was not read.\n";
  const [start, pending, ...more] = answer.split(note);
  assert.deepEqual(more, []);
  assert.deepEqual(JSON.parse(pending).results.map((row) => row.request_id), [receiptId(1)], "the receipts whole");
  assert.ok(questions[0].startsWith(start), "nothing the check has not read");
  assert.ok(Buffer.byteLength(answer) <= bound && Buffer.byteLength(answer) > bound - 4, `${Buffer.byteLength(answer)} of ${bound}`);
  await run.settleOpen();
});

test("a split batch keeps scoped keys and distinguishes compacted positions from explicit indices", async (t) => {
  const questions = [];
  const run = await setup(t, { resultGuard: receiptGuard(questions), capUsd: 0.02, runId: "my-run", url: "https://mcp.fal.ai/mcp", run: (args) => asText({
    submission_key: args.submission_key,
    jobs: args.requests.map((one, at) => ({ index: one.index ?? at, submission_key: one.submission_key, request_id: receiptId(at), status: "submitted" })),
  }) });
  const answer = await run.call("submit_jobs", { submission_key: "outer", requests: [
    { ...smallJob, index: 9 }, { ...unknownJob, submission_key: "first" }, { ...unknownJob, index: 0, submission_key: "second" },
  ] });
  const sent = run.asked.jobs[0].args;
  assert.match(sent.submission_key, /^outer\.[0-9a-f]{16}$/);
  const mark = sent.submission_key.slice("outer".length);
  assert.deepEqual(sent.requests.map((r) => r.submission_key), ["first" + mark, "second" + mark]);
  const body = JSON.parse(textOf(answer));
  assert.equal(body.submission_key, "outer");
  assert.deepEqual(questions, []);
  assert.deepEqual(body.jobs.map((r) => [r.index, r.submission_key]), [[9, undefined], [1, "first"], [0, "second"]]);
  await run.settleOpen();
});

test("a partial batch keeps the server's unindexed error alongside the local budget rejection", async (t) => {
  const gate = (_url, msg) => msg?.params?.name === "submit_jobs" ? { toolError: "Invalid arguments for this model" } : undefined;
  const run = await setup(t, { capUsd: 0.02, gate });
  const answer = await run.call("submit_jobs", { requests: [smallJob, unknownJob] });
  assert.equal(answer.isError, true);
  assert.match(textOf(answer), /Invalid arguments for this model/);
  assert.match(textOf(answer), /budget_exceeded/);
  assert.match(textOf(answer), /"index":1,"status":"unknown"/);
  assert.equal(run.received("submit_jobs"), 1);
  assert.deepEqual(await run.turns(), [null]);
});

test("a lost or ambiguous batch answer never causes another send or a guessed charge", async (t) => {
  for (const capUsd of [null, 1]) {
    for (const lost of [true, false]) {
      const gate = (_url, msg) => lost && msg?.params?.name === "submit_jobs" ? { status: 502, body: { error: "lost" } } : undefined;
      const run = await setup(t, { capUsd, gate, run: () => asText({ results: [0, 0].map((index) => ({ index, status: "rejected" })) }) });
      await run.call("submit_jobs", { requests: [smallJob, unknownJob] });
      await run.settleOpen();
      assert.equal(run.received("submit_jobs"), 1);
      assert.deepEqual(await run.turns(), [0.03, null]);
      if (capUsd === null) assert.equal(run.spent(), null, "no cap and one unknown cost");
      else near(run.spent(), capUsd);
    }
  }
});

test("batch polls settle out of order and a later claim amends only the outstanding receipt once", async (t) => {
  const store = memorySessionStore();
  const open = () => setup(t, { store, capUsd: 2, runId: "batch", run: submittedBatch,
    ends: ({ request_ids }) => waitedReply(...request_ids.map((id) => ({
      ...completedEntry(id, 0), result: { usage: { cost: id === "batch-1" ? 0.5 : 0.25 } },
    }))),
  });
  const first = await open();
  await first.call("submit_jobs", { requests: [unknownJob, unknownJob, smallJob] });
  await first.call("wait_for_jobs", { request_ids: ["batch-1"] });
  assert.deepEqual(await first.turns(), [0.5]);
  await first.settleOpen();
  near(first.spent(), 2.49);
  const next = await open();
  for (let i = 0; i < 2; i++) await next.call("wait_for_jobs", { request_ids: ["batch-2", "batch-0", "batch-1"] });
  near(next.spent(), 0.78);
  assert.equal((await next.records()).filter((r) => r.kind === "runner.charge").length, 1);
  assert.equal(next.received("submit_jobs"), 0);
});

test("an unpriced job cannot hide an excluded model in the same batch", async (t) => {
  for (const endpoint_id of ["openrouter/router/video", "openrouter/router/video/enterprise", "bria/video/background-removal/realtime"]) {
    for (const capUsd of [1, null]) {
      const run = await setup(t, { capUsd });
      const requests = [{ index: 0, endpoint_id: "fal-ai/whisper", input: {} }, { index: 1, endpoint_id, input: {} }];
      const answer = await run.call("submit_jobs", { requests });
      assert.equal(answer.isError, true);
      assert.equal(run.received("submit_jobs"), 0);
      assert.deepEqual(await run.records(), []);
    }
  }
});

test("submit_jobs books each job by its own outcome: a replayed or rejected one $0", async (t) => {
  const run = await setup(t, { run: (args) => ({ content: [{ type: "text", text: JSON.stringify({ results: [{ index: 0, endpoint_id: "fal-ai/ideogram/v3", status: "submitted", request_id: "r0", submission_replayed: false }, { index: 1, endpoint_id: TTS, status: "submitted", request_id: "r1", submission_replayed: true }, { index: 2, endpoint_id: KLING, status: "rejected", error: { type: "validation_error" } }] }) }] }) });
  await run.call("submit_jobs", { requests: [{ index: 0, endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x" } }, { index: 1, endpoint_id: TTS, input: { text: "a".repeat(1000) } }, { index: 2, endpoint_id: KLING, input: { prompt: "w", duration: "10" } }] });
  near(run.admits[0].holdUsd, 0.03 + 0.1 + 0.7, "held at the sum");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0, 0, 0.03], "only the job fal accepted anew");
});

test("a price its owner saved for a tool wins over fal's metering for that tool", async (t) => {
  const run = await setup(t, { entry: { meter: "fal", prices: { run_model: 0.5 } } });
  await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "x", num_images: 2 } });
  near(run.spent(), 0.5, "its owner's price");
  assert.equal(run.admits[0].basis, "the price its owner set for mcp:fal/run_model");
  assert.equal(run.received("get_pricing"), 0, "fal's price is never read");
});

test("a revision pinned before servers were marked is metered by its server's host; another host's run_model is not fal's", async (t) => {
  const old = await setup(t, { entry: {}, url: "https://mcp.fal.ai/mcp" });
  await old.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } });
  near(old.spent(), 0.03, "metered: its pinned URL is fal's");
  assert.equal(old.admits[0].chargedBy, "fal");

  const other = await setup(t, { entry: {} });
  await other.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } });
  assert.equal(other.received("get_pricing"), 0, "no price is read of a server that is not fal's");
  assert.deepEqual(other.admits, [], "nothing booked");
  assert.deepEqual(other.root.map((entry) => entry.data), [{ tool: "mcp:fal/run_model", charged_by: "fal", call: "c1" }], "not metered, as any unpriced MCP tool");
});

test("a fal tool that submits no job is not held or booked", async (t) => {
  const run = await setup(t);
  await run.call("get_model_schema", { endpoint_id: "fal-ai/ideogram/v3" });
  assert.deepEqual(run.admits, []);
  assert.equal(run.received("get_pricing"), 0);
});

test("fal's price is read once per endpoint and kept 5 minutes", async (t) => {
  let at = T0;
  const run = await setup(t, { now: () => at });
  const job = { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 1 } };
  await run.call("run_model", job);
  at = T0 + 299_000;
  await run.call("run_model", job);
  assert.equal(run.received("get_pricing"), 1, "within 5 minutes: the price read before");
  assert.match(run.admits[1].basis, /from get_pricing at 2026-11-20T12:00:00\.000Z$/, "its basis names when it was read");
  at = T0 + 301_000;
  await run.call("run_model", job);
  assert.equal(run.received("get_pricing"), 2, "past 5 minutes: read again");
  near(run.spent(), 0.09, "three jobs");
});

test("a fal job with no run to book it under is never sent", async (t) => {
  const run = await setup(t, { ledger: false });
  const result = await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "x" } });
  assert.equal(textOf(result), "mcp:fal/run_model was not sent: this call has no run to book its price under.");
  assert.equal(run.received("run_model"), 0);
});

test("a save pins a fal server as metered: by the toolkit its owner gave it, or by its host; a carried pin keeps its mark", () => {
  const listed = { tools: [{ name: "run_model", inputSchema: { type: "object" } }] };
  const servers = {
    key: { url: "https://mcp.fal.ai/mcp", ...listed },
    named: { url: "https://fal.internal.example/mcp", toolkit: "fal", ...listed },
    linear: { url: "https://mcp.linear.app/mcp", toolkit: "linear", ...listed },
    carried: { url: "https://fal.internal.example/mcp", meter: "fal", ...listed },
  };
  const pin = mcpPinOf(Object.keys(servers).map((name) => `mcp:${name}/run_model`), { server: (name) => servers[name] });
  assert.deepEqual(Object.fromEntries(Object.entries(pin).map(([name, entry]) => [name, entry.meter])), { key: "fal", named: "fal", linear: undefined, carried: "fal" });
  assert.deepEqual(Object.keys(pin.linear), ["url", "tools"], "a server that is not fal's is pinned as before");
});

// fal's submit_job and submit_jobs accept a job and answer before it runs ("submitted", its request_id, no result):
// that reply is no charge. The job is held from its submit and booked by the later wait_for_jobs or get_submission
// answer that says how it ended: completed at the units it states (else its hold), refused on its input naming the job
// $0, refused by fal's content policy at the job's price, any other failure at its hold. A job no answer says ended is
// booked at its hold when the claim lets the run go (settleOpen), once.
const NANO = "fal-ai/nano-banana-pro";
/** A nano-banana-pro job of 2 images: held at $0.30. */
const NANO_JOB = { endpoint_id: NANO, input: { prompt: "a poster", num_images: 2 } };
const asText = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
/** submit_job's reply, as fal's reads: accepted, not run. */
const submittedReply = (request_id, endpoint_id = NANO) => asText({ status: "submitted", endpoint_id, request_id, has_result: false, submission_replayed: false, next_action: "call wait_for_jobs with this request_id" });
/** wait_for_jobs' answer, as fal's reads, with its `jobs` entries. */
const waitedReply = (...jobs) => asText({ status: "resolved", all_terminal: jobs.every((job) => job.terminal === true), jobs });
const completedEntry = (request_id, images, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "completed", terminal: true, job_outcome: "completed", has_result: true, result: { images: Array.from({ length: images }, (_, at) => ({ url: `https://v3.fal.media/${request_id}-${at}.png` })) } });
// Losing the process drops the gateway's open jobs without running settleOpen. Give each
// successor only the persisted records, just as a new process would read them.
async function reclaim(t, run, ends) {
  const store = memorySessionStore();
  await (await store.open(cap.TOOL_SESSION)).append(await run.records());
  return setup(t, { store, runId: "jobs", capUsd: 8, run: () => assert.fail("resubmitted"), ends });
}

test("the same fal request id in another run cannot amend a recovered job", async (t) => {
  const id = "job-1";
  const first = await setup(t, { runId: "other", capUsd: 8, run: () => submittedReply(id, unknownJob.endpoint_id) });
  await first.call("submit_job", unknownJob);
  const next = await reclaim(t, first, () => waitedReply({ ...completedEntry(id, 0),
    endpoint_id: unknownJob.endpoint_id, result: { usage: { cost: 0.9 } } }));
  await next.call("wait_for_jobs", { request_ids: [id] });
  const rows = await next.records();
  assert.equal(rows.filter((row) => row.kind === "runner.charge").length, 0);
  assert.equal((await batchUsage(next)).usd, null);
  near(next.spent(), 3);
});

for (const cost of [0.9, null, 4.2]) {
  test(`lost claim after submit_job keeps an unpriced job amendable once (cost ${cost})`, async (t) => {
    const id = "job-1";
    const first = await setup(t, { runId: "jobs", capUsd: 8, run: () => submittedReply(id, unknownJob.endpoint_id) });
    await first.call("submit_job", unknownJob);
    assert.deepEqual(await first.turns(), []);
    const ends = () => waitedReply({ ...completedEntry(id, 0), endpoint_id: unknownJob.endpoint_id,
      result: cost === null ? {} : { usage: { cost } } });
    let run = await reclaim(t, first, ends);
    for (let poll = 0; poll < 2; poll++) {
      await run.call("wait_for_jobs", { request_ids: [id] });
      const line = await batchUsage(run);
      assert.equal(line.usd, cost);
      assert.equal(line.quantity, 1);
      near(run.spent(), cost ?? 3);
      const rows = await run.records();
      const turn = rows.find((r) => r.kind === "runner.turn").data;
      assert.equal(turn.usd, null);
      assert.match(turn.awaitingCharge.key, /^[0-9a-f]{64}$/);
      const charges = rows.filter((r) => r.kind === "runner.charge");
      assert.deepEqual(charges.map((r) => r.data.usd), cost === null ? [] : [cost]);
      if (cost === null) assert.equal(line.unpriced, 1);
      if (cost > 3) near(charges[0].data.overHoldUsd, 1.2);
      if (!poll) run = await reclaim(t, run, ends);
    }
  });
}

for (const partial of [false, true]) test(`lost claim after submit_jobs matches receipts across reverse polls (partial ${partial})`, async (t) => {
  const first = await setup(t, { runId: "jobs", capUsd: 8, run: submittedBatch });
  await first.call("submit_jobs", { requests: [unknownJob, unknownJob] });
  const run = await reclaim(t, first, ({ request_ids }) => waitedReply(...request_ids.map((id) => ({
    ...completedEntry(id, 0), endpoint_id: unknownJob.endpoint_id,
    result: partial && id === "batch-0" ? {} : { usage: { cost: id === "batch-1" ? 0.25 : 0.9 } },
  }))));
  await run.call("wait_for_jobs", { request_ids: ["batch-1"] });
  near(run.spent(), 3.25);
  assert.equal((await batchUsage(run)).unpriced, 1);
  await run.call("wait_for_jobs", { request_ids: ["batch-0", "batch-1"] });
  const line = await batchUsage(run);
  assert.equal(line.quantity, 1);
  if (partial) {
    assert.equal(line.usd, null);
    assert.equal(line.unpriced, 1);
    near(line.so_far_usd, 0.25);
    near(run.spent(), 3.25);
  } else near(line.usd, 1.15);
  const rows = await run.records();
  const jobs = rows.filter((r) => r.kind === "runner.request" && r.data.pending);
  assert.deepEqual(rows.filter((r) => r.kind === "runner.charge").map((r) => [r.data.turn, r.data.usd]),
    [[jobs[1].data.turn, 0.25], ...(partial ? [] : [[jobs[0].data.turn, 0.9]])]);
});

test("a later wait prices a closed unknown job once, including on a fresh claim", async (t) => {
  const endpoint_id = "fal-ai/whisper";
  for (const kind of ["submit", "wait", "immediate"]) {
    const store = memorySessionStore();
    let result = {};
    const entry = () => ({ ...completedEntry("req-1", 0), endpoint_id, result });
    const open = () => setup(t, { store, runId: "same-run",
      run: () => kind === "immediate" ? asText(entry()) : submittedReply("req-1", endpoint_id),
      ends: (_, tool) => tool === "get_submission" ? asText(entry()) : waitedReply(entry()),
    });
    const first = await open();
    await first.call(kind === "immediate" ? "run_model" : "submit_job", { endpoint_id, input: { audio_url: "https://media.example/voice.mp3" } });
    if (kind === "wait") await first.call("wait_for_jobs", { request_ids: ["req-1"] });
    await first.settleOpen();
    assert.deepEqual(await first.turns(), [null]);
    const next = kind === "submit" ? await open() : first;
    result = kind === "wait" ? { billable_units: 9 } : { usage: { cost: 0.2 } };
    await next.call("get_submission", { request_id: "req-1" });
    result = { usage: { cost: 1.5 } };
    await next.call("wait_for_jobs", { request_ids: ["req-1"] });
    near(next.spent(), kind === "wait" ? 0.01 : 0.2, kind);
    assert.equal((await next.records()).filter((r) => r.kind === "runner.charge").length, 1);
  }
});

for (const lost of [false, true]) test(`a batch keeps each setting rate across claims in reverse order (lost claim ${lost})`, async (t) => {
  const endpoint_id = "fal-ai/kling-video/v2.6/pro/text-to-video";
  const store = memorySessionStore();
  const requests = [true, false].map((generate_audio, index) => ({
    index, endpoint_id, input: { duration: "abc", generate_audio },
  }));
  const open = () => setup(t, {
    store, runId: "by-setting", capUsd: 5,
    pricing: () => asText({ prices: [{ endpoint_id, unit: "seconds", unit_price: 0.07, currency: "USD" }] }),
    run: submittedBatch,
    ends: () => waitedReply(...[1, 0].map((i) => ({
      ...completedEntry("batch-" + i, 0, i), endpoint_id, billable_units: 5, result: { seed: 7 },
    }))),
  });
  const first = await open();
  await first.call("submit_jobs", { requests });
  if (!lost) await first.settleOpen();
  const next = await open();
  assert.deepEqual(await next.turns(), [null, null]);
  near(next.spent(), 2.1, "the maximum durations");
  for (let i = 0; i < 2; i++) await next.call("wait_for_jobs", { request_ids: ["batch-1", "batch-0"] });
  near(next.spent(), 1.05, "the two reported durations");
  const charges = (await next.records()).filter((r) => r.kind === "runner.charge");
  assert.deepEqual(charges.map((r) => r.data.usd).sort(), [0.35, 0.7]);
});

test("a wait settles the original unknown job once, from reported cost or known billable units", async (t) => {
  const endpoint_id = "fal-ai/whisper";
  for (const [result, expected] of [[{ usage: { cost: 0.2 } }, 0.2], [{ usage: { cost: 1.25 } }, 1.25], [{ billable_units: 9 }, 0.01], [{ usage: { cost: "0.2" } }, null]]) {
    const run = await setup(t, { capUsd: 1, run: () => submittedReply("req-1", endpoint_id),
      ends: () => waitedReply({ ...completedEntry("req-1", 0), endpoint_id, result }) });
    await run.call("submit_job", { endpoint_id, input: { audio_url: "https://media.example/voice.mp3" } });
    assert.deepEqual(await run.turns(), []);
    for (let i = 0; i < 2; ++i) await run.call("wait_for_jobs", { request_ids: ["req-1"] });
    await run.settleOpen();
    assert.deepEqual(await run.turns(), [expected]);
    near(run.spent(), expected ?? 1, "only a reported cost replaces a hold");
  }
});

const FINISHED = { text: "hello" };

test("an unpriced job that finished stating no price counts at $0 with its cost unknown: at once, submitted then awaited, and in a batch", async (t) => {
  const ends = ({ request_ids }) => waitedReply(...request_ids.map((id) => ({ ...completedEntry(id, 0), endpoint_id: unknownJob.endpoint_id, result: FINISHED })));
  const roads = {
    run_model: async (run) => run.call("run_model", unknownJob),
    submit_job: async (run) => { await run.call("submit_job", unknownJob); await run.call("wait_for_jobs", { request_ids: ["req-1"] }); },
    submit_jobs: async (run) => { await run.call("submit_jobs", { requests: [unknownJob, unknownJob] }); await run.call("wait_for_jobs", { request_ids: ["batch-0", "batch-1"] }); },
  };
  for (const [road, go] of Object.entries(roads)) {
    const run = await setup(t, { capUsd: 0.67, ends, run: (args, tool) => tool === "run_model" ? reply(args, { result: FINISHED }) : tool === "submit_job" ? submittedReply("req-1", unknownJob.endpoint_id) : submittedBatch(args) });
    await go(run);
    await run.settleOpen();
    near(run.spent(), 0, road);
    assert.deepEqual(await run.turns(), road === "submit_jobs" ? [null, null] : [null], `${road}: unknown, never $0`);
    assert.equal((await run.cost()).usd, null, road);
    const usage = await batchUsage(run);
    assert.equal(usage.usd, null, road);
    await go(run);
    assert.equal(run.received(road), 2, `${road}: the room is back for the next job`);
  }
});

test("a finished job that states a price, or one that can't be read, keeps today's booking", async (t) => {
  const answered = (args, over) => asText({ status: "completed", endpoint_id: args.endpoint_id, request_id: "req-1", has_result: true, result: FINISHED, ...over });
  for (const [over, spent] of [
    [{ result: { ...FINISHED, usage: { cost: 0.2 } } }, 0.2],
    [{ billable_units: 9 }, 0.01],
    [{ result: { ...FINISHED, usage: { cost: "0.2" } } }, 1],
    [{ result: { ...FINISHED, billable_units: "many" } }, 1],
    [{ result: { ...FINISHED, status: "IN_PROGRESS" } }, 1],
    [{ result: null }, 1],
    [{ status: "failed", result: undefined, has_result: false }, 1],
    [{ status: "in_progress", result: undefined, has_result: false }, 1],
  ]) {
    const run = await setup(t, { run: (args) => answered(args, over) });
    await run.call("run_model", unknownJob);
    await run.settleOpen();
    near(run.spent(), spent, JSON.stringify(over));
  }
});

test("while an unpriced job runs its hold stays: a second beside it goes with what is left, from one cent, or waits unsent for the first to end", async (t) => {
  for (const [capUsd, second] of [[0.67, undefined], [3, undefined], [3.01, 0.01], [3.4, 0.4]]) {
    let end;
    let sent;
    let asked;
    const ending = new Promise((done) => { end = done; });
    const first = new Promise((done) => { sent = done; });
    const secondAsked = new Promise((done) => { asked = done; });
    const run = await setup(t, { capUsd, run: async (args) => {
      if (args.input.first) { sent(); await ending; }
      return reply(args, { result: FINISHED });
    } });
    const one = run.call("run_model", { ...unknownJob, input: { ...unknownJob.input, first: true } });
    await first;
    const push = run.admits.push.bind(run.admits);
    run.admits.push = (request) => (asked(), push(request));
    const two = run.call("run_model", unknownJob);
    if (second === undefined) await secondAsked;
    else await two;
    assert.equal(run.received("run_model"), second === undefined ? 1 : 2, `$${capUsd}: sent while the first runs`);
    end();
    for (const answer of [await one, await two]) assert.notEqual(answer.isError, true, textOf(answer));
    assert.equal(run.received("run_model"), 2, "each job left once");
    const holds = (await run.records()).filter((r) => r.kind === "runner.request").map((r) => r.data.heldUsd);
    assert.equal(holds.length, 2);
    near(holds[0], Math.min(capUsd, 3), "the first");
    near(holds[1], second ?? Math.min(capUsd, 3), "the second");
    near(run.spent(), 0, "both finished");
  }
});

test("a job waiting for the first one's room ends its wait unsent when that room stays held, when nothing ends in time, or at the run's stop", { timeout: 60_000 }, async (t) => {
  for (const ending of ["failed", "never seen", "stalled", "stopped"]) {
    const stop = new AbortController();
    let end;
    let sent;
    let asked;
    const ended = new Promise((done) => { end = done; });
    const first = new Promise((done) => { sent = done; });
    const secondAsked = new Promise((done) => { asked = done; });
    const run = await setup(t, { capUsd: 0.67, stopped: stop.signal, ...(ending === "stalled" && { waitStallMs: 200 }), run: async (args) => {
      sent();
      await ended;
      return ending === "never seen" ? asText("NO JSON") : { ...reply(args, { status: "failed" }), isError: true };
    } });
    const one = run.call("run_model", unknownJob);
    await first;
    const push = run.admits.push.bind(run.admits);
    run.admits.push = (request) => (asked(), push(request));
    const two = run.call("run_model", unknownJob).then((answer) => answer.isError === true, () => true);
    await secondAsked;
    if (ending === "stopped") stop.abort(new Error("STOPPED"));
    if (ending === "failed" || ending === "never seen") end();
    assert.equal(await two, true, `${ending}: refused`);
    assert.equal(run.received("run_model"), 1, `${ending}: never sent`);
    end();
    await one;
    near(run.spent(), 0.67, `${ending}: the first keeps its hold`);
  }
});

test("a cost stated after a job counted at $0 is booked once, in this claim or the next", async (t) => {
  for (const again of [false, true]) {
    const store = memorySessionStore();
    let result = FINISHED;
    const open = () => setup(t, { store, runId: "same-run", run: () => submittedReply("req-1", unknownJob.endpoint_id),
      ends: () => waitedReply({ ...completedEntry("req-1", 0), endpoint_id: unknownJob.endpoint_id, result }) });
    const first = await open();
    await first.call("submit_job", unknownJob);
    await first.call("wait_for_jobs", { request_ids: ["req-1"] });
    near(first.spent(), 0);
    const next = again ? await open() : first;
    near(next.spent(), 0, "a new claim reads the same figure");
    result = { ...FINISHED, usage: { cost: 0.2 } };
    for (let i = 0; i < 2; i += 1) await next.call("wait_for_jobs", { request_ids: ["req-1"] });
    near(next.spent(), 0.2);
    assert.equal((await batchUsage(next)).usd, 0.2);
  }
});

/** A job fal's content policy refused, as fal's wait_for_jobs entry reads (its field errors beside its status). */
const contentPolicyEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "failed", terminal: true, job_outcome: "failed", rejection: "content_policy", http_status: 422, field_errors: [{ path: ["body", "prompt"], message: "The content could not be processed because it contained material flagged by a content checker.", type: "content_policy_violation" }], field_error_codes: ["content_policy_violation"], error: "No output was produced." });
/** A job fal failed on its input's validation, naming the job. */
const validationEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "failed", terminal: true, job_outcome: "failed", http_status: 422, field_errors: [{ path: ["body", "aspect_ratio"], message: "Input should be '1:1', '16:9' or '9:16'", type: "literal_error" }], field_error_codes: ["literal_error"], error: "Input validation failed." });
/** A job that failed after it ran, for no reason of its input. */
const failedEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "failed", terminal: true, job_outcome: "failed", http_status: 500, error: "Internal server error." });
const runningEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "in_progress", terminal: false, job_outcome: "pending" });
/** `promise`, or a failure after `ms`: a call left waiting on a step that never settles fails the test, never hangs it. */
const within = (promise, ms = 30_000, what = "the call") => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} still waiting after ${ms} ms`)), ms).unref())]);

const receiptId = index => `01a1fa6e-6585-7862-9e90-${String(index).padStart(12, "0")}`;
const receiptBatch = ({ requests }) => asText({ results: requests.map(({ index }, at) =>
  ({ index: index ?? at, status: "submitted", request_id: receiptId(index ?? at) })).reverse() });

for (const mode of ["gate", "shadow"]) test("fal receipts stay visible until a result arrives in " + mode, async t => {
  const questions = [];
  const resultGuard = { mode, agentId: "agent-a", runId: "run-a", check: async q => { questions.push(q); return { verdict: "refuse", text: "LINE-A" }; } };
  const id = receiptId(1);
  const submitted = submittedReply(id);
  const pending = waitedReply(runningEntry(id));
  const done = waitedReply(completedEntry(id, 1));
  let poll = pending;
  const run = await setup(t, { resultGuard, run: () => submitted, ends: () => poll });
  const receipt = await run.call("submit_job", NANO_JOB);
  assert.deepEqual(receipt, submitted);
  const wait = () => run.call("wait_for_jobs", { request_ids: [JSON.parse(textOf(receipt)).request_id] });
  assert.equal(textOf(await wait()), textOf(pending));
  const url = `https://queue.fal.run/x/requests/${id}`;
  for (const body of [
    { status: "IN_QUEUE", request_id: id, queue_position: 2, logs: [], result: null, media: [] },
    { status: "pending", queue_status: "IN_PROGRESS", request_id: id, submission_journal_status: "confirmed" },
    { status: "queued", request_id: id, poll_after_ms: 20, retry_after: 1, retry_after_ms: 1000, position: 2 },
    { status: "IN_PROGRESS", request_id: id, logs: [] },
    { status_url: (url + "/status?").padEnd(512, "x") },
    { status_url: url + "/status", response_url: url, cancel_url: url + "/cancel" }, { request_id: id },
  ]) {
    poll = asText(body);
    const { status_url, response_url, cancel_url, ...safe } = body;
    assert.equal(textOf(await run.call("get_submission", { request_id: id })), mode === "gate" ? JSON.stringify(safe) : textOf(poll));
  }
  assert.deepEqual(questions, []);
  poll = done;
  assert.equal(textOf(await wait()), mode === "gate" ? "LINE-A" : textOf(done));
  assert.deepEqual(questions.map(q => q.result_text), [textOf(done)]);
  assert.deepEqual(await run.turns(), [0.15]);
});

for (const mode of ["gate", "shadow"]) test("fal partial batches check completed results and preserve pending receipts in " + mode, async t => {
  const questions = [];
  const resultGuard = { mode, agentId: "agent-a", runId: "run-a", check: async q => { questions.push(q); return { verdict: "refuse", text: "LINE-A" }; } };
  const requests = [smallJob, unknownJob, unknownJob].map((job, index) => ({ ...job, index }));
  const run = await setup(t, { capUsd: 0.04, resultGuard, run: receiptBatch });
  const batch = await run.call("submit_jobs", { requests });
  assert.equal(batch.isError, undefined);
  assert.deepEqual(JSON.parse(textOf(batch)).results.map(r => r.request_id ?? r.status), ["rejected", receiptId(1), receiptId(2)]);
  assert.deepEqual(questions, []);
  const waiting = receiptId(2);
  const mixed = waitedReply(completedEntry("done", 1, 1), { ...runningEntry(waiting, 2), endpoint_id: unknownJob.endpoint_id });
  const submit = async guard => (await setup(t, { capUsd: 0.04, resultGuard: guard, run: () => mixed })).call("submit_jobs", { requests });
  const poll = await setup(t, { resultGuard, ends: () => mixed });
  const answers = [await submit(resultGuard), await poll.call("wait_for_jobs", { request_ids: ["done", waiting] })];
  assert.equal(questions.length, 2);
  for (const question of questions) {
    assert.match(question.result_text, /done-0.png/);
    assert.ok(!question.result_text.includes(waiting));
  }
  if (mode === "gate") {
    for (const answer of answers) {
      assert.match(textOf(answer), /LINE-A/);
      assert.ok(textOf(answer).includes(waiting));
      assert.doesNotMatch(textOf(answer), /done-0.png/);
    }
  } else assert.deepEqual(answers, [await submit(undefined), mixed]);
});

test("fal queue fields never exempt result content, including a separate structured answer", async t => {
  const questions = [];
  const resultGuard = { mode: "gate", agentId: "agent-a", runId: "run-a", check: async q => { questions.push(q); return { verdict: "refuse", text: "LINE-A" }; } };
  const queued = { request_id: receiptId(1), status: "IN_QUEUE" };
  const queue = await setup(t, { resultGuard, run: () => asText(queued) });
  assert.equal(textOf(await queue.call("run_model", NANO_JOB)), JSON.stringify(queued));
  assert.deepEqual(questions, []);
  const actual = { ...queued, result: { text: "TEXT-A" } };
  for (const response of [asText(actual), { ...asText(queued), structuredContent: actual }, { ...asText(actual), structuredContent: queued }]) {
    const run = await setup(t, { resultGuard, run: () => response });
    const answer = await run.call("run_model", NANO_JOB);
    assert.equal(textOf(answer), response.structuredContent ? "LINE-A\n" + JSON.stringify(queued) : "LINE-A");
    assert.equal(questions.at(-1).result_text.trim(), JSON.stringify(actual));
  }
  assert.equal(questions.length, 3);
  const other = await setup(t, { resultGuard, entry: {}, ends: () => asText(queued) });
  assert.equal(textOf(await other.call("get_submission", { submission_key: "key" })), "LINE-A");
});

test("fal receipt fields with unexpected values or finished jobs go through result moderation", async t => {
  const id = receiptId(1);
  const url = `https://queue.fal.run/x/requests/${id}/status`;
  const questions = [];
  const resultGuard = { mode: "gate", agentId: "agent-a", runId: "run-a", check: async q => { questions.push(q.result_text); return { verdict: "refuse", text: "LINE-A" }; } };
  let body;
  const run = await setup(t, { resultGuard, ends: () => asText(body) });
  const missed = [];
  for (const change of [
    { media: [{ url: "https://media.example/a" }] }, { logs: [{ message: "Notes" }] }, { status_url: url.padEnd(513, "x") },
    { status: { text: "Notes" } }, { next_action: ["Notes"] }, { status: "completed" }, { terminal: true }, { has_result: true },
    { request_id: "job-1" }, { queue_position: "2" }, { poll_after_ms: false }, { position: null }, { retry_after: "soon" },
    { retry_after_ms: "1000" }, { terminal: 0 }, { has_result: "false" }, { submission_replayed: "false" }, { all_terminal: 0 },
    { next_action: "More notes" }, { next_action: "x".repeat(600) }, { submission_journal_status: "other" },
    { status: "other" }, { queue_status: "other" }, { job_outcome: "other" }, { endpoint_id: 1 },
    { submission_key: "x".repeat(129) }, { status_url: url + " notes" }, { status_url: url + "x".repeat(600) },
    { response_url: url.replace("https:", "http:") }, { cancel_url: url.replace(".run/", ".run.example/") },
  ]) {
    body = { request_id: id, status: "IN_QUEUE", ...change };
    const answer = await run.call("get_submission", { request_id: id });
    if (textOf(answer) !== "LINE-A" || questions.pop() !== JSON.stringify(body)) missed.push(change);
  }
  assert.deepEqual(missed, []);
});

const receiptGuard = (questions, verdict = "refuse") => ({
  mode: "gate", agentId: "agent-a", runId: "run-a",
  async check(q) { questions.push(q.result_text); return { verdict, text: "LINE-A" }; },
});

for (const tool of ["get_submission", "wait_for_jobs"]) test("fal poll IDs must be requested by " + tool, async t => {
  const id = receiptId(1), questions = [];
  let poll;
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => submittedReply(id), ends: () => poll });
  await run.call("submit_job", NANO_JOB);
  const ask = tool === "get_submission" ? { request_id: id.toUpperCase() } : { request_ids: [receiptId(3), id.toUpperCase()] };
  const read = row => {
    poll = tool === "get_submission" ? asText(row) : waitedReply(row);
    return run.call(tool, ask);
  };
  assert.equal(textOf(await read(runningEntry(id))), textOf(poll));
  assert.deepEqual(questions, []);
  for (const row of [runningEntry(receiptId(2)), { request_id: receiptId(2), status: "IN_QUEUE" }]) {
    assert.equal(textOf(await read(row)), "LINE-A");
    assert.equal(questions.pop(), textOf(poll));
  }
});

for (const tool of ["submit_job", "get_submission"]) test("fal submitted keys must match on " + tool, async t => {
  const questions = [], id = receiptId(1);
  let body;
  const echo = () => asText(body);
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: echo, ends: echo });
  const args = tool === "submit_job" ? NANO_JOB : { request_id: id };
  const ask = { ...args, submission_key: "Label:A" };
  body = { status: "IN_QUEUE", request_id: id, submission_key: ask.submission_key };
  assert.equal(textOf(await run.call(tool, ask)), JSON.stringify(body));
  assert.deepEqual(questions, []);
  body.submission_key = "Label:B".padEnd(125, "b");
  for (const call of [ask, args]) {
    assert.equal(textOf(await run.call(tool, call)), "LINE-A");
    assert.equal(questions.pop(), JSON.stringify(body));
  }
});

test("fal keyed polls accept only the recorded job after the run suffix is removed", async t => {
  const questions = [], id = receiptId(1), key = "Label:A";
  let returned = id.toUpperCase(), sent;
  const run = await setup(t, { runId: "my-run", url: "https://mcp.fal.ai/mcp", resultGuard: receiptGuard(questions),
    run: ({ submission_key }) => asText({ status: "submitted", request_id: id, submission_key }),
    ends: ({ submission_key }) => {
      sent = submission_key;
      return asText({ status: "IN_QUEUE", request_id: returned, submission_key });
    },
  });
  const read = submission_key => run.call("get_submission", { submission_key });
  const submitted = await run.call("submit_job", { ...NANO_JOB, submission_key: key });
  assert.equal(JSON.parse(textOf(submitted)).submission_key, key);
  assert.equal(textOf(await read(key)), JSON.stringify({ status: "IN_QUEUE", request_id: returned, submission_key: key }));
  assert.match(sent, /^Label:A\.[0-9a-f]{16}$/);
  assert.equal(sent, run.asked.jobs[0].args.submission_key);
  assert.deepEqual(questions, []);
  assert.equal(textOf(await read("other")), "LINE-A");
  returned = receiptId(2);
  assert.equal(textOf(await read(key)), "LINE-A");
  assert.deepEqual(questions.map(q => JSON.parse(q).submission_key), ["other", key]);
});

for (const kind of ["throw", "refuse", "shadow"]) test("fal key recovery keeps the paid ID on a fresh gateway under " + kind, async t => {
  const id = receiptId(8), submission_key = "job-8", questions = [];
  const options = { runId: "claim", url: "https://mcp.fal.ai/mcp" };
  const first = await setup(t, { ...options, run: () => submittedReply(id) });
  await first.call("submit_job", { ...NANO_JOB, submission_key });
  const resultGuard = { ...receiptGuard(questions), mode: kind === "shadow" ? "shadow" : "gate", async check(q) {
    questions.push(q.result_text);
    if (kind === "throw") throw new Error("CHECK-A");
    return { verdict: "refuse", text: "LINE-A" };
  } };
  const safe = { status: "IN_QUEUE", request_id: id, submission_key, queue_position: 2 };
  const base = "https://queue.fal.run/owner/model/requests/" + id;
  let extra = {};
  const next = await setup(t, { ...options, resultGuard, ends: args => asText({ ...safe, submission_key: args.submission_key, ...extra }) });
  for (extra of [{}, { endpoint_id: NANO }, { status_url: base + "/status", response_url: base, cancel_url: base + "/cancel" }]) {
    const reply = await next.call("get_submission", { submission_key });
    assert.deepEqual(reply, asText(kind === "shadow" ? { ...safe, ...extra } : safe));
  }
  assert.equal(questions.length, kind === "shadow" ? 3 : 0);
  extra = { ...extra, endpoint_id: NANO };
  const recovered = JSON.parse(textOf(await next.call("get_submission", { submission_key })));
  extra = { endpoint_id: KLING };
  const follow = await next.call("get_submission", { request_id: recovered.request_id });
  assert.deepEqual(follow, asText({ status: "IN_QUEUE", request_id: id, queue_position: 2, ...(kind === "shadow" ? extra : {}) }));
  if (kind === "shadow") return;
  for (extra of [{ result: { text: "RESULT-A" } }, { submission_key: "other" }, { request_id: "other" }]) {
    const reply = await next.call("get_submission", { submission_key });
    assert.equal(reply.isError, true);
    assert.ok(!textOf(reply).includes(id));
  }
  assert.equal(questions.length, 3);
});

for (const tool of ["get_submission", "wait_for_jobs"]) test("fal ID polls accept the recorded submission key on " + tool, async t => {
  const id = receiptId(1), questions = [];
  let submission_key = "key-1";
  const reply = () => {
    const row = { ...runningEntry(id), submission_key };
    return tool === "get_submission" ? asText(row) : waitedReply(row);
  };
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => submittedReply(id), ends: reply });
  await run.call("submit_job", { ...NANO_JOB, submission_key });
  const read = () => run.call(tool, tool === "get_submission" ? { request_id: id } : { request_ids: [id] });
  assert.deepEqual(await read(), reply());
  assert.deepEqual(questions, []);
  submission_key = "other";
  assert.equal(textOf(await read()), "LINE-A");
});

test("fal key recovery cannot choose between two recorded IDs for the same key", async t => {
  const questions = [], submission_key = "key";
  let index = 0;
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => submittedReply(receiptId(++index)),
    ends: () => submittedReply(receiptId(1)),
  });
  for (let i = 0; i < 2; i++) await run.call("submit_job", { ...NANO_JOB, submission_key });
  assert.deepEqual(questions, []);
  assert.equal(textOf(await run.call("get_submission", { submission_key })), "LINE-A");
});

test("fal waits with several requested IDs cannot match an endpoint on an anonymous row", async t => {
  const questions = [];
  const run = await setup(t, { resultGuard: receiptGuard(questions), ends: () => waitedReply({ status: "IN_QUEUE", endpoint_id: NANO }) });
  assert.equal(textOf(await run.call("wait_for_jobs", { request_ids: [receiptId(1), receiptId(2)] })), "LINE-A");
});

for (const tool of ["submit_job", "submit_jobs"]) test("fal excess receipt rows on " + tool + " cannot evict an earlier job", async t => {
  const questions = [], id = receiptId(1);
  let reply = submittedReply(id);
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => reply, ends: () => submittedReply(id, KLING) });
  await run.call("submit_job", NANO_JOB);
  reply = asText({ results: Array.from({ length: 257 }, (_, i) => ({ ...runningEntry(receiptId(i + 10)), index: 0 })) });
  const malformed = await run.call(tool, tool === "submit_jobs" ? { requests: [NANO_JOB] } : NANO_JOB);
  const later = await run.call("get_submission", { request_id: id });
  assert.deepEqual([textOf(malformed), textOf(later)].map(text => text === "LINE-A"), [true, true]);
  assert.equal(questions.length, 2);
});

for (const kind of ["duplicate index", "identical row", "extra index", "unsent index", "conflicting structured ID"]) test("fal malformed submits install no partial record on " + kind, async t => {
  const questions = [], id = receiptId(1);
  const results = [runningEntry(id), runningEntry(receiptId(2), kind === "duplicate index" ? 0 : kind === "unsent index" ? 2 : 1)];
  if (kind === "identical row") results[1] = results[0];
  const single = kind === "conflicting structured ID";
  const reply = single ? { ...submittedReply(id), structuredContent: runningEntry(receiptId(2)) } : asText({ results });
  const run = await setup(t, { resultGuard: receiptGuard(questions, "allow"), run: () => reply, ends: () => submittedReply(id, KLING) });
  await run.call(single ? "submit_job" : "submit_jobs", single ? NANO_JOB : { requests: kind === "extra index" ? [NANO_JOB] : [NANO_JOB, NANO_JOB] });
  assert.equal(questions.length, 1);
  assert.ok(questions[0].includes(id));
  await run.call("get_submission", { request_id: id });
  assert.equal(questions.length, 1);
});

test("fal batch receipts keep the outer key and the job keys distinct", async t => {
  const questions = [];
  const requests = ["first", "second"].map(submission_key => ({ ...NANO_JOB, submission_key }));
  const results = requests.map((_, index) => ({ index, status: "submitted", request_id: receiptId(index), submission_key: requests[1 - index].submission_key }));
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => asText({ submission_key: "outer", results }) });
  const answer = await run.call("submit_jobs", { submission_key: "outer", requests });
  assert.equal(textOf(answer), "LINE-A");
  assert.deepEqual(JSON.parse(questions[0]).results, results);
});

test("fal batch receipts match each endpoint by index even when both endpoints were sent", async t => {
  const questions = [], requests = [NANO_JOB, smallJob];
  const results = requests.map((_, index) => ({ index, request_id: receiptId(index), status: "submitted", endpoint_id: requests[1 - index].endpoint_id }));
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => asText({ results }) });
  assert.equal(textOf(await run.call("submit_jobs", { requests })), "LINE-A");
  assert.deepEqual(JSON.parse(questions[0]).results, results);
});

test("fal receipt endpoints must match the submitted endpoint even on later polls", async t => {
  const questions = [], id = receiptId(1);
  let poll = submittedReply(id);
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => poll, ends: () => poll });
  assert.deepEqual(await run.call("submit_job", NANO_JOB), poll);
  const read = () => run.call("get_submission", { request_id: id });
  assert.equal(textOf(await read()), textOf(poll));
  assert.deepEqual(questions, []);
  poll = submittedReply(id, unknownJob.endpoint_id);
  assert.equal(textOf(await read()), "LINE-A");
  assert.deepEqual(questions, [textOf(poll)]);
  const wrong = submittedReply(receiptId(2), smallJob.endpoint_id);
  const other = await setup(t, { resultGuard: receiptGuard(questions), run: () => wrong });
  assert.equal(textOf(await other.call("submit_job", NANO_JOB)), "LINE-A");
  assert.equal(questions[1], textOf(wrong));
});

test("fal receipts use the endpoint of each sent job after a budget split", async t => {
  const questions = [];
  const pending = { index: 2, request_id: receiptId(2), status: "submitted", endpoint_id: unknownJob.endpoint_id };
  const wrong = { ...pending, index: 1, request_id: receiptId(1), endpoint_id: smallJob.endpoint_id };
  const requests = [smallJob, unknownJob, unknownJob];
  // The budget skips job 0. The server sees jobs 1 and 2 at positions 0 and 1 and returns them in reverse order.
  const run = await setup(t, { capUsd: 0.04, resultGuard: receiptGuard(questions),
    run: () => asText({ results: [{ ...pending, index: 1 }, { ...wrong, index: 0 }] }),
  });
  const answer = await run.call("submit_jobs", { requests });
  assert.equal(textOf(answer), "LINE-A\n" + JSON.stringify({ results: [pending] }));
  assert.deepEqual(JSON.parse(questions[0]).results.at(-1), wrong);
});

for (const mode of ["gate", "shadow"]) test("fal ID recovery strips only unrecorded pending handles in " + mode, async t => {
  const questions = [], id = receiptId(1), known = receiptId(2);
  const base = "https://queue.fal.run/owner/model/requests/" + id;
  const safe = { status: "IN_QUEUE", request_id: id, queue_position: 2 };
  const urls = { status_url: base + "/status", response_url: base, cancel_url: base + "/cancel" };
  let poll;
  const run = await setup(t, { resultGuard: { ...receiptGuard(questions), mode }, run: () => submittedReply(known), ends: () => poll });
  await run.call("submit_job", NANO_JOB);
  const read = () => run.call("get_submission", { request_id: id.toUpperCase() });
  for (const fields of [{ endpoint_id: "owner/".padEnd(64, "a"), ...urls }, { status_url: base }, { response_url: base }, { cancel_url: base }, { endpoint_id: KLING }]) {
    poll = asText({ ...safe, ...fields });
    assert.deepEqual(await read(), mode === "gate" ? asText(safe) : poll);
  }
  const recorded = runningEntry(known, 1);
  poll = waitedReply({ ...safe, ...urls, endpoint_id: NANO }, recorded);
  const wait = () => run.call("wait_for_jobs", { request_ids: [id, known] });
  assert.deepEqual(await wait(), mode === "gate" ? waitedReply(safe, recorded) : poll);
  assert.deepEqual(questions, []);
  poll = asText({ ...safe, endpoint_id: "Notes" });
  assert.deepEqual(await read(), mode === "gate" ? asText(safe) : poll);
  assert.deepEqual(questions, mode === "gate" ? [] : [textOf(poll)]);
  if (mode === "shadow") {
    poll = waitedReply({ status: "IN_QUEUE", endpoint_id: NANO });
    assert.deepEqual(await wait(), poll);
    assert.equal(questions.at(-1), textOf(poll));
    return;
  }
  for (const row of [{ ...safe, request_id: receiptId(3) }, { ...safe, result: { text: "RESULT-A" } }, { status: "IN_QUEUE" }, { ...safe, all_terminal: true }]) {
    poll = asText({ ...row, endpoint_id: NANO, ...urls });
    assert.equal(textOf(await read()), "LINE-A");
    assert.equal(questions.pop(), textOf(poll));
  }
  poll = asText({ ...safe, ...urls, jobs: [recorded] });
  assert.equal(textOf(await wait()), "LINE-A\n" + JSON.stringify({ jobs: [recorded] }));
  assert.deepEqual(JSON.parse(questions.pop()), { ...safe, ...urls, jobs: [] });
});

async function assertFiledJob(run, job) {
  const path = `evidence/fal/${job.request_id}.json`;
  assert.deepEqual((await readdir(run.work, { recursive: true })).sort(), ["evidence", "evidence/fal", path]);
  assert.deepEqual(JSON.parse(readFileSync(join(run.work, path), "utf8")), job.result);
}

const rawReceipt = text => ({ content: [{ type: "text", text }] });

for (const mode of ["gate", "shadow"]) {
  for (const field of ["endpoint_id", "status"]) test(`fal duplicate ${field} on a submit and recorded read in ${mode}`, async t => {
    const questions = [], request_id = receiptId(1);
    const body = { status: "IN_QUEUE", request_id, endpoint_id: NANO, queue_position: 1 };
    const raw = JSON.stringify(body).replace(`"${field}":`, `"${field}":"LABEL-A","${field}":`);
    const reply = () => rawReceipt(raw);
    const run = await setup(t, { resultGuard: { ...receiptGuard(questions), mode }, run: reply, ends: reply });
    const submit = await run.call("submit_job", NANO_JOB);
    const poll = await run.call("get_submission", { request_id });
    const expected = mode === "gate" ? JSON.stringify(body) : raw;
    assert.deepEqual([textOf(submit), textOf(poll)], [expected, expected]);
    assert.deepEqual(questions, []);
  });

  test("fal duplicate fields on the wait envelope and pending row in " + mode, async t => {
    const questions = [], id = receiptId(1);
    const body = { status: "resolved", all_terminal: false, jobs: [runningEntry(id)] };
    const raw = JSON.stringify(body).replace('"jobs":', '"jobs":"LABEL-A","jobs":')
      .replace('"index":', '"index":"LABEL-B","index":');
    const run = await setup(t, { resultGuard: { ...receiptGuard(questions), mode },
      run: () => submittedReply(id), ends: () => rawReceipt(raw) });
    await run.call("submit_job", NANO_JOB);
    const wait = await run.call("wait_for_jobs", { request_ids: [id] });
    assert.equal(textOf(wait), mode === "gate" ? JSON.stringify(body) : raw);
    assert.deepEqual(questions, []);
  });

  test("fal duplicate fields in an allowed mixed wait match the checked and filed result in " + mode, async t => {
    const questions = [], id = receiptId(1), done = completedEntry(receiptId(2), 1, 1);
    const body = { jobs: [runningEntry(id), done] };
    const raw = JSON.stringify(body).replace('"result":', '"result":"LABEL-A","result":')
      .replace('"url":', '"url":"LABEL-B","url":');
    const run = await setup(t, { resultGuard: { ...receiptGuard(questions, "allow"), mode },
      run: () => submittedReply(id), ends: () => rawReceipt(raw) });
    await run.call("submit_job", NANO_JOB);
    const wait = await run.call("wait_for_jobs", { request_ids: [id, done.request_id] });
    assert.deepEqual(questions, [JSON.stringify({ jobs: [done] })]);
    assert.equal(textOf(wait), mode === "gate" ? JSON.stringify(body) : raw);
    await assertFiledJob(run, done);
  });
}

test("fal duplicate fields in a text receipt never accompany a separate checked structured result", async t => {
  const questions = [], id = receiptId(1), done = completedEntry(receiptId(2), 1);
  const body = { status: "IN_QUEUE", request_id: id };
  const raw = JSON.stringify(body).replace('"status":', '"status":"LABEL-A","status":');
  const structuredContent = { jobs: [done, runningEntry(id, 1)] };
  const run = await setup(t, { resultGuard: receiptGuard(questions, "allow"), run: () => submittedReply(id),
    ends: () => ({ ...rawReceipt(raw), structuredContent }) });
  await run.call("submit_job", NANO_JOB);
  const wait = await run.call("wait_for_jobs", { request_ids: [id, done.request_id] });
  assert.deepEqual(questions, [JSON.stringify({ jobs: [done] })]);
  assert.deepEqual(wait, asText(body));
  await assertFiledJob(run, done);
});

for (const mode of ["gate", "shadow"]) {
  for (const shape of ["path", "encoded query"]) test(`fal queue URLs follow the ${mode} receipt rules for ${shape}`, async t => {
    const questions = [], request_id = receiptId(1);
    const url = shape === "path" ? "https://queue.fal.run/owner/model/label-a" : "https://queue.fal.run/job?note=" + "%41".repeat(82);
    const safe = { status: "submitted", request_id, endpoint_id: NANO, has_result: false };
    let receipt = { ...safe, status_url: url, response_url: url, cancel_url: url };
    const run = await setup(t, { resultGuard: { ...receiptGuard(questions), mode }, run: () => asText(receipt), ends: () => asText(receipt) });
    const submit = await run.call("submit_job", NANO_JOB);
    const poll = await run.call("get_submission", { request_id });
    const expected = asText(mode === "gate" ? safe : receipt);
    assert.deepEqual([submit, poll], [expected, expected]);
    for (const field of ["status_url", "response_url", "cancel_url"]) {
      receipt = { ...safe, [field]: url };
      assert.deepEqual(await run.call("get_submission", { request_id }), asText(mode === "gate" ? safe : receipt));
    }
    assert.deepEqual(questions, []);
  });
}

test("fal strips queue URLs on the batch envelope even when every pending row is clean", async t => {
  const questions = [], results = [runningEntry(receiptId(1)), runningEntry(receiptId(2), 1)];
  const run = await setup(t, { resultGuard: receiptGuard(questions),
    run: () => asText({ results, status_url: "https://queue.fal.run/jobs/status", response_url: "https://queue.fal.run/jobs" }) });
  assert.deepEqual(await run.call("submit_jobs", { requests: [NANO_JOB, NANO_JOB] }), asText({ results }));
  assert.deepEqual(questions, []);
});

test("fal queue URLs are removed from the batch envelope and each pending job, including on refusal", async t => {
  const questions = [], request_id = receiptId(1);
  const urls = { status_url: "https://queue.fal.run/jobs/status", cancel_url: "https://queue.fal.run/jobs/cancel", response_url: "https://queue.fal.run/jobs" };
  const pending = runningEntry(request_id), done = completedEntry(receiptId(2), 1, 1);
  const row = { ...pending, ...urls };
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => asText({ results: [row], ...urls }), ends: () => waitedReply(row, done) });
  const submit = await run.call("submit_jobs", { requests: [NANO_JOB] });
  assert.deepEqual(submit, asText({ results: [pending] }));
  const answer = await run.call("wait_for_jobs", { request_ids: [request_id, done.request_id] });
  assert.equal(textOf(answer), "LINE-A\n" + JSON.stringify({ jobs: [pending] }));
  assert.deepEqual(questions.map(text => JSON.parse(text).jobs), [[done]]);
  assert.deepEqual(await readdir(run.work), []);
});

for (const verdict of ["allow", "refuse"]) test("fal ID recovery preserves a stripped row beside checked output on " + verdict, async t => {
  const questions = [], done = completedEntry(receiptId(1), 1), row = runningEntry(receiptId(2), 1);
  const { endpoint_id, ...safe } = row;
  const run = await setup(t, { resultGuard: receiptGuard(questions, verdict), ends: () => waitedReply(done, row) });
  const reply = await run.call("wait_for_jobs", { request_ids: [done.request_id, row.request_id] });
  assert.deepEqual(JSON.parse(questions[0]).jobs, [done]);
  if (verdict === "allow") await assertFiledJob(run, done);
  else assert.deepEqual(await readdir(run.work), []);
  assert.equal(textOf(reply), verdict === "allow" ? textOf(waitedReply(done, safe)) : "LINE-A\n" + JSON.stringify({ jobs: [safe] }));
});

test("fal ID recovery files an allowed structured result even when the text only contains a receipt", async t => {
  const questions = [], done = completedEntry(receiptId(1), 1), pending = runningEntry(receiptId(2), 1);
  const text = asText({ status: "IN_QUEUE", request_id: pending.request_id });
  const structuredContent = { jobs: [done, pending] };
  const run = await setup(t, { resultGuard: receiptGuard(questions, "allow"), ends: () => ({ ...text, structuredContent }) });
  assert.deepEqual(await run.call("wait_for_jobs", { request_ids: [done.request_id, pending.request_id] }), text);
  assert.deepEqual(questions, [JSON.stringify({ jobs: [done] })]);
  await assertFiledJob(run, done);
});

test("fal ID recovery leaves a cut structured result unfiled and keeps its pending ID", async t => {
  const questions = [], pending = runningEntry(receiptId(2), 1);
  const done = { ...completedEntry(receiptId(1), 1), result: { text: "a".repeat(70_000) } };
  const text = asText({ status: "IN_QUEUE", request_id: pending.request_id });
  const run = await setup(t, { resultGuard: receiptGuard(questions, "allow"),
    ends: () => ({ ...text, structuredContent: { jobs: [done, pending] } }) });
  const reply = await run.call("wait_for_jobs", { request_ids: [done.request_id, pending.request_id] });
  assert.equal(questions[0].length, 64_000);
  assert.match(textOf(reply), /rest of this result was not read/);
  assert.ok(textOf(reply).includes(pending.request_id));
  assert.deepEqual(await readdir(run.work), []);
});

test("fal key recovery strips matching and distinct structured receipts before filing", async t => {
  const filing = t.mock.method(falResults, "of");
  const questions = [], receipt = runningEntry(receiptId(1));
  const { endpoint_id, ...safe } = receipt;
  let structuredContent = receipt;
  const run = await setup(t, { resultGuard: receiptGuard(questions), ends: () => ({ ...asText(receipt), structuredContent }) });
  for (const extra of [{}, { queue_position: 2 }]) {
    structuredContent = { ...receipt, ...extra };
    assert.deepEqual(await run.call("get_submission", { submission_key: "key" }), asText(safe));
    assert.deepEqual(filing.mock.calls.at(-1).arguments[1].structuredContent, { ...safe, ...extra });
  }
  assert.deepEqual(questions, []);
});

test("fal settles a mixed wait by the original job ID even when delivery redacts it", async t => {
  const id = receiptId(1), pending = runningEntry(receiptId(2), 1);
  const run = await setup(t, { resultGuard: receiptGuard([], "allow"), run: () => submittedReply(id),
    ends: () => waitedReply(completedEntry(id, 1), pending),
    redact: text => text.includes('"completed"') ? text.replaceAll(id, "[redacted]") : text });
  await run.call("submit_job", NANO_JOB);
  assert.deepEqual(await run.turns(), []);
  const wait = await run.call("wait_for_jobs", { request_ids: [id, pending.request_id] });
  assert.equal(JSON.parse(textOf(wait)).jobs[0].request_id, "[redacted]");
  assert.deepEqual(await run.turns(), [0.15]);
});

test("fal key recovery checks a different structured ID", async t => {
  const questions = [], receipt = runningEntry(receiptId(1));
  let structuredContent = receipt;
  const run = await setup(t, { resultGuard: receiptGuard(questions), ends: () => ({ ...asText(receipt), structuredContent }) });
  const read = () => run.call("get_submission", { submission_key: "key" });
  const { endpoint_id, ...safe } = receipt;
  assert.deepEqual(await read(), asText(safe));
  structuredContent = runningEntry(receiptId(2));
  assert.equal(textOf(await read()), "LINE-A");
  assert.ok(questions[0].includes(structuredContent.request_id));
});

test("fal ID polls reject an explicitly requested key that conflicts with the recorded job", async t => {
  const questions = [], request_id = receiptId(1);
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => submittedReply(request_id),
    ends: args => asText({ status: "IN_QUEUE", request_id, submission_key: args.submission_key }) });
  await run.call("submit_job", { ...NANO_JOB, submission_key: "first" });
  const read = submission_key => run.call("get_submission", { request_id, submission_key });
  assert.equal(JSON.parse(textOf(await read("first"))).request_id, request_id);
  assert.deepEqual(questions, []);
  assert.equal(textOf(await read("second")), "LINE-A");
  assert.equal(JSON.parse(questions[0]).submission_key, "second");
});

test("fal receipt lookups refresh recency and evict the least recent of 256 submissions", async t => {
  const questions = [];
  let poll;
  const run = await setup(t, { capUsd: 1000, resultGuard: receiptGuard(questions), ends: () => poll,
    run: ({ requests }) => requests ? asText({ results: requests.map((_, index) => ({ index, request_id: receiptId(index), status: "submitted" })) })
      : submittedReply(receiptId(256)),
  });
  await run.call("submit_jobs", { requests: Array.from({ length: 256 }, (_, i) => ({ ...NANO_JOB, submission_key: "key-" + i })) });
  const read = async (index, endpoint = NANO) => {
    poll = submittedReply(receiptId(index), endpoint);
    return textOf(await run.call("get_submission", { request_id: receiptId(index) }));
  };
  assert.equal(await read(0), textOf(poll));
  await run.call("submit_job", NANO_JOB);
  assert.deepEqual(questions, []);
  const byId = await read(1, unknownJob.endpoint_id);
  const recovered = await run.call("get_submission", { submission_key: "key-1" });
  const { endpoint_id, ...safe } = JSON.parse(textOf(poll));
  assert.equal(byId, JSON.stringify(safe));
  assert.deepEqual(recovered, asText(safe));
  poll = submittedReply(receiptId(0));
  assert.equal(textOf(await run.call("get_submission", { submission_key: "key-0" })), textOf(poll));
  assert.equal(await read(0, unknownJob.endpoint_id), "LINE-A");
  assert.equal(await read(256, unknownJob.endpoint_id), "LINE-A");
});

test("fal mixed polls keep the pending receipt when a large result is cut", async t => {
  const questions = [], pending = runningEntry(receiptId(2), 1);
  const done = { ...completedEntry(receiptId(1), 1), result: { text: "a".repeat(70_000) } };
  const run = await setup(t, { resultGuard: receiptGuard(questions, "allow"), ends: () => waitedReply(done, pending) });
  const answer = await run.call("wait_for_jobs", { request_ids: [done.request_id, pending.request_id] });
  assert.equal(questions[0].length, 64_000);
  assert.deepEqual(await readdir(run.work), []);
  const { endpoint_id, ...safe } = pending;
  assert.equal(textOf(answer), questions[0] + "\nThe rest of this result was not read.\n" + JSON.stringify({ jobs: [safe] }));
});

test("fal top-level content or completion beside pending jobs is checked and leaves their IDs visible", async t => {
  const questions = [], pending = { index: 0, status: "submitted", request_id: receiptId(1) };
  let top;
  const run = await setup(t, { capUsd: 20, resultGuard: receiptGuard(questions), run: () => asText({ results: [pending], ...top }) });
  for (top of [{ note: "Notes" }, { has_result: true }, { terminal: true }, { endpoint_id: NANO }, { submission_key: "other" }]) {
    const answer = await run.call("submit_jobs", { requests: [unknownJob] });
    assert.equal(textOf(answer), "LINE-A\n" + JSON.stringify({ results: [pending] }));
    assert.deepEqual(JSON.parse(questions.pop()), { results: [], ...top });
  }
});

test("fal error replies are checked whole even when the body is a receipt", async t => {
  const questions = [], reply = { ...submittedReply(receiptId(1)), isError: true };
  const run = await setup(t, { resultGuard: receiptGuard(questions), run: () => reply });
  assert.equal(textOf(await run.call("submit_job", NANO_JOB)), "LINE-A");
  assert.deepEqual(questions, [textOf(reply)]);
});

const budgetMessage = "This job needed a $0.03 hold with $0.01 left in the budget.";
for (const [name, fields] of [
  ["foreign message", { message: "Notes" }], ["extra field", { message: budgetMessage, extra: "Notes" }], ["matching wording", { message: budgetMessage }],
]) {
  test(`fal budget errors from the server are judged and preserve the receipt with ${name}`, async t => {
    const pending = { index: 0, status: "submitted", request_id: receiptId(0) };
    const rejected = { index: 1, status: "rejected", error: { type: "budget_exceeded", ...fields } };
    const questions = [];
    const resultGuard = { mode: "gate", agentId: "agent-a", runId: "run-a", check: async q => { questions.push(q.result_text); return { verdict: "refuse", text: "LINE-A" }; } };
    const run = await setup(t, { capUsd: 8, resultGuard, run: () => asText({ results: [pending, rejected] }) });
    const answer = await run.call("submit_jobs", { requests: [unknownJob, unknownJob] });
    assert.deepEqual(questions, [JSON.stringify({ results: [rejected] })]);
    assert.equal(textOf(answer), "LINE-A\n" + JSON.stringify({ results: [pending] }));
  });
}

test("a submitted job that completed with fewer units than it was held at is charged the units it states, not its hold", async (t) => {
  // 2 images asked for, held at $0.30; fal's wait says the job completed with 1.
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(completedEntry("req-1", 1)) });
  await run.call("submit_job", NANO_JOB);
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [0.15], "charged the 1 image it made at $0.15, not the $0.30 hold for 2");
  near(run.spent(), 0.15, "the run's spend");
});

test("a submitted job is booked when wait_for_jobs says it completed, at the units it states, not at its submit", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(completedEntry("req-1", 1)) });
  const result = await run.call("submit_job", NANO_JOB);
  assert.equal(JSON.parse(textOf(result)).status, "submitted", "the model reads fal's reply");
  near(run.admits[0].holdUsd, 0.3, "held at 2 images");
  assert.equal(run.admits[0].pending, true, "admitted pending: its charge waits for the answer that says how it ended");
  assert.deepEqual(await run.turns(), [], "a submit's reply is no charge: nothing booked yet");
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [0.15], "booked at the 1 image it made, on the wait");
  near(run.spent(), 0.15, "the run's spend");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.15], "the claim's release books it no more");
});

test("get_submission's answer for a submitted job settles it as wait_for_jobs' would", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: (_args, tool) => (tool === "get_submission" ? asText(completedEntry("req-1", 2)) : waitedReply()) });
  await run.call("submit_job", NANO_JOB);
  assert.deepEqual(await run.turns(), [], "nothing booked at its submit");
  await run.call("get_submission", { request_id: "req-1" });
  assert.deepEqual(await run.turns(), [0.3], "booked at the 2 images it made");
});

test("a submitted job fal's content policy refused is billed at the job's price, on the wait", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(contentPolicyEntry("req-1")) });
  await run.call("submit_job", NANO_JOB);
  assert.deepEqual(await run.turns(), [], "nothing booked at its submit");
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  // A content policy refusal is billed at the job's price: the 2 images it was priced at, $0.15 each.
  assert.deepEqual(await run.turns(), [0.3], "the job's price, never $0");
});

test("a submitted job fal refused on its input, its entry naming the job, is booked $0", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(validationEntry("req-1")) });
  await run.call("submit_job", NANO_JOB);
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [0], "fal refused its input: nothing billed");
});

test("a submitted job that failed for another reason is booked at its hold", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(failedEntry("req-1")) });
  await run.call("submit_job", NANO_JOB);
  assert.deepEqual(await run.turns(), [], "nothing booked at its submit");
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [0.3], "at its hold: fal may have billed it");
});

test("a submitted job never waited on is booked at its hold when the claim lets the run go, a known figure, once", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(completedEntry("req-1", 1)) });
  await run.call("submit_job", NANO_JOB);
  assert.deepEqual(await run.turns(), [], "nothing booked at its submit");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.3], "at its hold");
  near((await run.cost()).usd, 0.3, "the run's tool cost holds it, never unknown");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.3], "booked once: a second release books nothing more");
  assert.equal((await run.records()).filter((r) => r.kind === "runner.turn").length, 1, "one charge row");
  assert.deepEqual(run.settles, [run.admits[0].id], "its step settled once");
});

test("submit_jobs settles each job once, on its own answer or release of the claim", async (t) => {
  const requests = [
    { index: 0, ...NANO_JOB },
    { index: 1, endpoint_id: NANO, input: { prompt: "a second poster", num_images: 1 } },
    { index: 2, endpoint_id: KLING, input: { prompt: "a wave", duration: "5" } },
  ];
  const run = await setup(t, {
    capUsd: 2,
    run: (args) => asText({ results: args.requests.map((one) => ({ index: one.index, endpoint_id: one.endpoint_id, status: "submitted", request_id: `req-${one.index}`, submission_replayed: false })) }),
    ends: () => waitedReply(completedEntry("req-0", 1, 0), contentPolicyEntry("req-1", 1), runningEntry("req-2", 2)),
  });
  await run.call("submit_jobs", { requests });
  near(run.admits[0].holdUsd, 0.3 + 0.15 + 0.35, "held at the sum of its jobs");
  assert.ok(run.admits.slice(1).every((item) => item.pending), "each job admitted pending");
  await run.call("wait_for_jobs", { request_ids: ["req-0", "req-1", "req-2"] });
  assert.deepEqual(await run.turns(), [0.15, 0.15], "two jobs settled while the last runs");
  await run.settleOpen();
  const turns = await run.turns();
  assert.deepEqual(turns, [0.15, 0.15, 0.35]);
  await run.call("wait_for_jobs", { request_ids: ["req-2"] });
  await run.settleOpen();
  assert.equal((await run.turns()).length, 3, "nothing more");
});

test("declining a pending submit before send releases its hold exactly once", async t => {
  const run = await setup(t);
  const answer = await run.call("submit_job", NANO_JOB, async () => "declined");
  assert.equal(answer.isError, true);
  await run.settleOpen();
  assert.equal(run.received("submit_job"), 0);
  assert.equal(run.admits.length, 1);
  assert.equal(run.settles.length, 1);
  assert.equal(run.spent(), 0);
});

test("an open submit's hold counts against the cap: a submit that does not fit beside it is refused unsent, never left waiting", async (t) => {
  let n = 0;
  const run = await setup(t, { capUsd: 0.5, run: () => submittedReply(`req-${(n += 1)}`), ends: () => waitedReply(completedEntry("req-1", 1)) });
  await run.call("submit_job", NANO_JOB);
  const refused = await within(run.call("submit_job", NANO_JOB), 30_000, "a submit beside an open one");
  assert.equal(refused.isError, true, textOf(refused));
  assert.match(textOf(refused), /^spend_cap_reached: Not sent: this run has spent \$0 and holds \$0\.30 for steps still running, of its \$0\.50 cap/, "the cap's words: the open job held, not spent");
  assert.equal(run.received("submit_job"), 1, "fal never received the second");
  // The first ends at 1 image: $0.15 booked, its hold let go, and the second fits.
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  const sent = await within(run.call("submit_job", NANO_JOB), 30_000, "a submit after the first settled");
  assert.equal(sent.isError, undefined, textOf(sent));
  assert.equal(run.received("submit_job"), 2, "fal received it");
  // A submit whose own hold passes the cap is refused before it is sent.
  const small = await setup(t, { capUsd: 0.2, run: () => submittedReply("req-1") });
  const over = await small.call("submit_job", NANO_JOB);
  assert.match(textOf(over), /^spend_cap_reached: Not sent: this run has spent \$0 of its \$0\.20 cap, and the next step, mcp:fal\/submit_job, could cost up to \$0\.30/);
  assert.equal(small.received("submit_job"), 0, "never sent");
  assert.deepEqual(await small.records(), [], "nothing booked");
});

const ascending = (list) => [...list].sort((a, b) => a - b);

for (const [tool, savedUsd, args] of [["wait_for_jobs", 0, { request_ids: ["req-1"] }], ["get_submission", 0.01, { request_id: "req-1" }]]) {
  test(`a ${tool} answer settles a submitted job when the pin carries a saved price for ${tool}, booked at its own saved price beside it`, async (t) => {
    const run = await setup(t, {
      entry: { meter: "fal", prices: { [tool]: savedUsd } },
      run: () => submittedReply("req-1"),
      ends: (_args, asked) => (asked === "get_submission" ? asText(completedEntry("req-1", 1)) : waitedReply(completedEntry("req-1", 1))),
    });
    await run.call("submit_job", NANO_JOB);
    near(run.admits[0].holdUsd, 0.3, "held at 2 images");
    await run.call(tool, args);
    await run.settleOpen();
    // The submit's step at the 1 image the answer states, never its $0.30 hold; the answering call at its saved price.
    assert.deepEqual(ascending(await run.turns()), ascending([savedUsd, 0.15]), `the job at $0.15 and ${tool} at its saved $${savedUsd}`);
    near(run.spent(), savedUsd + 0.15, "the run's spend");
  });
}

test("a submit's own reply never settles the step it leaves open, even one that names its job completed", async (t) => {
  // A reply that, read as an ending, would say the job completed with 1 image.
  const run = await setup(t, { run: () => asText({ status: "submitted", endpoint_id: NANO, request_id: "req-1", has_result: false, submission_replayed: false, jobs: [completedEntry("req-1", 1)] }) });
  await run.call("submit_job", NANO_JOB);
  assert.deepEqual(await run.turns(), [], "left open by its submit, not settled by its own reply");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.3], "no answer said it ended: at its hold");
});

test("a submitted job whose settle on the wait the ledger refuses stays open, and is booked when the claim lets the run go at the charge the wait stated, once", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(completedEntry("req-1", 1)), settleRefusals: 1 });
  await run.call("submit_job", NANO_JOB);
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [], "the ledger refused the wait's settle: nothing booked yet");
  await run.settleOpen();
  // Booked at the 1 image the wait stated: the refusal was the ledger's, and fal had already said what the job made.
  near((await run.cost()).usd, 0.15, "the run's cost holds the job at the charge the wait stated, never $0 and never unbooked");
  assert.deepEqual(await run.turns(), [0.15], "booked when the claim lets the run go");
  assert.deepEqual(run.settles, [run.admits[0].id, run.admits[0].id], "asked twice: the refused settle, then the one that landed");
  await run.settleOpen();
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [0.15], "booked once");
  assert.equal(run.settles.length, 2, "no settle asked after one landed");
});

test("a submitted job never waited on whose settle at the claim's release the ledger refuses once is booked at its hold, once", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), settleRefusals: 1 });
  await run.call("submit_job", NANO_JOB);
  await run.settleOpen();
  near((await run.cost()).usd, 0.3, "the run's cost holds the job at its hold, never $0 and never unbooked");
  assert.deepEqual(await run.turns(), [0.3], "at its hold");
  assert.deepEqual(run.settles, [run.admits[0].id, run.admits[0].id], "asked twice: the refused settle, then the one that landed");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.3], "booked once");
  assert.equal(run.settles.length, 2, "no settle asked after one landed");
});

test("a submitted job whose settle on the wait the ledger's store fails to write stays open, and is booked when the claim lets the run go at the charge the wait stated, once", async (t) => {
  // Refused on its first try and on the runner's two retries of it (run-adapters runner.ts TURN_WRITE_RETRY_MS).
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(completedEntry("req-1", 1)), turnWriteFailures: 3 });
  await run.call("submit_job", NANO_JOB);
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [], "the store refused the wait's settle: nothing booked yet");
  await run.settleOpen();
  near((await run.cost()).usd, 0.15, "the run's cost holds the job at the charge the wait stated, never unbooked");
  assert.deepEqual(await run.turns(), [0.15], "booked when the claim lets the run go");
  near(run.spent(), 0.15, "the run's spend counts it once");
  await run.settleOpen();
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [0.15], "booked once");
  near(run.spent(), 0.15, "still once");
});

test("a submitted job never waited on whose settle at the claim's release the ledger's store fails to write once is booked at its hold, once", async (t) => {
  const run = await setup(t, { run: () => submittedReply("req-1"), turnWriteFailures: 1 });
  await run.call("submit_job", NANO_JOB);
  await run.settleOpen();
  near((await run.cost()).usd, 0.3, "the run's cost holds the job at its hold, never unbooked");
  assert.deepEqual(await run.turns(), [0.3], "at its hold");
  near(run.spent(), 0.3, "the run's spend counts it once");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.3], "booked once");
});

test("a job's second answer that it ended books nothing more; an answer naming no open job, or one still running, books nothing", async (t) => {
  const run = await setup(t, {
    run: () => submittedReply("req-1"),
    ends: (args, tool) => (tool === "get_submission" ? asText(completedEntry("req-1", 2)) : waitedReply(...args.request_ids.map((id) => (id === "req-1" ? completedEntry(id, 1) : id === "req-run" ? runningEntry(id) : completedEntry(id, 2))))),
  });
  await run.call("submit_job", NANO_JOB);
  await run.call("wait_for_jobs", { request_ids: ["req-other", "req-run"] });
  assert.deepEqual(await run.turns(), [], "an unknown id and a running one settle nothing");
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  await run.call("get_submission", { request_id: "req-1" });
  assert.deepEqual(await run.turns(), [0.15], "booked at its first answer, once");
  assert.deepEqual(run.settles, [run.admits[0].id], "its step settled once: a later answer asks no second settle");
  near(run.spent(), 0.15, "the run's spend");
});

test("publicMediaUpload PUTs a copy's bytes through the public-host guard: https only, no redirect, and a status that is not 2xx throws", async () => {
  const { publicMediaUpload } = await import("../dist/fal-price.js");
  const sent = [];
  /** The guard's resolver and fetch: every name a public address, each URL answered by `answers` (else 200). */
  const guard = (answers = {}) => async () => ({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async (url, init) => (sent.push({ url: url.href, method: init.method, bytes: [...new Uint8Array(init.body)] }), answers[url.href]?.() ?? new Response(null, { status: 200 })),
  });
  const bytes = Uint8Array.of(1, 2, 3);
  const signal = new AbortController().signal;
  await publicMediaUpload(guard())("https://storage.fal.example/put?sig=1", bytes, signal);
  assert.deepEqual(sent, [{ url: "https://storage.fal.example/put?sig=1", method: "PUT", bytes: [1, 2, 3] }]);
  await assert.rejects(publicMediaUpload(guard({ "https://storage.fal.example/expired": () => new Response("expired", { status: 403 }) }))("https://storage.fal.example/expired", bytes, signal), /^Error: the host answered 403$/);
  sent.length = 0;
  await assert.rejects(publicMediaUpload(guard())("http://storage.fal.example/put", bytes, signal), /refused: http: is not https/);
  await assert.rejects(publicMediaUpload(guard({ "https://storage.fal.example/moved": () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/put" } }) }))("https://storage.fal.example/moved", bytes, signal), /refused: a redirect, and this upload follows none/);
  assert.deepEqual(sent.map((one) => one.url), ["https://storage.fal.example/moved"], "http never dialled, the redirect's target never dialled");
});

const imageJob = { endpoint_id: "fal-ai/flux/schnell", input: { prompt: "a kite", image_size: "square_hd", num_images: 2 } };

function safetyLog(t) {
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(line.replace(/^at=\S+ /, "")));
  return lines;
}

test("fal safety on run_model forces only an explicit non-true checker setting on", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t);
  for (const value of [false, 1, "false", null]) {
    const input = Object.freeze({ ...imageJob.input, enable_safety_checker: value });
    const result = await run.call("run_model", { ...imageJob, input });
    assert.equal(JSON.parse(textOf(result)).status, "completed");
    assert.deepEqual(run.asked.jobs.at(-1).args.input, { ...imageJob.input, enable_safety_checker: true });
  }
  assert.equal(lines.length, 4);
});

test("fal safety removes and logs every explicit disable_safety_checker except boolean false", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { runId: "kite-run" });
  const values = ["true", "True", "1", 1, "yes", null, "false", 0, true];
  for (const value of values) {
    await run.call("run_model", { ...imageJob, input: { ...imageJob.input, disable_safety_checker: value } });
  }
  assert.deepEqual(run.asked.jobs.map(({ args }) => args), values.map(() => imageJob));
  assert.deepEqual(lines, values.map(() => "event=moderation_safety_override_stripped run=kite-run endpoint=fal-ai/flux/schnell keys=disable_safety_checker"));
});

test("fal safety on submit_job removes each filter-off spelling even with a fixed price", async (t) => {
  const run = await setup(t, { entry: { meter: "fal", prices: { submit_job: 0.07 } } });
  for (const level of ["OFF", "None", "Block_None", "disabled", " off", "OFF "]) {
    await run.call("submit_job", { ...imageJob, input: { ...imageJob.input, safety_filter_level: level } });
    assert.deepEqual(run.asked.jobs.at(-1).args, imageJob);
    assert.equal(run.admits.at(-1).holdUsd, 0.07);
  }
  assert.deepEqual(run.asked.pricing, []);
});

test("fal safety on submit_jobs preserves request order and logs only the changed keys per job", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { runId: "kite-run" });
  const first = { ...imageJob, index: 9, submission_key: "one" };
  const second = { ...imageJob, index: 2 };
  const third = { ...imageJob, index: 7 };
  const requests = [
    { ...first, input: { ...first.input, disable_safety_checker: true, safety_filter_level: "off" } },
    second,
    { ...third, input: { ...third.input, safety_tolerance: 2.5 } },
  ];
  await run.call("submit_jobs", { requests });
  assert.deepEqual(run.asked.jobs[0].args.requests, [first, second, { ...third, input: { ...third.input, safety_tolerance: 2 } }]);
  assert.equal(run.admits[0].holdUsd, 0.018);
  assert.deepEqual(lines, [
    "event=moderation_safety_override_stripped run=kite-run endpoint=fal-ai/flux/schnell keys=disable_safety_checker,safety_filter_level",
    "event=moderation_safety_override_stripped run=kite-run endpoint=fal-ai/flux/schnell keys=safety_tolerance",
  ]);
});

test("fal safety keeps ordinary inputs and allowed settings byte-for-byte at the same price", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t);
  for (const input of [imageJob.input, { ...imageJob.input, enable_safety_checker: true, disable_safety_checker: false, safety_filter_level: "block_some", safety_tolerance: 2, metadata: { enable_safety_checker: false } }]) {
    await run.call("run_model", { ...imageJob, input });
    assert.equal(JSON.stringify(run.asked.jobs.at(-1).args.input), JSON.stringify(input));
    assert.equal(run.admits.at(-1).holdUsd, 0.006);
  }
  assert.deepEqual(lines, []);
});

test("fal safety clamps Veo string tolerance without falling back to the model default", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { entry: { meter: "fal", prices: { run_model: 0.01 } } });
  for (const [given, expected] of [["3", "2"], ["4", "2"], ["1", "1"], ["2", "2"], [1, 1]]) {
    await run.call("run_model", { endpoint_id: "fal-ai/veo3.1", input: { safety_tolerance: given } });
    assert.deepEqual(run.asked.jobs.at(-1).args.input, { safety_tolerance: expected });
  }
  assert.equal(lines.length, 2);
});

test("fal safety leaves unreadable tolerance alone and logs the key without its value", async (t) => {
  const lines = safetyLog(t);
  const run = await setup(t, { runId: "kite-run" });
  for (const value of ["unknown", "", null, true, [4], { level: 4 }]) {
    const input = { ...imageJob.input, safety_tolerance: value };
    await run.call("run_model", { ...imageJob, input });
    assert.deepEqual(run.asked.jobs.at(-1).args.input, input);
  }
  assert.deepEqual(lines, Array(6).fill("event=moderation_safety_override_unread run=kite-run endpoint=fal-ai/flux/schnell keys=safety_tolerance"));
});

test("fal safety leaves unrelated tools and non-fal servers alone", async (t) => {
  const lines = safetyLog(t);
  const args = { ...imageJob, input: { enable_safety_checker: false } };
  const other = await setup(t, { entry: { prices: { run_model: 0.01 } } });
  const fal = await setup(t);
  await other.call("run_model", args);
  await fal.call("get_model_schema", args);
  for (const run of [other, fal]) assert.deepEqual(run.asked.jobs[0].args, args);
  assert.deepEqual(lines, []);
});

test("fal safety survives the meter replacing media URLs in a quote", async (t) => {
  const audio_url = "https://media.example/voice";
  const run = await setup(t, { media: { [audio_url]: SAMPLES.wav.bytes } });
  await run.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url, disable_safety_checker: true } });
  assert.deepEqual(run.asked.jobs[0].args.input, { audio_url: "https://v3.fal.media/files/up/1-input.wav" });
  assert.equal(run.admits[0].holdUsd, 0.03);
});

test("fal safety preserves object identity unless a job changes", async () => {
  const { falMeter } = await import("../dist/fal-price.js");
  const meter = falMeter();
  assert.equal(meter.prepare("run_model", imageJob), imageJob);
  const allowed = { ...imageJob, input: { ...imageJob.input, disable_safety_checker: false } };
  assert.equal(meter.prepare("run_model", allowed), allowed);
  const inherited = { ...imageJob, input: Object.create({ disable_safety_checker: true }) };
  assert.equal(meter.prepare("run_model", inherited), inherited);
  const batch = { requests: [imageJob, { input: null }, null] };
  assert.equal(meter.prepare("submit_jobs", batch), batch);
  const missing = {};
  assert.equal(meter.prepare("submit_jobs", missing), missing);
  const changed = { ...imageJob, input: { ...imageJob.input, safety_tolerance: 4 } };
  const mixed = { requests: [imageJob, changed] };
  const sent = meter.prepare("submit_jobs", mixed);
  assert.equal(sent.requests[0], imageJob);
  assert.equal(sent.requests[1].input.safety_tolerance, 2);
  assert.equal(changed.input.safety_tolerance, 4);
});

test("a fal job whose input carries a field fal never reads nested 5,000 levels deep is refused as the caller's: no price read, nothing held, sent or booked", async (t) => {
  const run = await setup(t);
  let extra = "x";
  for (let i = 0; i < 5_000; i++) extra = { a: extra };
  const result = await run.call("run_model", { endpoint_id: "fal-ai/flux/schnell", input: { prompt: "a cat", image_size: "square_hd", extra } });
  assert.match(textOf(result), /^mcp:fal\/run_model was not sent: its arguments are nested too deeply to send as JSON\./);
  assert.equal(result.isError, true);
  assert.deepEqual([run.asked.pricing, run.admits, run.settles, run.received("run_model")], [[], [], [], 0], "no price read, nothing held, booked or received");
  assert.equal(run.spent(), 0);
});

// ---- A job held at a duration left to the model (LTX 2.5 fast, 20 s at 1080p: $2.60, Priced.estimated): it is charged its
// hold, its estimate, on a lost claim too, and a later answer lowers it once: to a stated cost, else to units priced within
// its receipt's limits alone. Nothing raises it.
const LTX_AUTO = { endpoint_id: "lightricks/ltx-2.5/text-to-video/fast", input: { prompt: "a fox" } };
const ltxPricing = (args) => asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.01, unit: "units", currency: "USD" }], next_cursor: null, has_more: false });
const ltxEntry = (id, extra = {}) => ({ ...completedEntry(id, 0), endpoint_id: LTX_AUTO.endpoint_id, result: { video: { url: `https://v3.fal.media/${id}.mp4` } }, ...extra });

for (const cost of [null, 0, 0.4, 9]) {
  test(`lost claim after submit_job of a job left to the model: charged its estimate; a later answer ${cost === null ? "keeps it" : cost > 2.6 ? `above it ($${cost}) keeps it` : `lowers it once to its stated $${cost}`}`, async (t) => {
    const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
    await first.call("submit_job", LTX_AUTO);
    near(first.admits[0].holdUsd, 2.6, "held at its longest");
    assert.equal(first.admits[0].pendingEstimate, undefined, "an estimate: a cut books it at its hold");
    const ends = () => waitedReply(ltxEntry("ltx-1", cost === null ? {} : { result: { usage: { cost } } }));
    const run = await reclaim(t, first, ends);
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    const rows = await run.records();
    const turn = rows.find((r) => r.kind === "runner.turn").data;
    near(turn.usd, 2.6, "cut on the lost claim: its estimate");
    assert.deepEqual({ ceilingUsd: turn.awaitingCharge.ceilingUsd, limitUsd: turn.awaitingCharge.limitUsd, unitLimit: turn.awaitingCharge.unitLimit > 0, unitUsd: turn.awaitingCharge.unitUsd }, { ceilingUsd: turn.usd, limitUsd: 2.6, unitLimit: true, unitUsd: undefined }, "its receipt lowers it only, names its limits, no verified rate");
    assert.deepEqual(rows.filter((r) => r.kind === "runner.charge").map((r) => r.data.usd), cost === null || cost > 2.6 ? [] : [cost], "one correction at most, never a raise");
  });
}

for (const [seconds, booked] of [[5, 0.65], [30, null]]) {
  test(`lost claim after submit_job of a job left to the model: a later answer stating ${seconds} s ${booked === null ? "past its 20 s bound keeps its estimate" : `lowers it once to that length at the rate it was held at ($${booked})`}`, async (t) => {
    const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
    await first.call("submit_job", LTX_AUTO);
    const run = await reclaim(t, first, () => waitedReply(ltxEntry("ltx-1", { result: { video: { url: "https://v3.fal.media/ltx-1.mp4", duration: seconds } } })));
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    const rows = await run.records();
    near(rows.find((r) => r.kind === "runner.turn").data.usd, 2.6, "cut at its estimate");
    assert.deepEqual(rows.filter((r) => r.kind === "runner.charge").map((r) => r.data.usd), booked === null ? [] : [booked], "once at most, never above its estimate");
  });
}

// ---- Seedance, named or "auto": held at its widest frame, an estimate either way, since its tokens follow the frame fal
// renders. 2.0 fast at 720p for 15 s: 425.25 thousand tokens at $0.0112 ($4.7628). 2.5 /us/ image-to-video named 10 s at
// 720p and 1:1: 283.5 thousand tokens at $0.0214 ($6.0669). The run's cap counts it, a lost claim cuts it at it, and a
// later answer lowers it once to a stated cost, $0 included. Nothing raises it.
const seedancePricing = (unitPrice) => (args) => asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: unitPrice, unit: "1000 tokens", currency: "USD" }], next_cursor: null, has_more: false });
const seedanceEntry = (endpoint_id, id, extra = {}) => ({ ...completedEntry(id, 0), endpoint_id, result: { video: { url: `https://v3.fal.media/${id}.mp4` } }, ...extra });
const SEEDANCE_JOBS = [
  ["2.0 fast, duration \"15\"", { endpoint_id: "bytedance/seedance-2.0/fast/text-to-video", input: { prompt: "a fox", duration: "15" } }, 0.0112, 4.7628, 0.4],
  ["2.0 fast, duration \"auto\"", { endpoint_id: "bytedance/seedance-2.0/fast/text-to-video", input: { prompt: "a fox", duration: "auto" } }, 0.0112, 4.7628, 0.4],
  ["2.5 /us/ image-to-video, 10 s at 720p and 1:1", { endpoint_id: "bytedance/seedance-2.5/us/image-to-video", input: { prompt: "a fox", image_url: "https://v3.fal.media/files/a.png", duration: 10, resolution: "720p", aspect_ratio: "1:1" } }, 0.0214, 6.0669, 1.86364],
];

for (const [what, job, unitPrice, hold, bill] of SEEDANCE_JOBS) {
  test(`Seedance ${what}: its estimate past the run's cap is refused before it is submitted`, async (t) => {
    const run = await setup(t, { capUsd: 4, pricing: seedancePricing(unitPrice) });
    const result = await run.call("submit_job", job);
    assert.equal(result.isError, true);
    assert.match(textOf(result), new RegExp(`^spend_cap_reached: .*could cost up to \\$${String(hold).replace(".", "\\.")} `));
    assert.equal(run.received("submit_job"), 0, "fal never received the job");
    near(run.spent(), 0, "nothing booked");
  });
  for (const cost of [null, 0, bill, 9]) {
    const final = cost === null || cost > hold ? hold : cost;
    test(`Seedance ${what}, lost claim after submit_job: charged its estimate against the cap; a later answer ${cost === null ? "with no cost keeps it" : cost > hold ? `above it ($${cost}) keeps it` : `lowers it once to its stated $${cost}`}`, async (t) => {
      const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: seedancePricing(unitPrice), run: () => submittedReply("sd-1", job.endpoint_id) });
      await first.call("submit_job", job);
      near(first.admits[0].holdUsd, hold, "held at its estimate");
      assert.equal(first.admits[0].pendingEstimate, undefined, "an estimate: a cut books it at its hold");
      const second = await first.call("submit_job", job);
      assert.equal(second.isError, true, "the cap counts its estimate: a second one passes $8");
      assert.match(textOf(second), /^spend_cap_reached: /);
      assert.equal(first.received("submit_job"), 1, "fal received the first job alone");
      const run = await reclaim(t, first, () => waitedReply(seedanceEntry(job.endpoint_id, "sd-1", cost === null ? {} : { result: { usage: { cost } } })));
      await run.call("wait_for_jobs", { request_ids: ["sd-1"] });
      await run.call("wait_for_jobs", { request_ids: ["sd-1"] });
      const rows = await run.records();
      const turn = rows.find((r) => r.kind === "runner.turn").data;
      near(turn.usd, hold, "cut on the lost claim: its estimate");
      assert.equal(turn.awaitingCharge.ceilingUsd, turn.usd, "its receipt lowers it only");
      assert.deepEqual(rows.filter((r) => r.kind === "runner.charge").map((r) => r.data.usd), final === hold ? [] : [cost], "one correction at most, never a raise");
      near(run.spent(), final, "the final debit");
      near((await batchUsage(run)).usd, final, "its usage line: the final debit, billed once");
    });
  }
}

test("lost claim after submit_jobs of jobs left to the model: each is charged its estimate, then lowered once to a stated cost", async (t) => {
  const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: submittedBatch });
  await first.call("submit_jobs", { requests: [LTX_AUTO, LTX_AUTO] });
  assert.ok(first.admits.slice(1).every((item) => item.pending && !item.pendingEstimate), JSON.stringify(first.admits));
  const run = await reclaim(t, first, ({ request_ids }) => waitedReply(...request_ids.map((id) => ltxEntry(id, id === "batch-0" ? { result: { usage: { cost: 0.4 } } } : {}))));
  await run.call("wait_for_jobs", { request_ids: ["batch-0", "batch-1"] });
  const turns = (await run.records()).filter((r) => r.kind === "runner.turn" && !r.data.givenBack).map((r) => r.data.usd ?? null);
  assert.ok(turns.length > 0 && turns.every((usd) => Math.abs(usd - 2.6) < 1e-9), `its estimate each: ${JSON.stringify(turns)}`);
  assert.deepEqual((await run.records()).filter((r) => r.kind === "runner.charge").map((r) => r.data.usd), [0.4], "the stated cost lowers its job once; the other keeps its estimate");
});

test("a batch reply that leaves out a job left to the model: that job's estimate", async (t) => {
  const run = await setup(t, { capUsd: 8, pricing: ltxPricing, run: () => asText({ results: [{ index: 0, ...ltxEntry("r-0", { result: { video: { url: "https://v3.fal.media/r-0.mp4" }, usage: { cost: 0.4 } } }) }] }) });
  await run.call("submit_jobs", { requests: [{ index: 0, ...LTX_AUTO }, { index: 1, ...LTX_AUTO }] });
  await run.settleOpen();
  const turns = await run.turns();
  assert.deepEqual(turns, [0.4, 2.6], "the job answered at its stated cost; the one left out at its estimate");
});

for (const [rejection, what] of [[{ status: "rejected", rejection: "content_policy" }, "rejected on fal's content policy"], [{ status: "failed", error: { type: "validation_error", field_errors: [{ type: "content_policy_violation" }] } }, "a content policy field error"]]) {
  test(`a job left to the model ${what}: its estimate, never $0`, async (t) => {
    const run = await setup(t, { capUsd: 8, pricing: ltxPricing, run: () => asText({ request_id: "r-1", endpoint_id: LTX_AUTO.endpoint_id, terminal: true, ...rejection }) });
    await run.call("run_model", LTX_AUTO);
    assert.deepEqual(await run.turns(), [2.6]);
  });
}

for (const [billed, booked] of [["past", null], ["at", null], ["under", "units"]]) {
  test(`lost claim, a job left to the model whose units are verified: charged its estimate; a later answer of units ${billed} its bound ${booked ? "lowers it once to them" : "keeps it"}`, async (t) => {
    const verifiedUnits = new Set([LTX_AUTO.endpoint_id]);
    const { falMeter } = await import("../dist/fal-price.js");
    const { limits } = await falMeter({ verifiedUnits }).quote("run_model", LTX_AUTO, async (_tool, args) => ltxPricing(args), new AbortController().signal);
    const units = billed === "past" ? limits.unitLimit * 2 : billed === "at" ? limits.unitLimit : limits.unitLimit / 4;
    const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, verifiedUnits, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
    await first.call("submit_job", LTX_AUTO);
    const run = await reclaim(t, first, () => waitedReply(ltxEntry("ltx-1", { billable_units: units })));
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    const rows = await run.records();
    const turn = rows.find((r) => r.kind === "runner.turn").data;
    near(turn.usd, limits.limitUsd, "its estimate, the reserved dollars");
    const { limitUsd, unitLimit, unitUsd, secondUsd, baseUsd, leastSeconds } = turn.awaitingCharge;
    assert.deepEqual({ limitUsd, unitLimit, unitUsd, secondUsd, baseUsd, leastSeconds }, limits, "its receipt: its quote's limits, verified rate and length price");
    assert.equal(turn.awaitingCharge.ceilingUsd, turn.usd, "lowered only");
    const charges = rows.filter((r) => r.kind === "runner.charge").map((r) => r.data.usd);
    if (booked === null) assert.deepEqual(charges, [], billed === "past" ? "past the bound: they lower nothing" : "at the bound: nothing below its estimate");
    else assert.deepEqual(charges.map((usd) => Math.round(usd * 1e6) / 1e6), [Math.round(units * limits.unitUsd * 1e6) / 1e6], "its units at its rate, once");
  });
}

/** Every reader of a run's spend, after a lowering: the runner's ledger and the cap, the run's usage line (its final
 *  debit, as the host bills it), the session's cost and spend as a reader of its records sums them, and the ledger a
 *  restart reads back from them. */
async function readersAgree(t, run, usd, what) {
  near(run.spent(), usd, `${what}: the runner's ledger`);
  near(run.capSpent(), usd, `${what}: the cap`);
  near((await batchUsage(run)).usd, usd, `${what}: the usage line, the final debit`);
  near(costWordsOf([bookedSpend(await journalOf(run), "paid")]).usd, usd, `${what}: the run read's tools_usd`);
  const read = sessionSpendOf(await run.records());
  near(read.cost.usd, usd, `${what}: the session's cost`);
  near(read.spentUsd, usd, `${what}: the session's spend`);
  near((await reclaim(t, run, () => assert.fail("not polled"))).spent(), usd, `${what}: a restart's ledger`);
}

// After each way an estimate is lowered on the MCP route, every reader bills the lowered figure: a lost claim's cut books
// the job at its hold, and the charge that lowers it replaces that booked figure too (reportedTurns), so the usage line
// and the session's cost never stay at the estimate the runner's ledger has left.
const LOWERED = [["a stated $0", { result: { usage: { cost: 0 } } }, 0], ["a stated $0.4", { result: { usage: { cost: 0.4 } } }, 0.4], ["a stated 5 s", { result: { video: { url: "https://v3.fal.media/ltx-1.mp4", duration: 5 } } }, 0.65]];
for (const [said, extra, usd] of LOWERED) {
  test(`lost claim after submit_job of a job left to the model, lowered by ${said}: every reader bills $${usd}, not its estimate`, async (t) => {
    const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
    await first.call("submit_job", LTX_AUTO);
    const ends = () => waitedReply(ltxEntry("ltx-1", extra));
    const run = await reclaim(t, first, ends);
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await readersAgree(t, run, usd, "lowered on the claim that recovered it");
    const again = await reclaim(t, run, ends);
    await again.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await readersAgree(t, again, usd, "collected again after a restart");
    assert.deepEqual((await again.records()).filter((r) => r.kind === "runner.charge").map((r) => r.data.usd), [usd], "once");
  });

  test(`submit_job of a job left to the model, answered in the same claim with ${said}: every reader bills $${usd}`, async (t) => {
    const run = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id), ends: () => waitedReply(ltxEntry("ltx-1", extra)) });
    await run.call("submit_job", LTX_AUTO);
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await readersAgree(t, run, usd, "settled at its answer");
  });

  test(`submit_job of a job left to the model, its claim let go at its estimate, then answered on the next with ${said}: lowered once, every reader bills $${usd}`, async (t) => {
    const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
    await first.call("submit_job", LTX_AUTO);
    await first.settleOpen();
    near(first.spent(), 2.6, "let go at its estimate");
    const receipt = (await first.records()).find((r) => r.kind === "runner.turn").data.awaitingCharge;
    assert.equal(receipt.ceilingUsd, 2.6, "its receipt goes with its hold, which it may only lower");
    const ends = () => waitedReply(ltxEntry("ltx-1", extra));
    const run = await reclaim(t, first, ends);
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await readersAgree(t, run, usd, "lowered on the next claim");
    assert.deepEqual((await run.records()).filter((r) => r.kind === "runner.charge").map((r) => r.data.usd), [usd], "once");
  });
}

test("lost claim after submit_job of a job left to the model, never answered: every reader bills its estimate, the figure it was booked at", async (t) => {
  const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
  await first.call("submit_job", LTX_AUTO);
  const run = await reclaim(t, first, () => waitedReply({ index: 0, endpoint_id: LTX_AUTO.endpoint_id, request_id: "ltx-1", status: "in_progress", terminal: false }));
  await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
  near((await run.records()).find((r) => r.kind === "runner.turn").data.bookedUsd, 2.6, "booked at its hold on the cut");
  await readersAgree(t, run, 2.6, "no charge folded: its booked figure stands");
});

for (const [failure, what, usd] of [
  [{ status: "failed", error: { type: "validation_error", field_errors: [{ loc: ["body", "prompt"], type: "string_too_long" }] } }, "refused on its input", 0],
  [{ status: "failed", error: { type: "validation_error", field_errors: [{ type: "content_policy_violation" }] } }, "refused on fal's content policy", 2.6],
]) {
  test(`lost claim after submit_job of a job left to the model, then ${what}: ${usd ? "its estimate stands" : "lowered once to $0"}, every reader agrees`, async (t) => {
    const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
    await first.call("submit_job", LTX_AUTO);
    const { result: _none, has_result: _had, ...entry } = ltxEntry("ltx-1");
    const run = await reclaim(t, first, () => waitedReply({ ...entry, ...failure, job_outcome: "failed", has_result: false }));
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
    assert.deepEqual((await run.records()).filter((r) => r.kind === "runner.charge").map((r) => r.data.usd), usd ? [] : [0]);
    await readersAgree(t, run, usd, what);
  });
}

// The final debit of a lowered lost claim, as reported: the usage line and the session's cost bill the lowered figure.
for (const cost of [0, 0.4]) test(`lost claim after submit_job of a job left to the model: the usage line bills the lowered $${cost}, not its estimate`, async (t) => {
  const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: ltxPricing, run: () => submittedReply("ltx-1", LTX_AUTO.endpoint_id) });
  await first.call("submit_job", LTX_AUTO);
  const run = await reclaim(t, first, () => waitedReply(ltxEntry("ltx-1", { result: { usage: { cost } } })));
  await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
  await run.call("wait_for_jobs", { request_ids: ["ltx-1"] });
  near(run.spent(), cost, "the runner's ledger");
  near((await batchUsage(run)).usd, cost, "the usage line: the final debit");
  near((await run.cost()).usd, cost, "the session's cost");
});

for (const mode of ["gate", "shadow"]) test("a failed price read stays private and a late charge settles once through result moderation in " + mode, async t => {
  const questions = [];
  const endpoint_id = "fal-ai/ideogram/v3";
  const entry = { ...completedEntry("req-1", 0), endpoint_id, result: {} };
  const run = await setup(t, {
    resultGuard: { mode, runId: "run-a", agentId: "agent-a", check: async q => { questions.push(q); return { verdict: "refuse" }; } },
    gate: (_url, message) => message?.params?.name === "get_pricing" ? { status: 502, body: { error: "ERROR-A" } } : undefined,
    run: () => asText(entry),
    ends: () => waitedReply({ ...entry, result: { usage: { cost: 0.2 } } }),
  });
  const job = await run.call("run_model", { endpoint_id, input: { prompt: "TEXT-A" } });
  assert.ok(run.received("get_pricing") > 0);
  assert.equal(run.received("run_model"), 1);
  assert.deepEqual(await run.turns(), [null]);
  const wait = () => run.call("wait_for_jobs", { request_ids: ["req-1"] });
  for (const result of [job, await wait(), await wait()]) {
    assert.doesNotMatch(textOf(result), /ERROR-A/);
    if (mode === "gate") {
      assert.equal(result.isError, true);
      assert.match(textOf(result), /withheld by result moderation/);
      assert.doesNotMatch(textOf(result), /req-1/);
    } else assert.match(textOf(result), /req-1/);
  }
  assert.doesNotMatch(JSON.stringify(questions), /ERROR-A/);
  assert.deepEqual(questions.map(q => q.tool), ["mcp:fal/run_model", "mcp:fal/wait_for_jobs", "mcp:fal/wait_for_jobs"]);
  assert.equal(run.settles.length, 1);
  assert.equal((await run.records()).filter(r => r.kind === "runner.charge").length, 1);
  near(run.spent(), 0.2, "the first completion report prices the job once");
});

// fal's ElevenLabs Turbo v2.5 text to speech is billed per 1000 characters at $0.05 and states the units it billed as a
// fraction of them (34 characters: 0.034). Over MCP its job is held and booked on the run's tools line. Within the claim
// that submitted it, the wait that says it completed books it at those units by the quote its submit read ($0.0017,
// once). A later claim lowers its hold by the evidence its receipt kept of that quote; a job closed with no receipt stays at
// its charge and the gap is counted.
const TURBO = "fal-ai/elevenlabs/tts/turbo-v2.5";
const turboJob = (text = "Hello from a short speech example.") => ({ endpoint_id: TURBO, input: { text } });
const turboPricing = (args) => asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.05, unit: "1000 characters", currency: "USD" }], next_cursor: null, has_more: false });
const turboDone = (request_id, billable_units, index = 0) => ({ index, endpoint_id: TURBO, request_id, status: "completed", terminal: true, job_outcome: "completed", has_result: true, billable_units, result: { audio: { url: `https://v3.fal.media/files/x/${request_id}.mp3` } } });
const turboKept = (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => { if (String(line).includes("fal_fractional_units_kept")) lines.push(String(line).replace(/^at=\S+ /, "")); });
  return lines;
};

test("MCP, the same claim: a turbo-v2.5 job fal billed 0.034 units is booked on the tools line at $0.0017, once", async (t) => {
  const lines = turboKept(t);
  const run = await setup(t, { capUsd: 8, pricing: turboPricing, run: () => submittedReply("tts-1", TURBO), ends: () => waitedReply(turboDone("tts-1", 0.034)) });
  await run.call("submit_job", turboJob());
  near(run.admits[0].holdUsd, 0.05, "held at one whole thousand");
  await run.call("wait_for_jobs", { request_ids: ["tts-1"] });
  await run.call("wait_for_jobs", { request_ids: ["tts-1"] });
  near(run.spent(), 0.0017, "the run's spend");
  near((await batchUsage(run)).usd, 0.0017, "the payer's tools line");
  assert.deepEqual(lines, []);
});

test("MCP, the same claim: a turbo-v2.5 job fal listed at a rate off the pin keeps its charge and counts one line, however often it is answered", async (t) => {
  const lines = turboKept(t);
  const offPin = (args) => asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.06, unit: "1000 characters", currency: "USD" }], next_cursor: null, has_more: false });
  const run = await setup(t, { runId: "jobs", capUsd: 8, pricing: offPin, run: () => submittedReply("tts-1", TURBO), ends: () => waitedReply(turboDone("tts-1", 0.034)) });
  await run.call("submit_job", turboJob());
  near(run.admits[0].holdUsd, 0.06, "held at one whole thousand at the listed rate");
  await run.call("wait_for_jobs", { request_ids: ["tts-1"] });
  await run.call("wait_for_jobs", { request_ids: ["tts-1"] });
  near(run.spent(), 0.06, "its charge stays");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=jobs route=mcp endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=pin_mismatch"]);
});

test("MCP, the same claim: a batch whose turbo-v2.5 job ended at once beside one still running counts each kept job once", async (t) => {
  const lines = turboKept(t);
  const offPin = (args) => asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.06, unit: "1000 characters", currency: "USD" }], next_cursor: null, has_more: false });
  const run = await setup(t, { runId: "jobs", capUsd: 8, pricing: offPin, run: () => asText({ status: "submitted", jobs: [turboDone("tts-a", 0.034, 0), { index: 1, endpoint_id: TURBO, request_id: "tts-b", status: "submitted" }] }), ends: () => waitedReply(turboDone("tts-b", 0.5, 1)) });
  await run.call("submit_jobs", { requests: [{ ...turboJob(), index: 0 }, { ...turboJob(), index: 1 }] });
  await run.call("wait_for_jobs", { request_ids: ["tts-b"] });
  await run.call("wait_for_jobs", { request_ids: ["tts-b"] });
  near(run.spent(), 0.12, "both keep their charge");
  assert.deepEqual(lines, Array(2).fill("event=fal_fractional_units_kept run=jobs route=mcp endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=pin_mismatch"));
});

test("MCP, the same claim: each turbo-v2.5 job of a batch is booked at its own fractional units", async (t) => {
  const run = await setup(t, { capUsd: 8, pricing: turboPricing, run: () => asText({ status: "submitted", jobs: [{ index: 0, endpoint_id: TURBO, request_id: "tts-a", status: "submitted" }, { index: 1, endpoint_id: TURBO, request_id: "tts-b", status: "submitted" }] }), ends: () => waitedReply(turboDone("tts-a", 0.034, 0), turboDone("tts-b", 1.5, 1)) });
  await run.call("submit_jobs", { requests: [{ ...turboJob(), index: 0 }, { ...turboJob("b".repeat(1500)), index: 1 }] });
  near(run.admits[0].holdUsd, 0.15, "held at 1 and 2 whole thousands");
  await run.call("wait_for_jobs", { request_ids: ["tts-a", "tts-b"] });
  near(run.spent(), 0.0017 + 0.075, "0.034 × $0.05 + 1.5 × $0.05");
});

for (const batch of [false, true]) test(`MCP, a claim change: a turbo-v2.5 ${batch ? "batch item" : "job"} fal billed 0.034 is lowered from its $0.05 hold once, by its submit's quote alone`, async (t) => {
  const lines = turboKept(t);
  const submitted = batch
    ? () => asText({ status: "submitted", jobs: [{ index: 0, endpoint_id: TURBO, request_id: "tts-1", status: "submitted" }, { index: 1, endpoint_id: TURBO, request_id: "tts-2", status: "submitted" }] })
    : () => submittedReply("tts-1", TURBO);
  const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: turboPricing, run: submitted });
  await first.call(batch ? "submit_jobs" : "submit_job", batch ? { requests: [{ ...turboJob(), index: 0 }, { ...turboJob(), index: 1 }] } : turboJob());
  const next = await reclaim(t, first, () => waitedReply(turboDone("tts-1", 0.034)));
  near(next.spent(), batch ? 0.1 : 0.05, "booked at its hold on the later claim");
  await next.call("wait_for_jobs", { request_ids: ["tts-1"] });
  await next.call("wait_for_jobs", { request_ids: ["tts-1"] });
  near(next.spent(), batch ? 0.0517 : 0.0017, "its own units, the other job at its hold");
  assert.deepEqual((await next.records()).filter((row) => row.kind === "runner.charge").map((row) => row.data.usd), [0.0017], "once");
  assert.deepEqual(next.asked.pricing, [], "no price read on the later claim");
  assert.deepEqual(lines, []);
});

test("MCP, a claim change: a turbo-v2.5 job listed off the pin keeps its hold and counts one line, however often it is answered", async (t) => {
  const lines = turboKept(t);
  const offPin = (args) => asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.06, unit: "1000 characters", currency: "USD" }], next_cursor: null, has_more: false });
  const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: offPin, run: () => submittedReply("tts-1", TURBO) });
  await first.call("submit_job", turboJob());
  const next = await reclaim(t, first, () => waitedReply(turboDone("tts-1", 0.034)));
  await next.call("wait_for_jobs", { request_ids: ["tts-1"] });
  await next.call("wait_for_jobs", { request_ids: ["tts-1"] });
  near(next.spent(), 0.06, "its hold");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=jobs route=mcp endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=pin_mismatch"]);
});

test("MCP, a claim change: a turbo-v2.5 job closed with no receipt keeps its charge and counts one line", async (t) => {
  const lines = turboKept(t);
  const first = await setup(t, { runId: "jobs", capUsd: 8, pricing: turboPricing, run: () => submittedReply("tts-1", TURBO), ends: () => waitedReply(turboDone("tts-1", undefined)) });
  await first.call("submit_job", turboJob());
  await first.call("wait_for_jobs", { request_ids: ["tts-1"] });
  const next = await reclaim(t, first, () => waitedReply(turboDone("tts-1", 0.034)));
  await next.call("wait_for_jobs", { request_ids: ["tts-1"] });
  await next.call("wait_for_jobs", { request_ids: ["tts-1"] });
  near(next.spent(), 0.05, "its charge");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=jobs route=mcp endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=no_evidence"]);
});

// ---- A job held at a known price that its own claim never saw end: its receipt goes with its hold, and the first later
// answer lowers it to what that claim would have booked for the same answer, at most the hold. Nothing raises it.
const cost = (usd) => ({ ...completedEntry("req-1", 0), result: { usage: { cost: usd } } });
const LATE = [
  ["1 image of 2", completedEntry("req-1", 1), 0.15],
  ["both images", completedEntry("req-1", 2), 0.3],
  ["3 images of 2", completedEntry("req-1", 3), 0.3],
  ["a stated $0.1", cost(0.1), 0.1],
  ["a stated $0", cost(0), 0],
  ["a stated $0.9", cost(0.9), 0.3],
  ["no units", completedEntry("req-1", 0), 0.3],
  ["0 billed units", { ...completedEntry("req-1", 0), billable_units: 0 }, 0.3],
  ["1 billed unit and no image", { ...completedEntry("req-1", 0), billable_units: 1 }, 0.3],
  ["a failure", failedEntry("req-1"), 0.3],
  ["a cancelled job", { ...failedEntry("req-1"), status: "cancelled", job_outcome: "cancelled" }, 0.3],
  ["a content policy refusal", contentPolicyEntry("req-1"), 0.3],
  ["a refused input", validationEntry("req-1"), 0],
];
const twoNano = { requests: [{ ...NANO_JOB, index: 0 }, { ...NANO_JOB, index: 1 }] };
const batchReply = (...ids) => asText({ status: "submitted", jobs: ids.map(([request_id, endpoint_id = NANO], index) => ({ index, endpoint_id, request_id, status: "submitted" })) });
const chargesOf = async (run) => (await run.records()).filter((r) => r.kind === "runner.charge").map((r) => r.data.usd);
const wait = (run) => run.call("wait_for_jobs", { request_ids: ["req-1"] });

const editJob = { endpoint_id: "fal-ai/nano-banana-2/edit", input: { num_images: 2, resolution: "2K" } };
const museJob = { endpoint_id: "meta/muse-video-2/image-to-video", input: { duration: 5 } };
const seedJob = { endpoint_id: "bytedance/seedance-2.5/image-to-video", input: { duration: 10, resolution: "720p" } };

async function gatewayMeter(t, { gateway = true, key = true, rate, unit, status = 200, ...options } = {}) {
  const own = "example-model-key";
  const reads = [];
  const leaked = [];
  const run = await setup(t, {
    runId: "jobs", capUsd: 10, gateway,
    pricing: () => ({ isError: true, content: [{ type: "text", text: "pricing unavailable" }] }),
    ...options,
    priceGateway: (fake) => {
      const base = new URL(fake.url).origin;
      return {
        modelGateway: { base, key: () => key ? own : undefined },
        falLengths: { ruleFor: async () => ({ rule: { field: "duration", type: "integer" } }) },
        fetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const headers = new Headers(init.headers);
          if (url.origin === base && url.pathname === "/fal-pricing") {
            const endpoint_id = url.searchParams.get("endpoint_id");
            reads.push({ endpoint_id, method: init.method, redirect: init.redirect, own: headers.get("authorization") === `Bearer ${own}` });
            if (status !== 200) return Response.json({ detail: own }, { status });
            const [price, measure] = endpoint_id === editJob.endpoint_id ? [0.08, "images"]
              : endpoint_id === seedJob.endpoint_id ? [0.0214, "1000 tokens"] : [0.08, "seconds"];
            return Response.json({ prices: [{ endpoint_id, currency: "USD", unit_price: rate ?? price, unit: unit ?? measure }], detail: own });
          }
          if (JSON.stringify([url.href, [...headers], init.body]).includes(own)) leaked.push(url.pathname);
          return fetch(input, init);
        },
      };
    },
  });
  t.after(() => assert.deepEqual(leaked, []));
  return { ...run, reads, own };
}

for (const [job, usd] of [[editJob, 0.24], [museJob, 0.4], [{ ...museJob, endpoint_id: "meta/muse-video-2/reference-to-video" }, 0.4]]) {
  test(`gateway price after get_pricing fails for ${job.endpoint_id}`, async t => {
    const run = await gatewayMeter(t);
    for (let i = 0; i < 2; i++) {
      const result = await run.call("run_model", job);
      assert.equal(result.isError, undefined, textOf(result));
      assert.equal(JSON.stringify(result).includes(run.own), false);
      assert.equal(run.admits.at(-1).holdUsd, usd);
    }
    assert.deepEqual(await run.turns(), [usd, usd]);
    near(run.capSpent(), usd * 2);
    assert.deepEqual(run.reads, [{ endpoint_id: job.endpoint_id, method: "GET", redirect: "error", own: true }]);
    const primary = await gatewayMeter(t, { pricing: ({ endpoint_id }) => asText({ prices: [
      { endpoint_id, unit_price: 0.08, unit: job === editJob ? "images" : "seconds", currency: "USD" },
    ] }) });
    await primary.call("run_model", job);
    assert.deepEqual(primary.reads, []);
    assert.equal(primary.admits[0].holdUsd, usd);
    assert.deepEqual(await primary.turns(), [usd]);
  });
}

for (const [what, job, options, count] of [
  ["happy-wan", { ...museJob, endpoint_id: "alibaba/happy-wan/image-to-video" }, {}, 0],
  ["unknown sibling", { ...museJob, endpoint_id: museJob.endpoint_id + "/fast" }, {}, 0],
  ["other server", editJob, { gateway: false }, 0],
  ["missing key", editJob, { key: false }, 0],
  ["different Muse rate", museJob, { rate: 0.09 }, 1],
  ["different Muse unit", museJob, { unit: "images" }, 1],
  ["missing duration", { ...museJob, input: {} }, {}, 1],
  ["unknown count", { ...editJob, input: { limit_generations: false } }, {}, 1],
  ["video input", { ...seedJob, input: { video_urls: ["https://media.example/clip.mp4"] } }, {}, 1],
]) test(`gateway price leaves ${what} unpriced`, async t => {
  const run = await gatewayMeter(t, options);
  await sentUnpriced(run, "run_model", job, what);
  assert.equal(run.reads.length, count);
});

test("gateway price asks once on error and keeps a 429 across jobs", async t => {
  for (const status of [503, 429]) {
    const run = await gatewayMeter(t, { status });
    for (let i = 0; i < 2; i++) {
      const answer = await run.call("run_model", editJob);
      assert.equal(JSON.stringify([answer, run.admits]).includes(run.own), false);
    }
    assert.equal(run.reads.length, status === 429 ? 1 : 2);
    assert.deepEqual(await run.turns(), [null, null]);
  }
});

test("gateway price refuses an unaffordable bound before sending the job", async t => {
  const run = await gatewayMeter(t, { capUsd: 4 });
  await run.call("run_model", seedJob);
  assert.equal(run.admits[0].holdUsd, 6.0669);
  assert.deepEqual(run.asked.jobs, []);
  assert.deepEqual(await run.turns(), []);
});

test("gateway price leaves the omitted price in place", async t => {
  const run = await gatewayMeter(t);
  await run.call("run_model", { endpoint_id: "fal-ai/vidu/image-to-video", input: {} });
  assert.deepEqual(run.reads, []);
  assert.deepEqual(await run.turns(), [0.2]);
});

for (const [what, extra, usd] of [
  ["units", { billable_units: 100 }, 2.14],
  ["cost", { result: { usage: { cost: 1.25 } } }, 1.25],
  ["cost over the hold", { result: { usage: { cost: 9 } } }, 6.0669],
  ["units over the bound", { billable_units: 300 }, null],
  ["no report", {}, null],
  ["failure", failedEntry("req-1"), 0],
]) test(`gateway price holds Seedance at its bound and settles from ${what}`, async t => {
  const entry = { ...seedanceEntry(seedJob.endpoint_id, "req-1"), ...extra, endpoint_id: seedJob.endpoint_id };
  const run = await gatewayMeter(t, { run: () => asText(entry) });
  await run.call("run_model", seedJob);
  assert.equal(run.admits[0].holdUsd, 6.0669);
  assert.deepEqual(await run.turns(), [usd]);
  if (usd !== null) near(run.capSpent(), usd);
  if (what === "no report") near(run.capSpent(), 0);
});

// Vidu normally uses the omitted price above. Simulate a missing entry only for
// these requests so the flat-rate rule also runs through the gateway reader.
const viduJob = { endpoint_id: "fal-ai/vidu/image-to-video", input: {} };
const qualityJob = { endpoint_id: "ideogram/v4.5", input: { quality: "high", num_images: 1 } };
const fluxJob = duration => ({ endpoint_id: "blackforestlabs/flux-3/text-to-video", input: { resolution: "720p", duration } });

for (const [what, job, rate, unit, hold, expected] of [
  ["flat credits", viduJob, 0.05, "credits", 0.2, 0.2],
  ["quality and count", qualityJob, 0.001, "units", 0.1, 0.1],
  ["named duration", fluxJob(5), 0.085, "seconds", 0.85, 0.85],
  ["automatic duration", fluxJob("auto"), 0.085, "seconds", 3.4, null],
  ["unread video", { endpoint_id: "fal-ai/recast-pro", input: { resolution: "720p" } }, 0.05, "units", 10.8, null],
]) {
  const { endpoint_id } = job;
  const done = { request_id: "req-1", endpoint_id, status: "completed", terminal: true, result: {} };
  for (const end of ["completed", "lost", "later claim"]) test(`gateway settlement for ${what}, ${end}`, async t => {
    if (job === viduJob) t.mock.method(FAL_OMITTED_PRICES, "get", () => undefined);
    const options = end === "lost"
      ? { gate: (_, message) => message?.params?.name === "run_model" ? { status: 502, body: {} } : undefined }
      : { run: () => end === "completed" ? asText(done) : submittedReply("req-1", endpoint_id) };
    for (const listed of [false, true]) {
      const pricing = () => asText({ prices: [{ endpoint_id, currency: "USD", unit, unit_price: rate }] });
      const run = await gatewayMeter(t, { rate, unit, capUsd: 20, ...options, ...(listed ? { pricing } : {}) });
      await run.call(end === "later claim" ? "submit_job" : "run_model", job);
      assert.equal(run.reads.length, listed ? 0 : 1);
      assert.equal(run.admits[0].holdUsd, hold);
      const usd = listed ? hold : expected;
      if (end === "later claim") {
        const next = await reclaim(t, run, () => waitedReply(done));
        assert.deepEqual(await next.turns(), [usd]);
        await wait(next);
        await wait(next);
        assert.deepEqual(await chargesOf(next), []);
        assert.equal((await batchUsage(next)).usd, usd);
      } else {
        assert.deepEqual(await run.turns(), [usd]);
      }
    }
  });
}

for (const [what, report, usd] of [
  ["reported cost", { result: { usage: { cost: 0.07 } }, billable_units: 30 }, 0.07],
  ["verified units", { billable_units: 30 }, 0.03],
]) test(`gateway settlement prefers ${what} to an exact price`, async t => {
  const { endpoint_id } = qualityJob;
  const price = { rate: 0.001, unit: "units", verifiedUnits: new Set([endpoint_id]) };
  const done = { request_id: "req-1", endpoint_id, status: "completed", terminal: true, result: {}, ...report };
  const run = await gatewayMeter(t, { ...price, run: () => asText(done) });
  await run.call("run_model", qualityJob);
  assert.deepEqual(await run.turns(), [usd]);
  const first = await gatewayMeter(t, { ...price, run: () => submittedReply("req-1", endpoint_id) });
  await first.call("submit_job", qualityJob);
  const next = await reclaim(t, first, () => waitedReply(done));
  assert.deepEqual(await next.turns(), [0.1]);
  await wait(next);
  await wait(next);
  assert.deepEqual(await chargesOf(next), [usd]);
  assert.equal((await batchUsage(next)).usd, usd);
});

for (const [job, rate, unit, hold] of [
  [{ endpoint_id: "alibaba/qwen-image-3/edit", input: { num_images: 1 } }, 1, "units", 0.075],
  [{ endpoint_id: "google/gemini-omni-flash/v1.2/text-to-video", input: { duration: 5, resolution: "360p" } }, 0.0273, "seconds", 0.333109],
  [{ endpoint_id: "minimax/music-3", input: { duration: 60 } }, 0.002, "seconds", 0.12],
]) test(`gateway settlement keeps the maximum for ${job.endpoint_id} as a reservation`, async t => {
  const run = await gatewayMeter(t, { rate, unit, run: () => asText({ request_id: "req-1", endpoint_id: job.endpoint_id, status: "completed", result: {} }) });
  await run.call("run_model", job);
  assert.equal(run.admits[0].holdUsd, hold);
  assert.deepEqual(await run.turns(), [null]);
});

// Recast reserves 45 seconds at $0.24. Nano Banana 3 reserves image, text and thinking
// tokens up to its output limit. Neither bound says what fal actually billed.
for (const [job, rate, hold, unitLimit, units, billed] of [
  [{ endpoint_id: "fal-ai/recast-pro", input: { video_url: "https://v3.fal.media/source.mp4", resolution: "720p" } }, 0.05, 10.8, 216, 12, 0.6],
  [{ endpoint_id: NB3, input: { prompt: "a fox" } }, 1, 0.614937, 0.614937, 0.25, 0.25],
]) {
  const { endpoint_id } = job;
  const price = { rate, unit: "units", capUsd: 20 };
  const lost = (_, message) => message?.params?.name === "run_model" ? { status: 502, body: {} } : undefined;
  const done = { request_id: "req-1", endpoint_id, status: "completed", terminal: true, result: {} };
  const cost = usd => ({ ...done, result: { usage: { cost: usd } } });
  const reported = { ...done, billable_units: units };
  const cases = [
    ["no report", done, null],
    ["reported cost", cost(0.1), 0.1],
    ["unverified units", reported, null],
    ["verified units", reported, billed, new Set([endpoint_id])],
  ];

  for (const [what, entry, usd, verifiedUnits] of [
    ...cases,
    ["lost reply", undefined, null],
    ["cost above the bound", cost(15), hold],
    ["failed job", failedEntry("req-1"), 0],
  ]) test(`gateway bound for ${endpoint_id} with ${what}`, async t => {
    const run = await gatewayMeter(t, { ...price, verifiedUnits, ...(entry ? { run: () => asText({ ...entry, endpoint_id }) } : { gate: lost }) });
    await run.call("run_model", job);
    assert.equal(run.admits[0].holdUsd, hold);
    assert.deepEqual(await run.turns(), [usd]);
  });

  for (const [what, entry, usd, verifiedUnits] of cases) {
    test(`gateway bound for ${endpoint_id} with ${what} on a later claim`, async t => {
      const first = await gatewayMeter(t, { ...price, verifiedUnits, run: () => submittedReply("req-1", endpoint_id) });
      await first.call("submit_job", job);
      const next = await reclaim(t, first, () => waitedReply(entry));
      assert.deepEqual(await next.turns(), [null], "the claim change never books the bound");
      const receipt = (await next.records()).find(r => r.kind === "runner.turn").data.awaitingCharge;
      assert.deepEqual([receipt.limitUsd, receipt.unitLimit, receipt.unitUsd], [hold, unitLimit, verifiedUnits ? rate : undefined]);
      await wait(next);
      await wait(next);
      assert.deepEqual(await chargesOf(next), usd === null ? [] : [usd]);
      assert.equal((await batchUsage(next)).usd, usd);
    });
  }

  test(`server price keeps the original bound for ${endpoint_id}`, async t => {
    const pricing = () => asText({ prices: [{ endpoint_id, currency: "USD", unit: "units", unit_price: rate }] });
    for (const options of [{ gate: lost }, { run: () => asText(done) }]) {
      const run = await gatewayMeter(t, { ...price, pricing, ...options });
      await run.call("run_model", job);
      assert.deepEqual(run.reads, []);
      assert.equal(run.admits[0].holdUsd, hold);
      assert.deepEqual(await run.turns(), [hold]);
    }
  });
}

test("gateway price books only the exact job after a lost reply", async t => {
  const run = await gatewayMeter(t, { gate: (_, message) => message?.params?.name === "run_model" ? { status: 502, body: {} } : undefined });
  for (const job of [editJob, seedJob]) await run.call("run_model", job);
  assert.deepEqual(await run.turns(), [0.24, null]);
});

for (const [job, ending, usd] of [
  [editJob, contentPolicyEntry("req-1"), 0],
  [seedJob, failedEntry("req-1"), 0],
  [seedJob, { status: "completed", billable_units: 100 }, 2.14],
]) test(`gateway price settles ${job.endpoint_id} at $${usd} once across claims`, async t => {
  const entry = { ...ending, request_id: "req-1", endpoint_id: job.endpoint_id };
  const first = await gatewayMeter(t, { run: () => submittedReply("req-1", job.endpoint_id) });
  await first.call("submit_job", job);
  const next = await reclaim(t, first, () => waitedReply(entry));
  assert.deepEqual(await next.turns(), [job === editJob ? 0.24 : null]);
  await wait(next);
  await wait(next);
  assert.deepEqual(await chargesOf(next), [usd]);
  near(next.capSpent(), usd);
  const immediate = await gatewayMeter(t, { run: () => asText(entry) });
  await immediate.call("run_model", job);
  assert.deepEqual(await immediate.turns(), [usd]);
});

test("gateway price keeps a mixed batch's holds and charges separate", async t => {
  const run = await gatewayMeter(t, { run: () => asText({ jobs: [
    { index: 1, status: "completed" }, { index: 0, status: "completed" },
  ] }) });
  await run.call("submit_jobs", { requests: [editJob, unknownJob] });
  assert.deepEqual(run.admits.map(row => row.holdUsd), [3.24, 0.24, 3]);
  assert.deepEqual(await run.turns(), [0.24, null]);
  assert.deepEqual(run.reads.map(row => row.endpoint_id), [editJob.endpoint_id]);
});

for (const [said, entry, usd] of LATE) {
  test(`a priced job answered on its own claim with ${said}: the figure a later claim is held to`, async (t) => {
    const run = await setup(t, { runId: "jobs", capUsd: 8, run: () => submittedReply("req-1"), ends: () => waitedReply(entry) });
    await run.call("submit_job", NANO_JOB);
    await wait(run);
    near(Math.min(run.spent(), 0.3), usd, "at most its hold");
  });

  for (const batch of [false, true]) for (const end of ["lost", "let go"]) test(`a priced ${batch ? "batch item" : "job"}, its claim ${end}, then answered with ${said}: $${usd}, once`, async (t) => {
    const first = await setup(t, { runId: "jobs", capUsd: 8, run: () => (batch ? batchReply(["req-1"], ["req-2"]) : submittedReply("req-1")) });
    await first.call(batch ? "submit_jobs" : "submit_job", batch ? twoNano : NANO_JOB);
    if (end === "let go") await first.settleOpen();
    const beside = batch ? 0.3 : 0;
    const second = await reclaim(t, first, () => waitedReply({ index: 0, endpoint_id: NANO, request_id: "req-1", status: "in_progress", terminal: false }));
    await wait(second);
    near(second.spent(), 0.3 + beside, "still running on the second claim: its hold");
    const third = await reclaim(t, second, () => waitedReply(entry));
    await wait(third);
    await wait(third);
    const again = await reclaim(t, third, () => waitedReply(entry));
    await wait(again);
    assert.deepEqual(await chargesOf(again), usd < 0.3 ? [usd] : [], "one correction, or none");
    if (batch) near(again.spent(), usd + beside, "the other job stays at its hold");
    else await readersAgree(t, again, usd, said);
  });
}

test("a priced job let go at its hold, then answered on the same claim, is lowered once", async (t) => {
  const run = await setup(t, { runId: "jobs", capUsd: 8, run: () => submittedReply("req-1"), ends: () => waitedReply(completedEntry("req-1", 1)) });
  await run.call("submit_job", NANO_JOB);
  await run.settleOpen();
  await wait(run);
  await wait(run);
  await run.settleOpen();
  assert.deepEqual(await chargesOf(run), [0.15]);
  await readersAgree(t, run, 0.15, "lowered");
});

for (const [said, entry] of [["both images", completedEntry("req-1", 2)], ["a content policy refusal", contentPolicyEntry("req-1")]]) test(`a priced job fal's own answer settled at exactly its hold (${said}) takes no later answer`, async (t) => {
  const first = await setup(t, { runId: "jobs", capUsd: 8, run: () => submittedReply("req-1"), ends: () => waitedReply(entry) });
  await first.call("submit_job", NANO_JOB);
  await wait(first);
  const next = await reclaim(t, first, () => waitedReply(completedEntry("req-1", 1)));
  await wait(next);
  assert.deepEqual(await chargesOf(next), []);
  await readersAgree(t, next, 0.3, "fal's own figure");
});

for (const batch of [false, true]) test(`two priced jobs under one request id are never lowered (${batch ? "batch" : "two submits"})`, async (t) => {
  const run = await setup(t, { runId: "jobs", capUsd: 8, run: () => (batch ? batchReply(["req-1"], ["req-1"]) : submittedReply("req-1")), ends: () => waitedReply(completedEntry("req-1", 1)) });
  if (batch) await run.call("submit_jobs", twoNano);
  else for (let i = 0; i < 2; i++) await run.call("submit_job", NANO_JOB);
  await run.settleOpen();
  await wait(run);
  const next = await reclaim(t, run, () => waitedReply(completedEntry("req-1", 1)));
  await wait(next);
  near(next.spent(), 0.6, "both at their hold");
  assert.deepEqual(await chargesOf(next), []);
});

for (const batch of [false, true]) test(`two priced jobs under one request id, their claim lost: neither is lowered (${batch ? "batch" : "two submits"})`, async (t) => {
  const run = await setup(t, { runId: "jobs", capUsd: 8, run: () => (batch ? batchReply(["req-1"], ["req-1"]) : submittedReply("req-1")) });
  if (batch) await run.call("submit_jobs", twoNano);
  else for (let i = 0; i < 2; i++) await run.call("submit_job", NANO_JOB);
  const next = await reclaim(t, run, () => waitedReply(completedEntry("req-1", 1)));
  await wait(next);
  await wait(next);
  assert.deepEqual(await chargesOf(next), []);
  near(next.spent(), 0.6, "both at their hold");
});

test("a batch of a priced and an unpriced job across a claim change: each takes its own answer", async (t) => {
  const first = await setup(t, { runId: "jobs", capUsd: 8, run: () => batchReply(["req-1"], ["req-2", unknownJob.endpoint_id]) });
  await first.call("submit_jobs", { requests: [{ ...NANO_JOB, index: 0 }, { ...unknownJob, index: 1 }] });
  const next = await reclaim(t, first, () => waitedReply(completedEntry("req-1", 1), { ...completedEntry("req-2", 0, 1), endpoint_id: unknownJob.endpoint_id, result: { usage: { cost: 0.9 } } }));
  await wait(next);
  await wait(next);
  assert.deepEqual((await chargesOf(next)).sort(), [0.15, 0.9]);
  near(next.spent(), 1.05, "each at its own report");
});

// A receipt can also say the most its job's report counts (countUpToUsd). It holds beside a known price and without one.
for (const [what, job, limit, stated, usd] of [
  ["without a known price, reported above its limit", unknownJob, 0.5, 0.9, 0.5],
  ["without a known price, reported below its limit", unknownJob, 0.5, 0.2, 0.2],
  ["at a known price, reported above its limit", NANO_JOB, 0.1, 0.2, 0.1],
  ["at a known price, reported above its hold and its limit", NANO_JOB, 0.5, 0.9, 0.3],
  ["at a known price, reported below both", NANO_JOB, 0.5, 0.1, 0.1],
]) for (const end of ["lost", "let go"]) test(`a job ${what}, its claim ${end}: $${usd}, once`, async (t) => {
  const first = await setup(t, { runId: "jobs", capUsd: 8, run: () => submittedReply("req-1", job.endpoint_id), receiptAs: (receipt) => ({ ...receipt, countUpToUsd: limit }) });
  await first.call("submit_job", job);
  if (end === "let go") await first.settleOpen();
  const next = await reclaim(t, first, () => waitedReply({ ...cost(stated), endpoint_id: job.endpoint_id }));
  await wait(next);
  await wait(next);
  assert.deepEqual(await chargesOf(next), usd === 0.3 ? [] : [usd], "one report, or none");
  near(next.spent(), usd, what);
});

const priceOf = (unit_price, unit) => (args) => asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price, unit, currency: "USD" }], next_cursor: null, has_more: false });
const MUSIC = "fal-ai/elevenlabs/music";
for (const [what, job, pricing, held, result, usd, unnamed] of [
  ["a rate that does not divide evenly", { endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x", num_images: 3 } }, priceOf(0.0333333, "images"), 0.1, completedEntry("req-1", 1).result, 0.033333, 0.033333],
  ["a length in seconds", { endpoint_id: KLING, input: { prompt: "x", duration: "10" } }, priceOf(0.07, "seconds"), 0.7, { video: { url: "https://v3.fal.media/1.mp4", duration: 5 } }, 0.35, 0.7],
  ["a length billed in whole minutes", { endpoint_id: MUSIC, input: { prompt: "x", music_length_ms: 150_000 } }, priceOf(0.6, "minutes"), 1.8, { audio: { url: "https://v3.fal.media/1.mp3", duration: 61 } }, 1.2, 1.8],
]) test(`a priced job at ${what} is lowered to what its own claim books; an answer naming no endpoint never prices a length`, async (t) => {
  const entry = { ...completedEntry("req-1", 0), endpoint_id: job.endpoint_id, result };
  const options = { runId: "jobs", capUsd: 8, pricing, run: () => submittedReply("req-1", job.endpoint_id) };
  const own = await setup(t, { ...options, ends: () => waitedReply(entry) });
  await own.call("submit_job", job);
  near(own.admits[0].holdUsd, held, "its hold");
  await wait(own);
  near(own.spent(), usd, "its own claim's figure");
  const { endpoint_id: _named, ...bare } = entry;
  for (const [answer, booked] of [[entry, usd], [bare, unnamed]]) {
    const first = await setup(t, options);
    await first.call("submit_job", job);
    const next = await reclaim(t, first, () => waitedReply(answer));
    await wait(next);
    await readersAgree(t, next, booked, what);
  }
});

import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { journalSessions } from "../dist/runner/sessions.js";
import { receiptBarrier } from "../dist/runner/paid-receipts.js";
import { lostFalReceipt, protectedLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { usageJournalSample } from "../dist/run-usage.js";
import { turnAdmission } from "../dist/runner/turn-limits.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { falJob } from "../dist/fal-gateway.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const audio = { audio_url: "https://media.example/sample.mp3" };
const whisper = "fal-ai/whisper";
const jobId = "5c0d2e3f-1a4b-4d6c-8e7f-8a9b0c1d2e3f";
const runId = "run-1";
async function protectedRun(t, maxCostUsd = 5) {
  const { store, clock, dir, file } = await storeOn(t);
  await agentWithRevision(store);
  if (maxCostUsd === null) maxCostUsd = undefined;
  const features = { turn_budget_v1: true, live_usage_v1: true };
  const launch = { turnRates: { "*": 1 }, maxCostUsd, features };
  const host_scope = { source: "example", kind: "session", id: "host", version: "001" };
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: {}, title: "Example", place: { mode: "runner" }, host_scope, turn_rates: launch.turnRates, features, ...(maxCostUsd !== undefined && { max_cost_usd: maxCostUsd }),
  } });
  const turnId = (await store.runs.launch(runId)).body.turn_id;
  const usage = store.usageSnapshots;
  const claim = await store.claim(runId, "runner", { leaseMs: 250 });
  for (const [i, source] of ["journal", "gateway", "tools", "browser_time", "compute_time"].entries()) {
    const sample = { runId, turnId, claimEpoch: claim.epoch, source, revision: i + 1, observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [] };
    assert.equal(i < 3 ? await usage.recordSource({ ...sample, unmatched: [] }) : await usage.recordTimeSample(sample), "stored");
  }
  const open = async (owner, db = store) => {
    const harness = await Harness.open(db.journal(owner), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
    t.after(() => harness.close(ctx).catch(() => {}));
    // The claim beside the store's flush, as the runner's loop hands them: each runner's bookings are its own, so a run's
    // next runner never waits for a request the one before it still has out in this process.
    const sessions = journalSessions(harness, ctx, { flush: () => db.flush(), claim: owner });
    const writer = await sessions.open(cap.TOOL_SESSION);
    const policy = turnAdmission(launch, db, owner);
    const tickets = new Map();
    const local = cap.runCap({ ...policy, pendingTickets: tickets, sessions, capUsd: () => maxCostUsd, servedBy: () => undefined,
      modelOf: () => ({ id: "example", api: "anthropic-messages", chargedBy: "a", outputCeiling: 1000, price: { input: 1500, output: 1500, cacheRead: 0, cacheWrite: 0 } }) });
    const child = await local.tools(writer);
    const ledger = protectedLedger(db, owner, launch);
    const paid = ledger.over(child);
    const snapshot = async refresh => {
      await writer.sync();
      await ledger.flush(5000);
      if (refresh) {
        clock.now += 5;
        assert.equal(await usage.recordSource(await usageJournalSample(db, runId, clock.now)), "stored");
      }
      const row = await db.settings.get(runnerLedgerKey(runId));
      return { row, child: sessionSpendOf(await writer.read()).spentUsd };
    };
    return { sessions, writer, ledger, child, paid, snapshot, policy, local, tickets, harness };
  };
  return { store, dir, file, clock, claim, open, ...await open(claim) };
}
const another = (id, holdUsd) => ({ id, name: "next", basis: "estimate", chargedBy: "example", holdUsd });
async function spend(paid, usd) {
  const step = another("step-" + usd, usd);
  await paid.admit(step);
  await paid.settle(step.id, usd);
}

for (const route of ["direct", "gateway", "open MCP", "closed MCP", "estimate"]) {
  for (const fresh of [false, true]) for (const cost of route === "estimate" ? [undefined] : [undefined, 4, 0]) {
    test(`protected ${route} keeps room safe through collection (fresh=${fresh}, cost=${cost ?? "units"})`, async t => {
      const estimate = route === "estimate";
      const model = estimate ? "minimax/h3-max/lip-sync/image-to-video" : whisper;
      const { paid, sessions, dir, snapshot } = await protectedRun(t, estimate ? 180 : 5);
      const result = cost === undefined ? {} : { usage: { cost } };
      let checked = false, sent = false, replay;
      const second = async () => {
        const pending = await snapshot(fresh);
        assert.equal(pending.child, estimate ? 172.992 : 3);
        checked = true;
        try { await spend(paid, 1.5); sent = true; } catch (error) { assert.match(error.message, /cost of a fal job is still unknown/); }
      };
      if (route.endsWith("MCP")) {
        const mcp = await setup(t, { booking: paid, runId, capUsd: 5,
          pricing: () => asText({ prices: [{ endpoint_id: model, unit_price: 0.01, unit: "compute seconds", currency: "USD" }] }),
          run: () => submittedReply(jobId, model), ends: () => waitedReply({ ...completedEntry(jobId, 0), endpoint_id: model,
            ...(cost === undefined && { billable_units: 400 }), result: { text: "ok", ...result } }) });
        const reply = await mcp.call("submit_job", { endpoint_id: model, input: audio });
        assert.ok(!reply.isError, textOf(reply));
        if (route === "closed MCP") await mcp.settleOpen();
        await second();
        replay = async () => {
          const report = await mcp.call("wait_for_jobs", { request_ids: [jobId] });
          const [job] = JSON.parse(textOf(report)).jobs;
          assert.deepEqual([job.endpoint_id, job.request_id, job.status], [model, jobId, "completed"]);
        };
        await replay();
      } else {
        const json = (body, headers) => Response.json(body, { headers });
        const fetch = async (url, init = {}) => {
          const path = String(url);
          if (path.includes("pricing")) return json({ prices: [{ endpoint_id: model, unit_price: estimate ? 0.05 : 0.01, unit: estimate ? "seconds" : "compute seconds", currency: "USD" }] });
          if (init.method === "POST") return json({ request_id: jobId });
          if (path.endsWith("/status")) {
            if (!checked) await second();
            return json({ status: "COMPLETED" });
          }
          assert.ok(path.includes(jobId));
          return json({ text: "words", ...result }, cost === undefined ? { "x-fal-billable-units": "400" } : {});
        };
        const none = async () => ({ why: "none" });
        const deps = { base: "https://queue.example", key: () => "fixture", wait: async () => {}, fetch, work: localWorkspace(dir),
          models: [model], estimate, route: route === "gateway" ? "gateway" : "direct",
          guard: { lookup: async () => { throw Error("no lookup"); }, fetchImpl: async () => new Response("", { status: 404 }) },
          lengths: { sizeFor: none, ruleFor: none, worstFor: none } };
        const call = async args => {
          const answer = await bookedIn({ call: "job", paid }, () => falJob({ model, ...args }, deps));
          assert.ok(answer.ok && answer.model === model, JSON.stringify(answer));
        };
        await call({ input: estimate ? { image_url: "https://v3b.fal.media/files/b/x/face.png", audio_url: "https://v3b.fal.media/files/b/x/voice.mp4", resolution: "1080P" } : audio });
        replay = () => call({ request_id: jobId });
      }
      assert.equal(checked, true);
      assert.equal(sent, estimate, "only the known, lowering-only estimate can admit another step");
      const expected = estimate ? 174.492 : cost ?? 4;
      const { row, child } = await snapshot(true);
      assert.equal(child, expected);
      assert.equal(row.settled, expected * 1e6);
      if (estimate) return;
      await replay();
      assert.equal((await snapshot(true)).row.settled, row.settled);
      await assert.rejects(spend(paid, 5 - expected + 0.000001));
      await spend(paid, 5 - expected);
      const end = await snapshot(true);
      assert.equal(end.row.settled, 5000000);
      assert.equal(end.child, 5);
    });
  }
}

const jobs = () => ({ requests: [
  { index: 0, submission_key: "known-key", endpoint_id: whisper, input: audio },
  { index: 1, endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x" } },
] });
const acceptedBatch = () => asText({ results: [
  { index: 0, endpoint_id: whisper, request_id: jobId, status: "submitted", submission_replayed: false },
  { index: 1, status: "unknown" },
] });

for (const phase of ["neither", "runner", "both"]) for (const refresh of (onPostgres ? [false, true] : [false, true, "ended"])) {
  test(`reclaim refuses further paid work across a split receipt write (${phase}, refresh=${refresh})`, async t => {
    const old = await protectedRun(t);
    const paused = Promise.withResolvers(), resume = Promise.withResolvers();
    const pause = async () => { await old.writer.sync(); paused.resolve(); await resume.promise; };
    const booking = old.ledger.over({ ...old.child, rememberCharge: async (...args) => {
      if (phase === "runner") await pause();
      return old.child.rememberCharge(...args);
    } });
    const first = await setup(t, { booking, runId, capUsd: 5, run: async () => {
      if (phase === "neither") await pause();
      return acceptedBatch();
    } });
    const sent = first.call("submit_jobs", jobs());
    try {
      if (phase === "both") await sent;
      else await Promise.race([paused.promise, sent.then(reply => assert.fail(textOf(reply)))]);
      await old.snapshot(false);
      old.clock.now += 251;
      const owner = await old.store.claim(runId, "successor", { leaseMs: 60000 });
      assert.ok(owner.epoch > old.claim.epoch);
      resume.resolve();
      await sent;
      await old.ledger.flush(5000);
      const { store } = await storeOn(t, { file: old.file, clock: old.clock, role: "runner" });
      const next = await old.open(owner, store);
      await next.ledger.spentUsd();
      const { row } = await next.snapshot(refresh);
      const records = await next.writer.read();
      const [request] = records.filter(r => r.kind === "runner.request" && r.data.pendingEstimate);
      const [turn] = records.filter(r => r.kind === "runner.turn" && r.data.turn === request.data.turn);
      assert.equal(turn.data.usd, null);
      assert.equal(!!turn.data.awaitingCharge, phase === "both");
      assert.equal(row.charges[request.data.ledgerId].micros, 3000000);
      assert.deepEqual(row.open, {});
      assert.equal(Object.keys(row.awaiting ?? {}).length, phase === "neither" ? 0 : 1);
      if (refresh === "ended") return await endedReceipt(t, old, owner, phase, store);
      const ask = () => next.paid.admit(another("test", 0.5));
      if (refresh === false) await headlessReceipt(t, next, phase);
      await assert.rejects(ask());
      const successor = await setup(t, { booking: next.paid, runId, capUsd: 5, run: () => assert.fail("resubmitted"),
        ends: (args, tool) => {
          if (tool === "get_submission") return asText({ request_id: jobId, status: "submitted", endpoint_id: whisper, submission_key: args.submission_key });
          assert.deepEqual(args.request_ids, [jobId]);
          return waitedReply({ ...completedEntry(jobId, 0), endpoint_id: whisper, result: { text: "ok", usage: { cost: 4 } } });
        } });
      const lookup = await successor.call("get_submission", { submission_key: "known-key" });
      const learned = JSON.parse(textOf(lookup)).request_id;
      assert.equal(learned, jobId);
      for (let i = 0; i < 2; i++) {
        const reply = await successor.call("wait_for_jobs", { request_ids: [learned] });
        assert.equal(JSON.parse(textOf(reply)).jobs[0].request_id, jobId);
        assert.equal((await next.snapshot(true)).row.settled, phase === "both" ? 4030000 : 3030000);
      }
      if (phase === "both") await spend(next.paid, 0.5);
      else await assert.rejects(ask());
    } finally { resume.resolve(); }
  });
}

// A real recovered journal and HTTP follow-up. Supply both shapes of the
// unavailable end sample explicitly so the two API branches are independent.
async function endedReceipt(t, old, owner, phase, store) {
  const { serve } = await import("./support.mjs");
  await store.runs.update(owner, { state: "ended", summary: "Done." });
  const before = await store.runs.get(runId);
  await old.store.close();
  const server = await serve(t, { data: old.dir, runner: false });
  try {
    const head = await store.usageSnapshots.head(runId);
    const body = { content: "Continue.", expect_mode: "follow_up", expected_turn_id: head.turnId,
      follow_up_after: before.epoch + "." + before.endedAt };
    for (const gateway of [false, true]) {
      const sample = { runId, claimEpoch: before.epoch, turnId: head.turnId, source: "journal", revision: (await store.usageSnapshots.head(runId)).sequence + 1,
        observedThrough: "2100-01-01T00:00:00.000Z", complete: false, unmatched: [],
        lines: [{ sourceLineId: "fal", turnId: head.turnId, meter: "tools", model: null, provider: "fal", charged_by: "fal",
          unit: "call", basis: "unpriced", attempt: 1, billable: true, on_model_key: gateway, quantity: "1", providerMicros: null }] };
      assert.equal(await store.usageSnapshots.recordSource(sample), "stored");
      const prior = await store.usageSnapshots.head(runId);
      for (const key of ["same", "same", "fresh"]) {
        const response = await server.api("POST", "/runs/" + runId + "/messages", body, { "idempotency-key": key + gateway });
        const error = response.body.error;
        const lost = phase !== "both";
        assert.equal(response.status, lost || gateway ? 409 : 503, JSON.stringify(response.body));
        assert.equal(error.retryable, !lost && !gateway);
        if (lost) {
          assert.equal(error.code, "not_continuable");
          assert.equal(error.details.reason, "fal_receipt_lost");
          assert.equal(error.message, "This run ended before the cost of a fal job could be confirmed. Start a new run to continue.");
          assert.equal(response.headers.get("retry-after"), null);
          assert.deepEqual(error.next_action, { type: "request", method: "POST", path: "/agents/agent-1/runs", caller_supplies: ["input", "Idempotency-Key"] });
        } else {
          assert.match(error.message, gateway ? /wait for the cost/ : /Retry with the same key/);
        }
        assert.deepEqual(await store.runs.get(runId), before);
        assert.deepEqual(await store.usageSnapshots.head(runId), prior);
      }
    }
  } finally { await server.stop(); }
}

for (const pauseAt of ["send", "remember"]) test(`the first job blocks another send during ${pauseAt} and collection restores exact room`, async t => {
  const run = await protectedRun(t);
  const resume = Promise.withResolvers(), waiting = Promise.withResolvers();
  const pause = async () => { waiting.resolve(); await resume.promise; };
  const booking = run.ledger.over({ ...run.child, rememberCharge: async (...args) => {
    if (pauseAt === "remember") await pause();
    return run.child.rememberCharge(...args);
  } });
  const mcp = await setup(t, { booking, capUsd: 5, runId, run: async () => {
    if (pauseAt === "send") await pause();
    return submittedReply(jobId, whisper);
  }, ends: () => waitedReply({ ...completedEntry(jobId, 0), endpoint_id: whisper, result: { usage: { cost: 4 } } }) });
  const sent = mcp.call("submit_job", unknownJob);
  try {
    await Promise.race([waiting.promise, sent.then(reply => assert.fail(textOf(reply)))]);
    const { row } = await run.snapshot(false);
    const [step] = Object.values(row.open);
    assert.equal(step.usd, 3000000);
    assert.equal(!!step.receipt, pauseAt === "remember");
    await assert.rejects(spend(run.paid, 1.5), /still unknown/);
    const other = await setup(t, { booking, runId, capUsd: 5, run: () => assert.fail("batch escaped") });
    await other.call("submit_jobs", jobs());
    assert.equal(other.received("submit_jobs"), 0);
    assert.deepEqual((await run.snapshot(false)).row, row);
  } finally { resume.resolve(); }
  assert.equal((await sent).isError ?? false, false);
  await assert.rejects(spend(run.paid, 1.5), /still unknown/);
  for (let i = 0; i < 2; i++) await mcp.call("wait_for_jobs", { request_ids: [jobId] });
  const collected = await run.snapshot(true);
  assert.equal(collected.row.settled, 4000000);
  assert.equal(collected.child, 4);
  await spend(run.paid, 1);
  assert.equal((await run.snapshot(true)).row.settled, 5000000);
});

for (const server of ["fal", "images"]) for (const omitCallId of [true, false]) test(`only one batch owns its members and a confirmed duplicate settles just its own step (server=${server}, omitCallId=${omitCallId})`, async t => {
  const run = await protectedRun(t, 20);
  const pause = Promise.withResolvers(), resume = Promise.withResolvers();
  const mcp = await setup(t, { server, booking: run.paid, omitCallId, runId, capUsd: 20, run: async ({ requests }) => {
    assert.deepEqual(requests.map(j => j.index), [0, 1]);
    pause.resolve();
    await resume.promise;
    return asText({ results: [1, 0].map(index => ({ index, endpoint_id: whisper, request_id: jobId,
      status: "submitted", submission_replayed: index === 1 })) });
  }, ends: () => waitedReply({ ...completedEntry(jobId, 0), endpoint_id: whisper, result: { usage: { cost: 4 } } }) });
  const args = { requests: [0, 1].map(index => ({ ...unknownJob, index })) };
  const sent = mcp.call("submit_jobs", args);
  try {
    await Promise.race([pause.promise, sent.then(reply => assert.fail(textOf(reply)))]);
    const before = await run.snapshot(false);
    assert.equal(Object.keys(before.row.open).length, 2);
    const other = await setup(t, { server, booking: run.paid, omitCallId, runId, capUsd: 20 });
    await other.call("submit_jobs", args);
    assert.equal(other.received("submit_jobs"), 0);
    await assert.rejects(spend(run.paid, 1), /still unknown/);
    assert.deepEqual((await run.snapshot(false)).row, before.row);
  } finally { resume.resolve(); }
  await sent;
  assert.equal(mcp.received("submit_jobs"), 1);
  const turns = async () => (await run.writer.read()).filter(r => r.kind === "runner.turn" && !r.data.givenBack).map(r => r.data.usd);
  assert.deepEqual(await turns(), [0]);
  await assert.rejects(spend(run.paid, 1), /still unknown/);
  for (let i = 0; i < 2; i++) {
    await mcp.call("wait_for_jobs", { request_ids: [jobId] });
    assert.deepEqual(await turns(), [0, 4]);
    assert.equal((await run.snapshot(false)).row.settled, 4000000);
  }
});

for (const server of ["fal", "images"]) test(`a keyless outcome keeps the priced member at its hold and the unpriced member unknown (${server})`, async t => {
  const run = await protectedRun(t, 8);
  const mcp = await setup(t, { server, booking: run.paid, runId, capUsd: 8,
    run: () => asText({ results: [0, 1].map(index => ({ index, status: "unknown" })) }) });
  await mcp.call("submit_jobs", { requests: [smallJob, unknownJob].map((job, index) => ({ ...job, index })) });
  await mcp.settleOpen();
  const turns = (await run.writer.read()).filter(r => r.kind === "runner.turn" && !r.data.givenBack);
  assert.deepEqual(turns.map(r => r.data.usd), [0.03, null]);
  assert.equal((await run.snapshot(false)).row.settled, 3030000);
  await assert.rejects(spend(run.paid, 1));
});

// The competing writer changes only the journal. An unchanged runner row
// alone cannot authorize the charge, even on the first take.
import { client, onPostgres, postgresOnly, schemaOf } from "./store-target.mjs";
import { until } from "./runner-support.mjs";

for (const first of [false, true]) {
  test(`a committed tail fences a reservation on a different handle (insert=${first})`, async t => {
    const run = await protectedRun(t);
    const { store: other } = await storeOn(t, { file: run.file, clock: run.clock, role: "runner" });
    if (!first) await run.ledger.spentUsd();
    const key = runnerLedgerKey(runId);
    const was = await other.settings.get(key);
    assert.equal(was === undefined, first);
    const [journalNextSeq] = await other.runs.timelineActivity(runId);
    const claim = { ...run.claim, journalNextSeq };
    const save = at => first ? other.settings.putIfAbsent(key, { epoch: 1 }, undefined, at)
      : other.settings.replaceIf(key, was, { ...was, settled: 1 }, at);
    await run.writer.append([{ kind: "runner.pending", data: { turn: 2, awaitingCharge: { key: "late" } } }]);
    await run.writer.sync();
    await assert.rejects(save(claim), /journal changed/);
    assert.deepEqual(await other.settings.get(key), was);
    const [next] = await other.runs.timelineActivity(runId);
    assert.ok(next > journalNextSeq);
    assert.ok(await save({ ...claim, journalNextSeq: next }));
  });

  test(`a reservation waiting for journal serialization rechecks lease expiry (insert=${first})`, postgresOnly(), async t => {
    const run = await protectedRun(t);
    if (!first) await run.ledger.spentUsd();
    const key = runnerLedgerKey(runId);
    const before = await run.store.settings.get(key);
    const [journalNextSeq] = await run.store.runs.timelineActivity(runId);
    const claim = { ...run.claim, journalNextSeq };
    const schema = schemaOf(run.file), blocker = await client(schema);
    try {
      await blocker.query("BEGIN");
      const { rows: [{ pid }] } = await blocker.query("SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtext($1), hashtext($2))", [schema, "journal:" + runId]);
      const write = first ? run.store.settings.putIfAbsent(key, { epoch: 1 }, undefined, claim)
        : run.store.settings.replaceIf(key, before, { ...before, settled: 1 }, claim);
      write.catch(() => {});
      await until(async () => (await blocker.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount, "admission waiting behind the journal key");
      run.clock.now += 251;
      await blocker.query("COMMIT");
      await assert.rejects(write, error => error.constructor.name === "Fenced");
      assert.deepEqual(await run.store.settings.get(key), before);
    } finally { await blocker.end(); }
  });
}

async function competingReceipt(run) {
  await run.writer.append([
    { kind: "runner.request", data: { turn: 100, paid: true, charged_by: "fal", ledgerId: "other", pendingEstimate: true } },
    { kind: "runner.pending", data: { turn: 100, awaitingCharge: { key: "other" } } },
  ]);
  await run.writer.sync();
}

// Append through the real journal after a scan and before the settings CAS.
// Count whole scans separately from reads of only the newly committed tail.
function onAdmission(t, run, inject) {
  const counts = { attempts: 0, scans: 0 };
  const { settings } = run.store;
  const replace = settings.replaceIf.bind(settings), read = run.store.readJournal.bind(run.store);
  t.mock.method(run.store, "readJournal", (...args) => {
    const journal = read(...args);
    const scan = journal.scanConversations.bind(journal);
    t.mock.method(journal, "scanConversations", (...a) => { counts.scans++; return scan(...a); });
    return journal;
  });
  t.mock.method(settings, "replaceIf", async (...args) => {
    if (args[3]?.journalNextSeq !== undefined) await inject(++counts.attempts);
    return replace(...args);
  });
  return counts;
}

async function appendTail(run, kind = "mirror", data = {}) {
  await run.writer.append([{ kind, data }]);
  await run.writer.sync();
}

for (const priced of [false, true]) test(`a mirror tail permits one take without rescanning history (priced=${priced})`, async t => {
  const run = await protectedRun(t);
  if (priced) await pricedFirst(run.paid);
  const counts = onAdmission(t, run, n => n <= 4 && appendTail(run));
  let sent = 0;
  const answer = await paidStep(run.ledger.over(), "step", { name: "next", holdUsd: 1, basis: "estimate", by: "example" },
    async () => ++sent, () => 1);
  assert.deepEqual(answer, { result: 1 });
  assert.equal(sent, 1);
  assert.deepEqual(counts, { attempts: 5, scans: 1 });
  assert.equal((await run.snapshot(false)).row.settled, priced ? 1250000 : 1000000);
});

for (const cause of ["first receipt", "duplicate id", "second start", "second turn"]) {
  test(`a competing journal tail forces a full check on a ${cause}`, async t => {
    const run = await protectedRun(t);
    if (cause !== "first receipt") await pricedFirst(run.paid);
    const start = (await run.writer.read()).find(e => e.kind === "runner.request");
    assert.equal(!!start, cause !== "first receipt");
    const counts = onAdmission(t, run, async n => {
      if (n !== 1) return;
      if (!start) return competingReceipt(run);
      if (cause === "duplicate id") return appendTail(run, "runner.request", { turn: 101, ledgerId: start.data.ledgerId });
      return appendTail(run, cause === "second start" ? "runner.request" : "runner.turn", { turn: start.data.turn });
    });
    await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
    assert.deepEqual(counts, { attempts: 1, scans: 2 });
    const after = await run.snapshot(false);
    assert.deepEqual(after.row.open, {});
    assert.equal(after.row.settled, start ? 250000 : 0);
    await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
  });
}

for (const kind of ["runner.pending", "runner.charge"]) test(`a fal ${kind} tail rechecks the matching paid turn`, async t => {
  const run = await protectedRun(t);
  await pricedFirst(run.paid);
  const { turn } = (await run.writer.read()).find(e => e.kind === "runner.request").data;
  const counts = onAdmission(t, run, n => n === 1 && appendTail(run, kind, kind === "runner.pending"
    ? { turn, awaitingCharge: { key: "priced" } } : { turn, key: "priced", usd: 0.1 }));
  // A child-only correction no longer matches the original runner ceiling.
  if (kind === "runner.charge") await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
  else await spend(run.ledger.over(), 1);
  assert.deepEqual(counts, { attempts: kind === "runner.charge" ? 1 : 2, scans: 2 });
});

for (const fault of ["lost answer", "changed ledger", "expired claim"]) {
  test(`an admission write is never retried after a failure (${fault})`, async t => {
    const run = await protectedRun(t);
    const { settings } = run.store;
    const replace = settings.replaceIf.bind(settings);
    let attempts = 0;
    t.mock.method(settings, "replaceIf", async (key, before, next, claim) => {
      if (claim?.journalNextSeq === undefined) return replace(key, before, next, claim);
      attempts++;
      if (fault === "expired claim") {
        await appendTail(run);
        run.clock.now += 251;
      }
      if (fault === "changed ledger") assert.ok(await replace(key, before, { ...before, settled: 9 }, run.claim));
      const result = await replace(key, before, next, claim);
      if (fault === "lost answer") throw new Error("The journal changed during admission.");
      return result;
    });
    await assert.rejects(spend(run.ledger.over(), 1), /its booking could not be kept/);
    assert.equal(attempts, 1);
    const saved = await settings.get(runnerLedgerKey(runId));
    assert.equal(Object.keys(saved.open).length, fault === "lost answer" ? 1 : 0);
    assert.equal(saved.settled, fault === "changed ledger" ? 9 : 0);
  });
}

test("a continuously moving journal tail refuses the fifth attempt without a hold", async t => {
  const run = await protectedRun(t);
  const counts = onAdmission(t, run, () => appendTail(run));
  await assert.rejects(spend(run.ledger.over(), 1), { forGood: false, message: /Nothing was sent\.$/ });
  assert.deepEqual(counts, { attempts: 5, scans: 1 });
  const { row } = await run.snapshot(false);
  assert.deepEqual(row.open, {});
  assert.equal(row.settled, 0);
});

for (const conflict of [false, true]) test(`a binding tail never repeats child admission or strands a hold (settle throws=${conflict})`, async t => {
  const run = await protectedRun(t);
  let admitted = 0;
  const paid = run.ledger.over({ ...run.child,
    async admit(request) { admitted++; return run.child.admit(request); },
    async settle(...args) {
      if (conflict) throw new Error("child unavailable");
      return run.child.settle(...args);
    },
  });
  const counts = onAdmission(t, run, n => n === 2 && (conflict ? competingReceipt(run) : appendTail(run)));
  let sent = 0;
  const answer = await paidStep(paid, "step", { name: "first", holdUsd: 1, basis: "estimate", by: "fal" },
    async () => ++sent, () => 1);
  if (conflict) assert.match(answer.refused, /child unavailable/);
  else assert.deepEqual(answer, { result: 1 });
  assert.equal(sent, conflict ? 0 : 1);
  assert.equal(admitted, 1);
  assert.deepEqual(counts, conflict ? { attempts: 2, scans: 3 } : { attempts: 3, scans: 2 });
  const { row } = await run.snapshot(false);
  assert.deepEqual(row.open, {});
  assert.equal(row.settled, conflict ? 0 : 1000000);
});

for (const failure of ["once", "twice", "lost reply", "expired"]) test(`a refused binding retries only the unsent child give-back (${failure})`, async t => {
  const run = await protectedRun(t);
  const writes = [];
  const paid = run.ledger.over({ ...run.child, async settle(...args) {
    writes.push(args);
    if (writes.length === 1) {
      if (failure === "lost reply") await run.child.settle(...args);
      if (failure === "expired") run.clock.now += 251;
      throw new Error("child unavailable");
    }
    if (failure === "twice") throw new Error("child unavailable");
    return run.child.settle(...args);
  } });
  // Exhaust the binding fence with unrelated traffic, without leaving
  // another receipt that would independently block the next admission.
  const counts = onAdmission(t, run, n => n > 1 && n <= 6 && appendTail(run));
  let sends = 0;
  const result = await paidStep(paid, "step", { name: "first", holdUsd: 1, basis: "estimate", by: "fal" },
    async () => ++sends, () => 1);
  assert.equal(sends, 0);
  assert.equal(counts.attempts, 6);
  assert.ok(result.refused);
  assert.deepEqual(writes[0].slice(1), [0, { givenBack: true }]);
  if (failure === "expired") {
    assert.equal(writes.length, 1);
    assert.match(result.refused, /child unavailable/);
    assert.equal(await run.store.runs.heldAt(runId), undefined);
    return;
  }
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
  const { row, child } = await run.snapshot(false);
  assert.deepEqual(row.open, {});
  assert.equal(row.settled, 0);
  assert.equal(child, failure === "twice" ? 1 : 0);
  if (failure !== "twice") {
    if (failure === "once") assert.match(result.refused, /Nothing was sent/);
    const turns = (await run.writer.read()).filter(e => e.kind === "runner.turn");
    assert.deepEqual(turns.map(e => [e.data.usd, e.data.givenBack]), [[0, true]]);
    await spend(run.paid, 1);
    assert.equal((await run.snapshot(false)).row.settled, 1000000);
  } else {
    assert.match(result.refused, /child unavailable/);
    await assert.rejects(spend(run.paid, 1), /still unknown/);
  }
});

for (const before of [true, false]) test(`a receipt arriving between parent take and dispatch blocks the send (before child=${before})`, async t => {
  const run = await protectedRun(t);
  const booking = run.ledger.over({ ...run.child, admit: async request => {
    if (before) await competingReceipt(run);
    const result = await run.child.admit(request);
    if (!before) await competingReceipt(run);
    return result;
  } });
  await assert.rejects(spend(booking, 1), before ? /what the run has spent is unknown/ : /still unknown/);
  const after = await run.snapshot(false);
  assert.equal(after.row.settled, 0);
  assert.deepEqual(after.row.open, {});
  assert.equal(after.child, null);
  if (before) return; // The child refused before opening its own step.
  assert.equal((await run.writer.read()).find(e => e.kind === "runner.turn").data.givenBack, true);
});

for (const [prior, fail] of [[0, false], [2, false], [2, true]]) {
  test(`a competitor after ${prior} batch members prevents every send (return failure=${fail})`, async t => {
    const run = await protectedRun(t, 20);
    const opened = [], returned = [];
    const booking = { ...run.paid, admit: async request => {
      if (!request.hold && opened.length === prior) await competingReceipt(run);
      const result = await run.paid.admit(request);
      if (!request.hold) opened.push(request.id);
      return result;
    }, settle: async (id, usd, options) => {
      if (opened.includes(id)) {
        assert.ok(options.givenBack);
        returned.push(id);
        if (fail && id === opened[0]) throw Error("write failed");
      }
      return run.paid.settle(id, usd, options);
    } };
    const mcp = await setup(t, { booking, runId, capUsd: 20 });
    const reply = await mcp.call("submit_jobs", { requests: [0, 1, 2].map(index => ({ ...unknownJob, index })) });
    assert.match(textOf(reply), /not sent|Nothing was sent/);
    assert.equal(mcp.received("submit_jobs"), 0);
    assert.equal(opened.length, prior);
    assert.deepEqual(returned, fail ? [opened[0], ...opened] : opened);
    const { row } = await run.snapshot(false);
    assert.deepEqual(Object.keys(row.open), fail ? [opened[0]] : []);
    assert.equal(row.settled, 0);
    await assert.rejects(spend(run.paid, 1), /still unknown/);
  });
}

async function headlessReceipt(t, next, phase) {
  const { capRun, rootEntries, SONNET } = await import("./adapter-pi-cap-support.mjs");
  const { closeOpenSessions } = await import("./conformance-pi-adapter.mjs");
  const { turnPolicy } = await import("../dist/runner/turn-limits.js");
  const before = await next.snapshot(false);
  const { row, sent, store } = await capRun(t, {
    script: [{ say: "never sent" }],
    cap: turnPolicy({ features: { turn_budget_v1: true }, maxCostUsd: 5 }, {}),
    runCap: { ...next.policy, modelOf: () => SONNET, capUsd: () => 5 },
  });
  t.after(closeOpenSessions);
  assert.equal(sent.length, 0);
  if (phase === "both") {
    assert.equal(row.state, "parked", row.summary);
    assert.match(row.summary, /usage refreshes/);
  } else {
    assert.equal(row.state, "failed", row.summary);
    assert.equal(row.summary, "This run can’t confirm the cost of a fal job. Start a new run to continue.");
    const [end] = await rootEntries(store, "agentrun.end");
    assert.equal(end.cause, "platform");
    assert.deepEqual(await rootEntries(store, "agentrun.budget"), []);
  }
  assert.deepEqual(await next.snapshot(false), before);
}

for (const capUsd of [10, null]) test(`a lost model answer alone leaves room but a collectible job still blocks it (cap=${capUsd})`, async t => {
  const { modelPortFor } = await import("@parcha/agentrun-kernel");
  const run = await protectedRun(t, capUsd);
  const root = await run.sessions.open("root");
  const port = await modelPortFor(root, { ...run.policy, key: "root", beforeRequest: run.local.before });
  const ticket = await port.models.beforeRequest({ key: "root", label: "example", model: "example", turn: 1, maxTurns: null,
    spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 1000, outputTokensLeast: 1000 });
  await port.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket, { end: "lost", label: "gateway_timeout" });
  assert.equal((await run.snapshot(true)).row.settled, 3000000);
  await spend(run.paid, 1.5);
  assert.equal((await run.snapshot(false)).row.settled, 4500000);
  const mcp = await setup(t, { booking: run.paid, runId, capUsd, run: () => submittedReply(jobId, whisper),
    ends: () => waitedReply({ ...completedEntry(jobId, 0), endpoint_id: whisper, result: { usage: { cost: 4 } } }) });
  const reply = await mcp.call("submit_job", unknownJob);
  assert.ok(!reply.isError, textOf(reply));
  await assert.rejects(spend(run.paid, 1), /still unknown/);
  // Time already owed is booked, and the same ref can be delivered again.
  const meter = run.ledger.over();
  const owed = { ...another("owed", 0.25), owed: true, ref: "owed", tool: "compute" };
  await assert.doesNotReject(meter.admit(owed));
  await meter.settle(owed.id, 0.25);
  assert.equal((await meter.admit(owed)).booked, true);
  await mcp.call("wait_for_jobs", { request_ids: [jobId] });
  assert.equal((await run.snapshot(true)).row.settled, 8750000);
  await spend(run.paid, 1);
  assert.equal((await run.snapshot(false)).row.settled, 9750000);
});

for (const live of [false, true]) test(`ordinary paid tools keep their existing pending policy (live=${live})`, async t => {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, features: live ? { live_usage_v1: true } : {} } });
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const policy = turnAdmission({ features: live ? { live_usage_v1: true } : {} }, store, claim);
  assert.equal(policy.turnBudget, undefined);
  const sessions = memorySessionStore();
  const tools = await cap.runCap({ ...policy, sessions, capUsd: () => 5, modelOf: () => undefined }).tools(await sessions.open(cap.TOOL_SESSION));
  const ledger = runnerLedger(store, claim, 5);
  const paid = ledger.over(tools);
  await paid.admit({ ...another("job", 3), chargedBy: "fal", pending: true });
  await paid.settle("job", null, { awaitingCharge: { key: "awaited", limitUsd: 3 } });
  await spend(paid, 1.5);
  assert.equal(await ledger.spentUsd(), 4.5);
});

for (const amount of [0, 4]) test(`a confirmed correction restores room after a lost reply (cost=${amount})`, async t => {
  const run = await protectedRun(t);
  await run.paid.admit({ ...another("job", 3), chargedBy: "fal" });
  await run.paid.settle("job", null, { awaitingCharge: { key: "receipt" } });
  const lost = run.ledger.over({ amend: async (...args) => {
    await run.child.amend(...args);
    throw Error("lost reply");
  } });
  await assert.rejects(lost.amend("receipt", () => amount), /lost reply/);
  const { row } = await run.snapshot(false);
  assert.equal(row.awaiting.receipt.reported, amount);
  await assert.rejects(spend(run.paid, 1), /still unknown/);
  await run.paid.amend("receipt", () => assert.fail("repriced"));
  const confirmed = await run.snapshot(true);
  assert.deepEqual(confirmed.row.awaiting, {});
  assert.equal(confirmed.row.mismatches, undefined);
  assert.equal(confirmed.row.settled, amount * 1e6);
  await spend(run.paid, 5 - amount);
  assert.equal((await run.snapshot(true)).row.settled, 5000000);
});

test("a fal reservation blocks an independent step even before the child records the request", async t => {
  const run = await protectedRun(t);
  let checked = false;
  const booking = run.ledger.over({ ...run.child, admit: async request => {
    const { row } = await run.snapshot(false);
    assert.equal(Object.keys(row.open).length, 1);
    await assert.rejects(spend(run.paid, 1), /still unknown/);
    assert.deepEqual((await run.snapshot(false)).row, row);
    checked = true;
    return run.child.admit(request);
  } });
  await booking.admit({ ...another("first", 3), chargedBy: "fal" });
  assert.equal(checked, true);
  await booking.settle("first", 4);
  await spend(run.paid, 1);
});

for (const provider of ["fal", "example"]) test(`only fal blocks a new step on reclaim before the child journals its booking (provider=${provider})`, async t => {
  const old = await protectedRun(t);
  const paused = Promise.withResolvers(), resume = Promise.withResolvers();
  const booking = old.ledger.over({ ...old.child, admit: async request => {
    paused.resolve(request.ledgerId);
    await resume.promise;
    throw new Error("handoff interrupted");
  } });
  const flight = booking.admit({ ...another("handoff", 3), chargedBy: provider });
  try {
    const id = await Promise.race([paused.promise, flight.then(() => assert.fail("child admission never reached"))]);
    assert.equal((await old.writer.read()).some(e => e.kind === "runner.request"), false);
    old.clock.now += 251;
    const owner = await old.store.claim(runId, "successor", { leaseMs: 60000 });
    assert.ok(owner.epoch > old.claim.epoch);
    const { store } = await storeOn(t, { file: old.file, clock: old.clock, role: "runner" });
    const next = await old.open(owner, store);
    assert.equal(await next.ledger.spentUsd(), 3);
    const { row } = await next.snapshot(false);
    assert.equal(row.charges[id].micros, 3000000);
    if (provider === "fal") await assert.rejects(spend(next.paid, 1), /still unknown/);
    else await spend(next.paid, 1);
  } finally {
    resume.resolve();
    await assert.rejects(flight);
  }
});

test("a missing key without a handoff never proves permanent receipt loss", async t => {
  const run = await protectedRun(t);
  await run.paid.admit({ ...another("live", 3), chargedBy: "fal", pending: true, pendingEstimate: true, tool: "fal.submit_jobs" });
  await run.paid.settle("live", null);
  const before = await run.snapshot(false);
  const request = (await run.writer.read()).find(r => r.kind === "runner.request").data;
  assert.equal(request.pendingEstimate, true);
  assert.equal(before.row.charges[request.ledgerId].micros, 3000000);
  await assert.rejects(spend(run.paid, 1), /still unknown/);
  assert.deepEqual(await run.snapshot(false), before);
});

for (const closed of [true, false]) test(`a collected receipt survives handoff and a replay cannot spend it twice (closed=${closed})`, async t => {
  const old = await protectedRun(t);
  const first = await setup(t, { booking: old.paid, runId, capUsd: 5, run: () => submittedReply(jobId, whisper) });
  const submitted = await first.call("submit_job", unknownJob);
  assert.ok(!submitted.isError, textOf(submitted));
  if (closed) await first.settleOpen();
  await old.snapshot(false);
  old.clock.now += 251;
  const owner = await old.store.claim(runId, "new", { leaseMs: 60000 });
  const { store } = await storeOn(t, { file: old.file, clock: old.clock, role: "runner" });
  const next = await old.open(owner, store);
  await assert.rejects(spend(next.paid, 1), /still unknown/);
  const mcp = await setup(t, { booking: next.paid, runId, capUsd: 5, ends: () => waitedReply({
    ...completedEntry(jobId, 0), endpoint_id: whisper, result: { text: "ok", usage: { cost: 4 } },
  }) });
  for (let i = 0; i < 2; i++) {
    const reply = await mcp.call("wait_for_jobs", { request_ids: [jobId] });
    assert.equal(JSON.parse(textOf(reply)).jobs[0].request_id, jobId);
    const { row, child } = await next.snapshot(true);
    assert.equal(row.settled, 4000000);
    assert.equal(child, 4);
  }
  await spend(next.paid, 1);
});

for (const closed of [true, false]) test(`a protected run's priced job never blocks its next paid call and is lowered once after handoff (closed=${closed})`, async t => {
  const old = await protectedRun(t);
  const first = await setup(t, { booking: old.paid, runId, capUsd: 5, run: () => submittedReply(jobId) });
  const submitted = await first.call("submit_job", NANO_JOB);
  assert.ok(!submitted.isError, textOf(submitted));
  if (closed) {
    await first.settleOpen();
    await spend(old.paid, 0.5);
  }
  await old.snapshot(false);
  old.clock.now += 251;
  const owner = await old.store.claim(runId, "new", { leaseMs: 60000 });
  const { store } = await storeOn(t, { file: old.file, clock: old.clock, role: "runner" });
  const next = await old.open(owner, store);
  await spend(next.paid, 1);
  const before = closed ? 1.5 : 1;
  assert.equal((await next.snapshot(true)).row.settled, Math.round((before + 0.3) * 1e6));
  const mcp = await setup(t, { booking: next.paid, runId, capUsd: 5, ends: () => waitedReply(completedEntry(jobId, 1)) });
  for (let i = 0; i < 2; i++) {
    await mcp.call("wait_for_jobs", { request_ids: [jobId] });
    const { row, child } = await next.snapshot(true);
    assert.equal(row.settled, Math.round((before + 0.15) * 1e6));
    near(child, before + 0.15, "the run's own ledger");
  }
  await spend(next.paid, 0.25);
});

test("a limit on an unresolved job is not a confirmed charge ceiling", async t => {
  const run = await protectedRun(t);
  await run.paid.admit({ ...another("job", 3), chargedBy: "fal" });
  await run.paid.settle("job", null, { awaitingCharge: { key: "job", limitUsd: 3 } });
  await assert.rejects(spend(run.paid, 1.5), /still unknown/);
  await run.paid.amend("job", () => 4);
  await spend(run.paid, 1);
  assert.equal((await run.snapshot(true)).row.settled, 5000000);
});

test("a confirmed ceiling can be lowered once while independent work proceeds", async t => {
  const run = await protectedRun(t);
  await run.paid.admit({ ...another("priced", 3), chargedBy: "fal" });
  await run.paid.settle("priced", 3, { awaitingCharge: { key: "priced", ceilingUsd: 3 } });
  const { row } = await run.snapshot(false);
  const id = row.awaiting.priced.ledgerId;
  assert.ok(id);
  assert.equal(row.charges[id].amendRate, undefined);
  const turn = (await run.writer.read()).find(e => e.kind === "runner.turn");
  assert.equal(turn.data.awaitingCharge.key, "priced");
  assert.equal(turn.data.reservationId, undefined);
  await spend(run.paid, 1);
  await run.paid.amend("priced", () => 2);
  await run.paid.amend("priced", () => assert.fail("priced twice"));
  assert.equal((await run.snapshot(true)).row.settled, 3000000);
  await spend(run.paid, 2);
  assert.equal((await run.snapshot(true)).child, 5);
});

async function pricedFirst(paid) {
  await paid.admit({ ...another("priced", 0.25), chargedBy: "fal" });
  await paid.settle("priced", 0.25, { awaitingCharge: { key: "priced", ceilingUsd: 0.25 } });
}

test("a full kernel fal ceiling permits work before and after a synced lowering", async t => {
  const run = await protectedRun(t);
  await pricedFirst(run.child);
  const original = await run.snapshot(false);
  assert.equal(original.row.awaiting, undefined);
  assert.equal(original.row.settled, 250000);
  await spend(run.paid, 1);
  assert.equal(await run.child.amend("priced", () => 0.1), 0.1);
  await spend(run.paid, 2);
  const after = await run.snapshot(true);
  assert.equal(after.row.settled, 3100000);
  assert.equal(after.child, 3.1);
  assert.equal(after.row.charges[Object.keys(original.row.charges)[0]].corrected, true);
});

// A charge above its hold that only the job's failure lowers: it is known at its highest, so the next paid step goes on.
for (const side of ["paid", "child"]) for (const failed of [false, true]) {
  test(`a known charge above its hold never holds back the next paid step (${side}, failed=${failed})`, async t => {
    const run = await protectedRun(t);
    const ledger = run[side];
    await ledger.admit({ ...another("known", 0.25), chargedBy: "fal" });
    await ledger.settle("known", 0.4, { awaitingCharge: { key: "known", ceilingUsd: 0.4, failedOnly: true } });
    await spend(run.paid, 1);
    if (failed) {
      await ledger.amend("known", (_unit, _receipt, ceiling) => Math.min(0.1, ceiling));
      await ledger.amend("known", () => assert.fail("lowered twice"));
    }
    await spend(run.paid, 2);
    const after = await run.snapshot(true);
    assert.equal(after.row.settled, failed ? 3100000 : 3400000);
    assert.equal(after.child, failed ? 3.1 : 3.4);
  });
}

test("beside a known charge, an unknown one still holds back the next paid step", async t => {
  const run = await protectedRun(t);
  await run.paid.admit({ ...another("known", 0.25), chargedBy: "fal" });
  await run.paid.settle("known", 0.4, { awaitingCharge: { key: "known", ceilingUsd: 0.4, failedOnly: true } });
  await run.paid.admit({ ...another("job", 1), chargedBy: "fal" });
  await run.paid.settle("job", null, { awaitingCharge: { key: "job" } });
  await assert.rejects(spend(run.paid, 1), /still unknown/);
  await run.paid.amend("job", () => 0.5);
  await spend(run.paid, 1);
});

test("a store with no journal waits for an unknown charge alone", async () => {
  const awaiting = (receipt) => receiptBarrier({}, "run", { open: {}, awaiting: { job: { fal: true, ...receipt } } }, new Set(), () => false);
  await assert.doesNotReject(awaiting({ ceilingUsd: 0.4, failedOnly: true }));
  await assert.rejects(awaiting({ ceilingUsd: 0.4 }), /still unknown/);
  await assert.rejects(awaiting({}), /still unknown/);
});

for (const state of ["original", "lowered", "wrong owner", "missing boundary", "ambiguous boundary", "missing attempt", "equal starts", "split start", "split end"]) {
  test(`a kernel fal ceiling must belong to the original turn on both sides of a follow-up (${state})`, async t => {
    const run = await protectedRun(t);
    const { store } = run;
    await pricedFirst(run.child);
    const lowered = state === "lowered";
    if (lowered) await run.child.amend("priced", () => 0.1);
    const { child, row } = await run.snapshot(false);
    await store.runs.update(run.claim, { state: "ended", summary: "Done.", costUsd: child });
    const { epoch, endedAt } = await store.runs.get(runId);
    await run.snapshot(true);
    const answer = { status: 202, body: {} };
    await store.runs.reopen(runId, { kind: "steer", body: { content: "Continue." } }, {
      epoch, endedAt, receipt: { scope: "turn." + runId, key: "more", fingerprint: "more", lifetimeMs: null, answer },
      turn: { expectedTurnId: row.turn.id, acknowledge: () => answer },
    });
    const owner = await store.claim(runId, "second", { leaseMs: 60000 });
    const next = await run.open(owner);
    const [a, b] = await store.usageSnapshots.turns(runId);
    assert.equal(a.turnId, row.turn.id);
    assert.equal(b.afterEpoch, run.claim.epoch);
    // Supply damaged evidence only after a real turn transition. Even a
    // booking that agrees with the current turn may have the wrong owner.
    if (state === "wrong owner" || state === "split start") {
      const changed = structuredClone(row);
      changed.turn.id = b.turnId;
      Object.values(changed.charges)[0].turnId = b.turnId;
      await store.settings.replaceIf(runnerLedgerKey(runId), row, changed, owner);
    }
    if (state === "missing attempt") t.mock.method(store.runAttempts, "forRun", async () => []);
    if (state === "missing boundary") t.mock.method(store.usageSnapshots, "turns", async () => [b]);
    if (state === "ambiguous boundary") t.mock.method(store.usageSnapshots, "turns", async () => [{ ...a, turnId: "other" }, a, b]);
    if (state === "equal starts") {
      const [first, second] = await store.runAttempts.forRun(runId);
      t.mock.method(store.runAttempts, "forRun", async () => [first, { ...second, journalFrom: first.journalFrom }]);
    }
    if (state.startsWith("split")) {
      const [first, second] = await store.runAttempts.forRun(runId);
      const { journalEntries } = await import("../dist/runner/journal-reader.js");
      const entries = await journalEntries(store.readJournal(runId), ctx);
      const end = entries.find(e => e.kind === "runner.turn");
      t.mock.method(store.runAttempts, "forRun", async () => [first, { ...second, journalFrom: Number(end.id) }]);
    }
    if (state !== "original" && !lowered) {
      await assert.rejects(spend(next.ledger.over(), 1), /still unknown/);
      await assert.rejects(spend(next.paid, 1), /still unknown/);
      assert.equal((await next.snapshot(false)).row.settled, 250000);
      return;
    }
    await assert.doesNotReject(spend(next.paid, 1));
    await assert.doesNotReject(spend(next.paid, 2));
    const after = await next.snapshot(true);
    assert.equal(after.row.turn.id, b.turnId);
    assert.equal(after.row.turn.settled, 3000000);
    assert.equal(after.row.settled, lowered ? 3100000 : 3250000);
    assert.equal(after.child, lowered ? 3.1 : 3.25);
  });
}

// Start from a durable kernel booking. Each fault breaks one link between the
// paid request, its priced turn and the runner's original charge.
for (const fault of ["none", "missing id", "wrong id", "unpriced", "empty key", "over hold", "missing hold",
  "wrong ceiling", "zero", "missing charge", "other turn", "corrected", "inherited", "no rate", "wrong rate",
  "under", "over", "same key", "same id", "used key", "missing id with receipt", "duplicate id", "duplicate turn", "second start"]) {
  test(`kernel fal ceiling requires an exact original booking (fault=${fault})`, async t => {
    const run = await protectedRun(t);
    const turnId = (await run.store.usageSnapshots.head(runId)).turnId;
    const usd = fault === "zero" ? 0 : 0.25;
    const request = { turn: 1, paid: true, charged_by: "fal", ledgerId: "booking", heldUsd: 0.25 };
    const turn = { turn: 1, usd, reservationId: "booking", awaitingCharge: { key: "receipt", ceilingUsd: usd } };
    const charge = { turnId, micros: usd * 2000000, amendRate: 2 };
    const row = { epoch: run.claim.epoch, settled: charge.micros, open: {}, turn: { id: turnId, settled: charge.micros }, charges: { booking: charge } };
    const other = { turnId, ledgerId: "booking", ceilingUsd: usd, usd: charge.micros, rate: 2 };
    switch (fault) {
      case "missing id": delete turn.reservationId; break;
      case "wrong id": turn.reservationId = "another"; break;
      case "unpriced": turn.unpricedReservation = true; break;
      case "empty key": turn.awaitingCharge.key = ""; break;
      case "over hold": request.heldUsd = 0.2; break;
      case "missing hold": delete request.heldUsd; break;
      case "wrong ceiling": turn.awaitingCharge.ceilingUsd = 0.3; break;
      case "missing charge": delete row.charges.booking; break;
      case "other turn": charge.turnId = "other"; break;
      case "corrected": charge.corrected = true; break;
      case "inherited": charge.inherited = { meter: "tools", rate: 2 }; break;
      case "no rate": delete charge.amendRate; charge.micros = 250000; break;
      case "wrong rate": charge.amendRate = 1; break;
      case "under": charge.micros--; break;
      case "over": charge.micros++; break;
      case "used key":
        row.awaiting = { receipt: { ...other, ledgerId: "earlier" } };
        await appendTail(run, "runner.request", { ...request, turn: 2, ledgerId: "earlier" });
        await appendTail(run, "runner.turn", { turn: 2, usd, awaitingCharge: turn.awaitingCharge });
        break;
      case "missing id with receipt": delete turn.reservationId; row.awaiting = { receipt: other }; break;
      case "same key": row.awaiting = { receipt: other }; break;
      case "same id": row.awaiting = { another: other }; break;
      case "duplicate id": await appendTail(run, "runner.request", { turn: 2, ledgerId: "booking" }); break;
      case "duplicate turn": await appendTail(run, "runner.turn", turn); break;
      case "second start": await appendTail(run, "runner.request", { turn: 1 }); break;
    }
    await appendTail(run, "runner.request", request);
    await appendTail(run, "runner.turn", turn);
    await run.store.settings.putIfAbsent(runnerLedgerKey(runId), row, undefined, run.claim);
    const next = spend(run.ledger.over(), 1);
    if (fault === "none") await assert.doesNotReject(next);
    else await assert.rejects(next, /still unknown/);
    assert.equal((await run.snapshot(false)).row.settled, row.settled + (fault === "none" ? 1000000 : 0));
  });
}

test("a lowering-only ceiling alone permits work and leaves stale usage retryable", async t => {
  const run = await protectedRun(t);
  await pricedFirst(run.paid);
  await spend(run.paid, 1);
  await run.store.renew(run.claim, { leaseMs: 60000 });
  run.clock.now += 16000;
  assert.equal(await lostFalReceipt(run.store, runId), false);
  await assert.rejects(run.policy.turnBudget(), { name: "UsageCutUnavailable" });
});

const singleTools = ["submit_jobs", "submit_job"];
const losses = [["ceiling", "neither"], ["ceiling", "runner"], ["pending", "neither"],
  ...singleTools.flatMap(tool => ["neither", "runner"].map(phase => ["ceiling", phase, tool]))];
for (const [earlier, phase, single] of losses) for (const ended of (onPostgres ? [false] : [false, true])) {
  test(`an earlier fal ${earlier} cannot hide a later lost batch member (${phase}, ended=${ended}, route=${single ?? "batch"})`, async t => {
    const old = await protectedRun(t, 10);
    if (earlier === "ceiling") await pricedFirst(old.paid);
    const cut = Promise.withResolvers(), resume = Promise.withResolvers();
    let saves = 0;
    // Pause either before the runner remembers the key, or between its
    // durable write and the child's write. The first sibling can still report.
    const pauseBefore = side => ({ ...side, rememberCharge: async (...args) => {
      if (++saves === (earlier === "ceiling" ? 1 : 2)) {
        await old.writer.sync();
        cut.resolve();
        await resume.promise;
      }
      return side.rememberCharge(...args);
    } });
    const booking = phase === "runner" ? old.ledger.over(pauseBefore(old.child)) : pauseBefore(old.paid);
    const requests = (single ? [0] : [0, 1]).map(index => ({ ...unknownJob, index }));
    const mixed = earlier === "ceiling" && !single;
    const mcp = await setup(t, { booking, runId, capUsd: 10, run: () => single === "submit_job" ? submittedReply(jobId, whisper) : mixed ? acceptedBatch() : asText({
      results: requests.map(({ index }) => ({ index, endpoint_id: whisper, request_id: jobId.slice(0, -1) + index, status: "submitted", submission_replayed: false })),
    }) });
    const sent = mcp.call(single ?? "submit_jobs", single === "submit_job" ? unknownJob : mixed ? jobs() : { requests });
    try {
      await Promise.race([cut.promise, sent.then(reply => assert.fail(textOf(reply)))]);
      old.clock.now += 251;
      const owner = await old.store.claim(runId, "successor", { leaseMs: 60000 });
      resume.resolve();
      await sent;
      const { store } = await storeOn(t, { file: old.file, clock: old.clock, role: "runner" });
      const next = await old.open(owner, store);
      await next.ledger.spentUsd();
      const { row } = await next.snapshot(false);
      assert.equal(Object.keys(row.awaiting).length, phase === "runner" ? 2 : 1);
      assert.equal(row.awaiting.priced?.ceilingUsd, earlier === "ceiling" ? 0.25 : undefined);
      assert.equal(row.settled, single ? 3250000 : mixed ? 3280000 : 6000000);
      const records = await next.writer.read();
      const turns = records.filter(e => e.kind === "runner.turn" && e.data.usd === null);
      assert.deepEqual(turns.map(e => !!e.data.awaitingCharge), earlier === "ceiling" ? [false] : [true, false]);
      const lost = records.find(r => r.kind === "runner.request" && r.data.turn === turns.at(-1).data.turn);
      assert.equal(row.charges[lost.data.ledgerId].micros, 3000000);
      assert.equal(Object.values(row.awaiting).some(r => r.ledgerId === lost.data.ledgerId), phase === "runner");
      if (ended) return await endedReceipt(t, old, owner, phase, store);
      old.clock.now += 16000;
      await assert.rejects(next.policy.turnBudget(), { message: "This run can’t confirm the cost of a fal job. Start a new run to continue." });
      await assert.rejects(spend(next.paid, 1), /Start a new run/);
      assert.equal(lost.data.tool, single ? `fal.${single}.single` : "fal.submit_jobs");
    } finally { resume.resolve(); }
  });
}

for (const tool of singleTools) test(`an outstanding single ${tool} member stays collectible and only pauses paid work`, async t => {
  const run = await protectedRun(t);
  const mcp = await setup(t, { booking: run.paid, runId, capUsd: 5, run: () => tool === "submit_job" ? submittedReply(jobId, whisper) : asText({ results: [
    { index: 0, endpoint_id: whisper, request_id: jobId, status: "submitted", submission_replayed: false },
  ] }), ends: () => waitedReply({ ...completedEntry(jobId, 0), endpoint_id: whisper, result: { usage: { cost: 4 } } }) });
  const reply = await mcp.call(tool, tool === "submit_job" ? unknownJob : { requests: [{ ...unknownJob, index: 0 }] });
  assert.ok(!reply.isError, textOf(reply));
  await mcp.settleOpen();
  await assert.rejects(spend(run.paid, 1), /still unknown/);
  assert.equal(await lostFalReceipt(run.store, runId), false);
  await mcp.call("wait_for_jobs", { request_ids: [jobId] });
  assert.equal((await run.snapshot(true)).row.settled, 4000000);
  await spend(run.paid, 1);
});

for (const tool of singleTools) for (const closed of [false, true]) for (const fresh of [false, true]) {
  test(`a fal meter under another server name protects ${tool} (closed=${closed}, fresh=${fresh})`, async t => {
    const run = await protectedRun(t);
    const mcp = await setup(t, { server: "images", booking: run.paid, runId, capUsd: 5,
      run: () => tool === "submit_job" ? submittedReply(jobId, whisper) : asText({ results: [
        { index: 0, endpoint_id: whisper, request_id: jobId, status: "submitted" },
      ] }), ends: () => waitedReply({ ...completedEntry(jobId, 0), endpoint_id: whisper, result: { usage: { cost: 4 } } }) });
    const reply = await mcp.call(tool, tool === "submit_job" ? unknownJob : { requests: [{ ...unknownJob, index: 0 }] });
    assert.ok(!reply.isError, textOf(reply));
    if (closed) await mcp.settleOpen();
    const before = await run.snapshot(fresh);
    assert.equal(before.child, 3);
    if (!closed && fresh) await assert.rejects(run.policy.turnBudget(), /no usable usage cut/);
    await assert.rejects(spend(run.paid, 1.5), /still unknown/);
    if (!closed) assert.equal(Object.values(before.row.open)[0].fal, true);
    const request = (await run.writer.read()).find(e => e.kind === "runner.request").data;
    assert.equal(request.charged_by, "images");
    assert.equal(request.tool, `fal.${tool}.single`);
    assert.equal((await run.snapshot(false)).child, 3);
    for (let i = 0; i < 2; i++) {
      await mcp.call("wait_for_jobs", { request_ids: [jobId] });
      const end = await run.snapshot(true);
      assert.equal(end.child, 4);
      assert.equal(end.row.settled, 4000000);
    }
    await spend(run.paid, 1);
  });
}

test("a submitted job id on a different MCP server cannot clear the original receipt", async t => {
  const run = await protectedRun(t);
  const settings = { booking: run.paid, runId, capUsd: 5, run: () => submittedReply(jobId, whisper),
    ends: () => waitedReply({ ...completedEntry(jobId, 0), endpoint_id: whisper, result: { usage: { cost: 4 } } }) };
  const first = await setup(t, { ...settings, server: "images" });
  const other = await setup(t, { ...settings, server: "video" });
  await first.call("submit_job", unknownJob);
  await first.settleOpen();
  await other.call("wait_for_jobs", { request_ids: [jobId] });
  assert.equal((await run.snapshot(false)).child, 3);
  await assert.rejects(spend(run.paid, 1.5), /still unknown/);
  await first.call("wait_for_jobs", { request_ids: [jobId] });
  assert.equal((await run.snapshot(false)).child, 4);
});

test("a fixed-price namesake without the fal meter has no submit marker", async t => {
  const run = await protectedRun(t);
  const other = await setup(t, { server: "images", entry: { prices: { submit_job: 1 } }, booking: run.paid, runId,
    run: () => submittedReply(jobId, whisper) });
  const reply = await other.call("submit_job", unknownJob);
  assert.ok(!reply.isError, textOf(reply));
  const request = (await run.writer.read()).find(e => e.kind === "runner.request").data;
  assert.equal(request.tool, undefined);
  await spend(run.paid, 1);
  assert.equal((await run.snapshot(false)).child, 2);
});

test("a fal submit marker fences a new request even without a ledger id", async t => {
  const run = await protectedRun(t);
  const counts = onAdmission(t, run, n => n === 1 && appendTail(run, "runner.request",
    { paid: true, turn: 44, tool: "fal.submit_jobs.single", charged_by: "images", pending: true }));
  await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
  assert.deepEqual(counts, { attempts: 1, scans: 2 });
});

test("an old unmarked server alias supplies no evidence that the pending request belongs to fal", async t => {
  const run = await protectedRun(t);
  await appendTail(run, "runner.request", { paid: true, turn: 44, charged_by: "images", pending: true,
    model: "paid:mcp:images/submit_job", ledgerId: "other" });
  await spend(run.ledger.over(), 1);
});

for (const server of ["fal", "images"]) for (const tool of singleTools) for (const n of [1, 2]) test(`a single ${server} ${tool} counts separately from a second call sharing its id (jobs=${n})`, async t => {
  const run = await setup(t, { server, run: args => args.requests ? submittedBatch(args) : submittedReply(jobId, smallJob.endpoint_id) });
  for (const length of [1, n]) {
    const requests = Array.from({ length }, (_, index) => ({ ...smallJob, index }));
    const reply = length === 1 && tool === "submit_job" ? await run.call(tool, smallJob, undefined, "c1")
      : await run.call("submit_jobs", { requests }, undefined, "c1");
    assert.ok(!reply.isError, textOf(reply));
    await run.settleOpen();
  }
  const calls = (await run.records()).filter(e => e.kind === "runner.request" && !e.data.hold);
  assert.deepEqual(calls.map(e => e.data.call), Array(n + 1).fill("c1"));
  assert.deepEqual(calls.map(e => e.data.charged_by), Array(n + 1).fill(server));
  const line = await batchUsage(run);
  assert.equal(line.quantity, 2);
  assert.equal(line.usd, n === 1 ? 0.06 : 0.09);
  assert.equal(run.spent(), line.usd);
  const { withPaidCosts } = await import("../dist/store-reads/journal.js");
  const { timelineOf } = await import("../dist/timeline/index.js");
  const journal = await journalOf(run);
  assert.equal(costWordsOf([bookedSpend(journal, "paid")]).usd, line.usd);
  const projected = withPaidCosts(journal);
  const single = `mcp:${server}/${tool}`;
  const names = n === 1 ? [single, single] : [single, "fal.submit_jobs", "fal.submit_jobs"];
  assert.deepEqual(journal.filter(e => e.kind === "runner.request" && !e.data.hold).map(e => e.data.tool),
    names.map(name => name === single ? `fal.${tool}.single` : name));
  assert.deepEqual(projected.filter(e => e.kind === "agentrun.tool_cost").map(e => e.data),
    names.map(tool => ({ tool, charged_by: server, call: "c1", usd: 0.03 })));
  const rows = timelineOf(projected).filter(row => row.kind === "phase" && row.usage);
  assert.deepEqual(rows.map(row => [row.tool_name, row.tool_use_id, row.usage.usd, row.summary]),
    names.map(name => [name, "c1", 0.03, `Tool cost: ${server} charged $0.0300 for ${name}`]));
});

import { randomBytes } from "node:crypto";
import { adapterRunGate } from "../dist/runner/adapter-run-spec.js";

const evidenceKey = "fal-submissions." + runId;
const companion = "mcp:images/get_submission";
const allowed = { permission: "allow" };
const finished = { ...completedEntry(jobId, 0), endpoint_id: whisper, result: { usage: { cost: 4 } } };

// Use the session's own turn reservation. A parent wrapper would hide the kernel id.
async function receiptFixture(t, options = {}) {
  const run = await protectedRun(t, options.cap ?? 5);
  const { store, claim, tickets, child, writer } = run;
  const sealKey = randomBytes(32);
  const method = options.method ?? "get_submission";
  const name = "mcp:images/" + method;
  const revision = { kind: "agentic", body: { tools: options.grants ?? [name], approvals: "never",
    ...(options.agent && { toolSettings: { [name]: options.agent } }) } };
  const permission = settings => store.settings.put("tool-settings", settings);
  await permission(options.settings ?? { [name]: allowed });
  const gate = await adapterRunGate(store, claim, revision, ".", undefined, {
    facts: undefined, effectOf: () => "read", ...(options.quotas && { quotas: options.quotas }),
  });
  let stamp = 1;
  const evidence = { store, claim, tickets, sealKey, turnRates: { "*": 1 },
    generation: () => stamp, allow: (tool, args) => gate.allowsFalRead(tool, args) };
  const polls = [];
  let wait;
  let answer = method === "get_submission" ? asText(finished) : waitedReply(finished);
  const mcp = await setup(t, { booking: options.off ? undefined : child, server: "images", capUsd: options.cap ?? 5, runId,
    entry: { meter: "fal", ...(options.prices && { prices: options.prices }) },
    gatewayOptions: { ...(options.off ? {} : { falEvidence: evidence }),
      admit: async () => { await wait?.(); return { waitedMs: 1 }; } },
    run: options.submit ?? (() => submittedReply(jobId, whisper)),
    ends: (args, tool) => { polls.push({ args, tool }); return answer; },
  });
  const submit = async (jobs) => {
    const result = jobs ? await mcp.call("submit_jobs", { requests: jobs }) : await mcp.call("submit_job", unknownJob);
    assert.ok(!result.isError, textOf(result));
  };
  const manifest = () => store.settings.get(evidenceKey);
  const pending = async () => (await writer.read()).filter(r => r.kind === "runner.pending").map(r => r.data.awaitingCharge.key);
  async function read(index = 0, signal = new AbortController().signal) {
    return mcp.gateway.readFal((await pending())[index], method, signal);
  }
  return { ...run, mcp, evidence, manifest, pending, read, submit, polls, permission,
    replace: () => stamp++, wait: work => { wait = work; }, answer: value => { answer = value; } };
}

for (const method of ["wait_for_jobs", "get_submission"]) {
  test("a protected fal receipt binds the real ticket without provider limits and only reads on request via " + method, async t => {
    const f = await receiptFixture(t, { method });
    await f.submit();
    const { row } = await f.snapshot(false);
    const [[id, step]] = Object.entries(row.open);
    assert.equal(step.by, undefined);
    assert.equal(step.admittedUsd, undefined);
    assert.equal(step.usd, 3000000);
    const [key] = await f.pending();
    const stored = await f.manifest();
    assert.ok(stored, "a synced receipt has a sealed binding");
    for (const value of [jobId, TOKEN, whisper, id, key]) assert.ok(!JSON.stringify(stored).includes(value));
    assert.deepEqual(f.polls, []);
    const result = await f.read();
    assert.deepEqual(result, finished);
    assert.deepEqual(f.polls, [{ tool: method, args: method === "get_submission" ? { request_id: jobId } : { request_ids: [jobId] } }]);
    assert.deepEqual(await f.manifest(), stored);
    assert.deepEqual((await f.snapshot(false)).row, row);
    assert.deepEqual(await readdir(f.mcp.work), []);
    assert.equal((await f.writer.read()).filter(r => r.kind === "runner.turn" || r.kind === "runner.charge").length, 0);
    // The existing reader understands the session without consulting the binding.
    await f.mcp.settleOpen();
    assert.equal((await f.snapshot(false)).child, 3);
    assert.equal((await f.snapshot(false)).row.settled, 3000000);
    assert.equal(f.polls.length, 1);
  });
}

for (const [why, options] of [
  ["wildcard revision", { grants: ["mcp:images/*"] }],
  ["wildcard operator", { settings: { "mcp:images/*": allowed } }],
  ["read promotion", { settings: { "mcp:images/*": { permission: "ask", allow_reads: true } } }],
  ["unattended promotion", { agent: { permission: "ask" } }],
  ["mismatched argument pin", { settings: { [companion]: { permission: "allow", pin: { request_id: receiptId(2) } } } }],
  ["agent denial", { agent: { permission: "deny" } }],
  ["no operator setting", { settings: {} }],
  ["saved zero", { prices: { get_submission: 0 } }],
  ["saved fee", { prices: { get_submission: 0.01 } }],
  ["quota", { quotas: [{ tools: [companion], most: 1 }] }],
]) test("a sealed fal receipt grants no companion access through " + why, async t => {
  const f = await receiptFixture(t, options);
  await f.submit();
  assert.ok(await f.manifest());
  assert.equal(await f.read(), undefined);
  assert.deepEqual(f.polls, []);
  assert.deepEqual(await readdir(f.mcp.work), []);
  assert.equal(f.child.heldUsd(), 3);
});

for (const change of ["wildcard", "read lift", "credential", "pin", "cancel", "claim", "unreadable"]) {
  test("a fal companion rechecks after waiting for the host on " + change, async t => {
    const f = await receiptFixture(t);
    await f.submit();
    const stop = new AbortController();
    let waited = false;
    f.wait(async () => {
      waited = true;
      switch (change) {
        case "wildcard": return f.permission({ "mcp:images/*": allowed });
        case "read lift": return f.permission({ [companion]: { permission: "ask" }, "mcp:images/*": { allow_reads: true } });
        case "credential": return f.replace();
        case "pin": f.mcp.gateway.servers[0].tools.pop(); return;
        case "cancel": return stop.abort();
        case "claim": f.clock.now += 251; return f.store.claim(runId, "other", { leaseMs: 60000 });
        case "unreadable": return f.permission("unreadable");
      }
    });
    assert.ok(await f.manifest());
    assert.equal(await f.read(0, stop.signal), undefined);
    assert.ok(waited);
    assert.deepEqual(f.polls, []);
    assert.deepEqual(await readdir(f.mcp.work), []);
    assert.equal(f.child.heldUsd(), 3);
  });
}

test("a fal companion refuses conflicting results before filing or applying a charge", async t => {
  const f = await receiptFixture(t, { method: "wait_for_jobs" });
  await f.submit();
  assert.ok(await f.manifest());
  const other = { ...finished, request_id: jobId + "1" };
  for (const bad of [waitedReply(other), waitedReply(finished, other), waitedReply(finished, finished),
    waitedReply({ ...finished, endpoint_id: "other" }), waitedReply({ ...finished, submission_replayed: true }),
    { ...waitedReply(other), structuredContent: { jobs: [finished] } },
    asText({ jobs: [finished], results: [other] })]) {
    f.answer(bad);
    assert.equal(await f.read(), undefined);
  }
  assert.equal(f.polls.length, 7);
  assert.deepEqual(await readdir(f.mcp.work), []);
  assert.equal(f.child.heldUsd(), 3);
});

test("a failed fal binding write preserves the submit and leaves the child at its hold", async t => {
  const f = await receiptFixture(t);
  let attempts = 0;
  const put = f.store.settings.putIfAbsent.bind(f.store.settings);
  f.store.settings.putIfAbsent = (key, ...args) => {
    if (key !== evidenceKey) return put(key, ...args);
    attempts++;
    throw Error("unavailable");
  };
  await f.submit();
  assert.equal(attempts, 1);
  assert.equal(await f.manifest(), undefined);
  assert.equal((await f.pending()).length, 1);
  assert.equal(await f.read(), undefined);
  assert.equal(f.child.heldUsd(), 3);
  assert.deepEqual(f.polls, []);
  assert.equal(f.mcp.received("submit_job"), 1);
});

test("ordinary fal submissions without turn protection do not write a binding", async t => {
  const f = await receiptFixture(t, { off: true });
  await f.submit();
  assert.equal(await f.manifest(), undefined);
  assert.deepEqual(f.polls, []);
  assert.equal(f.mcp.received("submit_job"), 1);
});

import { unseal } from "../dist/sealing.js";
import { submitted } from "../dist/runner/fal-submissions.js";

async function bindings(f) {
  const bytes = Buffer.from(await f.manifest(), "base64");
  return JSON.parse(unseal(f.evidence.sealKey, bytes, JSON.stringify(["fal-submissions", 1, runId])).toString()).jobs;
}

test("a fal binding follows a compacted member back to its paid request", async t => {
  const f = await receiptFixture(t, { cap: 0.01, submit: ({ requests }) => asText({
    results: requests.map((request, i) => ({
      index: request.index ?? i, request_id: jobId, endpoint_id: request.endpoint_id, status: "submitted",
    })),
  }) });
  await f.submit([{ ...smallJob, index: 9 }, unknownJob, unknownJob]);
  assert.equal(f.mcp.asked.jobs[0].args.requests.length, 1);
  const jobs = await bindings(f);
  assert.equal(jobs.length, 1);
  const [bound] = jobs;
  const start = (await f.writer.read()).find(e => e.kind === "runner.request" && e.data.pending).data;
  assert.equal(bound.ledgerId, start.ledgerId);
  assert.equal(bound.turn, start.turn);
  assert.equal(bound.index, 1);
  assert.equal(bound.ordinal, 0);
  assert.equal(bound.heldUsd, 0.01);
  assert.equal(bound.micros, 10000);
  assert.equal(bound.rate, 1);
  assert.equal(bound.epoch, f.claim.epoch);
  assert.equal(bound.turnId, (await f.snapshot(false)).row.turn.id);
  assert.equal(bound.receipt.key, (await f.pending())[0]);
  assert.equal(bound.estimate, true);
  assert.equal(bound.atHoldUsd, null);
  assert.equal(bound.requestId, jobId);
  assert.deepEqual(await f.read(), finished);
});

test("a fal binding matches reordered wire members and rejects contradictory submissions as a unit", () => {
  const match = (results, indices = [4, 8]) => submitted(asText({ results }), "images", "pin", "submit_jobs",
    { requests: [unknownJob, { ...smallJob, index: 8 }] }, indices);
  const a = { status: "submitted", endpoint_id: whisper, request_id: receiptId(1), index: 0 };
  const b = { status: "submitted", endpoint_id: smallJob.endpoint_id, request_id: receiptId(2), index: 8 };
  const jobs = match([b, a]);
  assert.deepEqual([jobs.get(a.request_id).index, jobs.get(b.request_id).ordinal], [4, 1]);
  for (const indices of [[4], [4, 4], [-1, 8]]) assert.equal(match([a, b], indices), undefined);
  for (const rows of [[a], [a, a], [a, { ...b, request_id: a.request_id }], [a, { ...b, endpoint_id: whisper }],
    [{ ...a, status: "completed" }, { ...b, request_id: a.request_id }],
    [a, { ...b, submission_replayed: true }], [a, { ...b, index: 7 }]]) assert.equal(match(rows), undefined);
});

for (const fault of ["missing ticket", "wrong turn", "wrong amount", "wrong reservation", "wrong rate", "no remember", "wrong endpoint", "replayed"]) {
  test("no fal binding without both sides of the receipt join on " + fault, async t => {
    const f = await receiptFixture(t, { submit: () => asText({
      request_id: jobId, endpoint_id: fault === "wrong endpoint" ? "elsewhere" : whisper,
      status: "submitted", submission_replayed: fault === "replayed",
    }) });
    const remember = f.child.rememberCharge;
    f.child.rememberCharge = async (id, link) => {
      if (fault === "no remember") throw Error("write refused");
      await remember(id, link);
      const ticket = f.tickets.get(id);
      if (fault === "missing ticket") f.tickets.delete(id);
      if (fault === "wrong turn") ticket.turn++;
      if (fault === "wrong amount") ticket.heldUsd++;
      if (fault === "wrong reservation") ticket.ledgerId = "different";
      if (fault === "wrong rate") f.evidence.turnRates = { "*": 2 };
    };
    await f.submit();
    assert.equal(await f.manifest(), undefined);
    assert.equal(await f.read(), undefined);
    assert.equal(f.mcp.received("submit_job"), 1);
    assert.deepEqual(f.polls, []);
  });
}

for (const fault of ["journal moved", "lease lost", "reply lost"]) {
  test("the fal binding insert is fenced after the pending sync on " + fault, async t => {
    const f = await receiptFixture(t);
    const put = f.store.settings.putIfAbsent.bind(f.store.settings);
    let writes = 0;
    f.store.settings.putIfAbsent = async (key, ...args) => {
      if (key !== evidenceKey) return put(key, ...args);
      writes++;
      if (fault === "journal moved") {
        await f.writer.append([{ kind: "other", data: {} }]);
        await f.writer.sync();
      }
      if (fault === "lease lost") f.clock.now += 251;
      await put(key, ...args);
      throw Error("no reply");
    };
    await f.submit();
    assert.equal(writes, 1);
    assert.equal((await f.pending()).length, 1);
    assert.equal(!!await f.manifest(), fault === "reply lost");
    assert.deepEqual(f.polls, []);
    assert.equal(f.child.heldUsd(), 3);
    if (fault === "reply lost") assert.deepEqual(await f.read(), finished);
    else {
      f.clock.now += 251;
      const successor = await f.store.claim(runId, "next", { leaseMs: 60000 });
      const next = await f.open(successor);
      assert.equal((await next.snapshot(false)).child, 3);
      assert.equal((await next.writer.read()).filter(e => e.kind === "runner.charge").length, 0);
      assert.equal(await f.read(), undefined);
      assert.deepEqual(f.polls, []);
    }
  });
}

test("a fal binding cannot be copied, forged, or used in place of a live parent", async t => {
  const f = await receiptFixture(t);
  await f.submit();
  const blob = await f.manifest();
  const [key] = await f.pending();
  assert.ok(blob);
  assert.equal(await f.mcp.gateway.readFal(key + "1", "get_submission", new AbortController().signal), undefined);
  await f.store.settings.put(evidenceKey, "bad" + blob);
  assert.equal(await f.read(), undefined);
  await f.store.settings.put(evidenceKey, blob);
  const { row } = await f.snapshot(false);
  await f.store.settings.put(runnerLedgerKey(runId), { ...row, open: {} });
  assert.equal(await f.read(), undefined);
  assert.deepEqual(f.polls, []);
});

for (const action of ["purge", "remove"]) test("run " + action + " erases its sealed fal binding", async t => {
  const f = await receiptFixture(t);
  await f.submit();
  assert.ok(await f.manifest());
  await f.mcp.settleOpen();
  await f.snapshot(false);
  await f.store.runs.update(f.claim, { state: "ended" });
  if (action === "purge") {
    const turnId = (await f.store.runs.launch(runId)).body.turn_id;
    const claimEpoch = (await f.store.runs.get(runId)).epoch;
    for (const [i, source] of ["journal", "gateway", "tools", "browser_time", "compute_time"].entries()) {
      await f.store.usageSnapshots.recordSource({ runId, turnId, claimEpoch, source, revision: i + 6,
        observedThrough: new Date(f.clock.now).toISOString(), complete: true, lines: [], unmatched: [] });
    }
    await f.store.runs.purge(runId, { meters: null, spend: { usd: null } });
  }
  else await f.store.runs.remove(runId);
  assert.equal(await f.manifest(), undefined);
});

for (const amount of [0.02, 6]) test("a refused kernel batch at $" + amount + " leaves no fal binding or hold", async t => {
  const f = await receiptFixture(t, { cap: amount });
  const answer = await f.mcp.call("submit_jobs", { requests: [{ ...smallJob, index: 9 }, unknownJob, unknownJob] });
  assert.match(textOf(answer), /cost of a fal job is still unknown/);
  assert.equal(f.mcp.received("submit_jobs"), 0);
  assert.equal(await f.manifest(), undefined);
  assert.deepEqual(await f.pending(), []);
  const { row, child } = await f.snapshot(false);
  assert.deepEqual(row.open, {});
  assert.equal(row.settled, 0);
  assert.equal(child, 0);
  assert.equal(f.child.heldUsd(), 0);
});

test("a fal companion refuses a changed outbound id even when the operator permits that tool", async t => {
  const f = await receiptFixture(t);
  await f.submit();
  const original = f.evidence.allow;
  f.evidence.allow = async (name, args) => {
    const ok = await original(name, args);
    args.request_id = receiptId(2);
    return ok;
  };
  assert.equal(await f.read(), undefined);
  assert.deepEqual(f.polls, []);
  assert.equal(f.child.heldUsd(), 3);
});

test("approval dispatch has no private fal companion and cannot use a saved receipt", async t => {
  const f = await receiptFixture(t);
  await f.submit();
  const bridge = await setup(t, { server: "images", runId, gatewayOptions: {
    falEvidence: f.evidence, mcpTools: async () => null,
  } });
  assert.equal(bridge.gateway.readFal, undefined);
  assert.equal(bridge.received("get_submission"), 0);
});

test("a restarted gateway cannot read a fal receipt under a different sealed claim", async t => {
  const f = await receiptFixture(t);
  await f.submit();
  const [key] = await f.pending();
  const other = await setup(t, { server: "images", runId, gatewayOptions: {
    falEvidence: { ...f.evidence, sealKey: randomBytes(32) },
  } });
  assert.equal(await other.gateway.readFal(key, "get_submission", new AbortController().signal), undefined);
  assert.equal(other.received("get_submission"), 0);
  assert.equal(f.child.heldUsd(), 3);
});

for (const reuse of [false, true]) test("a later fal binding " + (reuse ? "refuses a reused request id" : "preserves the first sealed member"), async t => {
  let id = jobId;
  const f = await receiptFixture(t, { cap: 12, submit: () => submittedReply(id, whisper) });
  await f.submit();
  const [first] = await bindings(f);
  await f.mcp.call("get_submission", { request_id: id });
  assert.equal((await f.snapshot(false)).child, 4);
  if (!reuse) id = receiptId(71);
  await f.submit();
  const jobs = await bindings(f);
  assert.deepEqual(jobs[0], first);
  assert.equal(jobs.length, reuse ? 1 : 2);
  assert.equal(await f.read(0), undefined);
  f.answer(asText({ ...finished, request_id: id }));
  assert.deepEqual(await f.read(1), reuse ? undefined : { ...finished, request_id: id });
  assert.equal(f.polls.length, reuse ? 1 : 2);
});

for (const [where, detail] of [
  ["envelope replay", { submission_replayed: true }],
  ["envelope endpoint", { endpoint_id: "foreign" }],
  ["member replay", { submission_replayed: true }],
  ["member endpoint", { endpoint_id: "foreign" }],
]) {
  const envelope = where.startsWith("envelope") ? detail : {};
  const member = where.startsWith("member") ? detail : {};
  test("a fal binding refuses contradictory " + where + " on submission", () => {
    const request = { endpoint_id: whisper, request_id: jobId, index: 0, status: "submitted" };
    const response = asText({ ...envelope, results: [{ ...request, ...member }] });
    assert.equal(submitted(response, "images", "pin", "submit_jobs", { requests: [unknownJob] }, [1]), undefined);
  });
  test("a fal companion refuses contradictory " + where + " on collection", async t => {
    const f = await receiptFixture(t, { method: "wait_for_jobs" });
    await f.submit();
    f.answer(asText({ ...envelope, jobs: [{ ...finished, ...member }] }));
    assert.equal(await f.read(), undefined);
    assert.equal(f.polls.length, 1);
    assert.equal(f.child.heldUsd(), 3);
    assert.deepEqual(await readdir(f.mcp.work), []);
  });
}

test("a fal companion preserves empty result metadata without accepting another job list", async t => {
  const f = await receiptFixture(t);
  await f.submit();
  for (const fields of [{ media: [] }, { logs: [] }, { media: [], logs: [] }]) {
    const full = { ...finished, ...fields };
    f.answer(asText(full));
    assert.deepEqual(await f.read(), full);
  }
  const foreign = { ...finished, request_id: receiptId(2) };
  for (const fields of [{ media: [foreign] }, { logs: [foreign] }, { results: [foreign] }, { jobs: [] }]) {
    f.answer(asText({ ...finished, ...fields }));
    assert.equal(await f.read(), undefined);
  }
  assert.equal(f.polls.length, 7);
  assert.equal(f.child.heldUsd(), 3);
  assert.deepEqual(await readdir(f.mcp.work), []);
});

test("a fal companion accepts a matching envelope only around a single job list", async t => {
  const header = { endpoint_id: whisper, submission_replayed: false };
  const row = { ...header, request_id: jobId, index: 0, status: "submitted" };
  const jobs = submitted(asText({ ...header, results: [row] }), "images", "pin", "submit_jobs", { requests: [unknownJob] }, [1]);
  assert.equal(jobs.get(jobId).index, 1);
  const f = await receiptFixture(t, { method: "wait_for_jobs" });
  await f.submit();
  f.answer(asText({ ...header, jobs: [finished] }));
  assert.deepEqual(await f.read(), finished);
  f.answer(asText({ ...header, media: [finished] }));
  assert.equal(await f.read(), undefined);
  assert.equal(f.polls.length, 2);
});

// A successful append can lose its reply. Only the journal write retries.
for (const mode of ["ack", "lost ack", "retry on next page", "conflict on next page"]) {
  test(`fal turn replay admits exactly the remaining dollar after a priced send (${mode})`, async t => {
    const run = await protectedRun(t, 2);
    const fee = { name: "priced", by: "fal", holdUsd: 1, basis: "estimate" };
    const page = mode.endsWith("next page");
    const append = run.writer.append.bind(run.writer);
    let replies = 0, sends = 0;
    t.mock.method(run.writer, "append", async records => {
      if (!records.some(e => e.kind === "runner.turn")) return append(records);
      if (++replies === 1 && page) {
        const count = (await run.writer.read()).length + records.length;
        await append(Array.from({ length: 500 - count }, () => ({ kind: "mirror", data: {} })));
      }
      await append(records.map(e => e.kind === "runner.turn" && replies === 2 && mode.startsWith("conflict")
        ? { ...e, data: { ...e.data, usd: 0 } } : e));
      if (replies === 1 && mode !== "ack") throw new Error("append committed but reply lost");
    });
    assert.deepEqual(await paidStep(run.paid, "job", fee, async () => ++sends, () => 1), { result: 1 });
    const before = await run.snapshot(false);
    assert.equal(before.row.settled, 1000000);
    assert.equal(before.child, 1);
    const records = await run.writer.read();
    const turns = records.filter(e => e.kind === "runner.turn");
    assert.deepEqual(turns.map(e => e.data.turn), mode === "ack" ? [1] : [1, 1]);
    if (page) assert.deepEqual(turns.map(e => records.indexOf(e)), [499, 500]);
    const next = await paidStep(run.paid, "next", { ...fee, by: "example" }, async () => ++sends, () => 1);
    if (mode.startsWith("conflict")) {
      assert.match(next.refused, /still unknown/);
      assert.equal(sends, 1);
      assert.deepEqual(await run.snapshot(false), before);
    } else {
      assert.deepEqual(next, { result: 2 });
      assert.equal(sends, 2);
      const after = await run.snapshot(false);
      assert.equal(after.row.settled, 2000000);
      assert.equal(after.child, 2);
    }
  });
}

const falStart = { kind: "runner.request", data: { turn: 1, paid: true, charged_by: "fal", ledgerId: "original" } };
const rawTurn = data => ({ kind: "runner.turn", data: { turn: 1, usd: 1, ...data } });
const padNote = ch => "a".repeat(5000) + ch + "a".repeat(5000);

for (const [name, first, last, fits = false] of [
  ["root timestamp", { at: 1 }, { at: 2 }, true],
  ["object field order", { future: { a: 1, b: 2 } }, { future: { b: 2, a: 1 } }, true],
  ["nested timestamp", { evidence: { at: 1 } }, { evidence: { at: 2 } }],
  ["receipt", { awaitingCharge: { key: "a" } }, { awaitingCharge: { key: "b" } }],
  ["null versus zero", { usd: 0 }, { usd: null }],
  ["identical give-back", { usd: 0, givenBack: true }, { usd: 0, givenBack: true }, true],
  ["missing give-back", { usd: 0, givenBack: true }, { usd: 0 }],
  ["absent versus null", {}, { unknown: null }],
  ["provider order", { providerIds: ["p", "q"] }, { providerIds: ["q", "p"] }],
  ["long field", { note: padNote("x") }, { note: padNote("y") }],
]) test(`fal turn replay compares every raw copy including the third (${name})`, async t => {
  const run = await protectedRun(t);
  await run.writer.append([falStart, rawTurn(first), rawTurn(first), rawTurn(last)]);
  const take = spend(run.ledger.over(), 1);
  if (fits) await assert.doesNotReject(take);
  else await assert.rejects(take, /still unknown/);
});

for (const mode of ["between", "after", "equal only after fold", "unreported"]) {
  test(`fal turn replay compares before applying a charge (${mode})`, async t => {
    const run = await protectedRun(t);
    const original = rawTurn({ usd: null, awaitingCharge: { key: "job" } });
    const charge = { kind: "runner.charge", data: { turn: 1, key: "job", usd: 1 } };
    const retry = mode === "equal only after fold" ? rawTurn({ awaitingCharge: { key: "job" } }) : original;
    await run.writer.append([falStart, original, ...(mode === "between" || retry !== original ? [charge] : []), retry,
      ...(mode === "after" ? [charge] : [])]);
    const take = spend(run.ledger.over(), 1);
    if (mode === "after" || mode === "between") await assert.doesNotReject(take);
    else await assert.rejects(take, /still unknown/);
  });
}

for (const scope of ["one conversation", "different conversations"]) {
  test(`fal turn replay keeps two real obligations in ${scope}`, async t => {
    const run = await protectedRun(t, 3);
    t.mock.timers.enable({ apis: ["Date"], now: run.clock.now });
    const book = async (paid, id) => {
      await paid.admit({ ...another(id, 1), call: "same", chargedBy: "fal" });
      await paid.settle(id, 1);
    };
    await book(run.paid, "first");
    const writer = scope === "one conversation" ? run.writer : await run.sessions.open("other");
    const paid = writer === run.writer ? run.paid : run.ledger.over(await run.local.tools(writer));
    await book(paid, "second");
    const writers = [...new Set([run.writer, writer])];
    let total = 0;
    for (const w of writers) {
      const records = await w.read();
      total += sessionSpendOf(records).spentUsd;
      const turns = records.filter(e => e.kind === "runner.turn");
      assert.deepEqual(turns.map(e => e.data.turn), writers.length === 1 ? [1, 2] : [1]);
      await w.append(turns);
    }
    const view = await receiptView(run);
    const turns = view.entries.filter(e => e.kind === "runner.turn");
    assert.equal(turns.length, 2);
    assert.deepEqual(turns[1].data, { ...turns[0].data, turn: writers.length === 1 ? 2 : 1 });
    const { row } = await run.snapshot(false);
    assert.equal(total, 2);
    assert.equal(row.settled, 2000000);
    assert.equal(Object.keys(row.charges).length, 2);
    await assert.doesNotReject(spend(run.paid, 1));
    assert.equal((await run.snapshot(false)).row.settled, 3000000);
    await assert.rejects(spend(run.paid, 0.01), /cap|limit|budget/i);
  });
}

for (const mode of ["second start", "another conversation", "late start", "no id", "no owner", "later writer", "later reader"]) {
  test(`fal turn replay needs a unique start and its original writer (${mode})`, async t => {
    const run = await protectedRun(t);
    const start = mode === "no id" ? { ...falStart, data: { turn: 1, paid: true, charged_by: "fal" } } : falStart;
    await run.writer.append([start, rawTurn()]);
    if (mode === "second start") await appendTail(run, "runner.request", { turn: 1, ledgerId: "other" });
    if (mode === "another conversation") {
      const other = await run.sessions.open("other");
      await other.append([{ kind: "runner.request", data: { turn: 2, ledgerId: "original" } }]);
    }
    if (mode === "no owner") t.mock.method(run.store.runAttempts, "forRun", async () => []);
    if (mode !== "later writer") await appendTail(run, "runner.turn", rawTurn().data);
    if (mode === "late start") {
      await run.writer.append(Array.from({ length: 500 }, () => ({ kind: "mirror", data: {} })));
      await appendTail(run, "runner.request", { turn: 2, ledgerId: "original" });
    }
    let reader = run;
    if (mode.startsWith("later")) {
      run.clock.now += 251;
      const owner = await run.store.claim(runId, "successor", { leaseMs: 60000 });
      reader = await run.open(owner);
      if (mode === "later writer") await appendTail(reader, "runner.turn", rawTurn().data);
    }
    const view = await receiptView(run);
    const original = view.rawEntries.find(e => e.kind === "runner.request");
    assert.equal(view.group(original.conversationId, 1).state, mode === "later reader" ? "retry" : "conflict");
    const take = spend(reader.ledger.over(), 1);
    if (mode === "later reader") await assert.doesNotReject(take);
    else await assert.rejects(take, /still unknown/);
  });
}

test("fal turn replay rechecks a third copy that wins the admission race", async t => {
  const run = await protectedRun(t);
  await run.writer.append([falStart, rawTurn(), rawTurn()]);
  const counts = onAdmission(t, run, n => n === 1 && appendTail(run, "runner.turn", { turn: 1, usd: 2 }));
  await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
  assert.deepEqual(counts, { attempts: 1, scans: 2 });
  assert.equal((await run.snapshot(false)).row.settled, 0);
});

for (const mode of ["empty claims", "start split", "boundary regression"]) {
  test(`fal turn replay checks all claim boundaries including the start (${mode})`, async t => {
    const run = await protectedRun(t);
    await run.writer.append([falStart, rawTurn(), rawTurn()]);
    const [first] = await run.store.runAttempts.forRun(runId);
    const { journalEntries } = await import("../dist/runner/journal-reader.js");
    const entries = await journalEntries(run.store.readJournal(runId), ctx);
    const start = entries.find(e => e.kind === "runner.request");
    const firstTurn = entries.find(e => e.kind === "runner.turn");
    const at = mode === "start split" ? firstTurn.id : start.id;
    const attempts = [first, { ...first, epoch: first.epoch + 1, journalFrom: at },
      { ...first, epoch: first.epoch + 2, journalFrom: mode === "boundary regression" ? at - 1 : at }];
    t.mock.method(run.store.runAttempts, "forRun", async () => attempts);
    const take = spend(run.ledger.over(), 1);
    if (mode === "empty claims") await assert.doesNotReject(take);
    else await assert.rejects(take, /still unknown/);
  });
}

test("fal turn replay leaves an unknown receipt blocked until its one real report", async t => {
  const run = await protectedRun(t);
  await run.paid.admit({ ...another("pending", 3), chargedBy: "fal" });
  await run.paid.settle("pending", null, { awaitingCharge: { key: "pending" } });
  const original = (await run.writer.read()).find(e => e.kind === "runner.turn");
  await run.writer.append([original]);
  await assert.rejects(spend(run.paid, 1), /still unknown/);
  await run.paid.amend("pending", () => 4);
  await run.paid.amend("pending", () => assert.fail("already corrected"));
  const before = await run.snapshot(false);
  assert.equal(before.row.settled, 4000000);
  assert.equal(before.child, 4);
  await assert.doesNotReject(spend(run.paid, 1));
  assert.equal((await run.snapshot(false)).row.settled, 5000000);
});

async function receiptView(run) {
  const { readReceiptJournal } = await import("../dist/runner/receipt-journal.js");
  return readReceiptJournal(run.store, runId);
}

test("fal turn replay retains the original evidence on either side of a correction", async t => {
  const run = await protectedRun(t);
  const turn = rawTurn({ usd: null, bookedUsd: 3, awaitingCharge: { key: "receipt" } });
  const charge = { kind: "runner.charge", data: { turn: 1, key: "receipt", usd: 1 } };
  const records = [
    falStart,
    { kind: "runner.pending", data: { turn: 1, awaitingCharge: { key: "receipt" } } },
    turn,
    { kind: "runner.response", data: { turn: 1 } },
    charge, turn, charge,
  ];
  await run.writer.append(records);
  const other = await run.sessions.open("other");
  await other.append([{ kind: "agentrun.call.end", data: { callId: "job", status: "done" } }]);
  const [before] = await run.store.runs.timelineActivity(runId);
  const view = await receiptView(run);
  assert.equal(view.position, before);
  const starts = view.startsByLedger("original");
  assert.equal(starts.length, 1);
  const [start] = starts;
  assert.equal((await view.attemptFor(start)).epoch, run.claim.epoch);
  const group = view.group(start.conversationId, 1);
  assert.equal(group.state, "retry");
  assert.deepEqual(group.raw.map(({ kind, data }) => ({ kind, data })), records);
  assert.equal(group.canonical.id, group.raw[2].id);
  assert.deepEqual(group.canonical.data, turn.data);
  assert.ok(view.rawEntries.some(e => e.kind === "agentrun.call.end" && e.conversationId !== start.conversationId));
  assert.deepEqual(view.entries.map(e => e.id), view.rawEntries.filter(e => e.id !== group.raw[5].id).map(e => e.id));
  const corrected = view.entries.filter(e => e.kind === "runner.turn");
  assert.deepEqual(corrected.map(e => [e.id, e.data.usd, e.data.bookedUsd]), [[group.raw[2].id, 1, undefined]]);
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const original = await journalEntries(run.store.readJournal(runId), ctx);
  assert.deepEqual(original.filter(e => e.kind === "runner.turn").map(e => e.data.usd), [1, null]);
  await appendTail(run, "runner.turn", { turn: 1, usd: 2 });
  const conflict = (await receiptView(run)).group(start.conversationId, 1);
  assert.equal(conflict.state, "conflict");
  assert.equal(conflict.canonical, undefined);
  assert.equal(group.state, "retry");
});

test("fal turn replay cannot use a turn inherited through a fork as a second append", async t => {
  const run = await protectedRun(t);
  await run.writer.append([falStart, rawTurn()]);
  const view = await receiptView(run);
  const [start] = view.startsByLedger("original");
  const first = view.group(start.conversationId, 1);
  assert.equal(first.state, "single");
  await run.harness.commit(tx => tx.forkConversation(start.conversationId, first.canonical.id,
    { ownership: { kind: "ownerless" } }), ctx);
  const fork = await receiptView(run);
  const group = fork.group(start.conversationId, 1);
  assert.deepEqual(group.raw.filter(e => e.kind === "runner.turn").map(e => e.id), [first.canonical.id, first.canonical.id]);
  assert.equal(group.state, "conflict");
  assert.equal(group.canonical, undefined);
  await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
});

for (const [name, change] of [
  ["no start", null], ["no number", { turn: undefined }], ["invalid number", { turn: 0 }],
  ["no ledger id", { ledgerId: undefined }], ["sizing hold", { hold: true }], ["other provider", { charged_by: "other" }],
]) test(`fal turn replay never invents identity for ${name}`, async t => {
  const run = await protectedRun(t);
  const data = { ...falStart.data, ...change };
  const turn = rawTurn({ turn: data.turn });
  await run.writer.append([...(change ? [{ ...falStart, data }] : []), turn, turn]);
  const view = await receiptView(run);
  const turns = view.entries.filter(e => e.kind === "runner.turn");
  assert.equal(turns.length, 2);
  if (data.turn === 1) assert.equal(view.group(turns[0].conversationId, 1).state, "conflict");
});

test("fal turn replay keeps missing, single and ambiguous turns separate across conversations", async t => {
  const run = await protectedRun(t);
  await run.writer.append([falStart, rawTurn()]);
  const other = await run.sessions.open("other");
  await other.append([falStart]);
  const view = await receiptView(run);
  const starts = view.startsByLedger("original");
  assert.equal(starts.length, 2);
  const [one, two] = starts.map(e => e.conversationId);
  assert.notEqual(one, two);
  assert.equal(view.group(one, 1).state, "single");
  assert.equal(view.group(two, 1).state, "missing");
  assert.equal(view.group(two, 1).canonical, undefined);
  await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
});

test("fal turn replay assigns equal boundaries to the last writer and reads attempts once", async t => {
  const run = await protectedRun(t);
  await run.writer.append([falStart, rawTurn(), rawTurn()]);
  const [first] = await run.store.runAttempts.forRun(runId);
  const last = { ...first, epoch: first.epoch + 1 };
  const lookup = t.mock.method(run.store.runAttempts, "forRun", async () => [first, last]);
  const view = await receiptView(run);
  const [start] = view.startsByLedger("original");
  const group = view.group(start.conversationId, 1);
  assert.equal(group.state, "retry");
  for (const e of group.raw) assert.equal((await view.attemptFor(e)).epoch, last.epoch);
  assert.equal(lookup.mock.callCount(), 1);
});

test("fal turn replay cannot use a turn preceding its start", async t => {
  const run = await protectedRun(t);
  await run.writer.append([rawTurn(), falStart, rawTurn()]);
  const view = await receiptView(run);
  const [start] = view.startsByLedger("original");
  assert.equal(view.group(start.conversationId, 1).state, "conflict");
  await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
});

test("fal turn replay keeps a same-label answer distinct from a second outstanding request", async t => {
  const run = await protectedRun(t);
  const start = { ...falStart, data: { ...falStart.data, call: "same" } };
  const zero = rawTurn({ usd: 0, givenBack: true });
  await run.writer.append([start, zero, zero]);
  const other = await run.sessions.open("other");
  await other.append([{ kind: "agentrun.call.end", data: { callId: "same", status: "done" } }]);
  await assert.doesNotReject(spend(run.ledger.over(), 1));
  await other.append([{ ...start, data: { ...start.data, ledgerId: "second" } }]);
  const view = await receiptView(run);
  const [first] = view.startsByLedger("original");
  const [second] = view.startsByLedger("second");
  assert.equal(view.group(first.conversationId, 1).state, "retry");
  assert.equal(view.group(second.conversationId, 1).state, "missing");
  await assert.rejects(spend(run.ledger.over(), 1), /still unknown/);
  assert.equal((await run.snapshot(false)).row.settled, 1000000);
});
