// Who a model request's charge is made out to: the provider whose money it draws, the name a run's allowance for that
// provider is kept under (run-limits.ts). Behind a gateway the model's name does not say it: the same model can be served
// by OpenAI's API or an Azure deployment, each charging its own account. The gateway's response names the deployment
// that served it (LiteLLM's `x-litellm-model-api-base`, its host kept on the request's booking as `servedHost`), and that
// deployment's provider is the charge's. Where the response names none, the charge goes to the model's primary provider,
// marked a fallback, so a reader can tell a guess from a fact.
import { servedHostOf } from "@parcha/agentrun-kernel/host";
import { absorbedProviders } from "./absorbed.js";
import { MODEL_KEYS, MODEL_PROVIDER } from "./model.js";
import { OPENROUTER_BASE, type Provider } from "./provider.js";

/** The deployments a gateway can name, by the host of their api_base: an exact host, or a suffix after a label of the
 *  account's own (`<resource>.openai.azure.com`). The provider is the one a charge names and an allowance is kept under. */
const DEPLOYMENTS: readonly { host: string; suffix: boolean; provider: string }[] = Object.freeze([
  { host: ".openai.azure.com", suffix: true, provider: "azure" },
  { host: ".services.ai.azure.com", suffix: true, provider: "azure" },
  { host: "api.openai.com", suffix: false, provider: "openai" },
  { host: "api.anthropic.com", suffix: false, provider: "anthropic" },
]);

/** Every provider the deployment table names: each a name an allowance may be kept under (prices.ts budgetProviders). */
export const SERVED_PROVIDERS: readonly string[] = Object.freeze([...new Set(DEPLOYMENTS.map((row) => row.provider))]);

/** The provider of a deployment by its api_base's `host` (lowercase, as the model proxy's servedHostOf keeps it), else
 *  undefined: a host the table does not name is never guessed from what it looks like. */
export function servedProviderOfHost(host: string | undefined): string | undefined {
  if (!host) return undefined;
  return DEPLOYMENTS.find((row) => (row.suffix ? host.endsWith(row.host) && host.length > row.host.length : host === row.host))?.provider;
}

/** Who a model request is booked to on a server with environment `env`: the provider it was `admitted` against where the
 *  server absorbs that one (absorbed.ts), whatever deployment served it, since the server pays for it as admitted; else
 *  the provider of the deployment at `host` (servedProviderOfHost). */
export const servedProviderOn = (env: NodeJS.ProcessEnv) => (host: string, admitted?: string): string | undefined =>
  admitted !== undefined && absorbedProviders(env).has(admitted) ? admitted : servedProviderOfHost(host);

/** The provider of the deployment a gateway response's `headers` say served it, else undefined. */
export function servedProviderFrom(headers: Headers | Readonly<Record<string, string | undefined>> | undefined): { provider: string; fallback: false } | undefined {
  if (!headers) return undefined;
  const own = headers instanceof Headers ? headers : new Headers(Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const provider = servedProviderOfHost(servedHostOf(own));
  return provider === undefined ? undefined : { provider, fallback: false };
}

/** The vendor whose own ids a bare model id is in, by the families each vendor names its models with. */
const VENDOR_IDS: readonly { pattern: RegExp; vendor: string }[] = Object.freeze([
  { pattern: /^claude-/, vendor: "anthropic" },
  { pattern: /^(?:gpt-|chatgpt-|codex-|o\d)/, vendor: "openai" },
  { pattern: /^particle-/, vendor: "particle" },
]);

/** The providers this server sends a model to on their own key (`<provider>/<id>`, a direct route). */
const DIRECT = new Set(MODEL_KEYS.map((row) => row.id));

/** The provider a `model` request's money is first that of: a direct route's own provider (openai, anthropic, particle,
 *  openrouter); a gateway id's vendor (`agent-model/<vendor>/<id>`); else the vendor a bare id is named by. Undefined for a
 *  model no provider's money pays (a ChatGPT plan's, a Claude login's, a local or faux model) and for an id no vendor is
 *  known for. */
export function primaryModelProvider(model: string): string | undefined {
  const segments = model.split("/");
  if (segments.length > 1 && DIRECT.has(segments[0]!)) return segments[0];
  if (segments.length > 1 && segments[0] !== MODEL_PROVIDER) return undefined;
  const rest = segments[0] === MODEL_PROVIDER ? segments.slice(1) : segments;
  if (rest.length > 1) return rest.at(-2) || undefined;
  const id = rest[0] ?? "";
  return VENDOR_IDS.find((row) => row.pattern.test(id))?.vendor;
}

/** Who a request on `route` (provider.ts providerFor's, for the model `named` `provider/model-id`) is held against before
 *  it is sent: OpenRouter's account where the route sends it to OpenRouter, whatever vendor made the model (a run naming
 *  `openai/<id>` on OpenRouter's key alone); else the model's primary provider. None for a plan's route. */
export function routeChargedBy(route: Pick<Provider, "origin" | "billing">, named: string): string | undefined {
  if (route.billing === "plan") return undefined;
  return route.origin === OPENROUTER_BASE ? "openrouter" : primaryModelProvider(named);
}

/** Who a `model` request's charge is made out to: the provider of the deployment its gateway says served it (the host
 *  its booking keeps, `servedHost`), whatever the model's name says; else its primary provider (primaryModelProvider),
 *  `fallback` when the server did not send it there itself (behind a gateway, or a bare id). A direct route is its own
 *  provider's, no fallback; a model no provider's money pays is none's. */
export function modelChargedBy(model: string, servedHost: string | undefined): { provider: string | undefined; fallback: boolean } {
  const served = servedProviderOfHost(servedHost);
  if (served !== undefined) return { provider: served, fallback: false };
  const first = model.split("/")[0]!;
  if (model.includes("/") && first !== MODEL_PROVIDER) return { provider: primaryModelProvider(model), fallback: false };
  return { provider: primaryModelProvider(model), fallback: true };
}
