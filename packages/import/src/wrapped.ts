// A year of work under a home, as numbers: what the year used, by which harnesses and models, and when. Every figure is
// bucketed by its REQUEST's time in the requested IANA zone (the machine's local zone by default; a session that spans New Year splits); a session counts in
// `sessions` for the year its first request falls in. Text-free as parseHome's totals are: counts, names and times only,
// never a prompt, a title, a path or a project.
import { type Catalog, builtinCatalog, priceRequests } from "./price.js";
import { type ParseOptions, parseHome, type SessionRequest, type SourceOutcome } from "./home.js";
import { READERS, SOURCES } from "./readers/index.js";
import { ACTIVE_GAP_MS, type Usage } from "./types.js";
import { addTokens, noTokens, type Tokens } from "./usage.js";

export type Wrapped = {
  year: number;
  timezone: string;
  /** Sessions whose first request is in the year, their prompts (`turns`, the person's own) with them. */
  sessions: number;
  turns: number;
  /** All agent requests in those qualifying sessions, including requests after the year boundary. */
  qualifyingRequests: number;
  /** Requests in the year, each once, subagents' with them. */
  requests: number;
  tokens: Tokens;
  /** List price (the catalog's) of the requests it could price, USD; `unpricedRequests` counts those it could not (an
   *  unlisted model, no usage), so a sum that left some out says so. */
  cost: number;
  unpricedRequests: number;
  /** Requests whose session recorded no tokens for them (Cursor's CLI keeps none; pi leaves usage off an aborted
   *  request): `tokens` holds none of theirs, so a year of only these has unknown tokens, not zero. */
  tokensUnknownRequests: number;
  /** The year's requests whose time is only their session's start (Cursor keeps no message times): counted in the hours
   *  and days at that start, never in `activeMs`. */
  timeUnknownRequests: number;
  /** Local days with a request, ascending: that day's requests and tokens (input, output and cache together). */
  days: { day: string; requests: number; tokens: number }[];
  /** All twelve local months: qualifying sessions (by first request), requests, and active days. */
  months: { month: string; sessions: number; requests: number; activeDays: number }[];
  /** Requests by local hour of the day (24) and by weekday (7, Sunday first). */
  hours: number[];
  weekdays: number[];
  /** The same request buckets, excluding requests whose source only knows the session's start time. */
  timedHours: number[];
  timedWeekdays: number[];
  /** Qualifying-session counts in the aggregate buckets the Wrapped persona rules consume. */
  sessionPromptBuckets: { zero: number; one: number; two: number; three: number; four: number; five: number; six: number; sevenPlus: number };
  /** Null when at least one qualifying session has no request times of its own. */
  sessionActiveMinuteBuckets: { under15: number; from15To59: number; from60To239: number; from240: number } | null;
  /** Time at work: the gaps between a session's requests of the year, each counted when it is under ACTIVE_GAP_MS. */
  activeMs: number;
  /** By reader's harness, the way serve runs it, and by model ("provider/model", "unknown" for a request naming none). */
  harnesses: { harness: string; sessions: number; requests: number; tokens: number; tokensUnknownRequests: number }[];
  /** `unpricedRequests` per model: of its requests, those its `cost` leaves out (all of them: no price was known). */
  models: { model: string; requests: number; tokens: Tokens; cost: number; unpricedRequests: number; tokensUnknownRequests: number }[];
  sources: { source: string; sessions: number; requests: number }[];
  /** Every requested source, including those with no files or a bounded read that did not finish. */
  coverage: { source: string; harness: string; status: SourceOutcome["status"]; sessions: number; requests: number; unreadFiles: number; firstDay: string | null; lastDay: string | null }[];
};

const all = (t: Tokens) => t.input + t.output + t.cacheRead + t.cacheWrite;
const by = <T>(map: Map<string, T>, key: string, make: () => T): T => map.get(key) ?? map.set(key, make()).get(key)!;

const WEEKDAY = new Map(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((name, index) => [name, index]));
function localClock(timezone: string) {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", weekday: "short" });
  } catch {
    throw new RangeError(`timezone: an IANA time zone, not ${timezone}`);
  }
  const canonical = formatter.resolvedOptions().timeZone || timezone;
  return {
    timezone: canonical,
    at(ms: number) {
      const parts = Object.fromEntries(formatter.formatToParts(ms).map(({ type, value }) => [type, value]));
      const day = `${parts.year}-${parts.month}-${parts.day}`;
      return { year: Number(parts.year), day, month: day.slice(0, 7), hour: Number(parts.hour), weekday: WEEKDAY.get(parts.weekday!)! };
    },
  };
}

