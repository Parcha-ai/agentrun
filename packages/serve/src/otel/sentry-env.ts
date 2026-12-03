// SENTRY_DSN as the OTLP settings it implies (Sentry's direct OTLP ingest), and the one environment that errors (sentry.ts),
// traces (tracer.ts) and logs (logs.ts) share. Read from the environment alone: line-out.ts and the tracer ask at their
// first use, and the view (otelEnv) is never written back to the process's environment, so no process this one starts
// is handed the header it derives.
import { keyValues } from "../secrets.js";

/** The OTLP endpoint and header a DSN names: `https://<key>@<host>[/<path>]/<project>` is
 *  `https://<host>[/<path>]/api/<project>/integration/otlp`, its header `x-sentry-auth=sentry sentry_key=<key>`, as
 *  Sentry's direct OTLP ingest takes them (its SDKs read a DSN's last path segment as the project, and any before it as a
 *  prefix). Undefined for anything else: not http or https, no key, no numeric project, a query or a fragment. */
export function otlpOfDsn(dsn: string): { endpoint: string; headers: string } | undefined {
  let url: URL;
  try {
    url = new URL(dsn.trim());
  } catch {
    return undefined;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.username || url.search || url.hash) return undefined;
  const parts = url.pathname.split("/").filter(Boolean);
  const project = parts.pop();
  if (!project || !/^\d+$/.test(project)) return undefined;
  let key: string;
  try {
    key = decodeURIComponent(url.username);
  } catch {
    return undefined;
  }
  const prefix = parts.length > 0 ? `/${parts.join("/")}` : "";
  return { endpoint: `${url.protocol}//${url.host}${prefix}/api/${project}/integration/otlp`, headers: `x-sentry-auth=sentry sentry_key=${key}` };
}

/** The environment errors, traces and logs are sent under: SENTRY_ENVIRONMENT, else the resource's
 *  deployment.environment.name (OTEL_RESOURCE_ATTRIBUTES), else `production`, Sentry's own default. */
export function sentryEnvironment(env: NodeJS.ProcessEnv): string {
  return env.SENTRY_ENVIRONMENT?.trim() || keyValues(env.OTEL_RESOURCE_ATTRIBUTES)["deployment.environment.name"]?.trim() || "production";
}

const TRUE = new Set(["1", "true", "yes", "on"]);
/** The endpoints an operator names for OTLP: with any of them set, a DSN derives none. */
const OWN_ENDPOINTS = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"] as const;

/** `env` as the tracer and the logs read it: when SENTRY_DSN names a DSN, no OTLP endpoint is set and the SDK is not
 *  disabled, a copy with the DSN's OTLP endpoint (OTEL_EXPORTER_OTLP_ENDPOINT), its header after any of the operator's
 *  (OTEL_EXPORTER_OTLP_HEADERS), and deployment.environment.name (sentryEnvironment) in OTEL_RESOURCE_ATTRIBUTES unless
 *  it already names one. Else `env` itself. Never written to `env`. */
export function otelEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn || TRUE.has((env.OTEL_SDK_DISABLED ?? "").trim().toLowerCase()) || OWN_ENDPOINTS.some((name) => env[name]?.trim())) return env;
  const otlp = otlpOfDsn(dsn);
  if (!otlp) return env;
  const resource = env.OTEL_RESOURCE_ATTRIBUTES?.trim() ?? "";
  const headers = env.OTEL_EXPORTER_OTLP_HEADERS?.trim() ?? "";
  return {
    ...env,
    OTEL_EXPORTER_OTLP_ENDPOINT: otlp.endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: [headers, otlp.headers].filter(Boolean).join(","),
    OTEL_RESOURCE_ATTRIBUTES: keyValues(resource)["deployment.environment.name"] ? resource : [resource, `deployment.environment.name=${sentryEnvironment(env)}`].filter(Boolean).join(","),
  };
}
