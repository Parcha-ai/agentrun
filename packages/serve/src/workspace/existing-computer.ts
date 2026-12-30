// A machine somebody else made, that a run works on (the computer package's openExisting): who has it, and what this
// server does while the machine does not run. This server never starts, wakes, pauses or deletes one. So:
//   one run at a time   one settings row per machine names the run that has it, from its claim to the run's end, its waits
//                       for a person and a stopped turn included (holdExisting). The row says too whether that claim works
//                       on the machine right now and when the machine last answered, for the machine's owner, who may
//                       pause it otherwise;
//   asleep, or gone     the launch hook's host is asked for it (learning-judge.ts, kind computer_needed), again and again,
//                       until it says the machine is ready, or the time is up (openWhenReady).
// The row keeps two runs of this server apart. Inside the machine its holder's number does (the daemon's holder.take): a
// claim that lost the machine and does not know it is refused there.
import { setTimeout as pause } from "node:timers/promises";
import type { ComputerError, Result } from "@parcha/agentrun-computer";
import { GIVEN, HELD_WORDS } from "../existing-computer-words.js";
import type { ComputerAnswer, ComputerNeededState } from "../learning-judge.js";
import { isStopCandidate } from "../store/run-life.js";
import { isFinalRunState } from "../store/run-states.js";
import type { Claim, Store } from "../store/store.js";
import { asOwnWords, ownWords } from "./provider-error-words.js";

/** The settings key of the row of machine `id` at `provider`. */
export const existingComputerKey = (provider: string, id: string): string => `existing_computer:${provider}:${id}`;

/** Who has a machine, or had it last: the run, its claim's epoch, and the number that claim opens the machine with.
 *  `in_use`: the claim works on it now, true only while that claim still holds the run (the row of a runner that died
 *  stays as it was). `answered_at`: when the machine's daemon last answered it, ISO time; absent before it did. The row
 *  stays once the run has ended, and says so by the run: the machine refuses a lower number for as long as it runs, and no
 *  clock is sure to be past the last one. */
export type ExistingRow = { readonly v: 1; readonly run: string; readonly epoch: number; readonly holder: number; readonly in_use: boolean; readonly answered_at?: string };

function readRow(value: unknown): ExistingRow | undefined {
  const row = value as Partial<ExistingRow> | null | undefined;
  return typeof row === "object" && row !== null && row.v === 1 && typeof row.run === "string" && Number.isSafeInteger(row.epoch) && Number.isSafeInteger(row.holder) ? (row as ExistingRow) : undefined;
}

/** Whether a claim of `run` works on the machine now, and when the machine last answered it: what the run's reader, the
 *  machine's owner among them, is told. `live`: the run's claim holds it still, since a runner that died leaves the row as
 *  it was. Another run's row says nothing of this one. */
export async function existingUse(settings: Pick<Store["settings"], "get">, { provider, id }: { readonly provider: string; readonly id: string }, run: { readonly id: string; readonly epoch: number }, live: boolean): Promise<{ readonly in_use: boolean; readonly answered_at?: string }> {
  const row = readRow(await settings.get(existingComputerKey(provider, id)));
  if (row?.run !== run.id) return { in_use: false };
  return { in_use: live && row.in_use && row.epoch === run.epoch, ...(row.answered_at === undefined ? {} : { answered_at: row.answered_at }) };
}

/** A claim's hold of a machine. */
export interface ExistingHold {
  /** The number the claim opens the machine with, each time it does (openExisting's `holder`): higher than every earlier
   *  claim's, so its first open ends what they left running and refuses their late calls. */
  readonly holder: number;
  /** The claim works on the machine now, which last answered at `answeredAt` (kept as it was when not given). False:
   *  another run or claim has the machine since. Throws Fenced once the claim holds its run no more. */
  using(answeredAt?: Date): Promise<boolean>;
  /** The claim works on it no more: its turn is over, or it waits for a person. Said after the claim has ended too, and
   *  never over what another run or claim says. The machine stays the run's until the run ends. */
  letGo(): Promise<void>;
}

