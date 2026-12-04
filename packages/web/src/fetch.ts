// web_fetch's core: a page read once a run by the providers named in order, the guarded direct fetch behind them, given
// in parts. A URL goes to a provider only once the guard's check passes it, and a read that fails is not kept.
import type { FoundPage } from "./decide/fetch.js";
import { unmetered } from "./fees.js";
import type { Guard, GuardOptions } from "./guard.js";
import { askedUrl, clip, HTML_READ_CHARS, PAGE_MAX_BYTES, PAGE_READ_MAX_CHARS, type Page, type Part, partOfRead, type Read, TIMEOUT_MS, type Unread, URL_MAX, withoutCredentials, withoutUserinfo } from "./page.js";
import { HELD_CODE, holdingWords, type Reader, type ReadOptions } from "./provider.js";
import { AHEAD, type AheadProvider, type FetchProvider, providerName, providerOf } from "./providers/registry.js";
import { type Failure, failure, type Limit, type Try } from "./search.js";

const PORTS = new Set(["", "80", "443"]);

/** How many pages a run keeps what it read of (Pages): each at most PAGE_READ_MAX_CHARS characters of text. */
export const PAGES_HELD = 8;

/** How a page came: `via`, the provider that gave it ("none": no provider read the page, either because the caller's
 *  order holds none that ends it and none in it read the page, or because the host's admission (Admit) refused the read
 *  before any was asked; "stopped": the call was stopped first); under the id of each provider asked ahead of it
 *  (AheadProvider, provider.ts FetchShape) that gave none, why, where the guarded direct fetch answered or none did
 *  (never on a page another provider read). */
export type Via = { via: FetchProvider | "stopped" | "none" } & Partial<Record<AheadProvider, string>>;
export type WebPage = Page & Via;
/** A page web_fetch read, and how. */
export type WebRead = Read & Via;
/** A page web_fetch could not read, and how it tried. */
export type WebUnread = Unread & Via;
/** The key `url` holds a run's page under (Pages): its href as parsed (a host's case and default port as one), with no
 *  fragment, which never reaches an HTTP server; a string that does not parse as it is. */
export function pageKey(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  parsed.hash = "";
  return parsed.href;
}

/** A page a run's pages hold: being read, from the read's start (so calls at once share it), or read. Each keeps the URL
 *  its read was started for, whose fragment a call asking for another is answered under (asAskedBy). */
type Entry = { reading: Promise<WebRead | WebUnread>; startedFor: string } | { read: WebRead; startedFor: string };

/** The pages a run reads (each Web its own), by the URL asked for as a page's key (pageKey), the least recently used
 *  first. Only ended reads count toward PAGES_HELD, and only they are dropped, the least recently used first: a read
 *  under way stays until it ends (a caller may be about to share it, and dropping it would read and bill the page
 *  again), and it never makes room by pushing out a page that has ended. So it holds at most PAGES_HELD ended reads plus
 *  the ones still under way, and trims again as each ends. A read that fails leaves it, so a later call reads again. */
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
  /** @internal `reading`, a read started for `url`, held under `key` from now as the most recently used, until it ends:
   *  read, it stays where it is in the order; failed, it leaves (webRead's). */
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
/** The readers a read asks, by provider: each held or not, each read one page (provider.ts Reader). */
export type Readers = Partial<Record<FetchProvider, Reader>>;
/** The order a read takes when none is given: keyless Firecrawl, then Parallel, each where its reader is given, then the
 *  guarded direct fetch. */
export const FETCH_ORDER: readonly FetchProvider[] = ["firecrawl-keyless", "parallel", "direct"];
/** Where a read notes what the model is not told: an event and its fields (serve writes them as a log line). A provider
 *  whose misses are logged (provider.ts FetchShape) notes its event with what it `said` (in our words, at most 300
 *  characters) and, logged at once, its `provider` and the `limit` it met, as JSON, if any; logged once a provider that
 *  ends the order answered, whether that one `direct`ly "read" the page or "failed". */
