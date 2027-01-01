// monid (monid.ai): one key, and a listing of paid data endpoints from many providers. An agent is granted endpoints by
// name, `monid:<provider>/<endpoint>` or a provider's `monid:<provider>/*` (tool-names.ts), and each granted endpoint is
// one tool of its own, on every harness: its description, input and price as monid listed them when the agent was saved.
//
// At the save (server.ts saveable, the one check of a create, an edit and an inline run): each grant is read against
// monid's listing (a provider's wildcard: every endpoint it lists, GET /v1/endpoints; one endpoint: POST /v1/inspect),
// and the pin is stamped on the revision, a grant its current revision made too carried unread. A grant monid does not
// list is refused in words, so is one that cannot be read now (no key, monid unreachable). A read monid refuses for its
// rate, fails (5xx) or leaves unanswered past its limit is sent again inside the save's time (READ_BUDGET_MS, from the
// save's start), and one server's saves share each read (monidReads): saves that arrive together read the listing once,
// each waiting on it no longer than its own time. Their reads on one key keep under monid's rate (PACE_LIMIT in any
// PACE_WINDOW_MS), and monid's hold on the key (a 429's Retry-After, RateLimit-Remaining 0) holds every one of them; an
// endpoint's inspect is kept for PIN_READ_MS, so a save that ran out of time leaves what it read to the next save of the
// agent. A run reads only its pin.
//
// An endpoint priced by usage (per result, per unit, metered, a per-unit matrix, a tiered price: every price but a flat
// per-call one, fixedUsd) is pinned too, with no fixed price, and the save's warnings name it (usageWords): monid can't
// cap what such a call charges. Its maxCost
// checks only monid's estimate, which such a call can pass (monid's API reference, POST /v1/run). Which endpoints an
// agent may call is the control: named grants, a provider's wildcard, and deny or ask per tool. An endpoint that searches
// the web or reads its pages (tool-names.ts MONID_WEB), granted beside the built-in web_search or
// web_fetch, is pinned too, and the save's warnings say the built-in tools already do it (builtInWebWords).
//
// At a run (runner/monid-run.ts): each pinned endpoint is one host tool, by its catalog name (its wire name on the
// harness, catalog.ts wireName). The gate asks about it by that name, its card shows what it is held at, and a call is a
// paid step on the run's one ledger (paid-calls.ts paidStep) named by it: held before it is sent, at its pinned price
// (sent at monid's price now, never above the pin), or for one priced by usage, at the save or since, at monid's
// estimate for the call's own input (estimateOf); refused unsent unless that fits
// the cap with what the run has spent and holds, then settled once at what monid says it charged, else at its hold
// unless monid says it charged nothing. It is sent with its hold as maxCost: monid refuses it unrun when its estimate is
// above it, so a fixed-price call is never charged past what it was held at. A call priced by usage can be; its charge
// is booked as charged, and the run stops at once.
//
// A paid call is sent once. A capped estimate can repeat only after a 5xx other than 504 with no evidence of a run.
// An async provider answers 202 with a run id, read again every POLL_MS until it ends, for at most WAIT_MS in all; a run the
// caller stops, one that outlasts the wait, or one monid's reads of have failed for UNREAD_MS, is asked to stop, and
// read once more when monid does not take the stop (it may have ended). A gateway's web page in place of an answer is
// said as its status in words, never as markup. Every answer reaches the model as JSON, cut at CLIP
// characters, the whole of it then filed under the run's work/evidence/monid/.
import { createHash, randomUUID } from "node:crypto";
import type { AwaitingCharge } from "@parcha/agentrun-kernel";
import { setTimeout as delay } from "node:timers/promises";
import { toldPath, type Workspace, workspaceErrorWords } from "./workspace/index.js";
import { wireName } from "./catalog.js";
import { BUILT_IN_WEB_REASON, builtInWebWords, formatToolName, monidNameOf, parseToolName, sameWireWords, type ToolName } from "./tool-names.js";
import { redacted } from "./key-refusal.js";
import type { MonidPinBody } from "./store/agent-body.js";
import { isObject, type Json } from "./validate.js";

export const MONID_KEY_ENV = "MONID_API_KEY";
/** Under `faux` only (startServe's `fauxMonid`): a module whose default export is the fetch monid's calls go through, in
 *  place of monid's API (the tests' fake). */
export const FAUX_MONID_ENV = "AGENTRUN_SERVE_FAUX_MONID";
export const MONID_API = "https://api.monid.ai";
/** The most characters of one answer the model reads. */
export const CLIP = 60_000;
/** The most endpoints one provider's wildcard pins: a provider that lists more is granted endpoint by endpoint. */
const MONID_WILDCARD_MAX = 50;
const TERMINAL = ["COMPLETED", "FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"];
/** How long monid's reads of an async run may keep failing before its wait ends early: 30 s, a gateway's outage, not a
 *  slow run. The run is then asked to stop and read once more, as at the deadline. */
const UNREAD_MS = 30_000;
/** The limit of a stop, and of the read after one monid did not take. */
const STOP_MS = 10_000;
/** How long a run monid took the stop of is read after, for how it ended and what it charged: 15 s. A stop lands in a
 *  few seconds, and its record then says the cost, so the call settles at monid's own figure, not unknown. */
export const STOP_READ_MS = 15_000;
/** The shortest limit a read of a run gets near the deadline: it outlives the deadline by this much at most. */
const MIN_READ_MS = 100;
/** How many inspects a save has out at once. */
const INSPECTS_AT_ONCE = 8;
/** A save's read of the listing or an inspect, refused for the rate (429), failed by monid (5xx) or not answered in
 *  time, is sent again after what monid says to wait (Retry-After, 2 s when it says nothing, at least READ_WAIT_MIN_MS
 *  and at most READ_WAIT_MS), at most READ_RESENDS times, while that read's waits add up to at most READ_WAITS_MS and
 *  the save is inside READ_BUDGET_MS of its start: a burst of saves on one key waits out monid's rate inside the save's
 *  own time, and only then is refused. */
const READ_WAIT_MIN_MS = 250;
const READ_WAIT_MS = 10_000;
const READ_WAITS_MS = 20_000;
const READ_RESENDS = 20;
/** Kept at 45 s, not longer, though a longer time would read more under monid's rate: the save that pins is a launch's
 *  answer, which a caller waits on for a bounded time (90 s is usual), and its MCP listings are read before monid's. A
 *  save past its reads keeps them (PIN_READ_MS) for the next. */
const READ_BUDGET_MS = 45_000;
/** Why a save's read is not sent, or not waited on, past its time (READ_BUDGET_MS). */
const OUT_OF_TIME = "no answer within the save's time";
/** Why a save's read is not sent when the key's pace (monidPace) has no room for it before the save's time ends: the
 *  key's reads under monid's rate, or monid's hold on the key, and when (`at`, epoch ms) a save sent again may read on
 *  from the reads this one kept (PIN_READ_MS). */
