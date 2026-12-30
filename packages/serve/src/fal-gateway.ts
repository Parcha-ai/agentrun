// fal on the model gateway: a built-in tool that makes one fal job (an image, a video, audio) through the model gateway at
// AGENT_MODEL_BASE_URL on the run's own model key (model_key), the way the run's model requests go. The gateway holds the
// only fal key, charges the key for the job, and bills it beside the run's model requests; this server holds no fal key
// and sends none.
//
// One call: the model's own route takes the submit (POST <gateway>/fal-submit/<model>, the input after falSafeInput), its app's
// request routes answer its status and its result (GET <gateway>/fal-requests/<app>/requests/<id>/status, then
// .../requests/<id>, the app being the model's first two segments, as fal's queue serves them), built here from the model
// and the request id, never from the URLs fal's answer names (they name fal's own queue). For one release, a gateway
// without those routes is still served: a submit its /fal-submit answers 404 goes once more to its queue route
// (/fal-queue/<model>), and that job's status and result are read there too (legacy routes). Each output file the result names is saved into the run's
// folder under media/ through web_save's public-host guard and its one write (web-save.ts webSave): fal's file host is
// public, and the key never goes there. A job still running at the deadline answers its request id, and a call that names
// it collects the job with no new submit and no new charge.
//
// With no model gateway named, a self-hosted server runs the same job straight on fal's queue (FAL_QUEUE_DIRECT, the
// same model, app and request routes) on its own fal key (FAL_KEY_ENV), as fal names it (`Key`): its own account, as with
// any provider. That job is an ordinary paid tool step, never marked as on the run's model key, so `tools_usd` counts it.
// No gateway's budget stands behind it, so it is held and booked at fal's list price for its own input (liveQuote:
// fal-price.ts falMeter, the price the MCP route holds a fal job at, its unit price read from fal's pricing API on the
// server's key), never at one flat price per job: a job its input asks more of (more images, a larger size, a longer
// video) is held at what fal bills for it. A job with no quote runs with an unpriced hold and records its cost as unknown.
// A server that names a gateway never reads that key (falRouteOf): a hosted server never falls back to it.
//
// The models are the agent's own (definition.tool_settings.fal.models, fal-gateway-models.ts): the ids its tool may make
// a job on, a model not listed refused unsent. Their prices never are. On the gateway, each job is held at fal's list
// price for its input as the direct route holds it (liveQuote), its unit price read through the gateway
// (FAL_PRICING_PATH, fal's pricing API's answer) on the run's own key and kept PRICE_TTL_MS: the price the gateway charges
// the key, which prices the job by the same rules. Where the operator's price list (AGENT_FAL_PRICES, the server's config,
// falOperatorPrices) names the model, its price is held instead, as before it was the only one; a list that does not read
// refuses every job. A job with no quote can still get a charge from the gateway. A price an agent
// writes beside an id (the shape before, {id: price}) is read as its id alone. Each id is checked so it reaches its own route alone
// (falModelIdIssue): no `%`, no dot or empty segment, no query, no trailing slash.
//
// Booked once: the submit is a paid step on the run's one ledger (paid-calls.ts paidStep), admitted at the job's price
// before it is sent (refused unsent in the cap's words where the cap does not hold it), settled when the submit answers
// (when the gateway took it, what its answer says it charged the key (FAL_COST_HEADER), else the hold; nothing when it
// refused it; its hold when its answer was lost: it is never sent again), and marked as sent on the run's own model key
// (`onModelKey`): its usage line says so and `tools_usd` leaves it out (run-usage.ts withoutModelKeyed), as the gateway
// bills the key for it.
import { countedReport, type ChargeEvidence, type ReceiptLimits, type ReportedPrice } from "@parcha/agentrun-kernel";
import { setTimeout as sleep } from "node:timers/promises";
import { extname } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { TSchema } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { PublicFetchOptions } from "@parcha/pi-browser";
import { clip, URL_MAX } from "@parcha/agentrun-web/server";
import { typeOf } from "./file-types.js";
import { FAL_PRICES_ENV, FAL_TOOL, falModelIdIssue, falModelsOf, falModelsPriced, falOperatorPrices } from "./fal-gateway-models.js";
import { ApiError, type InputIssue } from "./errors.js";
import { createHash } from "node:crypto";
import { FAL_LENGTH_RULES, type FalInputFields, type FalLengthRules } from "./fal-length-rule.js";
import { deliveredFalCost, estimatedEntryCost, type EstimatedLimits, unitsAfter, FAL_FRACTION_ENDPOINT, falFractionSaid, fractionalFalCost, type FalCounted, logFalCounted, logFalFractionKept, FAL_UNPRICED_HOLD_USD, falAdmission, falEstimating, type FalGap, falHidden, falMeter, falSafeInput, onFalMedia, falVideoRouter, finishedResult, logEstimateKept, logUnpricedFal, PRICE_TTL_MS, priceIn, publicMedia, receiptRates, reportedFalCost, statesNoPrice } from "./fal-price.js";
import { FAL_INPUT_TOO_DEEP } from "./fal-shown.js";
import { sendableJson } from "./json-sendable.js";
import { type GatewayRunKeyReader, gatewayRunKeyOf } from "./gateway-run-key.js";
import { carriedLedger, GIVEN_BACK, paidLedger, paidStep, trackOverage, unbookedRefusal } from "./paid-calls.js";
import { gatewayBase } from "./provider.js";
import { forModel } from "./result.js";
import { extensionFor, MEDIA_DIR, SAVED_EXTENSIONS, SAVED_OUTPUTS, type SaveSlots, webSave, WORDS_MAX_CHARS } from "./web-save.js";
import { isObject } from "./validate.js";
import { falVoicesFor } from "./workspace/fal-voices.js";
import type { Workspace } from "./workspace/index.js";

export { FAL_TOOL } from "./fal-gateway-models.js";

/** The model gateway's fal submit route: POST <gateway>/fal-submit/<model> makes one job, priced and charged by the
 *  gateway. */
export const FAL_SUBMIT_PATH = "/fal-submit";
/** The model gateway's fal request routes: a job's status, result and cancel under <gateway>/fal-requests/<app>/requests/<id>. */
export const FAL_REQUESTS_PATH = "/fal-requests";
/** The model gateway's fal queue route before its submit and request routes, one route for both: used only where a
 *  gateway's /fal-submit answers 404, for one release. */
export const FAL_QUEUE_PATH = "/fal-queue";
/** The model gateway's route to fal's pricing API (FAL_PRICING's answer, on the gateway's own fal key): an endpoint's unit
 *  price and unit, read on the run's own model key. It makes no job. */
export const FAL_PRICING_PATH = "/fal-pricing";
/** The header a model gateway's answer states what it charged the key for the request in, in USD (LiteLLM's). */
export const FAL_COST_HEADER = "x-litellm-response-cost";
/** The answer header by which the model gateway limits what a job counts at (ReceiptLimits.countUpToUsd). On its submit's
 *  answer: FAL_COUNT_AT_HOLD, exactly, is at most its hold; an amount in USD (countLimitOf) is at most that. On its
 *  result's answer: an amount alone, which lowers the submit's and never raises it. Read off the gateway's route alone
 *  (never fal's own queue), beside a stated cost of 0; any other value says nothing, and the job counts whole. */
export const FAL_COUNT_LIMIT_HEADER = "x-fal-count-limit";
/** The request header that asks the gateway, on a job's status read, what the job costs for good (falFinalCost), and the
 *  answer header that states it, in USD as plain digits: said once the job's bill is final, never an estimate. A result
 *  read that failed for good is answered with it too: the booking of a job charged at a known figure is lowered to it,
 *  once, and never raised. */
export const FAL_ASKS_COST_HEADER = "x-fal-asks-job-cost";
export const FAL_COSTS_NOW_HEADER = "x-fal-job-costs-now";
/** How long the final costs of a run's jobs are waited for, asked together before a step is refused for the cap. */
export const FAL_FINAL_COST_MS = 3_000;
export const FAL_COUNT_AT_HOLD = "hold";
/** What FAL_COUNT_LIMIT_HEADER says: FAL_COUNT_AT_HOLD, or an amount written in plain digits; none for anything else. */
const countLimitOf = (said: string | null): typeof FAL_COUNT_AT_HOLD | number | undefined =>
  said === FAL_COUNT_AT_HOLD ? FAL_COUNT_AT_HOLD : said !== null && /^\d{1,9}(\.\d{1,12})?$/.test(said) ? Number(said) : undefined;
/** The header fal states the units it billed a request in (its "billable units"), set by the model's app on its answer
 *  and replayed on the queue's result read: read there, on the gateway (which passes it on) and direct. A record of fal's
 *  own figure. It can settle an unknown charge when the receipt carries a matching unit rate. */
export const FAL_BILLABLE_UNITS_HEADER = "x-fal-billable-units";
/** fal's own queue, which a server with no model gateway reaches on its own fal key (FAL_KEY_ENV). */
export const FAL_QUEUE_DIRECT = "https://queue.fal.run";
/** fal's pricing API: an endpoint's unit price and unit, the answer fal's MCP server's get_pricing gives. It reads a price
 *  and makes no job. */
export const FAL_PRICING = "https://api.fal.ai/v1/models/pricing";

export { FAL_UNPRICED_HOLD_USD, FAL_UNPRICED_LEAST_USD } from "./fal-price.js";
/** The server's own fal key, read only where it names no model gateway: a self-hosted server's own account, as with any
 *  provider. A server that names one (AGENT_MODEL_BASE_URL) never reads it. */
export const FAL_KEY_ENV = "FAL_KEY";
/** How long one call waits for its job: then it answers the request id, to collect the job later at no new charge. As
 *  long as one web_save download may take (web-save.ts SAVE_TIMEOUT_MS). */
export const FAL_DEADLINE_MS = 600_000;
/** How long one request to the gateway may take. */
export const FAL_REQUEST_MS = 60_000;
/** How long a job priced by the operator's flat entry waits on fal's quote of its input, read once its result states the
 *  units fal billed, for its units alone (to lower its charge once to them): past it, or on any failure, its charge stays. */
export const FAL_UNITS_QUOTE_MS = 5_000;
/** How long a submit may take: past the model gateway's own 180 s on a queue submission, so this server never gives up
 *  on a submit the gateway is still waiting on fal for (a submit given up on is booked at its hold, its job unknown). */
export const FAL_SUBMIT_MS = 190_000;
/** The error type a model gateway answers a submit with (202) when it sent the job to fal and fal's answer was lost: the
 *  job may have run, and the key is charged for it. */
export const FAL_ANSWER_LOST = "fal_answer_lost";
/** The waits between status polls, the last repeated. */
const POLL_MS = [500, 1_000, 1_000, 2_000, 2_000, 3_000, 5_000];
/** The most output files one job saves. */
export const FAL_FILES_MAX = 16;
/** fal's request ids (UUIDs): nothing that could turn a path. */
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const temporaryRead = (status: number): boolean => status === 408 || status === 429 || status >= 500;
/** On a result read to the model gateway: the answers this server would read again (temporaryRead, in words). Any other
 *  failure is final, so the gateway can say what the failed job costs now (FAL_COSTS_NOW_HEADER). */
export const FAL_READS_AGAIN_HEADER = "x-fal-reads-again";
export const FAL_READS_AGAIN = "408, 429, 500-599";
/** What FAL_COSTS_NOW_HEADER says: an amount written in plain digits; none for anything else. */
const costsNowOf = (said: string | null): number | undefined => (said !== null && /^\d{1,9}(\.\d{1,12})?$/.test(said) ? Number(said) : undefined);
/** How a failed result read's words begin, before fal's status: this file writes them, so falResultStatus reads them. */
const RESULT_ANSWERED = "fal answered ";
/** The most of one gateway answer the tool reads, in bytes: a submit's, a status's or a result's. A result names its
 *  outputs by URL, so one past it is not read into memory shared with other runs: the answer says so, with the job's id. */
export const FAL_ANSWER_MAX_BYTES = 4 * 1024 * 1024;
/** The most characters of fal's result one answer shows, and of any one string in it (a data URI): the files are saved. */
const RESULT_MAX_CHARS = 20_000;
const STRING_MAX_CHARS = 2_000;
/** The most characters of one output's URL, words and type an answer shows: with FAL_FILES_MAX outputs and the result, the
 *  answer stays well within the host's result bound (HOST_RESULT_MAX_CHARS), escaped. The whole URL is in the result. */
const URL_SHOWN_MAX = 1_000;
const WORDS_SHOWN_MAX = 500;
const TYPE_SHOWN_MAX = 100;

/** What one call answers. `billable_units`: the units fal billed the job, as its result's answer stated them
 *  (FAL_BILLABLE_UNITS_HEADER); null where it stated none or none that reads. On an error, only where the result was read. */
/** One output in the run's folder. `kept`: an earlier collection of the same job saved it there, and it is kept as is. */
export type FalSaved = { path: string; bytes: number; content_type: string; duration_s?: number; url: string; kept?: true };
export type FalGateRefusal = "moderation_blocked" | "input_media_unreadable" | "moderation_unavailable";
export type FalAnswer =
  | { ok: true; model: string; request_id: string; billable_units: number | null; usd?: number; files: FalSaved[]; unsaved?: { url: string; refused?: string; error?: string }[]; result: unknown; sized?: string }
  | { ok: false; model: string; request_id?: string; pending: true; app?: string; status: string; words: string; usd?: number | null }
  | { ok: false; model: string; request_id?: string; refused: string; gate?: FalGateRefusal; retryable?: boolean }
  | { ok: false; model: string; request_id?: string; billable_units?: number | null; error: string; retryable?: boolean };

/** How a server reaches fal (falRouteOf): through its model gateway on each run's own model key, or, with no gateway,
 *  straight to fal's queue on the server's own fal key. */
export type FalRoute = "gateway" | "direct";

/** What a job runs on: its route (the gateway, else direct), the base (falGatewayBase, or FAL_QUEUE_DIRECT), its key (the
 *  run's own model key on the gateway, the server's fal key direct), the agent's models, the run's folder and web_save's
 *  guard for the outputs, and (tests) the fetch, the wait between polls, the deadline and the clock. */
