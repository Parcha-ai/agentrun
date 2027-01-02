// A run's computers at its end: once the run is over, whatever ended it, no computer any of its claims made is left
// running. A claim lets go of its own computer at its end, and of every earlier claim's before it makes its own
// (computer-for-claim.ts releaseOlderClaims). A later claim that ends before that point (its computer refused or its
// image failed, a person's stop or cancel, a claim refused before the computer, a claim lost again) never gets there, so a
// lost runner's computer ran on to its deadline: a day on Docker, the vendor's own lifetime elsewhere, billed all along.
// The runner calls this once a run it ended is final (runner.ts announceEnd), before it says the run ended: the run's
// provider, by the agent's computer setting read as the claim reads it (settingOf), lists the run's computers by its
// label, this server's and the run's start (a browser's sessions too, as the claim labels them), and each
// one at or below the ending claim's epoch is deleted (the computer package's releaseOlder). Another server's run of the
// same id is never touched, nor an earlier run of the id on this server (removed, then made again): a computer of its
// left at a later epoch neither fences this end nor goes here, and the janitor ends it at its deadline.
//
// Never let go here: the agent's own computer (a persistent setting: it outlives its runs), a paired computer (a person's
// own, never made or deleted: its id is no provider of the registry), and --faux's computers (the server's own launch
// makes them, with no provider to list). A run whose last claim was its first (epoch 1) is asked the same way: that
// claim's own create, cut off before its computer ran, may have left a part whose removal failed (Docker's egress proxy
// and volume), and releaseOlder removes what the run's ended claims left with no computer, whatever its age, on a
// provider that has such parts. A vendor or a daemon that does not answer (often the very Docker that failed the later
// claim, still hung) is asked again every RUN_END_RETRY_MS until RUN_END_COMPUTERS_MS; a provider that can't be had here
// at all (its key is not in this runner's environment or the store) is not. Either is said in the runner's log, and the
// run's end stands. The janitor (computer-janitor.ts) ends a computer of a run that is over on its next sweep too, for a
// server that stopped before this ran, or a vendor that stayed down past the bound.
//
// A machine the run's park kept (computer-kept.ts) goes too when this end's provider lists it, whichever runner kept it:
// the run is final, so it has no user. Its row is marked ending first (endingKept), so no claim takes it back while the
// delete runs (a follow-up that queues the run again makes a new one). Once that machine is gone, its row is marked
// ended here (finishedKept), whatever came of the other machines' deletes: its own delete answered ok, or its vendor
// says it is gone already, or a later try's list no longer shows it. A row left ending refuses the run's next park until
// a janitor's pass, so a follow-up would keep nothing, and no retry here would find the machine to end it by. A row
// whose machine this list never showed (another runner's engine) stays ending for that runner's end. A
// row a later claim wrote or is taking back (a follow-up that queued the run again while this end
// waited on the store) is that claim's: the mark leaves it as it stands, and the delete leaves its machine. A row
// that reads ended once the deletes are done is removed (forgetEnded): the resume it was ended for came and went, so a
// follow-up that queues the run again reads no keep and never says that lapse again, with no janitor's pass to wait for.
//
// A later claim that took the run before this end got to it (a follow-up queued the stopped run again, claimed it and
// took the kept machine back, the row gone) holds a machine labelled at the epoch of the claim that made it, at or below
// the ending claim's: deleted here, it would go from under that claim's turn. So an end whose run a later claim has
// taken (its epoch moved past the end's own move, run-patch.ts) lets nothing go, and leaves the kept row as it reads:
// every machine left is that claim's to let go, at its own end or its launch (releaseOlderClaims). Read before the mark
// and again after it: a claim takes a row only after its claim, so one not yet there once the row reads ending, ended or
// gone can no longer take a machine of this end's. A read that fails, or finds no run, can't tell whether a later claim
// has the run, and a machine's old label can't either: the end lets nothing go then too (before the mark, it marks
// nothing), said in the log. A later end can try again. The janitor can recover a machine when it can verify that it
// belongs to this server and that its run is terminal and unheld.
// A machine kept on Archil has its park's mount credential removed before its row is marked ended
// (computer-janitor.ts keptMountRevoke, as the janitor's kept pass removes it): an ended row is one no janitor pass
// removes a credential for, so one marked ended first would leave it valid for its ttl with no machine. A remove that
// fails, or an end composed without the runs' environment, leaves the row ending, and the janitor's kept pass removes the
// credential and ends it.
//
// The plane's browser sessions go here too (runner/plane-browser.ts): a run whose revision binds the browser and whose
// claim had no browser computer had its runner open them at the plane's vendor (Browserbase, Kernel), on the keys the
// runner reads for it, under the run's labels. A claim ends the ones it made at its release, but a runner that died
// first ended none. Once the run is final, each such vendor whose keys this runner
// reads for the run lists the run's sessions by its label, and every one at or below the ending claim's epoch is deleted
// (releaseOlder), whatever the claim's epoch: one try, bounded as the computers' are, a failure said in the log. A later
// claim that took the run keeps its sessions, as it keeps its computers; --faux opens no vendor's.
import { withFolderRelease } from "./release-folder.js";
import { type ComputerProvider, epochOf, ok, releaseOlder, RUN_START_LABEL, RUN_SERVER_LABEL } from "@parcha/agentrun-computer";
import { archilBoxRegion, archilRegionsEnabled, providerSettingsNow, runDiskKept } from "../archil-settings.js";
import type { ProviderSettings } from "../computer-keys.js";
import { readLaunchBody } from "../run-launch.js";
import { type Claim, FINAL_STATES, type RunRow, type Store, StoreLaunchMissing } from "../store/index.js";
import { settingOf } from "./computer-for-claim.js";
import { serverIdOf } from "./agent-computer.js";
import { ArchilClaimRefused } from "./archil-claim.js";
import type { ComputerDeps } from "./computer-deps.js";
import { cleanupProviderOptions, keptMountRevoke, sweepKeptComputers } from "./computer-janitor.js";
import { capKeepKeyOf, dropUnsaved, endingKept, finishedKept, forgetEnded, type Kept, type KeptHolder, type KeptMountRevoke, keptPastEnd, keptUnsaved, readKept, savedByRunner, unsavedKeepKeyOf, unsavedKeepOver, unsavedSince } from "./computer-kept.js";
import { apartFromOffload, letGoLeft } from "./offload-computer.js";
import { storeLedger } from "./computer-ledger.js";
import type { ComputerSetting } from "./resolve-computer.js";
import { endingDeletes, intervalWrites } from "./computer-intervals.js";
import { redactedProviderText } from "./provider-error-words.js";

