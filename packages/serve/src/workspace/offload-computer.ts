// A run's second computer, for one heavy command: made beside the run's own, let go once the command is over. It is a
// computer of the SAME run: its interval row, its time on the run's ledger under the run's cap, its usage lines. What
// tells it apart is its row's kind and its label (RUN_ROLE_LABEL), by which nothing takes it for the run's own computer
// (apartFromOffload) nor the run's own for it.
//
// It never outlives what it was made for: let go at the end of its command, at the run's rest, end, stop or cap, beside
// whatever the run's own computer does then and never holding that up. A runner that dies leaves an open row, opened
// BEFORE the create under a name of its own, so the run's next claim, its end or the janitor asks the provider for the
// run's computers with the label (letGoLeft), whichever provider the run's own computer is on. The provider ends it by
// itself at OFFLOAD_LIFE_MS whatever happens here.
import { boxDevImageRef, type ComputerClient, type ComputerConnection, type ComputerProvider, type ComputerResources, epochOf, fail, ok, type ProviderEntry, type Result, RUN_LABEL, RUN_ROLE_LABEL, RUN_SERVER_LABEL, RUN_START_LABEL, runLabels } from "@parcha/agentrun-computer";
import { type ComputeLedger, computeMeter, ComputeRefused, pricedOf, teeMeter } from "../compute-cost.js";
import { OFFLOAD_YES_MS, type OffloadCheck } from "../offload-check.js";
import { heldMsOf, OFFLOAD, OFFLOAD_LIFE_MS, OFFLOAD_MAKING } from "../offload-names.js";
import { logLine } from "../print.js";
import type { Claim, ComputerIntervalRow, Store } from "../store/index.js";
import { serverIdOf } from "./agent-computer.js";
import { type ClaimComputer, type ClaimLaunch, claimRequestId, type ComputerForClaimDeps } from "./computer-for-claim.js";
import { figuresOf, intervalWrites, stderrLog } from "./computer-intervals.js";
import { cleanupProviderOptions, type JanitorDeps } from "./computer-janitor.js";
import { storeLedger } from "./computer-ledger.js";
import { redactedProviderText } from "./provider-error-words.js";
import { claimHolds } from "./synced-folder.js";

export { OFFLOAD, OFFLOAD_LIFE_MS };
/** What each size is: its processors, and 4 GiB of memory for each. */
export const OFFLOAD_SIZES = [4, 8, 16] as const;
export type OffloadSize = (typeof OFFLOAD_SIZES)[number];
const memoryMb = (size: OffloadSize): number => size * 4096;
/** What one is billed by: what its provider says it gave, never more than the host's yes and the run's cap were asked for,
 *  and nothing they were not asked for (a disk). */
const billedOf = (asked: { readonly cpus: number; readonly memoryMb: number }, given: ComputerResources = {}): ReturnType<typeof figuresOf> =>
  figuresOf(asked, { cpus: Math.min(given.cpus ?? asked.cpus, asked.cpus), memoryMb: Math.min(given.memoryMb ?? asked.memoryMb, asked.memoryMb) });
/** The longest its create is waited for; and, from its row's opening, until when one never answered may still land. */
export const OFFLOAD_CREATE_MS = 5 * 60_000;
export const OFFLOAD_LAND_MS = 10 * 60_000;
/** How long a row may stand open with no sign of its computer: past it none can be alive, so the row is closed, the run's
 *  bill waits for it no longer, and what no claim held of its time is nobody's to pay. */
export const OFFLOAD_LEFT_MS = OFFLOAD_LIFE_MS + OFFLOAD_LAND_MS;
/** How long letting one go may take: its own bound, never the last save's. */
export const OFFLOAD_LET_GO_MS = 15_000;
/** How often a claim looks again for one it or an earlier claim left. */
const LOOK_AGAIN_MS = 60_000;
/** The least time between asking for the two lists in a row that must miss a computer whose create was never answered. */
export const MISSED_TWICE_MS = 10_000;
/** Of each such row, by its store's rows and its name: when the last list that saw its computer was asked for, and when the
 *  first that missed it since. This process's alone, so another one starts again from its own first list. */
const looked = new WeakMap<object, Map<string, { readonly seen?: number; readonly missed?: number }>>();

/** Whether a row is still under the name it was opened with, before its computer has an id. */
const waiting = (row: Pick<ComputerIntervalRow, "providerId">): boolean => row.providerId.startsWith(OFFLOAD_MAKING);

