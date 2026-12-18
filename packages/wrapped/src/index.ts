export const WORK_STYLE_MIN_SESSIONS = 10;
export const WORK_STYLE_MIN_ACTIVE_DAYS = 5;

export const NIGHT_START_HOUR = 22;
export const NIGHT_END_HOUR = 4;
export const NIGHT_MIN_SHARE = 0.4;
export const EARLY_START_HOUR = 5;
export const EARLY_END_HOUR = 8;
export const EARLY_MIN_SHARE = 0.4;
export const WEEKEND_MIN_SHARE = 0.35;
export const SHIFT_MAX_UNTIMED_SHARE = 0.5;
export const BURST_MIN_ACTIVE_DAYS = 10;
export const BURST_TOP_FIFTH_MIN_SHARE = 0.5;
export const STEADY_MIN_CALENDAR_WEEKS = 8;
export const STEADY_MIN_ACTIVE_WEEK_SHARE = 0.6;

export const MULTI_HARNESS_MIN_HARNESSES = 2;
export const MULTI_HARNESS_MIN_SHARE = 0.2;
export const MULTI_HARNESS_MIN_SESSIONS = 5;
export const DELEGATOR_MIN_REQUESTS_PER_PROMPT = 1.5;
export const LONG_SESSION_MIN_MINUTES = 60;
export const LONG_SESSION_MIN_SHARE = 0.25;
export const SHORT_SESSION_MAX_MEDIAN_PROMPTS = 3;
export const SINGLE_HARNESS_MIN_SHARE = 0.9;

export type WrappedSurface = "local" | "hosted";
export type WrappedSessionUnit = "sessions" | "runs";
export type WrappedShiftId = "night" | "early" | "weekend" | "burst" | "steady" | "day";
export type WrappedRoleId = "multi_harness" | "delegator" | "long_session" | "short_session" | "single_harness" | "general";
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
export type WrappedSessionPromptBuckets = {
  zero: number;
  one: number;
  two: number;
  three: number;
  four: number;
  five: number;
  six: number;
  seven_plus: number;
};
export type WrappedSessionActiveMinuteBuckets = {
  under_15: number;
  from_15_to_59: number;
  from_60_to_239: number;
  from_240: number;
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
  requests_by_local_hour: number[] | null;
  requests_by_local_weekday: number[] | null;
  untimed_requests: number | null;
  total_prompts: number | null;
  total_requests: number | null;
  session_prompt_buckets: WrappedSessionPromptBuckets | null;
  session_active_minute_buckets: WrappedSessionActiveMinuteBuckets | null;
};
export type WrappedShiftBasis = {
  qualifying_sessions: number;
  active_days: number;
  total_requests: number;
  timed_requests: number | null;
  weekday_timed_requests: number | null;
  untimed_requests: number | null;
  untimed_share: number | null;
  night_requests: number | null;
  night_share: number | null;
  early_requests: number | null;
  early_share: number | null;
  weekend_requests: number | null;
  weekend_share: number | null;
  busiest_fifth_days: number;
  busiest_fifth_requests: number;
  busiest_fifth_share: number;
  calendar_weeks: number;
  active_weeks: number;
  active_week_share: number;
};
export type WrappedRoleBasis = {
  qualifying_sessions: number;
  active_days: number;
  qualifying_harnesses: number;
  dominant_harness_sessions: number;
  dominant_harness_share: number;
  total_prompts: number | null;
  total_requests: number | null;
  requests_per_prompt: number | null;
  long_sessions: number | null;
  long_session_share: number | null;
  short_prompt_sessions: number | null;
  short_prompt_session_share: number | null;
  median_prompts_per_session: number | null;
};
export type WrappedWorkStylePart<I extends string, B> = {
  id: I | null;
  reason: "eligible" | "not_enough_activity" | "time_unknown";
  basis: B;
};
export type WrappedWorkStyle = {
  shift: WrappedWorkStylePart<WrappedShiftId, WrappedShiftBasis>;
  role: WrappedWorkStylePart<WrappedRoleId, WrappedRoleBasis>;
  rule_version: "work-style/2";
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
export type WrappedWorkStyleCopyEntry = { name: string; tagline: string };
export type WrappedWorkStyleCopyTable = {
  shifts: Record<WrappedShiftId, WrappedWorkStyleCopyEntry>;
  roles: Record<WrappedRoleId, WrappedWorkStyleCopyEntry>;
  low_data: WrappedWorkStyleCopyEntry;
};
export const WRAPPED_TOOL_DISPLAY_NAMES = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "pi",
  opencode: "OpenCode",
  copilot: "Copilot CLI",
  cursor: "Cursor CLI",
} as const;
export type WrappedToolId = keyof typeof WRAPPED_TOOL_DISPLAY_NAMES;
export const wrappedToolDisplayName = (tool: string): string => (WRAPPED_TOOL_DISPLAY_NAMES as Readonly<Record<string, string>>)[tool] ?? tool;