const rateSpent = (at: number) => `not sent: the key's reads under monid's rate are spent for this save's time; saved again in ${Math.max(1, Math.ceil((at - Date.now()) / 1000))} s or later, it reads on from what this save read`;
/** How long one server's saves share a read of monid's listing that answered (monidReads). */
const SHARED_READ_MS = 60_000;
/** How long one server's saves share an inspect that answered, by the key it was read on (its digest) and the endpoint,
 *  its description, input and price whole: an agent granted more endpoints than one save can read under monid's rate
 *  is pinned over its next saves, each reading on from what the last one read; the endpoints a save could not read are
 *  refused in its words, each by its grant ("could not be read"). A price read this long ago is safe to hold a call
 *  at: the call goes with it as maxCost, and monid refuses unrun, uncharged, one it now prices above that. */
const PIN_READ_MS = 24 * 3_600_000;
/** One server's saves send at most PACE_LIMIT of a key's reads (the listing, an inspect) in any PACE_WINDOW_MS, each at
 *  once while there is room: monid allows a key 60 calls a minute (RateLimit-Limit 60), and answers a call past them
 *  429, its Retry-After up to the minute's end. The rest of the 60 is left to the key's other calls (a run's). */
const PACE_WINDOW_MS = 60_000;
const PACE_LIMIT = 55;

/** monid's answer, or `error` saying why there is none, with the HTTP `status` when one came. */
export type MonidAnswer = Json & { error?: string };
/** On an answer monid charged nothing for: the run never ran (refused as sent), was blocked or stopped, or the provider
 *  failed. A symbol, so the model never reads it. */
const UNCHARGED = Symbol("monid.uncharged");
export const uncharged = (answer: MonidAnswer): MonidAnswer => Object.assign(answer, { [UNCHARGED]: true });
/** On a run monid refused unrun because its estimate is above the maxCost it was sent with (400 MAX_COST_EXCEEDED): that
 *  estimate in USD, as monid's message names it ("Raise maxCost to at least 0.01212"). A symbol, as UNCHARGED. */
const ESTIMATE = Symbol("monid.estimate");
/** The estimate monid named refusing `answer` for its maxCost; undefined for any other answer. */
export const estimateOf = (answer: MonidAnswer): number | undefined => (answer as { [ESTIMATE]?: number })[ESTIMATE];
/** The estimate in monid's MAX_COST_EXCEEDED words, in USD: the least maxCost it would run at, else its "~$" figure. */
const namedEstimate = (body: Json): number | undefined => {
  if (body.errorCode !== "MAX_COST_EXCEEDED" || typeof body.message !== "string") return undefined;
  const said = /at least \$?(\d+(?:\.\d+)?)/.exec(body.message)?.[1] ?? /estimated cost ~\$(\d+(?:\.\d+)?)/.exec(body.message)?.[1];
  const usd = said === undefined ? NaN : Number(said);
  return Number.isFinite(usd) && usd >= 0 ? usd : undefined;
};
/** On a run refused for its rate (a 429: monid's own, or a provider's that monid passes through): the wait it named, in
 *  seconds. A symbol, as UNCHARGED. */
const RATE_WAIT = Symbol("monid.rateWait");
/** The wait in seconds the rate limit that refused `answer` named; undefined for any other answer, or one naming none. */
export const rateWaitOf = (answer: MonidAnswer): number | undefined => (answer as { [RATE_WAIT]?: number })[RATE_WAIT];
/** The wait a 429 names, in seconds: its Retry-After header (`retryAfter`), else a number its error `said` gives
 *  (`retryAfter`, `retry_after`), else one its words give ("resend the same request in 80881 seconds", AnyAPI's). */
const namedWait = (retryAfter: number | undefined, said: unknown): number | undefined => {
  if (retryAfter !== undefined) return retryAfter;
  const field = isObject(said) ? (said.retryAfter ?? said.retry_after) : undefined;
  if (typeof field === "number" && Number.isFinite(field) && field >= 0) return field;
  const words = typeof said === "string" ? said : isObject(said) ? JSON.stringify(said) : "";
  const named = /\b(?:in|after)\s+(\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)\b/i.exec(words)?.[1];
  return named === undefined ? undefined : Number(named);
};
/** `answer` marked with the wait its rate limit named (RATE_WAIT), when it named one. */
const rateLimited = (answer: MonidAnswer, seconds: number | undefined): MonidAnswer => seconds === undefined ? answer : Object.assign(answer, { [RATE_WAIT]: seconds });
export type MonidOptions = {
  key: string;
  fetch?: typeof fetch;
  /** Each request's own limit (30 s), but a run's first, which gets the whole wait: a sync provider answers in it. */
  requestMs?: number;
  /** Between two reads of an async run (2 s). */
  pollMs?: number;
  /** The most a run is waited for, its first request and every read together (150 s: monid's runs take 1 to 120 s). */
  waitMs?: number;
  /** How long monid's reads of an async run may keep failing (no answer, a 429 or a 5xx), from when the first failing
   *  one was sent, before the wait ends early and the run is asked to stop (UNREAD_MS). */
  unreadMs?: number;
  /** How long a run monid took the stop of is read after, every `pollMs`, for how it ended and its cost (STOP_READ_MS). */
  stopReadMs?: number;
  /** A sleep waits until `ms` passes on the wall clock, the monotonic budget of `ms` plus clock slack is spent, or `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** When a save's reads (the listing, an inspect) stop being sent (epoch ms); READ_BUDGET_MS after the first, unset. */
  readsEnd?: number;
  /** The pace one server's saves send a key's reads at (monidReads), unpaced when unset. */
  pace?: MonidPace;
};

/** Two milliseconds of timer slack plus 1,000 ppm of clock slew. */
const CLOCK_SLACK = (ms: number): number => 2 + ms / 1_000;

const pause = async (ms: number, signal?: AbortSignal): Promise<void> => {
  const cap = ms + CLOCK_SLACK(ms);
  const started = performance.now();
  const target = Date.now() + ms;
  try {
    while (!signal?.aborted) {
      const left = Math.min(target - Date.now(), cap - (performance.now() - started));
      if (left <= 0) break;
      await delay(left, undefined, { signal });
    }
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AbortError") throw error;
  }
};

/** An amount monid reports (`{value, currency, unit?}`), in its currency: a micro-dollar amount in dollars. */
const money = (amount: unknown) => (isObject(amount) && typeof amount.value === "number" ? { value: amount.unit === "MICRO_DOLLAR" ? amount.value / 1e6 : amount.value, currency: String(amount.currency ?? "USD") } : undefined);
/** What a run cost: `cost` on a run read back, else a sync answer's settled `billing.reportedCost`. */
const costOf = (record: Json) => money(record.cost) ?? money(isObject(record.billing) ? record.billing.reportedCost : undefined);

