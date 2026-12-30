// A claim's computer where the run's launch names a machine somebody else made (run-launch.ts existingComputer): the
// machine reserved for the run and opened, or asked for while it does not run (existing-computer.ts), its connection
// kept through the claim, and let go of at the claim's end. The machine is its owner's: nothing here starts, wakes,
// pauses, limits or deletes one, no ledger books its time, and what the run started there runs on once the claim ends.
//
// Its owner may pause it while nobody works on it, so the claim says when it does (ExistingHold): `in_use` from before
// its first call to its last, and when the machine last answered, once a BEAT_MS while it does. A quiet machine is asked
// with a ping, over the open connection alone.
//
// A connection that breaks is made again at the next call, the way the first was: the claim's number again, so the run's
// programs there run on, and the host asked where the machine does not run. The call that was cut is never sent twice.
import type { ComputerClient, ComputerConnection, ComputerError, DaemonMethod, DaemonMethods, Result } from "@parcha/agentrun-computer";
import { ArchilClaimRefused, loadArchilSettings, machineRegionSettings } from "../archil-settings.js";
import { KEY_TABLE, type KeyTable, providerOptions, type ProviderSettings } from "../computer-keys.js";
import { cutInCallWords } from "../computer-lost.js";
import { GIVEN, LET_GO_WORDS, MACHINE_BACK_WORDS, machineAskedWords, machineEnd, NOT_BACK_WORDS, TAKEN_WORDS, UNASKED_WORDS } from "../existing-computer-words.js";
import type { ComputerAsk } from "../learning-judge.js";
import { stopRun } from "../paid-calls.js";
import { computerDeniedWords, computerStillOffWords } from "../refusal-words.js";
import type { KeyEnv } from "../key-meta.js";
import { getSealedKey } from "../server-keys.js";
import { type Claim, Fenced, type Store } from "../store/store.js";
import { machineKeys } from "./archil-key.js";
import { type ClaimComputer, type ClaimLaunch, type ComputerForClaimDeps, deniedKind } from "./computer-for-claim.js";
import { stderrLog } from "./computer-intervals.js";
import { storeLedger } from "./computer-ledger.js";
import { within } from "./computer-reconnect.js";
import { type ExistingHold, holdExisting, openWhenReady } from "./existing-computer.js";
import { checkMachineFolders, type MachineFolders } from "./machine-disk.js";
import { downAnswered, isOwnWords, ownWords, providerFailed, type ProviderTell, redactedProviderText, saidAlready } from "./provider-error-words.js";
import { type KindRegistry, type ProviderEntry, providerKeys } from "./resolve-computer.js";
import { WorkspaceError } from "./workspace.js";

/** A machine somebody else made, as a run's launch names it: its provider here, its id there, the region it is in, as the
 *  run's start found it, and the folder the run works in, which its owner made. */
export type ExistingMachine = { readonly provider: string; readonly id: string; readonly region: string; readonly folder: string };

/** What such a machine is opened with: its provider's options, in the machine's own region and with that region's account
 *  key, wherever the run's folder is (`disks`: the server's Archil disks). A start asks for them as every claim does, so
 *  it takes no run whose machine this server can't open. Else `why`, for the operator alone: it names keys and settings. */
export async function machineOptions(provider: string, region: string, { kinds, keyOf, disks, env, settings, keyTable = KEY_TABLE }: { readonly kinds: Pick<KindRegistry, "PROVIDERS">; readonly keyOf: (name: string) => Promise<string | undefined>; readonly disks: { readonly region: string } | undefined; readonly env: KeyEnv; readonly settings?: ProviderSettings | undefined; readonly keyTable?: KeyTable | undefined }): Promise<{ readonly ok: true; readonly options: Record<string, string>; readonly keys: Record<string, string> } | { readonly ok: false; readonly why: string }> {
  try {
    const keys = await providerKeys(kinds, machineKeys(keyOf, region, disks, env))(provider);
    const made = providerOptions(provider, keys, machineRegionSettings(settings, region), keyTable);
    return made.ok ? { ok: true, options: made.options, keys } : { ok: false, why: made.error.message };
  } catch (error) {
    if (error instanceof ArchilClaimRefused) return { ok: false, why: error.message };
    throw error;
  }
}

/** The folder of the run's own files on the machine (machine-disk.ts), one per run: its later claims find what the
 *  earlier ones put there. */
export const machineFilesOf = (runId: string): string => `/tmp/agentrun-${runId}`;

/** How often a claim says when its machine last answered, and how long the ping of a quiet one may take. */
export const BEAT_MS = 30_000;
const PING_MS = 5_000;

