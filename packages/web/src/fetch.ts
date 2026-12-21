// web_fetch's core: a page read once a run, by the providers in order and then the guarded direct fetch, given in parts.
import { fence, withheldLine } from "./decide/page-guard.js";
import type { FoundPage } from "./decide/fetch.js";
import { unmetered } from "./fees.js";
import type { Guard, GuardOptions } from "./guard.js";
import { askedUrl, clip, HTML_READ_CHARS, PAGE_MAX_BYTES, PAGE_READ_MAX_CHARS, type Page, type Part, partOfRead, type Read, TIMEOUT_MS, type Unread, URL_MAX, withoutCredentials, withoutUserinfo } from "./page.js";
import { HELD_CODE, holdingWords, type Reader, type ReadOptions } from "./provider.js";
import { AHEAD, type AheadProvider, type FetchProvider, providerName, providerOf } from "./providers/registry.js";
import { type Failure, failure, type Limit, type Try } from "./search.js";

const PORTS = new Set(["", "80", "443"]);

/** How many ended reads a run keeps (Pages). */
export const PAGES_HELD = 8;

/** How a page came: `via` names the provider that gave it ("none" when none did or the admission refused the read,
 *  "stopped" when the caller stopped first), and each provider asked ahead that gave none says why under its id. */
export type Via = { via: FetchProvider | "stopped" | "none" } & Partial<Record<AheadProvider, string>>;
export type WebPage = Page & Via;
/** A page web_fetch read, and how. */
export type WebRead = Read & Via;
/** A page web_fetch could not read, and how it tried. */
export type WebUnread = Unread & Via;
/** A page's key in Pages: its parsed href without the fragment, which never reaches the server. */
export function pageKey(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  parsed.hash = "";
  return parsed.href;
}

/** Being read (calls at once share it) or read. `startedFor` is the URL whose fragment the read answers under. */
type Entry = { reading: Promise<WebRead | WebUnread>; startedFor: string } | { read: WebRead; startedFor: string };

/** A run's page cache, least recently used first. Only ended reads count toward PAGES_HELD and only they are evicted:
 *  a read under way stays, since dropping it would read and bill the page again. A failed read leaves, so the next call
 *  reads again. */
export class Pages {
  readonly #entries = new Map<string, Entry>();
  /** How many pages it holds, read or being read. */
  get size(): number {
    return this.#entries.size;
  }
  /** Whether it holds the page at `url` (pageKey), read or being read. */
  has(url: string): boolean {
    return this.#entries.has(pageKey(url));
  }
  /** The keys of the pages it holds, the least recently used first. */
  keys(): IterableIterator<string> {
    return this.#entries.keys();
  }
  /** @internal The page held under `key`, now the most recently used; undefined where none is (webRead's). */
  use(key: string): Entry | undefined {
    const entry = this.#entries.get(key);
    if (entry) this.#last(key, entry);
    return entry;
  }
  /** @internal Holds `reading` under `key` as the most recently used; failed, it leaves (webRead's). */
  start(key: string, url: string, reading: Promise<WebRead | WebUnread>): void {
    const entry: Entry = { reading, startedFor: url };
    // Ahead of any caller's await, so no call sees a failed read kept.
    const ended = (read?: WebRead | WebUnread) => {
      if (this.#entries.get(key) !== entry) return;
      if (read?.ok) this.#entries.set(key, { read, startedFor: url });
      else this.#entries.delete(key);
      this.#trim();
    };
    void reading.then(ended, () => ended());
    this.#last(key, entry);
  }
  #last(key: string, entry: Entry): void {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    this.#trim();
  }
  #trim(): void {
    let ended = 0;
    for (const entry of this.#entries.values()) if ("read" in entry) ended++;
    for (const [key, entry] of this.#entries) {
      if (ended <= PAGES_HELD) return;
      if ("read" in entry) (this.#entries.delete(key), ended--);
    }
  }
}
/** The readers a read may ask, by provider. */
export type Readers = Partial<Record<FetchProvider, Reader>>;
/** The default fetch order: keyless Firecrawl, Parallel, then the guarded direct fetch. */
export const FETCH_ORDER: readonly FetchProvider[] = ["firecrawl-keyless", "parallel", "direct"];
/** Where a read logs what the model is not told (serve writes each as a log line). */
export type WebLog = (event: string, fields: Record<string, string>) => void;
/** One turn of a fetch's receipt. */
export type FetchTry = Try & { provider: FetchProvider };

/** Asked with the host and parsed URL before a new read is sent (never for a page the run's pages hold): undefined
 *  admits it, words refuse it. One that throws refuses too, so a host's limit is never skipped for want of a count. */
export type Admit = (host: string, url: string) => string | undefined | Promise<string | undefined>;

/** The host an admission counts: the parsed hostname without a trailing dot (the same host); undefined if not http(s). */
export function hostOf(url: unknown): string | undefined {
  const parsed = typeof url === "string" ? URL.parse(url) : null;
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "") return undefined;
  return parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname;
}

