// fal's jobs are counted like any priced tool call (mcp-gateway.ts sent, fal-price.ts): a job of a fal MCP server is held
// on the run's one ledger at fal's unit price (the server's own get_pricing) times the job's billed units before it is
// sent, refused unsent when the cap can't take it, and settled at what its reply says of it. A fake MCP server stands in
// for fal's, with fal's tool names, its get_pricing answers for these endpoints (read 2026-11-20) and its reply shapes.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { mcpGateway, mcpPinOf } from "../dist/mcp-gateway.js";
import { keepText } from "../dist/runner/redact.js";
import { bookedIn } from "../dist/paid-calls.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { falLengthRules } from "../dist/fal-length-rule.js";
import { SAMPLES } from "./fixtures/media-samples.mjs";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");
const { sessionSpendOf } = await import("../../run-adapters/dist/runner.js");
const TOKEN = "mcp-token";
/** fal's OpenAPI for some endpoints, read 2026-12-08 and trimmed to their input. */
const OPENAPI = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi.json", import.meta.url), "utf8"));
const T0 = Date.parse("2026-11-20T12:00:00Z");
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

/** fal's get_pricing answers, by endpoint: [unit_price, unit]. */
const PRICES = {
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
  content: [{ type: "text", text: JSON.stringify({ status, ...(args.submission_key ? { submission_key: args.submission_key } : {}), submission_replayed: replayed, submission_journal_status: "confirmed", endpoint_id: args.endpoint_id, request_id: "01a1fa6e-6585-7862-9e90-77c1ea3097af", status_url: "https://queue.fal.run/x/requests/1/status", response_url: "https://queue.fal.run/x/requests/1", ...(result ? { result, has_result: true } : {}) }) }],
});

/** A fake fal server, a gateway pinned to it and the run's ledger. `capUsd`: the run's cap (null: none). `entry`:
 *  what the pin holds of the server beside its URL and tools. `run`: what a job answers. `pricing`: what get_pricing
 *  answers (a function of its arguments), by default PRICES. `gate`: the fake's own (a transport failure). `ends`: what
 *  wait_for_jobs and get_submission answer (a function of their arguments and the tool), by default no job.
 *  `settleRefusals`: how many of the first settles of each step the ledger refuses (its write failed), the later ones
 *  booked. `turnWriteFailures`: how many of the ledger's first writes of a settled step (its runner.turn) its store
 *  refuses, inside the run's own ledger, the later ones written. */