/** `year` under `home`, from parseHome's reads: its options (`state` and `requests` aside). */
export async function wrappedHome(home: string, year: number, options: Omit<ParseOptions, "state" | "requests"> & { timezone?: string; price?: (model: string | undefined, usage: Usage) => Promise<number | undefined> | number | undefined } = {}): Promise<Wrapped> {
  const clock = localClock(options.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"));
  const prices: Catalog | undefined = options.catalog === false ? undefined : (options.catalog ?? (await builtinCatalog()));
  const out: Wrapped = {
    year, timezone: clock.timezone, sessions: 0, turns: 0, qualifyingRequests: 0, requests: 0, tokens: noTokens(), cost: 0, unpricedRequests: 0,
    tokensUnknownRequests: 0, timeUnknownRequests: 0, days: [], months: [],
    hours: new Array<number>(24).fill(0), weekdays: new Array<number>(7).fill(0),
    timedHours: new Array<number>(24).fill(0), timedWeekdays: new Array<number>(7).fill(0),
    sessionPromptBuckets: { zero: 0, one: 0, two: 0, three: 0, four: 0, five: 0, six: 0, sevenPlus: 0 },
    sessionActiveMinuteBuckets: { under15: 0, from15To59: 0, from60To239: 0, from240: 0 },
    activeMs: 0, harnesses: [], models: [], sources: [], coverage: [],
  };
  const days = new Map<string, { requests: number; tokens: number }>();
  const monthSessions = new Map<string, number>();
  const sourceDays = new Map<string, Set<string>>();
  const harnesses = new Map<string, { sessions: number; requests: number; tokens: number; tokensUnknownRequests: number }>();
  const models = new Map<string, { requests: number; tokens: Tokens; cost: number; unpricedRequests: number; tokensUnknownRequests: number }>();
  const sources = new Map<string, { sessions: number; requests: number }>();
  // The usage of each model's requests of the year, priced once the read is over (a rejection of the price then rejects
  // this call, with no promise left floating), and each request that carries none, which no price can cover.
  const usages = new Map<string, Usage[]>();
  const readerOf = (source: string) => ((options.readers ?? READERS) as Record<string, { harness: string; untimed?: true } | undefined>)[source];
  const harnessOf = (source: string) => readerOf(source)?.harness ?? source;
  const outcomes = options.sourceOutcomes ?? new Map<string, SourceOutcome>();
  await parseHome(home, {
    ...options,
    sourceOutcomes: outcomes,
    requests: (totals, requests, started) => {
      const timed = requests.filter((r) => Number.isFinite(r.at)).sort((a, b) => a.at - b.at);
      const mine = timed.filter((r) => clock.at(r.at).year === year);
      const counted = started !== undefined && clock.at(started).year === year;
      if (counted) {
        out.sessions += 1;
        out.turns += totals.turns;
        out.qualifyingRequests += timed.length;
        if (totals.turns === 0) out.sessionPromptBuckets.zero += 1;
        else if (totals.turns === 1) out.sessionPromptBuckets.one += 1;
        else if (totals.turns === 2) out.sessionPromptBuckets.two += 1;
        else if (totals.turns === 3) out.sessionPromptBuckets.three += 1;
        else if (totals.turns === 4) out.sessionPromptBuckets.four += 1;
        else if (totals.turns === 5) out.sessionPromptBuckets.five += 1;
        else if (totals.turns === 6) out.sessionPromptBuckets.six += 1;
        else out.sessionPromptBuckets.sevenPlus += 1;
        by(sources, totals.source, () => ({ sessions: 0, requests: 0 })).sessions += 1;
        by(harnesses, harnessOf(totals.source), () => ({ sessions: 0, requests: 0, tokens: 0, tokensUnknownRequests: 0 })).sessions += 1;
        const month = clock.at(started!).month;
        monthSessions.set(month, (monthSessions.get(month) ?? 0) + 1);
      }
      const untimed = readerOf(totals.source)?.untimed === true;
      if (counted) {
        if (untimed) out.sessionActiveMinuteBuckets = null;
        else if (out.sessionActiveMinuteBuckets) {
          let active = 0;
          for (let i = 1; i < timed.length; i++) if (timed[i]!.at - timed[i - 1]!.at < ACTIVE_GAP_MS) active += timed[i]!.at - timed[i - 1]!.at;
          const minutes = active / 60_000;
          if (minutes < 15) out.sessionActiveMinuteBuckets.under15 += 1;
          else if (minutes < 60) out.sessionActiveMinuteBuckets.from15To59 += 1;
          else if (minutes < 240) out.sessionActiveMinuteBuckets.from60To239 += 1;
          else out.sessionActiveMinuteBuckets.from240 += 1;
        }
      }
      for (let i = 0; i < mine.length; i++) {
        const r = mine[i]!;
        const when = clock.at(r.at);
        const held = all(addTokens(noTokens(), r.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }));
        out.requests += 1;
        if (r.usage) addTokens(out.tokens, r.usage);
        out.hours[when.hour]! += 1;
        out.weekdays[when.weekday]! += 1;
        if (!untimed) {
          out.timedHours[when.hour]! += 1;
          out.timedWeekdays[when.weekday]! += 1;
        }
        const d = by(days, when.day, () => ({ requests: 0, tokens: 0 }));
        d.requests += 1;
        d.tokens += held;
        by(sourceDays, totals.source, () => new Set()).add(when.day);
        by(sources, totals.source, () => ({ sessions: 0, requests: 0 })).requests += 1;
        const h = by(harnesses, harnessOf(totals.source), () => ({ sessions: 0, requests: 0, tokens: 0, tokensUnknownRequests: 0 }));
        h.requests += 1;
        h.tokens += held;
        const m = by(models, r.model ?? "unknown", () => ({ requests: 0, tokens: noTokens(), cost: 0, unpricedRequests: 0, tokensUnknownRequests: 0 }));
        m.requests += 1;
        if (r.usage) addTokens(m.tokens, r.usage);
        if (untimed) out.timeUnknownRequests += 1;
        else if (i > 0 && r.at - mine[i - 1]!.at < ACTIVE_GAP_MS) out.activeMs += r.at - mine[i - 1]!.at;
        // A request with no usage (pi leaves it off an aborted request) is unpriced; known zero usage is free and priced.
        if (r.usage) by(usages, r.model ?? "unknown", () => []).push(r.usage);
        else {
          out.unpricedRequests += 1;
          m.unpricedRequests += 1;
          out.tokensUnknownRequests += 1;
          h.tokensUnknownRequests += 1;
          m.tokensUnknownRequests += 1;
        }
      }
    },
  });
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  // One price per model: the caller's per request, or the catalog's over all of the model's requests at once (one rounding
  // of the model's sum, so many requests of a fraction of a cent each still add up). A model it cannot price leaves only
  // its own requests out, counted in `unpricedRequests`.
  for (const [model, list] of usages) {
    const known = model === "unknown" ? undefined : model;
    let usd: number | undefined;
    // A request of known zero tokens is free at any price: it is neither priced nor counted as unpriced.
    const paid = list.filter((usage) => usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0);
    if (paid.length === 0) continue;
    if (options.price) {
      // The caller's price answers per request: one it cannot price is left out alone.
      for (const usage of paid) {
        const one = await options.price(known, usage);
        if (one === undefined) {
          out.unpricedRequests += 1;
          models.get(model)!.unpricedRequests += 1;
        } else usd = (usd ?? 0) + one;
      }
      if (usd === undefined) continue;
    } else if (prices) usd = await priceRequests(paid.map((usage) => ({ ...(known ? { model: known } : {}), usage })), prices);
    if (usd === undefined) {
      out.unpricedRequests += paid.length;
      models.get(model)!.unpricedRequests += paid.length;
    } else {
      out.cost += usd;
      models.get(model)!.cost = usd;
    }
  }
  out.cost = round(out.cost);
  out.days = [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, v]) => ({ day: d, ...v }));
  out.months = Array.from({ length: 12 }, (_, index) => {
    const month = `${year}-${String(index + 1).padStart(2, "0")}`;
    const active = out.days.filter(({ day }) => day.startsWith(`${month}-`));
    return { month, sessions: monthSessions.get(month) ?? 0, requests: active.reduce((sum, entry) => sum + entry.requests, 0), activeDays: active.length };
  });
  out.harnesses = [...harnesses].map(([harness, v]) => ({ harness, ...v })).sort((a, b) => b.tokens - a.tokens || (a.harness < b.harness ? -1 : 1));
  out.models = [...models].map(([model, v]) => ({ model, ...v, cost: round(v.cost) })).sort((a, b) => all(b.tokens) - all(a.tokens) || (a.model < b.model ? -1 : 1));
  out.sources = [...sources].map(([source, v]) => ({ source, ...v })).sort((a, b) => b.requests - a.requests || (a.source < b.source ? -1 : 1));
  const requested = options.sources ?? SOURCES;
  out.coverage = requested.map((source) => {
    const counts = sources.get(source) ?? { sessions: 0, requests: 0 };
    const observed = [...(sourceDays.get(source) ?? [])].sort();
    const outcome = outcomes.get(source) ?? { status: "unavailable" as const, unreadFiles: 0 };
    return {
      source,
      harness: harnessOf(source) || "unknown",
      status: outcome.status,
      sessions: counts.sessions,
      requests: counts.requests,
      unreadFiles: outcome.unreadFiles,
      firstDay: observed[0] ?? null,
      lastDay: observed.at(-1) ?? null,
    };
  });
  return out;
}
