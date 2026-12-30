// Computer time, priced the way providers bill it: by the resources a computer holds, for as long as it holds them. A
// computer has no size here. Its CPUs, memory, GPUs and disk are the provider's own figures where its answer gives them
// (CreatedComputer.resources), else what its create asked, else unknown (computer-intervals.ts figuresOf), and the operator
// sets a price per provider and per resource, as browser time is priced (browser-cost.ts):
//
//   AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_<PROVIDER>              USD per vCPU-second
//   AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_<PROVIDER>               USD per GiB-second of memory
//   AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_<PROVIDER>_<GPU_TYPE>    USD per GPU-second, by the provider's own GPU type name
//   AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_<PROVIDER>            USD per GB-month of disk (a month: 730 hours)
//
// <PROVIDER> and <GPU_TYPE> in capitals, every other character an underscore (daytona, H100 → DAYTONA_H100). A provider
// whose descriptor bills nothing (metered false) is $0, as is a resource set at 0 (booked at $0, its usage line $0, never
// `unpriced`). A setting wins over a list price (COMPUTE_LIST_PRICES: Archil's vCPU and memory alone), and a setting
// that can't be read is unpriced, never the list. Any other resource with no price set, or with a figure its provider
// never said, is unpriced: its time is never $0 and never refused. A metered provider whose
// create never answers the size it runs a computer at (its descriptor not `sized`) is unpriced for every resource, whatever
// its settings say: a size only the spec asked for is not one the vendor said it billed. An unpriced resource runs
// outside the cap, as a tool call with no price does (TOOL_UNMETERED): nothing of it is held or booked, and its usage line
// says `unpriced`.
//
// The cap (computeMeter): a priced computer's time is held on the run's one ledger, under the run's max_cost_usd, one
// stretch ahead, as browser time is. A claim's first computer is made while the run's spec is built, before its cap can
// judge: its first stretch is held once the cap can (owed: it is made), so the run's first request is judged beside it,
// and a cap with no room parks the run there. A computer made once the cap judges (a lost sandbox's new one) has one
// stretch at what its create asks for held first (a refusal makes nothing, in the cap's words). Each stretch it ran is
// then booked (owed: its provider is owed it, so the cap never refuses it) and the next stretch held, a refusal of which
// pauses the run as a browser call's does. Before the run's end or park is written (the spec's beforeRelease: settle),
// what it ran since is booked and its hold let go, so the end's cost holds it; the moments between that and its delete
// are no claim's. A computer let go while the run's spec is still built has its time booked once the cap can judge,
// never waited for there (the build may be what lets it go); a spec that never gets built books none, said on the log.
// Time no claim holds (a computer kept
// past its claim for a follow-up, one deleted after its run ended, one whose delete failed) is booked by none: it is on the
// usage read (`unheld_quantity`) and in no cap.
import { DESCRIPTORS, PROVIDERS } from "@parcha/agentrun-computer";
import type { Refusal } from "@parcha/agentrun-kernel";
import { COMPUTE_TOOL } from "./cap.js";
import { type PaidBooking, paidStep } from "./paid-calls.js";
import { logLine } from "./print.js";
import type { ComputerIntervals, OwedPrice } from "./store/store.js";

/** Each computer step that is owed, by name: booked and held past the cap's rule (kernel/cap port.ts), for money its
 *  provider is owed once the computer is made. The one place this file sets owed (owed-pin.test.mjs pins the list and
 *  each name's one use). A computer not yet made is never held owed: the hold before its create is the cap's to refuse. */
const OWED = {
  /** The time it ran, booked each stretch and at its settle. */
  bookedTime: { owed: true },
  /** The first stretch of a computer already made. */
  madeFirstStretch: { owed: true },
} as const;

/** The resources computer time is priced by. */
export type ComputeResource = "vcpu" | "memory" | "gpu" | "disk";
/** The unit each resource's time is counted in. */
export const COMPUTE_UNITS = { vcpu: "vcpu_second", memory: "gib_second", gpu: "gpu_second", disk: "gb_month" } as const;
export type ComputeUnit = (typeof COMPUTE_UNITS)[ComputeResource];
/** A month of disk, as providers bill one: 730 hours. */
export const SECONDS_PER_MONTH = 730 * 3600;

/** The settings' prefixes, by resource (the provider's name, and a GPU's type, follow in capitals). */
export const COMPUTE_PRICE_ENV = {
  vcpu: "AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_",
  memory: "AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_",
  gpu: "AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_",
  disk: "AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_",
} as const satisfies Record<ComputeResource, string>;

