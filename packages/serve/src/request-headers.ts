import type { IncomingMessage } from "node:http";
import { BROWSER_SENDS_HEADER, BROWSER_SENDS_NOTE_HEADER, browserSendsRefusal } from "./browser-sends.js";
import { ApiError } from "./errors.js";
import { FETCH_GROUP_HEADER, fetchGroupRefusal } from "./fetch-group.js";
import { ROUTES } from "./http-routes.js";
import { CALLER, CALLER_HEADER, CALLER_NAME } from "./run-caller.js";

type ServerTokenOrLog = (req: IncomingMessage, raw: string) => boolean;

/** Check the caller and run-start headers before workspace selection or dispatch. */
export function requestHeaderRefusal(req: IncomingMessage, raw: string, serverTokenOrLog: ServerTokenOrLog): ApiError | undefined {
  // The person a backend serves this request for (run-caller.ts), the caller a run it starts is learned for: taken only
  // from a request a server token opened, as a workspace is.
  const person = req.headers[CALLER_HEADER];
  if (person !== undefined) {
    if (typeof person !== "string" || !CALLER.test(person)) return new ApiError("bad_request", `The ${CALLER_NAME} header is 1 to 128 letters, digits, ':', '.', '_', '@' or '-', sent once.`);
    if (!serverTokenOrLog(req, raw)) {
      return new ApiError("bad_request", `The ${CALLER_NAME} header is taken only on a request a server token (AGENTRUN_TOKENS) opens.`);
    }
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

function startHeaderRefusal(
  req: IncomingMessage,
  raw: string,
  serverTokenOrLog: ServerTokenOrLog,
  check: typeof fetchGroupRefusal,
): ApiError | undefined {
  const path = raw.startsWith("/v2/") ? raw.slice(3) : undefined;
  const operation = path === undefined ? undefined : ROUTES.find((route) => route.method === req.method && route.pattern.test(path))?.name;
  const serverToken = serverTokenOrLog(req, raw);
  const refused = check(req, operation, serverToken);
  if (refused) return new ApiError("bad_request", refused);
}
