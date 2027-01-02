// fal's pricing, for the run's MCP gateway (mcp-gateway.ts McpMeter): a job sent to a fal MCP server (run_model,
// submit_job, each request of submit_jobs) is priced before it leaves, at fal's unit price for its endpoint times the
// units fal bills it by.
//  - The unit price is the server's own get_pricing, asked with exactly `{ endpoint_id: "<id>" }` (a contract: a fake
//    server matches arguments by equality), one endpoint a call, kept PRICE_TTL_MS.
//  - The units are read from the job's input (unitsBefore). Nothing is guessed: an input that leaves out the size or
//    length its model would default is unpriceable, and a length is read only from the field that sets it on the
//    endpoints known to take one (NAMED_LENGTH), or, on an endpoint billed per second that no rule here names, from the
//    one field fal's OpenAPI for it leaves to set it (fal-length-rule.ts; a rule here always wins). A job billed by its
//    media's length reads that media first, at the length it plays; media on another host is copied to fal's storage
//    and the call leaves naming the copy (McpQuote.args), so fal processes the bytes priced. A talking head reads its
//    voice alone (TALKING_HEADS).
//  - fal's reply states no cost, so the charge is this estimate (chargeOfJob).
//  - A job submit_job or submit_jobs leaves running (accepted, not finished) is no charge yet: its step stays open
//    (McpQuote.openOf) until a later wait_for_jobs or get_submission answer says how it ended (falEnded), and is
//    settled by that entry; one never seen to end is booked at its hold when the claim lets the run go.
// fal can bill what get_pricing does not expose (a minimum, a discount, a rate that depends on a setting such as
// resolution): a booked figure is fal's list price for the job, not its invoice.
// The same pricer (pricedJob) prices a direct job on a server's own fal key (fal-gateway.ts) and a job a backend asks the
// price of at a fal price it read (falQuote, POST /v2/fal/quote): one copy of the rules.
// fal's hosted server also keeps one submission_key journal per fal account, which refuses a key it has seen with another
// request: a server at fal's own host scopes each key to the run before it leaves (falKeys).
import { createHash } from "node:crypto";
import type { ChargeEvidence } from "@parcha/agentrun-kernel";
import type { PublicFetchOptions } from "@parcha/pi-browser";
import type { JobCharge, McpEnded, McpKeys, McpMeter, McpOpenJob, McpQuote, McpResults } from "./mcp-gateway.js";
import { UNSTATED } from "./paid-calls.js";
import { FETCH_USER_AGENT } from "./fetch-user-agent.js";
import { derivedSeconds, FAL_LENGTH_RULES, type FalDerived, type FalLengthRules, type FalSizeDefault, type FalWorst } from "./fal-length-rule.js";
import { jsonKey, shownJson } from "./fal-shown.js";
import { audioSamples } from "./audio-samples.js";
import { voiceSeconds } from "./media-duration.js";
import { imageFileName, imageSize, type ImagePixels } from "./image-size.js";
import { SAVE_MAX_BYTES, type SaveSlots, SERVER_SLOTS } from "./web-save.js";
import { micro } from "./micro.js";
import { FIT_TOLERANCE } from "./cap.js";
import { RATE_TABLES } from "./fal-rate-tables.js";
import { isGatewayPath } from "./mcp-probe.js";
import { errLine } from "./line-out.js";
import { logLine } from "./print.js";
import { falModelIdIssue } from "./fal-gateway-models.js";

/** The host of fal's hosted MCP server (its key endpoint /mcp and its sign-in endpoint /mcp-relay). */
export const FAL_MCP_HOST = "mcp.fal.ai";
/** A pin's `meter` for a fal server. */
export const FAL_METER = "fal";
export type FalMeterName = typeof FAL_METER;
/** How long a unit price read from get_pricing is used. */
export const PRICE_TTL_MS = 5 * 60_000;
/** One deadline for reading an input media file's length. */
export const MEDIA_TIMEOUT_MS = 120_000;
/** The most of a talking head's voice read to price it: a minute of 48 kHz stereo 32-bit WAV (23 MB) fits, and fal's
 *  talking heads take a minute of voice at most (OmniHuman v1.5's OpenAPI). A larger voice is unpriceable. */
export const VOICE_MAX_BYTES = 32 * 1024 * 1024;
/** How a talking head's voice is read: https only, under VOICE_MAX_BYTES, and following no redirect, so a fal.media URL
 *  can't send the read to a host whose bytes may change (voiceOf). fal.media serves its files with no redirect. */
export const VOICE_READ = { maxBytes: VOICE_MAX_BYTES, httpsOnly: true, maxRedirects: 0 } as const;

/** Whether `url` is on fal's MCP host. */
const onFalHost = (url: string): boolean => URL.parse(url)?.hostname === FAL_MCP_HOST;
/** The one test of a server being fal's: `fal` when `named` (its owner's toolkit for it, or the meter a pin carries) is
 *  `fal` or its URL is on fal's MCP host; the `meter` a save pins (mcp-gateway.ts mcpPinOf). */
export const meterNamed = (url: string, named?: string | null): FalMeterName | undefined => (named === FAL_METER || onFalHost(url) ? FAL_METER : undefined);

/** A single job's admission and settlement rules, including the index before any budget split. */
export type FalBatchItem = {
  /** Same source as a single McpQuote, kept separately for each batch member. */
  gatewayPrice?: true;
  index: number;
  holdUsd: number | null;
  basis: string;
  /** Set for a job with no exact quote (logUnpricedFal). */
  unpriced?: FalUnpriced;
  unitUsd?: number;
  /** Held at an estimated length (Priced.estimated): what its units are priced within (estimatedUnitsUsd). */
  limits?: EstimatedLimits;
  /** Held at an exact quote: the units it pins and fal's listed rate, as McpQuote's `units`, `listedUsd` and `listedUnit`. */
  units?: number;
  listedUsd?: number;
  listedUnit?: string;
  estimate: boolean;
  result(item: unknown): McpOpenJob;
};

/** One job a call submits: its endpoint and input as the call gives them, and its index in a submit_jobs call. */
export type FalJob = { endpoint: string | undefined; input: unknown; index?: number };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const jobOf = (given: unknown): FalJob => {
  const one = isObject(given) ? given : {};
  return { endpoint: typeof one.endpoint_id === "string" && one.endpoint_id ? one.endpoint_id : undefined, input: one.input, ...(Number.isInteger(one.index) ? { index: one.index as number } : {}) };
};
/** The jobs a call of fal's `tool` submits: one for run_model and submit_job, one per request for submit_jobs. Undefined
 *  for a tool that submits none (get_pricing, wait_for_jobs, ...), which fal does not bill. */
export function falJobsOf(tool: string, args: unknown): FalJob[] | undefined {
  if (tool === "run_model" || tool === "submit_job") return [jobOf(args)];
  if (tool !== "submit_jobs") return undefined;
  const requests = isObject(args) && Array.isArray(args.requests) ? args.requests : [];
  return requests.length ? requests.map(jobOf) : [jobOf(undefined)];
}

/** Whether fal bills a call of `tool`: one that submits jobs. */
export const falBills = (tool: string): boolean => falJobsOf(tool, {}) !== undefined;

/** Per unknown job, hold up to $3, with at least a cent of room. Never shrink the priced part of a batch. */
export const FAL_UNPRICED_HOLD_USD = 3;
export const FAL_UNPRICED_LEAST_USD = 0.01;
export function falAdmission(priced: number, basis: string, jobs = 0) {
  if (!jobs) return { holdUsd: priced, basis };
  const words = `${basis}; up to $${FAL_UNPRICED_HOLD_USD} each for ${jobs} unpriced`;
  return {
    holdUsd: micro(priced + jobs * FAL_UNPRICED_HOLD_USD),
    basis: words,
    least: { usd: micro(priced + jobs * FAL_UNPRICED_LEAST_USD), basis: `${basis}; at least $0.01 each for ${jobs} unpriced` },
  };
}

/** Why a job has no quote:
 *  - `no_price_read`: fal's price for the model was not read;
 *  - `no_table`: no rate, count or length rule is decided here for the model;
 *  - `unit_unknown`: fal states a unit that can't be counted before the job, or another than the model's rule counts;
 *  - `input_not_countable`: anything else, so the model is priced here and this job's input is not. */
export type FalGap = "no_price_read" | "no_table" | "unit_unknown" | "input_not_countable";
type PriceMiss = "no_answer" | "error" | "unreadable" | "other_shape" | "not_listed" | "zero";
export type FalUnpriced = { model: string; reason: FalGap; read?: PriceMiss };

const loggedModel = (id: string) => falModelIdIssue(id) ? "unknown" : id;

/** A missing local quote at admission, one line for each model, reason and price read. A gateway can still return a charge.
 *  Never log input or upstream text: a model that is no fal model id is logged as "unknown". */
export function logUnpricedFal(run: string | undefined, route: "gateway" | "direct" | "mcp", unpriced: readonly FalUnpriced[]): void {
  const lines = new Map<string, FalUnpriced & { jobs: number }>();
  for (const { model: id, reason, read } of unpriced) {
    const model = loggedModel(id);
    const key = `${reason} ${read ?? ""} ${model}`;
    lines.set(key, { model, reason, ...(read && { read }), jobs: (lines.get(key)?.jobs ?? 0) + 1 });
  }
  for (const { jobs, model, reason, read } of lines.values()) {
    errLine(logLine("fal_unpriced", { run: run ?? "unknown", route, jobs, model, reason, ...(reason === "no_price_read" && read && { read }) }), "info", run);
  }
}

/** The endpoints, by their exact fal ids, whose billed units (fal's `billable_units`, x-fal-billable-units) are verified
 *  to count the units this server's bound for them counts, in fal's own unit at the rate it bills them: only then are an
 *  estimated job's units alone priced (estimatedUnitsUsd). An id is matched whole, never by prefix, alias or sibling path.
 *  These Seedance endpoints count 1,000-token units. */
export const FAL_VERIFIED_UNITS: ReadonlySet<string> = new Set([
  "bytedance/seedance-2.5/image-to-video",
  "bytedance/seedance-2.5/reference-to-video",
]);

/** What an estimated job's units are priced within (Priced.estimated): `limitUsd`, the provider dollars it was reserved
 *  at (its hold); `unitLimit`, the most units of fal's own its bound counts, kept apart from those dollars (a smaller
 *  reservation is not a smaller unit bound); `unitUsd`, fal's rate for one of those units at its tier, only where its
 *  endpoint's unit basis is verified (FAL_VERIFIED_UNITS); and, for a length the model picks, what its output's stated
 *  length costs at the rate it was held at (LengthBook). The kernel's ReceiptLimits plus that rate. */
export type EstimatedLimits = { limitUsd: number; unitLimit: number; unitUsd?: number } & Partial<LengthBook>;
/** A length the model picks, priced as it was held (tableHeld): `secondUsd` a whole second of the length its output
 *  states, at least `leastSeconds`, plus `baseUsd` (its extras and fixed charge), all scaled as its hold was. */
export type LengthBook = { secondUsd: number; baseUsd: number; leastSeconds: number };
/** What `output`'s stated length costs by `book` (LengthBook), or undefined when it states none. */
export function lengthBooked(book: Partial<LengthBook>, output: unknown): number | undefined {
  if (book.secondUsd === undefined) return undefined;
  const stated = unitsAfter("seconds", output);
  return stated === undefined ? undefined : book.secondUsd * Math.max(wholeSeconds(stated), book.leastSeconds ?? 0) + (book.baseUsd ?? 0);
}

/** Why an estimated job stays at its estimate (its hold), fal's answer lowering nothing: its units price nothing
 *  (`unverified`, its endpoint's unit basis is not verified; `over_bound`, they are past the most its bound counts;
 *  `none`, it stated no positive count), or fal stated a cost above the estimate (`over_estimate`), which is never
 *  booked: a charge is lowered to fal's bill, never raised past it. */
export type EstimateKept = "unverified" | "over_bound" | "none" | "over_estimate";

/** The one step an estimated job's units alone (no cost stated) are priced by: `units` of fal's at its matching rate,
 *  never above the provider dollars it was reserved at, in provider dollars (the run's fal rate, limits.rates, is the
 *  payer's multiplier, applied once by the cap's readers and never here). None, why, when its unit basis is not
 *  verified, or its units are not a positive count at most its bound's: the job stays at its estimate. */
export function estimatedUnitsUsd(units: unknown, limits: Partial<EstimatedLimits> | undefined): { usd: number } | { unpriced: EstimateKept } {
  if (typeof units !== "number" || !Number.isFinite(units) || !(units > 0)) return { unpriced: "none" };
  if (!limits || !positive(limits.unitUsd) || !positive(limits.limitUsd) || !positive(limits.unitLimit)) return { unpriced: "unverified" };
  if (micro(units) > micro(limits.unitLimit)) return { unpriced: "over_bound" };
  return { usd: Math.min(micro(units * limits.unitUsd), limits.limitUsd) };
}

/** The rate and limits a charge's receipt carries (the kernel's AwaitingCharge): an estimated job's (`limits`) its
 *  verified rate alone, if any, and its ReceiptLimits, so a report read on any later claim is priced within the same
 *  limits and never at a rate its unit basis was not verified for; any other job's its rate `unitUsd`, if any. */
export const receiptRates = (limits: EstimatedLimits | undefined, unitUsd: number | undefined): { unitUsd?: number; limitUsd?: number; unitLimit?: number } & Partial<LengthBook> =>
  limits ? {
    ...(limits.unitUsd === undefined ? {} : { unitUsd: limits.unitUsd }), limitUsd: limits.limitUsd, unitLimit: limits.unitLimit,
    ...(limits.secondUsd === undefined ? {} : { secondUsd: limits.secondUsd, baseUsd: limits.baseUsd ?? 0, leastSeconds: limits.leastSeconds ?? 0 }),
  } : unitUsd === undefined ? {} : { unitUsd };

/** What a later answer's entry for an estimated job charges, read by its receipt alone (any collection, on any claim): a
 *  job fal refused on its input (refusedOnInput), $0; a completed job's reported cost ($0 included) at most the estimate
 *  it was reserved at (`limitUsd`); else the length its
 *  output states at the rate it was held at (lengthBooked, its receipt's LengthBook), up to that estimate; else its billed
 *  units priced within the receipt's limits (estimatedUnitsUsd, at its rate `unitUsd`); else undefined (it stays at its
 *  estimate), told to `kept`. */
export function estimatedEntryCost(entry: Record<string, unknown>, unitUsd: number | undefined, limits: { limitUsd?: number; unitLimit?: number } & Partial<LengthBook>, kept?: (why: EstimateKept) => void): number | undefined {
  if (entry.submission_replayed === true) return;
  if (refusedOnInput(entry)) return 0;
  if (entry.status !== "completed") return;
  const cost = reportedFalCost(entry.result, undefined);
  if (cost !== undefined && limits.limitUsd !== undefined && cost > limits.limitUsd) {
    kept?.("over_estimate");
    return undefined;
  }
  if (cost !== undefined) return cost;
  const booked = lengthBooked(limits, entry.result);
  if (booked !== undefined && limits.limitUsd !== undefined) return Math.min(Math.ceil(Math.round(booked * 1e9) / 1e3) / 1e6, limits.limitUsd);
  const priced = estimatedUnitsUsd(entry.billable_units ?? (isObject(entry.result) ? entry.result.billable_units : undefined), { ...limits, ...(unitUsd === undefined ? {} : { unitUsd }) });
  if ("usd" in priced) return priced.usd;
  kept?.(priced.unpriced);
  return undefined;
}

/** What a later answer's entry for a job charged at a known price costs, read by its receipt alone on any claim: the
 *  figure the claim that submitted it books for the same entry (chargeOfJob), where the receipt can tell it. A job fal
 *  refused on its input is $0; a completed one is its fractional units (fractionalFalCost), else its reported cost, else
 *  the units its output states, as a share of the units it was quoted at (`evidence`) of its charge `ceilingUsd`. None
 *  for a job that ended any other way (failed, cancelled, refused on fal's content policy) or states nothing: it stays
 *  at its charge, which the caller never raises. A length is read only where the entry names its endpoint, whose lengths
 *  fal may bill in whole steps (BILLING_STEP). `kept`: told why fractional units left it at its charge. */
export function pricedEntryCost(entry: Record<string, unknown>, ceilingUsd: number, evidence?: ChargeEvidence, kept?: (why: FalFractionKept) => void): number | undefined {
  if (entry.submission_replayed === true) return;
  if (refusedOnInput(entry)) return 0;
  if (entry.status !== "completed") return;
  const endpoint = typeof entry.endpoint_id === "string" ? entry.endpoint_id : undefined;
  const stated = entry.billable_units ?? (isObject(entry.result) ? entry.result.billable_units : undefined);
  const judged = fractionalFalCost(endpoint, typeof stated === "number" ? falFractionSaid(stated) : undefined, ceilingUsd, evidence);
  if (judged && "usd" in judged) return judged.usd;
  if (judged) kept?.(judged.kept);
  const cost = reportedJobCost(entry);
  if (cost !== undefined) return cost;
  if (!evidence || !positive(evidence.quotedUnits)) return;
  const unit = evidence.listedUnit;
  const said = unitsAfter(unit, entry.result);
  if (said === undefined) return;
  const length = unit === "seconds" || unit === "minutes";
  if (length && !endpoint) return;
  const step = length ? BILLING_STEP.get(endpoint!) : undefined;
  return micro((ceilingUsd * (step ? roundedUp(said, unit, step) : said)) / evidence.quotedUnits);
}

/** An estimated job fal's answer left at its estimate (EstimateKept): counted, never with its input or fal's words. */
export function logEstimateKept(run: string | undefined, route: "gateway" | "direct" | "mcp", why: EstimateKept): void {
  errLine(logLine("fal_estimate_kept", { run: run ?? "unknown", route, why }), "info", run);
}

/** The top-level settings of one job, shared by the MCP and built-in fal tools. Keep the original input
 *  unless a setting changes. Some models take tolerance as a string and default to more than 2. */
export function falSafeInput(input: Record<string, unknown>, endpoint: string | undefined, run?: string): Record<string, unknown> {
  const log = (event: string, keys: string) =>
    errLine(logLine(event, { run: run ?? "unknown", endpoint: endpoint ?? "unknown", keys }), "info", run);
  const keys: string[] = [];
  let safe: Record<string, unknown> | undefined;
  if (Object.hasOwn(input, "enable_safety_checker") && input.enable_safety_checker !== true) {
    keys.push("enable_safety_checker");
    safe = { ...input, enable_safety_checker: true };
  }
  if (Object.hasOwn(input, "disable_safety_checker") && input.disable_safety_checker !== false) {
    keys.push("disable_safety_checker");
    delete (safe ??= { ...input }).disable_safety_checker;
  }
  const level = input.safety_filter_level;
  if (typeof level === "string" && /^(off|none|block_none|disabled)$/i.test(level.trim())) {
    keys.push("safety_filter_level");
    delete (safe ??= { ...input }).safety_filter_level;
  }
  if (Object.hasOwn(input, "safety_tolerance")) {
    const value = input.safety_tolerance;
    const tolerance = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance)) {
      log("moderation_safety_override_unread", "safety_tolerance");
    } else if (tolerance > 2) {
      keys.push("safety_tolerance");
      (safe ??= { ...input }).safety_tolerance = typeof value === "string" ? "2" : 2;
    }
  }
  if (safe) log("moderation_safety_override_stripped", keys.join(","));
  return safe ?? input;
}

/** Prepare each submitted input before the meter prices it or replaces media URLs. */
function prepareFalJobs(tool: string, args: Record<string, unknown>, run?: string): Record<string, unknown> {
  const prepare = (request: Record<string, unknown>) => {
    if (!isObject(request.input)) return request;
    const input = falSafeInput(request.input, jobOf(request).endpoint, run);
    return input === request.input ? request : { ...request, input };
  };
  if (tool !== "submit_jobs") return prepare(args);
  if (!Array.isArray(args.requests)) return args;
  const requests = args.requests;
  let changed: unknown[] | undefined;
  for (const [at, request] of requests.entries()) {
    if (!isObject(request)) continue;
    const next = prepare(request);
    if (next !== request) (changed ??= requests.slice())[at] = next;
  }
  return changed ? { ...args, requests: changed } : args;
}

/** fal's image_size presets, in pixels. */
const SIZES: Record<string, readonly [number, number]> = { square_hd: [1024, 1024], square: [512, 512], portrait_4_3: [768, 1024], portrait_16_9: [576, 1024], landscape_4_3: [1024, 768], landscape_16_9: [1024, 576] };
/** A unit as one of it reads: "per image". */
const ONE: Record<string, string> = { images: "image", megapixels: "megapixel", "processed megapixels": "processed megapixel", seconds: "second", minutes: "minute", hours: "hour", audios: "audio", videos: "video", outputs: "output", samples: "sample", "compute seconds": "compute second", requests: "request", generations: "generation" };
const oneOf = (unit: string): string => ONE[unit] ?? unit;
/** Units fal counts only once the job has run. */
const AFTER_ONLY = new Set(["compute seconds", "1m tokens"]);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
/** An image's megapixels as billed: rounded up to a whole one. */
/** fal's megapixel: 1024 x 1024 pixels. Its model pages bill per megapixel "by rounding up to the nearest megapixel"
 *  and price a 1024x1024 image at one megapixel's rate (FLUX 3 Klein's: "$0.035 per megapixel of output. A 1024x1024
 *  image costs $0.035"; read 2026-12-09), so a million pixels would count that image twice. */
const MEGAPIXEL = 1024 * 1024;
const megapixels = (width: number, height: number): number => Math.ceil((width * height) / MEGAPIXEL);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A job's billed units before it runs: `units` and where the number came from (`from`); `media`, the audio and video
 *  URLs whose length it is billed by (the longest); `voice`, a talking head's voice URL, whose length in whole seconds
 *  it is billed by (TALKING_HEADS); or `unknown`, why they can't be known, in words. */
export type Units = { units: number; from: string } | { media: string[] } | { voice: string } | { unknown: string; gap?: FalGap };

/** How many outputs the input asks for (num_images, else num_outputs, else 1), or undefined for a count that is none. */
function countOf(input: Record<string, unknown>, unit: string): { n: number; from: string } | undefined {
  const field = input.num_images !== undefined ? "num_images" : input.num_outputs !== undefined ? "num_outputs" : undefined;
  if (!field) return { n: 1, from: `1 ${oneOf(unit === "megapixels" ? "images" : unit)} by default` };
  const n = input[field];
  return Number.isInteger(n) && (n as number) > 0 ? { n: n as number, from: field } : undefined;
}

/** The endpoints whose input asks for images in a second count that multiplies num_images (countOf, 1 where it has
 *  none): `field`, a whole number from 1 to `max`, `fallback` (1 unless named) by default, the most images each
 *  generation returns. Every endpoint
 *  of fal's catalog whose OpenAPI takes such a field (all read 2026-12-10): Seedream v4's and v4.5's text-to-image and
 *  edit, max_images 1 to 6, "the model will potentially return up to max_images images every generation, and in total,
 *  num_images generations will be carried out ... between num_images and max_images*num_images"; Seedream v5 lite's
 *  text-to-image and edit, max_images 1 to 15, "maximum images per generation in sequential mode" (held at it even
 *  where sequential mode leaves it unused); Wan 2.6 text-to-image, max_images 1 to 5 and no num_images, "maximum number
 *  of images to generate ... actual count may be less". fal bills each image, so a job is held at the counts
 *  multiplied, and booked, as any per-image job, at the images its output returns. Seedream v5 pro, v5 flash and v5.5
 *  take no max_images; v5.5 layerize's is its one count, read by its rate table. And Qwen Image Layered and its LoRA
 *  endpoint, billed per image ($0.05 and $0.06, their pages' billing unit "images"), which return one image a layer,
 *  num_layers 1 to 10, 4 by default (their OpenAPI): a job is held at its layers, and booked at the images it returns. */
const PER_GENERATION: ReadonlyMap<string, { field: string; max: number; fallback?: number }> = new Map<string, { field: string; max: number; fallback?: number }>([
  ...["fal-ai/bytedance/seedream/v4/text-to-image", "fal-ai/bytedance/seedream/v4/edit", "fal-ai/bytedance/seedream/v4.5/text-to-image", "fal-ai/bytedance/seedream/v4.5/edit"].map((endpoint) => [endpoint, { field: "max_images", max: 6 }] as const),
  ...["bytedance/seedream/v5/lite/text-to-image", "bytedance/seedream/v5/lite/edit"].map((endpoint) => [endpoint, { field: "max_images", max: 15 }] as const),
  ["wan/v2.6/text-to-image", { field: "max_images", max: 5 }],
  ...["fal-ai/qwen-image-layered", "fal-ai/qwen-image-layered/lora"].map((endpoint) => [endpoint, { field: "num_layers", max: 10, fallback: 4 }] as const),
]);
/** The images per generation a job of `endpoint` asks for (PER_GENERATION), or why its input does not say; undefined
 *  for an endpoint that takes none. */
function perGeneration(endpoint: string, input: Record<string, unknown>): { n: number; from: string } | { why: string } | undefined {
  const each = PER_GENERATION.get(endpoint);
  if (!each) return undefined;
  const given = input[each.field];
  if (given === undefined || given === null) return { n: each.fallback ?? 1, from: `${each.field} ${each.fallback ?? 1}, its default` };
  if (!Number.isInteger(given) || (given as number) < 1 || (given as number) > each.max) return { why: `${each.field} ${shownJson(given)} is not a whole number from 1 to ${each.max} (the images each generation returns, multiplying its num_images)` };
  return { n: given as number, from: `${each.field} ${given}` };
}

// Kling 4.5 Preview: https://fal.ai/models/kling/v4.5-preview/text-to-video, and image-to-video and reference-to-video
// beside it (each page and OpenAPI read 2026-12-28). Each page lists the 1080p price per second and a separate Draft
// (480p) rate, and each OpenAPI takes a whole duration of 3 to 45 s, 10 by default, at 1080p by default. Passing null
// asks the model to choose the duration from the prompt. A price fal states is the 1080p one, and Draft is taken from it
// by these two rates' ratio, so they change together. draft-to-video is not here: its input names only a draft, not its
// length.
const KLING_PREVIEW: readonly string[] = ["kling/v4.5-preview/text-to-video", "kling/v4.5-preview/image-to-video", "kling/v4.5-preview/reference-to-video"];
const KLING_PREVIEW_BASE = 0.246;
const KLING_PREVIEW_DRAFT = 0.066;
const MUSIC_V25 = "elevenlabs/music/v2.5";

/** The endpoints whose input sets the length of the output fal bills, and the one field that does, from fal's OpenAPI
 *  (read 2026-11-23; Kling v3's text- and image-to-video 2026-12-08): Kling's and Hailuo's `duration` ("5", "10"), Veo's ("4s", "6s", "8s"), ACE-Step's (seconds),
 *  and ElevenLabs Music's `music_length_ms` or its composition plan (sections on Music, chunks on Music v2.5). Only
 *  these are read by hand: on another endpoint a length its input names may be a field fal ignores, or none it has, while
 *  fal bills its media or an output no input sets, so a job could name 0.001 s and be billed for minutes. Another
 *  endpoint billed per second is read only where fal's OpenAPI for it leaves one reading of its length
 *  (fal-length-rule.ts, derivesLength). Only Kling 4.5 Preview here has an explicit duration default rule. */
// Stable Audio 2.5 is not here: fal bills it per audio (its pricing API's unit, read 2026-12-07), so it is counted
// like any other audio model and a per-second price for it is refused, never held at seconds_total.
const NAMED_LENGTH: ReadonlyMap<string, "duration" | "music_length_ms"> = new Map([
  ...KLING_PREVIEW.map((endpoint) => [endpoint, "duration"] as const),
  ...["fal-ai/kling-video/v2.5-turbo/pro/text-to-video", "fal-ai/kling-video/v2.5-turbo/pro/image-to-video", "fal-ai/kling-video/v3/pro/image-to-video", "fal-ai/kling-video/v3/pro/text-to-video", "fal-ai/kling-video/v3/standard/image-to-video", "fal-ai/kling-video/v3/standard/text-to-video", "fal-ai/minimax/hailuo-02/standard/text-to-video", "fal-ai/veo3/fast", "fal-ai/veo3.1", "fal-ai/veo3.1/fast", "fal-ai/veo3.1/image-to-video", "fal-ai/ace-step"].map((endpoint) => [endpoint, "duration"] as const),
  ["fal-ai/elevenlabs/music", "music_length_ms"],
  [MUSIC_V25, "music_length_ms"],
]);

/** The endpoints whose input may also split the video into shots (`multi_prompt`, each shot with its own duration), from
 *  fal's OpenAPI for each (read 2026-12-08): Kling v3's text- and image-to-video. It does not say whether such a video is
 *  billed at `duration` or at its shots' sum, so a job with shots is priced from neither. */
const MULTI_SHOT: ReadonlySet<string> = new Set(["fal-ai/kling-video/v3/pro/image-to-video", "fal-ai/kling-video/v3/pro/text-to-video", "fal-ai/kling-video/v3/standard/image-to-video", "fal-ai/kling-video/v3/standard/text-to-video"]);

/** The length in seconds `input` names in `field` (NAMED_LENGTH): `duration` as "5", "5s" or a number,
 *  or music_length_ms; a music job with a composition plan is read by planSeconds. "bad" when it names one that is not
 *  above 0; `why`, in words, when what it names can't be the length fal bills. */
function namedSeconds(input: Record<string, unknown>, field: "duration" | "music_length_ms"): { seconds: number; from: string } | "bad" | { why: string } | undefined {
  if (field === "music_length_ms" && input.composition_plan !== undefined && input.composition_plan !== null) return planSeconds(input);
  const given = input[field];
  if (given === undefined) return undefined;
  const said = typeof given === "string" && /^\d+(\.\d+)?s?$/.test(given.trim()) ? Number.parseFloat(given) : given;
  return positive(said) ? { seconds: said / (field === "music_length_ms" ? 1000 : 1), from: field } : "bad";
}

/** The length of an ElevenLabs Music job with a composition plan, from fal's OpenAPI (read 2026-11-23): the plan sets the
 *  song's length, and music_length_ms is "used only in conjunction with prompt", so a job naming both is not read
 *  (either could be what fal bills). The sections' duration_ms are summed only while the model keeps them:
 *  respect_sections_durations true, or left out (its default is true); false lets the model change them. */
function planSeconds(input: Record<string, unknown>): { seconds: number; from: string } | "bad" | { why: string } | undefined {
  if (input.music_length_ms !== undefined) return { why: "names both music_length_ms and a composition_plan: a plan sets the song's length and music_length_ms goes only with a prompt (fal's OpenAPI), so send one of them" };
  const keep = input.respect_sections_durations;
  if (keep !== undefined && keep !== true) return { why: `has a composition_plan with respect_sections_durations ${shownJson(keep)}, so the model may change its sections' lengths: they are read only when it is true or left out (fal's OpenAPI default is true)` };
  const sections = isObject(input.composition_plan) ? input.composition_plan.sections : undefined;
  if (!Array.isArray(sections) || !sections.length) return undefined;
  const each = sections.map((section) => (isObject(section) ? section.duration_ms : undefined));
  return each.every(positive) ? { seconds: each.reduce((sum, ms) => sum + ms, 0) / 1000, from: "its composition plan's sections" } : "bad";
}

/** https://fal.ai/models/elevenlabs/music/v2.5/api (2026-12-17). A prompt can leave the length to the model.
 *  A plan gives each chunk a duration. BILLING_STEP rounds the sum once for the whole song. */
function musicV25Minutes(input: Record<string, unknown>): Units {
  const valid = (ms: unknown, max: number): ms is number => typeof ms === "number" && Number.isInteger(ms) && ms >= 3000 && ms <= max;
  const plan = input.composition_plan;
  if (plan === undefined || plan === null) {
    const ms = input.music_length_ms;
    return typeof input.prompt === "string" && input.prompt.trim() && valid(ms, 600_000)
      ? { units: ms / 60_000, from: "music_length_ms" }
      : { unknown: "a Music v2.5 prompt needs music_length_ms from 3000 to 600000 to quote the song" };
  }
  if (input.prompt != null || input.music_length_ms != null) return { unknown: "a Music v2.5 composition plan cannot also specify a prompt or music_length_ms" };
  const chunks = isObject(plan) ? plan.chunks : undefined;
  if (!Array.isArray(chunks) || !chunks.length || chunks.length > 30) return { unknown: "a Music v2.5 composition plan needs 1 to 30 chunks" };
  let total = 0;
  for (const chunk of chunks) {
    if (!isObject(chunk) || !valid(chunk.duration_ms, 120_000)) return { unknown: "each Music v2.5 chunk needs an integer duration_ms from 3000 to 120000" };
    total += chunk.duration_ms;
  }
  return total <= 600_000 ? { units: total / 60_000, from: "its composition plan's chunks" } : { unknown: "a Music v2.5 plan exceeds 600000 ms" };
}

/** The endpoints fal bills per minute of media whose length the input's media bound (fal's model pages, read 2026-11-21):
 *  dubbing and voice isolation return the media they are given, re-voiced or cleaned; speech-to-text returns text, so
 *  its input is the only media to bill; sync-lipsync v2 bills "per minute of video", held at the longest it is given.
 *  Each settles at the length its output states, if it states one, and none is priced from a length its input names.
 *  Another endpoint billed by length, not in NAMED_LENGTH, bills its output's (LatentSync's video, infinitalk's, a
 *  merge, an upscale), which no input states: it is unpriceable, but for the talking heads (TALKING_HEADS, and those
 *  BOUNDED by their audio's length). */
const BY_INPUT_MEDIA: ReadonlySet<string> = new Set(["fal-ai/elevenlabs/dubbing", "fal-ai/elevenlabs/audio-isolation", "fal-ai/elevenlabs/speech-to-text", "fal-ai/sync-lipsync/v2"]);
/** The input's audio_url and video_url. */
const mediaOf = (input: Record<string, unknown>): string[] => [input.audio_url, input.video_url].filter((url): url is string => typeof url === "string" && url !== "");

/** The talking heads fal bills per second of the video they make, which runs as long as the voice they lip-sync: fal's
 *  OpenAPI (read 2026-11-23) gives OmniHuman v1.5's output `duration` as "Duration of audio input/video output as used
 *  for billing", and Fabric's video is its voice's picture. Such a job is held at the next whole second past that voice's
 *  length (pastEnd: its video's last frame can run past the voice), and settled at the length its output states in
 *  whole seconds, as fal bills them. The length is read from the audio at its audio_url alone (https only, under VOICE_MAX_BYTES), as
 *  long as it plays (media-duration.ts voiceSeconds: an MP3 or a PCM WAV), never from a length its header or its input
 *  states, never from its image.
 *  The voice is read once here and fetched again by fal, so a host that served this read a short voice and fal a long
 *  one would pass the cap: only a voice on fal's own media (fal.media and its subdomains, where fal puts what it makes
 *  and what is uploaded to it, a new URL for each file) is priced. Any other is unpriceable.
 *  Fabric's rate depends on its resolution (RATE_TIERS). OmniHuman v1.5 has one rate: fal's model page (read
 *  2026-11-23) bills it per second at $0.16, with no rate by resolution or turbo_mode. */
const TALKING_HEADS: ReadonlySet<string> = new Set(["veed/fabric-1.0", "fal-ai/bytedance/omnihuman/v1.5"]);

/** These video routers can select another model. They are excluded even where other jobs may run unpriced. */
const VIDEO_ROUTERS = ["openrouter/router/video", "openrouter/router/video/enterprise"];
export const falVideoRouter = (endpoint: string): boolean => VIDEO_ROUTERS.includes(endpoint);

/** The endpoints whose input and OpenAPI give fal's price for a job no bound, each with why, in words that complete
 *  "fal bills <endpoint> ...". Every job of one is unpriceable by name (refusedByName), and never held at a count, a length
 *  rule or its OpenAPI's worst case: none of those is a bound for it, and a hold under fal's cost could miss it by a
 *  whole job. Each is billed by the video it is given (its length, frame rate and resolution, or the frames, pixels or
 *  tokens made of it), and a video's length is never read here: its only length is its header's, which whoever sends
 *  the job wrote. A length read from the video would bound the LTX 2.5 ones.
 *
 *  The video enhancers; fal's pricing API states each in "units" (its model pages' endpointBilling, read 2026-12-10:
 *  Topaz $0.01, Clarity $1, Kandinsky $0.0003).
 *  - Topaz (model pages and OpenAPI, read 2026-12-10): "Pricing uses the output resolution, frame rate, and duration";
 *    each video is "limited to 5 minutes", the only bound its schema states. Topaz's own video pricing bills gigapixels
 *    of output frames (frames times width times height). With no target_fps the output keeps the source's frame rate,
 *    and with one Topaz bills the frames it generates against the source's, so a source's frame rate, which no input
 *    names and nothing caps, sets the frames billed; its resolution is capped only by the output encoder (8192 × 8192
 *    for H265, Topaz's request parameters page). At 30 fps and 4K a 5-minute precision upscale is about $15.50 (five of fal's $3.10 minutes), and
 *    a 240 fps source at 8192 × 8192 hundreds of dollars.
 *  - Clarity's crystal video upscaler (model page, read 2026-12-10): "$0.10 per megapixel per second" of the upscaled
 *    video, times 1 to 3 by its frame rate; its OpenAPI caps the output at 5K but states no longest video.
 *  - Kandinsky video SR v2 (model page and OpenAPI, read 2026-12-10): "$0.00030 per megapixel of upscaled video (output
 *    width × height × frames)", at most 361 frames, the output the input's resolution times upscale_factor (up to 4);
 *    its OpenAPI states no largest input.
 *
 *  LTX 2.5 and MiniMax H3 Max (fal's model pages and OpenAPI, read 2026-12-10; "units"): alpha-gen, hdr and reframe
 *  bill each second of a video_url their OpenAPI sets no longest for (alpha-gen's 3072 frames, at no least frame rate,
 *  is none), and the H3 Max three bill seconds or tokens their input does not count.
 *
 *  Gemini Omni Flash v1.2 reference-to-video (its model page, read 2026-12-10): per second of output video by resolution,
 *  and "Input text, reference images, and reference videos contribute billable input tokens; text and thought output
 *  tokens are also charged in addition to video generation", at a rate for output tokens the page does not state. Its
 *  text- and image-to-video bill input tokens alone, at $1.50 per million, and are priced from their rate tables.
 *
 *  LTX 2.5 upscale has a bound, and is refused all the same: billed per second of its input video by the resolution it
 *  upscales to ($0.08 at 1080p, $0.30 at 4k, $1.20 at 8k), at most 2401, 601 and 241 frames at no less than 1 fps. Held
 *  at that most, every job would book $180 to $289 at fal's list price, a 5-second clip that costs fal $0.40 among
 *  them. It waits, with the video enhancers, on reading a video's length from its container. */
const NO_BOUND: ReadonlyMap<string, string> = new Map([
  ...["deblur/video", "denoise/video", "interpolate/video", "sdr-to-hdr/video", "upscale/video/creative", "upscale/video/generative", "upscale/video/precision"].map(
    (path) => [`topaz/${path}`, "by the frames and resolution it makes of the video it is given: up to 5 minutes, but at the source's frame rate (or the frames it generates against it), which no input names and nothing caps, at a resolution only its encoder caps"] as const,
  ),
  ["clarityai/crystal-video-upscaler", "per megapixel per second of the video it makes of the video it is given, times its frame rate's multiplier: the output is capped at 5K, but no input names the video's length and its OpenAPI states no longest"],
  ["kandinsky/video-sr/v2", "per megapixel of every frame it makes of the video it is given: at most 361 frames, but at the source's resolution times upscale_factor, which no input names and its OpenAPI does not cap"],
  ["lightricks/ltx-2.5/alpha-gen", "per second of its input video ($0.10 to $1.00 by the video's shorter side), which its OpenAPI bounds only at 3072 frames, at no least frame rate, so its seconds have no bound, and serve reads no video's length"],
  ["lightricks/ltx-2.5/hdr", "per second of its input video ($0.20 to $0.80 by the video's pixels), and its OpenAPI states no longest video_url, so its seconds have no bound, and serve reads no video's length"],
  ["lightricks/ltx-2.5/reframe", "per second of its input video ($0.10 at 720p, $0.20 at 1080p), and its OpenAPI states no longest video_url, so its seconds have no bound, and serve reads no video's length"],
  ["lightricks/ltx-2.5/upscale", "per second of its input video ($0.08 at 1080p, $0.30 at 4k, $1.20 at 8k), whose length serve doesn't read, and the most its OpenAPI takes (2401, 601 and 241 frames at no less than 1 fps) would book $180 to $289 on every job, a 5-second clip's $0.40 among them"],
  ["minimax/h3-max/recast", "per second of its output (5 s at least) and per 1,000 tokens of its input video, and \"each recast shot counts as at least 2.5 s\": its video_url (5 to 30 s) may hold any number of shots, so the seconds billed have no bound"],
  ["minimax/h3-max/reframe-video", "per second of video generated, and a source over a short length is \"processed in overlapping windows, and generated overlap seconds are also billable\": its page states neither the windows nor their overlap, so a source of up to 300 s has no bound"],
  ["google/gemini-omni-flash/v1.2/reference-to-video", "per second of its output at its resolution's rate, for its input tokens at $1.50 per million, and for the \"text and thought output tokens\" it makes, at a rate its model page does not state, so no hold is known to cover them"],
  ...["openai/gpt-image-2", "openai/gpt-image-2/edit"].map((endpoint) => [endpoint, "by its token usage, and its reasoning, billed as text output at $10 per 1M tokens, has no limit: its model page (read 2026-12-10) says it thinks \"for variable amounts of time depending on the complexity of the prompt\", and neither that page, its OpenAPI nor OpenAI's model page states a most"] as const),
  // Sunburst's text to image is priced (GPT_IMAGE_26_SUNBURST_TEXT): its reasoning is held at a stated allowance.
  ...["flare", "sunburst"].flatMap((tier) => ["text-to-image", "edit"].map((path) => [`openai/gpt-image-2.6/${tier}/${path}`, "by its token usage, \"reported text output, including reasoning\" among it at $10 per 1M tokens (its model page, read 2026-12-10), and no reasoning_effort caps that reasoning: neither the page, its OpenAPI nor OpenAI's model page states a most"] as const))
    .filter(([endpoint]) => endpoint !== "openai/gpt-image-2.6/sunburst/text-to-image"),
  ...["flare", "sunburst"].map((tier) => [`openai/gpt-image-2.5/${tier}/edit`, "by its token usage, and each of its reference images (image_urls, which it needs, up to 16) as image input at $8 per 1M tokens: its model page (read 2026-12-10) gives only \"about $0.012\" for a 3840x2160 one, and neither it, its OpenAPI nor OpenAI's image docs state how an input image is resized or the most tokens it takes"] as const),
  // Image models fal states in "units" whose output follows an input image's size, which is not read here (their model
  // pages and OpenAPI, read 2026-12-10).
  ...["adjust/image", "denoise/image", "restore/image", "sharpen/image", "upscale/image/creative", "upscale/image/generative", "upscale/image/precision"].map(
    (path) => [`topaz/${path}`, "$0.08 per started 2 to 24 megapixels of its output (by model), and its output is its input image's size (an upscaler's times upscale_factor, up to 4), which no input names and its OpenAPI does not cap; its output states no size to book it at"] as const,
  ),
  ["topaz/upscale/image/transparent", "$0.08 per started 24 megapixels of its output, 4x its input image a side, up to 8000 pixels: held at that most (32000 x 32000, $3.44) every job would book $3.44, as its output states no size, a 1024 x 1024 image's $0.08 among them"],
  ...["edit", "flash/edit"].map((path) => [`microsoft/mai-image-2.7/${path}`, "by its token usage, its input images' among it ($8 per 1M image input tokens; Flash $2.50), and up to 5 input images of a size no input names and its OpenAPI does not cap, so their tokens have no bound"] as const),
  ...["text-to-image", "edit", "highspeed/text-to-image", "highspeed/edit"].map((path) => [`minimax/h3-image/${path}`, "by MiniMax's token usage (input text, input image and output image tokens; its model page, read 2026-12-10), and neither that page nor MiniMax's pricing page states the image tokens an image of a size takes, and its prompt expansion (on by default, its tokens billed as input text) writes text no input caps"] as const),
  ["minimax/h3-max/3d-to-video", "per second of its output and for the reference tokens of its input video and images past 4,096, at $0.02 per 1,000, and its page states no tokens a second of video or an image counts (and the reference images it generates at \"about $0.02-$0.04 each\"), so its reference tokens have no bound"],
  // OpenRouter's video routers (fal's model pages and OpenAPI, read 2026-12-10; "units" at $1): the job names the model
  // it routes to, "Charged based on actual token usage" of that model, plus any web searches it makes.
  ...VIDEO_ROUTERS.map(
    (endpoint) => [endpoint, "at the price of the model its `model` field routes to (\"charged based on actual token usage\", its OpenAPI), in fal's generic units: no rate here is that model's, and no field bounds the tokens it reads from the videos it is given or writes"] as const,
  ),
  // FILM and RIFE interpolate frames between two images, DWPose draws the pose in one image (fal's model pages, read
  // 2026-12-10). get_pricing states them in "seconds"; each page bills "per compute second", the time the job runs.
  ...["fal-ai/film", "fal-ai/rife"].map(
    (endpoint) => [endpoint, "per compute second ($0.0013, its model page), the time the job runs, which no input states: num_frames (up to 64) and fps (up to 60) set the frames it makes, not how long it computes them"] as const,
  ),
  ["fal-ai/dwpose", "per compute second ($0.0006, its model page), the time the job runs on the image it is given, which no input states or bounds"],
]);

/** The endpoints that are sessions, not jobs, each with why, in words that complete "<endpoint> is ...". None is listed
 *  (falRateDecided, so falPricedBy and offerOf), none is found by the gateway tool with estimates on or off (falFind),
 *  and a job naming one is refused by name before anything is read or sent, at an operator's price too (falJob) and on
 *  every pricer (pricedJob, rateOf). Unlike NO_BOUND's, which fal runs as jobs whose cost nothing bounds, these need a
 *  session product: fal bills each per second for as long as its session stays open, which the session's own client
 *  decides. Each read from fal's queue OpenAPI (its x-fal-metadata: websocketUrl and about) and model page, 2026-12-10:
 *  - Bria background removal realtime, Decart Lucy 2.5, 2.6 and Lucy 2 try-on realtime: a websocket at
 *    wss://fal.run/<endpoint> that relays WebRTC signaling for a live camera feed ("Signaling relay only; media flows
 *    peer-to-peer between the browser and Decart").
 *  - Kotoba streaming STT and STS realtime_voice: speech streamed in "over a WebSocket connection", transcribed or
 *    translated while it is still streaming.
 *  - Grok voice realtime: a "Bidirectional proxy for Grok's realtime speech-to-speech agent" over a websocket, up to
 *    xAI's one-hour session.
 *  - Vast Eden Live 14B and 5B: its one call is "Start Session", a WebRTC offer (sdp, ice_servers), with no output.
 *  - HeyGen Video Agent v2 and v3: an agent that decides the video it makes from a prompt, "Billed per second of output
 *    video ($0.0333/s)"; its input names no length and its OpenAPI states no longest.
 *  fal's one-shot jobs the same plan grouped with them stay jobs, refused where their price is unknown: Fabric's text
 *  endpoint (a talking video as long as the speech made of its text), Moondream next detection and FLUX 3 draft-enhance. */
const HIDDEN: ReadonlyMap<string, string> = new Map([
  ...["bria/video/background-removal/realtime", "decart/lucy-2-5/realtime", "decart/lucy-2-6/realtime", "decart/lucy2-vton/realtime"].map(
    (endpoint) => [endpoint, "a realtime session endpoint, not a job: a websocket that relays WebRTC signaling for a live camera feed, billed per second for as long as the session stays open"] as const,
  ),
  ...["kotoba-technologies/kotoba-streaming-stt/v1/realtime", "kotoba-technologies/kotoba-sts/v1/realtime_voice"].map(
    (endpoint) => [endpoint, "a realtime session endpoint, not a job: speech streamed over a websocket and transcribed or translated as it arrives, billed per second for as long as the session stays open"] as const,
  ),
  ["xai/grok-voice/realtime", "a realtime session endpoint, not a job: a websocket proxy for xAI's realtime voice agent, billed per second for as long as the session stays open (up to an hour)"],
  ...["vast/eden-live-14b-video", "vast/eden-live-5b-video"].map(
    (endpoint) => [endpoint, "a realtime session endpoint, not a job: its call starts a live WebRTC video session (an SDP offer), billed per second for as long as the session stays open"] as const,
  ),
  ...["fal-ai/heygen/v2/video-agent", "fal-ai/heygen/v3/video-agent"].map(
    (endpoint) => [endpoint, "an agent session endpoint, not a job: HeyGen's Video Agent decides how long a video it makes, billed per second of it, and neither its input nor its OpenAPI names a longest"] as const,
  ),
]);
/** Why `endpoint` is a session, not a job (HIDDEN), in words that complete "<endpoint> is ...", or undefined. */
export const falHidden = (endpoint: string): string | undefined => HIDDEN.get(endpoint);

/** The endpoints a job of which is priced only where it names `field`: left out, the length fal bills follows its input
 *  media, which nothing fal states caps and serve does not read, so such a job is refused by name, estimates on or off
 *  (never held at a worst case), with `why`, words that complete "this job leaves out <field>, and ...".
 *  - Sonilo v1.1 video-to-music and video-to-video-music (fal's model pages and OpenAPI, read 2026-12-10): "$0.009 per
 *    second of output and per sample"; duration, left out, scores "the rest of the video". Its OpenAPI caps duration
 *    and start_offset at 600 s each, and states no longest video. */
const NAME_TO_PRICE: ReadonlyMap<string, { field: string; why: string }> = new Map(
  ["sonilo/v1.1/video-to-music", "sonilo/v1.1/video-to-video-music"].map((endpoint) => [endpoint, { field: "duration", why: "left out, it scores the rest of the input video, and nothing fal states caps that video's length: name duration (1 to 600 s; start_offset moves where that segment starts) and the job is priced exactly" }] as const),
);

/** Why a job of `endpoint` is refused by name, in words, or undefined: the one check of the endpoints this file refuses
 *  by name, each with its reason. Every job of a session (HIDDEN) or of an endpoint whose cost nothing bounds (NO_BOUND);
 *  with `input`, a job that leaves out the field its price needs (NAME_TO_PRICE), fal billing it per `unit`. None of
 *  these is ever priced, estimated or held at a worst case (pricedJob), and only the first two have no rate (rateOf,
 *  falRateDecided): a Sonilo job that names its duration is priced exactly. */
function refusedByName(endpoint: string, job?: { input: unknown; unit: string }): string | undefined {
  const hidden = HIDDEN.get(endpoint);
  if (hidden) return `${endpoint} is ${hidden}`;
  const unbounded = NO_BOUND.get(endpoint);
  if (unbounded) return `fal bills ${endpoint} ${unbounded}, so no hold is known to cover its cost`;
  const needs = job ? NAME_TO_PRICE.get(endpoint) : undefined;
  if (needs && isObject(job!.input) && (job!.input[needs.field] === undefined || job!.input[needs.field] === null)) {
    return `fal bills ${endpoint} per ${oneOf(job!.unit)}, and this job leaves out ${needs.field}, and ${needs.why}`;
  }
  return undefined;
}

/** `input`'s `field`, or `fallback` (its default) when the job leaves it out, if it is one of the values `named`
 *  (compared exactly: the string "false" is not false); else why not, in words. */
function settingOf(input: Record<string, unknown>, field: string, named: readonly unknown[], fallback?: unknown): { value: unknown; words: string } | { why: string } {
  const given = input[field];
  if (given === undefined && fallback === undefined) return { why: `its ${field} sets, and ${field} has no default and this job sets none` };
  const value = given === undefined ? fallback : given;
  if (!named.includes(value)) return { why: `its ${field} sets, and fal's model page names no rate for ${field} ${shownJson(given)}` };
  return { value, words: `${field} ${shownJson(value)}${given === undefined ? ", its default" : ""}` };
}
type Tier = { rate: number; words: string } | { why: string };
/** The endpoints fal bills at a rate a setting sets, while get_pricing states one rate. Each has `base`, the rate
 *  get_pricing stated when its page was read, and `rate`, the page's rate for the job's settings: a job is priced at
 *  get_pricing's live rate times rate / base, so a price change at fal moves every tier. A setting the job leaves out is
 *  priced at its default; a value the page names no rate for is unpriceable. `perUnitUsd` is a charge the page adds,
 *  held and booked per unit: one the page doesn't say is per unit or per request is held per unit, the higher of the
 *  two, so an over-hold refuses and an under-hold can't spend past the cap. Where the page and get_pricing disagree, or
 *  the page names no rate for a value the endpoint allows, the higher rate read is held. The rates are fal's model pages
 *  and get_pricing, read 2026-11-23 between 12:23Z and 12:35Z:
 *  - Ideogram v3 (and its edit, remix, reframe, replace-background and generate-transparent): $0.03 an image at TURBO
 *    (get_pricing's rate), $0.06 at BALANCED (the default), $0.09 at QUALITY: ratios 1, 2 and 3.
 *  - Ideogram character (and its edit and remix): the page states $0.10 an image at TURBO, $0.15 at BALANCED (the
 *    default) and $0.20 at QUALITY (read 12:25:44Z), while get_pricing states $0.05 (read 12:23:57Z), a rate the page
 *    names for no setting. Each is held at the page's rate, never scaled down from $0.05: ratios 2, 3 and 4.
 *  - Veo 3.1 (and its image-to-video, first-last-frame-to-video and reference-to-video): $0.20 a second without audio
 *    and $0.40 with (get_pricing's), at 720p (the default) or 1080p; at 4k $0.40 without and $0.60 with. Its
 *    extend-video takes 720p only, at $0.20 and $0.40. Audio is on by default on every Veo endpoint.
 *  - Veo 3.1 fast (and its image-to-video and first-last-frame-to-video): $0.10 without audio and $0.15 with
 *    (get_pricing's) at 720p or 1080p; at 4k $0.30 and $0.35. Its reference-to-video page names no 4k rate though it
 *    takes 4k, so 4k is held at the fast tier's $0.30 and $0.35. Its extend-video takes 720p only, at $0.10 and $0.15.
 *  - Veo 3.1 lite (and its image-to-video and first-last-frame-to-video): at 720p (the default) $0.03 without audio and
 *    $0.05 with (get_pricing's); at 1080p $0.05 and $0.08.
 *  - Veo 3 (and its image-to-video): $0.20 without audio and $0.40 with (get_pricing's); Veo 3 fast (and its
 *    image-to-video) $0.10 and $0.15 (get_pricing's). Both at 720p or 1080p. Their readmes state older, higher rates
 *    ($0.50 and $0.75; $0.25 and $0.40) that both the price block and get_pricing contradict.
 *  - Kling v3 pro (image-to-video and text-to-video): $0.112 a second with audio off, $0.168 with audio on (the
 *    default), $0.196 with voice control (an element with a voice_id, its OpenAPI). Kling v3 standard: $0.084, $0.126
 *    and $0.154. get_pricing states $0.14 for all four, a rate the page names for none of them. fal's bills
 *    for audio off are at the page's rate; with audio each is held at the higher of the page's rate and $0.14. Kling v3 4k image-to-video: $0.42 with audio on or off; the page names no rate
 *    for voice control, which it takes.
 *  - sync-lipsync v2: $3 a minute for lipsync-2 (the default, get_pricing's), $5 for lipsync-2-pro: ratio 5/3.
 *  - Nano Banana Pro (and its edit), also served as Gemini 3 Pro Image Preview (and its edit): $0.15 an image at 1K
 *    (the default) or 2K (get_pricing's, read 13:20:43Z for all four), double at 4K; a web search adds $0.015 (per
 *    unit, as above). Gemini 3 Pro Image Preview's page names no charge for the web search it takes, so it is held at
 *    Nano Banana Pro's, the higher.
 *  - Nano Banana 2 (and its edit), also served as Gemini 3.1 Flash Image Preview (and its edit): $0.08 an image at 1K
 *    (the default, get_pricing's, read 13:20:43Z for all four), ×0.75 at 0.5K, ×1.5 at 2K, ×2 at 4K; a web search adds
 *    $0.015 and high thinking (thinking_level "high") $0.002 (both per unit, as above). Gemini 3.1 Flash Image
 *    Preview's page names no charge for the high thinking it takes, so it is held at Nano Banana 2's, the higher.
 *  - Fabric (and its text): $0.08 a second at 480p (get_pricing's), $0.15 at 720p; Fabric fast $0.10 at 480p
 *    (get_pricing's) and $0.20 at 720p. Their resolution has no default (their OpenAPI).
 *  An endpoint not listed here is priced at get_pricing's one rate, whatever its settings, unless it falls in a family
 *  fal bills by its settings (TIERED_FAMILIES): there only ONE_RATE's endpoints are, and any other is unpriceable. */
/** `unit`: the unit get_pricing stated `base` in when the rates were decided; a rate in another is not one of these. */
type Tiers = { base: number; unit: string; highest: Record<string, unknown>; rate: (input: Record<string, unknown>) => Tier; perUnitUsd?: (input: Record<string, unknown>) => { usd: number; words: string } | { why: string } | undefined };
/** A rate set by one setting: `rates` by value. */
const byOne = (unit: string, field: string, base: number, rates: ReadonlyMap<unknown, number>, fallback?: unknown): Tiers => ({
  base,
  unit,
  highest: { [field]: [...rates].sort((a, b) => b[1] - a[1])[0]![0] },
  rate: (input) => {
    const setting = settingOf(input, field, [...rates.keys()], fallback);
    return "why" in setting ? setting : { rate: rates.get(setting.value)!, words: setting.words };
  },
});
/** A rate without and with audio. */
const audio = (off: number, on: number) => ({ off, on });
/** Veo's rate: by its resolution (`rates`, one for each resolution it takes; 720p is the default) and whether it makes
 *  audio (on by default). */
const veo = (base: number, rates: Readonly<Record<string, { off: number; on: number }>>): Tiers => ({
  base,
  unit: "seconds",
  highest: { resolution: Object.keys(rates).sort((a, b) => rates[b]!.on - rates[a]!.on)[0], generate_audio: true },
  rate: (input) => {
    const sound = settingOf(input, "generate_audio", [true, false], true);
    if ("why" in sound) return sound;
    const resolution = settingOf(input, "resolution", Object.keys(rates), "720p");
    if ("why" in resolution) return resolution;
    const at = rates[resolution.value as string]!;
    return { rate: sound.value ? at.on : at.off, words: `${resolution.words}, ${sound.words}` };
  },
});
const VEO31 = veo(0.4, { "720p": audio(0.2, 0.4), "1080p": audio(0.2, 0.4), "4k": audio(0.4, 0.6) });
const VEO31_FAST = veo(0.15, { "720p": audio(0.1, 0.15), "1080p": audio(0.1, 0.15), "4k": audio(0.3, 0.35) });
/** Kling v3's rate, the model page's: audio off (as fal's bills show), on (the default) or with voice control (any element
 *  naming a voice_id). `voice` is undefined where the page names no rate for voice control. */
const kling = (base: number, page: { off: number; on: number; voice?: number }): Tiers => ({
  base,
  highest: { generate_audio: true, elements: [{ voice_id: true }] },
  unit: "seconds",
  rate: (input) => {
    const sound = settingOf(input, "generate_audio", [true, false], true);
    if ("why" in sound) return sound;
    const elements = input.elements;
    if (elements !== undefined && elements !== null && !Array.isArray(elements)) return { why: "voice control sets (an element's voice_id), and this job's elements are not a list" };
    // Any element naming a voice_id, whatever its value: the page names no rate for one that turns out not to be a voice.
    const voiced = Array.isArray(elements) && elements.some((element) => isObject(element) && element.voice_id !== undefined && element.voice_id !== null);
    if (voiced && page.voice === undefined) return { why: "voice control sets (an element's voice_id), and fal's model page names no rate for voice control" };
    if (voiced && !sound.value) return { why: "its generate_audio and voice control set, and fal's model page names no rate for voice control with generate_audio false" };
    if (voiced) return { rate: page.voice!, words: `${sound.words}, with voice control (an element's voice_id)` };
    return { rate: sound.value ? page.on : page.off, words: sound.words };
  },
});
const IDEOGRAM_V3 = byOne("images", "rendering_speed", 0.03, new Map([["TURBO", 0.03], ["BALANCED", 0.06], ["QUALITY", 0.09]]), "BALANCED");
/** A web search's charge, per unit: $0.015 when enable_web_search is true (its default is false). */
const webSearch = (input: Record<string, unknown>): { usd: number; words: string } | { why: string } | undefined => {
  const search = settingOf(input, "enable_web_search", [true, false], false);
  return "why" in search ? search : search.value ? { usd: 0.015, words: "a web search" } : undefined;
};
const NANO_BANANA_PRO: Tiers = { ...byOne("images", "resolution", 0.15, new Map([["1K", 0.15], ["2K", 0.15], ["4K", 0.3]]), "1K"), perUnitUsd: webSearch };
/** Nano Banana 2: by its resolution, plus a web search's charge and high thinking's ($0.002, thinking_level "high"; none
 *  for "minimal" or none, its default), each per unit. */
const NANO_BANANA_2: Tiers = {
  ...byOne("images", "resolution", 0.08, new Map([["0.5K", 0.06], ["1K", 0.08], ["2K", 0.12], ["4K", 0.16]]), "1K"),
  perUnitUsd: (input) => {
    const search = webSearch(input);
    if (search && "why" in search) return search;
    const thinking = settingOf(input, "thinking_level", [null, "minimal", "high"], null);
    if ("why" in thinking) return thinking;
    const added = [...(search ? [search] : []), ...(thinking.value === "high" ? [{ usd: 0.002, words: "high thinking" }] : [])];
    return added.length ? { usd: micro(added.reduce((sum, one) => sum + one.usd, 0)), words: added.map((one) => one.words).join(" and ") } : undefined;
  },
};
const KLING_PRO = kling(0.14, { off: 0.112, on: 0.168, voice: 0.196 });
const KLING_STANDARD = kling(0.14, { off: 0.084, on: 0.126, voice: 0.154 });
const FABRIC = byOne("seconds", "resolution", 0.08, new Map([["480p", 0.08], ["720p", 0.15]]));
/** The unit fal's get_pricing states a token-billed model in: "units" at $1 each, a dollar of the token usage fal bills
 *  the job, known only after it runs (TOKEN_BILLED). */
const TOKEN_UNIT = "units";
/** A model fal bills by its token usage (TOKEN_BILLED): `rates`, fal's USD per token for input (text and images), for
 *  output text and thinking, and for output images; `imageTokens`, the output tokens of one image at each resolution;
 *  `thinking`, the thinking levels it takes (null: its default); `outputLimit`, the most output tokens one model
 *  request makes (its images, text and thinking: Google's model page for it), which bounds the text and thinking a
 *  request can bill, none of which its input states; `inputTokens`, the input held for one image beyond its prompt,
 *  whose own tokens are held at their UTF-8 bytes (textBytes). `inputLimit`: the most input tokens one model request takes
 *  (Google's model page), which caps the input a request is held at, and holds a request that sends images at all of
 *  it, whatever their size (in place of INPUT_IMAGE_TOKENS an image). A null thinking level is the model's thinking
 *  left off. */
type TokenBilled = {
  rates: { input: number; output: number; image: number };
  imageTokens: Readonly<Record<string, number>>;
  thinking: readonly (string | null)[];
  outputLimit: number;
  defaults: { resolution: string; thinking: string | null };
  inputTokens: number;
  inputLimit?: number;
};
/** A count read from a job's input, with where it was read, or why it can't be. */
type Counted = { n: number; from: string } | { why: string };
/** One endpoint of a token-billed model (TOKEN_BILLED): `table`, the model's rates and tokens; `outputs`, how many images
 *  (or cutouts, layers, maps) the job makes, each held as one image; `inputImages`, how many images it sends, each held
 *  once at INPUT_IMAGE_TOKENS; `texts`, the input fields whose text is held at a token per UTF-8 byte (textBytes); `resolutions`,
 *  the resolutions it takes (all of the table's by default); `defaults`, its own defaults where they are not the
 *  model's; `fixedThinking`, an endpoint with no thinking setting, held at its default level whatever the job sends;
 *  `oneRequest`, an endpoint that makes all its outputs in one model request, so its text and thinking (up to the output
 *  limit, less its images) and its input text are held once for the job (else each output is a round of its own, as
 *  num_images is with limit_generations, and holds all three); `inputsPerOutput`, an endpoint that sends its input
 *  images again with each output's round, so they are held once per output (else once for the job);
 *  `allAtImageRate`, an endpoint whose output no input bounds (an SVG of any length, the cutouts of objects it finds
 *  itself), its whole output limit held at the output image rate, the highest of its output rates, in place of its
 *  resolution's image tokens: always, or for the jobs it says. */
type TokenEndpoint = {
  table: TokenBilled;
  outputs: (input: Record<string, unknown>) => Counted;
  inputImages: (input: Record<string, unknown>) => Counted;
  texts: readonly string[];
  resolutions?: readonly string[];
  defaults?: Partial<TokenBilled["defaults"]>;
  fixedThinking?: boolean;
  oneRequest?: boolean;
  inputsPerOutput?: boolean;
  allAtImageRate?: boolean | ((input: Record<string, unknown>) => boolean);
};
/** Whether a job of `endpoint` is held at the model's whole output limit at the image rate (allAtImageRate). */
const allAt = (endpoint: TokenEndpoint, input: Record<string, unknown>): boolean => (typeof endpoint.allAtImageRate === "function" ? endpoint.allAtImageRate(input) : endpoint.allAtImageRate === true);
const perMillion = (usd: number): number => usd / 1e6;
/** Nano Banana 3 (google/nano-banana-3), fal's model page read 2026-12-09: "Billing is based on token usage at $1 per
 *  unit": input text and image tokens $1.764 per million, output text and thinking $8.823, output images $35.294 (each
 *  Google's rate × 1.1765). An image's output tokens are Google's (its Gemini API pricing page, read 2026-12-09): 1,120
 *  at 1K, 1,680 at 2K, 3,780 at 4K, 11,340 at 8K. Its thinking (minimal, medium by default, or high) is not stated per
 *  image anywhere, and no level caps it: a request's text and thinking are held at the rest of its output token limit,
 *  65,536 (Google's model page, read 2026-12-10), at the output text rate. The input beyond the prompt (its
 *  instructions and fal's own framing) is held at 4,000 tokens. The quote is the job's hold. A completed job whose output
 *  reports fal's cost (usage.cost, its list price) is booked at that cost. One that reports none is booked
 *  at the hold (unitsAfter, chargeOfJob). */
const NANO_BANANA_3: TokenBilled = {
  rates: { input: perMillion(1.764), output: perMillion(8.823), image: perMillion(35.294) },
  imageTokens: { "1K": 1120, "2K": 1680, "4K": 3780, "8K": 11340 },
  thinking: ["minimal", "medium", "high"],
  outputLimit: 65536,
  defaults: { resolution: "1K", thinking: "medium" },
  inputTokens: 4000,
};
/** Nano Banana 2.1 (google/nano-banana-2.1 and its edit), fal's model pages read 2026-12-10: "billed on the tokens each
 *  request actually uses", at Nano Banana 3's rates (input text, images and other media $1.764 per million tokens,
 *  output text and thinking $8.823, output images $35.294), with output images of 1,120 tokens at 1K, 1,680 at 2K and
 *  3,780 at 4K, its only resolutions (Google's Gemini API model page, read 2026-12-10, states the same), thinking levels
 *  minimal, medium (the default) and high, and its output reporting fal's cost (usage.cost, its fal OpenAPI, read
 *  2026-12-10). Its text and thinking are held at the rest of its output token limit, 32,768 (Google's model page, read
 *  2026-12-10), and the input beyond the prompt as Nano Banana 3's. "Each image is billed separately": with num_images
 *  above 1 each image is its own generation, its prompt and, on the edit, every input image counted once per output
 *  image. Held at that and booked at the cost fal reports (unitsAfter, chargeOfJob). */
const NANO_BANANA_21: TokenBilled = { ...NANO_BANANA_3, imageTokens: { "1K": 1120, "2K": 1680, "4K": 3780 }, outputLimit: 32768 };
/** Nano Banana Lite (google/nano-banana-lite and its edit; Google's Gemini 3.1 Flash Lite Image), fal's model pages read
 *  2026-12-10: "Text tokens (per 1M): $0.3125 input, $1.875 output. Image tokens (per 1M): $0.3125 input, $37.50
 *  output. Output images are generated at a fixed 1K (1024x1024px)" (each Google's rate × 1.25), in "units" of $1.
 *  Google's model and pricing pages (read 2026-12-10): a 1K output image is 1,120 tokens, the output token limit 4,096
 *  and the input limit 65,536, thinking off by default (its OpenAPI: thinking_level left out) or minimal or high. Its
 *  output reports no cost, so a job is booked at its hold. */
const NANO_BANANA_LITE: TokenBilled = {
  rates: { input: perMillion(0.3125), output: perMillion(1.875), image: perMillion(37.5) },
  imageTokens: { "1K": 1120 },
  thinking: [null, "minimal", "high"],
  outputLimit: 4096,
  defaults: { resolution: "1K", thinking: null },
  inputTokens: 4000,
  inputLimit: 65536,
};
/** An input image, held at the most tokens Google's Gemini 3 models take for one (its media resolution page, read
 *  2026-12-10: 1,120 by default and at high, 2,240 at ultra_high); fal does not say which it sends. */
const INPUT_IMAGE_TOKENS = 2240;
const NONE: Counted = { n: 0, from: "no input images" };
/** The URLs of `field`, a list of strings; an empty or missing list is none. */
function urlsOf(input: Record<string, unknown>, field: string): string[] | { why: string } {
  const given = input[field];
  if (given === undefined || given === null) return [];
  return Array.isArray(given) && given.every((url) => typeof url === "string" && url !== "") ? given : { why: `its ${field} is not a list of URLs` };
}
/** The images a job sends: each of `lists`' URLs and each of `singles` it names. */
const imagesIn = (lists: readonly string[], singles: readonly string[]) => (input: Record<string, unknown>): Counted => {
  let n = 0;
  for (const field of lists) {
    const urls = urlsOf(input, field);
    if (!Array.isArray(urls)) return urls;
    n += urls.length;
  }
  for (const field of singles) if (typeof input[field] === "string" && input[field] !== "") n += 1;
  return n ? { n, from: plural(n, "input image") } : NONE;
};
/** A whole number of `field` from `min` to `max`, or `fallback` when the job leaves it out. */
function boundedOf(input: Record<string, unknown>, field: string, min: number, max: number, fallback: number): Counted {
  const given = input[field];
  if (given === undefined || given === null) return { n: fallback, from: `${field} ${fallback}, its default` };
  return Number.isInteger(given) && (given as number) >= min && (given as number) <= max ? { n: given as number, from: `${field} ${given}` } : { why: `its ${field} ${shownJson(given)} is not a whole number from ${min} to ${max}` };
}
/** A field that sends media whose tokens grow with its length (a video's frames, a PDF's pages), which can't be
 *  counted before the job runs: a job naming one is refused. */
function unboundedMedia(input: Record<string, unknown>, fields: readonly string[]): { why: string } | undefined {
  const field = fields.find((one) => input[one] !== undefined && input[one] !== null && input[one] !== "");
  return field ? { why: `sends its ${field}, whose input tokens grow with its length, which can't be counted before it runs: it is priced only with ${field} left out` } : undefined;
}
/** The models fal bills by token usage, and the endpoints of them quoted here (tokenQuote), each with how its job is
 *  counted. Nano Banana 3's endpoints bill at the model's rates (each one's model page, read 2026-12-10), with the
 *  defaults their fal OpenAPI states (read 2026-12-10): edit, num_images images from its prompt and images; upsample, one
 *  image per input image at 2K by default, with no thinking setting; segment, one cutout per object it names, at 2K, or,
 *  naming none (its prompt or marked_image_url says what to cut out), the cutouts it finds, which no input counts, all
 *  in its one request: held at the model's whole output limit at the output image rate; layer-decomposition, its layers (3 to 6, else num_layers, 4 by default) at 2K
 *  and high thinking; dense-perception, one map at 2K and high thinking; svg-layering (its model page and OpenAPI, read
 *  2026-12-10, its output reporting usage.cost, "the cost of the request"), one layered SVG in one request, at 1K and
 *  medium thinking by default: an SVG of any length, so its output is held at the model's whole output limit at the
 *  output image rate, the highest output rate, and its input on top. video-to-image reads a video of any
 *  length: not bounded by its input, it stays refused as the family's (TIERED_FAMILIES). Nano Banana 2.1 and its edit
 *  are quoted at NANO_BANANA_21; Nano Banana Lite and its edit at NANO_BANANA_LITE, its edit's input images, of any
 *  number, held at the rest of the model's input limit. */
const NB3 = "google/nano-banana-3";
/** The images a job asks for (num_images, 1 by default). */
const imagesAsked = (input: Record<string, unknown>): Counted => {
  const count = countOf(input, "images");
  if (count) return { n: count.n, from: plural(count.n, "image") };
  const field = input.num_images !== undefined ? "num_images" : "num_outputs";
  return { why: `asks for ${field} ${shownJson(input[field])}, not a whole number above 0` };
};
const TOKEN_BILLED: ReadonlyMap<string, TokenEndpoint> = new Map<string, TokenEndpoint>([
  [NB3, { table: NANO_BANANA_3, outputs: imagesAsked, inputImages: () => NONE, texts: ["prompt", "system_prompt"] }],
  [`${NB3}/edit`, {
    table: NANO_BANANA_3,
    outputs: (input) => unboundedMedia(input, ["video_url", "pdf_url"]) ?? imagesAsked(input),
    inputImages: imagesIn(["image_urls"], ["mask_url"]),
    texts: ["prompt", "system_prompt"],
  }],
  [`${NB3}/upsample`, {
    table: NANO_BANANA_3,
    oneRequest: true,
    outputs: (input) => {
      const urls = urlsOf(input, "image_urls");
      if (!Array.isArray(urls) || !urls.length) return { why: "names no image_urls, and it makes one output per input image" };
      return { n: urls.length, from: plural(urls.length, "image") };
    },
    inputImages: imagesIn(["image_urls"], []),
    texts: [],
    resolutions: ["2K", "4K", "8K"],
    defaults: { resolution: "2K" },
    fixedThinking: true,
  }],
  [`${NB3}/segment`, {
    table: NANO_BANANA_3,
    oneRequest: true,
    outputs: (input) => {
      const objects = input.objects;
      if (!named(objects)) return { n: 1, from: "the cutouts of the objects it finds (it names no objects)" };
      if (!Array.isArray(objects) || !objects.every((one) => typeof one === "string" && one !== "")) return { why: `names objects ${shownJson(objects, 200)}, not a list of descriptions` };
      return { n: objects.length, from: plural(objects.length, "cutout") };
    },
    inputImages: imagesIn([], ["image_url", "marked_image_url"]),
    texts: ["prompt", "objects"],
    defaults: { resolution: "2K" },
    allAtImageRate: (input) => !named(input.objects),
  }],
  [`${NB3}/layer-decomposition`, {
    table: NANO_BANANA_3,
    oneRequest: true,
    outputs: (input) => {
      if (input.layers !== undefined && input.layers !== null) {
        const layers = input.layers;
        if (!Array.isArray(layers) || layers.length < 3 || layers.length > 6 || !layers.every((one) => typeof one === "string")) return { why: "names layers that are not 3 to 6 descriptions" };
        return { n: layers.length, from: `${plural(layers.length, "layer")} (its layers)` };
      }
      const layers = boundedOf(input, "num_layers", 3, 6, 4);
      return "why" in layers ? layers : { n: layers.n, from: `${plural(layers.n, "layer")} (${layers.from})` };
    },
    inputImages: imagesIn([], ["image_url"]),
    texts: ["prompt", "layers"],
    defaults: { resolution: "2K", thinking: "high" },
  }],
  [`${NB3}/dense-perception`, {
    table: NANO_BANANA_3,
    oneRequest: true,
    outputs: () => ({ n: 1, from: "1 map" }),
    inputImages: imagesIn([], ["image_url"]),
    texts: ["prompt", "target"],
    defaults: { resolution: "2K", thinking: "high" },
  }],
  [`${NB3}/svg-layering`, {
    table: NANO_BANANA_3,
    oneRequest: true,
    outputs: () => ({ n: 1, from: "1 layered SVG" }),
    inputImages: imagesIn(["image_urls"], []),
    texts: ["prompt", "system_prompt"],
    allAtImageRate: true,
  }],
  ["google/nano-banana-2.1", { table: NANO_BANANA_21, outputs: imagesAsked, inputImages: () => NONE, texts: ["prompt", "system_prompt"] }],
  ["google/nano-banana-2.1/edit", {
    table: NANO_BANANA_21,
    outputs: (input) => unboundedMedia(input, ["video_url", "pdf_url"]) ?? imagesAsked(input),
    inputImages: imagesIn(["image_urls"], []),
    texts: ["prompt", "system_prompt"],
    inputsPerOutput: true,
  }],
  ["google/nano-banana-lite", { table: NANO_BANANA_LITE, outputs: imagesAsked, inputImages: () => NONE, texts: ["prompt", "system_prompt"] }],
  ["google/nano-banana-lite/edit", {
    table: NANO_BANANA_LITE,
    outputs: imagesAsked,
    inputImages: imagesIn(["image_urls"], []),
    texts: ["prompt", "system_prompt"],
    inputsPerOutput: true,
  }],
]);
/** The UTF-8 bytes of the text in `fields` of `input` (each a string, or a list of strings): the most tokens that text
 *  can be, as every token a byte-level tokenizer makes is one byte or more, whatever the script (a CJK character is
 *  three bytes and may be a token of its own). */
const textBytes = (input: Record<string, unknown>, fields: readonly string[]): number =>
  fields.flatMap((field) => (Array.isArray(input[field]) ? (input[field] as unknown[]) : [input[field]])).filter((text): text is string => typeof text === "string").reduce((sum, text) => sum + new TextEncoder().encode(text).length, 0);

/** The text and thinking tokens a request making `images` output image tokens is held at, under the model's output
 *  `limit`: the rest of the limit. Images past the limit would mean the limit does not count them, so the whole limit
 *  is held then. */
const textHeld = (images: number, limit: number): number => (images <= limit ? limit - images : limit);
/** The USD one image of a token-billed job is held and booked at (`table`): its resolution's output tokens, the rest of
 *  the model's output limit as text and thinking, and its input, each at fal's rate; or why it can't be quoted. A web
 *  or image search is billed per search, and the searches a job makes can't be counted before it runs;
 *  limit_generations false lets its prompt ask for more images than num_images, each one billed. The thinking level is
 *  read only to refuse one the model does not take: no level caps the thinking a request bills. */
function tokenQuote(endpoint: TokenEndpoint, input: Record<string, unknown>): { usd: number; words: string; tokens: { image: number; input: number }; held: string; settings: string } | { why: string } {
  const { table } = endpoint;
  const defaults = { ...table.defaults, ...endpoint.defaults };
  for (const search of ["enable_web_search", "enable_image_search"]) {
    if (input[search] !== undefined && input[search] !== false) return { why: `its ${search} ${shownJson(input[search])} bills each search it makes, and how many it makes can't be known before it runs: it is priced only with ${search} false or left out` };
  }
  if (input.limit_generations !== undefined && input.limit_generations !== true) return { why: `its limit_generations ${shownJson(input.limit_generations)} lets its prompt ask for more images than num_images, each one billed: it is priced only with limit_generations true or left out (its default is true)` };
  const resolution = settingOf(input, "resolution", endpoint.resolutions ?? Object.keys(table.imageTokens), defaults.resolution);
  if ("why" in resolution) return resolution;
  // An endpoint with no thinking setting is held at its default level, whatever the job sends: fal does not read one.
  const level = endpoint.fixedThinking || input.thinking_level === null ? undefined : input.thinking_level;
  const thinking = settingOf({ thinking_level: level }, "thinking_level", table.thinking, defaults.thinking);
  if ("why" in thinking) return thinking;
  const inputTokens = Math.min(table.inputTokens + textBytes(input, endpoint.texts), table.inputLimit ?? Infinity);
  const whole = allAt(endpoint, input);
  const imageTokens = whole ? table.outputLimit : table.imageTokens[resolution.value as string]!;
  const held = whole ? `up to ${imageTokens} output tokens (the model's output limit, at the image rate)` : `${imageTokens} image tokens`;
  const textTokens = textHeld(imageTokens, table.outputLimit);
  // Rounded up to the micro-dollar, so the quote is never a hair under the tokens it holds.
  const usd = Math.ceil(Math.round((imageTokens * table.rates.image + textTokens * table.rates.output + inputTokens * table.rates.input) * 1e9) / 1e3) / 1e6;
  return {
    usd,
    words: `$${usd} an image: ${held} for ${resolution.words}, up to ${textTokens} text and thinking tokens (the rest of the model's ${table.outputLimit} output limit) at ${thinking.words}, and up to ${inputTokens} input tokens`,
    tokens: { image: imageTokens, input: inputTokens },
    held,
    settings: `${resolution.words}, ${thinking.words}`,
  };
}

const RATE_TIERS: ReadonlyMap<string, Tiers> = new Map<string, Tiers>([
  ...["", "/edit", "/remix", "/reframe", "/replace-background", "/generate-transparent"].map((variant) => [`fal-ai/ideogram/v3${variant}`, IDEOGRAM_V3] as const),
  ...["", "/edit", "/remix"].map((variant) => [`fal-ai/ideogram/character${variant}`, byOne("images", "rendering_speed", 0.05, new Map([["TURBO", 0.1], ["BALANCED", 0.15], ["QUALITY", 0.2]]), "BALANCED")] as const),
  // Veo 3 and 3.1's other endpoints, and Kling v3 4k and turbo, are priced from their rate tables (BOUNDED).
  ...["", "/image-to-video"].map((variant) => [`fal-ai/veo3.1${variant}`, VEO31] as const),
  ["fal-ai/veo3.1/fast", VEO31_FAST],
  ["fal-ai/veo3/fast", veo(0.15, { "720p": audio(0.1, 0.15), "1080p": audio(0.1, 0.15) })],
  ...KLING_PREVIEW.map((endpoint) => [endpoint, byOne("seconds", "resolution", KLING_PREVIEW_BASE, new Map([["480p", KLING_PREVIEW_DRAFT], ["1080p", KLING_PREVIEW_BASE]]), "1080p")] as const),
  ["fal-ai/kling-video/v3/pro/image-to-video", KLING_PRO],
  ["fal-ai/kling-video/v3/pro/text-to-video", KLING_PRO],
  ["fal-ai/kling-video/v3/standard/image-to-video", KLING_STANDARD],
  ["fal-ai/kling-video/v3/standard/text-to-video", KLING_STANDARD],
  ["fal-ai/sync-lipsync/v2", byOne("minutes", "model", 3, new Map([["lipsync-2", 3], ["lipsync-2-pro", 5]]), "lipsync-2")],
  ["fal-ai/nano-banana-pro", NANO_BANANA_PRO],
  ["fal-ai/nano-banana-pro/edit", NANO_BANANA_PRO],
  ["fal-ai/gemini-3-pro-image-preview", NANO_BANANA_PRO],
  ["fal-ai/gemini-3-pro-image-preview/edit", NANO_BANANA_PRO],
  ...["fal-ai/nano-banana-2", "fal-ai/nano-banana-2/edit", "fal-ai/gemini-3.1-flash-image-preview", "fal-ai/gemini-3.1-flash-image-preview/edit"].map((endpoint) => [endpoint, NANO_BANANA_2] as const),
  ["veed/fabric-1.0", FABRIC],
  ["veed/fabric-1.0/text", FABRIC],
  ["veed/fabric-1.0/fast", byOne("seconds", "resolution", 0.1, new Map([["480p", 0.1], ["720p", 0.2]]))],
]);
/** The families fal bills by their settings: an endpoint is in one when it is the family's id or under it. Ideogram v4
 *  (by rendering_speed and megapixels), v4.5 (by quality) and v4.6 (by quality and size), which get_pricing states in
 *  "units": their text-to-image, fast, instant, LoRA and image-to-image endpoints and the edits are priced from their
 *  pages' rates (BOUNDED, read 2026-12-10), with v4's tiling and tiling LoRA; v4's trainer, and any endpoint fal adds to
 *  them, stay unpriced. Nano Banana 2.1 and its edit are quoted by their token usage (TOKEN_BILLED); any other endpoint
 *  of that family stays refused. */
const TIERED_FAMILIES: readonly string[] = [...KLING_PREVIEW, "fal-ai/ideogram/v3", "fal-ai/ideogram/character", "fal-ai/nano-banana-pro", "fal-ai/gemini-3-pro-image-preview", "fal-ai/nano-banana-2", "fal-ai/gemini-3.1-flash-image-preview", "ideogram/v4", "ideogram/v4.5", "ideogram/v4.6", "google/nano-banana-2.1", "fal-ai/veo3", "fal-ai/veo3.1", "fal-ai/kling-video/v3", "fal-ai/sync-lipsync/v2", "veed/fabric-1.0", "google/nano-banana-3"];
/** The endpoints in those families with one rate, whatever their settings (their model pages, read 2026-11-23): Kling v3
 *  motion-control pro
 *  ($0.168) and standard ($0.126); Ideogram v3 layerize-text ($0.09 an image, the rate get_pricing states too, read
 *  13:20:43Z); sync-lipsync v2 pro ($5 a minute). */
const ONE_RATE: ReadonlySet<string> = new Set([
  "fal-ai/kling-video/v3/pro/motion-control",
  "fal-ai/kling-video/v3/standard/motion-control",
  "fal-ai/ideogram/v3/layerize-text",
  "fal-ai/sync-lipsync/v2/pro",
]);
/** What is decided here, for the test that pins it against fal's catalog: the families billed by their settings, the
 *  endpoints priced by their settings (RATE_TIERS), those with one rate (ONE_RATE), and those quoted by their token
 *  usage (TOKEN_BILLED). */
export function decidedRates(): { families: string[]; tiered: string[]; oneRate: string[]; tokenBilled: string[]; bounded: string[] } {
  return { families: [...TIERED_FAMILIES], tiered: [...RATE_TIERS.keys()], oneRate: [...ONE_RATE], tokenBilled: [...TOKEN_BILLED.keys()], bounded: [...BOUNDED.keys()] };
}

/** Whether a job of `endpoint` has its rate decided here, as rateOf reads it: false for one with no bound (NO_BOUND),
 *  and for an endpoint in a family fal bills by its settings (TIERED_FAMILIES) that is neither priced from a rate table (BOUNDED), nor by its settings here
 *  (RATE_TIERS), nor of one rate (ONE_RATE), whose every job is refused as unpriceable. A decided rate can still leave one job unpriceable: an input that leaves
 *  out the size or length its model would default (unitsBefore). */
export function falRateDecided(endpoint: string): boolean {
  if (refusedByName(endpoint)) return false;
  if (BOUNDED.has(endpoint) || RATE_TIERS.has(endpoint) || ONE_RATE.has(endpoint) || TOKEN_BILLED.has(endpoint)) return true;
  return !TIERED_FAMILIES.some((id) => endpoint === id || endpoint.startsWith(`${id}/`));
}

/** How a job of `endpoint` can be priced before it runs, as unitsBefore counts it, without fal's pricing: `{ length }`,
 *  where serve names what sets the length fal bills it by (NAMED_LENGTH's field, BY_INPUT_MEDIA's media, a talking head's
 *  voice, compose's timeline), or where it is held at the most its input lets it cost (BOUNDED: BOUNDED_BY); `count`,
 *  for any other whose rate is decided, priced only where fal bills it per image,
 *  megapixel, audio or 1000 characters and its input states how many (billed by a length, per video or another unit,
 *  its every job is refused, but one billed per second whose length fal's OpenAPI gives a rule for, read when a job is
 *  priced: derivesLength); undefined where its rate is not decided (falRateDecided). */
export function falPricedBy(endpoint: string): { length: string } | "count" | undefined {
  if (!falRateDecided(endpoint)) return undefined;
  if (TALKING_HEADS.has(endpoint)) return { length: "the voice at its audio_url" };
  if (BY_INPUT_MEDIA.has(endpoint)) return { length: "its input media" };
  if (endpoint === COMPOSE) return { length: "its timeline" };
  if (BOUNDED.has(endpoint)) return { length: BOUNDED_BY };
  const field = NAMED_LENGTH.get(endpoint);
  return field ? { length: field } : "count";
}

/** Whether a job of `endpoint`, billed in `unit`, has its length read by a rule derived from fal's OpenAPI
 *  (fal-length-rule.ts): billed per second, and named by no rule here that sets its length (NAMED_LENGTH, BY_INPUT_MEDIA,
 *  TALKING_HEADS, compose), which always win, nor priced by its settings here (RATE_TIERS): a derived length goes only
 *  with get_pricing's one rate. */
export function derivesLength(endpoint: string, unit: string): boolean {
  return unit === "seconds" && !BOUNDED.has(endpoint) && !NAMED_LENGTH.has(endpoint) && !BY_INPUT_MEDIA.has(endpoint) && !TALKING_HEADS.has(endpoint) && endpoint !== COMPOSE && !RATE_TIERS.has(endpoint);
}

/** One endpoint this file names, as the weekly check (scripts/fal-freshness.mjs) holds it against fal's catalog and its
 *  pricing API: `units`, the get_pricing units it is priced in here (undefined where it is named only to take one rate,
 *  ONE_RATE, or to be refused with no bound, NO_BOUND), `base`, the rate its tiers were decided against (RATE_TIERS),
 *  `named`, the tables that name it, and `tokenRates`, a token-billed model's rates in USD per million tokens (TOKEN_BILLED), which fal states on its model page. */
export type FalTableEntry = { endpoint: string; units?: readonly string[]; base?: number; named: readonly string[]; tokenRates?: { input: number; output: number; image: number } };
/** Every endpoint this file names, with the units it prices each in; `families`, those billed by their settings
 *  (TIERED_FAMILIES); `countedBefore`, the units any other endpoint is priced in from its input alone (unitsBefore).
 *  Read only: nothing here moves a price or a unit. */
export function falTable(): { endpoints: FalTableEntry[]; families: string[]; countedBefore: string[] } {
  const entries = new Map<string, { units?: string[]; base?: number; named: string[]; tokenRates?: FalTableEntry["tokenRates"] }>();
  const add = (endpoint: string, table: string, units?: readonly string[], base?: number) => {
    const entry = entries.get(endpoint) ?? { named: [] };
    if (units) entry.units = entry.units ? entry.units.filter((unit) => units.includes(unit)) : [...units];
    if (base !== undefined) entry.base = base;
    entry.named.push(table);
    entries.set(endpoint, entry);
  };
  const length = ["seconds", "minutes"];
  for (const endpoint of NAMED_LENGTH.keys()) add(endpoint, "NAMED_LENGTH", endpoint === MUSIC_V25 ? ["minutes"] : length);
  for (const endpoint of BY_INPUT_MEDIA) add(endpoint, "BY_INPUT_MEDIA", length);
  for (const endpoint of TALKING_HEADS) add(endpoint, "TALKING_HEADS", length);
  for (const endpoint of BILLING_STEP.keys()) add(endpoint, "BILLING_STEP", length);
  add(COMPOSE, "COMPOSE", length);
  for (const [endpoint, count] of CALL_COUNTS) add(endpoint, "CALL_COUNTS", [count.unit]);
  for (const endpoint of PER_GENERATION.keys()) add(endpoint, "PER_GENERATION", ["images", "megapixels"]);
  for (const [endpoint, bound] of BOUNDED) add(endpoint, "BOUNDED", [bound.unit], bound.base);
  for (const [endpoint, tiers] of RATE_TIERS) add(endpoint, "RATE_TIERS", [tiers.unit], tiers.base);
  for (const endpoint of ONE_RATE) add(endpoint, "ONE_RATE");
  for (const endpoint of NO_BOUND.keys()) add(endpoint, "NO_BOUND");
  for (const endpoint of HIDDEN.keys()) add(endpoint, "HIDDEN");
  for (const endpoint of SPOKEN_TEXT.keys()) add(endpoint, "SPOKEN_TEXT", ["1000 characters"]);
  for (const [endpoint, { table }] of TOKEN_BILLED) {
    add(endpoint, "TOKEN_BILLED", [TOKEN_UNIT], 1);
    const million = (rate: number) => Math.round(rate * 1e12) / 1e6;
    entries.get(endpoint)!.tokenRates = { input: million(table.rates.input), output: million(table.rates.output), image: million(table.rates.image) };
  }
  return {
    endpoints: [...entries].map(([endpoint, entry]) => ({ endpoint, ...entry })),
    families: [...TIERED_FAMILIES],
    countedBefore: ["images", "megapixels", "audios", "1000 characters"],
  };
}

/** The rate a job of `endpoint` is billed at, against get_pricing's (in `unit`): `ratio`, its tier's rate over the rate
 *  get_pricing states (RATE_TIERS), `perUnitUsd` a charge added to each unit's price, and `words` the settings they came from (none at
 *  get_pricing's own rate); or `unknown`, why it can't be known (get_pricing stating it in another unit than its tiers' among them). 1 and nothing for an endpoint with one rate; unknown for
 *  an endpoint in a family fal bills by its settings whose rate is not decided here (TIERED_FAMILIES). */
export function rateOf(endpoint: string, unit: string, input: unknown): { ratio: number; perUnitUsd: number; words: string[] } | { unknown: string; gap?: FalGap } {
  const byName = refusedByName(endpoint);
  if (byName) return { unknown: byName, gap: "no_table" };
  if (TOKEN_BILLED.has(endpoint)) {
    return unit === TOKEN_UNIT ? { ratio: 1, perUnitUsd: 0, words: [] } : { unknown: `get_pricing states ${endpoint} per ${oneOf(unit)}, and it is quoted here by its token usage, in ${TOKEN_UNIT}`, gap: "unit_unknown" };
  }
  const tiers = RATE_TIERS.get(endpoint);
  if (!tiers) {
    const family = TIERED_FAMILIES.find((id) => endpoint === id || endpoint.startsWith(`${id}/`));
    // A variant fal adds to a family is refused until its rate is decided here, never held at get_pricing's one rate.
    if (family && !ONE_RATE.has(endpoint)) return { unknown: `fal bills ${family} by its settings and ${endpoint} has no rate decided here`, gap: "no_table" };
    return { ratio: 1, perUnitUsd: 0, words: [] };
  }
  // The ratios and the model page's rates hold only in the unit they were decided in: per second, minute or image.
  if (unit !== tiers.unit) return { unknown: `get_pricing states ${endpoint} per ${oneOf(unit)}, and its rates were decided per ${oneOf(tiers.unit)}`, gap: "unit_unknown" };
  if (!isObject(input)) return { ratio: 1, perUnitUsd: 0, words: [] };
  const bills = `fal bills ${endpoint} per ${oneOf(unit)} at a rate`;
  const tier = tiers.rate(input);
  if ("why" in tier) return { unknown: `${bills} ${tier.why}` };
  const extra = tiers.perUnitUsd?.(input);
  if (extra && "why" in extra) return { unknown: `${bills} plus a charge ${extra.why}` };
  const ratio = tier.rate / tiers.base;
  return { ratio, perUnitUsd: extra?.usd ?? 0, words: [...(ratio === 1 ? [] : [`× ${shown(ratio)} for ${tier.words} (fal's model page: $${tier.rate} against $${tiers.base})`]), ...(extra ? [`plus $${extra.usd} per ${oneOf(unit)} for ${extra.words}`] : [])] };
}

/** A talking head's voice: its input's audio_url when that is an https URL on fal's own media, written as it parses
 *  (TALKING_HEADS). */
function voiceOf(input: Record<string, unknown>): string | undefined {
  return onFalMedia(input.audio_url);
}

/** `raw` when it is an https URL on fal's own media (fal.media and its subdomains), written as it parses; else none.
 *  The cap rests on this check. It assumes a file on fal.media never changes: fal gives each file its own path and never
 *  overwrites one, so the file this meter reads (FAL_MEDIA_READ or VOICE_READ, no redirect followed) is the file fal
 *  fetches. If fal ever serves changing bytes at one fal.media URL, this is where the cap breaks. The host is the parsed
 *  URL's, so fal.media as a user name, a path or a query is not it. The URL read is the URL fal is sent, as written: one
 *  whose parsed form differs (case, spaces, dot segments, a port) is not priced, so no difference between two URL
 *  parsers can make the read and fal's fetch two files. */
export function onFalMedia(raw: unknown): string | undefined {
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  return url?.protocol === "https:" && url.href === raw && (url.hostname === "fal.media" || url.hostname.endsWith(".fal.media")) ? url.href : undefined;
}

/** How a job's input media on fal's own media is read: https only, following no redirect, so a fal.media URL can't send
 *  the read to a host whose bytes may change. */
export const FAL_MEDIA_READ = { httpsOnly: true, maxRedirects: 0 } as const;
/** How a job's input media on another host is read before it is copied to fal's storage (falMeter): https only, under
 *  VOICE_MAX_BYTES, following no redirect. The bytes read are the bytes uploaded and measured, read once. */
export const COPIED_MEDIA_READ = { maxBytes: VOICE_MAX_BYTES, httpsOnly: true, maxRedirects: 0 } as const;
/** The most of an input image on fal's own media read for its size: its header (imageSize) is within its first bytes, a
 *  JPEG's frame header after any EXIF, ICC or XMP segments. One whose header is not within them is unread. */
export const IMAGE_HEAD_BYTES = 2 * 1024 * 1024;
/** How an input image on fal's own media is read for its size: its first IMAGE_HEAD_BYTES (cut, never refused for its
 *  size), https only, following no redirect (as FAL_MEDIA_READ). An image on another host is read whole
 *  (COPIED_MEDIA_READ): those bytes are measured and copied to fal's storage. */
export const IMAGE_HEAD_READ = { maxBytes: IMAGE_HEAD_BYTES, httpsOnly: true, maxRedirects: 0, cut: true } as const;
/** The most pixels a side of an input image may state: a header stating none, or more, is refused as absurd. */
export const IMAGE_SIDE_MAX = 100_000;

/** The largest file fal's upload_file takes as base64 `data` (its tool description: "files up to 64KB"); a larger one
 *  goes by a signed PUT (`prepare_upload`). */
export const FAL_DATA_MAX_BYTES = 64_000;

/** A copy of `bytes` on fal's storage, through fal's upload_file, never a URL (fal would fetch the file again), named by
 *  their measured type (image, MP3, PCM WAV or M4A). Up to FAL_DATA_MAX_BYTES the bytes go as base64
 *  `data`; a larger file is prepared (`prepare_upload` with its name and size), and its bytes are PUT through `upload` to
 *  the `upload_url` fal signed, once the `file_url` it will have is known to be on fal's own media. The copy's URL when
 *  fal answers one on its own media (onFalMedia: cdn_url for a file sent as data, file_url for one PUT), else why there
 *  is none. */
async function copyToFal(bytes: Uint8Array, ask: Parameters<McpMeter["quote"]>[2], upload: MediaUploader | undefined, signal: AbortSignal): Promise<{ url: string } | { why: string }> {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wav = data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WAVE";
  const m4a = data.toString("latin1", 4, 8) === "ftyp";
  const fileName = imageFileName(bytes) ?? (wav ? "input.wav" : m4a ? "input.m4a" : "input.mp3");
  const put = data.byteLength > FAL_DATA_MAX_BYTES;
  if (put && !upload) return { why: `the file is ${data.byteLength} bytes, over the ${FAL_DATA_MAX_BYTES} upload_file takes as data, and this server can't PUT it to fal's storage` };
  const answer = await ask("upload_file", put ? { prepare_upload: true, file_name: fileName, file_size: data.byteLength } : { data: data.toString("base64"), file_name: fileName });
  if (!answer) return { why: "upload_file did not answer" };
  if (answer.isError === true) return { why: "upload_file answered an error" };
  const body = falReplyBody(answer);
  const target = put && isObject(body) ? body.upload_url : undefined;
  if (put && (typeof target !== "string" || !target)) return { why: "upload_file answered no upload_url to PUT the file to" };
  const given = isObject(body) ? (put ? body.file_url : (body.cdn_url ?? body.file_url ?? body.url)) : undefined;
  if (typeof given !== "string" || !given) return { why: "upload_file answered no URL" };
  const url = onFalMedia(given);
  if (!url) return { why: `upload_file answered ${given.slice(0, 200)}, not an https URL on fal.media` };
  if (put) {
    try {
      await upload!(target as string, bytes, signal);
    } catch (error) {
      return { why: `the PUT to upload_file's upload_url failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}` };
    }
  }
  return { url };
}

/** ffmpeg-api/compose's timeline end in seconds: the last keyframe's end across its tracks (timestamp and duration are
 *  milliseconds, by its OpenAPI). */
function composeSeconds(input: Record<string, unknown>): number | undefined {
  const frames = (Array.isArray(input.tracks) ? input.tracks : []).flatMap((track) => (isObject(track) && Array.isArray(track.keyframes) ? track.keyframes : []));
  const ends = frames.map((frame) => (isObject(frame) && typeof frame.timestamp === "number" && frame.timestamp >= 0 && positive(frame.duration) ? frame.timestamp + frame.duration : Number.NaN));
  return ends.length && ends.every(Number.isFinite) ? Math.max(...ends) / 1000 : undefined;
}
const COMPOSE = "fal-ai/ffmpeg-api/compose";

/** fal's units that count a job's outputs, one a call unless a field asks for more: "requests" and "generations". */
const PER_CALL_UNITS: readonly string[] = ["requests", "generations"];
/** How many of fal's per-call units one job of each endpoint makes, in the unit fal's pricing API states it in: one a
 *  call (no `field`), or as many as `field` asks for, a whole number from 1 to `max`, `fallback` when left out. From each
 *  endpoint's model page and fal OpenAPI (read 2026-12-10): Mureka's song, track and voice endpoints bill per request and
 *  answer one each; Bria's eraser and expand, feynobg, rembg-enhance, Kling's voice and TTS, MiniMax Music and Lyria 3.5
 *  answer one image, voice or audio and take no count; Bria's background replace and genfill (num_images), product shot
 *  and reimagine (num_results), text-to-image (num_images, 4 by default) and FASHN's try-on (num_samples) make that many.
 *  `times`: what multiplies that count. Bria's product shot makes num_results for each placement (placementsOf).
 *  Not here, so refused: Bria's background remove, whose page bills a job with a prompt at another rate than one
 *  without, and CassetteAI's sound effects, whose page states no rate and whose input names a duration. */
type CallCount = { unit: string; field?: string; fallback?: number; max?: number; times?: (input: Record<string, unknown>) => Counted };
/** Bria product shot's placements, each of which makes num_results shots (fal's OpenAPI, read 2026-12-10: "You will get
 *  num_results x 10 results when placement_type=automatic and according to the number of required placements x
 *  num_results if placement_type=manual_placement"): 10 automatic; manual, each placement its
 *  manual_placement_selection names (one, its default bottom_center, where it names one or none; each of a list);
 *  original and manual_padding, one. placement_type left out is manual_placement, its default. */
function placementsOf(input: Record<string, unknown>): Counted {
  const type = input.placement_type ?? "manual_placement";
  if (type === "automatic") return { n: 10, from: "placement_type automatic, 10 placements" };
  if (type === "original" || type === "manual_padding") return { n: 1, from: `placement_type ${type}, one placement` };
  if (type !== "manual_placement") return { why: `names placement_type ${shownJson(type)}, not one of automatic, manual_placement, original and manual_padding` };
  const selected = input.manual_placement_selection;
  if (!Array.isArray(selected)) return { n: 1, from: "placement_type manual_placement, one placement" };
  if (!selected.length || !selected.every((one) => typeof one === "string" && one !== "")) return { why: "names manual_placement_selection as a list that is empty or not of placements" };
  return { n: selected.length, from: `placement_type manual_placement, ${plural(selected.length, "placement")}` };
}
const oneA = (unit: string): CallCount => ({ unit });
const upTo = (field: string, fallback: number, max = 4): CallCount => ({ unit: "generations", field, fallback, max });
const CALL_COUNTS: ReadonlyMap<string, CallCount> = new Map<string, CallCount>([
  ...["mureka/api/song/describe", "mureka/api/song/edit", "mureka/api/song/recognize", "mureka/api/song/transcribe", "mureka/api/voice/clone",
    "mureka/v8/generate/soundtrack", "mureka/v8/generate/track", "mureka/v8/song/extend", "mureka/v9.5/generate/soundtrack", "mureka/v9/generate/soundtrack"].map((endpoint) => [endpoint, oneA("requests")] as const),
  ...["fal-ai/bria/eraser", "fal-ai/bria/expand", "fal-ai/feynobg", "smoretalk-ai/rembg-enhance", "fal-ai/kling-video/create-voice", "fal-ai/kling-video/v1/tts",
    "fal-ai/minimax-music", "fal-ai/minimax-music/v1.5", "fal-ai/minimax-music/v2", "google/lyria-3.5"].map((endpoint) => [endpoint, oneA("generations")] as const),
  ["fal-ai/bria/background/replace", upTo("num_images", 1)],
  ["fal-ai/bria/genfill", upTo("num_images", 1)],
  ["fal-ai/bria/product-shot", { ...upTo("num_results", 1), times: placementsOf }],
  ["fal-ai/bria/reimagine", upTo("num_results", 1)],
  ...["base", "fast", "hd"].map((variant) => [`fal-ai/bria/text-to-image/${variant}`, upTo("num_images", 4)] as const),
  ...["v1.5", "v1.6"].map((version) => [`fal-ai/fashn/tryon/${version}`, upTo("num_samples", 1)] as const),
]);

/** A job held at the most it can cost, from its input alone: `units` of fal's unit at `rate` USD each (the rate fal's
 *  model page states for its settings), with `words` saying how; or `why` it can't be bounded. `book`: for a job held at
 *  the most a size it leaves to the model can be, the USD its completed output's own sizes cost at the same rates (none
 *  when the output does not state them), which it is booked at, up to its hold (chargeOfJob). `estimated`: the hold
 *  assumes a maximum length or frame size: no length was read for it (its audio's could not be read, a video's is never
 *  read, or the model picks it, "auto"), or a Seedance video's token count, which its frame size sets, is not known until
 *  fal renders it. Its quote's words start "estimated:", as worstJob's do: a backend charging on POST /v2/fal/quote reads
 *  that as an estimate, and this server charges it that estimate, lowered once to what fal bills (Priced.estimated).
 *  `inBaseUnits`: `units` count the bound's base rate, not fal's unit (a media-length hold at a rate over its base, as
 *  H3 Max lip-sync at 1080P: $0.16 a second × 901 s × 1.2 is 3459.84 units at $0.05), so its quote's words name them as
 *  units at that rate, never as seconds or minutes. `exact` is opt-in per job. Only the rule that calculated the
 *  hold can say that the input fixes the whole price, even without a report from fal. */
type Held = { exact?: boolean; units: number; rate: number; words: string; book?: (output: unknown) => number | undefined; estimated?: true; inBaseUnits?: true; perSecond?: LengthBook } | { why: string };
/** An endpoint fal bills in a unit no input counts exactly, held at a bounded maximum (BOUNDED): `unit`, the unit fal's
 *  pricing API states it in; `base`, the rate it states, as the model page read; `of`, the job's bound. `heard`: the
 *  input media the job's bound is read from before the call (as BY_INPUT_MEDIA's media is: on fal's own media, or copied
 *  there) and given to `of` (Heard): "audio_url", the field of the audio whose length sets the job's (a talking head's
 *  voice, the track a video is made to), read as long as it plays; `images`, the fields of the images (each a URL or a
 *  list of them) whose sizes set the job's, read from their headers. A video's length is never read (its only length
 *  is its header's): a bound billed by one holds the longest its OpenAPI takes. */
type Bound = { unit: string; base: number; of: (input: Record<string, unknown>, heard?: Heard) => Held; heard?: "audio_url" | { images: readonly string[] } };
/** A job's media as read before the call (Bound.heard): `seconds`, its audio's length as it plays; `images`, each named
 *  image's width and height by its field, in the order named (none for a field the job leaves out); or `unread`, why
 *  not, in words that complete "this job ...". */
type Heard = { seconds: number } | { images: Readonly<Record<string, readonly ImagePixels[]>> } | { unread: string };

/** The short side, in pixels, of each resolution Seedance names. */
const SEEDANCE_SIDE: Readonly<Record<string, number>> = { "480p": 480, "720p": 720, "1080p": 1080, "4k": 2160 };
/** Seedance 2.0 and 2.5 (fal's model pages and OpenAPI, read 2026-12-10): billed per 1,000 tokens, "(height of output
 *  video * width of output video * duration * 24) / 1024", at the rate its page states for each resolution (`rates`).
 *  The admission ceiling uses the requested duration or the longest allowed for "auto" (15 s on 2.0, 30 s on
 *  2.5), at the requested resolution or 720p by default. Even a fixed duration leaves the delivered frame size
 *  unknown. The widest supported frame (21:9) bounds the token count for admission. Settlement uses the same
 *  estimate handling for both durations, including reported costs and verified token counts.
 *  Refused: video_urls (input video lengths are billed too) and draft jobs (a different rate). */
function seedance(rates: Readonly<Record<string, number>>, longest: number): Bound {
  const resolutions = Object.keys(rates);
  return {
    unit: "1000 tokens",
    base: rates["720p"]!,
    of: (input) => {
      if (nonEmpty(input.video_urls)) return { why: "names video_urls: fal bills the length of each input video too, and that length is not read here" };
      if (input.draft !== undefined && input.draft !== null && input.draft !== false) return { why: `asks for draft ${shownJson(input.draft)}, whose rate is not decided here` };
      const resolution = settingOf(input, "resolution", resolutions, "720p");
      if ("why" in resolution) return { why: `has a rate ${resolution.why}` };
      const asked = input.duration ?? "auto";
      const auto = asked === "auto";
      const named = typeof asked === "string" && /^\d+$/.test(asked) ? Number(asked) : asked;
      if (!auto && (!Number.isInteger(named) || (named as number) < 4 || (named as number) > longest)) return { why: `asks for duration ${shownJson(asked)}, not a whole number of seconds from 4 to ${longest}` };
      const seconds = auto ? longest : (named as number);
      const side = SEEDANCE_SIDE[resolution.value as string]!;
      const pixels = Math.ceil((side * side * 21) / 9);
      const tokens = Math.ceil((pixels * seconds * 24) / 1024);
      return { units: tokens / 1000, rate: rates[resolution.value as string]!, words: `${tokens} tokens at most: ${resolution.words}, a frame of at most ${pixels} pixels, ${auto ? `duration "auto"${input.duration === undefined ? ", its default" : ""}: the model picks the length, held at the longest it takes, ${seconds} s` : `duration ${seconds} s`}`, estimated: true };
    },
  };
}
/** The price per credit Vidu's endpoints bill at on fal: each model page states "price 0.05" with a blank billing unit,
 *  and $0.20 for its 4 s video, 4 credits (read 2026-12-10). */
const VIDU_CREDIT_USD = 0.05;
/** A Vidu endpoint fal bills a flat `credits` a video (https://fal.ai/models/fal-ai/vidu/image-to-video and its
 *  start-end-to-video and reference-to-video siblings, read 2026-12-10: "For 4s video your request will cost $0.20",
 *  $0.40 for reference-to-video). No input sets its length, resolution or count: every job makes one 4 s video. */
const viduVideo = (credits: number): Bound => ({
  unit: "credits",
  base: VIDU_CREDIT_USD,
  of: () => ({ exact: true, units: credits, rate: VIDU_CREDIT_USD, words: `${credits} credits, one 4 s video` }),
});
/** Vidu template-to-video's tiers by `template` (https://fal.ai/models/fal-ai/vidu/template-to-video and its OpenAPI's
 *  `template` description, read 2026-12-10): Standard 4 credits ($0.20), Premium 6 ($0.30), Advanced 10 ($0.50). The
 *  page names the tier of these templates only ("hug, kiss, love_pose, etc."), so any other template, or a value that is
 *  not one, is held at the dearest tier, Advanced. Its default is hug. */
const VIDU_TEMPLATE_TIERS: Readonly<Record<string, readonly [string, number]>> = {
  hug: ["Standard", 4],
  kiss: ["Standard", 4],
  love_pose: ["Standard", 4],
  lunar_newyear: ["Premium", 6],
  dynasty_dress: ["Premium", 6],
  dreamy_wedding: ["Premium", 6],
  live_photo: ["Advanced", 10],
};
const VIDU_TEMPLATE: Bound = {
  unit: "credits",
  base: VIDU_CREDIT_USD,
  of: (input) => {
    const given = input.template ?? "hug";
    const named = typeof given === "string" && Object.hasOwn(VIDU_TEMPLATE_TIERS, given) ? VIDU_TEMPLATE_TIERS[given] : undefined;
    const [tier, credits] = named ?? ["Advanced", 10];
    const which = `template ${shownJson(given)}${input.template === undefined ? ", its default" : ""}`;
    return { exact: named !== undefined, units: credits, rate: VIDU_CREDIT_USD, words: `${credits} credits: ${which}, ${named ? `a ${tier} template` : "whose tier fal's page does not name, held at the Advanced tier"}` };
  },
};
/** fal's price for endpoints its pricing API names no price for (no entry, a blank unit or $0), from each model page,
 *  read 2026-12-10 unless named: the meter (falMeter) holds a job of one at this price only when fal's pricing API names
 *  none for it, and a price it does state is used instead. Each is priced from its input in the same unit.
 *  Vidu: https://fal.ai/models/fal-ai/vidu/image-to-video (and start-end-to-video, reference-to-video,
 *  template-to-video) states "price 0.05" with a blank billing unit, $0.05 a credit.
 *  FLUX.1 [pro] (legacy): https://fal.ai/models/fal-ai/flux-pro (read 2026-12-14), deprecated and unlisted, so its
 *  pricing API names no price, but fal still runs and bills it: billing unit "megapixels" at 0.05, "billed by rounding
 *  up to the nearest megapixel". It has no BOUNDED entry: a job is priced by its image_size and num_images, as any
 *  per-megapixel endpoint. */
const FLUX_PRO_LEGACY_MEGAPIXEL_USD = 0.05;
export const FAL_OMITTED_PRICES: ReadonlyMap<string, { unit: string; unitPrice: number }> = new Map<string, { unit: string; unitPrice: number }>([
  ...["image-to-video", "start-end-to-video", "reference-to-video", "template-to-video"].map((path) => [`fal-ai/vidu/${path}`, { unit: "credits", unitPrice: VIDU_CREDIT_USD }] as const),
  ...KLING_PREVIEW.map((endpoint) => [endpoint, { unit: "seconds", unitPrice: KLING_PREVIEW_BASE }] as const),
  ["fal-ai/flux-pro", { unit: "megapixels", unitPrice: FLUX_PRO_LEGACY_MEGAPIXEL_USD }] as const,
]);
const SEEDANCE_20 = { "480p": 0.0112, "720p": 0.0112 };
/** Seedance 2.0 mini (text-, image- and reference-to-video): "$0.007 per 1,000 tokens for both 480p and 720p" (each
 *  model page, read 2026-12-10). */
const SEEDANCE_20_MINI = { "480p": 0.007, "720p": 0.007 };
const SEEDANCE_20_US = { "480p": 0.014, "720p": 0.014, "1080p": 0.0154, "4k": 0.008 };
/** The two base video endpoints use fal's Seedance 2.5 /us/ list per 1,000 tokens by resolution, as recorded
 *  on 2026-12-10 in 8b4b032253 (fal-price.ts, SEEDANCE_25_US). Keep the endpoint registrations independent. */
const SEEDANCE_25_BASE = { "480p": 0.0214, "720p": 0.0214, "1080p": 0.0234, "4k": 0.0094 };
const SEEDANCE_25_US = { "480p": 0.0214, "720p": 0.0214, "1080p": 0.0234, "4k": 0.0094 };

/** `usd` held in fal's unit at `base` USD each, rounded up to the millionth of a unit so the hold is never a hair under. */
const heldIn = (usd: number, base: number, words: string, book?: (output: unknown) => number | undefined): Held => ({
  units: Math.ceil(Math.round((usd / base) * 1e9) / 1e3) / 1e6,
  rate: base,
  words,
  ...(book ? { book } : {}),
});
/** How many images a job asks for: num_images, a whole number from 1 to `max`, 1 when left out. */
function imagesUpTo(input: Record<string, unknown>, max: number): Counted {
  const given = input.num_images;
  if (given === undefined || given === null) return { n: 1, from: "1 image, its default" };
  return Number.isInteger(given) && (given as number) >= 1 && (given as number) <= max ? { n: given as number, from: plural(given as number, "image") } : { why: `asks for num_images ${shownJson(given)}, not a whole number from 1 to ${max}` };
}
/** The width and height of an image_size: one of fal's presets (SIZES), or a whole width and height from 1 to `side`
 *  pixels (its OpenAPI's ImageSize); else why not. */
function sizeOf(size: unknown, side: number): { pixels: readonly [number, number]; words: string } | { why: string } {
  if (typeof size === "string" && Object.hasOwn(SIZES, size)) return { pixels: SIZES[size]!, words: `image_size ${size}` };
  if (isObject(size) && [size.width, size.height].every((one) => Number.isInteger(one) && (one as number) >= 1 && (one as number) <= side)) {
    return { pixels: [size.width as number, size.height as number], words: `image_size ${size.width}x${size.height}` };
  }
  return { why: `names image_size ${shownJson(size)}, neither a preset (${Object.keys(SIZES).join(", ")}) nor a whole width and height from 1 to ${side} pixels` };
}
/** The sizes a completed job's output states for its images, each a width and height; none when it states no image,
 *  or one without both. */
function outputSizes(output: unknown): (readonly [number, number])[] | undefined {
  const images = isObject(output) && Array.isArray(output.images) && output.images.length ? output.images : undefined;
  if (!images?.every((image) => isObject(image) && positive(image.width) && positive(image.height))) return undefined;
  return images.map((image) => [image.width as number, image.height as number] as const);
}

/** Ideogram v4 (fal's model pages and OpenAPI, read 2026-12-10): billed per megapixel of output at the rate its page
 *  states for each rendering_speed (`perMegapixel`; BALANCED by default), or at one rate (`perMegapixel` a number:
 *  instant, which takes no rendering_speed). fal's pricing API states it in "units" at `base` USD each. Each page's
 *  example prices a 2048 x 2048 image at 4 megapixels (fal's megapixel, MEGAPIXEL), and a megapixel begun is held whole.
 *  Its acceleration and LoRAs change no rate the page names. A job is priced at its image_size times num_images (1 to
 *  4): a width and height (up to 14142 pixels a side, its OpenAPI's ImageSize) exactly. A preset (square_hd by
 *  default) renders at pixels neither its page nor its OpenAPI states, so such a job is held at IDEOGRAM_V4_PRESET
 *  megapixels an image (2048 x 2048) and booked at the megapixels its output's images state, up to that hold (at the
 *  hold when they state none). `auto`: image-to-image, whose image_size "auto" (its default) matches the input image,
 *  "capped at ~25MP, up to 8192px per side" (its OpenAPI). That cap is approximate, so such a job is held at 8192 x
 *  8192 (64 megapixels) an image and booked the same way. `unit`: the unit fal's pricing API states it in; one it states
 *  per image (tiling, at `base` an image, which its page's per-megapixel rates do not match) holds and books each image
 *  at the dearer of the two, so neither is undercut. A job that expands its prompt is refused (IDEOGRAM_EXPANSION),
 *  after its own settings are checked. */
const IDEOGRAM_V4_SIDE = 14142;
const IDEOGRAM_V4_AUTO_SIDE = 8192;
const IDEOGRAM_V4_PRESET = 4;
/** Ideogram v4's expansion_model (its OpenAPI, read 2026-12-10): "'None' disables prompt expansion and skips its fee;
 *  'Medium' is fast; 'Large' uses Ideogram's Magic Prompt", "Medium" by default (fast and instant take "None" or
 *  "Medium"). No page states that fee, so only a job with expansion_model "None" is priced, at its per-megapixel rate
 *  alone; one that leaves it out, or names any other, is refused, estimate or not (worstJob holds no bounded job). */
const IDEOGRAM_EXPANSION: FieldRule = {
  field: "expansion_model",
  other_than: ["None"],
  or_absent: true,
  why: `expansion_model "Medium" (its default) or "Large" adds a prompt-expansion fee whose amount fal does not state (its OpenAPI, read 2026-12-10: "'None' disables prompt expansion and skips its fee"): pass expansion_model "None" and the job is priced exactly at its per-megapixel rate`,
};
function ideogramV4(base: number, perMegapixel: Readonly<Record<"TURBO" | "BALANCED" | "QUALITY", number>> | number, auto = false, unit = "units"): Bound {
  // An image's USD at `rate` a megapixel: never under fal's price an image, where it states one.
  const least = unit === "images" ? base : 0;
  const floor = least ? `, at least $${base} an image (fal's price an image)` : "";
  const held = (input: Record<string, unknown>): Held => {
    let rate: number;
    let speed = "";
    if (typeof perMegapixel === "number") rate = perMegapixel;
    else {
      const setting = settingOf(input, "rendering_speed", Object.keys(perMegapixel), "BALANCED");
      if ("why" in setting) return { why: `has a rate ${setting.why}` };
      rate = perMegapixel[setting.value as keyof typeof perMegapixel];
      speed = `, ${setting.words}`;
    }
    const count = imagesUpTo(input, 4);
    if ("why" in count) return count;
    const size = input.image_size ?? (auto ? "auto" : "square_hd");
    const left = input.image_size === undefined ? ", its default" : "";
    // A size it leaves to the model or to a preset: held at its most, booked at what its output states.
    const image = (mp: number) => Math.max(rate * mp, least);
    const book = (output: unknown) => outputSizes(output)?.reduce((sum, [width, height]) => sum + image(megapixels(width, height)), 0);
    if (auto && size === "auto") {
      const most = megapixels(IDEOGRAM_V4_AUTO_SIDE, IDEOGRAM_V4_AUTO_SIDE);
      return heldIn(image(most) * count.n, base, `$${rate} a megapixel${speed}, at most ${most} megapixels an image (image_size "auto"${left}: the input image's size, up to ${IDEOGRAM_V4_AUTO_SIDE} pixels a side)${floor}, ${count.from}`, book);
    }
    if (typeof size === "string" && Object.hasOwn(SIZES, size)) {
      return heldIn(image(IDEOGRAM_V4_PRESET) * count.n, base, `$${rate} a megapixel${speed}, at most ${IDEOGRAM_V4_PRESET} megapixels an image (image_size ${size}${left}: a preset whose pixels fal does not state)${floor}, ${count.from}`, book);
    }
    const sized = sizeOf(size, IDEOGRAM_V4_SIDE);
    if ("why" in sized) return sized;
    const each = megapixels(sized.pixels[0], sized.pixels[1]);
    return { exact: true, ...heldIn(image(each) * count.n, base, `$${rate} a megapixel${speed}, ${plural(each, "megapixel")} an image (${sized.words}${left})${floor}, ${count.from}`) };
  };
  return {
    unit,
    base,
    of: (input) => {
      const job = held(input);
      return "why" in job ? job : (refusedBy([IDEOGRAM_EXPANSION], input) ?? job);
    },
  };
}
const IDEOGRAM_V4 = { TURBO: 0.0075, BALANCED: 0.015, QUALITY: 0.025 };
const IDEOGRAM_V4_LORA = { TURBO: 0.01125, BALANCED: 0.0225, QUALITY: 0.0375 };

/** Ideogram v4.5 and its edit (fal's model pages and OpenAPI, read 2026-12-10): billed per image at the rate its page
 *  states for each quality (`rates`; medium by default), "The image size does not change the price", times num_images
 *  (1 to 8). fal's pricing API states it in "units" at $0.001 each. */
const byQuality = (rates: Readonly<Record<string, number>>): Bound => ({
  unit: "units",
  base: 0.001,
  of: (input) => {
    const quality = settingOf(input, "quality", Object.keys(rates), "medium");
    if ("why" in quality) return { why: `has a rate ${quality.why}` };
    const count = imagesUpTo(input, 8);
    if ("why" in count) return count;
    const rate = rates[quality.value as string]!;
    return { exact: true, ...heldIn(rate * count.n, 0.001, `$${rate} an image at ${quality.words}, ${count.from}`) };
  },
});

/** The most pixels Ideogram v4.6 bills at its 2K rate: "The 2K tier covers up to 4,194,304 pixels". */
const IDEOGRAM_2K = 4_194_304;
/** Ideogram v4.6 and its edit (fal's model pages and OpenAPI, read 2026-12-10): billed per image at the rate its page
 *  states for each quality (medium by default), at 2K or below (`at2K`, up to IDEOGRAM_2K pixels) or above (`above`),
 *  times num_images (1 to 8). "very low is limited to 2K": it is held at 2K, and a size it names over 2K is refused (fal
 *  refuses it too). fal's pricing API states it in "units" at $0.001 each. An image_size preset is fal's standard size
 *  (its OpenAPI), each under 2K; a width and height is held at the tier its area falls in. image_size "auto" (its
 *  default) is held above 2K: on text to image it lets the model pick "a size of about 2K", which bounds nothing, and on
 *  the edit it keeps the source image's geometry, of any size. On the edit (`edit`) only an unmasked regular edit takes a
 *  size of its own (its OpenAPI), and a localized edit keeps the source's resolution: a masked or high-precision edit is
 *  held above 2K whatever size it names. fal's output states no image sizes, so a job is booked at its hold. */
function ideogramV46(at2K: Readonly<Record<string, number>>, above: Readonly<Record<string, number>>, edit: boolean): Bound {
  return {
    unit: "units",
    base: 0.001,
    of: (input) => {
      const quality = settingOf(input, "quality", Object.keys(at2K), "medium");
      if ("why" in quality) return { why: `has a rate ${quality.why}` };
      const count = imagesUpTo(input, 8);
      if ("why" in count) return count;
      const size = input.image_size ?? "auto";
      // Why the size it is billed at is not one it names, when it is not.
      let notOwn: string | undefined;
      if (edit) {
        const precision = settingOf(input, "edit_precision", ["regular", "high"], "regular");
        if ("why" in precision) return { why: `has a size ${precision.why}` };
        if (precision.value !== "regular") notOwn = `a high-precision edit (${precision.words}) keeps the source image's size`;
        else if (named(input.mask_url)) notOwn = "a masked edit keeps the source image's size";
      }
      if (!notOwn && size === "auto") notOwn = `image_size "auto"${input.image_size === undefined ? ", its default" : ""}: ${edit ? "the source image's size" : "a size the model picks"}`;
      const sized = notOwn ? undefined : sizeOf(size, IDEOGRAM_V4_SIDE);
      if (sized && "why" in sized) return sized;
      const pixels = sized ? sized.pixels[0] * sized.pixels[1] : undefined;
      if (quality.value === "very_low" && pixels !== undefined && pixels > IDEOGRAM_2K) return { why: `names ${sized!.words}, ${pixels} pixels, over 2K (${IDEOGRAM_2K} pixels), and quality "very_low" renders at most 2K` };
      const at = quality.value === "very_low" || (pixels !== undefined && pixels <= IDEOGRAM_2K) ? "2K or below" : "above 2K";
      const rate = (at === "above 2K" ? above : at2K)[quality.value as string]!;
      return { exact: sized !== undefined || quality.value === "very_low", ...heldIn(rate * count.n, 0.001, `$${rate} an image at ${quality.words}, ${at} (${sized ? `${sized.words}, ${pixels} pixels` : notOwn}), ${count.from}`) };
    },
  };
}
/** Gemini Omni Flash (google/gemini-omni-flash, its edit, image-to-video and reference-to-video), fal's model pages read
 *  2026-12-10: "Billing is based on total token consumption", input tokens $1.875 per million and output tokens $21.875
 *  (the text-to-video page names one rate, $21.875, for "tokens"; its input is held at the input rate its other pages
 *  state), "for 720p video". Their OpenAPI (read 2026-12-10) names no resolution, so each makes 720p, and its output
 *  reports no usage. Google's model page for it (read 2026-12-10): output video billed at 5,792 tokens a second at
 *  720p; an output token limit of 65,536 (text and thinking: a 15 s video's own tokens are more) and an input token limit
 *  of 131,072. A job is held and booked at its video's seconds at 5,792 tokens each, text and thinking up to the output
 *  limit, both at the output rate, and its input up to the input limit at the input rate: what it sends (a prompt,
 *  images, a video) is never counted. `seconds`, its video's length: its duration (3 to 10, 8 by default), or the edit's,
 *  as long as the video it is given, which Google edits up to 15 s. */
function omniFlash(seconds: (input: Record<string, unknown>) => Counted): Bound {
  return byDollars(TOKEN_UNIT, 1, (input) => {
    const length = seconds(input);
    if ("why" in length) return length;
    const video = length.n * 5792;
    const usd = Math.ceil(Math.round(((video + 65536) * 21.875 + 131072 * 1.875) * 1e3) / 1e3) / 1e6;
    return { usd, words: `$${usd}: ${video} video tokens (${length.from}, 5792 a second at 720p) and up to 65536 text and thinking tokens at $21.875 per million, and up to 131072 input tokens at $1.875 per million` };
  });
}
const omniDuration = (input: Record<string, unknown>): Counted => {
  const duration = boundedOf(input, "duration", 3, 10, 8);
  return "why" in duration ? { why: `asks for duration ${shownJson(input.duration)}, not a whole number of seconds from 3 to 10` } : duration;
};
/** A video-to-video job billed per second of a video it is given, whose length is not read here: held at the most
 *  seconds its source can be (`most`, its schema's) at the rate its model page states for its resolution (`rates`,
 *  `fallback` by default), in fal's units of `unitUsd`. `perSecond` says what each second is. */
function sourceSeconds(unitUsd: number, rates: Readonly<Record<string, number>>, fallback: string, most: number, perSecond: string): Bound {
  return byDollars(TOKEN_UNIT, unitUsd, (input) => {
    const resolution = settingOf(input, "resolution", Object.keys(rates), fallback);
    if ("why" in resolution) return { why: `has a rate ${resolution.why}` };
    const rate = rates[resolution.value as string]!;
    const usd = micro(rate * most);
    return { usd, words: `$${usd}: ${most} s at most at $${rate} a second (${perSecond}, ${resolution.words})` };
  });
}
/** Recast Pro (fal-ai/recast-pro), its model page read 2026-12-10: "$0.12 per second of video at 480p, $0.24 at 720p
 *  and $0.48 at 1080p", its OpenAPI's source video "5 to 45 seconds long", 720p by default; get_pricing states it in
 *  units of $0.05 (its model page's billing, read 2026-12-10). Its output states no length. Held and booked at 45 s. */
const RECAST_PRO = sourceSeconds(0.05, { "480p": 0.12, "720p": 0.24, "1080p": 0.48 }, "720p", 45, "a source video of up to 45 s");
/** Happy Horse video-edit (alibaba/happy-horse/video-edit), its model page read 2026-12-10: "$0.14 per input second and
 *  $0.14 per output second" at 720p, "$0.56/second" at 1080p (its description's table states half that, by the output
 *  alone: the higher is held), an input of 3 to 60 s and an output "capped at 15 seconds"; 1080p by default (its
 *  OpenAPI); get_pricing states it in units of $0.14. Held and booked at 60 input and 15 output seconds: 75 seconds at
 *  half the per-second rate. */
const HAPPY_HORSE_EDIT = sourceSeconds(0.14, { "720p": 0.14, "1080p": 0.28 }, "1080p", 75, "up to 60 s of input and 15 s of output");
/** The tokens a prompt can be at most: its UTF-8 bytes (every token is one byte or more) and 100 more, for whatever
 *  framing the provider adds. Why not, when `field` is not a string. */
const PROMPT_FRAMING = 100;
function promptTokens(input: Record<string, unknown>, field: string): Counted {
  const given = input[field];
  if (typeof given !== "string") return { why: `names ${field} ${shownJson(given, 100)}, not a string` };
  const n = textBytes(input, [field]) + PROMPT_FRAMING;
  return { n, from: `its ${field}'s ${n - PROMPT_FRAMING} bytes and ${PROMPT_FRAMING} more` };
}
/** A request whose total the provider rounds "up to the closest hundredth of a cent": held $0.0001 over its tokens. */
const ROUNDING_USD = 0.0001;

/** GPT Image 2.5 Flare and Sunburst, text to image (fal's model pages and OpenAPI, read 2026-12-10), in "units"
 *  of $1: billed by token usage, "Image tokens (per 1M): $8.00 input ... $30.00 output", text input $5.00, "rounded up to
 *  the closest hundredth of a cent ($0.0001)". The page's table states one image's output cost at six sizes and each
 *  quality (high by default; "With quality: auto the model picks the quality, so the cost can reach the max column"),
 *  and "Your total cost per request is the table price plus" its prompt text, "each extra image when num_images is above
 *  1", and partial images when streaming (no endpoint here streams). Its edits bill reference images whose tokens no
 *  page bounds: refused (NO_BOUND). A size is generated at its width and height rounded down to multiples of 16
 *  ("1920x1080 ... is generated as 1920x1072"); one the table names is held at its row. Any other, and "auto" (the
 *  model picks), is held at 2880x2880, the largest square its sizes allow (at most 3840 a side and 8,294,400 pixels),
 *  whose row GPT Image 2.6's page states: square sizes take the most tokens, and 2.5's image tokens are 2.6's at high
 *  and above and fewer at low and medium. Its prompt is held at promptTokens, a token a byte, for a prompt of at most
 *  GPT_IMAGE_25_PROMPT_BYTES (2,048) bytes: English runs about 4 bytes a token, so a longer prompt's hold would bill up
 *  to 2.65 times its cost (at fal's 32,000 characters), and it is left unpriced. Its output reports no usage: booked at
 *  its hold. */
const GPT_IMAGE_25_PROMPT_BYTES = 2048;
const GPT_IMAGE_QUALITY = ["low", "medium", "high", "xhigh", "max"];
const GPT_IMAGE_25: Readonly<Record<string, readonly number[]>> = {
  "1024x768": [0.00402, 0.00903, 0.03612, 0.0642, 0.14445],
  "1024x1024": [0.00588, 0.01317, 0.05268, 0.09366, 0.21072],
  "1024x1536": [0.00474, 0.01029, 0.04116, 0.07377, 0.16464],
  "1920x1072": [0.00441, 0.00951, 0.03945, 0.07014, 0.1578],
  "2560x1440": [0.00615, 0.01434, 0.05529, 0.09828, 0.2211],
  "3840x2160": [0.01113, 0.02595, 0.10008, 0.1779, 0.40026],
};
const GPT_IMAGE_LARGEST = [0.08304, 0.14682, 0.1779, 0.31626, 0.71157];
const GPT_IMAGE_SIDE = 3840;
const GPT_IMAGE_25_TEXT: Bound = byDollars(TOKEN_UNIT, 1, (input) => {
  const quality = settingOf(input, "quality", ["auto", ...GPT_IMAGE_QUALITY], "high");
  if ("why" in quality) return { why: `has a rate ${quality.why}` };
  const column = GPT_IMAGE_QUALITY.indexOf(quality.value === "auto" ? "max" : (quality.value as string));
  const count = imagesUpTo(input, 10);
  if ("why" in count) return count;
  const prompt = promptTokens(input, "prompt");
  if ("why" in prompt) return prompt;
  if (prompt.n - PROMPT_FRAMING > GPT_IMAGE_25_PROMPT_BYTES) return { why: `is priced here for a prompt of at most ${GPT_IMAGE_25_PROMPT_BYTES} bytes, held at a token a byte: a longer one would bill well over its cost` };
  const size = input.image_size ?? "landscape_4_3";
  const left = input.image_size === undefined ? ", its default" : "";
  let row: readonly number[] | undefined;
  let at: string;
  if (size === "auto") at = `image_size "auto" (the model's pick)`;
  else {
    const sized = sizeOf(size, GPT_IMAGE_SIDE);
    if ("why" in sized) return sized;
    const [width, height] = sized.pixels.map((side) => Math.floor(side / 16) * 16);
    row = GPT_IMAGE_25[`${width}x${height}`];
    at = `${sized.words}${left}${row ? `, generated at ${width}x${height}` : ", a size its table does not name"}`;
  }
  const image = (row ?? GPT_IMAGE_LARGEST)[column]!;
  const usd = image * count.n + prompt.n * 5e-6 + ROUNDING_USD;
  return { usd, words: `$${image} an image at ${quality.words} (its column ${GPT_IMAGE_QUALITY[column]}), ${at}${row ? "" : ", held at 2880x2880"}, ${count.from}, up to ${prompt.n} prompt tokens (${prompt.from}) at $5 per 1M, and $${ROUNDING_USD} for its rounding` };
});

/** GPT Image 2.6 Sunburst, text to image (fal's model page and OpenAPI, read 2026-12-21), in "units" of $1: billed by
 *  token usage, text $5 per 1M input and $10 per 1M output ("reported text output, including reasoning"), image $30 per
 *  1M output, "rounded up to the closest hundredth of a cent ($0.0001)". Its output reports no usage, so a job is booked
 *  at its quote, which is meant to sit close to fal's bill:
 *  - its images at GPT Image 2.5's table (GPT_IMAGE_25), as 2.5's image tokens are 2.6's at high and above (2.6's page,
 *    read 2026-12-10), at a size the table names exactly (whole multiples of 16, as fal generates them; landscape_4_3,
 *    its default, is 1024x768), or 1920x1080, which the page says is generated as 1920x1072, and quality high, xhigh or
 *    max, times num_images (1 to 10);
 *  - its prompt at promptTokens, at $5 per 1M, for a prompt of at most GPT_IMAGE_26_PROMPT_BYTES (2,048) bytes: held at
 *    a token a byte, a longer one would bill up to 2.65 times its cost (about 4 bytes a token in English), so it is left
 *    unpriced;
 *  - its reasoning at GPT_IMAGE_26_REASONING_TOKENS, a stated allowance at $10 per 1M: no input caps it, and reasoning
 *    past it is fal's to bill and this quote's to miss (the job is not refused for it). 41 jobs at the default (high,
 *    landscape_4_3, one image) billed at most $0.0363 against the table's $0.03612, so its reasoning was near nothing;
 *  - $0.0001 for its rounding.
 *  Not priced, so sent unpriced as before, since a job is booked at its quote and a worst case would be its bill: low
 *  and medium quality (2.6's image tokens there are more than 2.5's, by an amount no page read states); "auto" quality
 *  (the model's pick, up to the max column) and "auto" size, and a size the table does not name (held at 2880x2880, it
 *  would bill up to five times its cost); and gif and svg output (gif renders 2 to 16 frames, and svg is written by
 *  another model, svg_model). */
const GPT_IMAGE_26_REASONING_TOKENS = 500;
const GPT_IMAGE_26_PROMPT_BYTES = 2048;
const GPT_IMAGE_26_FORMATS = ["png", "jpeg", "webp"];
const GPT_IMAGE_26_SUNBURST_TEXT: Bound = byDollars(TOKEN_UNIT, 1, (input) => {
  const quality = settingOf(input, "quality", ["high", "xhigh", "max"], "high");
  if ("why" in quality) return { why: `has a rate its quality sets, and only high, xhigh and max are priced here: 2.6's image tokens at low and medium are more than 2.5's table states, by an amount not read, and "auto" may reach the max column` };
  const format = settingOf(input, "output_format", GPT_IMAGE_26_FORMATS, "png");
  if ("why" in format) return { why: `is priced here for png, jpeg and webp output only: gif renders up to 16 frames and svg is written by another model` };
  const column = GPT_IMAGE_QUALITY.indexOf(quality.value as string);
  const count = imagesUpTo(input, 10);
  if ("why" in count) return count;
  const prompt = promptTokens(input, "prompt");
  if ("why" in prompt) return prompt;
  if (prompt.n - PROMPT_FRAMING > GPT_IMAGE_26_PROMPT_BYTES) return { why: `is priced here for a prompt of at most ${GPT_IMAGE_26_PROMPT_BYTES} bytes, held at a token a byte: a longer one would bill well over its cost` };
  const size = input.image_size ?? "landscape_4_3";
  const left = input.image_size === undefined ? ", its default" : "";
  if (size === "auto") return { why: `is priced here at a size its table names, and image_size "auto" is the model's pick` };
  const sized = sizeOf(size, GPT_IMAGE_SIDE);
  if ("why" in sized) return sized;
  // Only a size the table names exactly, or 1920x1080, which the page says is generated as 1920x1072: how fal rounds any
  // other size onto a row is not stated.
  const [shownWidth, shownHeight] = sized.pixels;
  const [width, height] = shownWidth === 1920 && shownHeight === 1080 ? [1920, 1072] : [shownWidth, shownHeight];
  const row = GPT_IMAGE_25[`${width}x${height}`];
  if (!row) return { why: `is priced here at a size its table names, and ${sized.words} (${shownWidth}x${shownHeight}) is not one of them` };
  const image = row[column]!;
  const reasoning = GPT_IMAGE_26_REASONING_TOKENS * 10e-6;
  const usd = image * count.n + prompt.n * 5e-6 + reasoning + ROUNDING_USD;
  return { usd, words: `$${image} an image at ${quality.words} (its column ${GPT_IMAGE_QUALITY[column]}), ${sized.words}${left}, generated at ${width}x${height}, ${count.from}, up to ${prompt.n} prompt tokens (${prompt.from}) at $5 per 1M, ${GPT_IMAGE_26_REASONING_TOKENS} reasoning tokens at $10 per 1M (a stated allowance: no input caps its reasoning), and $${ROUNDING_USD} for its rounding` };
});

/** MAI Image 2.7 and its Flash, text to image (fal's model pages and OpenAPI, read 2026-12-10), in "units" of $1:
 *  billed by token usage, "$5 per million text input tokens and $34 per million image output tokens" (Flash: $1.75 and
 *  $10), "A 1024 x 1024 output uses 1,024 image tokens", "rounded up to the nearest $0.0001". One image a job, at most
 *  4,194,304 pixels (2048 x 2048; its OpenAPI): held at 4,096 image tokens whatever its size, its prompt at
 *  promptTokens, and $0.0001 for its rounding. Its output reports no usage: booked at its hold. `rates`: USD per 1M
 *  tokens. */
const MAI_IMAGE_TOKENS = 4096;
const maiImage = (rates: { text: number; image: number }): Bound =>
  byDollars(TOKEN_UNIT, 1, (input) => {
    const resolution = settingOf(input, "resolution", ["1K", "2K"], "1K");
    if ("why" in resolution) return { why: `has a size ${resolution.why}` };
    const prompt = promptTokens(input, "prompt");
    if ("why" in prompt) return prompt;
    const usd = (MAI_IMAGE_TOKENS * rates.image + prompt.n * rates.text) / 1e6 + ROUNDING_USD;
    return { usd, words: `${MAI_IMAGE_TOKENS} image tokens at most (2048 x 2048, its largest) at $${rates.image} per 1M, up to ${prompt.n} prompt tokens (${prompt.from}) at $${rates.text} per 1M, and $${ROUNDING_USD} for its rounding` };
  });

/** Moondream 3 segment (fal-ai/moondream3-preview/segment; its fal model page, read 2026-12-10): "$0.40 per million input
 *  tokens, and $3.50 per million output tokens", in "units" of $1. Its model card (read 2026-12-10) states a usable
 *  context of 32K tokens, its input and output together: held at 32,768 tokens at the output rate. Its output reports the
 *  tokens it used (usage_info), booked at fal's rates up to its hold. */
const MOONDREAM3_CONTEXT = 32768;
const MOONDREAM3_SEGMENT: Bound = {
  unit: TOKEN_UNIT,
  base: 1,
  of: () => {
    const book = (output: unknown) => {
      const usage = isObject(output) && isObject(output.usage_info) ? output.usage_info : undefined;
      const [input, made] = [usage?.input_tokens, usage?.output_tokens];
      return Number.isInteger(input) && Number.isInteger(made) && (input as number) >= 0 && (made as number) >= 0 ? ((input as number) * 0.4 + (made as number) * 3.5) / 1e6 : undefined;
    };
    return heldIn((MOONDREAM3_CONTEXT * 3.5) / 1e6, 1, `${MOONDREAM3_CONTEXT} tokens at most (its 32K context, input and output) at $3.50 per 1M, the dearer rate`, book);
  },
};
/** The width and height a completed job's one output image states (its `image`), or none. */
function outputImageSize(output: unknown): readonly [number, number] | undefined {
  const image = isObject(output) && isObject(output.image) ? output.image : undefined;
  return image && positive(image.width) && positive(image.height) ? [image.width as number, image.height as number] : undefined;
}
/** An upscaler billed by the size of the one image it makes, which follows its input image's (not read here): held at
 *  the dearest its output can cost (`most`, `words` saying why) and booked at the size its output states (`at`, the USD
 *  of a width and height), up to that hold. In "units" of `base`. */
const byOutputSize = (base: number, most: number, words: string, at: (width: number, height: number) => number): Bound => ({
  unit: TOKEN_UNIT,
  base,
  of: () => heldIn(most, base, words, (output) => {
    const size = outputImageSize(output);
    return size ? at(size[0], size[1]) : undefined;
  }),
});
/** Bria upscale exact (bria/upscale/image/exact; its fal model page and OpenAPI, read 2026-12-10, in "units" of $0.08):
 *  "$0.08 for output images up to 24 MP, $0.16 for outputs above 24 MP and up to 48 MP, and $0.24 for outputs above 48
 *  MP and up to 72 MP"; its OpenAPI: "A result past 70 megapixels is lowered to fit". Held at $0.24; booked at its
 *  output's tier, in megapixels of 1,000,000 pixels (the more of them). */
const BRIA_UPSCALE_EXACT = byOutputSize(0.08, 0.24, "an output of at most 70 megapixels, in the $0.24 tier (48 to 72 MP)", (width, height) => {
  const mp = (width * height) / 1e6;
  return mp <= 24 ? 0.08 : mp <= 48 ? 0.16 : 0.24;
});
/** Kandinsky image super-resolution v2 (kandinsky/image-sr/v2; its fal model page and OpenAPI, read 2026-12-10, in
 *  "units" of $0.001): "$0.001 per output megapixel (1024×1024 pixels), rounded up to the next whole megapixel"; "The
 *  output's longest side is at most 8192 pixels". Held at 8192 x 8192, 64 megapixels; booked at its output's. */
const KANDINSKY_IMAGE_SR = byOutputSize(0.001, megapixels(8192, 8192) * 0.001, "an output of at most 8192 x 8192, 64 megapixels at $0.001 each", (width, height) => megapixels(width, height) * 0.001);

/** A bound whose most a job costs is in USD (`usd`), held as that many units of fal's `unit` at `base` USD each, rounded
 *  up (heldIn): the rate tables' and the bounds fal's pricing API states in units of a price. */
function byDollars(unit: string, base: number, usd: (input: Record<string, unknown>) => Dollars): Bound {
  return {
    unit,
    base,
    of: (input) => {
      const most = usd(input);
      if ("why" in most) return most;
      const held = { exact: most.exact, ...heldIn(most.usd, base, most.words, most.book) };
      return most.estimated ? { ...held, estimated: true as const, ...(most.perSecond ? { perSecond: most.perSecond } : {}) } : held;
    },
  };
}
/** A bound's most USD, in words, or why it has none. `book`: the USD its completed output costs at the same rates, read
 *  from what the output states (the length or sizes it left to the model, the images it returns; Held's book). */
/** `estimated`: held at the longest its OpenAPI takes, the length left to the model ("auto"): Held.estimated. */
type Dollars = { exact?: boolean; usd: number; words: string; book?: (output: unknown) => number | undefined; estimated?: true; perSecond?: LengthBook } | { why: string };
/** The items of each of `lists` (a list of URLs or of objects, each one billed) and each of `singles` a job names. */
const itemsIn = (lists: readonly string[], singles: readonly string[] = []) => (input: Record<string, unknown>): Counted => {
  let n = 0;
  for (const field of lists) {
    const given = input[field];
    if (given === undefined || given === null) continue;
    if (!Array.isArray(given)) return { why: `its ${field} is not a list` };
    n += given.length;
  }
  for (const field of singles) if (typeof input[field] === "string" && input[field] !== "") n += 1;
  return n ? { n, from: plural(n, "input") } : NONE;
};
/** One priced setting of a rate table: the input `field`, the `values` its model page names a rate for, its OpenAPI
 *  `default`, and `default_unknown` when none is stated (a job that leaves it out is held at its dearest value).
 *  `present`: priced by whether the job gives the field at all (true or false), not by its value. `area`: a size given
 *  as { width, height }, from `min` to `max` pixels (its OpenAPI's range), is priced at the first of `tiers` whose
 *  `most` pixels it fits, at that tier's `key` in `rates`. */
type RateSetting = {
  field: string;
  default: unknown;
  values: readonly unknown[];
  default_unknown: boolean;
  present?: boolean;
  area?: { min: number; max: number; tiers: readonly { most: number; key: string }[] };
};
/** The rate key of a size given as { width, height } for a setting priced by its `area`, or why it has none. */
function areaKey(setting: RateSetting, value: unknown): { key: string; words: string } | { why: string } | undefined {
  if (!setting.area || !isObject(value) || !("width" in value || "height" in value)) return undefined;
  const { width, height } = value as { width?: unknown; height?: unknown };
  if (!Number.isInteger(width) || !Number.isInteger(height) || (width as number) <= 0 || (height as number) <= 0) return { why: `names ${setting.field} ${shownJson(value)}, not a whole width and height` };
  const pixels = (width as number) * (height as number);
  if (pixels < setting.area.min || pixels > setting.area.max) return { why: `names ${setting.field} ${width}×${height}, ${pixels} pixels, outside the ${setting.area.min} to ${setting.area.max} its OpenAPI allows` };
  const tier = setting.area.tiers.find((one) => pixels <= one.most);
  if (!tier) return { why: `names ${setting.field} ${width}×${height}, ${pixels} pixels, which fal's model page names no rate for` };
  return { key: tier.key, words: `${setting.field} ${width}×${height} (${pixels} pixels, up to ${tier.most})` };
}
/** A model's rates from its fal model page and OpenAPI (fal-rate-tables.ts): `rates` in USD per `per` (a job, an output,
 *  a second), keyed by each setting's value as JSON writes it, joined with "|" in `settings` order, and the length last
 *  for `per_length`; `count`, the outputs a job asks for; `seconds`, the length it names (`auto`: a job naming "auto" or
 *  null for it, or leaving it out with no default stated, hands the length to the model, and is held at `max` and booked
 *  at the length its output states, up to that hold: tableHeld); `extras`, what it adds for each
 *  input it bills (`per_output`: for each output too; `skip_first`: the first is free); `fixed_usd`, what it adds once;
 *  `refuse_when`, the inputs that leave its price to what the job makes, each refused (`null`: given as null). `base` is fal's price of one
 *  `unit`, as its pricing API states it. `booked_by`: a model billed per output its output lists (its page: "per returned
 *  output image"), held at the count it asks for at most and booked at the images its output returns, at the rate held. */
export type RateTable = {
  id: string;
  unit: string;
  base: number;
  settings: readonly RateSetting[];
  rates: Readonly<Record<string, number>>;
  per: "job" | "output" | "second";
  count: { field: string; default: number | null; min: number; max: number } | null;
  seconds: { field: string; default: number | string | null; min: number; max: number; least: number | null; string: boolean; auto?: boolean } | null;
  per_length: { field: string; default: unknown } | null;
  extras: readonly { what: string; lists: readonly string[]; singles: readonly string[]; usd: number; per_output: boolean; skip_first: boolean }[];
  fixed_usd: number;
  refuse_when: readonly FieldRule[];
  booked_by?: "images";
  quote: string;
};
const named = (value: unknown): boolean => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);
/** An input that leaves a job's price to what it makes, or to a charge no page states: its `field` given as one of
 *  `values`, as any value but `other_than`'s, left out or null (`or_absent`), named at all (`present`), or given as
 *  null (`null`); `why` follows what the job names. */
type FieldRule = { field: string; values?: readonly unknown[]; other_than?: readonly unknown[]; or_absent?: boolean; present?: boolean; null?: boolean; why: string };
/** Why `input` is refused by the first of `rules` it meets, in words; else undefined. */
function refusedBy(rules: readonly FieldRule[], input: Record<string, unknown>): { why: string } | undefined {
  const among = (list: readonly unknown[] | undefined, value: unknown) => (list ?? []).some((one) => jsonKey(one) === jsonKey(value));
  for (const rule of rules) {
    const value = input[rule.field];
    // `null`: a field given as null (not left out), which hands the setting to the model.
    const hit = rule.present ? named(value) : rule.null && value === null && rule.field in input ? true : value === undefined || value === null ? rule.or_absent === true : rule.other_than ? !among(rule.other_than, value) : among(rule.values, value);
    if (hit) return { why: `${value === undefined || value === null ? `leaves out ${rule.field}` : `names ${rule.field} ${shownJson(value)}`}, and ${rule.why}` };
  }
  return undefined;
}
/** Pick the rate before multiplying by duration or count. Only admission can use the dearest
 *  alternative for a setting without a stated default. */
function tableRate(table: RateTable, input: Record<string, unknown>): { exact: boolean; rate: number; words: string[] } | { why: string } {
  const refused = refusedBy(table.refuse_when, input);
  if (refused) return refused;
  const words: string[] = [];
  let exact = true;
  let keys: string[][] = [[]];
  for (const setting of table.settings) {
    const value = setting.present ? named(input[setting.field]) : input[setting.field];
    const listed = (one: unknown) => setting.values.some((each) => jsonKey(each) === jsonKey(one));
    if (value === "auto" || (value === null && setting.default_unknown)) exact = false;
    const sized = areaKey(setting, value);
    let options: string[];
    if (sized) {
      if ("why" in sized) return sized;
      options = [sized.key];
      words.push(sized.words);
    } else if (value !== undefined && (value !== null || listed(null))) {
      if (!listed(value)) return { why: `names ${setting.field} ${shownJson(value)}, which fal's model page names no rate for` };
      options = [jsonKey(value)!];
      words.push(setting.present ? `${setting.field} ${value ? "given" : "not given"}` : `${setting.field} ${shownJson(value)}`);
    } else if (!setting.default_unknown) {
      if (setting.default === "auto") exact = false;
      options = [jsonKey(setting.default)!];
      words.push(`${setting.field} ${shownJson(setting.default)}, its default`);
    } else {
      exact = false;
      options = setting.values.map((value) => jsonKey(value)!);
      words.push(`${setting.field} left out, with no default stated: held at its dearest`);
    }
    keys = keys.flatMap((key) => options.map((option) => [...key, option]));
  }
  if (table.per_length) {
    const length = input[table.per_length.field] ?? table.per_length.default;
    if (length === undefined || length === null) return { why: `leaves out ${table.per_length.field}, and its OpenAPI states no default` };
    keys = keys.map((key) => [...key, jsonKey(length) ?? ""]);
    words.push(`${table.per_length.field} ${shownJson(length)}${input[table.per_length.field] === undefined ? ", its default" : ""}`);
  }
  const rates = keys.map((key) => table.rates[key.join("|")]).filter((rate): rate is number => typeof rate === "number");
  if (!rates.length) return { why: `names settings together (${words.join(", ")}) that fal's model page names no rate for` };
  return { exact, rate: Math.max(...rates), words };
}

/** A job of `table` held at its settings' rate times its count or length in whole seconds,
 *  plus its extras and fixed charge. */
function tableHeld(table: RateTable, input: Record<string, unknown>): Dollars {
  const selected = tableRate(table, input);
  if ("why" in selected) return selected;
  const { rate, words } = selected;
  // A maximum image count, a fixed allowance (tokens or rounding) or a
  // composite fee does not prove what fal billed.
  let exact = selected.exact && !table.booked_by && !table.fixed_usd;
  let count = 1;
  if (table.count) {
    const asked = input[table.count.field] ?? table.count.default;
    if (!Number.isInteger(asked) || (asked as number) < table.count.min || (asked as number) > table.count.max) return { why: `names ${table.count.field} ${shownJson(input[table.count.field])}, not a whole number from ${table.count.min} to ${table.count.max}` };
    count = asked as number;
    if (table.per === "output") words.push(`${table.count.field} ${count}${input[table.count.field] === undefined ? ", its default" : ""}`);
  }
  let times = table.per === "output" ? count : 1;
  // A length the model picks: the whole seconds its completed output states, when it states one.
  let picked: ((output: unknown) => number | undefined) | undefined;
  // Held at the longest its OpenAPI takes, the length left to the model: an estimate (Held.estimated).
  let estimated = false;
  let leastSeconds = 0;
  if (table.per === "second") {
    const length = table.seconds!;
    const raw = input[length.field] ?? length.default;
    if (length.auto && (raw === undefined || raw === null || raw === "auto")) {
      // "auto", null or left out: the model picks the length, at most the longest its OpenAPI takes. Held there, and
      // booked at the length its output states (unitsAfter), up to that hold.
      exact = false;
      times = Math.max(length.max, length.least ?? 0);
      estimated = true;
      leastSeconds = length.least ?? 0;
      const given = input[length.field];
      words.push(`${length.field} ${given === undefined ? "left out" : shownJson(given)}: the model picks the length, held at the longest its OpenAPI takes, ${times} s`);
      picked = (output) => {
        const stated = unitsAfter("seconds", output);
        return stated === undefined ? undefined : Math.max(wholeSeconds(stated), length.least ?? 0);
      };
    } else {
      if (raw === undefined || raw === null) return { why: `leaves out ${length.field}, and its OpenAPI states no default: the length fal bills is known only after the job` };
      const seconds = typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < length.min || seconds > length.max) return { why: `names ${length.field} ${shownJson(raw)}, not a number of seconds from ${length.min} to ${length.max}` };
      times = Math.max(Math.ceil(seconds), length.least ?? 0);
      // Frame conversions and rounded or minimum lengths are ceilings. For a
      // single-rate range, duration can itself be a maximum. Require a fixed
      // length, a selected tier or a rule distinguishing named lengths from auto.
      exact &&= (length.field === "duration" || length.field === "duration_seconds") && times === seconds &&
        (length.min === length.max || table.settings.length > 0 || !!length.auto);
      words.push(`${length.field} ${seconds} s${input[length.field] === undefined ? ", its default" : ""}${times > Math.ceil(seconds) ? `, billed at least ${times} s` : ""}`);
    }
  }
  let extraUsd = 0;
  for (const extra of table.extras) {
    const items = itemsIn(extra.lists, extra.singles)(input);
    if ("why" in items) return items;
    const n = Math.max(0, items.n - (extra.skip_first ? 1 : 0));
    if (!n) continue;
    exact = false;
    extraUsd += extra.usd * n * (extra.per_output ? count : 1);
    words.push(`$${extra.usd} for each of ${n} ${extra.what}${extra.per_output ? ` × ${count}` : ""}`);
  }
  const usd = rate * times + extraUsd + table.fixed_usd;
  // Booked at what its output states, up to the hold: the length a model picked (seconds.auto), or the images it
  // returns (booked_by), each at the rate it was held at; extras billed per output are not booked so, and keep it at
  // its hold.
  const lengthOf = picked;
  const perOutput = table.extras.some((extra) => extra.per_output);
  // The same price as data (LengthBook), carried on its receipt so a collection holding no quote books it alike.
  const perSecond: LengthBook | undefined = lengthOf ? { secondUsd: rate, baseUsd: extraUsd + table.fixed_usd, leastSeconds } : undefined;
  const book = perSecond ? (output: unknown) => lengthBooked(perSecond, output) : table.booked_by === "images" && table.per === "output" && !perOutput ? (output: unknown) => {
    const images = isObject(output) && Array.isArray(output.images) ? output.images.length : undefined;
    return images ? rate * images + extraUsd + table.fixed_usd : undefined;
  } : undefined;
  return { exact, usd, words: `$${rate} a${table.per === "output" ? "n output" : ` ${table.per}`}${times !== 1 ? ` × ${times}` : ""} for ${words.join(", ")}${table.fixed_usd ? `, $${table.fixed_usd} a job` : ""}${book && !lengthOf ? ", booked at the images its output returns" : ""}`, ...(book ? { book } : {}), ...(estimated ? { estimated: true as const } : {}), ...(estimated && perSecond ? { perSecond } : {}) };
}
/** A rate table's bound, in fal's unit for it (`base` USD each), rounded up so the hold is never a hair under. */
const tableBound = (table: RateTable): Bound => byDollars(table.unit, table.base, (input) => tableHeld(table, input));

// A count of billed seconds can replace a duration estimate only when it measures
// the table's entire charge. Frame counts, minimums and composite fees need more.
const SECOND_RATES = new Map(RATE_TABLES.filter((table) =>
  table.unit === "seconds" && table.per === "second" && table.seconds?.field === "duration" &&
  !table.seconds.least && !table.count && !table.per_length && !table.fixed_usd && !table.extras.length &&
  table.settings.length && new Set(Object.values(table.rates)).size > 1
).map((table) => [table.id, table]));

/** Keep the same increase over the table's base for both admission and collection. */
const boundScale = (live: number, base: number) => Math.max(1, live / base);

function reportedSecondRate(endpoint: string, price: { unit: string; unitPrice: number }, input: unknown): number | undefined {
  const table = SECOND_RATES.get(endpoint);
  if (!table || price.unit !== table.unit || !isObject(input)) return;
  for (const setting of table.settings) {
    const value = input[setting.field];
    if (value === null || (value === undefined && setting.default_unknown)) return;
    // Voice control is selected by the presence of a list of voice IDs.
    if (setting.present && value !== undefined) {
      if (setting.field !== "voice_ids" || !Array.isArray(value) || !value.every((id) => typeof id === "string" && id.trim())) return;
    }
  }
  const selected = tableRate(table, input);
  if ("why" in selected) return;
  const rate = selected.rate * boundScale(price.unitPrice, table.base);
  return positive(rate) ? rate : undefined;
}

/** fal's smart-resize (its model page and OpenAPI, read 2026-12-10; billing unit "images" at $0.15): "$0.15 per output
 *  image (charged double for 4K outputs), plus a $0.05 minimum vision analysis fee per request", and
 *  len(target_sizes) × num_images_per_size images (1 to 4, 1 by default), each target size "<width>x<height>", 1 to 10
 *  of them, made at "the smallest nano-banana-pro preset that fully covers" it, from the tier its resolution hint (1K by
 *  default) names up. Every image is held at the 4K rate, $0.30, unless every size is provably under the 4K tier: both
 *  its sides within 2048 pixels (Nano Banana Pro's 2K square covers it) and a resolution hint of 1K or 2K; then at
 *  $0.15. Plus the fee. fal states no output after the job that says which tier it billed, so it is booked at that hold. */
const SMART_RESIZE_SIDE = 2048;
const smartResize: Bound = {
  unit: "images",
  base: 0.15,
  of: (input) => {
    const sizes = input.target_sizes;
    if (!Array.isArray(sizes) || sizes.length < 1 || sizes.length > 10) return { why: "names no target_sizes as a list of 1 to 10 sizes, each of which makes its images" };
    const each = input.num_images_per_size ?? 1;
    if (!Number.isInteger(each) || (each as number) < 1 || (each as number) > 4) return { why: `names num_images_per_size ${shownJson(input.num_images_per_size)}, not a whole number from 1 to 4` };
    const hint = input.resolution ?? "1K";
    const under = (size: unknown) => {
      const match = typeof size === "string" ? /^(\d+)x(\d+)$/.exec(size.trim()) : null;
      return match !== null && Number(match[1]) <= SMART_RESIZE_SIDE && Number(match[2]) <= SMART_RESIZE_SIDE;
    };
    const below = (hint === "1K" || hint === "2K") && sizes.every(under);
    const rate = below ? 0.15 : 0.3;
    const images = sizes.length * (each as number);
    const usd = images * rate + 0.05;
    const why = below ? `every size within ${SMART_RESIZE_SIDE}x${SMART_RESIZE_SIDE} at resolution ${hint}` : "the 4K rate, as not every size is provably under the 4K tier";
    // Its images at the rate the fee spread over them, so the hold is the dollars to the cent and the units its images.
    return { units: images, rate: usd / images, words: `${plural(images, "image")} (${plural(sizes.length, "target size")} × num_images_per_size ${each}) at $${rate}, ${why}, and $0.05 a request` };
  },
};

/** LTX Video 13B distilled image-to-video, priced from its rate table at $0.04 a second of num_frames at 24 fps (fal's
 *  model page, read 2026-12-10: "$0.04 per second of generated video (at 24 fps)"). Its OpenAPI takes a frame_rate from
 *  1 to 60 (24 its default), and the page does not say whether a slower one is billed by its frames or by the seconds
 *  they play: a job under 24 fps is held at the seconds they play (num_frames / frame_rate), the longer. A faster one
 *  stays at 24 fps, the longer there. */
const LTX13 = "fal-ai/ltx-video-13b-distilled/image-to-video";
const atFrameRate = (bound: Bound): Bound => ({
  ...bound,
  of: (input, heard) => {
    const rate = input.frame_rate ?? 24;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 1 || rate > 60) return { why: `names frame_rate ${shownJson(input.frame_rate)}, not a number from 1 to 60` };
    const held = bound.of(input, heard);
    if ("why" in held || rate >= 24) return held;
    const slower = 24 / rate;
    return { ...held, units: Math.ceil(Math.round(held.units * slower * 1e9) / 1e3) / 1e6, words: `${held.words}, × ${shown(slower)}: at frame_rate ${rate} its frames play ${shown(slower)} times as long as at 24 fps` };
  },
});

/** fal's pricing API states the talking heads, lip-syncs and subtitles below in a bare "units" (read 2026-12-10), as it
 *  does the models priced from their rate tables: each is bounded in USD at its model page's rates and held as that many
 *  units of $1 (`base` 1), scaled up only where get_pricing states more than $1 a unit. */
const UNIT_USD = 1;
/** `seconds` in whole seconds, rounded up: rounded to the microsecond first, so a length a float leaves a hair over a
 *  whole second is that second. */
const wholeSeconds = (seconds: number): number => Math.ceil(Math.round(seconds * 1e6) / 1e6);
/** The seconds a video whose length follows an audio of `seconds` is held at: the next whole second past it (floor + 1,
 *  rounded to the microsecond first), as the video's last frame can run past the audio's end, so an audio of exactly
 *  10 s holds 11 s and one of 9.4 s holds 10. An audio-only output or input keeps its length rounded up. */
const pastEnd = (seconds: number): number => Math.floor(Math.round(seconds * 1e6) / 1e6) + 1;

/** A talking head fal bills per second of the video it makes, which runs as long as the audio at its audio_url (`heard`,
 *  read as it plays), at the rate its model page states for its resolution (`rates`, `fallback` its default), in whole
 *  seconds rounded up. `script`: the endpoint can speak a text prompt in a stock voice instead, whose length follows the
 *  speech it makes, which no input bounds (the prompt has no maximum length in its OpenAPI): such a job is refused. From
 *  fal's model pages and OpenAPI (read 2026-12-10). Held at the next whole second past the audio's length (pastEnd).
 *  - HeyGen Avatar 6 (identity-, image- and ref-video-to-video): "Billing is calculated per second of video generated,
 *    at $0.10 per second for 1080p and $0.145 per second for 2K. Video length follows the input speech audio" (or, on
 *    identity-to-video, the input audio or, for a text script, the generated speech; with an audio_url, "prompt and
 *    voice are ignored"). Its resolution is 1080p (the default) or 2k. Avatar 6 Turbo: $0.05 and $0.0875. The page states
 *    no rounding, so a part second is held as a whole one.
 *  - Creatify Aurora: "$0.07 per video second for 480p, $0.14 per video second for 720p generation. Video seconds will be
 *    rounded upwards"; 720p is the default. Its video is an image speaking or singing the audio at its audio_url, the
 *    only input with a length, so it is held at that audio's length. */
const spoken = (rates: Readonly<Record<string, number>>, fallback: string, script = false): Bound => ({
  unit: TOKEN_UNIT,
  base: UNIT_USD,
  heard: "audio_url",
  of: (input, heard) => {
    const resolution = settingOf(input, "resolution", Object.keys(rates), fallback);
    if ("why" in resolution) return { why: `has a rate ${resolution.why}` };
    if (!named(input.audio_url)) {
      return { why: script ? "names no audio_url: a prompt spoken in a stock voice makes a video as long as the speech it makes, which no input bounds (the prompt has no maximum length in fal's OpenAPI), so it is priced only with an audio_url, whose length sets the video's" : "names no audio_url, whose length sets the video's" };
    }
    // An audio_url whose length could not be read is refused: no longest audio is held for these.
    if (!heard || !("seconds" in heard)) return { why: heard && "unread" in heard ? heard.unread : "names an audio_url whose length was not read" };
    const rate = rates[resolution.value as string]!;
    const seconds = pastEnd(heard.seconds);
    return heldIn(rate * seconds, UNIT_USD, `$${rate} a second × ${seconds} s: ${resolution.words}, the next whole second past its audio_url's length, as its video's last frame can run past the audio`);
  },
});
const AVATAR_6 = { "1080p": 0.1, "2k": 0.145 };
const AVATAR_6_TURBO = { "1080p": 0.05, "2k": 0.0875 };

/** Kling's lip-syncs, billed by the length of the video at their video_url, which no read can time (an mp4's length is
 *  only its header's), so a job is held at the longest video their OpenAPI takes (`longest`): fal's model pages (read
 *  2026-12-10) price both "$0.014 per input video seconds, rolling up to closest 5 second increment". The page's readme
 *  reads that as $0.014 per 5-second increment; the price block's reading, $0.014 a second, is the higher, and is held.
 *  OpenAPI (read 2026-12-10): audio-to-video's video_url takes "2–10s"; text-to-video's "2-60s" ("If validation fails,
 *  an error is returned"). text-to-video's speech follows its text, at most 120 characters (maxLength) at voice_speed
 *  0.8 or more, well under its longest video in either of its languages; audio-to-video takes audio up to 60 s, which
 *  fal does not bill (it bills the input video). */
const lipsynced = (longest: number): Bound => ({
  unit: TOKEN_UNIT,
  base: UNIT_USD,
  of: () => {
    const seconds = Math.ceil(longest / 5) * 5;
    return heldIn(0.014 * seconds, UNIT_USD, `$0.014 a second of input video × ${seconds} s, the longest video_url its OpenAPI takes, as its length is not read`);
  },
});

/** VEED's subtitles' preset tiers (its OpenAPI, read 2026-12-10): a dynamic preset is billed at 2×, a basic one at 1×. */
const SUBTITLE_TIERS: ReadonlyMap<unknown, number> = new Map([
  ...["glass", "whisper", "glide2", "fusion", "glide", "terminal", "handwritten", "backdrop", "backdrop2"].map((preset) => [preset, 2] as const),
  ...["simple", "plain", "beans", "corpo", "boo", "shadeplay", "casper", "capri", "lowkey", "vinta", "diego", "ali", "slay", "kitty", "hustle", "karl", "sprout", "flex", "mint", "rizz", "vegas"].map((preset) => [preset, 1] as const),
]);
/** VEED's subtitles (veed/subtitles), fal's model page (read 2026-12-10): "$0.10 per minute of input video, with a 2x
 *  multiplier for resolutions above 1080p and a 2x multiplier for dynamic styling. Setting a translation_language adds a
 *  flat +$0.20 / minute surcharge on top. Minimum charge: 1 minute", and "Max Video Duration: ≤1080p → 2 hours; >1080p →
 *  1 hour". The video's length and resolution are not read (an mp4's are only its header's), so a job is held at the
 *  dearer of the longest video at each: 120 minutes at 1×, or 60 at 2×, at its preset's tier (preset is required), plus
 *  the translation surcharge for each of those minutes when it names a translation_language. */
const SUBTITLES: Bound = {
  unit: TOKEN_UNIT,
  base: UNIT_USD,
  of: (input) => {
    const tier = SUBTITLE_TIERS.get(input.preset);
    if (tier === undefined) return { why: input.preset === undefined ? "names no preset, which sets its rate and has no default" : `names preset ${shownJson(input.preset)}, which fal's model page names no tier for` };
    const translated = named(input.translation_language);
    const perMinute = (resolution: number) => 0.1 * resolution * tier + (translated ? 0.2 : 0);
    const [upTo1080p, above] = [120 * perMinute(1), 60 * perMinute(2)];
    const most = Math.max(upTo1080p, above);
    const longest = upTo1080p >= above ? "120 minutes, the longest video its page takes at up to 1080p" : "60 minutes, the longest video its page takes above 1080p";
    return heldIn(most, UNIT_USD, `$${micro(most)} for ${longest}: preset ${shownJson(input.preset)} at ${tier}×${translated ? `, translation_language ${shownJson(input.translation_language)} at $0.20 a minute` : ""}, as the video's length and resolution are not read`);
  },
};

const CLEAN_AUDIO = "veed/clean-audio";

/** A rate for a job's settings, in USD per `per` seconds of its media (1 by default: a rate a second), and the most
 *  seconds its OpenAPI lets that media run at them (`longest`; none stated, an audio whose length can't be read is
 *  refused). `over`: the rate is `times` higher for media billed past `seconds`. */
type MediaRate = { rate: number; words: string; longest?: number; over?: { seconds: number; times: number } } | { why: string };
/** How an endpoint billed by the length of its media rounds it, from its model page: up to whole `step`s of seconds
 *  (`per`'s by default: a rate a minute bills whole minutes where the page states no finer step), `least` seconds at
 *  the least. `video`: its output is a video whose length follows the media, held at the next whole second past the
 *  media's length (pastEnd) before it is rounded to its step. */
type MediaSteps = { secondsFirst?: boolean; per?: number; step?: number; least?: number; video?: boolean };
/** An endpoint fal bills by the length of the media it is given (or of an output as long as that media), in `unit` at
 *  `base` USD each (its pricing API's unit and rate: "units" unless named), at `at`'s rate for the job's settings,
 *  rounded as `steps` says. With `heard`, its audio: held at that audio's length as it plays (Bound.heard), or, where
 *  that can't be read, at the most its OpenAPI lets it run (`longest`), which fal refuses past; where its OpenAPI states
 *  no most, refused. Without, its video, whose length is not read: held at that most. */
function byMediaLength({ unit = "units", base, at, heard, steps = {} }: { unit?: string; base: number; at: (input: Record<string, unknown>) => MediaRate; heard?: "audio_url"; steps?: MediaSteps }): Bound {
  const { per = 1, step = per, least = 0, video = false } = steps;
  const each = per === 1 ? "a second" : per === 60 ? "a minute" : per === 3600 ? "an hour" : `per ${per} s`;
  const whole = step === 1 ? "whole seconds" : step === 60 ? "whole minutes" : step === 3600 ? "whole hours" : `steps of ${step} s`;
  return {
    unit,
    base,
    ...(heard ? { heard } : {}),
    of: (input, length) => {
      const rate = at(input);
      if ("why" in rate) return { why: `has a rate ${rate.why}` };
      const read = length && "seconds" in length ? length.seconds : undefined;
      const unread = length && "unread" in length ? length.unread : `names no ${heard ?? "media"}, whose length sets the job's`;
      if (read === undefined && rate.longest === undefined) return { why: `${unread}, and fal's OpenAPI for it states no longest ${heard ?? "media"} to hold it at` };
      // Rounded to the microsecond first, so a length a float leaves a hair over a whole step is that step.
      const media = read ?? rate.longest!;
      const played = video ? pastEnd(media) : Math.round(media * 1e6) / 1e6;
      // Clean audio rounds the measured seconds first, then bills each minute begun.
      const seconds = Math.max(least, Math.ceil((steps.secondsFirst ? Math.round(played) : played) / step) * step);
      const times = rate.over && seconds > rate.over.seconds ? rate.over.times : 1;
      const how = !heard
        ? "the longest source its OpenAPI takes, as a video's length is not read (its only length is its header's)"
        : read === undefined
          ? `the most its OpenAPI lets its ${heard} run, as this job's could not be read: it ${unread}`
          : `its ${heard}'s length, ${micro(read)} s as it plays, read before the call, ${video ? "to the next whole second past it (its video's last frame can run past the audio), " : ""}in ${whole}${least ? `, ${least} s at the least` : ""}`;
      const over = times === 1 ? "" : ` × ${times} past ${rate.over!.seconds} s`;
      const held = heldIn((rate.rate * seconds * times) / per, base, `$${rate.rate} ${each} for ${rate.words} × ${seconds} s${over}, ${how}`);
      if ("why" in held) return held;
      // Its units count the base rate (Held.inBaseUnits), whether its media's length was read or not.
      // Held at its longest because no length was read for it, a worst case (Held.estimated): an audio that could not be
      // read, or a bound that never reads its media (no `heard`: a video's length, H3 relight).
      return { ...held, inBaseUnits: true, ...(read === undefined ? { estimated: true as const } : {}) };
    },
  };
}
/** A rate by one setting (`rates`, by value; `fallback`, its default; none: the job must name it), each with the most
 *  seconds its OpenAPI takes at it. */
const mediaRate = (field: string, rates: Readonly<Record<string, { rate: number; longest?: number }>>, fallback?: string, also: Omit<Extract<MediaRate, { rate: number }>, "rate" | "words"> = {}) => (input: Record<string, unknown>): MediaRate => {
  const setting = settingOf(input, field, Object.keys(rates), fallback);
  return "why" in setting ? setting : { ...also, ...rates[setting.value as string]!, words: setting.words };
};
/** One rate at any setting, and the most seconds its OpenAPI lets the media run (none: unbounded). */
const oneRate = (rate: number, longest?: number) => (): MediaRate => ({ rate, words: "its one rate", ...(longest !== undefined ? { longest } : {}) });
/** LTX 2.5 audio-to-video (fal's model pages and OpenAPI, read 2026-12-10; its pricing API states each in "units" at
 *  $0.01): "$0.13 per second of input audio at 1080p" fast, "$0.17" pro, at any setting. Its audio_url "must be between
 *  2 and 20 seconds; pro models support a maximum of 10 seconds". Billed by the second, held in whole ones. */
const ltxAudioToVideo = (rate: number, longest: number): Bound => byMediaLength({ base: 0.01, at: () => ({ rate, words: "its one rate (1080p)", longest }), heard: "audio_url" });
/** MiniMax H3 Max relight (fal's model page and OpenAPI, read 2026-12-10; "units" at $0.05): billed "per second of
 *  generated video, which matches the source video length": $0.05 at 480P, $0.08 at 768P (the default), $0.16 at 1080P
 *  and $0.32 at 2K. Its video_url is a "source video up to 15 seconds long". */
const H3_RELIGHT = byMediaLength({ base: 0.05, at: mediaRate("resolution", { "480P": { rate: 0.05, longest: 15 }, "768P": { rate: 0.08, longest: 15 }, "1080P": { rate: 0.16, longest: 15 }, "2K": { rate: 0.32, longest: 15 } }, "768P") });

/** The endpoints fal bills by the length of an audio they are given, or of an output that runs as long as it, where the
 *  model page or the OpenAPI says so (each read 2026-12-10; `unit` and `base`, the pricing API's unit and rate as each
 *  page's billing states it). Each job is held at that audio's length as it plays (Bound.heard: an MP3's frames or a
 *  PCM WAV's samples, read before the call, on fal's own media or copied there), at the page's rate for its settings,
 *  in the steps the page rounds to (where it states none, up to a whole unit of its rate), and booked at that hold; a
 *  video whose length follows the audio, at the next whole second past the audio's length (pastEnd). An
 *  audio whose length can't be read is held at the longest its OpenAPI takes, or refused where it states none.
 *  A model page that states a rate a second or a minute and does not say of what (Demucs, DeepFilterNet 3, Cohere and
 *  fal's speech-to-text, ElevenLabs' voice changer, the Chatterbox speech-to-speech pair, Kling AI Avatar v1, HeyGen
 *  Avatar 3 to 5, VEED's lipsyncs and avatars, Fabric 1.0 fast, SAM Audio's text-guided separate) is not one of them:
 *  an audio's length is not known to be what it bills.
 *  - OmniHuman and OmniHuman v2: their OpenAPI's output `duration` is the "Duration of audio input/video output as used
 *    for billing", $0.14 and $0.105 a second (no rounding stated: whole seconds). OmniHuman's audio "must be under 30s";
 *    v2's runs "between 4 and 300 seconds".
 *  - Kling AI Avatar v2 Pro and Standard ($0.115 and $0.0562 a second): "Output Duration: Matches audio length. Video
 *    automatically scaled to audio file duration", and Standard's "per-second pricing ... scales linearly with audio
 *    duration". No longest audio is stated.
 *  - sync-3 image-to-video: "$0.1333 per output second" ($8 a minute, its pricing API's), and its audio_url: "The output
 *    video matches its duration". No longest audio is stated.
 *  - MiniMax H3 Max lip-sync ("units" at $0.05, $0.05 a second at 480P, $0.08 at 768P, its default, $0.16 at 1080P and
 *    $0.32 at 2K, per second of generated video; "A 1.2x multiplier is added to videos over 15 seconds"): its audio_url
 *    "Supports up to 15 minutes. The output video matches the supplied audio duration".
 *  - PixVerse VibeMV ($0.06 a second at 720p, its default, $0.09 at 1080p): "Audio is billed in whole seconds, rounded
 *    up, with a 10-second minimum and a 6-minute maximum"; its audio_url runs 10 seconds to 6 minutes.
 *  - VEED Clean Audio ($0.0125 a minute): "1 unit = 1 minute of input audio. The duration is rounded to whole seconds,
 *    then up to the next full minute; minimum 1 unit"; its audio_url "Up to 30 minutes".
 *  - Kotoba STT: "$0.25 per hour of input audio; billed per input audio second"; its audio_url "Up to 2 minutes".
 *  - ElevenLabs Scribe v2: "$0.008 per minute of input audio. If keyterm is used, your request will cost 30% more" (its
 *    OpenAPI's keyterms: "Adds 30% premium"); no rounding stated, so whole minutes. No longest audio is stated.
 *  - ElevenLabs forced alignment ("units" at $0.22): "$0.22 per hour of audio input. It will be rounded upwards to the
 *    nearest hour"; its audio "can be up to 10 hours long".
 *  - SAM Audio span-separate ("units" at $0.05): "billed $0.05 per 30s of output audio ... $0.025 per 30s per additional
 *    reranking candidate" (1 to 7), and its output, trim_to_span left false, "returns the full audio length" (true
 *    trims it to the spans, shorter). No longest audio is stated. */
/** A video whose length follows its audio, in whole seconds past it. */
const VIDEO: MediaSteps = { video: true };
const AUDIO_LENGTH: ReadonlyMap<string, Bound> = new Map<string, Bound>([
  ["fal-ai/bytedance/omnihuman", byMediaLength({ unit: "seconds", base: 0.14, at: oneRate(0.14, 30), heard: "audio_url", steps: VIDEO })],
  ["bytedance/omnihuman/v2", byMediaLength({ unit: "seconds", base: 0.105, at: oneRate(0.105, 300), heard: "audio_url", steps: VIDEO })],
  ["fal-ai/kling-video/ai-avatar/v2/pro", byMediaLength({ unit: "seconds", base: 0.115, at: oneRate(0.115), heard: "audio_url", steps: VIDEO })],
  ["fal-ai/kling-video/ai-avatar/v2/standard", byMediaLength({ unit: "seconds", base: 0.0562, at: oneRate(0.0562), heard: "audio_url", steps: VIDEO })],
  ["fal-ai/sync-lipsync/v3/image-to-video", byMediaLength({ unit: "minutes", base: 8, at: oneRate(8), heard: "audio_url", steps: { ...VIDEO, per: 60, step: 1 } })],
  [
    "minimax/h3-max/lip-sync/image-to-video",
    byMediaLength({ unit: "seconds", base: 0.05, at: mediaRate("resolution", { "480P": { rate: 0.05 }, "768P": { rate: 0.08 }, "1080P": { rate: 0.16 }, "2K": { rate: 0.32 } }, "768P", { longest: 900, over: { seconds: 15, times: 1.2 } }), heard: "audio_url", steps: VIDEO }),
  ],
  ["pixverse/music-video/vibemv", byMediaLength({ unit: "seconds", base: 0.06, at: mediaRate("resolution", { "720p": { rate: 0.06 }, "1080p": { rate: 0.09 } }, "720p", { longest: 360 }), heard: "audio_url", steps: { least: 10 } })],
  [CLEAN_AUDIO, byMediaLength({ unit: "minutes", base: 0.0125, at: oneRate(0.0125, 1800), heard: "audio_url", steps: { per: 60, least: 60, secondsFirst: true } })],
  ["kotoba-technologies/kotoba-stt/v1/speech-to-text", byMediaLength({ unit: "seconds", base: 0.0000694444, at: oneRate(0.25, 120), heard: "audio_url", steps: { per: 3600, step: 1 } })],
  ["fal-ai/elevenlabs/speech-to-text/scribe-v2", byMediaLength({ unit: "minutes", base: 0.008, at: scribeRate, heard: "audio_url", steps: { per: 60 } })],
  ["fal-ai/elevenlabs/forced-alignment", byMediaLength({ unit: "units", base: 0.22, at: oneRate(0.22, 36_000), heard: "audio_url", steps: { per: 3600 } })],
  ["fal-ai/sam-audio/span-separate", byMediaLength({ unit: "units", base: 0.05, at: samRate, heard: "audio_url", steps: { per: 30 } })],
]);
/** Scribe v2's rate: $0.008 a minute, 30% more with keyterms (any but an empty list or none). */
function scribeRate(input: Record<string, unknown>): MediaRate {
  const keyed = input.keyterms !== undefined && input.keyterms !== null && !(Array.isArray(input.keyterms) && input.keyterms.length === 0);
  return keyed ? { rate: 0.0104, words: "keyterms, 30% more" } : { rate: 0.008, words: "no keyterms" };
}
/** SAM Audio span-separate's rate: $0.05 per 30 s, and $0.025 per 30 s for each reranking candidate past the first. */
function samRate(input: Record<string, unknown>): MediaRate {
  const given = input.reranking_candidates ?? 1;
  if (!Number.isInteger(given) || (given as number) < 1 || (given as number) > 7) return { why: `its reranking_candidates sets, and ${shownJson(input.reranking_candidates)} is not a whole number from 1 to 7` };
  const extra = (given as number) - 1;
  return { rate: 0.05 + 0.025 * extra, words: `reranking_candidates ${given}${input.reranking_candidates === undefined ? ", its default" : ""}` };
}

/** The inputs of H3 Max reference-to-video whose reference tokens no input bounds, each with why, in words that
 *  complete "its reference tokens ..." (its model page's pricing section, read 2026-12-10). */
const H3_UNBOUNDED_REFERENCES: readonly (readonly [string, string])[] = [
  ["reference_video_urls", "follow each clip's frames at its own frame rate (\"source frame rate matters\"), which nothing caps"],
  ["reference_audio_urls", "are stated only approximately (\"approximately 80 tokens per second ... Exact usage can vary\")"],
  ["reference_conditions", "are those of whatever it lists, reference videos and audio among them"],
  ...["image_url", "middle_image_url", "end_image_url"].map((field) => [field, "count the output canvas's tokens, (width ÷ 32) × (height ÷ 32), and the canvas follows the first frame's shape, which nothing caps"] as const),
  ["target_audio_url", "are not stated for a target audio track, nor whether it counts any"],
];
/** The most reference tokens one reference image counts on H3 Max: "1,024 tokens" square, 1,376 at 4:3, 1,824 at 16:9 and
 *  2,560 at 5:2, the widest of the shapes it accepts ("from 2:5 to 5:2"), whatever the output's resolution. */
const H3_IMAGE_TOKENS = 2560;
/** MiniMax H3 Max reference-to-video (https://fal.ai/models/minimax/h3-max/reference-to-video, its pricing section and
 *  OpenAPI, read 2026-12-10): "Output generation is billed using the requested duration (`duration`) and selected
 *  resolution", $0.05 a second at 480P, $0.08 at 768P (its default) and $0.16 at 1080P, for a duration of 0.92 to 15 s
 *  (5 by default), plus "Reference cost = max(0, reference tokens − 4,096) × $0.02 / 1,000", not rounded to blocks. Each
 *  of its reference_image_urls (up to 9) is held at H3_IMAGE_TOKENS. Any input whose tokens nothing bounds
 *  (H3_UNBOUNDED_REFERENCES) is refused. Its output reports reference_tokens but no cost, so a job is booked at its hold.
 *  H3 Max Turbo reference-to-video (https://fal.ai/models/minimax/h3-max-turbo/reference-to-video, read 2026-12-10):
 *  "$0.025 per second at 480p, $0.04 per second at 768p, and $0.08 per second at 1080p ... The first 4,096 reference
 *  tokens are included; additional reference tokens cost $0.024 per 1K tokens", while get_pricing states $0.05 a second,
 *  a rate its page names for no resolution: each is held at the higher. Its page states no tokens a reference counts
 *  (`imageTokens` none), so a job naming any reference is refused, reference images too; one naming none is priced.
 *  get_pricing states both per second at $0.05. */
function h3Reference(rates: Readonly<Record<string, number>>, perThousand: number, imageTokens?: number): Bound {
  return byDollars("seconds", 0.05, (input) => {
    const resolution = settingOf(input, "resolution", Object.keys(rates), "768P");
    if ("why" in resolution) return { why: `has a rate ${resolution.why}` };
    const seconds = input.duration ?? 5;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0.92 || seconds > 15) return { why: `names duration ${shownJson(input.duration)}, not a number of seconds from 0.92 to 15` };
    const unbounded = [...H3_UNBOUNDED_REFERENCES, ...(imageTokens === undefined ? [["reference_image_urls", "are not stated on its model page"] as const] : [])].find(([field]) => named(input[field]));
    if (unbounded) return { why: `names ${unbounded[0]}, whose reference tokens ${unbounded[1]}: it is priced only without it` };
    const images = itemsIn(["reference_image_urls"])(input);
    if ("why" in images) return images;
    if (images.n > 9) return { why: `names ${images.n} reference_image_urls, over the 9 its OpenAPI takes` };
    const tokens = images.n * (imageTokens ?? 0);
    const surcharge = (Math.max(0, tokens - 4096) * perThousand) / 1000;
    const rate = rates[resolution.value as string]!;
    const usd = rate * seconds + surcharge;
    const references = images.n ? `, and ${plural(images.n, "reference image")} at up to ${imageTokens} tokens each, ${tokens} tokens, ${Math.max(0, tokens - 4096)} past the 4,096 included at $${perThousand} per 1,000` : ", and no reference tokens";
    // No allowance for unknown reference tokens may contribute to an exact
    // price. Turbo also holds the higher of two conflicting rates.
    const exact = surcharge === 0 && imageTokens !== undefined;
    return { exact, usd, words: `$${rate} a second × ${seconds} s (${resolution.words}, duration ${seconds} s${input.duration === undefined ? ", its default" : ""})${references}` };
  });
}

/** The pixels in a megapixel of a model whose page does not state its own: a million, the larger count of a size than
 *  1024 x 1024's (MEGAPIXEL), so a size is never held at fewer megapixels than fal could bill it at. */
const MILLION = 1_000_000;
/** A size's whole megapixels of `pixels` each, rounded up (a megapixel begun is billed whole, the larger reading where a
 *  page does not say). */
const wholeMegapixels = (size: ImagePixels, pixels: number): number => Math.ceil(Math.round(((size.width * size.height) / pixels) * 1e6) / 1e6);
/** A size with each side rounded up to a multiple of 64: a model that rounds its output's sides to the multiple of 8,
 *  16, 32 or 64 it works in makes it no larger than this. */
const aligned = (size: ImagePixels): ImagePixels => ({ width: Math.ceil(size.width / 64) * 64, height: Math.ceil(size.height / 64) * 64 });
const shownSize = (size: ImagePixels): string => `${size.width}x${size.height}`;
/** The sizes a completed job's output states for its images (`images`, or one `image`), each a width and height; none
 *  when it states no image, or one without both. */
function outputImages(output: unknown): ImagePixels[] | undefined {
  if (!isObject(output)) return undefined;
  const images = Array.isArray(output.images) && output.images.length ? output.images : isObject(output.image) ? [output.image] : undefined;
  if (!images?.every((image) => isObject(image) && positive(image.width) && positive(image.height))) return undefined;
  return images.map((image) => ({ width: image.width as number, height: image.height as number }));
}

/** An output image's size from a job's input and its input images' sizes (one, for byInputImage), and how, in words;
 *  or why it can't be known. */
type OutputSize = (input: Record<string, unknown>, images: readonly ImagePixels[]) => { size: ImagePixels; words: string } | { why: string };
/** The output is the input image's size (a restorer, a background remover, a fill or an edit that keeps its canvas). */
const sameSize: OutputSize = (_input, [image]) => ({ size: image!, words: `its input image's ${shownSize(image!)}` });
/** The input image's size times `field`, a number from `min` to `max` (no `max`: none), `fallback` by default. */
const timesFactor = (field: string, fallback: number, min: number, max?: number): OutputSize => (input, [image]) => {
  const given = input[field] ?? fallback;
  if (typeof given !== "number" || !Number.isFinite(given) || given < min || (max !== undefined && given > max)) return { why: `names ${field} ${shownJson(input[field])}, not a number from ${min}${max === undefined ? " up" : ` to ${max}`}` };
  const size = { width: Math.ceil(image!.width * given), height: Math.ceil(image!.height * given) };
  return { size, words: `its input image's ${shownSize(image!)} × ${field} ${given}${input[field] === undefined ? ", its default" : ""}` };
};
/** SeedVR2's image upscalers (OpenAPI, read 2026-12-10): upscale_mode "factor" (its default) multiplies the dimensions
 *  by upscale_factor (1 to 10, 2 by default); "target" calculates the factor from target_resolution (720p, 1080p, its
 *  default, 1440p or 2160p), which the schema does not say is the short side: the largest reading, the short side
 *  scaled to it (never below 1×), is held. */
const SEEDVR_TARGETS: Readonly<Record<string, number>> = { "720p": 720, "1080p": 1080, "1440p": 1440, "2160p": 2160 };
const seedvrSize: OutputSize = (input, images) => {
  const mode = input.upscale_mode ?? "factor";
  if (mode === "factor") return timesFactor("upscale_factor", 2, 1, 10)(input, images);
  if (mode !== "target") return { why: `names upscale_mode ${shownJson(mode)}, not factor or target` };
  const target = input.target_resolution ?? "1080p";
  const side = typeof target === "string" ? SEEDVR_TARGETS[target] : undefined;
  if (side === undefined) return { why: `names target_resolution ${shownJson(target)}, not one of ${Object.keys(SEEDVR_TARGETS).join(", ")}` };
  const [image] = images;
  const factor = Math.max(1, side / Math.min(image!.width, image!.height));
  return { size: { width: Math.ceil(image!.width * factor), height: Math.ceil(image!.height * factor) }, words: `its input image's ${shownSize(image!)} with its short side at target_resolution ${target}` };
};
/** An image_size the job names (one of fal's presets, or a width and height up to 14142 pixels, fal's ImageSize), or,
 *  where it names none (or "auto", where `auto`), its input image's size. */
const sizedOrSame = (auto: boolean): OutputSize => (input, images) => {
  const size = input.image_size;
  if (size === undefined || size === null || (auto && size === "auto")) return sameSize(input, images);
  const named = sizeOf(size, 14142);
  return "why" in named ? named : { size: { width: named.pixels[0], height: named.pixels[1] }, words: named.words };
};
/** FLUX Kontext's resolution_mode (OpenAPI, read 2026-12-10): "match_input" (its default) "will attempt to use the same
 *  resolution as the input image ... adjusted to be compatible with the model's requirements (e.g. dimensions must be
 *  multiples of 16 and within supported limits)"; "auto" and the aspect ratios pick a size from "a predefined set"
 *  whose pixels fal does not state, so a job naming one is refused. */
const kontextSize: OutputSize = (input, images) => {
  const mode = input.resolution_mode ?? "match_input";
  return mode === "match_input" ? sameSize(input, images) : { why: `names resolution_mode ${shownJson(mode)}, which picks a size from a set whose pixels fal does not state (only match_input, its default, is priced: the input image's size)` };
};
/** An outpaint's canvas: its input image's size grown by the margins it names (`fields`: left, right, top, bottom, each
 *  a whole number from 0 to `most`). The image is held at the larger of its two orientations (a JPEG fal turns upright
 *  by its EXIF orientation swaps them), so the canvas is never held smaller than fal makes it. */
const outpainted = (most: number, [left, right, top, bottom]: readonly [string, string, string, string]): OutputSize => (input, [image]) => {
  const margins = [left, right, top, bottom].map((field) => input[field] ?? 0);
  const bad = margins.findIndex((margin) => !Number.isInteger(margin) || (margin as number) < 0 || (margin as number) > most);
  if (bad >= 0) return { why: `names ${[left, right, top, bottom][bad]} ${shownJson(margins[bad])}, not a whole number of pixels from 0 to ${most}` };
  const [l, r, t, b] = margins as number[];
  const grown = (w: number, h: number) => ({ width: w + l! + r!, height: h + t! + b! });
  const [one, other] = [grown(image!.width, image!.height), grown(image!.height, image!.width)];
  const size = one.width * one.height >= other.width * other.height ? one : other;
  return { size, words: `its input image's ${shownSize(image!)} grown by ${l} + ${r} by ${t} + ${b} pixels` };
};

/** A model fal bills per megapixel of its output, whose output is sized from its input image (`size`): no image_size
 *  sets it, or one the job may leave out. Held at that size, each side rounded up to a multiple of 64 (aligned), in whole
 *  megapixels of `pixels` each, at `rate` (its model page's) times the images it asks for (num_images, 1 to `most`; none
 *  where it takes no count), and booked at its output's own sizes at the same rate, up to that hold. `field`: the input
 *  image field read (Bound.heard). */
function byInputImage(rate: number, size: OutputSize, { most = 0, field = "image_url", pixels = MILLION }: { most?: number; field?: string; pixels?: number } = {}): Bound {
  return {
    unit: "megapixels",
    base: rate,
    heard: { images: [field] },
    of: (input, heard) => {
      if (!heard || "unread" in heard) return { why: heard && "unread" in heard ? heard.unread : `names no ${field}, whose size sets the output's` };
      if (!("images" in heard)) return { why: `names no ${field}, whose size sets the output's` };
      const images = heard.images[field] ?? [];
      if (!images.length) return { why: `names no ${field}, whose size sets the output's` };
      const count = most ? imagesUpTo(input, most) : { n: 1, from: "1 image" };
      if ("why" in count) return count;
      // A field fal takes one image in, named as a list, is held at the largest of them.
      const largest = images.reduce((most, image) => (image.width * image.height > most.width * most.height ? image : most));
      const out = size(input, [largest]);
      if ("why" in out) return out;
      const held = aligned(out.size);
      const each = wholeMegapixels(held, pixels);
      const book = (output: unknown) => outputImages(output)?.reduce((sum, image) => sum + wholeMegapixels(image, pixels) * rate, 0);
      const unit = pixels === MILLION ? "a million pixels" : "1024 x 1024";
      return heldIn(rate * each * count.n, rate, `$${rate} a megapixel × ${plural(each, "megapixel")} an image (${out.words}, held at ${shownSize(held)}, in whole megapixels of ${unit}), × ${count.from}`, book);
    },
  };
}

/** FLUX.2's endpoints, which fal bills per "processed megapixel": each input image's megapixels and each output's, of
 *  1024 x 1024 each (FLUX.2 [pro]'s page: "1 megapixel is 1024 × 1024 pixels"; each page prices a 1024x1024 image at one
 *  megapixel and rounds up). `rate`, a megapixel's (`first`: the first output megapixel's, where it is dearer). `size`,
 *  its output's size from the job (sizedFlux2); `field`, its input images (none: text-to-image). Its inputs are billed
 *  as read (a page that resizes them to a megapixel bills no more than that), whole each. A job of more than one image
 *  is held at its inputs again with each, the larger reading, as the pages do not say. Booked at its hold. `loras`: a
 *  job with LoRAs is held at 2.5×, the most fal's page adds for them (FLUX.2 [dev] LoRA edit: "LoRAs over 2GB in size
 *  will accrue an extra 50% charge per GB ... The max limit is now 5GB"), as their size is not read. */
function flux2(rate: number, size: OutputSize, { first = rate, field, most = 0, loras = false }: { first?: number; field?: string; most?: number; loras?: boolean } = {}): Bound {
  return {
    unit: "processed megapixels",
    base: first,
    ...(field ? { heard: { images: [field] } } : {}),
    of: (input, heard) => {
      if (heard && "unread" in heard) return { why: heard.unread };
      const images = field && heard && "images" in heard ? heard.images[field] ?? [] : [];
      if (field && !images.length) return { why: `names no ${field}, the images it edits` };
      const count = most ? imagesUpTo(input, most) : { n: 1, from: "1 image" };
      if ("why" in count) return count;
      const out = size(input, images);
      if ("why" in out) return out;
      const output = wholeMegapixels(aligned(out.size), MEGAPIXEL);
      const inputs = images.reduce((sum, image) => sum + wholeMegapixels(image, MEGAPIXEL), 0);
      const each = output + inputs;
      const total = each * count.n;
      const times = loras && Array.isArray(input.loras) && input.loras.length ? 2.5 : 1;
      const usd = (first + rate * (total - 1)) * times;
      const tier = first === rate ? `$${rate} a megapixel` : `$${first} the first megapixel and $${rate} each after`;
      const inWords = images.length ? ` and ${plural(inputs, "megapixel")} of its ${plural(images.length, "input image")} (${images.map(shownSize).join(", ")})` : "";
      return heldIn(usd, first, `${tier} × ${plural(total, "processed megapixel")}: ${plural(output, "megapixel")} of output (${out.words}, held at ${shownSize(aligned(out.size))})${inWords}${count.n > 1 ? `, × ${count.from}` : ""}${times > 1 ? ", × 2.5 for its LoRAs, the most fal adds for their size" : ""}`);
    },
  };
}
/** A FLUX.2 output's size: the image_size the job names (a preset or a width and height), else `missing`'s. */
const sizedFlux2 = (missing: "input" | "refuse" | "input or 2048"): OutputSize => (input, images) => {
  const size = input.image_size;
  if (size !== undefined && size !== null && size !== "auto") {
    const named = sizeOf(size, 14142);
    return "why" in named ? named : { size: { width: named.pixels[0], height: named.pixels[1] }, words: named.words };
  }
  if (missing === "refuse" || !images.length) return { why: `names image_size ${shownJson(size ?? "auto")}: the model sets the output's size, which fal does not state` };
  const largest = images.reduce((most, image) => (image.width * image.height > most.width * most.height ? image : most));
  if (missing === "input") return { size: largest, words: `its largest input image's ${shownSize(largest)}, as no image_size is named` };
  // Its OpenAPI states sizes "between 512 and 2048 pixels" a side but not the size it makes with none: the larger of
  // 2048 x 2048 and its largest input image.
  const most = largest.width * largest.height > 2048 * 2048 ? largest : { width: 2048, height: 2048 };
  return { size: most, words: `${shownSize(most)}, the larger of its OpenAPI's largest size (2048 x 2048) and its largest input image, as no image_size is named` };
};

/** fal's Patina (model page, read 2026-12-10): "$0.01 plus $0.01 per megapixel, per output map. For example, a 1024x1024
 *  input image generating all 5 map types will cost $0.06": each map at its input image's size (megapixels of 1024 x
 *  1024, as the example prices one), maps from its `maps` list (all five by default). Booked at its hold. */
const PATINA_MAPS = 5;
const PATINA: Bound = {
  unit: "megapixels",
  base: 0.01,
  heard: { images: ["image_url"] },
  of: (input, heard) => {
    if (!heard || "unread" in heard || !("images" in heard)) return { why: heard && "unread" in heard ? heard.unread : "names no image_url, whose size sets the maps'" };
    const [image] = heard.images.image_url ?? [];
    if (!image) return { why: "names no image_url, whose size sets the maps'" };
    const maps = input.maps ?? Array.from({ length: PATINA_MAPS });
    if (!Array.isArray(maps) || !maps.length) return { why: `names maps ${shownJson(input.maps)}, not a list of maps` };
    const each = wholeMegapixels(aligned(image), MEGAPIXEL);
    return heldIn(0.01 + 0.01 * each * maps.length, 0.01, `$0.01 a request and $0.01 a megapixel of each of ${plural(maps.length, "map")} × ${plural(each, "megapixel")} (its input image's ${shownSize(image)}, held at ${shownSize(aligned(image))})`);
  },
};

/** SperidLabs' Iris-Z depth-to-image (model pages, read 2026-12-10): "Billing is calculated per megapixel of the
 *  generated image, rounded up to the next whole megapixel. A square output at the 1024 or 512 resolution tier is at
 *  most 1 MP ...; outputs above 1 MP count as 2 MP." The depth map's aspect ratio is kept, which is not read: held at 2
 *  megapixels, the most its page bills, and booked at its output's size (of 1024 x 1024, as the page's 1024x1024 is
 *  one megapixel), up to it. */
const irisZ = (rate: number): Bound => ({
  unit: "megapixels",
  base: rate,
  of: () => heldIn(rate * 2, rate, `$${rate} a megapixel × 2 megapixels, the most its page bills an output ("outputs above 1 MP count as 2 MP")`, (output) => outputImages(output)?.reduce((sum, image) => sum + Math.min(2, wholeMegapixels(image, MEGAPIXEL)) * rate, 0)),
});

/** The models fal bills per megapixel (or processed megapixel) of an output whose size follows its input image, each
 *  read from that image's header before the call (byInputImage, flux2, PATINA). Each rate is its fal model page's
 *  (read 2026-12-10). Where the page or OpenAPI states how the output is sized, that is cited; where it states nothing
 *  (an image-to-image or restoration model with no size field), the output is held at the input image's size, the
 *  size such a model makes, each side rounded up to a multiple of 64, and booked at the sizes its output states. */
const INPUT_IMAGE_SIZED: ReadonlyArray<readonly [string, Bound]> = [
  // Restorers, background removal and colorization: no size field; the output is the input image's size.
  ["fal-ai/ben/v2/image", byInputImage(0.025, sameSize)],
  ["fal-ai/ddcolor", byInputImage(0.001, sameSize)],
  ["fal-ai/nafnet/deblur", byInputImage(0.0225, sameSize)],
  ["fal-ai/nafnet/denoise", byInputImage(0.0225, sameSize)],
  // Upscalers, at the factor the job names (OpenAPI: Clarity's upscale_factor 1 to 4, Crystal's scale_factor 1 to 200,
  // CodeFormer's upscale_factor from 1, each 2 by default).
  ["fal-ai/clarity-upscaler", byInputImage(0.03, timesFactor("upscale_factor", 2, 1, 4))],
  ["clarityai/crystal-upscaler", byInputImage(0.016, timesFactor("scale_factor", 2, 1, 200))],
  ["fal-ai/codeformer", byInputImage(0.0021, timesFactor("upscale_factor", 2, 1))],
  ["fal-ai/seedvr/upscale/image", byInputImage(0.001, seedvrSize)],
  ["fal-ai/seedvr/upscale/image/seamless", byInputImage(0.0025, seedvrSize)],
  // Fills keep the input image's canvas (OpenAPI: the mask "Needs to match the dimensions of the input image").
  ["fal-ai/flux-pro/v1/fill", byInputImage(0.05, sameSize, { most: 4 })],
  ["fal-ai/flux-pro/v1/fill-finetuned", byInputImage(0.06, sameSize, { most: 4 })],
  ["bria/genfill/v2", byInputImage(0.04, sameSize)],
  ["fal-ai/flux-kontext-lora/inpaint", byInputImage(0.035, sameSize, { most: 4 })],
  ["fal-ai/flux-kontext/dev", byInputImage(0.025, kontextSize, { most: 4 })],
  ["fal-ai/flux-kontext-lora", byInputImage(0.035, kontextSize, { most: 4 })],
  // Image-to-image with no size field: the output is the input image's size.
  ["fal-ai/flux-1/dev/image-to-image", byInputImage(0.025, sameSize, { most: 4 })],
  ["fal-ai/flux-1/krea/image-to-image", byInputImage(0.025, sameSize, { most: 4 })],
  ["fal-ai/flux-1/srpo/image-to-image", byInputImage(0.025, sameSize, { most: 4 })],
  ["fal-ai/flux/dev/image-to-image", byInputImage(0.03, sameSize, { most: 4 })],
  ["fal-ai/flux/krea/image-to-image", byInputImage(0.025, sameSize, { most: 4 })],
  ["fal-ai/flux/srpo/image-to-image", byInputImage(0.025, sameSize, { most: 4 })],
  ["rundiffusion-fal/juggernaut-flux/base/image-to-image", byInputImage(0.035, sameSize, { most: 4 })],
  ["rundiffusion-fal/juggernaut-flux/pro/image-to-image", byInputImage(0.055, sameSize, { most: 4 })],
  // An image_size the job may leave out (FLUX General, no default) or leave "auto" (Z-Image Turbo, its default): then
  // the input image's size.
  ["fal-ai/flux-general/image-to-image", byInputImage(0.075, sizedOrSame(false), { most: 10 })],
  ["fal-ai/flux-general/inpainting", byInputImage(0.075, sizedOrSame(false), { most: 10 })],
  ...([["controlnet", 0.0065], ["controlnet/lora", 0.01], ["image-to-image", 0.005], ["image-to-image/lora", 0.0085], ["inpaint", 0.01], ["inpaint/lora", 0.0115]] as const).map(([path, rate]) => [`fal-ai/z-image/turbo/${path}`, byInputImage(rate, sizedOrSame(true), { most: 4 })] as const),
  // Outpaint (OpenAPI): margins of 0 to 700 pixels a side; zoom_out_percentage scales the image down within its
  // original size, so it does not grow the canvas.
  ["fal-ai/image-apps-v2/outpaint", byInputImage(0.035, outpainted(700, ["expand_left", "expand_right", "expand_top", "expand_bottom"]), { most: 4 })],
  ["fal-ai/patina", PATINA],
  ["speridlabs/iris-z/depth-to-image", irisZ(0.14)],
  ["speridlabs/iris-z/small/depth-to-image", irisZ(0.05)],
  // FLUX.2, per processed megapixel (pages, read 2026-12-10): [dev] edit $0.012, flash $0.005, turbo $0.008, LoRA
  // $0.021 ("Input images will be resized to 1MP"; image_size "between 512 and 2048 pixels", flash and turbo
  // square_hd by default); the LoRA gallery $0.021 ("If not provided, the size of the input image will be used");
  // [flex] $0.05 "on both input and output side"; [pro] "$0.03 for the first megapixel of output, plus $0.015 per extra
  // megapixel of input and output"; [max] edit "The first processed megapixel will cost $0.07. Each additional
  // megapixel will cost $0.03. Input images counted as processed megapixel". [pro], [flex] and [max] edits' image_size
  // "auto" ("determined by the model") is refused.
  ["fal-ai/flux-2/edit", flux2(0.012, sizedFlux2("input or 2048"), { field: "image_urls", most: 4 })],
  ["fal-ai/flux-2/flash/edit", flux2(0.005, sizedFlux2("input or 2048"), { field: "image_urls", most: 4 })],
  ["fal-ai/flux-2/turbo/edit", flux2(0.008, sizedFlux2("input or 2048"), { field: "image_urls", most: 4 })],
  ["fal-ai/flux-2/lora/edit", flux2(0.021, sizedFlux2("input or 2048"), { field: "image_urls", most: 4, loras: true })],
  ...["add-background", "apartment-staging", "face-to-full-portrait", "multiple-angles", "virtual-tryon"].map((path) => [`fal-ai/flux-2-lora-gallery/${path}`, flux2(0.021, sizedFlux2("input"), { field: "image_urls", most: 4 })] as const),
  ["fal-ai/flux-2-flex", flux2(0.05, sizedFlux2("refuse"))],
  ["fal-ai/flux-2-flex/edit", flux2(0.05, sizedFlux2("refuse"), { field: "image_urls" })],
  ["fal-ai/flux-2-pro", flux2(0.015, sizedFlux2("refuse"), { first: 0.03 })],
  ["fal-ai/flux-2-pro/edit", flux2(0.015, sizedFlux2("refuse"), { first: 0.03, field: "image_urls" })],
  ["fal-ai/flux-2-max/edit", flux2(0.03, sizedFlux2("refuse"), { first: 0.07, field: "image_urls" })],
  // FLUX.2 [pro] outpaint: its canvas, the input image grown by expand_* (0 to 2048 pixels each), and its input.
  ["fal-ai/flux-2-pro/outpaint", flux2(0.015, outpainted(2048, ["expand_left", "expand_right", "expand_top", "expand_bottom"]), { first: 0.03, field: "image_url" })],
];

/** The frames one FramePack section adds: a latent window of 9, 4 frames a latent. A job of num_frames makes
 *  round(num_frames / 36) sections (at least one) and a first frame, 36 × sections + 1 frames (the demos above). */
const FRAMEPACK_SECTION = 36;
/** FramePack, F1 and first-last-frame on fal (fal's model pages and OpenAPI, read 2026-12-10): "$0.0333 per second of
 *  generated video" at 480p, its default. Its OpenAPI's resolution: "720p generations cost 1.5x more than 480p
 *  generations", which reads as 1.5 times or as 2.5 times: held at the higher, $0.08325, until a page states the rate.
 *  num_frames, 30 to `most` (900; 1800 for first-last-frame; `fallback` its default), sets the length: held at
 *  num_frames rounded up to whole sections, plus the first frame, at `fps`, in whole seconds rounded up (the page states
 *  no rounding, so a part second is held as a whole one). Rounding the sections up, not to the nearest, holds at least
 *  the frames the sampler makes. Its output states no length (a video file only), so a job is booked at its hold.
 *  `fps`: 30 for FramePack and F1, whose sampler saves every video at 30 fps (the FramePack demos, demo_gradio.py and
 *  demo_gradio_f1.py: `save_bcthw_as_mp4(..., fps=30)`), as fal's sample output for their default 180 frames plays
 *  (181 frames at 30 fps, 6.03 s; https://fal.ai/models/fal-ai/framepack). First-last-frame's page sample plays at
 *  16 fps (81 frames, 5.06 s; https://fal.ai/models/fal-ai/framepack/flf2v), so it is held at 16, the longer. */
function framePack(most: number, fallback: number, fps: number): Bound {
  const rates: Readonly<Record<string, number>> = { "480p": 0.0333, "720p": 0.08325 };
  return {
    unit: "seconds",
    base: rates["480p"]!,
    of: (input) => {
      const resolution = settingOf(input, "resolution", Object.keys(rates), "480p");
      if ("why" in resolution) return { why: `has a rate ${resolution.why}` };
      const given = input.num_frames;
      const asked = given ?? fallback;
      if (!Number.isInteger(asked) || (asked as number) < 30 || (asked as number) > most) return { why: `names num_frames ${shownJson(given)}, not a whole number from 30 to ${most}` };
      const frames = Math.ceil((asked as number) / FRAMEPACK_SECTION) * FRAMEPACK_SECTION + 1;
      const seconds = wholeSeconds(frames / fps);
      const which = `num_frames ${asked}${given === undefined || given === null ? ", its default" : ""}`;
      return { units: seconds, rate: rates[resolution.value as string]!, words: `${resolution.words}, ${which}: up to ${frames} frames (whole sections of ${FRAMEPACK_SECTION} and a first frame) at ${fps} fps, held as ${seconds} s` };
    },
  };
}

/** How falPricedBy names a bounded endpoint's pricing (BOUNDED): the most its input (its length, count and settings)
 *  lets a job cost. */
export const BOUNDED_BY = "the most its input lets it cost";
/** The endpoints held at a bounded maximum, each with its bound. Seedance 2.5's draft/complete names no duration (it
 *  completes a draft of unknown length) and is not here. */
const BOUNDED: ReadonlyMap<string, Bound> = new Map<string, Bound>([
  ...["fast/text-to-video", "fast/image-to-video", "fast/reference-to-video"].map((path) => [`bytedance/seedance-2.0/${path}`, seedance(SEEDANCE_20, 15)] as const),
  ...["mini/text-to-video", "mini/image-to-video", "mini/reference-to-video"].map((path) => [`bytedance/seedance-2.0/${path}`, seedance(SEEDANCE_20_MINI, 15)] as const),
  ...["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.0/us/${path}`, seedance(SEEDANCE_20_US, 15)] as const),
  ["bytedance/seedance-2.5/image-to-video", seedance(SEEDANCE_25_BASE, 30)],
  ["bytedance/seedance-2.5/reference-to-video", seedance(SEEDANCE_25_BASE, 30)],
  ...["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.5/flash/${path}`, seedance({ "480p": 0.014, "720p": 0.014 }, 30)] as const),
  ...["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.5/us/${path}`, seedance(SEEDANCE_25_US, 30)] as const),
  // Ideogram v4, v4.5 and v4.6: fal's unit price for each (its model page's billing, read 2026-12-10) and its page's
  // rates; v4's tiling and tiling LoRA in fal's "images" (its pricing API) at their pages' per-megapixel rates. A v4 job
  // is priced only with its prompt expansion off (IDEOGRAM_EXPANSION). v4's trainer stays refused as the family's
  // (TIERED_FAMILIES).
  ["ideogram/v4", ideogramV4(0.01, IDEOGRAM_V4)],
  ["ideogram/v4/fast", ideogramV4(0.007, { TURBO: 0.00525, BALANCED: 0.0105, QUALITY: 0.0175 })],
  ["ideogram/v4/instant", ideogramV4(0.005, 0.0075)],
  ["ideogram/v4/lora", ideogramV4(0.015, IDEOGRAM_V4_LORA)],
  ["ideogram/v4/image-to-image", ideogramV4(0.01, IDEOGRAM_V4, true)],
  ["ideogram/v4/image-to-image/lora", ideogramV4(0.015, IDEOGRAM_V4_LORA, true)],
  ["ideogram/v4.5", byQuality({ low: 0.03, medium: 0.06, high: 0.1 })],
  ["ideogram/v4.5/edit", byQuality({ very_low: 0.008, low: 0.03, medium: 0.06, high: 0.22 })],
  ["ideogram/v4.6", ideogramV46({ very_low: 0.008, low: 0.03, medium: 0.06, high: 0.1 }, { low: 0.06, medium: 0.12, high: 0.2 }, false)],
  ["ideogram/v4.6/edit", ideogramV46({ very_low: 0.008, low: 0.03, medium: 0.06, high: 0.22 }, { low: 0.06, medium: 0.2, high: 0.6 }, true)],
  ["ideogram/v4/tiling", ideogramV4(0.04, { TURBO: 0.03, BALANCED: 0.06, QUALITY: 0.1 }, false, "images")],
  ["ideogram/v4/tiling/lora", ideogramV4(0.045, { TURBO: 0.03375, BALANCED: 0.0675, QUALITY: 0.1125 }, false, "images")],
  ["fal-ai/vidu/image-to-video", viduVideo(4)],
  ["fal-ai/vidu/start-end-to-video", viduVideo(4)],
  ["fal-ai/vidu/reference-to-video", viduVideo(8)],
  ["fal-ai/vidu/template-to-video", VIDU_TEMPLATE],
  ["fal-ai/framepack", framePack(900, 180, 30)],
  ["fal-ai/framepack/f1", framePack(900, 180, 30)],
  ["fal-ai/framepack/flf2v", framePack(1800, 240, 16)],
  // The rate tables. Among them, each model page and OpenAPI read 2026-12-10:
  //  - FLUX 3 and 3.1 video (3.1's fast too: $0.10, $0.20, $0.26 and $0.39 a second at 720p, 1080p, 1440p and 4K; its
  //    reference-to-video $0.11, $0.21, $0.28, $0.42), LTX 2.5 text- and image-to-video, and ElevenLabs sound effects v2
  //    and v3 ($0.002 a second, fal's pricing API): a duration of "auto" (their default) or none is the model's to pick,
  //    held at the longest their OpenAPI takes (20 s; LTX pro 10 s; 22 s and 30 s) and booked at the length the output
  //    states, up to that hold (seconds.auto). FLUX 3.1's pages also offer a limited-time discount: held at list.
  //  - Gemini Omni Flash v1.2 text- and image-to-video: $0.0273, $0.0819, $0.1229 and $0.2457 a second at 360p, 720p
  //    (its default), 1080p and 4k, "You will also be charged for input tokens at a rate of $1.50 per million tokens
  //    (tokens of text / image / video)": held at the model's input limit, "Maximum input tokens: 131,072" (Google Cloud's
  //    Gemini Omni 1.2 Flash model page, read 2026-12-10), $0.196608 a job (fixed_usd).
  ...RATE_TABLES.map((table) => [table.id, table.id === LTX13 ? atFrameRate(tableBound(table)) : tableBound(table)] as const),
  ["fal-ai/smart-resize", smartResize],
  ...["image-to-video", "ref-video-to-video"].map((path) => [`heygen/avatar-6/${path}`, spoken(AVATAR_6, "1080p")] as const),
  ["heygen/avatar-6/identity-to-video", spoken(AVATAR_6, "1080p", true)],
  ...["image-to-video", "ref-video-to-video"].map((path) => [`heygen/avatar-6/turbo/${path}`, spoken(AVATAR_6_TURBO, "1080p")] as const),
  ["heygen/avatar-6/turbo/identity-to-video", spoken(AVATAR_6_TURBO, "1080p", true)],
  ["fal-ai/creatify/aurora", spoken({ "480p": 0.07, "720p": 0.14 }, "720p")],
  ["fal-ai/kling-video/lipsync/audio-to-video", lipsynced(10)],
  ["fal-ai/kling-video/lipsync/text-to-video", lipsynced(60)],
  ["veed/subtitles", SUBTITLES],
  ["lightricks/ltx-2.5/audio-to-video/fast", ltxAudioToVideo(0.13, 20)],
  ["lightricks/ltx-2.5/audio-to-video/pro", ltxAudioToVideo(0.17, 10)],
  ["minimax/h3-max/relight", H3_RELIGHT],
  ["minimax/h3-max/reference-to-video", h3Reference({ "480P": 0.05, "768P": 0.08, "1080P": 0.16 }, 0.02, H3_IMAGE_TOKENS)],
  ["minimax/h3-max-turbo/reference-to-video", h3Reference({ "480P": 0.05, "768P": 0.05, "1080P": 0.08 }, 0.024)],
  ...["", "/image-to-video", "/reference-to-video"].map((path) => [`google/gemini-omni-flash${path}`, omniFlash(omniDuration)] as const),
  ["google/gemini-omni-flash/edit", omniFlash(() => ({ n: 15, from: "as long as its video_url, up to 15 s" }))],
  ["fal-ai/recast-pro", RECAST_PRO],
  ["alibaba/happy-horse/video-edit", HAPPY_HORSE_EDIT],
  ...INPUT_IMAGE_SIZED,
  ...AUDIO_LENGTH,
  ...["flare", "sunburst"].map((tier) => [`openai/gpt-image-2.5/${tier}/text-to-image`, GPT_IMAGE_25_TEXT] as const),
  ["openai/gpt-image-2.6/sunburst/text-to-image", GPT_IMAGE_26_SUNBURST_TEXT],
  ["microsoft/mai-image-2.7/text-to-image", maiImage({ text: 5, image: 34 })],
  ["microsoft/mai-image-2.7/flash/text-to-image", maiImage({ text: 1.75, image: 10 })],
  ["fal-ai/moondream3-preview/segment", MOONDREAM3_SEGMENT],
  ["bria/upscale/image/exact", BRIA_UPSCALE_EXACT],
  ["kandinsky/image-sr/v2", KANDINSKY_IMAGE_SR],
]);

/** The text of a job fal bills per 1000 characters (SPOKEN_TEXT): `fields`, its input's fields of text, each counted
 *  where the job gives it as a string (left out or null: `defaults`, the characters of its OpenAPI default, else none);
 *  `lists`, its fields holding a list of objects, each item's `texts` counted (`must`, the one each item has to give);
 *  `says`, the fields that hold what it speaks, one of which a job has to give (or default), with at least one
 *  character in all; `wide`, a CJK character (Han, kana, Hangul, CJK and full-width punctuation) counted as two. A field
 *  given as anything but text is refused, never left out of the count. */
type SpokenText = {
  fields: readonly string[];
  lists?: readonly { field: string; texts: readonly string[]; must?: string; item: string }[];
  says: readonly string[];
  defaults?: Readonly<Record<string, number>>;
  wide?: true;
};
/** A CJK character, held as two where a text-to-speech provider bills it so (SpokenText.wide). */
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu;
const spokenText = (fields: readonly string[], more: Omit<SpokenText, "fields" | "says"> & { says?: readonly string[] } = {}): SpokenText => ({ fields, says: more.says ?? [fields[0]!], ...more });
/** Each endpoint fal bills per 1000 characters, with the text it is billed by, from its OpenAPI and model page (each read
 *  2026-12-10). The pages state a rate "per 1000 characters" (Async's: "billed by the length of the input text") and
 *  name no field: a field that is spoken, or that steers the speech and is sent to the model with it (an instruction,
 *  a style, a reference transcript, the text around it, a speaker's alias), is counted, so a provider that bills it
 *  too is covered. No page states how a part of 1000 is billed (ElevenLabs' eleven-v3 page bills a 500-character
 *  paragraph $0.05, half its $0.10; the others state the rate alone), so a job is held in whole thousands begun: a
 *  short job may be held at up to one unit over, never under. An endpoint billed per 1000 characters that is not named
 *  here is refused: which of its fields fal counts is not known until its schema and page are read.
 *  - Kokoro (9 languages): `prompt`, the only text (American English's defaults to "", which speaks nothing).
 *  - MiniMax Speech 2.6 and 2.8 (HD, Turbo): `prompt`, up to 10,000 characters, its pause markers (<#0.5#>) and
 *    interjections counted as written; MiniMax Speech 02 and preview 2.5: `text`. fal's pages do not say how a CJK
 *    character counts, and resellers of MiniMax's speech bill one as two characters, so one is held as two.
 *  - Gemini 3.1 Flash TTS: `prompt` (up to 50,000), `style_instructions` ("prepended to the prompt") and each
 *    speaker's speaker_id. Gemini 3.8 Flash and Flash Lite TTS: `prompt` for one speaker, or `turns` (each turn's text,
 *    speaker_id and style_instructions) for a dialogue, `style_instructions`, and each speaker's speaker_id.
 *  - Async TTS Pro: `transcript`. F5-TTS: `gen_text` and `ref_text` (the reference audio's transcript, when given).
 *  - Chatterbox HD: `text`, which defaults to a 269-character passage.
 *  - Qwen 3 TTS: `text`, `prompt` and `reference_text`; its voice design `text` and `prompt`; Qwen Audio 3.1 Plus `text`
 *    and `instruction`; ByteDance Seed TTS v3 and Seed Speech 2: `text` and `voice_instruction`; ElevenLabs
 *    multilingual v2 and turbo v2.5: `text`, `previous_text` and `next_text`; ElevenLabs' dialogue: each of `inputs`'
 *    text; the rest: `text`.
 *  Kotoba TTS bills per 1000 UTF-8 bytes on a websocket whose OpenAPI names no input, and is not here. */
const SPOKEN_TEXT: ReadonlyMap<string, SpokenText> = new Map<string, SpokenText>([
  ...["american-english", "brazilian-portuguese", "british-english", "french", "hindi", "italian", "japanese", "mandarin-chinese", "spanish"].map((language) => [`fal-ai/kokoro/${language}`, spokenText(["prompt"])] as const),
  ...["2.6-hd", "2.6-turbo", "2.8-hd", "2.8-turbo"].map((model) => [`fal-ai/minimax/speech-${model}`, spokenText(["prompt"], { wide: true })] as const),
  ...["speech-02-hd", "speech-02-turbo", "preview/speech-2.5-hd", "preview/speech-2.5-turbo"].map((model) => [`fal-ai/minimax/${model}`, spokenText(["text"], { wide: true })] as const),
  ["fal-ai/gemini-3.1-flash-tts", spokenText(["prompt", "style_instructions"], { lists: [{ field: "speakers", texts: ["speaker_id"], item: "speaker" }] })],
  ...["google/gemini-3.8-flash-tts", "google/gemini-3.8-flash-lite-tts"].map(
    (endpoint) =>
      [
        endpoint,
        spokenText(["prompt", "style_instructions"], {
          lists: [
            { field: "turns", texts: ["text", "speaker_id", "style_instructions"], must: "text", item: "turn" },
            { field: "speakers", texts: ["speaker_id"], item: "speaker" },
          ],
          says: ["prompt", "turns"],
        }),
      ] as const,
  ),
  ["async/tts-pro/v1.0", spokenText(["transcript"])],
  ["fal-ai/f5-tts", spokenText(["gen_text", "ref_text"])],
  ["resemble-ai/chatterboxhd/text-to-speech", spokenText(["text"], { defaults: { text: 269 } })],
  ...["text-to-speech/0.6b", "text-to-speech/1.7b"].map((model) => [`fal-ai/qwen-3-tts/${model}`, spokenText(["text", "prompt", "reference_text"])] as const),
  ["fal-ai/qwen-3-tts/voice-design/1.7b", spokenText(["text", "prompt"])],
  ["alibaba/qwen-audio-3.1-tts/plus", spokenText(["text", "instruction"])],
  ...["bytedance/seed-tts/v3", "fal-ai/bytedance/seed-speech/tts/v2"].map((endpoint) => [endpoint, spokenText(["text", "voice_instruction"])] as const),
  ...["multilingual-v2", "turbo-v2.5"].map((model) => [`fal-ai/elevenlabs/tts/${model}`, spokenText(["text", "previous_text", "next_text"])] as const),
  ["fal-ai/elevenlabs/text-to-dialogue/eleven-v3", spokenText([], { lists: [{ field: "inputs", texts: ["text"], must: "text", item: "line" }], says: ["inputs"] })],
  ...[
    "alibaba/qwen-audio-3-tts",
    "elevenlabs/tts/eleven-v4",
    "elevenlabs/tts/eleven-v4-turbo",
    "fal-ai/chatterbox/text-to-speech",
    "fal-ai/chatterbox/text-to-speech/multilingual",
    "fal-ai/elevenlabs/tts/eleven-v3",
    "fal-ai/inworld-tts",
    "fal-ai/orpheus-tts",
    "heygen/heygen-voice",
    "heygen/heygen-voice/turbo",
    "xai/tts/v1",
  ].map((endpoint) => [endpoint, spokenText(["text"])] as const),
]);

/** The characters a job of `spoken` is billed by, and the fields they came from; else why they can't be counted. */
function spokenCharacters(spoken: SpokenText, input: Record<string, unknown>): { n: number; from: string } | { why: string } {
  const count = (text: string) => text.length + (spoken.wide ? (text.match(WIDE)?.length ?? 0) : 0);
  let n = 0;
  let says = false;
  const from: string[] = [];
  for (const field of spoken.fields) {
    const given = input[field];
    if (given === undefined || given === null) {
      const fallback = spoken.defaults?.[field];
      if (fallback === undefined) continue;
      n += fallback;
      says ||= spoken.says.includes(field);
      from.push(`${field} (its default, ${fallback})`);
      continue;
    }
    if (typeof given !== "string") return { why: `names ${field} ${shownJson(given, 100)}, which is not text` };
    n += count(given);
    says ||= spoken.says.includes(field);
    from.push(field);
  }
  for (const list of spoken.lists ?? []) {
    const given = input[list.field];
    if (given === undefined || given === null) continue;
    if (!Array.isArray(given) || !given.every(isObject)) return { why: `names ${list.field} ${shownJson(given, 100)}, which is not a list of objects` };
    for (const item of given) {
      for (const field of list.texts) {
        const text = item[field];
        if ((text === undefined || text === null) && field !== list.must) continue;
        if (typeof text !== "string") return { why: `names a ${list.item} ${text === undefined || text === null ? `with no ${field}` : `whose ${field} ${shownJson(text, 100)} is not text`}` };
        n += count(text);
      }
    }
    says ||= spoken.says.includes(list.field) && given.length > 0;
    from.push(plural(given.length, list.item));
  }
  if (!says) return { why: `has no ${spoken.says.join(" or ")} to count` };
  // fal's price of a job that speaks nothing is not stated: it is refused, never held at $0.
  if (n === 0) return { why: `has no characters in its ${from.join(", ")} to speak` };
  return { n, from: `the ${n} characters of its ${from.join(", ")}${spoken.wide ? ", a CJK character counted as two" : ""}` };
}

/** The units fal bills a job of `endpoint` by, in `unit` (get_pricing's), read from its `input`. `derived`: the length
 *  rule fal's OpenAPI gives an endpoint whose length no rule here reads (derivesLength), or why it gives none; none read,
 *  such an endpoint's length is not read. */
export function unitsBefore(endpoint: string, unit: string, input: unknown, derived?: FalDerived): Units {
  const bills = `fal bills ${endpoint} per ${oneOf(unit)}`;
  if (AFTER_ONLY.has(unit)) return { unknown: `${bills}, which can't be known before the job runs`, gap: "unit_unknown" };
  if (!isObject(input)) return { unknown: `${bills}, and this job has no input to count them from` };
  if (endpoint === MUSIC_V25) return unit === "minutes" ? musicV25Minutes(input) : { unknown: `${bills}, but Music v2.5 is priced in whole minutes`, gap: "unit_unknown" };
  const tokens = TOKEN_BILLED.get(endpoint);
  if (tokens && unit === TOKEN_UNIT) {
    const refused = (why: string): Units => ({ unknown: `fal bills ${endpoint} by its token usage, and this job ${why}` });
    const count = tokens.outputs(input);
    if ("why" in count) return refused(count.why);
    const images = tokens.inputImages(input);
    if ("why" in images) return refused(images.why);
    const quote = tokenQuote(tokens, input);
    if ("why" in quote) return refused(quote.why);
    const { rates, inputLimit } = tokens.table;
    // A model with an input limit holds the images a request sends at the rest of it, whatever their number or size.
    const imageInput = !images.n ? 0 : inputLimit ? inputLimit - quote.tokens.input : images.n * INPUT_IMAGE_TOKENS;
    const sent = !images.n ? "" : inputLimit ? `, and ${plural(images.n, "input image")} at up to ${imageInput} tokens (the rest of the model's ${inputLimit} input limit)` : `, and ${plural(images.n, "input image")} at up to ${INPUT_IMAGE_TOKENS} tokens each`;
    // Rounded up to the micro-dollar, so a quote is never a hair under the tokens it holds.
    const upMicro = (perMillionUsd: number) => Math.ceil(Math.round(perMillionUsd * 1e3) / 1e3) / 1e6;
    if (tokens.oneRequest) {
      // One request makes every output: its text and thinking (the rest of the output limit, less every output's image
      // tokens) and its input are held once, each output's image tokens apart.
      const { image, input: text } = quote.tokens;
      const thinking = textHeld(count.n * image, tokens.table.outputLimit);
      const usd = upMicro((count.n * image * rates.image + thinking * rates.output + (text + imageInput) * rates.input) * 1e6);
      return { units: usd, from: `${count.from} in one request at ${quote.settings}: ${quote.held}${allAt(tokens, input) ? "" : " each"}, up to ${thinking} text and thinking tokens and ${text} input tokens once${sent}` };
    }
    // Each input image is sent once, so held once, at the input rate; or once per output, for an endpoint that sends
    // them again with each output's round (inputsPerOutput).
    const imagesUsd = upMicro(imageInput * rates.input * 1e6);
    const rounds = tokens.inputsPerOutput ? count.n : 1;
    return { units: micro(quote.usd * count.n + imagesUsd * rounds), from: `${count.from} at ${quote.words}${sent}${images.n && tokens.inputsPerOutput ? ", for each image" : ""}` };
  }
  // limit_generations holds a job to num_images, and is true by default in each fal OpenAPI read with it (Nano Banana
  // Pro, 2, 2.1 and lite, the Gemini image previews, Ideogram v3 layerize-text, their edits; 2026-11-23 13:13Z); false
  // lets its prompt ask for more, and fal bills each image made, so no count can be read. Only true or none is priced.
  if ((unit === "images" || unit === "megapixels") && input.limit_generations !== undefined && input.limit_generations !== true) {
    return { unknown: `${bills}, and this job's limit_generations ${shownJson(input.limit_generations)} lets its prompt ask for more images than num_images, each one billed: it is priced only with limit_generations true or left out (its default is true)` };
  }
  // Images per generation multiply the count where the endpoint takes them (PER_GENERATION): never num_images alone.
  const each = unit === "images" || unit === "megapixels" ? perGeneration(endpoint, input) : undefined;
  if (each && "why" in each) return { unknown: `${bills}, and this job's ${each.why}` };
  const times = each?.n ?? 1;
  const also = each ? ` × ${each.from}` : "";
  if (unit === "images" || unit === "audios") {
    const count = countOf(input, unit);
    return count ? { units: count.n * times, from: `${count.from}${also}` } : { unknown: `${bills}, and this job's input does not say how many as a whole number above 0` };
  }
  if (unit === "megapixels") {
    const count = countOf(input, unit);
    const size = input.image_size;
    const pixels = typeof size === "string" && Object.hasOwn(SIZES, size) ? SIZES[size] : isObject(size) && positive(size.width) && positive(size.height) ? ([size.width, size.height] as const) : undefined;
    if (!count || !pixels) return { unknown: `${bills}, and this job's input names no image_size (a preset such as landscape_4_3, or a width and height) and count to work them out from` };
    return { units: megapixels(pixels[0], pixels[1]) * count.n * times, from: `image_size ${typeof size === "string" ? size : `${pixels[0]}x${pixels[1]}`}, ${plural(count.n, "image")}${also}` };
  }
  if (PER_CALL_UNITS.includes(unit)) {
    const count = CALL_COUNTS.get(endpoint);
    if (!count) return { unknown: `${bills}, and how many one job makes is not decided here`, gap: "no_table" };
    if (count.unit !== unit) return { unknown: `${bills}, and how many one job makes was decided per ${oneOf(count.unit)}`, gap: "unit_unknown" };
    if (!count.field) return { units: 1, from: `one ${oneOf(unit)} a call` };
    const times = count.times?.(input) ?? { n: 1, from: "" };
    if ("why" in times) return { unknown: `${bills}, and this job ${times.why}` };
    const also = times.from ? ` × ${times.from}` : "";
    const given = input[count.field];
    if (given === undefined || given === null) return { units: count.fallback! * times.n, from: `${count.field} ${count.fallback}, its default${also}` };
    if (!Number.isInteger(given) || (given as number) < 1 || (given as number) > count.max!) return { unknown: `${bills}, and this job's ${count.field} ${shownJson(given)} is not a whole number from 1 to ${count.max}` };
    return { units: (given as number) * times.n, from: `${count.field} ${given}${also}` };
  }
  if (unit === "1000 characters") {
    const spoken = SPOKEN_TEXT.get(endpoint);
    if (!spoken) return { unknown: `${bills}, and no counted field named for this endpoint: which of its fields fal counts is not decided here`, gap: "no_table" };
    const characters = spokenCharacters(spoken, input);
    if ("why" in characters) return { unknown: `${bills}, and this job ${characters.why}` };
    // Whole thousands begun: no page states how a part of 1000 is billed (SPOKEN_TEXT).
    return { units: Math.ceil(characters.n / 1000), from: `${characters.from}, held in whole thousands` };
  }
  if (unit === "seconds" || unit === "minutes") {
    const per = unit === "minutes" ? 60 : 1;
    if (endpoint === COMPOSE) {
      const end = composeSeconds(input);
      return end ? { units: end / per, from: "its timeline's end" } : { unknown: `${bills}, and this job's tracks have no keyframes with a timestamp and a duration to read its length from` };
    }
    if (TALKING_HEADS.has(endpoint)) {
      const voice = voiceOf(input);
      return voice ? { voice } : { unknown: `fal bills ${endpoint} per ${oneOf(unit)} of the video it makes, as long as the voice at its audio_url, and this job's audio_url is not an https URL on fal.media, written as fal answered it (a voice fal made, or one uploaded to fal): the voice's length is read before the call and fal fetches it again, and only fal's own media is known to serve the same file both times` };
    }
    if (BY_INPUT_MEDIA.has(endpoint)) {
      const media = mediaOf(input);
      return media.length ? { media } : { unknown: `${bills} of the media it is given, and this job's input has no audio_url or video_url` };
    }
    if (KLING_PREVIEW.includes(endpoint)) {
      const { duration } = input;
      if (duration === undefined) return { units: 10, from: "duration, the model's default" };
      if (duration === null) return { unknown: `${bills}, and a null duration leaves the length to the prompt` };
      if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 3 || duration > 45) {
        return { unknown: `${bills}, and duration must be a whole number of seconds from 3 to 45` };
      }
      return { units: duration, from: "duration" };
    }
    const field = NAMED_LENGTH.get(endpoint);
    if (!field && derived && "rule" in derived) {
      const named = derivedSeconds(input, derived.rule);
      return "why" in named ? { unknown: `${bills}, and this job's input ${named.why}` } : { units: named.seconds / per, from: named.from };
    }
    if (!field && derived && "why" in derived) return { unknown: `${bills}, and no rule here names the input that sets the length fal bills; none is derived, as fal's OpenAPI for it ${derived.why}, so a length it names is not read`, gap: "no_table" };
    if (!field) return { unknown: `${bills}, and no input of this endpoint is known to set the length fal bills, so a length it names is not read`, gap: "no_table" };
    if (MULTI_SHOT.has(endpoint) && Array.isArray(input.multi_prompt) && input.multi_prompt.length > 0) {
      return { unknown: `${bills}, and this job's multi_prompt splits it into ${input.multi_prompt.length} shots, each with its own duration: fal's OpenAPI does not say whether such a video is billed at its duration or at its shots' sum, so it is priced only as one shot (multi_prompt left out)` };
    }
    const named = namedSeconds(input, field);
    if (named === "bad") return { unknown: `${bills}, and the length this job's input names is not a number above 0` };
    if (named && "why" in named) return { unknown: `${bills}, and this job's input ${named.why}` };
    return named ? { units: named.seconds / per, from: named.from } : { unknown: `${bills}, and this job's input names no length (its ${field === "music_length_ms" ? "music_length_ms or composition_plan" : field})` };
  }
  // fal's generic unit means another thing on each model, so only a table says how to count it.
  return { unknown: `${bills}, a unit this server can't count`, gap: unit === TOKEN_UNIT ? "no_table" : "unit_unknown" };
}

/** The units a completed job's `output` states, in `unit`: its images, their megapixels, a duration in seconds (its own,
 *  or its video's or audio's), or in "units" ($1 each) the cost fal reports for it (usage.cost). Undefined when it states
 *  none. */
export function unitsAfter(unit: string, output: unknown): number | undefined {
  if (!isObject(output)) return undefined;
  const images = Array.isArray(output.images) && output.images.length ? output.images : undefined;
  if (unit === "images") return images?.length;
  if (unit === "megapixels") return images?.every((image) => isObject(image) && positive(image.width) && positive(image.height)) ? images.reduce((sum, image) => sum + megapixels(image.width, image.height), 0) : undefined;
  // fal's list-price cost of the job, where its output reports one (Nano Banana 3's usage.cost): in "units", $1 each.
  if (unit === TOKEN_UNIT) {
    const cost = isObject(output.usage) ? output.usage.cost : undefined;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
  }
  if (unit === "seconds" || unit === "minutes") {
    const seconds = [output.duration, output.duration_seconds, ...[output.video, output.audio].map((file) => (isObject(file) ? file.duration : undefined))].find(positive);
    return seconds === undefined ? undefined : seconds / (unit === "minutes" ? 60 : 1);
  }
  return undefined;
}

/** fal's unit price for `endpoint` in get_pricing's answer: its own entry of `prices`, in USD. */
export function priceIn(answer: unknown, endpoint: string): { unitPrice: number; unit: string } | undefined {
  const found = priceEntry(answer, endpoint);
  return typeof found === "string" ? undefined : found;
}

function priceEntry(answer: unknown, endpoint: string): { unitPrice: number; unit: string } | "other_shape" | "not_listed" {
  if (!isObject(answer) || !Array.isArray(answer.prices)) return "other_shape";
  const own = answer.prices.find((price) => isObject(price) && price.endpoint_id === endpoint);
  if (!isObject(own)) return "not_listed";
  if (own.currency !== "USD" || typeof own.unit !== "string" || !unitOf(own.unit) || typeof own.unit_price !== "number" || !Number.isFinite(own.unit_price) || own.unit_price < 0) return "other_shape";
  return { unitPrice: own.unit_price, unit: unitOf(own.unit) };
}

/** fal's unit as its pricing API states it, with the whitespace around it taken off: it states two MiniMax speech
 *  endpoints per "1000 characters " (read 2026-12-10), which is the unit serve counts, not another one. */
export const unitOf = (unit: string): string => unit.trim();

/** A tool result's body: its structured content, else its text as JSON; undefined when it is neither. */
export function falReplyBody(result: Record<string, unknown>): unknown {
  if (isObject(result.structuredContent)) return result.structuredContent;
  const text = (Array.isArray(result.content) ? result.content : []).flatMap((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("");
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const shown = (n: number) => String(micro(n));

/** How a MediaReader reads: under `maxBytes` (lower than its own cap; never higher), with `httpsOnly` refusing http
 *  on the first hop and at every redirect, and following at most `maxRedirects` (0 to 5; default 5). With `cut`, a file
 *  over `maxBytes` is not refused: its first `maxBytes` are read (an image's header), the rest never. */
export type MediaRead = { maxBytes?: number; httpsOnly?: boolean; maxRedirects?: number; cut?: boolean };
/** The bytes of a job's input media at `url`, read before the job is sent; it throws when they can't be read. */
export type MediaReader = (url: string, signal: AbortSignal, read?: MediaRead) => Promise<Uint8Array>;

/** Sends `bytes` to `url` as one PUT, for a copy of a job's input media on fal's storage (copyToFal); it throws when the
 *  host does not take them. */
export type MediaUploader = (url: string, bytes: Uint8Array, signal: AbortSignal) => Promise<void>;

/** A MediaUploader over the public-host guard publicMedia reads through (`guard`: its fetch options): https only, no
 *  redirect followed, so the bytes go to the URL fal signed or nowhere; a status that is not 2xx throws. */
export const publicMediaUpload = (guard: () => Promise<Omit<PublicFetchOptions, "maxBytes" | "signal" | "httpsOnly" | "maxRedirects">>): MediaUploader => async (url, bytes, signal) => {
  const { publicUpload } = await import("@parcha/pi-browser");
  const { beforeRedirect: _unused, ...options } = await guard();
  const answer = await publicUpload(url, bytes, { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(MEDIA_TIMEOUT_MS)]), userAgent: FETCH_USER_AGENT });
  if (answer.status < 200 || answer.status >= 300) throw new Error(`the host answered ${answer.status}`);
};

/** A MediaReader over the public-host guard web_fetch and web_save download through (`guard`: their fetch options),
 *  within web_save's size cap and download slots. */
export const publicMedia = (guard: () => Promise<Omit<PublicFetchOptions, "maxBytes" | "signal" | "httpsOnly" | "maxRedirects">>, slots: SaveSlots = SERVER_SLOTS): MediaReader => async (url, signal, read = {}) => {
  const { publicDownload, publicHead } = await import("@parcha/pi-browser");
  const bound = AbortSignal.any([signal, AbortSignal.timeout(MEDIA_TIMEOUT_MS)]);
  const release = await slots.take(bound);
  try {
    // A read that wants only a file's start (`cut`: an image's header) reads its first bytes; any other, the whole file.
    const file = await (read.cut ? publicHead : publicDownload)(url, { ...(await guard()), maxBytes: Math.min(read.maxBytes ?? SAVE_MAX_BYTES, SAVE_MAX_BYTES), httpsOnly: read.httpsOnly === true, maxRedirects: read.maxRedirects, signal: bound, userAgent: FETCH_USER_AGENT });
    if (!file.bytes) throw new Error(`the host answered ${file.status}`);
    return file.bytes;
  } finally {
    release();
  }
};

/** The endpoints fal bills by a length rounded up to a whole step, in seconds: the talking heads in whole seconds
 *  (TALKING_HEADS, held at the next whole second past their voice), ElevenLabs Music and dubbing in whole minutes (fal's
 *  model pages, read 2026-11-23: music "will be rounded up to the closest minute", dubbing "based on the closest minute
 *  after rounding upwards"), and ElevenLabs speech-to-text ("$0.03 per minute"), audio isolation ("$0.1 per minute")
 *  and sync-lipsync v2 ("$3 per minute of video") in whole minutes too: their pages (read 2026-12-10) state a rate a
 *  minute and no fractional or per-second billing, so the minute is not split. A job of one is held, and settled, at
 *  its length rounded up to that step. */
const BILLING_STEP: ReadonlyMap<string, number> = new Map([
  ...[...TALKING_HEADS].map((endpoint) => [endpoint, 1] as const),
  ...[MUSIC_V25, "fal-ai/elevenlabs/music", "fal-ai/elevenlabs/dubbing", "fal-ai/elevenlabs/speech-to-text", "fal-ai/elevenlabs/audio-isolation", "fal-ai/sync-lipsync/v2"].map((endpoint) => [endpoint, 60] as const),
]);

/** `unitPrice`: get_pricing's rate times its settings' ratio, plus any charge its settings add per unit (RATE_TIERS);
 *  `units`: the units it was priced at (in whole steps for one billed so).
 *  `step`: billed by a length rounded up to that many seconds (BILLING_STEP), its stated length rounded up too. */
/** `copies`: each input media URL of the job copied to fal's storage, by the URL the job gave, to the copy's (falMeter). */
/** `bounded`: held at a bounded maximum (BOUNDED), whose units no output recounts: booked at the cost fal reports, or
 *  its hold; `book`, for one held at the most a size it leaves to the model can be, the USD its output's own sizes cost
 *  (Held's book), booked up to its hold when fal reports no cost. */
/** `estimated`: held at a maximum length or frame size (Held.estimated, its words "estimated:"): no length was read for
 *  it (its audio's could not be read, a video's is never read, or the model picks it, "auto"), or a Seedance video's
 *  output geometry is unknown when it is quoted. It is charged its hold, its estimate, which the cap counts, lowered to
 *  the cost fal reports ($0 included), else, for "auto", to the length its output states (book), else to the units fal
 *  billed priced within `limits` (estimatedUnitsUsd); never raised past it (estimatedJobCharge). */
type Priced = { exact?: boolean; job: FalJob; gatewayPrice?: true; unitUsd?: number; admissionOnly?: "units" | "reported"; holdUsd: number; unitPrice: number; listedUsd?: number; units: number; unit: string; words: string; at: number; step?: number; copies?: ReadonlyMap<string, string>; bounded?: true; book?: (output: unknown) => number | undefined; estimated?: true; limits?: EstimatedLimits };
type Unpriced = { job: FalJob; why: string; read?: PriceMiss; gap?: FalGap; unitUsd?: number };

/** What a job with no exact quote is logged as, one held at an estimate of its settings (admissionOnly) included. */
const unpricedOf = (quote: Priced | Unpriced): FalUnpriced | undefined =>
  "why" in quote || quote.admissionOnly ? {
    model: quote.job.endpoint ?? "",
    reason: ("gap" in quote ? quote.gap : undefined) ?? "input_not_countable",
    ...("read" in quote && { read: quote.read }),
  } : undefined;

/** The units a job's own input pins it at, in the unit fal's price states (an exact quote: no estimate, bound, token
 *  figure or output-sized booking), what a report of the units fal billed it is matched against; else none. */
const pinnedUnits = (quote: Priced | Unpriced): number | undefined =>
  "holdUsd" in quote && !quote.admissionOnly && !quote.bounded && !quote.book && positive(quote.holdUsd) && positive(quote.units) &&
    !(quote.job.endpoint !== undefined && TOKEN_BILLED.has(quote.job.endpoint)) ? quote.units : undefined;

/** Those units, with fal's listed rate and its unit where the quote read them. */
const pinnedQuote = (quote: Priced | Unpriced): { units?: number; listedUsd?: number; listedUnit?: string } => {
  const units = pinnedUnits(quote);
  if (units === undefined || !("holdUsd" in quote)) return {};
  return { units, ...(quote.listedUsd === undefined ? {} : { listedUsd: quote.listedUsd, listedUnit: quote.unit }) };
};

/** Without a report, a gateway estimate and a settings estimate are unknown. Other
 *  priced jobs keep their hold, including estimated lengths priced by the server. */
const atHoldOf = (quote: Priced | Unpriced): number | null =>
  "holdUsd" in quote && !quote.admissionOnly && !(quote.gatewayPrice && quote.estimated) ? quote.holdUsd : null;

/** A reply in which fal says it refused the job's input: status "rejected", field_errors (where fal puts them: beside
 *  the entry's status, as its wait_for_jobs entry of a refused job and its input_schema error give them), or an error of
 *  type validation_error or with field_errors. */
const refusedInput = (item: Record<string, unknown>): boolean =>
  item.status === "rejected" || nonEmpty(item.field_errors) || (isObject(item.error) && (item.error.type === "validation_error" || Array.isArray(item.error.field_errors)));
const nonEmpty = (value: unknown): value is unknown[] => Array.isArray(value) && value.length > 0;

/** A refusal by fal's content policy: its entry's rejection "content_policy", or a field error of type
 *  content_policy_violation (beside its status, or in its error). */
const contentPolicy = (item: Record<string, unknown>): boolean =>
  item.rejection === "content_policy" || [item.field_errors, isObject(item.error) ? item.error.field_errors : undefined].some((list) => Array.isArray(list) && list.some((one) => isObject(one) && one.type === "content_policy_violation"));

/** The statuses fal ends a job with. */
const ENDED = new Set(["completed", "failed", "rejected", "cancelled", "canceled"]);
/** Whether fal says the job of `item` has ended: its `terminal` true, else (none said) a status it ends a job with. One
 *  that says `terminal` false has not, whatever its status. */
const ended = (item: Record<string, unknown>): boolean => item.terminal === true || (item.terminal === undefined && typeof item.status === "string" && ENDED.has(item.status));
/** A job fal ended unfinished: failed or rejected. */
const failed = (item: Record<string, unknown>): boolean => ended(item) && (item.status === "failed" || item.status === "rejected");
export { failed as falFailed };
/** A job fal ended refusing its input (refusedInput), never on its content policy: it costs nothing, on any answer. */
export const refusedOnInput = (item: Record<string, unknown>): boolean => failed(item) && !contentPolicy(item) && refusedInput(item);
/** A job fal accepted and has not ended: it names its request_id and carries no result yet (submitted, queued, in
 *  progress). Its charge waits for a later answer that names it (falEnded). */
const running = (item: Record<string, unknown>): boolean => typeof item.request_id === "string" && item.request_id !== "" && !ended(item) && !Object.hasOwn(item, "result") && item.submission_replayed !== true && !refusedInput(item) && !contentPolicy(item);

/** A reported cost takes precedence over billed units. Neither the estimate nor a
 *  result-read fee is a unit rate. Never infer a charge from a malformed report. */
export function reportedFalCost(result: unknown, units: unknown, unitUsd?: number): number | undefined {
  if (!isObject(result)) return;
  if (isObject(result.usage) && "cost" in result.usage) return unitsAfter(TOKEN_UNIT, result);
  if (positive(unitUsd) && positive(units)) {
    const usd = micro(units * unitUsd);
    if (Number.isFinite(usd)) return usd;
  }
}

/** Only a completed job states a cost or units. No entry means its reply was lost or its claim ended first. */
export function logUnpricedFalEnd(run: string | undefined, job: FalUnpriced, entry: unknown): void {
  let stated = "unread";
  if (isObject(entry)) {
    if (entry.submission_replayed === true || refusedInput(entry) || contentPolicy(entry)) return;
    if (entry.status === "completed" && ended(entry)) {
      const units = positive(entry.billable_units) || (isObject(entry.result) && positive(entry.result.billable_units));
      stated = reportedFalCost(entry.result, undefined) !== undefined ? "cost" : units ? "units" : "none";
    } else if (ended(entry)) return;
  }
  errLine(logLine("fal_unpriced_end", { run: run ?? "unknown", route: "mcp", model: loggedModel(job.model), stated }), "info", run);
}

/** What a job charged `ceilingUsd` at its quote costs at the units fal billed it (`units`: a whole number, 1 or more, as
 *  fal's answer states them) at the rate it was charged at (`unitUsd`, its charge over the units its quote pinned), to the
 *  micro-dollar, never above that charge. None for any other units (none, 0, a fraction, a sign) or rate: it stays. */
export function deliveredFalCost(units: unknown, unitUsd: number | undefined, ceilingUsd: number): number | undefined {
  if (typeof units !== "number" || !Number.isSafeInteger(units) || units < 1 || !positive(unitUsd) || !positive(ceilingUsd)) return;
  const usd = micro(units * unitUsd);
  return Number.isFinite(usd) ? Math.min(usd, ceilingUsd) : undefined;
}

/** fal's ElevenLabs Turbo v2.5 text to speech: billed per 1000 characters at $0.05, and the one model whose units fal
 *  states as a fraction of its unit (34 characters: 0.034) that a known charge is lowered to (fractionalFalCost). */
export const FAL_FRACTION_ENDPOINT = "fal-ai/elevenlabs/tts/turbo-v2.5";
const FAL_FRACTION_UNIT = "1000 characters";
const FAL_FRACTION_RATE_MICROS = 50_000;
/** Units as fal states a fraction of them: digits, a point and digits, nothing else (no sign, exponent or comma). */
const FRACTION_UNITS = /^[0-9]{1,20}\.[0-9]{1,20}$/;
/** Why a job's fractional units left its charge as it was (fractionalFalCost), the reason its counted line names. */
export type FalFractionKept = "no_evidence" | "unit" | "pin_mismatch" | "units";

/** `usd` in whole micro-dollars, where it is one to within float noise (FIT_TOLERANCE); none otherwise. $0.0500001 is
 *  50000.1 micro-dollars and is none, before any rounding could make it $0.05. */
const exactMicros = (usd: unknown): number | undefined => {
  if (!positive(usd)) return;
  const x = usd * 1e6;
  const whole = Math.round(x);
  return Number.isSafeInteger(whole) && Math.abs(x - whole) <= FIT_TOLERANCE * 1e6 ? whole : undefined;
};

/** The fractional units fal stated for a job (`said`: its billable-units header, or an MCP reply's number written as
 *  JavaScript writes it) when they read as FRACTION_UNITS; none for any other figure. */
export function falFractionSaid(said: unknown): string | undefined {
  const text = typeof said === "number" && Number.isFinite(said) ? String(said) : typeof said === "string" ? said.trim() : undefined;
  return text !== undefined && FRACTION_UNITS.test(text) ? text : undefined;
}

/** What a FAL_FRACTION_ENDPOINT job charged `ceilingUsd` costs at the fractional units fal billed it (`said`,
 *  falFractionSaid's), judged by the evidence its receipt kept from the quote it was charged at (ChargeEvidence, read at
 *  its submit; a price read later is never evidence). Lowered only where all hold: that endpoint, fal's listed rate in
 *  FAL_FRACTION_UNIT at exactly FAL_FRACTION_RATE_MICROS, whole quoted units, a charge of exactly those units at that
 *  rate, and 0 < units billed < units quoted; then `{ usd }`, the charge × billed / quoted to the micro-dollar, always
 *  below the charge. `{ kept }` with the first that fails; none for another model, or units that are no fraction. */
export function fractionalFalCost(model: string | undefined, said: string | undefined, ceilingUsd: number, evidence?: { listedUsd: number; listedUnit: string; quotedUnits: number }): { usd: number } | { kept: FalFractionKept } | undefined {
  if (model !== FAL_FRACTION_ENDPOINT || said === undefined || !FRACTION_UNITS.test(said)) return;
  if (!evidence) return { kept: "no_evidence" };
  if (evidence.listedUnit !== FAL_FRACTION_UNIT) return { kept: "unit" };
  const quoted = evidence.quotedUnits;
  const charged = exactMicros(ceilingUsd);
  if (exactMicros(evidence.listedUsd) !== FAL_FRACTION_RATE_MICROS || !Number.isSafeInteger(quoted) || quoted < 1 || charged !== quoted * FAL_FRACTION_RATE_MICROS) return { kept: "pin_mismatch" };
  const billed = Number(said);
  if (!(billed > 0 && billed < quoted)) return { kept: "units" };
  return { usd: Math.round((charged * billed) / quoted) / 1e6 };
}

/** One counted line for a FAL_FRACTION_ENDPOINT job whose fractional units left its charge as it was, and why. Never
 *  its input, its figures or anything fal said. */
export function logFalFractionKept(run: string | undefined, route: "gateway" | "direct" | "mcp", reason: FalFractionKept): void {
  errLine(logLine("fal_fractional_units_kept", { run: run ?? "unknown", route, endpoint: FAL_FRACTION_ENDPOINT, reason }), "info", run);
}

export function reportedJobCost(item: Record<string, unknown>, unitUsd?: number): number | undefined {
  if (item.status !== "completed") return;
  const units = item.billable_units ?? (isObject(item.result) ? item.result.billable_units : undefined);
  return reportedFalCost(item.result, units, unitUsd);
}

/** Whether `result` is a job's result itself: an object, any `status` in it "COMPLETED". */
export const finishedResult = (result: unknown): result is Record<string, unknown> =>
  isObject(result) && (!Object.hasOwn(result, "status") || result.status === "COMPLETED");

/** Whether a finished job's `result` states no price evidence at all, on either route: it is the result itself
 *  (finishedResult) and carries no `billable_units` (of any value) and no `usage` but an object
 *  with no `cost`. Its cost is then unknown, and the cap counts it at $0. */
export function statesNoPrice(result: unknown): boolean {
  if (!finishedResult(result)) return false;
  if (Object.hasOwn(result, "usage") && (!isObject(result.usage) || "cost" in result.usage)) return false;
  return !Object.hasOwn(result, "billable_units");
}

/** A completed entry of fal's connection that states no price, beside its result or in it (statesNoPrice). */
const unstatedEntry = (item: Record<string, unknown>): boolean =>
  item.status === "completed" && statesNoPrice(item.result) && !["billable_units", "cost", "usage"].some((field) => Object.hasOwn(item, field));

/** What one job charged, by its reply `item` (run_model's reply, its own entry of submit_jobs', or its entry of a later
 *  wait_for_jobs or get_submission answer): $0 when the submission was replayed or fal refused its input; a job fal made
 *  and refused on its content policy is billed at the job's price (its unit price times the units it was priced at: it
 *  states no units after); a completed job's stated units at its unit price (its settings' rate, RATE_TIERS; in whole
 *  steps for one billed so); else its hold (still running, failed otherwise, or nothing stated). For a job with no
 *  price: UNSTATED when it completed and states none (unstatedEntry), else null. A talking head whose output states no
 *  length (Fabric) is booked at its hold:
 *  the ledger books its voice's length, read before the call, not a length fal reports. One held at an estimated length
 *  (Priced.estimated) is booked by estimatedJobCharge, before any fractional-units judgment. `onKept`: told why a job's
 *  fractional units left it at its charge. `unpriced`: told why an estimated job's units priced nothing. */
function chargeOfJob(quote: Priced | Unpriced, item: unknown, onKept?: (reason: FalFractionKept) => void, unpriced?: (why: EstimateKept) => void): JobCharge {
  if ("holdUsd" in quote && quote.gatewayPrice && isObject(item) && failed(item)) return 0;
  if ("holdUsd" in quote && quote.estimated) return estimatedJobCharge(quote, item, unpriced);
  const hold = atHoldOf(quote);
  if (!isObject(item)) return hold;
  if (item.submission_replayed === true) return 0;
  // fal refused the input before it made a job (no request_id, and a validation error or a rejection it says so in):
  // nothing to bill. Any other reply without a job (a timeout, an unknown error) may hide one, so it stays at its hold.
  if (typeof item.request_id !== "string" && refusedInput(item)) return 0;
  // fal made the job (its entry names it) and ended it failed. A content policy refusal is billed at the job's price,
  // the price a completed job of that request is billed at, by the units it was priced at. Any other refusal of its
  // input (a validation error) is $0. Any other failure stays at its hold.
  if (typeof item.request_id === "string" && failed(item) && contentPolicy(item)) return "holdUsd" in quote && !quote.admissionOnly ? micro(quote.unitPrice * quote.units) : null;
  if (typeof item.request_id === "string" && failed(item) && refusedInput(item)) return 0;
  if (item.status === "completed") {
    // Fractional units on FAL_FRACTION_ENDPOINT, judged by this job's own quote (its submit's read, held here since).
    if ("holdUsd" in quote && !quote.admissionOnly) {
      // A reply states its units as a JSON number: only a number is read (the text "0.034" is not one).
      const stated = item.billable_units ?? (isObject(item.result) ? item.result.billable_units : undefined);
      const said = typeof stated === "number" ? falFractionSaid(stated) : undefined;
      const judged = fractionalFalCost(quote.job.endpoint, said, quote.holdUsd, quote.listedUsd === undefined || pinnedUnits(quote) === undefined ? undefined : { listedUsd: quote.listedUsd, listedUnit: quote.unit, quotedUnits: quote.units });
      if (judged && "usd" in judged) return judged.usd;
      if (judged) onKept?.(judged.kept);
    }
    const cost = reportedJobCost(item, quote.unitUsd);
    if (cost !== undefined) return cost;
  }
  // A reservation is never a charge. Only use the provider's cost or actual units at a known rate.
  if (!("holdUsd" in quote) || quote.admissionOnly) {
    if (item.status !== "completed") return null;
    const unknown = unstatedEntry(item) ? UNSTATED : null;
    if (!("holdUsd" in quote) || quote.admissionOnly !== "units") return unknown;
    const units = unitsAfter(quote.unit, item.result);
    return positive(units) ? micro(quote.unitPrice * (quote.step ? roundedUp(units, quote.unit, quote.step) : units)) : unknown;
  }
  const after = item.status === "completed" ? unitsAfter(quote.unit, item.result) : undefined;
  // A bounded job's units are its bound's, not get_pricing's: one fal reports no cost for is booked at what its book
  // reads of its output (the length or sizes it left to the model), else at its hold.
  if (after === undefined || (quote.bounded && quote.unit !== TOKEN_UNIT)) {
    // A job held at the most a size or length it left to the model can be: booked at what its output states, up to the hold.
    const booked = item.status === "completed" ? quote.book?.(item.result) : undefined;
    return booked === undefined ? hold : Math.min(Math.ceil(Math.round(booked * 1e9) / 1e3) / 1e6, quote.holdUsd);
  }
  return micro(quote.unitPrice * (quote.step ? roundedUp(after, quote.unit, quote.step) : after));
}

/** A gateway estimate is a reservation only. The same report prices it on the submitting claim
 *  and on a later one, without inferring a charge from the output or the bound. */
export function gatewayEstimateCost(entry: Record<string, unknown>, limits: Partial<EstimatedLimits> | undefined): number | undefined {
  if (entry.status !== "completed" || limits?.limitUsd === undefined) return;
  const cost = reportedFalCost(entry.result, undefined);
  if (cost !== undefined) return Math.min(cost, limits.limitUsd);
  const priced = estimatedUnitsUsd(entry.billable_units ?? (isObject(entry.result) ? entry.result.billable_units : undefined), limits);
  return "usd" in priced ? priced.usd : undefined;
}

/** What one job held at an estimated length (Priced.estimated) charged, by its reply `item`: $0 when the submission was
 *  replayed or fal refused its input; a completed job's reported cost ($0 included) at most its hold; else, for one whose
 *  length the model picked, the length its output states, up to its hold (book); else the units fal billed it, priced
 *  within its limits (estimatedUnitsUsd), never inferred from its output; else its hold, its estimate: no answer, still
 *  running, failed otherwise, refused on fal's content policy, a cost above its hold, or units that price nothing (each
 *  told to `kept`). A gateway estimate instead needs a report (gatewayEstimateCost). */
function estimatedJobCharge(quote: Priced, item: unknown, kept?: (why: EstimateKept) => void): JobCharge {
  if (!isObject(item)) return atHoldOf(quote);
  if (item.submission_replayed === true) return 0;
  if (typeof item.request_id !== "string" && refusedInput(item)) return 0;
  if (typeof item.request_id === "string" && failed(item) && !contentPolicy(item) && refusedInput(item)) return 0;
  if (quote.gatewayPrice) return gatewayEstimateCost(item, quote.limits) ?? (unstatedEntry(item) ? UNSTATED : null);
  if (item.status !== "completed") return quote.holdUsd;
  const cost = reportedFalCost(item.result, undefined);
  if (cost !== undefined && cost <= quote.holdUsd) return cost;
  if (cost !== undefined) {
    kept?.("over_estimate");
    return quote.holdUsd;
  }
  const booked = quote.book?.(item.result);
  if (booked !== undefined) return Math.min(Math.ceil(Math.round(booked * 1e9) / 1e3) / 1e6, quote.holdUsd);
  const priced = estimatedUnitsUsd(item.billable_units ?? (isObject(item.result) ? item.result.billable_units : undefined), quote.limits);
  if ("usd" in priced) return priced.usd;
  kept?.(priced.unpriced);
  return quote.holdUsd;
}

/** `units` of `unit` (seconds or minutes) rounded up to a whole `step` of seconds, in `unit`. Rounded to the
 *  microsecond first, so a length a float sum or a conversion leaves a hair over a whole step (125 frames of 0.024 s)
 *  is that step. */
const roundedUp = (units: number, unit: string, step: number): number => {
  const per = unit === "minutes" ? 60 : 1;
  return (Math.ceil(Math.round(units * per * 1e6) / 1e6 / step) * step) / per;
};

/** fal's tools that take a submission_key: the three that submit jobs, and get_submission, which reads one back. */
const KEYED = new Set(["run_model", "submit_job", "submit_jobs", "get_submission"]);
/** fal's longest submission_key: its tools declare `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. */
const KEY_MAX = 128;
const hex16 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
/** What a run adds to each key: `.` and 16 hex. */
const KEY_TAIL = 17;
/** The longest submission_key an agent can send fal in a run: fal's KEY_MAX less the run's KEY_TAIL. */
const KEY_ROOM = KEY_MAX - KEY_TAIL;

/** The submission keys of a call of fal's `tool`: its own, and for submit_jobs each request's. */
const keysOf = (tool: string, args: Record<string, unknown>): unknown[] => [args.submission_key, ...(tool === "submit_jobs" && Array.isArray(args.requests) ? args.requests.map((one: unknown) => (isObject(one) ? one.submission_key : undefined)) : [])];

/** The submission keys of one run on fal's hosted server (McpMeter.keys). fal's journal is per account, so the same key
 *  from two runs (a model makes the same key for the same task) would bind the second run's request to the first's and be
 *  refused. Each key leaves as the agent's key and `.<16 hex of the run>`: the same run's key leaves the same each time,
 *  on every claim of it, so a retry is deduped, and another run's never matches it. A key with no room for that suffix
 *  (over KEY_ROOM) is refused unsent, in words. `back` reads each scoped key in a reply as the agent's by taking the
 *  suffix off. */
export function falKeys(run: string): McpKeys {
  const mark = hex16(`agentrun fal submission_key\0${run}`);
  const scoped = (key: unknown): unknown => (typeof key === "string" && key ? `${key}.${mark}` : key);
  // The suffix where a key ends: one pass, so an agent's key that itself ends like a scoped one keeps that ending.
  const suffix = new RegExp(`\\.${mark}(?![A-Za-z0-9._:-])`, "g");
  return {
    refused(tool, args) {
      if (!KEYED.has(tool)) return undefined;
      const long = keysOf(tool, args).find((key): key is string => typeof key === "string" && key.length > KEY_ROOM);
      return long === undefined ? undefined : `its submission_key ${long.slice(0, 24)}… is ${long.length} characters, over the ${KEY_ROOM} a run can send fal (fal takes ${KEY_MAX}, and the run adds ${KEY_TAIL} to keep its keys its own): send a shorter key`;
    },
    out(tool, args) {
      if (!KEYED.has(tool)) return args;
      let sent = Object.hasOwn(args, "submission_key") ? { ...args, submission_key: scoped(args.submission_key) } : args;
      if (tool === "submit_jobs" && Array.isArray(args.requests)) sent = { ...sent, requests: args.requests.map((one: unknown) => (isObject(one) && Object.hasOwn(one, "submission_key") ? { ...one, submission_key: scoped(one.submission_key) } : one)) };
      return sent;
    },
    back: (text) => (text.includes(mark) ? text.replace(suffix, "") : text),
  };
}

/** Where a fal job's result is filed in the run's files: evidence/fal/<request_id>.json. */
export const FAL_RESULTS_DIR = "evidence/fal";
/** fal's request ids: UUIDs. Only one names a file: anything else (a path, a dot name, a name past a filename's
 *  limit, a plain name fal never gives) is never filed. */
export const FAL_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Queue receipts let the caller collect a paid job. A completed answer can carry the same handles,
 *  so only known receipt fields, with no output, can stand outside result moderation. */
const queueUrl = (value: unknown) => typeof value === "string" && value.length <= 512 && /^https:\/\/queue\.fal\.run\/[^\s\\\x00-\x1f\x7f]+$/.test(value);
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const flag = (value: unknown) => typeof value === "boolean";
const empty = (value: unknown) => value === null || (Array.isArray(value) && !value.length);
const queueStatus = (value: unknown) => value === "IN_QUEUE" || value === "IN_PROGRESS";
const pendingStatus = (value: unknown) => queueStatus(value) || value === "submitted" || value === "queued" || value === "in_progress" || value === "pending";
export { pendingStatus as falPendingStatus };
const RECEIPT_FIELDS: Record<string, (value: unknown) => boolean> = {
  index: count, queue_position: count, position: count, poll_after_ms: count, retry_after_ms: count,
  retry_after: value => typeof value === "number" && Number.isFinite(value) && value >= 0,
  terminal: flag, all_terminal: flag, has_result: flag, submission_replayed: flag,
  request_id: value => typeof value === "string" && FAL_REQUEST_ID.test(value),
  endpoint_id: value => typeof value === "string",
  submission_key: value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value),
  status_url: queueUrl, response_url: queueUrl, cancel_url: queueUrl,
  status: pendingStatus, queue_status: queueStatus, job_outcome: value => value === "pending",
  next_action: value => value === "call wait_for_jobs with this request_id",
  submission_journal_status: value => value === "confirmed",
  result: value => value === null, media: empty, logs: empty,
};
const receiptField = (key: string, value: unknown): boolean => Object.hasOwn(RECEIPT_FIELDS, key) && RECEIPT_FIELDS[key]!(value);

// Shadow keeps its existing check selection for unrecorded endpoints. Gate never delivers them on a receipt.
const endpointPath = (value: string) => value.length <= 64 && value.includes("/") &&
  value.split("/").every(part => /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(part));

const pendingReceipt = (row: unknown): row is Record<string, unknown> => isObject(row) && row.has_result !== true && !ended(row) &&
  (!!row.request_id || !!row.status_url || pendingStatus(row.status)) &&
  Object.entries(row).every(([key, value]) => receiptField(key, value));

// Polls use the UUID. A queue path or query is not bound to the submitted endpoint.
function receiptFields(row: Record<string, unknown>, recover: boolean) {
  if (!recover && !row.status_url && !row.response_url && !row.cancel_url) return row;
  const { status_url, response_url, cancel_url, ...safe } = row;
  if (recover) delete safe.endpoint_id;
  return safe;
}

type FalResultPart = { text: string; pending?: string; projected?: Record<string, unknown> };
const projectedReceipt = (projected: Record<string, unknown>): FalResultPart =>
  ({ text: "", pending: JSON.stringify(projected), projected });

function answerBody(text: string): Record<string, unknown> | undefined {
  try {
    const body: unknown = JSON.parse(text);
    return isObject(body) ? body : undefined;
  } catch { return undefined; }
}

// Validate both representations before remembering any job. One sent index can name only one UUID,
// even when the server includes both text and structured content.
function validSubmit(bodies: (Record<string, unknown> | undefined)[], sent: ReadonlyMap<number, unknown>, localRejections?: ReadonlySet<string>) {
  const ids = new Map<number, string>();
  for (const body of bodies) {
    if (!body) continue;
    const rows = Array.isArray(body.jobs) ? body.jobs : Array.isArray(body.results) ? body.results : [body];
    const seen = new Set<number>();
    for (const row of rows) {
      if (!isObject(row) || localRejections?.has(JSON.stringify(row))) continue;
      const index = row.index === undefined && sent.size === 1 ? sent.keys().next().value : row.index;
      if (typeof index !== "number" || !sent.has(index) || seen.has(index)) return false;
      seen.add(index);
      if (typeof row.request_id !== "string") continue;
      const id = row.request_id.toLowerCase();
      if (ids.has(index) && ids.get(index) !== id) return false;
      ids.set(index, id);
    }
  }
  return true;
}

type FalAnswer = { text: string; extra: string | undefined; gate: boolean; localRejections: ReadonlySet<string> | undefined };

/** One gateway's recent submissions, independent of settlement. Only the sent jobs supply endpoint identities.
 *  A compacted batch sends fewer jobs, and its projected answer uses the original indices. */
export function falReceiptEndpoints() {
  const recent = new Map<string, { endpoint: string; submission: string | undefined }>();
  return (server: string, tool: string, args: Record<string, unknown>, answer: FalAnswer,
    indices?: readonly number[], back?: McpKeys["back"]) => {
    const { text, extra, gate, localRejections } = answer;
    const jobs = falJobsOf(tool, args);
    if (!jobs && !ENDS_JOBS.has(tool)) return;
    const sent = new Map<number, string | undefined>();
    const keys = new Map<number, string | undefined>();
    // Answers have already passed through back. Compare in the same namespace, including each compacted job.
    const [outer, ...inner] = keysOf(tool, args).map(value =>
      typeof value === "string" && value && value.length <= KEY_MAX ? (back ? back(value) : value) : undefined);
    jobs?.forEach((job, at) => {
      const index = indices?.[at] ?? job.index ?? at;
      sent.set(index, job.endpoint);
      keys.set(index, inner[at]);
    });
    const single = jobs?.length === 1 ? jobs[0]!.endpoint : undefined;
    const prefix = server + "\0";
    const identity = (id: unknown) => typeof id === "string" && FAL_REQUEST_ID.test(id) ? prefix + id.toLowerCase() : undefined;
    const ids = tool === "wait_for_jobs" && Array.isArray(args.request_ids) ? args.request_ids : [args.request_id];
    const asked = new Set(ids.map(identity).filter(id => id !== undefined));
    const byKey = tool === "get_submission" && args.request_id === undefined && !!outer;
    // Look up a key in the same bounded records, so eviction also forgets its UUID.
    if (byKey) {
      for (const [id, record] of recent) if (id.startsWith(prefix) && record.submission === outer) asked.add(id);
    }
    const matchesEndpoint = (row: Record<string, unknown>, remember = true): boolean | "recover" => {
      const key = row.request_id === undefined && !jobs && asked.size === 1 ? asked.values().next().value : identity(row.request_id);
      if (byKey && asked.size !== 1) return false;
      if (!jobs && row.request_id !== undefined && (!key || !asked.has(key))) return false;
      const index = typeof row.index === "number" ? row.index : -1;
      const record = key ? recent.get(key) : undefined;
      const supplied = tool === "submit_jobs" && row.index !== undefined ? keys.get(index) : KEYED.has(tool) ? outer : undefined;
      const recorded = jobs ? undefined : record?.submission;
      const submission = supplied ?? recorded;
      if (row.submission_key !== undefined && (row.submission_key !== submission || (recorded && row.submission_key !== recorded))) return false;
      const expected = jobs ? single ?? sent.get(index) : record?.endpoint;
      const endpoint = row.endpoint_id;
      // Only a receipt with its own explicitly requested UUID may lose its unbound handles.
      // An anonymous row or an envelope cannot borrow the sole ID from the arguments.
      if (gate && !jobs && !record && (endpoint !== undefined || row.status_url || row.response_url || row.cancel_url)) {
        return remember && row.request_id !== undefined && row.all_terminal !== true ? "recover" : false;
      }
      if (endpoint !== undefined) {
        if (typeof endpoint !== "string" || !endpoint) return false;
        if (jobs || expected) {
          if (endpoint !== expected) return false;
        } else if (!key || !endpointPath(endpoint)) return false;
      }
      if (remember && key && expected) {
        recent.delete(key);
        recent.set(key, jobs ? { endpoint: expected, submission } : record!);
        if (recent.size > 256) recent.delete(recent.keys().next().value!);
      }
      return true;
    };
    // After a new claim the caller may only have its key. Recover the paid ID without trusting
    // the endpoint or its queue paths. A conflicting identity or any output still needs a check.
    const recoverable = (row: unknown): row is Record<string, unknown> => pendingReceipt(row) &&
      row.all_terminal !== true && (row.submission_key === undefined || row.submission_key === outer);
    const body = answerBody(text);
    const other = extra ? answerBody(extra) : undefined;
    if (gate && byKey && !asked.size && recoverable(body)) {
      const id = identity(body.request_id);
      if (id && !recent.has(id) && (!extra || (recoverable(other) && identity(other.request_id) === id))) {
        return {
          primary: projectedReceipt(receiptFields(body, true)),
          secondary: other ? projectedReceipt(receiptFields(other, true)) : undefined,
        };
      }
    }
    if (jobs && !validSubmit([body, other], sent, localRejections)) return;
    const split = (text: string, body: Record<string, unknown> | undefined) =>
      falResultParts(tool, text, body, gate, matchesEndpoint, localRejections);
    return { primary: split(text, body), secondary: extra ? split(extra, other) : undefined };
  };
}

/** Split an already scrubbed answer for checking only. A mixed answer keeps its pending jobs on refusal. */
function falResultParts(tool: string, text: string, body: Record<string, unknown> | undefined, gate: boolean,
  matchesEndpoint: (row: Record<string, unknown>, remember?: boolean) => boolean | "recover",
  localRejections?: ReadonlySet<string>): FalResultPart {
  if (!body) return { text };
  const receipt = (row: unknown) => {
    if (!pendingReceipt(row)) return;
    const match = matchesEndpoint(row);
    if (match) return gate ? receiptFields(row, match === "recover") : row;
  };
  const single = receipt(body);
  // Parsing discards duplicate keys. Gate delivers the parsed fields even when none need stripping.
  if (single) return gate ? projectedReceipt(single) : { text: "", pending: text };
  const key = Array.isArray(body.jobs) ? "jobs" : "results";
  const rows = body[key];
  if (!Array.isArray(rows)) return { text };
  const pending: unknown[] = [], check: unknown[] = [];
  const delivered = rows.map(row => {
    const safe = receipt(row);
    if (safe) pending.push(safe);
    else check.push(row);
    return safe ?? row;
  });
  if (!pending.length) return { text };
  // A compacted submission can also include local budget rejections for jobs that never left.
  const envelope = body.has_result !== true && !ended(body) && matchesEndpoint(body, false) &&
    Object.entries(body).every(([name, value]) => name === key || (name === "status" && value === "resolved") || receiptField(name, value));
  const header = gate && envelope ? receiptFields(body, false) : body;
  const projected = gate ? { ...header, [key]: delivered } : undefined;
  if (envelope && check.every(row => tool === "submit_jobs" && localRejections?.has(JSON.stringify(row)))) {
    return projected ? projectedReceipt(projected) : { text: "", pending: text };
  }
  return { text: JSON.stringify({ ...header, [key]: check }), pending: JSON.stringify({ [key]: pending }), ...(projected && { projected }) };
}

/** fal's tools whose answers say how a job its submit left running ended: wait_for_jobs' entries, and get_submission's
 *  answer. */
const ENDS_JOBS = new Set(["wait_for_jobs", "get_submission"]);

/** The jobs fal's answer to `tool` says have ended (wait_for_jobs, get_submission), each by its request_id with its own
 *  entry: the answer itself and each entry of a list in it, as falResults reads them. A job still running is left out,
 *  and a request_id twice in one answer is read from its first ended entry. Any other tool's answer ends none. */
export function falEnded(tool: string, reply: Record<string, unknown>): McpEnded[] {
  if (!ENDS_JOBS.has(tool)) return [];
  const body = falReplyBody(reply);
  if (!isObject(body)) return [];
  const entries = [body, ...Object.values(body).flatMap((value) => (Array.isArray(value) ? value : []))];
  const seen = new Set<string>();
  return entries.flatMap((entry) => {
    if (!isObject(entry) || typeof entry.request_id !== "string" || !entry.request_id || !ended(entry) || seen.has(entry.request_id)) return [];
    seen.add(entry.request_id);
    return [{ requestId: entry.request_id, entry }];
  });
}

/** fal's tools whose answers carry completed jobs: run_model's one, submit_jobs' and wait_for_jobs' each. */
const WITH_RESULTS = new Set(["run_model", "submit_jobs", "wait_for_jobs"]);

/** The completed jobs of fal's answer to `tool`, each by its request_id with its `result` as fal answered it: the answer
 *  itself (run_model), and each entry of a list in it (submit_jobs', wait_for_jobs' `jobs`). A job is completed when
 *  fal says so (`status` "completed") and it carries a `result`. One whose request_id is not a UUID is left out, and a
 *  request_id twice in one answer is filed from its first entry. */
export const falResults: McpResults = {
  dir: FAL_RESULTS_DIR,
  of(tool, reply) {
    if (!WITH_RESULTS.has(tool)) return [];
    const body = falReplyBody(reply);
    if (!isObject(body)) return [];
    const entries = [body, ...Object.values(body).flatMap((value) => (Array.isArray(value) ? value : []))];
    const seen = new Set<string>();
    return entries.flatMap((entry) => {
      if (!isObject(entry) || entry.status !== "completed" || !Object.hasOwn(entry, "result")) return [];
      const id = entry.request_id;
      if (typeof id !== "string" || !FAL_REQUEST_ID.test(id) || seen.has(id)) return [];
      seen.add(id);
      return [{ name: id, value: entry.result }];
    });
  },
};

/** How long the voice at `url` (on fal's own media) plays, read through `media` under VOICE_READ; else the URL, unread. */
async function playedOnFal(media: MediaReader | undefined, url: string, signal: AbortSignal): Promise<number | { unread: string }> {
  try {
    return (media && voiceSeconds(await media(url, signal, VOICE_READ))) || { unread: url };
  } catch {
    return { unread: url };
  }
}

/** The copies a meter made on fal's storage, by the sha256 of their bytes (falMeter). */
type Copies = Map<string, Promise<{ url: string } | { why: string }>>;

/** How a file is measured for a job's price: read through the MediaReader with `onFal` when it is on fal's own media
 *  (a file elsewhere is read whole, COPIED_MEDIA_READ, as its bytes are copied), and measured from those bytes by `of`
 *  (none: unread). */
type Measure<T> = { onFal: MediaRead; of: (bytes: Uint8Array) => T | undefined | Promise<T | undefined> };
/** What `measured` reads of a job's media: each file's measure by its URL, and the copies made on fal's storage; else
 *  the URL that could not be read or measured, or the one whose copy failed. */
type Measured<T> = { read: Map<string, T>; copies: Map<string, string> } | { unread: string } | { uncopied: string; why: string };
/** The media at `urls` measured by `measure`, each read once through `media`: a file on fal's own media with
 *  `measure.onFal`, one elsewhere with COPIED_MEDIA_READ and then uploaded to fal's storage, its bytes as read
 *  (copyToFal), unless `copied` holds the same bytes copied before. Every file is measured before anything is uploaded.
 *  The one reading of a job's input media: a voice's length (played), an image's size (seenImages). */
async function measured<T>(urls: readonly string[], measure: Measure<T>, { media, upload, copied, ask }: { media: MediaReader | undefined; upload: MediaUploader | undefined; copied: Copies; ask: Parameters<McpMeter["quote"]>[2] }, signal: AbortSignal): Promise<Measured<T>> {
  const files = await Promise.all([...new Set(urls)].map(async (url) => {
    const onFal = onFalMedia(url) !== undefined;
    try {
      const bytes = media ? await media(url, signal, onFal ? measure.onFal : COPIED_MEDIA_READ) : undefined;
      const value = bytes && (await measure.of(bytes));
      return bytes && value !== undefined ? { url, onFal, bytes, value } : { unread: url };
    } catch {
      return { unread: url };
    }
  }));
  const unread = files.find((file): file is { unread: string } => "unread" in file);
  if (unread) return unread;
  const read = files as { url: string; onFal: boolean; bytes: Uint8Array; value: T }[];
  const copies = new Map<string, string>();
  for (const file of read.filter((one) => !one.onFal)) {
    const sum = createHash("sha256").update(file.bytes).digest("hex");
    let copying = copied.get(sum);
    if (!copying) copied.set(sum, (copying = copyToFal(file.bytes, ask, upload, signal)));
    const copy = await copying;
    if ("why" in copy) {
      if (copied.get(sum) === copying) copied.delete(sum);
      return { uncopied: file.url, why: copy.why };
    }
    copies.set(file.url, copy.url);
  }
  return { read: new Map(read.map((file) => [file.url, file.value])), copies };
}

/** The longest the media at `urls` play (voiceSeconds: never a length a header states), measured (measured). */
async function played(urls: readonly string[], context: Parameters<typeof measured>[2], signal: AbortSignal, m4a = false): Promise<{ seconds: number; copies: Map<string, string> } | { unread: string } | { uncopied: string; why: string }> {
  const read = await measured<number>(urls, {
    onFal: FAL_MEDIA_READ,
    of: (bytes) => voiceSeconds(bytes) || (m4a ? audioSamples(bytes, signal) : undefined),
  }, context, signal);
  return "read" in read ? { seconds: Math.max(...read.read.values()), copies: read.copies } : read;
}

/** The width and height each image at `urls` states in its header (imageSize: a PNG, JPEG or WebP), measured
 *  (measured): on fal's own media only its first IMAGE_HEAD_BYTES are read. */
const seenImages = (urls: readonly string[], context: Parameters<typeof measured>[2], signal: AbortSignal): Promise<Measured<ImagePixels>> =>
  measured(urls, { onFal: IMAGE_HEAD_READ, of: imageSize }, context, signal);

/** How a job's media is read for its price: `played`, the longest its input media play (a copy of each on another host
 *  made on fal's storage), `playedOnFal`, how long a talking head's voice plays; `lengthRule`, the length rule fal's
 *  OpenAPI gives an endpoint billed per second that no rule here names (derivesLength); `onlyFalMedia`, every such file
 *  must be on fal's own media, and nothing is copied. */
type JobReads = {
  played: (urls: readonly string[], m4a?: boolean) => ReturnType<typeof played>;
  /** Each input image's width and height, as its header states them (seenImages). */
  seen: (urls: readonly string[]) => ReturnType<typeof seenImages>;
  playedOnFal: (url: string) => ReturnType<typeof playedOnFal>;
  lengthRule: (endpoint: string) => Promise<FalDerived>;
  /** A billing quote can receive the original input even when admission used a fixed operator price. */
  defaultSize?: () => Promise<FalSizeDefault>;
  onlyFalMedia: boolean;
  /** The most a job of an endpoint can make, read from fal's OpenAPI (falWorstOf). */
  worst: (endpoint: string) => Promise<FalWorst>;
  /** Local admission only. A quote returned to a billing gateway must never include an admission multiplier. */
  admission?: boolean;
  /** A job whose units can't be worked out from its input is held at its worst case (worstJob), not refused. */
  estimate?: boolean;
  /** The endpoints whose billed units are verified to count their bound's (FAL_VERIFIED_UNITS by default). */
  verifiedUnits?: ReadonlySet<string>;
};

/** The most a job of `endpoint` can make by `lengths` (worstFor), or why a meter whose rules read none can't say. */
const worstOf = (lengths: FalLengthRules, endpoint: string, signal: AbortSignal): Promise<FalWorst> =>
  lengths.worstFor ? lengths.worstFor(endpoint, signal) : Promise.resolve({ why: "is not read for a worst case by this server's length rules" });

/** The operator's switch for estimates (worstJob): on unless it is `off`. */
export const FAL_ESTIMATE_ENV = "AGENT_FAL_ESTIMATE";
/** Whether a server whose settings are `env` holds a fal job it can't price from its input at its worst case. */
export const falEstimating = (env: NodeJS.ProcessEnv): boolean => env[FAL_ESTIMATE_ENV]?.trim().toLowerCase() !== "off";
/** fal's units of a length of output, as its pricing API states them ("seconds", "5 seconds", "minutes", "hours"): their
 *  count and their word. Not compute or input seconds: no field of a model's OpenAPI bounds how long fal computes a job,
 *  nor how long the media it is given plays. */
const OUTPUT_TIME = /^(?:(\d+) )?(second|minute|hour)s?$/;
const SECONDS_OF: Readonly<Record<string, number>> = { second: 1, minute: 60, hour: 3600 };
/** The seconds in one of fal's `unit` where it is a length of output, else undefined. */
const secondsIn = (unit: string): number | undefined => {
  const match = OUTPUT_TIME.exec(unit.trim().toLowerCase());
  return match ? Number(match[1] ?? 1) * SECONDS_OF[match[2]!]! : undefined;
};
/** fal's units that count a job's outputs, one an output unless a count field asks for more. */
const OUTPUT_COUNTS: ReadonlySet<string> = new Set(["images", "videos", "audios", "generations", "requests", "outputs", "samples"]);

/** A job exactJob can't price from its input (`unpriced`), held at the most the model's own OpenAPI lets a job of it make
 *  (fal-length-rule.ts falWorstOf), at its rate (as exactJob's: get_pricing's, or its settings' where RATE_TIERS names
 *  them): in a unit of output time, its longest output (its duration field's most, or its parts' sum where they are longer:
 *  Kling v3's shots), in whole units; per image, video, audio, generation or request, its most outputs (each count field's
 *  most, 1 where it has none); per megapixel, its most outputs at its largest image. Each in whole units of fal's own, and
 *  times its most outputs. Booked at that hold whatever its output states (`bounded`), its words starting "estimated:".
 *  A job's own length or count is never read here: where it names one fal bills exactly, exactJob priced it.
 *  Still refused, never held at one unit or at a guess: a unit no field bounds (fal's generic "units", tokens, compute or
 *  input seconds, characters, frames); a model whose rate its settings may change and RATE_TIERS does not name
 *  (falWorstOf's `rated`), or one per output whose length is a setting (its price per output may depend on it); a
 *  bounded (BOUNDED) or token-billed (TOKEN_BILLED) model, which has a bound of its own; one whose rate is not decided;
 *  and one whose OpenAPI states no most for what it is billed by. */
async function worstJob(unpriced: Unpriced, endpoint: string, price: { unitPrice: number; unit: string; at: number }, reads: JobReads): Promise<Priced | Unpriced> {
  const { job } = unpriced;
  if (BOUNDED.has(endpoint) || TOKEN_BILLED.has(endpoint) || !(price.unitPrice > 0) || !isObject(job.input)) return unpriced;
  const why = unpriced.why.length > 300 ? `${unpriced.why.slice(0, 300)}...` : unpriced.why;
  const refused = (because: string): Unpriced => ({ ...unpriced, why: `${unpriced.why}; nor can a job of it be held at its worst case: ${because}` });
  const per = secondsIn(price.unit);
  if (per === undefined && price.unit !== "megapixels" && !OUTPUT_COUNTS.has(price.unit)) {
    const generic = price.unit === TOKEN_UNIT ? " (fal's generic unit, which means another thing on each model)" : "";
    return refused(`fal bills it per ${oneOf(price.unit)}${generic}, which no field of its OpenAPI bounds`);
  }
  // The rate as exactJob reads it: a rate not decided here is no rate to hold a worst case at.
  const rate = rateOf(endpoint, price.unit, job.input);
  if ("unknown" in rate) return unpriced;
  if ((price.unit === "images" || price.unit === "megapixels") && job.input.limit_generations !== undefined && job.input.limit_generations !== true) {
    return refused(`its limit_generations ${shownJson(job.input.limit_generations)} lets its prompt ask for more images than any count field bounds`);
  }
  const worst = await reads.worst(endpoint);
  const openapi = (words: string) => refused(`fal's OpenAPI for it ${words}`);
  if ("why" in worst) return openapi(worst.why);
  if (worst.rated && !RATE_TIERS.has(endpoint)) return openapi(`${worst.rated}, and get_pricing states one rate`);
  if ("why" in worst.outputs) return openapi(worst.outputs.why);
  const outputs = worst.outputs;
  let units: number;
  let from: string;
  if (per !== undefined) {
    if ("why" in worst.seconds) return openapi(worst.seconds.why);
    let seconds = worst.seconds.seconds;
    from = worst.seconds.from;
    const parts = worst.seconds.parts;
    if (parts) {
      const given = job.input[parts.field];
      if (given !== undefined && given !== null && !Array.isArray(given)) return refused(`its ${parts.field} is not a list of parts`);
      const each = (Array.isArray(given) ? given : []).map((part) => {
        const named = isObject(part) ? part[parts.length] : undefined;
        const value = typeof named === "string" && /^\d+(\.\d+)?s?$/.test(named.trim()) ? Number.parseFloat(named) : named;
        const valid = positive(value) && value <= parts.most && (!parts.values || parts.values.includes(named as string | number));
        return valid ? value : parts.most;
      });
      const sum = each.reduce((total, one) => total + one, 0);
      if (sum > seconds) {
        seconds = sum;
        from = `its ${each.length} ${parts.field} parts, ${sum} s in all (each its ${parts.length} as named, else up to ${parts.most} s), longer than ${from}`;
      } else if (each.length) from = `${from}; its ${each.length} ${parts.field} parts sum to ${sum} s`;
    }
    const step = price.unit === "seconds" || price.unit === "minutes" ? BILLING_STEP.get(endpoint) : undefined;
    if (step) seconds = Math.ceil(seconds / step) * step;
    // Each output in whole units of fal's, so a unit of 5 seconds or a minute is never held at a part of one.
    units = Math.ceil(Math.round((seconds / per) * 1e6) / 1e6) * outputs.n;
    if (outputs.n > 1) from = `${from}, × ${outputs.from}`;
  } else {
    if (worst.lengthSetting) return openapi(`${worst.lengthSetting}, and fal states one price per ${oneOf(price.unit)}`);
    units = outputs.n;
    from = outputs.from;
    if (price.unit === "megapixels") {
      if ("why" in worst.megapixels) return openapi(worst.megapixels.why);
      units = outputs.n * worst.megapixels.megapixels;
      from = `${worst.megapixels.from}, ${worst.megapixels.megapixels} megapixels an image, × ${outputs.from}`;
    }
  }
  const { rated, drift } = ratedOf(endpoint, price, rate);
  const words = [`estimated: fal's price for ${endpoint} is $${price.unitPrice} per ${oneOf(price.unit)}`, ...rate.words, ...drift, `and its units can't be worked out from its input (${why}), so it is held and booked at the most its OpenAPI lets one job make: ${shown(units)} ${units === 1 ? oneOf(price.unit) : price.unit} (${from})`].join(" ");
  return { job, holdUsd: Math.ceil(Math.round(rated * units * 1e9) / 1e3) / 1e6, unitPrice: rated, units, unit: price.unit, at: price.at, words, bounded: true };
}

/** The rate one unit of a job of `endpoint` is held at: get_pricing's (`price`) times its settings' ratio (rateOf), or
 *  where get_pricing states another rate than its tiers were decided against and the model page's is higher, the model
 *  page's (`drift` says so); plus any charge its settings add per unit. */
function ratedOf(endpoint: string, price: { unitPrice: number; unit: string }, rate: { ratio: number; perUnitUsd: number }): { rated: number; drift: string[] } {
  // The ratios were decided against get_pricing's rate as it stood (page.base). When fal states another, the scaled
  // rate can fall under what its model page bills this tier, and the hold and the booking (the same unitPrice) with it:
  // the job is held at the higher of the two.
  const scaled = price.unitPrice * rate.ratio;
  const base = RATE_TIERS.get(endpoint)?.base;
  // The tier's rate on the model page: the ratio was decided as that rate over base (rateOf).
  const page = base === undefined ? undefined : micro(base * rate.ratio);
  const moved = base !== undefined && page !== undefined && price.unitPrice !== base && page > scaled;
  return { rated: (moved ? page : scaled) + rate.perUnitUsd, drift: moved ? [`(get_pricing states $${price.unitPrice}, not the $${base} its rates were decided at: held at the model page's $${page} per ${oneOf(price.unit)})`] : [] };
}

/** One job of `endpoint` priced at fal's unit price for it (`price`, read at `at`): the one pricer every route holds a fal
 *  job by (falMeter for the MCP route and a server's own fal key, falQuote for a caller that read the price itself). Its
 *  rate by its settings (rateOf), its units from its input (unitsBefore) and, where fal bills its media's length, from that
 *  media as read through `reads`; else why it is unpriceable. */
async function pricedJob(job: FalJob, endpoint: string, price: { unitPrice: number; unit: string; at: number }, reads: JobReads): Promise<Priced | Unpriced> {
  // Refused by name (a session, an endpoint whose cost nothing bounds, a job missing the field its price needs): never
  // priced, and never held at a worst case, which could miss it by a whole job.
  const byName = refusedByName(endpoint, { input: job.input, unit: price.unit });
  if (byName) return { job, why: byName, ...(refusedByName(endpoint) ? { gap: "no_table" } : {}) };
  const exact = await exactJob(job, endpoint, price, reads);
  if (!("why" in exact)) return exact;
  if (reads.admission) {
    const reserve = await settingEstimate(job, endpoint, price, reads);
    if (reserve) return reserve;
  }
  return reads.estimate ? worstJob(exact, endpoint, price, reads) : exact;
}

/** A setting the exact price didn't cover. Quote a copy for admission only. The server still gets the original
 *  settings. The twofold allowance for extra generations or searches applies once to the list estimate, never
 *  to a charge or to an existing quote. Without a usable rate or a needed maximum, use unpriced admission. */
async function settingEstimate(job: FalJob, endpoint: string, price: { unitPrice: number; unit: string; at: number }, reads: JobReads): Promise<Priced | undefined> {
  if (!isObject(job.input)) return;
  const input = { ...job.input };
  const tiers = RATE_TIERS.get(endpoint);
  const tokens = TOKEN_BILLED.get(endpoint);
  const extra = input.limit_generations === false && (tokens || price.unit === "images" || price.unit === "megapixels");
  const search = tokens && (input.enable_web_search === true || input.enable_image_search === true);
  const reasons: string[] = [];
  let unknownRate = false;
  if (tiers && "why" in tiers.rate(input)) {
    Object.assign(input, tiers.highest);
    unknownRate = true;
    reasons.push("highest listed rate");
  }
  if (tokens && input.resolution !== undefined) {
    const sizes = tokens.resolutions ?? Object.keys(tokens.table.imageTokens);
    if (!sizes.includes(input.resolution as string)) {
      input.resolution = [...sizes].sort((a, b) => tokens.table.imageTokens[b]! - tokens.table.imageTokens[a]!)[0];
      reasons.push("highest image token count");
    }
  }
  if (search) {
    input.enable_web_search = input.enable_image_search = false;
    reasons.push("search enabled");
  }
  const duration = namedSeconds(input, "duration") === "bad";
  if (extra || duration) {
    const worst = await reads.worst(endpoint);
    if (duration) {
      if ("why" in worst || "why" in worst.seconds) return;
      input.duration = worst.seconds.seconds;
      reasons.push("maximum duration");
    }
    if (extra) {
      const max = "outputs" in worst && "n" in worst.outputs ? worst.outputs.n : 1;
      input.num_images = Math.max(max, positive(input.num_images) ? input.num_images : 1);
      input.limit_generations = true;
      reasons.push("additional generations");
    }
  }
  if (!reasons.length) return;
  const listed = await exactJob({ ...job, input }, endpoint, price, reads);
  if ("why" in listed || !positive(listed.holdUsd)) return;
  const factor = extra || search ? 2 : 1;
  return {
    ...listed, job, holdUsd: micro(factor * listed.holdUsd),
    admissionOnly: unknownRate || tokens || listed.bounded ? "reported" : "units",
    words: `admission estimate (${reasons.join(", ")}): ${factor === 2 ? "2 × " : ""}${listed.words}`,
  };
}

/** pricedJob's price from the job's input alone, or why it can't be worked out from it. */
async function exactJob(job: FalJob, endpoint: string, price: { unitPrice: number; unit: string; at: number }, reads: JobReads): Promise<Priced | Unpriced> {
  const bound = BOUNDED.get(endpoint);
  if (bound) return boundedJob(job, endpoint, bound, price, reads);
  // The rate its settings are billed at, before any media is read for a job that can't be priced.
  const rate = rateOf(endpoint, price.unit, job.input);
  if ("unknown" in rate) return { job, why: rate.unknown, ...(rate.gap ? { gap: rate.gap } : {}) };
  // An endpoint billed per second whose length no rule here reads has it read from fal's OpenAPI (derivesLength).
  const derived = derivesLength(endpoint, price.unit) && isObject(job.input) ? await reads.lengthRule(endpoint) : undefined;
  let units = unitsBefore(endpoint, price.unit, job.input, derived);
  // Ask only for an omitted size. Keep the submit body intact and use the same count and rounding as an explicit size.
  if ("unknown" in units && price.unit === "megapixels" && reads.defaultSize && isObject(job.input) && job.input.image_size === undefined) {
    const declared = await reads.defaultSize();
    if ("size" in declared) {
      const sized = unitsBefore(endpoint, price.unit, { ...job.input, image_size: declared.size });
      if ("units" in sized) units = { ...sized, from: `${sized.from}, size from the model's OpenAPI default` };
    }
  }
  let copies: ReadonlyMap<string, string> | undefined;
  if ("media" in units) {
    const elsewhere = reads.onlyFalMedia ? units.media.find((url) => onFalMedia(url) === undefined) : undefined;
    if (elsewhere !== undefined) return { job, why: `fal bills ${endpoint} per ${oneOf(price.unit)} of its input media, and ${elsewhere.slice(0, 200)} is not an https URL on fal.media, written as fal answered it (media fal made, or a file uploaded to fal): its length is read before the call and fal fetches it again, and only fal's own media is known to serve the same file both times` };
    // The length each file plays (voiceSeconds), never one its header states: whoever sends the job made the file, and a
    // header can state less than fal processes. A file elsewhere is copied to fal's storage, its bytes as measured.
    const read = await reads.played(units.media);
    if ("unread" in read) return { job, why: `fal bills ${endpoint} per ${oneOf(price.unit)} of its input media, and the length ${read.unread.slice(0, 200)} plays could not be read (an MP3's frames or a PCM WAV's samples are counted; a length only a file's header states, as an mp4's, is not trusted)` };
    if ("uncopied" in read) return { job, why: `fal bills ${endpoint} per ${oneOf(price.unit)} of its input media, and ${read.uncopied.slice(0, 200)} is not on fal's own media and could not be copied there (${read.why}): fal would fetch it again from a host that can serve other bytes than the ones measured` };
    if (read.copies.size) copies = read.copies;
    units = { units: read.seconds / (price.unit === "minutes" ? 60 : 1), from: `${units.media.length > 1 ? "the longest of its input media" : "its input media's length"}, ${micro(read.seconds)} s read before the call` };
  }
  if ("voice" in units) {
    // The length the voice plays (voiceSeconds), never one its header states: whoever sends the job made the file.
    const seconds = await reads.playedOnFal(units.voice);
    if (typeof seconds !== "number") return { job, why: `fal bills ${endpoint} per ${oneOf(price.unit)} of the voice at its audio_url, and the length of ${seconds.unread.slice(0, 200)} could not be read` };
    // Its video's last frame can run past the voice: held at the next whole second past the voice's length.
    units = { units: pastEnd(seconds) / (price.unit === "minutes" ? 60 : 1), from: `its voice at audio_url, ${micro(seconds)} s read before the call, to the next whole second past it` };
  }
  if ("unknown" in units) return { job, why: units.unknown, ...(units.gap ? { gap: units.gap } : {}) };
  const step = price.unit === "seconds" || price.unit === "minutes" ? BILLING_STEP.get(endpoint) : undefined;
  if (step) units = { units: roundedUp(units.units, price.unit, step), from: `${units.from}, in whole ${step === 60 ? "minutes" : "seconds"}` };
  const { rated, drift } = ratedOf(endpoint, price, rate);
  const words = [`fal's price for ${endpoint}: $${price.unitPrice} per ${oneOf(price.unit)}`, ...rate.words, ...drift, `× ${shown(units.units)} (${units.from})`].join(" ");
  // fal's listed rate as read (`listedUsd`), apart from the rate the job is held at: a receipt's evidence is the price
  // read, never one worked out from it.
  return { job, holdUsd: micro(rated * units.units), unitPrice: rated, listedUsd: price.unitPrice, units: units.units, unit: price.unit, at: price.at, words, ...(step ? { step } : {}), ...(copies ? { copies } : {}) };
}

/** The image URLs `input` names in each of `fields` (a URL, or a list of them; none where it leaves one out), or why
 *  one is neither. */
function imageUrls(input: Record<string, unknown>, fields: readonly string[]): { urls: Record<string, string[]> } | { why: string } {
  const urls: Record<string, string[]> = {};
  for (const field of fields) {
    const given = input[field];
    const list = given === undefined || given === null ? [] : Array.isArray(given) ? given : [given];
    if (!list.every((url): url is string => typeof url === "string" && url !== "")) return { why: `names ${field} ${shownJson(given, 200)}, which is not ${Array.isArray(given) ? "a list of URLs" : "a URL"}` };
    urls[field] = list;
  }
  return { urls };
}

/** What a bound reads of a job's media before the call (Bound.heard), handed to its `of`: the length its audio_url plays
 *  (played: an MP3's frames or a PCM WAV's samples, never a length a file's header states, as whoever sends the job made
 *  the file), or the width and height each image it names states in its header (seen: a PNG's IHDR, a JPEG's frame
 *  header, a WebP's VP8, VP8L or VP8X chunk; a decoder makes the image at that size, so it can't be larger than stated).
 *  Both through the one reader (measured), on the same terms: the job's settings are checked first, at the least it
 *  could read (0 s, or a 1 x 1 image for each image it names), so a job they leave unpriceable reads and copies nothing;
 *  a file off fal's own media is not read on a route that copies none (onlyFalMedia); one on another host is copied to
 *  fal's storage, and the call leaves naming the copy (`copies`). What could not be read is handed on as `unread`, for
 *  `of` to hold the longest its OpenAPI takes or to refuse; an image stating no pixels, or more than IMAGE_SIDE_MAX a
 *  side, is refused as absurd. Else `why` the job's settings leave it unpriceable. */
async function heardOf(endpoint: string, bound: Bound, wanted: NonNullable<Bound["heard"]>, input: Record<string, unknown>, reads: JobReads): Promise<{ heard: Heard; copies?: ReadonlyMap<string, string> } | { why: string }> {
  const audio = wanted === "audio_url";
  let urls: string[];
  let images: Record<string, string[]> = {};
  if (audio) {
    const settings = bound.of(input, { seconds: 0 });
    if ("why" in settings) return settings;
    const url = input[wanted];
    if (!named(url)) return { heard: { unread: `names no ${wanted}, whose length sets the job's` } };
    if (typeof url !== "string") return { heard: { unread: `names ${wanted} ${shownJson(url, 200)}, which is not a URL` } };
    urls = [url];
  } else {
    const listed = imageUrls(input, wanted.images);
    if ("why" in listed) return listed;
    images = listed.urls;
    const settings = bound.of(input, { images: Object.fromEntries(Object.entries(images).map(([field, list]) => [field, list.map(() => ({ width: 1, height: 1 }))])) });
    if ("why" in settings) return settings;
    urls = Object.values(images).flat();
    if (!urls.length) return { heard: { images: images as Record<string, never[]> } };
  }
  const noun = audio ? wanted : "the image";
  const sets = audio ? "length" : "size";
  const elsewhere = reads.onlyFalMedia ? urls.find((url) => onFalMedia(url) === undefined) : undefined;
  if (elsewhere !== undefined) return { heard: { unread: `names ${noun} ${elsewhere.slice(0, 200)}, whose ${sets} sets the job's, and it is not an https URL on fal.media, written as fal answered it (media fal made, or a file uploaded to fal): its ${sets} is read before the call and fal fetches it again, and only fal's own media is known to serve the same file both times` } };
  const read = audio ? await reads.played(urls, endpoint === CLEAN_AUDIO) : await reads.seen(urls);
  if ("unread" in read) {
    const how = audio && endpoint === CLEAN_AUDIO
      ? "the length it plays could not be verified from its audio samples"
      : audio ? "the length it plays could not be read (an MP3's frames or a PCM WAV's samples are counted; a length only a file's header states, as an mp4's, is not trusted)" : "its width and height could not be read from it (a PNG, JPEG or WebP header is read; any other format is not)";
    return { heard: { unread: `names ${noun} ${read.unread.slice(0, 200)}, whose ${sets} sets the job's, and ${how}` } };
  }
  if ("uncopied" in read) return { heard: { unread: `names ${noun} ${read.uncopied.slice(0, 200)}, which is not on fal's own media and could not be copied there (${read.why}): fal would fetch it again from a host that can serve other bytes than the ones measured` } };
  const copies = read.copies.size ? { copies: read.copies } : {};
  if ("seconds" in read) return { heard: { seconds: read.seconds }, ...copies };
  for (const [url, size] of read.read) {
    if (![size.width, size.height].every((side) => Number.isInteger(side) && side >= 1 && side <= IMAGE_SIDE_MAX)) {
      return { heard: { unread: `names the image ${url.slice(0, 200)}, whose header states ${size.width} x ${size.height} pixels, not from 1 to ${IMAGE_SIDE_MAX} pixels a side: refused as absurd` } };
    }
  }
  return { heard: { images: Object.fromEntries(Object.entries(images).map(([field, list]) => [field, list.map((url) => read.read.get(url)!)])) }, ...copies };
}

/** One job of a bounded endpoint (BOUNDED), held at its bound: its units at the rate its model page states for its
 *  settings, scaled up by as much as get_pricing's rate has risen past the one its bound was decided at (never down), so
 *  a price fal raises raises the hold. Booked at that hold unless its output states the units fal billed (unitsAfter).
 *  A bound that reads its media (`heard`: its audio's length, its images' sizes) reads it through heardOf, settings
 *  first, on fal's own media (onlyFalMedia) or copied there, the call leaving naming the copy. */
async function boundedJob(job: FalJob, endpoint: string, bound: Bound, price: { unitPrice: number; unit: string; at: number }, reads: JobReads): Promise<Priced | Unpriced> {
  if (price.unit !== bound.unit) return { job, why: `get_pricing states ${endpoint} per ${oneOf(price.unit)}, and its bound was decided per ${oneOf(bound.unit)}`, gap: "unit_unknown" };
  if (!isObject(job.input)) return { job, why: `fal bills ${endpoint} per ${oneOf(bound.unit)}, and this job has no input to bound them from` };
  const refused = (why: string): Unpriced => ({ job, why: `fal bills ${endpoint} per ${oneOf(bound.unit)}, and this job ${why}` });
  let heard: Heard | undefined;
  let copies: ReadonlyMap<string, string> | undefined;
  if (bound.heard) {
    const read = await heardOf(endpoint, bound, bound.heard, job.input, reads);
    if ("why" in read) return refused(read.why);
    ({ heard, copies } = read);
  }
  const held = bound.of(job.input, heard);
  if ("why" in held) return refused(held.why);
  const scale = boundScale(price.unitPrice, bound.base);
  const unitPrice = held.rate * scale;
  const raised = scale > 1 ? ` × ${shown(scale)} (get_pricing states $${price.unitPrice}, over the $${bound.base} its bound was decided at)` : "";
  // Units that count the base rate are named so, never read as fal's unit (3459.84 units at $0.05, not 3459.84 seconds).
  const counted = held.inBaseUnits ? `${shown(held.units)} units at $${held.rate} (its bound's base rate per ${oneOf(bound.unit)})${raised}` : `$${held.rate} per ${oneOf(bound.unit)}${raised} × ${shown(held.units)}`;
  const words = `${held.estimated ? "estimated: " : ""}fal's model page for ${endpoint}: ${counted} at most (${held.words})`;
  const { book } = held;
  const holdUsd = Math.ceil(Math.round(unitPrice * held.units * 1e9) / 1e3) / 1e6;
  return {
    job,
    holdUsd,
    unitPrice,
    units: held.units,
    unit: price.unit,
    at: price.at,
    words,
    bounded: true,
    exact: held.exact,
    // An estimated job's units alone are priced within its hold and its bound's units, at its tier's rate where its
    // endpoint's unit basis is verified (estimatedUnitsUsd); else they are no charge.
    ...(held.estimated ? { estimated: true as const, limits: { limitUsd: holdUsd, unitLimit: held.units, ...((reads.verifiedUnits ?? FAL_VERIFIED_UNITS).has(endpoint) ? { unitUsd: unitPrice } : {}), ...(held.perSecond ? { secondUsd: held.perSecond.secondUsd * scale, baseUsd: held.perSecond.baseUsd * scale, leastSeconds: held.perSecond.leastSeconds } : {}) } } : {}),
    ...(copies ? { copies } : {}),
    // Its output's sizes at the same rates, scaled up as the hold is.
    ...(book ? { book: (output: unknown) => { const usd = book(output); return usd === undefined ? undefined : usd * scale; } } : {}),
  };
}

/** One fal job's price (falQuote): `usd` what it is held and charged at, `units` of fal's `unit` it is priced at, and
 *  `words` how; or `unpriceable`, why it can't be worked out from its input, in words. */
export type FalQuote = { usd: number; unit: string; units: number; words: string } | { unpriceable: string };

/** One job of `endpoint` with `input`, priced at a fal unit price its caller read (`price`: fal's pricing API's unit and
 *  unit price for it), by the pricer the MCP route and a server's own fal key hold a job by (pricedJob): the hold a
 *  server on its own fal key would put on the same job at that price. Media its length is billed by is read through
 *  `media`, on fal's own media alone (onlyFalMedia, as a server's own fal key reads it): nothing is copied, and a file
 *  elsewhere leaves the job unpriceable. A price of $0 is no price, as a read of one is (falMeter). Holds no fal key. */
export async function falQuote(endpoint: string, input: unknown, price: { unit: string; unitPrice: number }, { media, signal, now = Date.now, lengths = FAL_LENGTH_RULES, estimate = false }: { media?: MediaReader; signal?: AbortSignal; now?: () => number; lengths?: FalLengthRules; estimate?: boolean } = {}): Promise<FalQuote> {
  price = { ...price, unit: unitOf(price.unit) };
  if (price.unitPrice === 0) return { unpriceable: `fal's price for ${endpoint} is $0 per ${oneOf(price.unit)}, which is no price` };
  const live = signal ?? new AbortController().signal;
  const reads: JobReads = {
    // Every file on fal's own media (onlyFalMedia), so none is copied and no fal call is made.
    played: (urls, m4a) => played(urls, { media, upload: undefined, copied: new Map(), ask: async () => undefined }, live, m4a),
    seen: (urls) => seenImages(urls, { media, upload: undefined, copied: new Map(), ask: async () => undefined }, live),
    playedOnFal: (url) => playedOnFal(media, url, live),
    lengthRule: (endpoint) => lengths.ruleFor(endpoint, live),
    defaultSize: lengths.sizeFor?.bind(lengths, endpoint, live),
    worst: (endpoint) => worstOf(lengths, endpoint, live),
    onlyFalMedia: true,
    estimate,
  };
  const quoted = await pricedJob({ endpoint, input }, endpoint, { ...price, at: now() }, reads);
  return "why" in quoted ? { unpriceable: quoted.why } : { usd: quoted.holdUsd, unit: quoted.unit, units: quoted.units, words: quoted.words };
}

/** The words an error answer's first text content holds (an MCP error's), clipped to 240 characters; none for an answer
 *  that holds none. */
function errorWordsOf(answer: Record<string, unknown>): string | undefined {
  const content = Array.isArray(answer.content) ? answer.content : [];
  const first = content.find((part): part is { type: string; text: string } => isObject(part) && part.type === "text" && typeof part.text === "string" && part.text.trim() !== "");
  if (!first) return undefined;
  const text = first.text.replace(/\s+/g, " ").trim();
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

/** fal's model pages (read 2027-01-01) confirm one rate of $0.08 per second for these exact ids. */
const MUSE_VIDEO = new Set(["meta/muse-video-2/image-to-video", "meta/muse-video-2/reference-to-video"]);
const gatewayRateKnown = (endpoint: string) => !endpoint.startsWith("alibaba/happy-wan/") &&
  (BOUNDED.has(endpoint) || RATE_TIERS.has(endpoint) || ONE_RATE.has(endpoint) || TOKEN_BILLED.has(endpoint) || MUSE_VIDEO.has(endpoint));

/** A fal server's meter: fal's unit prices read through the gateway's `ask`, kept per endpoint for PRICE_TTL_MS.
 *  `media` reads an input media file (none: such a job is unpriceable); `now`, the clock. A job fal bills by its input
 *  media's length is priced at the length each file plays (voiceSeconds: an MP3's frames or a PCM WAV's samples, or decoded AAC in M4A for clean audio), never
 *  one its header states, as a talking head's voice is: whoever sends the job made the file, so an mp4, whose only length
 *  is its header's, is unpriceable. A file on fal's own media (onFalMedia) is read with FAL_MEDIA_READ and sent as it is.
 *  A file on another host is read once (COPIED_MEDIA_READ), and those same bytes are measured and uploaded to fal's
 *  storage (fal's upload_file, through `ask`, a file over FAL_DATA_MAX_BYTES PUT through `upload` to the URL fal signs
 *  for it: none, such a file is not copied); the call leaves naming fal's copy (McpQuote.args), so fal processes the
 *  bytes that were priced, never a second fetch from a host that can serve other bytes. A copy that fails leaves the job
 *  unpriceable. `onlyFalMedia`: such a job is priced only when every such file is on fal's own media, and nothing is
 *  copied (a server's own fal key, fal-gateway.ts). `lengths`: the length rules read from fal's OpenAPI for an endpoint
 *  billed per second that no rule here names (derivesLength); the ones every meter shares, by default.
 *  `gatewayPrice` reads an eligible endpoint on the run's gateway only after both primary sources miss. */
export function falMeter({ media, upload, gatewayPrice, now = Date.now, onlyFalMedia = false, lengths = FAL_LENGTH_RULES, estimate = false, verifiedUnits = FAL_VERIFIED_UNITS, run }: { media?: MediaReader; upload?: MediaUploader; gatewayPrice?: (endpoint: string, signal: AbortSignal) => Promise<Record<string, unknown> | undefined>; now?: () => number; onlyFalMedia?: boolean; lengths?: FalLengthRules; estimate?: boolean; verifiedUnits?: ReadonlySet<string>; run?: string } = {}): McpMeter {
  /** Counts a job whose fractional units its own quote left at its charge. A job's charge is taken from the first answer
   *  that says it ended (mcp-gateway.ts settleFrom), so each is judged, and counted, once. */
  const kept = (reason: FalFractionKept) => logFalFractionKept(run, "mcp", reason);
  // An estimated job fal's answer left at its estimate on the MCP route: counted.
  const unpricedUnits = (why: EstimateKept) => logEstimateKept(run, "mcp", why);
  /** `omitted`: the price FAL_OMITTED_PRICES names, fal's pricing API naming none; never kept, so each job asks fal again
   *  and a price fal comes to state is used from then on. */
  type Miss = { why: string; read: PriceMiss };
  type Read = { unitPrice: number; unit: string; at: number; omitted?: true; fallback?: Miss } | Miss;
  const prices = new Map<string, { unitPrice: number; unit: string; at: number }>();
  /** The reads under way, by endpoint: calls sent together share one get_pricing call rather than each sending its own.
   *  `signal` is the signal of the call that sent it. */
  const reading = new Map<string, { read: Promise<Read>; signal: AbortSignal }>();
  const readPrice = async (endpoint: string, ask: Parameters<McpMeter["quote"]>[2], signal: AbortSignal): Promise<Read> => {
    // Keep the original miss for the log if this job still cannot be quoted. The shared gateway
    // reader caches its own prices, so a later server price always takes precedence here.
    const unread = async (read: PriceMiss, why: string): Promise<Read> => {
      const omitted = FAL_OMITTED_PRICES.get(endpoint);
      if (omitted) return { ...omitted, at: now(), omitted: true };
      const miss = { read, why: `fal's price for ${endpoint} could not be read (its get_pricing ${why})` };
      if (!gatewayPrice || !gatewayRateKnown(endpoint)) return miss;
      const answer = await gatewayPrice(endpoint, signal);
      const price = answer && !answer.isError ? priceIn(answer.structuredContent, endpoint) : undefined;
      if (!price || !positive(price.unitPrice)) return miss;
      if (MUSE_VIDEO.has(endpoint) && (price.unit !== "seconds" || price.unitPrice !== 0.08)) return miss;
      return { ...price, at: now(), fallback: miss };
    };
    // get_pricing reads a price and runs no job: an error or no answer is asked once more, never kept as the price.
    // An error its asker marks `final` (a 429 it already waited out or keeps for its Retry-After, fal-gateway.ts) is not
    // asked again.
    let answer = await ask("get_pricing", { endpoint_id: endpoint });
    if (!answer || (answer.isError === true && answer.final !== true)) answer = await ask("get_pricing", { endpoint_id: endpoint });
    if (!answer) return unread("no_answer", "did not answer");
    // An error that says what it was (the gateway's status and words, fal-gateway.ts liveQuote) is named, so a refusal
    // says why the price could not be read; one that says nothing is "an error".
    if (answer.isError === true) {
      const said = errorWordsOf(answer);
      return unread("error", said ? `answered ${said}` : "answered an error");
    }
    const body = falReplyBody(answer);
    const price = body === undefined ? "unreadable" : priceEntry(body, endpoint);
    if (typeof price === "string") return unread(price, "lists no USD price for it");
    // fal bills its jobs: a rate of $0 is no price, so the job is unpriceable (booked as unknown).
    if (price.unitPrice === 0) return unread("zero", `states $0 per ${oneOf(price.unit)} for it, which is no price`);
    const read = { ...price, at: now() };
    prices.set(endpoint, read);
    return read;
  };
  const unitPrice = async (endpoint: string, ask: Parameters<McpMeter["quote"]>[2], signal: AbortSignal): Promise<Read> => {
    for (;;) {
      const kept = prices.get(endpoint);
      if (kept && now() - kept.at < PRICE_TTL_MS) return kept;
      const shared = reading.get(endpoint);
      if (!shared) break;
      try {
        const read = await shared.read;
        // A read whose call stopped (its deadline, its run's abort) got no answer from fal, which says nothing of the
        // price: a call still live reads again, with its own ask. A read that failed while its call was live stands.
        if (!("why" in read) || !shared.signal.aborted || signal.aborted) return read;
      } catch {
        // The call that sent it threw: this one reads with its own ask.
      }
      if (reading.get(endpoint) === shared) reading.delete(endpoint);
    }
    const mine = { read: readPrice(endpoint, ask, signal), signal };
    reading.set(endpoint, mine);
    try {
      return await mine.read;
    } finally {
      if (reading.get(endpoint) === mine) reading.delete(endpoint);
    }
  };
  /** Each copy this meter made or is making on fal's storage, by the sha256 of its bytes: the same bytes copied again,
   *  or at once by another call, name the same copy, so a retry of a job under its submission_key leaves as the same
   *  request and fal's journal dedupes it. A file on fal's storage never changes (onFalMedia), so the copy holds those
   *  bytes still. A copy that failed is dropped, so the next call of those bytes copies them again. The map lives as
   *  long as this meter, one claim's gateway: a resumed run's retry copies again, and fal answers it submission_conflict
   *  (no second job; the first is found by get_submission under the same key). */
  const copied: Copies = new Map();
  const quoteJob = async (job: FalJob, ask: Parameters<McpMeter["quote"]>[2], signal: AbortSignal): Promise<Priced | Unpriced> => {
    if (!job.endpoint) return { job, why: "this job names no endpoint_id to price" };
    const price = await unitPrice(job.endpoint, ask, signal);
    if ("why" in price) return { job, why: price.why, gap: "no_price_read", read: price.read };
    const quoted = await pricedJob(job, job.endpoint, price, {
      played: (urls, m4a) => played(urls, { media, upload, copied, ask }, signal, m4a),
      seen: (urls) => seenImages(urls, { media, upload, copied, ask }, signal),
      playedOnFal: (url) => playedOnFal(media, url, signal),
      lengthRule: (endpoint) => lengths.ruleFor(endpoint, signal),
      worst: (endpoint) => worstOf(lengths, endpoint, signal),
      onlyFalMedia,
      admission: !price.fallback,
      estimate: !price.fallback && estimate,
      verifiedUnits,
    });
    if (price.fallback) {
      if ("why" in quoted) return { job, ...price.fallback, gap: "no_price_read" };
      // A bound can also be the exact price for this input. Only a true
      // maximum needs a report. Keep any existing estimate's limits.
      if (!quoted.estimated && ((quoted.bounded && !quoted.exact) || TOKEN_BILLED.has(job.endpoint))) {
        return {
          ...quoted, gatewayPrice: true, estimated: true,
          limits: {
            limitUsd: quoted.holdUsd, unitLimit: quoted.units,
            ...(verifiedUnits.has(job.endpoint) ? { unitUsd: quoted.unitPrice } : {}),
          },
        };
      }
      return {
        ...quoted, gatewayPrice: true,
        ...(quoted.exact && verifiedUnits.has(job.endpoint) ? { unitUsd: quoted.unitPrice } : {}),
      };
    }
    if ("why" in quoted || quoted.admissionOnly) {
      // Preserve a genuine rate separately from any estimated settings. A highest-tier
      // bound for an unknown setting is never a rate for settlement.
      if (BOUNDED.has(job.endpoint)) {
        const rate = reportedSecondRate(job.endpoint, price, job.input);
        if (rate !== undefined) quoted.unitUsd = rate;
      } else {
        const rate = rateOf(job.endpoint, price.unit, job.input);
        if (!("unknown" in rate)) {
          const { rated } = ratedOf(job.endpoint, price, rate);
          if (positive(rated)) quoted.unitUsd = rated;
        }
      }
    }
    if (!price.omitted || "why" in quoted) return quoted;
    return { ...quoted, words: `${quoted.words} (fal's pricing API names no price for it: $${price.unitPrice} per ${oneOf(price.unit)}, its model page's, read 2026-12-10)` };
  };
  return {
    bills: falBills,
    refused(tool, args) {
      if (tool === "submit_jobs" && Array.isArray(args.requests) && args.requests.length > 1) {
        const indices = new Set<number>();
        for (const [at, item] of args.requests.entries()) {
          if (!isObject(item)) return "each batch job must be an object";
          const index = Object.hasOwn(item, "index") ? item.index : at;
          if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || indices.has(index)) {
            return "each job needs a distinct nonnegative integer index (omitted indices use the input position)";
          }
          indices.add(index);
        }
      }
      // Check the whole batch. A missing price for one job must not mask an excluded endpoint later in it.
      for (const { endpoint } of falJobsOf(tool, args) ?? []) {
        if (!endpoint) return "this job names no endpoint_id to price";
        const session = falHidden(endpoint);
        if (session) return `${endpoint} is ${session}`;
        if (falVideoRouter(endpoint)) return `${endpoint} is a video router with no price bound`;
      }
      return undefined;
    },
    prepare: prepareFalJobs,
    results: falResults,
    ended: falEnded,
    async quote(tool, args, ask, signal): Promise<McpQuote> {
      const quotes: (Priced | Unpriced)[] = [];
      // One at a time: each endpoint's price is read once, the next job's from what the last one kept.
      for (const job of falJobsOf(tool, args) ?? []) quotes.push(await quoteJob(job, ask, signal));
      const priced = quotes.filter((quote): quote is Priced => "holdUsd" in quote);
      const estimates = priced.filter((quote) => atHoldOf(quote) === null).length;
      const estimatedLengths = priced.filter((quote) => quote.estimated).length;
      // A reply lost after the call left: each job at what it is booked at with no answer (atHoldOf).
      const atHold = micro(priced.reduce((sum, quote) => sum + (atHoldOf(quote) ?? 0), 0));
      const unpriced = quotes.find((quote): quote is Unpriced => "why" in quote);
      const unquoted = quotes.map(unpricedOf);
      const source = priced.every(quote => quote.gatewayPrice) ? "/fal-pricing" : priced.some(quote => quote.gatewayPrice) ? "get_pricing + /fal-pricing" : "get_pricing";
      const basis = priced.length ? `${priced.map((quote) => quote.words).join("; ")}, from ${source} at ${new Date(Math.min(...priced.map((quote) => quote.at))).toISOString()}` : "fal's price for it could not be worked out";
      const holdUsd = micro(priced.reduce((sum, quote) => sum + quote.holdUsd, 0));
      // The call as it leaves when a job's media was copied to fal's storage (McpQuote.args): each of that job's fields
      // naming a copied URL (audio_url, video_url, image_url, or one of a list, image_urls) names fal's copy of the same
      // bytes, and the rest of the call is as the agent made it.
      const leavingInput = (copies: ReadonlyMap<string, string>, input: Record<string, unknown>): Record<string, unknown> => {
        const moved = { ...input };
        const copyOf = (url: unknown) => (typeof url === "string" && copies.has(url) ? copies.get(url) : url);
        for (const [field, value] of Object.entries(input)) moved[field] = Array.isArray(value) ? value.map(copyOf) : copyOf(value);
        return moved;
      };
      const copiesAt = (at: number): ReadonlyMap<string, string> | undefined => (quotes[at] as Partial<Priced> | undefined)?.copies;
      const leaving = !priced.some((quote) => quote.copies)
        ? undefined
        : tool === "submit_jobs"
          ? { ...args, requests: (args.requests as unknown[]).map((request, at) => { const copies = copiesAt(at); return copies && isObject(request) && isObject(request.input) ? { ...request, input: leavingInput(copies, request.input) } : request; }) }
          : { ...args, input: leavingInput(copiesAt(0)!, args.input as Record<string, unknown>) };
      /** Each job's own entry of `reply`: the reply itself for one job, submit_jobs' entry of its index; undefined for a
       *  submit_jobs reply that lists no job by its index (read as one: each job at its hold). */
      const itemsOf = (reply: Record<string, unknown>): unknown[] | undefined => {
        const body = falReplyBody(reply);
        if (tool !== "submit_jobs") return [body];
        // submit_jobs: each job by its own entry of the reply, matched by the index the call gave it.
        const lists = isObject(body) ? Object.values(body).filter((value): value is Record<string, unknown>[] => Array.isArray(value) && value.length > 0 && value.every((item) => isObject(item) && Number.isInteger(item.index))) : [];
        const items = lists[0];
        return items ? quotes.map((quote, at) => items.find((item) => item.index === (quote.job.index ?? at)) ?? "missing") : undefined;
      };
      const jobResult = (at: number, item: unknown): McpOpenJob => {
        const quote = quotes[at]!;
        if (!isObject(item) || !running(item)) return { charge: chargeOfJob(quote, item, kept, unpricedUnits) };
        return {
          ...(unquoted[at] && { unpriced: unquoted[at] }),
          requestId: item.request_id as string,
          atHoldUsd: atHoldOf(quote),
          chargeOf: (entry) => chargeOfJob(quote, entry, kept, unpricedUnits),
        };
      };
      return {
        ...(tool === "submit_jobs" && quotes.length > 1 ? {
          batch: quotes.map((quote, at): FalBatchItem => ({
            index: quote.job.index ?? at,
            holdUsd: "holdUsd" in quote ? quote.holdUsd : null,
            basis: "words" in quote ? quote.words : "a reservation for a job without a known price",
            ...(unquoted[at] ? { unpriced: unquoted[at] } : {}),
            ...(quote.unitUsd === undefined ? {} : { unitUsd: quote.unitUsd }),
            ...("limits" in quote && quote.limits ? { limits: quote.limits } : {}),
            ...pinnedQuote(quote),
            ...("gatewayPrice" in quote && quote.gatewayPrice && { gatewayPrice: true }),
            estimate: "holdUsd" in quote && atHoldOf(quote) === null,
            result: (item) => jobResult(at, item),
          })),
        } : {}),
        holdUsd,
        basis: unpriced && priced.length ? `${basis}; not counting what could not be priced` : basis,
        ...(unquoted[0] && quotes.length === 1 ? { unpricedEntry: (reply: Record<string, unknown>) => itemsOf(reply)?.[0] } : {}),
        // A multi-job booking cannot be replaced by one item's charge.
        requestOf(reply) {
          if (quotes.length !== 1 || !reply) return;
          const item = itemsOf(reply)?.[0];
          if (isObject(item) && typeof item.request_id === "string" && item.request_id && item.submission_replayed !== true) return item.request_id;
        },
        ...(quotes.length === 1 && quotes[0]!.unitUsd ? { unitUsd: quotes[0]!.unitUsd } : {}),
        ...(quotes.length === 1 && "limits" in quotes[0]! && quotes[0].limits ? { limits: quotes[0].limits } : {}),
        ...(quotes.length === 1 ? pinnedQuote(quotes[0]!) : {}),
        ...(quotes.length === 1 && priced[0]?.gatewayPrice && { gatewayPrice: true }),
        ...(estimates ? { estimates } : {}),
        ...(estimatedLengths ? { estimatedLengths } : {}),
        ...(unpriced ? { unpriceable: unpriced.why, unpricedJobs: quotes.length - priced.length } : {}),
        ...(unpriced || estimates ? { unquoted: unquoted.filter((one) => one !== undefined) } : {}),
        ...(leaving ? { args: leaving } : {}),
        chargeOf(reply) {
          // A lost reply follows the same rule as an open job on claim release.
          const items = reply && itemsOf(reply);
          if (!items) return unpriced || estimates ? null : atHold;
          let total = 0;
          for (const [at, quote] of quotes.entries()) {
            const charge = chargeOfJob(quote, items[at], kept, unpricedUnits);
            // One job's answer alone says it states no price; a sum with such a job is unknown.
            if (charge === UNSTATED && quotes.length === 1) return UNSTATED;
            if (charge === null || charge === UNSTATED) return null;
            total += charge;
          }
          return micro(total);
        },
        // A submit's jobs fal accepted and left running are no charge yet: each waits for the answer that says how it
        // ended (falEnded), its hold what it is booked at if none comes. run_model answers a job ended, so only a submit
        // can leave one open.
        ...(tool === "submit_job" || tool === "submit_jobs"
          ? {
              openOf(reply): McpOpenJob[] | undefined {
                const items = reply ? itemsOf(reply) : undefined;
                if (!items || !items.some((item) => isObject(item) && running(item))) return undefined;
                return quotes.map((_, at) => jobResult(at, items[at]));
              },
            }
          : {}),
      };
    },
  };
}

/** The meter of a pinned server (mcp-gateway.ts McpPin entry): fal's for one marked `fal` at its save, or, for a pin made
 *  before servers were marked, one whose URL is on fal's MCP host. Only a server at fal's host, or a `fal` server on the
 *  model gateway (its url a path there, mcp-probe.ts isGatewayPath), scopes its submission keys to `run` (falKeys): the
 *  journal they collide in is that server's, and behind the gateway every run's jobs reach fal on the gateway's one fal
 *  account, so they share one journal as on fal's own host. A server marked `fal` anywhere else (a template eval's fake,
 *  whose answers and log graders read by the agent's own key) receives them as the agent sent them. */
export const meterFor = (pinned: { url: string; meter?: string }, { run, ...deps }: Parameters<typeof falMeter>[0] & { run?: string } = {}): McpMeter | undefined => {
  if (!meterNamed(pinned.url, pinned.meter)) return undefined;
  const meter = falMeter({ ...deps, ...(run ? { run } : {}) });
  return run && (onFalHost(pinned.url) || isGatewayPath(pinned.url)) ? { ...meter, keys: falKeys(run) } : meter;
};
