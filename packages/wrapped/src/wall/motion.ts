import { planWrappedCard, renderWrappedCard } from "./index.js";
import type { WrappedCardRenderOptions, WrappedCardFormat, WrappedCardId } from "./index.js";

/** The phases used by the player. The pure timeline helper is also used by tests. */
export type WrappedCardMotionPhase = "dark" | "entry" | "hold" | "exit" | "still";

export const WRAPPED_CARD_ENTRY_MS = 1_800;
export const WRAPPED_CARD_EXIT_MS = 520;
const HOLD_STEP_MS = 180;
const LEVELS = [0, 0.1, 0.2, 0.34, 0.5, 0.68, 0.84, 1] as const;
const INK = "#0B0C0E";

/** Resolve the discrete timeline without a clock or a browser. */
export function wrappedCardMotionPhaseAt(elapsedMs: number, direction: "entry" | "exit" = "entry"): WrappedCardMotionPhase {
  const elapsed = Math.max(0, elapsedMs);
  if (direction === "exit") return elapsed >= WRAPPED_CARD_EXIT_MS ? "dark" : "exit";
  return elapsed >= WRAPPED_CARD_ENTRY_MS ? "hold" : "entry";
}

/** Reduced motion has one still draw and no animation frames. */
export function wrappedCardMotionDrawsOnce(reducedMotion: boolean): boolean {
  return reducedMotion;
}

export type WrappedCardPlayer = {
  ready: Promise<void>;
  enter(): Promise<void>;
  exit(): Promise<void>;
  pause(): void;
  resume(): void;
  destroy(): void;
};

type Deferred = { promise: Promise<void>; resolve: () => void };
type Rect = { x: number; y: number; width: number; height: number };

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function dimensions(format: WrappedCardFormat): { width: number; height: number } {
  return format === "square" ? { width: 1080, height: 1080 } : { width: 1080, height: 1920 };
}

function createStaticUnlitLayer(width: number, height: number): HTMLCanvasElement {
  const layer = document.createElement("canvas");
  layer.width = width;
  layer.height = height;
  const context = layer.getContext("2d");
  if (!context) throw new Error("this browser draws no canvas");
  context.fillStyle = INK;
  context.fillRect(0, 0, width, height);
  return layer;
}

function createGrainTile(): HTMLCanvasElement {
  const tile = document.createElement("canvas");
  tile.width = 64;
  tile.height = 64;
  const context = tile.getContext("2d");
  if (!context) throw new Error("this browser draws no canvas");
  // A deterministic tile avoids a new random texture on every frame or device.
  let state = 0x9e3779b9;
  for (let y = 0; y < tile.height; y++) for (let x = 0; x < tile.width; x++) {
    state = (Math.imul(state ^ (state >>> 16), 0x45d9f3b) + 0x27100001) >>> 0;
    const alpha = ((state >>> 24) & 0x1f) / 255;
    context.fillStyle = `rgba(255,255,255,${alpha})`;
    context.fillRect(x, y, 1, 1);
  }
  return tile;
}

function createLevelSprites(): HTMLCanvasElement[] {
  return LEVELS.map((level) => {
    const sprite = document.createElement("canvas");
    sprite.width = 12;
    sprite.height = 12;
    const context = sprite.getContext("2d");
    if (!context) throw new Error("this browser draws no canvas");
    const radius = 1.4 + level * 3.3;
    context.fillStyle = `rgba(255,240,214,${0.12 + level * 0.76})`;
    context.beginPath();
    context.arc(6, 6, radius, 0, Math.PI * 2);
    context.fill();
    return sprite;
  });
}

function typeRect(options: WrappedCardRenderOptions): Rect {
  const square = options.format === "square";
  if (options.cardId === "share") return square ? { x: 0, y: 620, width: 1080, height: 430 } : { x: 0, y: 1050, width: 1080, height: 760 };
  if (options.cardId === "05") return { x: 0, y: 1370, width: 1080, height: 270 };
  return { x: 0, y: 1240, width: 1080, height: 380 };
}