export type FalJobDeps = {
  /** Binding of this claim to the run's workspace. Recheck custody around a deferred download. */
  workspace?: string | undefined;
  checkDelivery?: () => Promise<void>;
  runId?: string;
  route?: FalRoute;
  base: string | undefined;
  key: GatewayRunKeyReader | undefined;
  /** The agent's fal model ids (falModelsOf). */
  models: readonly string[] | undefined;
  /** The operator's prices on the gateway (falOperatorPrices): none set, a list that does not read, or the list. */
  prices?: ReturnType<typeof falOperatorPrices>;
  work: Workspace;
  guard?: Omit<PublicFetchOptions, "maxBytes" | "signal">;
  slots?: SaveSlots;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  deadlineMs?: number;
  /** Durable gateway callers return after a single submit. The step identifies a receipt on this run's key.
   *  It is never part of the model input, and is not a promise that a repeated POST would be safe. */
  submitOnly?: { step: string };
  /** Validated queue app of this durable receipt, if the submit returned a different one. */
  receiptApp?: string;
  /** Original durable submit step, on a collection. */
  receiptStep?: string;
  /** With `receiptStep`: the media step's own submit made this job unpriced, and the gateway stated no charge for it
   *  (submittedUnpriced, journaled with its receipt at submit). Its completed result that states no price evidence is
   *  then booked at $0, as an unpriced tool job's is (unstatedOnGateway). A receipt without the mark (one a recovered
   *  submit wrote) stays unknown. */
  receiptUnpriced?: true;
  now?: () => number;
  /** (tests) fal's OpenAPI readings a job's length rule, an unsized job's default image size and a job's worst case are
   *  read from; FAL_LENGTH_RULES by default. */
  lengths?: FalLengthRules;
  /** The endpoints whose billed units are verified to count their bound's (fal-price.ts FAL_VERIFIED_UNITS by default). */
  verifiedUnits?: ReadonlySet<string>;
  /** The input fields `model`'s submit request takes, as its OpenAPI states them (falInputFieldsOf): a job naming a field
   *  outside them, or leaving out one they require, is refused unsent. None (tests): no job is checked. */
  inputs?: (model: string, signal: AbortSignal) => Promise<FalInputFields>;
  /** On the gateway: whether fal's catalog has a model the agent does not list (falFind).
   *  None: only the agent's models make jobs. */
  find?: (model: string, signal?: AbortSignal) => Promise<{ found: true } | { why: string }>;
  /** The run's log line: what a collection overruled (an output saved by its bytes' type, not the one declared). */
  log?: (line: string) => void;
  /** Told a job this call submitted with no price of its own, so its final cost can be asked for later (falFinalCost). */
  unpriced?: (job: { model: string; id: string }) => Promise<void>;
  /** Whether to try a worst-case bound before sending a job unpriced (AGENT_FAL_ESTIMATE). */
  estimate?: boolean;
};

/** The model gateway's base at AGENT_MODEL_BASE_URL by the one rule a run's model key goes by (provider.ts gatewayBase:
 *  https, or http on loopback; a trailing /v1 dropped), or undefined where none is named or it is not one a key may go to. */
export function falGatewayBase(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.AGENT_MODEL_BASE_URL?.trim();
  if (!value) return undefined;
  try {
    return gatewayBase("AGENT_MODEL_BASE_URL", value);
  } catch {
    return undefined;
  }
}

/** Why the tool makes no job where the server reaches fal directly and holds no fal key. */
export const falNoServerKey = `fal runs on this server's own fal key (${FAL_KEY_ENV}) where it names no model gateway, and none is set: no job was made.`;

/** How this server reaches fal. Through its model gateway wherever AGENT_MODEL_BASE_URL is named at all: a hosted server
 *  names it, and never reaches fal any other way, not even when the name is not one a key may go to (each job is then
 *  refused). Else straight to fal's queue on its own fal key (FAL_KEY_ENV), a self-hosted server's own account. Else none. */
export function falRouteOf(env: NodeJS.ProcessEnv): { route: FalRoute; base: string | undefined; key: GatewayRunKeyReader | undefined } | undefined {
  if (env.AGENT_MODEL_BASE_URL?.trim()) return { route: "gateway", base: falGatewayBase(env), key: gatewayRunKeyOf(env) };
  if (env[FAL_KEY_ENV]?.trim()) return { route: "direct", base: FAL_QUEUE_DIRECT, key: () => env[FAL_KEY_ENV]?.trim() };
  return undefined;
}

/** Which of the gateway's fal routes a job goes by: `current`, its submit and request routes; `legacy`, its queue route
 *  (a gateway without them). Direct, fal's own queue either way. */
type GatewayRoutes = "current" | "legacy";
/** Where a job is submitted: the gateway's submit route (or, legacy, its queue route), or fal's own queue. */
const submitOf = (deps: FalJobDeps, routes: GatewayRoutes): string => (deps.route === "direct" ? `${deps.base}` : `${deps.base}${routes === "legacy" ? FAL_QUEUE_PATH : FAL_SUBMIT_PATH}`);
/** Where a job's status and result are read: the gateway's request routes (or, legacy, its queue route), or fal's own. */
const requestsOf = (deps: FalJobDeps, routes: GatewayRoutes): string => (deps.route === "direct" ? `${deps.base}` : `${deps.base}${routes === "legacy" ? FAL_QUEUE_PATH : FAL_REQUESTS_PATH}`);
/** Who answers a job's requests, as an answer names it. */
const peer = (deps: FalJobDeps): string => (deps.route === "direct" ? "fal" : "the gateway");

/** Why the tool makes no job for a run that holds no model key of its own: the server's key never pays for one. */
export const falNoRunKey = `fal runs through the model gateway at AGENT_MODEL_BASE_URL on this run's own model key (model_key), and this run holds none: no job was made, and no key of this server's is used in its place.`;

/** A price as the model reads it: dollars, at most four decimals. */
const money = (usd: number): string => `$${Number(usd.toFixed(4))}`;

/** What a fal answer's `usd` is: the price this server booked the job at, which a hosted bill can add a margin to. A
 *  run read it as its own cost before. */
export const FAL_MARGIN_WORDS = "the run's bill for it can be higher where a margin is added";
/** `usd` on each route: on the gateway, the charge it stated for the job, else the price the job was held at (the
 *  operator's price for the model, else fal's list price for its input); on fal's own key, fal's list price. */
export const falUsdWords = (route: FalRoute): string =>
  route === "direct"
    ? `usd: fal's list price for the job's input, omitted if unknown (fal still bills the server's key); ${FAL_MARGIN_WORDS}`
    : `usd: what the model gateway stated it charged for the job, else the price the job was held at (the operator's price for the model where one is named below, else fal's list price for its input), omitted for a job whose price could not be worked out when the gateway states no charge for it; ${FAL_MARGIN_WORDS}`;

/** The agent's valid model ids, in its own order (an id that falModelIdIssue refuses left out). */
function listed(models: FalJobDeps["models"]): string[] {
  // Anything but a list of ids (a caller still passing the shape before) lists none, so its jobs are refused unsent.
  return Array.isArray(models) ? models.filter((id) => falModelIdIssue(id) === undefined) : [];
}

/** The most of an answer's own words a submit not taken repeats, so its charge and call id are never clipped away. */
const DETAIL_MAX_CHARS = 600;

/** The most of the agent's other models a refusal names; past it, how many more. */
const OTHERS_NAMED = 20;

/** The agent's fal models other than `model` that this server would send a job on (all it lists, but on a gateway whose
 *  operator price list does not read, none), in words a refusal ends with, so the next call can pick one that runs; none,
 *  undefined. */
function othersWords(deps: FalJobDeps, model: string): string | undefined {
  const others = listed(deps.models).filter((id) => id !== model && (deps.route === "direct" || typeof operatorPrice(deps.prices, id) !== "object"));
  if (!others.length) return undefined;
  const named = others.slice(0, OTHERS_NAMED).join(", ");
  return `This agent's other fal models this server sends: ${named}${others.length > OTHERS_NAMED ? `, and ${others.length - OTHERS_NAMED} more` : ""}.`;
}

/** The gateway's id for one request, as its answer names it (LiteLLM's `x-litellm-call-id`, the id its spend log keeps),
 *  when it is a plain token: what an operator looks the request up by. */
const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
function callIdOf(response: Response): string | undefined {
  const id = response.headers.get("x-litellm-call-id")?.trim();
  return id && CALL_ID.test(id) ? id : undefined;
}

/** A submit `submitted` that was not taken (a non-2xx), in words a user can act on: what answered and its words; for a
 *  403 or 404, that the model is not served on this route; whether a job may have been made and is charged (a 408 or a
 *  5xx: it may, and is held at its price) or not (any other 4xx); the gateway's id for the request; and, where the model is
 *  not served, the agent's other models that run. */
function notTaken(deps: FalJobDeps, key: string, model: string, submitted: { status: number; text: string; over?: true; callId?: string; gate?: FalGateRefusal }): string {
  const { status } = submitted;
  // The answer's own words are clipped on their own, so what follows them (the charge, the call id) always fits; the key
  // is cut out first, as a key the clip split would leave a fragment no later scrub finds.
  const said = submitted.over ? `an answer ${overWords}` : clip(withoutKey(detailOf(submitted.text), key).trim().replace(/\.+$/, ""), DETAIL_MAX_CHARS);
  const unserved = status === 403 || status === 404;
  const served = !unserved
    ? ""
    : deps.route === "direct"
      ? ` fal does not serve ${model} on this server's key: check its id on fal.ai/models.`
      : typeof operatorPrice(deps.prices, model) === "number"
        ? ` The model gateway does not serve ${model} to this run's key, though this server's operator prices it (${FAL_PRICES_ENV}): its operator's price list names a model the gateway does not route.`
        : ` The model gateway does not serve ${model} to this run's key.`;
  const mayHaveRun = !submitted.gate && (status === 408 || status >= 500) && !(deps.route !== "direct" && refusedUnsent(submitted.text));
  const charged = mayHaveRun ? " The job may have been made, so it is booked at its price; its answer named no request id to collect it by." : " No job was made and nothing was charged.";
  const call = deps.route !== "direct" && submitted.callId ? ` The gateway's call id: ${submitted.callId}.` : "";
  return `${peer(deps)} answered ${status}: ${said}.${served}${charged}${call}${unserved ? ` ${othersWords(deps, model) ?? "This agent lists no other fal model this server sends."}` : ""}`;
}

/** The operator's price of one `model` job on the gateway (AGENT_FAL_PRICES), where its list names one; a refusal, in its
 *  words, where the list does not read (every job is refused, as an operator's list it can't read is a config to fix); and
 *  undefined where none is set or it names no price for the model: the job is held at fal's price for its input. */
function operatorPrice(prices: FalJobDeps["prices"], model: string): number | { refused: string } | undefined {
  if (prices === undefined) return undefined;
  if ("issue" in prices) return { refused: `refused: this server's price list for fal jobs does not read (${prices.issue}), so it sends none. Nothing was sent.` };
  return prices.prices.get(model);
}

/** `words` with the run's key cut out wherever an answer echoed it. */
const withoutKey = (words: string, key: string): string => (key ? words.split(key).join("[the run's key]") : words);

/** `words` with the run's key cut out wherever an answer echoed it, and clipped. */
const scrub = (words: string, key: string): string => clip(withoutKey(words, key), WORDS_MAX_CHARS);

/** fal's words in an answer `text` (its `detail`, a gateway's `error.message`), else the text itself. */
function detailOf(text: string): string {
  try {
    const body = JSON.parse(text) as { detail?: unknown; error?: { message?: unknown }; message?: unknown };
    const said = body.detail ?? body.error?.message ?? body.message;
    if (said !== undefined) return typeof said === "string" ? said : JSON.stringify(said);
  } catch {
    // Not JSON: the text as it came.
  }
  return text;
}

/** Whether a gateway's answer refuses the key for its spent budget, before any upstream call: a 4xx whose error type is
 *  budget_exceeded or whose words say the budget has been exceeded (LiteLLM answers 400, 402, 422 or 429, by release
 *  and route). */
function budgetSpent(status: number, text: string): boolean {
  if (status < 400 || status >= 500) return false;
  try {
    const body = JSON.parse(text) as { error?: { type?: unknown; message?: unknown } };
    return body.error?.type === "budget_exceeded" || /budget has been exceeded/i.test(String(body.error?.message ?? ""));
  } catch {
    return /budget has been exceeded/i.test(text);
  }
}

/** The error types a model gateway's fal pricer refuses a job with before it sends the job to fal: it could not price
 *  the job now (`fal_pricer_unavailable`, a 503) or at all (`fal_unpriceable`, a 422). Such a refusal made no job, so
 *  it charges nothing, though a 503 would otherwise be read as a job that may have been made. */
const GATEWAY_REFUSED_UNSENT: ReadonlySet<string> = new Set(["fal_pricer_unavailable", "fal_unpriceable"]);

/** A media step's submits that were unpriced here and stated no charge by the gateway (falJob): kept beside the answer,
 *  never on it, so the answer reads as before. */
const UNPRICED_SUBMITS = new WeakSet<FalAnswer>();

/** Whether `answer` is a media step's own unpriced submit the gateway stated no charge for (UNPRICED_SUBMITS). */
export function submittedUnpriced(answer: FalAnswer): boolean {
  return UNPRICED_SUBMITS.has(answer);
}

/** Whether a gateway's answer `text` is its fal pricer's refusal of the job before sending it (GATEWAY_REFUSED_UNSENT):
 *  its error's type, read from LiteLLM's error shape or a `detail` object. */
function refusedUnsent(text: string): boolean {
  try {
    const body = JSON.parse(text) as { error?: { type?: unknown }; detail?: { type?: unknown } };
    const kind = body.error?.type ?? body.detail?.type;
    return typeof kind === "string" && GATEWAY_REFUSED_UNSENT.has(kind);
  } catch {
    return false;
  }
}

/** Only the gateway's zero-cost input refusals prove this submit never reached fal. A zero header
 *  alone on a failed submit says nothing about whether a job ran. */
function gateRefusal(answer: { status: number; text: string; cost?: number }): FalGateRefusal | undefined {
  if (answer.cost !== 0 || (answer.status !== 422 && answer.status !== 503)) return;
  try {
    const { error } = JSON.parse(answer.text) as { error?: { type?: unknown; code?: unknown } };
    const kind = error?.type ?? error?.code;
    if (answer.status === 503 && kind === "moderation_unavailable") return kind;
    if (answer.status === 422 && (kind === "moderation_blocked" || kind === "input_media_unreadable")) return kind;
  } catch {
    // An unreadable body proves no refusal.
  }
}

/** Which of the caller's own calls falJob refused, by a fixed name, never by its words (an input's field names and values
 *  are the caller's): no model (`model_missing`), a malformed one (`model_id`), a session endpoint (`model_session`), a
 *  model the agent does not list on a server held to them (`model_not_listed`), a request_id of the wrong shape
 *  (`request_id`), an input that is no object (`input_shape`), input fields the model's schema does not take or a
 *  required one left out (`input_fields`), an input nested too deeply to send (`input_too_deep`), or a submit the gateway
 *  or fal turned down as invalid input (`input_rejected`, with the answer's status). */
export type FalInputRefusal = "model_missing" | "model_id" | "model_session" | "model_not_listed" | "request_id" | "input_shape" | "input_fields" | "input_too_deep" | "input_rejected";

/** The refusals falJob makes of the caller's own call (FalInputRefusal). Every other refusal (an operator price list that
 *  does not read, a price that could not be worked out, a missing gateway or key, a cap, the gateway's own checks) is
 *  this server's or the gateway's. Kept beside the answer, never on it, so the tool's answer reads as before. */
