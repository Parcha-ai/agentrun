// The run's folder at a claim, while a computer an earlier claim kept (workspace/computer-kept.ts) may still mount it.
// On Archil that mount holds the folder's write delegation: every write over the disk's file API is refused (409) for as
// long as the computer stands, so a claim that had to lay its skills again would wait out the queue and fail the run.
// A folder that is already right needs no write, and the claim takes the kept computer back. One that needs a write
// (a skill the computer changed, or a file its scripts left beside one, a __pycache__ say) lets that computer go first,
// and the run goes on on a new one, as it does when none was kept.
import { type Kept, type KeptSettings, readKept } from "../workspace/computer-kept.js";
import type { Workspace } from "../workspace/workspace.js";

const WRITES: ReadonlySet<PropertyKey> = new Set(["write", "writeNew", "append", "mkdir", "remove", "exec"] satisfies (keyof Workspace)[]);

/** The row of the computer an earlier claim of the run kept, if it can be read: none at the first claim. A computer is
 *  made only after the claim placed the run's inputs, so a row says they are placed: a claim that finds one writes none,
 *  whatever the run has removed of them since. A row is this run's only where it says the run's own start (`startedAt`,
 *  as computerForClaim reads it): an earlier run of the same id leaves rows too. */
export const keptBefore = async (settings: Pick<KeptSettings, "get">, claim: { readonly runId: string; readonly epoch: number }, startedAt: number | undefined): Promise<Kept | undefined> => {
  if (claim.epoch === 1 || startedAt === undefined) return undefined;
  const kept = await readKept(settings, claim.runId).catch(() => undefined);
  return kept?.started === startedAt ? kept : undefined;
};

/** Whether `kept` may make the disk refuse writes: an Archil mount does, a bound or synced folder does not. With no row
 *  read, or one that does not say what it holds, it may. */
export const mayRefuseWrites = (kept: Kept | undefined): boolean => (kept?.folder ?? "archil") === "archil";

/** `work`, whose first write waits for `letGo` (once, however many follow; a letGo that fails fails the write). Reads
 *  go straight through. */
export function lettingKeptGo(work: Workspace, letGo: () => Promise<unknown>): Workspace {
  let gone: Promise<unknown> | undefined;
  return new Proxy(work, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      if (!WRITES.has(name)) return value.bind(target);
      return async (...args: unknown[]) => {
        await (gone ??= letGo());
        return value.apply(target, args) as unknown;
      };
    },
  });
}
