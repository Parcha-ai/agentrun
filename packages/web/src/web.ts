// One run's web search and fetch (createWeb). The providers asked are data (WebConfig.order); everything from outside
// comes in through the config. Every answer comes with a Receipt, which is never put in front of the model.
import { createHash } from "node:crypto";
import type { WebDecider } from "./decide/decider.js";
import { decideFetch, type FetchAnswer } from "./decide/fetch.js";
import { BROWSER_WINDOWS, fence, guardPage, guardParts, guardPolicy, guardWindows, type GuardCheck, type GuardMode, type GuardSetting, withheldLine, type InjectionVerdict, type PageGuard, type WallVerdict } from "./decide/page-guard.js";
import { DECIDE_MS, decisionPay, type DecisionRecord, heldOnRefusal, refusalWatch, type Sift, skipped, type StepOptions } from "./decide/record.js";
import { type Ranking, siftSearch } from "./decide/search.js";
import type { Trim } from "./decide/trim.js";
import { type Admit, missesOf, Pages, PAGES_HELD, type Readers, type WebLog, type WebRead, webFetchText, webPart, webRead } from "./fetch.js";
import { type Fee, FeeLedger, type Pay, unmetered } from "./fees.js";
import type { Guard, GuardOptions } from "./guard.js";
import { askedUrl, type Page, type Part, partProblem, URL_MAX } from "./page.js";
import { holdingWords, type NativeSearch, type ProviderRun, readerOf, type WebClient } from "./provider.js";
import type { Words } from "./providers/mcp.js";
import { kindOf } from "./providers/keyed.js";
import { type FetchProvider, type KeyedProvider, type ProviderId, providerOf, type ProviderSettings, type SearchProvider, settingsProblemsOf } from "./providers/registry.js";
import { trimmed } from "./text-urls.js";
import { type Breaker, breakers, datedResults, fitSearch, type Holding, type Limit, renderSearch, resultsAfter, withKeyBreaker, type Search, type SearchBounds, type Searched, searchArgs, searchInTurn, searchText, type Try } from "./search.js";

/** What an answer took and cost. `asked`: a search's objective, a fetch's URL as its page names it (no user name or
 *  password); `queries`, a search's keyword queries.
 *  `out` is the answer as the model reads it; `cache` is "hit" when a fetch came from the run's pages. */
export type Receipt = {
  op: "search" | "fetch";
  asked: string;
  queries?: string[];
  provider: ProviderId | null;
  tries: Try[];
  classifier: "off" | DecisionRecord;
  /** The page guard's verdicts on a fetched page, when `judge.pageGuard` is on; "unjudged" otherwise. */
  wall: WallVerdict;
  injection: InjectionVerdict;
  out: { bytes: number; chars: number };
  cost: { usd: number; lines: Fee[] };
  cache?: "hit";
  /** With a classifier in the run: the text a web with none would have given the model for this call (a fetch's part
   *  as asked, without its objective), set beside what it read to see what the step saved. */
  unsifted?: string;
};

/** `order` names the providers each tool asks, in turn, by their registry ids (providers/registry.ts); `order.fetch`
 *  ends with "direct" where a page may be fetched directly. An id no provider has, or a provider for a tool it does not
 *  serve, throws here. No key for a keyed provider in an order (`keys`): it answers that the run holds none, unsent.
 *  `settings`: a provider's, by its id (ProviderSettings); one a provider does not take throws here, before anything is
 *  sent. No `guard`: nothing is fetched directly and no URL goes to a provider. No `pay`: unmetered. `endpoints` and
 *  `send`: where a provider's requests go, and through what, by its id. */
export type WebConfig = {
  order: { search: readonly SearchProvider[]; fetch: readonly FetchProvider[] };
  keys?: Partial<Record<KeyedProvider, string>>;
  /** The keyed providers whose key in `keys` is the run owner's own, billed by the provider to that account, never the
   *  host's (Firecrawl alone takes one): each request is booked through `pay` at $0, its receipt line saying the credits
   *  the provider reported, and is never fitted smaller to a cap. A key the host holds is left out, and priced. */
  ownerPaid?: readonly "firecrawl"[];
  settings?: ProviderSettings;
  native?: NativeSearch;
  guard?: Guard;
  pay?: Pay;
  /** Checked immediately before a keyless provider searches or reads. A rejection prevents dispatch. */
  beforeKeyless?: (signal?: AbortSignal) => Promise<void>;
  endpoints?: Partial<Record<ProviderId, string>>;
  send?: Partial<Record<ProviderId, typeof fetch>>;
  words?: Words;
  now?: () => number;
  bounds?: SearchBounds & { checkMs?: number; decideMs?: number; admitMs?: number };
  log?: WebLog;
  /** Holds known before the Web is made (Hold): each holds its breaker from the start, the Web's and a call's own alike;
   *  one already over holds nothing. */
  holds?: readonly Hold[];
  /** Given each limit a breaker reads that leaves it holding (Hold): the tool's, or its key's. */
  onHold?: (hold: Hold) => void;
  /** The decider and what is done with its scores (JudgeConfig). None: nothing is scored, ranked or found. */
  judge?: JudgeConfig;
  /** The agent calling the web tools, as far as the run knows it: told to a provider that takes it (Parallel's search). */
  client?: WebClient;
  /** Asked with its host and URL before a fetch reads a page the run's pages do not hold (Admit): words refuse the read,
   *  unsent, and the fetch answers a failed page saying them; the host's own limits (a budget of new pages from one host,
   *  what its robots.txt allows) are the caller's. None: every read is admitted. */
  admit?: Admit;
};
/** The classifier step. `decider` scores each search's results and, for a fetch that asks to find (FetchAsk), the chunks
 *  of its page. A function is asked at each call for the decider that call uses, or none (that call is not scored, as
 *  with no judge): a host whose decider can run only once something arrives later (a run's own key) keeps one Web, its
 *  pages and holds. A search's scored results are ranked, the most relevant first (`rank`, the default; its `trim` cuts
 *  each later snippet), or those scored unlikely are left out (`drop`), never both. `find.chunks`: how many chunks a
 *  find shows (FOUND_CHUNKS by default). `pageGuard`: each page a fetch reads is asked once a run whether it is a wall
 *  or holds instructions addressed to an AI reader, and each search result is asked the same. Off by default, true
 *  selects warn. The host's optional result
 *  check sees the redacted text selected for delivery. Its independent resultGuard defaults to shadow. */
