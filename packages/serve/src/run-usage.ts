import { turnRate, type Rate } from "./turn-rates.js";
import { createHash } from "node:crypto";
import { isUsageFinal, type JournalThrough, type LedgerCharge, type UsageCutLine, type UsageSourceSample, type UsageTurnBoundary } from "./store/usage-snapshots.js";
// A run's cost, line by line (GET /runs/{run_id}/usage): what one run used and what it cost, by the model its requests
// went to, by who charged for its paid tool calls, and by the browser provider whose session time it ran up. For the
// person who runs AgentRun and wants to know what a run cost and whose invoice each part lands on; anyone who accounts
// for runs reads the same lines. A quantity is as it was measured (tokens as reported, seconds unrounded), and its dollars
// are the figures the run's booking already holds, the ones `cost.usd` joins: nothing is priced here.
//
// Nothing is measured again. The lines are the run's booking (runner/metrics.ts bookedSpend) split by what each charge
// was: its model requests and its decisions by the model each was sent on (`tokens`), its paid tool calls by who charged
// for them (`tools`, with the calls that ran unpriced beside them; a decision Parallel answered on its own API is one,
// Parallel's, beside its web tools' calls), and its browser session time by its provider
// (`browser_time`, with the seconds its BROWSER_CHARGED records keep). Each part is read by bookedSpend itself, over the
// run's entries with only that part's requests left in, so a line's figure follows the one rule its sum does; and the
// lines join (costWordsOf) to `total`, which is the run's `cost.usd`: the same booking outside its end-of-run (learning)
// turn, as `cost.tools_usd` reads it (store-view.ts toolsUsdOverStore). That turn is the server's own work for the agent,
// not the run's task, and `cost.usd` leaves it out the same way. A confirmed redirect is read at the runner's price
// on its source. Only its copy on the destination is undone. Until the acknowledgement identifies that copy, the
// destination stays in the bill at its durable figure, but its contribution to the displayed total is unknown.
// A refusal writes no copy. An acknowledgement on the call's own receipt at another amount is booked at that
// amount on the run's cap, and the runner's ledger counts the runner's amount at the run's rate. A line whose
// charge is unknown says so (`usd` null, what is known beside it), and a run the server cannot split says why
// (`reason`) with no lines.
//
// Beside the lines, each computer the run made (`computer_intervals`, store computer_intervals): its provider's own id,
// what it was made with, when it was made and when its provider's delete answered ok (null while none did). Its time is on
// `compute_time` lines (compute-cost.ts), one per provider and resource (vCPU, memory, a GPU type, disk): the quantity is
// every second of each such computer of the run's at its figure (an open one's up to the read), and `usd` is what the
// run's ledger booked for it while a claim held it, so `total` stays the run's `cost.usd`. Time no claim held (a computer
// kept for a follow-up, one deleted after its run, one whose delete failed) is said apart (`unheld_quantity`) and costs
// nothing on the line or in `total`. A resource with no price is `unpriced`, its `usd` null.
//
// Each line is one attempt's (store run_attempts): a claim that was cut (its runner drained, crashed or lost its lease, or
// its turn was tried again) and whose turn another claim worked again made every request and paid call of it again. Its
// lines say so (`billable: false`, its `attempt` beside it), apart from the attempt that finished the turn, and the run's
// `infra_usd` is their sum: the cost of the infrastructure's own redo, not of the run's task. Data only: `total` and
// `cost.usd` still hold every line, billable or not, as the run was charged before. A run whose claims kept no attempt
// (one made before them) reads each line's `attempt` as null. Plan tokens are never billable to the host.
//
// The time of browsers a create race left running that the run never held (charged under browser-cost.ts unheldTag) is
// a `browser_time` line of its own, `absorbed: "create_race"` and not billable: booked on the run's ledger and in `total`
// and `cost.usd`, so the run's cost record is whole, and in `infra_usd`, the infrastructure's to absorb, never billed.
import { LIGHT_JOURNAL } from "./store-reads/journal.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AwaitingCharge, billedToPlan, bookingNumbersValid, rebooked, reportedTurns, RUNNER_RECORDS, STOPPED_RULE, turnCostOf } from "@parcha/agentrun-kernel";
import { operatorDecisions } from "./runner/jev-allowance.js";
import { type ReceiptReports, receiptReports, journalBookings, keptCharges, receiptDigest, reportDigest } from "./runner/runner-ledger.js";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { type BrowserSessionLine, browserSessionsOf } from "./browser-sessions.js";
import { sendCountsOf } from "./browser-sends.js";
import { BROWSER_CHARGED, browserChargeRef, COMPUTE_TOOL, unheldBrowserTag } from "./cap.js";
import { rateOfLimits } from "./run-limits.js";
import { launchOf } from "./handed-values.js";
import { inReflect, reflectRanges } from "./runner/end-of-run.js";
import { journalRecords } from "./runner/journal-reader.js";
import { buildsOutside, outsideSnapshot, readAheadSaid } from "./read-ahead.js";
import { KINDS } from "./runner/journal-kinds.js";
import { PANE_SESSION } from "./runner/pane-session.js";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { pendingToolSteps } from "./paid-calls.js";
import { type BookedSpend, bookedSpend, type CostBasis, costBasisOf, costWordsOf, type CostWords, extraBatchItems, heldForUnpriced, sessionConversations, usageParts } from "./runner/metrics.js";
import { unbookedCli } from "./store-reads/cap.js";
import { booksDecisions, chargedByParallel, decisionsOverStore, PARALLEL_CHARGER, receiptIdOf } from "./store-reads/decisions.js";
import { MODEL_PROVIDER } from "./model.js";
import { hostLoginModel } from "./model-access.js";
import { routedGeminiId } from "./provider.js";
import { modelChargedBy, servedProviderOfHost } from "./model-charger.js";
import { absorbedProviders, ownMcpChargers, platformAbsorbed } from "./absorbed.js";
import type { RunLaunch } from "./run-launch.js";
import { ApiError } from "./errors.js";
import { redacted } from "./key-refusal.js";
import type { OwnNames } from "./own-names.js";
import { CUT_RETRY_MS, handedUnreadable, runCutValues } from "./run-cut.js";
import { notReadyMessage, type SignInReader, WITHHELD_SIGN_IN } from "./run-view.js";
import { type ComputerIntervalRow, FINAL_STATES, type RunAttemptRow, type Store } from "./store/index.js";
import { COMPUTE_UNITS, type ComputeResource, type ComputeUnit, computeStretchOf, computeTag, resourcesOf, unmetered } from "./compute-cost.js";
import { type EntryLike, TOOL_UNMETERED } from "./timeline/index.js";

/** The meters a run's lines are on: the contract's `tokens` and `browser_time`, and this server's `tools` and
 *  `compute_time`. */
export type UsageMeter = "tokens" | "tools" | "browser_time" | "compute_time";

/** One line of a run's cost: one model, one charger or one browser provider on a meter. Which it is: `model` and
 *  `provider` on `tokens` (the model the requests were sent on; the provider they went to, named only when the server
 *  sent them there itself, null behind a gateway, whose upstream the server does not know) and `charged_by` beside them
 *  (whose money the requests drew, model-charger.ts modelChargedBy: the deployment the gateway said served them, else
 *  the provider the server sent them to, else the model's primary provider, marked `charged_by_fallback`; a line per
 *  charger), `charged_by` on `tools` (who charged for the calls) and `provider` beside it (the same name: the vendor that charges for a call is its provider),
 *  `provider` on `browser_time`; every other one null, and null where the record names none, never "". `quantity` in `unit`: tokens
 *  (input, cache read, cache write and output, as each request reported them), charges booked (one per paid call), or
 *  seconds of browser session time on this server's clock, unrounded; null when none was measured. `usd` and its words
 *  are the cost block's (CostWords): null when a charge is unknown, with `so_far_usd` and `unpriced` beside it;
 *  `upper_bound` when a cut request counts at its hold. Not the contract's UsageLine (GET /usage's, a sum over many
 *  runs by group): a line of one run. */
export type RunUsageLine = {
  meter: UsageMeter;
  /** Only on model requests paid by a subscription. The host owes nothing for these tokens. */
  billing?: "plan";
  model: string | null;
  provider: string | null;
  charged_by: string | null;
  /** On `tokens`: `charged_by` is the model's primary provider, the requests' responses naming no deployment that
   *  served them (model-charger.ts modelChargedBy). Absent when it is the deployment's, or the server's own route's. */
  charged_by_fallback?: true;
  quantity: number | null;
  unit: "token" | "call" | "second" | ComputeUnit;
  basis: CostBasis;
  /** The attempt at its turn the line's requests were made in (1 the first, 2 its first redo, …); null for a run whose
   *  claims kept no attempt. */
  attempt: number | null;
  /** False for a cut request another attempt repeated, an absorbed line (`absorbed`) or plan tokens.
   *  Only the first two can contribute to the run's infrastructure cost (`infra_usd`). */
  billable: boolean;
  /** Why the line's cost is the infrastructure's own, absorbed and never billed, though booked on the run's ledger and in
   *  `total`: `create_race`, on `browser_time`, the time of browsers a create race left running that the run never held
   *  (released at its let-go, or by a release by a session's tag beside its own); `cut_unpriced`, on `tools`, the paid
   *  calls of an ended run with no figure (unpricedPaidCalls). Absent on every other line. */
  absorbed?: Absorbed;
  /** On a `cut_unpriced` line: what the run's cap held for its calls, the sum of their holds. On a `tokens` line whose cost
   *  is unknown (`runusage/13`): what the cap counts for the requests its `unpriced` counts (heldForUnpriced). Null when
   *  one was held at none (a run with no cap, or a CLI's requests that went past its proxy). Shown beside the line, never its cost: a hold is no charge. */
  held_usd?: number | null;
  /** On `tools`: its charges were sent on the run's own model key (a fal job through the model gateway, fal-gateway.ts),
   *  whose gateway bills that key for them beside its model requests: booked on the run's ledger and in `total` and
   *  `cost.usd`, left out of `cost.tools_usd`, on a line of its own beside the same charger's other calls. A caller that
   *  bills the key's spend at its gateway has billed them already. Absent on every other line. */
  on_model_key?: true;
  /** On `compute_time`: the resource (vcpu, memory, gpu, disk), a GPU's type, the part of `quantity` no claim held (in
   *  no cost), and how many of its computers are still open, their time counted up to `measured_to`. */
  resource?: ComputeResource;
  gpu_type?: string | null;
  unheld_quantity?: number | null;
  open_computers?: number;
  measured_to?: string;
  requests?: number;
  tokens?: { input: number; output: number; cache_read: number; cache_write: number };
  unmetered_requests?: number;
  /** On `tokens`: of `requests`, those our side stopped part way (a person's cancel or stop, the run's cap) and the sum of
   *  their figures, in `usd`: each what streamed (its input, its output so far) at its price, or its hold. A provider
   *  bills a request it was streaming when the stop cut it, and a meter may keep no usage for it. Absent with none. */
  stopped_requests?: number;
  stopped_usd?: number;
  /** On `tokens`: of the `stopped_requests`' input, the tokens counted as read from the provider's cache: as an answer
   *  reported before its stop, else as the provider was expected to read. A count, never a price. Absent with none. */
  stopped_cached_tokens?: number;
  not_metered_calls?: number;
} & CostWords;

/** Why a line's cost is absorbed (RunUsageLine.absorbed). */
export type Absorbed = "create_race" | "cut_unpriced";

/** The paid tool calls of a run (its paid-tools session's turns, by `<conversation>:<turn>`) that have no figure: no
 *  booking (its claim was lost, or the run ended, while the call was out), or one with no known cost (cut, or settled
 *  with none: monid said no cost, a fal job's answer was cut, an MCP meter's job charge is unknown), and no provider
 *  charge since (a receipt's amendment, folded in by reportedTurns). At end these are absorbed (`cut_unpriced`),
 *  except that live usage keeps unresolved reports (collected into `pendingReports`) open. A hold alone is never a
 *  charge. A computer's or a browser's time (booked at its figure when owed) and a charge sent on
 *  the run's own model key (billed by its gateway with the key's model requests) are never among them. */
export function unpricedPaidCalls(entries: readonly EntryLike[], pendingReports?: Set<string>): Set<string> {
  const paid = entries.find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown } | undefined)?.key === TOOL_SESSION)?.data as { conversation?: unknown } | undefined;
  const paidConv = Number(paid?.conversation ?? Number.NaN);
  const turnOf = (e: EntryLike) => `${String(e.conversationId)}:${String((e.data as { turn?: unknown } | undefined)?.turn)}`;
  const calls = new Set<string>();
  const keyed = new Set<string>();
  const booked = new Map<string, Record<string, unknown>>();
  for (const e of entries) {
    if (Number(e.conversationId) !== paidConv || typeof (e.data as { turn?: unknown } | undefined)?.turn !== "number") continue;
    const d = (e.data ?? {}) as Record<string, unknown>;
    // A keyed tool step has its own finality guard (hasUnsettledTools).
    // Its key is already durable on runner.pending before the first turn.
    if (pendingReports && (e.kind === "runner.pending" || e.kind === RUNNER_RECORDS.turn)) {
      const key = (d.awaitingCharge as { key?: unknown } | undefined)?.key;
      if (typeof key === "string" && key.startsWith("tool-booking:")) keyed.add(turnOf(e));
    }
    if (e.kind === RUNNER_RECORDS.request && d.tool !== COMPUTE_TOOL && d.tool !== "browser" && d.on_model_key !== true) calls.add(turnOf(e));
    // Its first booking, as every reader of the session reads it (a second one of the same turn counts nothing).
    else if (e.kind === RUNNER_RECORDS.turn && !booked.has(turnOf(e))) booked.set(turnOf(e), d);
  }
  const out = new Set<string>();
  for (const call of calls) {
    const d = booked.get(call);
    if (d === undefined) out.add(call);
    else if (d.givenBack !== true && d.unsent !== true && turnCostOf(d).usd === null) out.add(call);
    if (pendingReports && out.has(call) && !keyed.has(call)) pendingReports.add(call);
  }
  return out;
}

/** Why a run has no lines: `running`, it is at work and its booking still moves; `not_booked`, its figure is not its
 *  booking's (an imported run's, a native or SDK run's harness's own). A learning run a follow-up opened again has lines:
 *  its job's and its follow-ups' together, up to its latest end. So does a CLI run whose model requests went past its
 *  proxy (unbookedModelLine): its paid calls and computers were booked here, and only its model's line is unknown. */
export type UsageReason = "running" | "not_booked";

export type RunUsage = {
  run_id: string;
  /** When the run ended: the moment its lines cover. Null while it is at work. A follow-up opens an ended run again
   *  (store/sqlite/run-patch.ts REOPEN_SET clears it), and its next end is a later one: a reader that keeps it beside the
   *  lines knows from a later read whether the run moved since. */
  ended_at: string | null;
  currency: "USD";
  /** The lines joined by the one rule (costWordsOf): the run's `cost.usd`, with what is known of it when it is unknown
   *  (`so_far_usd`, `unpriced`) and `upper_bound` when it is a bound. Null with no lines. */
  total: CostWords | null;
  lines: RunUsageLine[] | null;
  /** One record per browser session the run opened (browser-sessions.ts), for matching `browser_time` to the provider's
   *  own records by its session id; null exactly when `lines` is. */
  browser_sessions: RunBrowserSession[] | null;
  /** The run's browser sends (browser-sends.ts): `count` made, `refused` past the operator's limits and never made, as its
   *  journal records them. Null exactly when `lines` is. */
  browser_sends: { count: number; refused: number } | null;
  /** One record per computer the run made (computerIntervalsOf), by when each was made; null exactly when `lines` is.
   *  Computer time is not priced: its cost is in no line and not in `total`. */
  computer_intervals: ComputerIntervalLine[] | null;
  /** The sum of the lines that are not billable (`billable: false`): what the infrastructure's redo of cut attempts and
   *  its absorbed lines (`absorbed`) cost. 0 for a run with neither; null with no lines, and when one such line's cost is unknown. Inside
   *  `total`, never beside it. */
  infra_usd: number | null;
  reason: UsageReason | null;
};

