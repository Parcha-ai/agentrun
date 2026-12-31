// `agentrun-serve end-computers --made-since TIME [--even-unsaved] [--agents-own] [--data DIR]`: ends the computers this
// server made, for a server that is being taken down for good, never beside one that goes on. A stopped server's runs' computers that no turn holds (kept, paused, still starting)
// and its agents' own run on: no other server ends them (computer-janitor.ts).
//
// Allowed by AGENTRUN_END_OWN_COMPUTERS=1 alone: without it, nothing is listed or ended. It opens the server's store and
// reads its keys as a runner does, and refuses while a runner of that store is there or a claim holds a run. A computer
// is ended only when its labels name exactly this store's server id (serverOfComputer: a run's server label, an agent's
// owner) and it was made at or after TIME: a store copied from another server holds that server's id, and TIME keeps
// what was made before the copy. A computer's making is the earlier of what its provider lists and what this store
// recorded as it made it (computer_intervals); one with neither is left.
//
// It reads no file in any computer and saves nothing. Unsaved is the computer of a copied (synced) folder whose run is
// still open, or unknown to the store, or whose last copy did not land: counted and said before anything is ended, and
// left without --even-unsaved. An agent's own computer holds what is on its disk, which may be nowhere else: counted by
// itself, and left without --agents-own, whatever else is asked.
//
// Each computer is deleted and read back from its provider's list: gone from it, or stopped. One that was stopped before
// its delete reads the same if nothing happened, so it must be gone, with one more look LOOK_AGAIN_MS later. It then goes from the store's records as the janitor
// takes one out: its kept row, its interval, its agent's record, and its Archil mount credential. What is about to be
// ended is written first (computer_ending:), so a run of this command cut half way has its records finished by the next.
//
// Exit 0 when nothing failed, 1 when refused or anything failed, 2 for bad arguments.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type ComputerInfo, type ComputerProvider, epochOf, fail, ownerOf, type ProviderEntry, type Result, RUN_LABEL, RUN_ROLE_LABEL } from "@parcha/agentrun-computer";
import { agentDiskOf, inArchilMode, loadArchilSettings, providerSettingsNow, runDiskKept } from "./archil-settings.js";
import { unlandedCopies } from "./earlier-run.js";
import { END_OWN_COMPUTERS_ENV, switchFrom } from "./env-switch.js";
import { launchOf } from "./handed-values.js";
import { OFFLOAD, OFFLOAD_MAKING } from "./offload-names.js";
import { handedSecret } from "./secrets.js";
import { defaultData } from "./server-fs.js";
import { FINAL_STATES, KEPT_PREFIX, RUNNER_STALE_MS, type RunRow, type Store, storeTarget } from "./store/index.js";
import { STORE_FILE } from "./store/sqlite/store.js";
import { agentComputerHoldKey } from "./store/store.js";
import { SEAL_KEY_ENV } from "./tool-keys.js";
import { deleteUnderHold, SERVER_ID_KEY } from "./workspace/agent-computer.js";
import { intervalWrites } from "./workspace/computer-intervals.js";
import { type JanitorDeps, keptMountRevoke, providerRegions, serverOfComputer, serverProvider } from "./workspace/computer-janitor.js";
import { capKeepKeyOf, endedOrRevoked, endKept, type Kept, KEPT_DELETE_MS, keptOf, keptUnsaved, readKept, unsavedKeepKeyOf } from "./workspace/computer-kept.js";
import { redactedProviderText } from "./workspace/provider-error-words.js";
import { folderKindOf } from "./workspace/resolve-computer.js";

export type EndComputersDeps = {
  readonly store: Pick<Store, "runs" | "settings" | "runners" | "computerLedger" | "computerIntervals" | "sealedKeys" | "agents" | "readJournal">;
  readonly computers: JanitorDeps["computers"];
  /** The environment the keys are read from, as the runner hands its janitor. */
  readonly env: NodeJS.ProcessEnv;
  readonly sealKey: Buffer | undefined;
  readonly mountControl?: JanitorDeps["mountControl"];
  /** The providers whose program is not on this machine (hostCommandRefusals): one this store records no computer of is
   *  not asked. */
  readonly hostWhy?: Readonly<Record<string, string>>;
  /** The longest one list or delete is waited for. Default KEPT_DELETE_MS. */
  readonly callMs?: number;
  /** The wait before the second look for a stopped computer still listed: a test's clock. */
  readonly wait?: (ms: number) => Promise<unknown>;
};