const INPUT_REFUSALS = new WeakMap<FalAnswer, { kind: FalInputRefusal; status?: number }>();
function inputRefusal(kind: FalInputRefusal, answer: FalAnswer, status?: number): FalAnswer {
  INPUT_REFUSALS.set(answer, { kind, ...(status !== undefined ? { status } : {}) });
  return answer;
}

/** Whether `answer` is falJob's refusal of the caller's own call (INPUT_REFUSALS), not of this server or its gateway. */
export function refusedForInput(answer: FalAnswer): boolean {
  return INPUT_REFUSALS.has(answer);
}

/** Which of the caller's own calls `answer` refused (FalInputRefusal), and the gateway's status for `input_rejected`;
 *  undefined for any other answer. */
export function inputRefusalOf(answer: FalAnswer): { readonly kind: FalInputRefusal; readonly status?: number } | undefined {
  return INPUT_REFUSALS.get(answer);
}

/** The input refusals that are an empty prompt a model requires (inputFieldIssue): a media run names that end by its kind
 *  (refusedForEmptyPrompt), as its run's error carries no words of the refusal. Kept beside the answer, as INPUT_REFUSALS. */
const EMPTY_PROMPT_REFUSALS = new WeakSet<FalAnswer>();

/** Whether `answer` is falJob's refusal of an empty prompt its model requires (EMPTY_PROMPT_REFUSALS). */
export function refusedForEmptyPrompt(answer: FalAnswer): boolean {
  return EMPTY_PROMPT_REFUSALS.has(answer);
}

/** A durable submit's refusals that are the gateway's answer that fal does not serve the model (not listed, or retired):
 *  a 404 or 410 whose error type says so (GATEWAY_NOT_SERVED). A media run names that end by its kind (refusedAsUnserved),
 *  as no catalog row may have said it. Any other 404 (a gateway without the submit route) stays this server's. */
const UNSERVED_REFUSALS = new WeakSet<FalAnswer>();
const GATEWAY_NOT_SERVED = "fal_not_served";

/** Whether a gateway's answer `text` names its refusal of a model fal does not serve (GATEWAY_NOT_SERVED), read as
 *  refusedUnsent reads its type. */
function notServed(text: string): boolean {
  try {
    const body = JSON.parse(text) as { error?: { type?: unknown }; detail?: { type?: unknown } };
    return (body.error?.type ?? body.detail?.type) === GATEWAY_NOT_SERVED;
  } catch {
    return false;
  }
}

/** Whether `answer` is a durable submit's refusal for a model fal does not serve (UNSERVED_REFUSALS). */
export function refusedAsUnserved(answer: FalAnswer): boolean {
  return UNSERVED_REFUSALS.has(answer);
}

/** A gateway answer's error type (LiteLLM's `error.type`, or a `detail` object's `type`), when it is a plain name. */
function errorTypeOf(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { error?: { type?: unknown }; detail?: { type?: unknown } };
    const kind = body?.error?.type ?? body?.detail?.type;
    return typeof kind === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(kind) ? kind : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a submit's refusal is of its input: a 400, 413 or 422 that is not the gateway's pricer refusing the job
 *  (GATEWAY_REFUSED_UNSENT: its 422 fal_unpriceable is a price it does not have, not the caller's input). */
function inputRejected(status: number, text: string): boolean {
  return (status === 400 || status === 413 || status === 422) && !refusedUnsent(text);
}

/** Whether a submit's answer is the gateway's 202 fal_answer_lost (FAL_ANSWER_LOST): its error's type, or its own. */
function answerLost(submitted: { status: number; text: string; over?: true }): boolean {
  if (submitted.status !== 202 || submitted.over) return false;
  try {
    const body = JSON.parse(submitted.text) as { type?: unknown; error?: { type?: unknown } };
    return body?.error?.type === FAL_ANSWER_LOST || body?.type === FAL_ANSWER_LOST;
  } catch {
    return false;
  }
}

/** fal's app for `model`: its first two segments, under which fal's queue serves a request's status and result. */
const appOf = (model: string): string => model.split("/").slice(0, 2).join("/");

export function isQueueApp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 300 && value.includes("/") &&
    value.split("/").every((part) => part !== "requests" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(part));
}

function queuedApp(body: string, id: string) {
  const status = JSON.parse(body)?.status_url;
  const prefix = "https://queue.fal.run/";
  const suffix = `/requests/${id}/status`;
  if (typeof status !== "string" || !status.startsWith(prefix) || !status.endsWith(suffix)) return {};
  const app = status.slice(prefix.length, -suffix.length);
  return isQueueApp(app) ? { app } : {};
}

/** Every output file `result` names (an object with an http(s) `url`), in order, each once, at most FAL_FILES_MAX: fal's
 *  `images`, `video`, `audio`, `audio_file` and the like. */
function filesOf(result: unknown): { url: string; content_type?: string; file_name?: string }[] {
  const found = new Map<string, { url: string; content_type?: string; file_name?: string }>();
  const walk = (value: unknown, depth: number): void => {
    if (found.size >= FAL_FILES_MAX || depth > 6 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach((item) => walk(item, depth + 1));
    const one = value as { url?: unknown; content_type?: unknown; file_name?: unknown };
    if (typeof one.url === "string" && /^https?:\/\//i.test(one.url) && one.url.length <= URL_MAX) {
      if (!found.has(one.url)) found.set(one.url, { url: one.url, ...(typeof one.content_type === "string" ? { content_type: one.content_type } : {}), ...(typeof one.file_name === "string" ? { file_name: one.file_name } : {}) });
      return;
    }
    for (const item of Object.values(value)) walk(item, depth + 1);
  };
  walk(result, 0);
  return [...found.values()];
}

/** The file an earlier collection saved for the output at `named` (its path with no extension): under `extension` first,
 *  then under any other saved extension; undefined when there is none. */
async function keptOutput(work: Workspace, named: string, extension: string): Promise<{ path: string; before: { size: number } } | undefined> {
  const first = `${named}.${extension}`;
  const before = await work.stat(first);
  if (before?.kind === "file") return { path: first, before };
  const others = [...SAVED_EXTENSIONS].filter((other) => other !== extension).map((other) => `${named}.${other}`);
  const stats = await Promise.all(others.map((path) => work.stat(path)));
  const at = stats.findIndex((stat) => stat?.kind === "file");
  return at < 0 ? undefined : { path: others[at]!, before: stats[at]! };
}

/** filesOf also finds metadata links. Only an explicit audio result on fal storage can feed a voice. */
function voiceOutput(result: unknown, url: string): boolean {
  return !!onFalMedia(url) && isObject(result) &&
    [result.audio, result.audio_file].some((file) => isObject(file) && file.url === url);
}

/** fal's result as an answer shows it: each string at most STRING_MAX_CHARS, the whole at most RESULT_MAX_CHARS (past
 *  that, its text clipped). */
function shown(result: unknown): unknown {
  const cut = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return clip(value, STRING_MAX_CHARS);
    if (value === null || typeof value !== "object" || depth > 8) return value;
    if (Array.isArray(value)) return value.map((item) => cut(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, cut(item, depth + 1)]));
  };
  const kept = cut(result, 0);
  const text = JSON.stringify(kept) ?? "null";
  // Past the most, its text clipped to half: the answer escapes it again, which at most doubles it.
  return text.length <= RESULT_MAX_CHARS ? kept : clip(text, RESULT_MAX_CHARS / 2);
}

/** `response`'s text, read only to FAL_ANSWER_MAX_BYTES: past that (declared or read), none, and `over`. */
async function boundedText(response: Response): Promise<{ text: string; over?: true }> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (declared > FAL_ANSWER_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return { text: "", over: true };
  }
  if (!response.body) return { text: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > FAL_ANSWER_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return { text: "", over: true };
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)) };
}

/** Words for an answer past FAL_ANSWER_MAX_BYTES. */
const overWords = `larger than ${FAL_ANSWER_MAX_BYTES / (1024 * 1024)} MiB, more than this tool reads`;

/** One request on the job's key (the gateway's on the run's key as a bearer, fal's own on the server's key as fal names
 *  it): its status and text, read only to FAL_ANSWER_MAX_BYTES (`over` past that). A redirect is an error, never followed
 *  with the key. `body` is JSON text already written (falJob writes a submit's before its hold), sent as it is.
 *  `readsAgain`: a job's result read on the gateway, which says what this server would read again (FAL_READS_AGAIN_HEADER). */
