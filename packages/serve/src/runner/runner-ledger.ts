// The runner's own ledger of the paid steps it makes for a claimed run's process: an MCP tool's priced call (mcp-gateway.ts)
// and the claim's computers' time (compute-cost.ts). The run's one ledger (the kernel cap's RunTools) lives in the run's
// process, which hands it across the channel with each call (paid-calls.ts carriedLedger) and with its ask for a computer
// (held.ts HeldComputeAsk.compute). What the process hands is its own code's: a booking that admits whatever it is asked
// and records nothing would let the runner spend past the run's cap on credentials only the runner holds. So the runner
// admits each of its steps here first, against what it knows itself:
// - the run's cap, read from the store: its launch's max_cost_usd, raised by the newest raise command the run took; on a
//   run with rates (its launch's limits.rates, rateOfLimits), the host's dollars, against which each step counts at its
//   provider's rate, as the run's own cap counts it;
// - what its own steps for the run have cost and still hold, kept in a store row of its own (runnerLedgerKey) that the
//   run's process can neither read nor write (run-child-host.ts settingReadable), written under the claim's fence, so a
//   later claim of the run counts what an earlier one spent.
// Each step is held here at the price the runner knows, before the run's ledger is asked and whatever it answers: one
// that does not fit is refused unsent in the cap's words, as the run's own cap refuses one; one that fits is then booked
// on the run's ledger too, which keeps the run's records, its timeline and its pause, and may refuse it as well. The run's
// ledger only ever adds a refusal, and only sends a step with a `least` for less (never below that least): it never
// lets through what the runner refuses, nor shrinks what the runner holds of a step sent at its price. An honest run's cap counts
// everything the runner counts and more (its model requests, what was spent beside it), so it refuses first and what
// it books is unchanged.
// A report the run's ledger acknowledges on another receipt than the one the runner priced it for (amend) is refused:
// the runner commits nothing, and the run's ledger books nothing on that receipt, so both keep the step at its hold.
// Usage reads the step at the runner's amount (run-usage.ts reportedTools), so where that amount is above the hold the
// run is billed for more than either ledger counted: the run's cap can be passed by at most that amount less the hold.
import { createHash } from "node:crypto";
import { chargeWithin, FIT_TOLERANCE, paidRefusal, SPEND_CAP_REACHED } from "@parcha/agentrun-kernel/kernel/cap";
import { evidenceOf, limitsOf, type ReceiptLimits } from "@parcha/agentrun-kernel";
import type { PaidBooking } from "../paid-calls.js";
import type { Command, Store } from "../store/store.js";
import type { Claim } from "./loop-contract.js";

/** The store row of the runner's ledger of run `runId`. */
export const runnerLedgerKey = (runId: string): string => `runner-ledger.${runId}`;

/** The row: the claim that wrote it, what the run's steps cost (micro-USD), and each step still open with its hold. A
 *  hold-only step (`hold`: a computer's next stretch) is given back on a lost claim; any other open step is counted at its
 *  hold, as the run's own cap counts a step a crash cut. On a run with rates, its figures are the host's dollars (each
 *  step's at its provider's `rate`, kept on it while it is open), as its cap is. */
const digest = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
export { digest as receiptDigest };
// When both fields differ, identify the misdirected acknowledgement without
// storing the child's number as a second charge.
export const reportDigest = (observed: string, usd: number) => digest(JSON.stringify([observed, usd]));
type Mismatch = { intended: string; observed: string; usd: number; report?: string };
/** A receipt awaiting its report: its step's figure (`usd`, micro-USD: the hold of an unknown one, else the known charge
 *  it may only lower, `ceilingUsd` in USD), a priced one's evidence (ChargeEvidence), the limits its report is priced
 *  within (ReceiptLimits, in its provider's dollars and units) and, once committed, the report's amount (`reported`). */
type Pending = { step: string; usd: number; rate?: number; unitUsd?: number; ceilingUsd?: number; listedUsd?: number; listedUnit?: string; quotedUnits?: number; reported?: number } & ReceiptLimits;
type Open = { readonly usd: number; readonly admittedUsd?: number; readonly hold?: true; readonly rate?: number; readonly receipt?: { key: string; unitUsd?: number; ceilingUsd?: number; listedUsd?: number; listedUnit?: string; quotedUnits?: number } & ReceiptLimits };
/** A receipt's evidence (ChargeEvidence: its quote's listed rate, unit and units) as fields to keep beside it, exactly as
 *  written; none when it carries no whole set. */
