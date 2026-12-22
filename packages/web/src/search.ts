// web_search's one answer shape (Search), its bounds, and searchInTurn: a call asks its backends in order, each behind
// a breaker of its own. A quota answer turns a backend off until the reset it names, else for the breaker's life; a rate
// limit holds it for the wait it named (60 s when none), and one naming a wait past 15 minutes turns it off for that
// wait. A backend that fails, answers no results, is held or is off passes the call to the next.
import { cutAt } from "./page.js";
import type { SearchProvider } from "./providers/registry.js";

/** The most of one keyword query a search sends (Parallel's own bound on a query). */
export const QUERY_MAX = 200;
/** The most of a search's objective, its goal in plain words, a search sends. */
export const OBJECTIVE_MAX = 1_000;
/** The most keyword queries a search keeps (Parallel's own bound). */
export const QUERIES_MAX = 5;
export const RESULTS_MAX = 25;
export const RESULTS_DEFAULT = 10;
/** The most of a result's text its snippet keeps. */
export const SNIPPET_MAX = 3_000;
/** The most of the provider's own short answer (`text`) a search keeps (serve's hosted-search.ts). */
export const ANSWER_MAX = 4_000;
/** The most characters a search's answer takes, its citing line included: about RESULTS_MAX results with whole snippets,
 *  under the host's result bound (HOST_RESULT_MAX_CHARS), which the host-bounds test holds it to. */
export const SEARCH_MAX_CHARS = 100_000;
/** What a web_search call answers while its provider is off (offUntil): it is not asked until its limit resets, if in
 *  this run at all. */
export const SEARCH_UNAVAILABLE = "search is unavailable for the rest of this run; answer from what you have";
/** What a call answers while a rate limit's wait holds, `seconds` of it left. */
export const searchBusy = (seconds: number): string => `search is busy; try again in ${seconds} s, or answer from what you have`;
/** The wait a rate limit holds a run's search for when no Retry-After reaches here. */
const DEFAULT_WAIT_MS = 60_000;
/** The longest wait a rate limit holds a run's search for: 15 minutes. A wait named past it is a spent count with its
 *  reset (keyless Exa's daily count answers a 429 naming the hours to midnight): the provider is off until then. */
const MAX_WAIT_MS = 15 * 60_000;

/** `relevance`, where the judge ranks (not where it drops): how likely the result holds what the search asks for, 0
 *  to 1. */
export type Hit = { url: string; title: string; snippet: string; published?: string; relevance?: number };
/** A search's answer: the provider that served it, the objective and the queries it was asked (searchArgs), the
 *  earliest publish date its results were kept to (`after`, where the search asked one) and how many of the provider's
 *  results that date left out (`dropped`, where it left any out), and its results; or why there are none. */
export type Search = { provider: SearchProvider; objective: string; queries: string[]; after?: string; dropped?: number; results: Hit[]; text?: string; omitted?: number } | { error: string; withheld?: true; retryable?: true };
/** What a provider's failure said of the run's search: out of quota (until the reset `retryAfter` names, if it names
 *  one), or rate-limited, with the wait it named as it handed it back (a Retry-After header's value, delta-seconds or an
 *  HTTP date, or Exa's seconds). `repeatIsQuota`, the
 *  server's mark on keyless Exa's limit naming no wait alone (exaLimitOf): Exa answers its daily count running out as
 *  that limit, so the same answer again once a wait has passed is that count (searchBreaker). */
export type Limit = { kind: "quota"; retryAfter?: string | number } | { kind: "rate"; retryAfter?: string | number; repeatIsQuota?: true };
/** Why a provider gave no answer, by class: `infra` (no answer: a timeout, a connection or the endpoint failing, a 5xx),
 *  `quota` (a quota spent: credit, a daily limit), `rate` (a rate limit), `refused` (not sent or not served: no key, the
 *  key refused, the cap's refusal, the public-host guard), `not_text` (the provider read the page and gave no text),
 *  `error` (any other answer it gave that is no result). */