function orangeRect(options: WrappedCardRenderOptions): Rect | undefined {
  if (options.cardId === "01") return { x: 950, y: 1115, width: 100, height: 100 };
  if (options.cardId === "02") return { x: 985, y: 1235, width: 90, height: 90 };
  if (options.cardId === "05") {
    const data = options.data as { peakHour: number };
    const angle = (data.peakHour + 0.5) * 15 * Math.PI / 180;
    return { x: 540 + 200 * Math.sin(angle) - 30, y: 1024 - 200 * Math.cos(angle) - 30, width: 60, height: 60 };
  }
  if (options.cardId === "07") return { x: 700, y: 930, width: 220, height: 180 };
  if (options.cardId === "09") {
    const data = options.data as { year: number; activeDays: readonly string[] };
    const latest = [...data.activeDays].filter((value) => value.startsWith(`${data.year}-`)).sort().at(-1);
    if (!latest) return undefined;
    const month = Number(latest.slice(5, 7)) - 1, day = Number(latest.slice(8, 10));
    const column = 2 + (month % 3) * 8 + (day - 1) % 7, row = 8 + Math.floor(month / 3) * 6 + Math.floor((day - 1) / 7);
    return { x: 20 + column * 40 - 30, y: 20 + row * 40 - 30, width: 60, height: 60 };
  }
  if (options.cardId === "share") return options.format === "square" ? { x: 760, y: 700, width: 180, height: 160 } : { x: 760, y: 1040, width: 180, height: 160 };
  return undefined;
}

function drawRectCover(context: CanvasRenderingContext2D, layer: HTMLCanvasElement, rect: Rect): void {
  context.drawImage(layer, rect.x, rect.y, rect.width, rect.height, rect.x, rect.y, rect.width, rect.height);
}

function drawStrip(context: CanvasRenderingContext2D, layer: HTMLCanvasElement, x: number, width: number, height: number, alpha = 1): void {
  if (width <= 0) return;
  context.save();
  context.globalAlpha = alpha;
  context.drawImage(layer, x, 0, width, height, x, 0, width, height);
  context.restore();
}

function setComposite(context: CanvasRenderingContext2D, operation: GlobalCompositeOperation): void {
  try { context.globalCompositeOperation = operation; } catch { context.globalCompositeOperation = "lighter"; }
}

function drawBloom(context: CanvasRenderingContext2D, bloom: HTMLCanvasElement, width: number, height: number): void {
  context.save();
  setComposite(context, "lighter");
  context.globalAlpha = 0.16;
  context.drawImage(bloom, 0, 0, width, height);
  context.restore();
}

function makeBloom(still: HTMLCanvasElement, width: number, height: number): HTMLCanvasElement {
  const bloom = document.createElement("canvas");
  bloom.width = Math.max(1, Math.ceil(width / 4));
  bloom.height = Math.max(1, Math.ceil(height / 4));
  const context = bloom.getContext("2d");
  if (!context) throw new Error("this browser draws no canvas");
  context.filter = "blur(4px)";
  context.globalAlpha = 0.46;
  context.drawImage(still, 0, 0, bloom.width, bloom.height);
  context.filter = "none";
  return bloom;
}

function drawHoldOverlays(
  context: CanvasRenderingContext2D,
  layers: { sprites: HTMLCanvasElement[] },
  width: number,
  height: number,
  elapsedMs: number,
): void {
  const step = Math.floor(Math.max(0, elapsedMs) / HOLD_STEP_MS) % LEVELS.length;
  const level = LEVELS[step] ?? 0;
  const band = (Math.floor(Math.max(0, elapsedMs) / 240) % 12) / 12;
  context.save();
  // The band is stepped, never eased. Its angle stays fixed while its phase moves.
  context.globalAlpha = 0.025 + level * 0.045;
  context.fillStyle = "#EDEBE4";
  context.beginPath();
  const offset = band * width * 1.25 - width * 0.2;
  context.moveTo(offset, 0);
  context.lineTo(offset + width * 0.08, 0);
  context.lineTo(offset + width * 0.08 - height * 0.42, height);
  context.lineTo(offset - height * 0.42, height);
  context.closePath();
  context.fill();
  // A few columns breathe at the same eight discrete levels as the wall engine.
  context.globalAlpha = 0.008 + level * 0.018;
  const columnWidth = Math.max(12, Math.round(width / 24));
  for (let x = (step * columnWidth * 3) % columnWidth; x < width; x += columnWidth * 3) context.fillRect(x, 0, 2, height);
  // Reuse one cached sprite per bulb level rather than allocating per frame.
  const sprite = layers.sprites[step];
  if (sprite) {
    context.globalAlpha = 0.12 + level * 0.18;
    context.drawImage(sprite, Math.round(width * (0.2 + band * 0.55)), Math.round(height * 0.42), 12, 12);
  }
  context.restore();
}

function drawStaticHoldLayers(context: CanvasRenderingContext2D, layers: { bloom: HTMLCanvasElement; grain: HTMLCanvasElement }, width: number, height: number): void {
  drawBloom(context, layers.bloom, width, height);
  const pattern = context.createPattern(layers.grain, "repeat");
  if (!pattern) return;
  context.save();
  context.globalAlpha = 0.018;
  context.fillStyle = pattern;
  context.fillRect(0, 0, width, height);
  context.restore();
}