/** Whether `text` is a web page (an HTML or XML document, or a gateway's error page) rather than an answer: never
 *  passed to the model, which would read markup in place of words. */
const markup = (text: string) => /^\s*<(?:!doctype|html|head|body|\?xml)\b/i.test(text) || /<\/?(?:html|head|body|title|center|h1)\b[^>]*>/i.test(text);
/** What a gateway's web page in place of an answer says, by its HTTP `status`: a 502, 503 or 504 is the gateway
 *  failing (timed out, unavailable, a bad answer upstream), any other status a page where JSON was due. */
function pageWords(status: number, who: string): string {
  if (status === 504) return `${who} gateway timed out (504)`;
  if (status === 503) return `${who} gateway was unavailable (503)`;
  if (status === 502) return `${who} gateway got no good answer upstream (502)`;
  return `${who} answered with a web page, not JSON${status ? ` (${status})` : ""}`;
}
/** A body that is not JSON, as its words: a web page as pageWords says it, else its first 500 characters with control
 *  characters taken out. */
const textWords = (text: string, status: number) => (markup(text) ? pageWords(status, "monid's") : text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, 500));

/** A refusal's status in words of our own, none of monid's. */
const statusWords = (status: number): string =>
  status === 402 ? "the monid wallet's balance is too low for this call (402)" : status === 401 ? "monid refused the key (401)" : `monid answered ${status}`;
/** On a failed read's answer: why it failed, in words of our own. A symbol, as UNCHARGED. */
const READ_FAILED = Symbol("monid.readFailed");
/** Why the read that `answer` answers failed, without a word monid sent. */
export const readFailedWords = (answer: MonidAnswer): string => (answer as { [READ_FAILED]?: string })[READ_FAILED] ?? "monid's answer held an error";

/** Why a request got no answer to pass on, in words. A read never sent (`unsent`) is said as its reason alone. */
function failure(status: number, body: Json, unsent?: true): MonidAnswer {
  const said = typeof body.message === "string" ? body.message : JSON.stringify(body).slice(0, 500);
  if (unsent) return { error: said };
  return status ? { error: `${statusWords(status)}: ${said}`, status } : { error: `monid could not be reached: ${said}` };
}

/** The most characters of a provider's error the model reads in a refusal's words (providerWords). */
export const PROVIDER_ERROR_MAX = 1_000;
/** Keys of a provider's error object that carry no words of their own: an object of a `message` and only these reads as
 *  that message. */
const STATUS_KEYS = new Set(["status", "code", "statusCode", "httpStatus"]);
/** What a provider's error says, as monid passes its body through (`providerResponse.error`, which may be a string, an
 *  object with a `message`, or one whose words sit under `error`, `detail`, `errors` or a body of its own; else the run's
 *  `output`): a lone message as it is, anything else as compact JSON, so a field the provider names (which body field it
 *  wants, which value it refused) reaches the model. Cut of `key` and of every secret-shaped run (key-refusal.ts
 *  redacted), and shown to PROVIDER_ERROR_MAX characters, a longer one ending "...". "no message" when the provider sent
 *  nothing. */
export function providerWords(error: unknown, key: string, status = 0): string {
  const lone = isObject(error) && typeof error.message === "string" && Object.keys(error).every((name) => name === "message" || STATUS_KEYS.has(name));
  const said = typeof error === "string" ? error.trim() : lone ? String((error as { message: string }).message).trim() : error === undefined || error === null || (isObject(error) && !Object.keys(error).length) ? "" : JSON.stringify(error);
  // A gateway's web page in place of the provider's error: its status in words, never its markup. The provider's error
  // is not charged, so a gateway that failed is worth a later try.
  if (said && markup(said)) return status >= 502 && status <= 504 ? `${pageWords(status, "the provider's")}; retry later` : pageWords(status, "the provider");
  return said ? redacted(said, key ? [key] : [], PROVIDER_ERROR_MAX) : "no message";
}

/** A run's record as the model reads it: its output, or why it has none, with its id and cost. A provider's error is
 *  said in its own words (providerWords), cut of `key`. A 429, monid's or the provider's, is marked with the wait it
 *  names (rateWaitOf), from the answer's Retry-After header `retryAfter` or its error. */
function outcome(status: number, record: Json, key: string, retryAfter?: number): MonidAnswer {
  const cost = costOf(record);
  const at = { ...(typeof record.runId === "string" ? { runId: record.runId } : {}), ...(cost ? { cost } : {}) };
  const state = typeof record.status === "string" ? record.status : status === 408 ? "TIMED_OUT" : undefined;
  const provider = isObject(record.providerResponse) ? record.providerResponse : {};
  const code = Number(provider.httpStatus ?? 200);
  if (state === "COMPLETED" && code >= 400) {
    const error = provider.error ?? provider.body ?? provider.detail ?? record.output;
    const said = providerWords(error, key, code);
    const answer = uncharged({ error: `the provider answered ${code}: ${said} (monid charges nothing for a provider's error)`, status: code, ...at });
    return code === 429 ? rateLimited(answer, namedWait(retryAfter, error)) : answer;
  }
  if (state === "COMPLETED") return { ...record, ...at };
  if (state === "BLOCKED") return uncharged({ error: `a control gate of the monid workspace, such as its budget, refused the run (BLOCKED): ${typeof record.reason === "string" ? record.reason : "no reason given"}`, ...(record.controls !== undefined ? { controls: record.controls } : {}), ...at });
  if (state === "FAILED") return { error: "the run failed inside monid (FAILED); it is not sent again", ...at };
  if (state === "TIMED_OUT") return { error: "the run went past monid's time budget (TIMED_OUT)", status: 408, ...at };
  if (state === "STOPPED") return uncharged({ error: "the run was stopped before it completed (STOPPED); a stopped run is not billed", ...at });
  // Refused as it was sent (a 4xx other than a timeout): it never ran. Any other answer with no state may have run, so
  // it says so, and is never sent again: sending it again could run and charge it twice.
  const refused = { ...failure(status, record), ...at };
  if (status === 429) return rateLimited(uncharged(refused), namedWait(retryAfter, record.message));
  if (status >= 400 && status < 500 && status !== 408) return uncharged(refused);
  return { ...refused, error: `${refused.error}: the run may have gone ahead at monid, and is not sent again` };
}

/** What a run's answer says monid charged, in USD: its cost; else undefined when monid charged nothing (UNCHARGED), and
 *  null for every other answer, which may have been charged (one with no cost, FAILED, TIMED_OUT, a run stopped by its
 *  caller or the wait, a run whose sending failed): never $0 for a charge no one knows, and counted by the cap at what
 *  the run was held at (paidStep). A cost in another currency is unknown too. */