const evidenceFields = (receipt: { listedUsd?: unknown; listedUnit?: unknown; quotedUnits?: unknown } | undefined) => evidenceOf(receipt) ?? {};
type Row = { readonly mismatches?: readonly Mismatch[]; readonly awaiting?: Record<string, Pending>; readonly epoch: number; readonly settled: number; readonly open: Readonly<Record<string, Open>> };

/** Provider dollars before the cap's rate. A settled total includes other steps and
 * cannot reconstruct these amounts for older runs. */
export async function chargeMismatches(store: Pick<Store, "settings">, runId: string): Promise<readonly Mismatch[]> {
  const row = await store.settings.get(runnerLedgerKey(runId)) as Row | undefined;
  return row?.mismatches ?? [];
}

/** A claim's ledger of the runner's paid steps for its run. */
export interface RunnerLedger {
  /** `child`, a booking the run's process handed (or none), behind the runner's own admission: each step admitted here
   *  first, then on `child`; each settle recorded here, then on `child`. */
  over(child: PaidBooking | undefined, rated?: ReadonlyMap<string, number>): PaidBooking;
  /** What the runner's steps for the run have cost and still hold, in USD (on a run with rates, the host's, as its cap). */
  spentUsd(): Promise<number>;
  releaseUnusedTool?(id: string): Promise<void>;
}

const micro = (usd: number): number => Math.round(usd * 1e6);

/** A refusal shaped as the run's cap refuses a step for room (paid-calls.ts reads `code`, `forGood` and `figures`). */
class CapRefusal extends Error {
  readonly code = SPEND_CAP_REACHED;
  readonly forGood = false;
  constructor(message: string, readonly figures?: ReturnType<typeof paidRefusal>["figures"]) {
    super(message);
    this.name = "CapRefusal";
  }
}

/** The run's cap now: the newest raise command it took (not refused), else its launch's; none for a run with no cap. */
export function capOf(launchCapUsd: number | undefined, commands: readonly Command[]): number | undefined {
  if (launchCapUsd === undefined) return undefined;
  let cap = launchCapUsd;
  for (const command of commands) {
    if (command.kind !== "raise" || command.takenAt === null || command.refused !== null) continue;
    const raised = (command.body as { capUsd?: unknown } | null)?.capUsd;
    if (typeof raised === "number" && Number.isFinite(raised) && raised > 0) cap = raised;
  }
  return cap;
}