export type EndComputersIo = {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Where the setting is read: the process's environment by default. */
  readonly env?: NodeJS.ProcessEnv;
  /** A test's store and providers in place of the data directory's. */
  readonly open?: (data: string) => Promise<EndComputersDeps & { close(): Promise<void> }>;
};

/** A time with its zone, such as 2026-01-31T09:30:00Z: never one read in this machine's own zone. */
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The prefix of what is about to be ended, so a run of this command cut half way has its records finished by the next. */
const ENDING_PREFIX = "computer_ending:";

/** How long after its first read-back a computer that was stopped before its delete, and is still listed, is looked
 *  for once more. */
const LOOK_AGAIN_MS = 5_000;

/** A computer's records: whose it is, and the Archil credential it holds. */
type Ending = {
  readonly provider: string;
  readonly id: string;
  readonly region?: string;
  readonly runId?: string;
  readonly agentId?: string;
  readonly epoch?: number;
  readonly offload?: true;
  readonly mount?: { readonly epoch: number; readonly disk: string; readonly region?: string };
};

type Found = { readonly entry: ProviderEntry; readonly provider: ComputerProvider; readonly info: ComputerInfo; readonly record: Ending; readonly unsaved: boolean };

const LEFT = {
  other_server: "of another server",
  no_server: "with no server's label that can be read",
  made_before: "made before --made-since",
  making_unread: "whose making can't be read",
  unsaved: "with unsaved files",
  agents_own: "agents' own",
  claimed: "a claim took meanwhile",
} as const;
type Left = keyof typeof LEFT;

/** `work`'s answer, or a timeout once `ms` passed (the work goes on unwaited). A throw is an answer too. */
async function within<T>(ms: number, work: () => Promise<Result<T>>): Promise<Result<T>> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Result<T>>((resolve) => (timer = setTimeout(resolve, ms, fail("timeout", `no answer within ${ms / 1000} s`))));
  const said = Promise.resolve().then(work).catch((error: unknown): Result<T> => fail("unreachable", error instanceof Error ? error.message : String(error)));
  return Promise.race([said, late]).finally(() => clearTimeout(timer));
}

/** Why the command does not run now, or undefined: a runner of the store is there, or a claim holds a run. */
async function busy(store: EndComputersDeps["store"]): Promise<string | undefined> {
  const runners = await store.runners.live(RUNNER_STALE_MS);
  if (runners.length > 0) return `${runners.length} runner(s) of this store are still there: stop them first (a runner that was killed counts for ${RUNNER_STALE_MS / 1000} s more)`;
  let held = 0;
  for (const run of await store.runs.list({})) {
    if (!FINAL_STATES.includes(run.state) && (await store.runs.heldAt(run.id)) !== undefined) held++;
  }
  return held > 0 ? `a claim's hold on ${held} run(s) has not run out yet: try again once it has` : undefined;
}

