/** The providers whose charges this server pays itself, apart from a run's cap (runCap's `absorbs`), named in
 *  AGENTRUN_ABSORBED_PROVIDERS, a comma-separated list (a hosted server's own decision provider, jev billed by typesafe,
 *  and its web providers); none by default, so a run's cap holds every provider. An absorbed provider's steps are never
 *  refused for a run's budget, count against neither its cap nor an allowance, and never bring on its wrap-up (the note
 *  and the tools gate, runner/adapter-loop.ts, leave them out); each is still booked under its
 *  provider, and one of its requests with no price here is sent at $0 (paid-calls.ts paidRequest). */
export const absorbedProviders = (env: NodeJS.ProcessEnv): ReadonlySet<string> =>
  new Set((env.AGENTRUN_ABSORBED_PROVIDERS ?? "").split(",").map((one) => one.trim()).filter(Boolean));