/** Why one that was made was never reached: its connection failed, its call or its claim was stopped meanwhile (`said`: in
 *  whose words), its create's answer never came, or nothing says (its runner died). */
type Unreached = { readonly why: "no_connection" | "stopped" | "create_unanswered" | "unknown"; readonly said?: string };
/** One line for each second computer that was made and never reached, once it is gone: none of its time is billed to its
 *  run, so what it cost is counted from here, by workspace and by the line's time. `seconds`: as long as its row stood. */
async function saidUnreached(store: LeftDeps["store"], log: (line: string) => void, row: Pick<ComputerIntervalRow, "runId" | "provider" | "startedAt">, id: string, endedAt: number, { why, said }: Unreached): Promise<void> {
  const workspace = await store.runs?.workspace?.(row.runId).catch(() => undefined);
  log(logLine("second_computer_unreached", { run: row.runId, ...(workspace ? { workspace } : {}), provider: row.provider, computer: id, seconds: Math.max(0, Math.round((endedAt - row.startedAt) / 1000)), why, ...(said ? { said } : {}) }));
}

/** `provider` as the run's own computer is made, listed and let go through it: it never lists a second computer. */
export function apartFromOffload(provider: ComputerProvider): ComputerProvider {
  return new Proxy(provider, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key !== "list") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: Parameters<ComputerProvider["list"]>) => {
        const listed = await target.list(...args);
        return listed.ok ? ok(listed.value.filter((one) => one.labels[RUN_ROLE_LABEL] === undefined)) : listed;
      };
    },
  });
}

/** `work`'s answer, or a timeout once `ms` passed (the work goes on unwaited). A throw is an answer too. */
export async function within<T>(ms: number, work: Promise<Result<T>>): Promise<Result<T>> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Result<T>>((resolve) => (timer = setTimeout(resolve, ms, fail("timeout", `no answer within ${ms / 1000} s`))));
  const said = work.catch((error: unknown): Result<T> => fail("unreachable", error instanceof Error ? error.message : String(error)));
  return Promise.race([said, late]).finally(() => clearTimeout(timer));
}
/** The end one's row is given: `at`, or the longest it can have lived. */
const endBy = (startedAt: number, at: number): number => Math.min(at, startedAt + OFFLOAD_LIFE_MS);
/** A second computer's delete, always by its id and `labels`: ok is proof that it is gone. The provider's plain release
 *  answers ok where its one look for the computer finds none, and one look can miss a computer that still runs. */
export const deleted = (provider: ComputerProvider, id: string, labels: Record<string, string>): Promise<Result<void>> =>
  within(OFFLOAD_LET_GO_MS, provider.releaseById?.(id, labels) ?? Promise.resolve(fail("unsupported", "its provider deletes none by its id")));

type ProviderDeps = { readonly store: Pick<Store, "settings" | "sealedKeys" | "computerLedger">; readonly computers: JanitorDeps["computers"]; readonly env?: NodeJS.ProcessEnv | undefined; readonly sealKey?: Buffer | undefined };
/** The one it is made on, whichever the run's own computer is on (its descriptor's `secondComputer`), as this
 *  server has it now, its keys kept in `secrets`; its words where it has none. */
export async function offloadProvider(deps: ProviderDeps, secrets: string[], more: { readonly claim?: { runId: string; epoch: number }; readonly boxAllow?: readonly string[] | "none" } = {}): Promise<{ readonly provider: ComputerProvider; readonly entry: ProviderEntry } | string> {
  const { computers, store } = deps;
  const entry = computers.kinds.PROVIDERS.find((one) => one.secondComputer === true);
  const make = entry && Object.hasOwn(computers.providers, entry.id) ? computers.providers[entry.id] : undefined;
  if (!entry || !make) return "this server has no provider for a second computer";
  const options = await cleanupProviderOptions(entry.id, undefined, { store, computers, ...(deps.env ? { env: deps.env } : {}), sealKey: deps.sealKey }, (key) => secrets.push(key));
  if (!options.ok) return options.error.message;
  return { provider: await make(options.options, { ledger: storeLedger(store.computerLedger, entry.id), ...more }), entry };
}

