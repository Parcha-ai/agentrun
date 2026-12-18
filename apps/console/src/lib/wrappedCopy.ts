import {
  WRAPPED_WORK_STYLE_COPY,
  type WrappedRoleId,
  type WrappedShiftId,
  type WrappedWorkStyle,
} from "@parcha/agentrun-wrapped";

export const UNWRAPPED_CAMPAIGN_URL = "https://agentrun.ai/unwrapped";

/** All provisional words in the Unwrapped story. The final voice can change here without changing the flow. */
export const UNWRAPPED_COPY = {
  pageTitle: "Unwrapped",
  promise: "See how you worked with agents this year.",
  storyView: "Story",
  detailsView: "Details",
  viewLabel: "Unwrapped view",
  startTitle: "Open your file",
  yearTitle: "The year in the field",
  toolkitTitle: "Field kit",
  styleTitle: "Your codename",
  shareTitle: "Declassify",
  startScope: "This recap covers the selected coding agent sources on this machine. It is not a record of all your work.",
  through: "Year to date through",
  coveredThrough: "Covered through",
  timezone: "Time zone",
  sources: "Source coverage",
  observed: "Observed",
  noObservedDates: "No observed dates",
  sourceRead: "Read",
  sourcePartial: "Partly read",
  sourceTimedOut: "Timed out",
  sourceUnavailable: "Unavailable",
  sourceNotFound: "Not found",
  privacyTitle: "Private by default",
  privacyBody: "Everything stays on this machine. Nothing is uploaded. Only one card can be shared, and you preview it first.",
  startButton: "Open your file",
  setupButton: "Go to setup",
  emptyTitle: "No eligible sessions were found",
  emptyBody: "There is no personal recap to show for this period. Import or connect a coding agent source in Setup, then return here.",
  activeDays: "Active days",
  recordedSessions: "Recorded sessions",
  monthlyActivity: "Recorded sessions by month",
  peakMonth: "Peak month by recorded requests",
  noPeakMonth: "A peak month is not available for this coverage.",
  toolkitIntro: "This mix counts recorded sessions from the sources above.",
  mostRecorded: "Most recorded usage",
  mostRecordedNote: "This means the most recorded sessions in the selected sources.",
  notRecorded: "Not recorded",
  tokensDetail: "Recorded tokens",
  cacheDetail: "Cache hit rate",
  noPersonalDetail: "Not recorded",
  styleSnapshot: "This is a snapshot of observed use. It is not a personality assessment.",
  evidenceTitle: "Sources and methods",
  lowDataTaglineTwo: "This recap still shows what was counted.",
  counted: "Counted",
  shiftBasis: "Shift basis",
  roleBasis: "Role basis",
  observedWindow: "Observed window",
  shareIntro: "Every agent has a file. Open yours.",
  formatLabel: "Card format",
  portrait: "Portrait",
  square: "Square",
  optionalStats: "Optional stats",
  includeActiveDays: "Active days",
  includeSessions: "Recorded sessions",
  includeHarnessMix: "Harness mix",
  redacted: "Redacted",
  included: "Included",
  previewLabel: "Share card preview",
  download: "Download PNG",
  share: "Share card",
  sharing: "Sharing",
  shareUnavailable: "File sharing is not available in this browser. You can download the PNG instead.",
  shareCancelled: "The card was not shared. You can download it instead.",
  cardAlt: "Preview of your AgentRun Unwrapped share card",
  storyCardPreview: "LED story card",
  storyCardAlt: (cardId: string) => `AgentRun Unwrapped LED story card ${cardId}`,
  storyCardCaption: (cardId: string) => `Decorative LED story card ${cardId}. The same facts are written as text on this step.`,
  cardCoverText: (year: number) => `Unwrapped ${year}. Your ${year} in AgentRun.`,
  cardPromptsText: (prompts: number) => `Prompts sent. ${prompts.toLocaleString("en-US")} prompts.`,
  cardDaysText: (days: number) => `${days.toLocaleString("en-US")} days shipped.`,
  cardPeakText: (hour: number) => `Peak hour. ${hour.toString().padStart(2, "0")}:00.`,
  cardPersonaText: (name: string, tagline: string) => `${name} ${tagline.replace(/\r?\n/g, " ")}`,
  cardReading: "Drawing the LED story card",
  compiling: "Compiling your file",
  close: "Close",
  pause: "Pause",
  resume: "Resume",
  paused: "Paused",
  nextCard: "Next card",
  previousCard: "Previous card",
  storyProgress: "Story progress",
  fieldKitBeat: "Field kit",
  fieldKitSessions: (count: number | string, unit: string) => `${count} ${unit}`,
  fieldKitUnknown: "Not recorded",
  fieldKitEmpty: "No named toolkit was recorded.",
  sourceMethods: "Sources and methods",
  sourceMethodsDescription: "Observed use only. This is not a personality assessment.",
  missingSources: (sources: string[]) => `${sources.join(", ")} ${sources.length === 1 ? "is" : "are"} missing from this recap because the source was not fully read.`,
  previous: "Previous",
  next: "Next",
  skip: "Skip to share card",
  keyboard: "Use the Left and Right Arrow keys to move between story steps.",
  stepLabel: "Story steps",
  detailsIntro: "Private details from this machine. This view cannot be exported.",
  previousYear: "Previous year",
  nextYear: "Next year",
  reading: "Reading your year",
  waitingForSources: "Reading the selected sources on this machine. Source progress will appear here.",
  unidentifiedSource: "Unidentified source",
  unidentifiedToolkit: "Unidentified toolkit",
  readStatus: (status: string) => ({ pending: "Waiting", reading: "Reading", read: "Read", partial: "Partly read", timed_out: "Timed out", unavailable: "Unavailable", not_found: "Not found" }[status] ?? "Reading"),
  observedRange: (first: string, last: string) => `${first} to ${last}`,
  monthlyFigure: (month: string, value: string | number, unit: string) => `${month} ${value} ${unit}`,
  peakFigure: (month: string, value: string, unit: string) => `Peak month by recorded requests ${month} with ${value} ${unit}`,
  styleName: (shift: string, role: string) => `The ${shift} ${role}.`,
  lowDataStyleName: (name: string) => `The ${name}.`,
  countedFigure: (days: number, daysUnit: string, sessions: number, sessionsUnit: string) => `${days} ${daysUnit} and ${sessions} ${sessionsUnit}`,
  activityBasis: (days: number, sessions: number) => `${days.toLocaleString("en-US")} active days across ${sessions.toLocaleString("en-US")} recorded sessions.`,
  hourBandBasis: (share: number, band: "after dark" | "before the day began") => `${share}% of timed requests landed ${band}.`,
  weekendBasis: (share: number) => `${share}% of timed requests landed on weekends.`,
  concentrationBasis: (share: number) => `${share}% of requests landed on the busiest days.`,
  steadyBasis: (active: number, calendar: number) => `Active in ${active.toLocaleString("en-US")} of ${calendar.toLocaleString("en-US")} calendar weeks.`,
  multiHarnessBasis: (harnesses: number, sessions: number) => `${harnesses.toLocaleString("en-US")} toolkits had substantial recorded use across ${sessions.toLocaleString("en-US")} sessions.`,
  requestPromptBasis: (requests: number, prompts: number) => `${requests.toLocaleString("en-US")} requests across ${prompts.toLocaleString("en-US")} prompts.`,
  longSessionBasis: (long: number, sessions: number) => `${long.toLocaleString("en-US")} of ${sessions.toLocaleString("en-US")} sessions lasted at least one active hour.`,
  shortSessionBasis: (prompts: number, sessions: number) => `Median ${prompts.toLocaleString("en-US")} prompts across ${sessions.toLocaleString("en-US")} sessions.`,
  dominantHarnessBasis: (dominant: number, sessions: number) => `${dominant.toLocaleString("en-US")} of ${sessions.toLocaleString("en-US")} sessions used the most recorded toolkit.`,
  shareCaption: (name: string, activeDays?: number, sessions?: number) => [
    name,
    activeDays === undefined ? "" : `${activeDays} active days.`,
    sessions === undefined ? "" : `${sessions} recorded sessions.`,
  ].filter(Boolean).join(" "),
  cardRenderFailed: "The card preview could not be created in this browser. Export stays unavailable.",
  cacheDetailsTitle: "Stored cache details",
  cacheRuns: "Runs analyzed",
  cacheHitRate: "Hit rate",
  cacheBreakCost: "Extra cost from breaks",
  cacheBreaks: "Cache breaks",
  cacheBreakCauses: "Breaks by cause",
  cacheNoBreaks: "No cache breaks were recorded.",
  cacheUnpriced: (count: number) => `${count} ${count === 1 ? "break has" : "breaks have"} no known price`,
  secretDetailsTitle: "Stored secret-removal details",
  secretsRemoved: "Keys and tokens removed",
  secretRunsHolding: "Sessions with a key or token",
  secretRunsChecked: "Sessions checked",
} as const;

