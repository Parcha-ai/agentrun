// GET /v2/wrapped: a year of the work under this machine's home (Claude Code, Codex, pi and every other source the import
// package reads), as numbers. The import package's wrappedHome does the reading; this is its answer in the API's words,
// with the runs imported here beside it. Numbers and names only: no prompt, title, path or project is in it.
import { CACHE_CAUSES, HARNESS_OF, type Wrapped } from "@parcha/agentrun-import";
import { deriveWrappedSummary, type WrappedSummary } from "@parcha/agentrun-wrapped";
import type { StoreAnalytics } from "./store-reads/analytics.js";

const total = ({ input, output, cacheRead, cacheWrite }: Wrapped["tokens"]) => input + output + cacheRead + cacheWrite;

const localYear = (at: Date, timezone: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric" }).format(at));
const localYearStart = (year: number, timezone: string): Date => {
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const target = Date.UTC(year, 0, 1);
  let instant = target;
  for (let pass = 0; pass < 2; pass++) {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
    const shown = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    instant -= shown - target;
  }
  return new Date(instant);
};

export const wrappedYearBounds = (year: number, timezone: string) => ({ from: localYearStart(year, timezone).toISOString(), to: localYearStart(year + 1, timezone).toISOString() });

/** The year's imported runs' cache (the store's sums, StoreAnalytics.cache) as GET /v2/wrapped serves it: null when no
 *  run of the year was analyzed. Each cause there, 0 where none. Only runs imported here are in it: a session the owner
 *  left out of the import, or imported before the import analyzed caches, is not. */
export function cacheView(cache: StoreAnalytics["cache"] | undefined) {
  if (!cache?.runs) return null;
  const byCause = (counts: Record<string, number>) => Object.fromEntries(CACHE_CAUSES.map((cause) => [cause, counts[cause] ?? 0]));
  return {
    runs: cache.runs,
    hit_rate: cache.prompt > 0 ? Math.round((cache.read / cache.prompt) * 1e4) / 1e4 : null,
    breaks: byCause(cache.breaks),
    extra_cost_usd: byCause(cache.extraCost),
    unpriced_breaks: cache.unpriced,
  };
}

/** The keys and tokens the import cut from the year's imported runs (StoreAnalytics.secrets) as GET /v2/wrapped serves
 *  them: the runs counted, those that held a key, and the keys cut. Null when no run of the year was counted. Numbers
 *  alone: no key, shape or place. */
export function secretsView(secrets: StoreAnalytics["secrets"] | undefined) {
  if (!secrets?.runs) return null;
  return { runs: secrets.runs, runs_holding: secrets.holding, removed: secrets.removed };
}

/** `wrapped` (the import package's) as GET /v2/wrapped serves it, the runs imported from each source (`imported`), their
 *  cache (`cache`, cacheView) and the keys their import cut (`secrets`, secretsView). */
export function summaryView(wrapped: Wrapped, now = new Date()): WrappedSummary {
  const timezone = wrapped.timezone;
  const cutoff = wrapped.year === localYear(now, timezone) ? now.toISOString() : wrappedYearBounds(wrapped.year, timezone).to;
  return deriveWrappedSummary({
    surface: "local",
    year: wrapped.year,
    timezone,
    cutoff,
    session_unit: "sessions",
    qualifying_sessions: wrapped.sessions,
    requests: wrapped.requests,
    tokens: wrapped.tokensUnknownRequests > 0 ? null : total(wrapped.tokens),
    days: wrapped.days.map(({ day, requests }) => ({ day, requests })),
    months: wrapped.months.map(({ month, sessions, requests, activeDays }) => ({ month, qualifying_sessions: sessions, requests, active_days: activeDays })),
    // Persona roles and the summary mix count the tool the person used (source), not serve's harness implementation.
    harnesses: wrapped.sources.map(({ source, sessions }) => ({ harness: source, qualifying_sessions: sessions })),
    requests_by_local_hour: wrapped.timedHours,
    requests_by_local_weekday: wrapped.timedWeekdays,
    untimed_requests: wrapped.timeUnknownRequests,
    total_prompts: wrapped.turns,
    total_requests: wrapped.qualifyingRequests,
    session_prompt_buckets: {
      zero: wrapped.sessionPromptBuckets.zero,
      one: wrapped.sessionPromptBuckets.one,
      two: wrapped.sessionPromptBuckets.two,
      three: wrapped.sessionPromptBuckets.three,
      four: wrapped.sessionPromptBuckets.four,
      five: wrapped.sessionPromptBuckets.five,
      six: wrapped.sessionPromptBuckets.six,
      seven_plus: wrapped.sessionPromptBuckets.sevenPlus,
    },
    session_active_minute_buckets: wrapped.sessionActiveMinuteBuckets
      ? {
          under_15: wrapped.sessionActiveMinuteBuckets.under15,
          from_15_to_59: wrapped.sessionActiveMinuteBuckets.from15To59,
          from_60_to_239: wrapped.sessionActiveMinuteBuckets.from60To239,
          from_240: wrapped.sessionActiveMinuteBuckets.from240,
        }
      : null,
    sources: wrapped.coverage.map(({ source, status, sessions, requests, unreadFiles, firstDay, lastDay }) => ({
      source,
      harness: source,
      status,
      qualifying_sessions: sessions,
      requests,
      unread_files: unreadFiles,
      first_day: firstDay,
      last_day: lastDay,
    })),
  });
}

export function wrappedView(wrapped: Wrapped, imported: readonly { source: string; runs: number }[], unreadFiles = 0, cache?: StoreAnalytics["cache"], secrets?: StoreAnalytics["secrets"], now?: Date) {
  const { input, output, cacheRead, cacheWrite } = wrapped.tokens;
  return {
    year: wrapped.year,
    sessions: wrapped.sessions,
    turns: wrapped.turns,
    requests: wrapped.requests,
    tokens: { input, output, cache_read: cacheRead, cache_write: cacheWrite },
    cost_usd: wrapped.cost,
    unpriced_requests: wrapped.unpricedRequests,
    tokens_unknown_requests: wrapped.tokensUnknownRequests,
    time_unknown_requests: wrapped.timeUnknownRequests,
    days: wrapped.days,
    hours: wrapped.hours,
    weekdays: wrapped.weekdays,
    active_ms: wrapped.activeMs,
    // The sources behind each harness (several can share one), so the console links a harness's numbers to their runs
    // without a copy of the table, in the order of `sources`: a source of a reader outside it is its own harness, as wrappedHome counts it.
    harnesses: wrapped.harnesses.map(({ harness, sessions, requests, tokens, tokensUnknownRequests }) => ({ harness, sessions, requests, tokens, tokens_unknown_requests: tokensUnknownRequests, sources: wrapped.sources.map((s) => s.source).filter((source) => ((HARNESS_OF as Record<string, string | undefined>)[source] ?? source) === harness) })),
    models: wrapped.models.map(({ model, requests, tokens, cost, unpricedRequests, tokensUnknownRequests }) => ({ model, requests, tokens: total(tokens), cost_usd: cost, unpriced_requests: unpricedRequests, tokens_unknown_requests: tokensUnknownRequests })),
    sources: wrapped.sources,
    imported: imported.map(({ source, runs }) => ({ source, runs })),
    unread_files: unreadFiles,
    cache: cacheView(cache),
    secrets: secretsView(secrets),
    summary: summaryView(wrapped, now),
  };
}

/** A complete current-year read is kept for a day: a large home can take minutes and an explicit refresh is available. */
export const WRAPPED_CURRENT_KEEP_MS = 24 * 60 * 60_000;
/** Failed or incomplete reads are held briefly so repeated page requests do not immediately repeat the same work. */
const WRAPPED_RETRY_KEEP_MS = 60_000;
/** How long GET /v2/wrapped waits for a read before it answers 503 with a retry (the read goes on). */
export const WRAPPED_WAIT_MS = 15_000;
/** A year's wrappedHome over this machine's home, and how many session files it could not read (one gone since it was
 *  listed, or one this user cannot open): the numbers are short by those, and say so. */
export type WrappedRead = { wrapped: Wrapped; unread: number };

/** `read` (one year's read, on the server's import worker), each year's shared: a read still going, or waiting its turn,
 *  is shared however long it takes; once it ends, a year already over when its read began is kept until the server stops
 *  (its requests were all in), and any other (this year's, one that ended while it was read, or an incomplete source
 *  snapshot) for a day when complete, or a minute when failed or incomplete. `refresh` starts a new completed read but
 *  still shares one in progress. One read at
 *  a time: each is a worker holding a year's sessions, so a year asked while another is read waits for it to end. A read
 *  that fails frees the turn and is kept for a minute too, whatever its year: an ask within it gets the same failure, not
 *  another read of a home that fails it (one past the worker's heap would fail each one). One per server. */
export function keptReads(read: (year: number) => Promise<WrappedRead>, currentYear: () => number = () => new Date().getFullYear()): (year: number, refresh?: boolean) => Promise<WrappedRead> {
  type Entry = { read: Promise<WrappedRead>; began?: number; at?: number; failed?: boolean; incomplete?: boolean };
  const kept = new Map<number, Entry>();
  // The read whose turn it is or the last one given a turn, until it ends: the next starts after it.
  let turn: Promise<void> | undefined;
  const inTurn = (start: () => Promise<WrappedRead>): Promise<WrappedRead> => {
    const started = turn ? turn.then(start) : start();
    const mine = started.then(
      () => undefined,
      () => undefined,
    );
    turn = mine;
    void mine.then(() => {
      if (turn === mine) turn = undefined;
    });
    return started;
  };
  return (year, refresh = false) => {
    const held = kept.get(year);
    const now = Date.now();
    const keepMs = held?.failed || held?.incomplete ? WRAPPED_RETRY_KEEP_MS : WRAPPED_CURRENT_KEEP_MS;
    const rolledOver = held && !held.failed && !held.incomplete && year === held.began && year < currentYear();
    if (held && (held.at === undefined || (!refresh && !rolledOver && ((!held.failed && !held.incomplete && year < held.began!) || now - held.at < keepMs)))) return held.read;
    const entry: Entry = {} as Entry;
    entry.read = inTurn(() => {
      entry.began = currentYear();
      return read(year);
    });
    kept.set(year, entry);
    entry.read.then(
      ({ wrapped }) => {
        entry.at = Date.now();
        entry.incomplete = wrapped.coverage?.some((source) => source.status !== "read" && source.status !== "not_found") ?? false;
      },
      () => {
        entry.at = Date.now();
        entry.failed = true;
      },
    );
    return entry.read;
  };
}

/** keptReads over `read`, with each failed read given to `log` once, as it fails: the ask that started it may have had its
 *  answer (a 503) long before, and the asks in the minute it is kept get the same failure, not another read or log. */
export function loggedReads(read: (year: number) => Promise<WrappedRead>, log: (year: number, error: Error) => void, currentYear?: () => number): (year: number, refresh?: boolean) => Promise<WrappedRead> {
  return keptReads(
    (year) => read(year).catch((error: Error) => {
        log(year, error);
        throw error;
      }),
    currentYear,
  );
}

/** `read`'s answer if it comes within `ms`, else undefined (the read goes on). */
export async function within<T>(read: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => void (timer = setTimeout(resolve, ms, undefined)));
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}
