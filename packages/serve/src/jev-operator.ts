import { AsyncLocalStorage } from "node:async_hooks";
import type { RunnerLedger } from "./runner/runner-ledger.js";
import { type DecisionProvider, DecisionProviderError } from "@parcha/agentrun-dsl";
import { JEV_PUBLISHED_PRICING, jevProvider } from "@parcha/agentrun-jev";
import { JEV_MODEL, jevWebDecider, type WebDecider } from "@parcha/agentrun-web";
import { FAUX_ENV } from "./model.js";
import { savedGatewayIn } from "./model-gateway.js";
import { gatewayBase } from "./provider.js";
import { jevCeilingError, jevOperatorLimit } from "./runner/jev-allowance.js";
import { savedIn } from "./secrets.js";

/** The path of TypeSafe's API on a model gateway (LiteLLM's pass-through): `<gateway>/typesafe/v1/systemone`. */
export const JEV_GATEWAY_PATH = "/typesafe";

/** The only model a hosted decision may name, on either account: no alias, since TypeSafe moves what one points at. */
export const HOSTED_JEV_MODELS: readonly string[] = Object.freeze([JEV_MODEL]);

/** Why decision provider `id`, whose `models` are the only ones it takes, refuses `model`. */
export const modelRefusal = (id: string, model: string, models: readonly string[]) =>
  `The decision provider ${id} does not answer with the model ${model}. Omit model or name ${models.join(" or ")}.`;

/** `provider` held to HOSTED_JEV_MODELS: any other model a request names is refused before anything is sent. */
export function hostedModelsOnly(provider: DecisionProvider): DecisionProvider {
  return {
    ...provider, capabilities: { ...provider.capabilities, models: [...HOSTED_JEV_MODELS] },
    async decide(request, ctx) {
      if (request.model !== undefined && !HOSTED_JEV_MODELS.includes(request.model)) {
        throw new DecisionProviderError("invalid_request", modelRefusal(provider.id, request.model, HOSTED_JEV_MODELS), { unsent: true });
      }
      return provider.decide(request, ctx);
    },
  };
}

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

/** Whether `response` is a model gateway's refusal of a key whose budget is spent: LiteLLM answers one with a 400 (or 429)
 *  whose body's error type is `budget_exceeded`, before any upstream call. Read from a clone: the body stays the SDK's. */
async function budgetSpent(response: Response): Promise<boolean> {
  if (response.status !== 400 && response.status !== 429) return false;
  const body = (await response.clone().json().catch(() => undefined)) as { error?: { type?: unknown } } | undefined;
  return body?.error?.type === "budget_exceeded";
}

/** Keep the gateway's budget refusal local to one decision, including any retry the SDK requests. */
export async function gatewayDecision<T>(fetcher: typeof fetch, message: string, ask: (send: typeof fetch) => Promise<T>): Promise<T> {
  let spent: number | undefined;
  const send: typeof fetch = async (input, init) => {
    if (spent !== undefined) throw new DecisionProviderError("payment_required", message, { status: spent });
    const response = await fetcher(input, { ...init, redirect: "error" });
    if (await budgetSpent(response)) spent = response.status;
    return response;
  };
  try {
    return await ask(send);
  } catch (error) {
    if (spent !== undefined) throw new DecisionProviderError("payment_required", message, { status: spent, attempts: 1, cause: error,
      ...(error instanceof DecisionProviderError && error.stateSent ? { stateSent: error.stateSent } : {}) });
    throw error;
  }
}

export const OPERATOR_KEY = "AGENTRUN_JEV_OPERATOR_KEY";

/** One host-issued admission tag and the only decision that may settle under it. */
export type Ranking = { tag: string; decide: DecisionProvider["decide"] };

// Only the host that won the tool admission can reuse its runner booking for this send.
export const ranking = new AsyncLocalStorage<Ranking & { admittedBy?: RunnerLedger }>();

/** The runner owns the transport. A child gets callable methods over its channel, never a key or a choice of destination.
 *  On run_gateway only the guard is operator-paid, so the child gets no general decision method on that account. */
