// fal on the model gateway: a built-in tool that makes one fal job (an image, a video, audio) through the model gateway at
// AGENT_MODEL_BASE_URL on the run's own model key (model_key), the way the run's model requests go. The gateway holds the
// only fal key, prices the job on the key at its route's price (LiteLLM's pass-through `cost_per_request`), and bills the
// key for it beside the run's model requests; this server holds no fal key and sends none.
//
// One call: the model's own route takes the submit (POST <gateway>/fal-queue/<model>, the input as given), its app's
// request routes answer its status and its result (GET <gateway>/fal-queue/<app>/requests/<id>/status, then
// .../requests/<id>, the app being the model's first two segments, as fal's queue serves them), built here from the model
// and the request id, never from the URLs fal's answer names. Each output file the result names is saved into the run's
// folder under media/ through web_save's public-host guard and its one write (web-save.ts webSave): fal's file host is
// public, and the key never goes there. A job still running at the deadline answers its request id, and a call that names
// it collects the job with no new submit and no new charge.
//
// With no model gateway named, a self-hosted server runs the same job straight on fal's queue (FAL_QUEUE_DIRECT, the
// same model, app and request routes) on its own fal key (FAL_KEY_ENV), as fal names it (`Key`): its own account, as with
// any provider. That job is an ordinary paid tool step, never marked as on the run's model key, so `tools_usd` counts it.
// No gateway's budget stands behind it, so it is held and booked at fal's list price for its own input (directQuote:
// fal-price.ts falMeter, the price the MCP route holds a fal job at, its unit price read from fal's pricing API on the
// server's key), never at one flat price per job: a job its input asks more of (more images, a larger size, a longer
// video) is held at what fal bills for it, and one whose price can't be worked out from its input is refused unsent.
// A server that names a gateway never reads that key (falRouteOf): a hosted server never falls back to it.
//
// The models are the agent's own (definition.tool_settings.fal.models, fal-gateway-models.ts): the ids its tool may make
// a job on, a model not listed refused unsent. Their prices never are: on the gateway, each job is held at the operator's
// price for its model (AGENT_FAL_PRICES, the server's config, falOperatorPrices), so the run's cap holds what the gateway
// charges, and a model the operator lists no price for is refused unsent; direct, at fal's list price for its input. A
// price an agent writes beside an id (the shape before, {id: price}) is read as its id alone. Each id is checked so it reaches its own route alone
// (falModelIdIssue): no `%`, no dot or empty segment, no query, no trailing slash.
//
// Booked once: the submit is a paid step on the run's one ledger (paid-calls.ts paidStep), admitted at the model's price
// before it is sent (refused unsent in the cap's words where the cap does not hold it), settled when the submit answers
// (its price when the gateway took it, nothing when it refused it, its hold when its answer was lost: it is never sent
// again), and marked as sent on the run's own model key (`onModelKey`): its usage line says so and `tools_usd` leaves it
// out (run-usage.ts withoutModelKeyed), as the gateway bills the key for it.
import { setTimeout as sleep } from "node:timers/promises";
import { extname } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { TSchema } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { PublicFetchOptions } from "@parcha/pi-browser";
import { clip, URL_MAX } from "@parcha/agentrun-web/server";
import { extensionOf, typeOf } from "./file-types.js";
import { FAL_PRICES_ENV, FAL_TOOL, falModelIdIssue, falModelsOf, falModelsPriced, falOperatorPrices } from "./fal-gateway-models.js";
import type { InputIssue } from "./errors.js";
import { falMeter, publicMedia } from "./fal-price.js";
import { type GatewayRunKeyReader, gatewayRunKeyOf } from "./gateway-run-key.js";
import { carriedLedger, paidStep, unbookedRefusal } from "./paid-calls.js";
import { gatewayBase } from "./provider.js";
import { forModel } from "./result.js";
import { MEDIA_DIR, type SaveSlots, webSave, WORDS_MAX_CHARS } from "./web-save.js";
import type { Workspace } from "./workspace/index.js";

export { FAL_TOOL } from "./fal-gateway-models.js";