/** The bounds a test shortens: openWhenReady's, and the beat's. */
export type ExistingBounds = { readonly everyMs?: number; readonly forMs?: number; readonly beatMs?: number; readonly pingMs?: number };

type ExistingDeps = Pick<ComputerForClaimDeps, "kinds" | "providers" | "keyOf" | "sealKey" | "archilCleanup" | "settings" | "keyTable" | "turnedOff" | "onComputerNote" | "onSandbox" | "stopRun" | "signal" | "log" | "now" | "askComputer" | "existingBounds">;
type ExistingStore = Pick<Store, "agents" | "sealedKeys" | "computerLedger" | "settings"> & { readonly runs: Pick<Store["runs"], "get"> };

/** A machine the run can't have, in this server's own `words` (they begin with GIVEN), as its run ends in them. */
const refusal = (words: string): Error => Object.assign(ownWords(machineEnd(words)), { code: "computer_unavailable" });

/** Why the machine was not opened, for whoever reads the run: what is wrong with the machine as the computer package
 *  says it, a vendor's failure in this server's words. The failure's own words go to the runner's log. */
function whyNot(error: ComputerError, provider: string, tell: ProviderTell): string {
  if (saidAlready(error)) return error.message;
  if (error.standing === "other") return TAKEN_WORDS;
  const { class: sorted, words } = providerFailed(error, { provider, kind: "sandbox", site: "claim" }, tell);
  if (error.code === "invalid" || error.code === "unsupported" || error.code === "refused") return `${GIVEN}can't be worked on: ${redactedProviderText(error, tell.secrets)}`;
  const why = sorted === "machine" ? "the connection to it broke each time" : sorted === "down" ? `${provider} ${downAnswered(error) ? "answered with an error on its side" : "couldn't be reached"}` : words;
  return `${GIVEN}could not be opened: ${why.replace(/[.!?]+$/, "")}. Continue this run to try again`;
}

/** What a call is answered once nothing is sent any more. */
const LET_GO: ComputerError = { code: "gone", goneReason: "not_connected", message: LET_GO_WORDS };

/** The machine's client for the run, and what its holder does beside it. */
interface MachineLine {
  readonly client: ComputerClient;
  /** When the machine last answered, on the claim's clock. */
  answeredAt(): number;
  /** Asks a machine that has been quiet since `since` whether it is there, over the open connection alone. */
  ping(since: number): Promise<void>;
  /** Nothing is sent from now on, and the run ends in `words`. */
  end(words: string): Promise<void>;
  /** Nothing is sent from now on, and the connection is closed. */
  close(): Promise<void>;
}

/** The run's one line to its machine: `first`, and a new connection from `open` before the next call once one broke. A
 *  call that was cut is answered as cut, never sent again; one the connection never took goes over the new one. Once
 *  `open` is refused, or a later caller has the machine, the run ends (`stop`) and every later call is refused; once the
 *  claim is over (`signal`, Fenced) nothing more is sent, and the run's end is its loop's to write. */
function machineLine(first: ComputerConnection, { open, stop, signal, now, pingMs }: { readonly open: () => Promise<ComputerConnection>; readonly stop: (words: string) => Promise<void>; readonly signal: AbortSignal; readonly now: () => number; readonly pingMs: number }): MachineLine {
  let line = { connection: first, cut: false };
  let heard = now();
  let over: ComputerError | undefined;
  let closed: Promise<void> | undefined;
  let unasked = 0;
  let opening: Promise<ComputerError | undefined> | undefined;
  const refused = (error: ComputerError): Result<never> => ({ ok: false, error });
  const end = async (words: string): Promise<void> => {
    if (over) return;
    over = { code: "refused", message: words };
    await stop(machineEnd(words));
  };
  /** A new connection in place of the one that broke, one for every call that waits; else why there is none now. */
  const again = (): Promise<ComputerError | undefined> =>
    (opening ??= (async () => {
      try {
        const connection = await open();
        if (over) await connection.close();
        else [line, heard] = [{ connection, cut: false }, now()];
      } catch (error) {
        if (signal.aborted || error instanceof Fenced) over ??= LET_GO;
        else if (isOwnWords(error)) await end(error.message.slice(machineEnd("").length));
        // This server's own failure (its store's): the next call tries again.
        else return { code: "gone", goneReason: "not_connected", message: NOT_BACK_WORDS };
      } finally {
        opening = undefined;
      }
      return over;
    })());
  /** One call over the connection there is, which says so when it broke or is no longer the run's. */
  const send = async <T>(call: (client: ComputerClient) => Promise<Result<T>>): Promise<Result<T>> => {
    const on = line;
    const answer = await call(on.connection.client);
    if (answer.ok) heard = now();
    else if (answer.error.code === "refused") await end(TAKEN_WORDS);
    else if (answer.error.code === "gone" && !on.cut) {
      on.cut = true;
      if (answer.error.unasked && ++unasked > 1) await end(UNASKED_WORDS);
    }
    return answer;
  };
  return {
    client: {
      async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
        for (;;) {
          if (!over && line.cut) {
            const why = await within(again(), [options?.signal]);
            if (options?.signal?.aborted) return refused({ code: "aborted", message: `${method} was aborted before it was sent` });
            if (why) return refused(why);
          }
          if (over) return refused(over);
          const answer = await send((client) => client.call(method, params, options));
          if (answer.ok || answer.error.code !== "gone") return answer;
          if (over) return refused(over);
          if (answer.error.goneReason !== "not_connected") return refused({ code: "gone", message: cutInCallWords(true) });
        }
      },
      close: () => line.connection.client.close(),
    },
    answeredAt: () => heard,
    async ping(since) {
      if (over || line.cut || heard > since) return;
      await send((client) => client.call("ping", {}, { signal: AbortSignal.timeout(pingMs) }));
    },
    end,
    close: () =>
      (closed ??= (async () => {
        over ??= LET_GO;
        await line.connection.close();
      })()),
  };
}