const named = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "_");
/** The setting that prices `resource` of `provider` (a GPU's by its type). */
export const computePriceEnvOf = (resource: ComputeResource, provider: string, gpuType?: string | null): string =>
  `${COMPUTE_PRICE_ENV[resource]}${named(provider)}${resource === "gpu" ? `_${named(gpuType ?? "")}` : ""}`;

/** What a computer held, as its interval keeps it (store computer_intervals): each null where nothing says it. */
export type ComputeFigures = { readonly cpus: number | null; readonly memoryMb: number | null; readonly gpuType: string | null; readonly gpuCount: number | null; readonly diskGb: number | null };

/** One resource of a computer: its line's key (a GPU's by its type), and how many of its unit each second of the
 *  computer's life is (null when its figure is unknown). */
export type ResourceOf = { readonly resource: ComputeResource; readonly gpuType: string | null; readonly perSecond: number | null };

/** The resources a computer held: its vCPUs and memory always (a figure no one said is null, never 0); its GPUs when it
 *  has any; its disk when its provider said it. */
export function resourcesOf(figures: ComputeFigures): ResourceOf[] {
  const gpu = figures.gpuType !== null || figures.gpuCount !== null;
  return [
    { resource: "vcpu", gpuType: null, perSecond: figures.cpus },
    { resource: "memory", gpuType: null, perSecond: figures.memoryMb === null ? null : figures.memoryMb / 1024 },
    ...(gpu ? [{ resource: "gpu" as const, gpuType: figures.gpuType, perSecond: figures.gpuType === null ? null : figures.gpuCount }] : []),
    ...(figures.diskGb !== null ? [{ resource: "disk" as const, gpuType: null, perSecond: figures.diskGb / SECONDS_PER_MONTH }] : []),
  ];
}

/** Whether `provider`'s descriptor says it bills nothing (Local's Docker): its time is $0, never by its id alone. */
export const unmetered = (provider: string): boolean => PROVIDERS.some((entry) => entry.id === provider && !entry.metered);

/** Whether `provider` bills its time but its create never answers the size it runs a computer at (its descriptor not
 *  `sized`): its time has no figure the vendor said, so it is unpriced whatever its price settings say. */
export const unsized = (provider: string): boolean => PROVIDERS.some((entry) => entry.id === provider && entry.metered && entry.sized !== true);

/** List prices by provider and resource, in USD an hour of one vCPU or one GiB of memory, as the vendor publishes them.
 *  Archil: $0.055 a vCPU-hour and $0.020 a GiB-hour of a sandbox's time (https://archil.com/pricing,
 *  https://docs.archil.com/administration/billing); its disks bill apart, by what they store, and are no computer's time. */
export const COMPUTE_LIST_PRICES: Readonly<Record<string, Readonly<Partial<Record<"vcpu" | "memory", number>>>>> = Object.freeze({
  archil: Object.freeze({ vcpu: 0.055, memory: 0.02 }),
});

/** The list price of `resource` of `provider` in USD per its unit (a second), or undefined when none is listed. */
export function computeListRate(provider: string, resource: ComputeResource): number | undefined {
  if (resource !== "vcpu" && resource !== "memory") return undefined;
  const hourly = Object.hasOwn(COMPUTE_LIST_PRICES, provider) ? COMPUTE_LIST_PRICES[provider]![resource] : undefined;
  return hourly === undefined ? undefined : hourly / 3600;
}

/** The price of `resource` of `provider`, in USD per its unit: the operator's setting (a non-negative decimal), else its
 *  list price, $0 for a provider that bills nothing; null when neither names one, the setting can't be read, or the
 *  provider never says a computer's size (unpriced, never $0). */
export function computeRate(provider: string, resource: ComputeResource, gpuType: string | null, env: NodeJS.ProcessEnv): number | null {
  if (unmetered(provider)) return 0;
  if (unsized(provider)) return null;
  if (resource === "gpu" && gpuType === null) return null;
  const text = env[computePriceEnvOf(resource, provider, gpuType)]?.trim();
  if (!text) return computeListRate(provider, resource) ?? null;
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
  const rate = Number(text);
  return Number.isFinite(rate) ? rate : null;
}

/** One priced resource of a computer: what a second of its life costs (its rate times its figure), with its words. */
type Priced = ResourceOf & { readonly rate: number; readonly usdPerSecond: number };
/** A computer's priced resources: those with a known figure and a price. The rest are unpriced and held by nothing. */
export function pricedOf(provider: string, figures: ComputeFigures, env: NodeJS.ProcessEnv): Priced[] {
  return resourcesOf(figures).flatMap((one) => {
    const rate = computeRate(provider, one.resource, one.gpuType, env);
    return rate === null || one.perSecond === null ? [] : [{ ...one, rate, usdPerSecond: rate * one.perSecond }];
  });
}

