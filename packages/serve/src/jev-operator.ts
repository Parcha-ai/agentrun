import { DecisionProviderError, type DecisionProvider } from "@parcha/agentrun-dsl";
import type { WebDecider } from "@parcha/agentrun-web";

/** One host-issued admission tag and the only decision that may settle under it. */
export type Ranking = { tag: string; decide: DecisionProvider["decide"] };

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

/** Only an explicitly bound host can provide this route. */
export const hostedJev = (env: NodeJS.ProcessEnv) => (env as Bound)[BOUND];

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
