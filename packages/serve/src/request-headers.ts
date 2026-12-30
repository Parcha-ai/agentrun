import type { IncomingMessage } from "node:http";
import { BROWSER_SENDS_HEADER, BROWSER_SENDS_NOTE_HEADER, browserSendsRefusal } from "./browser-sends.js";
import { ApiError } from "./errors.js";
import { FETCH_GROUP_HEADER, fetchGroupRefusal } from "./fetch-group.js";
import { ROUTES } from "./http-routes.js";
import { CALLER, CALLER_HEADER, CALLER_NAME } from "./run-caller.js";
import { OWNER_HEADER, OWNER_NAME, OWNER_ROUTES } from "./workspace/owned-computers.js";
import { WORKSPACE_TOKENS_ENV } from "./workspace-scope.js";

type ServerTokenOrLog = (req: IncomingMessage, raw: string) => boolean;

/** Check the caller and run-start headers before workspace selection or dispatch. */
export function requestHeaderRefusal(req: IncomingMessage, raw: string, serverTokenOrLog: ServerTokenOrLog, takesOwner: (req: IncomingMessage) => boolean): ApiError | undefined {
  // The person a backend serves this request for (run-caller.ts), the caller a run it starts is learned for: taken only
  // from a request a server token opened, as a workspace is.
  const person = req.headers[CALLER_HEADER];
  if (person !== undefined) {
    if (typeof person !== "string" || !CALLER.test(person)) return new ApiError("bad_request", `The ${CALLER_NAME} header is 1 to 128 letters, digits, ':', '.', '_', '@' or '-', sent once.`);
    if (!serverTokenOrLog(req, raw)) {
      return new ApiError("bad_request", `The ${CALLER_NAME} header is taken only on a request a server token (AGENTRUN_TOKENS) opens.`);
    }
  }
  // The owner of the computer a run works on, named by the backend that serves them (workspace/owned-computers.ts). A
  // request it does not belong on is refused, never served as one without it.
  const owner = req.headers[OWNER_HEADER];
  if (owner !== undefined) {
    if (typeof owner !== "string" || !CALLER.test(owner) || !/^user:./.test(owner)) return new ApiError("bad_request", `The ${OWNER_NAME} header is user:<name>, sent once: 1 to 128 letters, digits, ':', '.', '_', '@' or '-'.`);
    if (person !== undefined) return new ApiError("bad_request", `The ${OWNER_NAME} header is a backend's own: send it without ${CALLER_NAME}.`);
    if (!serverTokenOrLog(req, raw) || !takesOwner(req)) return new ApiError("bad_request", `The ${OWNER_NAME} header is taken only where people's own computers are served, on a request a token listed in ${WORKSPACE_TOKENS_ENV} opens.`);
    const operation = operationOf(req, raw);
    if (operation === undefined || !OWNER_ROUTES.has(operation)) return new ApiError("bad_request", `The ${OWNER_NAME} header is taken only on a message to a run, a raise of its cap or its resume.`);
  }
  // A run's fetch group (fetch-group.ts): taken on a run's start alone, from a request a server token opened that names no
  // workspace, on any server; it scopes nothing, so the request goes on as one without it, and its start writes it.
  if (req.headers[FETCH_GROUP_HEADER] !== undefined) {
    const refused = startHeaderRefusal(req, raw, serverTokenOrLog, fetchGroupRefusal);
    if (refused) return refused;
  }
  // A run's browser send limits (browser-sends.ts): the operator's, taken as the fetch group is, on a run's start alone
  // from a request a server token opened; malformed, or anywhere else, the request is refused before it is served.
  if (req.headers[BROWSER_SENDS_HEADER] !== undefined || req.headers[BROWSER_SENDS_NOTE_HEADER] !== undefined) {
    return startHeaderRefusal(req, raw, serverTokenOrLog, browserSendsRefusal);
  }
}

function operationOf(req: IncomingMessage, raw: string): string | undefined {
  const path = raw.startsWith("/v2/") ? raw.slice(3) : undefined;
  return path === undefined ? undefined : ROUTES.find((route) => route.method === req.method && route.pattern.test(path))?.name;
}

function startHeaderRefusal(
  req: IncomingMessage,
  raw: string,
  serverTokenOrLog: ServerTokenOrLog,
  check: typeof fetchGroupRefusal,
): ApiError | undefined {
  const operation = operationOf(req, raw);
  const serverToken = serverTokenOrLog(req, raw);
  const refused = check(req, operation, serverToken);
  if (refused) return new ApiError("bad_request", refused);
}
