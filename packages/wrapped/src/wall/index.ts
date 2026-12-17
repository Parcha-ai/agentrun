import type { WrappedSharePayload } from "../index.js";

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
    | "persona_tagline_required"
    | "persona_tagline_too_many_lines"
    | "persona_tagline_line_too_long"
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
      reason: "copy_does_not_fit" | "unsupported_format" | "renderer_pending";
      details: string[];
    };

export type WrappedCardRenderResult = Extract<WrappedCardPlan, { status: "ready" }> & {
  notes: string[];
};

const PORTRAIT = { width: 1080, height: 1920 } as const;
const MAX_PERSONA_WORDS = 4;
const MAX_PERSONA_WORD_LENGTH = 11;
const MAX_TAGLINE_LINES = 2;
const MAX_TAGLINE_LINE_LENGTH = 34;

const cleanLines = (value: string): string[] => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

function normalizedPersonaName(value: string): string {
  const name = value.trim().replace(/\s+/g, " ");
  return name && !/[.!?]$/.test(name) ? `${name}.` : name;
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
  if (!taglineLines.length) reasons.push("persona_tagline_required");
  if (taglineLines.length > MAX_TAGLINE_LINES) reasons.push("persona_tagline_too_many_lines");
  if (taglineLines.some((line) => line.length > MAX_TAGLINE_LINE_LENGTH)) reasons.push("persona_tagline_line_too_long");
  return { fits: reasons.length === 0, nameLines: words, taglineLines, reasons };
}

/** Resolve dimensions and every word before touching the DOM or a canvas. */
export function planWrappedCard<I extends WrappedCardId>(options: WrappedCardRenderOptions<I>): WrappedCardPlan {
  if (options.cardId !== "share" && options.format !== "portrait") {
    return { status: "skipped", cardId: options.cardId, format: options.format, reason: "unsupported_format", details: ["story cards use portrait"] };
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
  return { status: "skipped", cardId: options.cardId, format: options.format, reason: "renderer_pending", details: [] };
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
  hash2(x: number, y: number, seed: number): number;
  fbm(x: number, y: number, seed: number): number;
  X(column: number): number;
  Y(row: number): number;
  set(column: number, row: number, level: number): void;
  orange(column: number, row: number): void;
  pixelBitmap(text: string): { w: number };
  pixelText(options: { text: string; c0: number; rBase: number; wave: Wave }): { cells: Array<[number, number]> };
  ambient(field: Wave): void;
  draw(canvas: HTMLCanvasElement): void;
};
type WallFactory = {
  (config: Record<string, unknown>): WallState;
  waves: {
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

async function drawPersonaType(canvas: HTMLCanvasElement, data: WrappedPersonaCardData): Promise<void> {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("this browser draws no canvas");
  const lockup = await imageFrom(assetUrl("agentrun-lockup-on-ink.svg"));
  context.drawImage(lockup, PORTRAIT.width - 84 - 190, 251, 190, lockup.height * (190 / lockup.width));
  context.textBaseline = "alphabetic";
  context.fillStyle = "#EDEBE4";
  context.font = '500 24px "Geist Mono"';
  setLetterSpacing(context, "1.44px");
  context.fillText("YOUR PERSONA", 84, 282);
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
  if (options.cardId !== "07") throw new Error(`Wrapped card ${options.cardId} is not implemented`);
  const data = options.data as WrappedPersonaCardData;
  const wall = buildPersonaWall(Wall, data);
  wall.draw(canvas);
  await drawPersonaType(canvas, data);
  return { ...plan, notes: [] };
}

/** Create a canvas, draw one card, and encode it as PNG. */
export async function renderWrappedCardPng<I extends WrappedCardId>(options: WrappedCardRenderOptions<I>): Promise<Blob> {
  if (typeof document === "undefined") throw new Error("Wrapped cards need a browser canvas");
  const canvas = document.createElement("canvas");
  await renderWrappedCard(canvas, options);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("the Wrapped card could not be encoded as PNG"))), "image/png"));
}
