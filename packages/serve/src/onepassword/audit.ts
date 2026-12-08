// A claim's grants and refusals (resolve.ts SecretAudit) on its run's journal: one SECRET_AUDIT entry each on the run's
// root, through the loop's own harness as every record the runner writes there (an MCP call's, a computer's), so the
// run's timeline shows each one by name (timeline.ts). Never the value or the reference: the entry is built from the
// audit line's fields alone.
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SECRET_AUDIT } from "../timeline/index.js";
import type { SecretAudit } from "./resolve.js";

/** The journal entry's data for one audit line, stamped `at`: its fields alone, so nothing else can ride along. */
export const auditData = (line: SecretAudit, at: number): Record<string, string | number> => ({
  name: line.name,
  to: line.to,
  source: line.source,
  outcome: line.outcome,
  ...(line.outcome === "refused" ? { reason: line.reason } : {}),
  at,
});

/** The most audit lines a writer keeps while the run's root can't take them yet. */
const MAX_PENDING = 256;

/** What writes a claim's audit lines on its run's root: through `harness` (the loop's), in one commit, in order. A claim
 *  resolves its MCP servers' references as it opens, before a new run's root exists: lines that can't be written yet are
 *  kept, each stamped when it happened, and written by the next call (`write([])` writes only those), which the loop
 *  makes before each tool call leaves. Never throws: a line the journal never takes is the only loss. */
export function auditWriter(harness: Pick<Harness, "commit">, now: () => number = Date.now): (lines: readonly SecretAudit[]) => Promise<void> {
  let pending: { line: SecretAudit; at: number }[] = [];
  let queue: Promise<void> = Promise.resolve();
  return (lines) => {
    const at = now();
    pending.push(...lines.map((line) => ({ line, at })));
    if (pending.length > MAX_PENDING) pending = pending.slice(-MAX_PENDING);
    queue = queue.then(async () => {
      if (!pending.length) return;
      const batch = pending;
      pending = [];
      try {
        await harness.commit((async (tx: { appendEntry(conversation: number, entry: unknown): Promise<unknown> }) => {
          for (const { line, at } of batch) await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: SECRET_AUDIT, data: auditData(line, at) });
        }) as never, BACKGROUND_CONTEXT);
      } catch {
        // Not written (the root not there yet): kept, before any line since, for the next write.
        pending = [...batch, ...pending].slice(-MAX_PENDING);
      }
    });
    return queue;
  };
}