async function ask(deps: FalJobDeps, key: string, method: "GET" | "POST", url: string, body?: string, ms = FAL_REQUEST_MS, readsAgain = false): Promise<{ status: number; text: string; over?: true; callId?: string; cost?: number; billableUnits: number | null; unitsSaid?: true; wholeUnits?: number; retryAfterS?: number; countUpTo?: typeof FAL_COUNT_AT_HOLD | number; costsNow?: number }> {
  const signal = AbortSignal.any([AbortSignal.timeout(ms), ...(deps.signal ? [deps.signal] : [])]);
  const response = await (deps.fetch ?? fetch)(url, {
    method,
    headers: { authorization: deps.route === "direct" ? `Key ${key}` : `Bearer ${key}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(readsAgain ? { [FAL_READS_AGAIN_HEADER]: FAL_READS_AGAIN } : {}) },
    ...(body === undefined ? {} : { body }),
    redirect: "error",
    signal,
  });
  const callId = callIdOf(response);
  const costsNow = readsAgain ? costsNowOf(response.headers.get(FAL_COSTS_NOW_HEADER)) : undefined;
  const cost = costOf(response);
  const countUpTo = deps.route !== "direct" && cost === 0 ? countLimitOf(response.headers.get(FAL_COUNT_LIMIT_HEADER)) : undefined;
  const billableUnits = billableUnitsOf(response);
  const wholeUnits = wholeUnitsOf(response);
  const fractionUnits = falFractionSaid(response.headers.get(FAL_BILLABLE_UNITS_HEADER));
  const retryAfterS = response.status === 429 ? retryAfterOf(response.headers.get("retry-after"), (deps.now ?? Date.now)()) : undefined;
  let read: { text: string; over?: true };
  try {
    read = await boundedText(response);
  } catch (error) {
    // The answer's head arrived (its status, any charge it states and a 429's Retry-After) and its body was cut: all are
    // kept, so a submit the gateway took and charged is booked at that charge, never at a guess, and a 429 is kept.
    throw new AnswerCut(error, response.status, cost, billableUnits, retryAfterS, countUpTo);
  }
  return { status: response.status, ...read, ...(callId ? { callId } : {}), ...(cost === undefined ? {} : { cost }), ...(countUpTo === undefined ? {} : { countUpTo }), ...(costsNow === undefined ? {} : { costsNow }), billableUnits, ...(response.headers.has(FAL_BILLABLE_UNITS_HEADER) ? { unitsSaid: true as const } : {}), ...(wholeUnits === undefined ? {} : { wholeUnits }), ...(fractionUnits === undefined ? {} : { fractionUnits }), ...(retryAfterS === undefined ? {} : { retryAfterS }) };
}

/** What job `id` of `model` costs for good, as the run's gateway states it on the run's own key; undefined for a job not
 *  billed yet, a gateway that states none, any answer that does not read, and once `signal` stops. Reads no result. */
export async function falFinalCost(deps: FalJobDeps, key: string, model: string, id: string, signal: AbortSignal): Promise<number | undefined> {
  if (deps.route === "direct" || deps.base === undefined) return undefined;
  const read = async (): Promise<number | undefined> => {
    const response = await (deps.fetch ?? fetch)(`${requestsOf(deps, "current")}/${appOf(model)}/requests/${id}/status`, {
      method: "GET", headers: { authorization: `Bearer ${key}`, accept: "application/json", [FAL_ASKS_COST_HEADER]: "1" }, redirect: "error", signal,
    });
    void response.body?.cancel().catch(() => undefined);
    const said = response.headers.get(FAL_COSTS_NOW_HEADER)?.trim();
    if (!response.ok || !said || !/^\d+(\.\d+)?$/.test(said)) return undefined;
    const usd = Number(said);
    return Number.isFinite(usd) ? usd : undefined;
  };
  return untilStopped(read(), signal);
}

/** `read`'s answer, or none once `signal` stops: the read itself is not stopped. */
export function untilStopped<T>(read: Promise<T | undefined>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    read.then((answer) => resolve(answer), () => resolve(undefined)).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** How long a 429's Retry-After asks to wait, in whole seconds from `now`: delay-seconds or an HTTP-date, 0 or more;
 *  undefined for none or one that does not read. */
export function retryAfterOf(said: string | null, now: number): number | undefined {
  const text = said?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text);
  // An HTTP-date names its day and month in letters; anything else (a sign, a fraction) does not read, though Date.parse
  // takes some of it.
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return undefined;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : undefined;
}

/** An answer whose status and headers arrived and whose body was cut (a dropped connection, a timeout mid-body): its
 *  `status`, the charge it states (`cost`, FAL_COST_HEADER) and the units fal says it billed (`billableUnits`,
 *  FAL_BILLABLE_UNITS_HEADER), as a whole answer's are read. */
class AnswerCut extends Error {
  constructor(cause: unknown, readonly status: number, readonly cost: number | undefined, readonly billableUnits: number | null, readonly retryAfterS?: number, readonly countUpTo?: typeof FAL_COUNT_AT_HOLD | number) {
    super(String((cause as Error)?.message ?? cause));
  }
}

/** What a gateway's answer says it charged the key for the request (FAL_COST_HEADER), in USD: a plain decimal number, 0 or
 *  more and finite. Anything else (none, empty, a word, a sign, past what a number holds) is none. */
function costOf(response: Response): number | undefined {
  const said = response.headers.get(FAL_COST_HEADER)?.trim();
  if (!said || !/^\d+(\.\d+)?([eE][-+]?\d+)?$/.test(said)) return undefined;
  const usd = Number(said);
  return Number.isFinite(usd) && usd >= 0 ? usd : undefined;
}

/** The units fal says it billed for the request (FAL_BILLABLE_UNITS_HEADER): a plain decimal number, 0 or more and finite,
 *  as costOf reads a cost. Anything else (none, empty, a word, a sign, past what a number holds) is null. */
function billableUnitsOf(response: Response): number | null {
  const said = response.headers.get(FAL_BILLABLE_UNITS_HEADER)?.trim();
  if (!said || !/^\d+(\.\d+)?([eE][-+]?\d+)?$/.test(said)) return null;
  const units = Number(said);
  return Number.isFinite(units) && units >= 0 ? units : null;
}

/** The units fal says it billed (FAL_BILLABLE_UNITS_HEADER) when it states them as digits alone: no sign, fraction or
 *  exponent ("16", never "16.0" or "1e1"). Only these lower a charge (collect); anything else is none. */
function wholeUnitsOf(response: Response): number | undefined {
  const said = response.headers.get(FAL_BILLABLE_UNITS_HEADER)?.trim();
  if (!said || !/^\d+$/.test(said)) return undefined;
  const units = Number(said);
  return Number.isSafeInteger(units) ? units : undefined;
}

/** fal's unit prices read through each gateway (liveQuote), by gateway and endpoint, each kept PRICE_TTL_MS: fal's price
 *  is the same for every run's key. A read that failed is never kept. */
const gatewayPrices = new Map<string, { unitPrice: number; unit: string; at: number }>();
/** The most prices kept: past it, the oldest is dropped. */
const GATEWAY_PRICES_MAX = 2000;
/** Forgets every price kept (tests). */
/** fal's 429s for price reads, by base and endpoint: until when (ms) no read of that endpoint's price is sent, as the
 *  answer's Retry-After asks (FAL_PRICE_LIMIT_DEFAULT_S when it names none, at most FAL_PRICE_LIMIT_MAX_S). fal's pricing
 *  API limits an account's reads, and every run's reads count against it: a job asked meanwhile is answered at once as
 *  rate-limited, and goes on as any job whose price could not be read does (sent unpriced on the model gateway). */
const priceLimits = new Map<string, number>();
/** The reads of a price under way, by base and endpoint: jobs asked together share one read, and so one 429. */
const priceReads = new Map<string, Promise<PriceAnswer>>();
type PriceAnswer = Record<string, unknown> | undefined;
/** How long a 429 with no Retry-After keeps price reads of its endpoint unsent, and the most one with a Retry-After does. */
export const FAL_PRICE_LIMIT_DEFAULT_S = 30;
/** The least a kept 429 keeps its endpoint's reads unsent, whatever its Retry-After (0, or a date past): a job asks its
 *  price more than once (at its own input, its default size, its worst case), and none of those asks reads it again. */
export const FAL_PRICE_LIMIT_MIN_S = 5;
export const FAL_PRICE_LIMIT_MAX_S = 120;
/** The longest Retry-After a price read waits out to ask once more; a longer one is not waited for. */
export const FAL_PRICE_RETRY_MAX_S = 2;

export const forgetGatewayPrices = (): void => {
  gatewayPrices.clear();
  priceLimits.clear();
  priceReads.clear();
};

/** A job's price at fal's list price for `input` (fal-price.ts falMeter, as the MCP route prices a fal job), its unit
 *  price read from fal's pricing API: direct, on the server's own fal key; on the gateway, through its pricing route
 *  (FAL_PRICING_PATH, fal's API's answer) on the run's own model key, kept PRICE_TTL_MS. Its units are read from the input
 *  (and the length of its input media, read through the job's download guard, where fal bills by that). A missing
 *  price leaves the caller to try the model's default size, a bound where enabled, then unpriced admission. */
async function liveQuote(deps: FalJobDeps, key: string, model: string, input: Record<string, unknown>, estimate = false): Promise<{ holdUsd: number; basis: string; estimateOnly: boolean; estimatedLength?: EstimatedLimits; unitUsd?: number; quotedUnits?: number; listedUsd?: number; listedUnit?: string } | { why: string; gap?: FalGap; unitUsd?: number }> {
  const signal = AbortSignal.any([AbortSignal.timeout(FAL_REQUEST_MS), ...(deps.signal ? [deps.signal] : [])]);
  const gateway = deps.route !== "direct";
  const now = deps.now ?? Date.now;
  const answered = (price: { unitPrice: number; unit: string }) => ({ structuredContent: { prices: [{ endpoint_id: model, unit_price: price.unitPrice, unit: price.unit, currency: "USD" }] } });
  // The meter's get_pricing, answered by fal's pricing API (through the gateway, or fal's own): the same body fal's MCP
  // server answers it with. None (an error, a lost or unreadable answer) is no price, asked once more by the meter and
  // never kept; a 429 is the exception (priceLimits): waited out once where short, else kept for its Retry-After.
  // A 429 is kept for its Retry-After (priceLimits) and answered `final`: the meter does not ask it again at once.
  const limited = (seconds: number) => ({ isError: true, final: true, content: [{ type: "text", text: `429: fal is rate-limiting price reads, retry after ${seconds}s` }] });
  const pricing = async (_tool: string, args: Record<string, unknown>): Promise<PriceAnswer> => {
    const endpoint = String(args.endpoint_id);
    const slot = `${gateway ? deps.base : "direct"} ${endpoint}`;
    const kept = gateway ? gatewayPrices.get(`${deps.base} ${endpoint}`) : undefined;
    if (kept && now() - kept.at < PRICE_TTL_MS) return answered(kept);
    const until = priceLimits.get(slot);
    if (until !== undefined && now() < until) return limited(Math.ceil((until - now()) / 1000));
    if (until !== undefined) priceLimits.delete(slot);
    // Jobs asked together share the read under way: one read, and one 429, for all of them.
    // A job that stops while it waits on another job's read stops waiting (no answer), and the read goes on for the rest.
    const shared = priceReads.get(slot);
    if (shared) return untilStopped(shared, signal);
    const mine = readOnce(endpoint, slot);
    priceReads.set(slot, mine);
    try {
      return await mine;
    } finally {
      if (priceReads.get(slot) === mine) priceReads.delete(slot);
    }
  };
  const readOnce = async (endpoint: string, slot: string): Promise<PriceAnswer> => {
    try {
      const at = gateway ? `${deps.base}${FAL_PRICING_PATH}` : FAL_PRICING;
      const url = `${at}?${new URLSearchParams({ endpoint_id: endpoint })}`;
      // A 429 whose body was cut is a 429 all the same: its status and Retry-After arrived.
      const askPrice = () => ask(deps, key, "GET", url).catch((error: unknown) => {
        if (error instanceof AnswerCut && error.status === 429) return { status: 429, text: "", billableUnits: null, ...(error.retryAfterS === undefined ? {} : { retryAfterS: error.retryAfterS }) };
        throw error;
      });
      let answer: Awaited<ReturnType<typeof ask>> = await askPrice();
      // A 429: asked once more after its Retry-After where that is short (FAL_PRICE_RETRY_MAX_S); a longer one, or a
      // second 429, keeps the endpoint's reads unsent for it (priceLimits).
      if (answer.status === 429) {
        const wait = answer.retryAfterS;
        if (wait !== undefined && wait <= FAL_PRICE_RETRY_MAX_S) {
          await (deps.wait ?? ((ms: number, stop?: AbortSignal) => sleep(ms, undefined, stop ? { signal: stop } : {})))(wait * 1000, signal);
          answer = await askPrice();
        }
        if (answer.status === 429) {
          const seconds = Math.max(FAL_PRICE_LIMIT_MIN_S, Math.min(FAL_PRICE_LIMIT_MAX_S, answer.retryAfterS ?? FAL_PRICE_LIMIT_DEFAULT_S));
          if (priceLimits.size >= GATEWAY_PRICES_MAX) priceLimits.delete(priceLimits.keys().next().value!);
          priceLimits.set(slot, now() + seconds * 1000);
          return limited(seconds);
        }
      }
      // Not a price: the status and the gateway's own words go with it (scrubbed of the key with the refusal), so a job
      // refused or held for it says why fal's price could not be read.
      if (answer.over) return { isError: true, content: [{ type: "text", text: `${answer.status}: an answer ${overWords}` }] };
      if (answer.status < 200 || answer.status >= 300) {
        // The key out before the clip: a key cut across the clip is a fragment scrub can't match.
        const said = clip(withoutKey(detailOf(answer.text), key).replace(/\s+/g, " ").trim(), 200);
        return { isError: true, content: [{ type: "text", text: said ? `${answer.status}: ${said}` : String(answer.status) }] };
      }
      const body = JSON.parse(answer.text) as unknown;
      const price = gateway ? priceIn(body, endpoint) : undefined;
      if (price && price.unitPrice > 0) {
        if (gatewayPrices.size >= GATEWAY_PRICES_MAX) gatewayPrices.delete(gatewayPrices.keys().next().value!);
        gatewayPrices.set(`${deps.base} ${endpoint}`, { ...price, at: now() });
      }
      return { structuredContent: body };
    } catch {
      return undefined;
    }
  };
  // A job fal bills by the length of its input media (a voice, a clip) has that media read first, through the same public
  // guard and save slots its outputs are fetched with (publicMedia, as the MCP route reads it). Only media on fal's own
  // storage is priced, at the length it plays (onlyFalMedia): a file elsewhere could be read short and fetched long by
  // fal, a header state less than it plays. With no guard the length stays unknown.
  const guard = deps.guard;
  const media = guard ? publicMedia(async () => guard, deps.slots) : undefined;
  const quote = await falMeter({ ...(media ? { media } : {}), ...(deps.lengths ? { lengths: deps.lengths } : {}), ...(deps.verifiedUnits ? { verifiedUnits: deps.verifiedUnits } : {}), onlyFalMedia: true, estimate }).quote("run_model", { endpoint_id: model, input }, pricing, signal);
  const rate = quote.unitUsd === undefined ? {} : { unitUsd: quote.unitUsd };
  if (quote.unpriceable !== undefined) return { why: scrub(quote.unpriceable, key), ...(quote.unquoted?.[0] ? { gap: quote.unquoted[0].reason } : {}), ...rate };
  return { ...rate, holdUsd: quote.holdUsd, estimateOnly: !!quote.estimates, ...(quote.estimatedLengths && quote.limits ? { estimatedLength: quote.limits } : {}), ...(quote.units === undefined || quote.estimates ? {} : { quotedUnits: quote.units }), ...(quote.units === undefined || quote.estimates || quote.listedUsd === undefined || quote.listedUnit === undefined ? {} : { listedUsd: quote.listedUsd, listedUnit: quote.listedUnit }), basis: gateway ? `${quote.basis} (fal's pricing API, read through the model gateway), on the run's own model key` : `${quote.basis} (fal's pricing API), on this server's own fal key` };
}

/** fal's exact quote of `input` for a job of `model` (liveQuote's price and the units it pins), read within
 *  FAL_UNITS_QUOTE_MS, and none past it, on any failure, for an estimate, or for a quote that pins no units. A price
 *  from a model page's table (its rate for a length read from the input, or its most for one job where the length is
 *  unread or the model's to pick) pins none, so it is no quote of the input here. An input naming no image_size that can't be
 *  priced without one is quoted at the size fal makes the model at by default (its OpenAPI, sizedByDefault), on a copy:
 *  the job is sent as it was given. */
async function unitsQuoted(deps: FalJobDeps, key: string, model: string, input: Record<string, unknown>): Promise<{ holdUsd: number; quotedUnits: number } | undefined> {
  const bound = AbortSignal.timeout(FAL_UNITS_QUOTE_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, bound]) : bound;
  const done = new AbortController();
  const late = sleep(FAL_UNITS_QUOTE_MS, undefined, { signal: done.signal }).then(() => undefined, () => undefined);
  try {
    const bounded = { ...deps, signal };
    const read = async () => {
      const quoted = await liveQuote(bounded, key, model, input);
      if (!("why" in quoted) || input.image_size !== undefined) return quoted;
      const byDefault = await sizedByDefault(bounded, model, input);
      return byDefault ? liveQuote(bounded, key, model, byDefault.input) : quoted;
    };
    const quoted = await Promise.race([read().catch(() => undefined), late]);
    if (!quoted || "why" in quoted || quoted.estimateOnly || quoted.quotedUnits === undefined) return undefined;
    return { holdUsd: quoted.holdUsd, quotedUnits: quoted.quotedUnits };
  } finally {
    done.abort();
  }
}

/** A new job's admission, fitted once before any paid call: the hold the run's cap is asked for, the basis it states,
 *  the figure a taken submit with no stated charge settles at (`settleUsd`), and the units fal's exact quote pins its
 *  input at. The hold is cap-room accounting alone: it is booked as the paid step's hold and never sent upstream.
 *  - The operator's flat entry (AGENT_FAL_PRICES), on the gateway: the larger of that price and fal's exact quote of the
 *    input (unitsQuoted, within FAL_UNITS_QUOTE_MS), so a job whose input costs more than one flat job (more images, a
 *    larger size) is held at what it costs. No quote (a failure, its bound passed, an estimate, a model page's price
 *    that pins no units): the operator's price, as before, never refused as unpriced. A submit with no stated charge
 *    settles at the operator's price, never at the larger hold.
 *  - Else fal's list price for the input (liveQuote), at fal's default size where the input names none and can't be
 *    priced without one, at its worst case where estimates are on, else unpriced (held at 0, counted by its job). A job
 *    held at a length no one read carries what its billed units are priced within (`estimatedLength`). */
async function admissionOf(deps: FalJobDeps, key: string, model: string, input: Record<string, unknown>, operator: number | undefined): Promise<{ hold: number; basis: string; settleUsd: number; sent: Record<string, unknown>; sized?: string; unpriced: boolean; gap?: FalGap; unitUsd?: number; quotedUnits?: number; listing?: { listedUsd: number; listedUnit: string }; estimatedLength?: EstimatedLimits }> {
  if (typeof operator === "number") {
    const quoted = await unitsQuoted(deps, key, model, input);
    const flat = `the operator's price for one ${model} job (${FAL_PRICES_ENV}), the model gateway's price for its route`;
    const hold = quoted && quoted.holdUsd > operator ? quoted.holdUsd : operator;
    const basis = !quoted ? `${flat} (fal's quote of this input was not read)`
      : hold > operator ? `fal's quote of this input (${money(quoted.holdUsd)}), above ${flat}`
      : `${flat}, at or above fal's quote of this input (${money(quoted.holdUsd)})`;
    return { hold, basis, settleUsd: operator, sent: input, unpriced: false, ...(quoted ? { quotedUnits: quoted.quotedUnits } : {}) };
  }
  let sent = input;
  let sized: string | undefined;
  let quoted = await liveQuote(deps, key, model, sent);
  // An unpriced job that names no image_size is quoted once more at the size fal renders it at by default, read from the
  // model's OpenAPI, and sent with that size named: the size priced is the size made. A model billed per megapixel
  // can't be priced without one, and a model's default is never assumed (they differ by model).
  if ("why" in quoted && sent.image_size === undefined) {
    const byDefault = await sizedByDefault(deps, model, sent);
    if (byDefault) {
      const again = await liveQuote(deps, key, model, byDefault.input);
      if (!("why" in again)) {
        sent = byDefault.input;
        sized = byDefault.words;
        quoted = { ...again, basis: `${again.basis}; ${byDefault.words}` };
      }
    }
  }
  // Only a job neither its own input nor fal's default size prices is held at its worst case (the most the model's
  // OpenAPI lets one job make), where the operator left estimates on: a price its input sets is never replaced by a
  // bound.
  if ("why" in quoted && deps.estimate === true) quoted = await liveQuote(deps, key, model, sent, true);
  const rate = quoted.unitUsd === undefined ? {} : { unitUsd: quoted.unitUsd };
  const size = sized === undefined ? {} : { sized };
  // Without a quote, the hold limits admission only. The gateway may still state a charge.
  if ("why" in quoted) return { hold: 0, settleUsd: 0, basis: `fal's price for this ${model} job could not be worked out here (${clip(quoted.why, 300)})`, sent, ...size, unpriced: true, ...(quoted.gap ? { gap: quoted.gap } : {}), ...rate };
  // The units the job's input is quoted at (an exact quote alone): a job charged at a known figure has it lowered once to
  // the units fal bills (collect), at the rate it was charged at.
  const exact = !quoted.estimateOnly && quoted.quotedUnits !== undefined ? { quotedUnits: quoted.quotedUnits } : {};
  // fal's listed rate and its unit, read with that quote (an exact quote alone): kept on the receipt beside the units as
  // the evidence its report is judged by (fractionalFalCost). An operator's flat entry reads no listed rate (unitsQuoted
  // returns none), so has none.
  const listing = !quoted.estimateOnly && quoted.listedUsd !== undefined && quoted.listedUnit !== undefined ? { listing: { listedUsd: quoted.listedUsd, listedUnit: quoted.listedUnit } } : {};
  // Held at a length no one read (fal-price.ts Priced.estimated): its hold is its estimate, and what its billed units are
  // priced within goes on its receipt (EstimatedLimits). An operator's flat entry is never such a hold.
  const estimated = quoted.estimatedLength ? { estimatedLength: quoted.estimatedLength } : {};
  return { hold: quoted.holdUsd, settleUsd: quoted.holdUsd, basis: quoted.basis, sent, ...size, unpriced: quoted.estimateOnly, ...rate, ...exact, ...listing, ...estimated };
}

/** A receipt is scoped to this run's ledger and model. Durable programs also bind
 *  the original step. Keep no raw provider id on a billing record. */
export function falChargeKey(model: string, id: string, step?: string): string {
  return createHash("sha256").update(JSON.stringify(["fal", model, id, step])).digest("hex");
}

function requestOf(text: string): string | undefined {
  try {
    const id = JSON.parse(text)?.request_id;
    if (typeof id === "string" && REQUEST_ID.test(id)) return id;
  } catch { /* A lost submit receipt cannot be collected by id. */ }
  return undefined;
}

/** One fal job (`args`: { model, input } to make one, { model, request_id } to collect one made before), as the tool
 *  answers it. Never throws. */
export async function falJob(args: unknown, deps: FalJobDeps): Promise<FalAnswer> {
  const given = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as { model?: unknown; input?: unknown; request_id?: unknown };
  const model = typeof given.model === "string" ? clip(given.model, 300) : "";
  // The schema requires no model, since a search names none: a call that names neither is refused in words.
  if (given.model === undefined) return inputRefusal("model_missing", { ok: false, model, refused: "refused: name a model to make a job ({ model, input }), or search fal's catalog to find one ({ search }). Nothing was sent." });
  const idIssue = falModelIdIssue(given.model);
  if (idIssue) return inputRefusal("model_id", { ok: false, model, refused: `refused: ${JSON.stringify(model)} ${idIssue}. Nothing was sent.` });
  // A session endpoint (fal-price.ts HIDDEN) makes no job, listed, priced by the operator or found: refused by name.
  const session = falHidden(model);
  if (session) return inputRefusal("model_session", { ok: false, model, refused: `refused: ${model} is ${session}. Nothing was sent.` });
  const list = listed(deps.models);
  if (!list.includes(model)) {
    // The gateway can also use a model found in the catalog. Direct, only the agent's models make jobs.
    // A job made before is collected by its request_id with no lookup: the gateway answers only for this key's own jobs,
    // and a catalog that fails then must not keep a paid result from its run.
    const collecting = given.request_id !== undefined && deps.route !== "direct" && deps.find !== undefined;
    const found = collecting ? ({ found: true } as const) : deps.route !== "direct" && deps.find ? await deps.find(model, deps.signal) : undefined;
    if (found === undefined) {
      return inputRefusal("model_not_listed", { ok: false, model, refused: list.length ? `refused: ${model} is not one of this agent's fal models: ${list.join(", ")}. Nothing was sent.` : `refused: this agent lists no fal models (its tool settings' fal.models), so ${model} is not one. Nothing was sent.` });
    }
    if ("why" in found) return { ok: false, model, refused: `refused: ${model} is not one of this agent's fal models, and ${found.why}. Search fal's catalog ({ search }) for a model this server can price. Nothing was sent.` };
  }
  if (deps.base === undefined) return { ok: false, model, refused: "refused: this server names no model gateway (AGENT_MODEL_BASE_URL) a run's key may go to, which fal runs through. Nothing was sent." };
  const key = deps.key?.();
  if (typeof key !== "string" || key.trim() === "") return { ok: false, model, refused: deps.route === "direct" ? falNoServerKey : falNoRunKey };
  const requestId = given.request_id;
  const step = deps.submitOnly?.step;
  if (step !== undefined && (deps.route === "direct" || !/^[a-f0-9]{64}$/.test(step) || requestId !== undefined)) {
    return { ok: false, model, refused: "A durable submit needs a gateway and a new step." };
  }
  if (requestId !== undefined) {
    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) return inputRefusal("request_id", { ok: false, model, refused: "refused: request_id is the id fal's answer gave a job of this run (letters, digits and dashes). Nothing was sent." });
    return collect(deps, key, model, requestId, undefined);
  }
  const input = given.input;
  if (input === null || typeof input !== "object" || Array.isArray(input)) return inputRefusal("input_shape", { ok: false, model, refused: `refused: input is an object, the model's own input as fal documents it (such as {"prompt": "..."}). Nothing was sent.` });
  // A new job only (collecting one made before submits nothing and charges nothing): on the gateway, the operator's price
  // for the model where its list names one (a list that does not read is no job); else fal's list price for its input
  // (liveQuote, below).
  if (falVideoRouter(model)) return { ok: false, model, refused: `refused: ${model} routes to a model with no price bound. Nothing was sent.` };
  const operator = deps.route === "direct" ? undefined : operatorPrice(deps.prices, model);
  if (typeof operator === "object") return { ok: false, model, refused: operator.refused };
  // Before any hold or charge: a field the model does not take is dropped by fal unread, a job missing the input it
  // needs fails at fal after it is paid for (a reference-to-video job sent image_urls, not reference_image_urls), and an
  // empty prompt a model requires is made into a job of nothing asked for.
  let sent = falSafeInput(input as Record<string, unknown>, model, deps.runId);
  const fieldIssue = await inputFieldIssue(deps, model, sent);
  if (fieldIssue) {
    const refusal = inputRefusal("input_fields", { ok: false, model, refused: fieldIssue.words });
    if (fieldIssue.emptyPrompt) EMPTY_PROMPT_REFUSALS.add(refusal);
    return refusal;
  }
  // Before any hold or charge, too: an input nested too deeply to write as JSON (a body of a few kB can nest thousands of
  // levels, in a field the pricer never reads) can't be sent to fal, so it is refused as the caller's, never thrown.
  if (sendableJson(sent, 0) === undefined) return inputRefusal("input_too_deep", { ok: false, model, refused: FAL_INPUT_TOO_DEEP });

  const ledger = carriedLedger();
  if (!ledger?.paid) return { ok: false, model, refused: unbookedRefusal(`fal ${model}`) };
  // The job's admission, fitted once before any paid call (admissionOf): its hold, the figure a taken submit with no
  // stated charge settles at, the units its input is quoted at, and, for a job held at a length no one read, what its
  // billed units are priced within (EstimatedLimits).
  const fitted = await admissionOf(deps, key, model, sent, operator);
  sent = fitted.sent;
  const { hold, basis, sized, unpriced, gap, unitUsd, quotedUnits, settleUsd, listing, estimatedLength } = fitted;
  // The submit's body, written once here, before the hold, and sent as this exact text (so none spared): written again
  // inside the paid step, a few frames deeper, an input just shallow enough to be written here could run out of stack
  // after the hold, and be booked at its hold with nothing sent.
  const body = sendableJson(sent, 0);
  if (body === undefined) return inputRefusal("input_too_deep", { ok: false, model, refused: FAL_INPUT_TOO_DEEP });
  // A missing charge remains unknown in usage. Only the cap counts the hold. An estimated job on fal's own queue is
  // charged its hold, its estimate, which its receipt lowers once to fal's bill (collect); on the model gateway, at the
  // charge the gateway states ($0 included), else at $0, as the gateway bills the run's key for it and this line is no
  // second charge. An unpriced job on the gateway, at a charge above $0 it states (a gateway states 0 for a model it
  // can't price: no price), else unknown with its receipt: the cost or units its result states are booked into it once
  // when collected, and a completed result that states no price evidence books it at $0 (unstatedOnGateway), or at the
  // gateway's limit for it where it names one. A job the
  // gateway says an amount above 0 for, beside its $0 (amountSaid), is unknown the same way, priced here or not: its cost
  // comes with its result and counts up to that amount. Where its answer names no request id (lost, cut or unread), no
  // result can say it later: it counts at that amount, the most it can cost.
  const amountSaid = (result: { countUpTo?: typeof FAL_COUNT_AT_HOLD | number }): number | undefined => (typeof result.countUpTo === "number" && result.countUpTo > 0 ? result.countUpTo : undefined);
  const takenAt = (result: { cost?: number; countUpTo?: typeof FAL_COUNT_AT_HOLD | number; text?: string }): number | null => {
    const amount = amountSaid(result);
    if (amount !== undefined) return result.text !== undefined && requestOf(result.text) !== undefined ? null : amount;
    const stated = deps.route === "direct" ? undefined : result.cost;
    if (estimatedLength) return deps.route === "direct" ? hold : stated ?? 0;
    return unpriced ? stated || null : stated ?? settleUsd;
  };
  /** What the job was held at once admitted: its price, or what the cap had left for it. */
  let heldAtUsd: number | undefined;
  /** The job's id, when its charge is unknown and it has a receipt: its final cost can be asked for by it. */
  let openId: string | undefined;
  let submitted: { status: number; text: string; over?: true; callId?: string; cost?: number; countUpTo?: typeof FAL_COUNT_AT_HOLD | number; routes: GatewayRoutes; gate?: FalGateRefusal };
  try {
    const stepped = await paidStep(
      trackOverage(ledger.paid),
      ledger.call,
      {
        name: `fal ${model}`, ...falAdmission(hold, basis, unpriced && !hold ? 1 : 0), by: FAL_TOOL, tool: FAL_TOOL,
        ...(deps.route !== "direct" ? { onModelKey: true as const } : {}),
        awaitingCharge(result, charge) {
          if (result.status < 200 || result.status >= 300 || result.over) return;
          const id = requestOf(result.text);
          if (!id) return;
          // An estimated job on fal's own queue, charged its estimate: its receipt lowers it once, to the cost fal reports or
          // its billed units priced within its limits (ReceiptLimits), never above it (ceilingUsd).
          if (estimatedLength && deps.route === "direct" && charge !== null && charge > 0) return { key: falChargeKey(model, id, step), ceilingUsd: charge, ...receiptRates(estimatedLength, unitUsd) };
          // One the gateway limits, to its hold or to an amount: its report counts at most that.
          const limitUsd = result.countUpTo === FAL_COUNT_AT_HOLD ? heldAtUsd : result.countUpTo;
          const upTo = limitUsd === undefined ? {} : { countUpToUsd: limitUsd };
          // An amount takes the place of an estimate's own limits, which would leave a cost above the estimate unread; the
          // estimate's rate for a unit stays, as its billed units are still priced by it.
          if (charge === null && deps.route !== "direct" && step === undefined) openId = id;
          if (charge === null) return { key: falChargeKey(model, id, step), ...(amountSaid(result) !== undefined ? receiptRates(undefined, unitUsd ?? estimatedLength?.unitUsd) : receiptRates(estimatedLength, unitUsd)), ...upTo };
          // Charged at a known figure for the units its input was quoted at: its receipt may lower it once, to the units
          // fal bills at the rate it was charged at, never above it (ceilingUsd). One priced by the operator's flat entry
          // whose input fal's quote did not pin in time has its units read when its result is collected here (collect's
          // `unitsOf`), so its receipt names no rate.
          if (!(charge > 0)) return;
          if (!unpriced && quotedUnits !== undefined && quotedUnits > 0) return { key: falChargeKey(model, id, step), ceilingUsd: charge, unitUsd: charge / quotedUnits, ...(listing && Number.isSafeInteger(quotedUnits) ? { ...listing, quotedUnits } : {}) };
          // Any other known charge stays as it is when the job finishes. On the model gateway its failure may lower it.
          if (!unpriced && typeof operator === "number") return { key: falChargeKey(model, id, step), ceilingUsd: charge };
          return deps.route === "direct" ? undefined : { key: falChargeKey(model, id, step), ceilingUsd: charge, failedOnly: true };
        },
      },
      // A gateway whose submit route answers 404 has none (one before it): the job is sent once more to its queue route.
      // A 404 makes no job and charges nothing, so the one paid step covers both.
      async (heldUsd: number) => {
        heldAtUsd = heldUsd;
        if (unpriced) logUnpricedFal(deps.runId, deps.route ?? "gateway", [{ model, reason: gap ?? "input_not_countable" }]);
        const suffix = step === undefined ? "" : `?media_step=${step}`;
        const answer = await ask(deps, key, "POST", `${submitOf(deps, "current")}/${model}${suffix}`, body, FAL_SUBMIT_MS);
        const legacy = step === undefined && deps.route !== "direct" && answer.status === 404;
        const result = legacy ? await ask(deps, key, "POST", `${submitOf(deps, "legacy")}/${model}`, body, FAL_SUBMIT_MS) : answer;
        const gate = deps.route === "direct" ? undefined : gateRefusal(result);
        return { ...result, routes: legacy ? "legacy" as const : "current" as const, ...(gate && { gate }) };
      },
      // Taken: what the gateway says it charged the key (FAL_COST_HEADER), else its price (direct: fal states none).
      // Refused (a 4xx: the gateway's budget or route check, or fal's own check of the input; or the gateway's pricer
      // refusing it before sending, GATEWAY_REFUSED_UNSENT, a 503 included): nothing, as a refused submit makes no job. Any
      // other 408 or 5xx, or an answer lost after it was sent: unknown, with the hold counted by the cap.
      // An answer cut mid-body after its head said the gateway took and charged the job: that charge (FAL_COST_HEADER).
      // An estimated job's lost answer: unknown on fal's own queue, as any job's; $0 on the gateway, which bills the run's
      // key for what it took.
      (outcome) => {
        const lost = estimatedLength && deps.route !== "direct" ? 0 : null;
        if ("thrown" in outcome) {
          const cut = outcome.thrown;
          return cut instanceof AnswerCut && cut.status >= 200 && cut.status < 300 && deps.route !== "direct" && cut.cost !== undefined ? takenAt(cut) : lost;
        }
        const result = outcome.result;
        if (result.gate) return GIVEN_BACK;
        if (result.status >= 200 && result.status < 300) return takenAt(result);
        return (result.status === 408 || result.status >= 500) && !(deps.route !== "direct" && refusedUnsent(result.text)) ? lost : 0;
      },
      ledger.pause,
      ledger.raises,
      ledger.refused,
    );
    if ("refused" in stepped) return { ok: false, model, refused: stepped.refused };
    submitted = stepped.result;
  } catch (error) {
    const stated = error instanceof AnswerCut && error.status >= 200 && error.status < 300 && deps.route !== "direct" ? error.cost : undefined;
    const amount = stated !== undefined && error instanceof AnswerCut ? amountSaid(error) : undefined;
    const booked = amount !== undefined ? `it counts at ${money(amount)}, the most the gateway's answer said it can cost`
      : stated !== undefined && !(unpriced && !stated) ? `it is charged ${money(stated)}, as the gateway's answer stated`
      : estimatedLength ? (deps.route === "direct" ? "its charge is unknown until fal states one" : "it is booked at $0 here, as the model gateway bills the run's key for it")
      : unpriced ? "its charge is unknown" : "it is booked at its price";
    return { ok: false, model, error: scrub(`the submit's answer was lost (${String((error as Error)?.message ?? error)}): the job may have been made, and ${booked}; it is not sent again. Call fal again only to make a new job.`, key) };
  }
  if (openId !== undefined) await deps.unpriced?.({ model, id: openId });
  if (submitted.gate) {
    return { ok: false, model, refused: scrub(notTaken(deps, key, model, submitted), key),
      gate: submitted.gate, retryable: submitted.gate === "moderation_unavailable" };
  }
  if (deps.route !== "direct" && budgetSpent(submitted.status, submitted.text)) return { ok: false, model, refused: `refused: the model gateway refused this run's model key, whose budget is spent: no job was made and nothing was charged. No other key is tried.` };
  if (step !== undefined && ((submitted.status >= 400 && submitted.status < 500 && submitted.status !== 408) ||
      (submitted.status >= 500 && refusedUnsent(submitted.text)))) {
    // The gateway's status and its error's type, never its words, so its log line says which refusal it was.
    const type = errorTypeOf(submitted.text);
    const refused: FalAnswer = { ok: false, model, refused: `The gateway refused the media submission (${submitted.status}${type ? ` ${type}` : ""}). No job was made.` };
    if (inputRejected(submitted.status, submitted.text)) return inputRefusal("input_rejected", refused, submitted.status);
    if ((submitted.status === 404 || submitted.status === 410) && notServed(submitted.text)) UNSERVED_REFUSALS.add(refused);
    return refused;
  }
  if (submitted.status < 200 || submitted.status >= 300) return { ok: false, model, error: scrub(notTaken(deps, key, model, submitted), key) };
  // The gateway sent the job and fal's answer was lost: settled above as taken (the gateway's stated charge, else the
  // hold), and never sent again. No request id came back, so there is nothing to collect.
  const charge = takenAt(submitted);
  if (deps.route !== "direct" && answerLost(submitted)) return { ok: false, model, error: `the model gateway sent this job to fal, but fal's answer was lost: the job may have run, and ${charge === null ? "its charge is unknown" : `it is charged ${money(charge)} (the price this server booked for it; ${FAL_MARGIN_WORDS})`}. Its result was lost and no request id came back to collect it by, so it is not sent again. Call fal again only to make a new job.` };
  if (submitted.over) return { ok: false, model, error: `${peer(deps)} took the job (it is charged) but its answer was ${overWords}, so no request id could be read from it to collect the job by.` };
  const id = requestOf(submitted.text);
  if (id === undefined) return { ok: false, model, error: `${peer(deps)} took the job (it is charged) but its answer named no request id to collect it by.` };
  if (deps.route === "gateway") falVoicesFor(deps.work)?.submitted(model, id);
  if (step !== undefined) {
    const pending: FalAnswer = { ok: false, pending: true, ...queuedApp(submitted.text, id), model, request_id: id, usd: charge, status: "SUBMITTED", words: "Collect this job by request_id." };
    // This submit's own job, unpriced here and stated no charge by the gateway (takenAt: unknown): its receipt is the one
    // a completed result with no price evidence books at $0 (receiptUnpriced), as is one the gateway says an amount for.
    // Not any other estimated job, whose limits price it.
    if (charge === null && (amountSaid(submitted) !== undefined || (unpriced && !estimatedLength))) UNPRICED_SUBMITS.add(pending);
    return pending;
  }
  // Priced by the operator's flat entry with no units from fal's quote before admission (it failed or ran past its
  // bound): the quote is read again for its units alone, and only once its result states the units fal billed (collect).
  // One quoted before admission has its rate on its receipt, and no second read.
  const unitsOf = typeof operator === "number" && !unpriced && quotedUnits === undefined ? async () => (await unitsQuoted(deps, key, model, sent))?.quotedUnits : undefined;
  const done = await collect(deps, key, model, id, charge ?? undefined, submitted.routes, unitsOf, estimatedLength !== undefined && deps.route === "direct");
  return sized && done.ok ? { ...done, sized } : done;
}

/** What an unknown charge on the model gateway is booked at when its completed result states no price evidence: $0, as
 *  the gateway bills the run's key for the job and this line is no second charge. Only a 200 that is the result itself:
 *  any other success (a 202), or an answer with a `status` other than "COMPLETED" (`{"status": "IN_PROGRESS"}`, a
 *  result read before it is ready; a status of any other type), is no result, and leaves it unknown for the result a
 *  later collection reads. Any sign of price evidence, read or not, leaves it to its receipt as before: a billed-units
 *  header (one that doesn't read too, `unitsSaid`, as `billableUnits` is null for it), a `billable_units` field in the
 *  result (of any value: a held receipt prices it, estimatedEntryCost), or a `usage` other than an object with no
 *  `cost`. None on fal's own queue. Only a receipt this server's unpriced submit wrote: the only unknown with
 *  no ceiling a collection with no media step can match on the gateway is an unpriced job whose submit stated no charge
 *  (takenAt). A media step's receipt (`receiptStep`) may be one a recovered submit wrote with no figure, priced or not
 *  (runner/media-job.ts recoverMediaTurn): its provenance is unknown, so it stays unknown. */
function unstatedOnGateway(deps: FalJobDeps, answered: { status: number; billableUnits: number | null; unitsSaid?: true }, result: unknown): number | undefined {
  if (deps.route === "direct" || (deps.receiptStep !== undefined && deps.receiptUnpriced !== true) || answered.status !== 200 || answered.billableUnits !== null || answered.unitsSaid) return undefined;
  return statesNoPrice(result) ? 0 : undefined;
}

/** fal's queue states of a job not yet done, as a result read's envelope may name them. */
const NOT_DONE = new Set(["IN_QUEUE", "IN_PROGRESS"]);

/** The queue state a result read names when it is not the result yet: a 202 (its envelope's state, else IN_PROGRESS,
 *  read or not: one past FAL_ANSWER_MAX_BYTES is still a 202), or a 2xx JSON object whose `status` is IN_QUEUE or
 *  IN_PROGRESS. None for anything else: a result that carries some other status is still the result (it books no $0 by
 *  itself: unstatedOnGateway). */
function resultNotReady(answered: { status: number; text: string; over?: true }): string | undefined {
  if (answered.status < 200 || answered.status >= 300) return undefined;
  if (answered.over) return answered.status === 202 ? "IN_PROGRESS" : undefined;
  let state: unknown;
  try {
    const body = JSON.parse(answered.text) as unknown;
    state = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as { status?: unknown }).status : undefined;
  } catch {
    state = undefined;
  }
  if (typeof state === "string" && NOT_DONE.has(state)) return state;
  return answered.status === 202 ? "IN_PROGRESS" : undefined;
}

/** The most of the input fields' words a refusal carries. */
const FIELDS_SHOWN_MAX = 2_000;

/** Why `input` can't make a job of `model`, by the input fields its OpenAPI states (deps.inputs): a prompt it requires
 *  given empty or only whitespace (`emptyPrompt`: fal makes a job of it anyway), a field it does not take (unless the
 *  schema lets an input carry others) or one it requires left out, in words that list its fields. None where the input
 *  fits, where no reader is wired, and where the schema can't be read: such a job is sent as before. */
async function inputFieldIssue(deps: FalJobDeps, model: string, input: Record<string, unknown>): Promise<{ words: string; emptyPrompt?: true } | undefined> {
  if (!deps.inputs) return undefined;
  const signal = AbortSignal.any([AbortSignal.timeout(FAL_REQUEST_MS), ...(deps.signal ? [deps.signal] : [])]);
  let read: FalInputFields;
  try {
    read = await deps.inputs(model, signal);
  } catch {
    return undefined;
  }
  if ("why" in read || read.fields.length === 0) return undefined;
  if (read.fields.some((field) => field.name === "prompt" && field.required) && typeof input.prompt === "string" && input.prompt.trim() === "") {
    return { words: `refused: ${model} needs a prompt (its OpenAPI on fal requires one), and the prompt is empty. Nothing was sent: call again with a prompt that says what to make.`, emptyPrompt: true };
  }
  const named = new Set(read.fields.map((field) => field.name));
  const unknown = read.open ? [] : Object.keys(input).filter((name) => !named.has(name));
  const missing = read.fields.filter((field) => field.required && (input[field.name] === undefined || input[field.name] === null)).map((field) => field.name);
  if (!unknown.length && !missing.length) return undefined;
  const list = (names: string[]) => names.map((name) => JSON.stringify(clip(name, 80))).join(", ");
  const why = [unknown.length ? `takes no input field ${list(unknown)}` : "", missing.length ? `needs ${list(missing)}, which input leaves out` : ""].filter(Boolean).join(", and ");
  const fields = read.fields.map((field) => `${field.name}${field.required ? " (required)" : ""}${field.type ? ` ${field.type}` : ""}${field.about ? `: ${field.about}` : ""}`).join("; ");
  return { words: `refused: ${model} ${why} (its OpenAPI on fal). Its input fields: ${clip(fields, FIELDS_SHOWN_MAX)}. Nothing was sent and nothing was charged: call again with input in these fields.` };
}

/** `input` with image_size named at the size fal renders `model` at by default, as its OpenAPI states it (sizeFor), and
 *  words saying so; undefined where no default is read. */
async function sizedByDefault(deps: FalJobDeps, model: string, input: Record<string, unknown>): Promise<{ input: Record<string, unknown>; words: string } | undefined> {
  const rules = deps.lengths ?? FAL_LENGTH_RULES;
  if (!rules.sizeFor) return undefined;
  const signal = AbortSignal.any([AbortSignal.timeout(FAL_REQUEST_MS), ...(deps.signal ? [deps.signal] : [])]);
  const reading = await rules.sizeFor(model, signal);
  if ("why" in reading) return undefined;
  const named = typeof reading.size === "string" ? reading.size : `${reading.size.width}x${reading.size.height}`;
  return { input: { ...input, image_size: reading.size }, words: `image_size ${named}, the size fal makes ${model} at by default (its OpenAPI), named in the job since its input named none` };
}

// A host may credit the submit after a failed result, even if the client lost the body.
function failedResultCharge(billableUnits: number | null): string {
  const units = billableUnits === 0 ? " fal reported zero billable units." : "";
  return `${units} Check the run's settled usage for the final charge.`;
}

/** Waits for job `id` of `model`, then saves its outputs: its answer. `usd`: what this call charged for it (none when it
 *  collects a job made before). `routes`: the gateway's routes its submit went by; none when it collects a job made
 *  before, whose first status read goes to the request routes and, answered 404 there, to the queue route (legacy).
 *  `estimated`: it was charged its estimate (an estimated length on fal's own queue), so its answer is always reported
 *  to its receipt, a cost stated or not, and lowered by what its receipt alone names (estimatedEntryCost): on this call,
 *  or on a later one by its request id after a pending, failed or cut read. */
async function collect(deps: FalJobDeps, key: string, model: string, id: string, usd: number | undefined, routes?: GatewayRoutes, unitsOf?: () => Promise<number | undefined>, estimated = false): Promise<FalAnswer> {
  let known = routes !== undefined || deps.route === "direct";
  const app = isQueueApp(deps.receiptApp) ? deps.receiptApp : appOf(model);
  let at = `${requestsOf(deps, routes ?? "current")}/${app}/requests/${id}`;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms: number, signal?: AbortSignal) => sleep(ms, undefined, signal ? { signal } : {}));
  const deadline = now() + (deps.deadlineMs ?? FAL_DEADLINE_MS);
  // An explicit read can race a deferred read. A temporary error on either must leave the receipt open.
  const retryReads = deps.deadlineMs === 0 || deps.checkDelivery !== undefined;
  const charged = usd === undefined ? "" : ` It is charged ${money(usd)}.`;
  // The run's own signal ended the call (a stop, a runner going down) with the job submitted: pending, at the last
  // status read, as a job past its deadline is, so it stays collectible. Nothing is booked by it.
  let state = "";
  const cut = (why: string, billableUnits?: number | null): FalAnswer => ({ ok: false, model, request_id: id, pending: true, status: clip(state || "SUBMITTED", 40), words: `${why}: call fal again with { model: "${model}", request_id: "${id}" } to collect it, at no new charge.${charged}`, ...(billableUnits === undefined ? {} : { billable_units: billableUnits }) });
  for (let poll = 0; ; poll += 1) {
    let status: { status: number; text: string; over?: true };
    try {
      status = await ask(deps, key, "GET", `${at}/status`);
    } catch (error) {
      if (deps.signal?.aborted) return cut("stopped while its status was read");
      return { ok: false, model, request_id: id, ...(retryReads ? { retryable: true } : {}), error: scrub(`its status could not be read (${String((error as Error)?.message ?? error)}): call fal again with { model, request_id: "${id}" } to collect it, at no new charge.${charged}`, key) };
    }
    if (!known && status.status === 404) {
      // A gateway with no request routes: the job is read on its queue route (legacy), once.
      known = true;
      at = `${requestsOf(deps, "legacy")}/${app}/requests/${id}`;
      continue;
    }
    known = true;
    if (status.status < 200 || status.status >= 300 || status.over) return { ok: false, model, request_id: id, ...(retryReads && temporaryRead(status.status) ? { retryable: true } : {}), error: scrub(`its status read ${status.status}: ${status.over ? `an answer ${overWords}` : detailOf(status.text)}.${charged}`, key) };
    try {
      state = String((JSON.parse(status.text) as { status?: unknown }).status ?? "");
    } catch {
      state = "";
    }
    if (state === "COMPLETED") break;
    if (now() >= deadline) return { ok: false, model, request_id: id, pending: true, status: clip(state || "unknown", 40), words: `still running after ${Math.round((deps.deadlineMs ?? FAL_DEADLINE_MS) / 1000)} s: call fal again with { model: "${model}", request_id: "${id}" } to collect it, at no new charge.${charged}` };
    try {
      await wait(POLL_MS[Math.min(poll, POLL_MS.length - 1)]!, deps.signal);
    } catch {
      return cut("stopped while it waited");
    }
  }
  let answered: { status: number; text: string; over?: true; billableUnits: number | null; unitsSaid?: true; wholeUnits?: number; fractionUnits?: string; countUpTo?: typeof FAL_COUNT_AT_HOLD | number; costsNow?: number };
  try {
    answered = await ask(deps, key, "GET", at, undefined, FAL_REQUEST_MS, deps.route !== "direct");
  } catch (error) {
    if (deps.signal?.aborted) return cut("stopped while its result was read", error instanceof AnswerCut ? error.billableUnits : undefined);
    // On the model gateway, a result read whose 202 head arrived and whose body was cut is still a 202: not its result
    // yet, with no envelope to read (resultNotReady below). Any other cut or lost read fails, to be read again.
    if (deps.route === "direct" || !(error instanceof AnswerCut) || error.status !== 202) {
      // A result whose head arrived and whose body was cut still says fal's units for the job; one with no answer says none.
      const billable_units = error instanceof AnswerCut ? error.billableUnits : null;
      const charge = error instanceof AnswerCut && (error.status < 200 || error.status >= 300)
        ? failedResultCharge(billable_units) : charged;
      return { ok: false, model, request_id: id, ...(retryReads ? { retryable: true } : {}), billable_units, error: scrub(`its result could not be read (${String((error as Error)?.message ?? error)}): call fal again with { model, request_id: "${id}" } to collect it, at no new charge.${charge}`, key) };
    }
    answered = { status: 202, text: "", billableUnits: null };
  }
  // On the model gateway, a result read that answers 202, or a queue envelope still in queue or in progress, after a
  // COMPLETED status: not its result yet. Pending, so the job stays collectible (a delivery keeps it, a media step
  // parks) and its receipt stays open for the result a later read finds.
  const notReady = deps.route === "direct" ? undefined : resultNotReady(answered);
  if (notReady) return { ok: false, model, request_id: id, pending: true, status: notReady, words: `its result is not ready yet (${notReady}): call fal again with { model: "${model}", request_id: "${id}" } to collect it, at no new charge.${charged}` };
  // fal's units for the job, as its result's answer states them: on the answer whether it reads or not.
  const billable_units = answered.billableUnits;
  if (answered.status < 200 || answered.status >= 300) {
    const detail = answered.over ? `an answer ${overWords}` : detailOf(answered.text);
    const failed: FalAnswer = {
      ok: false, model, request_id: id, billable_units,
      ...(retryReads && temporaryRead(answered.status) ? { retryable: true } : {}),
      error: scrub(`${RESULT_ANSWERED}${answered.status} for its result: ${detail}.${failedResultCharge(billable_units)}`, key),
    };
    if (answered.status === 422 && !answered.over && contentPolicyRefusal(answered.text)) CONTENT_POLICY_RESULTS.add(failed);
    const costsNow = temporaryRead(answered.status) ? undefined : answered.costsNow;
    if (costsNow !== undefined) {
      // The most the job counts at is its charge, so a figure at or above it changes nothing. The answer is the failure
      // whether or not this is written: a booking that stays only counts more than the job cost.
      await Promise.resolve(paidLedger()?.amend?.(falChargeKey(model, id, deps.receiptStep), (_unitUsd, _receipt, ceilingUsd) => (ceilingUsd === undefined ? undefined : Math.min(costsNow, ceilingUsd))))
        .catch((error: unknown) => deps.log?.(`the booking of failed fal job ${id} stays as it was (${clip(scrub(String((error as Error)?.message ?? error), key), 200)})`));
    }
    return failed;
  }
  if (answered.over) return { ok: false, model, request_id: id, billable_units, error: `its result is ${overWords}: the job is made and its outputs stay at fal, but this tool cannot read which they are.${charged}` };
  let result: unknown;
  try {
    result = JSON.parse(answered.text);
  } catch {
    return { ok: false, model, request_id: id, billable_units, error: `its result is not JSON.${charged}` };
  }
  // An unknown submission with this receipt is booked by its report; one charged at a known figure with a priced
  // receipt (its ceiling, that charge) is lowered by it once at most, to the units fal billed at the rate it was charged
  // at. A result GET's response-cost is the read itself and has no bearing on what the job cost.
  // A job priced by the operator's flat entry (`unitsOf`) has the units its input is quoted at read now, once fal states
  // the whole units it billed: its rate is the charge over them. None read (a failure, FAL_UNITS_QUOTE_MS passed): it stays.
  // Units lower a known charge only as a 200 states them, in digits alone (wholeUnitsOf): any other success, or units
  // with a sign, fraction or exponent, leave it.
  // A fraction of a unit (FAL_FRACTION_ENDPOINT's 0.034) lowers it only by the evidence its receipt kept from its submit
  // (fractionalFalCost): never by a price or units read here, so an operator's flat entry, with none, keeps its charge.
  const whole = answered.status === 200 ? answered.wholeUnits : undefined;
  const fraction = answered.status === 200 ? answered.fractionUnits : undefined;
  const billed = whole !== undefined && whole >= 1;
  const quoted = usd !== undefined && billed && unitsOf ? await unitsOf() : undefined;
  // An estimated job's receipt names its limits (ReceiptLimits): its reported cost, at most the estimate it was charged;
  // else the length its output states at the rate it was held at (its LengthBook); else its billed units priced within
  // them, lower its charge; nothing else does. Read before any fractional-units
  // judgment, which a priced receipt's evidence alone takes.
  const report = (unitUsd?: number, _receipt?: string, ceilingUsd?: number, evidence?: ChargeEvidence, limits?: ReceiptLimits) => {
    if (limits?.limitUsd !== undefined || limits?.unitLimit !== undefined) return estimatedEntryCost({ status: "completed", result, billable_units }, unitUsd, limits, (why) => logEstimateKept(deps.runId, deps.route ?? "gateway", why));
    if (ceilingUsd === undefined) return reportedFalCost(result, billable_units, unitUsd);
    const judged = fractionalFalCost(model, fraction, ceilingUsd, evidence);
    if (judged && "kept" in judged) logFalFractionKept(deps.runId, deps.route ?? "gateway", judged.kept);
    if (judged) return "usd" in judged ? judged.usd : undefined;
    return deliveredFalCost(whole, unitUsd ?? (quoted !== undefined && quoted > 0 ? ceilingUsd / quoted : undefined), ceilingUsd);
  };
  // A collection by its id alone holds no quote: a length its output states is reported too, for a receipt whose
  // LengthBook prices it (an estimated job's); any other receipt prices nothing from a length.
  const lengthSaid = usd === undefined && unitsAfter("seconds", result) !== undefined;
  // An unknown charge on the model gateway whose result states no price evidence at all is booked at $0 (unstatedOnGateway),
  // or, where the gateway limits it (countUpToUsd), at that limit: the gateway says the job can still cost that much;
  // its receipt is still the one that takes it, and a collection that matches no unknown receipt books nothing.
  let kind: FalCounted | undefined;
  const booked = (...asked: Parameters<typeof report>): ReportedPrice | undefined => {
    const [, , ceilingUsd, , limits] = asked;
    if (limits?.failedOnly) return undefined;
    const unstated = ceilingUsd === undefined && limits?.unitLimit === undefined ? unstatedOnGateway(deps, answered, result) : undefined;
    // An amount the gateway says beside the result lowers the one it said at submit, which the receipt keeps.
    const now = answered.countUpTo;
    const upTo = typeof now === "number" ? { ...limits, countUpToUsd: Math.min(now, limits?.countUpToUsd ?? now) } : limits;
    const most = upTo?.countUpToUsd === undefined ? undefined : { usd: upTo.countUpToUsd, countedUpTo: true as const };
    kind = ceilingUsd === undefined ? "counted_up_to" : undefined;
    if (unstated !== undefined) {
      if (most === undefined) kind = "unstated";
      return most ?? unstated;
    }
    const cost = report(...asked);
    // A finished result whose cost or billed units can't be priced (no rate, a fraction, a figure that can't be read): the
    // job counts at the amount, the most the gateway charges for it. Any other answer leaves it for a later collection.
    if (cost === undefined) return ceilingUsd === undefined && answered.status === 200 && finishedResult(result) ? most : undefined;
    if (ceilingUsd === undefined) kind = "reckoned";
    return countedReport(cost, upTo);
  };
  if (usd === undefined ? billable_units !== null || answered.unitsSaid || lengthSaid || booked() !== undefined : billed || estimated || (fraction !== undefined && model === FAL_FRACTION_ENDPOINT)) {
    const amended = await paidLedger()?.amend?.(falChargeKey(model, id, deps.receiptStep), booked);
    if (amended !== undefined && kind !== undefined) logFalCounted(deps.runId, deps.route ?? "gateway", kind, amended);
    if (usd === undefined || amended !== undefined) usd = amended;
  }
  const files: FalSaved[] = [];
  const unsaved: { url: string; refused?: string; error?: string }[] = [];
  // Each output's path is the job's whole id and its place among the outputs: the same on each collection of the job, and
  // no other job's. A file there is one an earlier collection saved (web_save writes a file whole, never in part): kept.
  const stem = `fal-${id}`;
  for (const [n, file] of filesOf(result).entries()) {
    try {
      const extension = extensionFor(file);
      if (!SAVED_EXTENSIONS.has(extension)) {
        unsaved.push({ url: clip(file.url, URL_SHOWN_MAX), refused: `not saved: fal says it is ${file.content_type ? clip(file.content_type, 80) : `a .${extension} file`}, and fal saves only ${SAVED_OUTPUTS}` });
        continue;
      }
      // Media with a recognized signature save under that type's extension, whatever fal or its file host declared
      // (webSave bySignature): an earlier collection's file may hold any of those extensions, the declared one looked at first.
      const named = `${MEDIA_DIR}/${stem}-${n + 1}`;
      const kept = await keptOutput(deps.work, named, extension);
      if (kept) {
        const { path, before } = kept;
        files.push({ path, bytes: before.size, content_type: clip(typeOf(path) ?? file.content_type ?? "application/octet-stream", TYPE_SHOWN_MAX), url: clip(file.url, URL_SHOWN_MAX), kept: true });
        continue;
      }
      await deps.checkDelivery?.();
      // Kept files, direct jobs, redirects and arbitrary public links supply no device voice.
      const voices = deps.route === "gateway" && voiceOutput(result, file.url) ? falVoicesFor(deps.work) : undefined;
      const name = `${stem}-${n + 1}.${extension}`;
      const saved = await webSave({ url: file.url, path: `${MEDIA_DIR}/${name}` }, deps.work, {
        ...deps.guard, ...(deps.checkDelivery ? { beforeWrite: deps.checkDelivery } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}), ...(deps.slots ? { slots: deps.slots } : {}),
        bySignature: SAVED_EXTENSIONS,
        ...(voices ? { onSaved: (url, type, bytes) => {
          if (url === file.url && type === "audio/wav" && !deps.signal?.aborted) voices.saved(model, id, `${stem}-${n + 1}.wav`, bytes);
        } } : {}),
      });
      if (saved.ok && saved.overruled) deps.log?.(`fal output ${n + 1} of request ${id} saved as ${saved.content_type} by its bytes: fal declared ${clip(file.content_type ?? "none", 80)}, the path said ${saved.overruled.path}, its host said ${clip(saved.overruled.host, 80)}`);
      if (saved.ok) files.push({ path: saved.path, bytes: saved.bytes, content_type: clip(saved.content_type, TYPE_SHOWN_MAX), ...(saved.duration_s === undefined ? {} : { duration_s: saved.duration_s }), url: clip(saved.url, URL_SHOWN_MAX) });
      else unsaved.push({ url: clip(file.url, URL_SHOWN_MAX), ...("refused" in saved ? { refused: clip(saved.refused, WORDS_SHOWN_MAX) } : { error: clip(saved.error, WORDS_SHOWN_MAX) }) });
    } catch (error) {
      // One output that cannot be saved never costs the answer its job's id or the outputs saved before it.
      unsaved.push({ url: clip(file.url, URL_SHOWN_MAX), error: clip(`not saved: ${String((error as Error)?.message ?? error)}`, WORDS_SHOWN_MAX) });
    }
  }
  return { ok: true, model, request_id: id, billable_units, ...(usd === undefined ? {} : { usd }), files, ...(unsaved.length ? { unsaved } : {}), result: shown(result) };
}