/** How long a stretch is: what the claim holds ahead, and how often it books what ran. */
export const COMPUTE_STRETCH_S = 300;
/** The tag of a booking of one resource: its resource, and a GPU's type. */
export const computeTag = (one: Pick<ResourceOf, "resource" | "gpuType">): string => (one.resource === "gpu" ? `gpu:${one.gpuType ?? ""}` : one.resource);

/** The computer and time window in bookStretch's ref, shared by the bookings of every resource in that stretch. */
export function computeStretchOf(ref: string, tag: string): { key: string; computer: string; from: number; to: number } | undefined {
  const window = /@(\d+)-(\d+)$/.exec(ref);
  if (!window || !ref.startsWith("compute:")) return undefined;
  const suffix = `:${tag}`;
  const subject = ref.slice(0, window.index);
  if (!subject.endsWith(suffix)) return undefined;
  const from = Number(window[1]);
  const to = Number(window[2]);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) return undefined;
  const computer = subject.slice(0, -suffix.length);
  return { key: computer + window[0], computer, from, to };
}

/** One stretch of a computer's time, `ms` from `from` on the runner's clock, booked on `paid`: one owed step per priced
 *  resource, each named by its computer, its resource and the stretch (its ref), so a stretch is booked once on the run's
 *  ledger whichever claim books it (a ref the run's ledger holds already opens no step). True when every step landed or
 *  was the run's already; each refused one is said on `log` (compute_spend_unbooked). */
async function bookStretch(paid: PaidBooking, provider: string, providerId: string, priced: readonly Priced[], from: number, ms: number, log: (line: string) => void, runId?: string): Promise<boolean> {
  const landed = await Promise.all(priced.map(async (resource) => {
    const usd = resource.usdPerSecond * (ms / 1000);
    const tag = computeTag(resource);
    const stepped = await paidStep(paid, undefined, { name: `${provider}'s computer time (${tag})`, holdUsd: usd, basis: `${ms / 1000} s of ${resource.perSecond} ${COMPUTE_UNITS[resource.resource]} at $${resource.rate}`, by: provider, tool: COMPUTE_TOOL, tag, ...OWED.bookedTime, ref: `compute:${provider}:${providerId}:${tag}@${from}-${from + ms}` }, async () => undefined, () => usd).catch((error: unknown) => ({ refused: String((error as Error)?.message ?? error) }));
    if (!("refused" in stepped)) return true;
    log(logLine("compute_spend_unbooked", { ...(runId ? { run: runId } : {}), said: `${ms / 1000} s of ${provider} ${providerId}'s ${tag} time was not booked on the run's ledger (${stepped.refused.slice(0, 200)})` }));
    return false;
  }));
  return !landed.includes(false);
}

/** What the store keeps owed of a run's computers' time (store ComputerIntervals: owe, owedForRun, paidOwed). */
export type OwedIntervals = Pick<ComputerIntervals, "owedForRun" | "paidOwed">;

/** A priced resource as an owed stretch keeps it: its unit's figure a second and its rate, nothing read again later. */
const owedPriceOf = (one: Priced): OwedPrice => ({ resource: one.resource, gpuType: one.gpuType, perSecond: one.perSecond ?? 0, rate: one.rate });
/** An owed stretch's resources priced as the claim that held it priced them. */
const pricedFromOwed = (owed: readonly OwedPrice[]): Priced[] => owed.map((one) => ({ resource: one.resource, gpuType: one.gpuType, perSecond: one.perSecond, rate: one.rate, usdPerSecond: one.rate * one.perSecond }));

/**
 * The time run `runId`'s computers are owed (a claim held it and its ledger refused it: compute-cost book, the claim
 * having lost the run), booked on `ledger` by this claim, once its cap can judge: each stretch as the claim that held it
 * named and priced it (bookStretch, its refs, its stored prices), so what of it the run's ledger already holds opens no
 * step, and the rest is booked
 * owed (its provider is owed it: no cap refuses it). A stretch every step of which landed goes from the store, its time
 * added to its computer's booked time; one refused again stays owed for the run's next claim. Never throws: a failure is
 * said on `log`. `wait` false: a cap that can't judge yet books nothing now.
 */
