import { type DecisionProvider, DecisionProviderError } from "@parcha/agentrun-dsl";
import { JEV_PUBLISHED_PRICING, jevProvider } from "@parcha/agentrun-jev";
import { JEV_MODEL, jevWebDecider, type WebDecider } from "@parcha/agentrun-web";
import { FAUX_ENV } from "./model.js";
import { savedGatewayIn } from "./model-gateway.js";
import { gatewayBase } from "./provider.js";
import { savedIn } from "./secrets.js";

/** The path of TypeSafe's API on a model gateway (LiteLLM's pass-through): `<gateway>/typesafe/v1/systemone`. */
export const JEV_GATEWAY_PATH = "/typesafe";

/** Jev's base on the model gateway at AGENT_MODEL_BASE_URL: that gateway's base by the one rule a run's model key goes by
 *  (provider.ts gatewayBase: https, or http on loopback; no user, query or fragment; a trailing /v1 dropped, so
 *  `https://gw.example/v1` and `https://gw.example` are one gateway) with JEV_GATEWAY_PATH after it. Undefined where no
 *  gateway is named, where it is not one a key may go to, and on openrouter.ai, which serves no TypeSafe pass-through
 *  (Jev's OpenRouter route is its own). The run's own model key is bound to this gateway's origin (run-model-key.ts
 *  runModelOrigin), so on this route the key goes nowhere it was not handed for. */
export function jevGatewayBase(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.AGENT_MODEL_BASE_URL?.trim();
  if (!value) return undefined;
  try {
    const base = gatewayBase("AGENT_MODEL_BASE_URL", value);
    return new URL(base).hostname === "openrouter.ai" ? undefined : `${base}${JEV_GATEWAY_PATH}`;
  } catch {
    return undefined;
  }
}

export const OPERATOR_KEY = "AGENTRUN_JEV_OPERATOR_KEY";

/** The runner owns the transport. A child gets callable methods over its channel, never a key or a choice of destination.
 *  On run_gateway only the guard is operator-paid, so the child gets no general decision method on that account. */
export interface HostedJev {
  route: "operator_gateway" | "run_gateway" | "unavailable";
  base?: string;
  provider?: DecisionProvider;
  guard?: WebDecider["guard"];
}

const BOUND = Symbol("operator Jev");
type Bound = { [BOUND]?: HostedJev };

export function bindJev(env: NodeJS.ProcessEnv, binding: HostedJev | undefined): NodeJS.ProcessEnv {
  if (binding) Object.defineProperty(env, BOUND, { value: binding, enumerable: true, configurable: true });
  return env;
}

/** Explicit selection is sticky, even on bad configuration. Only the startup base may receive the operator key. */
export function hostedJev(env: NodeJS.ProcessEnv, ownKey?: string): HostedJev | undefined {
  const bound = (env as Bound)[BOUND];
  if (bound) return bound;
  const route = env.AGENTRUN_JEV_ROUTE;
  if (route === undefined) return undefined;
  const base = savedGatewayIn(env) ? undefined : jevGatewayBase(env);
  if (!base || new URL(base).hostname === "api.typesafe.ai" || (route !== "operator_gateway" && route !== "run_gateway")) return { route: "unavailable" };
  const key = ownKey ?? (savedIn(env).has(OPERATOR_KEY) ? undefined : env[OPERATOR_KEY]);
  if (!key?.trim()) return route === "run_gateway" ? { route, base } : { route: "unavailable" };
  const transport = jevProvider({
    provider: "typesafe", apiKey: key, baseURL: base, longContext: false,
    async fetch(url, init) {
      const send = env[FAUX_ENV] ? await import("./decisions.js").then(d => d.fauxFetch(env, d.FAUX_JEV_ENV)) : undefined;
      return (send ?? fetch)(url, { ...init, redirect: "error" });
    },
  });
  const provider: DecisionProvider = {
    ...transport,
    async decide(request, ctx) {
      if (request.model !== undefined && request.model !== JEV_MODEL) {
        throw new DecisionProviderError("invalid_request", `The Jev operator route serves only ${JEV_MODEL}. Omit model or name that version.`, { unsent: true });
      }
      return transport.decide({ ...request, model: JEV_MODEL }, ctx);
    },
  };
  const { decider } = jevWebDecider({ key, jevProvider: () => provider, price: JEV_PUBLISHED_PRICING });
  return {
    route, base, ...(route === "operator_gateway" ? { provider } : {}),
    guard: (url, status, text, { signal, deadlineMs }) => decider.guard(url, status, text, { signal, deadlineMs }),
  };
}

/** The run channel preserves error fields, but a provider failure on a different process loses its prototype. */
export function childJev(env: NodeJS.ProcessEnv, binding: HostedJev | undefined): NodeJS.ProcessEnv {
  const provider = binding?.provider;
  if (!binding || !provider) return bindJev(env, binding);
  return bindJev(env, { ...binding, provider: { ...provider, async decide(request, context) {
    try {
      return await provider.decide(request, context);
    } catch (error) {
      if (error instanceof Error && error.name === "DecisionProviderError") {
        const failure = error as DecisionProviderError;
        throw new DecisionProviderError(failure.code, failure.message, failure);
      }
      throw error;
    }
  } } });
}
