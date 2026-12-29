// Browser charges already recorded in the journal own the covered prefix.
// A release proof sets the end of the remaining time, even if a delete
// request was journaled earlier. Each session has its own price and minimum.
import type { BrowserSessionLine } from "./browser-sessions.js";
import type { RunBrowserSession, RunUsageLine } from "./run-usage.js";
import { costWordsOf, joinedBasis, usageParts, type CostWords } from "./runner/metrics.js";

type Price = { usdPerHour: number | null; minimumS: number };
type Opening = { tag: string; meter_started_at?: number; price?: Price };
type Session = Pick<BrowserSessionLine, "tag" | "started_at" | "provider_record_status" | "charged_seconds">;
type Part<T> = { session: T; quantity: number | null; usd: number | null };
const PICO = 1e12;

export const withResidual = (a: number | null, b: number | null) =>
  a === null || b === null ? null : Math.round((a + b) * PICO) / PICO;

/** Each session contributes its own known cost or one unpriced item. */
export function residualWords(cost: CostWords, parts: readonly { usd: number | null }[]): CostWords {
  if (parts.length === 0) return cost;
  return costWordsOf([usageParts(cost), ...parts.map(({ usd }) =>
    usageParts(usd === null ? { usd, so_far_usd: 0, unpriced: 1 } : { usd }))]);
}

/** A missing key means no release owns the session. An explicit undefined
 * means the release owns it but has not yet proved when billing stopped. */
export function browserResiduals<T extends Session>(
  entries: readonly { kind: string; data?: unknown }[], sessions: readonly T[], ends: ReadonlyMap<string, number | undefined>,
) {
  if (!ends.size) return { parts: [] as Part<T>[], usd: 0 };
  const opens = new Map<string, Opening>();
  for (const entry of entries) {
    if (entry.kind !== "agentrun.browser_session_open") continue;
    const opening = entry.data as Opening | undefined;
    if (typeof opening?.tag === "string") opens.set(opening.tag, opening);
  }
  const parts: Part<T>[] = [];
  for (const session of sessions) {
    const { tag, started_at, charged_seconds } = session;
    if (!ends.has(tag) || session.provider_record_status === "no_session") continue;
    const open = opens.get(tag), price = open?.price;
    // The host writes opened_at after the meter starts. Without either record
    // of the meter start, subtracting the charged prefix could hide unpaid time.
    const start = started_at ? Date.parse(started_at) : open?.meter_started_at;
    const end = ends.get(tag);
    const before = Math.round((charged_seconds ?? 0) * 1000);
    const minimum = Math.round((price?.minimumS ?? 0) * 1000);
    if (end === undefined || start === undefined || end < start || before < 0 || minimum < 0 ||
        ![end, start, end - start, before, minimum].every(Number.isSafeInteger)) {
      parts.push({ session, quantity: null, usd: null });
      continue;
    }
    const ms = Math.max(end - start, minimum) - before;
    if (ms <= 0) continue;
    // Match the browser meter's whole picodollars for the uncovered milliseconds.
    const rate = price?.usdPerHour;
    const hourly = rate == null || rate < 0 ? NaN : Math.round(rate * PICO);
    const cost = Number.isSafeInteger(hourly) ? Number(BigInt(ms) * BigInt(hourly) / 3600000n) / PICO : null;
    parts.push({ session, quantity: ms / 1000, usd: cost });
  }
  return { parts, ...residualWords({ usd: 0 }, parts) };
}

/** Return a fresh set of lines so repeated reads never accumulate earlier adjustments. */
export function residualLines(lines: readonly RunUsageLine[], parts: readonly Part<RunBrowserSession>[]) {
  const result = [...lines];
  for (const { session: { provider, attempt }, quantity, usd } of parts) {
    const i = result.findIndex(l => l.meter === "browser_time" && l.billable && l.provider === provider && l.attempt === attempt);
    const line = result[i];
    const words = residualWords(line ?? { usd: 0 }, [{ usd }]);
    const basis = usd === null ? "unpriced" : "estimate";
    if (line) {
      const seconds = quantity === null || line.quantity === null ? null : Math.round((line.quantity + quantity) * 1e6) / 1e6;
      const { upper_bound, ...original } = line;
      result[i] = { ...original, ...words, quantity: seconds, basis: joinedBasis([line.basis, basis]) };
    } else {
      result.push({ meter: "browser_time", provider, model: null, charged_by: null, unit: "second", attempt, billable: true,
        quantity, basis, ...words });
    }
  }
  return result;
}
