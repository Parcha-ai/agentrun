// How a request waits out a busy store: SQLite's busy or locked, or the agent home's own `busy`, retried step by step
// (whenFree), then answered home_busy. The agents themselves are over the one store (agents-store.ts).
import { ApiError } from "./errors.js";
import { isObject } from "./validate.js";
import { AgentDeleting, AgentPurged, StoreBusy, StoreClosed, StoreDeadline } from "./store/index.js";
import { archilPassing } from "./workspace/archil-again.js";

/** SQLITE_BUSY or SQLITE_LOCKED: another connection holds the database. */
export const sqliteBusy = (error: unknown) => isObject(error) && error.code === "ERR_SQLITE_ERROR" && typeof error.errcode === "number" && [5, 6].includes(error.errcode & 0xff);

/** How long a request waits for a busy agent store, step by step: short first, so a reader's overlap costs
 *  milliseconds; about 2 s in all, then the request answers home_busy. */
export const REQUEST_BUSY_MS: readonly number[] = [10, 20, 50, 100, 200, 400, 600, 600];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `act` again while another connection holds the store: after busy `attempt`, `onBusy` hears of it and the next of
 *  `delaysMs` is waited out without blocking the event loop. Past the last, the busy error is thrown. */
export async function whenFree<T>(act: () => T | Promise<T>, delaysMs: readonly number[], onBusy?: (attempt: number, delayMs: number | undefined) => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await act();
    } catch (error) {
      if (!sqliteBusy(error)) throw error;
      const delay = delaysMs[attempt];
      onBusy?.(attempt, delay);
      if (delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

/** A store another writer holds: SQLite's busy or locked, the one store's lock held past its busy wait (StoreBusy), or a
 *  transaction of the one store rolled back at its deadline (StoreDeadline). Nothing of the request's write was kept, so
 *  it may be sent again: every answer of the server maps it the same way, home_busy (answerOf). */
export const storeBusy = (error: unknown) => sqliteBusy(error) || error instanceof StoreBusy || error instanceof StoreDeadline;

/** The answer to a request the agent store stayed busy for. */
export const homeBusy = () => new ApiError("home_busy", "the agent store is busy with another write; try again", { retry_after_ms: 500 });

/** The answer to a request whose store closed under it (StoreClosed): only the server's stop closes its store, after it
 *  ended the request's connection, so the request may be sent again, to the next server. unavailable (503, retryable),
 *  never a 500 and never a fault in the log or Sentry (logged). */
export const serverStopping = () => new ApiError("unavailable", "the server is stopping; try again", { retry_after_ms: 1_000 });

/** The answer to a request whose Archil disk throttled it, failed or never answered (archilPassing): unavailable (503,
 *  retryable), in the words archil.ts said it in. The provider's wait, so never a 500 and never a fault in Sentry
 *  (logged); archil.ts has put Archil's own words on the log. No try is made again here: the disk's client has made its
 *  own, and more would feed a throttle. */
const diskUnavailable = (error: Error) => new ApiError("unavailable", error.message, { retry_after_ms: 5_000 });

/** The answer to a run, a trigger or a write refused because its agent is being deleted (the store's AgentDeleting, read
 *  in the transaction that would start or reopen the run or write the trigger; the server's own check for a write). */
export const agentDeleting = (agentId: string) =>
  new ApiError("agent_not_runnable", `The agent ${agentId} is being deleted (DELETE /v2/agents/${agentId}): it starts no run, opens none again and takes no new trigger or write. Send the DELETE again to finish it.`);

const isoOrNull = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** 410 purged for a route of a purged agent (Agents.purge), or a write the store refused because it is (AgentPurged):
 *  its tombstone in the details. */
export const purgedAgent = (agent: { id: string; archivedAt: number | null; purgedAt: number | null }) =>
  new ApiError("purged", `The agent ${agent.id} was purged: its definition, learning and runs' content are gone, and its runs' cost stays in every total.`, {
    details: { agent_id: agent.id, archived_at: isoOrNull(agent.archivedAt), purged_at: isoOrNull(agent.purgedAt) },
  });

/** What a request's error answers, over HTTP and through an MCP tool alike (server.ts, mcp.ts dispatch): an ApiError as
 *  it is; a busy store home_busy (409, retryable), never 500; a store the server's stop closed, or an Archil disk
 *  that may answer later (diskUnavailable), unavailable (503, retryable); a run of an agent being deleted
 *  agent_not_runnable (409); a write to a purged agent purged (410); anything else internal, its message kept. */
export const answerOf = (error: unknown): ApiError =>
  error instanceof ApiError ? error
    : storeBusy(error) ? homeBusy()
    : error instanceof StoreClosed ? serverStopping()
    : archilPassing(error) ? diskUnavailable(error)
    : error instanceof AgentDeleting ? agentDeleting(error.agentId)
    : error instanceof AgentPurged ? purgedAgent({ id: error.agentId, archivedAt: error.archivedAt, purgedAt: error.purgedAt })
    : new ApiError("internal", (error as Error)?.message ?? String(error));

/** Whether a request's error goes to the server's log: every fault the server did not answer on purpose. A busy wait
 *  is not one, nor a store the server's own stop closed, nor a disk's failure that may pass (archil.ts logged it); a
 *  transaction past its deadline is (something held the store that long). */
export const logged = (error: unknown): boolean => !(error instanceof ApiError) && !(error instanceof AgentDeleting) && !(error instanceof AgentPurged) && !(error instanceof StoreClosed) && !archilPassing(error) && (!storeBusy(error) || error instanceof StoreDeadline);

/** Whether a request's error is its own client hanging up before its body was read to its end (GREP-3KW): Node's
 *  `aborted` (ECONNRESET) from the request's abortIncoming, or a premature close of it, met by a body reader (bodyOf,
 *  Uploads.take and receive, readCapped). No fault, logged or answered: nobody is left to answer, and every reader keeps
 *  nothing of a body it did not read whole. Any other error of such a request is still the server's own. */
export const clientGone = (error: unknown, req: { readonly readableAborted: boolean }): boolean => {
  if (!req.readableAborted) return false;
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ECONNRESET" || code === "ERR_STREAM_PREMATURE_CLOSE";
};