type Holding = { readonly settings: Pick<Store["settings"], "get" | "putIfAbsent" | "replaceIf">; readonly runs?: Pick<Store["runs"], "get"> | undefined };

/** Whether run `id` has not ended, so its machine stays its own. A stop ends the turn alone: the run waits for a message,
 *  until a cancel or a purge ends it (isStopCandidate; no workflow works on such a machine, so the revision is not asked).
 *  With no run rows to read, every run goes on: never two on one machine. */
async function goesOn({ runs }: Holding, id: string): Promise<boolean> {
  if (!runs) return true;
  const run = await runs.get(id);
  return run != null && (!isFinalRunState(run.state) || (run.purgedAt === null && isStopCandidate(run)));
}

const unavailable = (words: string): Error => Object.assign(ownWords(words), { code: "computer_unavailable" });

/**
 * Machine `id` at `provider`, taken for `claim`'s run. Refused with code computer_unavailable while another run has it
 * that has not ended (one that waits for a person, or whose turn was stopped, has not). The run's own row of an earlier
 * claim, and an ended run's, are taken over. Of two claims that come at once one gets it, and one that no longer holds
 * its run gets nothing (the store's fence, Fenced thrown).
 */
export async function holdExisting(store: Holding, { provider, id }: { readonly provider: string; readonly id: string }, claim: Claim, now: () => number = Date.now): Promise<ExistingHold> {
  const key = existingComputerKey(provider, id);
  for (let tries = 0; tries < 3; tries++) {
    const seen = await store.settings.get(key);
    const held = readRow(seen);
    if (held && held.run !== claim.runId && (await goesOn(store, held.run))) throw unavailable(HELD_WORDS);
    // The time, so a machine this server has no row of most likely gets a higher number than another server gave it.
    const mine: ExistingRow = { v: 1, run: claim.runId, epoch: claim.epoch, holder: Math.max(now(), (held?.holder ?? 0) + 1), in_use: false };
    const took = seen === undefined ? sameTake(readRow(await store.settings.putIfAbsent(key, mine, undefined, claim)), mine) : await store.settings.replaceIf(key, seen, mine, claim);
    if (took) return holdOf(store, key, mine, claim);
  }
  throw unavailable(`${GIVEN}changed hands three times while the run claimed it: continue this run`);
}

/** Whether a row is `mine`, or what the same take of the machine wrote since. */
const sameTake = (row: ExistingRow | undefined, mine: ExistingRow): row is ExistingRow => row?.run === mine.run && row.epoch === mine.epoch && row.holder === mine.holder;

function holdOf(store: Holding, key: string, taken: ExistingRow, claim: Claim): ExistingHold {
  let mine = taken;
  // One write at a time, each over the row as the one before left it, so the last one asked for is the one that stays.
  let last: Promise<unknown> = Promise.resolve();
  const next = <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(work, work);
    last = done.catch(() => undefined);
    return done;
  };
  /** `write` over the row as it is: read again once where it is not what this hold knows, since a write whose answer was
   *  lost is in the row all the same. False once the row is no longer this take's. */
  const over = async (write: () => Promise<boolean>): Promise<boolean> => {
    if (await write()) return true;
    const row = readRow(await store.settings.get(key));
    if (!sameTake(row, mine)) return false;
    mine = row;
    return write();
  };
  const write = (said: Partial<ExistingRow>, under?: Claim): Promise<boolean> =>
    next(() =>
      over(async () => {
        const row: ExistingRow = { ...mine, ...said };
        const written = await store.settings.replaceIf(key, mine, row, under);
        if (written) mine = row;
        return written;
      }),
    );
  return {
    holder: taken.holder,
    using: (answeredAt) => write({ in_use: true, ...(answeredAt === undefined ? {} : { answered_at: answeredAt.toISOString() }) }, claim),
    letGo: async () => void (await write({ in_use: false })),
  };
}

/** How often the host is asked for a machine that does not run, and how long in all. */
export const READY_EVERY_MS = 15_000;
export const READY_FOR_MS = 10 * 60_000;

/** The machine's state as the host is told it: what its vendor reads, `gone` where the vendor has none or deletes it.
 *  Undefined for a failure that says nothing of it, a connection that broke included. */