/** What a failed admission says on the page. */
const ADMIT_FAILED = "web_fetch could not check its limit on new pages from this host, so it did not fetch the page; try again";

/** What a page says that the direct fetch reached on a host never admitted: its guard followed a redirect without asking
 *  beforeRedirect, which @parcha/pi-browser's publicFetch asks from 0.1.0-beta.118. */
const ADMIT_SKIPPED = "refused: the public-host guard followed a redirect to a host this run's limit on new pages was never checked for, because its fetch ignores beforeRedirect; use @parcha/pi-browser 0.1.0-beta.118 or later";

/** How long a read waits for its admission (Admit) by default: a count its process or its runner keeps, and at most one
 *  read of the host's robots.txt under a shorter bound of its own. Past it the read is refused as one whose admission
 *  failed. A read is shared by the calls for its page (Pages),
 *  so it ends on this bound, not on any caller's signal. */
export const ADMIT_MS = 10_000;

/** Why `admit` refuses a read of `url` ("refused: " and its words), or undefined where it admits it, has no host to
 *  count (hostOf), or is not given. It is asked with the host and the URL as parsed. An admission that throws, or does not
 *  answer within `ms`, refuses it (ADMIT_FAILED). */
async function refusedBy(admit: Admit | undefined, url: unknown, ms: number): Promise<string | undefined> {
  const host = admit ? hostOf(url) : undefined;
  if (!admit || host === undefined) return undefined;
  let said: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(ADMIT_FAILED), ms);
    });
    said = await Promise.race([Promise.resolve().then(() => admit(host, new URL(url as string).href)), late]);
  } catch {
    said = ADMIT_FAILED;
  } finally {
    clearTimeout(timer);
  }
  return said === undefined ? undefined : `refused: ${said}`;
}

/** What a read of `url` that `admit` admitted asks before its direct fetch follows a redirect (GuardOptions
 *  beforeRedirect): a target on a host the read was not admitted for (the URL's own, or an earlier redirect's) is
 *  admitted first, as the URL's host was (refusedBy, with the target's URL), so each host is counted once a read; a
 *  redirect within a host admitted already is not asked about again. Refused, it throws the guard's kind of refusal
 *  (isRefused) in the admission's words: the fetch stops there, the target unsent, and the page says them as a read of
 *  that host refused at its start does. `refusal()` is that refusal, typed for the receipt. `before`, a beforeRedirect the
 *  read was given, is asked first. `skipped(end)` is the refusal of a page the fetch ended at on a host never admitted
 *  (ADMIT_SKIPPED): a guard whose fetch ignores beforeRedirect followed a redirect without asking, so its page is not
 *  read out, as one whose admission refused it would not be. */
function redirectsAdmitted(admit: Admit, admitMs: number, url: unknown, before: GuardOptions["beforeRedirect"]): { ask(target: string): Promise<void>; refusal(): Failure | undefined; skipped(end: unknown): Failure | undefined } {
  const admitted = new Set([hostOf(url)]);
  let refused: string | undefined;
  return {
    async ask(target) {
      await before?.(target);
      const host = hostOf(target);
      if (admitted.has(host)) return;
      refused = await refusedBy(admit, target, admitMs);
      if (refused !== undefined) throw Object.assign(new Error(refused), { failure: { code: "refused", message: refused } });
      admitted.add(host);
    },
    refusal: () => (refused === undefined ? undefined : failure("refused", "ADMIT", refused)),
    skipped(end) {
      const host = hostOf(end);
      return host === undefined || admitted.has(host) ? undefined : failure("refused", "ADMIT_SKIPPED", ADMIT_SKIPPED);
    },
  };
}