export type LeftDeps = ProviderDeps & { readonly store: ProviderDeps["store"] & { readonly computerIntervals?: Store["computerIntervals"]; readonly runs?: Partial<Pick<Store["runs"], "workspace">> }; readonly log?: ((line: string) => void) | undefined; readonly now?: (() => number) | undefined };
export type LeftOf = {
  readonly runId: string;
  /** The run's start; undefined where its row is gone (its id alone, on this server, then says whose it is). */
  readonly startedAt?: number;
  /** Only computers of a claim below this epoch. */
  readonly below: number;
  /** Asked before the listing and before each delete: false once another claim may hold the run. */
  readonly may: () => Promise<boolean>;
  /** Why the one whose row began then was never reached, where the caller made it. */
  readonly why?: (startedAt: number) => Unreached | undefined;
};
/**
 * The second computers a run's claims left, let go by the provider's own list of the run's computers with the
 * label. Asks nothing where the run has no open row of one. Answers how many rows still stand open: one whose create may
 * yet land, one whose delete failed, all of them where the provider did not answer; past OFFLOAD_LEFT_MS a row is closed
 * all the same. Never throws.
 */
export async function letGoLeft(deps: LeftDeps, of: LeftOf): Promise<number> {
  const { runId } = of;
  const intervals = deps.store.computerIntervals;
  const log = deps.log ?? stderrLog;
  const now = deps.now ?? Date.now;
  const secrets: string[] = [];
  let open: ComputerIntervalRow[] = [];
  if (!intervals?.made) return 0;
  const looks = looked.get(intervals) ?? new Map<string, { readonly seen?: number; readonly missed?: number }>();
  looked.set(intervals, looks);
  try {
    // A row being made says its claim in its name; one that has its id is read off its computer's label below.
    open = (await intervals.forRun(runId)).filter((row) => row.kind === OFFLOAD && row.endedAt === null);
    if (open.length === 0 || !(await of.may())) return open.length;
    const writes = intervalWrites(deps.store, log, now);
    const over = (row: ComputerIntervalRow): boolean => now() - row.startedAt >= OFFLOAD_LEFT_MS;
    const ended = async (row: ComputerIntervalRow, id: string): Promise<void> => {
      const at = endBy(row.startedAt, now());
      await writes.ended(row.provider, id, undefined, at);
      if (row.connectedAt === null && row.bookedMs === 0) await saidUnreached(deps.store, log, row, id, at, of.why?.(row.startedAt) ?? { why: waiting(row) ? "create_unanswered" : "unknown" });
    };
    const close = async (row: ComputerIntervalRow): Promise<void> => {
      if (waiting(row)) await intervals.made!(row.provider, row.providerId, null);
      else await ended(row, row.providerId);
      looks.delete(row.providerId);
      open = open.filter((one) => one !== row);
    };
    const made = await offloadProvider(deps, secrets).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    const labels = { [RUN_LABEL]: runId, [RUN_ROLE_LABEL]: OFFLOAD, [RUN_SERVER_LABEL]: await serverIdOf(deps.store), ...(of.startedAt === undefined ? {} : { [RUN_START_LABEL]: String(of.startedAt) }) };
    // What a list says is of when it was asked for, however late it comes: two asked for at one moment are one miss.
    const asked = now();
    const listed = typeof made === "string" ? fail("refused", made) : await within(OFFLOAD_LET_GO_MS, made.provider.list(labels, { starting: true }));
    if (!listed.ok || typeof made === "string") {
      log(`run ${runId}'s second computer could not be asked for: ${redactedProviderText(listed.ok ? "" : listed.error, secrets)}`);
      for (const row of open.filter(over)) await close(row);
      return open.length;
    }
    const kept = new Set<string>();
    for (const one of listed.value) {
      const epoch = epochOf(one.labels);
      if (Object.entries(labels).some(([key, value]) => one.labels[key] !== value)) continue;
      const row = open.find((row) => row.providerId === one.ref.id) ?? (epoch.ok ? open.find((row) => waiting(row) && row.providerId.includes(`#${epoch.value}#`)) : undefined);
      if (row) looks.set(row.providerId, { seen: Math.max(asked, looks.get(row.providerId)?.seen ?? asked) });
      if (!epoch.ok || epoch.value >= of.below) {
        if (row) kept.add(row.providerId);
        continue;
      }
      if (!(await of.may())) return open.length;
      const released = await deleted(made.provider, one.ref.id, labels);
      if (!released.ok) {
        if (row) kept.add(row.providerId);
        log(`run ${runId}'s second computer ${one.ref.name} could not be let go: ${redactedProviderText(released.error, secrets)}`);
        continue;
      }
      log(`run ${runId}: let go of the second computer ${one.ref.name} an earlier claim left`);
      if (!row) continue;
      if (waiting(row)) await intervals.made(row.provider, row.providerId, one.ref.id);
      await ended(row, one.ref.id);
      looks.delete(row.providerId);
      open = open.filter((left) => left !== row);
    }
    for (const row of open) {
      if (!over(row)) {
        if (kept.has(row.providerId)) continue;
        // Not in the list: one being made may still land until OFFLOAD_LAND_MS, and from then on two lists in a row must
        // miss it, as it has no id to be deleted by. Of one with an id one listing is no proof either: it is deleted by
        // its id, where its own labels say it is this one, and only an ok says it is gone.
        if (waiting(row)) {
          if (asked - row.startedAt < OFFLOAD_LAND_MS) continue;
          const { seen, missed } = looks.get(row.providerId) ?? {};
          // Asked for before one that saw it: it says nothing of the time since.
          if (seen !== undefined && asked <= seen) continue;
          if (missed === undefined) looks.set(row.providerId, { ...(seen === undefined ? {} : { seen }), missed: asked });
          if (missed === undefined || asked - missed < MISSED_TWICE_MS) continue;
        } else {
          if (!(await of.may())) return open.length;
          const released = await deleted(made.provider, row.providerId, labels);
          if (!released.ok) {
            log(`run ${runId}'s second computer ${row.providerId} is in no list and could not be let go: ${redactedProviderText(released.error, secrets)}`);
            continue;
          }
        }
      }
      await close(row);
    }
  } catch (error) {
    log(`run ${runId}'s second computer could not be let go: ${redactedProviderText(error instanceof Error ? error : String(error), secrets)}`);
  }
  return open.length;
}

