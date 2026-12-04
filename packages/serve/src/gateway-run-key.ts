// The run's own model key for a host tool that sends to the model gateway itself (fal-gateway.ts), as a model request does:
// a reader on the claim's tool environment, asked at each request, never the key. A symbol, so no spawn, no JSON and no
// list of the environment's names carries it, as Jev's run key (decisions.ts JEV_RUN_KEY) and the ChatGPT sign-in's reader
// are kept. claim-secrets.ts layGatewayRunKey lays it, only where the run's key was handed for the gateway at
// AGENT_MODEL_BASE_URL (run-model-key.ts runModelOrigin), so the key goes nowhere it was not handed for. A leaf module: it
// imports nothing, so the tool table and the claim's code share it without a cycle.

/** Where a claim's tool environment holds the run's own model key for a host tool on the model gateway. */
export const GATEWAY_RUN_KEY = Symbol.for("agentrun.gateway.run-key");

/** The run's own model key now, or undefined where it holds none (a run on the server's key before a message hands one). */
export type GatewayRunKeyReader = () => string | undefined;

/** `env` with `read`, the run's own model key for a host tool on the model gateway (GATEWAY_RUN_KEY). Enumerable, so a
 *  spread copy of the claim's environment (the CLI spec's tool environment) keeps it; a symbol, so nothing built from the
 *  environment's names does. */
export function withGatewayRunKey<E extends NodeJS.ProcessEnv>(env: E, read: GatewayRunKeyReader): E {
  Object.defineProperty(env, GATEWAY_RUN_KEY, { value: read, enumerable: true, configurable: true, writable: true });
  return env;
}

/** The run's own model key reader `env` holds for a host tool on the model gateway, if any. */
export const gatewayRunKeyOf = (env: NodeJS.ProcessEnv): GatewayRunKeyReader | undefined => {
  const read = (env as Record<symbol, unknown>)[GATEWAY_RUN_KEY];
  return typeof read === "function" ? (read as GatewayRunKeyReader) : undefined;
};