export type FailureClass = "infra" | "quota" | "rate" | "error" | "refused" | "not_text";
/** A failure typed: its class, a machine code (the provider's own where it names one, else ours: upper-case words joined
 *  by underscores) and the message in our words. `covers: "key"` marks a quota spent for the whole key (keyless: the
 *  host's allowance), which holds both of the provider's tools; with none, a limit holds the tool that met it alone. */
export type Failure = { class: FailureClass; code: string; message: string; covers?: "key" };
/** A failure as a provider answers one: the message as `error`, the failure typed, and the limit it met, if any. */
export type Failed = { error: string; failure: Failure; limit?: Limit };
/** `message` typed as `kind` with `code`. */
export const failure = (kind: FailureClass, code: string, message: string): Failure => ({ class: kind, code, message });
/** `message` failed as `kind` with `code`, and `limit` where one was met. */
export const failed = (kind: FailureClass, code: string, message: string, limit?: Limit): Failed => ({ error: message, failure: failure(kind, code, message), ...(limit ? { limit } : {}) });
/** `failed` marked as a quota of the whole key (Failure.covers). */
export const keyWide = (one: Failed): Failed => ({ ...one, failure: { ...one.failure, covers: "key" } });
/** `value` without its typed failure: what an exported call answers, as it did before failures were typed. */
export function bare<T>(value: T): T {
  if (typeof value !== "object" || value === null || !("failure" in value)) return value;
  const { failure: _typed, ...rest } = value as T & { failure: unknown };
  return rest as T;
}
/** A Search, and the failure and limit its provider answered, if any: the run's breaker reads `limit` (searchBreaker),
 *  the receipt `failure`, the model the Search alone. `worded`: the error is the provider's words for the model about the
 *  limit it met (a keyless search's, a caller's Words among them), which the breaker passes on where its own would say
 *  no more; else a limit's error is said in the breaker's words. */
export type Searched = { answer: Search; failure?: Failure; limit?: Limit; worded?: true };
/** A failed search as searchInTurn reads it. */
export const searchFailed = ({ error, failure, limit }: Failed): Searched => ({ answer: { error }, failure, ...(limit ? { limit } : {}) });

/** The wait a Retry-After names, in ms from `nowMs` (negative for a date already passed): delta-seconds or an HTTP date,
 *  or a number of seconds; undefined when it names neither. The one reading of a Retry-After here. */
