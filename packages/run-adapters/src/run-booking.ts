// The run's one booking. A run's model requests are booked per session (modelPortFor: each CLI session key, and pi's own
// once it is an adapter), but a cap is the run's: a session is judged on what every session of the run has spent and
// holds, never on its own alone. runBooking wraps the host's beforeRequest (the cap's beforeRequestOf) so that each
// request it is asked about carries the run's totals:
// - `spentUsd`: every session's spend from its runner records (sessionSpendOf), summed: what was booked, and a request
//   recorded and never answered that no booking here admitted (a lost claim's, cut) at what its host held for it. A
//   request this booking admitted and still in flight is no spend: it is held (below), never read as spent;
// - `inFlight`: the requests this booking admitted that no record shows answered yet, each at what it was held at, so two
//   sessions asking at once never both take room only one of them fits. A hold-only step is marked `stays` (no request
//   waits on it), as is a pending step (paid.pending: settled only by a later call, which may be the one waiting), and
//   so is one admitted RECORD_WAIT_MS ago that no record shows at all (its write refused: a phantom);
// - what was spent beside its sessions on the run's behalf (`sessions.beside`: a run's learning, graded by runs of its
//   own), read with them at each admission and added to `spentUsd`, so a run and what it pays for elsewhere never pass
//   its cap together. Unknown (null) makes the run's spend unknown.
// - `freeRequestsMade`: the run's requests on free models so far (each runner.request marked `freeRequest`, and each
//   admitted here not yet recorded), which the cap's ceiling on such requests reads (runCap, free.ts); and
//   `localRequestsMade`, its requests on local models counted the same way (`localRequest`), for the agent's own limit.
// - on a run with allowances (`charges`), `spentByUsd`: the part of `spentUsd` each provider charged, by the provider each
//   runner.request names (`charged_by`), and each step in flight's provider (InFlight.chargedBy), so a step is judged on
//   what its own provider's allowance has left and two steps never both take the last of one.
// Admissions run one at a time across the run's sessions. The priced tools' charges and holds are not here: they are the
// host's spentUsd and heldUsd hooks (beforeRequestOf), read beside these.
//
// Waiting for room. A refusal that `waits` (the cap's: the request fits beside the run's spend, only not beside the holds
// of steps in flight that settle on their own) is not handed on: the request waits in the run's line, first come first
// served, and is asked again once a step it waited on has settled (each settle books the step at what it cost, at most its
// hold, so the room comes back). Every step joins the line as it comes, before its first ask, and only the line's first
// asks, so a small one never takes the room an earlier one waits for, even when the two came together. Model requests,
// decisions and paid tool calls (a web fetch's, a search's) wait alike, but for one thing:
// - A paid call never waits on the request that asked for it. pi runs a tool once its request has answered, but a CLI
//   may not: Claude Code books a request's cost after its calls, and Codex starts a call with its response still open,
//   so that request settles only once the call returns. A paid call names the model session whose tool call it runs in
//   (ModelRequest.paid.under); that session's requests in flight are its parents, which no record links to the call
//   (the call's id is in the response, never on the request's records), so each of them counts as one. For the call,
//   they are `stays`: held beside it, never waited on. It fits beside them or is refused now (a raise sends it), never
//   admitted past the cap. It still waits on every other step, which settles without it (another session's requests
//   included: pi's children, each booked before its own calls run). Where the call says which of the session's
//   conversations it runs in (`paid.within`: its own and each it descends from), only those conversations' requests and
//   the main one's may be its parents: it waits on a sibling child's, unless that child has a call of its own waiting
//   too (`calling`), before which its request may not settle either.
// - A paid call whose own session has a request in flight goes ahead of the line's steps that are not such calls (after
//   any that are, in the order they came): a step waiting for room may wait on that request, which cannot settle until
//   the call is done, so behind it the call would wait on its own request too.
// - The hold ledger is the run's records (every session's runner.request and runner.turn), which every process of the run
//   writes: a waiter reads them again on a short timer, from WAIT_POLL_FIRST_MS doubling to WAIT_POLL_MOST_MS, so a step
//   that settles in this process or any other wakes it the same way. No process signals another.
// - No deadlock: a waiter holds nothing while it waits (nothing is admitted, recorded or held for it), and it waits only on
//   steps that end by themselves (a request streaming, a decision, a paid call), never on a hold-only step, on a lost
//   claim's request, or, for a paid call, on its own session's requests. A waiter whose steps stop settling for WAIT_STALL_MS is refused after all, in the words it waited
//   under: the run parks for a raise, as before waiting existed.
// - A waiter leaves the line, admitted for nothing and holding nothing, when its client goes (its signal: a stop, a
//   cancel, a lost claim), when the run stops (`stopped`, for a paid call or a decision too), when its booking stops (`halted`: thrown, as a stop that came during the check), or when the
//   run parks meanwhile (`parked`: refused in its own words, so nothing more is sent until a raise).
// - Nothing is admitted once its signal is aborted: a step that comes, or reaches its turn, after its client went or the
//   run stopped is refused with the signal's reason, before any read, so no call starts or is charged after a stop. Money
//   already owed (`paid.owed`) is the run's stop's exception: nothing starts with it, and the run books it as it lets go.
import { type BeforeRequest, chargersOf, metersOf, modelMeter, paidMeter, type InFlight, type RateOf, ratedRecords, RUNNER_RECORDS, type ServedBy, sessionSpendOf } from "./runner.js";
import { freeRequestsIn, localRequestsIn } from "./kernel/cap/free.js";
import { DECISION_KEY } from "./kernel/cap/port.js";
import type { PendingCharges } from "./reported-charge.js";
import type { SessionRecord } from "./types.js";