export type JudgeConfig = {
  decider: WebDecider | (() => WebDecider | undefined);
  /** Separate operator account for guard calls, independent of whether this run can rank. */
  guardDecider?: Pick<WebDecider, "guard">;
  /** Fail a refused ranking step instead of returning the unsifted material. */
  requireRanking?: boolean;
  find?: { chunks: number };
  pageGuard?: GuardSetting;
  resultGuard?: "off" | "shadow" | "gate";
  /** Record delivery when result moderation has no configured host. */
  uncheckedResult?: (tool: string) => void;
  /** The host records the gated outcome when its check is aborted by the last reader leaving. */
  checkResultLogsAbort?: boolean;
  checkResult?: (read: { tool: string; url: string; text: string; signal: AbortSignal }) => Promise<PageGuard["refusal"]>;
} & Ranking;
/** `n`: how many results, where the search asked names none. `breakers`: the search breakers this call reads and trips
 *  (default the Web's own). `keyLimits`: where a quota of a provider's whole key goes (search.ts Failure.covers): the
 *  Web's key breakers, shared with web_fetch ("web", the default without `breakers`), or the call's own breakers
 *  ("call", the default with them). `task`: what the caller needs, which a decider judges against (a search without
 *  one is judged on its objective). `bounds`: this call's deadlines, each in place of the Web's (WebConfig.bounds)
 *  where given. `session`: this call's session, told to a provider that takes one in place of WebConfig.client's. */
/** `redactGuard` cuts each result's URL, title, snippet and the provider's prose before the page check and its log, as
 *  FetchOptions.redactGuard cuts a page's; what is delivered is left as it is. */
export type SearchOptions = { redactGuard?: ((text: string) => string) | undefined; n?: number; signal?: AbortSignal; breakers?: (name: string) => Breaker; keyLimits?: "web" | "call"; task?: string; bounds?: SearchBounds; session?: string };
/** What a fetch asks for. `part`: that part of the page's text (Part; the first PAGE_CHARS characters by default).
 *  `find`: what the caller wants from the page (the tool's objective); with a decider, the answer is the chunks of the
 *  whole page most likely to hold it (findInPage). Where they cannot be found (no decider, or its step failed) the answer
 *  is the part `fallback` names, saying the objective was not applied; found chunks say which of its bounds they left
 *  aside. A blank `find` is a part ask for `fallback`. Never both. */
export type FetchAsk = { part?: Part; find?: never; fallback?: never } | { find: string; fallback?: Part; part?: never };
/** A fetch's ask (FetchAsk), and how it is made. `lookup` and `fetchImpl`: the resolver and transport this call's guard
 *  dials through. `session`: this call's session, told to a provider that takes one in place of WebConfig.client's, as
 *  SearchOptions.session (a page the run already read is not read again). `redactGuard` cuts the URL and page text
 *  before the page check and its log, leaving the fetch, ranking and cached page intact. */
export type FetchOptions = FetchAsk & GuardOptions & { session?: string; redactGuard?: ((text: string) => string) | undefined };
/** A provider a Web's tool asks: its id, how it is reached (`keyed`, on the run's key; `unkeyed`, a keyed provider the
 *  run holds no key for, so never sent; `keyless`, a service's free use; `none`, neither: the model provider's own search
 *  or the guarded direct fetch), and what holds it now (the tool's breaker, else its key's), if anything. */
export type Destination = { id: ProviderId; access: "keyed" | "unkeyed" | "keyless" | "none"; held?: Holding };
/** A provider's breaker for `tool` ("key": its key's, across both tools) holding as `kind` until `until` (epoch ms;
 *  Infinity: for the Web's life). */
export type Hold = { provider: ProviderId; tool: "search" | "fetch" | "key"; kind: Limit["kind"]; until: number };
/** Each tool's providers, in the order it asks them. */
export type Destinations = { search: Destination[]; fetch: Destination[] };
/** What a search asks: its `objective` (what the caller wants found out, in a sentence; a blank one asks nothing), a few
 *  short keyword `queries` for it (none: the objective is searched as it is), `n` results, and `after`, the earliest
 *  publish date it keeps, YYYY-MM-DD in UTC (searchArgs bounds each, and drops an after that is no date or in the
 *  future). */
export type SearchInput = { objective: string; queries?: readonly string[]; n?: number; after?: string };
/** `search`'s answer carries `sift` only when a decider is given: what it did, for the model to read. `destinations`:
 *  where each tool goes now (Destinations), for a run's start line; never a key. */
export type Web = {
  search(input: SearchInput, options?: SearchOptions): Promise<{ answer: Search & Sift; receipt: Receipt }>;
  fetch(url: unknown, options?: FetchOptions): Promise<{ answer: FetchAnswer; receipt: Receipt }>;
  /** Apply this run's guard to a browser read before filing it. A limit caps the characters of text the host may
   *  file or show. Fence the final inline rendering after clipping. */
  guardRead(page: { url: string; text: string; form?: string }, signal?: AbortSignal): Promise<{ withheld: string; retryable?: true } | { limit?: number; show(body: string): string }>;
  destinations(): Destinations;
};

/** One tool's destinations in words: each id, how it is reached, and what holds it ("none" for an empty order). */
const toolWords = (order: readonly Destination[]): string =>
  order.map(({ id, access, held }) => {
    const notes = [...(access === "none" ? [] : [access === "unkeyed" ? "keyed, no key" : access]), ...(held ? [holdingWords(held)] : [])];
    return notes.length ? `${id} (${notes.join(", ")})` : id;
  }).join(" > ") || "none";
/** Each tool's destinations in words, for a log line's fields. */
export const destinationsWords = ({ search, fetch }: Destinations): { search: string; fetch: string } => ({ search: toolWords(search), fetch: toolWords(fetch) });
/** Both tools' destinations on one line: "search: …; fetch: …". */
export function destinationsLine(destinations: Destinations): string {
  const { search, fetch } = destinationsWords(destinations);
  return `search: ${search}; fetch: ${fetch}`;
}

const usd = (lines: Fee[]) => Math.round(lines.reduce((sum, fee) => sum + fee.usd, 0) * 1e6) / 1e6;
const outOf = (text: string) => ({ bytes: Buffer.byteLength(text), chars: text.length });
const unjudged = { wall: { verdict: "unjudged" }, injection: "unjudged" } as const;

