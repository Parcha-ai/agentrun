import { WRAPPED_WORK_STYLE_COPY, wrappedToolDisplayName, wrappedWorkStyleName } from "../index.js";
import type { WrappedRoleId, WrappedSharePayload, WrappedShiftId, WrappedSummary } from "../index.js";

export type WrappedStoryCardId = "01" | "02" | "05" | "07" | "09";
export type WrappedCardId = WrappedStoryCardId | "share";
export type WrappedCardFormat = "portrait" | "square";

export type WrappedPersonaCardData = {
  personaName: string;
  personaTagline: string;
};

export type WrappedCardDataById = {
  "01": { year: number };
  "02": { year: number; prompts: number; weekendActivity: boolean | null };
  "05": { peakHour: number; hourlyHeatmap: readonly number[] };
  "07": WrappedPersonaCardData;
  "09": { year: number; activeDays: readonly string[] };
  share: WrappedSharePayload;
};

export type WrappedCardRenderOptions<I extends WrappedCardId = WrappedCardId> = {
  cardId: I;
  format: WrappedCardFormat;
  data: WrappedCardDataById[I];
};

export type WrappedPersonaFit = {
  fits: boolean;
  nameLines: string[];
  taglineLines: string[];
  reasons: Array<
    | "persona_name_required"
    | "persona_name_must_start_with_the"
    | "persona_name_too_many_words"
    | "persona_name_word_too_long"
    | "persona_name_invalid_characters"
    | "persona_tagline_required"
    | "persona_tagline_too_many_lines"
    | "persona_tagline_line_too_long"
    | "persona_tagline_invalid_characters"
  >;
};

export type WrappedCardPlan =
  | {
      status: "ready";
      cardId: WrappedCardId;
      format: WrappedCardFormat;
      width: number;
      height: number;
      renderedText: string[];
    }
  | {
      status: "skipped";
      cardId: WrappedCardId;
      format: WrappedCardFormat;
      reason: "copy_does_not_fit" | "unsupported_format" | "missing_fields" | "no_activity" | "invalid_data" | "renderer_pending";
      details: string[];
    };

export type WrappedCardRenderResult = Extract<WrappedCardPlan, { status: "ready" }> & {
  notes: string[];
};

export type WrappedStoryCardAdaptation =
  | { status: "ready"; cardId: WrappedStoryCardId; options: WrappedCardRenderOptions<WrappedStoryCardId> }
  | { status: "skipped"; cardId: WrappedStoryCardId; reason: "missing_fields" | "ineligible"; fields: string[] };

export type WrappedStoryCardAdaptations = Record<WrappedStoryCardId, WrappedStoryCardAdaptation>;

const PORTRAIT = { width: 1080, height: 1920 } as const;
const SQUARE = { width: 1080, height: 1080 } as const;
const MAX_PERSONA_WORDS = 4;
const MAX_PERSONA_WORD_LENGTH = 11;
const MAX_TAGLINE_LINES = 2;
const MAX_TAGLINE_LINE_LENGTH = 34;

const cleanLines = (value: string): string[] => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

function normalizedPersonaName(value: string): string {
  const name = value.trim().replace(/\s+/g, " ");
  return name && !/[.!?]$/.test(name) ? `${name}.` : name;
}

function workStylePersona(shift: WrappedShiftId, role: WrappedRoleId): WrappedPersonaCardData {
  return {
    personaName: `${wrappedWorkStyleName(shift, role)}.`,
    personaTagline: `${WRAPPED_WORK_STYLE_COPY.shifts[shift].tagline}\n${WRAPPED_WORK_STYLE_COPY.roles[role].tagline}`,
  };
}

function percent(value: number, denominator: number): number {
  return denominator > 0 ? Math.round(100 * value / denominator) : 0;
}

function shareBasisFact(payload: WrappedSharePayload): string {
  const { id, basis } = payload.work_style.shift;
  if (basis.kind === "hour_band_share") {
    const when = id === "night" ? "after dark" : id === "early" ? "before the day began" : "in the featured hours";
    return `${percent(basis.requests, basis.denominator)}% of timed requests landed ${when}.`;
  }
  if (basis.kind === "weekend_share") return `${percent(basis.requests, basis.denominator)}% of timed requests landed on weekends.`;
  if (basis.kind === "request_concentration") return `${percent(basis.requests, basis.denominator)}% of requests landed on the busiest days.`;
  if (basis.kind === "active_weeks") return `Active in ${formatCount(basis.active_weeks)} of ${formatCount(basis.calendar_weeks)} weeks.`;
  return `${formatCount(basis.active_days)} active days across ${formatCount(basis.qualifying_sessions)} sessions.`;
}