export async function bookOwed(options: { readonly ledger: ComputeLedger; readonly intervals?: OwedIntervals; readonly runId: string; readonly log?: (line: string) => void; readonly wait?: boolean }): Promise<void> {
  const { ledger, intervals, runId, wait = true } = options;
  const log = options.log ?? ((line: string) => void process.stderr.write(`agentrun-serve runner: ${line}\n`));
  const paid = ledger.paid;
  // A store that keeps no owed time (an older test's) owes none.
  if (!paid || typeof intervals?.owedForRun !== "function") return;
  try {
    // A cap that can't judge yet (the run's spec still built) is waited for, unless told not to (`wait`: a claim's settle,
    // which a spec never built would hold up for good).
    if (ledger.judges?.() === false) {
      if (!wait || !ledger.judged) return;
      await ledger.judged();
    }
    for (const stretch of await intervals.owedForRun(runId)) {
      const ms = stretch.to - stretch.from;
      // At the prices the claim that held it booked it at, never this runner's settings: a price set since, or one this
      // runner lacks, changes nothing of time already run. Prices that can't be read leave the stretch owed, said.
      if (stretch.priced === null) {
        log(logLine("compute_owed_unbooked", { run: runId, said: `${ms / 1000} s of ${stretch.provider} ${stretch.providerId}'s time an earlier claim held stays owed: its prices could not be read` }));
        continue;
      }
      if (!(await bookStretch(paid, stretch.provider, stretch.providerId, pricedFromOwed(stretch.priced), stretch.from, ms, log, runId))) continue;
      if (await intervals.paidOwed(stretch.provider, stretch.providerId, stretch.from)) {
        log(logLine("compute_owed_booked", { run: runId, said: `${ms / 1000} s of ${stretch.provider} ${stretch.providerId}'s time an earlier claim held was booked on the run's ledger` }));
      }
    }
  } catch (error) {
    log(logLine("compute_owed_unbooked", { run: runId, said: `the time the run's computers are owed was not booked (${String((error as Error)?.message ?? error).slice(0, 200)})` }));
  }
}

/** Up to the millionth of a dollar, so the cap's words name a figure never below the hold. */
const microUsd = (usd: number) => Math.ceil(Math.round(usd * 1e12) / 1e6) / 1e6;

/** Asked of a computer whose refused stretch paused the run, before the run goes on: what it ran since its last booking is
 *  booked, then its next stretch held. True once it holds one, or needs none; the cap's refusal where there is still no
 *  room; undefined where neither is known. */
export type ComputeGoesOn = () => Promise<true | Refusal | undefined>;
/** The run's ledger as the meter books on it, the run's pause for a refusal of the next stretch, and whether its cap can
 *  judge a step now (`judges`, RunLedger.judges: false while the run's spec, whose cap it is, is still built). `judged`
 *  (RunLedger.judged) settles once `judges` is true: the meter never reads it; a run's own process hands it to its
 *  runner, whose meter can't ask `judges` across the channel at once (run-child-host.ts heldComputeLedger). */
/** `holdsAhead`: false while nothing is held before a computer's create (`before`), the rest metered as ever: a runner's
 *  own ledger beside a run's process whose cap cannot judge yet (its spec still built), whose own meter holds nothing
 *  ahead then either. The computer is made, its first stretch held owed once it is (madeFirstStretch), and the run
 *  pauses at its cap rather than failing. */
export type ComputeLedger = { readonly paid?: PaidBooking; readonly pause?: (refusal: Refusal, goesOn?: ComputeGoesOn) => Promise<void>; readonly judges?: () => boolean; readonly judged?: () => Promise<void>; readonly holdsAhead?: () => boolean;
  /** Asked once when the cap refuses a hold: lets go of what stands beside the computer metered here (a run's second
   *  computer) and answers whether there was any, so the run's own next stretch goes before it. */
  readonly makeRoom?: () => Promise<boolean> };

/** A hold-only step on the ledger, given back by `drop` (answered once the ledger has it back). */
type Hold = { drop(): Promise<void> };

/** A computer the claim refused to create: the cap had no room for its first stretch. Its words are the cap's. */
export class ComputeRefused extends Error {
  readonly code = "spend_cap_reached";
  /** What was missing, for a refusal for room. */
  constructor(message: string, readonly figures?: Refusal["figures"]) {
    super(message);
  }
}