/** The page left unjudged as a stopped guard check leaves it (code "aborted"), by `signal`'s reason. */
const stoppedGuard = (signal: AbortSignal): PageGuard => ({ wall: { verdict: "unjudged", error: { code: "aborted", message: String((signal.reason as Error)?.message ?? signal.reason).slice(0, 500) } }, injection: "unjudged" });

type Found = Exclude<Search, { error: string }>;

/** `text` with the address and the title of each of `hits` cut from it: the address with or without its scheme, `www.`,
 *  query and fragment, as raw or as a URL parser writes it, never one of another page, nor one of `kept`'s as written;
 *  the title where it is words, never inside another address. */
function withoutNames(text: string, hits: readonly { url: string; title: string }[], kept: readonly { url: string }[]): string {
  const literal = (words: string) => words.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const parsed = (url: string) => URL.parse(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  const pageOf = (url: URL) => `${url.host.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}`;
  const parsedHits = hits.flatMap(({ url }) => parsed(url) ?? []);
  const pages = new Set(parsedHits.map(pageOf));
  const others = new Set(kept.flatMap(({ url }) => parsed(url)?.href ?? []));
  const hosts = [...new Set(hits.flatMap(({ url }) => [url.replace(/^[a-z][a-z\d+.-]*:\/\//i, "").replace(/[/?#].*$/s, ""), parsed(url)?.host ?? ""]).map((host) => host.replace(/^www\./i, "")))].filter(Boolean);
  let left = text;
  if (hosts.length) {
    const address = new RegExp(`(?<![\\p{L}\\p{N}_.@-])(?:https?:\\/\\/)?(?:www\\.)?(?:${hosts.map(literal).join("|")})(?![\\p{L}\\p{N}_-])`, "giu");
    left = cutNames(left, address, (written) => {
      const url = parsed(written);
      return url !== null && pages.has(pageOf(url)) && !others.has(url.href);
    });
  }
  // The longest first, so a title that holds another is cut whole.
  const titles = hits.map(({ title }) => title.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!titles.length) return left;
  return cutNames(left, new RegExp(`(?<title>(?<![\\p{L}\\p{N}_])(?:${titles.map(literal).join("|")})(?![\\p{L}\\p{N}_]))|https?:\\/\\/`, "giu"), () => false);
}

/** `text` with each title `at` finds cut, and each address it finds the start of, where `cut` says so. The search goes
 *  on where an address ends, so links written side by side are each read, and the reading stays linear. */
function cutNames(text: string, at: RegExp, cut: (address: string) => boolean): string {
  let left = "", from = 0;
  for (let found = at.exec(text); found; found = at.exec(text)) {
    const title = found.groups?.title !== undefined;
    const written = title ? found[0] : trimmed(text.slice(found.index, addressEnd(text, at.lastIndex)));
    const end = found.index + Math.max(written.length, 1);
    left += text.slice(from, found.index) + (title || cut(written) ? "[withheld]" : text.slice(found.index, end));
    from = at.lastIndex = end;
  }
  return left + text.slice(from);
}

/** Where the address running through `from` ends in `text`: at what ends a URL in text, at a ")" it did not open, at a
 *  markdown "](", or at a comma or semicolon that the next address follows. */
function addressEnd(text: string, from: number): number {
  let end = from;
  for (let depth = 0; end < text.length && !/[\s"`<>\\|]/.test(text[end]!); end++) {
    if (text[end] === "(") depth++;
    else if (text[end] === ")" && depth-- === 0) break;
    else if (text.startsWith("](", end) || /^[,;]https?:\/\//i.test(text.slice(end, end + 9))) break;
  }
  return end;
}

/** A fetched page's check asked of each search result (its web URL, title and snippet), and of the prose a provider
 *  wrote with them, all at once. In gate nothing of a result goes unchecked: a URL that is not a web URL, or is over
 *  URL_MAX, is left out, so the rest fits one window, and a result it refuses, or cannot judge, is only the line saying
 *  so, the others standing, and the prose names neither its URL nor its title; with none judged, the search answers that
 *  line alone. In warn a marked result carries the warning. */
async function guardSearch(found: Found, mode: GuardMode, ask: (url: string, text: string) => Promise<GuardCheck>, log: WebLog): Promise<Search> {
  const [results, prose] = await Promise.all([
    Promise.all(found.results.map(async (hit) => {
      const parsed = URL.parse(hit.url);
      const web = parsed?.protocol === "https:" || parsed?.protocol === "http:";
      const left = mode === "gate" && (!web || hit.url.length > URL_MAX);
      const address = web && !left ? `${hit.url}\n` : "";
      return { hit, left, verdict: await ask(left ? "" : hit.url, `${address}${hit.title}\n${hit.snippet}`) };
    })),
    found.text ? ask("", found.text) : undefined,
  ]);
  const verdicts = [...results.map((result) => result.verdict), ...(prose ? [prose] : [])];
  // Written for a clean search too, so a search's checks can be totalled. A long check is more than one request.
  const count = (of: (verdict: GuardCheck) => number) => String(verdicts.reduce((sum, verdict) => sum + of(verdict), 0));
  log("page_guard", { mode, checks: String(verdicts.length), requests: count((verdict) => verdict.coverage?.windows ?? 0),
    unjudged: count((verdict) => Number(verdict.injection === "unjudged")), marked: count((verdict) => Number(verdict.injection !== "unjudged" && verdict.injection.verdict === "injection")) });
  if (mode === "gate" && verdicts.every((verdict) => verdict.injection === "unjudged")) {
    // Only a spent ceiling says no retry will do.
    const refusal = verdicts[0]!.refusal;
    return refusal && !refusal.retryable ? { error: refusal.withheld, withheld: true } : { error: withheldLine("web_search", true), withheld: true, retryable: true };
  }
  const lineOf = (verdict: GuardCheck, at: string) => mode !== "gate" ? undefined
    // A retryable refusal names the URL it was asked of, so its line is written again with `at`.
    : verdict.refusal && !verdict.refusal.retryable ? verdict.refusal.withheld : verdict.injection === "unjudged" ? withheldLine(at, true) : verdict.withheld ? withheldLine(at) : undefined;
  const warningOf = (verdict: GuardCheck) => (mode === "warn" && verdict.injection !== "unjudged" && verdict.injection.verdict === "injection" ? verdict.warning : undefined);
  let changed = false;
  const refused: Found["results"] = [];
  const hits = results.map(({ hit, left, verdict }) => {
    const line = lineOf(verdict, "a search result"), warning = warningOf(verdict);
    if (line === undefined && warning === undefined && !left) return hit;
    changed = true;
    if (line !== undefined) {
      refused.push(hit);
      return { url: "", title: "", snippet: line };
    }
    return { ...hit, ...(left ? { url: "" } : {}), ...(warning ? { snippet: `${warning}. ${hit.snippet}` } : {}) };
  });
  const line = prose && lineOf(prose, "web_search"), warning = prose && warningOf(prose);
  const text = line ?? (warning ? `${warning}. ${found.text}` : found.text && refused.length ? withoutNames(found.text, refused, found.results.filter((hit) => !refused.includes(hit))) : undefined);
  return changed || text ? { ...found, results: hits, ...(text ? { text } : {}) } : found;
}

type StartGate = (ms: number, expired: (lastWaiter: boolean) => GuardCheck) => void;
type GuardAsk = (signal: AbortSignal, startGate: StartGate) => Promise<GuardCheck>;
/** Callers share one check. Each gets a full deadline from the start of result moderation or when it joins,
 *  whichever is later. Only the last waiter leaving can stop the check. */
type SharedGuard = { verdict: Promise<GuardCheck>; stopped(): boolean; wait(signal?: AbortSignal): Promise<GuardCheck> };
function sharedGuard(ask: GuardAsk): SharedGuard {
  const own = new AbortController();
  const waiters = new Set<StartGate>();
  let gate: Parameters<StartGate> | undefined;
  let settled = false;
  const verdict = ask(own.signal, (ms, expired) => {
    gate = [ms, expired];
    for (const start of waiters) start(ms, expired);
  });
  void verdict.then(() => (settled = true), () => (settled = true));
  return {
    verdict,
    stopped: () => own.signal.aborted,
    wait(signal) {
      if (settled) return signal?.aborted ? Promise.resolve(stoppedGuard(signal)) : verdict;
      return new Promise((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const leave = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onStop);
          waiters.delete(start);
        };
        const stop = (answer: GuardCheck) => {
          leave();
          resolve(answer);
          if (!waiters.size && !settled) own.abort(signal?.reason);
        };
        const onStop = () => stop(stoppedGuard(signal!));
        const start: StartGate = (ms, expired) => {
          timer = setTimeout(() => stop(expired(waiters.size === 1)), ms);
        };
        // A synchronous check can stop the caller before the first waiter registers.
        if (signal?.aborted) return onStop();
        waiters.add(start);
        if (gate) start(...gate);
        signal?.addEventListener("abort", onStop, { once: true });
        verdict.then(
          guard => { leave(); resolve(guard); },
          error => { leave(); reject(error); },
        );
      });
    },
  };
}

/** Whether `n` is a whole number of `min` or more. */
const wholeFrom = (n: unknown, min: number): boolean => Number.isInteger(n) && (n as number) >= min;
/** The fields a WebConfig took before JudgeConfig, each now inside `judge`. */
const MOVED = ["decider", "policy", "pageGuard"] as const;

/** `config.judge`, checked: a JavaScript caller's judge that the type refuses throws here, as does a field of before
 *  that moved into it. */
function judgeOf(config: WebConfig): JudgeConfig | undefined {
  for (const field of MOVED) if ((config as Record<string, unknown>)[field] !== undefined) throw new TypeError(`${field} moved into judge: createWeb({ judge: { decider, rank?, drop?, find?, pageGuard? } })`);
  const judge = config.judge;
  if (judge === undefined) return undefined;
  if (judge === null || typeof judge !== "object") throw new TypeError(`judge must be an object (it was ${kindOf(judge)})`);
  if (!judge.decider) throw new TypeError("judge needs a decider: every step asks it");
  // Read as a JavaScript caller may have written it, past what the type allows.
  const { drop, rank } = judge as { drop?: unknown; rank?: unknown };
  if (drop !== undefined && rank !== undefined) throw new TypeError("judge ranks or drops, not both");
  if (drop !== undefined && drop !== true) throw new TypeError(`judge.drop must be true (it was ${kindOf(drop)})`);
  if (rank !== undefined && (rank === null || typeof rank !== "object" || Array.isArray(rank))) throw new TypeError(`judge.rank must be an object (it was ${kindOf(rank)})`);
  const trim: Partial<Trim> | undefined = judge.rank?.trim;
  if (trim !== undefined && !(wholeFrom(trim.keepWhole, 0) && wholeFrom(trim.chars, 0) && (trim.pick === "start" || trim.pick === "best"))) throw new TypeError("trim needs keepWhole, chars and pick: whole numbers of 0 or more, and \"start\" or \"best\"");
  const chunks = judge.find?.chunks;
  if (judge.find !== undefined && !wholeFrom(chunks, 1)) throw new TypeError(`judge.find.chunks must be a whole number of 1 or more (it was ${kindOf(chunks)})`);
  return judge;
}

/** A provider's search with each result's `published` written again as a day (search.ts datedResults) and kept to
 *  `after` (resultsAfter): what every provider's results pass, before the call reads whether they are empty, so a
 *  provider left with none passes the call on. */
async function keptAfter(searched: Promise<Searched>, after: string | undefined): Promise<Searched> {
  const got = await searched;
  return { ...got, answer: resultsAfter(datedResults(got.answer), after) };
}

/** A search's ask (SearchInput) as given. A JavaScript caller's old shape, which the type refuses, throws, naming the
 *  call it is now: a string, a query alone or beside an objective, an ask with no objective. A blank objective is a
 *  value, not a shape: the search answers that it needs one. */
function searchInputOf(input: unknown): SearchInput {
  if (typeof input === "string") throw new TypeError("web.search: a string is now the objective: web.search(text) is web.search({ objective: text })");
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new TypeError(`web.search: a search is { objective, queries?, n? } (it was ${kindOf(input)})`);
  const given = input as Record<string, unknown>;
  if (given.query !== undefined) {
    throw new TypeError(given.objective === undefined ? "web.search: query is now the objective: web.search({ query }) is web.search({ objective: query })" : "web.search: a query beside an objective is now one of its queries: { objective, query } is { objective, queries: [query] }");
  }
  if (typeof given.objective !== "string") throw new TypeError(`web.search: the objective is required: { objective, queries?, n? } (it was ${given.objective === undefined ? "undefined" : kindOf(given.objective)})`);
  return input as SearchInput;
}

/** The fetch options of before, each now inside a FetchAsk, and what each became. */
const FLAT: Readonly<Record<string, string>> = {
  objective: "objective is now { find: objective }",
  lookingFor: "lookingFor is now { find: objective }",
  task: "a fetch takes no task: { find: objective } judges the page against what the caller wants",
  offset: "offset is now { part: { offset, maxChars } }",
  maxChars: "maxChars is now { part: { offset, maxChars } }",
};

type BreakerAt = (tool: Hold["tool"], provider: ProviderId) => Breaker;

/** One first-use installer for the Web's lazy breakers and the breaker objects a caller brings. */
function breakerSeeds(now: () => number, holds: () => readonly Hold[] | undefined) {
  const seeded = new WeakSet<Breaker>();
  const install = (tool: Hold["tool"], provider: ProviderId, breaker: Breaker): Breaker => {
    if (seeded.has(breaker)) return breaker;
    seeded.add(breaker);
    for (const hold of holds() ?? []) {
      const at = now();
      if (hold.provider !== provider || hold.tool !== tool || !(hold.until > at)) continue;
      // trip samples its own clock after this eligibility check, as it does for live limits.
      const limit: Limit = hold.until === Number.POSITIVE_INFINITY ? { kind: hold.kind } : { kind: hold.kind, retryAfter: (hold.until - at) / 1_000 };
      breaker.trip(limit);
    }
    return breaker;
  };
  const owned = () => {
    const get = breakers(now);
    return (tool: Hold["tool"], provider: ProviderId, name: string = provider): Breaker => install(tool, provider, get(name));
  };
  return { owned, supplied: install };
}

/** A fetch's ask (FetchAsk) as one shape: the objective to find, if any (a blank one is none), and the part to read, or
 *  to answer where nothing can be found. A JavaScript caller's ask the type refuses throws. */
function askOf(options: FetchOptions): { find?: string; part: Part } {
  const given = options as Record<string, unknown>;
  for (const [field, words] of Object.entries(FLAT)) if (given[field] !== undefined) throw new TypeError(`web.fetch: ${words}`);
  if (given.part !== undefined && (given.find !== undefined || given.fallback !== undefined)) throw new TypeError("web.fetch: a fetch asks for a part or finds, not both: { part } or { find, fallback? }");
  const part = (given.part ?? given.fallback ?? {}) as Part;
  if (part === null || typeof part !== "object") throw new TypeError(`web.fetch: a part is { offset?, maxChars? } (it was ${kindOf(part)})`);
  const find = typeof given.find === "string" && given.find.trim() ? given.find : undefined;
  return { ...(find ? { find } : {}), part: { ...(part.offset === undefined ? {} : { offset: part.offset }), ...(part.maxChars === undefined ? {} : { maxChars: part.maxChars }) } };
}

export function createWeb(config: WebConfig): Web {
  const problems = settingsProblemsOf(config.settings);
  if (problems.length) throw new Error(`web settings: ${problems.join("; ")}`);
  for (const op of ["search", "fetch"] as const) for (const id of config.order[op]) if (!providerOf(id).ops.includes(op)) throw new Error(`web: ${id} gives no ${op}`);
  const now = config.now ?? Date.now;
  const judge = judgeOf(config);
  const operator = judge?.guardDecider;
  const guardDecider = operator && { guard: refusalWatch("guard")(operator.guard.bind(operator)) };
  const policy = guardPolicy(judge?.pageGuard);
  const resultMode = judge?.resultGuard ?? "shadow";
  const checkResult = resultMode === "off" ? undefined : judge?.checkResult;
  const gateResult = resultMode === "gate" && !!checkResult;
  // The decider as this Web asks it now: each one held for the Web's life once it refuses its key or its account.
  const watchedDeciders = new WeakMap<WebDecider, WebDecider>();
  const deciderNow = (): WebDecider | undefined => {
    const decider = typeof judge?.decider === "function" ? judge.decider() : judge?.decider;
    if (!decider) return undefined;
    let held = watchedDeciders.get(decider);
    if (!held) watchedDeciders.set(decider, (held = heldOnRefusal(decider)));
    return held;
  };
  /** The page guard's verdict on each read the run's pages hold, kept with the read: it goes when the page is evicted,
   *  and a page read again is asked about again, as is one whose guard failed. */
  const pageVerdicts = new WeakMap<object, SharedGuard>();
  const browserPages = new Map<string, object>();
  const fetchPages = new WeakMap<object, { reads: Map<string, object>; blocked?: PageGuard }>();
  const guardOf = (page: object, step: StepOptions, check: GuardAsk, resultOnly = false): Promise<GuardCheck> => {
    const known = pageVerdicts.get(page);
    // A check every waiter stopped is not joined, though it is the page's until its verdict settles: ask anew.
    if (known && !known.stopped()) return known.wait(step.signal);
    // A call already stopped starts no check.
    if (step.signal?.aborted) return Promise.resolve(stoppedGuard(step.signal));
    // The check is the page's, not the caller's: no caller's stop ends it while another call waits on it (sharedGuard).
    const shared = sharedGuard(check);
    pageVerdicts.set(page, shared);
    const forget = () => {
      if (pageVerdicts.get(page) === shared) pageVerdicts.delete(page);
    };
    void shared.verdict.then((verdict) => {
      // A shadow fetch scores the page separately. Retrying its page score need not repeat the host question.
      if (verdict.refusal?.retryable || (!resultOnly && (verdict.wall.error || verdict.injection === "unjudged"))) forget();
    }, forget);
    return shared.wait(step.signal);
  };
  const unchecked = (tool: string) => {
    if (!checkResult && resultMode !== "off") {
      try { judge?.uncheckedResult?.(tool); } catch { /* Logging cannot change delivery. */ }
    }
  };
  // Only a definitive page refusal can skip the host question.
  const checkRead = async (tool: string, url: string, text: string, signal: AbortSignal, verdict: GuardCheck, startGate: StartGate): Promise<GuardCheck> => {
    if (!checkResult || verdict.withheld) return verdict;
    const record = async (harm: "refuse" | "unjudged") => {
      try {
        await config.log?.("result_guard", { mode: resultMode, surface: "web", tool, harm, action: gateResult ? "withhold" : "would_withhold" });
      } catch { /* A log failure cannot change delivery. */ }
    };
    if (!gateResult) {
      // Shadow has its own deadline. A check that ignores cancellation cannot delay delivery or log twice.
      const shadow = new AbortController();
      const timer = setTimeout(() => {
        shadow.abort();
        void record("unjudged");
      }, config.bounds?.decideMs ?? DECIDE_MS);
      timer.unref();
      void Promise.resolve().then(() => checkResult({ tool, url, text, signal: shadow.signal })).then(refusal => {
        clearTimeout(timer);
        if (refusal && !shadow.signal.aborted) void record("refuse");
      }, () => {
        clearTimeout(timer);
        if (!shadow.signal.aborted) void record("unjudged");
      });
      return verdict;
    }
    const unavailable = (lastWaiter = false): GuardCheck => {
      // Earlier timeouts leave the host check running, so each needs its own record.
      if (!lastWaiter || !judge?.checkResultLogsAbort) void record("unjudged");
      return { ...verdict, withheld: true, refusal: { withheld: withheldLine(tool, true), retryable: true } };
    };
    startGate(config.bounds?.decideMs ?? DECIDE_MS, unavailable);
    try {
      const refusal = await checkResult({ tool, url, text, signal });
      return refusal ? { ...verdict, withheld: true, refusal } : verdict;
    } catch {
      return signal.aborted ? stoppedGuard(signal) : unavailable();
    }
  };
  // A clean verdict covers only the checked content. Keep a bounded set of fingerprints per cached fetch.
  const identity = (reads: Map<string, object>, url: string, text: string, range = "") => {
    const key = createHash("sha256").update(JSON.stringify([url, range])).update(text, "utf16le").digest("hex");
    const page = reads.get(key) ?? {};
    reads.delete(key);
    reads.set(key, page);
    if (reads.size > PAGES_HELD) reads.delete(reads.keys().next().value!);
    return page;
  };
  /** A receipt's `unsifted`, only in a run with a classifier. */
  const unsifted = (text: () => string) => (deciderNow() ? { unsifted: text() } : {});
  const seeds = breakerSeeds(now, () => config.holds);
  const runBreakers = seeds.owned();
  const fetchBreakers = seeds.owned();
  // Each provider's own across both tools: a quota of the whole key holds web_search and web_fetch alike.
  const keyBreakers = seeds.owned();
  const pages = new Pages();
  const watched = (tool: Hold["tool"], provider: ProviderId, breaker: Breaker): Breaker => {
    if (!config.onHold) return breaker;
    const onHold = config.onHold;
    const told = () => {
      const holding = breaker.holding();
      if (holding) onHold({ provider, tool, ...holding });
    };
    return {
      ...breaker,
      read(searched) {
        const answer = breaker.read(searched);
        if (searched.limit) told();
        return answer;
      },
      trip(limit, failure) {
        breaker.trip(limit, failure);
        told();
      },
    };
  };
  const toolBreaker = (tool: "search" | "fetch", id: ProviderId, own: BreakerAt, key: BreakerAt = keyBreakers): Breaker =>
    withKeyBreaker(watched(tool, id, own(tool, id)), watched("key", id, key("key", id)));
  // Each paid request goes on its call's receipt (FeeLedger), the call's ledger passed to what sends it.
  const pay: Pay = config.pay ?? unmetered;

  // Each provider an order names is made once per Web, at its first use, from the run's parts for it: one client a
  // provider, so a key refused by one tool is refused by both.
  const runs = new Map<ProviderId, ProviderRun>();
  const runOf = (id: ProviderId): ProviderRun => {
    let run = runs.get(id);
    if (!run) {
      const key = (config.keys as Partial<Record<string, string>> | undefined)?.[id];
      const endpoint = config.endpoints?.[id];
      const send = config.send?.[id];
      const settings = (config.settings as Partial<Record<string, unknown>> | undefined)?.[id];
      const ownerPaid = key !== undefined && (config.ownerPaid as readonly string[] | undefined)?.includes(id) === true;
      const provider = providerOf(id);
      run = provider.make({
        ...(key === undefined ? {} : { key }),
        ...(ownerPaid ? { ownerPaid: true as const } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(send ? { send } : {}),
        ...(settings === undefined ? {} : { settings }),
        ...(config.guard ? { guard: config.guard } : {}),
        ...(config.words ? { words: config.words } : {}),
        ...(config.native ? { native: config.native } : {}),
        ...(config.bounds ? { bounds: config.bounds } : {}),
        ...(config.client ? { client: config.client } : {}),
        pay,
        now,
      });
      const check = config.beforeKeyless;
      if (provider.keyless && check) {
        const { search, read } = run;
        if (search) run.search = async call => { await check(call.deadline); return search(call); };
        if (read) run.read = async (url, options) => { await check(options.signal); return read(url, options); };
      }
      runs.set(id, run);
    }
    return run;
  };
  let readers: Readers | undefined;
  // A provider that ends the order is made by webRead for each read, never here.
  const readersOf = (): Readers => (readers ??= Object.fromEntries(config.order.fetch.filter((id) => !providerOf(id).fetch?.ends).map((id) => [id, readerOf(runOf(id), toolBreaker("fetch", id, fetchBreakers))])));

  const destinationOf = (id: ProviderId, tool: "search" | "fetch", own: BreakerAt): Destination => {
    const provider = providerOf(id);
    const keyed = (config.keys as Partial<Record<string, string>> | undefined)?.[id] !== undefined;
    const access = provider.key ? (keyed ? "keyed" : "unkeyed") : provider.keyless ? "keyless" : "none";
    const held = toolBreaker(tool, id, own).holding();
    return { id, access, ...(held ? { held } : {}) };
  };

  return {
    destinations: () => ({ search: config.order.search.map((id) => destinationOf(id, "search", runBreakers)), fetch: config.order.fetch.map((id) => destinationOf(id, "fetch", fetchBreakers)) }),
    async guardRead({ url: address, text, form }, signal) {
      // A non-web URL can contain the document itself. Only its scheme can appear in a refusal.
      const parsed = URL.parse(address);
      const url = parsed?.protocol === "https:" || parsed?.protocol === "http:" ? askedUrl(address) : parsed?.protocol ?? "";
      let verdict: GuardCheck | undefined;
      let limit: number | undefined;
      const countOnly = form === "run" && (policy.mode === "shadow" || policy.mode === "warn");
      const scorePage = policy.mode !== "off" && !countOnly;
      if (countOnly) {
        config.log?.("page_guard_read", { form, delivered_chars: String(text.length), count: "1" });
      }
      if (scorePage || checkResult) {
        // A live browser can show different content at the same URL. Keep only a fingerprint of each read.
        const started = performance.now();
        const parts = guardWindows(text, BROWSER_WINDOWS);
        const checked = parts.join("");
        const tool = form === "snapshot" || form === "run" ? form : "browser_read";
        const page = identity(browserPages, url, checked, checkResult ? tool : "");
        const cached = pageVerdicts.has(page);
        const step = { signal, ms: config.bounds?.decideMs, pay: decisionPay(pay, new FeeLedger()) };
        verdict = await guardOf(page, step, async (signal, startGate) => {
          const scored = scorePage ? await guardParts(guardDecider ?? deciderNow(), url, 0, parts, { ...step, signal }, policy, config.log) : unjudged;
          return checkRead(tool, url, checked, signal, scored, startGate);
        }, !scorePage);
        if (scorePage && policy.mode === "shadow") {
          config.log?.("page_guard_read", {
            mode: policy.mode, form: form && ["html", "markdown", "text", "title", "url", "snapshot"].includes(form) ? form : "other",
            windows: String(verdict.coverage?.windows ?? 0), judged_chars: String(verdict.coverage?.judged ?? 0),
            delivered_chars: String(text.length), would_truncate: String(checked.length < text.length), cached: String(cached),
            guard_error: verdict.coverage?.error ?? "aborted", latency_ms: String(Math.round(performance.now() - started)),
          });
        }
        if (verdict.refusal) return verdict.refusal;
        if ((policy.mode === "gate" && verdict.injection === "unjudged") || (gateResult && signal?.aborted)) {
          return { withheld: withheldLine(url, true), retryable: true };
        }
        if ((policy.mode === "gate" || gateResult) && checked.length < text.length) limit = checked.length;
        if (verdict.withheld) return { withheld: withheldLine(url) };
      }
      unchecked(form === "snapshot" || form === "run" ? form : "browser_read");
      const warning = verdict?.warning;
      return { ...(limit === undefined ? {} : { limit }), show(body) {
        const { untrusted_start, untrusted_end } = fence(body);
        return [warning, untrusted_start, body, untrusted_end].filter(Boolean).join("\n");
      } };
    },
    async search(input, { n, signal, breakers: given, keyLimits = given ? "call" : "web", task, bounds, session, redactGuard: redact = (text: string) => text } = {}) {
      const breakerOf = (name: string) => {
        const id = name as ProviderId;
        if (!given) {
          const key = keyLimits === "web" ? keyBreakers : (tool: Hold["tool"], provider: ProviderId) => runBreakers(tool, provider, `${name} key`);
          return toolBreaker("search", id, runBreakers, key);
        }
        // Acquire the caller's breakers before installing either seed, in case the factory itself has effects.
        const supplied = (name: string): BreakerAt => {
          const breaker = given(name);
          return (tool, provider) => seeds.supplied(tool, provider, breaker);
        };
        return toolBreaker("search", id, supplied(name), keyLimits === "web" ? keyBreakers : supplied(`${name} key`));
      };
      const fees = new FeeLedger();
      const tries: Try[] = [];
      // An old shape throws (searchInputOf); only the objective, the queries, n and after are read.
      const asked = searchInputOf(input);
      const ask = searchArgs({ objective: asked.objective, queries: asked.queries, n: asked.n ?? n, after: asked.after }, now());
      const order = config.order.search;
      const searchMs = bounds?.searchMs ?? config.bounds?.searchMs;
      // No provider is asked an empty objective.
      const found: Search = !ask.objective ? { error: "web_search needs an objective" }
        : !order.length ? { error: "web_search has no provider to ask" }
        : await searchInTurn(order.map((id) => ({ name: id, ask: (deadline: AbortSignal) => keptAfter(runOf(id).search!({ ask, deadline, ...(signal ? { signal } : {}), ...(bounds ? { bounds } : {}), ...(session ? { client: { session } } : {}), fees }), ask.after) })), breakerOf, signal, searchMs, tries);
      // Sifted before it is fitted, so the fit sees only the kept results; fitSearch keeps every other field.
      const held = deciderNow();
      const sifted = held && judge ? await siftSearch(held, found, { task, signal, ms: config.bounds?.decideMs, pay: decisionPay(pay, fees), ...(judge.drop ? { drop: true as const } : judge.rank ? { rank: judge.rank } : {}) }) : { answer: found, classifier: "off" as const };
      const failedRank = judge?.requireRanking && sifted.classifier !== "off" && sifted.classifier.error;
      const selected: Search & Sift = failedRank ? { error: "Search ranking failed: " + failedRank.message } : fitSearch(sifted.answer);
      let answer = selected;
      if (!("error" in selected) && (selected.results.length || selected.text)) {
        // The page check and the host's result check are asked at once. Shadow only logs, so delivery never waits for
        // it, and the call's end does not stop it.
        const step = { ...(signal && policy.mode !== "shadow" ? { signal } : {}), ms: config.bounds?.decideMs, pay: decisionPay(pay, fees) };
        const log: WebLog = (event, fields) => config.log?.(event, { ...fields, tool: "web_search" });
        const paged = policy.mode === "off" ? undefined
          : guardSearch(selected, policy.mode, (url, text) => guardParts(guardDecider ?? held, redact(url), 200, guardWindows(redact(text)), step, policy, log), log);
        // Handled from the start: it can fail while the result check is still out. The wait below still sees it.
        void paged?.catch(() => {});
        let refused: Search | undefined;
        if (checkResult) {
          // Fit with the caller's words present, then omit only those fields from result moderation.
          const text = renderSearch({ ...selected, objective: "", queries: [] });
          const check = sharedGuard((own, startGate) => checkRead("web_search", "", text, own, unjudged, startGate));
          const verdict = await check.wait(gateResult ? signal : undefined);
          if (verdict.refusal) {
            const { withheld, retryable } = verdict.refusal;
            refused = { error: withheld, withheld: true, ...(retryable && { retryable }) };
          } else if (gateResult && signal?.aborted) {
            refused = { error: withheldLine("web_search", true), withheld: true, retryable: true };
          }
        } else unchecked("web_search");
        // Waited for under a refusal too, so no check is left running and its fee is on this receipt.
        const checked = paged && policy.mode !== "shadow" ? await (refused ? paged.catch(() => undefined) : paged) : undefined;
        answer = refused ?? checked ?? selected;
      }
      const { classifier } = sifted;
      // As they stand: a sift this call stopped waiting for may still pay, and its fee is not on this receipt.
      const spent = fees.lines();
      // An empty search's receipt keeps the words it was given. One whose provider found nothing while another was held
      // answers an error (searchInTurn), and its receipt still names the provider its words name: the first the search's
      // after emptied, else the first that found none.
      const receipt: Receipt = { op: "search", asked: ask.objective || asked.objective, queries: ask.queries, provider: "error" in selected ? (((tries.find(({ outcome, dropped }) => outcome === "empty" && dropped) ?? tries.find(({ outcome }) => outcome === "empty"))?.provider as Receipt["provider"] | undefined) ?? null) : selected.provider, tries, classifier, ...unjudged, out: outOf(searchText(answer)), cost: { usd: usd(spent), lines: spent }, ...(gateResult || policy.mode === "gate" || failedRank || answer !== selected ? {} : unsifted(() => searchText(fitSearch(found)))) };
      return { answer, receipt };
    },
    // Only the call's ask, resolver, transport, signal and session are read: the guard, its bound, the order and the
    // readers stay the Web's.
    async fetch(url, options = {}) {
      const { lookup, fetchImpl, signal, session } = options;
      const { find, part: { offset, maxChars } } = askOf(options);
      const asked = typeof url === "string" ? url : "";
      // What a receipt names: the URL as the page names it, with no user name or password (askedUrl).
      const named = askedUrl(url);
      const fees = new FeeLedger();
      const tries: Try[] = [];
      // A part a call may not ask for is refused before anything is fetched.
      const problem = partProblem({ offset, maxChars });
      if (problem) {
        const refused: Page = { ok: false, url: named, status: 0, title: "", text: "", links: [], error: problem };
        const held = deciderNow();
        const classifier = held ? skipped(held, "fetch", "no page") : "off";
        return { answer: refused, receipt: { op: "fetch", asked: named, provider: null, tries, classifier, ...unjudged, out: outOf(webFetchText(refused)), cost: { usd: 0, lines: [] }, ...unsifted(() => webFetchText(refused)) } };
      }
      const cached = typeof url === "string" && pages.has(url);
      const { read: whole, shared } = await webRead(url, {
        ...(lookup ? { lookup } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(signal ? { signal } : {}),
        ...(session ? { client: { session } } : {}),
        fees,
        readers: readersOf(),
        pages,
        order: config.order.fetch,
        ...(config.guard ? { guard: config.guard } : {}),
        ...(config.bounds?.checkMs === undefined ? {} : { checkMs: config.bounds.checkMs }),
        ...(config.log ? { log: config.log } : {}),
        ...(config.admit ? { admit: config.admit } : {}),
        ...(config.bounds?.admitMs === undefined ? {} : { admitMs: config.bounds.admitMs }),
        tries,
      });
      const part = webPart(whole, { ...(offset === undefined ? {} : { offset }), ...(maxChars === undefined ? {} : { maxChars }) });
      const provider = part.ok && part.via !== "stopped" && part.via !== "none" ? part.via : null;
      const decider = deciderNow();
      const redact = options.redactGuard ?? ((text: string) => text);
      const guard = (policy.mode === "shadow" || policy.mode === "warn") && whole.ok && shared.ok ? (step: StepOptions) =>
        guardOf(shared, step, signal => guardPage(guardDecider ?? decider, redact(asked), { status: whole.status, text: redact(whole.text) }, { ...step, signal }, policy, config.log)) : undefined;
      // Ranking selects the answer before result moderation. Shadow and warn keep the whole page's separate score.
      const gatePage = policy.mode === "gate";
      const gate = (gatePage || checkResult) && whole.ok && shared.ok ? async (answer: FetchAnswer, step: StepOptions) => {
        let cache = fetchPages.get(shared);
        if (!cache) fetchPages.set(shared, (cache = { reads: new Map() }));
        if (cache.blocked) return cache.blocked;
        const address = redact(answer.url);
        const fields = "found" in answer ? answer.found.map(chunk => chunk.text) : [answer.text, ...answer.links];
        const range = "found" in answer ? JSON.stringify(answer.found.map(chunk => chunk.offset)) : String(answer.offset ?? 0);
        const text = redact([answer.title, ...fields].filter(Boolean).join("\n"));
        const page = identity(cache.reads, address, text, range);
        const verdict = await guardOf(page, step, async (signal, startGate) => {
          const scored = gatePage ? await guardParts(guardDecider ?? decider, address, answer.status, guardWindows(text), { ...step, signal }, policy, config.log) : unjudged;
          return checkRead("web_fetch", address, text, signal, scored, startGate);
        }, !gatePage);
        if (!verdict.refusal && ((gatePage && verdict.injection === "unjudged") || (gateResult && signal?.aborted))) {
          return { ...verdict, withheld: true as const };
        }
        if (verdict.withheld && !verdict.refusal?.retryable) cache.blocked = verdict;
        return cache.blocked ?? verdict;
      } : undefined;
      // Found chunks are the whole page's: the sift line names the part's bounds a find left aside.
      const ignored = find ? [...(offset ? ["offset"] : []), ...(maxChars === undefined ? [] : ["max_chars"])] : [];
      const decided = await decideFetch(decider, asked, whole, part, { find, ignored, chunks: judge?.find?.chunks, signal, ms: config.bounds?.decideMs, pay, fees, guard, gate });
      // What the objective found names each provider asked ahead that gave no page, as the part does.
      const { classifier, guard: verdicts } = decided;
      const failedRank = judge?.requireRanking && classifier !== "off" && classifier.error;
      const answer: FetchAnswer = failedRank && !verdicts?.withheld
        ? { ok: false, url: part.url, status: part.status, title: "", text: "", links: [], refused: "Passage ranking failed: " + failedRank.message }
        : "found" in decided.answer ? { ...decided.answer, ...missesOf(whole) } : decided.answer;
      if (whole.ok && !verdicts?.withheld) unchecked("web_fetch");
      // As they stand: a read this call stopped waiting for goes on, and its later turns and fees are not on this receipt.
      const spent = fees.lines();
      const receipt: Receipt = { op: "fetch", asked: named, provider, tries: [...tries], classifier, ...(verdicts ? { wall: verdicts.wall, injection: verdicts.injection } : unjudged), out: outOf(webFetchText(answer)), cost: { usd: usd(spent), lines: spent }, ...(cached ? { cache: "hit" as const } : {}), ...(failedRank || verdicts?.withheld || ((gatePage || gateResult) && "found" in answer) ? {} : unsifted(() => webFetchText(part))) };
      return { answer, receipt };
    },
  };
}