/** Ends this server's computers (the file's head): the exit code. */
export async function endOwnComputers(deps: EndComputersDeps, { since, evenUnsaved, agentsOwn }: { readonly since: number; readonly evenUnsaved: boolean; readonly agentsOwn: boolean }, io: Pick<EndComputersIo, "out" | "err">): Promise<number> {
  const { store, computers, env } = deps;
  const { settings, runs } = store;
  const callMs = deps.callMs ?? KEPT_DELETE_MS;
  const secrets = new Set<string>();
  const words = (error: unknown) => redactedProviderText(error instanceof Error ? error : String(error), [...secrets]);
  const refused = await busy(store);
  if (refused) {
    io.err(`agentrun-serve end-computers: nothing was ended: ${refused}.`);
    return 1;
  }
  const kept = await settings.get(SERVER_ID_KEY);
  const serverId = (kept as { id?: unknown } | null | undefined)?.id;
  if (kept !== undefined && (typeof serverId !== "string" || !/^[0-9a-f]{12}$/.test(serverId))) {
    io.err(`agentrun-serve end-computers: nothing was ended: the store's ${SERVER_ID_KEY} does not read as one.`);
    return 1;
  }
  // A store that never made an id never labelled a computer with one.
  if (typeof serverId !== "string") {
    io.out("ended 0, left 0, failed 0: this store has no server id, so it made no computer");
    return 0;
  }

  let failed = 0;
  const failure = (line: string) => {
    failed++;
    io.err(`failed: ${line}`);
  };
  const left: Record<Left, number> = { other_server: 0, no_server: 0, made_before: 0, making_unread: 0, unsaved: 0, agents_own: 0, claimed: 0 };
  const mode = (await inArchilMode({ settings }, env)) ? 2 : 1;
  const providerSettings = await providerSettingsNow(computers.settings, store, env);
  const keptRows = new Map((await settings.all({ prefix: KEPT_PREFIX })).flatMap((row) => {
    const value = keptOf(row.value);
    return value ? [[row.key.slice(KEPT_PREFIX.length), value] as const] : [];
  }));
  const endings = new Map((await settings.all({ prefix: ENDING_PREFIX })).map((row) => [row.key, row.value as Ending]));
  const endingKey = (one: Pick<Ending, "provider" | "id">) => `${ENDING_PREFIX}${one.provider}:${one.id}`;

  const saveFailed = async (run: RunRow, id: string, held: Kept | undefined): Promise<boolean> => {
    if (held?.id === id && (await keptUnsaved(settings, { agentId: run.agentId, runId: run.id }, held))) return true;
    // A journal that can't be read says nothing: taken as unsaved.
    return unlandedCopies(store, run.id).then((notes) => notes.some((note) => note.computer === undefined || note.computer === id), () => true);
  };
  /** The Archil credential the computer holds: its kept row's disk, what its list reads back, or else its run's disk. */
  const mountOf = async (info: ComputerInfo, run: RunRow | undefined, held: Kept | undefined, folder: string | undefined): Promise<Ending["mount"]> => {
    if (held?.id === info.ref.id && held.folder === "archil" && held.disk !== undefined) return { epoch: held.epoch, disk: held.disk, ...(held.region ? { region: held.region } : {}) };
    if (info.mount && "kind" in info.mount) return info.mount.kind === "archil" ? { epoch: info.mount.epoch, disk: info.mount.disk, region: info.mount.region } : undefined;
    if (folder !== "archil" || !run) return undefined;
    const read = epochOf(info.labels);
    const named = await runDiskKept({ settings }, run.id, await launchOf(store, run.id));
    const disk = named ?? (await agentDiskOf({ settings }, run.agentId, (await loadArchilSettings({ settings }, env))?.region));
    return disk && { epoch: read.ok ? read.value : run.epoch, disk: disk.diskId, ...(disk.region ? { region: disk.region } : {}) };
  };

  // Every computer in every account, sorted into what is ended and what is left, before anything is ended.
  const found: Found[] = [];
  const seen = new Set<string>();
  /** The accounts whose list answered, as `provider` and region: a record there of a computer not in it is of one gone. */
  const listedAccounts = new Set<string>();
  const accountOf = (provider: string, region: string | undefined) => `${provider} ${region ?? ""}`;
  for (const entry of computers.kinds.PROVIDERS) {
    if (!Object.hasOwn(computers.providers, entry.id)) continue;
    const named = [...keptRows.values()].filter((row) => !row.ended && row.provider === entry.id);
    const before = [...endings.values()].filter((row) => row.provider === entry.id);
    if (named.length === 0 && before.length === 0 && Object.hasOwn(deps.hostWhy ?? {}, entry.id)) continue;
    const regions = new Set([...providerRegions(entry.id, env, providerSettings), ...named.map((row) => row.region), ...before.map((row) => row.region)]);
    for (const region of regions) {
      const where = region ? `${entry.id} (${region})` : entry.id;
      let provider: ComputerProvider | undefined;
      try {
        provider = await serverProvider(entry.id, region, deps, (key) => secrets.add(key), providerSettings);
      } catch (error) {
        failure(`${where} could not be asked: ${words(error)}`);
        continue;
      }
      if (!provider) {
        if (named.some((row) => row.region === region) || before.some((row) => row.region === region)) failure(`${where} could not be asked: this server has not its keys, and the store records computers there`);
        continue;
      }
      const listed = await within(callMs, () => provider.list({}, { starting: true }));
      if (!listed.ok) {
        failure(`${where}'s computers could not be listed: ${words(listed.error.message)}`);
        continue;
      }
      listedAccounts.add(accountOf(entry.id, region));
      for (const info of listed.value) {
        const { ref, labels } = info;
        if (seen.has(`${entry.id} ${ref.id}`)) continue;
        seen.add(`${entry.id} ${ref.id}`);
        const server = serverOfComputer(info);
        if (server !== serverId) {
          left[server === undefined ? "no_server" : "other_server"]++;
          continue;
        }
        const runId = labels[RUN_LABEL] || undefined;
        const rows = runId === undefined ? [] : await store.computerIntervals.forRun(runId);
        const times = [info.createdAt?.getTime(), rows.find((row) => row.provider === entry.id && row.providerId === ref.id)?.startedAt].filter((at): at is number => at !== undefined && Number.isFinite(at));
        if (times.length === 0 || Math.min(...times) < since) {
          left[times.length === 0 ? "making_unread" : "made_before"]++;
          continue;
        }
        const run = runId === undefined ? undefined : await runs.get(runId);
        const held = runId === undefined ? undefined : keptRows.get(runId);
        const mine = held?.id === ref.id && held.provider === entry.id ? held : undefined;
        const folder = info.mount && "kind" in info.mount ? info.mount.kind : (mine?.folder ?? folderKindOf(entry, mode));
        const label = ownerOf(labels);
        const agentId = (info.owner ?? (label.ok ? label.value : undefined))?.agent;
        // An agent's own holds no run's folder, and a run's second computer (offload) holds copies alone. Of a run the store
        // does not know, nothing says its files were saved.
        const unsaved = agentId === undefined && labels[RUN_ROLE_LABEL] !== OFFLOAD && folder === "sync" && (run === undefined || !FINAL_STATES.includes(run.state) || (await saveFailed(run, ref.id, mine)));
        const epoch = epochOf(labels);
        const mount = await mountOf(info, run, mine, folder);
        found.push({
          entry, provider, info, unsaved,
          record: {
            provider: entry.id, id: ref.id,
            ...(region ? { region } : {}), ...(runId ? { runId } : {}), ...(agentId ? { agentId } : {}), ...(epoch.ok ? { epoch: epoch.value } : {}),
            ...(labels[RUN_ROLE_LABEL] === OFFLOAD ? { offload: true as const } : {}), ...(mount ? { mount } : {}),
          },
        });
      }
    }
  }

  const unsaved = found.filter((one) => one.unsaved).length;
  const own = found.filter((one) => one.record.agentId !== undefined).length;
  const ending = found.filter((one) => (agentsOwn || one.record.agentId === undefined) && (evenUnsaved || !one.unsaved));
  left.unsaved = evenUnsaved ? 0 : unsaved;
  left.agents_own = agentsOwn ? 0 : own;
  io.out(`${found.length} computer(s) of this server: ${unsaved} with unsaved files (${evenUnsaved ? "ended with the rest, their files lost" : "left; --even-unsaved ends them too"}), ${own} agents' own (${agentsOwn ? "ended with the rest, what is on their disks lost" : "left; --agents-own ends them too"}); ending ${ending.length}`);

  const revoke = keptMountRevoke({ settings, sealedKeys: store.sealedKeys, env, sealKey: deps.sealKey, ...(deps.mountControl ? { mountControl: deps.mountControl } : {}) }, () => store.sealedKeys.clock(), secrets);
  const revokeOf = async ({ runId, mount }: Ending): Promise<void> => {
    if (!runId || !mount) return;
    await revoke(runId, { ...mount, until: await store.sealedKeys.clock() });
  };
  const writes = intervalWrites(store, (line) => io.err(line));
  // No runner and no claim is there, so whatever run holds the agent's computer is not using it.
  const holding = { settings, runs: { get: async () => undefined } };
  const forget = (record: Ending, remove: () => Promise<Result<void>>) => deleteUnderHold(holding, record.agentId!, record.id, async () => true, remove);
  /** A hold this command's earlier, cut run took for its delete: let go, so it does not keep this one off. */
  const letGoCut = async ({ agentId }: Ending): Promise<void> => {
    if (!agentId) return;
    const key = agentComputerHoldKey(agentId);
    const hold = (await settings.get(key)) as { run?: unknown } | null | undefined;
    if (typeof hold?.run === "string" && hold.run.startsWith("delete:")) await settings.removeIf(key, hold);
  };
  /** A computer that is gone, taken out of the store's records. */
  const settle = async (record: Ending, revoked: boolean): Promise<void> => {
    const { provider, id, runId, agentId } = record;
    if (!revoked) await revokeOf(record);
    if (record.offload && runId) {
      const making = (await store.computerIntervals.forRun(runId)).find((row) => row.provider === provider && row.providerId.startsWith(OFFLOAD_MAKING) && row.providerId.includes(`#${record.epoch}#`) && row.endedAt === null);
      if (making) await store.computerIntervals.made?.(provider, making.providerId, id);
    }
    await writes.ended(provider, id);
    if (runId) {
      const row = await readKept(settings, runId);
      if (row?.id === id && row.provider === provider) {
        if (!row.ended) await endKept(settings, runId, row, async () => {});
        const run = await runs.get(runId);
        if (run && (await keptUnsaved(settings, { agentId: run.agentId, runId }, row))) await settings.remove(unsavedKeepKeyOf(run.agentId, runId));
        await settings.remove(capKeepKeyOf(runId));
      }
    }
    if (agentId) {
      const forgotten = await forget(record, async () => ({ ok: true, value: undefined }));
      if (!forgotten.ok) throw new Error(forgotten.error.message);
    }
    await settings.remove(endingKey(record));
  };

  // What an earlier run of this command ended and did not finish recording.
  for (const record of endings.values()) {
    if (seen.has(`${record.provider} ${record.id}`) || !listedAccounts.has(accountOf(record.provider, record.region))) continue;
    try {
      await letGoCut(record);
      await settle(record, false);
    } catch (error) {
      failure(`the records of ${record.provider} computer ${record.id}, gone already, could not be finished: ${words(error)}`);
    }
  }

  let ended = 0;
  for (const { entry, provider, info, record } of ending) {
    const { ref } = info;
    const { runId } = record;
    try {
      if ((await store.runners.live(RUNNER_STALE_MS)).length > 0 || (runId !== undefined && (await runs.heldAt(runId)) !== undefined)) {
        left.claimed++;
        continue;
      }
      if (endings.has(endingKey(record))) await letGoCut(record);
      await settings.put(endingKey(record), record);
      let gone = false;
      /** Its delete, then read back: gone from the list, or stopped where it was not stopped before. */
      const destroy = async (): Promise<Result<void>> => {
        const list = () => within(callMs, () => provider.list({}, { starting: true }));
        // Read again right before the delete, as it may have stopped since the survey. Unread counts as stopped.
        const before = await list();
        const wasStopped = info.state === "stopped" || !before.ok || before.value.some((one) => one.ref.id === ref.id && one.state === "stopped");
        const released = await within(callMs, () => provider.release(ref, "delete"));
        if (!released.ok && released.error.code !== "not_found" && released.error.code !== "gone") return released;
        let listed = await list();
        if (wasStopped && listed.ok && listed.value.some((one) => one.ref.id === ref.id)) {
          await (deps.wait ?? sleep)(LOOK_AGAIN_MS);
          listed = await list();
        }
        if (!listed.ok) return fail(listed.error.code, `its delete was answered, but it could not be read back: ${listed.error.message}`);
        const still = listed.value.find((one) => one.ref.id === ref.id);
        if (still && wasStopped) return fail("refused", "it was stopped before its delete and is still listed");
        if (still && still.state !== "stopped") return fail("refused", `it is still ${still.state} after its delete`);
        gone = true;
        return { ok: true, value: undefined };
      };
      const orThrow = async (): Promise<void> => {
        const done = record.agentId ? await forget(record, destroy) : await destroy();
        if (!done.ok) throw new Error(done.error.message);
      };
      const row = runId === undefined ? undefined : await readKept(settings, runId);
      const keptHere = row !== undefined && row.id === ref.id && row.provider === entry.id && !row.ended;
      if (keptHere) {
        // As the janitor's kept pass ends one: its row marked ending, deleted, its credential removed, marked ended.
        await endKept(settings, runId!, row, () => endedOrRevoked(orThrow, () => revokeOf(record)));
        if (!gone) throw new Error("its kept row changed while it was being ended");
      } else await orThrow();
      await settle(record, keptHere);
      ended++;
    } catch (error) {
      failure(`${entry.id} computer ${ref.name}: ${words(error)}`);
    }
  }

  const reasons = (Object.keys(LEFT) as Left[]).filter((why) => left[why] > 0).map((why) => `${left[why]} ${LEFT[why]}`);
  io.out(`ended ${ended}, left ${Object.values(left).reduce((sum, n) => sum + n, 0)}, failed ${failed}${reasons.length ? ` (left: ${reasons.join(", ")})` : ""}`);
  return failed > 0 ? 1 : 0;
}