export interface ComputeMeter {
  /** Before the claim creates a computer of `provider` asking for `figures`: one stretch of its priced resources held on
   *  the run's ledger (none where nothing is priced, or with no ledger). Refused for room or for good: ComputeRefused, in
   *  the cap's words, and nothing should be made. The hold answered is the caller's to hand to `start` (or `drop`).
   *  `signal`: the caller giving up (its claim stopped, or its start out of time). A meter that waits on another's ledger
   *  (teeMeter) then rejects with the signal's reason, lets go what it held, and gives back a hold that lands later. */
  before(provider: string, figures: ComputeFigures, signal?: AbortSignal): Promise<Hold | undefined>;
  /** The claim holds computer `providerId` of `provider` from now, with `figures` (its provider's where it said them):
   *  its time is booked each stretch, the next one held; `ahead` (before's hold) is let go once the first is. `since`:
   *  held from then instead, for one whose time counts only once it was reached. */
  start(provider: string, providerId: string, figures: ComputeFigures, ahead?: Hold, since?: number): void | Promise<void>;
  /** The claim lets the computer go (its delete answered ok, or its run's park kept it): the time since its last
   *  booking booked, its hold let go. Once; one the meter never started is nothing. */
  stop(provider: string, providerId: string): Promise<void>;
  /** Every computer it holds let go as `stop` does (the claim's release). */
  stopAll(): Promise<void>;
  /** The run is ending: no stretch is booked or held again by a timer, each computer's time since its last booking left
   *  for its `stop` to book in one stretch (owed, so no cap refuses it). A refusal of a next stretch would pause the run,
   *  and a run that is ending is never paused (the end's settle comes after its project capture: runner/final-sync.ts). */
  ending(): void;
}

export type ComputeMeterOptions = {
  readonly env: NodeJS.ProcessEnv;
  readonly ledger: ComputeLedger;
  /** Claim custody is continuous across ledger ticks and ends before any park gap. */
  readonly custody?: (provider: string, providerId: string, from: number, to?: number, prices?: readonly OwedPrice[]) => Promise<boolean | void>;
  /** Told each booked stretch of a computer's time, in ms (its interval's booked time, computer-intervals.ts). */
  readonly booked?: (provider: string, providerId: string, ms: number) => Promise<void>;
  /** Told each stretch the ledger refused, from `from` to `to`, with its resources as they were priced (owed on its
   *  computer, for the run's next claim to book at those prices). */
  readonly owed?: (provider: string, providerId: string, from: number, to: number, priced: readonly OwedPrice[]) => Promise<void>;
  readonly now?: () => number;
  /** How long a computer has been silent, in ms (0 or undefined: it answers): its time is booked up to its last answer.
   *  What is not booked is no one's until the computer answers again, and is booked then, once. */
  readonly silentFor?: (provider: string, providerId: string) => Promise<number | undefined>;
  /** The time no computer of this meter is billed past (a second computer's longest life, from its row's start): what runs
   *  after it is booked and held by nothing. Absent: there is none. */
  readonly until?: () => number;
  /** Runs `tick` every `ms` until the answer is called; default setInterval, unref'd. */
  readonly every?: (tick: () => void, ms: number) => () => void;
  readonly log?: (line: string) => void;
  /** The run whose computers it meters, named on its lines (compute_spend_unbooked) so one ties to its run. */
  readonly runId?: string;
};

const everyDefault = (tick: () => void, ms: number) => {
  const timer = setInterval(tick, ms);
  timer.unref?.();
  return () => clearInterval(timer);
};

