// Full source replacements. A reading covers the run from launch, including
// earlier turns, so it survives a claim handoff without a process-local offset.
import { createHash } from "node:crypto";
import { DESCRIPTORS } from "@parcha/agentrun-computer";
import { browserPrice, BROWSER_CHARGED, BROWSER_SESSION_OPEN } from "./browser-cost.js";
import { browserSessionsOf } from "./browser-sessions.js";
import { attemptTags, type AttemptTag } from "./run-usage.js";
import { unheldBrowserTag } from "./cap.js";
import { COMPUTE_UNITS, computeRate, resourcesOf, SECONDS_PER_MONTH, unmetered } from "./compute-cost.js";
import type { Resource } from "./store/balance-control.js";
import type { ComputeHold } from "./store/time-evidence.js";
import type { ComputerIntervalRow, RunAttemptRow } from "./store/store.js";
import type { UsageTimeLine, UsageTimeSample, UsageTurnBoundary } from "./store/usage-snapshots.js";
import type { EntryLike } from "./timeline/index.js";

interface History {
  readonly through: number;
  readonly env: NodeJS.ProcessEnv;
  readonly turns: readonly UsageTurnBoundary[];
  readonly attempts: readonly RunAttemptRow[];
}

type Evidence = Pick<UsageTimeSample, "complete" | "lines" | "openBrowsers">;
type Group = Pick<UsageTimeLine, "provider" | "unit" | "resource" | "gpuType" | "attempt" | "turnId" | "billable" | "absorbed">;

function origin(history: History, tag: AttemptTag) {
  const turnId = tag.attempt === null ? history.turns[0]?.turnId : tag.turnId;
  if (!turnId) throw new Error("No usage turn covers the observation.");
  return { ...tag, turnId };
}

// Fixed point with 18 decimal places. Keep the price and quantity separate
// until a group's full provider cost can be rounded once, half up.
const scale = 10n ** 18n;
const round = (n: bigint, d: bigint) => (n + d / 2n) / d;
function decimal(n: number) {
  if (!Number.isFinite(n) || n < 0) throw new Error("Invalid time measurement.");
  const [mantissa, exponent = "0"] = String(n).split("e");
  const [integer, fraction = ""] = mantissa!.split(".");
  const power = Number(exponent) + 18 - fraction.length;
  return round(BigInt(integer + fraction) * 10n ** BigInt(Math.max(power, 0)), 10n ** BigInt(Math.max(-power, 0)));
}
function text(n: bigint | null) {
  if (n === null) return null;
  const fraction = String(n % scale).padStart(18, "0").replace(/0+$/, "");
  return String(n / scale) + (fraction ? "." + fraction : "");
}

function groups() {
  type Sum = { group: Group; exception?: Resource; quantity: bigint | null; unheld: bigint | null; cost: bigint | null; open: number };
  const sums = new Map<string, Sum>();
  let complete = true;
  return {
    gap() { complete = false; },
    add(group: Group, quantity: bigint | null, cost: bigint | null, unheld: bigint | null = 0n, open = false, exception?: Resource) {
      const id = createHash("sha256").update(JSON.stringify([group.turnId, group.attempt, group.provider,
        group.unit, group.resource, group.gpuType, group.absorbed, ...(exception ? [exception.id, exception.startedAt] : [])])).digest("hex");
      const sum: Sum = sums.get(id) ?? { group, exception, quantity: 0n, unheld: 0n, cost: 0n, open: 0 };
      if (cost === null || (quantity === null && !unmetered(group.provider))) complete = false;
      sum.quantity = sum.quantity === null || quantity === null ? null : sum.quantity + quantity;
      sum.unheld = sum.unheld === null || unheld === null ? null : sum.unheld + unheld;
      sum.cost = sum.cost === null || cost === null ? null : sum.cost + cost;
      if (open) sum.open++;
      sums.set(id, sum);
    },
    result(): Evidence {
      const lines: UsageTimeLine[] = [];
      for (const [sourceLineId, { group, exception, quantity, unheld, cost, open }] of sums) {
        const providerMicros = cost === null ? null : Number(round(cost * 1_000_000n, scale * scale));
        if (providerMicros !== null && !Number.isSafeInteger(providerMicros)) throw new Error("Time charge exceeds range.");
        lines.push({ ...group, sourceLineId, quantity: text(quantity), providerMicros,
          ...(exception && { unexpected_variant: true, admitted_hold_micros: exception.admitted_hold_micros,
            delivery_key: createHash("sha256").update(JSON.stringify([exception.provider, exception.id, exception.startedAt])).digest("hex") }),
          basis: providerMicros === null ? "unpriced" : "estimate",
          ...(group.resource ? { unheldQuantity: text(unheld), openComputers: open } : {}) });
      }
      return { complete, lines };
    },
  };
}