export const WRAPPED_WORK_STYLE_COPY: WrappedWorkStyleCopyTable = {
  shifts: {
    night: { name: "Midnight", tagline: "Sleep is unconfirmed intel." },
    early: { name: "Daybreak", tagline: "Deployed before standup." },
    weekend: { name: "Weekend", tagline: "Weekend plans are a cover story." },
    burst: { name: "Flashpoint", tagline: "Lies low. Then goes loud." },
    steady: { name: "Clockwork", tagline: "Checks in most weeks. Unprompted." },
    day: { name: "Daylight", tagline: "Hides in plain sight." },
  },
  roles: {
    multi_harness: { name: "Double Agent", tagline: "Every harness thinks it's the one." },
    delegator: { name: "Spymaster", tagline: "Has agents for that." },
    long_session: { name: "Infiltrator", tagline: "Said one more fix an hour ago." },
    short_session: { name: "Ghost", tagline: "In and out in three prompts." },
    single_harness: { name: "Special Agent", tagline: "One harness. Cannot be turned." },
    general: { name: "Free Agent", tagline: "Fits no profile. We checked." },
  },
  low_data: { name: "New Recruit", tagline: "Clearance granted. Legend pending." },
};
export type WrappedShareChoices = {
  variant: WrappedShareVariant;
  include_active_days?: boolean;
  include_sessions?: boolean;
  include_harness_mix?: boolean;
};
export type WrappedShiftShareBasis =
  | { kind: "hour_band_share"; requests: number; denominator: number }
  | { kind: "weekend_share"; requests: number; denominator: number }
  | { kind: "request_concentration"; requests: number; denominator: number }
  | { kind: "active_weeks"; active_weeks: number; calendar_weeks: number }
  | { kind: "activity"; active_days: number; qualifying_sessions: number };
export type WrappedRoleShareBasis =
  | { kind: "balanced_harnesses"; harnesses: number; qualifying_sessions: number }
  | { kind: "requests_per_prompt"; requests: number; prompts: number }
  | { kind: "long_sessions"; sessions: number; denominator: number }
  | { kind: "median_prompts"; prompts: number; sessions: number }
  | { kind: "dominant_harness"; sessions: number; denominator: number }
  | { kind: "activity"; active_days: number; qualifying_sessions: number };