/** One claim's meter of the computers it holds (ComputeMeter). */
export function computeMeter(options: ComputeMeterOptions): ComputeMeter {
  const { env, ledger } = options;
  const now = options.now ?? Date.now;
  const every = options.every ?? everyDefault;
  const log = options.log ?? ((line: string) => void process.stderr.write(`agentrun-serve runner: ${line}\n`));
  let seq = 0;
  /** A hold of `usd` for `provider`'s next stretch: admitted (refused in the cap's words, with its refusal); `owed`, time
   *  its provider is already owed (a computer already made), never refused. */
  const holdOf = async (provider: string, usd: number, basis: string, given: { readonly owed?: true } = {}): Promise<{ hold: Hold } | { refused: string; refusal?: Refusal }> => {
    const asked = await holdOnce(provider, usd, basis, given);
    return "refused" in asked && asked.refusal && (await ledger.makeRoom?.().catch(() => false)) ? holdOnce(provider, usd, basis, given) : asked;
  };
  const holdOnce = async (provider: string, usd: number, basis: string, given: { readonly owed?: true }): Promise<{ hold: Hold } | { refused: string; refusal?: Refusal }> => {
    const paid = ledger.paid;
    // Nothing to hold: no ledger, or a stretch of resources whose operator set them at $0.
    if (!paid || usd === 0) return { hold: { drop: async () => {} } };
    const id = `compute:${provider}#hold-${(seq += 1)}`;
    try {
      await paid.admit({ id, name: `${provider}'s computer time`, holdUsd: usd, basis, chargedBy: provider, tool: COMPUTE_TOOL, hold: true, ...(given.owed ? { owed: true as const } : {}) });
    } catch (error) {
      const capped = (error as { code?: unknown })?.code === "spend_cap_reached";
      const given = error as { forGood?: boolean; figures?: Refusal["figures"] };
      const refused = capped ? String((error as Error).message) : `${provider}'s computer time could not be held: ${String((error as Error)?.message ?? error)}`;
      return { refused, ...(capped ? { refusal: { refuse: refused, code: "spend_cap_reached", forGood: given.forGood ?? true, ...(given.figures ? { figures: given.figures } : {}) } } : {}) };
    }
    let dropped: Promise<void> | undefined;
    return { hold: { drop: () => (dropped ??= paid.settle(id, 0, { givenBack: true }).then(() => undefined, () => undefined)) } };
  };
  /** Whether the run's cap can judge a step now: false while the run's spec, whose cap it is, is built. */
  const judging = () => ledger.judges?.() !== false;
  const until = options.until ?? (() => Infinity);
  /** Up to when `one`'s time may be booked now (ComputeMeterOptions.silentFor, until), never before its last booking. */
  const upToOf = async (one: { readonly provider: string; readonly providerId: string; readonly from: number }): Promise<number> => {
    const silent = (await options.silentFor?.(one.provider, one.providerId).catch(() => undefined)) ?? 0;
    return Math.max(one.from, Math.min(now() - silent, until()));
  };
  const stretchUsd = (priced: readonly Priced[]) => microUsd(priced.reduce((sum, one) => sum + one.usdPerSecond, 0) * COMPUTE_STRETCH_S);
  const basisOf = (provider: string, priced: readonly Priced[]) =>
    `${provider}'s computer time for its next ${COMPUTE_STRETCH_S} s: ${priced.map((one) => `${one.perSecond} ${COMPUTE_UNITS[one.resource].replace("_second", "")}${one.gpuType ? ` ${one.gpuType}` : ""} at $${one.rate} a ${COMPUTE_UNITS[one.resource].replace(/^[a-z]+_/, "")}`).join(", ")}`;

  /** A computer the claim holds: its priced resources, where its next booking starts (`from`), its hold for the next
   *  stretch, its timer, the tick under way (`ticking`), whether a refusal paused the run, its stop once asked, and its
   *  custody start while that is being written (`recording`). */
  type Held = { custody?: boolean; recording?: Promise<void>; custodyPrices: OwedPrice[]; provider: string; providerId: string; priced: Priced[]; since: number; from: number; hold: Hold | undefined; cancel: () => void; ticking: Promise<void>; paused: boolean; stopped?: Promise<void> };
  const held = new Map<string, Held>();
  const key = (provider: string, providerId: string) => `${provider}\u0000${providerId}`;
  /** Set once the run is ending (`ending`): a tick under way books what ran and holds nothing next. */
  let endingNow = false;

  /** The time `one` ran since its last booking, up to `to`, booked on the ledger (bookStretch); then its interval's booked
   *  time, once every step of it landed. A stretch the ledger refused (the claim lost the run, a run's spec never built, a
   *  ledger that can't be written) is said on the log and kept owed on its computer (`owed`), for the run's next claim to
   *  book (bookOwed). */
  const book = async (one: Held, to: number): Promise<void> => {
    const from = one.from;
    const ms = Math.max(0, Math.floor(to - from));
    one.from = from + ms;
    if (ms === 0 || one.priced.length === 0) return;
    const paid = ledger.paid;
    if (paid && !(await bookStretch(paid, one.provider, one.providerId, one.priced, from, ms, log, options.runId))) {
      await options.owed?.(one.provider, one.providerId, from, from + ms, one.priced.map(owedPriceOf)).catch(() => undefined);
      return;
    }
    await options.booked?.(one.provider, one.providerId, ms).catch(() => undefined);
  };

  /** Each stretch: what ran booked, the next stretch held (a refusal pauses the run, once until a hold is taken again).
   *  Whether it needs no hold or has it. `goingOn`: asked for a run that would go on past that pause, so a refusal is the
   *  answer and pauses nothing itself. */
  const tick = async (one: Held, goingOn = false): Promise<true | Refusal | undefined> => {
    // A stretch that passes while the run's spec is still built (a long image build) waits for the next: what ran is
    // booked from where it was then.
    if (!judging()) return undefined;
    await book(one, await upToOf(one));
    // The stretch just booked is no longer ahead: its hold is given back, and the ledger has it back, before the next
    // stretch is asked for. Else the cap would count that stretch twice (booked and still held), and refuse a next one
    // it has room for.
    const last = one.hold;
    one.hold = undefined;
    await last?.drop();
    if (endingNow || one.from >= until()) return true;
    // Time that ran and could not be booked (its computer has not answered since) still counts against the run's cap: it
    // is held beside the next stretch, and booked or given back once it is known.
    const waiting = Math.max(0, now() - one.from) / (COMPUTE_STRETCH_S * 1000);
    const next = await holdOf(one.provider, microUsd(stretchUsd(one.priced) * (1 + (options.silentFor ? waiting : 0))), basisOf(one.provider, one.priced));
    // The end began while the ledger answered: a hold given then is let go, and a refusal pauses nothing.
    if (endingNow) {
      if ("hold" in next) await next.hold.drop();
      return true;
    }
    if ("hold" in next) {
      if (one.stopped) await next.hold.drop();
      else one.hold = next.hold;
      // Held again (the run's cap was raised, or room came back): a later refusal pauses the run again.
      one.paused = false;
      return true;
    }
    if (goingOn) return next.refusal;
    if (!one.paused && next.refusal && ledger.pause) {
      one.paused = true;
      await ledger.pause(next.refusal, () => goesOn(one)).catch(() => undefined);
    }
    return undefined;
  };
  /** ComputeGoesOn for `one`, in line with its stretches. */
  const goesOn = (one: Held): ReturnType<ComputeGoesOn> => {
    const answer = one.ticking.then(async () => one.stopped !== undefined || one.hold !== undefined || (await tick(one, true)));
    one.ticking = answer.then(() => undefined, () => undefined);
    return answer;
  };

  const stop = (provider: string, providerId: string): Promise<void> => {
    const one = held.get(key(provider, providerId));
    if (!one) return Promise.resolve();
    return (one.stopped ??= (async () => {
      one.cancel();
      await one.ticking;
      // Let go while the run's spec is built (its cap can't judge yet): its time is booked once the cap can, the ledger's
      // steps waiting for it, and never waited for here, where the build may be what lets it go (a computer deleted
      // because the build failed). A spec never built books none: book says so on the log.
      const to = await upToOf(one);
      // Only a recorded start needs a stop. An evidence failure cannot
      // cancel money already owed or prevent release of the advance hold.
      const close = async (): Promise<void> => {
        if (!one.custody) return;
        try {
          await options.custody?.(provider, providerId, one.since, to, one.custodyPrices);
        } catch (error) {
          log(`Could not close custody for ${provider} ${providerId}: ${String(error)}`);
        }
      };
      // Let go while its start is still being written: its time is booked now, and its stop follows that write.
      if (one.recording) void one.recording.then(close, () => undefined);
      else await close();
      if (judging()) await book(one, to);
      else void book(one, to);
      const last = one.hold;
      one.hold = undefined;
      await last?.drop();
      held.delete(key(provider, providerId));
    })());
  };

  return {
    async before(provider, figures) {
      const priced = pricedOf(provider, figures, env);
      const usd = stretchUsd(priced);
      // A cap that can't judge yet (the claim's first computer, made while the run's spec is built) holds nothing ahead:
      // the computer's first stretch is held, owed, once it can (start), before the run's first request is judged.
      if (!ledger.paid || usd === 0 || ledger.judges?.() === false || ledger.holdsAhead?.() === false) return undefined;
      const held = await holdOf(provider, usd, basisOf(provider, priced));
      if ("refused" in held) throw new ComputeRefused(held.refused, held.refusal?.figures);
      return held.hold;
    },
    start(provider, providerId, figures, ahead, begun) {
      const priced = pricedOf(provider, figures, env);
      const k = key(provider, providerId);
      // A computer with nothing priced is held and booked by nothing (its time unpriced), as is a provider that bills
      // nothing. One whose resources the operator priced at $0 is booked at $0 each stretch, so its usage read says $0
      // (never `unpriced`): nothing of it is held.
      if (held.has(k) || priced.length === 0 || unmetered(provider)) {
        void ahead?.drop();
        return;
      }
      const since = begun ?? now();
      // Keep the rate as evidence only. Without a disk size there is no quantity to reserve or book.
      const custodyPrices = priced.map(owedPriceOf);
      if (figures.diskGb === null && DESCRIPTORS.some(d => d.id === provider && "billableDisk" in d && d.billableDisk)) {
        const rate = computeRate(provider, "disk", null, env);
        if (rate !== null) custodyPrices.push({ resource: "disk", gpuType: null, perSecond: 0, rate });
      }
      const one: Held = { provider, providerId, priced, custodyPrices, since, from: since, hold: undefined, cancel: () => {}, ticking: Promise.resolve(), paused: false };
      held.set(k, one);
      // Its first stretch held at what it was made with (owed: it is made, so never refused), then the hold taken before
      // its create let go. The stretch's ticks wait for it, so a tick never drops a hold this has not set yet. Made
      // while the run's spec is built, the hold waits for the spec's cap: then nothing waits on it (a stop while the spec
      // fails would wait forever), and the hold, once the cap can judge, is let go at once if the computer was stopped.
      const first = holdOf(provider, stretchUsd(priced), basisOf(provider, priced), OWED.madeFirstStretch).then((answer) => {
        if ("hold" in answer) {
          if (one.stopped) void answer.hold.drop();
          else one.hold = answer.hold;
        }
        void ahead?.drop();
      });
      if (judging()) one.ticking = first;
      else void first.catch(() => undefined);
      const beat = (): void => {
        one.ticking = one.ticking.then(async () => void (one.stopped ? undefined : await tick(one))).catch(() => undefined);
      };
      // One held from before now has part of its first stretch behind it: that stretch ends as much sooner, so no more of
      // its time runs before the cap is asked again than its hold was taken for.
      const stretchMs = COMPUTE_STRETCH_S * 1000;
      const behind = Math.max(0, now() - since);
      let cancel = every(beat, stretchMs);
      if (behind > 0) {
        cancel();
        cancel = every(() => {
          cancel();
          cancel = every(beat, stretchMs);
          beat();
        }, Math.max(1, stretchMs - behind));
      }
      one.cancel = () => {
        cancel();
        one.cancel = () => {};
      };
      if (endingNow) one.cancel();
      if (!options.custody) return;
      const recording = options.custody(provider, providerId, since, undefined, custodyPrices).then((recorded) => {
        one.custody = recorded !== false;
      }).finally(() => {
        delete one.recording;
      });
      return (one.recording = recording);
    },
    stop,
    async stopAll() {
      await Promise.all([...held.values()].map((one) => stop(one.provider, one.providerId)));
    },
    ending() {
      endingNow = true;
      for (const one of held.values()) one.cancel();
    },
  };
}