/** The model gateway's fal queue route (LiteLLM's pass-through to queue.fal.run). */
export const FAL_QUEUE_PATH = "/fal-queue";
/** fal's own queue, which a server with no model gateway reaches on its own fal key (FAL_KEY_ENV). */
export const FAL_QUEUE_DIRECT = "https://queue.fal.run";
/** fal's pricing API: an endpoint's unit price and unit, the answer fal's MCP server's get_pricing gives. It reads a price
 *  and makes no job. */
export const FAL_PRICING = "https://api.fal.ai/v1/models/pricing";
/** The server's own fal key, read only where it names no model gateway: a self-hosted server's own account, as with any
 *  provider. A server that names one (AGENT_MODEL_BASE_URL) never reads it. */
export const FAL_KEY_ENV = "FAL_KEY";
/** How long one call waits for its job: then it answers the request id, to collect the job later at no new charge. As
 *  long as one web_save download may take (web-save.ts SAVE_TIMEOUT_MS). */
export const FAL_DEADLINE_MS = 600_000;
/** How long one request to the gateway may take. */
export const FAL_REQUEST_MS = 60_000;
/** The waits between status polls, the last repeated. */
const POLL_MS = [500, 1_000, 1_000, 2_000, 2_000, 3_000, 5_000];
/** The most output files one job saves. */
export const FAL_FILES_MAX = 16;
/** The extensions an output is saved under: images, audio and video alone, whose bytes web_save checks against their type.
 *  Any other output (a JSON file, a 3D model) is answered unsaved with its URL, for web_save to save where the agent says. */
const SAVED_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp", "wav", "mp3", "ogg", "mp4", "m4a", "webm"]);
/** fal's request ids (UUIDs): nothing that could turn a path. */
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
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

/** What one call answers. */
/** One output in the run's folder. `kept`: an earlier collection of the same job saved it there, and it is kept as is. */
export type FalSaved = { path: string; bytes: number; content_type: string; duration_s?: number; url: string; kept?: true };
export type FalAnswer =
  | { ok: true; model: string; request_id: string; usd?: number; files: FalSaved[]; unsaved?: { url: string; refused?: string; error?: string }[]; result: unknown }
  | { ok: false; model: string; request_id?: string; pending: true; status: string; words: string }
  | { ok: false; model: string; request_id?: string; refused: string }
  | { ok: false; model: string; request_id?: string; error: string };

/** How a server reaches fal (falRouteOf): through its model gateway on each run's own model key, or, with no gateway,
 *  straight to fal's queue on the server's own fal key. */
export type FalRoute = "gateway" | "direct";

/** What a job runs on: its route (the gateway, else direct), the base (falGatewayBase, or FAL_QUEUE_DIRECT), its key (the
 *  run's own model key on the gateway, the server's fal key direct), the agent's models, the run's folder and web_save's
 *  guard for the outputs, and (tests) the fetch, the wait between polls, the deadline and the clock. */
