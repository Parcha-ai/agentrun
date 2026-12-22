// What working runs have booked so far on paid tools and computer time (runslight/2), for the light list: their paid-tools
// sessions and computers, read once for the whole page. A run with paid calls also has its end-of-run turns found, to
// leave their calls out as GET /usage does: its root conversation is read once, then only past a cursor (learningRanges).
// Browser time is not in it.
import { reportedTurns, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { COMPUTE_TOOL } from "./cap.js";
import { redacted } from "./key-refusal.js";
import type { RunCut } from "./run-cut.js";
import { inReflect, type ReflectRange, reflectRanges } from "./runner/end-of-run.js";
import { attemptTags, computeLinesOf, reportedTools, usageLinesOf } from "./run-usage.js";
import { KINDS } from "./runner/journal-kinds.js";
import type { ComputerIntervalRow, RunAttemptRow, RootMarks, RunBookings, Store } from "./store/store.js";

export interface RunSpend {
  readonly turn: number;
  readonly tools: { lines: { turn: number; charged_by: string | null; usd: string }[]; incomplete: boolean };
  readonly time: { lines: { turn: number; provider: string; resource: string; gpu_type: string | null; unit: string; quantity: string; unheld_quantity: string }[]; incomplete: boolean };
}

export async function workingSpend(store: Store, runIds: readonly string[], cutOf: (runId: string) => Promise<RunCut>): Promise<Map<string, RunSpend>> {
  const bookings = await store.runs.bookings(runIds);
  // Read after the calls: a computer's interval is written before any of its time is booked, so one missing here was never written.
  const computers = await store.computerIntervals.forRuns(runIds);
  const at = Date.now();
  // Read after the calls and after `at`: each call read, and each moment up to `at`, has its claim in view.
  const attempts = await store.runAttempts.forRuns(runIds);
  const paid = runIds.filter((id) => bookings.get(id)!.entries.some((entry) => dataOf(entry).model?.startsWith("paid:")));
  // Unread, any of a run's calls could be a learning turn's: its tools are then unknown, and the poll still answers.
  const ranges = await learningRanges(store, paid, at).catch(() => undefined);
  const spends = new Map(runIds.map((id) => {
    const booked = bookings.get(id)!;
    const spend = spendOf(booked, ranges ? (ranges.get(id) ?? []) : [], attempts.get(id) ?? [], computers.get(id) ?? [], at);
    return [id, ranges || !paid.includes(id) ? spend : { ...spend, tools: { lines: [], incomplete: true } }];
  }));
  await cutNames(spends, cutOf);
  return spends;
}

/** How many runs' cuts a poll reads at once: each is a few statements, and a page holds up to a hundred runs. */
const CUTS_AT_ONCE = 5;

/** Each name served, taken from a record (a charger, a computer's provider and GPU), through its run's cut, as GET /usage
 *  cuts it: the cut is read after the records, and only for a run with a name to serve. A run whose cut can't be read, now
 *  or at all, gives no line and says so; the rest of the page answers. */
async function cutNames(spends: Map<string, RunSpend>, cutOf: (runId: string) => Promise<RunCut>): Promise<void> {
  const naming = [...spends].filter(([, { tools, time }]) => time.lines.length > 0 || tools.lines.some((line) => line.charged_by !== null));
  for (let i = 0; i < naming.length; i += CUTS_AT_ONCE) {
    await Promise.all(naming.slice(i, i + CUTS_AT_ONCE).map(async ([id, { turn, tools, time }]) => {
      const cut = await cutOf(id).catch(() => "unreadable" as const);
      if (cut === "unreadable") return void spends.set(id, { turn, tools: { lines: [], incomplete: true }, time: { lines: [], incomplete: true } });
      const said = (name: string) => redacted(name, cut.values);
      spends.set(id, {
        turn,
        tools: { ...tools, lines: tools.lines.map((line) => ({ ...line, charged_by: line.charged_by === null ? null : said(line.charged_by) })) },
        time: { ...time, lines: time.lines.map((line) => ({ ...line, provider: said(line.provider), gpu_type: line.gpu_type === null ? null : said(line.gpu_type) })) },
      });
    }));
  }
}

/** What is kept of a run between polls: its cursor, and the two kinds of root entry reflectRanges reads. A run no poll has
 *  asked for in KEPT_MS is dropped: it left the working list. */
type Kept = Pick<RootMarks, "last" | "count" | "marks"> & { readonly asked: number };
const KEPT_MS = 600_000;
const keptRuns = new WeakMap<Store, Map<string, Kept>>();
/** The read under way of each run, which a poll beside it waits for and then reads on from. */
const readsUnderWay = new WeakMap<Store, Map<string, Promise<void>>>();

async function learningRanges(store: Store, runIds: readonly string[], at: number): Promise<Map<string, ReflectRange[]>> {
  const kept = keptRuns.get(store) ?? new Map<string, Kept>();
  keptRuns.set(store, kept);
  const underWay = readsUnderWay.get(store) ?? new Map<string, Promise<void>>();
  readsUnderWay.set(store, underWay);
  for (const [id, one] of kept) if (at - one.asked > KEPT_MS) kept.delete(id);
  const inputs = await store.runs.reflectInputs(runIds);
  const ids = [...inputs.keys()];
  // Ten runs to a read, each kept as it lands: a first read goes through whole transcripts, and one statement over a full
  // page of long ones would run into the store's statement limit.
  let chain = Promise.resolve();
  for (let i = 0; i < ids.length; i += 10) {
    const some = ids.slice(i, i + 10);
    const others = some.map((id) => underWay.get(id)?.catch(() => undefined));
    const read: Promise<void> = Promise.all([chain, ...others]).then(async () => {
      const before = new Map(some.map((id) => [id, kept.get(id)]));
      const reads = await store.runs.rootMarks(before);
      for (const id of some) {
        const { again, last, count, marks } = reads.get(id)!;
        kept.set(id, { last, count, marks: again ? marks : [...(before.get(id)?.marks ?? []), ...marks], asked: at });
      }
    }).finally(() => {
      for (const id of some) if (underWay.get(id) === read) underWay.delete(id);
    });
    for (const id of some) underWay.set(id, read);
    chain = read;
  }
  await chain;
  return new Map(ids.map((id) => [id, reflectRanges(inputs.get(id)!, kept.get(id)!.marks)]));
}

const decimal = (value: number) => value.toFixed(12).replace(/\.?0+$/, "");

function spendOf({ entries: booked, operator, mismatches }: RunBookings, ranges: readonly ReflectRange[], attempts: readonly RunAttemptRow[], rows: readonly ComputerIntervalRow[], at: number): RunSpend {
  // Each claim's turn in the place of its attempt: the usage read's own claim windows then split by turn.
  const claims = attempts.map((row) => ({ ...row, attempt: row.turn }));
  const tags = attemptTags(claims);
  const entries = booked.filter((entry) => !inReflect(ranges, entry.id));
  return { turn: attempts.at(-1)?.turn ?? 1, tools: toolsOf(entries, operator, mismatches, claims, tags), time: timeOf(booked, rows, at, tags.spans) };
}

type Data = { turn?: number; model?: string; tool?: string; ref?: unknown };
const dataOf = (entry: RunBookings["entries"][number]) => (entry.data ?? {}) as Data;

/** The paid calls booked so far, by turn and charger, as GET /usage's `tools` lines would bill them now. A call still out
 *  is not booked. One with no figure, any operator-paid or workflow decision (its receipt is not read), and a runner
 *  ledger row that cannot be read leave the list incomplete. */
function toolsOf(entries: RunBookings["entries"], operator: RunBookings["operator"], mismatches: RunBookings["mismatches"], claims: readonly RunAttemptRow[], tags: ReturnType<typeof attemptTags>): RunSpend["tools"] {
  const decisions = new Set(entries.filter((e) => dataOf(e).model?.startsWith("decision:")).map((e) => e.conversationId));
  const paid = entries.filter((e) => !decisions.has(e.conversationId));
  if (!paid.length) return { lines: [], incomplete: decisions.size > 0 || Object.keys(operator ?? {}).length > 0 };
  const session = { id: 0, conversationId: 1, kind: KINDS.sessionKey, data: { key: TOOL_SESSION, conversation: paid[0]!.conversationId } };
  // The runner's recorded charge mismatches, applied as GET /usage applies them to a run still going.
  const records = reportedTools([session, ...reportedTurns(paid)], mismatches ?? []) as typeof paid;
  const settled = new Set(records.filter((e) => e.kind === RUNNER_RECORDS.turn).map((e) => dataOf(e).turn));
  const steps = new Map<number, Set<number | undefined>>();
  for (const e of records) {
    const { turn: step, tool } = dataOf(e);
    if (e.kind !== RUNNER_RECORDS.request || tool === COMPUTE_TOOL || tool === "browser" || !settled.has(step)) continue;
    const turn = tags.atEntry(e.id).attempt ?? 1;
    steps.set(turn, (steps.get(turn) ?? new Set()).add(step));
  }
  let incomplete = decisions.size > 0 || Object.keys(operator ?? {}).length > 0 || mismatches === null;
  const lines: RunSpend["tools"]["lines"] = [];
  for (const [turn, own] of steps) {
    const booked = records.filter((e) => own.has(dataOf(e).turn));
    const sums = new Map<string | null, number>();
    // Read as an ended run's, so a call cut with no figure is absorbed, as the final usage read has it.
    for (const line of usageLinesOf([session, ...booked], undefined, undefined, undefined, claims, undefined, { ended: true, operator }).lines) {
      if (line.absorbed === "cut_unpriced") incomplete = true;
      if (!line.billable || line.absorbed || line.on_model_key) continue;
      const unknown = line.usd === null || line.upper_bound === true;
      incomplete ||= unknown;
      const usd = unknown ? (line.so_far_usd ?? 0) : line.usd!;
      if (!unknown || usd > 0) sums.set(line.charged_by, (sums.get(line.charged_by) ?? 0) + usd);
    }
    for (const [charger, usd] of sums) lines.push({ turn, charged_by: charger, usd: decimal(usd) });
  }
  return { lines, incomplete };
}

/** Computer time by turn, provider and resource, as GET /usage counts it up to `at`: `quantity` is all of it,
 *  `unheld_quantity` the part no claim has booked (yet, while its stretch runs). A computer of unknown size is left out, and
 *  so is one whose time is booked but whose interval was never written: each leaves the list incomplete. */
function timeOf(booked: RunBookings["entries"], rows: readonly ComputerIntervalRow[], at: number, spans: ReturnType<typeof attemptTags>["spans"]): RunSpend["time"] {
  const sums = new Map<string, { line: Omit<RunSpend["time"]["lines"][number], "quantity" | "unheld_quantity">; quantity: number; unheld: number }>();
  // A booked stretch names its computer (compute-cost.ts bookStretch).
  const held = rows.map((row) => `compute:${row.provider}:${row.providerId}:`);
  let incomplete = booked.some((entry) => {
    const { tool, ref } = dataOf(entry);
    return entry.kind === RUNNER_RECORDS.request && tool === COMPUTE_TOOL && typeof ref === "string" && !held.some((computer) => ref.startsWith(computer));
  });
  for (const row of rows) {
    for (const one of computeLinesOf([row], at, new Map(), spans)) {
      if (one.quantity === null || one.unheld_quantity == null) {
        incomplete = true;
        continue;
      }
      const line = { turn: one.attempt ?? 1, provider: one.provider!, resource: one.resource!, gpu_type: one.gpu_type ?? null, unit: one.unit };
      const key = JSON.stringify(line);
      const sum = sums.get(key) ?? { line, quantity: 0, unheld: 0 };
      sum.quantity += one.quantity;
      sum.unheld += one.unheld_quantity;
      sums.set(key, sum);
    }
  }
  return { lines: [...sums.values()].map(({ line, quantity, unheld }) => ({ ...line, quantity: decimal(quantity), unheld_quantity: decimal(unheld) })), incomplete };
}