/** `holding`, or a rejection with `signal`'s reason once it aborts first; a hold that lands after that is dropped as it
 *  lands, since no create will use it. */
function unlessGivenUp(holding: Promise<Hold | undefined>, signal: AbortSignal | undefined): Promise<Hold | undefined> {
  if (signal === undefined) return holding;
  const letGo = (): void => void holding.then((hold) => hold?.drop(), () => undefined);
  if (signal.aborted) {
    letGo();
    return Promise.reject(signal.reason);
  }
  return new Promise<Hold | undefined>((resolve, reject) => {
    const gaveUp = (): void => {
      letGo();
      reject(signal.reason);
    };
    signal.addEventListener("abort", gaveUp, { once: true });
    holding.then(
      (hold) => {
        signal.removeEventListener("abort", gaveUp);
        resolve(hold);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", gaveUp);
        reject(error);
      },
    );
  });
}

/** Two meters of one claim's computers as one: `own`, the runner's own (on a ledger it keeps itself, which judges at
 *  once: runner/runner-ledger.ts), and `run`, the run's process's (on the ledger the process handed, its bookings waiting
 *  for its cap to judge). Each computer is asked of `own` first, so a computer whose first stretch the runner's ledger has
 *  no room for is refused before the run's ledger is asked, and neither meter waits on the other: the runner's checks
 *  and records never wait on the process, and the process's records are as they were. */
