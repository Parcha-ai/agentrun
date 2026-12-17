export const WORK_STYLE_MIN_SESSIONS = 10;
export const WORK_STYLE_MIN_ACTIVE_DAYS = 5;
export const SWITCH_HITTER_MIN_HARNESSES = 2;
export const SWITCH_HITTER_MIN_SHARE = 0.2;
export const SWITCH_HITTER_MIN_SESSIONS = 5;
export const SPRINTER_MIN_ACTIVE_DAYS = 10;
export const SPRINTER_TOP_FIFTH_MIN_SHARE = 0.5;
export const REGULAR_MIN_CALENDAR_WEEKS = 8;
export const REGULAR_MIN_ACTIVE_WEEK_SHARE = 0.6;

export type WrappedSurface = "local" | "hosted";
export type WrappedSessionUnit = "sessions" | "runs";
export type WrappedWorkStyleId = "switch_hitter" | "sprinter" | "regular" | "all_rounder";
export type WrappedShareVariant = "type_led" | "stats_led";
export type WrappedSourceStatus = "read" | "partial" | "timed_out" | "unavailable" | "not_found";
export type WrappedDayWindow = { first_day: string; last_day: string };
export type WrappedMetric<U extends string = string> = { value: number | null; unit: U; denominator: number | null };
export type WrappedSourceCoverage = {
  source: string;
  harness: string;
  status: WrappedSourceStatus;
  qualifying_sessions: number;
  requests: number;
  unread_files: number;
  observed_window: WrappedDayWindow | null;
};
export type WrappedMonthCounts = { month: string; qualifying_sessions: number; requests: number; active_days: number };
export type WrappedHarnessCounts = { harness: string | null; qualifying_sessions: number };
export type WrappedDayCounts = { day: string; requests: number };
export type WrappedSourceCounts = Omit<WrappedSourceCoverage, "harness" | "observed_window"> & {
  harness: string | null;
  first_day?: string | null;
  last_day?: string | null;
};
export type WrappedSummaryCounts = {
  surface: WrappedSurface;
  year: number;
  timezone: string;
  cutoff: string;
  session_unit: WrappedSessionUnit;
  qualifying_sessions: number;
  requests: number;
  tokens: number | null;
  days: WrappedDayCounts[];
  months: WrappedMonthCounts[];
  harnesses: WrappedHarnessCounts[];
  sources: WrappedSourceCounts[];
};
export type WrappedWorkStyleBasis = {
  qualifying_sessions: number;
  active_days: number;
  qualifying_harnesses: number;
  busiest_fifth_days: number;
  busiest_fifth_requests: number;
  busiest_fifth_share: number;
  calendar_weeks: number;
  active_weeks: number;
  active_week_share: number;
};
export type WrappedWorkStyle = {
  id: WrappedWorkStyleId | null;
  rule_version: "work-style/1";
  reason: "eligible" | "not_enough_activity";
  basis: WrappedWorkStyleBasis;
  window: WrappedDayWindow | null;
};
export type WrappedCardEligibility = { eligible: boolean; reason: string };
export type WrappedSummary = {
  schema: "wrapped-summary/1";
  surface: WrappedSurface;
  year: number;
  timezone: string;
  cutoff: string;
  observed_window: WrappedDayWindow | null;
  coverage: { sources: WrappedSourceCoverage[] };
  metrics: {
    active_days: WrappedMetric<"days">;
    qualifying_sessions: WrappedMetric<WrappedSessionUnit>;
    requests: WrappedMetric<"requests">;
    tokens: WrappedMetric<"tokens">;
    months: Array<{
      month: string;
      qualifying_sessions: WrappedMetric<WrappedSessionUnit>;
      requests: WrappedMetric<"requests">;
      active_days: WrappedMetric<"days">;
    }>;
    peak_month: { month: string | null } & WrappedMetric<"requests">;
    harness_mix: Array<{ harness: string } & WrappedMetric<WrappedSessionUnit>>;
  };
  work_style: WrappedWorkStyle;
  cards: {
    year: WrappedCardEligibility;
    toolkit: WrappedCardEligibility;
    work_style: WrappedCardEligibility;
    share: WrappedCardEligibility;
  };
};
export type WrappedShareChoices = {
  variant: WrappedShareVariant;
  include_active_days?: boolean;
  include_sessions?: boolean;
  include_harness_mix?: boolean;
};
export type WrappedShareBasis =
  | { kind: "balanced_harnesses"; harnesses: number }
  | { kind: "request_concentration"; share: number }
  | { kind: "active_weeks"; active_weeks: number; calendar_weeks: number }
  | { kind: "activity"; active_days: number; qualifying_sessions: number };
