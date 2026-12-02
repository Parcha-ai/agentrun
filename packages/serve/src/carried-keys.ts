// Which tool keys a run's claim laid from the run's own `keys` (run-keys.ts), by name alone: the claim says so on the
// environment it lays them on (runner/claim-secrets.ts), and a tool that bills a carried key apart reads it there.
// No imports, so any module may read it.

/** The variable a run's claim names the tool keys it laid from the run's own `keys` in (runner/claim-secrets.ts),
 *  comma-separated: never a value, and never read from the runner's own environment (the claim drops one it inherits).
 *  A Firecrawl key named there is the run owner's, which Firecrawl bills: the run's Web books its requests at $0
 *  (web-run.ts webOf). */
export const RUN_CARRIED_KEYS_ENV = "AGENTRUN_RUN_CARRIED_KEYS";
/** The names `env` says its run carried in its own `keys` (RUN_CARRIED_KEYS_ENV). */
export const carriedKeysOf = (env: NodeJS.ProcessEnv): string[] => (env[RUN_CARRIED_KEYS_ENV] ?? "").split(",").map((name) => name.trim()).filter(Boolean);