type ComputeHistory = History & { exceptions?: readonly Resource[]; holds: readonly ComputeHold[]; activeEpoch: number | null };

// Meter stretches, not ledger settlements, delimit custody. Keep the same
// lifetime allocation across attempts as the final usage read. Never extend
// an abandoned meter past the claim that actually observed it.
function idleMs(history: ComputeHistory, row: ComputerIntervalRow, holds: ComputeHold[], end: number): number | undefined {
  if (unmetered(row.provider) || end === row.startedAt) return 0;
  // The creating claim must have metered this computer. Later claims may skip
  // a kept computer entirely, for example when the provider refuses reattachment.
  const creator = history.attempts.findLast(a => a.claimedAt <= row.startedAt) ?? history.attempts[0];
  if (creator && !holds.some(h => h.epoch === creator.epoch)) return undefined;
  let cursor = row.startedAt, idle = 0;
  for (const { epoch, from, to } of holds) {
    if (to === undefined && (epoch !== history.activeEpoch || row.endedAt !== null)) return undefined;
    // The provider can confirm deletion while the claim is still winding down.
    const until = to === undefined ? end : Math.min(to, row.endedAt ?? to);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < cursor || until < from || until > end) return undefined;
    idle += from - cursor;
    cursor = until;
  }
  return idle + (end - cursor);
}

export function computeTime(history: ComputeHistory, rows: readonly ComputerIntervalRow[]): Evidence {
  const sums = groups();
  const tags = attemptTags(history.attempts, history.turns);
  // Custody may survive a failed interval insert. Never publish a complete
  // zero for a computer whose size or lifetime is missing.
  if (history.holds.some(h => !rows.some(r => h.provider === r.provider && h.providerId === r.providerId))) sums.gap();
  for (const row of rows) {
    const end = row.endedAt ?? history.through;
    const exception = history.exceptions?.find(r => r.provider === row.provider && r.id === row.providerId);
    if (exception && (!row.gpuType?.trim() || !row.gpuCount)) sums.gap();
    const lifetime = end - row.startedAt;
    if (lifetime < 0 || end > history.through) { sums.gap(); continue; }
    const holds = history.holds.filter(h => h.provider === row.provider && h.providerId === row.providerId)
      .sort((a, b) => a.from - b.from);
    const unheld = idleMs(history, row, holds, end);
    if (unheld === undefined) sums.gap();
    // The creating run owns the whole provider interval, including a park.
    // Keep the meter's rate until the next attachment sets a new one. Neither
    // a restart nor a changed price setting can reprice an earlier stretch.
    for (let i = 0; i < Math.max(1, holds.length); i++) {
      // Only agentless intervals can use the observer's configured prices.
      const agentless = !holds.length && !history.attempts.length;
      const prices = holds[i]?.prices;
      if (row.diskGb === null && (row.endedAt === null || lifetime > 0) &&
          DESCRIPTORS.some(d => d.id === row.provider && d.metered && "billableDisk" in d && d.billableDisk)) {
        const rate = agentless ? computeRate(row.provider, "disk", null, history.env)
          : prices?.find(p => p.resource === "disk")?.rate;
        if (rate != null) sums.gap();
      }
      const from = i === 0 ? row.startedAt : holds[i]!.from;
      const to = holds[i + 1]?.from ?? end;
      if (from > to || from < row.startedAt || to > end) { sums.gap(); continue; }
      const windows = tags.spans(from, to);
      for (const window of windows) {
        const { ms } = window;
        const at = origin(history, window.at);
        for (const { resource, gpuType, perSecond } of resourcesOf(row)) {
          const rate = agentless ? computeRate(row.provider, resource, gpuType, history.env)
            : prices?.find(p => p.resource === resource && p.gpuType === gpuType)?.rate ?? null;
          const quantity = perSecond === null ? null : resource === "disk"
            ? round(decimal(row.diskGb!) * BigInt(ms), BigInt(SECONDS_PER_MONTH) * 1000n)
            : round(decimal(perSecond) * BigInt(ms), 1000n);
          const unused = quantity === null || unheld === undefined ? null : round(quantity * BigInt(unheld), BigInt(lifetime || 1));
          const cost = (quantity === 0n && row.endedAt !== null) || unmetered(row.provider) ? 0n : quantity === null || rate === null ? null : quantity * decimal(rate);
          sums.add({ ...at, provider: row.provider, unit: COMPUTE_UNITS[resource], resource, gpuType },
            quantity, cost, unused, row.endedAt === null && !holds[i + 1] && window === windows.at(-1),
            resource === "gpu" ? exception : undefined);
        }
      }
    }
  }
  return sums.result();
}