/** The janitor's pass: every run with an open row that no claim holds now, over or at rest: a rest's own let-go may have
 *  failed, or its runner died. A claim that starts meanwhile moves the run's epoch on, and what is its own is left to it. */
export async function sweepOffload(deps: LeftDeps & { readonly store: LeftDeps["store"] & Pick<Store, "runs"> }): Promise<void> {
  const { runs, computerIntervals } = deps.store;
  for (const runId of new Set(((await computerIntervals?.openOf?.(OFFLOAD)) ?? []).map((row) => row.runId))) {
    const run = await runs.get(runId);
    const may = async (): Promise<boolean> => (await runs.heldAt(runId)) === undefined && (await runs.get(runId))?.epoch === run?.epoch;
    if (await may()) await letGoLeft(deps, { runId, ...(run ? { startedAt: run.startedAt } : {}), below: run ? run.epoch + 1 : Number.MAX_SAFE_INTEGER, may });
  }
}

/** What the answer of a command on one from the plain box image says. */
const PLAIN_IMAGE = "The image with the build tools could not be had, so the second computer started from the plain one: it has Node, npm, Python and git, and no compilers, Go, pnpm, bun, uv, tmux, PostgreSQL or Valkey.";
/** The run's second computer while its one command runs. */
export interface OffloadComputer {
  readonly client: ComputerClient;
  /** Aborted, its reason why, once the computer is let go or lost to the claim. */
  readonly gone: AbortSignal;
  /** What its command's answer says of it. */
  readonly note?: string;
}
export interface OffloadComputers {
  keep: import("./keep-computer.js").TakeKept;
  /** A second computer of `size`, once `check` allows it; its words where there is none to have. One at a time. */
  take(size: OffloadSize, signal?: AbortSignal, check?: OffloadCheck): Promise<{ readonly ok: true; readonly computer: OffloadComputer } | { readonly ok: false; readonly words: string }>;
  /** Lets it go, if there is one (`why`: what its command's answer says). Every call waits for the same end, at most
   *  OFFLOAD_LET_GO_MS from the first of them. Whether there was one. */
  letGo(why: string): Promise<boolean>;
  /** Begins the same, and waits for its time to be booked alone, never for its provider (`landing`: nor for one still
   *  being made, unless this is set). */
  pay(why: string, landing?: boolean): Promise<boolean>;
}

type ClaimStore = Parameters<typeof offloadProvider>[0]["store"] & { readonly runs: Pick<Store["runs"], "get"> & Partial<Pick<Store["runs"], "workspace">>; readonly computerIntervals?: Store["computerIntervals"] };