// A run's records at their providers' rates: written beside the booking that reads them (runner.ts), exported here too.
export { type RateOf, ratedRecords };

/** The run's sessions: every key it has, and each one's records. */
export interface RunSessions {
  keys(): readonly string[] | Promise<readonly string[]>;
  read(key: string): Promise<SessionRecord[]>;
  /** What was spent on the run's behalf outside its sessions, as the host reads it at each admission (what ended at its
   *  cost, what is under way at the most it may take); null: unknown. None: nothing is. */
  beside?(): Promise<number | null>;
}

export interface RunBookingOptions {
  /** Read provider records once when the key and the run can count a request at different rates. */
  keyPricing?: { turn: RateOf; key: RateOf; servedBy?: ServedBy };
  /** Include the journal identity when reconciling local holds with a saved cut. */
  readonly identifyFlights?: boolean;
  /** Reports on this cap that must land before reading the sessions for an admission. */
  reports?: PendingCharges;
  /** The conversations (`paid.within`) of each paid call asked for and not yet admitted or refused, one waiting behind
   *  another in its own session's booking included. */
  calling?: ReadonlySet<readonly string[]>;
  /** Whether the run has parked (a step refused for room it could not wait for, a paid call's refusal): a request waiting
   *  for room leaves the line refused in its own words, so nothing more is sent until a raise. */
  parked?(): boolean;
  /** How long a waiter waits with none of the steps it waits on settling before it is refused (default WAIT_STALL_MS). */
  stallMs?: number;
  /** The run's stop (a stop, a cancel, a lost claim): every waiter but an owed step leaves the line at it, admitted for
   *  nothing. */
  stopped?: AbortSignal;
  /** Whether the run's cap tells charges apart by who charges for them now (a run with allowances, or with charges billed
   *  off its model key): each request is then asked with what each provider has charged (`spentByUsd`, by each
   *  runner.request's `charged_by`), and each step in flight names its provider (InFlight.chargedBy: a paid call's
   *  `charged_by`, a model request's admission's). False or absent: neither, as a run with no allowances is asked. */
  charges?(): boolean;
  /** The provider whose money a model request drew, by the host of the deployment its gateway's response said served it
   *  (the runner.turn's `servedHost`): undefined for a host it does not name. A turn it names is booked to that provider,
   *  whoever its admission held it against (the model's primary); one it does not keeps its runner.request's `charged_by`. */
  servedBy?: ServedBy;
  /** Whether the host pays a provider's charges itself (runCap's `absorbs`): a model request admitted against one is
   *  booked to it whatever deployment served it, a lost one too, so its model key is never charged for it. */
  absorbs?(provider: string): boolean;
}