export function retryAfterMs(retryAfter: string | number | undefined, nowMs: number): number | undefined {
  const said = typeof retryAfter === "string" ? retryAfter.trim() : retryAfter;
  const ms = typeof said === "number" ? said * 1_000 : said && /^\d+$/.test(said) ? Number(said) * 1_000 : said ? Date.parse(said) - nowMs : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/** The wait a breaker holds for `retryAfter` (retryAfterMs): none named, 60 s; a date already passed, none; never more
 *  than 15 minutes (MAX_WAIT_MS: a longer one turns its provider off, offUntil). */
export function waitOf(retryAfter: string | number | undefined, nowMs: number): number {
  const ms = retryAfterMs(retryAfter, nowMs);
  return ms === undefined ? DEFAULT_WAIT_MS : Math.min(Math.max(ms, 0), MAX_WAIT_MS);
}

/** When `limit`, met at `nowMs`, turns its provider off: the time it may be asked again (Infinity: not in the breaker's
 *  life), or undefined when the limit only holds it for a wait (waitOf). A quota is off until the reset it names, else
 *  for good; a rate limit naming a wait past MAX_WAIT_MS is off until that wait ends. */
export function offUntil(limit: Limit, nowMs: number): number | undefined {
  const ms = retryAfterMs(limit.retryAfter, nowMs);
  if (limit.kind === "quota") return ms === undefined ? Number.POSITIVE_INFINITY : nowMs + Math.max(ms, 0);
  return ms !== undefined && ms > MAX_WAIT_MS ? nowMs + ms : undefined;
}

/** A breaker on one backend, read at `now`. `read` takes a search and its limit: a quota answer, or a rate limit naming
 *  a wait past 15 minutes, turns it off (offUntil); a shorter rate limit opens a wait, never shrinking one already open;
 *  a repeatIsQuota limit after an earlier one whose wait has passed, with no success between, is a quota answer. The
 *  call that met a limit keeps any results it has; with none it answers `heldWords`, as the next call would, never the
 *  provider's words for the limit. `trip` takes a limit met with no search (a failed read's, a hold known at the start)
 *  as `read` takes one, and `failure`, where given, says whether it covers the provider's key (withKeyBreaker).
 *  `heldWords`: what web_search answers a call it holds, unsent (SEARCH_UNAVAILABLE once off, searchBusy for the
 *  seconds left of a wait), none while open. `holding`: what holds it, for any tool's words. */
export type Breaker = {
  read(searched: Searched): Search;
  trip(limit: Limit, failure?: Failure): void;
  heldWords(): string | undefined;
  off(): boolean;
  left(): number;
  holding(): Holding | undefined;
};
/** What holds a breaker now: the kind of the limit that last held it, and when it may be asked again (Infinity: not in
 *  the breaker's life). */
export type Holding = { kind: Limit["kind"]; until: number };
/** A breaker not off: `open` (asked), or `waiting` out a rate limit's wait until `until`. `marked`: a marked rate limit
 *  (Limit.repeatIsQuota, keyless Exa's) opened a wait with no search answering since; open and marked, that wait has
 *  passed, so the next marked limit is the count spent. */
export type BreakerOn = { state: "open"; marked: boolean } | { state: "waiting"; until: number; marked: boolean };
/** A breaker's state: on (BreakerOn), or `off` until `until` (Infinity: for the breaker's life) by a limit of `kind`,
 *  with `under` the state it is in once that ends (a wait met while off can outlast it). Each state holds until its
 *  `until`; at it, it is what it was under (settled). */
export type BreakerState = BreakerOn | { state: "off"; until: number; kind: Limit["kind"]; under: BreakerOn };
export const BREAKER_OPEN: BreakerState = Object.freeze({ state: "open", marked: false });

/** `state` at `now`: a wait or an off whose end has come gives way to what it held over. */
function settled(state: BreakerState, now: number): BreakerState {
  const on = (one: BreakerOn): BreakerOn => (one.state === "waiting" && one.until <= now ? { state: "open", marked: one.marked } : one);
  if (state.state !== "off") return on(state);
  return state.until > now ? { ...state, under: on(state.under) } : on(state.under);
}
const onOf = (state: BreakerState): BreakerOn => (state.state === "off" ? state.under : state);
/** Whether `limit` met at `now` is a marked limit after a marked wait has passed with no search answering since: the
 *  count is spent, a quota for good. */
const spent = (state: BreakerState, limit: Limit, now: number): boolean => {
  const on = onOf(settled(state, now));
  return limit.kind === "rate" && limit.repeatIsQuota === true && on.state === "open" && on.marked;
};

/** The state after `met` at `now`: "answered", a search answered (no error), which clears the mark; or a limit. A limit
 *  that turns it off (offUntil) does so unless an off ending later already holds it, keeping the state under it; a
 *  spent count (a marked limit past its marked wait) is off for good, a quota; any other opens a wait, never shrinking
 *  one already open, under the off if one holds. */
export function next(state: BreakerState, met: Limit | "answered", now: number): BreakerState {
  const at = settled(state, now);
  const on = onOf(at);
  const over = (under: BreakerOn): BreakerState => (at.state === "off" ? { ...at, under } : under);
  if (met === "answered") return over(on.state === "open" ? { state: "open", marked: false } : { ...on, marked: false });
  const till = offUntil(met, now);
  if (till !== undefined) return till <= now || (at.state === "off" && till < at.until) ? at : { state: "off", until: till, kind: met.kind, under: on };
  if (spent(at, met, now)) return { state: "off", until: Number.POSITIVE_INFINITY, kind: "quota", under: on };
  const marked = on.marked || (met.kind === "rate" && met.repeatIsQuota === true);
  const until = Math.max(on.state === "waiting" ? on.until : 0, now + waitOf(met.retryAfter, now));
  return over(until > now ? { state: "waiting", until, marked } : { state: "open", marked });
}

/** Of two holds, the one that ends last: a provider held by both may be asked again only when that one ends. */
const later = (a: Holding | undefined, b: Holding | undefined): Holding | undefined => (!a ? b : !b ? a : b.until > a.until ? b : a);
/** What holds a breaker in `state` at `now`: its off, its wait (a rate limit's), the later of the two when both. */
export function holdingOf(state: BreakerState, now: number): Holding | undefined {
  const at = settled(state, now);
  const on = onOf(at);
  const wait = on.state === "waiting" ? { kind: "rate" as const, until: on.until } : undefined;
  return at.state === "off" ? later({ kind: at.kind, until: at.until }, wait) : wait;
}
/** The wait left of a breaker in `state` at `now`, in ms (its off aside). */
const waitLeft = (state: BreakerState, now: number): number => {
  const on = onOf(settled(state, now));
  return on.state === "waiting" ? on.until - now : 0;
};
/** `ms` of a wait as searchBusy's seconds: rounded up, at least 1. */
const busyFor = (ms: number): Search => ({ error: searchBusy(Math.max(1, Math.ceil(ms / 1_000))) });
/** What web_search says for a breaker in `state` at `now`: SEARCH_UNAVAILABLE while off, searchBusy for the seconds
 *  left of a wait, nothing while open. */
export function searchWords(state: BreakerState, now: number): Search | undefined {
  if (settled(state, now).state === "off") return { error: SEARCH_UNAVAILABLE };
  const left = waitLeft(state, now);
  return left > 0 ? busyFor(left) : undefined;
}

export function searchBreaker(now: () => number = Date.now): Breaker {
  let state = BREAKER_OPEN;
  return {
    holding: () => holdingOf(state, now()),
    heldWords: () => {
      const held = searchWords(state, now());
      return held && "error" in held ? held.error : undefined;
    },
    trip(limit) {
      state = next(state, limit, now());
    },
    off: () => settled(state, now()).state === "off",
    left: () => Math.max(0, waitLeft(state, now())),
    read({ answer, limit, worded }) {
      const at = now();
      if (!("error" in answer)) state = next(state, "answered", at);
      if (!limit) return answer;
      // A rate limit that turns it off says so in search's words, never the provider's "try again" ones.
      const offs = limit.kind === "rate" && (offUntil(limit, at) !== undefined || spent(state, limit, at));
      state = next(state, limit, at);
      // The call that met a limit answers its results if it has any (a merged search's other requests), else what a call
      // held by it answers (searchWords), never the provider's "answered 429"; a provider's own words for the model
      // (worded) stand, but for a rate limit that turns it off.
      return "error" in answer && (!worded || offs) ? (searchWords(state, at) ?? answer) : answer;
    },
  };
}
/** The line that ends a search's answer to the model, as Claude Code's WebSearch ends its own. */
export const CITE = "Cite the URL of each result you rely on.";

/** `answer` within SEARCH_MAX_CHARS, as searchText writes it with its lines after the JSON (droppedLine, CITE): whole
 *  when it fits, else without its least relevant results (the last), as many as it takes, `omitted` counting them. */
export function fitSearch(answer: Search): Search {
  if ("error" in answer) return answer;
  const room = SEARCH_MAX_CHARS - [...droppedLine(answer), CITE].reduce((chars, line) => chars + 1 + line.length, 0);
  let fitted: Search = answer;
  for (let kept = answer.results.length; JSON.stringify(fitted).length > room && kept > 0; ) {
    kept -= 1;
    fitted = { ...answer, results: answer.results.slice(0, kept), omitted: answer.results.length - kept };
  }
  return fitted;
}

/** A search as the model reads it: its JSON (fitSearch), the line saying how many results its after left out where it
 *  left any out (droppedWords), then the line asking it to cite the URLs it relies on. A refusal stands alone. Other errors use JSON. */
export function searchText(answer: Search): string {
  const fitted = fitSearch(answer);
  if ("error" in fitted) return fitted.withheld ? fitted.error : JSON.stringify(fitted);
  return renderSearch(fitted);
}

/** Render an already fitted result set so delivery and result moderation use the same lines. */
export function renderSearch(fitted: Exclude<Search, { error: string }>): string {
  return [JSON.stringify(fitted), ...droppedLine(fitted), CITE].join("\n");
}

/** The line saying how many results `answer`'s after left out (droppedWords), where it left any out; else none. */
const droppedLine = (answer: Exclude<Search, { error: string }>): string[] => (answer.dropped && answer.after ? [droppedWords(answer.dropped, answer.after)] : []);

/** `dropped` results left out by `after`, in one line: "2 results dropped by after=2026-12-11". */
export const droppedWords = (dropped: number, after: string): string => `${dropped} result${dropped === 1 ? "" : "s"} dropped by after=${after}`;

/** A result's text as its snippet: links reduced to their text, whitespace collapsed, cut at SNIPPET_MAX on a word. */
export function snippetOf(raw: string): string {
  const text = raw.replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1").replace(/\s+/g, " ").trim();
  if (text.length <= SNIPPET_MAX) return text;
  const cut = cutAt(text, SNIPPET_MAX - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > SNIPPET_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** What a search asks every provider: its objective, its keyword queries, how many results, and `after`, the earliest
 *  publish date it keeps (YYYY-MM-DD, UTC), where it asks one. */
export type SearchAsk = { objective: string; queries: string[]; n: number; after?: string };
/** `{objective, queries?, n?, after?}` (or the deprecated `{query, n?}`) as every provider takes it: the objective
 *  trimmed and cut at OBJECTIVE_MAX; the queries a list of strings, each trimmed and cut at QUERY_MAX, blanks and repeats
 *  dropped, the first QUERIES_MAX kept; n 1 to RESULTS_MAX; after a real date written YYYY-MM-DD, trimmed, no later than
 *  today in UTC at `nowMs` (afterOf), any other value dropped. A `query` stands for the objective where none is given,
 *  and for the one query where no queries are; with neither, the one query is the objective's first QUERY_MAX
 *  characters. An objective of "" asks nothing. */
export function searchArgs(args: Record<string, unknown>, nowMs: number = Date.now()): SearchAsk {
  const text = (value: unknown, max: number) => (typeof value === "string" ? cutAt(value.trim(), max) : "");
  const query = text(args.query, OBJECTIVE_MAX);
  const objective = text(args.objective, OBJECTIVE_MAX) || query;
  const given = Array.isArray(args.queries) ? args.queries.map((one) => text(one, QUERY_MAX)).filter(Boolean) : [];
  const queries = [...new Set(given.length ? given : [cutAt(query, QUERY_MAX) || cutAt(objective, QUERY_MAX)])].filter(Boolean).slice(0, QUERIES_MAX);
  const after = afterOf(args.after, nowMs);
  return { objective, queries, n: Math.max(1, Math.min(RESULTS_MAX, Math.floor(Number(args.n) || RESULTS_DEFAULT))), ...(after ? { after } : {}) };
}

/** A real calendar day written YYYY-MM-DD. */
export function isoDay(value: unknown): string | undefined {
  const date = typeof value === "string" ? value.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return undefined;
  return date;
}

/** `value` as a search's after: a string holding a real calendar date written YYYY-MM-DD (trimmed), no later than today
 *  in UTC at `nowMs`; else undefined, as a date a search cannot keep to is no filter. */
export function afterOf(value: unknown, nowMs: number = Date.now()): string | undefined {
  const date = isoDay(value);
  return date && date <= new Date(nowMs).toISOString().slice(0, 10) ? date : undefined;
}

/** The day a result says it was published, YYYY-MM-DD, or undefined where it names no day this reads. A date written
 *  first in ISO form is taken as written (the publisher's own day, its offset aside); any other naming a year and a day
 *  is read as a UTC date where it names no zone ("December 11, 2026"). A month or a year alone ("December 2026") and a
 *  relative age ("3 days ago") name no day. */
export function publishedDay(published: string | undefined): string | undefined {
  if (!published) return undefined;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(published.trim());
  if (iso) return iso[1];
  if (!/\b\d{4}\b/.test(published) || !/\b\d{1,2}\b/.test(published)) return undefined;
  const ms = [Date.parse(`${published} UTC`), Date.parse(published)].find(Number.isFinite);
  return ms === undefined ? undefined : new Date(ms).toISOString().slice(0, 10);
}

/** `answer` with each result's `published` written again from the day read in it (publishedDay, a real calendar day),
 *  and gone where it names none: a provider's own words there reach no one. */
export function datedResults(answer: Search): Search {
  if ("error" in answer) return answer;
  const results = answer.results.map(({ published, ...hit }) => {
    const day = isoDay(publishedDay(published));
    return day ? { ...hit, published: day } : hit;
  });
  return { ...answer, results };
}

/** The hosts an X status is served from, and its path: /<user>/status/<id>, any tail after the id. */
const STATUS_HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);
const STATUS_PATH = /^\/[^/]+\/status\/(\d{1,20})(?:\/|$)/;
/** The ms epoch of X's snowflake ids, and the first status id made as one: an id below it was a counter, not a time. */
const SNOWFLAKE_EPOCH_MS = 1_288_834_974_657n;
const FIRST_SNOWFLAKE_ID = 29_700_859_247n;

/** The UTC day an X or Twitter status at `url` was made, from its snowflake id: ms = (id >> 22) + the snowflake epoch.
 *  Undefined for a URL that is not a status, or an id from before snowflakes. */
function statusDay(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!STATUS_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  const id = STATUS_PATH.exec(parsed.pathname)?.[1];
  if (!id || BigInt(id) < FIRST_SNOWFLAKE_ID) return undefined;
  return new Date(Number((BigInt(id) >> 22n) + SNOWFLAKE_EPOCH_MS)).toISOString().slice(0, 10);
}

/** The day a result was published, as resultsAfter reads it: its publish date (publishedDay), else, for an X status,
 *  the day its id was made (statusDay). The id's day is the filter's alone, never written into the result. */
const resultDay = (hit: Hit): string | undefined => publishedDay(hit.published) ?? statusDay(hit.url);

/** `answer` kept to `after`, the one filter every provider's results pass: a result whose publish day is known
 *  (resultDay) and earlier is dropped, an undated one kept, and the answer says the date it kept to and how many it dropped, where it
 *  dropped any (`dropped`). The provider's short answer (`text`) was written from every result it found, so it goes when
 *  any is dropped: an answer of earlier results alone then holds nothing, and the call goes on. No after, or an error:
 *  as it is. */
export function resultsAfter(answer: Search, after: string | undefined): Search {
  if (!after || "error" in answer) return answer;
  const { provider, objective, queries, results, after: _asked, dropped: _counted, text, ...rest } = answer;
  const kept = results.filter((hit) => (resultDay(hit) ?? after) >= after);
  const dropped = results.length - kept.length;
  return { provider, objective, queries, after, ...(dropped ? { dropped } : {}), results: kept, ...(text !== undefined && !dropped ? { text } : {}), ...rest };
}

/** A backend a call of web_search asks: its name (its breaker's), and its one search, ended by `deadline`: the call's
 *  one deadline for every backend it asks (searchInTurn). */
export type Backend = { name: string; ask(deadline: AbortSignal): Promise<Searched> };
/** One backend's turn in a call: answered (`ok`), answered no results (`empty`: a search passed on to the next
 *  backend), failed (`error`: its message, the failure typed where the provider typed it, the limit it met), or held by
 *  its breaker. `dropped`: how many of its results the search's after left out, where it left any out (resultsAfter). */
export type Try = { provider: string; outcome: "ok" | "empty" | "error" | "held"; error?: string; failure?: Failure; limit?: Limit; dropped?: number; ms?: number };
/** The most one call of web_search spends across its backends together (the call's one deadline): one failing or timing
 *  out leaves the next what is left of it, never a fresh bound. Firecrawl's own bound inside it (FIRECRAWL_MS, 30 s) leaves Exa
 *  at least the rest. */
export const SEARCH_MS = 60_000;
/** A call's bounds, a test's: `searchMs`, its one deadline (SEARCH_MS); `firecrawlMs`, Firecrawl's own inside it
 *  (FIRECRAWL_MS). */
export type SearchBounds = { searchMs?: number; firecrawlMs?: number };

/** What a call stopped before any backend was asked answers (searchInTurn): the keyless backends' words for a stop. */
const SEARCH_STOPPED = "the search was stopped";

/** `name` held, in the model's words: out of quota or rate-limited, until its reset (UTC, to the second), or for the
 *  rest of the run where it named none. */
const heldWords = (name: string, holding: Holding): string =>
  `${name} is ${holding.kind === "quota" ? "out of quota" : "rate-limited"} ${Number.isFinite(holding.until) ? `until ${new Date(holding.until).toISOString().replace(/\.\d{3}Z$/, "Z")}` : "for the rest of this run"}`;

/** How many results a search's after left out of `answer` (Search.dropped): 0 for an error or none. */
const droppedOf = (answer: Search): number => ("error" in answer ? 0 : (answer.dropped ?? 0));

/** Whether a search's answer holds nothing for the model: no results and no short answer of its own (`text`). */
const emptyAnswer = (answer: Search): boolean => !("error" in answer) && !answer.results.length && !answer.text;

/** A call's search through `backends` in turn, each behind its breaker, all under one deadline (`boundMs` or `signal`):
 *  the first with results (or a short answer of its own) answers; one answering none passes the call on, and the first
 *  such answers only when no backend after it has results (the first the search's after emptied, where one was, so the
 *  answer says why it holds none). None starts on a spent deadline: one spent before any was
 *  asked answers SEARCH_STOPPED, a stopped turn of the first not held. None left: SEARCH_UNAVAILABLE
 *  where every backend is off (a lone backend's own answer where it was asked), else the last failure (one that met a
 *  limit in its breaker's words), else searchBusy for the shortest wait. */
export async function searchInTurn(backends: readonly Backend[], breakerOf: (name: string) => Breaker, signal?: AbortSignal, boundMs: number = SEARCH_MS, tries?: Try[]): Promise<Search> {
  const deadline = AbortSignal.any([AbortSignal.timeout(boundMs), ...(signal ? [signal] : [])]);
  let last: Search | undefined;
  // The answers with no results. The first decides which held backends leave the call short: every held one but its own.
  // The call's answer, if no backend after them has any, is the first the search's after emptied, else the first.
  let first: Search | undefined;
  let empty: Search | undefined;
  for (const backend of backends) {
    const breaker = breakerOf(backend.name);
    const held = breaker.heldWords();
    if (held) {
      const holding = breaker.holding();
      tries?.push({ provider: backend.name, outcome: "held", ...(holding ? { failure: failure(holding.kind, "HELD", held) } : {}), ms: 0 });
      continue;
    }
    if (deadline.aborted) {
      if (last || empty) break;
      // A call stopped before any backend was asked starts none (a paid one would be held, or sent, for nothing): its
      // turn is the stopped one the backend would have answered, in the keyless backends' words.
      tries?.push({ provider: backend.name, outcome: "error", error: SEARCH_STOPPED, failure: failure("infra", "STOPPED", SEARCH_STOPPED), ms: 0 });
      return { error: SEARCH_STOPPED };
    }
    const started = tries ? performance.now() : 0;
    const searched = await backend.ask(deadline);
    const answer = breaker.read(searched);
    const outcome = "error" in answer ? "error" : emptyAnswer(answer) ? "empty" : "ok";
    // The receipt keeps what the provider said; the model reads the breaker's words for a limit.
    tries?.push({ provider: backend.name, outcome, ...("error" in answer ? { error: "error" in searched.answer ? searched.answer.error : answer.error, ...(searched.failure ? { failure: searched.failure } : {}) } : {}), ...(searched.limit ? { limit: searched.limit } : {}), ...(!("error" in answer) && answer.dropped ? { dropped: answer.dropped } : {}), ms: Math.round(performance.now() - started) });
    if (outcome === "ok") return answer;
    // Of the answers with none, the first whose results the search's after left out stands for them, so the answer says
    // why it holds none; else the first.
    if (outcome === "empty") {
      first ??= answer;
      if (!empty || (!droppedOf(empty) && droppedOf(answer))) empty = answer;
    } else last = answer;
  }
  const breakers = backends.map((backend) => breakerOf(backend.name));
  // Each backend held now (off, or waiting out a short rate limit), in the model's words: who, why, and when it may be
  // asked again.
  const offs = backends.flatMap((backend, i) => {
    const holding = breakers[i]!.holding();
    return holding ? [{ name: backend.name, holding }] : [];
  });
  // No results while a backend is held reads as "nothing exists": the answer says the search is short of it instead.
  if (empty) {
    const others = offs.filter(({ name }) => !("provider" in first! && first.provider === name));
    if (!others.length || "error" in empty) return empty;
    return { error: `${empty.provider} found no results${empty.dropped && empty.after ? ` (${droppedWords(empty.dropped, empty.after)})` : ""}, and ${others.map(({ name, holding }) => heldWords(name, holding)).join("; ")}; search again after that or answer from what you have` };
  }
  if (breakers.every((breaker) => breaker.off())) {
    // A hold with a named reset says so; one with none keeps SEARCH_UNAVAILABLE, as does a lone backend's own words.
    const named = offs.some(({ holding }) => Number.isFinite(holding.until));
    if (backends.length === 1 && last && !("error" in last && last.error === SEARCH_UNAVAILABLE)) return last;
    if (named) return { error: `search is unavailable: ${offs.map(({ name, holding }) => heldWords(name, holding)).join("; ")}; answer from what you have` };
    return backends.length === 1 && last ? last : { error: SEARCH_UNAVAILABLE };
  }
  // A backend that turned off in this call while another only waits: the run's search is not off, so it waits.
  if (last && !("error" in last && last.error === SEARCH_UNAVAILABLE)) return last;
  return busyFor(Math.min(...breakers.filter((breaker) => !breaker.off()).map((breaker) => breaker.left())));
}

/** `own`, one tool's breaker on a provider, joined with `key`, the provider's breaker across both tools: held while
 *  either holds; a limit whose failure covers the key (Failure.covers) trips both, any other `own` alone. */
export function withKeyBreaker(own: Breaker, key: Breaker): Breaker {
  return {
    heldWords: () => own.heldWords() ?? key.heldWords(),
    read(searched) {
      if (searched.limit && searched.failure?.covers === "key") key.read(searched);
      return own.read(searched);
    },
    trip(limit, failure) {
      if (failure?.covers === "key") key.trip(limit, failure);
      own.trip(limit, failure);
    },
    off: () => own.off() || key.off(),
    left: () => Math.max(own.left(), key.left()),
    holding: () => later(own.holding(), key.holding()),
  };
}

/** Breakers by backend name, made at first use: one run's (serve's webSearchTool), or one call's (its searchFor). */
export const breakers = (now: () => number = Date.now) => {
  const made = new Map<string, Breaker>();
  return (name: string): Breaker => {
    let breaker = made.get(name);
    if (!breaker) made.set(name, (breaker = searchBreaker(now)));
    return breaker;
  };
};