/** The server's store and computers, opened as a runner opens them. */
async function openServer(data: string, err: (line: string) => void): Promise<EndComputersDeps & { close(): Promise<void> }> {
  const { openRunnerStore, runEnv, runnerComputers } = await import("./runner/main.js");
  const { bootSealKey } = await import("./seal-key.js");
  const { dockerPathsForRuns } = await import("./box-paths.js");
  const { hostAddressesOnce } = await import("./docker-host-addresses.js");
  const { hostCommandRefusals } = await import("./computers.js");
  const { commandOnPath } = await import("./host-command.js");
  const { PROVIDERS } = await import("@parcha/agentrun-computer");
  if (storeTarget(data, process.env).kind === "sqlite" && !existsSync(join(data, STORE_FILE))) throw new Error(`there is no store in ${data}`);
  const { store } = await openRunnerStore(data, process.env, err, undefined);
  try {
    const seal = await bootSealKey(store, data, { given: handedSecret(SEAL_KEY_ENV) ?? process.env[SEAL_KEY_ENV], role: "runner" });
    const env = runEnv(process.env);
    // Docker declares no hostCommand (its daemon answers for it elsewhere): with no docker program here, it is left unasked
    // as the others are.
    const hostWhy = { ...hostCommandRefusals(PROVIDERS, process.env.PATH), ...(commandOnPath("docker", process.env.PATH) ? {} : { docker: "no docker program" }) };
    const { computerDeps } = runnerComputers(store, env, seal.key, { data, dockerPaths: () => dockerPathsForRuns(env, data), hostAddresses: () => hostAddressesOnce(env), hostWhy });
    return { store, computers: computerDeps, hostWhy, env, sealKey: seal.key, close: async () => (seal.release(), store.close()) };
  } catch (error) {
    await store.close();
    throw error;
  }
}

