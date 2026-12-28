import type { IncomingMessage, ServerResponse } from "node:http";
import { rawPathOf } from "./http-request.js";
import { requestSpans, type RequestSpans } from "./otel/request-spans.js";
import { preRouteTemplate } from "./pre-routes.js";
import { logLine, requestLevel } from "./print.js";

interface ReportingDeps {
  log?: (line: string) => void;
  quiet: boolean;
  stopping: Pick<AbortController, "signal">;
  identity(req: IncomingMessage): Record<string, string>;
}

/** Start observing when the request arrives. Its route and caller are known only when the answer finishes. */
export function requestReporting({ log, quiet, stopping, identity }: ReportingDeps) {
  // The operation each request was routed to and its route's template, for its span (otel/request-spans.ts): by routeOf
  // for the route table, by serveRequest for the documented requests it answers before it (the MCP endpoint, the owner's
  // session read, a share host's API). A request no route matched (the console's page and assets, a 404) has none.
  const routed = new WeakMap<IncomingMessage, { operation: string; route?: string }>();
  // The request spans, once this process's tracing has loaded: none before, none with tracing off (nothing loads then).
  let spans: RequestSpans | undefined;
  void requestSpans().then((made) => (spans = made), () => undefined);

  function markRoute(req: IncomingMessage, operation: string, route: string | undefined): void {
    routed.set(req, { operation, route });
  }

  /** How a stall profile's line names a request: its method and its route's template, never its path: the route
   *  table's, or that of an address answered before it (pre-routes.ts). `other` for one no route matched, or none yet. */
  function routeLabel(req: IncomingMessage): string {
    const at = routed.get(req);
    return `${req.method ?? "GET"} ${at?.route ?? preRouteTemplate(rawPathOf(req)) ?? at?.operation ?? "other"}`;
  }

  function observeRequest(req: IncomingMessage, res: ServerResponse, requestId: string): void {
    // Its span, with tracing on, once its answer is sent: by the operation it was routed to, from its start.
    const tracing = spans;
    if (tracing) {
      const startedAt = Date.now();
      res.once("finish", () => {
        const at = routed.get(req);
        if (at) tracing.served({ method: req.method ?? "GET", operation: at.operation, route: at.route, status: res.statusCode, startedAt, endedAt: Date.now(), requestId });
      });
    }
    if (log && !quiet) {
      const started = performance.now();
      const method = req.method ?? "GET";
      const path = rawPathOf(req);
      // Who the request was answered for: the owner's or the console's session, the id of the API token it carried
      // (api-token.ts), or the id of the key made in the console (api-keys.ts): never a secret. A request opened by none
      // has no such field.
      res.once("finish", () => {
        const by = identity(req);
        log(logLine("request", { method, path, status: res.statusCode, ms: Math.round(performance.now() - started), ...by, ...requestLevel(res.statusCode) }));
      });
      // A client that left before its answer began, while its body came in or while it waited (its own timeout): its line
      // says so, with how long it waited. A stream's client leaves after its answer began, and a stop closes every
      // connection itself: neither is one.
      res.once("close", () => {
        if (!res.headersSent && !stopping.signal.aborted) log(logLine("request", { method, path, closed: "client", ms: Math.round(performance.now() - started) }));
      });
    }
  }

  return { markRoute, observeRequest, routeLabel };
}
