import { logLine } from "../print.js";
import { type SweepDeps, sweepPaneFolders } from "../pane-folders.js";

/** How often the pane folder janitor sweeps. */
export const PANE_FOLDER_SWEEP_MS = 60 * 60_000;

/** EXPERIMENTAL (pane-folders.ts): where each pane name has a folder of its own (pane-names.ts paneFoldersOn), each folder
 *  idle past its keep with no live pane is removed: once an hour, each sweep after the last one ends. Its stop waits for a
 *  sweep under way. */
export function startPaneFolderJanitor(deps: SweepDeps, everyMs = PANE_FOLDER_SWEEP_MS) {
  const log = deps.log;
  let sweeping: Promise<void> = Promise.resolve();
  const sweep = () => {
    sweeping = sweeping.then(async () => {
      const removed = await sweepPaneFolders(deps);
      if (removed.length) log?.(logLine("pane_folders_removed", { removed: removed.length }));
    }).catch((error: Error) => void log?.(logLine("pane_folders_sweep_failed", { why: String(error?.message ?? error).slice(0, 300), level: "error" })));
  };
  const timer = setInterval(sweep, everyMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await sweeping;
  };
}