/** `url` parsed, or why no read of it is sent, from the URL alone: readDirect's own refusals, in its words (not a URL,
 *  the href's length, the port, a user name or password). */
function unsendable(url: unknown): { url: URL } | { why: string } {
  const target = typeof url === "string" ? URL.parse(url) : null;
  if (!target) return { why: "url is not an absolute URL" };
  if (target.href.length > URL_MAX) return { why: `url is longer than ${URL_MAX.toLocaleString("en-US")} characters` };
  if (!PORTS.has(target.port)) return { why: `port ${target.port} is not 80 or 443` };
  if (target.username || target.password) return { why: "the URL holds a user name or password" };
  return { url: target };
}

/** The parsed href a provider is sent, so it reads the host the guard checked, or `why` it may not go. */
async function passes(url: unknown, guard: Guard | undefined, options: GuardOptions, ms: number): Promise<{ href: string } | { why: string }> {
  const unsent = unsendable(url);
  if ("why" in unsent) return unsent;
  const target = unsent.url;
  if (!guard) return { why: "no public-host guard was given" };
  const signal = AbortSignal.any([AbortSignal.timeout(ms), ...(options.signal ? [options.signal] : [])]);
  return guard.check(target.href, { ...(options.lookup ? { lookup: options.lookup } : {}), signal }).then(() => ({ href: target.href }), () => ({ why: "the URL did not pass the public-host guard" }));
}

type ReadWith = { readers: Readers; order: readonly FetchProvider[]; guard?: Guard; checkMs: number; options: ReadOptions; log?: WebLog; tries: Try[]; admit?: Admit; admitMs: number };

/** The page at `url` read once: the providers of `order` in turn, each turn in `tries`, the one that ends the order
 *  answering whatever it reads. */
async function readOnce(url: unknown, { readers, order, guard, checkMs, options, log, tries, admit, admitMs }: ReadWith): Promise<WebRead | WebUnread> {
  // A URL no provider is sent (unsendable) spends no host's budget: the read answers its refusal below, unsent.
  const refused = "why" in unsendable(url) ? undefined : await refusedBy(admit, url, admitMs);
  if (refused !== undefined) return { ok: false, url: askedUrl(url), status: 0, title: "", text: "", links: [], refused, via: "none" };
  const said: Partial<Record<AheadProvider, string>> = {};
  const logged: { event: string; said: string }[] = [];
  for (const id of order) {
    const shape = providerOf(id).fetch;
    const reader = readers[id];
    if (!shape || !reader) continue;
    if (shape.ends) {
      // A redirect to a host this read was not admitted for is admitted before it is followed (redirectsAdmitted).
      const redirects = admit ? redirectsAdmitted(admit, admitMs, url, options.beforeRedirect) : undefined;
      // Its failure, typed, is the receipt's, never the page's: a redirect the admission refused, typed as that refusal.
      const { failure: given, ...read } = (await reader.read(url, redirects ? { ...options, beforeRedirect: redirects.ask } : options)) as (Read | Unread) & { failure?: Failure };
      // A page read on a host never admitted (a guard that ignores beforeRedirect) is refused, unread: it fails closed.
      const skipped = read.ok ? redirects?.skipped(read.url) : undefined;
      if (skipped) {
        for (const miss of logged) log?.(miss.event, { said: miss.said, direct: "failed" });
        tries.push({ provider: id, outcome: "error", error: skipped.message, failure: skipped });
        return { ok: false, url: askedUrl(url), status: 0, title: "", text: "", links: [], refused: skipped.message, via: id, ...said };
      }
      const failure = (read.ok ? undefined : redirects?.refusal()) ?? given;
      // Why a provider ahead gave no page is logged as well as said, never with the URL.
      for (const miss of logged) log?.(miss.event, { said: miss.said, direct: read.ok ? "read" : "failed" });
      tries.push({ provider: id, outcome: read.ok ? "ok" : "error", ...(read.ok ? {} : { error: read.refused ?? read.error ?? "" }), ...(failure ? { failure } : {}) });
      // A second scrub behind readDirect's own, kept on purpose: it covers a url readDirect did not clear and has not cut.
      // No test reaches it: readDirect clears every url it names, the URL asked and the one its fetch ended at alike.
      return { ...read, url: withoutCredentials(read.url), via: id, ...said };
    }
    const before = reader.held();
    const checked = before ? undefined : await passes(url, guard, options, checkMs);
    // Asked again: the other tool may have had the key refused while the check ran.
    const held = before ?? reader.held();
    const why = held ?? (checked && "why" in checked ? failure("refused", "GUARD", `not tried: ${checked.why}`) : undefined);
    if (why !== undefined) {
      if (shape.miss === "said" || held) said[id as AheadProvider] = why.message;
      if (held?.code === HELD_CODE) tries.push({ provider: id, outcome: "held", failure: held, ms: 0 });
      else tries.push({ provider: id, outcome: "error", error: why.message, failure: why });
      continue;
    }
    const read = await reader.read((checked as { href: string }).href, options);
    if ("ok" in read && read.ok) {
      tries.push({ provider: id, outcome: "ok" });
      // No `said` here: webFetchText's line for a miss says the page was fetched directly. The scrub backs up the
      // client's own on purpose.
      return { ...read, url: withoutCredentials(read.url), via: id };
    }
    // Scrub userinfo from the whole text before any cut, which could split it (backs up the client's own scrub).
    const error = withoutUserinfo(read.error ?? "");
    const limit: Limit | undefined = "limit" in read ? read.limit : undefined;
    const typed = "failure" in read && read.failure ? { failure: { ...read.failure, message: withoutUserinfo(read.failure.message) } } : {};
    // A read that met a limit is said by what holds the provider now, never by the provider's words for it.
    const holding = limit ? reader.holding?.() : undefined;
    const words = holding ? holdingWords(holding) : error;
    tries.push({ provider: id, outcome: "error", ...(error ? { error: error.slice(0, 300) } : {}), ...typed, ...(limit ? { limit } : {}) });
    if (shape.miss === "said") {
      said[id as AheadProvider] = words;
      continue;
    }
    said[id as AheadProvider] = words.slice(0, 300);
    if (shape.miss.when === "failed") log?.(shape.miss.log, { provider: id, said: error.slice(0, 300), ...(limit ? { limit: JSON.stringify(limit) } : {}) });
    else logged.push({ event: shape.miss.log, said: error.slice(0, 300) });
  }
  return { ok: false, url: askedUrl(url), status: 0, title: "", text: "", links: [], error: "no provider in the order read the page, and it holds no direct fetch", via: "none", ...said };
}

