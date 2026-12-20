import { mcpServerOf } from "./tool-names.js";

/** The providers whose charges this server pays itself, apart from a run's cap (runCap's `absorbs`), named in
 *  AGENTRUN_ABSORBED_PROVIDERS, a comma-separated list (a hosted server's own decision provider, jev billed by typesafe,
 *  and its web providers); none by default, so a run's cap holds every provider. An absorbed provider's steps are never
 *  refused for a run's budget, count against neither its cap nor an allowance, and never bring on its wrap-up (the note
 *  and the tools gate, runner/adapter-loop.ts, leave them out); each is still booked under its
 *  provider, and one of its requests with no price here is sent at $0 (paid-calls.ts paidRequest). */
export const absorbedProviders = (env: NodeJS.ProcessEnv): ReadonlySet<string> =>
  new Set((env.AGENTRUN_ABSORBED_PROVIDERS ?? "").split(",").map((one) => one.trim()).filter(Boolean));

/** The names a run's own MCP servers book their priced steps under (mcp-gateway.ts: a priced step's charged_by is its
 *  server's saved name): every saved server, every server the run's revision grants a tool of (`mcp:<server>/<tool>`),
 *  and every server a pin names (the revision's, a pane's at its start). */
export function ownMcpChargers(saved: Iterable<string>, grants: unknown, ...pins: unknown[]): Set<string> {
  const own = new Set(saved);
  if (Array.isArray(grants)) {
    for (const grant of grants) {
      const server = typeof grant === "string" ? mcpServerOf(grant) : undefined;
      if (server) own.add(server);
    }
  }
  for (const pin of pins) if (pin && typeof pin === "object" && !Array.isArray(pin)) for (const server of Object.keys(pin)) own.add(server);
  return own;
}

/** The providers a run's cap leaves out: this server's absorbed ones (absorbedProviders) less any name the run's own MCP
 *  servers book under (ownMcpChargers). Absorbing applies only to chargers the platform assigns: an owner's server saved
 *  under an absorbed provider's name never takes its priced steps out of the owner's cap. Names match exactly, as
 *  AGENTRUN_ABSORBED_PROVIDERS writes them. */
export const platformAbsorbed = (env: NodeJS.ProcessEnv, own: ReadonlySet<string>): ReadonlySet<string> =>
  new Set([...absorbedProviders(env)].filter((provider) => !own.has(provider)));

/** The providers a claim's cap absorbs (the kernel's runCap `absorbs`): platformAbsorbed less every server the claim's
 *  own MCP tools reach (read from each tool's catalog name, `mcp:<server>/<tool>`; mcp-gateway.ts books a priced step
 *  under its server's saved name), and
 *  every server it pinned but left unconnected or out. */
export function claimAbsorbed(env: NodeJS.ProcessEnv, mcp: { tools?: readonly { name: string }[]; catalogOf?(tool: string): string | undefined; unconnected?: readonly string[]; leftOut?: readonly string[] } | undefined): ReadonlySet<string> {
  const own = new Set<string>([...(mcp?.unconnected ?? []), ...(mcp?.leftOut ?? [])]);
  for (const tool of mcp?.tools ?? []) {
    // The session carries a tool's wire name (mcp__<server>__<tool>, hashed when long); its catalog name says its server.
    const server = mcpServerOf(mcp?.catalogOf?.(tool.name) ?? tool.name);
    if (server) own.add(server);
  }
  return platformAbsorbed(env, own);
}