/** An answer as the model reads it. */
export const falText = (answer: FalAnswer): string => JSON.stringify(answer);

/** The status fal answered a job's result read with, when that is why `answer` failed: read off the head of the words
 *  this file wrote, never off fal's own text after it. */
export function falResultStatus(answer: FalAnswer): number | undefined {
  if (answer.ok || !("error" in answer) || !answer.error.startsWith(RESULT_ANSWERED)) return undefined;
  const status = /^(\d{3}) for its result: /.exec(answer.error.slice(RESULT_ANSWERED.length))?.[1];
  return status === undefined ? undefined : Number(status);
}

/** The failed result reads that are the provider's content policy refusing the job's input: a 422 whose detail has an
 *  entry of type content_policy_violation. Kept beside the answer, never on it, so the answer reads as before. */
const CONTENT_POLICY_RESULTS = new WeakSet<FalAnswer>();

/** Whether fal's 422 `text` names its content policy: by an entry's type alone, never its words, which can quote the input. */
function contentPolicyRefusal(text: string): boolean {
  try {
    const { detail } = JSON.parse(text) as { detail?: unknown };
    return Array.isArray(detail) && detail.some((one) => (one as { type?: unknown } | null)?.type === "content_policy_violation");
  } catch {
    return false;
  }
}