/** One computer the run made through its provider (a sandbox, a desktop, a phone), as GET /runs/{run_id}/usage serves
 *  it: the provider (this server's id for it) and the provider's own id for the computer, its kind, what it was made with
 *  (its provider's own figures where it gave them, else what its create asked; null where neither says), when it was made,
 *  when its provider's delete answered ok (`ended_at`, null while none did: still running, or its delete failed or was
 *  never asked), whether the run's park kept it past its claim, and how much of its time a claim of the run booked
 *  (`booked_seconds`; the rest is time no claim held). */
export type ComputerIntervalLine = {
  provider: string;
  provider_id: string;
  kind: string | null;
  gpu: { type: string | null; count: number | null } | null;
  cpus: number | null;
  memory_mb: number | null;
  disk_gb: number | null;
  started_at: string;
  ended_at: string | null;
  kept: boolean;
  booked_seconds: number;
  /** The attempt whose claim made the computer, and whether that attempt is billable (RunUsageLine). */
  attempt: number | null;
  billable: boolean;
};

/** The run's computer rows as served (ComputerIntervalLine), in the order the store reads them (by when each was made). */
export function computerIntervalsOf(rows: readonly ComputerIntervalRow[], attempts: readonly RunAttemptRow[] = []): ComputerIntervalLine[] {
  const tags = attemptTags(attempts);
  return rows.map((row) => ({
    provider: row.provider,
    provider_id: row.providerId,
    kind: row.kind,
    gpu: row.gpuType === null && row.gpuCount === null ? null : { type: row.gpuType, count: row.gpuCount },
    cpus: row.cpus,
    memory_mb: row.memoryMb,
    disk_gb: row.diskGb,
    started_at: new Date(row.startedAt).toISOString(),
    ended_at: row.endedAt === null ? null : new Date(row.endedAt).toISOString(),
    kept: row.kept,
    booked_seconds: row.bookedMs / 1000,
    ...tags.atTime(row.startedAt),
  }));
}

/** Which attempt a part of a run's usage was made in, and whether it is billable. */
export type AttemptTag = { attempt: number | null; billable: boolean; turnId?: string };
const NO_ATTEMPT: AttemptTag = { attempt: null, billable: true };

/** A run's attempts (`rows`, by epoch) as tags: the attempt a journal entry was written in (the last claim whose first
 *  entry id is at or below the entry's), and the one a time falls in (the last claim made at or before it, on the
 *  store's clock: a computer is made a moment after its claim). `spans` splits a stretch of time across the claims whose
 *  windows it falls in (each claim's window runs from its claim to the next claim's). Every part is billable: a claim
 *  that takes over a cut turn resumes from what the cut one saved (its answered requests, its finished calls), so that
 *  work is the task's, done once. `redoneAt` is the one exception: the attempt an entry was written in, billable unless
 *  another claim worked its turn again after it (the same turn, one attempt more), for a model request that attempt sent
 *  and never finished (usageLinesOf), which the claim after it sends again. With no rows (a run from before
 *  them), every part is NO_ATTEMPT: attempt null, billable. A part before the first row is NO_ATTEMPT too, unless that
 *  row is the run's first claim (taken from queued): then nothing came before it, and a part read a moment early (a
 *  runner's clock behind the store's) is that claim's. A run that took its first row after the change that writes them
 *  (an older run's follow-up) never counts what it did before as any attempt's. */
export function attemptTags(rows: readonly RunAttemptRow[], boundaries?: readonly UsageTurnBoundary[]): { atEntry(id: unknown): AttemptTag; redoneAt(id: unknown): AttemptTag; atTime(ms: number): AttemptTag; spans(from: number, to: number): { at: AttemptTag; ms: number }[] } {
  const sorted = [...rows].sort((a, b) => a.epoch - b.epoch);
  const tagOf = (row: RunAttemptRow | undefined): AttemptTag => {
    if (!row) return NO_ATTEMPT;
    const turnId = boundaries?.findLast(boundary => boundary.afterEpoch < row.epoch)?.turnId;
    return { attempt: row.attempt, billable: true, ...(turnId ? { turnId } : {}) };
  };
  // The latest epoch that worked each turn at each attempt: a row is redone when its turn's next attempt came after it.
  const latest = new Map<string, number>();
  for (const row of sorted) latest.set(`${row.turn}:${row.attempt}`, row.epoch);
  const redoneOf = (row: RunAttemptRow | undefined): AttemptTag =>
    row === undefined ? NO_ATTEMPT : { ...tagOf(row), billable: !((latest.get(`${row.turn}:${row.attempt + 1}`) ?? Number.NEGATIVE_INFINITY) > row.epoch) };
  const last = lastAtOrBelow(sorted, (row) => row.journalFrom);
  const lastClaimed = lastAtOrBelow(sorted, (row) => row.claimedAt);
  const before = sorted[0]?.from === "queued" ? sorted[0] : undefined;
  const entryRow = (id: unknown): RunAttemptRow | undefined => {
    const n = Number(id);
    return Number.isFinite(n) ? last(n) ?? before : sorted.at(-1);
  };
  return {
    atEntry: (id) => tagOf(entryRow(id)),
    redoneAt: (id) => redoneOf(entryRow(id)),
    atTime: (ms) => tagOf(lastClaimed(ms) ?? before),
    spans: (from, to) => {
      if (!(to > from)) return [{ at: tagOf(lastClaimed(from) ?? before), ms: 0 }];
      const out: { at: AttemptTag; ms: number }[] = [];
      // The edges of each claim's window, the first one's reaching back to `from` when it is the run's first claim.
      const edges = sorted.map((row, i) => ({ row, start: i === 0 && before ? Number.NEGATIVE_INFINITY : row.claimedAt, end: sorted[i + 1]?.claimedAt ?? Number.POSITIVE_INFINITY }));
      const firstStart = edges[0]?.start ?? Number.POSITIVE_INFINITY;
      if (from < firstStart) out.push({ at: NO_ATTEMPT, ms: Math.min(to, firstStart) - from });
      for (const edge of edges) {
        const ms = Math.min(to, edge.end) - Math.max(from, edge.start);
        if (ms > 0) out.push({ at: tagOf(edge.row), ms });
      }
      return out;
    },
  };
}
const attemptKey = (at: AttemptTag) => `${at.turnId ?? ""}:${at.attempt ?? ""}:${at.billable ? 1 : 0}`;

/** Over `rows` (in their order), the last row whose `value` is at or below `n`, as `rows.filter((row) => value(row) <= n).at(-1)`
 *  finds it, in log time: a run read once per entry would otherwise read every claim for each. `low[i]` is the least value
 *  at or after row i (NaN where none is a number), which only grows with i, so the rows it finds at or below `n` are a
 *  prefix, and the last of them is the row whose own value it is. */
function lastAtOrBelow<T>(rows: readonly T[], value: (row: T) => number): (n: number) => T | undefined {
  const low = new Array<number>(rows.length);
  let least = Number.NaN;
  for (let i = rows.length - 1; i >= 0; i--) {
    const own = value(rows[i]!);
    if (!Number.isNaN(own) && !(least <= own)) least = own;
    low[i] = least;
  }
  return (n) => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (low[mid]! <= n) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? undefined : rows[lo - 1];
  };
}

const claimOf = (attempts: readonly RunAttemptRow[]) =>
  lastAtOrBelow(attempts.toSorted((a, b) => a.epoch - b.epoch), row => row.journalFrom);

// A completed booking takes precedence, and each priced host tag covers at most one pending turn.
function rankedTurns(entries: readonly EntryLike[], pending: Set<string>, claimAt: ReturnType<typeof claimOf>,
    decisions: NonNullable<Awaited<ReturnType<typeof operatorDecisions>>>) {
  const paid = sessionConversations(entries).get(TOOL_SESSION);
  const pricedRanks = new Map<number, Map<string, string | undefined>>();
  for (const e of entries) {
    if (e.kind !== RUNNER_RECORDS.request || Number(e.conversationId) !== paid) continue;
    const d = e.data as { charged_by?: string; tag?: string; turn?: number } | undefined;
    if (d?.charged_by !== "typesafe" || typeof d.tag !== "string") continue;
    const epoch = claimAt(Number(e.id))?.epoch;
    if (epoch === undefined) continue;
    const operator = decisions[epoch];
    if (!operator?.pricedRanks) continue;
    let ranks = pricedRanks.get(epoch);
    if (!ranks) pricedRanks.set(epoch, ranks = new Map(operator.pricedRanks.map(tag => [tag, undefined])));
    const turn = String(e.conversationId) + ":" + d.turn;
    if (!pending.has(turn)) ranks.delete(d.tag);
    else if (ranks.has(d.tag) && !ranks.get(d.tag)) ranks.set(d.tag, turn);
  }
  const covered = new Map<string, number | undefined>();
  for (const [epoch, ranks] of pricedRanks) for (const [tag, turn] of ranks) {
    if (turn) covered.set(turn, decisions[epoch]!.rankUsd?.[tag]);
  }
  return covered;
}

// Price the journal copy before applying the same payer rule to interrupted and completed rankings.
// Read every claim's attempts: a retried request is non-billable only beside its later attempt, held or not.
// One operator-aware pass sums the lines no customer pays for (absorbed, retried, or settled by the operator
// as not billable), each line once. `leaving`: a kind of absorbed line left out of that sum.
export async function paidForCost(store: Store, runId: string, entries: EntryLike[], launch?: RunLaunch,
    { raw = entries, ended = true, leaving, attempts: given }: { raw?: EntryLike[]; ended?: boolean; leaving?: Absorbed; attempts?: readonly RunAttemptRow[] } = {}) {
  const operator = await operatorDecisions(store, runId);
  const attempts = given ?? (store.runAttempts ? await store.runAttempts.forRun(runId) : []);
  const priceOf = (journal: EntryLike[]) => {
    const pending = new Set<string>();
    if (ended && launch?.features?.live_usage_v1) unpricedPaidCalls(journal, pending);
    return { pending, priced: priceRanks(journal, pending, attempts, operator) };
  };
  let receipts: Map<string, DecisionReceiptLike> | undefined;
  const linesOf = async (priced: EntryLike[], absorbedTurns?: Set<string>) => {
    receipts ??= operator && booksDecisions(priced) ? new Map((await decisionsOverStore(store, runId, BACKGROUND_CONTEXT, LIGHT_JOURNAL))
      .map(receipt => [receiptIdOf(receipt), receipt])) : new Map();
    return usageLinesOf(priced, launch, receipts, undefined, attempts, priced, { ended, operator, absorbedTurns }).lines;
  };
  const paid = priceOf(entries);
  const absorbedTurns = new Set<string>();
  // The raw journal owns the sum. A single attempt with nothing absorbed and no operator has no such line.
  const basis = raw === entries ? paid.priced : priceOf(raw).priced;
  const lines = !operator && attempts.length < 2 && !holdsAbsorbed(basis, ended) ? []
    : await linesOf(basis, basis === paid.priced ? absorbedTurns : undefined);
  if (operator && basis !== paid.priced) await linesOf(paid.priced, absorbedTurns);
  const absorbed_usd = infraUsdOf(lines.filter(line => leaving === undefined || line.absorbed !== leaving));
  const billable = !ended || paid.pending.size ? undefined : withoutAbsorbed(paid.priced, true, undefined, absorbedTurns);
  return { billable, absorbed_usd, lines, priced: paid.priced };
}

function priceRanks(entries: EntryLike[], pending: Set<string>, attempts: readonly RunAttemptRow[],
    decisions: Awaited<ReturnType<typeof operatorDecisions>>) {
  if (!pending.size) return entries;
  if (!decisions) return entries;
  const ranks = rankedTurns(entries, pending, claimOf(attempts), decisions);
  const priced: EntryLike[] = [];
  for (const entry of entries) {
    const turn = (entry.data as { turn?: number } | undefined)?.turn;
    const key = String(entry.conversationId) + ":" + turn;
    const usd = ranks.get(key);
    if (usd === undefined || entry.kind !== RUNNER_RECORDS.turn) priced.push(entry);
    if (usd !== undefined && entry.kind === RUNNER_RECORDS.request) {
      priced.push({ ...entry, kind: RUNNER_RECORDS.turn, data: { turn, usd } });
      pending.delete(key);
    }
  }
  return priced;
}

export type OperatorOverlap = { rankTags: Map<number, Set<string>>; pending: Set<RunUsageLine> };
type Group = { meter: UsageMeter; billing?: "plan"; name: string | null; provider?: string | null; chargedBy?: { provider: string; fallback: boolean }; tag?: string | null; at: AttemptTag; pendingReport?: true; absorbed?: Absorbed; onModelKey?: true };

/** A workflow decision's receipt as the lines read it (store-reads/decisions.ts): by its `decision_id`, which its
 *  request's booking names (`decision:<id>`), the model and provider that answered it, and how its cost was reached. */
export type DecisionReceiptLike = { model?: unknown; provider?: unknown; cost_basis?: unknown; usage?: unknown };