export function browserTime(history: History, entries: readonly EntryLike[]): Evidence {
  const sums = groups();
  const tags = attemptTags(history.attempts, history.turns);
  const starts = new Map<string, number>();
  const prices = new Map<string, ReturnType<typeof browserPrice>>();
  for (const entry of entries) {
    const d = entry.data as Record<string, unknown> | undefined;
    if (entry.kind === BROWSER_SESSION_OPEN && typeof d?.tag === "string" && Number.isSafeInteger(d.opened_at)) {
      starts.set(d.tag, Number(d.opened_at));
      // The release observer may run in another process with different prices.
      // Only openings predating the recorded rate use the observer's settings.
      if (d.price !== undefined) {
        const { usdPerHour, minimumS } = d.price as Partial<ReturnType<typeof browserPrice>> ?? {};
        if ((usdPerHour === null || (typeof usdPerHour === "number" && Number.isFinite(usdPerHour) && usdPerHour >= 0))
          && typeof minimumS === "number" && Number.isFinite(minimumS) && minimumS >= 0) {
          prices.set(d.tag, { usdPerHour, minimumS });
        } else sums.gap();
      }
    }
    if (entry.kind !== BROWSER_CHARGED || d?.tool !== "browser") continue;
    if (typeof d.charged_by !== "string" || typeof d.seconds !== "number") { sums.gap(); continue; }
    sums.add({ ...origin(history, tags.atEntry(entry.id)), provider: d.charged_by, unit: "second",
      ...(unheldBrowserTag(d.tag) ? { billable: false, absorbed: "create_race" } : {}) },
      decimal(d.seconds), typeof d.usd === "number" ? decimal(d.usd) * scale : null);
  }
  // Charges already include any minimum paid at release. Estimate only the
  // uncovered part of a session, including a provider minimum while open.
  let openBrowsers = 0;
  for (const session of browserSessionsOf(entries)) {
    if (unheldBrowserTag(session.tag) || session.provider_record_status === "no_session") continue;
    // A paid minimum can cover the whole observation while the session
    // continues to accrue time. Only a confirmed end closes it.
    if (!session.ended_at) openBrowsers++;
    const from = session.started_at ? Date.parse(session.started_at) : starts.get(session.tag);
    const end = session.ended_at ? Date.parse(session.ended_at) : history.through;
    const { provider } = session;
    if (!provider || from === undefined || !Number.isFinite(from) || !Number.isFinite(end) || end < from || end > history.through) {
      sums.gap();
      continue;
    }
    const { usdPerHour, minimumS } = prices.get(session.tag) ?? browserPrice(provider, history.env);
    const charged = decimal(session.charged_seconds ?? 0);
    const duration = decimal(Math.max((end - from) / 1000, minimumS));
    if (charged >= duration) continue;
    const estimate = (at: AttemptTag, quantity: bigint) => {
      if (quantity > 0n) sums.add({ ...origin(history, at), provider, unit: "second" },
        quantity, usdPerHour === null ? null : round(quantity * decimal(usdPerHour), 3600n));
    };
    // Journal entries own the charged prefix. Each claim owns the time that
    // accrues in its window. Any minimum beyond elapsed time is due at open.
    let elapsed = 0n;
    let covered = charged;
    for (const { at, ms } of tags.spans(from, end)) {
      elapsed += decimal(ms) / 1000n;
      if (elapsed <= covered) continue;
      estimate(at, elapsed - covered);
      covered = elapsed;
    }
    estimate(tags.atTime(from), duration - covered);
  }
  return openBrowsers ? { ...sums.result(), openBrowsers } : sums.result();
}