export type WebLog = (event: string, fields: Record<string, string>) => void;
/** One provider a read asked, as it answered, or one passed over with why (its "not tried: ..."), or held: a turn of a
 *  fetch's receipt (search.ts Try). */
export type FetchTry = Try & { provider: FetchProvider };

/** A read's admission, asked with the host a new read of a page would reach (hostOf), and the URL it would read as parsed
 *  (its href: a page's own path, which a host's robots.txt is read for), before any provider is asked: undefined admits
 *  it; words refuse it, and the read sends nothing and answers a failed page whose `refused` says them (after
 *  "refused: "). Asked only for a read that would be sent: never for a part of a page the run's pages hold (a call
 *  answered from them sends nothing), nor for anything but an absolute http(s) URL (refused unsent anyway). An admission
 *  that throws refuses the read: the host's limit is never skipped because it could not be read. */
export type Admit = (host: string, url: string) => string | undefined | Promise<string | undefined>;

/** The host a read of `url` reaches, as an admission (Admit) counts it: the hostname its URL parses to (lowercase, an
 *  internationalised name in its ASCII form, an IPv6 address in brackets), without a trailing dot, which names the same
 *  host; undefined for anything but an absolute http(s) URL. */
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

/** The URL a provider is sent for `url`, as parsed (its `href`), so the provider reads the host the guard checked; or
 *  `why` it may not go: readDirect's own refusals, in its words (not a URL, the href's length, the port, a user name or
 *  password), no guard, or the guard's check failing within `ms` and the caller's signal (a check out of time too). */
async function passes(url: unknown, guard: Guard | undefined, options: GuardOptions, ms: number): Promise<{ href: string } | { why: string }> {
  const unsent = unsendable(url);
  if ("why" in unsent) return unsent;
  const target = unsent.url;
  if (!guard) return { why: "no public-host guard was given" };
  const signal = AbortSignal.any([AbortSignal.timeout(ms), ...(options.signal ? [options.signal] : [])]);
  return guard.check(target.href, { ...(options.lookup ? { lookup: options.lookup } : {}), signal }).then(() => ({ href: target.href }), () => ({ why: "the URL did not pass the public-host guard" }));
}

/** What one read is given: the readers, the order they are asked in, the guard, the check's bound, the log, and where its
 *  turns go. */
type ReadWith = { readers: Readers; order: readonly FetchProvider[]; guard?: Guard; checkMs: number; options: ReadOptions; log?: WebLog; tries: Try[]; admit?: Admit; admitMs: number };

/** The page at `url` read once, by the providers of `order` in turn, each turn recorded in `tries` as it is taken, once
 *  `admit` admits it (refused, no provider is asked, and the failed page says why). A provider that ends the order (the
 *  guarded direct fetch) answers whatever it reads, each redirect it would follow to another host admitted first
 *  (redirectsAdmitted). Any other is asked where its reader
 *  is given and not held and the guard passes the URL within `checkMs`, and is sent the URL as the guard checked it; why
 *  a read gave no page, or why a turn was not asked, is said on the page, and logged or recorded as its FetchShape says. */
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
    // A provider is sent the URL the guard checked, as parsed (passes), or not asked, saying why in readDirect's words.
    const before = reader.held();
    const checked = before ? undefined : await passes(url, guard, options, checkMs);
    // Asked again after the check: a refusal while it ran (its key's, by the other tool) holds it for this read too.
    const held = before ?? reader.held();
    const why = held ?? (checked && "why" in checked ? failure("refused", "GUARD", `not tried: ${checked.why}`) : undefined);
    if (why !== undefined) {
      if (shape.miss === "said" || held) said[id as AheadProvider] = why.message;
      // Every turn not asked is on the receipt, as search's are: one its breaker holds as held, any other (its key refused
      // earlier, the guard's refusal) as a failed one.
      if (held?.code === HELD_CODE) tries.push({ provider: id, outcome: "held", failure: held, ms: 0 });
      else tries.push({ provider: id, outcome: "error", error: why.message, failure: why });
      continue;
    }
    const read = await reader.read((checked as { href: string }).href, options);
    if ("ok" in read && read.ok) {
      tries.push({ provider: id, outcome: "ok" });
      // A reason is said only beside the direct fetch's answer or none's: webFetchText's line says it was fetched directly.
      // A second scrub behind the client's own, kept on purpose: it covers a url the client did not clear and has not cut.
      return { ...read, url: withoutCredentials(read.url), via: id };
    }
    // What a provider says reaches the page, the receipt and the log with no URL's user name or password in it: scrubbed
    // whole as it is read, before any cut (a second scrub behind the client's own, kept on purpose).
    const error = withoutUserinfo(read.error ?? "");
    const limit: Limit | undefined = "limit" in read ? read.limit : undefined;
    const typed = "failure" in read && read.failure ? { failure: { ...read.failure, message: withoutUserinfo(read.failure.message) } } : {};
    // A read that met a limit is said by what holds the provider now, never by the provider's words for it.
    const holding = limit ? reader.holding?.() : undefined;
    const words = holding ? holdingWords(holding) : error;
    // Every failed read's turn is recorded alike: its words cut at 300, the limit it met.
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

