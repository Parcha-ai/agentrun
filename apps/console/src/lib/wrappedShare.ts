import type { WrappedSharePayload, WrappedShareVariant } from "@parcha/agentrun-wrapped";
import { UNWRAPPED_CAMPAIGN_URL, UNWRAPPED_COPY, wrappedStyleWords } from "@/lib/wrappedCopy";

export type WrappedCardLayout = "portrait" | "square";
export type RenderedWrappedCard = { src: string; blob: Blob };
export type WrappedCardRenderer = (payload: WrappedSharePayload, layout: WrappedCardLayout) => Promise<RenderedWrappedCard>;

const VARIANT_KEY = "agentrun.unwrapped.variant";
const variants: readonly WrappedShareVariant[] = ["type_led", "stats_led"];

const browserStorage = (): Pick<Storage, "getItem" | "setItem"> | undefined => {
  try { return globalThis.localStorage; } catch { return undefined; }
};

/** One experiment assignment for this browser. No recap data is stored. */
export function wrappedVariant(storage: Pick<Storage, "getItem" | "setItem"> | undefined = browserStorage(), random = Math.random): WrappedShareVariant {
  if (!storage) return variants[random() < 0.5 ? 0 : 1]!;
  try {
    const saved = storage.getItem(VARIANT_KEY);
    if (saved === "type_led" || saved === "stats_led") return saved;
    const picked = variants[random() < 0.5 ? 0 : 1]!;
    storage.setItem(VARIANT_KEY, picked);
    return picked;
  } catch {
    return variants[random() < 0.5 ? 0 : 1]!;
  }
}

export const wrappedCampaignLink = (variant: WrappedShareVariant) => `${UNWRAPPED_CAMPAIGN_URL}?variant=${variant}`;

const fallbackPng = () => {
  const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), (value) => value.charCodeAt(0));
  return new Blob([bytes], { type: "image/png" });
};

const token = (className: string, property: "color" | "backgroundColor", fallback: string) => {
  const sample = document.createElement("span");
  sample.className = className;
  document.body.appendChild(sample);
  const value = getComputedStyle(sample)[property];
  sample.remove();
  return value || fallback;
};

const linesFor = (payload: WrappedSharePayload): string[] => {
  const words = wrappedStyleWords(payload.work_style.shift.id, payload.work_style.role.id);
  const lines = [UNWRAPPED_COPY.cardStyleName(words.shift, words.role), String(payload.year)];
  if (payload.stats?.active_days !== undefined) lines.push(UNWRAPPED_COPY.cardActiveDays(payload.stats.active_days));
  if (payload.stats?.qualifying_sessions !== undefined) lines.push(UNWRAPPED_COPY.cardSessions(payload.stats.qualifying_sessions));
  if (payload.stats?.harness_mix) {
    for (const item of payload.stats.harness_mix.filter((entry) => entry.qualifying_sessions > 0).slice(0, 3)) {
      lines.push(UNWRAPPED_COPY.cardHarness(item.harness === "unknown" ? UNWRAPPED_COPY.notRecorded : item.harness, item.qualifying_sessions));
    }
  }
  lines.push(UNWRAPPED_COPY.cardBrand);
  return lines;
};

/** Plain local placeholder for the package renderer. Preview and download use the same PNG bytes. */
export const renderPlaceholderWrappedCard: WrappedCardRenderer = async (payload, layout) => {
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = layout === "portrait" ? 1350 : 1080;
  let context: CanvasRenderingContext2D | null = null;
  try { context = canvas.getContext("2d"); } catch { context = null; }
  if (!context) return { src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", blob: fallbackPng() };

  const foreground = token("text-foreground", "color", "CanvasText");
  const background = token("bg-background", "backgroundColor", "Canvas");
  const primary = token("bg-primary", "backgroundColor", "Highlight");
  context.fillStyle = background;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.strokeStyle = primary;
  context.lineWidth = 18;
  context.strokeRect(54, 54, canvas.width - 108, canvas.height - 108);
  context.fillStyle = primary;
  context.fillRect(90, 90, 42, 42);
  context.fillStyle = foreground;
  context.textBaseline = "top";
  const lines = linesFor(payload);
  lines.forEach((line, index) => {
    context!.font = index === 0 ? "600 68px monospace" : index === 1 ? "600 46px monospace" : "400 34px monospace";
    context!.fillText(line, 90, 210 + index * 94, canvas.width - 180);
  });
  const src = canvas.toDataURL("image/png");
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value ?? fallbackPng()), "image/png"));
  return { src, blob };
};

export function downloadWrappedCard(card: RenderedWrappedCard, name: string) {
  const href = URL.createObjectURL(card.blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.click();
  URL.revokeObjectURL(href);
}

export function wrappedShareFile(card: RenderedWrappedCard, name: string) {
  return new File([card.blob], name, { type: "image/png" });
}
