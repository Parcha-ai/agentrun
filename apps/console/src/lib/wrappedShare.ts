import type { WrappedSharePayload, WrappedShareVariant, WrappedSummary } from "@parcha/agentrun-wrapped";
import { adaptWrappedSummaryToStoryCards, renderWrappedCardPng, type WrappedStoryCardId } from "@parcha/agentrun-wrapped/wall";
import { UNWRAPPED_CAMPAIGN_URL } from "@/lib/wrappedCopy";

export type WrappedCardLayout = "portrait" | "square";
export type RenderedWrappedCard = { src: string; blob: Blob };
export type WrappedCardRenderer = (payload: WrappedSharePayload, layout: WrappedCardLayout) => Promise<RenderedWrappedCard>;
export type WrappedStoryCardRenderer = (summary: WrappedSummary, cardId: WrappedStoryCardId) => Promise<RenderedWrappedCard | null>;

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

const blobDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.addEventListener("load", () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("PNG data URL is unavailable")));
  reader.addEventListener("error", () => reject(reader.error ?? new Error("PNG data URL could not be read")));
  reader.readAsDataURL(blob);
});

/** Render the approved LED share card. Preview and download use the same PNG bytes. */
export const renderLedWrappedCard: WrappedCardRenderer = async (payload, layout) => {
  const blob = await renderWrappedCardPng({ cardId: "share", format: layout, data: payload });
  return { src: await blobDataUrl(blob), blob };
};

/** Render one approved private story card. A missing package adaptation stays absent instead of inventing a fact. */
export const renderLedWrappedStoryCard: WrappedStoryCardRenderer = async (summary, cardId) => {
  const adaptation = adaptWrappedSummaryToStoryCards(summary)[cardId];
  if (adaptation.status !== "ready") return null;
  const blob = await renderWrappedCardPng(adaptation.options);
  return { src: await blobDataUrl(blob), blob };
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