function stateOf({ code, standing, goneReason }: ComputerError): ComputerNeededState | undefined {
  if (standing !== undefined && standing !== "other") return standing;
  return code === "not_found" || goneReason === "provider_deleted" ? "gone" : undefined;
}

/** A failure that says nothing of the machine's state and that another try may not meet: the vendor's, or the way to the
 *  machine's. Every other one is for good: a network that is not closed, no such folder, a later holder. */
const PASSING: ReadonlySet<ComputerError["code"]> = new Set(["gone", "timeout", "unreachable", "vendor", "not_ready"]);

/** The end of a wait, in this server's own words (provider-error-words.ts asOwnWords), which name no machine. */
const late = (code: ComputerError["code"], message: string): { ok: false; error: ComputerError } => ({ ok: false, error: asOwnWords({ code, message }) });
const reads = (state: ComputerNeededState): string => `${GIVEN}${state === "gone" ? "is gone" : state === "failed" ? "has failed" : `is ${state}`}`;

/**
 * `open`'s machine: at once where it runs, else once the host says it is ready. It is not opened before that, since a
 * call to a paused machine wakes it. The host is asked with the state the last open read, again every `everyMs` until it
 * says `ready` (no answer counts as `waiting`); an open that failed in a way that may pass is tried again as often. It
 * ends in an error where the failure is for good, where the host says the machine is gone or takes no such request, and
 * once `forMs` have passed: nothing is opened or asked after that, and what still goes then is cut by the signal it was
 * given, which `signal` cuts too. Rejects with `signal`'s reason alone.
 */
export async function openWhenReady<T>(
  open: (signal: AbortSignal) => Promise<Result<T>>,
  ask: (state: ComputerNeededState, signal: AbortSignal) => Promise<ComputerAnswer>,
  { signal, everyMs = READY_EVERY_MS, forMs = READY_FOR_MS, now = Date.now, sleep = (ms) => pause(ms, undefined, { signal }) }: { readonly signal?: AbortSignal | undefined; readonly everyMs?: number; readonly forMs?: number; readonly now?: () => number; readonly sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<Result<T>> {
  const until = now() + forMs;
  const end = new AbortController();
  const timer = setTimeout(() => end.abort(), forMs);
  const within = signal ? AbortSignal.any([signal, end.signal]) : end.signal;
  const over = (): boolean => end.signal.aborted || now() > until;
  const inTime = `within ${Math.round(forMs / 60_000)} minutes`;
  /** The time until the next try, waited; false where it is past the end. */
  const again = async (): Promise<boolean> => {
    if (now() + everyMs > until) return false;
    await sleep(everyMs).catch(() => undefined);
    signal?.throwIfAborted();
    return true;
  };
  try {
    // Whether the host has said ready: a machine that does not run all the same is not asked for again at once.
    for (let told = false; ; told = true) {
      signal?.throwIfAborted();
      let opened = await open(within);
      let state: ComputerNeededState | undefined;
      let failed: Result<T> | undefined;
      while (!opened.ok && (state = stateOf(opened.error)) === undefined) {
        signal?.throwIfAborted();
        // One cut at the end says nothing of its own: the failure before it does.
        if (end.signal.aborted && (opened.error.code === "aborted" || opened.error.code === "timeout")) return failed ?? late("timeout", `${GIVEN}could not be opened ${inTime}`);
        failed = opened;
        if (!PASSING.has(opened.error.code) || !(await again())) return opened;
        opened = await open(within);
      }
      if (opened.ok) return opened;
      const needed = state!;
      const notReady = late("timeout", `${reads(needed)}, and this server's host did not have it ready ${inTime}`);
      if (told && !(await again())) return notReady;
      for (;;) {
        signal?.throwIfAborted();
        if (over()) return notReady;
        const said = await ask(needed, within);
        signal?.throwIfAborted();
        if (said === "gone") return late("gone", `${GIVEN}is gone, this server's host says`);
        if (said === "no_host") return late("unsupported", `${reads(needed)}, and this server has no host that takes requests for one`);
        if (over()) return notReady;
        if (said === "ready") break;
        if (!(await again())) return notReady;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