/** How soon a waiter reads the run's records again, first and at the slowest (it doubles between them). */
export const WAIT_POLL_FIRST_MS = 50;
export const WAIT_POLL_MOST_MS = 1_000;
/** How long a request waits for room with none of the steps it waits on settling: past it, it is refused for room and the
 *  run parks (a step that never settles, which nothing here expects, never hangs the run). */
export const WAIT_STALL_MS = 10 * 60_000;
/** How long an admission may go unrecorded before no one waits on it: its record is written just after its admission,
 *  so one missing this long never will be (its write refused, its booking stopped). It is still held, never freed. */
export const RECORD_WAIT_MS = 30_000;

const idOf = (key: string, turn: number) => `${key}\u0000${turn}`;

/** `sessions` as a run's cap reads them on a run with rates (ratedRecords): each session's records at their providers'
 *  rates, and what was spent beside them at `rateOf(undefined)`, the rate of a charge naming no provider. Read only by the
 *  cap (runCap's booking, and its host's readers of the spend it judges: the end past the cap, the wrap-up). */
export function ratedSessions(sessions: RunSessions, rateOf: RateOf, servedBy?: ServedBy): RunSessions {
  const beside = sessions.beside;
  return {
    keys: () => sessions.keys(),
    read: async (key) => ratedRecords(await sessions.read(key), rateOf, servedBy),
    ...(beside
      ? {
          beside: async () => {
            const usd = await beside.call(sessions);
            return typeof usd === "number" ? usd * rateOf(undefined) : usd;
          },
        }
      : {}),
  };
}

/** A reclaimed booking continues from the number of request records. A
 * duplicate or skipped number can alias a later request, so none of the
 * session can be matched to a sample. Never log the session identifier. */
export function bookingNumbersValid(turns: readonly number[]): boolean {
  if (new Set(turns).size === turns.length && turns.every(n => Number.isSafeInteger(n) && n > 0 && n <= turns.length)) return true;
  console.warn("Invalid journal request numbers. Counting all session spend without overlap credit.");
  return false;
}

/** The error a waiter leaves with when its client goes. */
const gone = (signal: AbortSignal): Error => (signal.reason instanceof Error ? signal.reason : new Error("the request's client went while it waited for room under the run's cap"));

/** A lost model answer proves no serving rate unless the gateway named a known deployment.
 *  Keep the primary for attribution. Only the model key's check needs the highest rate. One admitted against a provider
 *  the host absorbs is not rerouted at all: the host pays for it whatever served it. */
function lostRoutes(records: readonly SessionRecord[], turns: readonly number[], servedBy: ServedBy, absorbs?: (provider: string) => boolean) {
  const lost = new Map<number, string | undefined>();
  const models = new Set<number>();
  let index = 0;
  for (const record of records) {
    if (record.kind === RUNNER_RECORDS.request) {
      const { paid, model, charged_by } = (record.data ?? {}) as { paid?: unknown; model?: unknown; charged_by?: unknown };
      const turn = turns[index++]!;
      if (typeof charged_by === "string" && absorbs?.(charged_by)) continue;
      if (!paid && typeof model === "string" && !model.startsWith(DECISION_KEY)) models.add(turn);
    } else if (record.kind === RUNNER_RECORDS.turn) {
      const { turn, rule, servedHost } = (record.data ?? {}) as { turn?: unknown; rule?: unknown; servedHost?: unknown };
      if (typeof turn !== "number" || !models.delete(turn)) continue;
      if (typeof rule !== "string" || !(rule === "lost" || rule.startsWith("lost:"))) continue;
      lost.set(turn, typeof servedHost === "string" ? servedBy(servedHost) : undefined);
    }
  }
  return lost;
}