/** `reading`, or, as soon as `signal` stops this call, a failed page saying so (as a stopped read reads): the read
 *  itself goes on for the run's other callers of the URL, within its own time limits. */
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

/** What webFetch is given: the guard's resolver and fetch (a test's) and the part, the `readers` and their `order`
 *  (FETCH_ORDER by default; a provider that ends it is made here where no reader is given for it), the run's `pages`,
 *  the `guard`, the guard check's bound (`checkMs`), the `log`, `tries`, where a read this call starts records its
 *  turns (a call answered from `pages` records none), and `admit`, asked before a read this call starts (Admit). */
export type WebFetchOptions = ReadOptions & Part & { readers?: Readers; pages?: Pages; order?: readonly FetchProvider[]; guard?: Guard; checkMs?: number; log?: WebLog; tries?: Try[]; admit?: Admit; admitMs?: number };

/** The page at `url` as read once a run: from `pages`, the run's, where it holds the URL's page (pageKey: read, or being
 *  read), with no request of its own; else read once (readOnce), kept there from the read's start (Pages). The read is
 *  the run's, not a caller's: no caller's signal reaches it (it keeps Parallel's and the fetch's own time limits), so one
 *  caller's stop never fails another's; each caller stops waiting at its own signal (untilStopped). `read` is the page as
 *  this call asked for it; `shared`, the run's read behind it, the same page under every fragment (asAskedBy). */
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

/** `read`, started for `from` and shared by `url` (the same page's key, pageKey), as a read of `url` would name it: the
 *  fragment `from` asked for, where the page names it, becomes the one `url` asks for. A page that names another
 *  fragment (a redirect's, or none) is as it is. */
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

/** The part `part` names of a page read once (webRead), as a WebPage, how it came after it; a read that failed as it is.
 *  Each is the call's own, its links array included: the read is the run's, shared by every call for the page, and a
 *  caller that changes its answer changes no other call's. */
export function webPart(read: WebRead | WebUnread, part: Part = {}): WebPage {
  if (!read.ok) return { ...read, links: [...read.links] };
  const { via, ...page } = read;
  const said = missesOf(read);
  for (const id of AHEAD) delete page[id];
  const own = partOfRead(page, part);
  return { ...own, links: [...own.links], via, ...said };
}

const AHEAD_IDS: ReadonlySet<string> = new Set(AHEAD);
/** Why each provider asked ahead of the one that gave `page` gave none, by its id (Via), in the order they were asked. */
export function missesOf(page: object): Partial<Record<AheadProvider, string>> {
  return Object.fromEntries(Object.entries(page).filter(([id, why]) => AHEAD_IDS.has(id) && typeof why === "string"));
}