export function chargeOf(answer: MonidAnswer): number | null | undefined {
  const cost = money(answer.cost);
  if (cost) return cost.currency === "USD" ? cost.value : null;
  return (answer as { [UNCHARGED]?: true })[UNCHARGED] ? undefined : null;
}

/** The receipt of a call whose answer names monid's run and no charge (a run stopped, cut or unread, whose end said no
 *  cost): `monid:run:<runId>`, kept on the call's booking (its runner.turn's awaitingCharge) beside its unknown figure, so
 *  the run can be read back by its id for what monid charged. None for an answer with a charge, or with no run id. */
export function monidReceipt(answer: MonidAnswer): AwaitingCharge | undefined {
  return typeof answer.runId === "string" && answer.runId !== "" && chargeOf(answer) === null ? { key: `monid:run:${answer.runId}` } : undefined;
}

/** The HTTP reply before outcome translates it. Even an unfamiliar state or an unusable cost rules out another send. */
function bareServerError({ status, body }: { status: number; body: Json }): boolean {
  return status >= 500 && status < 600 && status !== 504 &&
    !("runId" in body || "status" in body || "state" in body || "cost" in body) &&
    !(isObject(body.billing) && "reportedCost" in body.billing);
}

/** monid's calls on `key`, each answering what its caller reads, never throwing. */
export function monidClient(options: MonidOptions) {
  const { key, requestMs = 30_000, pollMs = 2_000, waitMs = 150_000, unreadMs = UNREAD_MS, stopReadMs = STOP_READ_MS, sleep = pause } = options;
  const send = options.fetch ?? fetch;
  const call = async (method: string, path: string, body: Json | undefined, signal?: AbortSignal, ms = requestMs): Promise<{ status: number; body: Json; retryAfter?: number; spentFor?: number; timedOut?: true }> => {
    const limit = AbortSignal.timeout(ms);
    try {
      const res = await send(`${MONID_API}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: signal ? AbortSignal.any([signal, limit]) : limit });
      const text = await res.text();
      const json: unknown = (() => { try { return JSON.parse(text); } catch { return undefined; } })();
      const header = (name: string) => Number(res.headers?.get?.(name) ?? NaN);
      // Retry-After in seconds, or as an HTTP date: the seconds until it (none for one already passed).
      const said = res.headers?.get?.("retry-after");
      const retryAfter = typeof said !== "string" ? NaN : /^\s*\d+(?:\.\d+)?\s*$/.test(said) ? Number(said) : Math.ceil((Date.parse(said) - Date.now()) / 1000);
      // monid's count of the key's calls: none left until RateLimit-Reset (seconds).
      const spentFor = header("ratelimit-remaining") === 0 ? Math.max(1, header("ratelimit-reset") || 1) : undefined;
      return { status: res.status, body: isObject(json) ? json : { message: textWords(text, res.status) }, ...(retryAfter >= 0 ? { retryAfter } : {}), ...(spentFor !== undefined ? { spentFor } : {}) };
    } catch (error) {
      const timedOut = !signal?.aborted && limit.aborted;
      return { status: 0, body: { message: signal?.aborted ? "stopped by the caller" : timedOut ? `no answer in ${ms / 1000} s` : String((error as Error)?.message ?? error) }, ...(timedOut ? { timedOut: true as const } : {}) };
    }
  };
  const answer = (res: { status: number; body: Json; unsent?: true }): MonidAnswer => {
    if (res.status >= 200 && res.status < 300) return res.body;
    const failed = failure(res.status, res.body, res.unsent);
    return Object.assign(failed, { [READ_FAILED]: res.status ? statusWords(res.status) : String(failed.error) });
  };
  /** When this client's reads stop being sent (READ_BUDGET_MS after its first, unless given). */
  let readsEnd = options.readsEnd;
  /** A save's read, safe to repeat (READ_WAITS_MS, READ_BUDGET_MS); any other refusal (401, 403, 404), or monid out of
   *  reach (a request that failed before its limit), is its answer. */
  const read = async (method: string, path: string, body: Json | undefined, signal?: AbortSignal) => {
    const end = (readsEnd ??= Date.now() + READ_BUDGET_MS);
    const { pace } = options;
    const unsent = (message: string) => ({ status: 0, body: { message }, unsent: true as const });
    if (Date.now() >= end) return unsent(OUT_OF_TIME);
    if (pace && !(await pace.slot(end, sleep, signal))) return unsent(signal?.aborted ? OUT_OF_TIME : rateSpent(pace.due()));
    for (let waited = 0, resends = 0; ; resends++) {
      const res = await call(method, path, body, signal, Math.min(requestMs, Math.max(MIN_READ_MS, end - Date.now())));
      // monid holding the key holds every save's reads on it: a 429 for the whole of its Retry-After, which this read
      // may not wait out; no call left, until monid's reset.
      if (pace && res.status === 429) pace.hold(Math.max(READ_WAIT_MIN_MS, (res.retryAfter ?? 2) * 1000));
      if (pace && res.spentFor !== undefined) pace.hold(res.spentFor * 1000);
      const wait = Math.min(READ_WAIT_MS, Math.max(READ_WAIT_MIN_MS, (res.retryAfter ?? 2) * 1000));
      const again = res.status === 429 || res.status >= 500 || res.timedOut === true;
      if (!again || signal?.aborted || resends >= READ_RESENDS || waited + wait > READ_WAITS_MS || Date.now() + wait >= end) return res;
      waited += wait;
      if (!pace) await sleep(wait, signal);
      else if (!(await pace.slot(end, sleep, signal, res.status === 429 ? 0 : wait))) return res;
    }
  };
  /** Run `runId` read every `pollMs` for up to stopReadMs, after monid took its stop (`why` its reason): its record once
   *  it has ended (its output and cost; an error said after the reason), else none. Its caller is gone, so no signal cuts
   *  it short: the read is what books its charge. None read with a stopReadMs of 0. */
  const endOf = async (runId: string, why: string): Promise<MonidAnswer | undefined> => {
    if (stopReadMs <= 0) return undefined;
    const until = Date.now() + stopReadMs;
    for (;;) {
      const read = await call("GET", `/v1/runs/${encodeURIComponent(runId)}`, undefined, undefined, Math.max(MIN_READ_MS, Math.min(STOP_MS, until - Date.now())));
      if (read.status === 200 && TERMINAL.includes(String(read.body.status))) {
        const ended = outcome(200, read.body, key);
        return typeof ended.error === "string" ? { ...ended, error: `the run ${why}; monid was asked to stop it, and then: ${ended.error}` } : ended;
      }
      const left = until - Date.now();
      if (left <= 0) return undefined;
      await sleep(Math.min(pollMs, left));
    }
  };
  /** Asks monid to stop the run `runId`, which `why` says why. One monid took the stop of is read until it has ended
   *  (endOf), for its output and cost. One monid will not stop (a 409: it ended already, or cannot be stopped) or does
   *  not answer is read once more: one that has ended answers as it ended, its output and cost; else it is said as still
   *  out, with what may be charged. */
  const stop = async (runId: string, why: string): Promise<MonidAnswer> => {
    const res = await call("POST", `/v1/runs/${encodeURIComponent(runId)}/stop`, undefined, undefined, STOP_MS);
    if (res.status === 202) return (await endOf(runId, why)) ?? { error: `the run ${why}; monid was asked to stop it, and a metered endpoint bills what it used before the stop`, runId };
    const last = await call("GET", `/v1/runs/${encodeURIComponent(runId)}`, undefined, undefined, STOP_MS);
    if (last.status === 200 && TERMINAL.includes(String(last.body.status))) return outcome(200, last.body, key);
    const refusal = res.status === 409 ? "monid would not stop it (409: it may not be stoppable)" : `monid did not take the stop (${res.status || "no answer"})`;
    return { error: `the run ${why}; ${refusal}, and it may still run and bill what it uses`, runId };
  };
  return {
    /** One page of monid's listing (GET /v1/endpoints): `items`, and `cursor` for the next page when there is one. */
    endpoints: async (cursor: string | undefined, signal?: AbortSignal) => answer(await read("GET", `/v1/endpoints?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, signal)),
    inspect: async (args: { provider: string; endpoint: string }, signal?: AbortSignal) => answer(await read("POST", "/v1/inspect", args, signal)),
    /** A usage probe can execute at maxCost zero. Only a terminal receipt for that exact run
     * can supply its missing charge. Retry the read alone, within the caller's deadline. */
    async receiptCost(runId: string, signal: AbortSignal) {
      let ended = false;
      const path = `/v1/runs/${encodeURIComponent(runId)}`;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await sleep(150, signal);
        if (signal.aborted) break;
        const res = await call("GET", path, undefined, signal, Math.min(requestMs, 600));
        if (res.status !== 200 || res.body.runId !== runId || !TERMINAL.includes(String(res.body.status))) continue;
        ended = true;
        const cost = costOf(res.body);
        if (cost && cost.currency === "USD" && Number.isFinite(cost.value) && cost.value >= 0) return { cost, ended };
      }
      return { cost: undefined, ended };
    },
    /** One run, `maxCost` its most in USD when given: monid refuses a run whose estimate is above it, unrun and
     *  uncharged (400 MAX_COST_EXCEEDED), naming the estimate (estimateOf); so maxCost 0 reads the estimate of a run
     *  that is not free, and runs one monid estimates at $0. It is sent in whole micro-dollars (monid takes at most 6
     *  decimals), rounded down, so it never allows more than given. */
    async run(args: { provider: string; endpoint: string; input?: Json; maxCost?: number }, signal?: AbortSignal,
      options?: { retryEstimate?: boolean; replied: (status: number, asks: number) => void }): Promise<MonidAnswer> {
      const maxCost = args.maxCost === undefined ? {} : { maxCost: Math.floor(args.maxCost * 1e6 + 1e-6) / 1e6 };
      const body = { provider: args.provider, endpoint: args.endpoint, input: args.input ?? {}, ...maxCost };
      const started = Date.now();
      const deadline = started + waitMs;
      const clock = performance.now();
      let first = await call("POST", "/v1/run", body, signal, waitMs);
      let asks = 1;
      // A fixed-price call can also have maxCost zero. Only the estimate step opts in.
      if (options?.retryEstimate && args.maxCost === 0) {
        const elapsed = () => Math.max(Date.now() - started, performance.now() - clock);
        for (const wait of [1_000, 3_000]) {
          if (!bareServerError(first) || signal?.aborted || elapsed() + wait > 20_000) break;
          await sleep(wait, signal);
          if (signal?.aborted || elapsed() > 20_000) break;
          asks++;
          first = await call("POST", "/v1/run", body, signal, 10_000);
        }
      }
      options?.replied(first.status, asks);
      if (first.status === 0) return { error: `${first.body.message}: the run may have gone ahead at monid, and is not sent again` };
      if (first.status !== 202 || typeof first.body.runId !== "string") {
        const answered = outcome(first.status, first.body, key, first.retryAfter);
        const estimate = first.status === 400 ? namedEstimate(first.body) : undefined;
        return estimate === undefined ? answered : Object.assign(answered, { [ESTIMATE]: estimate });
      }
      const runId = first.body.runId;
      // Since when monid's reads of the run have failed (no answer, a 429 or a 5xx), and the last one's status.
      let unreadSince: number | undefined;
      let unread = 0;
      const unreadLeftAt = (at: number) => unreadSince === undefined ? unreadMs : unreadMs - (at - unreadSince);
      const tooShortForRead = (left: number) => unreadSince !== undefined && left < MIN_READ_MS;
      for (let record = first.body; ; ) {
        if (TERMINAL.includes(String(record.status))) return outcome(200, record, key);
        if (signal?.aborted) return stop(runId, "was stopped by the caller");
        if (Date.now() >= deadline) return stop(runId, `did not end in ${waitMs / 1000} s`);
        const left = unreadLeftAt(performance.now());
        if (unreadSince !== undefined && left <= 0) return stop(runId, `could not be read for ${Math.round(unreadMs / 1000)} s (monid's last read: ${unread || "no answer"})`);
        // Count from the first failed read's send time, on the same clock as the read timer. If another read cannot
        // fit its minimum, wait for the rest of the unread window without polling.
        const wait = unreadSince === undefined ? pollMs : tooShortForRead(left) ? left : Math.min(pollMs, left);
        await sleep(Math.max(0, Math.min(wait, deadline - Date.now())), signal);
        // Past the deadline, or stopped, the stop goes now: a read here would hold it while the paid run goes on.
        const wall = Date.now();
        const sent = performance.now();
        const remaining = unreadLeftAt(sent);
        if (signal?.aborted || wall >= deadline || remaining <= 0 || tooShortForRead(remaining)) continue;
        const polled = await call("GET", `/v1/runs/${encodeURIComponent(runId)}`, undefined, signal, Math.min(requestMs, Math.max(MIN_READ_MS, deadline - wall), Math.max(MIN_READ_MS, Math.ceil(remaining))));
        // A read is safe to repeat: no answer, a 429 or a 5xx is read again until the deadline; any other refusal ends it.
        if (polled.status === 200) (record = polled.body), (unreadSince = undefined);
        else if (polled.status >= 400 && polled.status < 500 && polled.status !== 429) return { ...failure(polled.status, polled.body), runId };
        else (unreadSince ??= sent), (unread = polled.status);
      }
    },
  };
}