async function setup(t, { resultGuard, capUsd = 1, entry = { meter: "fal" }, runId, run, pricing, gate, media, upload, put, now = () => T0, url, ledger = true, ends, settleRefusals = 0, turnWriteFailures = 0 } = {}) {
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
  const store = memorySessionStore();
  const inner = await store.open(cap.TOOL_SESSION);
  let turnWritesLeft = turnWriteFailures;
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (turnWritesLeft > 0 && records.some((r) => r.kind === "runner.turn")) {
      turnWritesLeft -= 1;
      throw new Error("the store could not write the step's turn");
    }
    await inner.append(records);
  } };
  const tools = await cap.runCap({ sessions: store, capUsd: () => capUsd ?? undefined, now: () => T0, modelOf: () => undefined }).tools(writer);
  const admits = [];
  // Each settle the gateway asks, by its step's id: a second for one step is never asked (the ledger refuses it anyway).
  const settles = [];
  const refused = new Map();
  const paid = {
    admit: (request) => (admits.push(request), tools.admit(request)),
    settle: (id, usd, options) => {
      settles.push(id);
      const left = refused.get(id) ?? settleRefusals;
      if (left > 0) {
        refused.set(id, left - 1);
        return Promise.reject(new Error("the ledger could not write the settle"));
      }
      return tools.settle(id, usd, options);
    },
  };
  const root = [];
  const pinned = url ?? fake.url;
  const gateway = mcpGateway({
    resultGuard,
    run: runId,
    redact: keepText,
    pin: { fal: { url: pinned, tools: ["run_model", "submit_job", "submit_jobs", "get_model_schema", "wait_for_jobs", "get_submission"].map((name) => ({ name, inputSchema: { type: "object" } })), ...entry } },
    credentials: { fal: { url: pinned, headers: { authorization: `Bearer ${TOKEN}` } } },
    work: () => work,
    commit: () => async (change) => change({ appendEntry: async (_conversation, value) => void root.push(value) }),
    capped: capUsd !== null,
    now,
    // fal's OpenAPI, as recorded (fixtures/fal-openapi.json): an endpoint with none recorded can't be read.
    falLengths: falLengthRules({ read: async (endpoint) => { if (!Object.hasOwn(OPENAPI, endpoint)) throw new Error("fal's OpenAPI answered 404"); return OPENAPI[endpoint]; } }),
    // A pin at fal's own address is sent to the fake.
    ...(url ? { fetch: (input, init) => fetch(String(input instanceof Request ? input.url : input).replace(url, fake.url), init) } : {}),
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
  const call = (tool, args) => {
    const callId = `c${(calls += 1)}`;
    const send = () => gateway.call("fal", tool, args, { signal: new AbortController().signal, callId });
    return ledger ? bookedIn({ call: callId, paid }, send) : send();
  };
  const records = async () => store.read(cap.TOOL_SESSION);
  const turns = async () => (await records()).filter((r) => r.kind === "runner.turn").map((r) => r.data.usd ?? null);
  const received = (tool) => fake.log.filter((one) => one.method === "tools/call" && one.tool === tool).length;
  // The claim letting the run go (the spec's beforeRelease): each job a submit left running settled at its hold. A
  // gateway with no such hook settled each submit at its reply already.
  const settleOpen = async () => gateway.settleOpen?.();
  return { fake, call, asked, admits, settles, root, records, turns, received, settleOpen, spent: () => tools.spentUsd(), cost: async () => sessionSpendOf(await records()).cost };
}
const textOf = (result) => result.content.map((block) => block.text).join("");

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
  near(run.admits[3].holdUsd, 0.14 * 5, "audio off: the page's $0.112 is under get_pricing's $0.14, held at $0.14");
  await run.call("run_model", { endpoint_id: kling3, input: { ...start, elements: [{ voice_id: "v1" }] } });
  near(run.admits[4].holdUsd, 0.196 * 5, "voice control");
  await run.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "a poster", enable_web_search: true } });
  near(run.admits[5].holdUsd, 0.15 + 0.015, "a web search adds $0.015");
  assert.equal(run.admits[5].basis, "fal's price for fal-ai/nano-banana-pro: $0.15 per image plus $0.015 per image for a web search × 1 (1 image by default), from get_pricing at 2026-11-20T12:00:00.000Z");
  await run.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "a poster", num_images: 4, resolution: "4K", enable_web_search: true } });
  near(run.admits[6].holdUsd, 4 * (0.3 + 0.015), "4 images at 4K, each with the web search's $0.015");
  await run.call("run_model", head(FABRIC, { resolution: "720p" }));
  near(run.admits[7].holdUsd, 0.15 * 4, "Fabric at 720p, the 4 s voice");
  // A value the page names no rate for is refused unsent.
  const refused = await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "a logo", rendering_speed: "turbo" } });
  assert.equal(textOf(refused), `mcp:fal/run_model was not sent: fal bills fal-ai/ideogram/v3 per image at a rate its rendering_speed sets, and fal's model page names no rate for rendering_speed "turbo", so a run with a spend cap can't send it. Nothing was sent.`);
  assert.equal(run.received("run_model"), 8, "fal received the eight priced jobs, not the refused one");
  // The variants: Nano Banana Pro edit at Nano Banana Pro's rates; Ideogram character at its page's rates, $0.15 an image
  // at BALANCED (its default) against get_pricing's $0.05; a variant of a family billed by its settings that is not
  // decided here is refused unsent, never held at get_pricing's one rate.
  const variants = await setup(t, { capUsd: 5, run: (args) => reply(args, { status: "processing" }) });
  await variants.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro/edit", input: { prompt: "a poster", image_urls: ["https://v3.fal.media/files/i.png"], num_images: 4, resolution: "4K", enable_web_search: true } });
  near(variants.admits[0].holdUsd, 4 * (0.3 + 0.015), "edit: 4 images at 4K, each with the web search's $0.015");
  await variants.call("run_model", { endpoint_id: "fal-ai/ideogram/character", input: { prompt: "a mascot", reference_image_urls: ["https://v3.fal.media/files/r.png"] } });
  near(variants.admits[1].holdUsd, 0.15, "character: BALANCED, its default, at the page's $0.15");
  const undecided = await variants.call("run_model", { endpoint_id: "fal-ai/veo3.1/ultra", input: { prompt: "a sunrise", duration: "8s" } });
  assert.equal(textOf(undecided), "mcp:fal/run_model was not sent: fal bills fal-ai/veo3.1 by its settings and fal-ai/veo3.1/ultra has no rate decided here, so a run with a spend cap can't send it. Nothing was sent.");
  assert.equal(variants.received("run_model"), 2, "fal received the two priced jobs, not the undecided one");
  // Nano Banana Pro under another id at its rates; Nano Banana 2 at 4K; Ideogram v4 tiling at its page's per-megapixel
  // rate; a job whose prompt may ask for more images than num_images, refused (the lead's examples, 2026-11-23).
  await variants.call("run_model", { endpoint_id: "fal-ai/gemini-3-pro-image-preview", input: { prompt: "a poster", num_images: 4, resolution: "4K", enable_web_search: true } });
  near(variants.admits[2].holdUsd, 1.26, "Gemini 3 Pro: 4 images at 4K, each with the web search's $0.015");
  await variants.call("run_model", { endpoint_id: "fal-ai/nano-banana-2", input: { prompt: "a poster", resolution: "4K" } });
  near(variants.admits[3].holdUsd, 0.16, "Nano Banana 2: 1 image at 4K, double its $0.08");
  await variants.call("run_model", { endpoint_id: "ideogram/v4/tiling", input: { prompt: "a pattern", expansion_model: "None" } });
  near(variants.admits[4].holdUsd, 0.24, "Ideogram v4 tiling: square_hd, its default, held at 4 megapixels at BALANCED's $0.06");
  const unlimited = await variants.call("run_model", { endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "4 separate variations", num_images: 1, limit_generations: false } });
  assert.equal(textOf(unlimited), "mcp:fal/run_model was not sent: fal bills fal-ai/nano-banana-pro per image, and this job's limit_generations false lets its prompt ask for more images than num_images, each one billed: it is priced only with limit_generations true or left out (its default is true), so a run with a spend cap can't send it. Nothing was sent.");
  assert.equal(variants.received("run_model"), 5, "fal received the five priced jobs, none of the refused");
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