/** The claim's second computers (OffloadComputers), and what earlier claims left let go beside its start. */
export function offloadComputers(launch: ClaimLaunch, store: ClaimStore, deps: ComputerForClaimDeps): OffloadComputers {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? stderrLog;
  const { runId, epoch, startedAt } = launch;
  const holds = async (): Promise<boolean> => claimHolds((id) => store.runs.get(id), launch)().catch(() => false);
  const own: LeftDeps = { store, computers: deps, ...(deps.compute ? { env: deps.compute.env } : {}), sealKey: deps.sealKey, log, now };
  // One that isn't known to be gone, an earlier claim's or (once `below` takes it in) this one's own: looked for beside
  // the claim's start, and each minute until it is; none is made meanwhile. Never while this claim has one standing.
  let below = epoch;
  let left: Promise<number> = Promise.resolve(0);
  let owed: Standing | undefined;
  let timer: NodeJS.Timeout | undefined;
  /** Tells the host it is gone, and the time of it the run is billed for, as its usage lines count it: 0 for one never
   *  reached, no figure where its meter has not settled, or its row lacks its end or any of the time its meter held. */
  const told = async (one: Standing | undefined): Promise<void> => {
    if (!one?.check || !one.row) return;
    const { provider, startedAt: from } = one.row;
    const rows = (await store.computerIntervals?.forRun(runId).catch(() => undefined)) ?? [];
    // By its start, as one that landed late has its id from the provider's list alone: one stands at a time.
    const row = rows.filter((row) => row.kind === OFFLOAD && row.provider === provider && row.startedAt === from).at(-1);
    one.check.ended(provider, one.settled && row && row.endedAt !== null && row.bookedMs === one.held ? Math.round(heldMsOf(row, row.endedAt) / 1000) : undefined);
  };
  const later = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => void holds().then((mine) => (!mine ? undefined : standing ? later() : again())), LOOK_AGAIN_MS).unref();
  };
  const again = (): void => {
    left = letGoLeft(own, { runId, startedAt, below, may: holds, why: (at) => (owed?.row?.startedAt === at ? owed.unreached : undefined) });
    void left.then((count) => (count === 0 ? told(owed) : later()));
  };

  /** `over`: its making's end, whatever came of it; `end`: lets go of what was made; `pay`: books its time up to its
   *  first call; `bound`: the one wait for its end; `lost`: not known to be gone; `row`: what its interval row says; `held`: the ms its
   *  meter booked or kept owed; `settled`: all of them; `unreached`: why it was made and never reached. */
  type Standing = { readonly stop: AbortController; readonly check: OffloadCheck | undefined; row?: { readonly provider: string; readonly startedAt: number }; held: number; settled?: true; lost?: true; unreached?: Unreached; end: (() => Promise<void>) | undefined; pay?: () => Promise<unknown>; over: Promise<unknown>; ending?: Promise<void>; bound?: Promise<unknown> };
  let standing: Standing | undefined;
  let taken = 0;
  if (epoch > 1) again();
  const finish = (one: Standing): Promise<void> => (one.ending ??= one.over.then(() => one.end?.()).catch(() => undefined).then(() => {
    standing = undefined;
    if (!one.lost) return;
    owed = one;
    below = epoch + 1;
    again();
  }));
  /** Its end begun, its time booked up to that. One still being made is let go as it lands; past the bound that goes on
   *  by itself. */
  const begin = (one: Standing, why: string): void => {
    one.stop.abort(new Error(why));
    one.bound ??= within(OFFLOAD_LET_GO_MS, finish(one).then(() => ok(undefined)));
  };
  const letGo = async (why: string): Promise<boolean> => {
    const one = standing;
    if (!one) return false;
    begin(one, why);
    await one.bound;
    return true;
  };
  const pay = async (why: string, landing = false): Promise<boolean> => {
    const one = standing;
    if (!one) return false;
    begin(one, why);
    if (landing) await within(OFFLOAD_LET_GO_MS, one.over.then(() => ok(undefined)));
    await one.pay?.();
    return true;
  };

  const make = async (size: OffloadSize, one: Standing, signal: AbortSignal): Promise<OffloadComputer | string> => {
    const { compute, spec: specOf } = deps;
    const intervals = store.computerIntervals;
    if ((await left) > 0) again();
    if ((await left) > 0) return "The run's earlier second computer is not known to be gone yet. Try again in a few minutes.";
    if (!compute?.ledger.paid || !intervals?.made || !intervals.openOf) return "This run's second computer could not be billed here, so none was made.";
    const secrets: string[] = [];
    const found = await offloadProvider(own, secrets, { claim: { runId, epoch }, boxAllow: launch.boxAllow ?? "none" });
    if (typeof found === "string") return `No second computer can be made here: ${redactedProviderText(found, secrets)}`;
    const { provider, entry } = found;
    const asked = { cpus: size, memoryMb: memoryMb(size) };
    const priced = pricedOf(entry.id, figuresOf(asked), compute.env);
    if (priced.length < 2) return `This server has no price for a second computer of ${size} processors, so none was made.`;
    // The run's network as its launch holds it, or none: never this server's setting of the moment (boxAllowSet).
    const { network: networks } = provider.capabilities();
    const spec = {
      ...specOf(entry, "sandbox", { boxAllow: launch.boxAllow ?? "none", boxAllowSet: true, ...(launch.egress ? { egress: launch.egress } : {}), ...(networks ? { networks } : {}) }),
      ...asked,
      lifetimeMs: OFFLOAD_LIFE_MS,
      labels: { ...runLabels(runId, epoch, launch.server, startedAt), [RUN_ROLE_LABEL]: OFFLOAD },
    };
    // The box image a coding agent builds and tests with: compilers, pnpm, Go, PostgreSQL and tmux on top of the plain one.
    const image = spec.image ?? boxDevImageRef();

    const written = intervalWrites(store, log, now, (launch.claim ?? { runId, epoch }) as Claim);
    // Its own meter on the run's ledger: a next stretch the cap has no room for lets it go, and the run goes on.
    const beside = (ledger: ComputeLedger) => ledgerWith(ledger, {
      pause: async () => void letGo("the run's spend cap has no room for more of its time"),
    });
    const request = `${claimRequestId(launch)}#${OFFLOAD}-${(taken += 1)}`;
    const meterOn = (ledger: ComputeLedger, records: boolean) => computeMeter({ env: compute.env, ledger: beside(ledger), runId, now, log, until: () => (one.row ? one.row.startedAt + OFFLOAD_LIFE_MS : Infinity), ...(records ? { booked: (id, computer, ms) => ((one.held += ms), written.booked(id, computer, ms)), owed: (id, computer, begun, to, at) => ((one.held += to - begun), written.owed(id, computer, begun, to, at)), custody: written.custody } : {}), ...(compute.every ? { every: compute.every } : {}) });
    const meter = compute.runner ? teeMeter(meterOn(compute.runner, false), meterOn(compute.ledger, true)) : meterOn(compute.ledger, true);
    // The host's yes is for this one alone, and an old one is no yes.
    const refused = await one.check?.ask({ provider: entry.id, cpus: size, memory_mb: memoryMb(size), max_seconds: OFFLOAD_LIFE_MS / 1000 });
    if (refused !== undefined) return refused;
    const allowedAt = now();
    const placeholder = `${OFFLOAD_MAKING}${request}`;
    let ahead: Awaited<ReturnType<typeof meter.before>>;
    /** Nothing was made (`sure`), or it is not known: the row goes, or stays for `look`. */
    const none = async (words: string, sure = true): Promise<string> => {
      await ahead?.drop();
      if (sure && (await intervals.made!(entry.id, placeholder, null).then(() => true, () => false))) one.check?.ended(entry.id);
      else one.lost = true;
      return words;
    };
    if (signal.aborted) return none("The run was stopped before its second computer was made.");
    const from = now();
    one.row = { provider: entry.id, startedAt: from };
    try {
      await intervals.opened({ runId, providerId: placeholder, kind: OFFLOAD, ...figuresOf(asked), ...one.row });
      ahead = await meter.before(entry.id, figuresOf(asked), signal);
    } catch (error) {
      await none("");
      throw error;
    }
    if (!ahead && priced.some((resource) => resource.usdPerSecond > 0)) return none("The run's spend cap can't judge a second computer yet, so none was made. Try again.");
    if (signal.aborted || !(await holds())) return none("The run was stopped before its second computer was made.");
    if (now() - allowedAt >= OFFLOAD_YES_MS) return none("The second computer took too long to be allowed, so none was made. Try again.");
    // One bound for both tries and what is between them, so its row says until when either may land.
    const until = AbortSignal.any([signal, AbortSignal.timeout(OFFLOAD_CREATE_MS)]);
    const createFrom = (from: string) => provider.create({ ...spec, image: from }, { requestId: request, signal: until }).catch((error: unknown) => fail("unreachable", error instanceof Error ? error.message : String(error)));
    let created = await createFrom(image);
    let note: string | undefined;
    // A release publishes the dev box image last, so a server can be there before it: the plain one then, which the
    // provider's own computers start from. The first try made nothing (noImage), so its row and its hold stand for this one.
    if (!created.ok && created.error.noImage && spec.image === undefined) {
      // Never waited for past that bound or a stop, whether its provider hears either.
      const over = new Promise<undefined>((resolve) => (until.aborted ? resolve(undefined) : until.addEventListener("abort", () => resolve(undefined), { once: true })));
      const plain = await Promise.race([over, provider.prepareImage?.({ signal: until }).catch(() => undefined)]);
      if (signal.aborted || !(await holds())) return none("The run was stopped before its second computer was made.");
      if (plain?.ok && now() - allowedAt < OFFLOAD_YES_MS) {
        log(`run ${runId}'s second computer starts from the plain box image: ${redactedProviderText(created.error, secrets)}`);
        note = PLAIN_IMAGE;
        created = await createFrom(plain.value);
      }
    }
    if (!created.ok) {
      log(`run ${runId}'s second computer was not made: ${redactedProviderText(created.error, secrets)}`);
      if (created.error.noImage) return none("The provider could not get the image a second computer starts from, so none was made.");
      // Only an answer that made nothing closes the row: a create cut or lost may still land.
      return none("The provider could not start a second computer.", created.error.left !== true && ["refused", "invalid", "unsupported", "denied", "limit", "unauthorized", "no_daemon"].includes(created.error.code));
    }
    const ref = { id: created.value.id, name: created.value.name };
    const figures = billedOf(asked, created.value.resources);
    const madeAt = now();
    let connection: ComputerConnection | undefined;
    // Its row by its own id before anything else: with none, no one could find what it costs.
    const named = await intervals.made(entry.id, placeholder, ref.id, figures).catch(() => false);
    // Up to its end's first step, whatever its provider answers after it.
    let paid: Promise<unknown> | undefined;
    const pay = (): Promise<unknown> => (paid ??= within(OFFLOAD_LET_GO_MS, meter.stop(entry.id, ref.id).then(() => ((one.settled = true), ok(undefined)))));
    // Until it is reached nothing of its time is the run's: only what was held for it is given back.
    one.pay = async () => ahead?.drop();
    one.end = async () => {
      if (one.pay !== pay) one.settled = true;
      const booked = one.pay?.();
      await within(1_000, Promise.resolve(connection?.close()).then(() => ok(undefined)));
      // A claim the run moved past sends nothing more, not even this: the claim that has it lets it go.
      const released = (await holds()) ? await deleted(provider, ref.id, spec.labels) : undefined;
      await booked;
      if (named && released?.ok) {
        const at = endBy(from, now());
        await written.ended(entry.id, ref.id, undefined, at);
        if (one.unreached) await saidUnreached(store, log, { runId, provider: entry.id, startedAt: from }, ref.id, at, one.unreached);
        return told(one);
      }
      one.lost = true;
      log(`run ${runId}'s second computer ${ref.name} is not known to be gone (${released && !released.ok ? redactedProviderText(released.error, secrets) : released ? "its row was not written" : "a later claim holds the run"}): asked for again by the claim that holds the run, its end or the janitor`);
    };
    const stopped = (): string => {
      one.unreached = { why: "stopped", said: one.stop.signal.aborted ? (one.stop.signal.reason as Error).message : "its call was stopped" };
      return "The second computer was let go before its command ran.";
    };
    if (!named) {
      one.unreached = { why: "unknown", said: "its row did not take its id" };
      return "The second computer was let go before its command ran.";
    }
    if (signal.aborted) return stopped();
    const connected = await provider.connect(ref).catch((error: unknown) => fail("unreachable", error instanceof Error ? error.message : String(error)));
    if (connected.ok) connection = connected.value;
    if (signal.aborted) return stopped();
    if (!connected.ok) {
      one.unreached = { why: "no_connection" };
      log(`run ${runId}'s second computer was made and not reached: ${redactedProviderText(connected.error, secrets)}`);
      return "The second computer started and could not be reached, so the command was not run. Its time is not billed to this run.";
    }
    // Reached: its time is the run's from its create's answer on.
    // Both its meters hold it before `start` first waits, so an end that comes while it waits books its time.
    one.pay = pay;
    await meter.start(entry.id, ref.id, figures, ahead, madeAt);
    await written.connected(entry.id, ref.id);
    return { client: connected.value.client, gone: one.stop.signal, ...(note ? { note } : {}) };
  };

  return {
    letGo,
    pay,
    keep: async (request, context, signal) => {
      const { takeKept } = await import("./keep-computer.js");
      return takeKept({ ...own, store: store as Store, now, data: context.data }, launch, deps.spec, request, context, signal)
        .catch(() => ({ ok: false as const, words: "The kept computer could not be reached." }));
    },
    async take(size, signal, check) {
      if (standing) return { ok: false, words: "The run has a second computer already: one at a time." };
      const one: Standing = { stop: new AbortController(), check, held: 0, end: undefined, over: Promise.resolve() };
      standing = one;
      const making = make(size, one, signal ? AbortSignal.any([signal, one.stop.signal]) : one.stop.signal).catch((error: unknown) => {
        const needs = error instanceof ComputeRefused ? error.figures : undefined;
        if (error instanceof ComputeRefused) return `No second computer was made: ${error.message}${needs ? `\nneeds_usd=${needs.needsUsd} spent_usd=${needs.spentUsd} least_cap_usd=${needs.leastCapUsd}` : ""}`;
        log(`run ${runId}'s second computer was not made: ${redactedProviderText(error instanceof Error ? error : String(error), [])}`);
        return "No second computer could be made.";
      });
      one.over = making;
      const made = await making;
      if (typeof made !== "string" && !one.stop.signal.aborted) return { ok: true, computer: made };
      const cut = one.stop.signal.aborted ? `The second computer was let go: ${(one.stop.signal.reason as Error).message}.` : undefined;
      await letGo("it did not start");
      return { ok: false, words: cut ?? (typeof made === "string" ? made : "No second computer could be made.") };
    },
  };
}