/** Two bookings as one: their requests, tokens and figures summed; their cost parts kept for the join. */
function joined(parts: readonly BookedSpend[]): { parts: BookedSpend[]; requests: number; unmetered: number; tokens: BookedSpend["tokens"]; priced: BookedSpend["priced"]; stopped: { requests: number; usd: number; cachedTokens: number } } {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const priced = { reported: 0, estimated: 0 };
  const stopped = { requests: 0, usd: 0, cachedTokens: 0 };
  let requests = 0;
  let unmetered = 0;
  for (const part of parts) {
    requests += part.requests;
    unmetered += part.unmetered;
    stopped.requests += part.stopped?.requests ?? 0;
    stopped.usd += part.stopped?.usd ?? 0;
    stopped.cachedTokens += part.stopped?.cachedTokens ?? 0;
    priced.reported += part.priced.reported;
    priced.estimated += part.priced.estimated;
    for (const key of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[key] += part.tokens[key];
  }
  return { parts: [...parts], requests, unmetered, tokens, priced, stopped };
}

const ORDER: Record<UsageMeter, number> = { tokens: 0, tools: 1, browser_time: 2, compute_time: 3 };
const named = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** The provider a run's model requests on `model` went to, where this server sent them there itself: the run's own
 *  model's provider (its launch's), on a direct route. The launch's model is booked under its own id, or under the id
 *  the route sends it on where that differs (agy's Gemini wire: gemini-4-neon for OpenRouter's google/gemini-4-neon,
 *  provider.ts routedGeminiId), never under a mere last segment. Null behind a gateway, whose upstream the server does
 *  not know, and for any other model (a workflow decision's), whose route the booking does not keep. */
function upstreamOf(model: string | null, launch: Pick<RunLaunch, "model"> | undefined): string | null {
  const pinned = launch?.model;
  if (!pinned || !model || pinned.provider === MODEL_PROVIDER) return null;
  return model === pinned.modelId || model === `${pinned.provider}/${pinned.modelId}` || model === routedGeminiId(pinned) ? pinned.provider : null;
}

/** The provider a request on `model` went to where a plan paid for it: as upstreamOf, over the model the run's login ran.
 *  A run that moved to a model key (model-access-move.ts) has the key's route in its launch, so the login's is read back:
 *  the lines of the login's turns, and the ids a host settles them by, stay as they were. */
const planUpstreamOf = (model: string | null, launch: Pick<RunLaunch, "model" | "modelAccessMoved"> | undefined): string | null =>
  upstreamOf(model, launch?.modelAccessMoved ? { model: hostLoginModel(launch.model, MODEL_PROVIDER) } : launch);

/** Whose money a run's own model request on `model` drew (model-charger.ts modelChargedBy): the deployment its gateway
 *  said served it (`servedHost`, kept on its booking), else the provider this server sent it to (`upstream`, on a direct
 *  route), else the model's primary provider, a fallback; behind the run's gateway its id is the gateway's. None for a
 *  model no provider's money pays. */
function chargedByOf(model: string | null, upstream: string | null, servedHost: unknown, launch: Pick<RunLaunch, "model"> | undefined): Group["chargedBy"] {
  const gateway = launch?.model?.provider === MODEL_PROVIDER;
  const routed = upstream ? `${upstream}/${launch!.model!.modelId}` : model && gateway && !model.startsWith(`${MODEL_PROVIDER}/`) ? `${MODEL_PROVIDER}/${model}` : (model ?? "");
  const { provider, fallback } = modelChargedBy(routed, typeof servedHost === "string" ? servedHost : undefined);
  return provider === undefined ? undefined : { provider, fallback };
}

/** A run's lines from its journal `entries` (every conversation, in log order), its end-of-run turns already left out:
 *  its model requests and decisions by model (`tokens`), its paid calls by who charged (`tools`), its browser time by
 *  provider (`browser_time`); and their join, `total`. A meter with nothing booked has no line. `launch` names the
 *  run's own model's provider; `receipts`, a workflow's decisions by id, the model and provider each was answered on
 *  (its booking names the decision alone), which this server called itself. */
export function usageLinesOf(entries: readonly EntryLike[], launch?: Pick<RunLaunch, "model" | "features" | "modelAccessMoved">, receipts: ReadonlyMap<string, DecisionReceiptLike> = new Map(), computers: { readonly rows: readonly ComputerIntervalRow[]; readonly at: number; readonly bookedOnly?: boolean } = { rows: [], at: 0 }, attempts: readonly RunAttemptRow[] = [], all: readonly EntryLike[] = entries, options: { readonly ended?: boolean; readonly uncheckedReceipts?: boolean; readonly pendingRedirects?: ReceiptReports["pendingRedirects"]; readonly boundaries?: readonly UsageTurnBoundary[]; ledgerCharges?: LedgerCharge[]; prefixes?: JournalPrefixes; unknowns?: Map<RunUsageLine, string[]>; overlap?: OperatorOverlap; absorbedTurns?: Set<string>; operator?: Awaited<ReturnType<typeof operatorDecisions>> } = {}): { lines: RunUsageLine[]; total: CostWords } {
  // A recovered zero amendment on a keyed cut releases its hold. Count
  // neither a charge nor an extra tool invocation for that unused turn.
  entries = entries.map(e => {
    if (e.kind !== RUNNER_RECORDS.turn) return e;
    const d = e.data as { usd?: number; awaitingCharge?: { key?: string } } | undefined;
    return d?.usd === 0 && typeof d.awaitingCharge?.key === "string" && d.awaitingCharge.key.startsWith("tool-booking:")
      ? { ...e, data: { ...d, givenBack: true } } : e;
  });
  const conversation = (key: string) => entries.find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown } | undefined)?.key === key)?.data as { conversation?: unknown } | undefined;
  const paidConv = Number(conversation(TOOL_SESSION)?.conversation ?? Number.NaN);
  const conv = (e: EntryLike) => Number(e.conversationId);
  const turnOf = (e: EntryLike) => `${String(e.conversationId)}:${String((e.data as { turn?: unknown } | undefined)?.turn)}`;
  // A line is one meter, one name and, on `tokens`, one route: a model reached two ways (the run's own requests behind a
  // gateway, a decision on its provider) is two lines, never one labelled with either's provider.
  // A model's requests charged to two providers (two deployments served them) are a line each.
  const keyOf = (group: Group) => `${group.meter}\u0000${group.name ?? ""}\u0000${group.provider ?? ""}\u0000${group.chargedBy ? `${group.chargedBy.provider}${group.chargedBy.fallback ? "?" : ""}` : ""}\u0000${group.tag ?? ""}\u0000${attemptKey(group.at)}\u0000${group.pendingReport ? "pending" : group.absorbed ?? ""}\u0000${group.onModelKey ? "key" : group.billing ?? ""}`;
  // A browser a create race left running that the run never held (its charge's tag, browser-cost.ts unheldTag): its time
  // is on a line of its own, booked and in `total`, and not billable (absorbed).
  const browserGroup = (name: string | null, tag: unknown, at: AttemptTag): Group => (unheldBrowserTag(tag) ? { meter: "browser_time", name, at: { ...at, billable: false }, absorbed: "create_race" } : { meter: "browser_time", name, at });
  // Live usage keeps pending reports apart from both priced calls and
  // absorbed cuts. A null provider amount on that line prevents finality.
  const pendingReports = launch?.features?.live_usage_v1 ? new Set<string>() : undefined;
  const unpriced = options.ended ? unpricedPaidCalls(entries, pendingReports) : new Set<string>();
  const heldOf = new Map<string, unknown>();
  // Each booked request's attempt: the claim that wrote its first record (its hold, or its booking), never a later
  // claim's settling of it.
  const tags = attemptTags(attempts, options.boundaries);
  const measuredComputeAttempt = measuredComputeAttempts(computers.rows, tags.spans);
  // A browser charge is the attempt's whose claim wrote it on the root (BROWSER_CHARGED), even when its booking landed
  // under a later claim (browser-cost.ts bookRootCharges books one its process lost): the booking names it by its ref
  // (browserChargeRef, the one rule the booking takes). Read over the whole journal (`all`): a charge whose record sits in
  // a range the read leaves out (a round's end-of-run turn) and whose booking is in `entries` is still that booking's.
  const chargeAt = new Map<string, AttemptTag>();
  const chargeOf = new Map<string, EntryLike>();
  const stretchAt = new Map<string, AttemptTag>();
  for (const e of all) {
    const d = (e.data ?? {}) as { tag?: unknown; at?: unknown; final?: unknown; ref?: unknown; tool?: unknown };
    if (typeof d.tag !== "string") continue;
    if (e.kind === BROWSER_CHARGED) {
      const ref = browserChargeRef({ tag: d.tag, at: d.at, final: d.final });
      chargeAt.set(ref, tags.atEntry(e.id));
      chargeOf.set(ref, e);
    } else if (
      e.kind === RUNNER_RECORDS.request && conv(e) === paidConv && d.tool === COMPUTE_TOOL && typeof d.ref === "string"
    ) {
      // bookOwed can finish a stretch after its claim lost the run. Reuse an earlier resource's booking, or
      // match the exact computer's measured time when it closed before the recording attempt could hold it.
      const stretch = computeStretchOf(d.ref, d.tag);
      if (stretch === undefined) continue;
      const recorded = tags.atEntry(e.id);
      const first = stretchAt.get(stretch.key) ?? measuredComputeAttempt(stretch, d.tag, recorded) ?? recorded;
      stretchAt.set(stretch.key, first);
      chargeAt.set(d.ref, first);
    }
  }
  // A model request its attempt sent and never finished: no answer booked (a crash cut it off), or booked as cut (a stop
  // cut it, at its hold). The claim that takes the turn over sends it again, so when a later claim redid that turn it is
  // the infrastructure's (redoneAt). An answered request, and every paid call, is the task's: the next claim reuses it.
  const answered = new Set<string>();
  for (const e of entries) {
    if (e.kind === RUNNER_RECORDS.turn && (e.data as { cut?: unknown } | undefined)?.cut !== true) answered.add(turnOf(e));
  }
  const unfinished = (e: EntryLike) => conv(e) !== paidConv && !answered.has(turnOf(e));
  const atOf = new Map<string, AttemptTag>();
  for (const e of entries) {
    if (!(e.kind === RUNNER_RECORDS.request || e.kind === RUNNER_RECORDS.turn) || atOf.has(turnOf(e))) continue;
    const ref = (e.data as { ref?: unknown } | undefined)?.ref;
    atOf.set(turnOf(e), (typeof ref === "string" ? chargeAt.get(ref) : undefined) ?? (unfinished(e) ? tags.redoneAt(e.id) : tags.atEntry(e.id)));
  }
  const at = (e: EntryLike) => atOf.get(turnOf(e)) ?? tags.atEntry(e.id);
  // Each booked request's group, by its turn: a model request's or a decision's, the model its runner.request was sent on;
  // a paid charge's, who charged for it (`charged_by`), on browser_time when it is the browser's session time. A paid
  // charge settled at its provider's own figure says so on its request (`reported`). A decision's request names the
  // decision (`decision:<id>`): its receipt names the model and provider that answered it, and how its cost was reached.
  // A decision Parallel answered on its own API (chargedByParallel) is a paid call Parallel charged at its list price, on
  // Parallel's `tools` line beside its web tools' calls, not a model's tokens: it is on one line, never on both.
  const groups = new Map<string, Group>();
  const claimAt = options.operator && claimOf(attempts);
  const reported = new Set<string>();
  const estimated = new Set<string>();
  // A decision's tokens are its receipt's: its booking keeps its cost, with no usage (the cap books it at none).
  const decisionTokens = new Map<string, { input: number; output: number }>();
  const hostDecisions = new Set<string>();
  // The host of the deployment each model request's gateway said served it, by its turn (its booking's `servedHost`).
  const servedHosts = new Map<string, unknown>();
  // Match bookedSpend: the first booking decides the payer. Only an open request
  // takes it from its admission. A model name or a zero price proves neither.
  const planByTurn = new Map<string, boolean>();
  for (const e of entries) {
    if (e.kind !== RUNNER_RECORDS.turn) continue;
    const booking = e.data as { servedHost?: unknown; billing?: unknown } | undefined;
    if (!planByTurn.has(turnOf(e))) planByTurn.set(turnOf(e), booking?.billing === "plan");
    const host = booking?.servedHost;
    if (host !== undefined) servedHosts.set(turnOf(e), host);
  }
  const absorbed = absorbedProviders(process.env);
  const modelGroup = (e: EntryLike, name: string | null, provider: string | null): Group => {
    const group = { meter: "tokens" as const, name, provider };
    if (planByTurn.get(turnOf(e)) ?? billedToPlan(e.data)) {
      return { ...group, provider: planUpstreamOf(name, launch), billing: "plan", at: { ...at(e), billable: false } };
    }
    // A request admitted against a provider this server absorbs is the server's to pay whatever deployment served it: its
    // line keeps that provider, as the run's cap does.
    const admitted = named((e.data as { charged_by?: unknown } | undefined)?.charged_by);
    const chargedBy = e.kind === RUNNER_RECORDS.request && (admitted && absorbed.has(admitted) ? { provider: admitted, fallback: false } : chargedByOf(name, provider, servedHosts.get(turnOf(e)), launch));
    return { ...group, ...(chargedBy ? { chargedBy } : {}), at: at(e) };
  };
  for (const e of entries) {
    if (e.kind !== RUNNER_RECORDS.request) continue;
    const d = (e.data ?? {}) as { model?: unknown; tool?: unknown; charged_by?: unknown; reported?: unknown; tag?: unknown; on_model_key?: unknown };
    // A computer's time (compute-cost.ts) by its provider and resource (its tag); a browser's by its provider.
    if (conv(e) === paidConv && pendingReports?.has(turnOf(e))) {
      groups.set(turnOf(e), { meter: "tools", name: named(d.charged_by), at: at(e), pendingReport: true });
    } else if (conv(e) === paidConv && unpriced.has(turnOf(e))) {
      groups.set(turnOf(e), { meter: "tools", name: named(d.charged_by), at: { ...at(e), billable: false }, absorbed: "cut_unpriced" });
      heldOf.set(turnOf(e), (e.data as { heldUsd?: unknown } | undefined)?.heldUsd);
    } else if (conv(e) === paidConv) groups.set(turnOf(e), d.tool === COMPUTE_TOOL ? { meter: "compute_time", name: named(d.charged_by), tag: named(d.tag), at: at(e) } : d.tool === "browser" ? browserGroup(named(d.charged_by), d.tag, at(e)) : { meter: "tools", name: named(d.charged_by), at: at(e), ...(d.on_model_key === true ? { onModelKey: true as const } : {}) });
    else if (named(d.model)?.startsWith("decision:")) {
      const receipt = receipts.get(String(d.model).slice("decision:".length));
      if (receipt && chargedByParallel(receipt)) {
        groups.set(turnOf(e), { meter: "tools", name: PARALLEL_CHARGER, at: at(e) });
        continue;
      }
      // A receipt that names no model leaves `model` null: its provider is said as the provider, never as a model.
      groups.set(turnOf(e), receipt ? { meter: "tokens", name: named(receipt.model), provider: named(receipt.provider), at: at(e) } : { meter: "tokens", name: null, provider: null, at: at(e) });
      if (receipt?.cost_basis === "reported") reported.add(turnOf(e));
      else if (receipt?.cost_basis === "estimate") estimated.add(turnOf(e));
      const usage = (receipt?.usage ?? undefined) as { input_tokens?: unknown; output_tokens?: unknown } | undefined;
      const tokenCount = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
      const [input, output] = [tokenCount(usage?.input_tokens), tokenCount(usage?.output_tokens)];
      if (input !== undefined && output !== undefined) decisionTokens.set(turnOf(e), { input, output });
    } else {
      const model = named(d.model);
      const upstream = upstreamOf(model, launch);
      groups.set(turnOf(e), modelGroup(e, model, upstream));
    }
    // Attribute the journal copy before grouping. Two claims can have the same attempt
    // number and different payers, for example after a change to the server's absorption list.
    const epoch = claimAt?.(Number(e.id))?.epoch;
    const operator = epoch === undefined ? undefined : options.operator?.[epoch];
    const group = groups.get(turnOf(e));
    // A lost claim can leave a paid request whose host decision never ran.
    if (options.overlap && epoch !== undefined && operator?.unpricedRanks && (group?.absorbed === "cut_unpriced" || group?.pendingReport) &&
        group.name === "typesafe" && typeof d.tag === "string") {
      const tags = options.overlap.rankTags.get(epoch) ?? new Set<string>();
      options.overlap.rankTags.set(epoch, tags.add(d.tag));
    }
    if (operator && group && !group.absorbed && ((group.meter === "tools" && group.name === "typesafe") ||
        (group.provider === "jev" && named(d.model)?.startsWith("decision:")))) {
      group.at = { ...group.at, billable: group.at.billable && operator.billable };
      if (!group.at.billable) options.absorbedTurns?.add(turnOf(e));
      if (group.meter === "tokens") {
        group.chargedBy = { provider: "typesafe", fallback: false };
        hostDecisions.add(turnOf(e));
      }
    }
    if (d.reported === true) reported.add(turnOf(e));
  }
  if (options.overlap && pendingReports?.size && claimAt && options.operator) {
    // includeOperatorDecisions supplies the price and booking proof from the host.
    const covered = rankedTurns(entries, pendingReports, claimAt, options.operator);
    entries = entries.filter(e => !covered.has(turnOf(e)));
  }
  // A turn booked with no request of its own (an older record) is its session's: a model's with no name, a paid charge
  // with no charger. A turn given back or never sent used nothing, and says nothing of how a line was priced.
  const found = new Map<string, Group>();
  const turnKeys = new Map<string, string>();
  const unused = new Set<string>();
  // Answered turns whose booking kept no usage: bookedSpend counts each among `unmetered`.
  const noUsage = new Set<string>();
  for (const e of entries) {
    if (e.kind !== RUNNER_RECORDS.request && e.kind !== RUNNER_RECORDS.turn) continue;
    const group: Group = groups.get(turnOf(e)) ?? (conv(e) === paidConv ? { meter: "tools" as const, name: null, at: at(e) } : modelGroup(e, null, null));
    if (!found.has(keyOf(group))) found.set(keyOf(group), group);
    turnKeys.set(turnOf(e), keyOf(group));
    const d = (e.data ?? {}) as { givenBack?: unknown; unsent?: unknown; usage?: unknown };
    if (e.kind === RUNNER_RECORDS.turn && (d.givenBack === true || d.unsent === true)) unused.add(turnOf(e));
    else if (e.kind === RUNNER_RECORDS.turn && d.usage === undefined) noUsage.add(turnOf(e));
  }
  // Browser seconds by provider, from the charges' own records on the root (BROWSER_CHARGED): the seconds each charge was
  // for, as the browser_time meter of GET /usage counts them. Each charge in `entries`, and each one outside them whose
  // booking (a request naming its ref) is in them.
  const seconds = new Map<string, number>();
  const inEntries = new Set(entries.map((e) => String(e.id)));
  const outside: EntryLike[] = [];
  const outsideSeen = new Set<EntryLike>();
  for (const e of entries) {
    const ref = (e.data as { ref?: unknown } | undefined)?.ref;
    const charge = e.kind === RUNNER_RECORDS.request && typeof ref === "string" ? chargeOf.get(ref) : undefined;
    if (charge && !inEntries.has(String(charge.id)) && !outsideSeen.has(charge)) (outsideSeen.add(charge), outside.push(charge));
  }
  // Tool calls with no price, run outside the run's cost (an MCP tool its owner set none for, TOOL_UNMETERED), by who
  // would charge for them, as GET /usage's `not_metered_calls` counts them.
  const unpricedCalls = new Map<string, number>();
  for (const e of [...entries, ...outside]) {
    const d = (e.data ?? {}) as { tool?: unknown; seconds?: unknown; charged_by?: unknown; tag?: unknown };
    if (e.kind === TOOL_UNMETERED) {
      const group: Group = { meter: "tools", name: named(d.charged_by), at: tags.atEntry(e.id) };
      unpricedCalls.set(keyOf(group), (unpricedCalls.get(keyOf(group)) ?? 0) + 1);
      if (!found.has(keyOf(group))) found.set(keyOf(group), group);
      continue;
    }
    if (e.kind !== BROWSER_CHARGED || d.tool !== "browser" || typeof d.seconds !== "number" || !Number.isFinite(d.seconds)) continue;
    const group = browserGroup(named(d.charged_by), d.tag, tags.atEntry(e.id));
    seconds.set(keyOf(group), (seconds.get(keyOf(group)) ?? 0) + d.seconds);
    if (!found.has(keyOf(group))) found.set(keyOf(group), group);
  }
  // Each line's part of the booking, split in one pass: the run's session keys (which bookedSpend reads to tell the
  // sessions apart) and that line's own requests (runner.request and runner.turn), in log order. bookedSpend reads no
  // other entry. A run claimed many times has a line per attempt for each model and charger, so reading the whole journal
  // again for each line held the server's one thread for tens of seconds on a long run.
  const sessionKeys = entries.filter((e) => e.kind === KINDS.sessionKey);
  const booking = new Map<string, EntryLike[]>();
  for (const e of entries) {
    if (e.kind !== RUNNER_RECORDS.request && e.kind !== RUNNER_RECORDS.turn) continue;
    const key = turnKeys.get(turnOf(e))!;
    const own = booking.get(key);
    if (own) own.push(e);
    else booking.set(key, [e]);
  }
  // Each line's turns that were used (not given back nor unsent), in the order they were first booked.
  const turnsOf = new Map<string, string[]>();
  for (const [turn, key] of turnKeys) {
    if (unused.has(turn)) continue;
    const own = turnsOf.get(key);
    if (own) own.push(turn);
    else turnsOf.set(key, [turn]);
  }
  const lines: RunUsageLine[] = [];
  /** What the ledger booked for each computer provider and resource (computeLinesOf), by its line's key. */
  const computeBooked = new Map<string, { booked: ReturnType<typeof joined>; at: AttemptTag }>();
  const batches = new Map<string, Set<string>>();
  for (const group of found.values()) {
    const key = keyOf(group);
    const requests = booking.get(key) ?? [];
    const part = [...sessionKeys, ...requests];
    // A `tools` line's part holds its charger's paid calls and, on Parallel's, the decisions Parallel charged.
    const booked = joined(group.meter === "tokens" ? [bookedSpend(part, "model"), bookedSpend(part, "decisions")] : group.meter === "tools" ? [bookedSpend(part, "paid"), bookedSpend(part, "decisions")] : [bookedSpend(part, "paid")]);
    if ((options.prefixes || options.ledgerCharges) && (group.meter === "tools" || group.meter === "tokens")) {
      const words = costWordsOf(booked.parts);
      const provider = group.meter === "tools" ? group.name : group.chargedBy?.provider ?? group.provider;
      // Even beside a reserved unknown, priced siblings still prove their own overlap.
      const billed = group.at.billable && !group.absorbed
        ? (words.upper_bound ? null : words.usd) ?? (options.unknowns ? words.so_far_usd ?? null : null) : null;
      options.prefixes?.include(requests, provider ?? undefined, billed, group.meter);
      // Only matching settled turns can overlap, up to the amount billed on this line.
      if (options.ledgerCharges && billed !== null) {
        const ids = new Map<string, string>();
        let left = actualMicros(billed) ?? 0;
        for (const entry of requests) {
          // The child records the tokens. Only includeOperatorDecisions proves which host booking paid for them.
          if (unused.has(turnOf(entry)) || hostDecisions.has(turnOf(entry))) continue;
          const data = entry.data as { ledgerId?: string; usd?: number; streamed?: boolean };
          if (entry.kind === RUNNER_RECORDS.request && typeof data.ledgerId === "string") ids.set(turnOf(entry), data.ledgerId);
          const id = ids.get(turnOf(entry));
          const turnId = group.at.turnId ?? options.boundaries?.[0]?.turnId;
          if (!id || !turnId || entry.kind !== RUNNER_RECORDS.turn) continue;
          const cost = options.unknowns && turnCostOf(data);
          const amount = cost ? cost.atMost ? null : cost.usd : data.usd;
          if (typeof amount !== "number") continue;
          const providerMicros = Math.min(left, actualMicros(amount) ?? 0);
          if (providerMicros > 0) options.ledgerCharges.push({ entry: Number(entry.id), id, turnId, provider: provider ?? null, providerMicros, ...(group.meter === "tokens" && { meter: "tokens" as const }) });
          left -= providerMicros;
        }
      }
    }
    if (group.meter === "compute_time") {
      // A hold for a stretch names no resource (no tag) and books nothing: it is given back.
      if (group.tag !== null && group.tag !== undefined) computeBooked.set(computeKey(group.name ?? "", group.tag, group.at), { booked, at: group.at });
      continue;
    }
    const notMetered = unpricedCalls.get(key);
    // A part whose every request was given back (never sent) used nothing: no line, unless calls ran on it unpriced.
    if (booked.requests === 0 && group.meter !== "browser_time" && !notMetered) continue;
    const priced = booked.requests - booked.parts.reduce((sum, p) => sum + p.unpriced, 0);
    const turns = turnsOf.get(key) ?? [];
    if (group.meter === "tokens") {
      // A decision's tokens from its receipt, where it says them; the request then reported usage, so it is not unmetered.
      const told = turns.filter((turn) => decisionTokens.has(turn));
      const input = booked.tokens.input + told.reduce((sum, turn) => sum + decisionTokens.get(turn)!.input, 0);
      const output = booked.tokens.output + told.reduce((sum, turn) => sum + decisionTokens.get(turn)!.output, 0);
      const { cacheRead, cacheWrite } = booked.tokens;
      const unmetered = Math.max(0, booked.unmetered - told.filter((turn) => noUsage.has(turn)).length);
      // A decision's booking keeps no price table's mark: its receipt says how its cost was reached.
      const priced = { reported: booked.priced.reported + turns.filter((turn) => reported.has(turn)).length, estimated: booked.priced.estimated + turns.filter((turn) => estimated.has(turn)).length };
      const words = costWordsOf(booked.parts);
      // What the cap counts for its requests with no figure, beside the known part and in no cost.
      const heldUsd = words.usd === null ? heldForUnpriced(requests) : undefined;
      lines.push({ meter: "tokens", ...(group.billing && { billing: group.billing }), model: group.name, provider: group.provider ?? null, charged_by: group.chargedBy?.provider ?? null, ...(group.chargedBy?.fallback ? { charged_by_fallback: true as const } : {}), quantity: input + output + cacheRead + cacheWrite, unit: "token", basis: costBasisOf({ priced }), ...group.at, ...(heldUsd === undefined ? {} : { held_usd: heldUsd }), ...words, requests: booked.requests, tokens: { input, output, cache_read: cacheRead, cache_write: cacheWrite }, unmetered_requests: unmetered, ...(booked.stopped.requests > 0 ? { stopped_requests: booked.stopped.requests, stopped_usd: Math.round(booked.stopped.usd * 1e12) / 1e12, ...(booked.stopped.cachedTokens > 0 ? { stopped_cached_tokens: booked.stopped.cachedTokens } : {}) } : {}) });
    } else if (group.meter === "tools") {
      // `reported` when every charge with a figure was settled at its provider's own (monid's answer says what it
      // charged); `estimate` when any was settled at a price this server holds (an MCP tool's owner's, Parallel's, a
      // Parallel decision's list price).
      const basis = priced <= 0 ? "unpriced" : turns.every((turn) => reported.has(turn)) ? "reported" : "estimate";
      // Calls that ran unpriced only: none booked, so nothing is charged on the line, by its owner's choice of no price.
      const words: CostWords = booked.requests === 0 ? { usd: 0 } : costWordsOf(booked.parts);
      // Its calls' holds beside an absorbed line: the most its cap let them spend, never what they cost.
      const holds = group.absorbed ? turns.map((turn) => heldOf.get(turn)) : [];
      const heldUsd = holds.every((hold) => typeof hold === "number" && Number.isFinite(hold) && hold >= 0) ? Math.round((holds as number[]).reduce((sum, hold) => sum + hold, 0) * 1e12) / 1e12 : null;
      // Priced and pending jobs on separate lines can belong to one invocation.
      const batchKey = JSON.stringify([attemptKey(group.at), group.name]);
      const calls = batches.get(batchKey) ?? new Set<string>();
      if (pendingReports?.size && group.at.billable) batches.set(batchKey, calls);
      const pending = options.boundaries && group.pendingReport ? { pendingReport: true } : {};
      const line: RunUsageLine = { meter: "tools", model: null, provider: group.name, charged_by: group.name, quantity: booked.requests - extraBatchItems(part, calls), unit: "call", basis, ...group.at, ...pending, ...(group.absorbed ? { absorbed: group.absorbed, held_usd: heldUsd } : {}), ...(group.onModelKey ? { on_model_key: true as const } : {}), ...words, ...(notMetered ? { not_metered_calls: notMetered } : {}) };
      if (group.pendingReport) options.overlap?.pending.add(line);
      lines.push(line);
    } else {
      const s = seconds.get(key);
      // A browser's holds given back with no time charged (a call that held and used nothing, a provider priced at $0 with
      // no charge record) used nothing: no line.
      if (booked.requests === 0 && s === undefined) continue;
      // A browser provider whose time no charge booked (none, or each given back) still ran: its seconds with no figure.
      const words: CostWords = booked.requests === 0 ? { usd: null } : costWordsOf(booked.parts);
      lines.push({ meter: "browser_time", model: null, provider: group.name, charged_by: null, quantity: s === undefined ? null : Math.round(s * 1e6) / 1e6, unit: "second", basis: priced > 0 ? "estimate" : "unpriced", ...group.at, ...(group.absorbed ? { absorbed: group.absorbed } : {}), ...words });
    }
    if (options.unknowns && (group.meter === "tools" || group.meter === "tokens")) {
      const line = lines.at(-1)!;
      if (line.billable && (line.usd === null || line.upper_bound)) {
        const pending = new Map<string, string>();
        for (const entry of requests) {
          const key = turnOf(entry);
          const data = entry.data as { ledgerId?: string; heldUsd?: number; usd?: number };
          if (unused.has(key)) continue;
          if (entry.kind === RUNNER_RECORDS.request) {
            // Keep a gap for an unbacked request. No other reservation can fill it.
            pending.set(key, data.ledgerId && (data.heldUsd ?? 0) > 0 ? data.ledgerId : "");
          }
          if (entry.kind === RUNNER_RECORDS.turn) {
            const cost = turnCostOf(data);
            if (cost.usd !== null && !cost.atMost) pending.delete(key);
          }
        }
        options.unknowns.set(line, [...pending.values()]);
      }
    }
  }
  // The full bound checks every interval. Its job subset still uses measured
  // attempts above, but only its own bookings contribute computer charges.
  lines.push(...computeLinesOf(computers.bookedOnly ? [] : computers.rows, computers.at, computeBooked, tags.spans));
  // Each meter by its name (a model, a charger, a browser provider; none first), `tokens` then by its route's provider,
  // `compute_time` then by its resource in compute-cost.ts's order and a GPU's type.
  const sortKey = (line: RunUsageLine) =>
    line.meter === "tokens"
      ? `${line.model ?? ""}\u0000${line.provider ?? ""}\u0000${line.charged_by ?? ""}\u0000${line.charged_by_fallback ? 1 : 0}`
      : line.meter === "tools"
        ? line.charged_by ?? ""
        : line.meter === "compute_time"
          ? `${line.provider ?? ""}\u0000${RESOURCE_ORDER[line.resource ?? "vcpu"]}\u0000${line.gpu_type ?? ""}`
          : line.provider ?? "";
  // Then by attempt, a line of no attempt first, and a cut attempt's before the billable one of the same number.
  const attemptOrder = (line: RunUsageLine) => (line.attempt ?? 0) * 2 + (line.billable ? 1 : 0);
  lines.sort((a, b) => ORDER[a.meter] - ORDER[b.meter] || (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0) || attemptOrder(a) - attemptOrder(b));
  // The join over the whole booking, never the lines' rounded figures: the same figure cost.usd is. A browser line whose
  // time no charge booked is unknown beside it: the total is too, with the booking's figure as what is known.
  // The tools line retains the receipt while its report is unreadable. Its
  // ceiling cannot contribute to the known part of the run's total.
  const paid = options.uncheckedReceipts ? receiptProjection(entries)?.(null) ?? entries
    : displayReceipts(entries, options.pendingRedirects);
  const total = costWordsOf([bookedSpend(entries, "model"), bookedSpend(paid, "paid"), bookedSpend(entries, "decisions")]);
  const unbooked = lines.filter((line) => line.usd === null && line.meter === "browser_time" && line.so_far_usd === undefined).length;
  if (!unbooked) return { lines, total };
  const known = total.usd ?? total.so_far_usd ?? 0;
  return { lines, total: { usd: null, so_far_usd: known, unpriced: (total.usd === null ? (total.unpriced ?? 0) : 0) + unbooked } };
}

