// Whether a run's folder was mounted where its commands ran, as its claim marked it: one settings row a run (`by`), kept
// until its purge.
//
// - "computer": a computer mounts it. Written before the claim mints the credential any mount of it takes
//   (archil-claim.ts beforeMount), so with no mark there is no mount.
// - "exec": a command of the run ran on the disk itself, which mounts the folder for it. Written before the first one runs
//   (run-workspace.ts execMarked), never for the server's own there, a checkout. It stands whatever computer the run makes
//   after it.
// - "none": the run's first claim opened its disk and has mounted nothing. Its computer, if it makes one, holds a copy.
//
// A row that can't be read reads as mounted, and so does a run with none on a provider that can mount a folder; one that
// began before marks were written is read as UNMARKED_BEFORE says.
//
// A run that began before marks were written keeps saying so (`before`) in the mark its later mount or command writes, so
// going on with it changes nothing about how its files are read. So does a run its host started to go on with such a
// conversation (`goesOn`: run-launch.ts FilesFromRun.before).
//
// An agent's workspace, the one folder its panes work in, has a row of its own, written before the first pane's mount.
import { descriptorOf } from "@parcha/agentrun-computer";
import type { Settings, Store } from "../store/index.js";
import { agentDirName } from "./paths.js";

/** How a run that began before marks were written is read. */
export const UNMARKED_BEFORE = "sent uncounted" as "sent uncounted" | "withheld uncounted";

/** Whether a folder was mounted: `true`, `false` (a copy, or none), "before" (UNMARKED_BEFORE), or "continued" (the same,
 *  and mounted again since). */
export type FolderMounted = boolean | "before" | "continued";

const markKey = (runId: string): string => `run-folder:${runId}`;
const agentKey = (dir: string): string => `agent-folder:${dir}`;
/** When a runner of this server first wrote a mark: `{ at }`, ms. */
const SINCE = "run-folder-since";
/** How long after SINCE a run counts as begun before marks were written. */
const EARLIER_RUNNERS_MS = 3_600_000;

/** `before`: the run began before marks were written (UNMARKED_BEFORE). */
type Mark = { readonly by: "computer" | "exec" | "none"; readonly before?: true };
const byOf = (row: unknown): Mark["by"] | undefined => {
  const by = (row as Partial<Mark> | null | undefined)?.by;
  return by === "computer" || by === "exec" || by === "none" ? by : undefined;
};

/** The marks of a claim of a run. `computer` and `exec` throw when theirs could not be written: nothing is mounted or run
 *  then. */
export interface FolderMarks {
  /** The claim opened the run's disk. */
  opened(): Promise<void>;
  /** A computer is about to mount the folder. */
  computer(): Promise<void>;
  /** A command is about to run on the disk. */
  exec(): Promise<void>;
}

export function folderMarks(settings: Pick<Settings, "get" | "put" | "putIfAbsent" | "replaceIf">, runId: string, epoch: number, now: () => number = Date.now, startedAt?: () => Promise<number | undefined>, goesOn = false): FolderMarks {
  const key = markKey(runId);
  /** The mark `by` over `was`, the row there: a run's first claim marks it, so one with no row at a later claim may have
   *  begun before marks were written. */
  const over = async (was: unknown, by: "computer" | "exec"): Promise<Mark> => {
    const before = was === undefined || was === null
      ? epoch > 1 && startedAt !== undefined && beganBefore(await settings.putIfAbsent(SINCE, { at: now() }) ?? await settings.get(SINCE), await startedAt())
      : (was as Partial<Mark>).before === true;
    return { by, ...(before || goesOn ? { before: true } : {}) };
  };
  let last: Promise<unknown> = Promise.resolve();
  /** `write` done once, one writer at a time; one that failed is tried again by the next ask. */
  const once = (write: () => Promise<void>) => {
    let done: Promise<void> | undefined;
    return (): Promise<void> => {
      if (done) return done;
      const mine = last.then(write, write);
      last = mine;
      done = mine;
      mine.catch(() => { done = undefined; });
      return mine;
    };
  };
  return {
    opened: once(async () => {
      await settings.putIfAbsent(SINCE, { at: now() });
      // The first claim alone says it.
      if (epoch === 1) await settings.putIfAbsent(key, { by: "none" } satisfies Mark);
    }),
    computer: once(async () => settings.put(key, await over(await settings.get(key), "computer"))),
    exec: once(async () => {
      for (;;) {
        const had = await settings.get(key);
        const mark = await over(had, "exec");
        const was = had ?? await settings.putIfAbsent(key, mark);
        const by = byOf(was);
        if (by === "computer" || by === "exec" || await settings.replaceIf(key, was, mark)) return;
      }
    }),
  };
}

