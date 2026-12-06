// The hold on a run's scratch folder (`<data>/scratch/<agent>/<run>`) that a claim's start and every sweep of the
// folder take, across every runner on the data directory. A claim's start reads the store and lays its own folder under
// it; a sweep reads the store and moves the scratch aside under it, in one rename, then removes what it set aside once
// it has let go (runner/cli-run-spec.ts setAside), so a hold lasts that one rename however much the scratch holds: a
// lock file is shared by 1 in 256 runs, and a claim that waits past SCRATCH_HOLD_WAIT_MS for one is refused for good. A
// sweep's reading that no claim holds the scratch is still true when it moves it: a claim made after that reading lays
// its folder only once the sweep has let go.
//
// The hold is SQLite's EXCLUSIVE lock, as the data root's server lock is (server-lock.ts): one connection holds it, the
// kernel drops it when the process dies, and a second connection is refused it whether it is in another process or in
// this one. A run's id picks one of 256 lock files under `<data>/scratch-holds` (0700, the server's alone: a run's own
// process on a slot never takes it, its runner takes it for it), so the files never pile up and two runs rarely share
// one. Each lock file is 0600 and never removed, so no take races an unlink. Neither the folder nor a lock file is ever
// followed through a link: a link at either refuses the hold. Linux only, as the sweep it guards is
// (runner/cli-run-spec.ts removeEntry, on Mode 1's no-follow Workspace, workspace/beneath.ts): nothing here is made for
// another system.
//
// It lives in the store, not beside the runner that takes it, because only the store takes a SQLite driver or runs a
// PRAGMA (scripts/store-sql-guard.test.mjs): the lock files hold no state, but the lock is SQLite's.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { sqliteBusy } from "../agents.js";

/** Runs `body` while the run's scratch folder is held, and lets go when it settles. */
export type ScratchHold = <T>(body: () => Promise<T>) => Promise<T>;

/** A hold not had within its wait: another claim or sweep of a run sharing the lock file held it all that time. */
export class ScratchHeld extends Error {
  override name = "ScratchHeld";
}

/** How long a claim or a sweep waits for another's hold on the same scratch before it gives up, in words. */
export const SCRATCH_HOLD_WAIT_MS = 60_000;

/** The folder of the scratch holds' lock files. */
export const scratchHolds = (data: string): string => join(data, "scratch-holds");

/** The hold on run `runId`'s scratch folder under data directory `data`. */
export function scratchHold(data: string, runId: string, waitMs: number = SCRATCH_HOLD_WAIT_MS): ScratchHold {
  const folder = scratchHolds(data);
  const file = join(folder, `${createHash("sha256").update(runId).digest("hex").slice(0, 2)}.lock`);
  return (body) =>
    inTurn(file, waitMs, runId, async (left) => {
      await laid(folder, file);
      const held = await take(file, left, runId, waitMs);
      try {
        return await body();
      } finally {
        held.close();
      }
    });
}

/** Each lock file's last turn in this process. */
const turns = new Map<string, Promise<void>>();

/** `body` run once every earlier call in this process on lock `file` has settled, within `waitMs` (ScratchHeld past it),
 *  with what is left of the wait. One process's calls on a file take turns, because the kernel's locks SQLite takes are
 *  the process's, not a descriptor's: closing any descriptor of the file (laid's check of it) drops every lock this
 *  process holds on it, so laid never runs while another call here holds the file. */
async function inTurn<T>(file: string, waitMs: number, runId: string, body: (left: number) => Promise<T>): Promise<T> {
  const started = Date.now();
  const before = turns.get(file) ?? Promise.resolve();
  let done!: () => void;
  const mine = before.then(() => new Promise<void>((resolve) => (done = resolve)));
  turns.set(file, mine);
  const stop = new AbortController();
  const ours = await Promise.race([before.then(() => true), sleep(waitMs, false, { signal: stop.signal }).catch(() => false)]);
  stop.abort();
  try {
    if (!ours) throw new ScratchHeld(`run ${runId}: its scratch folder stayed held by another claim or sweep for ${waitMs} ms`);
    return await body(Math.max(0, waitMs - (Date.now() - started)));
  } finally {
    void mine.then(() => (turns.get(file) === mine ? turns.delete(file) : undefined));
    // Let the next call have its turn once this one's has come (at once when this one gave up waiting for it).
    void before.then(() => done());
  }
}

/** The holds' folder (0700) and the lock `file` in it (0600), each made if missing and refused when it is a link or not
 *  what it should be (a folder, a regular file): the file is opened without following a link at its name, so SQLite then
 *  opens the file this made or found, in a folder only the server can write. */
async function laid(folder: string, file: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const stat = await lstat(folder);
  if (!stat.isDirectory()) throw new Error(`${folder} is not a folder (a link or a file in its place); no scratch hold is taken through it`);
  let handle;
  try {
    handle = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ELOOP") throw new Error(`${file} is a link; no scratch hold is taken through it`, { cause: error });
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${file} is not a regular file; no scratch hold is taken through it`);
  } finally {
    await handle.close();
  }
}

/** The lock on `file`, taken: tried at once, then again after a pause that doubles up to 200 ms, until `waitMs` has
 *  passed (`saidMs`: the whole wait, in the words of a refusal). Never a busy wait inside SQLite: a refused try costs
 *  the event loop nothing while it pauses. */
async function take(file: string, waitMs: number, runId: string, saidMs: number = waitMs): Promise<DatabaseSync> {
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
      if (Date.now() >= until) throw new ScratchHeld(`run ${runId}: its scratch folder stayed held by another claim or sweep for ${saidMs} ms`, { cause: error });
    }
    await sleep(pause);
  }
}