/** The longest a run's end may spend on its computers, every try with its pauses: past it the provider's calls are cut
 *  (one that takes no signal, a release, left to finish on its own) and the run's end goes on, said in the log. */
export const RUN_END_COMPUTERS_MS = 120_000;
/** The pause before a run's end asks a provider that did not answer again. */
export const RUN_END_RETRY_MS = 5_000;
/** How often a run whose kept computer a stop left for its raise is read for a cancel. */
export const RUN_END_WATCH_MS = 5_000;

/** Why a run's end can't have its provider here, which no later try changes: its keys or options. */
class NoProviderHere extends Error {}

type EndingRun = Pick<RunRow, "revisionId" | "epoch" | "startedAt">;
type EndAccount = { kind: "parked"; region: string } | { kind: "run"; except?: string };

/** A releaseOlder answer no later try changes: fenced by a later claim's computer (refused), asked wrongly, or cut. */
const FINAL_CODES: ReadonlySet<string> = new Set(["refused", "invalid", "aborted"]);

/** `provider` with the kept machine `id` out of its lists, where releaseOlder would delete it (labelled at or below the
 *  ending claim's `epoch`, or with no epoch it can read); labelled above, it stays listed and fences the call as before. */
function sparing(provider: ComputerProvider, id: string, epoch: number): ComputerProvider {
  return new Proxy(provider, {
    get(target, key) {
      if (key !== "list") {
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: Parameters<ComputerProvider["list"]>) => {
        const listed = await target.list(...args);
        if (!listed.ok) return listed;
        return ok(listed.value.filter((info) => {
          if (info.ref.id !== id) return true;
          const read = epochOf(info.labels);
          return read.ok && read.value > epoch;
        }));
      };
    },
  });
}

