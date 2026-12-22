// The run's folder at a claim, while a computer an earlier claim kept (workspace/computer-kept.ts) may still mount it.
// On Archil that mount holds the folder's write delegation: every write over the disk's file API is refused (409) for as
// long as the computer stands, so a claim that had to lay its skills again would wait out the queue and fail the run.
// A folder that is already right needs no write, and the claim takes the kept computer back. One that needs a write
// (a skill the computer changed, or a file its scripts left beside one, a __pycache__ say) lets that computer go first,
// and the run goes on on a new one, as it does when none was kept.
import type { Workspace } from "../workspace/workspace.js";

const WRITES: ReadonlySet<PropertyKey> = new Set(["write", "writeNew", "append", "mkdir", "remove", "exec"] satisfies (keyof Workspace)[]);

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