/** Whether `answer` is a job's result refused by the provider's content policy (CONTENT_POLICY_RESULTS). */
export function refusedByContentPolicy(answer: FalAnswer): boolean {
  return CONTENT_POLICY_RESULTS.has(answer);
}

/** One page of the server's fal model listing for a query (falModelOptions on its own config): fal's catalog less every
 *  model serve can't price, each with the operator's price of one job where its list names one. */
export type FalSearch = (params: URLSearchParams, signal?: AbortSignal) => Promise<{ models: readonly unknown[]; next_cursor?: string; note?: string }>;

/** What a search of fal's catalog answers the model: the models found, `next_cursor` where more follow, `note` where fal's
 *  catalog said something; or a refusal or an error in words. Nothing is made and nothing is charged. */
export type FalSearchAnswer =
  | { ok: true; search: string; models: readonly unknown[]; next_cursor?: string; note?: string }
  | { ok: false; search: string; refused: string }
  | { ok: false; search: string; error: string };

/** The most characters of a search's text kept in its answer. */
const SEARCH_SHOWN_MAX = 100;

/** Whether a call of the fal tool is a search of fal's catalog (falSearch): it names `search`, or, with no model, a
 *  category or a cursor. */
export function isFalSearch(args: unknown): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  return "search" in args || (!("model" in args) && ("category" in args || "cursor" in args));
}