/** `agentrun-serve end-computers ...`: the exit code (the file's head). */
export async function endComputersMain(argv: readonly string[], usage: string, io: EndComputersIo = { out: console.log, err: console.error }): Promise<number> {
  let values: { data?: string | undefined; "made-since"?: string | undefined; "even-unsaved"?: boolean | undefined; "agents-own"?: boolean | undefined };
  try {
    ({ values } = parseArgs({ args: [...argv], options: { data: { type: "string" }, "made-since": { type: "string" }, "even-unsaved": { type: "boolean" }, "agents-own": { type: "boolean" } } }));
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${usage}`);
    return 2;
  }
  let allowed: boolean;
  try {
    allowed = switchFrom(END_OWN_COMPUTERS_ENV, io.env ?? process.env);
  } catch (error) {
    io.err(`agentrun-serve end-computers: ${(error as Error).message}`);
    return 1;
  }
  if (!allowed) {
    io.err(`agentrun-serve end-computers: nothing was listed or ended: it is not allowed here. ${END_OWN_COMPUTERS_ENV}=1 allows it.`);
    return 1;
  }
  const given = values["made-since"];
  const since = given !== undefined && TIME.test(given) ? Date.parse(given) : Number.NaN;
  if (!Number.isFinite(since)) {
    io.err(`end-computers needs --made-since, a time with its zone such as 2026-01-31T09:30:00Z\n\n${usage}`);
    return 2;
  }
  let server: (EndComputersDeps & { close(): Promise<void> }) | undefined;
  try {
    server = await (io.open ? io.open(values.data ?? defaultData()) : openServer(values.data ?? defaultData(), io.err));
    return await endOwnComputers(server, { since, evenUnsaved: values["even-unsaved"] === true, agentsOwn: values["agents-own"] === true }, io);
  } catch (error) {
    io.err(`agentrun-serve end-computers: ${redactedProviderText(error instanceof Error ? error : String(error), [])}`);
    return 1;
  } finally {
    await server?.close();
  }
}