/** `answer` as the model reads it: JSON, cut at CLIP characters, the whole then filed in the run's evidence/monid/
 *  through its Workspace (by run id, else by `label` and the time) and the cut saying where. A copy that cannot be filed
 *  (a full disk, a link in the way, which the Workspace never writes through) still answers, cut and saying so: the
 *  answer may have been paid for. */
export async function monidText(answer: MonidAnswer, work: Workspace, label: string): Promise<string> {
  const text = JSON.stringify(answer);
  if (text.length <= CLIP) return text;
  const runId = typeof answer.runId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(answer.runId) ? answer.runId : undefined;
  const name = `${runId ?? `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`}.json`;
  const cut = `${text.slice(0, CLIP)}\n[cut at ${CLIP} of ${text.length} characters; `;
  try {
    await work.write(`evidence/monid/${name}`, text);
  } catch (error) {
    // The Workspace's code and the port's line for it, never the error's message, which names paths.
    return `${cut}the whole answer could not be saved (${workspaceErrorWords(error) ?? (error as { code?: string })?.code ?? "write failed"})]`;
  }
  return `${cut}the whole answer is in the run's files at ${toldPath(work, `evidence/monid/${name}`)}]`;
}

/** The fixed USD price of one call priced `price` (monid's listing): a per-call amount, and its flat fee when it has
 *  one: a call's hold and maxCost. Undefined for every other price, which is priced by usage: per result, per unit,
 *  metered, a matrix (its variant picks a rate per unit of the call's own input) and a tiered price (its tier is picked
 *  by the call's input or output), each held at monid's estimate for the call's input (runner/monid-run.ts); and for a
 *  price in another currency. */
