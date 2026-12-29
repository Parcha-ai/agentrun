// The search of an ended run's mounted folder, by the janitor: what decides which of its files are handed on from then on
// (checked-files.ts), and what erases the values it was searched for (folder-values.ts). In this order, each a condition
// of the next:
// - the run is final and no claim holds it;
// - every computer it made is proved gone: its kept one's row is gone or reads ended, and each of its intervals has its
//   provider's proven delete. A run with no interval proves nothing, so it waits;
// - each mount credential of it is removed at Archil, by name;
// - the folder is searched, SEARCH_MS a pass; what was found clean is kept, so a later pass goes on from it. Each pass
//   waits twice as long as the one before it did (folder-values.ts take), since each reads the whole folder again;
// - the values are erased, only where every file was searched. A link is no file: no read of the run's files hands one on.
//   Its text was searched as the last computer let the folder go (links-read.ts); one found there, or not read, counts as
//   found, so a later turn's new files are not handed on.
// What is not through by the last day stays shut (folder-values.ts expire). A line said here has the run and counts alone.
import { heldRedactorOf } from "../runner/redact.js";
import { FINAL_STATES, type Store } from "../store/index.js";
import { removeRunMountTokens } from "./archil-mount-credential.js";
import { keptKeyOf, keptOf } from "./computer-kept.js";
import { searchFolder } from "./folder-search.js";
import { folderValues, nameSum, readClean, removeClean, removeFolderValues, writeClean } from "./folder-values.js";
import { restSearches } from "./held-files.js";
import { runKey } from "./paths.js";
import { runFolderOnDisk, type ServerRunWorkspaceOptions } from "./server-run-workspace.js";

/** The longest one pass searches one folder, and how long that search is this server's alone: its last writes too. */
export const SEARCH_MS = 8 * 60_000;
const TAKEN_MS = SEARCH_MS + 60_000;

export interface EndSearchDeps {
  readonly store: Pick<Store, "runs" | "sealedKeys"> & Partial<Pick<Store, "settings" | "computerIntervals">>;
  readonly sealKey: Buffer | undefined;
  readonly env: ServerRunWorkspaceOptions["env"];
  readonly makeDisk?: ServerRunWorkspaceOptions["makeDisk"];
  /** Archil's control plane for the credentials' removal: a test's fake. */
  readonly mountControl?: { readonly baseUrl?: string; readonly fetch?: typeof fetch };
  readonly log: (line: string) => void;
}

/** One pass over the runs whose values are held, one at a time. `said`: failures said already. Never throws. */
export async function searchEndedFolders(deps: EndSearchDeps, signal: AbortSignal, said: Map<string, string> = new Map()): Promise<void> {
  const { sealKey, log } = deps;
  const { settings, computerIntervals } = deps.store;
  if (!settings || !sealKey) return;
  const store = { runs: deps.store.runs, sealedKeys: deps.store.sealedKeys, settings };
  const values = folderValues(settings, sealKey, () => store.sealedKeys.clock());
  const fail = (runId: string, words: string): void => {
    if (signal.aborted || said.get(runId) === words) return;
    said.set(runId, words);
    log(`run ${runId}'s folder: ${words}`);
  };

  let holding: readonly string[];
  try {
    const swept = await values.expire();
    for (const runId of swept.erased) log(`run ${runId}'s folder was not searched in time, so its files stay unshown`);
    for (const runId of swept.failed) fail(runId, "what it is searched for could not be erased on its last day; the next pass tries again");
    holding = swept.holding;
  } catch {
    if (!signal.aborted) log("the folders to search could not be read; the next pass tries again");
    return;
  }
  for (const runId of said.keys()) if (!holding.includes(runId)) said.delete(runId);

  const computersGone = async (runId: string): Promise<boolean> => {
    const kept = await settings.get(keptKeyOf(runId));
    if (kept !== undefined && keptOf(kept)?.ended !== true) return false;
    const made = (await computerIntervals?.forRun(runId)) ?? [];
    return made.length > 0 && made.every((one) => one.endedAt !== null);
  };

  for (const runId of holding) {
    if (signal.aborted) return;
    let step = "its run could not be read";
    try {
      const run = await store.runs.get(runId);
      if (run === undefined || run.purgedAt !== null) {
        await removeFolderValues(settings, runId);
        continue;
      }
      if (!FINAL_STATES.includes(run.state) || (await store.runs.heldAt(runId)) !== undefined) continue;
      // Its last day runs from here, whether or not its disk answers.
      step = "its last day could not be set";
      const until = await values.ended({ runId });
      step = "its disk could not be reached";
      const folder = await runFolderOnDisk(store, run, { sealKey, env: deps.env, ...(deps.makeDisk ? { makeDisk: deps.makeDisk } : {}) });
      if (!folder) continue;
      const { at, disk, control } = folder;
      const held = await values.read(at);
      if (held.state === "unreadable") fail(runId, "what it is searched for does not open, so its files stay unshown");
      if (until === undefined || held.state !== "holding" || held.lost) continue;
      step = "whether its computers are gone could not be read";
      if (!(await computersGone(runId))) continue;
      step = "its mount credential could not be removed";
      await removeRunMountTokens({ ...control, ...deps.mountControl, disk: at.disk }, runId, run.epoch, { signal });
      if (!(await values.take(at, until, TAKEN_MS))) continue;
      step = "it could not be searched";
      const began = performance.now();
      const before = await readClean(disk, sealKey, at, held.mac);
      const earlier = held.earlier === undefined ? undefined : await readClean(disk, sealKey, at, held.earlier);
      const search = await searchFolder({
        disk, prefix: runKey(at.agentId, runId), redact: heldRedactorOf([...held.values], []), clean: before.sums, holds: before.found,
        signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_MS)]),
      });
      const links = search.unread.filter((one) => one.why === "link").length;
      const whole = search.through || search.unread.length === links;
      const sums = new Set([...(whole ? [] : before.sums), ...search.clean].filter((sum) => earlier?.sums.has(sum) !== false));
      const found = new Set([...before.found, ...(earlier?.found ?? []), ...search.found.flatMap((one) => one.sum ?? [])].filter((sum) => !sums.has(sum)));
      step = "what its search found could not be written";
      await writeClean(disk, sealKey, at, held.mac, { sums, found, names: new Set(search.names.map(nameSum).filter((name) => earlier?.names.has(name) !== false)) });
      log(`run ${runId}'s folder: ${search.files} files, ${search.bytes} bytes read, ${search.searchedBytes} searched, ${search.found.length} found, ${search.unread.length} unread, ${Math.round(performance.now() - began)} ms`);
      if (whole) {
        if ((await values.through(at, held.mac, until, links, search.found.length > 0 || (links > 0 && (held.read?.links !== links || held.read.found)))) && held.earlier !== undefined && held.earlier !== held.mac) await removeClean(disk, at, held.earlier).catch(() => undefined);
      } else fail(runId, "not every file could be searched yet; a later pass goes on");
      restSearches();
    } catch {
      fail(runId, `${step}; the next pass tries again`);
    }
  }
}