/**
 * Play an LED wall card. The still renderer remains the authority for the final frame;
 * motion only reveals and lightly modulates its cached pixels.
 */
export function createWrappedCardPlayer(
  canvas: HTMLCanvasElement,
  options: WrappedCardRenderOptions,
  settings: { reducedMotion?: boolean } = {},
): WrappedCardPlayer {
  const plan = planWrappedCard(options);
  const size = dimensions(options.format);
  let destroyed = false;
  let paused = false;
  let frame = 0;
  let phase: WrappedCardMotionPhase = "dark";
  let phaseElapsed = 0;
  let lastTimestamp: number | undefined;
  let enterDeferred: Deferred | undefined;
  let exitDeferred: Deferred | undefined;
  let context: CanvasRenderingContext2D | null = null;
  let still: HTMLCanvasElement | undefined;
  let unlit: HTMLCanvasElement | undefined;
  let bloom: HTMLCanvasElement | undefined;
  let grain: HTMLCanvasElement | undefined;
  let sprites: HTMLCanvasElement[] = [];
  let holdCanvasReady = false;
  let entryRevealPx = 0;
  let entryTypeAlpha = 0;
  let exitDarkPx = 0;
  const reducedMotion = settings.reducedMotion === true || prefersReducedMotion();

  canvas.width = size.width;
  canvas.height = size.height;
  context = canvas.getContext("2d");
  if (!context) throw new Error("this browser draws no canvas");
  unlit = createStaticUnlitLayer(size.width, size.height);
  context.drawImage(unlit, 0, 0);

  const drawStill = (): void => {
    if (!context || !still) return;
    context.globalAlpha = 1;
    context.globalCompositeOperation = "source-over";
    context.drawImage(still, 0, 0);
  };

  const drawEntry = (progress: number): void => {
    if (!context || !still || !unlit) return;
    const clamped = Math.max(0, Math.min(1, progress));
    const ambientProgress = Math.min(1, clamped / 0.28);
    const figureProgress = Math.min(1, Math.max(0, (clamped - 0.12) / 0.47));
    const flicker = figureProgress < 1 ? [0.25, 0.7, 0.38, 0.9, 0.55, 1][Math.floor(phaseElapsed / 90) % 6] ?? 1 : 1;
    const revealPx = Math.min(size.width, Math.ceil(size.width * Math.max(ambientProgress, figureProgress)));
    if (revealPx > entryRevealPx) {
      const stripWidth = revealPx - entryRevealPx;
      drawStrip(context, still, entryRevealPx, stripWidth, size.height, Math.max(0.22 + ambientProgress * 0.5, flicker));
      const rect = typeRect(options);
      context.save();
      context.globalCompositeOperation = "source-over";
      context.globalAlpha = 1;
      context.drawImage(unlit, entryRevealPx, rect.y, stripWidth, rect.height, entryRevealPx, rect.y, stripWidth, rect.height);
      context.restore();
      entryRevealPx = revealPx;
    }
    const typeProgress = Math.max(0, Math.min(1, (clamped - 0.7) / 0.24));
    if (typeProgress > entryTypeAlpha) {
      const rect = typeRect(options);
      context.save();
      context.globalCompositeOperation = "source-over";
      context.globalAlpha = Math.min(1, typeProgress - entryTypeAlpha);
      context.drawImage(still, 0, rect.y, entryRevealPx, rect.height, 0, rect.y, entryRevealPx, rect.height);
      context.restore();
      entryTypeAlpha = typeProgress;
    }
    const orange = orangeRect(options);
    if (orange) {
      if (clamped < 0.82) {
        context.save();
        context.globalAlpha = 1;
        context.drawImage(unlit, orange.x, orange.y, orange.width, orange.height, orange.x, orange.y, orange.width, orange.height);
        context.restore();
      } else {
        const pulse = clamped < 0.92 ? [0.28, 1, 0.55, 1][Math.floor((clamped - 0.82) / 0.025) % 4] ?? 1 : 1;
        context.save();
        context.globalAlpha = pulse;
        context.drawImage(still, orange.x, orange.y, orange.width, orange.height, orange.x, orange.y, orange.width, orange.height);
        context.restore();
      }
    }
  };

  const drawExit = (progress: number): void => {
    if (!context) return;
    const clamped = Math.max(0, Math.min(1, progress));
    const darkPx = Math.min(size.width, Math.ceil(size.width * clamped));
    if (darkPx <= exitDarkPx) return;
    context.save();
    context.globalAlpha = 1;
    context.globalCompositeOperation = "source-over";
    context.fillStyle = INK;
    context.fillRect(exitDarkPx, 0, darkPx - exitDarkPx, size.height);
    context.restore();
    exitDarkPx = darkPx;
  };

  const stopFrame = (): void => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    lastTimestamp = undefined;
  };

  const tick = (timestamp: number): void => {
    frame = 0;
    if (destroyed || paused) return;
    const delta = lastTimestamp === undefined ? 0 : Math.min(100, Math.max(0, timestamp - lastTimestamp));
    lastTimestamp = timestamp;
    phaseElapsed += delta;
    if (phase === "entry") {
      if (phaseElapsed >= WRAPPED_CARD_ENTRY_MS) {
        drawStill();
        phase = "hold";
        phaseElapsed = 0;
        holdCanvasReady = false;
        enterDeferred?.resolve();
        enterDeferred = undefined;
      } else drawEntry(phaseElapsed / WRAPPED_CARD_ENTRY_MS);
    } else if (phase === "hold") {
      if (!holdCanvasReady) {
        drawStill();
        if (bloom && grain) drawStaticHoldLayers(context!, { bloom, grain }, size.width, size.height);
        holdCanvasReady = true;
      }
      drawHoldOverlays(context!, { sprites }, size.width, size.height, phaseElapsed);
    } else if (phase === "exit") {
      if (phaseElapsed >= WRAPPED_CARD_EXIT_MS) {
        if (context) {
          context.fillStyle = INK;
          context.fillRect(0, 0, size.width, size.height);
        }
        phase = "dark";
        phaseElapsed = 0;
        exitDeferred?.resolve();
        exitDeferred = undefined;
      } else drawExit(phaseElapsed / WRAPPED_CARD_EXIT_MS);
    }
    if ((phase === "entry" || phase === "hold" || phase === "exit") && !paused) frame = requestAnimationFrame(tick);
  };

  const initialize = async (): Promise<void> => {
    if (plan.status === "skipped") throw new Error(`Wrapped card ${plan.cardId} was skipped: ${plan.reason}${plan.details.length ? ` (${plan.details.join(", ")})` : ""}`);
    still = document.createElement("canvas");
    still.width = size.width;
    still.height = size.height;
    await renderWrappedCard(still, options);
    if (destroyed) return;
    grain = createGrainTile();
    sprites = createLevelSprites();
    unlit = unlit ?? createStaticUnlitLayer(size.width, size.height);
    bloom = makeBloom(still, size.width, size.height);
    if (reducedMotion) {
      drawStill();
      phase = "hold";
    } else {
      context?.drawImage(unlit, 0, 0);
      phase = "dark";
    }
  };

  const ready = initialize();

  const enter = async (): Promise<void> => {
    await ready;
    if (destroyed || reducedMotion || phase === "hold") return;
    if (phase === "exit") return;
    if (phase === "entry") return enterDeferred?.promise ?? Promise.resolve();
    phase = "entry";
    phaseElapsed = 0;
    entryRevealPx = 0;
    entryTypeAlpha = 0;
    lastTimestamp = undefined;
    enterDeferred = deferred();
    if (!paused) frame = requestAnimationFrame(tick);
    return enterDeferred.promise;
  };

  const exit = async (): Promise<void> => {
    await ready;
    if (destroyed || reducedMotion || phase === "dark") {
      if (reducedMotion && !destroyed) context?.drawImage(unlit!, 0, 0);
      return;
    }
    if (phase === "exit") return exitDeferred?.promise ?? Promise.resolve();
    stopFrame();
    if (phase === "entry") {
      enterDeferred?.resolve();
      enterDeferred = undefined;
    }
    phase = "exit";
    phaseElapsed = 0;
    exitDarkPx = 0;
    exitDeferred = deferred();
    if (!paused) frame = requestAnimationFrame(tick);
    return exitDeferred.promise;
  };

  return {
    ready,
    enter,
    exit,
    pause(): void {
      paused = true;
      stopFrame();
    },
    resume(): void {
      if (destroyed) return;
      paused = false;
      if (reducedMotion) return;
      lastTimestamp = undefined;
      if ((phase === "entry" || phase === "hold" || phase === "exit") && !frame) frame = requestAnimationFrame(tick);
    },
    destroy(): void {
      destroyed = true;
      stopFrame();
      enterDeferred?.resolve();
      exitDeferred?.resolve();
      enterDeferred = undefined;
      exitDeferred = undefined;
      phase = "dark";
    },
  };
}