/** A compute line's key: its provider, its resource's tag (computeTag) and its attempt. */
const computeKey = (provider: string, tag: string, at: AttemptTag) => `${provider}\u0000${tag}\u0000${attemptKey(at)}`;

/** A grouped line can include another computer's booking. Before separating
 * learning, require coverage for each measured resource on its own computer. */
export function computeCovered(entries: readonly EntryLike[], rows: readonly ComputerIntervalRow[]): boolean {
  const metered = rows.filter(row => !unmetered(row.provider));
  if (!metered.length) return true;
  const single = new Map<string, ComputerIntervalRow | undefined>();
  for (const row of metered) single.set(row.provider, single.has(row.provider) ? undefined : row);
  const paid = sessionConversations(entries).get(TOOL_SESSION);
  const requests = new Map<number, Record<string, unknown>>();
  const seen = new Set<number>();
  const windows = new Map<string, { from: number; to: number }[]>();
  for (const entry of entries) {
    if (entry.conversationId !== paid) continue;
    const data = (entry.data ?? {}) as Record<string, unknown>;
    const { turn, tag, charged_by, ref } = data;
    if (typeof turn !== "number") continue;
    if (entry.kind === RUNNER_RECORDS.request) {
      // The charge names only the turn. It cannot distinguish competing resource requests.
      const prior = requests.get(turn);
      if (prior && (prior.tool === COMPUTE_TOOL || data.tool === COMPUTE_TOOL)
        && (prior.tool !== data.tool || prior.charged_by !== charged_by || prior.tag !== tag || prior.ref !== ref)) return false;
      requests.set(turn, data);
    }
    if (entry.kind !== RUNNER_RECORDS.turn || seen.has(turn)) continue;
    seen.add(turn);
    const request = requests.get(turn);
    if (request?.tool !== COMPUTE_TOOL || data.givenBack || data.unsent) continue;
    if (typeof request.tag !== "string" || typeof request.charged_by !== "string") return false;
    const cost = turnCostOf(data);
    if (cost.usd === null || cost.atMost) continue;
    // Only a booking without a ref can belong to the sole legacy interval.
    const legacy = request.ref === undefined ? single.get(request.charged_by) : undefined;
    const stretch = legacy && legacy.endedAt !== null
      ? { computer: `compute:${legacy.provider}:${legacy.providerId}`, from: legacy.startedAt, to: legacy.endedAt }
      : typeof request.ref === "string" ? computeStretchOf(request.ref, request.tag) : undefined;
    if (!stretch || !stretch.computer.startsWith(`compute:${request.charged_by}:`)) continue;
    const key = `${stretch.computer}\u0000${request.tag}`;
    const spans = windows.get(key) ?? [];
    spans.push(stretch);
    windows.set(key, spans);
  }
  return metered.every(row => {
    const end = row.endedAt;
    if (end === null || row.bookedMs < end - row.startedAt) return false;
    return resourcesOf(row).every(resource => {
      if (resource.perSecond === null) return false;
      // The meter writes no booking for a computer closed in the millisecond it opened.
      if (end === row.startedAt && row.bookedMs === 0) return true;
      const spans = windows.get(`compute:${row.provider}:${row.providerId}\u0000${computeTag(resource)}`);
      if (!spans) return false;
      let through = row.startedAt;
      for (const span of spans.sort((a, b) => a.from - b.from)) {
        if (span.from > through) return false;
        through = Math.max(through, span.to);
        if (through >= end) return true;
      }
      return false;
    });
  });
}