/**
 * The run's computer at a claim whose launch names a machine somebody else made: reserved for the run, opened under the
 * claim's number, and the two folders the run works in there. Throws in the words the run ends in, code
 * computer_unavailable, where another run has the machine, where it can't be worked on, and where it was not ready in
 * openWhenReady's time; `deps.signal`'s reason once that is aborted, and Fenced for a claim that holds its run no more.
 * Its release, at a park and a lost claim too, closes the connection and says the claim works on the machine no more; the
 * machine stays the run's until the run ends.
 */
export async function existingForClaim(launch: ClaimLaunch, machine: ExistingMachine, run: { readonly agentId: string; readonly labels?: Readonly<Record<string, string>> | null }, store: ExistingStore, deps: ExistingDeps): Promise<ClaimComputer> {
  const off = (words: string): ClaimComputer => {
    deps.onComputerNote?.(words);
    return { computer: undefined, off: true, release: async () => {} };
  };
  if (deps.turnedOff) return off(computerStillOffWords(deps.turnedOff));
  const denied = await deniedKind(launch, { kind: "sandbox" }, store, "computer");
  if (denied) return off(computerDeniedWords(denied));

  const folders: MachineFolders = { folder: machine.folder, files: machineFilesOf(launch.runId) };
  try {
    checkMachineFolders(folders);
  } catch (error) {
    if (error instanceof WorkspaceError) throw refusal(`${GIVEN}can't be worked on: ${error.message}`);
    throw error;
  }
  const entry = deps.kinds.PROVIDERS.find((one) => one.id === machine.provider);
  if (!entry) throw refusal(`${GIVEN}is at a provider this server does not have`);
  const now = deps.now ?? Date.now;
  const log = deps.log ?? stderrLog;
  const claim = launch.claim as Claim;
  const { everyMs, forMs, beatMs = BEAT_MS, pingMs = PING_MS } = deps.existingBounds ?? {};
  const { provider, tell } = await providerOf(entry, machine.region, launch, store, deps, log);

  const hold: ExistingHold = await holdExisting(store, machine, claim, now).catch((error: unknown) => {
    throw isOwnWords(error) ? refusal(error.message) : error;
  });
  const letGo = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, letGo.signal]) : letGo.signal;
  /** The claim works on the machine, which last answered at `at`: said in its row. */
  const using = async (at?: number): Promise<void> => {
    if (!(await hold.using(at === undefined ? undefined : new Date(at)))) throw refusal(TAKEN_WORDS);
  };
  const ask: ComputerAsk = deps.askComputer ?? (async () => "no_host");
  /** The machine opened, once it runs. The row says the claim works on it before anything is sent there. */
  const open = async (): Promise<ComputerConnection> => {
    await using();
    let asked = false;
    const opened = await openWhenReady(
      async (within) => await provider.openExisting!(machine.id, { holder: hold.holder, folder: folders.folder, signal: within }),
      async (state, within) => {
        if (!asked) deps.onComputerNote?.(machineAskedWords(state));
        asked = true;
        return await ask({ kind: "computer_needed", agent_id: run.agentId, run_id: launch.runId, labels: run.labels ?? {}, provider: entry.id, computer_id: machine.id, state }, within);
      },
      { signal, ...(everyMs === undefined ? {} : { everyMs }), ...(forMs === undefined ? {} : { forMs }) },
    );
    if (!opened.ok) throw refusal(whyNot(opened.error, entry.label, tell));
    const { connection } = opened.value;
    try {
      signal.throwIfAborted();
      // There from the claim's start: a machine started again may have lost it.
      const made = await connection.client.call("files.mkdir", { path: folders.files, parents: true, mode: 0o700 }, { signal });
      if (!made.ok) throw refusal(`${GIVEN}can't be worked on: the folder of the run's own files, ${folders.files}, could not be made there`);
      await using(now());
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
    if (asked) deps.onComputerNote?.(MACHINE_BACK_WORDS);
    return connection;
  };

  let line: MachineLine;
  try {
    line = machineLine(await open(), { open, stop: deps.stopRun ?? stopRun, signal, now, pingMs });
  } catch (error) {
    await hold.letGo().catch(() => undefined);
    throw error;
  }
  deps.onSandbox?.({ surface: "computer", phase: "attach", provider: entry.id, layer: "computer", evidence: "provider_readback", requested: "none", selected: "none", enforced: "none", managed_by: "vendor", expires_at: null });

  /** What the row says of the machine's last answer, kept no more than a beat behind it. */
  let said = line.answeredAt();
  let beating: ReturnType<typeof setTimeout> | undefined;
  const beat = async (): Promise<void> => {
    try {
      await line.ping(said);
      const at = line.answeredAt();
      if (at > said) {
        if (letGo.signal.aborted) return;
        if (!(await hold.using(new Date(at)))) return await line.end(TAKEN_WORDS);
        said = at;
      }
    } catch (error) {
      // The claim is over: its loop hears so by its own. Any other failure is the store's, and the next beat tries again.
      if (error instanceof Fenced) return;
    }
    schedule();
  };
  const schedule = (): void => {
    if (letGo.signal.aborted) return;
    beating = setTimeout(() => void beat(), beatMs);
    beating.unref();
  };
  schedule();
  let released: Promise<void> | undefined;
  const release = (): Promise<void> =>
    (released ??= (async () => {
      letGo.abort(ownWords(LET_GO_WORDS));
      clearTimeout(beating);
      await line.close().catch(() => undefined);
      // Not said, the row reads as in use only for as long as the claim holds its run.
      await hold.letGo().catch((error: unknown) => log(`run ${launch.runId}'s machine: that the run let go of it could not be written: ${(error as Error).message}`));
    })());
  return {
    computer: {
      kind: "sandbox",
      // Nothing of the run's is mounted there, so there is no mount to read back.
      computer: { id: machine.id, client: line.client, readBack: async () => ({ ok: false, error: { code: "not_found", message: "no run's folder is mounted in a machine somebody else made" } }) },
      machine: folders,
    },
    outlives: true,
    reach: "none",
    release,
    // Kept by its owner, not by the run: a park and a lost claim let go of it as the claim's end does.
    park: async () => (await release(), false),
    leave: async () => (await release(), false),
  };
}

