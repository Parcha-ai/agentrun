// The server's start of the runner API (routes.ts), from its environment and secrets: off unless AGENTRUN_RUNNER_API is
// `on`. Once on, every setting it needs is checked here and a gap refuses the server's start in words, so an operator never
// runs a half-configured API: the runner keys' hashes, the runners' hosts, the TLS key and certificate.
import { migrationsIn } from "../store/postgres/migrate.js";
import { SCHEMA_VERSION } from "../store/schema.js";
import type { Store } from "../store/store.js";
import { keyHashesOf, RunnerApiRefused, runnerSourcesOf } from "./auth.js";
import {
  RUNNER_API_DEFAULT_PORT, RUNNER_API_ENV, RUNNER_API_PORT_ENV, RUNNER_HOSTS_ENV, RUNNER_KEY_HASHES_ENV, RUNNER_MAX_CLAIMS_DEFAULT, RUNNER_MAX_CLAIMS_ENV, RUNNER_MAX_LIVE_DEFAULT,
  RUNNER_MAX_LIVE_ENV, RUNNER_REMOTE_LEASE_DEFAULT_MS, RUNNER_REMOTE_LEASE_ENV, RUNNER_TLS_CERT_ENV, RUNNER_TLS_KEY_ENV,
} from "./names.js";
import { type RunnerApi, type RunnerApiDeps, startRunnerApi } from "./routes.js";
import { serverTlsOf } from "./tls.js";

/** A whole number setting from `env`, or `otherwise` when unset; refused in words outside [min, max]. */
function wholeOf(env: NodeJS.ProcessEnv, name: string, otherwise: number, min: number, max: number): number {
  const given = env[name]?.trim();
  if (!given) return otherwise;
  const value = Number(given);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RunnerApiRefused(`${name} is a whole number from ${min} to ${max}, not ${JSON.stringify(given)}`);
  return value;
}

/** The runner API's start from `env`, or undefined when it is off. `secretOf` reads the TLS key, a secret handed over the
 *  launcher's pipe. `host`: where it listens (all interfaces unless a test says). */
export async function runnerApiFromEnv(options: { readonly store: Store; readonly storeKind: string; readonly env: NodeJS.ProcessEnv; readonly secretOf: (name: string) => string | undefined; readonly log: (line: string) => void; readonly host?: string; readonly opens?: RunnerApiDeps["opens"]; readonly proxies?: RunnerApiDeps["proxies"] }): Promise<RunnerApi | undefined> {
  const { env } = options;
  const switched = env[RUNNER_API_ENV]?.trim();
  if (!switched || switched === "off") return undefined;
  if (switched !== "on") throw new RunnerApiRefused(`${RUNNER_API_ENV} is on or off, not ${JSON.stringify(switched)}`);
  const keyHashes = keyHashesOf(env[RUNNER_KEY_HASHES_ENV], RUNNER_KEY_HASHES_ENV);
  const sources = runnerSourcesOf(env[RUNNER_HOSTS_ENV], RUNNER_HOSTS_ENV);
  const tls = serverTlsOf(options.secretOf(RUNNER_TLS_KEY_ENV) ?? env[RUNNER_TLS_KEY_ENV], env[RUNNER_TLS_CERT_ENV], { key: RUNNER_TLS_KEY_ENV, cert: RUNNER_TLS_CERT_ENV });
  const port = wholeOf(env, RUNNER_API_PORT_ENV, RUNNER_API_DEFAULT_PORT, 0, 65_535);
  const caps = { maxClaims: wholeOf(env, RUNNER_MAX_CLAIMS_ENV, RUNNER_MAX_CLAIMS_DEFAULT, 1, 100_000), maxLive: wholeOf(env, RUNNER_MAX_LIVE_ENV, RUNNER_MAX_LIVE_DEFAULT, 1, 100_000) };
  const leaseMs = wholeOf(env, RUNNER_REMOTE_LEASE_ENV, RUNNER_REMOTE_LEASE_DEFAULT_MS, 10_000, 600_000);
  const known = options.storeKind === "postgres" ? migrationsIn().at(-1)!.version : SCHEMA_VERSION;
  const api = await startRunnerApi({ store: options.store, caps, leaseMs, log: options.log, schema: { kind: options.storeKind, known }, sources, keyHashes, tls, port, ...(options.host ? { host: options.host } : {}), ...(options.opens ? { opens: options.opens } : {}), ...(options.proxies ? { proxies: options.proxies } : {}) });
  options.log(`runner API on port ${api.port} (TLS, key pin ${api.pin}), for ${sources.entries.join(", ")}: ${keyHashes.length} runner key${keyHashes.length === 1 ? "" : "s"}, at most ${caps.maxClaims} claims a runner and ${caps.maxLive} live runners a key, claims leased ${leaseMs} ms`);
  return api;
}