/** Drops run `runId`'s mark, with its files. */
export const forgetFolderMark = (settings: Pick<Settings, "remove">, runId: string): Promise<void> => settings.remove(markKey(runId));

/** A pane of agent `agentId` is about to mount the agent's workspace. */
export const markAgentFolder = (settings: Pick<Settings, "put">, agentId: string): Promise<void> => settings.put(agentKey(agentDirName(agentId)), { by: "computer", agent: agentId });
export const forgetAgentFolderMark = (settings: Pick<Settings, "remove">, agentId: string): Promise<void> => settings.remove(agentKey(agentDirName(agentId)));
/** The agent whose folder on a disk is `agents/<dir>`, when a pane has mounted its workspace since marks were written:
 *  its id, or "unreadable" for a mark that can't be read; undefined when none has. */
export async function agentFolderMounted(store: { readonly settings: Pick<Settings, "get"> }, dir: string): Promise<{ readonly agentId: string } | "unreadable" | undefined> {
  const row = await store.settings.get(agentKey(dir)) as { readonly agent?: unknown } | null | undefined;
  if (row === undefined || row === null) return undefined;
  return typeof row.agent === "string" ? { agentId: row.agent } : "unreadable";
}

/** Whether a run begun at `startedAt` began before marks were written, by the row SINCE. */
const beganBefore = (since: unknown, startedAt: number | undefined): boolean => {
  const at = (since as { readonly at?: unknown } | null | undefined)?.at;
  return since === undefined || since === null || (typeof at === "number" && startedAt !== undefined && startedAt < at + EARLIER_RUNNERS_MS);
};

/** Whether run `runId`'s folder was mounted where its commands ran (this file's header). */
export async function runFolderMounted(store: { readonly settings: Pick<Settings, "get">; readonly runs: Pick<Store["runs"], "get">; readonly computerIntervals: Pick<Store["computerIntervals"], "forRun"> }, runId: string): Promise<FolderMounted> {
  const row = await store.settings.get(markKey(runId)) ?? undefined;
  const by = byOf(row);
  if ((by === "computer" || by === "exec") && (row as Partial<Mark>).before === true && UNMARKED_BEFORE === "sent uncounted") return "continued";
  if (by === "computer" || by === "exec" || (row !== undefined && by === undefined)) return true;
  if (by === "none") return false;
  const made = await store.computerIntervals.forRun(runId);
  const canMount = made.some(({ provider, gpuType, kind }) => {
    // A phone and a browser hold no run's folder.
    if (kind === "phone" || kind === "browser") return false;
    const one = descriptorOf(provider);
    if (one === undefined) return true;
    const gpu = gpuType === null ? undefined : one.capabilities.find((had) => had.gpu?.mounts !== undefined)?.gpu?.mounts;
    return (gpu ?? one.mounts).includes("archil") || (gpu === undefined && one.mountsWith?.archil !== undefined);
  });
  if (!canMount) return false;
  const [since, run] = await Promise.all([store.settings.get(SINCE), store.runs.get(runId)]);
  return beganBefore(since, run?.startedAt) && UNMARKED_BEFORE === "sent uncounted" ? "before" : true;
}
