// A run's environment as the runner hands its loops: this process's, less the runner's own secrets (RUNNER_ONLY). Apart
// from runner/main.ts, which re-exports it, so a run's own process (run-child-deps.ts) reads it without loading the
// runner's module. Written for AgentRun.
import { COMPOSIO_KEY_ENV } from "../composio-made.js";
import { SECRET_NAMES, secret } from "../secrets.js";
import { SEAL_KEY_ENV } from "../tool-keys.js";
import { LAUNCH_HOOK_SECRET_ENV } from "../trigger-launch-hook.js";
import { RELAY_SIGNING_KEY_ENV } from "../live-reach.js";
import { SECOND_LOGS_ENDPOINT } from "../otel/logs-on.js";

/** The runner's own secrets, which a run never gets, not even in the runner's in-process environment: the server's
 *  tokens (the token and the token list) and API key, the seal key (the runner holds it as its sealKey), the store's connection (its URL holds a
 *  database password), the launch hook's signing secret (the server's alone), and the Composio account key, which the
 *  runner's claim alone reads (composio-made.ts composioEnvKey) and sends only as a granted Composio server's MCP header.
 *  And every OpenTelemetry setting (OTEL_*: OTEL_EXPORTER_OTLP_HEADERS holds a backend's key): a run's process is never
 *  handed them, in an environment or on its pipe. It posts its trace over its channel and the runner exports it
 *  (otel/tracer.ts postedTracing, tracePosts), so no harness, tool or computer of a run has them. And every Sentry
 *  setting (SENTRY_*: SENTRY_DSN holds the operator's key, sentry.ts), so a Sentry SDK in a run never reports to the
 *  operator's project. And the second logs endpoint (otel/logs-on.ts SECOND_LOGS_ENDPOINT), the operator's own collector:
 *  a run neither learns its address nor sends it anything. */
const RUNNER_ONLY = (name: string): boolean => name === "AGENTRUN_TOKEN" || name === "AGENTRUN_TOKENS" || name === "AGENTRUN_API_KEY" || name === SEAL_KEY_ENV || name === LAUNCH_HOOK_SECRET_ENV || name === RELAY_SIGNING_KEY_ENV || name === COMPOSIO_KEY_ENV || name === SECOND_LOGS_ENDPOINT || name.startsWith("AGENTRUN_STORE_") || name.startsWith("OTEL_") || name.startsWith("SENTRY_");

/** A run's environment as the runner hands its loops (AdapterSpecDeps.env): this process's, less the runner's own
 *  secrets, with every other secret the launcher's pipe handed it (a model key, a tool key, a box key) readable by name
 *  but not enumerable, as secrets.ts withSecrets makes them: code that reads one by name (the model route) finds it, and
 *  a spread of the object or a spawn given it carries none. */
export function runEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!RUNNER_ONLY(name)) out[name] = value;
  for (const name of SECRET_NAMES) {
    if (RUNNER_ONLY(name)) continue;
    const value = secret(name);
    if (value !== undefined) Object.defineProperty(out, name, { value, enumerable: false, writable: false, configurable: false });
  }
  return out;
}
