// OpenCode Go as the payer of a run on the opencode harness: a person's own subscription, its models, and the reader a
// claim's environment carries its key by. The run's model proxy reads the key at each request (provider.ts providerFor);
// OpenCode holds the proxy's address and its session key alone. What Go's requests carry and how its limits are read is
// the adapter's (harness-opencode/host/go.ts).
//
// Only a run on an OpenCode Go login its host supplies carries a reader (model-access.ts, runner/cli-run-spec.ts).
import type { PlanReader } from "./chatgpt-plan.js";

/** The provider a Go model is named under (`opencode-go/<model-id>`), as OpenCode names it. A run on a key of OpenCode's
 *  (OPENCODE_API_KEY, pi's) names its models so too: only a claim that carries a reader is on the plan. */
export const GO_PROVIDER = "opencode-go";
/** Who a run on the plan is billed by, so its requests are never read as the key's, nor priced at the key's rates. */
export const GO_LOGIN_PROVIDER = "opencode-go-login";
/** The provider a host names a person's plan by when it supplies the login (RunCreate `model_access`): the login's own
 *  word, never the harness's, which it is spelled like. */
export const GO_HOST_LOGIN = "opencode";
/** The harness that runs on it. */
export const GO_HARNESS = "opencode";
/** Go's inference base: its Responses API is under `/openai`, its usage endpoint beside that (goUsageUrl). */
export const GO_BASE = "https://opencode.ai/inference/go";
/** The model a run on Go takes when it names none. */
export const GO_DEFAULT_MODEL = "glm-5.3";

/** The Go models a run may name: the most input each takes and the most output it writes, in tokens, from OpenCode's
 *  model catalog (https://models.dev/api.json, `opencode-go`, read 2026-12-29). hy4-flash lists a window of 1,048,576 and
 *  an input limit of 983,040 under it: the input limit is the one a conversation meets. */
export const GO_MODELS: Readonly<Record<string, { readonly contextWindow: number; readonly maxOutputTokens: number }>> = Object.freeze({
  "glm-5.3": { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
  "kimi-k3.1-pro": { contextWindow: 1_048_576, maxOutputTokens: 1_048_576 },
  "kimi-k3.2-flash": { contextWindow: 1_048_576, maxOutputTokens: 1_048_576 },
  "step-5": { contextWindow: 1_000_000, maxOutputTokens: 65_536 },
  "hy4-flash": { contextWindow: 983_040, maxOutputTokens: 65_536 },
});

/** The most output one request asks for, whatever its model may write: what a gateway's model is held to as well
 *  (model.ts GATEWAY_OUTPUT_MOST), so one answer never takes a window's worth of the person's plan. */
const GO_OUTPUT_MOST = 64_000;

/** Whether `modelId` is a Go model a run may name. */
export const goServes = (modelId: string): boolean => Object.hasOwn(GO_MODELS, modelId);

/** `modelId`'s limits, as the adapter takes them; none for a model that is not listed. */
export function goLimits(modelId: string): { contextWindow?: number; maxOutputTokens?: number } {
  const limits = goServes(modelId) ? GO_MODELS[modelId]! : undefined;
  return limits ? { contextWindow: limits.contextWindow, maxOutputTokens: Math.min(limits.maxOutputTokens, GO_OUTPUT_MOST) } : {};
}

/** What a run reads of the person's plan: the key, asked at each request; what to do once Go answers 401 to one; and the
 *  words its turn ends in where Go refuses a request for the plan or the model (none: the adapter's own). The shape a
 *  host's ChatGPT login has (chatgpt-plan.ts PlanReader). `egress`: the jail OpenCode's network is held in, where it is.
 *  `testBaseUrl`: a test's Go, in GO_BASE's place. */
export type GoPlan = Pick<PlanReader, "token" | "refused"> & { readonly hostLogin?: Pick<NonNullable<PlanReader["hostLogin"]>, "testBaseUrl" | "egress"> & Partial<Pick<NonNullable<PlanReader["hostLogin"]>, "planRefused">> };

/** Where an environment object carries the reader: a symbol, so no spawn and no JSON of it carries it. */
const GO = Symbol.for("agentrun.opencode-go");
/** `env`'s Go reader, if it has one. */
export const goPlanOf = (env: NodeJS.ProcessEnv): GoPlan | undefined => (env as { [GO]?: GoPlan })[GO];
/** `env` carrying `plan` (none: as it is), in place: an enumerable symbol property, so an object spread of it keeps it. */
export function withGoPlan<E extends NodeJS.ProcessEnv>(env: E, plan: GoPlan | undefined): E {
  if (plan) Object.defineProperty(env, GO, { value: plan, enumerable: true, configurable: true, writable: true });
  return env;
}