/** `reading`, or a stopped page once `signal` fires; the read itself goes on for the run's other callers. */
function untilStopped(url: unknown, reading: Promise<WebRead | WebUnread>, signal?: AbortSignal): Promise<WebRead | WebUnread> {
  if (!signal) return reading;
  // No page came for this call, by any path: never "direct", which says the host was fetched.
  const stopped = (): WebUnread => ({ ok: false, url: askedUrl(url), status: 0, title: "", text: "", links: [], error: "the call was stopped before the page arrived", via: "stopped" });
  if (signal.aborted) return Promise.resolve(stopped());
  return new Promise((resolve, reject) => {
    const onStop = () => resolve(stopped());
    signal.addEventListener("abort", onStop, { once: true });
    reading.then((read) => (signal.removeEventListener("abort", onStop), resolve(read)), (error: unknown) => (signal.removeEventListener("abort", onStop), reject(error)));
  });
}

/** What webFetch takes: the part, the readers and their order (FETCH_ORDER by default), the run's pages, the guard and
 *  its check's bound, the log, where turns go, and the admission. */
export type WebFetchOptions = ReadOptions & Part & { readers?: Readers; pages?: Pages; order?: readonly FetchProvider[]; guard?: Guard; checkMs?: number; log?: WebLog; tries?: Try[]; admit?: Admit; admitMs?: number };

/** The page at `url`, read once a run: from `pages` when held, else read and kept from the read's start. No caller's
 *  signal reaches the read, so one caller's stop never fails another's. `shared` is the run's read behind `read`. */
