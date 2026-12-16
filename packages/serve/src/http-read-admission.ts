import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "./errors.js";
import { acceptsEventStream } from "./http-request.js";
import { type LoadShed, type ShedLane, WAITING_READS } from "./load-shed.js";
import { byConsoleSession, byOwnerSession } from "./page.js";
import type { keyRoutes } from "./routes/keys.js";
import { CALLER_HEADER } from "./run-caller.js";
import { workspaceNow } from "./workspace-scope.js";

type RequestIds = Pick<Parameters<typeof keyRoutes>[0], "keyIdFor" | "tokenIdFor">;

/** Whose a read is, for load shedding (load-shed.ts), from the credential the token check took: the console's session,
 *  a key made in the console, then a server token's workspace, its person (AgentRun-Caller), its light list of working
 *  runs (a host's sweep), or the token's own. */
const shedLaneOf = (req: IncomingMessage, operation: string, url: URL, ids: RequestIds): ShedLane => {
  if (byOwnerSession(req) || byConsoleSession(req)) return { kind: "host", key: "session", source: "session" };
  const key = ids.keyIdFor(req);
  if (key !== undefined) return { kind: "caller", key: `key ${key}`, source: "key" };
  const token = ids.tokenIdFor(req) ?? "";
  const workspace = workspaceNow();
  if (workspace !== undefined) return { kind: "caller", key: `workspace ${workspace}`, source: "workspace" };
  const person = req.headers[CALLER_HEADER];
  if (typeof person === "string") return { kind: "caller", key: `person ${token} ${person}`, source: "person" };
  if (operation === "listAllRuns" && url.searchParams.get("view") === "light") return { kind: "sweep", key: token, source: "sweep" };
  return { kind: "host", key: token, source: "host" };
};

/** Lets read `operation` in, in flight until its answer is over, or refuses it, retryable, with `retry_after_ms`,
 *  Retry-After and why in `details.reason`: 429 `rate_limited` when the caller already has as many reads in flight as its
 *  lane takes (`caller_busy`, its own doing, which its callers back off from), 503 `unavailable` when the server is
 *  behind or full (`loop_behind`, `server_busy`). An event stream or a long poll is not counted in flight. */
export function shedRead(shed: Pick<LoadShed, "admit">, req: IncomingMessage, res: ServerResponse, operation: string, url: URL, ids: RequestIds): void {
  // Only a read that waits is not counted: the timeline's event stream or long poll. Any other read that names a wait
  // or a stream is read at once, so it is counted as any read.
  const waits = WAITING_READS.has(operation) && (acceptsEventStream(req) || Number(url.searchParams.get("wait_ms") ?? 0) > 0);
  const verdict = shed.admit(shedLaneOf(req, operation, url, ids), !waits);
  if ("release" in verdict) return void res.once("close", verdict.release);
  const seconds = verdict.retryAfterMs / 1000;
  const why = verdict.refused === "loop_behind" ? "this server is behind on its work" : verdict.refused === "server_busy" ? "this server has as many reads under way as it takes" : "this caller has as many reads under way as it takes";
  throw new ApiError(verdict.refused === "caller_busy" ? "rate_limited" : "unavailable", `${why}; nothing was read: try again in ${seconds} s. Starting, messaging, stopping and cancelling a run are still served.`, { retry_after_ms: verdict.retryAfterMs, details: { reason: verdict.refused } }, { "retry-after": String(seconds) });
}