/** Find a measured attempt for an otherwise unmatched booking. A fresh booking stays with its journal attempt
 *  when that attempt has measured time on the computer, even if the runner's stretch clock lags behind. For a
 *  closed computer, join the booking to an earlier measured attempt only when its stretch overlaps exactly one. */
function measuredComputeAttempts(rows: readonly ComputerIntervalRow[], spans: ReturnType<typeof attemptTags>["spans"]) {
  const closed = new Map<string, ComputerIntervalRow>();
  for (const row of rows) {
    if (row.endedAt !== null) closed.set(`compute:${row.provider}:${row.providerId}`, row);
  }
  const measured = new Map<ComputerIntervalRow, Set<string>>();
  return (stretch: NonNullable<ReturnType<typeof computeStretchOf>>, resource: string, recorded: AttemptTag): AttemptTag | undefined => {
    const row = closed.get(stretch.computer);
    if (row === undefined || row.endedAt === null) return undefined;
    const from = Math.max(row.startedAt, stretch.from);
    const to = Math.min(row.endedAt, stretch.to);
    if (to <= from || !resourcesOf(row).some((one) => one.perSecond !== null && computeTag(one) === resource)) return undefined;
    let owners = measured.get(row);
    if (owners === undefined) {
      owners = new Set(spans(row.startedAt, row.endedAt).map((span) => attemptKey(span.at)));
      measured.set(row, owners);
    }
    if (owners.has(attemptKey(recorded))) return undefined;
    const [first, ...rest] = spans(from, to);
    return first && rest.every((span) => attemptKey(span.at) === attemptKey(first.at)) ? first.at : undefined;
  };
}

const RESOURCE_ORDER: Record<ComputeResource, number> = { vcpu: 0, memory: 1, gpu: 2, disk: 3 };
/** Up to the millionth, as the browser's seconds are. */
const micro = (value: number) => Math.round(value * 1e6) / 1e6;

/** The run's `compute_time` lines: one per provider and resource of the computers it made (`rows`), each second of each at
 *  its figure, an open one's up to `at` (the read), and the part no claim held (its life less its booked time) apart in
 *  `unheld_quantity` (0 for a provider that bills nothing: none of its time costs anything, booked or not, so none is
 *  outside the run's cost). Its money is what the run's ledger booked for it (`booked`, by computeKey): `estimate` when any was;
 *  $0 for a provider that bills nothing; else `unpriced`, its usd null. A figure no one said makes its quantity null. */
export function computeLinesOf(rows: readonly ComputerIntervalRow[], at: number, booked: ReadonlyMap<string, { booked: ReturnType<typeof joined>; at: AttemptTag }>, spans: (from: number, to: number) => { at: AttemptTag; ms: number }[]): RunUsageLine[] {
  type Sum = { provider: string; resource: ComputeResource; gpuType: string | null; quantity: number | null; unheld: number | null; open: number; at: AttemptTag };
  const sums = new Map<string, Sum>();
  for (const row of rows) {
    const end = row.endedAt ?? at;
    const livedS = Math.max(0, end - row.startedAt) / 1000;
    const unheldS = Math.max(0, livedS - row.bookedMs / 1000);
    // Its time is the claims' that held it, by each claim's window (a computer kept across a park is billed by the claim
    // that resumed it), so each stretch sits with the attempt whose bookings paid for it. The part no claim held is kept
    // per computer alone: it is spread over the windows by their share of its life.
    const pieces = spans(row.startedAt, end);
    for (const span of pieces) {
      const share = livedS > 0 ? span.ms / 1000 / livedS : 1;
      for (const one of resourcesOf(row)) {
        const key = computeKey(row.provider, computeTag(one), span.at);
        const sum = sums.get(key) ?? { provider: row.provider, resource: one.resource, gpuType: one.gpuType, quantity: 0, unheld: 0, open: 0, at: span.at };
        sum.quantity = sum.quantity === null || one.perSecond === null ? null : sum.quantity + one.perSecond * (span.ms / 1000);
        sum.unheld = sum.unheld === null || one.perSecond === null ? null : sum.unheld + one.perSecond * unheldS * share;
        // An open computer counts once, on the line of the window it is in now.
        if (row.endedAt === null && span === pieces.at(-1)) sum.open += 1;
        sums.set(key, sum);
      }
    }
  }
  // A booking whose computer has no row here (one made before this server kept them): its money, with no quantity.
  for (const [key, one] of booked) {
    if (sums.has(key)) continue;
    const [provider = "", tag = ""] = key.split("\u0000");
    const gpu = tag.startsWith("gpu:");
    const resource = (gpu ? "gpu" : tag) as ComputeResource;
    if (!Object.hasOwn(COMPUTE_UNITS, resource)) continue;
    sums.set(key, { provider, resource, gpuType: gpu ? tag.slice("gpu:".length) : null, quantity: null, unheld: null, open: 0, at: one.at });
  }
  return [...sums.entries()].map(([key, sum]): RunUsageLine => {
    const spend = booked.get(key)?.booked;
    const charged = spend !== undefined && spend.requests > 0;
    const free = !charged && unmetered(sum.provider);
    const words: CostWords = charged ? costWordsOf(spend.parts) : free ? { usd: 0 } : { usd: null };
    return {
      meter: "compute_time", model: null, provider: sum.provider, charged_by: sum.provider,
      quantity: sum.quantity === null ? null : micro(sum.quantity), unit: COMPUTE_UNITS[sum.resource], basis: charged || free ? "estimate" : "unpriced", ...sum.at, ...words,
      resource: sum.resource, gpu_type: sum.gpuType, unheld_quantity: unmetered(sum.provider) ? 0 : sum.unheld === null ? null : micro(sum.unheld), open_computers: sum.open,
      ...(sum.open > 0 ? { measured_to: new Date(at).toISOString() } : {}),
    };
  });
}

/** The run's own browser sessions: those its job opened or charged (`job`, the journal less the end-of-run learning
 *  turn), each with its end read from the whole journal (`all`). The run's end lets its browsers go inside the learning
 *  turn's range (reflectRanges runs to the run's end), so an end read from `job` alone would be missing for a session
 *  released there. A session the learning turn opened is not the job's, as its cost is not. */
function jobSessions(job: readonly EntryLike[], all: readonly EntryLike[], attempts: readonly RunAttemptRow[] = []): RunBrowserSession[] {
  const ends = new Map(browserSessionsOf(all).map((one) => [one.tag, one]));
  // A session is the attempt's whose claim first wrote of it (its open, else its first charge).
  const tags = attemptTags(attempts);
  const first = new Map<string, AttemptTag>();
  for (const e of job) {
    const tag = (e.data as { tag?: unknown } | undefined)?.tag;
    if (typeof tag === "string" && !first.has(tag)) first.set(tag, tags.atEntry(e.id));
  }
  return browserSessionsOf(job).map((one) => {
    const at = first.get(one.tag) ?? NO_ATTEMPT;
    const whole = ends.get(one.tag);
    if (one.ended_at !== null || !whole || whole.ended_at === null) return { ...one, ...at };
    const { provider_session_id, started_at, ended_at, release_reason, provider_record, provider_record_status } = whole;
    return { ...one, provider: one.provider || whole.provider, provider_session_id, started_at, ended_at, release_reason, provider_record, provider_record_status, ...at };
  });
}

/** A browser session as the usage read serves it: its record (BrowserSessionLine), and the attempt whose claim opened it
 *  and whether that attempt is billable (RunUsageLine). */
export type RunBrowserSession = BrowserSessionLine & AttemptTag;

/** Whether `entries` hold anything absorbed: a charge, or a paid step, of a browser a create race left running that the
 *  run never held (its tag, cap.ts unheldBrowserTag), or, of an ended run (`ended`), a paid call with no figure
 *  (unpricedPaidCalls). Most runs hold none, so their readers skip the line rule below. */
function holdsAbsorbed(entries: readonly EntryLike[], ended = false): boolean {
  return entries.some((e) => (e.kind === BROWSER_CHARGED || e.kind === RUNNER_RECORDS.request) && unheldBrowserTag((e.data as { tag?: unknown } | undefined)?.tag)) || (ended && unpricedPaidCalls(entries).size > 0);
}

/** `entries` less the paid-tools session's requests and bookings that usageLinesOf puts on an `absorbed` line: a browser
 *  charge under an unheld tag, an operator-paid turn and, of an ended run, each paid call with no figure. */
export function withoutAbsorbed(entries: readonly EntryLike[], ended = false, pendingReports?: Set<string>, excluded?: Set<string>): EntryLike[] {
  const paid = entries.find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown } | undefined)?.key === TOOL_SESSION)?.data as { conversation?: unknown } | undefined;
  const paidConv = Number(paid?.conversation ?? Number.NaN);
  const turnOf = (e: EntryLike) => `${String(e.conversationId)}:${String((e.data as { turn?: unknown } | undefined)?.turn)}`;
  const absorbed = ended ? unpricedPaidCalls(entries, pendingReports) : new Set<string>();
  // Live reports are still owed a price. Keep them in the caller's spend.
  if (pendingReports) for (const call of pendingReports) absorbed.delete(call);
  for (const e of entries) {
    const d = (e.data ?? {}) as { tool?: unknown; tag?: unknown };
    if (e.kind === RUNNER_RECORDS.request && Number(e.conversationId) === paidConv && d.tool === "browser" && unheldBrowserTag(d.tag)) absorbed.add(turnOf(e));
  }
  if (excluded) for (const turn of excluded) absorbed.add(turn);
  if (absorbed.size === 0) return [...entries];
  return entries.filter((e) => !((e.kind === RUNNER_RECORDS.request || e.kind === RUNNER_RECORDS.turn) && absorbed.has(turnOf(e))));
}

/** `entries` less the paid-tools session's requests and bookings of charges sent on the run's own model key (a runner.request
 *  marked `on_model_key`: a fal job through the model gateway, fal-gateway.ts), so bookedSpend over them counts every paid
 *  charge but those: the run read's `cost.tools_usd` (store-view.ts paidPartsOverStore). The gateway bills that key for
 *  them beside its model requests, so `usd` less `tools_usd` is what the key paid for. */
export function withoutModelKeyed(entries: readonly EntryLike[]): EntryLike[] {
  const paid = entries.find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown } | undefined)?.key === TOOL_SESSION)?.data as { conversation?: unknown } | undefined;
  const paidConv = Number(paid?.conversation ?? Number.NaN);
  const turnOf = (e: EntryLike) => `${String(e.conversationId)}:${String((e.data as { turn?: unknown } | undefined)?.turn)}`;
  const keyed = new Set<string>();
  for (const e of entries) {
    if (e.kind === RUNNER_RECORDS.request && Number(e.conversationId) === paidConv && (e.data as { on_model_key?: unknown } | undefined)?.on_model_key === true) keyed.add(turnOf(e));
  }
  if (keyed.size === 0) return [...entries];
  return entries.filter((e) => !((e.kind === RUNNER_RECORDS.request || e.kind === RUNNER_RECORDS.turn) && Number(e.conversationId) === paidConv && keyed.has(turnOf(e))));
}

/** A takeover can handle a stop without sending anything. Require a priced request
 *  sent on a later attempt of the same logical turn in the same job session.
 *  Attribute the send by its request entry, even if another claim booked the cut. */
export function retriesPriced(entries: readonly EntryLike[], attempts: readonly RunAttemptRow[], holds: number): boolean {
  const claimAt = lastAtOrBelow([...attempts].sort((a, b) => a.epoch - b.epoch), row => row.journalFrom);
  const sent = new Map<string, RunAttemptRow>();
  const booked = new Set<string>();
  const priced = new Map<string, number[]>();
  const cuts: { session: string; attempt: number }[] = [];
  for (const entry of entries) {
    if (entry.kind !== RUNNER_RECORDS.request && entry.kind !== RUNNER_RECORDS.turn) continue;
    const data = entry.data as Parameters<typeof turnCostOf>[0] & { turn?: number; paid?: boolean; givenBack?: boolean; unsent?: boolean };
    if (entry.conversationId === undefined || data?.turn === undefined) continue;
    const key = `${entry.conversationId}:${data.turn}`;
    if (entry.kind === RUNNER_RECORDS.request) {
      const claim = claimAt(Number(entry.id));
      if (claim && !data.paid) sent.set(key, claim);
      continue;
    }
    if (rebooked(booked, key)) continue;
    const claim = sent.get(key);
    if (!claim || data.unsent || data.givenBack) continue;
    const session = `${entry.conversationId}:${claim.turn}`;
    const cost = turnCostOf(data);
    if (cost.atMost && data.cut) cuts.push({ session, attempt: claim.attempt });
    else if (!data.cut && !cost.atMost && cost.usd !== null && (typeof data.usd === "number" ||
      (data.rule === STOPPED_RULE && data.streamed === true && typeof data.bookedUsd === "number"))) {
      const prices = priced.get(session) ?? [];
      prices.push(claim.attempt);
      priced.set(session, prices);
    }
  }
  if (cuts.length !== holds) return false;
  // Later cuts have fewer eligible resends. Give each the latest unused booking in its session.
  cuts.sort((a, b) => b.attempt - a.attempt);
  for (const prices of priced.values()) prices.sort((a, b) => a - b);
  return cuts.every(cut => (priced.get(cut.session)?.pop() ?? 0) > cut.attempt);
}

/** A gross bound can still give an exact bill. Require both the journal and the grouped
 *  lines to reproduce the view's entire bound, including the number and value of holds.
 *  Return only the sum of exact billable charges, never the difference of two bounds. */
export function billAtBound(view: CostWords, job: ReturnType<typeof usageLinesOf>, whole = job): number | undefined {
  if (!view.upper_bound || view.usd === null || !view.unpriced || view.so_far_usd === undefined) return undefined;
  // The stored end includes learning. Compare it with the full journal before
  // checking the job on its own, so a compile turn is never billed twice.
  for (const [cost, expected] of [[whole, view], [job, job.total]] as const) {
    if (cost.lines.some(line => line.usd === null || (line.upper_bound && line.billable))) return undefined;
    for (const read of [cost.total, costWordsOf(cost.lines.map(usageParts))]) {
      if (!read.upper_bound || read.usd !== expected.usd || read.so_far_usd !== expected.so_far_usd || read.unpriced !== expected.unpriced) return undefined;
    }
  }
  if (job.total.unpriced !== view.unpriced || job.total.usd === null || job.total.usd > view.usd) return undefined;
  return costWordsOf(job.lines.filter(line => line.billable).map(usageParts)).usd ?? undefined;
}

/** The sum of the lines no customer is charged for (`billable: false`): null when one of them has no known figure. */
export function infraUsdOf(lines: readonly RunUsageLine[]): number | null {
  let sum = 0;
  for (const line of lines) {
    if (line.billable) continue;
    if (line.usd === null) return null;
    sum += line.usd;
  }
  return Math.round(sum * 1e12) / 1e12;
}

/** Run `runId`'s usage lines (GET /runs/{run_id}/usage); undefined for an unknown run. No lines (`reason`) while it is at
 *  work and for a run whose figure is not its booking's: the cases where `cost.tools_usd` is null for the same reasons. A
 *  learning run a follow-up opened again reads every round's job and follow-up turns, each round's end-of-run turn left
 *  out (reflectRanges), so each end's lines hold the last end's and what the follow-up added. Its state, launch, learning rounds and journal are read in one snapshot
 *  of the store (one moment): a follow-up that reopens the run between two reads can't put its requests under its end. */
export async function runUsageOverStore(store: Store, runId: string): Promise<RunUsage | undefined> {
  // Read in one snapshot, built after it commits (read-ahead.ts outsideSnapshot): a long run's lines are priced with no
  // transaction open.
  return outsideSnapshot(store, (snapshot) => usageReadsAhead(snapshot, runId), (snapshot) => usageIn(snapshot, runId), readAheadSaid("usage", runId));
}

/** Only reduce a priced receipt that still carries its ceiling. A delivered
 *  charge has already been folded by the journal reader. When a read fails,
 *  the view withholds unchecked figures from the known subtotal. The tools
 *  breakdown and usage lines retain the original receipt in that case. */