/** A request in the line, and how to cut its wait short (the line's first left, its signal aborted). `under`: a paid
 *  call whose own session had a request in flight as it came, which goes ahead of the steps that are not. */
type Place = { wake?: () => void; under?: true };

/** Whether a request of `conversation` (undefined: the main one) may be one a paid call in `within` runs under. */
const mayBeOver = (within: readonly string[] | undefined, conversation: string | undefined): boolean => within === undefined || conversation === undefined || within.includes(conversation);

/** The run's totals as an admission reads them, for a look at them that admits nothing (RunBooking.look): its spend (null:
 *  unknown), the part each provider charged, what is in flight, and the holds an earlier claim left open (each at the rate
 *  its records are read at). */
export interface BookedTotals {
  readonly spentUsd: number | null;
  readonly spentByUsd: Readonly<Record<string, number>>;
  readonly inFlight: readonly InFlight[];
  readonly leftOpen: readonly { readonly chargedBy?: string; readonly usd: number | undefined }[];
}

export type RunBooking = BeforeRequest & {
  /** Shows `read` the run's totals in turn with its admissions: none is judged from the read of them until `read`
   *  returned, so what it sets aside is set aside before the next one. Rejects, nothing read, once `signal` aborts. */
  look(read: (totals: BookedTotals) => void, signal?: AbortSignal): Promise<void>;
};

/** What a look asks as: no request, and no verdict. */
const LOOKING: Parameters<BeforeRequest>[0] = { key: "", label: "", model: "", turn: 0, maxTurns: null, spentUsd: 0, inFlight: [] };

/** `before`, asked about each request with the run's totals over `sessions` in place of its session's own; a refusal that
 *  waits is asked again once the room may be there (above). */
