// What one host can hold, and whether it can work now. Runs are admitted by memory: each run is a process of its own,
// and each reserves what a run of its harness takes (its entry's runMib, harness-table.ts) out of the memory the host has less the
// server's own (SERVER_MIB). Health reads the server's store and the free disk under the data directory. A start here opens
// a browser only where there is one to open.
import { statfs } from "node:fs/promises";
import { totalmem } from "node:os";
import { REQUEST_BUSY_MS, whenFree } from "./agents.js";
import type { Store } from "./store/index.js";
import { DEFAULT_HARNESS, HARNESSES } from "./harness.js";
import { builtinHarness, ownerHarness, ownerTable } from "./harness-table.js";

/** The port a server listens on unless --port says otherwise (cli.ts), and the one a standalone runner's loopback reads
 *  never go to (runner/main.ts runnerLoopback); and the free disk under the data directory below which health fails,
 *  unless the server says otherwise. Both live in listen-first.ts, which the CLI loads before the rest of the server. */
export { DEFAULT_PORT, MIN_FREE_MIB } from "./listen-first.js";

const MiB = 2 ** 20;
/** Memory the server keeps for itself, before any run, in MiB. Measured with the runs' (harness-table.ts): the server's anon
 *  3 s after its start, 32 starts at limits of 512M to 2048M, was 58 to 81 MB, with no peak at the start over that;
 *  reserved for the high end, 81, plus 47 (+58%), since what it holds grows with the agents and runs it keeps. That is
 *  with the pinned binaries' sha256 checked a chunk at a time: a start that reads the codex binary (294 MB) and the
 *  claude-agent CLI (230 MB) whole sat at 341 to 348 MB on a host of 1 GB or less. */
export const SERVER_MIB = 128;

/** The memory this server may use: its container's limit when it has one (cgroup), else the machine's. */
export function hostMemory(): number {
  const total = totalmem();
  const limit = process.constrainedMemory?.() ?? 0;
  return limit > 0 && limit < total ? limit : total;
}

/** The memory runs may hold on a host of `memory` bytes, in MiB: all of it less the server's own. */
export const runsMemoryMib = (memory: number): number => Math.floor(memory / MiB) - SERVER_MIB;

/** What a run of `harness` reserves, in MiB: its entry's on the owner's table of `env` (harness-table.ts ownerHarness: a
 *  built-in's, or what a harness module declares; a test's stand-in reserves as the built-in it stands in for). A harness
 *  outside that table (no saved revision names one) reserves the most a built-in one does. */
export const runMibOf = (harness: string | undefined, env: NodeJS.ProcessEnv = {}): number => ownerHarness(env, harness)?.runMib ?? Math.max(...HARNESSES.map((id) => builtinHarness(id)!.runMib));

/** How many runs of `harness` alone fit on a host of `memory` bytes. One whose entry says one always fits (pi, the
 *  default) always has one place, as before runs were admitted by memory: a server too small for even that still runs
 *  one at a time. `env`: whose owner's table says what a run weighs (runMibOf). */
export function runsThatFit(harness: string, memory: number, env: NodeJS.ProcessEnv = {}): number {
  const fit = Math.max(0, Math.floor(runsMemoryMib(memory) / runMibOf(harness, env)));
  return ownerHarness(env, harness)?.oneAlwaysFits ? Math.max(1, fit) : fit;
}

/** The default cap on how many runs at once: as many pi runs, the smallest, as fit. */
export const defaultMaxRuns = (memory: number): number => runsThatFit(DEFAULT_HARNESS, memory);

const sizeOf = (mib: number): string => `${Math.round(mib)} MB`;
/** "a pi run", "an opencode run". */
const aRun = (harness: string): string => `${/^[aeiou]/i.test(harness) ? "an" : "a"} ${harness} run`;
/** "pi", "pi and codex", "pi, claude-agent and codex". */
const listed = (names: string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join(""));

/** Why no run of `harness` can ever start on a host of `memory` bytes, in words; undefined when one fits. `env`: whose
 *  owner's table says what each run weighs (runMibOf), and which harnesses the words list. */
export function neverFits(harness: string, memory: number, env: NodeJS.ProcessEnv = {}): string | undefined {
  if (runsThatFit(harness, memory, env) > 0) return undefined;
  // Those the server lists (an entry it hides, Goose before it is installed, is never named: harness-table.ts hidden).
  const fit = Object.entries(ownerTable(env)).filter(([id, entry]) => entry.hidden?.(env) === undefined && runsThatFit(id, memory, env) > 0).map(([id]) => id);
  return `This server has ${sizeOf(memory / MiB)} of memory and keeps ${sizeOf(SERVER_MIB)} for itself; ${aRun(harness)} needs about ${sizeOf(runMibOf(harness, env))} more, so it can't start here. ${listed(fit)} runs fit.`;
}