test("a unit that can't be known before the job runs: refused unsent under a cap, in words; with no cap it runs, booked as an unknown charge", async (t) => {
  const job = { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } };
  const capped = await setup(t);
  const refused = await capped.call("run_model", job);
  assert.equal(refused.isError, true);
  assert.equal(textOf(refused), "mcp:fal/run_model was not sent: fal bills fal-ai/whisper per compute second, which can't be known before the job runs, so a run with a spend cap can't send it. Nothing was sent.");
  assert.equal(capped.received("run_model"), 0, "fal never received the job");
  assert.deepEqual(await capped.records(), [], "nothing booked");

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
  const refused = await failing.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "x" } });
  assert.equal(textOf(refused), "mcp:fal/run_model was not sent: fal's price for fal-ai/ideogram/v3 could not be read (its get_pricing answered rate limited), so a run with a spend cap can't send it. Nothing was sent.");
  assert.equal(failing.received("run_model"), 0);

  const unlisted = await setup(t);
  const unknown = await unlisted.call("run_model", { endpoint_id: "fal-ai/not-a-model", input: { prompt: "x" } });
  assert.equal(textOf(unknown), "mcp:fal/run_model was not sent: fal's price for fal-ai/not-a-model could not be read (its get_pricing lists no USD price for it), so a run with a spend cap can't send it. Nothing was sent.");
  assert.equal(unlisted.received("run_model"), 0);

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
    const before = run.received("run_model");
    const refused = await run.call("run_model", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url } });
    assert.equal(textOf(refused), `mcp:fal/run_model was not sent: fal bills fal-ai/elevenlabs/speech-to-text per minute of its input media, and the length ${audio_url} plays could not be read (an MP3's frames or a PCM WAV's samples are counted; a length only a file's header states, as an mp4's, is not trusted), so a run with a spend cap can't send it. Nothing was sent.`);
    assert.equal(run.received("run_model"), before, "never sent");
  }
});