export type FalJobDeps = {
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
  now?: () => number;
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

/** The queue a job's requests go to: the gateway's fal route, or fal's own. */
const queueOf = (deps: FalJobDeps): string => (deps.route === "direct" ? `${deps.base}` : `${deps.base}${FAL_QUEUE_PATH}`);
/** Who answers a job's requests, as an answer names it. */
const peer = (deps: FalJobDeps): string => (deps.route === "direct" ? "fal" : "the gateway");

/** Why the tool makes no job for a run that holds no model key of its own: the server's key never pays for one. */
export const falNoRunKey = `fal runs through the model gateway at AGENT_MODEL_BASE_URL on this run's own model key (model_key), and this run holds none: no job was made, and no key of this server's is used in its place.`;

/** A price as the model reads it: dollars, at most four decimals. */
const money = (usd: number): string => `$${Number(usd.toFixed(4))}`;

/** The agent's valid model ids, in its own order (an id that falModelIdIssue refuses left out). */
function listed(models: FalJobDeps["models"]): string[] {
  // Anything but a list of ids (a caller still passing the shape before) lists none, so its jobs are refused unsent.
  return Array.isArray(models) ? models.filter((id) => falModelIdIssue(id) === undefined) : [];
}

/** The most of an answer's own words a submit not taken repeats, so its charge and call id are never clipped away. */
const DETAIL_MAX_CHARS = 600;

/** The most of the agent's other models a refusal names; past it, how many more. */
const OTHERS_NAMED = 20;

/** The agent's fal models other than `model` that this server would send a job on (all it lists, direct; on the gateway,
 *  those the operator prices), in words a refusal ends with, so the next call can pick one that runs; none, undefined. */
function othersWords(deps: FalJobDeps, model: string): string | undefined {
  const prices = deps.prices;
  const others = listed(deps.models).filter((id) => id !== model && (deps.route === "direct" || (prices !== undefined && !("issue" in prices) && prices.prices.has(id))));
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
function notTaken(deps: FalJobDeps, key: string, model: string, submitted: { status: number; text: string; over?: true; callId?: string }): string {
  const { status } = submitted;
  // The answer's own words are clipped on their own, so what follows them (the charge, the call id) always fits; the key
  // is cut out first, as a key the clip split would leave a fragment no later scrub finds.
  const said = submitted.over ? `an answer ${overWords}` : clip(withoutKey(detailOf(submitted.text), key).trim().replace(/\.+$/, ""), DETAIL_MAX_CHARS);
  const unserved = status === 403 || status === 404;
  const served = !unserved
    ? ""
    : deps.route === "direct"
      ? ` fal does not serve ${model} on this server's key: check its id on fal.ai/models.`
      : ` The model gateway does not serve ${model} to this run's key, though this server's operator prices it (${FAL_PRICES_ENV}): its operator's price list names a model the gateway does not route.`;
  const charged = status === 408 || status >= 500 ? " The job may have been made, so it is booked at its price; its answer named no request id to collect it by." : " No job was made and nothing was charged.";
  const call = deps.route !== "direct" && submitted.callId ? ` The gateway's call id: ${submitted.callId}.` : "";
  return `${peer(deps)} answered ${status}: ${said}.${served}${charged}${call}${unserved ? ` ${othersWords(deps, model) ?? "This agent lists no other fal model this server sends."}` : ""}`;
}

/** The operator's price of one `model` job on the gateway, or why there is none, in the refusal's words. */
function operatorPrice(prices: FalJobDeps["prices"], model: string): number | { refused: string } {
  if (prices === undefined) return { refused: `refused: this server's operator sets no prices for fal jobs on the model gateway (${FAL_PRICES_ENV}), so it sends none. Nothing was sent.` };
  if ("issue" in prices) return { refused: `refused: this server's price list for fal jobs does not read (${prices.issue}), so it sends none. Nothing was sent.` };
  const usd = prices.prices.get(model);
  return usd === undefined ? { refused: `refused: this server's operator lists no price for ${model} (${FAL_PRICES_ENV}), so it sends no job on it. Nothing was sent.` } : usd;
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

/** fal's app for `model`: its first two segments, under which fal's queue serves a request's status and result. */
const appOf = (model: string): string => model.split("/").slice(0, 2).join("/");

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

/** The extension an output is saved under: its declared type's, else its URL's or its file name's. */
function extensionFor(file: { url: string; content_type?: string; file_name?: string }): string {
  const declared = file.content_type ? extensionOf(file.content_type.split(";")[0]!.trim().toLowerCase()) : undefined;
  if (declared) return declared.replace(/^\./, "");
  // A URL that does not parse names no extension: web_save then refuses it in its own words, and the rest still save.
  const named = [URL.canParse(file.url) ? new URL(file.url).pathname : "", file.file_name ?? ""].map((name) => extname(name).slice(1).toLowerCase()).find((ext) => /^[a-z0-9]{1,5}$/.test(ext));
  return named ?? "bin";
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
 *  with the key. */
async function ask(deps: FalJobDeps, key: string, method: "GET" | "POST", url: string, body?: unknown): Promise<{ status: number; text: string; over?: true; callId?: string }> {
  const signal = AbortSignal.any([AbortSignal.timeout(FAL_REQUEST_MS), ...(deps.signal ? [deps.signal] : [])]);
  const response = await (deps.fetch ?? fetch)(url, {
    method,
    headers: { authorization: deps.route === "direct" ? `Key ${key}` : `Bearer ${key}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal,
  });
  const callId = callIdOf(response);
  return { status: response.status, ...(await boundedText(response)), ...(callId ? { callId } : {}) };
}

/** A direct job's price: fal's list price for `input` (fal-price.ts falMeter, as the MCP route prices a fal job), its unit
 *  price read from fal's pricing API on the server's key, its units from the input (and the length of its input media,
 *  read through the job's download guard, where fal bills by that). fal's answer states no cost, so the
 *  job is booked at it. A job whose price can't be worked out (an input that leaves its size or length to the model's
 *  default, a unit this server can't count, no price read) is refused: this server pays fal on its own key, and nothing
 *  is sent unpriced. */
async function directQuote(deps: FalJobDeps, key: string, model: string, input: Record<string, unknown>): Promise<{ holdUsd: number; basis: string } | { refused: string }> {
  const signal = AbortSignal.any([AbortSignal.timeout(FAL_REQUEST_MS), ...(deps.signal ? [deps.signal] : [])]);
  // The meter's get_pricing, answered by fal's pricing API: the same body fal's MCP server answers it with. None (an
  // error, a lost or unreadable answer) is no price, asked once more by the meter and never kept.
  const pricing = async (_tool: string, args: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
    try {
      const answer = await ask(deps, key, "GET", `${FAL_PRICING}?${new URLSearchParams({ endpoint_id: String(args.endpoint_id) })}`);
      if (answer.over || answer.status < 200 || answer.status >= 300) return { isError: true };
      return { structuredContent: JSON.parse(answer.text) as unknown };
    } catch {
      return undefined;
    }
  };
  // A job fal bills by the length of its input media (a voice, a clip) has that media read first, through the same public
  // guard and save slots its outputs are fetched with (publicMedia, as the MCP route reads it). Only media on fal's own
  // storage is priced, at the length it plays (onlyFalMedia): this server pays fal on its own key, and a file elsewhere
  // could be read short and fetched long by fal, a header state less than it plays. With no guard, none is read and such
  // a job is refused as unpriceable.
  const guard = deps.guard;
  const media = guard ? publicMedia(async () => guard, deps.slots) : undefined;
  const quote = await falMeter({ ...(media ? { media } : {}), onlyFalMedia: true }).quote("run_model", { endpoint_id: model, input }, pricing, signal);
  if (quote.unpriceable !== undefined) return { refused: scrub(`refused: fal's price for this ${model} job could not be worked out: ${quote.unpriceable}. This server pays fal for it on its own key, so it sends no job unpriced. Nothing was sent.`, key) };
  return { holdUsd: quote.holdUsd, basis: `${quote.basis} (fal's pricing API), on this server's own fal key` };
}

/** One fal job (`args`: { model, input } to make one, { model, request_id } to collect one made before), as the tool
 *  answers it. Never throws. */
export async function falJob(args: unknown, deps: FalJobDeps): Promise<FalAnswer> {
  const given = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as { model?: unknown; input?: unknown; request_id?: unknown };
  const model = typeof given.model === "string" ? clip(given.model, 300) : "";
  const idIssue = falModelIdIssue(given.model);
  if (idIssue) return { ok: false, model, refused: `refused: ${JSON.stringify(model)} ${idIssue}. Nothing was sent.` };
  const list = listed(deps.models);
  if (!list.includes(model)) {
    return { ok: false, model, refused: list.length ? `refused: ${model} is not one of this agent's fal models: ${list.join(", ")}. Nothing was sent.` : `refused: this agent lists no fal models (its tool settings' fal.models), so ${model} is not one. Nothing was sent.` };
  }
  if (deps.base === undefined) return { ok: false, model, refused: "refused: this server names no model gateway (AGENT_MODEL_BASE_URL) a run's key may go to, which fal runs through. Nothing was sent." };
  const key = deps.key?.();
  if (typeof key !== "string" || key.trim() === "") return { ok: false, model, refused: deps.route === "direct" ? falNoServerKey : falNoRunKey };
  const requestId = given.request_id;
  if (requestId !== undefined) {
    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) return { ok: false, model, refused: "refused: request_id is the id fal's answer gave a job of this run (letters, digits and dashes). Nothing was sent." };
    return collect(deps, key, model, requestId, undefined);
  }
  const input = given.input;
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { ok: false, model, refused: `refused: input is an object, the model's own input as fal documents it (such as {"prompt": "..."}). Nothing was sent.` };
  // A new job only (collecting one made before submits nothing and charges nothing): on the gateway, the operator's price
  // for the model, and none is no job; direct, fal's list price for its input (directQuote, below).
  const price = deps.route === "direct" ? 0 : operatorPrice(deps.prices, model);
  if (typeof price !== "number") return { ok: false, model, refused: [price.refused, othersWords(deps, model)].filter(Boolean).join(" ") };

  const ledger = carriedLedger();
  if (!ledger?.paid) return { ok: false, model, refused: unbookedRefusal(`fal ${model}`) };
  // On the gateway, the operator's price for one job (the gateway's for its route, its budget on the run's key behind it);
  // direct, fal's list price for this input (directQuote), as nothing but the run's cap stands behind it.
  let hold = price;
  let basis = `the operator's price for one ${model} job (${FAL_PRICES_ENV}), the model gateway's price for its route`;
  if (deps.route === "direct") {
    const quoted = await directQuote(deps, key, model, input as Record<string, unknown>);
    if ("refused" in quoted) return { ok: false, model, refused: quoted.refused };
    ({ holdUsd: hold, basis } = quoted);
  }
  let submitted: { status: number; text: string; over?: true; callId?: string };
  try {
    const stepped = await paidStep(
      ledger.paid,
      ledger.call,
      deps.route === "direct"
        ? { name: `fal ${model}`, holdUsd: hold, basis, by: FAL_TOOL, tool: FAL_TOOL }
        : { name: `fal ${model}`, holdUsd: hold, basis, by: FAL_TOOL, tool: FAL_TOOL, onModelKey: true },
      () => ask(deps, key, "POST", `${queueOf(deps)}/${model}`, input),
      // Taken: its price, as the gateway (or, direct, fal) charges the key. Refused (a 4xx: the gateway's budget or route
      // check, or fal's own check of the input): nothing, as a refused submit makes no job. A 408 or a 5xx, or an answer
      // lost after it was sent: its hold, since the job may have been made.
      (outcome) => ("thrown" in outcome ? null : outcome.result.status >= 200 && outcome.result.status < 300 ? hold : outcome.result.status === 408 || outcome.result.status >= 500 ? null : 0),
      ledger.pause,
      ledger.raises,
    );
    if ("refused" in stepped) return { ok: false, model, refused: stepped.refused };
    submitted = stepped.result;
  } catch (error) {
    return { ok: false, model, error: scrub(`the submit's answer was lost (${String((error as Error)?.message ?? error)}): the job may have been made, and is booked at its price; it is not sent again. Call fal again only to make a new job.`, key) };
  }
  if (deps.route !== "direct" && budgetSpent(submitted.status, submitted.text)) return { ok: false, model, refused: `refused: the model gateway refused this run's model key, whose budget is spent: no job was made and nothing was charged. No other key is tried.` };
  if (submitted.status < 200 || submitted.status >= 300) return { ok: false, model, error: scrub(notTaken(deps, key, model, submitted), key) };
  if (submitted.over) return { ok: false, model, error: `${peer(deps)} took the job (it is charged) but its answer was ${overWords}, so no request id could be read from it to collect the job by.` };
  let id: unknown;
  try {
    id = (JSON.parse(submitted.text) as { request_id?: unknown }).request_id;
  } catch {
    id = undefined;
  }
  if (typeof id !== "string" || !REQUEST_ID.test(id)) return { ok: false, model, error: `${peer(deps)} took the job (it is charged) but its answer named no request id to collect it by.` };
  return collect(deps, key, model, id, hold);
}

/** Waits for job `id` of `model`, then saves its outputs: its answer. `usd`: what this call charged for it (none when it
 *  collects a job made before). */
async function collect(deps: FalJobDeps, key: string, model: string, id: string, usd: number | undefined): Promise<FalAnswer> {
  const at = `${queueOf(deps)}/${appOf(model)}/requests/${id}`;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms: number, signal?: AbortSignal) => sleep(ms, undefined, signal ? { signal } : {}));
  const deadline = now() + (deps.deadlineMs ?? FAL_DEADLINE_MS);
  const charged = usd === undefined ? "" : ` It is charged ${money(usd)}.`;
  for (let poll = 0; ; poll += 1) {
    let status: { status: number; text: string; over?: true };
    try {
      status = await ask(deps, key, "GET", `${at}/status`);
    } catch (error) {
      return { ok: false, model, request_id: id, error: scrub(`its status could not be read (${String((error as Error)?.message ?? error)}): call fal again with { model, request_id: "${id}" } to collect it, at no new charge.${charged}`, key) };
    }
    if (status.status < 200 || status.status >= 300 || status.over) return { ok: false, model, request_id: id, error: scrub(`its status read ${status.status}: ${status.over ? `an answer ${overWords}` : detailOf(status.text)}.${charged}`, key) };
    let state = "";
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
      return { ok: false, model, request_id: id, error: `stopped while it waited: call fal again with { model: "${model}", request_id: "${id}" } to collect it, at no new charge.${charged}` };
    }
  }
  let answered: { status: number; text: string; over?: true };
  try {
    answered = await ask(deps, key, "GET", at);
  } catch (error) {
    return { ok: false, model, request_id: id, error: scrub(`its result could not be read (${String((error as Error)?.message ?? error)}): call fal again with { model, request_id: "${id}" } to collect it, at no new charge.${charged}`, key) };
  }
  if (answered.status < 200 || answered.status >= 300) return { ok: false, model, request_id: id, error: scrub(`fal answered ${answered.status} for its result: ${answered.over ? `an answer ${overWords}` : detailOf(answered.text)}.${charged}`, key) };
  if (answered.over) return { ok: false, model, request_id: id, error: `its result is ${overWords}: the job is made and its outputs stay at fal, but this tool cannot read which they are.${charged}` };
  let result: unknown;
  try {
    result = JSON.parse(answered.text);
  } catch {
    return { ok: false, model, request_id: id, error: `its result is not JSON.${charged}` };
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
        unsaved.push({ url: clip(file.url, URL_SHOWN_MAX), refused: `not saved: fal says it is ${file.content_type ? clip(file.content_type, 80) : `a .${extension} file`}, and fal saves images, audio and video alone; web_save saves it where you say` });
        continue;
      }
      const path = `${MEDIA_DIR}/${stem}-${n + 1}.${extension}`;
      const before = await deps.work.stat(path);
      if (before?.kind === "file") {
        files.push({ path, bytes: before.size, content_type: clip(typeOf(path) ?? file.content_type ?? "application/octet-stream", TYPE_SHOWN_MAX), url: clip(file.url, URL_SHOWN_MAX), kept: true });
        continue;
      }
      const saved = await webSave({ url: file.url, path }, deps.work, { ...(deps.guard ?? {}), ...(deps.signal ? { signal: deps.signal } : {}), ...(deps.slots ? { slots: deps.slots } : {}) });
      if (saved.ok) files.push({ path: saved.path, bytes: saved.bytes, content_type: clip(saved.content_type, TYPE_SHOWN_MAX), ...(saved.duration_s === undefined ? {} : { duration_s: saved.duration_s }), url: clip(saved.url, URL_SHOWN_MAX) });
      else unsaved.push({ url: clip(file.url, URL_SHOWN_MAX), ...("refused" in saved ? { refused: clip(saved.refused, WORDS_SHOWN_MAX) } : { error: clip(saved.error, WORDS_SHOWN_MAX) }) });
    } catch (error) {
      // One output that cannot be saved never costs the answer its job's id or the outputs saved before it.
      unsaved.push({ url: clip(file.url, URL_SHOWN_MAX), error: clip(`not saved: ${String((error as Error)?.message ?? error)}`, WORDS_SHOWN_MAX) });
    }
  }
  return { ok: true, model, request_id: id, ...(usd === undefined ? {} : { usd }), files, ...(unsaved.length ? { unsaved } : {}), result: shown(result) };
}

/** An answer as the model reads it. */
export const falText = (answer: FalAnswer): string => JSON.stringify(answer);

/** What the tool tells the model: the agent's models, on the server's `route` to fal, each with the operator's price of one
 *  job on the gateway (`prices`), or, direct, priced by fal for its input. */
export function falDescription(models: FalJobDeps["models"], route: FalRoute = "gateway", prices?: FalJobDeps["prices"]): string {
  const list = listed(models);
  const priceOf = (id: string): string => {
    if (route === "direct") return id;
    const usd = operatorPrice(prices, id);
    return typeof usd === "number" ? `${id} (${money(usd)})` : `${id} (no price on this server: refused)`;
  };
  const names = list.length ? list.map(priceOf).join(", ") : "none: this agent lists no fal models, so every call is refused";
  const how = route === "direct"
    ? "on fal.ai with this server's own fal key: it is priced at fal's list price for its input and counts toward the run's spend as a tool's, so name what fal bills it by in input (image_size and num_images, a duration, ...), and give a job billed by its media's length media on fal.media (a file fal made): a job whose price can't be read from its input is refused unsent"
    : "through this server's model gateway, on the run's own model key: its price is charged to the run like a model request";
  const heading = route === "direct" ? "Models (each job is priced at fal's price for its own input)" : "Models, with the price of one job";
  return `Make one fal job (an image, a video, audio) ${how}. { model, input } submits it, waits for it and saves each output file into the run's folder under ${MEDIA_DIR}/ (the run's Files show and play them): { ok: true, request_id, usd, files: [{ path, bytes, content_type, duration_s?, url }], result } (result: fal's answer). input is the model's own input as fal documents it (prompt, image_url, duration, ...); give input files as public URLs. A job still running after ${FAL_DEADLINE_MS / 60_000} minutes answers { ok: false, pending: true, request_id }: call again with { model, request_id } to collect it at no new charge. A refusal ({ ok: false, refused }) sent nothing and charged nothing. ${heading}: ${names}.`;
}

/** The fal tool on `deps` (falJob), each call's signal its own. */
export function falTool(deps: () => Promise<Omit<FalJobDeps, "signal">> | Omit<FalJobDeps, "signal">, models: FalJobDeps["models"], route: FalRoute = "gateway", prices?: FalJobDeps["prices"]): ToolRegistration<TSchema, JsonValue> {
  return defineTool({
    name: FAL_TOOL,
    description: falDescription(models, route, prices),
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        model: { type: "string", description: "The fal model id, one of the models this tool lists, e.g. fal-ai/flux/schnell." },
        input: { type: "object", description: "The model's input as fal documents it, e.g. {\"prompt\": \"...\"}. Required to make a job." },
        request_id: { type: "string", description: "To collect a job this run made before (an answer's request_id): no new job, no new charge. Leave out to make one." },
      },
      required: ["model"],
    } as unknown as TSchema,
    // A submit is a charge: a call a crash cut off is answered interrupted, never sent again.
    replay: "unsafe",
    execute: async (args, _api, context) => {
      const answer = await falJob(args, { ...(await deps()), ...(context?.abortSignal ? { signal: context.abortSignal } : {}) });
      return forModel(falText(answer), { details: answer as unknown as JsonValue });
    },
  });
}