/** The provider the machine is at, made for this claim with the server's own keys, and where its failures are told. */
async function providerOf(entry: ProviderEntry, region: string, launch: ClaimLaunch, store: ExistingStore, deps: ExistingDeps, log: (line: string) => void) {
  const make = Object.hasOwn(deps.providers, entry.id) ? deps.providers[entry.id] : undefined;
  if (!make) throw refusal(`${GIVEN}is at ${entry.label}, and this server has no provider to open it with`);
  const saved = async (name: string) => (deps.sealKey ? await getSealedKey(store, deps.sealKey, name) : undefined);
  const env = deps.archilCleanup?.().env ?? {};
  const found = await machineOptions(entry.id, region, { kinds: deps.kinds, keyOf: deps.keyOf ?? saved, disks: await loadArchilSettings(store, env), env, settings: deps.settings, keyTable: deps.keyTable });
  if (!found.ok) {
    log(`run ${launch.runId}'s machine could not be opened: ${found.why}`);
    throw refusal(`${GIVEN}can't be opened with what this server is set up with, and its log says what is missing`);
  }
  const provider = await make(found.options, { ledger: storeLedger(store.computerLedger, entry.id), claim: { runId: launch.runId, epoch: launch.epoch } });
  if (!provider.openExisting) throw refusal(`${GIVEN}is at ${entry.label}, which can't open a machine somebody else made`);
  const tell: ProviderTell = { runId: launch.runId, log, secrets: Object.values(found.keys) };
  return { provider, tell };
}
