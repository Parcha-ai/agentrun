import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { ATTACH_PATH } from "@parcha/agentrun-computer";
import { attachRoute } from "./agent-attach.js";
import { answerOf, clientGone, logged } from "./agents.js";
import { apiOnlyRefusal, servedApiOnly, servedScoped } from "./api-only.js";
import { CODEX_TUI_FLAG, RUN_ATTACH_CLIS } from "./attach-clis.js";
import type { LiveFamily } from "./browser-live.js";
import { API_ONLY_ENV } from "./env-switch.js";
import { ApiError } from "./errors.js";
import { send } from "./http-reply.js";
import { rawPathOf } from "./http-request.js";
import type { Route } from "./http-routes.js";
import { requestIdOf } from "./listen-first.js";
import { loopDoing } from "./loop-doing.js";
import { answerLlms } from "./mcp.js";
import { answerHost, refusesHost } from "./page.js";
import { preRouteOf } from "./pre-routes.js";
import { HookCut } from "./push-handler.js";
import { requestHeaderRefusal } from "./request-headers.js";
import type { requestReporting } from "./request-reporting.js";
import type { attachUpgradeRoutes } from "./routes/attach.js";
import type { liveViewRoutes } from "./routes/live-view.js";
import { asCaller, CALLER_HEADER } from "./run-caller.js";
import { OWNER_HEADER } from "./workspace/owned-computers.js";
import { captureFault, routeTag } from "./sentry.js";
import { SHARE_HOST_ROUTES } from "./share-host.js";
import { answerSkill } from "./skill-route.js";
import { ID } from "./validate.js";
import { ACCOUNT_HEADER, ACCOUNT_NAME, inWorkspace, WORKSPACE, WORKSPACE_HEADER, WORKSPACE_NAME, WORKSPACE_TOKENS_ENV } from "./workspace-scope.js";