export function receiptProjection(entries: readonly EntryLike[]) {
  const paid = sessionConversations(entries).get(TOOL_SESSION);
  if (paid === undefined) return;
  const receipts = new Map<number, { turn: number; key: string }>();
  for (const [index, entry] of entries.entries()) {
    if (entry.kind !== RUNNER_RECORDS.turn || entry.conversationId !== paid) continue;
    const data = entry.data as { turn?: number; usd?: number | null; awaitingCharge?: AwaitingCharge } | undefined;
    if (typeof data?.turn === "number" && typeof data.usd === "number" && data.awaitingCharge?.ceilingUsd === data.usd) {
      receipts.set(index, { turn: data.turn, key: data.awaitingCharge.key });
    }
  }
  if (!receipts.size) return;
  return (reports: ReceiptReports | null) => {
    const prices = new Map(reports?.committed.map(report => [report.key, report.usd]));
    const projected = entries.slice();
    if (!reports) {
      // A folded charge can belong to a different receipt. Without the ledger
      // we cannot distinguish a redirect from the destination's own report.
      const charges = new Set<string>();
      for (const entry of entries) {
        if (entry.conversationId !== paid || entry.kind !== "runner.charge") continue;
        const charge = entry.data as { turn?: number; key?: string; usd?: number } | undefined;
        if (charge?.key) charges.add(JSON.stringify([charge.turn, charge.key, charge.usd]));
      }
      for (const [index, entry] of entries.entries()) {
        if (entry.conversationId !== paid || entry.kind !== RUNNER_RECORDS.turn) continue;
        const data = entry.data as { turn?: number; usd?: number; awaitingCharge?: AwaitingCharge } | undefined;
        if (typeof data?.usd !== "number" || !data.awaitingCharge) continue;
        if (charges.has(JSON.stringify([data.turn, data.awaitingCharge.key, data.usd]))) {
          projected[index] = { ...entry, data: { turn: data.turn, usd: null } };
        }
      }
    }
    for (const [index, receipt] of receipts) {
      const entry = entries[index]!;
      if (!reports) {
        // Only the receipts awaiting a price check are unknown. Preserve
        // the other bookings in the known subtotal.
        projected[index] = { ...entry, data: { turn: receipt.turn, usd: null } };
        continue;
      }
      const usd = prices.get(receipt.key);
      if (usd === undefined) continue;
      const charge = { kind: "runner.charge", data: { ...receipt, usd } };
      projected[index] = reportedTurns([entry, charge])[0]!;
    }
    return projected;
  };
}

/** Whether a confirmed redirect names one of the journal's unpriced paid calls as its source: the only redirect that
 *  prices the call the raw journal lacks (reportedTools reads that source at the runner's amount). A pending redirect
 *  prices nothing yet, a refused one wrote no copy, and a redirect from another receipt leaves this gap as it was. */
export function redirectPricesGap(entries: readonly EntryLike[], reports: ReceiptReports): boolean {
  const gap = unpricedPaidCalls(entries);
  if (!gap.size) return false;
  const sources = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== RUNNER_RECORDS.turn) continue;
    const data = entry.data as { turn?: unknown; awaitingCharge?: AwaitingCharge } | undefined;
    if (data?.awaitingCharge && gap.has(`${String(entry.conversationId)}:${String(data.turn)}`)) sources.add(receiptDigest(data.awaitingCharge.key));
  }
  return reports.mismatches.some(m => m.intended !== m.observed && !m.refused && sources.has(m.intended));
}

/** After a retry, a delivery on the original receipt can remove its ceiling
 *  without resolving an earlier delivery to another receipt. A unit-bound
 *  source can also redirect before it has a price. */
export function mayHaveRedelivered(entries: readonly EntryLike[]): boolean {
  const paid = sessionConversations(entries).get(TOOL_SESSION);
  if (paid === undefined) return false;
  let keyed = 0, bounded = false;
  for (const entry of entries) {
    if (entry.conversationId !== paid || entry.kind !== RUNNER_RECORDS.turn) continue;
    const data = entry.data as { usd?: number | null; awaitingCharge?: AwaitingCharge } | undefined;
    if (!data?.awaitingCharge) continue;
    keyed++;
    if (data.awaitingCharge.unitLimit !== undefined && (data.usd === null || typeof data.usd === "number")) bounded = true;
  }
  return bounded && keyed > 1;
}

// Only turns with a receipt can have been amended.
function hasReceipts(entries: readonly EntryLike[]): boolean {
  return entries.some(e => e.kind === RUNNER_RECORDS.turn && (e.data as { awaitingCharge?: unknown } | undefined)?.awaitingCharge);
}

export async function usageReports(store: Pick<Store, "settings">, runId: string, entries: readonly EntryLike[], sampling = false): Promise<ReceiptReports | null> {
  if (!hasReceipts(entries)) return { committed: [], mismatches: [] };
  try {
    return await receiptReports(store.settings, runId);
  } catch (error) {
    // A sample can finalize the cut from its lines. Only a display read may
    // retain a receipt at its ceiling while the report is unavailable.
    if (sampling || !receiptProjection(entries)) throw error;
    return null;
  }
}

/** The reads usageIn makes of run `runId`, made in its snapshot ahead of the build: its row, its launch, its journal, its
 *  decisions, its computers and its claims' attempts. Reads alone: nothing is priced here. */
async function usageReadsAhead(store: Store, runId: string): Promise<void> {
  const run = await store.runs.get(runId);
  if (!run || !FINAL_STATES.includes(run.state)) return;
  const launch = await launchOf(store, runId);
  if (run.importedFrom || launch?.native || launch?.sdk) return;
  const records = await journalRecords(store.readJournal(runId), BACKGROUND_CONTEXT);
  await usageReports(store, runId, records.entries as readonly EntryLike[]);
  await operatorDecisions(store, runId);
  // Read whether the build asks for them or not: a read the build makes and this did not is a miss.
  await decisionsOverStore(store, runId, BACKGROUND_CONTEXT).catch(() => undefined);
  if (store.computerIntervals) await store.computerIntervals.forRun(runId);
  if (store.runAttempts) await store.runAttempts.forRun(runId);
}

/** `entries` as /usage bills them: a paid call the runner recorded a charge mismatch for at the runner's amount, a source
 *  whose redirect was refused included (reportedTools over the runner ledger row's mismatches). The run read's figures
 *  that leave out a call with no figure (store-view.ts knownLinesOverStore, paidPartsOverStore) read these, so a call
 *  /usage bills is never left out of them as one with none. */
export async function billedEntries(store: Pick<Store, "settings">, runId: string, entries: EntryLike[], checked?: ReceiptReports | null, correctAmounts = true): Promise<EntryLike[]> {
  const reports = checked === undefined ? await usageReports(store, runId, entries) : checked;
  return reports ? reportedEntries(entries, reports, correctAmounts) : entries;
}

/** `entries` as the run read prices them: its tools split, its known lines and its bound alike. A same-receipt amount
 *  disagreement keeps the receipt's acknowledged booking unless the job (`job`, its own entries) has a paid call with no
 *  price but the runner's; then every amount is the runner's. When only a learning turn has such a call, every learning
 *  receipt with a disagreement takes the runner's amount, not only that call's, and the job's receipts keep their
 *  acknowledged bookings. A redirect always applies. */
export function gapPricedEntries(entries: EntryLike[], reports: ReceiptReports, job: readonly EntryLike[] = entries): EntryLike[] {
  if (unpricedPaidCalls(job).size) return reportedEntries(entries, reports);
  if (entries === job || !unpricedPaidCalls(entries).size) return reportedEntries(entries, reports, false);
  const own = new Set<string>();
  for (const entry of job) {
    const key = entry.kind === RUNNER_RECORDS.turn ? (entry.data as { awaitingCharge?: { key?: unknown } } | undefined)?.awaitingCharge?.key : undefined;
    if (typeof key === "string") own.add(receiptDigest(key));
  }
  return reportedEntries(entries, { ...reports, mismatches: reports.mismatches.filter(m => m.intended !== m.observed || !own.has(m.intended)) });
}

/** Lower the source ceiling first, then undo confirmed copies. A folded
 * destination has a price in the journal even when no price belongs to it. */
export function reportedEntries(entries: EntryLike[], reports: ReceiptReports, correctAmounts = true): EntryLike[] {
  const priced = reports.committed.length ? receiptProjection(entries)?.(reports) : undefined;
  // For a priced journal the run read keeps a same-receipt disagreement
  // at the acknowledged amount. A redirect changes the receipt itself.
  const mismatches = correctAmounts ? reports.mismatches : reports.mismatches.filter(m => m.intended !== m.observed);
  return reportedTools(priced ?? entries, mismatches);
}

/** Only the displayed total withholds an ambiguous price. The paid line
 * still carries the recorded charge: treating it as cut would absorb it. */
export function displayReceipts(entries: readonly EntryLike[], pending: ReceiptReports["pendingRedirects"]): readonly EntryLike[] {
  if (!pending?.length) return entries;
  const paid = sessionConversations(entries).get(TOOL_SESSION);
  if (paid === undefined) return entries;
  const destinations = new Set(pending.map(m => m.observed));
  const positive = new Set(pending.filter(m => m.usd > 0).map(m => m.observed));
  return entries.map(entry => {
    if (entry.conversationId !== paid || entry.kind !== RUNNER_RECORDS.turn) return entry;
    const data = entry.data as { turn?: number; usd?: number | null; awaitingCharge?: AwaitingCharge } | undefined;
    if (!data?.awaitingCharge) return entry;
    const receipt = receiptDigest(data.awaitingCharge.key);
    if (!destinations.has(receipt)) return entry;
    // Whether copied or independent, a recorded zero beside a zero
    // report leaves exactly the same total.
    if (data.usd === 0 && !positive.has(receipt)) return entry;
    return { ...entry, data: { turn: data.turn, usd: null } };
  });
}

/** Correct the usage copy only. The journal reader has already folded the first
 * charge into each turn. Undo a redirected fold on its destination, then let an
 * independent charge on that receipt fold normally. */
export function reportedTools(entries: EntryLike[], mismatches: ReceiptReports["mismatches"]): EntryLike[] {
  if (!mismatches.length) return entries;
  const paid = entries.find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown })?.key === TOOL_SESSION)?.data as { conversation?: unknown } | undefined;
  if (!paid) return entries;
  const conversation = Number(paid.conversation);
  const intended = new Map(mismatches.map((m) => [m.intended, m.usd]));
  const redirected = new Map<string, Map<string, number>>();
  for (const { observed, intended, usd, report, refused } of mismatches) {
    if (observed === intended) continue;
    const misplaced = redirected.get(observed) ?? new Map<string, number>();
    redirected.set(observed, misplaced);
    // A refused redirect wrote no copy on the other receipt: its turn is folded again with nothing set aside, so a
    // report there at the same amount is that receipt's own and counts.
    if (refused) continue;
    const digest = report ?? reportDigest(observed, usd);
    misplaced.set(digest, (misplaced.get(digest) ?? 0) + 1);
  }
  const tools = new Set<number>();
  const reports = new Map<number, EntryLike[]>();
  for (const entry of entries) {
    if (Number(entry.conversationId) !== conversation) continue;
    const data = entry.data as { turn?: number; tool?: string; on_model_key?: boolean } | undefined;
    if (typeof data?.turn !== "number") continue;
    if (entry.kind === RUNNER_RECORDS.request && !data.on_model_key && data.tool !== COMPUTE_TOOL && data.tool !== "browser") tools.add(data.turn);
    if (entry.kind === "runner.charge") {
      const group = reports.get(data.turn) ?? [];
      group.push(entry);
      reports.set(data.turn, group);
    }
  }
  return entries.map((entry) => {
    if (Number(entry.conversationId) !== conversation || entry.kind !== RUNNER_RECORDS.turn) return entry;
    const data = entry.data as { turn?: number; awaitingCharge?: { key?: string } } | undefined;
    if (typeof data?.turn !== "number" || typeof data.awaitingCharge?.key !== "string") return entry;
    const key = data.awaitingCharge.key;
    const receipt = receiptDigest(key);
    const usd = intended.get(receipt);
    if (usd !== undefined && tools.has(data.turn)) {
      intended.delete(receipt);
      // The runner's report replaces the turn's figure, and its booked one with it (a lost claim's cut, booked at its
      // hold): every reader of a turn's cost reads a booked figure first (turnCostOf), as a folded charge does
      // (reportedTurns).
      const { bookedUsd: _booked, ...kept } = data as typeof data & { bookedUsd?: unknown };
      return { ...entry, data: { ...kept, usd } };
    }
    const misplaced = redirected.get(receipt);
    if (!misplaced) return entry;
    // The destination's own report may occur on either side of the redirect.
    // Re-fold just this turn, without the misdirected report.
    const own = (reports.get(data.turn) ?? []).filter((report) => {
      const charge = report.data as { key?: string; usd?: number };
      if (charge.key !== key || typeof charge.usd !== "number") return false;
      const digest = reportDigest(receipt, charge.usd);
      const remaining = misplaced.get(digest) ?? 0;
      if (!remaining) return true;
      misplaced.set(digest, remaining - 1);
      return false;
    });
    const original = { ...entry, data: { ...data, usd: null } };
    return reportedTurns([original, ...own])[0]!;
  });
}

/** The host settles every operator decision. An ordinary workflow also records its tokens and a
 *  ranking records a paid call. Keep those details and supply only the missing calls from the
 *  same attempt's host total. Only priced, billable settlements carry booking evidence. */
export function includeOperatorDecisions(booked: ReturnType<typeof usageLinesOf> & OperatorOverlap, decisions: Awaited<ReturnType<typeof operatorDecisions>>,
  attempts: readonly RunAttemptRow[], boundaries?: readonly UsageTurnBoundary[]) {
  if (!decisions) return;
  const charges: LedgerCharge[] = [];
  const groups = new Map<string, { tag: AttemptTag; missing: number; balance: number; unpriced: number; tools?: RunUsageLine }>();
  const byEpoch = new Map(attempts.map(row => [row.epoch, row.attempt]));
  for (const [epoch, cost] of Object.entries(decisions)) {
    const attempt = byEpoch.get(Number(epoch)) ?? null;
    const turnId = boundaries?.findLast(boundary => boundary.afterEpoch < Number(epoch))?.turnId;
    const tag = { attempt, ...(turnId && { turnId }), billable: cost.billable };
    if (turnId && cost.billable && cost.usd !== null && cost.bookings) {
      let left = actualMicros(cost.usd) ?? 0;
      for (const { id, usd } of cost.bookings) {
        const providerMicros = Math.min(left, actualMicros(usd) ?? 0);
        if (providerMicros > 0) charges.push({ entry: -1, id, turnId, provider: "typesafe", providerMicros });
        left -= providerMicros;
      }
    }
    const key = attemptKey(tag);
    const group = groups.get(key) ?? { tag, missing: 0, balance: 0, unpriced: 0 };
    const ranks = booked.rankTags.get(Number(epoch));
    const matched = new Set(cost.unpricedRanks?.filter(tag => ranks?.has(tag)));
    const overlap = Math.min(cost.unpriced ?? 0, matched.size);
    group.missing += cost.calls - overlap;
    group.balance += cost.usd ?? cost.so_far_usd ?? 0;
    group.unpriced += (cost.unpriced ?? 0) - overlap;
    groups.set(key, group);
  }
  for (const line of booked.lines) {
    // Pending reports overlap host decisions only by rank tag. Their quantity cannot cancel an unrelated call.
    if (line.charged_by !== "typesafe" || line.absorbed || booked.pending.has(line)) continue;
    const group = groups.get(attemptKey(line));
    if (!group) continue;
    if (line.meter === "tools") group.tools = line;
    else if (line.meter !== "tokens" || line.provider !== "jev") continue;
    group.missing -= line.requests ?? line.quantity ?? 0;
    const bookedCost = usageParts(line);
    group.balance -= bookedCost?.known ?? 0;
    group.unpriced -= bookedCost?.unpriced ?? 0;
  }
  for (const { tag, missing, balance, unpriced, tools } of groups.values()) {
    const extra = Math.max(0, Math.round(balance * 1e12) / 1e12);
    if (!extra && unpriced <= 0 && missing <= 0) continue;
    const part = { known: extra, unpriced: Math.max(0, unpriced), bounded: 0, atMost: 0 };
    booked.total = costWordsOf([usageParts(booked.total), part]);
    if (tools) {
      tools.quantity = (tools.quantity ?? 0) + Math.max(0, missing);
      Object.assign(tools, costWordsOf([usageParts(tools), part]));
    } else {
      booked.lines.push({ ...tag, meter: "tools", model: null, provider: "typesafe", charged_by: "typesafe",
        quantity: Math.max(0, missing), unit: "call", basis: extra || unpriced <= 0 ? "reported" : "unpriced", ...costWordsOf([part]) });
    }
  }
  return charges;
}

