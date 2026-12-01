// The hold on a run's scratch folder (`<data>/scratch/<agent>/<run>`) that a claim's start and every sweep of the folder
// take, across every runner on the data directory. A claim's start reads the store and lays its own folder under it; a
// sweep reads the store and removes under it. So a sweep's reading that no claim holds the scratch is still true when it
// removes: a claim made after that reading lays its folder only once the sweep has let go.
//
// The hold is SQLite's EXCLUSIVE lock, as the data root's server lock is (server-lock.ts): one connection holds it, the
// kernel drops it when the process dies, and a second connection is refused it whether it is in another process or in
// this one. A run's id picks one of 256 lock files under `<data>/scratch-holds` (0700, the server's alone: a run's own
// process on a slot never takes it, its runner takes it for it), so the files never pile up and two runs rarely share one.
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { sqliteBusy } from "../agents.js";

/** Runs `body` while the run's scratch folder is held, and lets go when it settles. */
export type ScratchHold = <T>(body: () => Promise<T>) => Promise<T>;

/** How long a claim or a sweep waits for another's hold on the same scratch before it gives up, in words. */
export const SCRATCH_HOLD_WAIT_MS = 60_000;

/** The folder of the scratch holds' lock files. */
export const scratchHolds = (data: string): string => join(data, "scratch-holds");

/** The hold on run `runId`'s scratch folder under data directory `data`. */
export function scratchHold(data: string, runId: string, waitMs: number = SCRATCH_HOLD_WAIT_MS): ScratchHold {
  const folder = scratchHolds(data);
  const file = join(folder, `${createHash("sha256").update(runId).digest("hex").slice(0, 2)}.lock`);
  return async (body) => {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const held = await take(file, waitMs, runId);
    try {
      return await body();
    } finally {
      held.close();
    }
  };
}

/** The lock on `file`, taken: tried at once, then again after a pause that doubles up to 200 ms, until `waitMs` has
 *  passed. Never a busy wait inside SQLite: a refused try costs the event loop nothing while it pauses. */
async function take(file: string, waitMs: number, runId: string): Promise<DatabaseSync> {
  const until = Date.now() + waitMs;
  for (let pause = 5; ; pause = Math.min(pause * 2, 200)) {
    const db = new DatabaseSync(file, { timeout: 0 });
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      db.exec("PRAGMA journal_mode = MEMORY");
      db.exec("BEGIN EXCLUSIVE");
      db.exec("COMMIT");
      return db;
    } catch (error) {
      db.close();
      if (!sqliteBusy(error)) throw error;
      if (Date.now() >= until) throw new Error(`run ${runId}: its scratch folder stayed held by another claim or sweep for ${waitMs} ms`, { cause: error });
    }
    await sleep(pause);
  }
}