export interface HostedJev {
  route: "operator_gateway" | "run_gateway" | "unavailable";
  base?: string;
  provider?: DecisionProvider;
  ranking?(): Promise<Ranking>;
  guard?: WebDecider["guard"];
  /** A verdict relayed by the runner already has a host usage record. */
  relayed?: true;
}

const BOUND = Symbol("operator Jev");
type Bound = { [BOUND]?: HostedJev };
export const hostDecisionCharger = (env: NodeJS.ProcessEnv) => (env as Bound)[BOUND]?.provider ? { hostDecisionCharger: "typesafe" } : {};

export function bindJev(env: NodeJS.ProcessEnv, binding: HostedJev | undefined): NodeJS.ProcessEnv {
  if (binding) Object.defineProperty(env, BOUND, { value: binding, enumerable: true, configurable: true });
  return env;
}

function allowedHostedGateway(base: string): boolean {
  const host = URL.parse(base)?.hostname.toLowerCase().replace(/\.+$/, "");
  return !!host && host !== "typesafe.ai" && !host.endsWith(".typesafe.ai") &&
    host !== "openrouter.ai" && !host.endsWith(".openrouter.ai") && !host.startsWith("openrouter.ai.");
}

/** Explicit selection is sticky, even on bad configuration. Only the startup base may receive the operator key. */
export function hostedJev(env: NodeJS.ProcessEnv, ownKey?: string): HostedJev | undefined {
  const bound = (env as Bound)[BOUND];
  if (bound) return bound;
  const route = env.AGENTRUN_JEV_ROUTE;
  if (route === undefined) return undefined;
  const base = savedGatewayIn(env) ? undefined : jevGatewayBase(env);
  if (!base || !allowedHostedGateway(base) || (route !== "operator_gateway" && route !== "run_gateway")) return { route: "unavailable" };
  const key = ownKey ?? (savedIn(env).has(OPERATOR_KEY) ? undefined : env[OPERATOR_KEY]);
  if (!key?.trim()) return route === "run_gateway" ? { route, base } : { route: "unavailable" };
  const transport = (send: typeof fetch) => jevProvider({
    provider: "typesafe", apiKey: key, baseURL: base, longContext: false, fetch: send,
  });
  const fetcher: typeof fetch = async (url, init) => {
    const send = env[FAUX_ENV] ? await import("./decisions.js").then(d => d.fauxFetch(env, d.FAUX_JEV_ENV)) : undefined;
    if (env[FAUX_ENV] && !send) throw new Error("No faux Jev transport configured.");
    return (send ?? fetch)(url, init);
  };
  // Zero also turns off operator calls made in process, outside an isolated run's reservation.
  const disabled = jevOperatorLimit(env) === 0;
  const shape = transport(fetcher);
  const provider = hostedModelsOnly({
    ...shape,
    async decide(request, ctx) {
      const { model = JEV_MODEL } = request;
      if (disabled) throw Object.assign(new DecisionProviderError("payment_required", jevCeilingError().message, { unsent: true }), { retryable: false });
      return gatewayDecision(fetcher, "The Jev operator account has no budget left at the model gateway.",
        send => transport(send).decide({ ...request, model }, ctx));
    },
  });
  const { decider } = jevWebDecider({ key, jevProvider: () => provider, price: JEV_PUBLISHED_PRICING });
  return {
    route, base, ...(route === "operator_gateway" ? { provider } : {}),
    async guard(url, status, text, { signal, deadlineMs, source }) {
      if (disabled) throw jevCeilingError();
      return decider.guard(url, status, text, { signal, deadlineMs, ...(source && { source }) });
    },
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
        const rebuilt = new DecisionProviderError(failure.code, failure.message, failure);
        if ("retryable" in failure && typeof failure.retryable === "boolean") {
          Object.assign(rebuilt, { retryable: failure.retryable });
        }
        throw rebuilt;
      }
      throw error;
    }
  } } });
}
