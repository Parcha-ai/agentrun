// Count Archil's exec and disk grep answers on the run's journal, outside the paid-tools session.
// The meter wraps the provider promise so an exit status, a failed output read or a caller's
// deadline cannot change which calls count.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type EntryId, type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Journal } from "./runner/loop-contract.js";
import { logLine } from "./print.js";
import { KINDS } from "./runner/journal-kinds.js";
import { ArchilDiskMissing } from "./workspace/archil-disk.js";
import { GrepAnswerError } from "./workspace/archil-grep.js";

type Op = "exec" | "grep";
type CallEntry = { kind: typeof KINDS.archilCall; data: { op: Op; ref: string } };
export type ArchilCallWriter = (entry: CallEntry) => Promise<void>;

/** How long drain waits for sends still out before it writes what it has. */
export const DRAIN_WAIT_MS = 10_000;

export interface ArchilCallMeter {
  call<T>(op: Op, send: () => Promise<T>): Promise<T>;
  /** Wait for outstanding sends and their writes, then retry each missed record once. */
  drain(): Promise<void>;
}

/** A refused or rejected Harness commit fails its whole session. Append telemetry alone
 *  through the claim's fenced journal, which is also available after the session closes
 *  at a park. Only the harness can initialize a missing root during adapter setup. */
export function archilCallWriter(journalOf: (() => Journal) | undefined, harness?: Harness): ArchilCallWriter {
  let rooted = false;
  return async (entry) => {
    if (!journalOf) throw new Error("The run has no journal.");
    const journal = journalOf();
    if (!rooted) {
      if (!await journal.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) {
        if (!harness) throw new Error("The workflow journal is not open yet.");
        await harness.root(BACKGROUND_CONTEXT);
      }
      rooted = true;
    }
    const id = await journal.mintId<EntryId>();
    const value = { id, conversationId: ROOT_CONVERSATION_ID, ...entry };
    const result = await journal.commit([[{ type: "entry", value }]], () => {}, BACKGROUND_CONTEXT);
    if (result.kind === "refused") throw result.refused;
  };
}

// A missing disk or a provider refusal ran nothing. Ripgrep's own refusal comes after
// execution, even though it also carries a 400. A timeout may have run.
function refusedUnrun(error: unknown): boolean {
  if (error instanceof GrepAnswerError) return false;
  if (error instanceof ArchilDiskMissing) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

export function archilCallMeter({ record, runId, log }: { record: ArchilCallWriter; runId: string; log: (line: string) => void }): ArchilCallMeter {
  const say = (event: string, op: Op, error: unknown) => {
    try {
      const said = String((error as Error)?.message ?? error).replace(/\s+/g, " ").slice(0, 200);
      log(logLine(event, { run: runId, op, said }));
    } catch { /* Logging cannot change the provider's answer. */ }
  };
  // A journal write may have landed even if its acknowledgement was lost. Keep its
  // ref across retries so usage counts it once. Only the write is retried.
  const missed: CallEntry[] = [];
  const write = async (entry: CallEntry, retry: boolean) => {
    try {
      await record(entry);
    } catch (error) {
      // Said once per count: retrying at drain, then unbooked only if that write fails too.
      if (!retry) missed.push(entry);
      say(retry ? "archil_call_unbooked" : "archil_call_retrying", entry.data.op, error);
    }
  };
  const sending = new Set<Promise<void>>();
  let writing = Promise.resolve();
  return {
    async call<T>(op: Op, send: () => Promise<T>): Promise<T> {
      let sent!: () => void;
      const pending = new Promise<void>((resolve) => { sent = resolve; });
      sending.add(pending);
      let count = true;
      try {
        return await send();
      } catch (error) {
        count = !refusedUnrun(error);
        if (count && !(error instanceof GrepAnswerError)) say("archil_call_unknown", op, error);
        throw error;
      } finally {
        if (count) {
          const entry = { kind: KINDS.archilCall, data: { op, ref: randomUUID() } } as const;
          writing = writing.then(() => write(entry, false));
        }
        sending.delete(pending);
        sent();
      }
    },
    async drain() {
      // Each send queues its write before it signals completion, even on an uncertain outcome. A send still out after
      // DRAIN_WAIT_MS (a cancelled run's long command) is not waited for: it can't hold the run's end, and its count
      // lands after this usage was read.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(sending), new Promise<void>((resolve) => { timer = setTimeout(resolve, DRAIN_WAIT_MS); timer.unref?.(); })]);
      clearTimeout(timer);
      return (writing = writing.then(async () => {
        for (const entry of missed.splice(0)) await write(entry, true);
      }));
    },
  };
}