export type WrappedSharePayload = {
  schema: "wrapped-share/1";
  year: number;
  variant: WrappedShareVariant;
  work_style: {
    shift: { id: WrappedShiftId; basis: WrappedShiftShareBasis };
    role: { id: WrappedRoleId; basis: WrappedRoleShareBasis };
  };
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
const nullableRatio = (value: number | null, denominator: number | null): number | null => value === null || denominator === null || denominator <= 0 ? null : value / denominator;
const windowOf = (days: readonly string[]): WrappedDayWindow | null => {
  const sorted = [...new Set(days)].filter((value) => DAY.test(value)).sort();
  return sorted.length ? { first_day: sorted[0]!, last_day: sorted.at(-1)! } : null;
};
const metric = <U extends string>(value: number | null, unit: U, denominator: number | null): WrappedMetric<U> => ({ value, unit, denominator });
const totalOf = (values: readonly number[] | null, length: number): number | null => values && values.length === length && values.every(finiteCount) ? values.reduce((sum, value) => sum + value, 0) : null;
const sumAt = (values: readonly number[] | null, indexes: readonly number[], length: number): number | null => totalOf(values, length) === null ? null : indexes.reduce((sum, index) => sum + values![index]!, 0);
const hourBand = (start: number, end: number): number[] => Array.from({ length: (end - start + 24) % 24 + 1 }, (_, index) => (start + index) % 24);
const bucketTotal = (buckets: Record<string, number> | null): number | null => buckets ? Object.values(buckets).reduce((sum, value) => sum + value, 0) : null;
const medianPrompts = (buckets: WrappedSessionPromptBuckets | null, sessions: number): number | null => {
  if (!buckets || bucketTotal(buckets) !== sessions || sessions === 0) return null;
  const counts = [buckets.zero, buckets.one, buckets.two, buckets.three, buckets.four, buckets.five, buckets.six, buckets.seven_plus];
  const at = (index: number): number | null => {
    let seen = 0;
    for (let value = 0; value < counts.length; value++) {
      seen += counts[value]!;
      if (index < seen) return value === counts.length - 1 ? null : value;
    }
    return null;
  };
  const upper = Math.floor(sessions / 2);
  if (sessions % 2) return at(upper);
  const lowerValue = at(upper - 1);
  const upperValue = at(upper);
  return lowerValue === null || upperValue === null ? null : (lowerValue + upperValue) / 2;
};

function workStyleBasisOf(counts: WrappedSummaryCounts, observed: WrappedDayWindow | null): { shift: WrappedShiftBasis; role: WrappedRoleBasis } {
  const active = [...new Map(counts.days.filter((entry) => entry.requests > 0).map((entry) => [entry.day, entry])).values()].sort((a, b) => b.requests - a.requests || a.day.localeCompare(b.day));
  const busiestDays = active.length ? Math.ceil(active.length / 5) : 0;
  const busiestRequests = active.slice(0, busiestDays).reduce((sum, entry) => sum + entry.requests, 0);
  const namedHarnesses = new Map<string, number>();
  for (const entry of counts.harnesses) {
    const name = entry.harness?.trim();
    if (name && name !== "unknown") namedHarnesses.set(name, (namedHarnesses.get(name) ?? 0) + entry.qualifying_sessions);
  }
  const harnessCounts = [...namedHarnesses.values()];
  const qualifyingHarnesses = harnessCounts.filter((sessions) => sessions >= MULTI_HARNESS_MIN_SESSIONS && ratio(sessions, counts.qualifying_sessions) >= MULTI_HARNESS_MIN_SHARE).length;
  const dominantHarnessSessions = Math.max(0, ...harnessCounts);
  const activeWeeks = new Set(active.map((entry) => weekStart(entry.day))).size;
  const calendarWeeks = observed ? Math.floor((weekStart(observed.last_day) - weekStart(observed.first_day)) / (7 * 86_400_000)) + 1 : 0;
  const timedRequests = totalOf(counts.requests_by_local_hour, 24);
  const weekdayRequests = totalOf(counts.requests_by_local_weekday, 7);
  const nightRequests = sumAt(counts.requests_by_local_hour, hourBand(NIGHT_START_HOUR, NIGHT_END_HOUR), 24);
  const earlyRequests = sumAt(counts.requests_by_local_hour, hourBand(EARLY_START_HOUR, EARLY_END_HOUR), 24);
  const weekendRequests = sumAt(counts.requests_by_local_weekday, [0, 6], 7);
  const promptSessions = bucketTotal(counts.session_prompt_buckets);
  const activeMinuteSessions = bucketTotal(counts.session_active_minute_buckets);
  const longSessions = counts.session_active_minute_buckets
    ? counts.session_active_minute_buckets.from_60_to_239 + counts.session_active_minute_buckets.from_240
    : null;
  const shortPromptSessions = counts.session_prompt_buckets
    ? counts.session_prompt_buckets.zero + counts.session_prompt_buckets.one + counts.session_prompt_buckets.two + counts.session_prompt_buckets.three
    : null;
  const medianPromptsPerSession = medianPrompts(counts.session_prompt_buckets, counts.qualifying_sessions);
  return {
    shift: {
      qualifying_sessions: counts.qualifying_sessions,
      active_days: active.length,
      total_requests: counts.requests,
      timed_requests: timedRequests,
      weekday_timed_requests: weekdayRequests,
      untimed_requests: counts.untimed_requests,
      untimed_share: nullableRatio(counts.untimed_requests, counts.requests),
      night_requests: nightRequests,
      night_share: nullableRatio(nightRequests, timedRequests),
      early_requests: earlyRequests,
      early_share: nullableRatio(earlyRequests, timedRequests),
      weekend_requests: weekendRequests,
      weekend_share: nullableRatio(weekendRequests, weekdayRequests),
      busiest_fifth_days: busiestDays,
      busiest_fifth_requests: busiestRequests,
      busiest_fifth_share: ratio(busiestRequests, counts.requests),
      calendar_weeks: calendarWeeks,
      active_weeks: activeWeeks,
      active_week_share: ratio(activeWeeks, calendarWeeks),
    },
    role: {
      qualifying_sessions: counts.qualifying_sessions,
      active_days: active.length,
      qualifying_harnesses: qualifyingHarnesses,
      dominant_harness_sessions: dominantHarnessSessions,
      dominant_harness_share: ratio(dominantHarnessSessions, counts.qualifying_sessions),
      total_prompts: counts.total_prompts,
      total_requests: counts.total_requests,
      requests_per_prompt: nullableRatio(counts.total_requests, counts.total_prompts),
      long_sessions: longSessions,
      long_session_share: activeMinuteSessions === counts.qualifying_sessions ? nullableRatio(longSessions, counts.qualifying_sessions) : null,
      short_prompt_sessions: shortPromptSessions,
      short_prompt_session_share: promptSessions === counts.qualifying_sessions ? nullableRatio(shortPromptSessions, counts.qualifying_sessions) : null,
      median_prompts_per_session: medianPromptsPerSession,
    },
  };
}

function workStyleOf(basis: { shift: WrappedShiftBasis; role: WrappedRoleBasis }, window: WrappedDayWindow | null): WrappedWorkStyle {
  const enough = basis.shift.qualifying_sessions >= WORK_STYLE_MIN_SESSIONS && basis.shift.active_days >= WORK_STYLE_MIN_ACTIVE_DAYS;
  if (!enough) {
    return {
      shift: { id: null, reason: "not_enough_activity", basis: basis.shift },
      role: { id: null, reason: "not_enough_activity", basis: basis.role },
      rule_version: "work-style/2",
      window,
    };
  }
  const shiftTimeUnknown = basis.shift.untimed_share === null || basis.shift.untimed_share >= SHIFT_MAX_UNTIMED_SHARE;
  let shift: WrappedShiftId | null = null;
  if (!shiftTimeUnknown) {
    if ((basis.shift.night_share ?? 0) >= NIGHT_MIN_SHARE) shift = "night";
    else if ((basis.shift.early_share ?? 0) >= EARLY_MIN_SHARE) shift = "early";
    else if ((basis.shift.weekend_share ?? 0) >= WEEKEND_MIN_SHARE) shift = "weekend";
    else if (basis.shift.active_days >= BURST_MIN_ACTIVE_DAYS && basis.shift.busiest_fifth_share >= BURST_TOP_FIFTH_MIN_SHARE) shift = "burst";
    else if (basis.shift.calendar_weeks >= STEADY_MIN_CALENDAR_WEEKS && basis.shift.active_week_share >= STEADY_MIN_ACTIVE_WEEK_SHARE) shift = "steady";
    else shift = "day";
  }
  let role: WrappedRoleId;
  if (basis.role.qualifying_harnesses >= MULTI_HARNESS_MIN_HARNESSES) role = "multi_harness";
  else if ((basis.role.requests_per_prompt ?? 0) >= DELEGATOR_MIN_REQUESTS_PER_PROMPT) role = "delegator";
  else if ((basis.role.long_session_share ?? 0) >= LONG_SESSION_MIN_SHARE) role = "long_session";
  else if (basis.role.median_prompts_per_session !== null && basis.role.median_prompts_per_session <= SHORT_SESSION_MAX_MEDIAN_PROMPTS) role = "short_session";
  else if (basis.role.dominant_harness_share >= SINGLE_HARNESS_MIN_SHARE) role = "single_harness";
  else role = "general";
  return {
    shift: { id: shift, reason: shift ? "eligible" : "time_unknown", basis: basis.shift },
    role: { id: role, reason: "eligible", basis: basis.role },
    rule_version: "work-style/2",
    window,
  };
}

/** Derive the complete wire contract from counts that either the local or hosted surface can produce. */
export function deriveWrappedSummary(counts: WrappedSummaryCounts): WrappedSummary {
  const observed = windowOf(counts.days.filter((entry) => entry.requests > 0).map((entry) => entry.day));
  const basis = workStyleBasisOf(counts, observed);
  const workStyle = workStyleOf(basis, observed);
  const monthsByName = new Map(counts.months.map((entry) => [entry.month, entry]));
  const months = Array.from({ length: 12 }, (_, index) => {
    const month = `${counts.year}-${String(index + 1).padStart(2, "0")}`;
    const values = monthsByName.get(month) ?? { month, qualifying_sessions: 0, requests: 0, active_days: 0 };
    return {
      month,
      qualifying_sessions: metric(values.qualifying_sessions, counts.session_unit, counts.qualifying_sessions),
      requests: metric(values.requests, "requests", counts.requests),
      active_days: metric(values.active_days, "days", basis.shift.active_days),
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
  const hasPersona = workStyle.shift.id !== null && workStyle.role.id !== null;
  const personaReason = workStyle.shift.reason === "time_unknown" ? "time_unknown" : "not_enough_activity";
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
      active_days: metric(basis.shift.active_days, "days", null),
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
      work_style: eligible(hasPersona, personaReason),
      share: eligible(hasPersona, personaReason),
    },
  };
}

/** Build a display name from the shared copy table. */
export function wrappedWorkStyleName(shift: WrappedShiftId, role: WrappedRoleId, copy: WrappedWorkStyleCopyTable = WRAPPED_WORK_STYLE_COPY): string {
  return `The ${copy.shifts[shift].name} ${copy.roles[role].name}`;
}

/** Validate the copy table against the share-card word and tagline limits. Empty means valid. */
export function validateWrappedWorkStyleCopy(copy: WrappedWorkStyleCopyTable = WRAPPED_WORK_STYLE_COPY): string[] {
  const errors: string[] = [];
  const entries = [
    ...Object.entries(copy.shifts).map(([id, entry]) => [`shifts.${id}`, entry] as const),
    ...Object.entries(copy.roles).map(([id, entry]) => [`roles.${id}`, entry] as const),
    ["low_data", copy.low_data] as const,
  ];
  for (const [path, entry] of entries) {
    if (!entry.name.trim()) errors.push(`${path}.name`);
    if (entry.tagline.length > 34 || !/[.!?]$/.test(entry.tagline) || !/^[A-Za-z0-9 ',.!?]+$/.test(entry.tagline)) errors.push(`${path}.tagline`);
  }
  const names = Object.keys(copy.shifts).flatMap((shift) => Object.keys(copy.roles).map((role) => wrappedWorkStyleName(shift as WrappedShiftId, role as WrappedRoleId, copy)));
  names.push(`The ${copy.low_data.name}`);
  for (const name of names) {
    const words = name.split(/\s+/);
    if (words[0] !== "The" || words.length > 4 || words.some((word) => word.length > 11)) errors.push(`name:${name}`);
  }
  return errors;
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
  fail("summary.work_style", record(value.work_style) && value.work_style.rule_version === "work-style/2");
  if (record(value.work_style)) {
    exact(value.work_style, ["shift", "role", "rule_version", "window"], "summary.work_style");
    const part = (entry: unknown, ids: readonly string[], path: string, basisKeys: readonly string[], countKeys: readonly string[], nullableCountKeys: readonly string[], shareKeys: readonly string[], nullableShareKeys: readonly string[]) => {
      fail(path, record(entry));
      if (!record(entry)) return;
      exact(entry, ["id", "reason", "basis"], path);
      fail(`${path}.id`, entry.id === null || ids.includes(String(entry.id)));
      fail(`${path}.reason`, ["eligible", "not_enough_activity", "time_unknown"].includes(String(entry.reason)));
      fail(`${path}.basis`, record(entry.basis));
      if (!record(entry.basis)) return;
      exact(entry.basis, basisKeys, `${path}.basis`);
      for (const key of countKeys) fail(`${path}.basis.${key}`, finiteCount(entry.basis[key]));
      for (const key of nullableCountKeys) fail(`${path}.basis.${key}`, entry.basis[key] === null || finiteCount(entry.basis[key]));
      for (const key of shareKeys) fail(`${path}.basis.${key}`, finiteCount(entry.basis[key]) && Number(entry.basis[key]) <= 1);
      for (const key of nullableShareKeys) fail(`${path}.basis.${key}`, entry.basis[key] === null || (finiteCount(entry.basis[key]) && Number(entry.basis[key]) <= 1));
    };
    const shiftKeys = ["qualifying_sessions", "active_days", "total_requests", "timed_requests", "weekday_timed_requests", "untimed_requests", "untimed_share", "night_requests", "night_share", "early_requests", "early_share", "weekend_requests", "weekend_share", "busiest_fifth_days", "busiest_fifth_requests", "busiest_fifth_share", "calendar_weeks", "active_weeks", "active_week_share"];
    part(value.work_style.shift, ["night", "early", "weekend", "burst", "steady", "day"], "summary.work_style.shift", shiftKeys, ["qualifying_sessions", "active_days", "total_requests", "busiest_fifth_days", "busiest_fifth_requests", "calendar_weeks", "active_weeks"], ["timed_requests", "weekday_timed_requests", "untimed_requests", "night_requests", "early_requests", "weekend_requests"], ["busiest_fifth_share", "active_week_share"], ["untimed_share", "night_share", "early_share", "weekend_share"]);
    const roleKeys = ["qualifying_sessions", "active_days", "qualifying_harnesses", "dominant_harness_sessions", "dominant_harness_share", "total_prompts", "total_requests", "requests_per_prompt", "long_sessions", "long_session_share", "short_prompt_sessions", "short_prompt_session_share", "median_prompts_per_session"];
    part(value.work_style.role, ["multi_harness", "delegator", "long_session", "short_session", "single_harness", "general"], "summary.work_style.role", roleKeys, ["qualifying_sessions", "active_days", "qualifying_harnesses", "dominant_harness_sessions"], ["total_prompts", "total_requests", "requests_per_prompt", "long_sessions", "short_prompt_sessions", "median_prompts_per_session"], ["dominant_harness_share"], ["long_session_share", "short_prompt_session_share"]);
    checkWindow(value.work_style.window, "summary.work_style.window");
  }
  fail("summary.cards", record(value.cards) && ["year", "toolkit", "work_style", "share"].every((key) => record(value.cards) && record(value.cards[key])));
  if (record(value.cards)) {
    exact(value.cards, ["year", "toolkit", "work_style", "share"], "summary.cards");
    for (const key of ["year", "toolkit", "work_style", "share"]) {
      const card = value.cards[key];
      if (!record(card)) continue;
      exact(card, ["eligible", "reason"], `summary.cards.${key}`);
      fail(`summary.cards.${key}.eligible`, typeof card.eligible === "boolean");
      fail(`summary.cards.${key}.reason`, typeof card.reason === "string" && card.reason.length > 0);
    }
  }
  return errors;
}

const shiftShareBasis = (id: WrappedShiftId, basis: WrappedShiftBasis): WrappedShiftShareBasis => {
  if (id === "night") return { kind: "hour_band_share", requests: basis.night_requests ?? 0, denominator: basis.timed_requests ?? 0 };
  if (id === "early") return { kind: "hour_band_share", requests: basis.early_requests ?? 0, denominator: basis.timed_requests ?? 0 };
  if (id === "weekend") return { kind: "weekend_share", requests: basis.weekend_requests ?? 0, denominator: basis.weekday_timed_requests ?? 0 };
  if (id === "burst") return { kind: "request_concentration", requests: basis.busiest_fifth_requests, denominator: basis.total_requests };
  if (id === "steady") return { kind: "active_weeks", active_weeks: basis.active_weeks, calendar_weeks: basis.calendar_weeks };
  return { kind: "activity", active_days: basis.active_days, qualifying_sessions: basis.qualifying_sessions };
};

const roleShareBasis = (id: WrappedRoleId, basis: WrappedRoleBasis): WrappedRoleShareBasis => {
  if (id === "multi_harness") return { kind: "balanced_harnesses", harnesses: basis.qualifying_harnesses, qualifying_sessions: basis.qualifying_sessions };
  if (id === "delegator") return { kind: "requests_per_prompt", requests: basis.total_requests ?? 0, prompts: basis.total_prompts ?? 0 };
  if (id === "long_session") return { kind: "long_sessions", sessions: basis.long_sessions ?? 0, denominator: basis.qualifying_sessions };
  if (id === "short_session") return { kind: "median_prompts", prompts: basis.median_prompts_per_session ?? 0, sessions: basis.qualifying_sessions };
  if (id === "single_harness") return { kind: "dominant_harness", sessions: basis.dominant_harness_sessions, denominator: basis.qualifying_sessions };
  return { kind: "activity", active_days: basis.active_days, qualifying_sessions: basis.qualifying_sessions };
};

/** Build the public payload from an explicit allowlist. No field is copied wholesale from the summary. */
export function buildWrappedSharePayload(summary: WrappedSummary, choices: WrappedShareChoices): WrappedSharePayload | null {
  if (validateWrappedSummary(summary).length) return null;
  const shift = summary.work_style.shift;
  const role = summary.work_style.role;
  if (!shift.id || !role.id || !summary.cards.share.eligible) return null;
  const stats: NonNullable<WrappedSharePayload["stats"]> = {};
  if (choices.include_active_days) stats.active_days = summary.metrics.active_days.value ?? 0;
  if (choices.include_sessions) stats.qualifying_sessions = summary.metrics.qualifying_sessions.value ?? 0;
  if (choices.include_harness_mix) stats.harness_mix = summary.metrics.harness_mix.map((entry) => ({ harness: entry.harness, qualifying_sessions: entry.value ?? 0, denominator: entry.denominator ?? 0 }));
  return {
    schema: "wrapped-share/1",
    year: summary.year,
    variant: choices.variant,
    work_style: {
      shift: { id: shift.id, basis: shiftShareBasis(shift.id, shift.basis) },
      role: { id: role.id, basis: roleShareBasis(role.id, role.basis) },
    },
    ...(Object.keys(stats).length ? { stats } : {}),
  };
}
