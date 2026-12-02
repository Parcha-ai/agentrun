// The server's own spans: one per API request it answers, as OpenTelemetry's HTTP server conventions name them, on the
// process's tracing (tracer.ts processTracer), so a server with no runner beside it (the hosted server role) traces too.
//
// A span is made once its answer is sent, from the request's start to its end, with no child: its name is the method
// and the route's template (`GET /v2/runs/{run_id}`), never the path, so it holds no id, no share's capability and no
// query, and a backend groups requests by route. Liveness and health probes make none. A 5xx is an error span
// (error.type is its status); a 4xx is not, as the conventions say for a server. Each span is a root, so
// OTEL_TRACES_SAMPLER's ratio decides each request alone. With tracing off nothing of OpenTelemetry loads for it.
import type { Attributes } from "@opentelemetry/api";
import { otelEnv } from "./sentry-env.js";
import { processTracer } from "./tracer.js";

/** An answered request: its operation (the route's operationId), its route's template as served (`/v2/runs/{run_id}`,
 *  `/r/v2/shares/{id}`) when it has one, its status, and its start and end in epoch milliseconds. */
export interface Served {
  readonly method: string;
  readonly operation: string;
  readonly route?: string;
  readonly status: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly requestId: string;
}

/** The server's request spans: `served` makes one; never throws. */
export interface RequestSpans {
  served(request: Served): void;
}

/** The operations no span is made for: the probes a platform sends every few seconds, a share host's among them. */
export const UNTRACED_OPERATIONS: ReadonlySet<string> = new Set(["getHealth", "getLive", "getShareHealth"]);

/** The API's base path, before each OpenAPI template (openapi.ts `servers`). */
const API_BASE = "/v2";

/** This process's request spans, once its tracing is made; undefined while `env` leaves tracing off or it did not
 *  start, and then no @opentelemetry module is loaded. */
export async function requestSpans(env: NodeJS.ProcessEnv = otelEnv(process.env)): Promise<RequestSpans | undefined> {
  const made = await processTracer(env);
  if (!made) return undefined;
  const { tracer, api } = made;
  return {
    served: (request) => {
      if (UNTRACED_OPERATIONS.has(request.operation)) return;
      try {
        const { route } = request;
        const attributes: Attributes = {
          "http.request.method": request.method,
          "http.response.status_code": request.status,
          "agentrun.operation": request.operation,
          "agentrun.request_id": request.requestId,
          ...(route ? { "http.route": route } : {}),
          ...(request.status >= 500 ? { "error.type": String(request.status) } : {}),
        };
        const span = tracer.startSpan(`${request.method} ${route ?? request.operation}`, { kind: api.SpanKind.SERVER, root: true, startTime: request.startedAt, attributes }, api.ROOT_CONTEXT);
        if (request.status >= 500) span.setStatus({ code: api.SpanStatusCode.ERROR });
        span.end(Math.max(request.startedAt, request.endedAt));
      } catch {
        // A span is never worth an answer: one that fails to be made is left out.
      }
    },
  };
}

/** Each operation of the server's OpenAPI document (its `paths`), by method and the path as served under the API's
 *  base (`/v2/runs/{run_id}`). */
function operationsOf(paths: Readonly<Record<string, unknown>>): { method: string; route: string; id: string }[] {
  const out: { method: string; route: string; id: string }[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== "object") continue;
    for (const [method, operation] of Object.entries(item as Record<string, unknown>)) {
      const id = (operation as { operationId?: unknown } | null)?.operationId;
      if (typeof id === "string") out.push({ method: method.toUpperCase(), route: `${API_BASE}${path}`, id });
    }
  }
  return out;
}

/** Each operation's template as served (`/v2/runs/{run_id}`), by its operationId: the first path that names it. */
export function templatesOf(paths: Readonly<Record<string, unknown>>): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const { route, id } of operationsOf(paths)) if (!out.has(id)) out.set(id, route);
  return out;
}

/** The operation of each path with no parameter, by method and path as served (`POST /v2/mcp`): how the server names
 *  a documented request it answers before its route table, which names the rest. */
export function fixedOperationsOf(paths: Readonly<Record<string, unknown>>): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const { method, route, id } of operationsOf(paths)) if (!route.includes("{")) out.set(`${method} ${route}`, id);
  return out;
}