export async function webRead(url: unknown, { readers = {}, pages, order = FETCH_ORDER, guard, checkMs = TIMEOUT_MS, signal, log, tries = [], admit, admitMs = ADMIT_MS, ...options }: Omit<WebFetchOptions, keyof Part> = {}): Promise<{ read: WebRead | WebUnread; shared: WebRead | WebUnread }> {
  if (pages !== undefined && !(pages instanceof Pages)) throw new TypeError("webFetch: pages must be a Pages (new Pages())");
  const named = typeof url === "string" ? pageKey(url) : undefined;
  const held = named === undefined ? undefined : pages?.use(named);
  let reading: Promise<WebRead | WebUnread>;
  let from: string | undefined;
  if (held) {
    reading = "read" in held ? Promise.resolve(held.read) : held.reading;
    from = held.startedFor;
  } else {
    const ending = order.filter((id) => !readers[id] && providerOf(id).fetch?.ends).map((id) => [id, endingReader(id, guard)] as const);
    reading = readOnce(url, { readers: { ...readers, ...Object.fromEntries(ending) }, order, guard, checkMs, options, log, tries, ...(admit ? { admit } : {}), admitMs });
    if (pages && named !== undefined) pages.start(named, url as string, reading);
  }
  const shared = await untilStopped(url, reading, signal);
  return { read: typeof url === "string" && from !== undefined && from !== url ? asAskedBy(shared, from, url) : shared, shared };
}

/** `read` under the fragment `url` asks for, where the page still names the one `from` asked for. */
function asAskedBy(read: WebRead | WebUnread, from: string, url: string): WebRead | WebUnread {
  const named = URL.parse(read.url);
  const was = URL.parse(from);
  const asked = URL.parse(url);
  if (!named || !was || !asked || named.hash !== was.hash || named.hash === asked.hash || pageKey(read.url) !== pageKey(url)) return read;
  named.hash = asked.hash;
  return { ...read, url: clip(named.href, URL_MAX) };
}

/** A provider that ends the order, made for one read through `guard`: never held. */
function endingReader(id: FetchProvider, guard: Guard | undefined): Reader {
  const run = providerOf(id).make({ ...(guard ? { guard } : {}), pay: unmetered, now: Date.now });
  return { held: () => undefined, read: (url, options) => run.read!(url, options) };
}

/** The part of a read this call asked for. Each answer is the call's own copy, links included, because the read is
 *  shared by every call for the page. */
export function webPart(read: WebRead | WebUnread, part: Part = {}): WebPage {
  if (!read.ok) return { ...read, links: [...read.links] };
  const { via, ...page } = read;
  const said = missesOf(read);
  for (const id of AHEAD) delete page[id];
  const own = partOfRead(page, part);
  return { ...own, links: [...own.links], via, ...said };
}

const AHEAD_IDS: ReadonlySet<string> = new Set(AHEAD);
/** Why each provider asked ahead gave no page, by its id, in the order asked. */
export function missesOf(page: object): Partial<Record<AheadProvider, string>> {
  return Object.fromEntries(Object.entries(page).filter(([id, why]) => AHEAD_IDS.has(id) && typeof why === "string"));
}

/** The part (`offset`, `maxChars`) of the page at `url`, read once a run. */
export async function webFetch(url: unknown, { offset, maxChars, ...options }: WebFetchOptions = {}): Promise<WebPage> {
  return webPart((await webRead(url, options)).read, { offset, maxChars });
}

/** The last part's line for a page whose HTML was cut before reading. */
const CUT_LINE = `The page was cut at ${HTML_READ_CHARS.toLocaleString("en-US")} characters of HTML before reading; the rest wasn't read.`;

/** The last part's line for a page whose body ran past the bytes the direct fetch reads. */
const BYTES_LINE = `The page is longer than the ${PAGE_MAX_BYTES / (1024 * 1024)} MiB web_fetch reads, so its text here is only the start; the rest wasn't read.`;
/** The last part's line for a page whose host reset the connection before closing it. */
const RESET_LINE = "The host reset the connection before the page was closed, so the page may end early.";
/** Whether some of the page is beyond web_fetch's reach, so a file saved whole would hold more: body or HTML cut, or
 *  text past PAGE_READ_MAX_CHARS. A reset connection alone is not: a save reads the same reply the same way, and its
 *  file would be no surer to be whole. */
const outOfReach = (page: Page): boolean => page.cut_bytes !== undefined || page.html_chars !== undefined || page.beyond_read === true || (page.original_chars ?? 0) > PAGE_READ_MAX_CHARS;