export function teeMeter(own: ComputeMeter, run: ComputeMeter): ComputeMeter {
  const parts = new WeakMap<Hold, { own?: Hold; run?: Hold }>();
  return {
    async before(provider, figures, signal) {
      const mine = await own.before(provider, figures, signal);
      let theirs: Hold | undefined;
      try {
        // The process's hold, given up with `signal`: a process that never answers (its channel stalled, the process gone)
        // would otherwise keep the runner's own hold (`mine`) counted against the runner's cap with no computer made.
        theirs = await unlessGivenUp(run.before(provider, figures, signal), signal);
      } catch (error) {
        await mine?.drop();
        throw error;
      }
      if (!mine && !theirs) return undefined;
      const both: Hold = { drop: async () => void (await Promise.all([mine?.drop(), theirs?.drop()])) };
      parts.set(both, { ...(mine ? { own: mine } : {}), ...(theirs ? { run: theirs } : {}) });
      return both;
    },
    start(provider, providerId, figures, ahead, since) {
      const held = ahead ? parts.get(ahead) : undefined;
      const mine = own.start(provider, providerId, figures, held?.own, since);
      const theirs = run.start(provider, providerId, figures, held?.run, since);
      if (mine || theirs) return Promise.all([mine, theirs]).then(() => {});
    },
    stop: async (provider, providerId) => void (await Promise.all([own.stop(provider, providerId), run.stop(provider, providerId)])),
    stopAll: async () => void (await Promise.all([own.stopAll(), run.stopAll()])),
    ending: () => {
      own.ending();
      run.ending();
    },
  };
}