export type WrappedSharePayload = {
  schema: "wrapped-share/1";
  year: number;
  variant: WrappedShareVariant;
  work_style: { id: WrappedWorkStyleId; basis: WrappedShareBasis };
  stats?: {
    active_days?: number;
    qualifying_sessions?: number;
    harness_mix?: Array<{ harness: string; qualifying_sessions: number; denominator: number }>;
  };
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const finiteCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const dateMs = (value: string): number => Date.parse(`${value}T00:00:00.000Z`);
const weekStart = (value: string): number => {
  const at = dateMs(value);
  const weekday = new Date(at).getUTCDay();
  return at - ((weekday + 6) % 7) * 86_400_000;
};
const ratio = (value: number, denominator: number): number => (denominator > 0 ? value / denominator : 0);
const windowOf = (days: readonly string[]): WrappedDayWindow | null => {
  const sorted = [...new Set(days)].filter((value) => DAY.test(value)).sort();
  return sorted.length ? { first_day: sorted[0]!, last_day: sorted.at(-1)! } : null;
};
const metric = <U extends string>(value: number | null, unit: U, denominator: number | null): WrappedMetric<U> => ({ value, unit, denominator });

function basisOf(counts: WrappedSummaryCounts, observed: WrappedDayWindow | null): WrappedWorkStyleBasis {
  const active = [...new Map(counts.days.map((entry) => [entry.day, entry])).values()].sort((a, b) => b.requests - a.requests || a.day.localeCompare(b.day));
  const busiestDays = active.length ? Math.ceil(active.length / 5) : 0;
  const busiestRequests = active.slice(0, busiestDays).reduce((sum, entry) => sum + entry.requests, 0);
  const namedHarnesses = new Map<string, number>();
  for (const entry of counts.harnesses) {
    const name = entry.harness?.trim();
    if (name && name !== "unknown") namedHarnesses.set(name, (namedHarnesses.get(name) ?? 0) + entry.qualifying_sessions);
  }
  const qualifyingHarnesses = [...namedHarnesses.values()].filter((sessions) => sessions >= SWITCH_HITTER_MIN_SESSIONS && ratio(sessions, counts.qualifying_sessions) >= SWITCH_HITTER_MIN_SHARE).length;
  const activeWeeks = new Set(active.map((entry) => weekStart(entry.day))).size;
  const calendarWeeks = observed ? Math.floor((weekStart(observed.last_day) - weekStart(observed.first_day)) / (7 * 86_400_000)) + 1 : 0;
  return {
    qualifying_sessions: counts.qualifying_sessions,
    active_days: active.length,
    qualifying_harnesses: qualifyingHarnesses,
    busiest_fifth_days: busiestDays,
    busiest_fifth_requests: busiestRequests,
    busiest_fifth_share: ratio(busiestRequests, counts.requests),
    calendar_weeks: calendarWeeks,
    active_weeks: activeWeeks,
    active_week_share: ratio(activeWeeks, calendarWeeks),
  };
}

function workStyleOf(basis: WrappedWorkStyleBasis, window: WrappedDayWindow | null): WrappedWorkStyle {
  const enough = basis.qualifying_sessions >= WORK_STYLE_MIN_SESSIONS && basis.active_days >= WORK_STYLE_MIN_ACTIVE_DAYS;
  let id: WrappedWorkStyleId | null = null;
  if (enough) {
    if (basis.qualifying_harnesses >= SWITCH_HITTER_MIN_HARNESSES) id = "switch_hitter";
    else if (basis.active_days >= SPRINTER_MIN_ACTIVE_DAYS && basis.busiest_fifth_share >= SPRINTER_TOP_FIFTH_MIN_SHARE) id = "sprinter";
    else if (basis.calendar_weeks >= REGULAR_MIN_CALENDAR_WEEKS && basis.active_week_share >= REGULAR_MIN_ACTIVE_WEEK_SHARE) id = "regular";
    else id = "all_rounder";
  }
  return { id, rule_version: "work-style/1", reason: id ? "eligible" : "not_enough_activity", basis, window };
}

/** Derive the complete wire contract from counts that either the local or hosted surface can produce. */
export function deriveWrappedSummary(counts: WrappedSummaryCounts): WrappedSummary {
  const observed = windowOf(counts.days.map((entry) => entry.day));
  const basis = basisOf(counts, observed);
  const workStyle = workStyleOf(basis, observed);
  const monthsByName = new Map(counts.months.map((entry) => [entry.month, entry]));
  const months = Array.from({ length: 12 }, (_, index) => {
    const month = `${counts.year}-${String(index + 1).padStart(2, "0")}`;
    const values = monthsByName.get(month) ?? { month, qualifying_sessions: 0, requests: 0, active_days: 0 };
    return {
      month,
      qualifying_sessions: metric(values.qualifying_sessions, counts.session_unit, counts.qualifying_sessions),
      requests: metric(values.requests, "requests", counts.requests),
      active_days: metric(values.active_days, "days", basis.active_days),
    };
  });
  const peak = [...months].sort((a, b) => (b.requests.value ?? 0) - (a.requests.value ?? 0) || a.month.localeCompare(b.month))[0];
  const harnessSessions = new Map<string, number>();
  for (const entry of counts.harnesses) {
    const harness = entry.harness?.trim() || "unknown";
    harnessSessions.set(harness, (harnessSessions.get(harness) ?? 0) + entry.qualifying_sessions);
  }
  const known = [...harnessSessions].filter(([harness]) => harness !== "unknown").reduce((sum, [, sessions]) => sum + sessions, 0);
  harnessSessions.set("unknown", Math.max(harnessSessions.get("unknown") ?? 0, counts.qualifying_sessions - known));
  const harnessMix = [...harnessSessions]
    .sort(([a], [b]) => (a === "unknown" ? 1 : b === "unknown" ? -1 : a.localeCompare(b)))
    .map(([harness, sessions]) => ({ harness, ...metric(sessions, counts.session_unit, counts.qualifying_sessions) }));
  const sources: WrappedSourceCoverage[] = counts.sources.map((source) => ({
    source: source.source,
    harness: source.harness?.trim() || "unknown",
    status: source.status,
    qualifying_sessions: source.qualifying_sessions,
    requests: source.requests,
    unread_files: source.unread_files,
    observed_window: source.first_day && source.last_day ? { first_day: source.first_day, last_day: source.last_day } : null,
  }));
  const hasActivity = counts.qualifying_sessions > 0;
  const hasToolkit = harnessMix.some((entry) => entry.harness !== "unknown" && (entry.value ?? 0) > 0);
  const eligible = (yes: boolean, reason: string): WrappedCardEligibility => ({ eligible: yes, reason: yes ? "eligible" : reason });
  return {
    schema: "wrapped-summary/1",
    surface: counts.surface,
    year: counts.year,
    timezone: counts.timezone,
    cutoff: counts.cutoff,
    observed_window: observed,
    coverage: { sources },
    metrics: {
      active_days: metric(basis.active_days, "days", null),
      qualifying_sessions: metric(counts.qualifying_sessions, counts.session_unit, null),
      requests: metric(counts.requests, "requests", null),
      tokens: metric(counts.tokens, "tokens", null),
      months,
      peak_month: { month: peak && (peak.requests.value ?? 0) > 0 ? peak.month : null, ...metric(peak && (peak.requests.value ?? 0) > 0 ? peak.requests.value : null, "requests", counts.requests) },
      harness_mix: harnessMix,
    },
    work_style: workStyle,
    cards: {
      year: eligible(hasActivity, "no_activity"),
      toolkit: eligible(hasToolkit, hasActivity ? "no_named_harness" : "no_activity"),
      work_style: eligible(workStyle.id !== null, "not_enough_activity"),
      share: eligible(workStyle.id !== null, "not_enough_activity"),
    },
  };
}

/** Validate a `wrapped-summary/1` value at an API or storage boundary. Empty means valid. */
export function validateWrappedSummary(value: unknown): string[] {
  const errors: string[] = [];
  const fail = (path: string, condition: boolean) => { if (!condition) errors.push(path); };
  if (!record(value)) return ["summary must be an object"];
  const exact = (object: Record<string, unknown>, keys: readonly string[], path: string) => {
    for (const key of Object.keys(object)) if (!keys.includes(key)) errors.push(`${path}.${key} is not in wrapped-summary/1`);
  };
  exact(value, ["schema", "surface", "year", "timezone", "cutoff", "observed_window", "coverage", "metrics", "work_style", "cards"], "summary");
  fail("summary.schema", value.schema === "wrapped-summary/1");
  fail("summary.surface", value.surface === "local" || value.surface === "hosted");
  fail("summary.year", Number.isInteger(value.year) && Number(value.year) >= 1000 && Number(value.year) <= 9999);
  try { new Intl.DateTimeFormat("en", { timeZone: String(value.timezone) }).format(); } catch { errors.push("summary.timezone"); }
  fail("summary.cutoff", typeof value.cutoff === "string" && Number.isFinite(Date.parse(value.cutoff)) && /(?:Z|[+-]\d{2}:\d{2})$/.test(value.cutoff));
  const checkWindow = (window: unknown, path: string) => {
    if (window === null) return;
    fail(path, record(window));
    if (!record(window)) return;
    exact(window, ["first_day", "last_day"], path);
    fail(`${path}.first_day`, typeof window.first_day === "string" && DAY.test(window.first_day));
    fail(`${path}.last_day`, typeof window.last_day === "string" && DAY.test(window.last_day));
    if (typeof window.first_day === "string" && typeof window.last_day === "string") fail(`${path} order`, window.first_day <= window.last_day);
  };
  checkWindow(value.observed_window, "summary.observed_window");
  fail("summary.coverage", record(value.coverage) && Array.isArray(value.coverage.sources));
  if (record(value.coverage) && Array.isArray(value.coverage.sources)) value.coverage.sources.forEach((source, index) => {
    const path = `summary.coverage.sources[${index}]`;
    fail(path, record(source));
    if (!record(source)) return;
    exact(source, ["source", "harness", "status", "qualifying_sessions", "requests", "unread_files", "observed_window"], path);
    fail(`${path}.source`, typeof source.source === "string" && source.source.length > 0);
    fail(`${path}.harness`, typeof source.harness === "string" && source.harness.length > 0);
    fail(`${path}.status`, ["read", "partial", "timed_out", "unavailable", "not_found"].includes(String(source.status)));
    for (const key of ["qualifying_sessions", "requests", "unread_files"] as const) fail(`${path}.${key}`, finiteCount(source[key]));
    checkWindow(source.observed_window, `${path}.observed_window`);
  });
  fail("summary.metrics", record(value.metrics));
  if (record(value.metrics)) {
    exact(value.metrics, ["active_days", "qualifying_sessions", "requests", "tokens", "months", "peak_month", "harness_mix"], "summary.metrics");
    const checkMetric = (entry: unknown, path: string, unit?: string) => {
      fail(path, record(entry));
      if (!record(entry)) return;
      fail(`${path}.value`, entry.value === null || finiteCount(entry.value));
      fail(`${path}.unit`, typeof entry.unit === "string" && (!unit || entry.unit === unit));
      fail(`${path}.denominator`, entry.denominator === null || finiteCount(entry.denominator));
    };
    checkMetric(value.metrics.active_days, "summary.metrics.active_days", "days");
    checkMetric(value.metrics.qualifying_sessions, "summary.metrics.qualifying_sessions");
    checkMetric(value.metrics.requests, "summary.metrics.requests", "requests");
    checkMetric(value.metrics.tokens, "summary.metrics.tokens", "tokens");
    fail("summary.metrics.months", Array.isArray(value.metrics.months) && value.metrics.months.length === 12);
    if (Array.isArray(value.metrics.months)) value.metrics.months.forEach((entry, index) => {
      const path = `summary.metrics.months[${index}]`;
      fail(path, record(entry));
      if (!record(entry)) return;
      fail(`${path}.month`, typeof entry.month === "string" && MONTH.test(entry.month));
      checkMetric(entry.qualifying_sessions, `${path}.qualifying_sessions`);
      checkMetric(entry.requests, `${path}.requests`, "requests");
      checkMetric(entry.active_days, `${path}.active_days`, "days");
    });
    fail("summary.metrics.harness_mix", Array.isArray(value.metrics.harness_mix) && value.metrics.harness_mix.some((entry) => record(entry) && entry.harness === "unknown"));
    if (Array.isArray(value.metrics.harness_mix)) value.metrics.harness_mix.forEach((entry, index) => {
      fail(`summary.metrics.harness_mix[${index}]`, record(entry));
      if (record(entry)) {
        fail(`summary.metrics.harness_mix[${index}].harness`, typeof entry.harness === "string" && entry.harness.length > 0);
        checkMetric(entry, `summary.metrics.harness_mix[${index}]`);
      }
    });
    checkMetric(value.metrics.peak_month, "summary.metrics.peak_month", "requests");
  }
  fail("summary.work_style", record(value.work_style) && value.work_style.rule_version === "work-style/1" && (value.work_style.id === null || ["switch_hitter", "sprinter", "regular", "all_rounder"].includes(String(value.work_style.id))));
  fail("summary.cards", record(value.cards) && ["year", "toolkit", "work_style", "share"].every((key) => record(value.cards) && record(value.cards[key])));
  return errors;
}

/** Build the public payload from an explicit allowlist. No field is copied wholesale from the summary. */
export function buildWrappedSharePayload(summary: WrappedSummary, choices: WrappedShareChoices): WrappedSharePayload | null {
  const id = summary.work_style.id;
  if (!id || !summary.cards.share.eligible) return null;
  const basis: WrappedShareBasis = id === "switch_hitter"
    ? { kind: "balanced_harnesses", harnesses: summary.work_style.basis.qualifying_harnesses }
    : id === "sprinter"
      ? { kind: "request_concentration", share: summary.work_style.basis.busiest_fifth_share }
      : id === "regular"
        ? { kind: "active_weeks", active_weeks: summary.work_style.basis.active_weeks, calendar_weeks: summary.work_style.basis.calendar_weeks }
        : { kind: "activity", active_days: summary.work_style.basis.active_days, qualifying_sessions: summary.work_style.basis.qualifying_sessions };
  const stats: NonNullable<WrappedSharePayload["stats"]> = {};
  if (choices.include_active_days) stats.active_days = summary.metrics.active_days.value ?? 0;
  if (choices.include_sessions) stats.qualifying_sessions = summary.metrics.qualifying_sessions.value ?? 0;
  if (choices.include_harness_mix) stats.harness_mix = summary.metrics.harness_mix.map((entry) => ({ harness: entry.harness, qualifying_sessions: entry.value ?? 0, denominator: entry.denominator ?? 0 }));
  return {
    schema: "wrapped-share/1",
    year: summary.year,
    variant: choices.variant,
    work_style: { id, basis },
    ...(Object.keys(stats).length ? { stats } : {}),
  };
}
