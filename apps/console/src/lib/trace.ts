// A run's trace (GET /v2/runs/{id}/trace) as the Dev tools tab reads it: where each span sits on the time axis, what the
// run's requests and calls add up to, and the same broken down by tool and by model. Every figure here is a sum, a share
// or a rank of what the server sent; a figure the trace does not carry stays unknown (null), never 0.
import { matchesFilter } from "./filter";
import { capDollars } from "./format";
import type { Run, RunTrace, RunUsage, TimelineRow, TraceSpan, UsageLine } from "./v2";

export type SpanKind = "all" | "model" | "tool" | "failed";
export type SpanSort = "started" | "duration" | "cost" | "tokens";

const at = (iso: string) => Date.parse(iso);

/** How long a span took, in ms: null for one with no end the trace knows (a model request with no duration), unless
 *  `now` is given and it still runs or waits, when it is its time so far. */
export function spanMs(span: TraceSpan, now?: number): number | null {
  if (span.ended_at) return Math.max(0, at(span.ended_at) - at(span.started_at));
  return now !== undefined && (span.status === "running" || span.status === "waiting") ? Math.max(0, now - at(span.started_at)) : null;
}

/** A length of time as a person reads it: "27 ms", "3.5 s", "1m 02s", "2h 05m". */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** A time since the trace began, as the axis and the table say it: "+0:08.5", "+1:02:07". */
export function offset(ms: number): string {
  const t = Math.max(0, ms);
  if (t >= 3_600_000) {
    const s = Math.floor(t / 1000);
    return `+${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  const tenths = Math.floor(t / 100);
  return `+${Math.floor(tenths / 600)}:${String(Math.floor((tenths % 600) / 10)).padStart(2, "0")}.${tenths % 10}`;
}

/** A model request's input: what it read fresh, read from cache and wrote to cache. */
export const inputTokens = (t: NonNullable<TraceSpan["tokens"]>) => t.input + t.cache_read + t.cache_write;
/** The share of an input that was read from cache, 0 to 1; null for no input. */
export const cacheShare = (t: Pick<NonNullable<TraceSpan["tokens"]>, "input" | "cache_read" | "cache_write">) => {
  const all = t.input + t.cache_read + t.cache_write;
  return all > 0 ? t.cache_read / all : null;
};
/** A share as a whole percent; one too small or too near the whole to round says so ("<1%", "99%"), never 0% or 100%. */
export const percent = (share: number) => (share > 0 && share < 0.005 ? "<1%" : `${share >= 0.995 && share < 1 ? "99" : Math.round(share * 100)}%`);

/** The time the trace covers: from its first span's start to its last span's end (`now` for one still going). */
export function traceWindow(spans: readonly TraceSpan[], now: number): { from: number; to: number; ms: number } {
  if (!spans.length) return { from: now, to: now, ms: 0 };
  let [from, to] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const span of spans) {
    const start = at(span.started_at);
    from = Math.min(from, start);
    to = Math.max(to, start + (spanMs(span, now) ?? 0));
  }
  return { from, to, ms: Math.max(0, to - from) };
}

export type Bar = { span: TraceSpan; left: number; width: number; row: number };
/** Each span's place on its lane, in percent of the window: spans that overlap in time go on rows of their own, the
 *  earliest on the first row that is free. `gap`: the least space between two bars on one row, in percent. */
export function lane(spans: readonly TraceSpan[], window: { from: number; ms: number }, now: number, gap = 0.2): { bars: Bar[]; rows: number } {
  const ends: number[] = [];
  const bars = [...spans].sort((a, b) => at(a.started_at) - at(b.started_at)).map((span) => {
    const left = window.ms > 0 ? ((at(span.started_at) - window.from) / window.ms) * 100 : 0;
    const width = window.ms > 0 ? ((spanMs(span, now) ?? 0) / window.ms) * 100 : 100;
    let row = ends.findIndex((end) => end + gap <= left);
    if (row < 0) row = ends.push(0) - 1;
    ends[row] = left + width;
    return { span, left, width, row };
  });
  return { bars, rows: Math.max(1, ends.length) };
}

/** Something of the run's that was up for a stretch of it and is no call: a computer the run made, or a browser session
 *  it opened (GET /usage's `computer_intervals` and `browser_sessions`). Its time is the provider's to bill, in the run's
 *  cost by line. `from` null: a browser session whose start is not recorded (the server writes a session's start with its
 *  release, so one whose runner died before the release has neither, though its time may still be charged). `to` null:
 *  no end is recorded (a computer still up, a session whose release was never told). `counted`:
 *  the seconds of it in the run's cost (a computer's, what a claim of the run held; a session's, what was charged); null
 *  when not known. `notes`: what else its record says, in words. */
export type Stretch = { key: string; kind: "computer" | "browser"; name: string; about: string | null; from: number | null; to: number | null; counted: number | null; notes: string[] };
const RELEASE_WORDS: Record<string, string> = { tool: "Closed by the agent", idle: "Closed for being idle", relaunch: "Closed to open another", close: "Let go by the run", ended: "Ended by its provider", lost: "Lost", create_failed: "Never opened" };
/** A run's computers and browser sessions as stretches, each kind in the order they started, one with no start recorded
 *  last: it is still one of the run's sessions, with what was charged for it, and has no place on a time axis
 *  (stretchLane leaves it out). An attempt is said only where one was cut and worked again. */
export function stretches(usage: Pick<RunUsage, "computer_intervals" | "browser_sessions"> | null | undefined): { computers: Stretch[]; browsers: Stretch[] } {
  const cut = (of: { attempt: number | null; billable: boolean }) => (of.billable ? [] : [`${of.attempt === null ? "An attempt" : `Attempt ${of.attempt}`}: cut and worked again`]);
  const byStart = (a: Stretch, b: Stretch) => (a.from ?? Number.POSITIVE_INFINITY) - (b.from ?? Number.POSITIVE_INFINITY);
  const computers = (usage?.computer_intervals ?? []).map((c, i): Stretch => {
    const gpus = c.gpu && (c.gpu.count ?? 1) > 0 ? `${c.gpu.count ?? 1} ${c.gpu.type ?? ""} GPU`.replace("  ", " ") : null;
    const size = [c.cpus !== null ? `${c.cpus} vCPU` : null, c.memory_mb !== null ? `${(c.memory_mb / 1024).toLocaleString("en-US", { maximumFractionDigits: 1 })} GB` : null, gpus, c.disk_gb !== null ? `${c.disk_gb} GB disk` : null].filter((part) => part !== null);
    return { key: `c:${i}:${c.provider_id}`, kind: "computer", name: `${c.provider} ${c.kind ?? "computer"}`, about: size.length ? size.join(" · ") : null, from: at(c.started_at), to: c.ended_at ? at(c.ended_at) : null, counted: c.booked_seconds, notes: [...(c.kept ? ["Kept while the run waited for a person"] : []), ...cut(c)] };
  }).sort(byStart);
  const browsers = (usage?.browser_sessions ?? []).map((b, i): Stretch => ({
    key: `b:${i}:${b.tag}`, kind: "browser", name: `${b.provider} browser`, about: b.provider_session_id, from: b.started_at ? at(b.started_at) : null, to: b.started_at && b.ended_at ? at(b.ended_at) : null, counted: b.charged_seconds,
    notes: [...(b.release_reason ? [RELEASE_WORDS[b.release_reason] ?? b.release_reason] : []), ...cut(b)],
  })).sort(byStart);
  return { computers, browsers };
}

export type StretchBar = { stretch: Stretch; left: number; width: number; row: number; before: boolean; after: boolean };
/** Each stretch's place on its lane, in percent of the trace's window, as `lane` places spans. The window is the run's
 *  requests and calls, and a computer is made before the first and may outlast the last: the part outside is not drawn,
 *  and `before` and `after` say there is one. One with no end is drawn to `now`. One with no start is not drawn, nor one
 *  that lies wholly outside the window (a session opened after the last span a long run's trace holds): drawn at the
 *  window's edge it would read as up then. The Breakdown lists every one. */
export function stretchLane(items: readonly Stretch[], window: { from: number; ms: number }, now: number, gap = 0.2): { bars: StretchBar[]; rows: number } {
  const ends: number[] = [];
  const share = (ms: number) => (window.ms > 0 ? ((ms - window.from) / window.ms) * 100 : 0);
  const bars = items.flatMap((stretch): StretchBar[] => {
    if (stretch.from === null) return [];
    const [start, end] = [share(stretch.from), window.ms > 0 ? share(stretch.to ?? Math.max(now, stretch.from)) : 100];
    if (end < 0 || start > 100) return [];
    const left = Math.min(100, Math.max(0, start));
    const width = Math.max(0, Math.min(100, end) - left);
    let row = ends.findIndex((free) => free + gap <= left);
    if (row < 0) row = ends.push(0) - 1;
    ends[row] = left + width;
    return [{ stretch, left, width, row, before: start < 0, after: end > 100 }];
  });
  return { bars, rows: Math.max(1, ends.length) };
}
/** When a stretch started, against what its times are measured from (`anchor`: the trace's first request, or the run's
 *  start for a run with no request): a time since it, or how long before it. */
export const since = (ms: number, anchor = "the first request") => (ms < 0 ? `${duration(-ms)} before ${anchor}` : offset(ms));

const STEPS = [100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000, 28_800_000, 86_400_000];
/** The axis's marks for `ms` of the trace that begin `from` ms into it (0: its start): at most `most`, at a round step,
 *  each with its place in percent of what shows and its label, the time since the trace began (seconds with a decimal
 *  under a second's step, else minutes and seconds, or hours). */
export function ticks(ms: number, most = 8, from = 0): { left: number; label: string }[] {
  if (ms <= 0) return [{ left: 0, label: "0:00" }];
  const step = STEPS.find((s) => ms / s <= most) ?? Math.ceil(ms / most / 86_400_000) * 86_400_000;
  const label = (t: number) => {
    if (step < 1000) return `${(t / 1000).toFixed(1)}s`;
    const s = Math.round(t / 1000);
    return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const out: { left: number; label: string }[] = [];
  for (let t = Math.ceil(from / step) * step; t <= from + ms; t += step) out.push({ left: ((t - from) / ms) * 100, label: label(t) });
  return out;
}

/** The part of the trace's window the table's time axis shows: where it begins and ends, as shares of the window (0 to
 *  1). The whole window is `WHOLE`. */
export type View = { from: number; to: number };
export const WHOLE: View = { from: 0, to: 1 };
/** The least a view shows: a 64th of the window. */
const LEAST = 1 / 64;
const within = (from: number, length: number): View => {
  const len = Math.min(1, Math.max(LEAST, length));
  const start = Math.min(1 - len, Math.max(0, from));
  // The whole window is exactly WHOLE's figures, so "is it zoomed" is one comparison.
  return len >= 1 ? WHOLE : { from: start, to: start + len };
};
/** `view` zoomed by `factor` (2: half as much shows; 0.5: twice as much) about `about`, a share of the window (its own
 *  middle when not given). It stays inside the window and shows no less than a 64th of it. */
export function zoomed(view: View, factor: number, about = (view.from + view.to) / 2): View {
  // The length is held to its limits before it is set about the middle: a zoom at the limit then moves nothing.
  const length = Math.min(1, Math.max(LEAST, (view.to - view.from) / factor));
  return within(about - length / 2, length);
}
/** `view` moved by `by` of its own length: negative for earlier. It stops at the window's edges. */
export const panned = (view: View, by: number): View => within(view.from + (view.to - view.from) * by, view.to - view.from);
/** The view between two shares of the window, in either order: what a drag across the overview picks. */
export const between = (a: number, b: number): View => within(Math.min(a, b), Math.abs(a - b));

/** Where a span sits in the part of the axis that shows, in percent of it. A span that runs past an edge is cut there;
 *  one wholly outside says on which side (`off`), and has no place. */
export function place(span: TraceSpan, window: { from: number; ms: number }, view: View, now: number): { left: number; width: number; off: null } | { off: "before" | "after" } {
  const length = (view.to - view.from) * window.ms;
  if (length <= 0) return { left: 0, width: 100, off: null };
  const from = window.from + view.from * window.ms;
  const start = ((at(span.started_at) - from) / length) * 100;
  const end = start + ((spanMs(span, now) ?? 0) / length) * 100;
  if (end < 0) return { off: "before" };
  if (start > 100) return { off: "after" };
  const left = Math.max(0, start);
  return { left, width: Math.min(100, end) - left, off: null };
}

/** How long a set of spans covers, each moment counted once however many spans hold it. */
function covered(spans: readonly TraceSpan[], now: number): number {
  const ranges = spans.map((span) => [at(span.started_at), at(span.started_at) + (spanMs(span, now) ?? 0)] as const).sort((a, b) => a[0] - b[0]);
  let [total, end] = [0, Number.NEGATIVE_INFINITY];
  for (const [from, to] of ranges) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}

/** A sum of dollars where some may be unknown: what is known, and how many are not. */
export type Spend = { usd: number; unknown: number };
const spend = (values: readonly (number | null)[]): Spend => ({ usd: values.reduce<number>((sum, v) => sum + (v ?? 0), 0), unknown: values.filter((v) => v === null).length });

export type TokenSum = { input: number; cache_read: number; cache_write: number; output: number; reasoning: number };
const tokenSum = (spans: readonly TraceSpan[]): TokenSum => spans.reduce((sum, { tokens: t }) => (t ? {
  input: sum.input + t.input, cache_read: sum.cache_read + t.cache_read, cache_write: sum.cache_write + t.cache_write, output: sum.output + t.output, reasoning: sum.reasoning + (t.reasoning ?? 0),
} : sum), { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0 });

export type TraceTotals = {
  requests: number; calls: number; failed: number;
  /** The requests' tokens, and how many requests reported none. Null when the trace has no request. */
  tokens: TokenSum | null; untold: number;
  /** What the requests cost and what was charged under the calls. `requests` is null when no request has a cost of its
   *  own (a CLI harness's, a workflow's model nodes': the run's cost is its booking's). A workflow's decisions have
   *  theirs: their sum, a decision with no known cost counted unknown, and nothing counted for the model nodes'
   *  requests, which carry none by design. */
  cost: { requests: Spend | null; charges: Spend; charged: number; notMetered: number };
  /** Where the time went: a model answering, a tool running with no model answering, and neither. */
  time: { wall: number; model: number; tools: number; other: number };
};

export function traceTotals(trace: Pick<RunTrace, "spans" | "model_requests">, now: number): TraceTotals {
  const models = trace.spans.filter((s) => s.kind === "model");
  const tools = trace.spans.filter((s) => s.kind === "tool");
  const window = traceWindow(trace.spans, now);
  const [all, model] = [covered(trace.spans, now), covered(models, now)];
  const charged = tools.filter((s) => s.charged);
  return {
    requests: models.length, calls: tools.length, failed: trace.spans.filter((s) => s.status === "failed").length,
    tokens: models.length ? tokenSum(models) : null, untold: models.filter((s) => !s.tokens).length,
    cost: { requests: !models.length ? null : trace.model_requests === "priced" ? spend(models.map((s) => s.usd)) : models.some((s) => s.decision) ? spend(models.filter((s) => s.decision).map((s) => s.usd)) : null, charges: spend(charged.map((s) => s.usd)), charged: charged.length, notMetered: tools.filter((s) => s.not_metered).length },
    time: { wall: window.ms, model, tools: Math.max(0, all - model), other: Math.max(0, window.ms - all) },
  };
}

/** The value `p` (0 to 1) of the way through `sorted` (ascending): the nearest rank. */
export const percentile = (sorted: readonly number[], p: number): number | null => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]! : null);

export type ToolRow = { name: string; calls: number; failed: number; totalMs: number; p50: number | null; p95: number | null; maxMs: number | null; charges: Spend; charged: number; bytes: number };
/** The run's tool calls by tool: how many, how many failed, the time they took together and at the middle, the 95th
 *  percentile and the most, what was charged, and what they returned. The tool that took the most time first. */
export function byTool(spans: readonly TraceSpan[], now: number): ToolRow[] {
  const groups = new Map<string, TraceSpan[]>();
  for (const span of spans) if (span.kind === "tool") groups.set(span.name, [...(groups.get(span.name) ?? []), span]);
  return [...groups].map(([name, group]) => {
    const took = group.map((s) => spanMs(s, now)).filter((ms): ms is number => ms !== null).sort((a, b) => a - b);
    const charged = group.filter((s) => s.charged);
    return {
      name, calls: group.length, failed: group.filter((s) => s.status === "failed").length, totalMs: took.reduce((a, b) => a + b, 0),
      p50: percentile(took, 0.5), p95: percentile(took, 0.95), maxMs: took.at(-1) ?? null,
      charges: spend(charged.map((s) => s.usd)), charged: charged.length, bytes: group.reduce((sum, s) => sum + (s.result_size_bytes ?? 0), 0),
    };
  }).sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls || a.name.localeCompare(b.name));
}

export type ModelRow = { name: string; requests: number; failed: number; tokens: TokenSum; cache: number | null; cost: Spend | null; totalMs: number; p50: number | null; p95: number | null; perSecond: number | null };
/** The run's model requests by model: how many, their tokens and the share read from cache, their cost, the time they
 *  took (together, at the middle and at the 95th percentile), their cost where they have one of their own (`priced`:
 *  every request of the run does; else a workflow's decisions alone, and `cost` is null for a model with none), and how
 *  fast each wrote (output tokens a second, over the requests whose time is known). */
export function byModel(spans: readonly TraceSpan[], priced = true): ModelRow[] {
  const groups = new Map<string, TraceSpan[]>();
  for (const span of spans) if (span.kind === "model") groups.set(span.name, [...(groups.get(span.name) ?? []), span]);
  return [...groups].map(([name, group]) => {
    const tokens = tokenSum(group);
    // The requests that have a cost of their own: all of a priced run's, a workflow's decisions alone.
    const costed = priced ? group : group.filter((s) => s.decision);
    const timed = group.filter((s) => s.tokens && (spanMs(s) ?? 0) > 0);
    const took = group.map((s) => spanMs(s)).filter((ms): ms is number => ms !== null).sort((a, b) => a - b);
    const ms = timed.reduce((sum, s) => sum + spanMs(s)!, 0);
    return {
      name, requests: group.length, failed: group.filter((s) => s.status === "failed").length, tokens, cache: cacheShare(tokens), cost: costed.length ? spend(costed.map((s) => s.usd)) : null,
      totalMs: took.reduce((a, b) => a + b, 0), p50: percentile(took, 0.5), p95: percentile(took, 0.95), perSecond: ms > 0 ? timed.reduce((sum, s) => sum + s.tokens!.output, 0) / (ms / 1000) : null,
    };
  }).sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name));
}

/** Whether a span is one the filter and the words typed keep: by its kind (`failed`: one that failed), and by its name,
 *  its subagent or its arguments holding every word typed. */
export function keeps(span: TraceSpan, kind: SpanKind, query: string): boolean {
  if (kind === "failed" ? span.status !== "failed" : kind !== "all" && span.kind !== kind) return false;
  return matchesFilter(query, span.name, span.agent_label, span.input_preview, span.status);
}

/** `spans` in the table's order: as they started, or the longest, the dearest or the largest first (one with no such
 *  figure last, in the order it started). A request's size is its tokens and a call's is its result's bytes, which no
 *  one order compares: by size, the requests come first, largest first, then the calls, largest first. */
export function ordered(spans: readonly TraceSpan[], sort: SpanSort, now: number): TraceSpan[] {
  const started = [...spans].sort((a, b) => at(a.started_at) - at(b.started_at));
  if (sort === "started") return started;
  const size = (s: TraceSpan): number | null => (s.tokens ? inputTokens(s.tokens) + s.tokens.output : s.kind === "tool" ? s.result_size_bytes : null);
  const figure = (s: TraceSpan): number | null => (sort === "duration" ? spanMs(s, now) : sort === "cost" ? s.usd : size(s));
  // Requests before calls only where the figures are of two kinds (size); else one order for all.
  const group = (s: TraceSpan) => (sort === "tokens" && s.kind === "tool" ? 1 : 0);
  // A stable sort: spans with the same figure, and those with none, keep the order they started in.
  return started.map((span) => ({ span, n: figure(span) })).sort((a, b) => group(a.span) - group(b.span) || (b.n ?? -1) - (a.n ?? -1)).map(({ span }) => span);
}

/** A span's dollars to the ten-thousandth, as a person who tunes a run reads them: "$0", "<$0.0001", "$0.0884", "$1.25". */
export const usd = (n: number) => (n === 0 ? "$0" : n < 0.0001 ? "<$0.0001" : n < 1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

/** Where the run's known cost went: each model's requests, then what was charged under its calls, the largest first.
 *  Null when nothing in the trace has a known cost; a total of $0 when everything it knows the cost of was free. */
export function costSplit(spans: readonly TraceSpan[]): { parts: { name: string; kind: TraceSpan["kind"]; usd: number }[]; total: number } | null {
  const models = new Map<string, number>();
  let [tools, known] = [0, false];
  for (const span of spans) {
    if (span.usd === null) continue;
    known = true;
    if (span.kind === "tool") tools += span.usd;
    else models.set(span.name, (models.get(span.name) ?? 0) + span.usd);
  }
  const parts = [...[...models].map(([name, usd]) => ({ name, kind: "model" as const, usd })).sort((a, b) => b.usd - a.usd), ...(tools > 0 ? [{ name: "Tool charges", kind: "tool" as const, usd: tools }] : [])];
  const total = parts.reduce((all, part) => all + part.usd, 0);
  return known ? { parts, total } : null;
}

/** A computer resource in words, a GPU by its type. */
const RESOURCE_WORDS = { vcpu: "vCPU", memory: "memory", gpu: "GPU", disk: "disk" } as const;

/** A usage line's name: its model; the vendor that charged for a tool; the provider of browser time; the provider and
 *  resource of computer time; or, on a meter a newer server sends that this console does not know, its provider and the
 *  meter's own name. */
export function lineName(line: UsageLine): string {
  if (line.meter === "tokens") return line.model ?? "A model with no name";
  if (line.meter === "tools") return `${line.charged_by ?? "An unnamed vendor"} · tools`;
  if (line.meter === "compute_time") {
    const resource = line.resource === "gpu" && line.gpu_type ? `${line.gpu_type} GPU` : RESOURCE_WORDS[line.resource ?? "vcpu"];
    return `${line.provider ?? "An unnamed provider"} · ${resource}`;
  }
  if (line.meter === "browser_time") return `${line.provider ?? "An unnamed provider"} · browser time`;
  return `${line.provider ?? line.charged_by ?? "An unnamed provider"} · ${String(line.meter).replace(/_/g, " ")}`;
}

/** A usage line's kind in words, as the cost table says it under its name: a meter this console does not know by its
 *  own name. */
export function meterWords(line: Pick<UsageLine, "meter" | "provider">): string {
  if (line.meter === "tokens") return `Tokens${line.provider ? ` · sent to ${line.provider}` : ""}`;
  if (line.meter === "tools") return "Tool charges";
  if (line.meter === "compute_time") return "Computer time";
  if (line.meter === "browser_time") return "Browser time";
  const words = String(line.meter).replace(/_/g, " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** A cost from the run's booking in words, never $0 for what is not known: "$0.0120", "at most $0.0120" (a bound),
 *  "Unknown, $0.0040 known" (some of it known), "Unknown". */
export function bookedWords(cost: Pick<NonNullable<RunUsage["total"]>, "usd" | "so_far_usd" | "upper_bound">): string {
  if (cost.usd !== null) return cost.upper_bound ? `at most ${usd(cost.usd)}` : usd(cost.usd);
  return cost.so_far_usd !== undefined ? `Unknown, ${usd(cost.so_far_usd)} known` : "Unknown";
}

const UNITS = {
  token: ["token", "tokens"],
  call: ["call", "calls"],
  second: ["second", "seconds"],
  vcpu_second: ["vCPU-second", "vCPU-seconds"],
  gib_second: ["GiB-second", "GiB-seconds"],
  gpu_second: ["GPU-second", "GPU-seconds"],
  gb_month: ["GB-month", "GB-months"],
} as const;
/** A usage line's quantity with its unit ("12,400 tokens", "3 calls", "84.5 seconds", "0.000064 GB-months"); null when it
 *  was not measured. A month of disk is a small figure for a run, so it keeps more places. */
export function quantityWords(line: Pick<UsageLine, "quantity" | "unit">, quantity: number | null = line.quantity): string | null {
  if (quantity === null) return null;
  // A unit a newer server sends that this console does not know: by its own name, never a throw that hides the table.
  const unit = String(line.unit).replace(/_/g, " ");
  const [one, many] = (UNITS as Partial<typeof UNITS>)[line.unit] ?? [unit, unit];
  return `${quantity.toLocaleString("en-US", { maximumFractionDigits: line.unit === "gb_month" ? 6 : 1 })} ${quantity === 1 ? one : many}`;
}

/** How a line's dollars were reached, in words. */
export const BASIS_WORDS: Record<UsageLine["basis"], string> = { reported: "Reported", estimate: "Estimate", unpriced: "No price" };

/** What a line's figures leave out, in words: calls of a tool with no price set, requests that reported no tokens. */
export function lineNotes(line: UsageLine): string[] {
  const notes: string[] = [];
  if (line.not_metered_calls) notes.push(`${line.not_metered_calls} call${line.not_metered_calls === 1 ? "" : "s"} not metered: no price is set, so ${line.not_metered_calls === 1 ? "it is" : "they are"} outside the cost`);
  if (line.unmetered_requests) notes.push(`${line.unmetered_requests} request${line.unmetered_requests === 1 ? "" : "s"} reported no tokens`);
  if (line.key_metered_unknown_calls) notes.push(`${line.key_metered_unknown_calls === 1 ? "1 call on the run's key has" : `${line.key_metered_unknown_calls} calls on the run's key have`} no known cost yet; this line's total leaves ${line.key_metered_unknown_calls === 1 ? "it" : "them"} out`);
  if (line.unheld_quantity) notes.push(`${quantityWords(line, line.unheld_quantity)} no claim held: outside the cost`);
  if (line.open_computers) notes.push(`${line.open_computers} computer${line.open_computers === 1 ? "" : "s"} still running when read`);
  return notes;
}

/** Which attempt at its turn a usage line's work was made in, in words: said only on a run whose lines differ by it (one
 *  made in a second attempt, or of requests an attempt sent and never finished). Null on every line of a run whose lines
 *  are all a first attempt's and billable, where there is nothing to tell apart. A line that is not billable is of model
 *  requests its attempt sent and was cut before they answered, which the attempt that took the turn over sent again;
 *  what the cut attempt had finished (its answered requests, its paid calls) was reused, and is on a billable line. */
export function attemptWords(line: Pick<UsageLine, "attempt" | "billable">, lines: readonly Pick<UsageLine, "attempt" | "billable">[]): string | null {
  if (!lines.some((other) => !other.billable || (other.attempt ?? 1) > 1)) return null;
  const nth = line.attempt === null ? "An attempt with no number kept" : `Attempt ${line.attempt}`;
  return line.billable ? nth : `${nth}: requests cut before they answered, sent again`;
}

/** What a run's repeated requests cost: the lines of model requests an attempt sent and never finished (its runner
 *  drained, crashed or lost its lease, or its turn was tried again), which the attempt that took the turn over sent
 *  again. `usd` is the server's own sum (`infra_usd`), null when one such line's cost is not known. `bound`: one of those
 *  lines is a ceiling (a request cut before its usage was known counts at what was held for it), so the sum is one too,
 *  said "at most". `share`, its part of the run's cost: null where either is not one exact figure. Null for a run with
 *  no such line. */
export type Redo = { usd: number | null; bound: boolean; lines: number; of: number; share: number | null };
export function redoOf(usage: Pick<RunUsage, "lines" | "infra_usd" | "total"> | null | undefined): Redo | null {
  const lines = usage?.lines ?? [];
  const cut = lines.filter((line) => !line.billable);
  if (!usage || !cut.length) return null;
  const [usd, total] = [usage.infra_usd, usage.total?.usd ?? null];
  const bound = cut.some((line) => line.upper_bound === true);
  return { usd, bound, lines: cut.length, of: lines.length, share: usd !== null && !bound && total !== null && total > 0 && usage.total?.upper_bound !== true ? Math.min(1, usd / total) : null };
}
/** A run's repeated requests' cost in words: "$0.0312", "at most $0.0312" (a ceiling), "Unknown". */
export const redoWords = (redo: Pick<Redo, "usd" | "bound">) => (redo.usd === null ? "Unknown" : `${redo.bound ? "at most " : ""}${usd(redo.usd)}`);

/** The trace span each of a run's tool calls is, by its call row's id on the Timeline: `t:<conversation>:<call id>`, and
 *  `#2`, `#3` after it for the same id called again in one conversation. A call's id alone does not name it: two
 *  conversations may each make a call of one id, and one may make it twice, and each is a span of its own. The server
 *  names its spans by the same rule over the same rows, in their order (run-trace.ts), so what a row links to is that
 *  call and no other. A row with no call id has no span. */
export function callSpanIds(rows: readonly Pick<TimelineRow, "id" | "kind" | "tool_use_id" | "conversation_id">[]): Map<string, string> {
  const made = new Map<string, number>();
  const ids = new Map<string, string>();
  for (const row of rows) {
    if (row.kind !== "tool_use" || !row.tool_use_id) continue;
    const key = `${row.conversation_id ?? 0}:${row.tool_use_id}`;
    const nth = made.get(key) ?? 0;
    made.set(key, nth + 1);
    ids.set(row.id, nth === 0 ? `t:${key}` : `t:${key}#${nth + 1}`);
  }
  return ids;
}

/** Reads a span's conversation off a trace: the call that started it ("" for the run's own), from the request the span
 *  is or ran under. Null where the trace does not say. The trace says it only where each request is a span of a pi run
 *  (`priced`): a subagent's requests name the call that started it, the run's own name none, and a call is of the
 *  conversation of the request it ran under. A workflow's nodes are conversations the trace does not tell apart. */
function conversationOf(trace: Pick<RunTrace, "spans" | "model_requests">): (s: TraceSpan) => string | null {
  const byId = new Map(trace.spans.map((s) => [s.id, s]));
  return (s) => {
    if (trace.model_requests !== "priced") return null;
    let top: TraceSpan | undefined = s;
    for (let up = 0; top?.kind === "tool" && up < 8; up++) top = top.parent_id ? byId.get(top.parent_id) : undefined;
    return top?.kind === "model" && !top.decision ? top.parent_id ?? "" : null;
  };
}

/** What of a run says it wound down for its spend cap. */
export type BudgetRun = Pick<Run, "stopped_for" | "budget_refused_calls"> & { cost?: Pick<NonNullable<Run["cost"]>, "cap_usd"> | null };
/** A run that wound down for its spend cap, in words: its model was told to wrap up to stay under the cap
 *  (`stopped_for`), or tool calls of it were refused, unrun, for the cap (`budget_refused_calls`, each call once). Null
 *  for a run that did neither. It is said to have stopped short only where a call was refused: a run told to wrap up
 *  with none refused may have done all it was asked, and far under its cap (a small cap has the model told from its
 *  first request), so of that one only the telling is said. The cap is named, as it was set, only for the telling: a
 *  run is told under the cap it has now, while its refused calls count every one since it began, so one refused before
 *  a raise was refused under an earlier cap the run's view no longer says. `bad`: a call was refused, so the run did
 *  less than it was asked; a run only told to wrap up is said plainly, never as something that went wrong. */
export function budgetStop(run: BudgetRun): { title: string; detail: string; bad: boolean } | null {
  const refused = run.budget_refused_calls ?? 0;
  const stopped = run.stopped_for === "budget";
  if (!stopped && refused === 0) return null;
  const cap = typeof run.cost?.cap_usd === "number" ? `its ${capDollars(run.cost.cap_usd)} cap` : "its spend cap";
  const calls = `${refused} tool call${refused === 1 ? " was" : "s were"} refused, unrun, for its budget`;
  const told = `Its model was told to answer soon, to stay under ${cap}`;
  if (!stopped) return { title: `${refused} call${refused === 1 ? "" : "s"} refused for the run's budget`, detail: `${calls}, under the cap it had then.`, bad: true };
  return refused > 0
    ? { title: "The run stopped short for its budget", detail: `${told}, and it answered from what it had. ${calls}.`, bad: true }
    : { title: "The run was told to wrap up for its budget", detail: `${told}. No tool call was refused.`, bad: false };
}

/** One thing about the run worth a look, with the span it is about. */
export type Finding = { id: string; title: string; detail: string; span?: string; bad?: boolean };
/** What stands out in a trace, most pressing first: what failed, the call and the request that took the longest, the
 *  request that cost the most, how much input came from cache, a request that read none of it after its own
 *  conversation wrote the cache, the largest result (it becomes input to every request after it), and time spent
 *  between calls. (Calls repeated with the same arguments are not found: the trace keeps one field of a call's
 *  arguments, not all of them.)
 *  Each is a figure of the trace, never advice. `more.usage`: the run's cost by line, where it was read: what its
 *  repeated requests cost (redoOf) is then said after what failed. `more.run`: the run, where it wound down for its spend cap
 *  (budgetStop): said first, as what its cap did to the run, and as bad only where a call of it was refused. */
export function findings(trace: Pick<RunTrace, "spans" | "model_requests">, now: number, more: { usage?: Pick<RunUsage, "lines" | "infra_usd" | "total"> | null; run?: BudgetRun } = {}): Finding[] {
  const { spans } = trace;
  const totals = traceTotals(trace, now);
  const out: Finding[] = [];
  const budget = more.run ? budgetStop(more.run) : null;
  if (budget) out.push({ id: "budget", title: budget.title, detail: budget.detail, ...(budget.bad ? { bad: true } : {}) });
  const longest = (kind: TraceSpan["kind"]) => spans.filter((s) => s.kind === kind && spanMs(s, now) !== null).sort((a, b) => spanMs(b, now)! - spanMs(a, now)!)[0];
  const ofWall = (ms: number) => (totals.time.wall > 0 ? ` · ${percent(ms / totals.time.wall)} of the run's time` : "");
  const failed = spans.filter((s) => s.status === "failed");
  if (failed.length) {
    const names = [...new Set(failed.map((s) => s.name))];
    out.push({ id: "failed", bad: true, span: failed[0]!.id, title: failed.length === 1 ? `1 call failed: ${failed[0]!.name}` : `${failed.length} calls failed`, detail: failed.length === 1 ? `At ${offset(at(failed[0]!.started_at) - traceWindow(spans, now).from)}.${spans.some((s) => at(s.started_at) > at(failed[0]!.started_at)) ? " The run went on after it." : " Nothing ran after it."}` : names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "") });
  }
  const redo = redoOf(more.usage);
  if (redo) {
    const said = redoWords(redo);
    out.push({ id: "redo", title: redo.usd !== null ? `${said[0]!.toUpperCase()}${said.slice(1)} went on requests sent twice` : "Requests were sent twice, at a cost not known", detail: `${redo.lines} of the run's ${redo.of} cost line${redo.of === 1 ? "" : "s"} ${redo.lines === 1 ? "is" : "are"} of requests an attempt sent and was cut before they answered, which the next attempt sent again${redo.share !== null ? `: ${percent(redo.share)} of the run's cost` : ""}.` });
  }
  const call = longest("tool");
  if (call) out.push({ id: "slowest-call", span: call.id, title: `Slowest call: ${call.name}`, detail: `${duration(spanMs(call, now)!)}${ofWall(spanMs(call, now)!)}${call.status === "waiting" ? " · waiting for a person" : ""}` });
  const request = longest("model");
  if (request) out.push({ id: "slowest-request", span: request.id, title: `Longest request: ${duration(spanMs(request, now)!)}`, detail: `${request.name}${request.tokens ? ` · wrote ${request.tokens.output.toLocaleString("en-US")} tokens` : ""}${ofWall(spanMs(request, now)!)}` });
  const priced = spans.filter((s) => s.kind === "model" && s.usd !== null);
  const dearest = [...priced].sort((a, b) => b.usd! - a.usd!)[0];
  const requestsUsd = priced.reduce((sum, s) => sum + s.usd!, 0);
  if (dearest && priced.length > 1 && dearest.usd! > 0) out.push({ id: "dearest", span: dearest.id, title: `Most expensive request: ${usd(dearest.usd!)}`, detail: `${percent(dearest.usd! / requestsUsd)} of what the requests cost${dearest.tokens ? ` · ${inputTokens(dearest.tokens).toLocaleString("en-US")} tokens in, ${dearest.tokens.output.toLocaleString("en-US")} out` : ""}` });
  const share = totals.tokens ? cacheShare(totals.tokens) : null;
  if (share !== null) {
    const cold = spans.filter((s) => s.kind === "model" && s.tokens && s.tokens.cache_read === 0).length;
    out.push({ id: "cache", title: `${percent(share)} of input was read from cache`, detail: `${totals.tokens!.cache_read.toLocaleString("en-US")} of ${inputTokens(totals.tokens!).toLocaleString("en-US")} input tokens. ${cold === 0 ? "Every request read from cache." : `${cold} of ${totals.requests} request${totals.requests === 1 ? "" : "s"} read nothing from cache.`}` });
  }
  // A request that read nothing from cache after an earlier request of its conversation had written to its model's: its
  // input was sent whole. The first such request. A conversation's first request of a model is never one (nothing was
  // written before it), so neither is a subagent's first, which starts fresh by design. Where the trace does not say
  // which requests are of one conversation (a workflow's nodes), none is said: a guess would name a node's first.
  const conversation = conversationOf(trace);
  const sized = [...spans].filter((s) => s.kind === "model" && s.tokens && conversation(s) !== null).sort((a, b) => at(a.started_at) - at(b.started_at));
  const fresh = sized.find((s, i) => s.tokens!.cache_read === 0 && inputTokens(s.tokens!) > 0 && sized.slice(0, i).some((earlier) => earlier.name === s.name && conversation(earlier) === conversation(s) && earlier.tokens!.cache_write + earlier.tokens!.cache_read > 0));
  if (fresh) out.push({ id: "cache-reset", span: fresh.id, title: `A request read nothing from cache at ${offset(at(fresh.started_at) - traceWindow(spans, now).from)}`, detail: `Earlier requests to ${fresh.name} wrote to the cache. This one sent its whole input fresh: ${inputTokens(fresh.tokens!).toLocaleString("en-US")} tokens.` });
  const largest = spans.filter((s) => s.kind === "tool" && (s.result_size_bytes ?? 0) >= 8 * 1024).sort((a, b) => b.result_size_bytes! - a.result_size_bytes!)[0];
  if (largest) out.push({ id: "largest", span: largest.id, title: `Largest result: ${largest.name}`, detail: `${Math.round(largest.result_size_bytes! / 1024).toLocaleString("en-US")} KB, which is input to every request after it.` });
  if (totals.time.wall > 0 && totals.time.other / totals.time.wall >= 0.25) out.push({ id: "between", title: `${percent(totals.time.other / totals.time.wall)} of the run was between calls`, detail: `${duration(totals.time.other)} with no model answering and no tool running: waiting for a person or its turn, or the harness working.` });
  if (totals.cost.charges.unknown > 0) out.push({ id: "unknown-charges", title: `${totals.cost.charges.unknown} charge${totals.cost.charges.unknown === 1 ? "" : "s"} of an unknown amount`, detail: "The run's cost is unknown until each is priced." });
  return out;
}

/** A span's time in three parts, as a browser's network panel splits a request's: what it waited before it started,
 *  how long it ran, and how long what came next took to start. Each part is a difference of two times the trace
 *  carries; a part with no such two times is null.
 *  - A tool call waited from the answer of the request that called it, and after it the next request of its
 *    conversation started. (Time held for a person's approval is in the wait where the trace knows how long the call
 *    itself ran, and in the call's own time where it does not.)
 *  - A model request waited from the end of the last thing of its conversation before it, and after it its first call
 *    started.
 *  Two of the parts name a span by `parent_id` and are exact. The other two (a call's next request, what a request
 *  waited on) need to know which spans are of one conversation (conversationOf). Where the trace does not say, a
 *  workflow's, those two parts are left out, never guessed. */
export type Timing = { before: { ms: number; since: TraceSpan } | null; ran: number | null; then: { ms: number; until: TraceSpan } | null };
export function timing(span: TraceSpan, trace: Pick<RunTrace, "spans" | "model_requests">, now: number): Timing {
  const { spans } = trace;
  const byId = new Map(spans.map((s) => [s.id, s]));
  const conversation = conversationOf(trace);
  const own = conversation(span);
  const together = (s: TraceSpan) => own !== null && conversation(s) === own;
  const start = at(span.started_at);
  const end = span.ended_at ? at(span.ended_at) : null;
  const ended = (s: TraceSpan) => (s.ended_at ? at(s.ended_at) : null);
  let since: TraceSpan | undefined;
  let until: TraceSpan | undefined;
  if (span.kind === "tool") {
    const parent = span.parent_id ? byId.get(span.parent_id) : undefined;
    since = parent && ended(parent) !== null && ended(parent)! <= start ? parent : undefined;
    if (end !== null) until = spans.filter((s) => s.kind === "model" && s.id !== span.parent_id && together(s) && at(s.started_at) >= end).sort((a, b) => at(a.started_at) - at(b.started_at))[0];
  } else {
    since = spans.filter((s) => s.id !== span.id && together(s) && ended(s) !== null && ended(s)! <= start).sort((a, b) => ended(b)! - ended(a)!)[0];
    if (end !== null) until = spans.filter((s) => s.parent_id === span.id && at(s.started_at) >= end).sort((a, b) => at(a.started_at) - at(b.started_at))[0];
  }
  return {
    before: since ? { ms: start - ended(since)!, since } : null,
    ran: spanMs(span, now),
    then: until && end !== null ? { ms: at(until.started_at) - end, until } : null,
  };
}

/** The figures every run has, so one run reads against another: how soon a model first answered (a request that
 *  failed is no answer) and it first acted, the most
 *  it sent a model at once, how many calls it ran side by side, and its longest pause. Each is read off the trace; one
 *  the trace cannot say is null. `at`: ms since the trace began. */
export type Vitals = {
  firstAnswer: { ms: number; span: TraceSpan } | null;
  firstCall: { ms: number; span: TraceSpan } | null;
  largestInput: { tokens: number; span: TraceSpan; nth: number; of: number } | null;
  atOnce: { calls: number; at: number } | null;
  longestPause: { ms: number; at: number; after: TraceSpan } | null;
};
export function vitals(spans: readonly TraceSpan[], now: number): Vitals {
  const window = traceWindow(spans, now);
  const started = [...spans].sort((a, b) => at(a.started_at) - at(b.started_at));
  const requests = started.filter((s) => s.kind === "model");
  const calls = started.filter((s) => s.kind === "tool");
  // A request that failed or was cut has an end and no answer: the first answer is the first that ended well.
  const answered = requests.filter((s) => s.ended_at && s.status === "ok").sort((a, b) => at(a.ended_at!) - at(b.ended_at!))[0];
  const sized = requests.filter((s) => s.tokens);
  const largest = [...sized].sort((a, b) => inputTokens(b.tokens!) - inputTokens(a.tokens!))[0];
  // Calls side by side: each start adds one and each end takes one, an end before a start at the same moment.
  const edges = calls.flatMap((s) => { const ms = spanMs(s, now); return ms ? [[at(s.started_at), 1], [at(s.started_at) + ms, -1]] as [number, number][] : []; }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let [open, most, mostAt] = [0, 0, 0];
  for (const [when, step] of edges) { open += step; if (open > most) [most, mostAt] = [open, when]; }
  // The longest stretch with nothing going: between the end of everything that had started and the next start.
  let pause: Vitals["longestPause"] = null;
  let last: { end: number; span: TraceSpan } | null = null;
  for (const span of started) {
    const [from, to] = [at(span.started_at), at(span.started_at) + (spanMs(span, now) ?? 0)];
    if (last && from - last.end > (pause?.ms ?? 0)) pause = { ms: from - last.end, at: last.end - window.from, after: last.span };
    if (!last || to > last.end) last = { end: to, span };
  }
  return {
    firstAnswer: answered ? { ms: at(answered.ended_at!) - window.from, span: answered } : null,
    firstCall: calls[0] ? { ms: at(calls[0].started_at) - window.from, span: calls[0] } : null,
    largestInput: largest ? { tokens: inputTokens(largest.tokens!), span: largest, nth: requests.indexOf(largest) + 1, of: requests.length } : null,
    atOnce: most > 0 ? { calls: most, at: mostAt - window.from } : null,
    longestPause: pause,
  };
}