export function fixedUsd(price: unknown): number | undefined {
  if (!isObject(price) || price.type !== "PER_CALL") return undefined;
  const amount = money(price.amount);
  if (amount?.currency !== "USD" || !(amount.value >= 0)) return undefined;
  if (price.flatFee === undefined) return amount.value;
  const fee = money(price.flatFee);
  return fee?.currency === "USD" && fee.value >= 0 ? amount.value + fee.value : undefined;
}

/** The reason of a save's warning (usageWords). */
export const PRICED_BY_USAGE = "priced_by_usage";
/** The save's warning for the endpoint `tool`, priced by usage (no fixed USD price: fixedUsd is undefined). */
export const usageWords = (tool: string) =>
  `${tool} is priced by usage: monid can't cap what it charges, so a call can cost more than its estimate and more than the run's cap allows.`;

/** `schema` moved from a document's root to the JSON pointer `at`: each local reference to a place in it (`#`, `#/…`)
 *  rebased onto `at`, so `#/$defs/Person` reads `#/properties/body/$defs/Person`. A schema with its own `$id` is a
 *  resource of its own, whose local references resolve inside it: it and all under it are left as they are. A keyword
 *  whose value is data (VALUE_KEYWORDS: `const`, `enum`, ...) is left as it is, a `$ref` in it being part of a value the
 *  endpoint takes; under a keyword that maps names to schemas (NAMED_SCHEMAS: `properties`, `$defs`, ...), each name is
 *  a name, never a keyword, and each schema under it is walked. */
const rebased = (schema: unknown, at: string): unknown => {
  if (Array.isArray(schema)) return schema.map((item) => rebased(item, at));
  if (!isObject(schema) || typeof schema.$id === "string") return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => {
    if (key === "$ref" && typeof value === "string" && (value === "#" || value.startsWith("#/"))) return [key, `#${at}${value.slice(1)}`];
    if (VALUE_KEYWORDS.has(key)) return [key, value];
    if (NAMED_SCHEMAS.has(key) && isObject(value)) return [key, Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, rebased(sub, at)]))];
    return [key, rebased(value, at)];
  }));
};
/** JSON Schema keywords whose value is data, not a schema. */
const VALUE_KEYWORDS = new Set(["const", "enum", "default", "examples", "example"]);
/** JSON Schema keywords whose value maps names to schemas. */
const NAMED_SCHEMAS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/** An endpoint's input schema as one tool's (inspect's `input`: `pathParams`, `queryParams`, `body`, each a JSON
 *  Schema): an object of those parts, each required that requires a field, its local references rebased. */
function inputSchema(input: unknown): Json {
  const parts = isObject(input) ? input : {};
  const properties: Record<string, Json> = {};
  const required: string[] = [];
  for (const part of ["pathParams", "queryParams", "body"]) {
    if (!isObject(parts[part])) continue;
    const { $schema: _schema, ...schema } = rebased(parts[part], `/properties/${part}`) as Json;
    properties[part] = schema;
    if (Array.isArray(schema.required) && schema.required.length) required.push(part);
  }
  return { type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) };
}

/** Why a save's monid grants cannot be pinned, each by its grant; or the pin, with a warning for each endpoint priced by
 *  usage it holds (PRICED_BY_USAGE) and for each that does what the built-in web_search or web_fetch granted beside it
 *  does (BUILT_IN_WEB_REASON), each by the grant that named it or its wildcard: the save's warnings. */
type MonidPinOutcome = { pin: MonidPinBody; warnings: { tool: string; reason: string; message: string }[] } | { refused: MonidRefusal[] };
/** Why a save could not pin a monid grant, in words, and what monid's read of it said (`cause`): MONID_UNREAD or
 *  MONID_REFUSED. A refusal by a rule of this server's (no key, a wildcard past MONID_WILDCARD_MAX, two endpoints
 *  under one wire name, an input the harness refuses) has none. */
export type MonidRefusal = { tool: string; message: string; cause?: typeof MONID_UNREAD | typeof MONID_REFUSED };
/** The field reason of a grant refused only because its read got no answer it could use then: monid out of reach, no
 *  answer in time (the save's, a request's, monid's hold on the key), 408, 429 or a 5xx. The same save sent again may
 *  pin it. Its words say its listing "could not be read". */
export const MONID_UNREAD = "unread";
/** The field reason of a grant monid refused to read: the key (401), the wallet (402), the endpoint (403, another 4xx),
 *  or one it does not list (404, a provider it lists nothing for). Sending the same save again does not pin it. Its
 *  words never say "could not be read". */
export const MONID_REFUSED = "refused";
/** Whether a read that answered `status` (none: never answered) may answer otherwise when read again. */
const unreadStatus = (status: unknown) => typeof status !== "number" || status === 0 || status === 408 || status === 429 || status >= 500;

/** When one server's saves may send a key's next read (monidReads). */
export type MonidPace = {
  /** Waits for the key's next send, by `sleep`: false, with nothing reserved, when it would come at or past `end` or
   *  the caller stops. `after`: the read's own wait first (a 5xx's, or an unanswered read's). */
  slot(end: number, sleep: NonNullable<MonidOptions["sleep"]>, signal?: AbortSignal, after?: number): Promise<boolean>;
  /** When (epoch ms) the key's next read may be sent, `after` ms from now at the soonest. */
  due(after?: number): number;
  /** No read on the key is sent for `ms`: monid holds it. */
  hold(ms: number): void;
};
/** One server's reads of monid's listing and inspects, shared by its saves, and the pace of each key's (monidReads). */
export type MonidReads = Map<string, { answer: Promise<unknown>; at?: number; keep?: number }> & { readonly paces: Map<string, MonidPace>; readonly pace: { windowMs: number; limit: number } };
/** The reads one server's saves share, by key and what is read: a read out now is joined, not sent again, and one that
 *  answered is reused for SHARED_READ_MS (an inspect for PIN_READ_MS). One that failed is dropped once it ends: the
 *  next save reads anew. Each key's reads are paced (monidPace): at most `limit` in any `windowMs`. */
