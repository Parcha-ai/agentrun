import { jevGatewayBase } from "./jev-operator.js";
import { savedGatewayIn } from "./model-gateway.js";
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

/** The names Jev's charges are booked under: its own, and its biller's. */
export const JEV_CHARGERS: ReadonlySet<string> = new Set(["jev", "typesafe"]);

/** Whether the server pays for a run's Jev, "1" or "0", as its runner tells the run's own process at every start
 *  (run-child-host.ts): that process's environment has no route (run-env.ts). */
export const SERVER_PAYS_JEV_ENV = "AGENTRUN_JEV_SERVER_PAYS";
/** In a run's own process, what its runner said; undefined in a server or a runner, which go by their own route. */
let runnerSaid: boolean | undefined;

/** Takes the runner's answer off `env` at a run's own process's start (run-child.ts), before a tool or a command of the
 *  run's can start: none of them sees it, and nothing set later changes it. Missing, the route
 *  rule answers, which is no there: that environment has no route. */
export function takeJevPayer(env: NodeJS.ProcessEnv = process.env): void {
  const said = env[SERVER_PAYS_JEV_ENV];
  runnerSaid = said === undefined ? undefined : said === "1";
  delete env[SERVER_PAYS_JEV_ENV];
}

/** Whether the server is known to pay for Jev: in a run's own process its runner's answer, else the operator's route
 *  through the gateway `env` itself names. Any other answer is no, since the run's own model key may pay: the gateway
 *  route; a gateway saved in Settings, which a server's environment lacks; OpenRouter's route, where a run with no
 *  decision node is handed no OpenRouter key and its web tools rank through the gateway on its own (decisions.ts
 *  decisionKeysFor); and TypeSafe's, whose key secrets.ts takes off the process's environment, so the server's reads
 *  can't see it. The marker is never read here: a server's or a runner's own is no answer. */
export const serverPaysJev = (env: NodeJS.ProcessEnv): boolean =>
  runnerSaid ?? (env.AGENTRUN_JEV_ROUTE === "operator_gateway" && !savedGatewayIn(env) && jevGatewayBase(env) !== undefined);

/** The providers a run's cap leaves out: this server's absorbed ones (absorbedProviders) less any name the run's own MCP
 *  servers book under (ownMcpChargers), and less Jev unless the server is known to pay for it (serverPaysJev): where the
 *  run's own model key pays, that key's owner is billed, so its decisions draw on the owner's cap. Absorbing
 *  applies only to chargers the platform assigns: an owner's server saved under an absorbed provider's name never takes
 *  its priced steps out of the owner's cap. Names match exactly, as AGENTRUN_ABSORBED_PROVIDERS writes them. */
export const platformAbsorbed = (env: NodeJS.ProcessEnv, own: ReadonlySet<string>): ReadonlySet<string> => {
  const paysJev = serverPaysJev(env);
  return new Set([...absorbedProviders(env)].filter((provider) => !own.has(provider) && (paysJev || !JEV_CHARGERS.has(provider))));
};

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