/** A search of fal's catalog by the fal tool: `{ search, category?, cursor? }`, read as GET /settings/fal/models reads its
 *  q, category and cursor, on this server's own listing (`search`). It needs no model of the agent's and makes no job:
 *  nothing is sent to fal's queue or the gateway, and nothing is charged. */
export async function falSearch(args: unknown, search: FalSearch | undefined, signal?: AbortSignal): Promise<FalSearchAnswer> {
  const given = args as Record<string, unknown>;
  const text = typeof given.search === "string" ? given.search : "";
  const shown = clip(text, SEARCH_SHOWN_MAX);
  if ("model" in given || "input" in given || "request_id" in given) {
    return { ok: false, search: shown, refused: "refused: a search names search, category and cursor alone; make a job with { model, input } in a call of its own. Nothing was searched." };
  }
  const named: [string, unknown][] = [["search", given.search], ["category", given.category], ["cursor", given.cursor]];
  const wrong = named.filter(([, value]) => value !== undefined && typeof value !== "string").map(([name]) => name);
  if (wrong.length) return { ok: false, search: shown, refused: `refused: ${wrong.join(" and ")} ${wrong.length === 1 ? "is" : "are"} text. Nothing was searched.` };
  if (!search) return { ok: false, search: shown, refused: "refused: this server lists no fal models to search. Nothing was searched." };
  const params = new URLSearchParams();
  if (text.trim()) params.set("q", text);
  if (typeof given.category === "string" && given.category) params.set("category", given.category);
  if (typeof given.cursor === "string" && given.cursor) params.set("cursor", given.cursor);
  try {
    const page = await search(params, signal);
    return { ok: true, search: shown, models: page.models, ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}), ...(page.note ? { note: page.note } : {}) };
  } catch (error) {
    if (error instanceof ApiError && error.code === "input_invalid") {
      const fields = (error.extra as { fields?: { message?: string }[] }).fields ?? [];
      const words = fields.map((field) => field.message).filter(Boolean).join("; ") || error.message;
      return { ok: false, search: shown, refused: `refused: ${words.replace(/\bq\b/g, "search")}. Nothing was searched.` };
    }
    return { ok: false, search: shown, error: clip(String((error as Error)?.message ?? error), WORDS_SHOWN_MAX) };
  }
}