/** `ledger` with `more` over it, each of its calls still its own. */
const ledgerWith = (ledger: ComputeLedger, more: Partial<ComputeLedger>): ComputeLedger => ({
  ...(ledger.paid ? { paid: ledger.paid } : {}),
  ...(ledger.pause ? { pause: (refusal) => ledger.pause!(refusal) } : {}),
  ...(ledger.judges ? { judges: () => ledger.judges!() } : {}),
  ...(ledger.judged ? { judged: () => ledger.judged!() } : {}),
  ...(ledger.holdsAhead ? { holdsAhead: () => ledger.holdsAhead!() } : {}),
  ...more,
});

/** What the claim hands computerForClaim for the run's own computer: providers that never list the second one, and a
 *  ledger that lets the second one go before the run's own next stretch is refused. */
export function besideOffload(deps: ComputerForClaimDeps, second: () => OffloadComputers | undefined): ComputerForClaimDeps {
  const makeRoom = async (): Promise<boolean> => (await second()?.pay("the run's spend cap has room for the run's own computer alone", true)) ?? false;
  const providers = Object.fromEntries(Object.entries(deps.providers).map(([id, make]) => [id, make && (async (...args: Parameters<typeof make>) => apartFromOffload(await make(...args)))]));
  const { compute } = deps;
  return { ...deps, providers, ...(compute ? { compute: { ...compute, ledger: ledgerWith(compute.ledger, { makeRoom }), ...(compute.runner ? { runner: ledgerWith(compute.runner, { makeRoom }) } : {}) } } : {}) };
}