/** Run `runId`'s usage over `snapshot`'s reads (runUsageOverStore). */
async function usageIn(snapshot: Store, runId: string, boundaries?: readonly UsageTurnBoundary[], ledgerCharges?: LedgerCharge[], pending?: string[], journalThrough?: JournalThrough, unknowns?: Map<RunUsageLine, string[]>): Promise<RunUsage | undefined> {
  const run = await snapshot.runs.get(runId);
  if (!run) return undefined;
  const ended = FINAL_STATES.includes(run.state) && run.endedAt !== null ? new Date(run.endedAt).toISOString() : null;
  const none = (reason: UsageReason): RunUsage => ({ run_id: runId, ended_at: reason === "running" ? null : ended, currency: "USD", total: null, lines: null, browser_sessions: null, browser_sends: null, computer_intervals: null, infra_usd: null, reason });
  if (!boundaries && !FINAL_STATES.includes(run.state)) return none("running");
  const launch = await launchOf(snapshot, runId);
  if (run.importedFrom || launch?.native || launch?.sdk) return none("not_booked");
  const records = await journalRecords(snapshot.readJournal(runId), BACKGROUND_CONTEXT);
  const turns = reflectRanges(records.submissions ?? [], records.entries);
  const job = records.entries.filter((entry) => !inReflect(turns, Number(entry.id))) as EntryLike[];
  // An active sample keeps its original mismatch-only read and failure semantics.
  const reports = ended ? await usageReports(snapshot, runId, job, boundaries !== undefined) : undefined;
  const entries = reports !== undefined ? await billedEntries(snapshot, runId, job, reports)
    : reportedTools(job, hasReceipts(job) ? (await receiptReports(snapshot.settings, runId)).mismatches : []);
  if (pending) {
    const paid = entries.find(e => e.kind === KINDS.sessionKey && (e.data as { key?: string })?.key === TOOL_SESSION);
    if (paid) {
      const id = Number((paid.data as { conversation: number }).conversation);
      for (const step of pendingToolSteps(entries.filter(e => Number(e.conversationId) === id))) pending.push(step);
    }
  }
  // A workflow's decision receipts, read only when it made a decision: the model and provider each was answered on.
  const receipts = booksDecisions(entries) ? new Map((await decisionsOverStore(snapshot, runId, BACKGROUND_CONTEXT)).map((receipt) => [receiptIdOf(receipt), receipt])) : undefined;
  // Its computers in the same snapshot, an open one's time counted up to now; a store that keeps none (a test's) reads
  // as none made.
  const rows = snapshot.computerIntervals ? await snapshot.computerIntervals.forRun(runId) : [];
  // Its claims' attempts in the same snapshot; a store that keeps none (a test's) reads as a run of no attempts.
  const attempts = snapshot.runAttempts ? await snapshot.runAttempts.forRun(runId) : [];
  buildsOutside.seen?.("usage");
  const operator = await operatorDecisions(snapshot, runId);
  const prefixes = journalThrough && new JournalPrefixes(launch?.features?.turn_budget_v1 ? turnRate(launch.turnRates, runId) : rateOfLimits(launch?.limits),
    prefixSessions(entries, !!launch?.pane), await runAbsorbed(snapshot, runId));
  const overlap: OperatorOverlap = { rankTags: new Map(), pending: new Set() };
  const booked = { ...overlap, ...usageLinesOf(entries, launch, receipts, { rows, at: Date.now() }, attempts, records.entries as unknown as readonly EntryLike[], { ended: FINAL_STATES.includes(run.state), uncheckedReceipts: reports === null, pendingRedirects: reports?.pendingRedirects, boundaries, ledgerCharges, prefixes, ...(unknowns && { unknowns }), operator, overlap }) };
  if (prefixes) {
    // Every entry of the run, its compile rounds' too, numbers each session's requests (JournalPrefixes.write).
    const all = records.entries as unknown as readonly EntryLike[];
    const compile = (id: number) => inReflect(turns, id);
    prefixes.write(entries, journalThrough!, undefined, all, compile);
    if (unknowns instanceof AdmissionSteps && unknowns.size) {
      unknowns.through = overlap => prefixes.write(entries, Object.create(null), overlap, all, compile);
    }
  }
  const hostCharges = includeOperatorDecisions(booked, operator, attempts, boundaries);
  if (hostCharges && ledgerCharges) ledgerCharges.push(...hostCharges);
  const { lines, total } = unbookedCli(records.entries as never) ? unbookedModelLine(booked, launch) : booked;
  const computers = computerIntervalsOf(rows, attempts);
  const sends = sendCountsOf(records.entries as unknown as readonly EntryLike[]);
  return { run_id: runId, ended_at: ended, currency: "USD", total, lines, browser_sessions: jobSessions(entries, records.entries as unknown as readonly EntryLike[], attempts), browser_sends: lines === null ? null : { count: sends.count, refused: sends.refused }, computer_intervals: computers, infra_usd: infraUsdOf(lines), reason: null };
}

/** A CLI run whose model answered with no request booked (unbookedCli: its model requests went past its proxy) as its
 *  lines say it (runusage/11): what was booked, its paid calls and its computers' time, as for any run, and one `tokens`
 *  line for its model whose cost is unknown, one charge with no price (`usd` null, `so_far_usd` 0, `unpriced` 1), as its
 *  usage row says it. The cap held nothing for it (`held_usd` null). The total is unknown with it, beside what is known. Before, the run had no lines (`not_booked`), so
 *  a host waited on a figure for the calls and time that would never come. */
function unbookedModelLine(booked: { lines: RunUsageLine[]; total: CostWords }, launch: Pick<RunLaunch, "model"> | undefined): { lines: RunUsageLine[]; total: CostWords } {
  const model = launch?.model?.modelId ?? null;
  const upstream = upstreamOf(model, launch);
  const chargedBy = chargedByOf(model, upstream, undefined, launch);
  const line: RunUsageLine = { meter: "tokens", model, provider: upstream, charged_by: chargedBy?.provider ?? null, ...(chargedBy?.fallback ? { charged_by_fallback: true as const } : {}), quantity: null, unit: "token", basis: "unpriced", attempt: null, billable: true, usd: null, so_far_usd: 0, unpriced: 1, held_usd: null, requests: 0 };
  return { lines: [line, ...booked.lines], total: costWordsOf([usageParts(booked.total)], 1) };
}

/** A purged run's usage as GET /runs/{run_id}/usage answers it (runusage/8): the answer its purge kept (keptRunUsage),
 *  with its run's id, `purged` and when. */
export type PurgedRunUsage = RunUsage & { purged: true; purged_at: string };

/** What a run's purge keeps of its usage (PurgeKept.usage): its answer as served now (servedRunUsage: every name cut),
 *  less its `run_id`, which its tombstone's row holds. Null when none can be read: a run withheld (its sign-in can't be
 *  read back here), whose usage route answers 403 before the purge and 410 after it. Read before anything of the run
 *  goes (agent-delete.ts purgeOneOrRefuse), so its journal and sign-ins are still there. */
export async function keptRunUsage(deps: { serverSecrets: () => string[]; signIns?: SignInReader; sealKey: Buffer | undefined }, store: Store, runId: string): Promise<Omit<RunUsage, "run_id"> | null> {
  let usage: RunUsage | undefined;
  try {
    usage = await servedRunUsage(deps, store, runId);
  } catch (error) {
    if (error instanceof ApiError && error.code === "forbidden") return null;
    throw error;
  }
  if (!usage) return null;
  const { run_id: _, ...kept } = usage;
  return kept;
}

/** A purged run's usage from what its purge kept (keptRunUsage), on its tombstone `row`: undefined when it kept none (a
 *  run withheld, or a tombstone from before runusage/8). */
export function purgedRunUsage(row: { id: string; purgedAt: number | null; metrics: unknown }): PurgedRunUsage | undefined {
  if (row.purgedAt === null) return undefined;
  const kept = (row.metrics as { purged?: { usage?: unknown } } | null)?.purged?.usage;
  if (kept === null || typeof kept !== "object" || Array.isArray(kept)) return undefined;
  return { run_id: row.id, ...(kept as Omit<RunUsage, "run_id">), purged: true, purged_at: new Date(row.purgedAt).toISOString() };
}

/** Run `runId`'s usage lines as served: each name taken from its record (a model, its provider, a tool's charger) through
 *  the run's cut, as its trace serves a model's name, since a decision provider or a tool names itself in what it
 *  returns. A run withheld (its sign-in can't be read back here) is refused (403), as its trace is. */