/** The part (`offset`, `maxChars`) of the page at `url` as a WebPage: webPart of webRead. */
export async function webFetch(url: unknown, { offset, maxChars, ...options }: WebFetchOptions = {}): Promise<WebPage> {
  return webPart((await webRead(url, options)).read, { offset, maxChars });
}

/** What the part no part follows says of a page whose HTML readPage cut before it was read (html_chars). */
const CUT_LINE = `The page was cut at ${HTML_READ_CHARS.toLocaleString("en-US")} characters of HTML before reading; the rest wasn't read.`;

/** What the part no part follows says of a page whose body ran past the bytes the direct fetch reads (cut_bytes). */
const BYTES_LINE = `The page is longer than the ${PAGE_MAX_BYTES / (1024 * 1024)} MiB web_fetch reads, so its text here is only the start; the rest wasn't read.`;
/** Whether some of `page` is out of web_fetch's reach, as this part shows it: its body or its HTML cut before it was
 *  read, its text past PAGE_READ_MAX_CHARS (the last part reached says so; any part, where the whole length is known). */
const outOfReach = (page: Page): boolean => page.cut_bytes !== undefined || page.html_chars !== undefined || page.beyond_read === true || (page.original_chars ?? 0) > PAGE_READ_MAX_CHARS;

/** Where a part of a page is in it, for the model: which characters of how many, and the call that reads on; the end of
 *  the page, or where it was cut before it was read; or that the offset is past it. Nothing for a page read whole, or
 *  one that was not read. Of a page some of which web_fetch can't reach, it says so on every part that shows it, and
 *  names `save` (a tool that keeps a URL whole as a file) where one is given. */
function partLine(page: Page, name: string, save?: string): string | undefined {
  const line = placeLine(page, name);
  if (line === undefined || !save || !outOfReach(page)) return line;
  return `${line}${saveWords(save)}`;
}

/** What an objective's answer (found) says of a page some of which web_fetch can't reach: its chunks are of the part
 *  read, and the rest was never searched; naming `save` as partLine does. Nothing for a page read whole. */
function foundLine(page: FoundPage, save?: string): string | undefined {
  if (!outOfReach(page as unknown as Page)) return undefined;
  const line = "These chunks are from the start of the page alone: web_fetch didn't read the rest, so it wasn't searched.";
  return save ? `${line}${saveWords(save)}` : line;
}
/** The sentence that names `save`, the run's tool that keeps a URL whole as a file. */
const saveWords = (save: string) => ` To keep the whole page, save it as a file with ${save} (its url, and a path whose extension names its type, such as page.txt or page.html), then read that file.`;

/** partLine's place, before any word of `save`. */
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
  if (page.original_chars === undefined) return undefined;
  if (page.chars === 0) return `Nothing at offset=${start}: the page has ${page.original_chars} characters.`;
  return `Characters ${start}-${end} of ${page.original_chars}: the end of the page.`;
}

/** What answered after the providers ahead gave no page: the direct fetch, which read it or failed too, or nothing (Via:
 *  reasons are said only there). */
function cameBy(page: { ok: boolean; via?: unknown }): string {
  if (page.via === "none") return "no provider after it read the page";
  return page.ok ? "this one was fetched directly" : "the direct fetch failed too";
}

/** A page as the tool `name` answers the model: its JSON, then a line for each provider ahead that gave none saying why
 *  and what gave the page instead, and one saying where this part is in the page when it is not all of it: of a page
 *  some of which web_fetch can't reach, naming `save`, a tool the run has that keeps a URL whole as a file, where given. */
export function webFetchText(page: WebPage | Page | FoundPage, name: string = "web_fetch", save?: string): string {
  const lines = [JSON.stringify(page)];
  const came = cameBy(page as { ok: boolean; via?: unknown });
  for (const [id, why] of Object.entries(missesOf(page))) {
    if (why) lines.push(`${providerName(id)} gave no page (${why}); ${came}.`);
  }
  const where = "found" in page ? foundLine(page, save) : partLine(page, name, save);
  if (where) lines.push(where);
  return lines.join("\n");
}