export const monidReads = (pace: { windowMs: number; limit: number } = { windowMs: PACE_WINDOW_MS, limit: PACE_LIMIT }): MonidReads =>
  Object.assign(new Map(), { paces: new Map<string, MonidPace>(), pace });
/** The pace of one key's reads: at most `limit` sent in any `windowMs`, each at once while there is room, and none while
 *  monid holds the key. */
export function monidPace({ windowMs, limit }: { windowMs: number; limit: number }): MonidPace {
  /** When each read inside the last window went or is to go, in order. */
  const sends: number[] = [];
  let heldUntil = 0;
  const dueAt = (now: number, after: number) => {
    while (sends.length && sends[0]! <= now - windowMs) sends.shift();
    // The window ending at a send holds at most `limit`: the `limit`th latest send is a window before it at least.
    return Math.max(now + after, heldUntil, sends.length >= limit ? sends[sends.length - limit]! + windowMs : 0);
  };
  const due = (after = 0) => dueAt(Date.now(), after);
  return {
    due,
    async slot(end, sleep, signal, after = 0) {
      for (;;) {
        const now = Date.now();
        const at = dueAt(now, after);
        if (at >= end || signal?.aborted) return false;
        let i = sends.length;
        while (i > 0 && sends[i - 1]! > at) i--;
        sends.splice(i, 0, at);
        if (at > now) await sleep(at - now, signal);
        // A hold that came while this read waited (another read's 429) moves it past the hold: its place is given back,
        // and it waits again, or is not sent when the hold runs past its save's time.
        if (!signal?.aborted && heldUntil <= at) return true;
        const mine = sends.indexOf(at);
        if (mine >= 0) sends.splice(mine, 1);
        if (signal?.aborted) return false;
        after = 0;
      }
    },
    hold(ms) {
      heldUntil = Math.max(heldUntil, Date.now() + ms);
    },
  };
}
/** The pace `reads` keeps for the key `keyId` names, made at its first read. */
function paceOf(reads: MonidReads, keyId: string): MonidPace {
  let pace = reads.paces.get(keyId);
  if (!pace) reads.paces.set(keyId, (pace = monidPace(reads.pace)));
  return pace;
}

/** `read`'s answer, shared through `reads` under `id` (monidReads): joined while it is out, kept while `kept` says it
 *  answered. A save that joins a read another started waits on it until its own `end` at most, then has `late()`.
 *  Without `reads`, read alone. */
function sharedRead<T>(reads: MonidReads | undefined, id: string, read: () => Promise<T>, kept: (answer: T) => boolean, end: number, late: () => T, keep = SHARED_READ_MS): Promise<T> {
  if (!reads) return read();
  const now = Date.now();
  for (const [one, entry] of reads) if (entry.at !== undefined && now - entry.at >= (entry.keep ?? SHARED_READ_MS)) reads.delete(one);
  const had = reads.get(id);
  if (had) {
    if (had.at !== undefined) return had.answer as Promise<T>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lateness = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(late()), Math.max(0, end - now))));
    return Promise.race([had.answer as Promise<T>, lateness]).finally(() => clearTimeout(timer));
  }
  const entry: { answer: Promise<T>; at?: number; keep?: number } = {
    keep,
    answer: read().then(
      (answer) => {
        if (reads.get(id) !== entry) return answer;
        if (kept(answer)) entry.at = Date.now();
        else reads.delete(id);
        return answer;
      },
      (error: unknown) => {
        if (reads.get(id) === entry) reads.delete(id);
        throw error;
      },
    ),
  };
  reads.set(id, entry);
  return entry.answer;
}

/** The monid grants among `grants` pinned against monid's listing on `key` (pinned at a save, never at a run): each
 *  provider's wildcard read as the endpoints monid lists for it now (at most MONID_WILDCARD_MAX), each endpoint inspected
 *  for its description, input and price; a grant `previous` made too carries its pin, unread (as server.ts mcpListingOf).
 *  A grant monid lists nothing for is refused, as is every grant to read with no key or monid unreadable. An endpoint
 *  with no fixed price (fixedUsd) is pinned with none, and warned of (usageWords). Undefined when no grant is monid's.
 *  With `shared` (monidReads), the listing and each inspect are read once for the saves that ask at once. */
export async function pinMonid(grants: readonly string[], options: { key: string | undefined; fetch?: typeof fetch; signal?: AbortSignal; sleep?: MonidOptions["sleep"]; shared?: MonidReads; budgetMs?: number; previous?: { grants: readonly string[]; pin: MonidPinBody | null } }): Promise<MonidPinOutcome | undefined> {
  // The save's reads stop READ_BUDGET_MS (or `budgetMs`) after it starts, a wait on another save's read included.
  const readsEnd = Date.now() + (options.budgetMs ?? READ_BUDGET_MS);
  const pin: Record<string, MonidPinBody[string]> = {};
  const before = options.previous;
  const named = grants.flatMap((tool) => {
    const parsed = parseToolName(tool);
    if (parsed?.kind !== "monid" && parsed?.kind !== "monid-provider") return [];
    // Carried: each endpoint the previous pin holds under this grant (the gate's keys, as the run's tools are read).
    const kept = before?.grants.includes(tool) ? Object.entries(before.pin ?? {}).filter(([endpoint]) => endpoint === tool || (parsed.kind === "monid-provider" && monidNameOf(endpoint)?.provider === parsed.provider)) : [];
    for (const [endpoint, one] of kept) pin[endpoint] = one;
    return [{ tool, parsed, read: !kept.length }];
  });
  if (!named.length) return undefined;
  // A named grant of an endpoint a kept wildcard carried is carried with it.
  const reads = named.filter((grant) => grant.read && !(grant.parsed.kind === "monid" && pin[grant.tool]));
  if (reads.length && !options.key) return { refused: reads.map(({ tool }) => ({ tool, message: `${tool} is pinned to what monid lists when the agent is saved, and there is no monid key here to read it with: save the monid key in Settings → API Keys first.` })) };
  const refused = reads.length ? await readPins(reads, pin, { ...options, key: options.key!, readsEnd }) : [];
  // Two endpoints the harnesses would call by one name (wireName folds `.` and `/`): neither could be told apart.
  const wires = new Map<string, string>();
  for (const tool of Object.keys(pin).sort()) {
    const other = wires.get(wireName(tool));
    if (other) refused.push({ tool, message: sameWireWords(tool, other, wireName(tool)) });
    wires.set(wireName(tool), tool);
  }
  if (refused.length) return { refused };
  const endpoints = Object.keys(pin).sort();
  // An endpoint priced by usage, said at the grant that names it, else at its provider's wildcard.
  const grantOf = (endpoint: string) => (grants.includes(endpoint) ? endpoint : `monid:${monidNameOf(endpoint)!.provider}/*`);
  const usage = endpoints.filter((tool) => pin[tool]!.usd === null).map((tool) => ({ tool: grantOf(tool), reason: PRICED_BY_USAGE, message: usageWords(tool) }));
  // An endpoint the built-in web tools already cover (tool-names.ts MONID_WEB), granted beside one: one warning at the
  // grant that pinned it, a provider's wildcard said once for all of its endpoints, in the console card's words
  // (builtInWebWords of the grant).
  const web = grants.flatMap((grant) => {
    const covers = endpoints.some((tool) => grantOf(tool) === grant && builtInWebWords(tool, grants) !== undefined);
    const message = covers ? builtInWebWords(grant, grants) : undefined;
    return message ? [{ tool: grant, reason: BUILT_IN_WEB_REASON, message }] : [];
  });
  return { pin: Object.fromEntries(endpoints.map((tool) => [tool, pin[tool]!])), warnings: [...usage, ...web] };
}