function displayHarness(value: string): string {
  const shared = wrappedToolDisplayName(value);
  if (shared !== value) return shared;
  const safe = value.replace(/[-_]+/g, " ").replace(/[^A-Za-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  return (safe || "Other").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function fitHarnessLabel(value: string, format: WrappedCardFormat): string {
  const label = displayHarness(value);
  const limit = format === "square" ? 21 : 15;
  return label.length <= limit ? label : `${label.slice(0, limit - 1).trimEnd()}…`;
}

function shareStats(payload: WrappedSharePayload, format: WrappedCardFormat): string[] {
  const stats = payload.stats;
  if (!stats) return [];
  const lines: string[] = [];
  if (stats.active_days !== undefined) lines.push(`${formatCount(stats.active_days)} active days`);
  if (stats.qualifying_sessions !== undefined) lines.push(`${formatCount(stats.qualifying_sessions)} sessions`);
  for (const entry of stats.harness_mix?.slice(0, 3) ?? []) lines.push(`${fitHarnessLabel(entry.harness, format)} ${percent(entry.qualifying_sessions, entry.denominator)}%`);
  return lines;
}

/** Check the approved copy limits before a persona reaches the marquee. */
export function validateWrappedPersonaFit(data: WrappedPersonaCardData): WrappedPersonaFit {
  const name = normalizedPersonaName(data.personaName);
  const words = name.split(/\s+/).filter(Boolean);
  const taglineLines = cleanLines(data.personaTagline);
  const reasons: WrappedPersonaFit["reasons"] = [];
  if (!words.length) reasons.push("persona_name_required");
  if (words.length && words[0]?.toLowerCase() !== "the") reasons.push("persona_name_must_start_with_the");
  if (words.length > MAX_PERSONA_WORDS) reasons.push("persona_name_too_many_words");
  if (words.some((word) => word.replace(/[.!?]$/, "").length > MAX_PERSONA_WORD_LENGTH)) reasons.push("persona_name_word_too_long");
  if (name && !/^[A-Za-z0-9 ',.!?]+$/.test(name)) reasons.push("persona_name_invalid_characters");
  if (!taglineLines.length) reasons.push("persona_tagline_required");
  if (taglineLines.length > MAX_TAGLINE_LINES) reasons.push("persona_tagline_too_many_lines");
  if (taglineLines.some((line) => line.length > MAX_TAGLINE_LINE_LENGTH)) reasons.push("persona_tagline_line_too_long");
  if (taglineLines.some((line) => !/^[A-Za-z0-9 ',.!?]+$/.test(line))) reasons.push("persona_tagline_invalid_characters");
  return { fits: reasons.length === 0, nameLines: words, taglineLines, reasons };
}

/** Resolve dimensions and every word before touching the DOM or a canvas. */
export function planWrappedCard<I extends WrappedCardId>(options: WrappedCardRenderOptions<I>): WrappedCardPlan {
  if (options.cardId !== "share" && options.format !== "portrait") {
    return { status: "skipped", cardId: options.cardId, format: options.format, reason: "unsupported_format", details: ["story cards use portrait"] };
  }
  if (options.cardId === "share") {
    const data = options.data as WrappedSharePayload;
    if (data.variant !== "type_led" && data.variant !== "stats_led") return { status: "skipped", cardId: options.cardId, format: options.format, reason: "invalid_data", details: ["variant"] };
    const persona = workStylePersona(data.work_style.shift.id, data.work_style.role.id);
    const fit = validateWrappedPersonaFit(persona);
    if (!fit.fits) return { status: "skipped", cardId: options.cardId, format: options.format, reason: "copy_does_not_fit", details: fit.reasons };
    return {
      status: "ready",
      cardId: options.cardId,
      format: options.format,
      ...(options.format === "square" ? SQUARE : PORTRAIT),
      renderedText: [`Unwrapped ${data.year}`, normalizedPersonaName(persona.personaName), ...fit.taglineLines, shareBasisFact(data), ...shareStats(data, options.format), "agentrun.ai"],
    };
  }
  if (options.cardId === "07") {
    const data = options.data as WrappedPersonaCardData;
    const fit = validateWrappedPersonaFit(data);
    if (!fit.fits) return { status: "skipped", cardId: options.cardId, format: options.format, reason: "copy_does_not_fit", details: fit.reasons };
    return {
      status: "ready",
      cardId: options.cardId,
      format: options.format,
      ...PORTRAIT,
      renderedText: ["Your persona", normalizedPersonaName(data.personaName), ...fit.taglineLines],
    };
  }
  if (options.cardId === "01") {
    const data = options.data as WrappedCardDataById["01"];
    if (!Number.isInteger(data.year) || data.year < 1000 || data.year > 9999) return { status: "skipped", cardId: options.cardId, format: options.format, reason: "invalid_data", details: ["year"] };
    return { status: "ready", cardId: options.cardId, format: options.format, ...PORTRAIT, renderedText: [`Unwrapped ${data.year}`, `Your ${data.year} in AgentRun.`, "Every prompt. Every line. Every file."] };
  }
  if (options.cardId === "02") {
    const data = options.data as WrappedCardDataById["02"];
    if (data.weekendActivity === null) return { status: "skipped", cardId: options.cardId, format: options.format, reason: "missing_fields", details: ["timeline.dailyActivity"] };
    if (!Number.isFinite(data.prompts) || data.prompts <= 0) return { status: "skipped", cardId: options.cardId, format: options.format, reason: "no_activity", details: ["work_style.role.basis.total_prompts"] };
    return {
      status: "ready",
      cardId: options.cardId,
      format: options.format,
      ...PORTRAIT,
      renderedText: ["Prompts sent", dailyPromptCopy(data), ...(data.weekendActivity ? ["Weekends included."] : [])],
    };
  }
  if (options.cardId === "05") {
    const data = options.data as WrappedCardDataById["05"];
    if (!Number.isInteger(data.peakHour) || data.peakHour < 0 || data.peakHour > 23 || data.hourlyHeatmap.length !== 24 || data.hourlyHeatmap.some((value) => !Number.isFinite(value) || value < 0)) {
      return { status: "skipped", cardId: options.cardId, format: options.format, reason: "invalid_data", details: ["timeline.peakHour", "timeline.hourlyHeatmap"] };
    }
    if (data.hourlyHeatmap.every((value) => value === 0)) return { status: "skipped", cardId: options.cardId, format: options.format, reason: "no_activity", details: ["timeline.hourlyHeatmap"] };
    const period = data.peakHour >= 5 && data.peakHour < 12 ? "before noon." : data.peakHour >= 12 && data.peakHour < 18 ? "in the afternoon." : "after dark.";
    return { status: "ready", cardId: options.cardId, format: options.format, ...PORTRAIT, renderedText: ["Peak hour", `You do your best work ${period}`] };
  }
  if (options.cardId === "09") {
    const data = options.data as WrappedCardDataById["09"];
    const activeDays = activeDaysForYear(data.year, data.activeDays);
    if (!activeDays.size) return { status: "skipped", cardId: options.cardId, format: options.format, reason: "no_activity", details: ["timeline.dailyActivity"] };
    return { status: "ready", cardId: options.cardId, format: options.format, ...PORTRAIT, renderedText: ["Days shipped", `${activeDays.size} ${activeDays.size === 1 ? "day" : "days"} shipped.`, "Each light is a day you shipped."] };
  }
  return { status: "skipped", cardId: options.cardId, format: options.format, reason: "renderer_pending", details: [] };
}

const missing = (cardId: WrappedStoryCardId, fields: string[]): WrappedStoryCardAdaptation => ({ status: "skipped", cardId, reason: "missing_fields", fields });

/** Map the private summary to story-card inputs without filling absent facts with zero. */
export function adaptWrappedSummaryToStoryCards(summary: WrappedSummary): WrappedStoryCardAdaptations {
  const prompts = summary.work_style.role.basis.total_prompts;
  const weekendRequests = summary.work_style.shift.basis.weekend_requests;
  const shift = summary.work_style.shift.id;
  const role = summary.work_style.role.id;
  return {
    "01": { status: "ready", cardId: "01", options: { cardId: "01", format: "portrait", data: { year: summary.year } } },
    "02": prompts === null || weekendRequests === null
      ? missing("02", [...(prompts === null ? ["work_style.role.basis.total_prompts"] : []), ...(weekendRequests === null ? ["work_style.shift.basis.weekend_requests"] : [])])
      : { status: "ready", cardId: "02", options: { cardId: "02", format: "portrait", data: { year: summary.year, prompts, weekendActivity: weekendRequests > 0 } } },
    "05": missing("05", ["metrics.requests_by_local_hour"]),
    "07": !summary.cards.work_style.eligible || !shift || !role
      ? { status: "skipped", cardId: "07", reason: "ineligible", fields: [summary.cards.work_style.reason] }
      : { status: "ready", cardId: "07", options: { cardId: "07", format: "portrait", data: workStylePersona(shift, role) } },
    "09": missing("09", ["timeline.dailyActivity"]),
  };
}

function daysInYear(year: number): number {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
}

function activeDaysForYear(year: number, values: readonly string[]): Set<string> {
  const prefix = `${year}-`;
  return new Set(values.filter((value) => value.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}$/.test(value)));
}

function formatCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function dailyPromptCount(data: WrappedCardDataById["02"]): number {
  return Math.round(data.prompts / daysInYear(data.year));
}

function dailyPromptCopy(data: WrappedCardDataById["02"]): string {
  const average = data.prompts / daysInYear(data.year);
  return average < 1 ? "Less than one a day." : `About ${formatCount(average)} a day.`;
}

type Wave = (column: number, row: number) => number;
type WallState = {
  W: number;
  H: number;
  p: number;
  cols: number;
  rows: number;
  ox: number;
  oy: number;
  lvl: Float32Array;
  dim: Uint8Array;
  gone: Uint8Array;
  hot: Uint8Array;
  free: Array<{ x: number; y: number; size: number; L?: number; hot?: boolean; dim?: boolean }>;
  hash2(x: number, y: number, seed: number): number;
  fbm(x: number, y: number, seed: number): number;
  X(column: number): number;
  Y(row: number): number;
  i(column: number, row: number): number;
  inb(column: number, row: number): boolean;
  col(x: number): number;
  row(y: number): number;
  clamp(value: number, low: number, high: number): number;
  set(column: number, row: number, level: number): void;
  orange(column: number, row: number): void;
  pixelBitmap(text: string): { w: number };
  pixelText(options: { text: string; c0: number; rBase: number; wave: Wave }): { cells: Array<[number, number]> };
  measure(text: string, size: number, letterSpacing?: number): { w: number };
  text(options: { text: string; size: number; x: number; y: number; align?: "left" | "right"; wave: Wave; ls?: number; thr?: number }): { cov: Float32Array; x1: number };
  moat(coverage: Float32Array, radius: number): Float32Array;
  ambient(field: Wave, exclusion?: Float32Array): void;
  draw(canvas: HTMLCanvasElement): void;
};
type WallFactory = {
  (config: Record<string, unknown>): WallState;
  waves: {
    flat(level: number): Wave;
    streak(seed: number, sx: number, sy: number, lo: number, contrast: number): Wave;
    band(angle: number, length: number, phase: number, lo: number, sharp: number): Wave;
    mul(left: Wave, right: Wave): Wave;
  };
  calmRects(rects: Array<{ x: number; y: number; w: number; h: number; f: number }>): (x: number, y: number) => number;
};

let fontsReady: Promise<void> | undefined;
let wallReady: Promise<WallFactory> | undefined;

const assetUrl = (name: string): string => new URL(`./assets/${name}`, import.meta.url).href;

async function loadFonts(): Promise<void> {
  if (fontsReady) return fontsReady;
  fontsReady = (async () => {
    if (typeof document === "undefined" || typeof FontFace === "undefined") throw new Error("Wrapped cards need a browser with the FontFace API");
    const faces = [
      new FontFace("Geist", `url(${assetUrl("Geist-Regular.woff2")})`, { weight: "400" }),
      new FontFace("Geist", `url(${assetUrl("Geist-Medium.woff2")})`, { weight: "500" }),
      new FontFace("Geist", `url(${assetUrl("Geist-SemiBold.woff2")})`, { weight: "600" }),
      new FontFace("Geist Mono", `url(${assetUrl("GeistMono-Medium.woff2")})`, { weight: "500" }),
      new FontFace("Geist Pixel Square", `url(${assetUrl("GeistPixel-Square.woff2")})`),
    ];
    const loaded = await Promise.all(faces.map((face) => face.load()));
    for (const face of loaded) document.fonts.add(face);
    await Promise.all([
      document.fonts.load("600 100px Geist"),
      document.fonts.load('100px "Geist Pixel Square"'),
      document.fonts.load('500 20px "Geist Mono"'),
      document.fonts.load("500 20px Geist"),
    ]);
  })();
  return fontsReady;
}

async function loadWall(): Promise<WallFactory> {
  if (wallReady) return wallReady;
  wallReady = (async () => {
    if (typeof window === "undefined") throw new Error("Wrapped cards need a browser canvas");
    await import("./engine/wall.js");
    const wall = (window as Window & { Wall?: WallFactory }).Wall;
    if (!wall) throw new Error("the approved LED wall engine did not load");
    return wall;
  })();
  return wallReady;
}

function ramp(value: number, from: number, to: number): number {
  return Math.max(0, Math.min(1, (value - from) / (to - from)));
}

function drift(wall: WallState, seed: number, where: (column: number, row: number, x: number, y: number) => number, peak = 0.5, cut = 0.53): Wave {
  const scale = wall.p / 20;
  return (column, row) => {
    const x = wall.X(column), y = wall.Y(row), amount = where(column, row, x, y);
    if (amount <= 0 || wall.hash2(column, 11, seed) < 0.2) return 0;
    const jitter = (wall.hash2(column, 3, seed) - 0.5) * 20 / scale;
    let noise = wall.fbm(column * 0.15 * scale, (row + jitter) * 0.04 * scale, seed);
    noise = (noise - cut) / 0.22;
    if (noise <= 0) return 0;
    return Math.min(1, noise) * (0.5 + 0.5 * wall.hash2(column, 7, seed)) * amount * peak;
  };
}

function streaks(wall: WallState, seed: number, where: (column: number, row: number, x: number, y: number) => number, peak = 0.5, cut = 0.52): Wave {
  const scale = wall.p / 20;
  return (column, row) => {
    const x = wall.X(column), y = wall.Y(row), amount = where(column, row, x, y);
    if (amount <= 0) return 0;
    const jitter = (wall.hash2(column, 3, seed) - 0.5) * 5;
    let noise = wall.fbm(column * 0.21 * scale, (row + jitter) * 0.045 * scale, seed);
    noise = (noise - cut) / 0.3;
    if (noise <= 0) return 0;
    return Math.min(1, noise) * (0.55 + 0.45 * wall.hash2(column, 7, seed)) * amount * peak;
  };
}

function figureWave(Wall: WallFactory, seed: number, angle: number, length: number, phase: number): Wave {
  return Wall.waves.mul(Wall.waves.streak(seed, 0.3, 0.075, 0.8, 2.2), Wall.waves.band(angle, length, phase, 0.66, 1.3));
}

function maxCoverage(...values: Float32Array[]): Float32Array {
  const output = new Float32Array(values[0]?.length ?? 0);
  for (const value of values) for (let index = 0; index < output.length; index++) if ((value[index] ?? 0) > (output[index] ?? 0)) output[index] = value[index] ?? 0;
  return output;
}

function bulbComma(wall: WallState, column: number, baseline: number): void {
  for (const [dc, dr] of [[0, -1], [1, -1], [0, 0], [1, 0]]) wall.set(column + dc, baseline + dr, 0.9);
  wall.set(column + 1, baseline + 1, 0.84);
  wall.set(column, baseline + 2, 0.68);
}

function headerCalm(margin: number, labelWidth: number): Array<{ x: number; y: number; w: number; h: number; f: number }> {
  return [
    { x: margin - 40, y: 238, w: labelWidth + 60, h: 62, f: 34 },
    { x: PORTRAIT.width - margin - 210, y: 236, w: 260, h: 66, f: 34 },
  ];
}

function buildCoverWall(Wall: WallFactory, year: number): WallState {
  const margin = 84;
  const wall = Wall({
    W: PORTRAIT.width,
    H: PORTRAIT.height,
    pitch: 24,
    calm: Wall.calmRects(headerCalm(margin, 230).concat([{ x: -50, y: 1250, w: 1200, h: 330, f: 56 }])),
    bloom: { wide: 90, wideA: 0.55 },
  });
  const size = 384 / 0.71;
  const wave = figureWave(Wall, 21, 0.9, 30, 0.18);
  const digits = String(year);
  const top = wall.text({ text: digits.slice(0, 2), size, x: 960, y: 720, align: "right", wave });
  const bottom = wall.text({ text: digits.slice(2), size, x: 960, y: 1176, align: "right", wave });
  const near = wall.moat(maxCoverage(top.cov, bottom.cov), 3);
  wall.ambient(streaks(wall, 8, (_column, _row, x, y) => y < 1250 ? (0.35 + 0.65 * ramp(x, 420, 60)) * (0.45 + 0.55 * ramp(y, 900, 100)) : ramp(y, 1640, 1900) * 0.9, 0.62, 0.5), near);
  const orangeColumn = wall.col(996), orangeRow = wall.row(1164);
  for (let dc = -1; dc <= 1; dc++) for (let dr = -2; dr <= 1; dr++) wall.set(orangeColumn + dc, orangeRow + dr, 0);
  wall.orange(orangeColumn, orangeRow);
  return wall;
}

function buildPromptsWall(Wall: WallFactory, data: WrappedCardDataById["02"]): WallState {
  const margin = 80;
  const wall = Wall({
    W: PORTRAIT.width,
    H: PORTRAIT.height,
    pitch: 20,
    fuseSolid: true,
    neck: 0.4,
    rmax: 0.47,
    calm: Wall.calmRects(headerCalm(margin, 200).concat([{ x: -50, y: 1322, w: 1200, h: 200, f: 44 }])),
    bloom: { wide: 80, wideA: 0.5 },
  });
  const groups = formatCount(data.prompts).split(","), count = groups.length;
  const step = count <= 2 ? 480 : 840 / count;
  let cap = count <= 2 ? 18 : Math.floor(step * 0.75 / 20);
  while (cap > 6 && groups.some((group) => wall.measure(group, cap * 20 / 0.71).w > 920)) cap--;
  const size = cap * 20 / 0.71;
  const stroke = Wall.waves.streak(11, 0.3, 0.075, 0.9, 2.2), center = 20;
  const wave: Wave = (column, row) => {
    const value = Math.pow(0.5 + 0.5 * Math.cos((column - center) / 64 * 2 * Math.PI), 40);
    return value > 0.85 ? 1 : (0.7 + 0.3 * value) * stroke(column, row);
  };
  const coverages: Float32Array[] = [];
  const commas = new Float32Array(wall.cols * wall.rows);
  let last: { cov: Float32Array; x1: number } | undefined;
  let lastBaseline = 1180;
  groups.forEach((group, index) => {
    const baseline = 1180 - (count - 1 - index) * step;
    last = wall.text({ text: group, size, x: 80, y: baseline, wave });
    lastBaseline = baseline;
    coverages.push(last.cov);
    if (index < count - 1) {
      const column = wall.col(last.x1) + 2, row = wall.row(baseline - 10);
      bulbComma(wall, column, row);
      for (const [dc, dr] of [[0, -1], [1, -1], [0, 0], [1, 0], [1, 1], [0, 2]]) if (wall.inb(column + dc, row + dr)) commas[wall.i(column + dc, row + dr)] = 1;
    }
  });
  const near = wall.moat(maxCoverage(...coverages, commas), 3);
  wall.ambient(streaks(wall, 5, (_column, _row, x, y) => y < 1300 ? wall.clamp(1 - (y - 150) / 1000, 0.1, 1) * wall.clamp((x - 200) / 500, 0.25, 1) : ramp(y, 1600, 1860) * 0.85, 0.56), near);
  const row = wall.row(1270), perDay = dailyPromptCount(data);
  if (perDay <= 50) {
    for (let column = 0; column < wall.cols; column++) for (let delta = -2; delta <= 2; delta++) wall.set(column, row + delta, 0);
    for (let index = 0; index < perDay; index++) wall.set(2 + index, row, index % 5 === 4 ? 0.5 : 0.34);
    wall.orange(1 + perDay, row);
  } else if (last) {
    const column = Math.min(wall.cols - 2, wall.col(last.x1) + 2), orangeRow = wall.row(lastBaseline - 10);
    for (let dc = -1; dc <= 1; dc++) for (let dr = -2; dr <= 1; dr++) wall.set(column + dc, orangeRow + dr, 0);
    wall.orange(column, orangeRow);
  }
  return wall;
}

function buildPeakWall(Wall: WallFactory, data: WrappedCardDataById["05"]): WallState {
  const margin = 84, pitch = 16, centerX = 540, centerY = 1024, radius = 200, step = 35, bulbs = 6, bulbSize = 32;
  const wall = Wall({
    W: PORTRAIT.width,
    H: PORTRAIT.height,
    pitch,
    dimR: 0.15,
    calm: Wall.calmRects(headerCalm(margin, 150).concat([{ x: -50, y: 1440, w: 1200, h: 150, f: 40 }])),
    bloom: { wide: 70, wideA: 0.5 },
  });
  const hour = `${data.peakHour % 12 || 12}${data.peakHour < 12 ? " AM" : " PM"}`;
  let cap = 16;
  while (cap > 6 && wall.measure(hour, cap * pitch / 0.71).w > 912) cap--;
  wall.text({ text: hour, size: cap * pitch / 0.71, x: 84, y: 592, wave: figureWave(Wall, 17, 0.4, 50, 0.62) });
  const outer = radius + (bulbs - 1) * step + bulbSize / 2 + 14;
  for (let row = 0; row < wall.rows; row++) for (let column = 0; column < wall.cols; column++) if (Math.hypot(wall.X(column) - centerX, wall.Y(row) - centerY) < outer) wall.gone[wall.i(column, row)] = 1;
  const values = Array.from({ length: 24 }, (_, hourIndex) => Math.max(0, data.hourlyHeatmap[hourIndex] ?? 0));
  const maximum = Math.max(1, ...values);
  values.forEach((raw, hourIndex) => {
    const value = raw / maximum, angle = (hourIndex + 0.5) * 15 * Math.PI / 180, lit = Math.max(1, Math.round(value * bulbs));
    for (let index = 0; index < bulbs; index++) {
      const distance = radius + index * step, x = centerX + distance * Math.sin(angle), y = centerY - distance * Math.cos(angle);
      if (index < lit && value > 0) wall.free.push({ x, y, size: bulbSize, L: 0.34 + 0.66 * Math.pow(value, 0.8), hot: hourIndex === data.peakHour });
      else wall.free.push({ x, y, size: bulbSize, dim: true });
    }
  });
  wall.ambient(drift(wall, 41, (_column, _row, x, y) => Math.max(ramp(y, 210, 40) * ramp(x, 1000, 300), ramp(y, 1650, 1900) * ramp(x, 80, 700)), 0.2));
  return wall;
}

function buildDaysWall(Wall: WallFactory, data: WrappedCardDataById["09"]): WallState {
  const margin = 80;
  const wall = Wall({
    W: PORTRAIT.width,
    H: PORTRAIT.height,
    pitch: 40,
    cols: 27,
    rows: 48,
    ox: 20,
    oy: 20,
    unlitR: 0.085,
    dimR: 0.2,
    rmax: 0.41,
    hotR: 0.36,
    fuse: 0,
    calm: Wall.calmRects(headerCalm(margin, 170).concat([{ x: -50, y: 1250, w: 1200, h: 340, f: 30 }])),
    halo: 0.3,
    bloom: { wide: 100, wideA: 0.2, tight: 0.35, tightA: 0.05 },
  });
  const wave = Wall.waves.mul(Wall.waves.band(0.6, 15, 0.1, 0.92, 1), Wall.waves.streak(3, 0.5, 0.3, 0.95, 2));
  const active = activeDaysForYear(data.year, data.activeDays);
  const activeList = [...active].sort(), lastActive = activeList.at(-1);
  const monthDays = [31, daysInYear(data.year) === 366 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  monthDays.forEach((count, monthIndex) => {
    const baseColumn = 2 + (monthIndex % 3) * 8, baseRow = 8 + Math.floor(monthIndex / 3) * 6;
    for (let day = 1; day <= count; day++) {
      const date = `${data.year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const index = day - 1, column = baseColumn + index % 7, row = baseRow + Math.floor(index / 7), cell = wall.i(column, row);
      if (date === lastActive) wall.hot[cell] = 1;
      else if (!active.has(date)) wall.dim[cell] = 1;
      else wall.lvl[cell] = wave(column, row);
    }
  });
  wall.ambient(drift(wall, 23, (_column, _row, _x, y) => ramp(y, 1650, 1880), 0.2));
  return wall;
}

type ShareLead = { value: string; label: string };

function shareLead(payload: WrappedSharePayload): ShareLead {
  if (payload.stats?.active_days !== undefined) return { value: formatCount(payload.stats.active_days), label: "active days" };
  if (payload.stats?.qualifying_sessions !== undefined) return { value: formatCount(payload.stats.qualifying_sessions), label: "sessions" };
  const basis = payload.work_style.shift.basis;
  if (basis.kind === "hour_band_share" || basis.kind === "weekend_share" || basis.kind === "request_concentration") return { value: `${percent(basis.requests, basis.denominator)}%`, label: "of requests" };
  if (basis.kind === "active_weeks") return { value: formatCount(basis.active_weeks), label: "active weeks" };
  return { value: formatCount(basis.active_days), label: "active days" };
}

function buildSharePersonaWall(Wall: WallFactory, payload: WrappedSharePayload, format: WrappedCardFormat): WallState {
  const dimensions = format === "square" ? SQUARE : PORTRAIT;
  const square = format === "square", pitch = square ? 5 : 8, columns = square ? 240 : 200, rows = square ? 310 : 386, vanishingY = square ? 520 : 810, middle = square ? 140 : 148;
  const project = (x: number, y: number) => {
    const unit = (x - 540) / 600, scale = 0.83 / (1 + 0.2 * unit);
    return { x: 594 + (x - 540) * scale, y: vanishingY + (y - vanishingY) * scale, s: scale };
  };
  const wall = Wall({
    W: dimensions.width,
    H: dimensions.height,
    pitch,
    cols: columns,
    rows,
    ox: 540 - (columns - 1) * pitch / 2,
    oy: vanishingY - middle * pitch,
    unlitR: 0.14,
    project,
    calm: Wall.calmRects([
      { x: 40, y: 230, w: 1000, h: 90, f: 32 },
      { x: -50, y: square ? 720 : 1280, w: 1200, h: square ? 320 : 470, f: 44 },
    ]),
    bloom: { wide: 70, wideA: 0.7, tight: 1.1, tightA: 0.55 },
  });
  const persona = workStylePersona(payload.work_style.shift.id, payload.work_style.role.id);
  const lines = marqueeLines(wall, persona.personaName);
  const wave = Wall.waves.mul(Wall.waves.streak(6, 0.1, 0.03, 0.86, 2.2), Wall.waves.band(0.25, 110, 0.36, 0.74, 1.2));
  const left = Math.round((columns - 130) / 2), base = middle + (square ? 0 : 5);
  const rowOf = (index: number): number => Math.round(base + 28 * (index - (lines.length - 1) / 2));
  const cells: Array<[number, number]> = [];
  lines.forEach((line, index) => wall.pixelText({ text: line, c0: left, rBase: rowOf(index), wave }).cells.forEach((cell) => cells.push(cell)));
  const lastRow = rowOf(lines.length - 1) - 1;
  let maxColumn = 0;
  cells.forEach(([column, row]) => { if (row === lastRow && column > maxColumn) maxColumn = column; });
  cells.forEach(([column, row]) => { if (column >= maxColumn - 1 && row >= lastRow - 1 && row <= lastRow) wall.orange(column, row); });
  const rail = Wall.waves.band(0, 46, 0.2, 0, 1.6), top = rowOf(0) - 29, bottom = rowOf(lines.length - 1) + 9;
  for (const row of [top, bottom]) for (let column = 0; column < columns; column += 2) {
    wall.set(column, row, 0.2 + 0.6 * rail(column, row));
    wall.set(column, row + 1, 0.2 + 0.6 * rail(column, row));
  }
  wall.ambient(drift(wall, 12, (_column, row, x, y) => {
    if (row > top - 20 && row < bottom + 22) return 0;
    const point = project(x, y);
    return Math.max(ramp(point.y, 120, 30) * ramp(point.x, 100, 500), ramp(point.y, dimensions.height - 150, dimensions.height) * ramp(point.x, 980, 500));
  }, 0.2));
  return wall;
}

function buildShareStatsWall(Wall: WallFactory, payload: WrappedSharePayload, format: WrappedCardFormat): WallState {
  const dimensions = format === "square" ? SQUARE : PORTRAIT;
  const square = format === "square", pitch = square ? 18 : 22;
  const wall = Wall({
    W: dimensions.width,
    H: dimensions.height,
    pitch,
    calm: Wall.calmRects([
      { x: 40, y: 230, w: 1000, h: 90, f: 32 },
      { x: -50, y: square ? 620 : 1050, w: 1200, h: square ? 420 : 670, f: 48 },
    ]),
    bloom: { wide: 82, wideA: 0.52 },
  });
  const lead = shareLead(payload);
  let cap = square ? 12 : 20;
  while (cap > 7 && wall.measure(lead.value, cap * pitch / 0.71).w > 900) cap--;
  const baseline = square ? 590 : 930;
  const figure = wall.text({ text: lead.value, size: cap * pitch / 0.71, x: 84, y: baseline, wave: figureWave(Wall, 31, 0.7, 35, 0.28) });
  const near = wall.moat(figure.cov, 3);
  wall.ambient(streaks(wall, 14, (_column, _row, x, y) => y < baseline + 80 ? ramp(x, 980, 180) * ramp(y, baseline, 70) : ramp(y, dimensions.height - 180, dimensions.height), 0.55), near);
  const orangeColumn = Math.min(wall.cols - 2, wall.col(figure.x1) + 2), orangeRow = wall.row(baseline - pitch / 2);
  for (let dc = -1; dc <= 1; dc++) for (let dr = -2; dr <= 1; dr++) wall.set(orangeColumn + dc, orangeRow + dr, 0);
  wall.orange(orangeColumn, orangeRow);
  const fineRow = wall.row(square ? 620 : 1000);
  for (let column = 4; column < Math.min(wall.cols - 4, 40); column++) wall.set(column, fineRow, column % 5 === 0 ? 0.5 : 0.2);
  return wall;
}

function marqueeLines(wall: WallState, name: string): string[] {
  const words = normalizedPersonaName(name).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  if (words.length > 1 && words[0]?.toLowerCase() === "the") lines.push(words.shift()!);
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (current && wall.pixelBitmap(next).w > 130) {
      lines.push(current);
      current = word;
    } else current = next;
  }
  if (current) lines.push(current);
  return lines;
}

function buildPersonaWall(Wall: WallFactory, data: WrappedPersonaCardData): WallState {
  const margin = 84, pitch = 8, columns = 200, rows = 386, vanishingY = 770, middle = 160;
  const project = (x: number, y: number) => {
    const unit = (x - 540) / 600, scale = 0.83 / (1 + 0.2 * unit);
    return { x: 594 + (x - 540) * scale, y: vanishingY + (y - vanishingY) * scale, s: scale };
  };
  const wall = Wall({
    W: PORTRAIT.width,
    H: PORTRAIT.height,
    pitch,
    cols: columns,
    rows,
    ox: 540 - (columns - 1) * pitch / 2,
    oy: vanishingY - middle * pitch,
    unlitR: 0.14,
    project,
    calm: Wall.calmRects([
      { x: margin - 40, y: 238, w: 250, h: 62, f: 34 },
      { x: PORTRAIT.width - margin - 210, y: 236, w: 260, h: 66, f: 34 },
      { x: -50, y: 1270, w: 1200, h: 330, f: 40 },
    ]),
    bloom: { wide: 70, wideA: 0.7, tight: 1.1, tightA: 0.55 },
  });
  const wave = Wall.waves.mul(Wall.waves.streak(6, 0.1, 0.03, 0.86, 2.2), Wall.waves.band(0.25, 110, 0.36, 0.74, 1.2));
  const left = Math.round((columns - 130) / 2), base = middle + 9;
  const lines = marqueeLines(wall, data.personaName);
  const rowOf = (index: number): number => Math.round(base + 28 * (index - (lines.length - 1) / 2));
  const cells: Array<[number, number]> = [];
  lines.forEach((line, index) => wall.pixelText({ text: line, c0: left, rBase: rowOf(index), wave }).cells.forEach((cell) => cells.push(cell)));
  const lastRow = rowOf(lines.length - 1) - 1;
  let maxColumn = 0;
  cells.forEach(([column, row]) => { if (row === lastRow && column > maxColumn) maxColumn = column; });
  cells.forEach(([column, row]) => { if (column >= maxColumn - 1 && row >= lastRow - 1 && row <= lastRow) wall.orange(column, row); });
  const rail = Wall.waves.band(0, 46, 0.2, 0, 1.6), top = rowOf(0) - 29, bottom = rowOf(lines.length - 1) + 9;
  for (const row of [top, bottom]) for (let column = 0; column < columns; column += 2) {
    wall.set(column, row, 0.2 + 0.6 * rail(column, row));
    wall.set(column, row + 1, 0.2 + 0.6 * rail(column, row));
  }
  wall.ambient(drift(wall, 12, (column, row, x, y) => {
    if (row > top - 20 && row < bottom + 22) return 0;
    const point = project(x, y);
    return Math.max(ramp(point.y, 215, 120) * ramp(point.x, 100, 500), ramp(point.y, 1640, 1820) * ramp(point.x, 980, 500));
  }, 0.2));
  return wall;
}

async function imageFrom(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.decoding = "async";
  image.src = url;
  await image.decode();
  return image;
}

function setLetterSpacing(context: CanvasRenderingContext2D, value: string): void {
  (context as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = value;
}

async function drawHeader(canvas: HTMLCanvasElement, label: string, margin: number): Promise<CanvasRenderingContext2D> {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("this browser draws no canvas");
  const lockup = await imageFrom(assetUrl("agentrun-lockup-on-ink.svg"));
  context.drawImage(lockup, PORTRAIT.width - margin - 190, 251, 190, lockup.height * (190 / lockup.width));
  context.textBaseline = "alphabetic";
  context.fillStyle = "#EDEBE4";
  context.font = '500 24px "Geist Mono"';
  setLetterSpacing(context, "1.44px");
  context.fillText(label.toUpperCase(), margin, 282);
  return context;
}

function drawLines(context: CanvasRenderingContext2D, lines: readonly string[], x: number, firstBaseline: number, lineHeight: number): void {
  lines.forEach((line, index) => context.fillText(line, x, firstBaseline + index * lineHeight));
}

async function drawCoverType(canvas: HTMLCanvasElement, data: WrappedCardDataById["01"]): Promise<void> {
  const context = await drawHeader(canvas, `Unwrapped ${data.year}`, 84);
  context.fillStyle = "#FAF9F5";
  context.font = "600 104px Geist";
  setLetterSpacing(context, "-7.8px");
  drawLines(context, [`Your ${data.year}`, "in AgentRun."], 79, 1352, 94);
  context.fillStyle = "#8B8D92";
  context.font = "500 40px Geist";
  setLetterSpacing(context, "-1.6px");
  context.fillText("Every prompt. Every line. Every file.", 83, 1522);
}

async function drawPromptsType(canvas: HTMLCanvasElement, data: WrappedCardDataById["02"]): Promise<void> {
  const context = await drawHeader(canvas, "Prompts sent", 80);
  context.fillStyle = "#EDEBE4";
  context.font = "500 54px Geist";
  setLetterSpacing(context, "-2.16px");
  drawLines(context, [dailyPromptCopy(data), ...(data.weekendActivity ? ["Weekends included."] : [])], 78, 1380, 58);
}

async function drawPeakType(canvas: HTMLCanvasElement, data: WrappedCardDataById["05"]): Promise<void> {
  const context = await drawHeader(canvas, "Peak hour", 84);
  context.fillStyle = "#8B8D92";
  context.font = '500 22px "Geist Mono"';
  setLetterSpacing(context, "1.32px");
  context.textAlign = "center";
  const centerX = 540, centerY = 1024, radius = 160;
  context.fillText("00", centerX, centerY - radius + 8);
  context.fillText("06", centerX + radius, centerY + 8);
  context.fillText("12", centerX, centerY + radius + 8);
  context.fillText("18", centerX - radius, centerY + 8);
  context.textAlign = "left";
  context.fillStyle = "#EDEBE4";
  context.font = "500 54px Geist";
  setLetterSpacing(context, "-2.16px");
  const period = data.peakHour >= 5 && data.peakHour < 12 ? "before noon." : data.peakHour >= 12 && data.peakHour < 18 ? "in the afternoon." : "after dark.";
  drawLines(context, ["You do your best work", period], 82, 1496, 58);
}

async function drawDaysType(canvas: HTMLCanvasElement, data: WrappedCardDataById["09"]): Promise<void> {
  const context = await drawHeader(canvas, "Days shipped", 80);
  const count = activeDaysForYear(data.year, data.activeDays).size;
  context.fillStyle = "#FAF9F5";
  context.font = "600 104px Geist";
  setLetterSpacing(context, "-7.8px");
  context.fillText(`${count} ${count === 1 ? "day" : "days"} shipped.`, 75, 1354);
  context.fillStyle = "#EDEBE4";
  context.font = "500 54px Geist";
  setLetterSpacing(context, "-2.16px");
  context.fillText("Each light is a day you shipped.", 78, 1450);
}

async function drawShareHeader(canvas: HTMLCanvasElement, year: number): Promise<CanvasRenderingContext2D> {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("this browser draws no canvas");
  const lockup = await imageFrom(assetUrl("agentrun-lockup-on-ink.svg"));
  context.drawImage(lockup, canvas.width - 84 - 190, 251, 190, lockup.height * (190 / lockup.width));
  context.textBaseline = "alphabetic";
  context.fillStyle = "#EDEBE4";
  context.font = '500 22px "Geist Mono"';
  setLetterSpacing(context, "1.32px");
  context.fillText(`UNWRAPPED ${year}`, 84, 282);
  return context;
}

function personaTypeLines(name: string): string[] {
  const words = normalizedPersonaName(name).split(/\s+/);
  if (words.length <= 2) return [words.join(" ")];
  const split = Math.ceil(words.length / 2);
  return [words.slice(0, split).join(" "), words.slice(split).join(" ")];
}

function drawShareStats(context: CanvasRenderingContext2D, stats: readonly string[], top: number, square: boolean): void {
  context.fillStyle = "#EDEBE4";
  context.font = `500 ${square ? 25 : 30}px "Geist Mono"`;
  setLetterSpacing(context, square ? "0.5px" : "0.6px");
  const columnWidth = square ? 470 : 460, lineHeight = square ? 42 : 50;
  stats.forEach((line, index) => {
    const column = square ? index % 2 : index % 2;
    const row = Math.floor(index / 2);
    context.fillText(line, 84 + column * columnWidth, top + row * lineHeight);
  });
}

async function drawShareType(canvas: HTMLCanvasElement, payload: WrappedSharePayload): Promise<void> {
  const context = await drawShareHeader(canvas, payload.year);
  const square = canvas.height === SQUARE.height;
  const persona = workStylePersona(payload.work_style.shift.id, payload.work_style.role.id);
  const stats = shareStats(payload, square ? "square" : "portrait");
  if (payload.variant === "type_led") {
    context.fillStyle = "#EDEBE4";
    context.font = `500 ${square ? 34 : 48}px Geist`;
    setLetterSpacing(context, square ? "-1.36px" : "-1.92px");
    drawLines(context, cleanLines(persona.personaTagline), 84, square ? 780 : 1320, square ? 38 : 54);
    context.fillStyle = "#FAF9F5";
    context.font = `600 ${square ? 35 : 44}px Geist`;
    setLetterSpacing(context, square ? "-1.4px" : "-1.76px");
    context.fillText(shareBasisFact(payload), 84, square ? 860 : 1460);
    drawShareStats(context, stats, square ? 910 : 1550, square);
  } else {
    const lead = shareLead(payload);
    context.fillStyle = "#8B8D92";
    context.font = `500 ${square ? 24 : 30}px "Geist Mono"`;
    setLetterSpacing(context, "0.6px");
    context.fillText(lead.label.toUpperCase(), 84, square ? 650 : 1010);
    context.fillStyle = "#FAF9F5";
    context.font = `600 ${square ? 62 : 82}px Geist`;
    setLetterSpacing(context, square ? "-3.7px" : "-5px");
    drawLines(context, personaTypeLines(persona.personaName), 80, square ? 720 : 1170, square ? 58 : 76);
    context.fillStyle = "#EDEBE4";
    context.font = `500 ${square ? 30 : 40}px Geist`;
    setLetterSpacing(context, square ? "-1.2px" : "-1.6px");
    context.fillText(shareBasisFact(payload), 84, square ? 840 : 1350);
    drawShareStats(context, stats, square ? 890 : 1450, square);
  }
  context.fillStyle = "#8B8D92";
  context.font = '500 22px "Geist Mono"';
  setLetterSpacing(context, "1.32px");
  context.fillText("AGENTRUN.AI", 84, canvas.height - 66);
}

async function drawPersonaType(canvas: HTMLCanvasElement, data: WrappedPersonaCardData): Promise<void> {
  const context = await drawHeader(canvas, "Your persona", 84);
  context.font = "500 54px Geist";
  setLetterSpacing(context, "-2.16px");
  cleanLines(data.personaTagline).forEach((line, index) => context.fillText(line, 82, 1344 + index * 58));
}

/** Draw a planned card into a fixed-size canvas. Device pixel ratio does not change the PNG. */
export async function renderWrappedCard<I extends WrappedCardId>(canvas: HTMLCanvasElement, options: WrappedCardRenderOptions<I>): Promise<WrappedCardRenderResult> {
  const plan = planWrappedCard(options);
  if (plan.status === "skipped") throw new Error(`Wrapped card ${plan.cardId} was skipped: ${plan.reason}${plan.details.length ? ` (${plan.details.join(", ")})` : ""}`);
  await loadFonts();
  const Wall = await loadWall();
  let wall: WallState;
  let drawType: () => Promise<void>;
  if (options.cardId === "share") {
    const data = options.data as WrappedSharePayload;
    wall = data.variant === "type_led" ? buildSharePersonaWall(Wall, data, options.format) : buildShareStatsWall(Wall, data, options.format);
    drawType = () => drawShareType(canvas, data);
  } else if (options.cardId === "01") {
    const data = options.data as WrappedCardDataById["01"];
    wall = buildCoverWall(Wall, data.year);
    drawType = () => drawCoverType(canvas, data);
  } else if (options.cardId === "02") {
    const data = options.data as WrappedCardDataById["02"];
    wall = buildPromptsWall(Wall, data);
    drawType = () => drawPromptsType(canvas, data);
  } else if (options.cardId === "05") {
    const data = options.data as WrappedCardDataById["05"];
    wall = buildPeakWall(Wall, data);
    drawType = () => drawPeakType(canvas, data);
  } else if (options.cardId === "07") {
    const data = options.data as WrappedPersonaCardData;
    wall = buildPersonaWall(Wall, data);
    drawType = () => drawPersonaType(canvas, data);
  } else if (options.cardId === "09") {
    const data = options.data as WrappedCardDataById["09"];
    wall = buildDaysWall(Wall, data);
    drawType = () => drawDaysType(canvas, data);
  } else throw new Error(`Wrapped card ${options.cardId} is not implemented`);
  wall.draw(canvas);
  await drawType();
  return { ...plan, notes: [] };
}

/** Create a canvas, draw one card, and encode it as PNG. */
export async function renderWrappedCardPng<I extends WrappedCardId>(options: WrappedCardRenderOptions<I>): Promise<Blob> {
  if (typeof document === "undefined") throw new Error("Wrapped cards need a browser canvas");
  const canvas = document.createElement("canvas");
  await renderWrappedCard(canvas, options);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("the Wrapped card could not be encoded as PNG"))), "image/png"));
}

export {
  createWrappedCardPlayer,
  wrappedCardMotionDrawsOnce,
  wrappedCardMotionPhaseAt,
  WRAPPED_CARD_ENTRY_MS,
  WRAPPED_CARD_EXIT_MS,
} from "./motion.js";
export type { WrappedCardPlayer, WrappedCardMotionPhase } from "./motion.js";