export async function servedRunUsage(deps: { serverSecrets: () => string[]; signIns?: SignInReader; sealKey: Buffer | undefined }, store: Store, runId: string): Promise<RunUsage | undefined> {
  if ((await runCutValues(deps, store, runId)) === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  const usage = await runUsageOverStore(store, runId);
  // The cut after the read: it only grows, so it holds every value the read could have seen.
  const cut = await runCutValues(deps, store, runId);
  if (cut === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  if (!usage?.lines) return usage;
  const said = (text: string | null) => (text === null ? null : redacted(text, cut.values));
  // A browser session's words too, every one its records keep: its provider names it, and the provider's record says the rest.
  const session = (one: RunBrowserSession): RunBrowserSession => ({
    ...one,
    provider: redacted(one.provider, cut.values),
    tag: redacted(one.tag, cut.values),
    provider_session_id: said(one.provider_session_id),
    started_at: said(one.started_at),
    ended_at: said(one.ended_at),
    release_reason: said(one.release_reason),
    provider_record: one.provider_record && { ...one.provider_record, started_at: said(one.provider_record.started_at), ended_at: said(one.provider_record.ended_at) },
  });
  return {
    ...usage,
    lines: usage.lines.map((line) => ({ ...line, model: said(line.model), provider: said(line.provider), charged_by: said(line.charged_by), ...(line.gpu_type === undefined ? {} : { gpu_type: said(line.gpu_type) }) })),
    browser_sessions: usage.browser_sessions && usage.browser_sessions.map(session),
    // A computer's words too: its provider's id for it is the provider's, which a run's own tools can name.
    computer_intervals: usage.computer_intervals && usage.computer_intervals.map((one) => ({
      ...one,
      provider: redacted(one.provider, cut.values),
      provider_id: redacted(one.provider_id, cut.values),
      kind: said(one.kind),
      gpu: one.gpu && { ...one.gpu, type: said(one.gpu.type) },
    })),
  };
}

/** What a usage read that answers before the run's cut is made adds: `text_not_ready` on the whole, and on each line,
 *  session or computer the fields whose name it withholds (`names_not_ready`), so a null there is never read as no name. */
export type NamesNotReady = { names_not_ready?: string[] };
export type NotReadyUsage = Omit<RunUsage, "lines" | "browser_sessions" | "computer_intervals"> & {
  text_not_ready: { retry_after_ms: number; message: string };
  lines: (RunUsageLine & NamesNotReady)[] | null;
  browser_sessions: (Omit<RunBrowserSession, "provider" | "tag"> & { provider: string | null; tag: string | null } & NamesNotReady)[] | null;
  computer_intervals: (Omit<ComputerIntervalLine, "provider" | "provider_id"> & { provider: string | null; provider_id: string | null } & NamesNotReady)[] | null;
};

/** Whether `text` is an instant and nothing else, written just as a Date writes itself. */
const plainTime = (text: string): boolean => {
  const at = new Date(text);
  return Number.isFinite(at.getTime()) && at.toISOString() === text;
};

/** servedRunUsage's answer for a run whose cut is not made yet (not-ready.ts): every figure as its booking has it, and a
 *  name only when the whole of it is one this server knows by itself (own-names.ts). Any other is null and named in
 *  `names_not_ready`, each judged alone; so is every other field the cut touches. A run withheld because what it was
 *  handed can't be read back is refused (403), as on every read. */
export async function usageNotReady(deps: Parameters<typeof servedRunUsage>[0], store: Store, runId: string, names: OwnNames): Promise<RunUsage | NotReadyUsage | undefined> {
  if (await handedUnreadable(deps, store, runId)) throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  const usage = await runUsageOverStore(store, runId);
  if (!usage) return undefined;
  const withheld = new Set<string>();
  const own = (field: string, name: string | null, known?: ReadonlySet<string>): string | null => {
    if (name === null || name === "" || known?.has(name)) return name;
    withheld.add(field);
    return null;
  };
  // A time is served when the whole of it is one instant, written as this server writes them: it can hold no other word.
  const time = (field: string, at: string | null): string | null => (at !== null && plainTime(at) ? at : own(field, at));
  const marked = <T extends object>(one: T): T & NamesNotReady => {
    const fields = [...withheld];
    withheld.clear();
    return fields.length ? { ...one, names_not_ready: fields } : one;
  };
  return {
    ...usage,
    text_not_ready: { retry_after_ms: CUT_RETRY_MS, message: notReadyMessage(undefined) },
    lines: usage.lines && usage.lines.map((line) => marked({
      ...line, model: own("model", line.model, names.models), provider: own("provider", line.provider, names.providers), charged_by: own("charged_by", line.charged_by, names.providers),
      ...(line.gpu_type === undefined ? {} : { gpu_type: own("gpu_type", line.gpu_type, names.gpus) }),
    })),
    browser_sessions: usage.browser_sessions && usage.browser_sessions.map((one) => marked({
      ...one, provider: own("provider", one.provider, names.providers), tag: own("tag", one.tag), provider_session_id: own("provider_session_id", one.provider_session_id),
      started_at: time("started_at", one.started_at), ended_at: time("ended_at", one.ended_at), release_reason: own("release_reason", one.release_reason),
      provider_record: one.provider_record && { ...one.provider_record, started_at: time("provider_record.started_at", one.provider_record.started_at), ended_at: time("provider_record.ended_at", one.provider_record.ended_at) },
    })),
    computer_intervals: usage.computer_intervals && usage.computer_intervals.map((one) => marked({
      ...one, provider: own("provider", one.provider, names.providers), provider_id: own("provider_id", one.provider_id), kind: own("kind", one.kind, names.kinds),
      gpu: one.gpu && { ...one.gpu, type: own("gpu.type", one.gpu.type, names.gpus) },
    })),
  };
}

/** Round the cumulative line once, half up. The seventh decimal digit decides the tie
 * before binary multiplication can move it. String uses fixed notation in this range. */
function actualMicros(usd: number): number | null {
  if (!Number.isFinite(usd) || usd < 0 || usd > Number.MAX_SAFE_INTEGER / 1e6) return null;
  if (usd < 1e-6) return usd < 5e-7 ? 0 : 1;
  const [whole, fraction = ""] = String(usd).split(".");
  const micros = Number(whole + fraction.padEnd(6, "0").slice(0, 6)) + (Number(fraction[6]) >= 5 ? 1 : 0);
  return Number.isSafeInteger(micros) ? micros : null;
}

/** Use the same corrected records and billed groups as the journal observation.
 * Only a contiguous prefix survives in a cut. Concurrent replies may leave a
 * hole, in which case later bookings stay unproven until it closes. */
class AdmissionSteps extends Map<RunUsageLine, string[]> {
  through?: (overlap: Record<string, number>) => JournalThrough;
}

/** The conversation each session's prefix is proven from: the session keys, and on a pane (only its stored launch
 * says so) PANE_SESSION from ROOT, where its model's records are. A key naming "pane" elsewhere, or ROOT under another
 * key, leaves the pane with no prefix. Every key entry is read, not only the first for each key. */
function prefixSessions(entries: readonly EntryLike[], pane: boolean): ReadonlyMap<string, number> {
  const sessions = sessionConversations(entries);
  if (!pane) return sessions;
  const own = new Map(sessions);
  const conflict = entries.some((e) => {
    if (e.kind !== KINDS.sessionKey) return false;
    const { key, conversation } = (e.data ?? {}) as { key?: unknown; conversation?: unknown };
    return (key === PANE_SESSION) !== (Number(conversation) === ROOT_CONVERSATION_ID);
  });
  if (conflict) own.delete(PANE_SESSION);
  else own.set(PANE_SESSION, ROOT_CONVERSATION_ID);
  return own;
}

/** Whether any charger of a place names a provider in `absorbed`: the line's label (the server's room leaves it out,
 *  store/turn-limits.ts), the provider the request was admitted against (the run cap keeps an absorbed one whatever
 *  deployment served it, run-cap.ts), or the provider of the host that served it. */
function anyAbsorbed(absorbed: ReadonlySet<string>, ...chargers: unknown[]): boolean {
  return absorbed.size > 0 && chargers.some((charger) => typeof charger === "string" && charger !== "" && absorbed.has(charger));
}

class JournalPrefixes {
  private readonly figures = new Map<number, Map<number, number>>();
  /** `absorbed`: the run's platform-absorbed providers (runAbsorbed). A place any side calls absorbed counts $0 in a
   *  prefix's amount: the room the server gives the runner leaves an absorbed line out by its label, while the cap's own
   *  prefix sum leaves out the places it books to an absorbed charger. A figure one side left out and the other kept
   *  would be credited against a charge it never counted, so the amount keeps only places neither side absorbs. Only
   *  ever lowers the amount: a lower amount credits less, so the cap counts more of what it booked. */
  constructor(private readonly rateOf: Rate | undefined, private readonly sessions: ReadonlyMap<string, number>,
    private readonly absorbed: ReadonlySet<string> = new Set()) {}

  include(records: readonly EntryLike[], provider: string | undefined, billed: number | null, meter: "tokens" | "tools") {
    // A line is rounded once. Never grant more overlap than the line proves.
    const rate = this.rateOf?.(provider, meter) ?? 1;
    let remaining = Math.floor((billed === null ? 0 : actualMicros(billed) ?? 0) * rate);
    const requests = new Map<string, unknown>();
    for (const record of records) {
      const data = record.data as { turn?: number; usd?: number; givenBack?: boolean; unsent?: boolean; charged_by?: unknown; servedHost?: unknown };
      const id = record.conversationId, n = data?.turn;
      if (id === undefined || !n || !Number.isSafeInteger(n) || n < 1) continue;
      const key = id + ":" + n;
      if (record.kind === RUNNER_RECORDS.request) requests.set(key, data.charged_by);
      if (record.kind !== RUNNER_RECORDS.turn || !requests.has(key)) continue;
      const chargedBy = requests.get(key);
      requests.delete(key);
      const cost = data.givenBack || data.unsent ? { usd: 0, atMost: false } : turnCostOf(data);
      if (cost.usd === null || cost.atMost || (billed === null && cost.usd !== 0)) continue;
      const served = typeof data.servedHost === "string" ? servedProviderOfHost(data.servedHost) : undefined;
      const absorbedHere = anyAbsorbed(this.absorbed, provider, chargedBy, served);
      const rated = absorbedHere ? 0 : Math.min(remaining, Math.floor(cost.usd * 1e6 * rate));
      if (!Number.isSafeInteger(rated) || rated < 0) continue;
      const figures = this.figures.get(id) ?? new Map<number, number>();
      if (figures.has(n)) continue;
      figures.set(n, rated);
      this.figures.set(id, figures);
      remaining -= rated;
    }
  }

  /** Each session's proven prefix into `result`. Its request numbers are read over `all`, every entry of the run, its
   *  compile rounds' too (`compile`: whether an entry is in one), as the runner numbers them, so a compile round leaves no
   *  gap. A compile request's number is a slot in the prefix that adds $0 to it, named in its `free`: compile spend is
   *  never in usage, so a reader of the prefix (the kernel's admission, learning's guard room) still charges it, never
   *  credits it against the prefix's amount, and ordinary requests on either side of the round stay proven. Any other
   *  number with no settled figure still ends the prefix. `overlap`: reservations by ledger id, each of which can bridge a
   *  gap at its request's number; the ordinary prefix stops at the first unknown. */
  write(entries: readonly EntryLike[], result: JournalThrough, overlap?: Record<string, number>, all: readonly EntryLike[] = entries, compile: (id: number) => boolean = () => false) {
    const requests = new Map<number, number[]>();
    const slots = new Map<number, Set<number>>();
    const seen = new Set<number>();
    for (const e of all) {
      if (e.kind !== RUNNER_RECORDS.request || e.conversationId === undefined) continue;
      const numbers = requests.get(e.conversationId) ?? [];
      const { turn, ledgerId } = e.data as { turn?: number; ledgerId?: string };
      const n = turn ?? NaN;
      numbers.push(n);
      // Only a reservation proved here can bridge a gap. The ordinary prefix stops at the first unknown.
      if (overlap && turn && ledgerId && Object.hasOwn(overlap, ledgerId)) {
        const figures = this.figures.get(e.conversationId) ?? new Map<number, number>();
        if (!figures.has(turn)) figures.set(turn, overlap[ledgerId]!);
        this.figures.set(e.conversationId, figures);
      }
      requests.set(e.conversationId, numbers);
      if (compile(Number(e.id))) slots.set(e.conversationId, (slots.get(e.conversationId) ?? new Set<number>()).add(n));
    }
    for (const [key, id] of this.sessions) {
      const figures = this.figures.get(id);
      if (seen.has(id) || !bookingNumbersValid(requests.get(id) ?? []) || !figures) continue;
      seen.add(id);
      const free = slots.get(id);
      let through = 0, rated = 0;
      while (figures.has(through + 1) || free?.has(through + 1)) rated += figures.get(++through) ?? 0;
      const proved = [...(free ?? [])].filter((n) => n <= through).sort((a, b) => a - b);
      if (through && Number.isSafeInteger(rated)) result[key] = { through, rated, ...(proved.length && { free: proved }) };
    }
    return result;
  }
}

/** The providers run `runId`'s prefixes count at $0 (JournalPrefixes): this server's absorbed ones (absorbed.ts
 *  platformAbsorbed), less every name the run's own MCP servers book under (each saved server, each its revision grants
 *  or pins, each its pane pinned at its start), the same set the runner's claim budget leaves out (store/turn-limits.ts
 *  absorbedFor). */
async function runAbsorbed(store: Store, runId: string): Promise<ReadonlySet<string>> {
  if (absorbedProviders(process.env).size === 0) return new Set();
  const run = await store.runs.get(runId);
  const revision = run ? await store.agents.revision(run.revisionId) : undefined;
  const launch = await launchOf(store, runId);
  const saved = (await store.mcp.servers()).map((one) => one.name);
  const own = ownMcpChargers(saved, (revision?.body as { tools?: unknown } | undefined)?.tools, revision?.mcpPin, launch?.paneMcpPin);
  return platformAbsorbed(process.env, own);
}

/** A matched hold bounds admission only. Missing answers stay unknown for billing. */
export async function boundedJournal(store: Store, runId: string, turnId: string, boundaries: readonly UsageTurnBoundary[],
  lines: UsageCutLine[], originals: RunUsageLine[], unknowns: Map<RunUsageLine, string[]>) {
  const charges = await keptCharges(store, runId, turnId);
  const overlap: Record<string, number> = Object.create(null);
  let reserved = 0;
  const projected = [...lines];
  for (const [index, line] of lines.entries()) {
    const source = originals[index]!;
    if (boundaries.length > 1 && !(source as RunUsageLine & { turnId?: string }).turnId) return;
    if (!line.billable || line.providerMicros !== null) continue;
    const count = source.unpriced;
    if (line.turnId !== turnId || !count || count < 1 || line.on_model_key) return;
    const known = actualMicros(source.so_far_usd ?? 0);
    if (known === null) return;
    const ids = unknowns.get(source);
    if (ids?.length === count && ids.every(Boolean)) {
      for (const id of ids) {
        const amount = charges.get(id);
        if (!amount || overlap[id]) return;
        overlap[id] = amount;
        reserved += amount;
      }
    } else if (ids === undefined && line.charged_by === "typesafe" && line.meter === "tools") {
      const group = await decisionRoom(store, runId, turnId, boundaries, charges, count, known);
      if (!group) return;
      for (const [id, amount] of group.bookings) {
        if (overlap[id]) return;
        overlap[id] = amount;
      }
      reserved += group.reserved;
    } else return;
    projected[index] = { ...line, providerMicros: known };
  }
  return reserved > 0 && Number.isSafeInteger(reserved) ? { lines: projected, reserved, overlap } : undefined;
}

// Match the entire decision epoch including retries. A missing reply still has no price.
async function decisionRoom(store: Store, runId: string, turnId: string, boundaries: readonly UsageTurnBoundary[],
  charges: Map<string, number>, unpriced: number, known: number) {
  const allowance = await store.settings.get(`runner-jev.${runId}`) as {
    decisions?: Record<number, CostWords & { billable: boolean; calls: number; bookings?: { id: string; usd: number }[] }>;
  } | undefined;
  const bookings = new Map<string, number>();
  let missing = 0, subtotal = 0, reserved = 0;
  for (const [epoch, decision] of Object.entries(allowance?.decisions ?? {})) {
    if (!decision.billable || decision.usd !== null ||
        boundaries.findLast(b => b.afterEpoch < Number(epoch))?.turnId !== turnId) continue;
    const group = [...charges].filter(([id]) => id.startsWith(`decision:${epoch}:`));
    const priced = decision.bookings ?? [];
    if (!decision.unpriced || group.length !== decision.calls || priced.length + decision.unpriced !== group.length) return;
    const knownIds = new Set(priced.map(b => b.id));
    if (knownIds.size !== priced.length || priced.some(b => !group.some(([id]) => id === b.id))) return;
    missing += decision.unpriced;
    subtotal += decision.so_far_usd ?? 0;
    for (const [id, micros] of group) {
      bookings.set(id, micros);
      if (!knownIds.has(id)) reserved += micros;
    }
  }
  if (missing === unpriced && actualMicros(subtotal) === known && reserved > 0) return { bookings, reserved };
}

/** Full journal replacement. Time comes only from the two interval producers. An upper
 * bound is unresolved evidence, never measured cost. A later amendment keeps its original turn. */
export async function usageJournalSample(store: Store, runId: string, now = Date.now()): Promise<UsageSourceSample | undefined> {
  return store.snapshot(async snapshot => {
    const head = await snapshot.usageSnapshots.head(runId);
    const run = await snapshot.runs.get(runId);
    if (!head || !run || run.purgedAt !== null) return undefined;
    const boundaries = await snapshot.usageSnapshots.turns(runId);
    const ledgerCharges: LedgerCharge[] = [];
    const journalThrough: JournalThrough = Object.create(null);
    // The set the prefixes below are figured with (usageIn reads the same), kept with the sample.
    const absorbed = await runAbsorbed(snapshot, runId);
    const pending: string[] = [];
    const unknowns = head.turnBudgetV1 && run.endedAt === null ? new AdmissionSteps() : undefined;
    const usage = await usageIn(snapshot, runId, boundaries, ledgerCharges, run.endedAt !== null ? pending : undefined, journalThrough, unknowns);
    let complete = !!usage?.lines;
    if (run.endedAt !== null && await snapshot.toolAdmissions.hasUnsettledTools(runId, pending)) complete = false;
    const lines: UsageCutLine[] = [];
    const originals: RunUsageLine[] = [];
    for (const line of usage?.lines ?? []) {
      if (line.meter !== "tokens" && line.meter !== "tools") continue;
      const { meter, provider, model, charged_by, charged_by_fallback, unit, basis, attempt, billable,
        billing, absorbed, tokens, not_metered_calls, on_model_key } = line;
      originals.push(line);
      const { turnId: attributed, pendingReport } = line as RunUsageLine & { turnId?: string; pendingReport?: boolean };
      if (!attributed && boundaries.length > 1) complete = false;
      const turnId = attributed ?? head.initialTurnId;
      const providerMicros = line.upper_bound || line.usd === null ? null : actualMicros(line.usd);
      if (billable && providerMicros === null) complete = false;
      const group = [meter, provider, model, charged_by, charged_by_fallback, attempt, billable, absorbed, on_model_key, turnId];
      // An unknown report and a priced call to the same provider are
      // separate lines, so the known amount stays visible.
      if (billing) group.push(billing);
      if (pendingReport) group.push("pending");
      const sourceLineId = createHash("sha256").update(JSON.stringify(group)).digest("hex");
      lines.push({
        sourceLineId, turnId, meter, provider, model, charged_by, charged_by_fallback, unit, basis, attempt, billable,
        ...(billing && { billing }), absorbed, tokens, not_metered_calls, on_model_key, providerMicros,
        quantity: line.quantity === null ? null : String(line.quantity),
      });
    }
    const admissionJournal = unknowns && !complete && usage?.lines
      ? await boundedJournal(snapshot, runId, head.turnId, boundaries, lines, originals, unknowns) : undefined;
    return { runId, source: "journal", revision: head.sequence + 1, turnId: head.turnId, claimEpoch: run.epoch,
      ...(admissionJournal && { admissionJournal: { ...admissionJournal,
        ...(unknowns?.through && { journalThrough: unknowns.through(admissionJournal.overlap) }) } }),
      observedThrough: new Date(now).toISOString(), complete, lines, unmatched: [], ...(Object.keys(journalThrough).length && { journalThrough }),
      ...(absorbed.size && { absorbed: [...absorbed].sort() }), ...await journalBookings(snapshot, runId, ledgerCharges) };
  });
}

/** Only for trusted reads after authorization. The retained cut survives removal of run_launch. */
export async function liveUsageOverStore(store: Store, runId: string, now = Date.now(), negotiatedOnly = false) {
  return store.snapshot(async snapshot => {
    const run = await snapshot.runs.get(runId);
    if (!run || !await snapshot.usageSnapshots.head(runId)) return undefined;
    const { cut, missing, coverage, completedTurn, live, calls, gateway } = await snapshot.usageSnapshots.latest(runId, now);
    if (negotiatedOnly && !live) return undefined;
    const ended = run.endedAt !== null;
    const final = isUsageFinal(run, cut, completedTurn);
    const complete = final || (cut.complete && !missing.length);
    return {
      ...(run.epoch > 0 ? { claim_epoch: run.epoch } : {}),
      run_id: runId, host_scope: cut.hostScope, turn_id: cut.turnId, sequence: cut.sequence,
      baseline_sequence: cut.baselineSequence, observed_through: complete ? cut.observedThrough : null,
      state: final ? "released" : ended ? "ended" : run.state === "parked" ? "paused" : "running",
      covered_call_ids: complete ? calls : [], covered_gateway_request_ids: complete ? gateway : [],
      complete, missing_sources: final ? [] : missing, final, coverage,
      pending_call_ids: cut.unmatched.map(item => item.callId),
      lines: cut.lines.map(({ sourceLineId, turnId, providerMicros, unheldQuantity, ...line }) => ({
        ...line, source_line_id: sourceLineId, turn_id: turnId, provider_micros: providerMicros,
        ...(unheldQuantity !== undefined ? { unheld_quantity: unheldQuantity } : {}),
      })),
      ...(run.purgedAt !== null ? { purged_at: new Date(run.purgedAt).toISOString() } : {}),
    };
  });
}

/** Apply the same withholding and name redaction as the public usage read. After purge
 * only names already present in the scrubbed tombstone can still be returned. */
export async function servedLiveUsage(deps: Parameters<typeof servedRunUsage>[0], store: Store, runId: string) {
  const usage = await liveUsageOverStore(store, runId, Date.now(), true);
  if (!usage) return undefined;
  let said: (value: string | null) => string | null;
  if (usage.purged_at) {
    const row = await store.runs.get(runId);
    const retained = row && purgedRunUsage(row);
    if (!retained) return undefined;
    const names = new Set(retained.lines?.flatMap(l => [l.model, l.provider, l.charged_by, l.gpu_type]));
    said = value => names.has(value) ? value : null;
  } else {
    const cut = await runCutValues(deps, store, runId);
    if (cut === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
    said = value => value === null ? null : redacted(value, cut.values);
  }
  return { ...usage, lines: usage.lines.map(line => ({
    ...line, model: said(line.model), provider: said(line.provider), charged_by: said(line.charged_by),
    ...(line.gpu_type === undefined ? {} : { gpu_type: said(line.gpu_type) }),
  })) };
}