/** The cap on how many runs at once: `given`, else `AGENTRUN_MAX_RUNS`, else the default for this host's memory. A runner
 *  holds at most this many; a run past it waits queued, never refused for a place. */
export function maxRunsOf(env: NodeJS.ProcessEnv, given?: number): number {
  const value = given ?? (env.AGENTRUN_MAX_RUNS ? Number(env.AGENTRUN_MAX_RUNS) : defaultMaxRuns(hostMemory()));
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`max runs is a positive integer (--max-runs, AGENTRUN_MAX_RUNS), not ${given ?? env.AGENTRUN_MAX_RUNS}`);
  return value;
}

/** The server's health. `degraded`: it serves, and every runner here refused to claim any run (`checks.runner` refused,
 *  `runner_refused` their words, runner/presence.ts); answered 200 like ok, since a platform whose health check restarts a
 *  service it reads as down would restart it in a loop, and a restart changes no runner's setting. `failing` (503) is the
 *  store or the disk. */
export type Health = { status: "ok" | "degraded" | "failing"; checks: { store: "ok" | "does_not_open"; disk: "ok" | "below_floor" | "cannot_check"; runner?: "refused" }; runner_refused?: string; read_ahead?: ReadAheadCounts; run_folders?: "local" };

/** The read-aheads of a run's view that went wrong since the server started (read-ahead.ts readAheadFallbacks), as
 *  GET /v2/health says them: counts alone. `missed`: a read the read-ahead's list did not make, so the view was built
 *  again inside a snapshot (a bug in the list; an alert fires on any). `failed`: a read-ahead the store failed, tried
 *  once more and then thrown. */
export type ReadAheadCounts = { readonly missed: number; readonly failed: number };

/** How long health waits for the store's one read before it reads as failing (ms). */
export const HEALTH_STORE_MS = 2_000;

/** Whether the server's store (`store`, the one it opened: SQLite in the data directory, or Postgres when
 *  AGENTRUN_STORE_URL names one) answers one read within HEALTH_STORE_MS, and the data directory's disk has
 *  `minFreeBytes` free; a disk it cannot measure fails. Says no path and no number. `fsStat` is node's statfs unless a
 *  test gives another. `refused`: why no runner here can take a run (runner/presence.ts runnersRefused), read only when
 *  the store answered; health is then degraded, with a runner check that says so and their words. `localRunFolders`: on a
 *  server that serves others, whether its runs' files are on its own disk now (runner/local-run-folders.ts), read only
 *  when the store answered; `run_folders` "local" while they are. */
export async function healthOf(store: Pick<Store, "agents">, data: string, minFreeBytes: number, fsStat: typeof statfs = statfs, refused?: () => Promise<string | undefined>, localRunFolders?: () => Promise<boolean>): Promise<Health> {
  let answered: Health["checks"]["store"] = "ok";
  let timer: NodeJS.Timeout | undefined;
  const deadline = Date.now() + HEALTH_STORE_MS;
  try {
    // One indexed read of an id no agent has: the store's own connection, never a second open of a file.
    const read = whenFree(() => store.agents.get("health-check"), REQUEST_BUSY_MS);
    read.catch(() => undefined);
    await Promise.race([read, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the store did not answer")), HEALTH_STORE_MS);
    })]);
  } catch {
    answered = "does_not_open";
  } finally {
    clearTimeout(timer);
  }
  const free = await fsStat(data).then((fs) => fs.bavail * fs.bsize, () => undefined);
  const disk = free === undefined ? "cannot_check" : free >= minFreeBytes ? "ok" : "below_floor";
  if (answered !== "ok" || disk !== "ok") return { status: "failing", checks: { store: answered, disk } };
  // The runners' read within what is left of the same HEALTH_STORE_MS: one that does not answer in time is not read (ok),
  // so health never waits on a store that answered once and is now slow (a pool filled between the two reads).
  const inTime = async <T>(read: Promise<T>): Promise<T | undefined> => {
    read.catch(() => undefined);
    return Promise.race([read, new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), undefined);
    })]).catch(() => undefined).finally(() => clearTimeout(timer));
  };
  const words = refused ? await inTime(refused()) : undefined;
  const local = localRunFolders && (await inTime(localRunFolders())) === true ? { run_folders: "local" as const } : {};
  return words === undefined ? { status: "ok", checks: { store: answered, disk }, ...local } : { status: "degraded", checks: { store: answered, disk, runner: "refused" }, runner_refused: words, ...local };
}

/** Whether `--open` opens a browser here: not in CI, and on Linux or FreeBSD only with a display. */
export const canOpen = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean => !env.CI && (!["linux", "freebsd"].includes(platform) || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY));