/** The grants `reads` read against monid's listing into `pin`; why each that could not be is refused. */
async function readPins(named: readonly { tool: string; parsed: ToolName }[], pin: Record<string, MonidPinBody[string]>, options: { key: string; fetch?: typeof fetch; signal?: AbortSignal; sleep?: MonidOptions["sleep"]; shared?: MonidReads; readsEnd: number }): Promise<MonidRefusal[]> {
  const { readsEnd } = options;
  // monid's own words, which a save's refusal returns to its caller: the key they were read with cut from them, in
  // every form a run's error is redacted of (key-refusal.ts redacted).
  const key = options.key;
  const said = (error: unknown) => redacted(String(error), [key]);
  // The shared reads are told apart by a digest of the key they were read with, never the key.
  const keyId = createHash("sha256").update(key).digest("hex");
  const client = monidClient({ key, readsEnd, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.sleep ? { sleep: options.sleep } : {}), ...(options.shared ? { pace: paceOf(options.shared, keyId) } : {}) });
  const refused: MonidRefusal[] = [];
  // Each endpoint to pin, by catalog name: each wildcard's provider's as monid lists them, then the grants' own.
  const wanted = new Map<string, { provider: string; endpoint: string }>();
  const providers = new Set(named.flatMap(({ parsed }) => (parsed.kind === "monid-provider" ? [parsed.provider] : [])));
  if (providers.size) {
    // Every provider's endpoints, every page, a bounded number of them: monid's listing is not filtered by provider.
    const listing = await sharedRead(options.shared, `${keyId} listing`, async (): Promise<{ listed: Map<string, string[]> } | { error: string; status?: number }> => {
      const listed = new Map<string, string[]>();
      for (let cursor: string | undefined, page = 0; (page === 0 || cursor) && page < 500; page++) {
        const res = await client.endpoints(cursor, options.signal);
        if (res.error !== undefined) return { error: res.error, ...(typeof res.status === "number" ? { status: res.status } : {}) };
        for (const item of Array.isArray(res.items) ? res.items : []) {
          if (isObject(item) && typeof item.provider === "string" && typeof item.endpoint === "string") {
            const endpoints = listed.get(item.provider) ?? [];
            listed.set(item.provider, endpoints);
            endpoints.push(item.endpoint);
          }
        }
        cursor = typeof res.cursor === "string" && res.cursor ? res.cursor : undefined;
      }
      return { listed };
    }, (answer) => "listed" in answer, readsEnd, () => ({ error: OUT_OF_TIME }));
    if ("error" in listing) return named.map(({ tool }) => (unreadStatus(listing.status) ? { tool, message: `${tool} could not be pinned: monid's listing could not be read (${said(listing.error)}).`, cause: MONID_UNREAD } : { tool, message: `${tool} could not be pinned: monid refused to list its endpoints (${said(listing.error)}).`, cause: MONID_REFUSED }));
    const { listed } = listing;
    for (const { tool, parsed } of named) {
      if (parsed.kind !== "monid-provider") continue;
      const endpoints = listed.get(parsed.provider) ?? [];
      if (!endpoints.length) refused.push({ tool, message: `monid lists no endpoint of a provider ${parsed.provider}.`, cause: MONID_REFUSED });
      else if (endpoints.length > MONID_WILDCARD_MAX) refused.push({ tool, message: `monid lists ${endpoints.length} endpoints of ${parsed.provider}, more than the ${MONID_WILDCARD_MAX} one grant may pin: grant its endpoints by name, monid:${parsed.provider}/<endpoint>.` });
      else for (const path of endpoints) wanted.set(formatToolName({ kind: "monid", provider: parsed.provider, endpoint: path.replace(/^\//, "") }), { provider: parsed.provider, endpoint: path });
    }
  }
  for (const { tool, parsed } of named) if (parsed.kind === "monid") wanted.set(tool, { provider: parsed.provider, endpoint: `/${parsed.endpoint}` });
  // Each endpoint not carried already inspected, INSPECTS_AT_ONCE at a time.
  const queue = [...wanted].filter(([tool]) => !pin[tool]);
  const inspectOne = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [tool, at] = next;
      const res = await sharedRead(options.shared, `${keyId} inspect ${JSON.stringify([at.provider, at.endpoint])}`, () => client.inspect(at, options.signal), (answer) => answer.error === undefined, readsEnd, (): MonidAnswer => ({ error: OUT_OF_TIME }), PIN_READ_MS);
      if (res.status === 404) refused.push({ tool, message: `monid lists no endpoint ${at.endpoint} of a provider ${at.provider}.`, cause: MONID_REFUSED });
      else if (res.error !== undefined && unreadStatus(res.status)) refused.push({ tool, message: `${tool} could not be pinned: monid's listing of it could not be read (${said(res.error)}).`, cause: MONID_UNREAD });
      else if (res.error !== undefined) refused.push({ tool, message: `${tool} could not be pinned: monid refused to read it (${said(res.error)}).`, cause: MONID_REFUSED });
      else pin[tool] = { description: [res.description, res.summary].find((said): said is string => typeof said === "string" && said.trim() !== "")?.trim() ?? `${at.provider} ${at.endpoint}, an endpoint of monid's.`, input: inputSchema(res.input), usd: fixedUsd(res.price) ?? null };
    }
  };
  await Promise.all(Array.from({ length: Math.min(INSPECTS_AT_ONCE, queue.length) }, inspectOne));
  return refused;
}