/** The line a server says at its start where its fal jobs go through the model gateway and it holds no operator prices
 *  that read (AGENT_FAL_PRICES): every fal job is then refused unsent, so a release taken before its config is loud, never
 *  silent. Undefined where fal does not run on the gateway, or the prices read. */
export function falStartWords(env: NodeJS.ProcessEnv): { line: string; level: "warn" } | undefined {
  if (falRouteOf(env)?.route !== "gateway") return undefined;
  const prices = falOperatorPrices(env);
  if (prices && "prices" in prices) return undefined;
  const why = prices === undefined ? `no operator prices (${FAL_PRICES_ENV} is not set)` : `the operator's prices do not read (${prices.issue})`;
  return { line: `fal: ${why}; every fal job on the model gateway is refused unsent until ${FAL_PRICES_ENV} names each model's price`, level: "warn" };
}

/** A save's warnings on an agent's fal models (`toolSettings`, its definition's tool_settings), on a server whose `env`
 *  reaches fal as falRouteOf says: prices written beside the ids (the shape before), which are not used; and, on the
 *  gateway, each listed model the operator prices no job of (AGENT_FAL_PRICES), whose every job is refused unsent. Never
 *  a refusal: the save keeps the models as written. */
export function falSaveWarnings(toolSettings: unknown, env: NodeJS.ProcessEnv): InputIssue[] {
  const given = (toolSettings as { fal?: { models?: unknown } } | undefined)?.fal?.models;
  const models = falModelsOf(given);
  if (!models) return [];
  const field = `definition.tool_settings.${FAL_TOOL}.models`;
  const warnings: InputIssue[] = [];
  const route = falRouteOf(env)?.route;
  if (falModelsPriced(given)) {
    const priced = route === "direct" ? "fal's list price for its input (this server's own fal key)" : `the operator's price for its model (${FAL_PRICES_ENV}, this server's config)`;
    warnings.push({ field, reason: "not_an_option", message: `${field} names fal models as a list of ids, such as ["fal-ai/flux/schnell"]: the prices written beside them are not used, and each job is held and booked at ${priced}. The {id: price} shape is read for its ids for one more release: write the list of ids.` });
  }
  if (route !== "gateway") return warnings;
  const prices = falOperatorPrices(env);
  const unpriced = prices && "prices" in prices ? models.filter((id) => !prices.prices.has(id)) : [...models];
  if (unpriced.length) {
    const why = prices === undefined ? `this server's operator sets no fal prices (${FAL_PRICES_ENV})` : "issue" in prices ? `this server's fal price list does not read (${prices.issue})` : `this server's operator lists no price for ${unpriced.length === 1 ? "it" : "them"} (${FAL_PRICES_ENV})`;
    warnings.push({ field, reason: "not_set_up", message: `${unpriced.join(", ")}: ${why}, so the fal tool refuses ${unpriced.length === 1 ? "its jobs" : "their jobs"} unsent.` });
  }
  return warnings;
}

