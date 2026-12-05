// A run's fetch group: an opaque name a backend gives a run's start in the AgentRun-Fetch-Group header, which the run's
// web_fetch reads are counted under with other runs' (fetch-budget.ts), as a workspace's runs are counted together. A
// backend that starts its tenants' runs on agents of no workspace (its own, shared by every tenant) names the tenant
// here, so that tenant's runs share one budget per host, and the same name as the tenant's workspace counts them with
// the workspace's own runs. It scopes nothing: no read, list or write is held to it, and the run is in no workspace for
// it.
//
// Taken only on a run's start (POST /agents/{agent_id}/runs, POST /runs) that a server token (AGENTRUN_TOKENS) opened
// and that names no workspace: a workspace's runs are counted under the workspace. Anywhere else, or malformed, it is
// `400 bad_request`, before the request is served. A server of an earlier build ignores the header, as it does any it
// does not know: its runs are counted alone, as before.
import type { IncomingMessage } from "node:http";
import { WORKSPACE, WORKSPACE_HEADER, WORKSPACE_NAME } from "./workspace-scope.js";

/** The header a run's start names its fetch group in, as its words name it, and lower case, as Node keeps request
 *  headers. */
export const FETCH_GROUP_NAME = "AgentRun-Fetch-Group";
export const FETCH_GROUP_HEADER = "agentrun-fetch-group";

/** The operations that take it: a run's start, of a stored agent or an inline one. */
export const FETCH_GROUP_ROUTES: ReadonlySet<string> = new Set(["createRun", "createInlineRun"]);

/** Why the request `req` for `operation` (undefined: no route) may not carry the header it carries, in words, or
 *  undefined when it may. `serverToken`: a server token opened it. */
export function fetchGroupRefusal(req: IncomingMessage, operation: string | undefined, serverToken: boolean): string | undefined {
  const named = req.headers[FETCH_GROUP_HEADER];
  if (named === undefined) return undefined;
  if (operation === undefined || !FETCH_GROUP_ROUTES.has(operation)) return `The ${FETCH_GROUP_NAME} header is taken only on a run's start (POST /agents/{agent_id}/runs or POST /runs): send this request without it.`;
  if (req.headers[WORKSPACE_HEADER] !== undefined) return `The ${FETCH_GROUP_NAME} header is taken only on a start that names no workspace: a workspace's runs are counted under the workspace (${WORKSPACE_NAME}). Send one or the other.`;
  if (!serverToken) return `The ${FETCH_GROUP_NAME} header is taken only on a request a server token (AGENTRUN_TOKENS) opens.`;
  if (typeof named !== "string" || !WORKSPACE.test(named)) return `The ${FETCH_GROUP_NAME} header is 1 to 128 letters, digits, ':', '.', '_' or '-', sent once.`;
  return undefined;
}

/** The fetch group `req` names, once fetchGroupRefusal took it; undefined for none. */
export const fetchGroupOf = (req: IncomingMessage): string | undefined => {
  const named = req.headers[FETCH_GROUP_HEADER];
  return typeof named === "string" ? named : undefined;
};