export function runBooking(sessions: RunSessions, before: BeforeRequest, options: RunBookingOptions = {}): RunBooking {
  /** Admitted here and not yet answered, by session and turn, with when. One whose record never lands (its write refused,
   *  its process gone) stays held: the run's spend is never under-counted. */
  const admitted = new Map<string, InFlight & { at: number; key: string; conversation?: string }>();
  let queue: Promise<unknown> = Promise.resolve();
  /** The requests waiting for room, in the order they came: only the first asks. */
  const line: Place[] = [];
  const stallMs = options.stallMs ?? WAIT_STALL_MS;

  /** One admission, in turn with every other: `before`'s verdict on `request` over the run's totals now, and the steps in
   *  flight it was judged beside that settle on their own (what a refusal that waits waits on). */
  const ask = (request: Parameters<BeforeRequest>[0], signal: AbortSignal | undefined, look?: (totals: BookedTotals) => void) => {
    const asked = queue.then(async () => {
      // A step whose client went, or whose run stopped, while it waited its turn here is never admitted: nothing is held,
      // recorded or charged for it, and the next one asks.
      while (options.reports?.pending && !signal?.aborted) await options.reports.wait(signal);
      if (signal?.aborted) throw gone(signal);
      let spentUsd: number | null = 0;
      // On a run with allowances, the part of that spend each provider charged (by its runner.request's charged_by).
      const charging = options.charges?.() === true;
      const spentByUsd: Record<string, number> = {};
      const prices = options.keyPricing;
      let keySpentUsd = 0;
      // The run's requests on free models so far, each counted once: every one whose runner.request says so, answered, in
      // flight or cut, in any session and any process, and below, each admitted here not yet recorded.
      let freeRequestsMade = 0;
      let localRequestsMade = 0;
      const journal: { key: string; turn: number; usd: number; by?: string }[] | undefined = options.identifyFlights ? [] : undefined;
      const recorded = new Set<string>();
      const answered = new Set<string>();
      const leftOpen: { chargedBy?: string; usd: number | undefined }[] = [];
      for (const key of await sessions.keys()) {
        const raw = await sessions.read(key);
        const records = prices ? ratedRecords(raw, prices.turn, options.servedBy) : raw;
        const spend = sessionSpendOf(records);
        freeRequestsMade += freeRequestsIn(records);
        localRequestsMade += localRequestsIn(records);
        for (const turn of spend.turns) recorded.add(idOf(key, turn));
        for (const turn of spend.answered) answered.add(idOf(key, turn));
        // Each request's figure (sessionSpendOf's), but one this booking admitted and has not seen answered: that one is
        // held, in flight below, never spent. A hold-only step still open is no figure there: held below too.
        let own: number | null = 0;
        const chargers = charging || prices ? chargersOf(records, options.servedBy) : undefined;
        if (prices) {
          const lost = prices.servedBy && lostRoutes(raw, spend.turns, prices.servedBy, options.absorbs);
          const meters = metersOf(raw);
          for (const { turn, usd } of sessionSpendOf(raw).figures) {
            if (usd === null || (!spend.answered.has(turn) && admitted.has(idOf(key, turn)))) continue;
            // An excluded primary does not prove the deployment that served a lost request was excluded.
            keySpentUsd += usd * prices.key(lost?.has(turn) ? lost.get(turn) : chargers?.get(turn), meters.get(turn));
          }
        }
        const proven = journal && bookingNumbersValid(spend.turns);
        for (const { turn, usd } of spend.figures) {
          if (!spend.answered.has(turn) && admitted.has(idOf(key, turn))) continue;
          own = own === null || usd === null ? null : own + usd;
          const by = chargers?.get(turn);
          if (proven && usd !== null) journal.push({ key, turn, usd, by });
          if (by !== undefined && usd !== null) spentByUsd[by] = (spentByUsd[by] ?? 0) + usd;
        }
        spentUsd = spentUsd === null || own === null ? null : spentUsd + own;
        if (look) for (const turn of spend.openHolds) {
          if (admitted.has(idOf(key, turn))) continue;
          const by = chargers?.get(turn);
          leftOpen.push({ usd: spend.held.get(turn), ...(by === undefined ? {} : { chargedBy: by }) });
        }
      }
      if (sessions.beside) {
        const raw = await sessions.beside();
        if (prices && raw !== null) keySpentUsd += raw * prices.key(undefined);
        const beside = prices && raw !== null ? raw * prices.turn(undefined) : raw;
        spentUsd = spentUsd === null || beside === null || !Number.isFinite(beside) ? null : spentUsd + beside;
      }
      for (const id of [...admitted.keys()]) if (answered.has(id)) admitted.delete(id);
      const now = Date.now();
      const settling = new Set<string>();
      const inFlight: InFlight[] = [];
      const { under, within } = request.paid ?? {};
      for (const [id, { at, key, conversation, ...flight }] of admitted) {
        if (flight.freeRequest && !recorded.has(id)) freeRequestsMade += 1;
        if (flight.localRequest && !recorded.has(id)) localRequestsMade += 1;
        // One that may never settle by itself (a hold-only step, an admission whose record never landed) stays: held, and
        // never waited on. So does, for a paid call, a request of the session it runs in: it may be the one that asked
        // for the call, which settles only once the call is done.
        const stays = flight.stays === true || (!recorded.has(id) && now - at > RECORD_WAIT_MS) || (under !== undefined && key === under && (mayBeOver(within, conversation) || (conversation !== undefined && [...(options.calling ?? [])].some((chain) => chain.includes(conversation)))));
        if (!stays) settling.add(id);
        inFlight.push(stays ? { ...flight, stays: true } : flight);
      }
      if (look) {
        look({ spentUsd, spentByUsd, inFlight, leftOpen });
        return { verdict: undefined, settling };
      }
      const verdict = await before({ ...request, spentUsd, ...(prices && { keySpentUsd }), ...(journal && { journal }), ...(charging ? { spentByUsd } : {}), inFlight, freeRequestsMade, localRequestsMade });
      if (!(verdict && "refuse" in verdict)) {
        const holdUsd = verdict && "holdUsd" in verdict ? verdict.holdUsd : undefined;
        const chargedBy = charging ? (request.paid?.charged_by ?? (verdict && "chargedBy" in verdict ? verdict.chargedBy : undefined)) : undefined;
        const freeRequest = !!verdict && "freeRequest" in verdict && verdict.freeRequest === true;
        const localRequest = !!verdict && "localRequest" in verdict && verdict.localRequest === true;
        const outputTokensMax = verdict && "outputTokensMax" in verdict ? verdict.outputTokensMax : request.outputTokensAsked;
        admitted.set(idOf(request.key, request.turn), {
          at: Date.now(),
          key: request.key,
          ...(request.conversation === undefined ? {} : { conversation: request.conversation }),
          ...(options.identifyFlights ? {
            usageId: JSON.stringify([request.key, request.turn]),
            meter: request.paid ? paidMeter(request.paid.tool) : modelMeter(request.model, chargedBy),
          } : {}),
          turn: request.turn,
          model: request.model,
          ...(request.inputTokensMax === undefined ? {} : { inputTokensMax: request.inputTokensMax }),
          ...(outputTokensMax === undefined ? {} : { outputTokensMax }),
          ...(typeof holdUsd === "number" ? { holdUsd } : {}),
          ...(request.host === undefined ? {} : { host: request.host }),
          ...(request.route === undefined ? {} : { route: request.route }),
          ...(freeRequest ? { freeRequest: true as const } : {}),
          ...(localRequest ? { localRequest: true as const } : {}),
          // A hold-only step, money already owed (a browser session's reserve or release, settled when its session
          // ends, not when a call answers), or a pending step (a fal job its submit left running, settled only by a later
          // call that may itself be waiting here): never waited on.
          ...(request.paid?.hold || request.paid?.owed || request.paid?.pending ? { stays: true as const } : {}),
          // Whose allowance its hold counts against, on a run with allowances.
          ...(chargedBy === undefined ? {} : { chargedBy }),
        });
        // Only the host reservation identifies a flight missing from the journal when the sweep runs.
        const reservation = verdict?.reservation;
        if (reservation) {
          const key = idOf(request.key, request.turn);
          const flight = admitted.get(key);
          return { verdict: { ...verdict, reservation: {
            id: reservation.id,
            async settle(usd: number | null, by?: string, amendable?: boolean) {
              await reservation.settle(usd, by, amendable);
              if (usd === 0 && admitted.get(key) === flight) admitted.delete(key);
            },
          } }, settling };
        }
      }
      return { verdict, settling };
    });
    queue = asked.catch(() => undefined);
    return asked;
  };

  /** Waits `ms`, or less: until the line's first leaves (`place.wake`) or the request's client goes. */
  const nap = (place: Place, ms: number, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        if (place.wake === done) place.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      place.wake = done;
      signal?.addEventListener("abort", done, { once: true });
    });
  /** Leaves the line; the next one asks at once (the room the first waited for may fit it too). */
  const leave = (place: Place) => {
    const at = line.indexOf(place);
    if (at < 0) return;
    line.splice(at, 1);
    if (at === 0) line[0]?.wake?.();
  };
  /** Why a waiter leaves now, if it does: its client went, the run stopped or its booking did (thrown), or the run parked
   *  (refused). */
  const leaving = (request: Parameters<BeforeRequest>[0], signal: AbortSignal | undefined): "parked" | undefined => {
    if (signal?.aborted) throw gone(signal);
    const halted = request.halted?.();
    if (halted) throw halted;
    return options.parked?.() ? "parked" : undefined;
  };
  /** Whether `request` is a paid call whose own session (paid.under) has a request in flight: one admitted here that the
   *  session's records do not show answered. */
  const underOpen = async (request: Parameters<BeforeRequest>[0]): Promise<boolean> => {
    const under = request.paid?.under;
    if (under === undefined) return false;
    const turns = [...admitted.values()].filter((flight) => flight.key === under && mayBeOver(request.paid?.within, flight.conversation)).map((flight) => flight.turn);
    if (turns.length === 0) return false;
    const answered = sessionSpendOf(await sessions.read(under)).answered;
    return turns.some((turn) => !answered.has(turn));
  };
  /** A refusal as handed on: one that waits is the plain refusal it is to anyone not waiting. */
  const plain = (verdict: Awaited<ReturnType<BeforeRequest>>) => {
    if (!(verdict && "refuse" in verdict && verdict.waits)) return verdict;
    const { waits: _waits, sharedWait: _sharedWait, ...refusal } = verdict;
    return refusal;
  };

  const booked: BeforeRequest = async (request) => {
    // What ends its wait: its own client's going (a model request's), or the run's stop (any step's: a paid call's or a
    // decision's has no client of its own here), but for money already owed: nothing starts with it, so the stop never
    // refuses it (a computer's last stretch, a session's release, booked as the run lets go of them after its stop).
    const stopped = request.paid?.owed ? undefined : options.stopped;
    const signal = request.signal && stopped ? AbortSignal.any([request.signal, stopped]) : (request.signal ?? stopped);
    // Every step joins the line as it comes, before its first ask, and asks only once it is first: steps that come together
    // are asked in the order they came, so one behind a step that must wait never goes ahead of it. The first leaving
    // (admitted, refused or gone) wakes the next at once. A paid call whose own session has a request in flight goes ahead
    // of every step that is not one: a step ahead may wait on that request, which settles only once the call is done.
    // A child binding an existing parent hold must be able to enter ahead of
    // a request waiting for that very hold. The ledger validates the binding.
    const binding = options.identifyFlights && request.paid?.ledgerId !== undefined;
    const place: Place = binding || (request.paid?.under !== undefined && await underOpen(request)) ? { under: true } : {};
    const ahead = place.under ? line.findIndex((other) => !other.under) : -1;
    if (ahead < 0) line.push(place);
    else line.splice(ahead, 0, place);
    try {
      let pause = WAIT_POLL_FIRST_MS;
      while (line[0] !== place) {
        // Not first yet: it has no verdict of its own to be refused in, so a park reaches it as its first ask does.
        await nap(place, pause, signal);
        if (signal?.aborted) throw gone(signal);
        const halted = request.halted?.();
        if (halted) throw halted;
        pause = Math.min(2 * pause, WAIT_POLL_MOST_MS);
      }
      pause = WAIT_POLL_FIRST_MS;
      let quietSince = Date.now();
      let sharedUntil: number | undefined;
      let waitedOn: Set<string> | undefined;
      for (;;) {
        const { verdict, settling } = await ask(request, signal);
        if (!(verdict && "refuse" in verdict && verdict.waits)) return verdict;
        // Progress in another session cannot extend this deadline.
        if (verdict.sharedWait) sharedUntil ??= Date.now() + Math.min(stallMs, 5_000);
        // A step it waited on has settled since it last asked: the wait goes on, from the first pause again.
        if (waitedOn && [...waitedOn].some((id) => !settling.has(id))) {
          quietSince = Date.now();
          pause = WAIT_POLL_FIRST_MS;
        }
        waitedOn = settling;
        if (Date.now() - quietSince >= stallMs) return plain(verdict);
        // It waits first in line: only the first asks again.
        do {
          const left = sharedUntil === undefined ? pause : sharedUntil - Date.now();
          if (left <= 0 || leaving(request, signal) === "parked") return plain(verdict);
          await nap(place, Math.min(pause, left), signal);
          if (leaving(request, signal) === "parked" || (sharedUntil !== undefined && Date.now() >= sharedUntil)) return plain(verdict);
          pause = Math.min(2 * pause, WAIT_POLL_MOST_MS);
        } while (line[0] !== place);
      }
    } finally {
      leave(place);
    }
  };
  return Object.assign(booked, { look: async (read: (totals: BookedTotals) => void, signal?: AbortSignal) => void (await ask(LOOKING, signal, read)) });
}