/** Names owned by the import package. Keep these aliases until the summary carries its display fields everywhere. */
const WRAPPED_TOOL_NAMES: Record<string, string> = {
  "claude-agent": "Claude Code",
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
  pi: "pi",
  opencode: "OpenCode",
  "open-code": "OpenCode",
  copilot: "Copilot CLI",
  "copilot-cli": "Copilot CLI",
  "github-copilot": "Copilot CLI",
  cursor: "Cursor CLI",
  "cursor-cli": "Cursor CLI",
};

type NamedWrappedTool = { source?: unknown; harness?: unknown; display_name?: unknown; displayName?: unknown; name?: unknown; label?: unknown };

/** Prefer the package's display field, then its stable source or harness name. Never expose a raw id. */
export function wrappedToolName(value: NamedWrappedTool, kind: "source" | "harness"): string | undefined {
  const named = [value.display_name, value.displayName, value.name, value.label].find((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  if (named) return named.trim();
  const id = value[kind];
  return typeof id === "string" ? WRAPPED_TOOL_NAMES[id.trim().toLowerCase()] : undefined;
}

const percentage = (share: number | null) => Math.round((share ?? 0) * 100);

export function wrappedShiftBasisFact(style: WrappedWorkStyle): string {
  const { id, basis } = style.shift;
  if (id === "night") return UNWRAPPED_COPY.hourBandBasis(percentage(basis.night_share), "after dark");
  if (id === "early") return UNWRAPPED_COPY.hourBandBasis(percentage(basis.early_share), "before the day began");
  if (id === "weekend") return UNWRAPPED_COPY.weekendBasis(percentage(basis.weekend_share));
  if (id === "burst") return UNWRAPPED_COPY.concentrationBasis(percentage(basis.busiest_fifth_share));
  if (id === "steady") return UNWRAPPED_COPY.steadyBasis(basis.active_weeks, basis.calendar_weeks);
  return UNWRAPPED_COPY.activityBasis(basis.active_days, basis.qualifying_sessions);
}

export function wrappedRoleBasisFact(style: WrappedWorkStyle): string {
  const { id, basis } = style.role;
  if (id === "multi_harness") return UNWRAPPED_COPY.multiHarnessBasis(basis.qualifying_harnesses, basis.qualifying_sessions);
  if (id === "delegator" && basis.total_requests !== null && basis.total_prompts !== null) return UNWRAPPED_COPY.requestPromptBasis(basis.total_requests, basis.total_prompts);
  if (id === "long_session" && basis.long_sessions !== null) return UNWRAPPED_COPY.longSessionBasis(basis.long_sessions, basis.qualifying_sessions);
  if (id === "short_session" && basis.median_prompts_per_session !== null) return UNWRAPPED_COPY.shortSessionBasis(basis.median_prompts_per_session, basis.qualifying_sessions);
  if (id === "single_harness") return UNWRAPPED_COPY.dominantHarnessBasis(basis.dominant_harness_sessions, basis.qualifying_sessions);
  return UNWRAPPED_COPY.activityBasis(basis.active_days, basis.qualifying_sessions);
}

export const CACHE_CAUSE_WORDS = {
  model: "Model change",
  idle: "Idle gap",
  compaction: "Compaction",
  edited: "Edited history",
  sidechain: "Sidechain",
  unknown: "Not recorded",
} as const;

export const wrappedStyleWords = (shift: WrappedShiftId, role: WrappedRoleId) => ({
  shift: WRAPPED_WORK_STYLE_COPY.shifts[shift].name,
  role: WRAPPED_WORK_STYLE_COPY.roles[role].name,
  tagline: [WRAPPED_WORK_STYLE_COPY.shifts[shift].tagline, WRAPPED_WORK_STYLE_COPY.roles[role].tagline] as const,
});

export const wrappedLowDataWords = {
  name: UNWRAPPED_COPY.lowDataStyleName(WRAPPED_WORK_STYLE_COPY.low_data.name),
  tagline: [WRAPPED_WORK_STYLE_COPY.low_data.tagline, UNWRAPPED_COPY.lowDataTaglineTwo] as const,
};
