// Browser charges already recorded in the journal own the covered prefix.
// A release proof sets the end of the remaining time, even if a delete
// request was journaled earlier. Each session has its own price and minimum.
import type { BrowserSessionLine } from "./browser-sessions.js";
import type { RunBrowserSession, RunUsageLine } from "./run-usage.js";
import type { CostWords } from "./runner/metrics.js";

type Price = { usdPerHour: number | null; minimumS: number };
type Opening = { tag: string; opened_at: number; price?: Price };
type Session = Pick<BrowserSessionLine, "tag" | "started_at" | "provider_record_status" | "charged_seconds">;
type Part<T> = { session: T; quantity: number | null; usd: number | null };
const PICO = 1e12;

export const withResidual = (a: number | null, b: number | null) =>
  a === null || b === null ? null : Math.round((a + b) * PICO) / PICO;

/** Add only a proved residual. Preserve any known portion of an unpriced total. */
export function residualWords(cost: CostWords, extra: number | null): CostWords {
  if (extra === 0) return cost;
  const usd = withResidual(cost.usd, extra);
  if (usd !== null) return { ...cost, usd };
  return { usd: null, so_far_usd: withResidual(cost.usd ?? cost.so_far_usd ?? 0, extra ?? 0)!,
    unpriced: (cost.unpriced ?? 0) + (extra === null ? 1 : 0) };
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
  let usd: number | null = 0;
  for (const session of sessions) {
    const { tag, started_at, charged_seconds } = session;
    if (!ends.has(tag) || session.provider_record_status === "no_session") continue;
    const open = opens.get(tag), price = open?.price;
    const start = started_at ? Date.parse(started_at) : open?.opened_at;
    const end = ends.get(tag);
    const before = Math.round((charged_seconds ?? 0) * 1000);
    const minimum = Math.round((price?.minimumS ?? 0) * 1000);
    if (end === undefined || start === undefined || end < start || before < 0 || minimum < 0 ||
        ![end, start, end - start, before, minimum].every(Number.isSafeInteger)) {
      parts.push({ session, quantity: null, usd: null });
      usd = null;
      continue;
    }
    const ms = Math.max(end - start, minimum) - before;
    if (ms <= 0) continue;
    // Match the browser meter's whole picodollars for the uncovered milliseconds.
    const rate = price?.usdPerHour;
    const hourly = rate == null || rate < 0 ? NaN : Math.round(rate * PICO);
    const cost = Number.isSafeInteger(hourly) ? Number(BigInt(ms) * BigInt(hourly) / 3600000n) / PICO : null;
    parts.push({ session, quantity: ms / 1000, usd: cost });
    usd = withResidual(usd, cost);
  }
  return { parts, usd };
}

/** Return a fresh set of lines so repeated reads never accumulate earlier adjustments. */
export function residualLines(lines: readonly RunUsageLine[], parts: readonly Part<RunBrowserSession>[]) {
  const result = [...lines];
  for (const { session: { provider, attempt }, quantity, usd } of parts) {
    const i = result.findIndex(l => l.meter === "browser_time" && l.billable && l.provider === provider && l.attempt === attempt);
    const line = result[i];
    const words = residualWords(line ?? { usd: 0 }, usd);
    if (line) {
      const seconds = quantity === null || line.quantity === null ? null : Math.round((line.quantity + quantity) * 1e6) / 1e6;
      result[i] = { ...line, ...words, quantity: seconds, basis: words.usd === null ? "unpriced" : line.basis };
    } else {
      result.push({ meter: "browser_time", provider, model: null, charged_by: null, unit: "second", attempt, billable: true,
        quantity, basis: usd === null ? "unpriced" : "estimate", ...words });
    }
  }
  return result;
}
