// Each computer a run made, from its create to its proven delete or handoff for a failed save (store `computer_intervals`): so whoever runs the server
// can see how long each of a run's computers lived, find one left running after its run, and match the provider's
// invoice by the provider's own id. Written where the runner already acts: the claim's create (computer-for-claim.ts
// providerLaunch, and a lost sandbox's new one), the run's park (kept), and every delete whose provider answered ok (the
// claim's release, an older claim's computers let go, the run's end, a kept computer's end, the janitor's sweeps). A
// delete that failed, or whose answer is unknown, leaves the interval open. When only the final save keeps
// the machine running, release-folder.ts closes its interval and tracks the remaining time separately.
//
// What the computer was made with (figuresOf): the provider's own figures where its answer gave them (CreatedComputer.
// resources: the CPUs, memory, disk and GPUs its vendor bills by), else what its create asked (spec.gpu, spec.cpus,
// spec.memoryMb), null where neither says: never a guess. Only a computer the run made itself has a row:
// never the agent's own (it outlives every run), a paired computer or --faux's.
//
// A write never fails or holds up the run: each is caught and said on the log, and the claim goes on.
import type { ComputerProvider, ComputerResources, ComputerSpec } from "@parcha/agentrun-computer";
import type { ComputeFigures } from "../compute-cost.js";
import type { Json } from "../validate.js";
import { errLine } from "../line-out.js";
import { logLine } from "../print.js";
import type { Claim, ComputerIntervals, OwedPrice } from "../store/index.js";

/** The store as these writes need it: its intervals, where it keeps them (a test's store or an older caller's may not). */
export type IntervalsStore = { readonly computerIntervals?: ComputerIntervals };

/** The writes of one process, each safe: a failure is said on `log` and never thrown. */
export interface IntervalWrites {
  /** Run `runId`'s computer `providerId` on `provider` was made with `figures` (figuresOf), of `kind`. */
  opened(provider: string, providerId: string, runId: string, kind: string | null, figures: ComputeFigures): Promise<void>;
  /** A claim's connection to it stood: the first one's time is kept. */
  connected(provider: string, providerId: string): Promise<void>;
  /** The run's park kept it past its claim. */
  kept(provider: string, providerId: string): Promise<void>;
  /** Its provider's delete answered ok. Confirm only when the interval store acknowledges the end. `at`: when its time
   *  ended, where that is before the delete (a lost one's last answer); now by default. */
  ended(provider: string, providerId: string, confirm?: () => void, at?: number): Promise<void>;
  custody(provider: string, providerId: string, from: number, to?: number, prices?: readonly OwedPrice[]): Promise<boolean | void>;
  /** A claim booked `ms` more of its time on the run's ledger (compute-cost.ts). */
  booked(provider: string, providerId: string, ms: number): Promise<void>;
  /** A claim held it from `from` to `to`, its resources priced as `priced`, and the run's ledger refused to book that
   *  time: owed to the run's next claim (compute-cost.ts bookOwed), unless the run has ended, which is said on the log. */
  owed(provider: string, providerId: string, from: number, to: number, priced: readonly OwedPrice[]): Promise<void>;
}

/** The default log: the runner's stderr, as its other lines (line-out.ts errLine: off the event loop to a file). */
export const stderrLog = (line: string): void => errLine(`agentrun-serve runner: ${line}`);

const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

const wholeMb = (mb: number | null): number | null => (mb === null ? null : Math.round(mb));

/** What a computer was made with: each of `given`'s figures (its provider's answer), else `spec`'s (what its create
 *  asked), else null. A GPU's type and count are taken together, from one or the other. */
export function figuresOf(spec: Pick<ComputerSpec, "gpu" | "cpus" | "memoryMb">, given?: ComputerResources): ComputeFigures {
  const gpu = given?.gpu ?? spec.gpu;
  return {
    cpus: count(given?.cpus) ?? count(spec.cpus),
    // Whole MB, as the store keeps it: a provider that counts memory in GiB may give a fraction of one.
    memoryMb: wholeMb(count(given?.memoryMb) ?? count(spec.memoryMb)),
    gpuType: typeof gpu?.type === "string" ? gpu.type : null,
    gpuCount: gpu ? count(gpu.count) : null,
    diskGb: count(given?.diskGb),
  };
}