/** `provider` that calls `gone` once the kept machine `id` is gone, whatever comes of the other deletes in the same
 *  release: its own delete answered ok, or not_found or gone (its vendor ended it already), or a list no longer shows it
 *  where an earlier one did (a delete that went through with its answer lost). `seen` carries what earlier lists showed
 *  across tries, each of which makes its provider anew. */
function finishing(provider: ComputerProvider, id: string, seen: { listed: boolean }, gone: () => Promise<void>): ComputerProvider {
  return new Proxy(provider, {
    get(target, key) {
      if (key === "list") {
        return async (...args: Parameters<ComputerProvider["list"]>) => {
          const listed = await target.list(...args);
          if (!listed.ok) return listed;
          if (listed.value.some((info) => info.ref.id === id)) seen.listed = true;
          else if (seen.listed) await gone();
          return listed;
        };
      }
      if (key === "release") {
        return async (...args: Parameters<ComputerProvider["release"]>) => {
          const released = await target.release(...args);
          const [ref, how] = args;
          if (ref.id === id && how === "delete" && (released.ok || released.error.code === "not_found" || released.error.code === "gone")) await gone();
          return released;
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Waits `ms`, or less when `signal` aborts first: whether the wait ran its course. */
const pause = (ms: number, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const done = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", done);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", done, { once: true });
  });

export interface RunEndComputersDeps {
  /** The run's row and launch (its revision and place) and the agent's revision, where its computer setting is; the
   *  computer ledger, for a provider that keeps one. */
  readonly store: Pick<Store, "agents" | "computerLedger" | "settings" | "sealedKeys"> & { readonly runs: Pick<Store["runs"], "get" | "launch"> & Partial<Pick<Store["runs"], "workspace">>; readonly computerIntervals?: Store["computerIntervals"] };
  /** The runs' environment and the server's seal key, as the janitor is handed them: with them, a machine kept on Archil
   *  that this end deletes has its park's mount credential removed (computer-janitor.ts keptMountRevoke) before its row
   *  is marked ended. Absent `env`: that row is left ending, for the janitor's kept pass. */
  readonly env?: NodeJS.ProcessEnv;
  readonly sealKey?: Buffer | undefined;
  /** The runner this end runs in, read at each use (its incarnation may be known only once it started): a computer kept by
   *  it is its own to end, one kept by another runner still there is that runner's (computer-kept.ts heldElsewhere). */
  readonly self?: () => KeptHolder | undefined;
  /** Archil's control plane for that remove: a test's fake. Absent: the region's own. */
  readonly mountControl?: { readonly baseUrl?: string; readonly fetch?: typeof fetch };
  /** The run's computers as the runner composed them (computer-deps.ts computerDepsFrom): the registry, the provider
   *  makers, the key reader, and --faux's launch with the providers it takes. */
  readonly computers: Pick<ComputerDeps, "kinds" | "providers" | "keyOf" | "keyTable" | "settings" | "launch" | "launches" | "keepsUnsaved">;
  /** Where what was let go, and a provider that failed, are said. */
  readonly log: (line: string) => void;
  /** The bound on every try. Default RUN_END_COMPUTERS_MS. */
  readonly timeoutMs?: number;
  /** The pause between tries. Default RUN_END_RETRY_MS. */
  readonly retryMs?: number;
  /** The pause between reads for a cancel. Default RUN_END_WATCH_MS. */
  readonly watchMs?: number;
  /** The plane vendor `vendor`'s provider over `env` (the runner's environment with the run's browser keys): the
   *  registry's (browser-computer.ts planeComputer), unless a test stands in for it. */
  readonly planeVendor?: (vendor: string, env: NodeJS.ProcessEnv) => Promise<ComputerProvider>;
}

/** The run's end for its computers (RunEndComputersDeps): given the claim that ended the run, every computer of the run
 *  at or below its epoch deleted, a provider that did not answer asked again until the bound. Never throws: a failure
 *  is said in the log. */
export function runEndComputers(deps: RunEndComputersDeps): (claim: Pick<Claim, "runId" | "epoch" | "startedAt">) => Promise<void> {
  const { store, computers, log } = deps;
  /** Each computer let go here ends its interval (computer-intervals.ts), on its provider's ok alone. */
  const writes = intervalWrites(store, log);
  /** The provider the run's computers are on, by the agent's setting, and the labels beside the run's they carry (this
   *  server's and the run's start, RUN_SERVER_LABEL and RUN_START_LABEL, a browser's sessions as well); undefined where none
   *  of them is this end's to let go (none, the agent's own, a paired computer, --faux's). */
  const providerOf = async (runId: string, startedAt: number, secrets: string[], account: EndAccount): Promise<{ readonly provider: ComputerProvider; readonly labels: Record<string, string> } | undefined> => {
    const run = await store.runs.get(runId);
    if (!run || run.startedAt !== startedAt) return undefined;
    // A run with no launch row was never claimed: a claim builds its spec from that row, so none made a computer.
    const row = await store.runs.launch(runId).catch((error: unknown) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
    if (!row) return undefined;
    const launch = readLaunchBody(row.body);
    const computer = (launch as { computer?: ComputerSetting } | undefined)?.computer;
    const setting = await settingOf({ revisionId: run.revisionId, ...(computer ? { computer } : {}), ...(launch?.place ? { place: launch.place } : {}) }, store);
    if (!setting || setting.kind === "none" || setting.persistent === true || !setting.provider) return undefined;
    const entry = computers.kinds.PROVIDERS.find((one) => one.id === setting.provider);
    if (!entry) return undefined;
    if (computers.launch && (computers.launches?.(entry.id) ?? true)) return undefined;
    const make = Object.hasOwn(computers.providers, entry.id) ? computers.providers[entry.id] : undefined;
    if (!make) return undefined;
    // A resumed run can have a new box before its old park is cleaned up.
    let region: string | undefined;
    let current: ProviderSettings | undefined;
    if (account.kind === "parked") {
      if (entry.id !== "archil") return undefined;
      region = account.region;
    } else if (entry.id === "archil" && archilRegionsEnabled(deps.env)) {
      region = (await runDiskKept(store, runId, launch))?.region;
      if (account.except) {
        // A stand-alone box or a legacy disk uses the current default. Compare its
        // region but leave the disk region unset so cleanup still uses the default key.
        if (!region) current = await providerSettingsNow(computers.settings, store, deps.env);
        if ((region ?? archilBoxRegion(current)) === account.except) return undefined;
      }
    }
    const options = await cleanupProviderOptions(entry.id, region, deps, key => secrets.push(key), current);
    if (!options.ok) throw new NoProviderHere(options.error.message);
    const labels: Record<string, string> = { [RUN_SERVER_LABEL]: await serverIdOf(store), [RUN_START_LABEL]: String(run.startedAt) };
    // A throw from here on is the vendor's or the daemon's (Docker's architecture asked): asked again.
    return { provider: apartFromOffload(endingDeletes(withFolderRelease(await make(launch?.oneFileSystem === "workspace" ? { ...options.options, sharedMount: true } : options.options, { ledger: storeLedger(store.computerLedger, entry.id) }), entry.id, store, { runId, startedAt }, { log, mounted: launch?.oneFileSystem === "workspace" }), entry.id, writes)), labels };
  };
  /** Whether the end of the claim at `epoch` lets none of run `runId`'s computers go: a later claim took the run since
   *  (that end moved the run's epoch once past the claim's, run-patch.ts, and only a claim or its release moves it
   *  again), or the run can't be read to tell (the read failed, or found no run). A machine a later claim took back keeps
   *  its maker's label, at or below `epoch`, so only this read keeps the deletes off it. Said once in the log when so. */
  const endingRunOf = async (runId: string, epoch: number, startedAt: number): Promise<EndingRun | undefined> => {
    const read = await store.runs.get(runId).then(
      (run) => (run ? { run } : { why: "no such run" }),
      (error: unknown) => ({ why: error instanceof Error ? error.message : String(error) }),
    );
    if ("why" in read) {
      log(`run ${runId}'s end at claim ${epoch} lets no computer go: the run could not be read (${read.why}) to tell whether a later claim holds one of them, so they are left for that claim, the run's next end or a janitor sweep that can verify they are eligible for recovery`);
      return undefined;
    }
    if (read.run.startedAt !== startedAt) {
      log(`run ${runId}'s end at claim ${epoch} leaves computers in place because the store now has a different run with that id`);
      return undefined;
    }
    if (read.run.epoch <= epoch + 1) return read.run;
    log(`run ${runId}'s end at claim ${epoch} lets no computer go: a later claim took the run again and may hold one of them, so they are that claim's to let go`);
    return undefined;
  };
  /** Run `run`'s plane browser sessions at or below `epoch`, deleted at each vendor whose keys this runner reads for the
   *  run (the file's header), `run` as the end read it. Never throws. */
  const endPlaneBrowsers = async (runId: string, epoch: number, run: EndingRun): Promise<void> => {
    if (computers.launch || run.epoch > epoch + 1) return;
    // A vendor's delete takes no signal and sets no timeout of its own: at the bound the run's end is answered whatever
    // the vendor is doing (its call is left to finish on its own), as the computers' end is, said once.
    const bound = deps.timeoutMs ?? RUN_END_COMPUTERS_MS;
    const signal = AbortSignal.timeout(bound);
    let stop = () => {};
    const cut = new Promise<void>((resolve) => {
      stop = () => {
        log(`run ${runId} is over, but its browser sessions could not be let go: their vendor did not answer within ${bound / 1000} s, so they are left to it`);
        resolve();
      };
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      await Promise.race([planeBrowsersEnd(runId, epoch, run, signal), cut]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
  /** endPlaneBrowsers' reads and deletes, each vendor's under `signal`. Never throws. */
  const planeBrowsersEnd = async (runId: string, epoch: number, run: EndingRun, signal: AbortSignal): Promise<void> => {
    const secrets: string[] = [];
    try {
      const { FAUX_ENV } = await import("../model.js");
      if (deps.env?.[FAUX_ENV]) return;
      const stored = await store.agents.revision(run.revisionId);
      if (!stored) return;
      // The run's tools, its start's defaults among them (default-tools.ts): a browser it had by default is swept too.
      const { runRevision } = await import("../default-tools.js");
      // A run with no launch has no defaults; any other failed read goes to the catch below, which says so, never a quiet
      // sweep of nothing while a default browser's sessions keep running.
      const launch = await store.runs.launch(runId).then((row) => readLaunchBody(row.body), (error) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
      const revision = runRevision(stored, launch);
      const { PLANE_BROWSER_KEYS, planeBrowserKeys } = await import("../runner/plane-browser.js");
      const { BROWSER_KEYS } = await import("../tool-plane.js");
      const { browserRunScope, planeComputer } = await import("../browser-computer.js");
      const keys = await planeBrowserKeys({ store: { sealedKeys: store.sealedKeys, runs: store.runs }, sealKey: deps.sealKey, ...(deps.env ? { env: deps.env } : {}) }, revision as never, runId);
      secrets.push(...Object.values(keys));
      const vendors = Object.entries(BROWSER_KEYS).filter(([, names]) => names.every((name) => Boolean(keys[name])));
      if (vendors.length === 0) return;
      const base: NodeJS.ProcessEnv = {};
      for (const [name, value] of Object.entries(deps.env ?? {})) if (!PLANE_BROWSER_KEYS.includes(name)) base[name] = value;
      const labels = browserRunScope({ server: await serverIdOf(store), startedAt: run.startedAt });
      for (const [vendor] of vendors) {
        try {
          const released = await releaseOlder(await (deps.planeVendor ?? planeComputer)(vendor, { ...base, ...keys }), runId, epoch + 1, { signal, labels });
          if (!released.ok) log(`run ${runId} is over, but its browser sessions on ${vendor} could not be let go: ${redactedProviderText(released.error, secrets)}`);
          else if (released.value.released.length > 0) log(`run ${runId} is over: let go of ${released.value.released.length === 1 ? "the browser session" : "the browser sessions"} its claims left on ${vendor}, ${released.value.released.map((ref) => ref.id).join(", ")}`);
        } catch (error) {
          log(`run ${runId} is over, but its browser sessions on ${vendor} could not be let go: ${redactedProviderText(error instanceof Error ? error : String(error), secrets)}`);
        }
      }
    } catch (error) {
      log(`run ${runId} is over, but its browser sessions could not be read: ${redactedProviderText(error instanceof Error ? error : String(error), secrets)}`);
    }
  };
  /** The end of `kept`, once it is gone, where an end of the run kept it for files its last save left: said on the log, its
   *  note removed. */
  const unsavedGone = async (runId: string, kept: Kept): Promise<void> => {
    const agentId = (await store.runs.get(runId))?.agentId;
    if (agentId === undefined || !(await keptUnsaved(store.settings, { agentId, runId }, kept))) return;
    const note = unsavedKeepKeyOf(agentId, runId);
    log(unsavedKeepOver(runId, kept, "gone", { since: await unsavedSince(store.settings, note, kept), now: await store.sealedKeys.clock().catch(() => Date.now()) }));
    await dropUnsaved(store.settings, runId, note, kept);
  };
  /** An unreadable reservation leaves cleanup to the next sweep. */
  const leftForRaise = async (runId: string, epoch: number): Promise<{ readonly id: string; readonly leftMs: number } | false | undefined> => {
    try {
      const kept = await readKept(store.settings, runId);
      if (!kept || kept.ending || kept.ended || (kept.taking !== undefined && !savedByRunner(kept)) || kept.epoch > epoch) return undefined;
      const now = await store.sealedKeys.clock();
      // Only the watch or its recovery can finish a command, including while a stop is saving.
      if (kept.commands) return { id: kept.id, leftMs: 0 };
      const leftMs = (await keptPastEnd(store.settings, await store.runs.get(runId), runId, kept, now)).until - now;
      return leftMs > 0 ? { id: kept.id, leftMs } : undefined;
    } catch {
      return false;
    }
  };
  /** A purge erases the run's launch, which a run's end picks the provider by. The kept row names its own, so the
   *  janitor's kept pass is run at once, over this run's row alone. */
  const endPurged = async (runId: string): Promise<void> => {
    if (!deps.env) return;
    const secrets = new Set<string>();
    const self = deps.self?.();
    const swept = await sweepKeptComputers({ store, computers, env: deps.env, sealKey: deps.sealKey, ...(self ? { self } : {}), ...(deps.mountControl ? { mountControl: deps.mountControl } : {}), log, leftStart: {}, only: runId }, secrets);
    for (const words of swept?.failed ?? []) log(`run ${runId} is purged, but its kept computer could not be ended, so it is left to the computer janitor: ${redactedProviderText(words, [...secrets])}`);
  };
  const endsNow = async ({ runId, epoch }: Pick<Claim, "runId" | "epoch">, run: RunRow): Promise<boolean> => {
    const kept = await readKept(store.settings, runId);
    if (!kept) return run.outcome === "cancelled";
    if (kept.ended || kept.epoch > epoch) return false;
    return kept.ending === true || ((kept.taking === undefined || savedByRunner(kept)) && !(await keptPastEnd(store.settings, run, runId, kept, await store.sealedKeys.clock())).until);
  };
  /** A cancel, a purge or a delete of a run that is over is written with no runner to end it (store cancelStopped,
   *  runs.purge), so the run is read until the keep's time, and each ends its computer at once. A follow-up ends the
   *  watch: the run is a claim's again. */
  const watchForCancel = (claim: Pick<Claim, "runId" | "epoch" | "startedAt">, leftMs: number): void => {
    if (leftMs <= 0) return;
    const last = Date.now() + leftMs;
    const look = async (): Promise<void> => {
      const read = await store.runs.get(claim.runId).then((run) => ({ run }), () => undefined);
      if (!read) return next();
      if (!read.run) return void (await endPurged(claim.runId));
      if (!(FINAL_STATES as readonly string[]).includes(read.run.state) || read.run.startedAt !== claim.startedAt) return;
      if (read.run.purgedAt != null) await endPurged(claim.runId);
      else if (await endsNow(claim, read.run)) await end(claim);
      else next();
    };
    const next = (): void => {
      if (Date.now() >= last) return;
      setTimeout(() => {
        void look().catch((error: unknown) => log(`run ${claim.runId}'s kept computer could not be ended after its stop, so it is left to its keep's time: ${redactedProviderText(error instanceof Error ? error : String(error), [])}`));
      }, deps.watchMs ?? RUN_END_WATCH_MS).unref?.();
    };
    next();
  };
  /** The run's second computers at or below `epoch` let go, asked again until the bound; none without an open row. */
  const endOffload = async (runId: string, epoch: number, startedAt: number): Promise<void> => {
    const last = Date.now() + (deps.timeoutMs ?? RUN_END_COMPUTERS_MS);
    const may = async (): Promise<boolean> => (await endingRunOf(runId, epoch, startedAt)) !== undefined;
    while ((await letGoLeft(deps, { runId, startedAt, below: epoch + 1, may })) > 0) {
      const pauseMs = deps.retryMs ?? RUN_END_RETRY_MS;
      if (Date.now() + pauseMs >= last) return;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  };
  const end = async ({ runId, epoch, startedAt }: Pick<Claim, "runId" | "epoch" | "startedAt">): Promise<void> => {
    if (startedAt === undefined) {
      log(`run ${runId}'s end at claim ${epoch} leaves computers for the janitor because the claim has no run start`);
      return;
    }
    // Use the start recorded at the claim. The run may have been replaced while this callback waited.
    let read = await endingRunOf(runId, epoch, startedAt);
    if (!read) return;
    const seen = (run: EndingRun) => void (read = run);
    // Its second computer (offload-computer.ts), on whichever provider the run's own is, beside that one's end.
    const second = endOffload(runId, epoch, startedAt);
    try {
      await endComputers(runId, epoch, startedAt, () => (read = undefined), seen);
    } finally {
      await second;
      if (read) await endPlaneBrowsers(runId, epoch, read);
    }
  };
  return end;
  /** The computers' end for the claim at `epoch` (the file's header), once a first read found no later claim. `movedOnNow`:
   *  told when the second read finds one. */
  async function endComputers(runId: string, epoch: number, startedAt: number, movedOnNow: () => void, readRun: (run: EndingRun) => void): Promise<void> {
    const bound = deps.timeoutMs ?? RUN_END_COMPUTERS_MS;
    const signal = AbortSignal.timeout(bound);
    // Its kept row, where its park kept one, marked ending before any delete: no claim takes that machine back now. A
    // later claim's keep is left as it stands, its machine with it (endingKept). A mark the store fails is tried again;
    // a machine whose row no try marked is not deleted, since a claim could still take the row and attach it mid-delete:
    // it is left for its row's own time (its keeper's end, or a janitor's pass, which marks the row first). A row that
    // could not even be read names no machine, so none of the run's is deleted here, and the janitor's sweep ends them.
    const held = await leftForRaise(runId, epoch);
    if (held === false) return;
    if (held) watchForCancel({ runId, epoch, startedAt }, held.leftMs);
    // The note names one keep, so one left behind matches no other: a failed remove holds up nothing.
    else await Promise.resolve().then(() => store.settings.remove(capKeepKeyOf(runId))).catch(() => undefined);
    const marked = held ? { kind: "left" as const, id: held.id } : await endingKept(store.settings, runId, epoch, startedAt);
    if (marked.kind === "unmarked") {
      log(`run ${runId} is over, but its kept computer's row could not be marked ending (${marked.why}): ${marked.id === undefined ? "no computer of the run is let go here, and the computer janitor's next sweep ends them" : `${marked.id} is left for its row's time, which ends it`}`);
      if (marked.id === undefined) return;
    }
    const run = await endingRunOf(runId, epoch, startedAt);
    if (!run) return movedOnNow();
    readRun(run);
    /** The kept machine this end leaves: a later claim's, or one whose row no try marked. */
    const spared = marked.kind === "marked" ? undefined : marked.id;
    /** The kept row this end marked ending: ended as soon as its own machine is gone (finishing), so a follow-up's park
     *  writes its own keep, though another machine's delete failed and this end asks again or gives up. On Archil, its
     *  park's mount credential is removed first (finishedKept); one that fails leaves the row ending, said. */
    const kept = marked.kind === "marked" ? marked.kept : undefined;
    const seen = { listed: false };
    let finished = false;
    const mountSecrets = new Set<string>();
    const revokeMount = deps.env !== undefined ? keptMountRevoke({ verify: deps.computers.keepsUnsaved, settings: store.settings, sealedKeys: store.sealedKeys, env: deps.env, sealKey: deps.sealKey, ...(deps.mountControl ? { mountControl: deps.mountControl } : {}) }, () => store.sealedKeys.clock(), mountSecrets) : undefined;
    const revoked: KeptMountRevoke | undefined = revokeMount && (async (id, row) => {
      try {
        await revokeMount(id, row);
      } catch (error) {
        log(`run ${runId} is over and its kept ${row.kind} ${row.id} is gone, but its mount credential could not be removed (${redactedProviderText(error instanceof Error ? error : String(error), [...mountSecrets])}): its row is left ending, and the computer janitor's next pass removes it`);
        throw error;
      }
    });
    const gone = async () => {
      if (finished || !kept) return;
      finished = true;
      await finishedKept(store.settings, runId, kept, revoked);
      await unsavedGone(runId, kept).catch(() => undefined);
    };
    const endAccount = async (account: EndAccount) => {
      // Box ids are local to an account. Deleting a namesake in the new region cannot
      // finish the park or revoke its mount.
      const park = account.kind === "run" && account.except ? undefined : kept;
      let said = false;
      const failed = (why: string) => {
        if (said) return;
        said = true;
        log(`run ${runId} is over, but its computers could not be let go: ${why}`);
      };
      /** The last try's failure, for the line said at the bound. */
      let why = () => `its provider did not answer within ${bound / 1000} s`;
      const tries = async () => {
        for (;;) {
          const secrets: string[] = [];
          try {
            const found = await providerOf(runId, startedAt, secrets, account);
            if (!found) return;
            const provider = spared !== undefined ? sparing(found.provider, spared, epoch) : park ? finishing(found.provider, park.id, seen, gone) : found.provider;
            // Every claim's at or below this one's: a computer of a later epoch fences the call (a later claim holds the run).
            const released = await releaseOlder(provider, runId, epoch + 1, { signal, labels: found.labels });
            if (released.ok) {
              const names = released.value.released.map((ref) => ref.name);
              if (names.length > 0) log(`run ${runId} is over: let go of ${names.length === 1 ? "the computer" : "the computers"} an earlier claim left on ${provider.id}, ${names.join(", ")}`);
              const { leftovers } = released.value;
              if (leftovers.length > 0) log(`run ${runId} is over: removed what its claims left with no computer on ${provider.id}, ${leftovers.join(", ")}`);
              return;
            }
            why = () => `on ${provider.id}, ${redactedProviderText(released.error, secrets)}`;
            if (FINAL_CODES.has(released.error.code)) return failed(why());
          } catch (error) {
            why = () => redactedProviderText(error instanceof Error ? error : String(error), secrets);
            if (error instanceof NoProviderHere || error instanceof ArchilClaimRefused) return failed(why());
          }
          if (!(await pause(deps.retryMs ?? RUN_END_RETRY_MS, signal))) return failed(`${why()} (asked until its bound)`);
        }
      };
      // A release takes no signal, and a Docker delete has no timeout of its own: at the bound the run's end is answered
      // whatever the provider is doing (its call is left to finish on its own), so a hung delete never holds the runner.
      let stop = () => {};
      const cut = new Promise<void>((resolve) => {
        stop = () => {
          failed(`${why()} (asked until its bound)`);
          resolve();
        };
        signal.addEventListener("abort", stop, { once: true });
      });
      try {
        await Promise.race([tries(), cut]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    };
    // Give both accounts the same deadline and independent retries. A missing key or a
    // stalled provider in one region must not hold up the other.
    if (kept?.provider === "archil" && kept.region && archilRegionsEnabled(deps.env)) {
      await Promise.all([endAccount({ kind: "parked", region: kept.region }), endAccount({ kind: "run", except: kept.region })]);
    } else {
      await endAccount({ kind: "run" });
    }
    // Its row, where it reads ended now (this end finished it, or it was ended before): the run's no more.
    await forgetEnded(store.settings, runId, epoch, startedAt);
  }
}