/** The claim's own computer with its second one let go at each of its ends: begun first, beside them, never before them,
 *  so the run's last save waits for nothing. What comes before that save (settle, keepRow) waits for no provider either:
 *  the second one's time is booked by then, and its end goes on. */
export function withOffload(own: ClaimComputer, second: OffloadComputers): ClaimComputer & { readonly offload: OffloadComputers } {
  const beside = <A extends unknown[], R>(why: string, call: (...args: A) => Promise<R>, end: "letGo" | "pay" = "letGo") => async (...args: A): Promise<R> => {
    const going = second[end](why);
    try {
      return await call(...args);
    } finally {
      await going;
    }
  };
  return {
    ...own,
    offload: second,
    release: beside("the run ended or was stopped", own.release),
    ...(own.settle ? { settle: beside("the run is ending", own.settle, "pay") } : {}),
    ...(own.ending ? { ending: () => (void second.letGo("the run is ending"), own.ending!()) } : {}),
    ...(own.park ? { park: beside("the run rests", own.park) } : {}),
    ...(own.parkUnsaved ? { parkUnsaved: beside("the run ended", own.parkUnsaved) } : {}),
    ...(own.leave ? { leave: beside("this runner lost the run", own.leave) } : {}),
    ...(own.keepRow ? { keepRow: beside("the run rests", own.keepRow, "pay") } : {}),
  };
}