/** The fal tool as a run's host binds it: the gateway at AGENT_MODEL_BASE_URL in `env`, the run's own model key the claim
 *  laid there (claim-secrets.ts layGatewayRunKey), the agent's models (its tool settings' fal.models, ids alone), the
 *  operator's prices on the gateway (AGENT_FAL_PRICES in `env`), the run's
 *  Workspace and web_save's guard and slots for the outputs. */
export function falToolOf(host: { env: NodeJS.ProcessEnv; toolSettings?: unknown; saveSlots?: SaveSlots }, work: () => Workspace, guard: () => Promise<Omit<PublicFetchOptions, "maxBytes" | "signal">>): ToolRegistration<TSchema, JsonValue> {
  const models = falModelsOf((host.toolSettings as { fal?: { models?: unknown } } | undefined)?.fal?.models);
  // A server that names no gateway and holds no fal key binds the gateway's route, whose every job is refused unsent.
  const { route, base, key } = falRouteOf(host.env) ?? { route: "gateway" as const, base: undefined, key: undefined };
  // The operator's prices, read where the server is configured: never from the agent (its settings name ids alone).
  const prices = route === "gateway" ? falOperatorPrices(host.env) : undefined;
  return falTool(async () => ({ route, base, key, models, prices, work: work(), guard: await guard(), ...(host.saveSlots ? { slots: host.saveSlots } : {}) }), models, route, prices);
}