export function runnerLedger(store: Pick<Store, "settings" | "commands">, claim: Claim, launchCapUsd: number | undefined, log: (line: string) => void = () => {}, rateOf?: (provider: string | undefined) => number): RunnerLedger {
  const key = runnerLedgerKey(claim.runId);
  /** The row as this claim holds it, and what the store held when it last read or wrote it (the compare of each write). */
  let row: Row | undefined;
  let stored: unknown;
  let loading: Promise<Row> | undefined;
  /** The refs the runner booked on this claim: a second step of one books nothing new. */
  const refs = new Set<string>();
  /** Every change runs in turn, so a check and the hold it takes have nothing between them. */
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  /** Writes go one at a time, each the whole row as it stood when it was asked for, in the order asked. */
  let writes: Promise<unknown> = Promise.resolve();
  const persist = (next: Row): Promise<void> => {
    const turn = writes.then(() => write(next));
    writes = turn.catch(() => undefined);
    return turn;
  };
  const write = async (next: Row): Promise<void> => {
    const value = { ...next };
    const landed = stored === undefined ? JSON.stringify(await store.settings.putIfAbsent(key, value, undefined, claim)) === JSON.stringify(value) : await store.settings.replaceIf(key, stored, value, claim);
    if (!landed) {
      // Changed since this claim read it: a write of this claim's that landed though its answer was lost is this claim's
      // to write over; a later claim's is not.
      const now = (await store.settings.get(key)) as Row | undefined;
      if (now === undefined || typeof now.epoch !== "number" || now.epoch !== claim.epoch || !(await store.settings.replaceIf(key, now, value, claim))) throw new Error("the runner's ledger of this run was written by another claim");
    }
    stored = value;
  };

  /** The row at this claim's first step: an earlier claim's open steps closed (counted at their holds, a hold-only one
   *  given back), written under this claim. */
  const load = (): Promise<Row> => (loading ??= (async () => {
    const was = (await store.settings.get(key)) as Row | undefined;
    if (was !== undefined && (typeof was !== "object" || was === null || typeof was.epoch !== "number" || typeof was.settled !== "number" || typeof was.open !== "object" || was.open === null)) throw new Error("the runner's ledger of this run does not read");
    // On the store, Settings.replaceIf already refuses a superseded claim's write inside its transaction (the claim
    // fence). This guard is what refuses it on settings with no such fence.
    if (was !== undefined && was.epoch > claim.epoch) throw new Error("a later claim of this run holds its ledger");
    stored = was;
    let settled = was?.settled ?? 0;
    const awaiting = { ...was?.awaiting };
    // A keyed dispatch may still prove nonexecution. Keep it counted and
    // addressable across a reclaim until that exact generation is retired.
    const open: Record<string, Open> = {};
    for (const [id, step] of Object.entries(was?.open ?? {})) {
      if (step.admittedUsd !== undefined) { open[id] = step; continue; }
      if (step.hold) continue;
      settled += step.usd;
      const { receipt, ...amount } = step;
      // A receipt kept with the step's charge as its ceiling (its hold: an estimate) may lower it once, never raise it.
      const kept = receipt?.ceilingUsd;
      const ceiling = kept !== undefined && micro(step.rate === undefined ? kept : kept * step.rate) === step.usd ? { ceilingUsd: kept } : {};
      if (receipt) awaiting[receipt.key] ??= { ...amount, step: digest(id), ...(receipt.unitUsd === undefined ? {} : { unitUsd: receipt.unitUsd }), ...limitsOf(receipt), ...ceiling, ...evidenceFields(receipt) };
    }
    const fresh: Row = { epoch: claim.epoch, settled, open, ...(Object.keys(awaiting).length ? { awaiting } : {}),
      ...(was?.mismatches ? { mismatches: was.mismatches } : {}) };
    if (was === undefined || was.epoch !== claim.epoch || Object.keys(was.open).length > 0) await persist(fresh);
    return (row = fresh);
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  }));

  const spentOf = (at: Row): number => at.settled + Object.values(at.open).reduce((sum, step) => sum + step.usd, 0);
  const capNow = async (): Promise<number | undefined> => capOf(launchCapUsd, launchCapUsd === undefined ? [] : await store.commands(claim.runId, 0));

  /** Admits step `request` at `askedUsd` (its price): its hold taken here and written,
   *  or a refusal thrown. Answers what it may be sent for (below `askedUsd` only for a step with a `least` the cap holds
   *  part of). An owed step (time a provider is already owed) is never refused: it is taken, its write tried. */
  const take = (request: Parameters<PaidBooking["admit"]>[0], askedUsd: number, ratedMicros?: number): Promise<number> => inTurn(async () => {
    const owed = request.owed === true;
    let at: Row;
    try {
      at = row ?? (await load());
    } catch (error) {
      if (!owed) throw new Error(`its booking could not be kept: ${String((error as Error)?.message ?? error)}`);
      at = row ?? { epoch: claim.epoch, settled: 0, open: {} };
      row = at;
    }
    let held = askedUsd;
    // On a run with rates, the host's dollars one of its provider's dollars counts at against the cap.
    const rate = rateOf?.(request.chargedBy);
    const counted = (usd: number): number => (rate === undefined ? usd : usd * rate);
    // A trusted admission supplies its exact incremental rating separately from the
    // child's request. A floor or sponsored split cannot be reconstructed from a rate.
    const bookedMicros = ratedMicros ?? micro(counted(Number.isFinite(held) && held >= 0 ? held : 0));
    if (!owed) {
      const cap = await capNow();
      if (cap !== undefined) {
        if (!Number.isFinite(askedUsd) || askedUsd < 0) throw new CapRefusal(`${SPEND_CAP_REACHED}: Not sent: the next step, ${request.name}, has no price here, so the run's cap cannot be kept.`);
        const spent = spentOf(at);
        const room = micro(cap) + micro(FIT_TOLERANCE) - spent;
        if (bookedMicros > room) {
          const least = request.least?.usd;
          if (typeof least === "number" && Number.isFinite(least) && least >= 0 && micro(counted(least)) <= room) held = Math.max(least, rate === undefined ? room / 1e6 : room / 1e6 / rate);
          else {
            const { text, figures } = paidRefusal(cap, at.settled / 1e6, (spent - at.settled) / 1e6, request.name, counted(request.holdUsd), request.basis);
            throw new CapRefusal(text, figures);
          }
        }
      }
    }
    const usd = Object.is(held, askedUsd) ? bookedMicros : micro(counted(held));
    const next: Row = { ...at, open: { ...at.open, [request.id]: { usd, ...(ratedMicros === undefined ? {} : { admittedUsd: held }), ...(request.hold ? { hold: true as const } : {}), ...(rate === undefined ? {} : { rate }) } } };
    row = next;
    if (owed) {
      // Owed time is never refused, so its booking waits for no write: the write goes in its turn, and one that fails
      // leaves the step in memory, carried by this claim's next write.
      void persist(next).catch((error: unknown) => log(`run ${claim.runId}: the runner's ledger kept an owed step in memory alone (${String((error as Error)?.message ?? error).slice(0, 200)})`));
    } else {
      // A step that is sent only once its hold is kept: written before it is let through.
      try {
        await persist(next);
      } catch (error) {
        // Nothing else ran meanwhile (this turn holds the ledger): the row goes back to what it was.
        row = at;
        throw new Error(`its booking could not be kept: ${String((error as Error)?.message ?? error)}`);
      }
    }
    if (request.ref !== undefined) refs.add(request.ref);
    return held;
  });

  /** Holds step `id` at `usd` from now (less than it was held at: what it is sent for). */
  const shrink = (id: string, usd: number): Promise<void> => inTurn(async () => {
    const at = row;
    const step = at?.open[id];
    if (!at || !step) return;
    const next: Row = { ...at, open: { ...at.open, [id]: { ...step, usd: Math.min(step.usd, micro(step.rate === undefined ? usd : usd * step.rate)) } } };
    row = next;
    void persist(next).catch((error: unknown) => log(`run ${claim.runId}: the runner's ledger could not write a hold (${String((error as Error)?.message ?? error).slice(0, 200)})`));
  });

  /** Closes step `id` in memory at once; its write goes in its turn, never waited for by the settle. */
  const close = (id: string, usd: number | null, options?: Parameters<PaidBooking["settle"]>[2], ratedMicros?: number): Promise<void> => inTurn(async () => {
    const at = row;
    const step = at?.open[id];
    if (!at || !step) return;
    // Provider actuals cannot reconstruct floors or sponsorship. Keep the
    // registered rating until the host supplies an exact correction.
    const charge = options?.givenBack ? 0
      : step.admittedUsd !== undefined ? ratedMicros ?? step.usd
      : usd === null || !Number.isFinite(usd) || usd < 0 ? step.usd
      : micro(step.rate === undefined ? usd : usd * step.rate);
    const { [id]: _closed, ...open } = at.open;
    // A receipt beside an unknown figure, or beside a known charge it names as its ceiling (lowered once at most).
    const given = options?.givenBack ? undefined : options?.awaitingCharge;
    const ceiling = given?.ceilingUsd;
    const receipt = usd === null ? (ceiling === undefined ? given : undefined) : typeof usd === "number" && Number.isFinite(usd) && usd > 0 && ceiling === usd ? given : undefined;
    const next: Row = { ...at, settled: at.settled + charge, open,
      ...(receipt ? { awaiting: { ...at.awaiting, [receipt.key]: { usd: charge, step: digest(id), ...(step.rate === undefined ? {} : { rate: step.rate }), ...(receipt.unitUsd === undefined ? {} : { unitUsd: receipt.unitUsd }), ...limitsOf(receipt), ...(ceiling === undefined ? {} : { ceilingUsd: ceiling }), ...evidenceFields(receipt) } } } : {}),
    };
    row = next;
    // A settle that can't be written leaves the step open in the store at its hold: never less than it cost, unless it
    // cost more than it held, which the next write of this claim carries.
    void persist(next).catch((error: unknown) => log(`run ${claim.runId}: the runner's ledger could not write a settle (${String((error as Error)?.message ?? error).slice(0, 200)})`));
  });

  return {
    over(child, rated) {
      return {
        // Remember the runner's own receipt on the open step. Only a successor
        // converts it to an awaiting charge. This claim can still settle normally.
        async rememberCharge(id, receipt) {
          await inTurn(async () => {
            const at = row;
            const step = at?.open[id];
            if (!at || !step || step.hold || step.receipt) return;
            const next = { ...at, open: { ...at.open, [id]: { ...step, receipt } } };
            await persist(next);
            row = next;
          });
          await child?.rememberCharge?.(id, receipt);
        },
        // Only a receipt kept by this runner and a price read by this runner
        // can change its spend. Ignore any rate supplied by the child.
        amend: (key, price) => inTurn(async () => {
          if (typeof child?.amend !== "function") return;
          const at = row ?? await load();
          const held = at.awaiting?.[key];
          if (!held) return;
          let live = true;
          let matched: string | undefined;
          let misdirected = false;
          // A report the child names another receipt for that no priced step of this runner holds (unknown to it):
          // `amount` the runner's own figure for the source, undefined when it has none.
          let redirect: { amount: number | undefined } | undefined;
          let usd: number | undefined;
          let writing: Promise<void> | undefined;
          try {
            const accepted = await chargeWithin(child.amend(key, async (_, receipt) => {
              if (!live || matched !== undefined) return;
              matched = typeof receipt === "string" ? receipt : key;
              // Another receipt this runner holds beside a known charge (priced, its ceiling that charge) takes no other
              // receipt's report. Nothing is committed, and the refusal is thrown so the child's ledger writes nothing on
              // it either: the run's cap and this ledger both keep it at its charge and the source at its hold.
              if (matched !== key && (row ?? at).awaiting?.[matched]?.ceilingUsd !== undefined) {
                misdirected = true;
                throw new Error("a priced receipt takes no other receipt's report");
              }
              // Any other receipt (one this runner does not hold, or holds at its hold) takes no report of this one either.
              // The runner prices the source for the record usage reads (reportedTools: the source's line at this amount,
              // the other receipt's as it stands), commits nothing, and throws, so the child's ledger writes nothing on the
              // other receipt: the run's cap and this ledger both keep the source at its hold, its receipt still awaiting.
              // An estimated job's source (its receipt names a unit bound) is the exception: its report is its stated cost,
              // only lowering its estimate within its limits, so it is committed as its own report, wherever it lands.
              if (matched !== key && held.unitLimit === undefined) {
                // One amount per source across its redirects, whatever receipt each names: the first one recorded, as
                // its own later report commits and usage reads.
                const known = (row ?? at).mismatches?.find((m) => m.intended === digest(key) && m.observed !== digest(key));
                const amount = known?.usd ?? held.reported ?? await price(held.unitUsd, undefined, held.ceilingUsd, held.ceilingUsd === undefined ? undefined : evidenceOf(held), limitsOf(held));
                const usable = live && amount !== undefined && Number.isFinite(amount) && amount >= 0 && (held.ceilingUsd === undefined || amount < held.ceilingUsd);
                redirect = { amount: usable ? amount : undefined };
                throw new Error("another receipt takes no report of this one");
              }
              // Commit before delivery. If the acknowledgement is lost, the
              // next claim can deliver this same amount without another delta.
              if (held.reported !== undefined) return (usd = held.reported);
              // A source refused on a redirect keeps the amount its record holds, which usage reads: its own report later
              // commits that same figure, never a second price.
              const redirected = (row ?? at).mismatches?.find((m) => m.intended === digest(key) && m.observed !== digest(key))?.usd;
              const amount = redirected ?? await price(held.unitUsd, undefined, held.ceilingUsd, held.ceilingUsd === undefined ? undefined : evidenceOf(held), limitsOf(held));
              if (!live || amount === undefined || !Number.isFinite(amount) || amount < 0) return;
              // A known charge is only lowered: a report at or above it changes nothing.
              if (held.ceilingUsd !== undefined && !(amount < held.ceilingUsd)) return;
              const awaiting = { ...at.awaiting, [key]: { ...held, reported: amount } };
              const next = { ...at, awaiting, settled: at.settled - held.usd + micro(amount * (held.rate ?? 1)) };
              writing = persist(next).then(() => { row = next; });
              await writing;
              if (live) return (usd = amount);
            })).catch((error: unknown) => {
              if (!misdirected && !redirect) throw error;
              return undefined;
            });
            if (misdirected) {
              // Written under the claim's fence though nothing changed: a claim that lost the run gets its loss, as a
              // commit would, and logs nothing.
              const now = row ?? at;
              await persist(now);
              row = now;
              log(`level=error event=charge_misdirected step=${held.step} receipt=${digest(key)} child_receipt=${digest(matched!)}`);
              return undefined;
            }
            if (redirect) {
              // The record usage reads, once per source and receipt; written under the claim's fence even when it is
              // already there, so a claim that lost the run gets its loss and logs nothing. One line per refused redirect.
              const now = row ?? at;
              const intended = digest(key);
              const observed = digest(matched!);
              const amount = redirect.amount;
              const recorded = amount !== undefined && !now.mismatches?.some((m) => m.intended === intended && m.observed === observed);
              const next = recorded ? { ...now, mismatches: [...(now.mismatches ?? []), { intended, observed, usd: amount }] } : now;
              await persist(next);
              row = next;
              if (recorded) log(`level=error event=charge_mismatch step=${held.step} receipt=${intended} child_receipt=${observed} runner_usd=${amount} child_usd=refused`);
              else log(`level=error event=charge_redirected step=${held.step} receipt=${intended} child_receipt=${observed} runner_usd=${amount ?? "unknown"}`);
              return undefined;
            }
            if (usd === undefined || accepted === undefined || !row?.awaiting) return;
            const observed = digest(matched ?? key);
            // An estimated job's own report committed on another receipt (the redirect exception above) is recorded as
            // well, with the child's report on that receipt, so usage undoes it there.
            const mismatch = usd !== accepted || matched !== key
              ? { intended: digest(key), observed, usd,
                ...(matched !== key && usd !== accepted ? { report: reportDigest(observed, accepted) } : {}) }
              : undefined;
            const { [key]: _done, ...awaiting } = row.awaiting;
            const next = { ...row, awaiting, ...(mismatch ? { mismatches: [...(row.mismatches ?? []), mismatch] } : {}) };
            await persist(next);
            row = next;
            if (mismatch) log(`level=error event=charge_mismatch step=${held.step} receipt=${mismatch.intended} child_receipt=${mismatch.observed} runner_usd=${usd} child_usd=${Number.isFinite(accepted) ? accepted : "unknown"}`);
            return usd;
          } finally {
            live = false;
            await writing;
          }
        }),
        async admit(request) {
          // A ref this claim's runner booked already books nothing new here, whatever the run's ledger answers.
          if (request.ref !== undefined && refs.has(request.ref)) return child ? await child.admit(request) : { booked: true };
          // The runner's own admission first, at the price the runner knows: never at what the process answers, and
          // never waiting on the process to hold or record it.
          const held = await take(request, request.holdUsd, rated?.get(request.id));
          let answer: unknown;
          try {
            answer = child ? await child.admit(request) : undefined;
          } catch (error) {
            // The run's ledger refused it: the runner's hold is given back, nothing sent.
            await close(request.id, 0, { givenBack: true });
            throw error;
          }
          const given = (answer ?? {}) as { booked?: unknown; fitUsd?: unknown } & Record<string, unknown>;
          // A ref the run's ledger says it booked (on an earlier claim): nothing is sent for it, and the runner counts it
          // once, at what it held.
          if (given.booked === true && request.ref !== undefined) {
            await close(request.id, held);
            return answer;
          }
          // A `booked` the run's ledger said of a step with no ref names nothing. Its `fitUsd` is taken only to send a
          // step with a `least` for less (what the run's cap has left), never below that least; a step with no `least`
          // is sent at its price whatever the process says, and held at it here.
          const { booked: _booked, fitUsd: fit, ...rest } = given;
          let sent = held;
          if (request.least && typeof fit === "number" && Number.isFinite(fit) && fit >= request.least.usd && fit < held) {
            sent = fit;
            await shrink(request.id, fit);
          }
          return sent < request.holdUsd ? { ...rest, fitUsd: sent } : rest;
        },
        async settle(id, usd, options) {
          // The run's ledger hears the settle at once; the runner's tally closes the step beside it.
          const closing = close(id, usd, options, rated?.get(id));
          try {
            return child ? await child.settle(id, usd, options) : usd;
          } finally {
            await closing;
          }
        },
      };
    },
    async releaseUnusedTool(id) {
      const current = row ?? await load();
      if (current.open[id]?.admittedUsd !== undefined) await close(id, 0, { givenBack: true });
      await writes;
    },
    async spentUsd() {
      await queue;
      await writes;
      const at = row ?? (await load());
      return spentOf(at) / 1e6;
    },
  };
}