test("media on another host is priced at the length it plays, never a length its header states, and an mp4 there is refused unsent", async (t) => {
  const { voiceSeconds } = await import("../dist/media-duration.js");
  const played = voiceSeconds(SAMPLES.mp3Info.bytes);
  const media = { "https://media.example/forged.mp3": forgedMp3(), "https://media.example/clip.mp4": SAMPLES.mp4.bytes };
  const run = await setup(t, { media, run: (args) => reply(args, { status: "processing" }) });
  // The forged Info header claims 1 frame (26 ms); the file plays 3.096 s.
  await run.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/forged.mp3" } });
  near(run.admits[0].holdUsd, 0.03, "held at the frames it plays, a whole minute");
  assert.match(run.admits[0].basis, new RegExp(`its input media's length, ${Math.round(played * 1e6) / 1e6} s read before the call`), "the frames it plays, not its header's 1 frame");
  // An mp4's only length is the one its movie header states: whoever sends the job made the file, so it is not priced.
  const refused = await run.call("submit_job", { endpoint_id: "fal-ai/elevenlabs/dubbing", input: { video_url: "https://media.example/clip.mp4", target_lang: "es" } });
  assert.equal(textOf(refused), "mcp:fal/submit_job was not sent: fal bills fal-ai/elevenlabs/dubbing per minute of its input media, and the length https://media.example/clip.mp4 plays could not be read (an MP3's frames or a PCM WAV's samples are counted; a length only a file's header states, as an mp4's, is not trusted), so a run with a spend cap can't send it. Nothing was sent.");
  assert.equal(run.received("submit_job"), 1, "only the priced job was sent");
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

test("media on another host whose copy to fal's storage fails is refused unsent under a cap, in words", async (t) => {
  const media = { "https://media.example/voice.wav": SAMPLES.wav.bytes };
  const job = { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/voice.wav" } };
  const said = (why) => `mcp:fal/run_model was not sent: fal bills fal-ai/elevenlabs/speech-to-text per minute of its input media, and https://media.example/voice.wav is not on fal's own media and could not be copied there (${why}): fal would fetch it again from a host that can serve other bytes than the ones measured, so a run with a spend cap can't send it. Nothing was sent.`;
  for (const [answer, why] of [
    [() => ({ isError: true, content: [{ type: "text", text: "upload failed" }] }), "upload_file answered an error"],
    [() => ({ content: [{ type: "text", text: JSON.stringify({ cdn_url: "https://media.example/copy.wav" }) }] }), "upload_file answered https://media.example/copy.wav, not an https URL on fal.media"],
    [() => ({ content: [{ type: "text", text: "uploaded" }] }), "upload_file answered no URL"],
  ]) {
    const run = await setup(t, { media, upload: answer });
    const refused = await run.call("run_model", job);
    assert.equal(textOf(refused), said(why));
    assert.equal(run.received("run_model"), 0, "never sent");
    assert.equal(run.asked.uploads.length, 1, "one copy tried, never again");
  }
  // upload_file gives no answer at all (the request failed on its way): refused the same.
  const silent = await setup(t, { media, gate: (_url, message) => (message?.method === "tools/call" && message.params?.name === "upload_file" ? { status: 502, body: { error: "bad gateway" } } : undefined) });
  assert.equal(textOf(await silent.call("run_model", job)), said("upload_file did not answer"));
  assert.equal(silent.received("run_model"), 0, "never sent");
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

test("a copy over 64 KB whose signed PUT can't be made or fails is refused unsent under a cap, in words, and the bytes go nowhere fal did not sign", async (t) => {
  const big = silentWav(20);
  const media = { "https://media.example/long.wav": big };
  const job = { endpoint_id: "fal-ai/elevenlabs/speech-to-text", input: { audio_url: "https://media.example/long.wav" } };
  const said = (why) => `mcp:fal/run_model was not sent: fal bills fal-ai/elevenlabs/speech-to-text per minute of its input media, and https://media.example/long.wav is not on fal's own media and could not be copied there (${why}): fal would fetch it again from a host that can serve other bytes than the ones measured, so a run with a spend cap can't send it. Nothing was sent.`;
  for (const [options, why, puts] of [
    [{ put: null }, `the file is ${big.byteLength} bytes, over the 64000 upload_file takes as data, and this server can't PUT it to fal's storage`, 0],
    [{ upload: () => ({ isError: true, content: [{ type: "text", text: "no" }] }) }, "upload_file answered an error", 0],
    [{ upload: () => ({ content: [{ type: "text", text: JSON.stringify({ file_url: "https://v3.fal.media/files/up/x.wav" }) }] }) }, "upload_file answered no upload_url to PUT the file to", 0],
    [{ upload: () => prepared("https://media.example/copy.wav") }, "upload_file answered https://media.example/copy.wav, not an https URL on fal.media", 0],
    [{ upload: () => ({ content: [{ type: "text", text: JSON.stringify({ upload_url: "https://storage.fal.example/put/x?sig=1" }) }] }) }, "upload_file answered no URL", 0],
    [{ upload: () => prepared(), put: async () => { throw new Error("the host answered 403"); } }, "the PUT to upload_file's upload_url failed: the host answered 403", 1],
  ]) {
    const run = await setup(t, { media, ...options });
    assert.equal(textOf(await run.call("run_model", job)), said(why));
    assert.equal(run.received("run_model"), 0, "never sent");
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
  const flaky = await setup(t, { media, upload: () => (fails-- > 0 ? { isError: true, content: [{ type: "text", text: "upload failed" }] } : { content: [{ type: "text", text: JSON.stringify({ cdn_url: "https://v3.fal.media/files/up/again.wav" }) }] }), run: (args) => reply(args, { result: { text: "hello" } }) });
  assert.equal((await flaky.call("run_model", stt("https://media.example/a.wav"))).isError, true, "the first copy failed: refused");
  await flaky.call("run_model", stt("https://media.example/a.wav"));
  assert.equal(flaky.asked.uploads.length, 2, "a failed copy is tried again");
  assert.deepEqual(flaky.asked.jobs.map((sent) => sent.args.input.audio_url), ["https://v3.fal.media/files/up/again.wav"]);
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
  const capped = await setup(t, { media });
  for (const [endpoint_id, input] of [
    ["fal-ai/latentsync", { video_url: "https://media.example/clip.mp4", audio_url: "https://media.example/voice.mp3" }],
    ["fal-ai/infinitalk", { image_url: "https://media.example/face.png", audio_url: "https://media.example/voice.mp3", prompt: "a host speaks" }],
    ["fal-ai/ffmpeg-api/merge-audio-video", { video_url: "https://media.example/clip.mp4", audio_url: "https://media.example/voice.mp3" }],
  ]) {
    const refused = await capped.call("run_model", { endpoint_id, input });
    // Nor does fal's OpenAPI for any of them give a length rule: none takes a duration.
    assert.equal(textOf(refused), `mcp:fal/run_model was not sent: fal bills ${endpoint_id} per second, and no rule here names the input that sets the length fal bills; none is derived, as fal's OpenAPI for it gives its input no duration field naming the length in seconds, so a length it names is not read, so a run with a spend cap can't send it. Nothing was sent.`, endpoint_id);
    // A length it names changes nothing: still refused unsent.
    const named = await capped.call("run_model", { endpoint_id, input: { ...input, duration: 0.001 } });
    assert.equal(textOf(named), textOf(refused), `${endpoint_id} with duration 0.001`);
  }
  assert.equal(capped.received("run_model"), 0, "never sent under a cap");
  assert.deepEqual(capped.asked.media, [], "their media were never read");
  const open = await setup(t, { capUsd: null, media, run: (args) => reply(args, { result: { video: { url: "https://v3.fal.media/o.mp4" } } }) });
  await open.call("run_model", { endpoint_id: "fal-ai/latentsync", input: { video_url: "https://media.example/clip.mp4", audio_url: "https://media.example/voice.mp3" } });
  assert.equal(open.received("run_model"), 1, "with no cap it runs");
  assert.deepEqual(await open.turns(), [null], "booked as an unknown charge");
});

test("a music job naming a 10 s length beside a 10 min composition plan is refused unsent under a cap; the plan alone is held at its sections", async (t) => {
  const plan = { positive_global_styles: [], negative_global_styles: [], sections: Array.from({ length: 5 }, () => ({ duration_ms: 120_000 })) };
  const capped = await setup(t, { capUsd: 100 });
  const refused = await capped.call("run_model", { endpoint_id: "fal-ai/elevenlabs/music", input: { music_length_ms: 10_000, composition_plan: plan } });
  assert.equal(textOf(refused), "mcp:fal/run_model was not sent: fal bills fal-ai/elevenlabs/music per minute, and this job's input names both music_length_ms and a composition_plan: a plan sets the song's length and music_length_ms goes only with a prompt (fal's OpenAPI), so send one of them, so a run with a spend cap can't send it. Nothing was sent.");
  const loose = await capped.call("run_model", { endpoint_id: "fal-ai/elevenlabs/music", input: { composition_plan: plan, respect_sections_durations: false } });
  assert.match(textOf(loose), /^mcp:fal\/run_model was not sent: .* respect_sections_durations false, so the model may change its sections' lengths/);
  assert.equal(capped.received("run_model"), 0, "never sent under a cap");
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

test("a talking head whose voice can't be read, or whose rate get_pricing doesn't state, is refused unsent under a cap", async (t) => {
  const run = await setup(t, { media: TALKING_MEDIA });
  const refusedFor = async (job) => {
    const result = await run.call("run_model", job);
    assert.equal(result.isError, true, JSON.stringify(job));
    return textOf(result);
  };
  // Fabric's resolution sets its rate and has no default (its OpenAPI), so a job that sends none, or one fal's model page
  // names no rate for, is not priced.
  for (const resolution of [undefined, "480", "1080p"]) {
    const text = await refusedFor(head(FABRIC, resolution === undefined ? {} : { resolution }));
    assert.match(text, /^mcp:fal\/run_model was not sent: fal bills veed\/fabric-1\.0 per second at a rate its resolution sets/, String(resolution));
  }
  assert.deepEqual(run.asked.media, [], "no voice was read for a rate that can't be priced");
  // A voice that is not at an https URL is never read.
  for (const audio_url of ["http://media.example/voice.mp3", "ftp://media.example/voice.mp3", "", 3, undefined]) {
    const text = await refusedFor(head(OMNIHUMAN, { audio_url }));
    assert.match(text, /^mcp:fal\/run_model was not sent: fal bills fal-ai\/bytedance\/omnihuman\/v1\.5 per second of the video it makes, as long as the voice at its audio_url, and this job's audio_url is not an https URL on fal\.media/, String(audio_url));
  }
  // A readable voice off fal's own media is never read either: fal fetches it again, and another host could serve fal a
  // longer voice than the one this read measured.
  const elsewhere = await refusedFor(head(FABRIC, { resolution: "480p", audio_url: "https://media.example/voice.mp3" }));
  assert.equal(elsewhere, "mcp:fal/run_model was not sent: fal bills veed/fabric-1.0 per second of the video it makes, as long as the voice at its audio_url, and this job's audio_url is not an https URL on fal.media, written as fal answered it (a voice fal made, or one uploaded to fal): the voice's length is read before the call and fal fetches it again, and only fal's own media is known to serve the same file both times, so a run with a spend cap can't send it. Nothing was sent.");
  assert.deepEqual(run.asked.media, [], "never read");
  // A voice whose length can't be read: not there, not media, a WAV whose fields disagree, an ISO file (whose only
  // length is the one its header states), or refused by the reader (too big, a private host, its deadline): fail closed.
  for (const audio_url of ["https://v3.fal.media/files/gone.mp3", "https://v3.fal.media/files/page.html", "https://v3.fal.media/files/forged.wav", "https://v3.fal.media/files/voice.m4a"]) {
    const text = await refusedFor(head(FABRIC, { resolution: "480p", audio_url }));
    assert.equal(text, `mcp:fal/run_model was not sent: fal bills veed/fabric-1.0 per second of the voice at its audio_url, and the length of ${audio_url} could not be read, so a run with a spend cap can't send it. Nothing was sent.`);
  }
  assert.equal(run.received("run_model"), 0, "nothing was sent");
  assert.deepEqual(await run.records(), [], "nothing booked");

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

test("submit_jobs is held at the sum of its jobs; one job that can't be priced refuses the whole call under a cap", async (t) => {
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

  const refused = await run.call("submit_jobs", { requests: [...requests.slice(0, 1), { index: 1, endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } }] });
  assert.equal(textOf(refused), "mcp:fal/submit_jobs was not sent: fal bills fal-ai/whisper per compute second, which can't be known before the job runs, so a run with a spend cap can't send it. Nothing was sent.");
  assert.equal(run.received("submit_jobs"), 1, "the second call never reached fal");
});

test("submit_jobs books each job by its own outcome: a replayed or rejected one $0", async (t) => {
  const run = await setup(t, { run: (args) => ({ content: [{ type: "text", text: JSON.stringify({ results: [{ index: 0, endpoint_id: "fal-ai/ideogram/v3", status: "submitted", request_id: "r0", submission_replayed: false }, { index: 1, endpoint_id: TTS, status: "submitted", request_id: "r1", submission_replayed: true }, { index: 2, endpoint_id: KLING, status: "rejected", error: { type: "validation_error" } }] }) }] }) });
  await run.call("submit_jobs", { requests: [{ index: 0, endpoint_id: "fal-ai/ideogram/v3", input: { rendering_speed: "TURBO", prompt: "x" } }, { index: 1, endpoint_id: TTS, input: { text: "a".repeat(1000) } }, { index: 2, endpoint_id: KLING, input: { prompt: "w", duration: "10" } }] });
  near(run.admits[0].holdUsd, 0.03 + 0.1 + 0.7, "held at the sum");
  await run.settleOpen();
  assert.deepEqual(await run.turns(), [0.03], "only the job fal accepted anew");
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
/** A job fal's content policy refused, as fal's wait_for_jobs entry reads (its field errors beside its status). */
const contentPolicyEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "failed", terminal: true, job_outcome: "failed", rejection: "content_policy", http_status: 422, field_errors: [{ path: ["body", "prompt"], message: "The content could not be processed because it contained material flagged by a content checker.", type: "content_policy_violation" }], field_error_codes: ["content_policy_violation"], error: "No output was produced." });
/** A job fal failed on its input's validation, naming the job. */
const validationEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "failed", terminal: true, job_outcome: "failed", http_status: 422, field_errors: [{ path: ["body", "aspect_ratio"], message: "Input should be '1:1', '16:9' or '9:16'", type: "literal_error" }], field_error_codes: ["literal_error"], error: "Input validation failed." });
/** A job that failed after it ran, for no reason of its input. */
const failedEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "failed", terminal: true, job_outcome: "failed", http_status: 500, error: "Internal server error." });
const runningEntry = (request_id, index = 0) => ({ index, endpoint_id: NANO, request_id, status: "in_progress", terminal: false, job_outcome: "pending" });
/** `promise`, or a failure after `ms`: a call left waiting on a step that never settles fails the test, never hangs it. */
const within = (promise, ms = 30_000, what = "the call") => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} still waiting after ${ms} ms`)), ms).unref())]);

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
  await run.call("wait_for_jobs", { request_ids: ["req-1"] });
  assert.deepEqual(await run.turns(), [0.3], "booked once: a second release, and an answer after it, book nothing more");
  assert.equal((await run.records()).filter((r) => r.kind === "runner.turn").length, 1, "one charge row");
  assert.deepEqual(run.settles, [run.admits[0].id], "its step settled once");
});

test("submit_jobs is booked once, when each of its jobs has ended or the claim lets the run go, at the sum of each job's own charge", async (t) => {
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
  assert.equal(run.admits[0].pending, true, "admitted pending");
  await run.call("wait_for_jobs", { request_ids: ["req-0", "req-1", "req-2"] });
  assert.deepEqual(await run.turns(), [], "one job still running: the call is not settled yet");
  await run.settleOpen();
  const turns = await run.turns();
  assert.equal(turns.length, 1, "settled once");
  near(turns[0], 0.15 + 0.15 + 0.35, "the completed job's 1 image, the content policy refused one at its price (1 image), the one still running at its hold");
  await run.call("wait_for_jobs", { request_ids: ["req-2"] });
  await run.settleOpen();
  assert.equal((await run.turns()).length, 1, "nothing more");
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
  const run = await setup(t, { run: () => submittedReply("req-1"), ends: () => waitedReply(completedEntry("req-1", 1)), turnWriteFailures: 1 });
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

for (const mode of ["gate", "shadow"]) test("a quiet meter read with a protocol error stays out of result moderation in " + mode, async t => {
  const questions = [];
  const run = await setup(t, {
    resultGuard: { mode, runId: "run-a", agentId: "agent-a", check: async q => { questions.push(q); return { verdict: "allow" }; } },
    gate: (_url, message) => message?.params?.name === "get_pricing" ? { status: 502, body: { error: "ERROR-A" } } : undefined,
  });
  const result = await run.call("run_model", { endpoint_id: "fal-ai/ideogram/v3", input: { prompt: "TEXT-A" } });
  assert.match(textOf(result), /could not be read/);
  assert.ok(run.received("get_pricing") > 0);
  assert.equal(run.received("run_model"), 0);
  assert.deepEqual(questions, []);
});