/** What the tool tells the model: the agent's models, on the server's `route` to fal, each with the operator's price of one
 *  job on the gateway where its list (`prices`) names one, else priced at fal's price for its input. */
export function falDescription(models: FalJobDeps["models"], route: FalRoute = "gateway", prices?: FalJobDeps["prices"], onlyListed = false, estimate = false): string {
  const list = listed(models);
  // Held to its own models (only_listed), a gateway tool makes jobs as a direct one does: on the listed models alone.
  const held = route === "direct" || onlyListed;
  const priceOf = (id: string): string => {
    if (route === "direct") return id;
    const usd = operatorPrice(prices, id);
    return typeof usd === "number" ? `${id} (${money(usd)})` : usd ? `${id} (no price on this server: refused)` : `${id} (fal's price for its input)`;
  };
  const names = list.length ? list.map(priceOf).join(", ") : held ? "none: this agent lists no fal models, so every call is refused" : "none listed: search fal's catalog for a model to use";
  const how = route === "direct"
    ? "on fal.ai with this server's own fal key: it is priced at fal's list price for its input and counts toward the run's spend as a tool's, so name what fal bills it by in input (image_size and num_images, a duration, ...), and give a job billed by its media's length media on fal.media (a file fal made): a job without a quote records an unknown cost here and fal bills the server's key"
    : `through this server's model gateway, on the run's own model key: its price is charged to the run like a model request, at fal's price for its input unless the model's price of one job is named below, so name what fal bills it by in input (image_size and num_images, a duration, ...), and give a job billed by its media's length media on fal.media (a file fal made): ${estimate ? "a job whose units can't be read from its input is held and charged at its worst case, fal's price for the most the model's own input schema lets one job make (its longest duration, its most outputs, its largest size), and its usd says so: name the duration, count and size to pay for what you ask for; a job whose price can't be worked out at all (no schema bounds it, or fal's price could not be read) is still sent: it holds up to ${money(FAL_UNPRICED_HOLD_USD)} on the run while it runs and is charged what the gateway states for it, which its usd says" : "a job without a quote runs at the gateway's stated charge, or with cost unknown if none"}`;
  const heading = route === "direct" ? "Models (each job is priced at fal's price for its own input)" : "Models, with the price of one job where this server's operator names one";
  return `Make one fal job (an image, a video, audio) ${how}. { model, input } submits it, waits for it and saves each output file into the run's folder under ${MEDIA_DIR}/ (the run's Files offer model and motion files as downloads): { ok: true, request_id, usd, files: [{ path, bytes, content_type, duration_s?, url }], result } (${falUsdWords(route)}; result: fal's answer). input is the model's own input as fal documents it, and its field names differ by model (one takes image_url, another image_urls, a reference-to-video model reference_image_urls): a job naming a field the model's OpenAPI does not have, or leaving out one it requires, is refused unsent, at no charge, with the model's fields listed; give input files as public URLs. A job still running after ${FAL_DEADLINE_MS / 60_000} minutes answers { ok: false, pending: true, request_id }: call again with { model, request_id } to collect it at no new charge. A refusal ({ ok: false, refused }) sent nothing and charged nothing. To find a model (a newer one, or one the user names), call { search: "<words>" }, with category (such as text-to-image) and cursor (an answer's next_cursor) where you need them: it lists fal's models this server can price, with no job and no charge. Search before telling the user a model is not available; ${held ? "a model found makes a job only once this agent's fal models name it" : "any model a search finds makes a job, priced as the ones below are"}. ${heading}: ${names}.${onlyListed && route !== "direct" ? " This agent's fal tool makes jobs on only these models." : ""}`;
}

/** The fal tool on `deps` (falJob), each call's signal its own. */
export function falTool(deps: () => Promise<Omit<FalJobDeps, "signal">> | Omit<FalJobDeps, "signal">, models: FalJobDeps["models"], route: FalRoute = "gateway", prices?: FalJobDeps["prices"], search?: FalSearch, onlyListed = false, estimate = false, delivery?: import("./runner/fal-delivery.js").FalDelivery): ToolRegistration<TSchema, JsonValue> {
  delivery?.bind(deps, falJob);
  return defineTool({
    name: FAL_TOOL,
    description: falDescription(models, route, prices, onlyListed, estimate),
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        model: { type: "string", description: `The fal model id: one this tool lists${route === "gateway" && !onlyListed ? ", or on the model gateway one a search found" : ""}, e.g. fal-ai/flux/schnell. Required to make or collect a job.` },
        input: { type: "object", description: "The model's input as fal documents it, e.g. {\"prompt\": \"...\"}. Required to make a job." },
        request_id: { type: "string", description: "To collect a job this run made before (an answer's request_id): no new job, no new charge. Leave out to make one." },
        search: { type: "string", description: `Words to search fal's catalog for (a model's name or id), in place of model: lists the models this server can price, with no job and no charge${route === "gateway" && !onlyListed ? "" : " (a job is made only on a model this tool lists)"}. Empty lists them all.` },
        category: { type: "string", description: "With search: one fal category, such as text-to-image, image-to-video or text-to-speech." },
        cursor: { type: "string", description: "With search: an earlier search answer's next_cursor, for the page after it." },
      },
    } as unknown as TSchema,
    // A submit is a charge: a call a crash cut off is answered interrupted, never sent again.
    replay: "unsafe",
    execute: async (args, _api, context) => {
      if (isFalSearch(args)) {
        const found = await falSearch(args, search, context?.abortSignal);
        return forModel(JSON.stringify(found), { details: found as unknown as JsonValue });
      }
      const options = { ...(await deps()), ...(context?.abortSignal ? { signal: context.abortSignal } : {}) };
      const answer = delivery ? await delivery.execute(args, options, falJob, _api.callId) : await falJob(args, options);
      return forModel(falText(answer), { details: answer as unknown as JsonValue });
    },
  });
}

/** The line a server says at its start where its fal jobs go through the model gateway and its operator's price list
 *  (AGENT_FAL_PRICES) is set but does not read: every fal job is then refused unsent, so a broken config is loud, never
 *  silent. Undefined where fal does not run on the gateway, or the list reads, or none is set (each job is then priced at
 *  fal's price for its input). */
export function falStartWords(env: NodeJS.ProcessEnv): { line: string; level: "warn" } | undefined {
  if (falRouteOf(env)?.route !== "gateway") return undefined;
  const prices = falOperatorPrices(env);
  if (!prices || "prices" in prices) return undefined;
  return { line: `fal: the operator's prices do not read (${prices.issue}); every fal job on the model gateway is refused unsent until ${FAL_PRICES_ENV} reads or is removed`, level: "warn" };
}

/** A save's warnings on an agent's fal models (`toolSettings`, its definition's tool_settings), on a server whose `env`
 *  reaches fal as falRouteOf says: only_listed with no models listed on an agent that grants fal (`tools`; every agent
 *  where they are not given), which makes no job; prices written beside the ids
 *  (the shape before), which are not used; and, on the gateway, an operator price list (AGENT_FAL_PRICES) that does not
 *  read, which refuses every job unsent. Never a refusal: the save keeps the models as written. */
export function falSaveWarnings(toolSettings: unknown, env: NodeJS.ProcessEnv, tools?: readonly string[]): InputIssue[] {
  const fal = (toolSettings as { fal?: { models?: unknown; only_listed?: unknown } } | undefined)?.fal;
  const given = fal?.models;
  const models = falModelsOf(given);
  // only_listed with no models, on an agent that grants fal (`tools`, where the caller knows them): the fal tool makes no
  // job at all, and an export of the agent is blocked (agent-package.ts).
  if (!models && fal?.only_listed === true && (tools === undefined || tools.includes(FAL_TOOL))) {
    const held = `definition.tool_settings.${FAL_TOOL}.only_listed`;
    return [{ field: held, reason: "not_an_option", message: `${held} holds the fal tool to its listed models, and it lists none (definition.tool_settings.${FAL_TOOL}.models): every fal job is refused unsent, and the agent's package can't be exported while it grants fal. List the models, or leave only_listed out.` }];
  }
  if (!models) return [];
  const field = `definition.tool_settings.${FAL_TOOL}.models`;
  const warnings: InputIssue[] = [];
  const route = falRouteOf(env)?.route;
  if (falModelsPriced(given)) {
    const priced = route === "direct" ? "fal's list price for its input (this server's own fal key)" : `the operator's price for its model where it names one (${FAL_PRICES_ENV}, this server's config), else fal's list price for its input`;
    warnings.push({ field, reason: "not_an_option", message: `${field} names fal models as a list of ids, such as ["fal-ai/flux/schnell"]: the prices written beside them are not used, and each job is held and booked at ${priced}. The {id: price} shape is read for its ids for one more release: write the list of ids.` });
  }
  if (route !== "gateway") return warnings;
  const prices = falOperatorPrices(env);
  if (prices && "issue" in prices) warnings.push({ field, reason: "not_set_up", message: `${models.join(", ")}: this server's fal price list does not read (${prices.issue}), so the fal tool refuses ${models.length === 1 ? "its jobs" : "their jobs"} unsent.` });
  return warnings;
}

/** The fal tool as a run's host binds it: the gateway at AGENT_MODEL_BASE_URL in `env`, the run's own model key the claim
 *  laid there (claim-secrets.ts layGatewayRunKey), the agent's models (its tool settings' fal.models, ids alone), the
 *  operator's prices on the gateway where it sets them (AGENT_FAL_PRICES in `env`), the run's
 *  Workspace and web_save's guard and slots for the outputs. */
export function falToolOf(host: { falDelivery?: import("./runner/fal-delivery.js").FalDelivery; falWorkspace?: () => Promise<string | undefined>; env: NodeJS.ProcessEnv; where?: { ref: { id: string } }; toolSettings?: unknown; saveSlots?: SaveSlots }, work: () => Workspace, guard: () => Promise<Omit<PublicFetchOptions, "maxBytes" | "signal">>): ToolRegistration<TSchema, JsonValue> {
  const settings = (host.toolSettings as { fal?: { models?: unknown; only_listed?: unknown } } | undefined)?.fal;
  const models = falModelsOf(settings?.models);
  // only_listed: the agent's own models alone make jobs, on the gateway too (no catalog lookup of another model), so a
  // package that promises its runs one cheap model keeps that promise on a hosted server.
  const onlyListed = settings?.only_listed === true;
  // A server that names no gateway and holds no fal key binds the gateway's route, whose every job is refused unsent.
  const { route, base, key } = falRouteOf(host.env) ?? { route: "gateway" as const, base: undefined, key: undefined };
  // The operator's prices, read where the server is configured: never from the agent (its settings name ids alone).
  const prices = route === "gateway" ? falOperatorPrices(host.env) : undefined;
  // A search reads the server's own listing (fal-catalog.ts, loaded at the first search): fal's public catalog, no key.
  const search: FalSearch = async (params, signal) => {
    const { falModelOptions } = await import("./fal-catalog.js");
    return falModelOptions(params, host.env, signal ? { signal } : {});
  };
  // A job serve can't price from its input is held at its worst case unless the operator turned estimates off.
  const estimate = falEstimating(host.env);
  const find = route === "gateway" && !onlyListed ? falFind : undefined;
  // Each job's input is checked against its model's input fields, read from the OpenAPI the pricer reads and kept with it.
  const inputs = (model: string, signal: AbortSignal) => FAL_LENGTH_RULES.inputFor!(model, signal);
  return falTool(async () => ({ workspace: await host.falWorkspace?.(), runId: host.where?.ref.id, route, base, key, models, prices, work: work(), guard: await guard(), estimate, inputs, ...(find ? { find } : {}), ...(host.saveSlots ? { slots: host.saveSlots } : {}) }), models, route, prices, search, onlyListed, estimate, host.falDelivery);
}

/** Catalog membership is independent of whether a job's price can be estimated. */
export async function falFind(model: string, signal?: AbortSignal): Promise<{ found: true } | { why: string }> {
  // A session endpoint (fal-price.ts HIDDEN) is never found, estimates on or off, and no catalog is read for it.
  const session = falHidden(model);
  if (session) return { why: `it is ${session}` };
  const { falCatalogModel } = await import("./fal-catalog.js");
  let entry: Awaited<ReturnType<typeof falCatalogModel>>;
  try {
    entry = await falCatalogModel(model, signal ? { signal } : {});
  } catch (error) {
    return { why: `fal's catalog could not be read to look it up (${clip(String((error as Error)?.message ?? error), 200)})` };
  }
  if (!entry) return { why: "fal's catalog has no such model" };
  return { found: true };
}