type PathHandler = (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void>;

interface ListenerDeps extends ReturnType<typeof requestReporting>, ReturnType<typeof liveViewRoutes> {
  readonly moved: { from: string; to: string } | undefined;
  readonly names: ReadonlySet<string> | undefined;
  readonly apiOnly: boolean | undefined;
  readonly shareHost: boolean | undefined;
  readonly servesMcp: boolean;
  readonly hasLaunchHook: boolean;
  readonly hasEmbeddedGrant: boolean;
  readonly fixedOperations: ReadonlyMap<string, string>;
  readonly upgrades: Pick<ReturnType<typeof attachUpgradeRoutes>, "paneUpgrade" | "machineUpgrade">;
  readonly fileContent: PathHandler;
  readonly shareRoute: PathHandler | undefined;
  readonly ownerRoute: PathHandler | undefined;
  /** The routes this server has. */
  readonly routes: readonly Route[];
  callerOf(req: IncomingMessage): string | undefined;
  serverTokenOrLog(req: IncomingMessage, raw: string): boolean;
  workspaceRequired(req: IncomingMessage): boolean | 0;
  /** Whether people's own computers are served here (workspace/owned-computers.ts). */
  readonly servesOwned: boolean;
  mcp(req: IncomingMessage, res: ServerResponse): Promise<void>;
  page(req: IncomingMessage, res: ServerResponse, raw: string): boolean;
  observation(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>;
  route(req: IncomingMessage, res: ServerResponse, url: URL, path: string): Promise<void>;
}

/** A run's live viewer, under the run's path (browser-live.ts): its run id, the family's address (`computer`, one for every
 *  computer kind; `browser`, the browser's own), then its page, files or WebSocket. Both are served by the same code. */
// A run's live view's address (pre-routes.ts `live`), its run id, family and the path under it.
const LIVE_PATH = /^\/v2\/runs\/([^/]+)\/(computer|browser)\/live(\/.*)$/;

/** The HTTP and upgrade callbacks for one server. The loopback names are known only after bind. */
export function httpListener(deps: ListenerDeps) {
  const {
    callerOf, observeRequest, markRoute, routeLabel, fixedOperations, moved, serverTokenOrLog, workspaceRequired,
    fileContent, route, shareRoute, ownerRoute, mcp, page, observation, liveRoute, upgrades, upgradeViewer,
  } = deps;
  // Every request is served as its caller (run-caller.ts), read when a run is started: a run it starts records it.
  const onRequest = (req: IncomingMessage, res: ServerResponse) => asCaller(() => callerOf(req), () => serveRequest(req, res));
  const serveRequest = (req: IncomingMessage, res: ServerResponse) => {
    // Under way until its answer is sent or its connection goes, for a stall's line (loop-doing.ts): its method and path,
    // as its request line says them, never its query.
    res.once("close", loopDoing.begin(`${req.method ?? "GET"} ${rawPathOf(req)}`, () => routeLabel(req)));
    const requestId = requestIdOf(req);
    res.setHeader("x-request-id", requestId);
    observeRequest(req, res, requestId);
    const fail = (error: unknown) => {
      // A client that hung up before its body was read to its end (agents.ts clientGone): no fault, so no stack
      // and no Sentry issue, and no answer, which would go nowhere. Its request line says the client closed it (above).
      if (clientGone(error, req)) return void res.destroy();
      if (res.headersSent) return void res.end();
      // A request cut before its body was read (push-handler.ts readCapped): its socket goes once the answer is out.
      if (error instanceof HookCut) res.once("finish", () => req.socket.destroy());
      // A store still busy past a request's wait, or a write still open at its deadline, is home_busy, whichever read or
      // write met it: the request may be sent again, never a 500 (agents.ts answerOf, as an MCP tool's call answers).
      const known = answerOf(error);
      if (logged(error)) {
        process.stderr.write(`agentrun-serve: ${(error as Error)?.stack ?? String(error)}\n`);
        // A Sentry issue too, with SENTRY_DSN set (sentry.ts), when its answer is a 5xx: a store past its deadline is
        // said here but answers home_busy (409, retryable), no issue. Tagged with its route, method and request id.
        if (known.status >= 500) void captureFault(error, { where: "request", tags: { method: req.method ?? "GET", route: routeTag(req.url ?? "/"), request_id: requestId } });
      }
      send(res, known.status, known.body(requestId), known.headers);
    };
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://serve");
    } catch {
      return fail(new ApiError("bad_request", "the request target is not a URL"));
    }
    if (answerHost(req, res, moved, deps.names, fail)) return;
    // Routed on the path as sent: a parsed URL folds `..` and `%2E%2E` segments away, and a file path must see them.
    const raw = rawPathOf(req);
    const denied = requestHeaderRefusal(req, raw, serverTokenOrLog, (asked) => deps.servesOwned && Boolean(workspaceRequired(asked)));
    if (denied) return fail(denied);
    // A request's workspace (workspace-scope.ts): taken on an API-only server alone, from a request a server token opened,
    // and then served only for WORKSPACE_ROUTES, under the workspace for its every lookup, list and write.
    const named = req.headers[WORKSPACE_HEADER];
    // The workspace's account (workspace-scope.ts ACCOUNT_NAME): taken as the workspace is, and only beside it. It scopes
    // nothing and no answer carries it back.
    const account = req.headers[ACCOUNT_HEADER];
    if (account !== undefined) {
      if (!deps.apiOnly) return fail(new ApiError("bad_request", `The ${ACCOUNT_NAME} header is taken only by an API-only server (${API_ONLY_ENV}=1): send the request without it.`));
      if (named === undefined) return fail(new ApiError("bad_request", `The ${ACCOUNT_NAME} header is taken only beside the ${WORKSPACE_NAME} header: send the workspace too, or neither.`));
      if (typeof account !== "string" || !WORKSPACE.test(account)) return fail(new ApiError("bad_request", `The ${ACCOUNT_NAME} header is 1 to 128 letters, digits, ':', '.', '_' or '-', sent once.`));
      if (!serverTokenOrLog(req, raw)) return fail(new ApiError("bad_request", `The ${ACCOUNT_NAME} header is taken only on a request a server token (AGENTRUN_TOKENS) opens.`));
    }
    if (named !== undefined) {
      if (!deps.apiOnly) return fail(new ApiError("bad_request", `The ${WORKSPACE_NAME} header is taken only by an API-only server (${API_ONLY_ENV}=1): send the request without it.`));
      if (typeof named !== "string" || !WORKSPACE.test(named)) return fail(new ApiError("bad_request", `The ${WORKSPACE_NAME} header is 1 to 128 letters, digits, ':', '.', '_' or '-', sent once.`));
      if (!serverTokenOrLog(req, raw)) {
        return fail(new ApiError("bad_request", `The ${WORKSPACE_NAME} header is taken only on a request a server token (AGENTRUN_TOKENS) opens.`));
      }
      const served = servedScoped(deps.routes, req.method, raw);
      if (served === "none") return fail(new ApiError("not_found", apiOnlyRefusal(raw)));
      if (served === "not_scoped") return fail(new ApiError("forbidden", `${raw} is not served to a request in a workspace (${WORKSPACE_NAME}).`, { details: { reason: "not_scoped" } }));
      // Every answer served in the workspace names it (capabilities.features.workspaces.echoed), whatever its status or
      // body (JSON, an event stream, a file's bytes): set before the route writes a byte, so a proxy in front can check
      // that the server it reached kept the request in the workspace it sent, not one that ignores the header.
      res.setHeader(WORKSPACE_NAME, named);
      const scoped = account as string | undefined;
      if (preRouteOf(raw) === "fileContent") return void inWorkspace(named, () => fileContent(req, res, raw), scoped).catch(fail);
      return void inWorkspace(named, () => route(req, res, url, raw.slice(3)), scoped).catch(fail);
    }
    if (workspaceRequired(req)) return fail(new ApiError("forbidden", `This token's every request carries the ${WORKSPACE_NAME} header (${WORKSPACE_TOKENS_ENV}): send it.`));
    // The share host (share-host.ts): /r/ alone, before the page, the owner's routes, the MCP endpoint, the token-less
    // hooks or the token check read anything of the request; every other address is its 404.
    if (shareRoute) {
      const api = SHARE_HOST_ROUTES.find((each) => each.method === req.method && each.pattern.test(raw));
      if (api) markRoute(req, api.name, api.path);
      return void shareRoute(req, res, raw).catch(fail);
    }
    // API-only (api-only.ts): any address but the run routes is refused here, before the page, the owner's routes, the
    // MCP endpoint, the token-less hooks or the token check read anything of the request.
    // The generic MCP save and preview are served with the operator's MCP origins, or a model gateway for a server on it.
    if (deps.apiOnly && !servedApiOnly(deps.routes, req.method, raw, deps.servesMcp, deps.hasLaunchHook)) return fail(new ApiError("not_found", apiOnlyRefusal(raw)));
    // The addresses answered before the route table, by pre-routes.ts's one list (each documented, or unpublished with why).
    // Before the page: its cookie must not stand in for the token on the owner's own routes, nor on the MCP endpoint.
    const pre = preRouteOf(raw);
    // A documented operation answered here, before the route table, is named for its span as routeOf names the table's.
    const answeredHere = (): void => {
      const operation = fixedOperations.get(`${req.method ?? "GET"} ${raw}`);
      if (operation) markRoute(req, operation, raw);
    };
    if (ownerRoute && pre === "owner") return void (answeredHere(), ownerRoute(req, res, raw.slice(3)).catch(fail));
    if (pre === "mcp") return void (answeredHere(), mcp(req, res).catch(fail));
    if (pre === "llms") return void answerLlms(req, res).catch(fail);
    if (pre === "skill") return void answerSkill(req, res).catch(fail);
    if (page(req, res, raw)) return;
    if (pre === "observations") return void observation(req, res, url).catch(fail);
    if (!raw.startsWith("/v2/")) return fail(new ApiError("not_found", `no route ${raw}; the API is under /v2`));
    if (pre === "fileContent") return void fileContent(req, res, raw).catch(fail);
    // A run's id needs no decoding: one that is not an id as sent (a stray or malformed escape) is no run's, and is never
    // decoded here, where a throw would leave the request listener.
    const viewing = pre === "live" ? LIVE_PATH.exec(raw) : null;
    if (viewing) return ID.test(viewing[1]!) ? void liveRoute(req, res, viewing[1]!, viewing[2] as LiveFamily, viewing[3]!).catch(fail) : fail(new ApiError("not_found", "no run's live view at that address"));
    route(req, res, url, raw.slice(3)).catch(fail);
  };

  // Pane sessions, computer drivers and live viewers each have their own upgrade checks.
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const raw = rawPathOf(req);
    const viewing = LIVE_PATH.exec(raw);
    // A refusal with a `code` says it in a JSON error body, as an API refusal does (message-check.ts PANE_UNCHECKED).
    const deny = (status: string, code?: string, message = `The attach was refused: ${code}.`) => {
      const body = code === undefined ? "" : JSON.stringify({ error: { code, message } });
      void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${code === undefined ? "" : "Content-Type: application/json\r\n"}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    };
    // On loopback, the Host check every route gets (host-check.ts), first: a page that rebound a name of its own to this
    // address sends its own name as Origin too, which the Origin check below would take, so its Host is what gives it
    // away. Its name alone, on any port, as the HTTP routes check it.
    if (refusesHost(req, deps.names)) return deny("403 Forbidden");
    // No socket takes it: whoever opens one is named as its caller.
    if (req.headers[OWNER_HEADER] !== undefined) return deny("400 Bad Request");
    // A share host takes no upgrade: it has no live view, computer or paired machine.
    if (deps.shareHost) return deny("404 Not Found");
    // The owner attaches to a live Codex session. The runner hands it over in the store, its token sealed.
    // The socket ends with the session's claim.
    // Codex's, Claude Code's and pi's attach is a run's own session too (runner/codex-run-front.ts), which needs no experiment:
    // its route is always there, and a run that takes no client is answered 404 by it.
    const agentAttach = attachRoute(raw);
    if (agentAttach && (process.env[CODEX_TUI_FLAG] === "1" || RUN_ATTACH_CLIS.includes(agentAttach[2]))) {
      return upgrades.paneUpgrade(req, socket, head, raw, agentAttach, deny);
    }
    // The attach handler checks the pairing against the API server's reservations.
    if (raw === "/v2/embedded-device/attach") {
      if (!deps.apiOnly || !deps.hasEmbeddedGrant) return deny("404 Not Found");
      if (req.headers[WORKSPACE_HEADER] !== undefined || req.headers[CALLER_HEADER] !== undefined) return deny("403 Forbidden");
      return upgrades.machineUpgrade(req, socket, head, raw, "embedded");
    }
    // API-only: paired computers are the console's (Settings), and refused with it, whose tokens the attach socket takes as
    // unknown there (machinesOnly). A run's hosted machine that dials still reaches it, and a run's computer live view takes
    // its viewer credential (below); a browser's live view stays the console's.
    if (deps.apiOnly && raw !== ATTACH_PATH && viewing?.[2] !== "computer") return deny("404 Not Found");
    // A paired computer's driver or a hosted machine dialing the attach socket (computer-attach.ts): its token, not the
    // owner's, lets it in.
    if (raw === ATTACH_PATH) {
      return upgrades.machineUpgrade(req, socket, head, raw);
    }
    return upgradeViewer(req, socket, head, raw, viewing, deny);
  };
  return { onRequest, onUpgrade };
}