/** The interval writes over `store` (none written where it keeps none), on the clock `now`, failures said on `log`. */
export function intervalWrites(store: IntervalsStore | undefined, log: (line: string) => void = stderrLog, now: () => number = Date.now, claim?: Claim): IntervalWrites {
  const intervals = store?.computerIntervals;
  const safely = async (what: string, write: (intervals: ComputerIntervals) => Promise<void>, confirm?: () => void): Promise<void> => {
    if (!intervals) return;
    try {
      await write(intervals);
      confirm?.();
    } catch (error) {
      log(`the computer interval of ${what} was not written: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return {
    opened: (provider, providerId, runId, kind, figures) =>
      safely(`${provider} ${providerId} (run ${runId})`, (to) => to.opened({ runId, provider, providerId, kind, ...figures, startedAt: now() })),
    // A store with no connected writes (an older test's) keeps none.
    connected: (provider, providerId) => safely(`${provider} ${providerId}'s first connection`, async (to) => void (await to.connected?.(provider, providerId, now()))),
    kept: (provider, providerId) => safely(`${provider} ${providerId}`, (to) => to.kept(provider, providerId)),
    ended: (provider, providerId, confirm, at) => safely(`${provider} ${providerId}`, (to) => to.ended(provider, providerId, at ?? now()), confirm),
    custody: async (provider, providerId, from, to, prices) => {
      let recorded = false;
      await safely(`${provider} ${providerId} custody`, async intervals => {
        if (claim && intervals.custody) recorded = await intervals.custody(claim, provider, providerId, from, to, prices) !== false;
      });
      return recorded;
    },
    // A store with no booked writes (an older test's) keeps none.
    booked: (provider, providerId, ms) => safely(`${provider} ${providerId}'s booked time`, async (to) => void (await to.booked?.(provider, providerId, ms))),
    // A store with no owed writes (an older test's) keeps none.
    owed: (provider, providerId, from, until, priced) =>
      safely(`${provider} ${providerId}'s owed time`, async (to) => {
        if (!to.owe || (await to.owe(provider, providerId, from, until, priced))) return;
        log(logLine("compute_spend_unbooked", { said: `${(until - from) / 1000} s of ${provider} ${providerId}'s time was not kept owed: its run has ended, and no claim of it books anything again` }));
      }),
  };
}

/** What the row of run `runId`'s computer `of` says of its size, as sizeEnv takes it (computer-size.ts); null where
 *  that computer has no row, or its row says no figure. Picked by the computer's id: an earlier computer's row is not it. */
export async function sizeOfRow(store: IntervalsStore, runId: string, of: { readonly entry: string; readonly id: string }): Promise<Json | null> {
  const row = (await store.computerIntervals?.forRun(runId))?.find((one) => one.provider === of.entry && one.providerId === of.id);
  if (!row || (row.cpus === null && row.memoryMb === null && row.diskGb === null)) return null;
  return { ...(row.cpus === null ? {} : { cpus: row.cpus }), ...(row.memoryMb === null ? {} : { memory_gb: row.memoryMb / 1024 }), ...(row.diskGb === null ? {} : { disk_gb: row.diskGb }) };
}

/** sizeOfRow of the computer `now` names, for each command that starts: once its row says something the answer is kept
 *  under its id, so a slow store holds up no later command. Read again for another id, after a read that failed, and
 *  while no row says anything. */
export function keptSize(store: IntervalsStore, runId: string, now: () => { readonly entry: string; readonly id: string | undefined } | undefined): () => Promise<Json | null> {
  let kept: { readonly id: string; readonly said: Promise<Json | null> } | undefined;
  return async () => {
    const { entry, id } = now() ?? {};
    if (entry === undefined || id === undefined) return null;
    if (kept?.id === id) return kept.said;
    const mine = (kept = { id, said: sizeOfRow(store, runId, { entry, id }) });
    const drop = (): void => void (kept === mine && (kept = undefined));
    mine.said.then((said) => said === null && drop(), drop);
    return mine.said;
  };
}

/** `provider` with each delete that answers ok ended in `writes` under `id` (the provider's registry id): the janitor's
 *  sweeps and a run's end let computers go through it. A detach, or a delete that fails, writes nothing. */
export function endingDeletes(provider: ComputerProvider, id: string, writes: IntervalWrites): ComputerProvider {
  return new Proxy(provider, {
    // Every other member is the provider's own, called on the provider itself (its private fields are its own).
    get(target, key) {
      if (key !== "release") {
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: Parameters<ComputerProvider["release"]>) => {
        const released = await target.release(...args);
        const [ref, how] = args;
        if (released.ok && how === "delete") await writes.ended(id, ref.id);
        return released;
      };
    },
  });
}