/** Where this part sits in the page, for the model; names `save` when some of the page is out of reach. */
function partLine(page: Page, name: string, save?: string): string | undefined {
  const line = placeLine(page, name);
  if (line === undefined || !save || !outOfReach(page)) return line;
  return `${line}${saveWords(save)}`;
}

/** An objective's answer's line for a page whose host reset the connection before closing it: no save tool named, as
 *  for its last part (outOfReach). */
const FOUND_RESET_LINE = "The host reset the connection before the page was closed, so the page may end early: these chunks are from the part that came.";

/** What an objective's answer says of a page only partly read: the rest was never searched; or, for a page whose
 *  connection was reset, that it may end early. */
function foundLine(page: FoundPage, save?: string): string | undefined {
  if (!outOfReach(page as unknown as Page)) return page.cut_reset ? FOUND_RESET_LINE : undefined;
  const line = "These chunks are from the start of the page alone: web_fetch didn't read the rest, so it wasn't searched.";
  return save ? `${line}${saveWords(save)}` : line;
}
/** The next step for a page refused as not text, where the run has a tool that saves a URL whole as a file. */
function refusedLine(page: Page, name: string, save?: string): string | undefined {
  if (page.ok || !save) return undefined;
  if (page.refused_code === "pdf") return `${name} reads text only, and this is a PDF: save it whole with ${save} (its url, and a path ending .pdf, such as report.pdf), then work from that file.`;
  if (page.refused_code === "not_text") return `${name} reads text only, and this file is not text: save it whole with ${save} (its url, and a path whose extension names the file's type), then work from that file.`;
  return undefined;
}
const saveWords = (save: string) => ` To keep the whole page, save it as a file with ${save} (its url, and a path whose extension names its type, such as page.txt or page.html), then read that file.`;

function placeLine(page: Page, name: string): string | undefined {
  if (!page.ok || page.chars === undefined) return undefined;
  const start = page.offset ?? 0;
  const end = start + page.chars;
  if (page.truncated) {
    const reach = (page.original_chars ?? 0) > PAGE_READ_MAX_CHARS ? ` (web_fetch reads only its first ${PAGE_READ_MAX_CHARS.toLocaleString("en-US")})` : "";
    return `Characters ${start}-${end} of ${page.original_chars ?? "a longer page"}${reach}: call ${name} again with offset=${page.next_offset ?? end} for the rest.`;
  }
  // No part follows, and the page was cut before it was read: its text ends at the cut, not at the page's end.
  if (page.html_chars !== undefined) return CUT_LINE;
  if (page.beyond_read) return `Characters ${start}-${end}${page.original_chars === undefined ? "" : ` of ${page.original_chars}`}: the page goes on, but web_fetch reads only a page's first ${PAGE_READ_MAX_CHARS.toLocaleString("en-US")} characters.`;
  if (page.cut_bytes !== undefined) return BYTES_LINE;
  if (page.cut_reset) return RESET_LINE;
  if (page.original_chars === undefined) return undefined;
  if (page.chars === 0) return `Nothing at offset=${start}: the page has ${page.original_chars} characters.`;
  return `Characters ${start}-${end} of ${page.original_chars}: the end of the page.`;
}

function cameBy(page: { ok: boolean; via?: unknown }): string {
  if (page.via === "none") return "no provider after it read the page";
  return page.ok ? "this one was fetched directly" : "the direct fetch failed too";
}

/** A page as the tool `name` answers the model: its JSON, a line per provider ahead that gave none, and where this
 *  part sits in the page. */
export function webFetchText(page: WebPage | Page | FoundPage, name: string = "web_fetch", save?: string): string {
  if ("withheld" in page && page.withheld === true) return page.refused ?? withheldLine(page.url, page.retryable);
  const json = JSON.stringify(page);
  const { untrusted_start, untrusted_end } = fence(json);
  const lines = [page.ok ? JSON.stringify({ untrusted_start, ...page, untrusted_end }) : json];
  const came = cameBy(page as { ok: boolean; via?: unknown });
  for (const [id, why] of Object.entries(missesOf(page))) {
    if (why) lines.push(`${providerName(id)} gave no page (${why}); ${came}.`);
  }
  const where = "found" in page ? foundLine(page, save) : partLine(page, name, save) ?? refusedLine(page, name, save);
  if (where) lines.push(where);
  return lines.join("\n");
}
