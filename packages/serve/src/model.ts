// Where a run's model comes from. An agentic revision names one as "provider/model-id", or names none and runs on this
// host's default (`AGENT_MODEL`). A workflow's model node names a tier, and the host maps it: fast to
// `AGENT_MODEL_FAST`, strong to `AGENT_MODEL_STRONG`, each falling back to the default. With `--faux` every model is the
// faux module's (no key, no network); with `AGENT_MODEL_BASE_URL` every model id goes to that one gateway, a Claude model
// on Anthropic's Messages API and any other on OpenAI's Responses API (gatewayWire); otherwise pi-ai's providers serve
// it, each with its keys from the server's secrets (PROVIDER_KEYS): the
// launcher hands the server every one, and a run's process those of its model's provider, never in an environment.
import { GATEWAY_KEPT, GATEWAY_OUTPUTS, GATEWAY_PRICE_IDS, gatewayToolsAs, isRouter, withLocalModels } from "./local-models.js";
import { pathToFileURL } from "node:url";
import type { ModelCost, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import type { Wire } from "@parcha/agentrun-kernel";
import type { ThinkingLevelMap } from "./port-models.js";
import type { InputIssue } from "./errors.js";
import { DEFAULT_HARNESS, HARNESS_CATALOG_VENDOR, HARNESS_MODEL_ENV, PLAN_HARNESSES } from "./harness.js";
import { builtinHarness, factsOf, HARNESS_MODULES_ENV, HARNESS_RECIPES_ENV, HARNESS_TABLE_ENV, type HarnessEntry, harnessIds, harnessOf } from "./harness-table.js";
import type { Revision } from "./agent-rows.js";
import { gatewayBase, modelGatewayBase, openRouterOnly, priceModelFor } from "./provider.js";
import { modelFormWhy } from "./model-form.js";
import { hostPriceOf, hostPricesOrThrow } from "./model-prices.js";
// Leaves, which the key rows below read as this module loads, in any import order (wires.ts, adapter-facts.ts).
import { ADAPTER_FACTS } from "./adapter-facts.js";
import { modelWire, routedId, WIRES, wireOf } from "./wires.js";
import { authContextOf } from "./secrets.js";
import { EXPIRED, PLAN_DEFAULT_MODEL, PLAN_ORIGIN, PLAN_PROVIDER, planOf, signedIn, SIGNED_OUT } from "./chatgpt-plan.js";
import { GO_PROVIDER, goPlanOf, goServes } from "./opencode-go.js";
import { LOGIN_DEFAULT_MODEL, onClaudeLogin } from "./claude-login.js";
import { OLLAMA_PROVIDER, ollamaBase, ollamaHostRefused, ollamaModels, ollamaProvider, ollamaRelisted, ollamaShown, ollamaToolsModel } from "./ollama-provider.js";

/** The child's environment names the faux module by absolute path. */
export const FAUX_ENV = "AGENTRUN_SERVE_FAUX";
/** The provider of a --faux start's model (chooseModel), which stands in for the run's and sends no key. */
export const FAUX_PROVIDER = "faux";
/** The Ollama tags among a run's models (`ollama/<tag>`): what providerModels resolves for it, one /api/show each. */
export const ollamaTagsOf = (refs: Iterable<ModelRef | undefined>): string[] => [...new Set([...refs].flatMap((ref) => (ref?.provider === OLLAMA_PROVIDER ? [ref.modelId] : [])))];
/** Whether the Ollama here is asked for its models under `env`: not under the faux model or a model gateway, which take
 *  every model. The one rule for listing (withOllamaModels), the host default (localDefault) and the server's refresh. */
export const asksOllama = (env: NodeJS.ProcessEnv): boolean => !env[FAUX_ENV] && !env.AGENT_MODEL_BASE_URL;
/** Every test hook's name starts so (AGENTRUN_SERVE_FAUX, AGENTRUN_SERVE_FAUX_WEB, ...), but the harness table's
 *  (harness-table.ts HARNESS_TABLE_ENV), which withoutFaux drops by name, as it drops the resolved harness modules list
 *  (HARNESS_MODULES_ENV) and recipes list (HARNESS_RECIPES_ENV). */
export const FAUX_PREFIX = "AGENTRUN_SERVE_FAUX";
/** `env` without a test hook's name or the resolved harness modules or recipes list: serve sets those from startServe's
 *  options alone, so a name the server's own environment holds (an operator's export, a leftover) never gives its runs
 *  fake answers, loads a module or runs a recipe. */
export const withoutFaux = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith(FAUX_PREFIX) && name !== HARNESS_TABLE_ENV && name !== HARNESS_MODULES_ENV && name !== HARNESS_RECIPES_ENV));
/** Under `--faux` only: a module whose default export is the fetch the Anthropic and OpenAI providers send through (the
 *  tests' fake upstream), in place of their APIs. With it they are registered beside the faux model, for a tool's own
 *  request to the provider the revision's model names (web_search's, hosted-search.ts); the run's turns stay faux. */
export const FAUX_UPSTREAM_ENV = "AGENTRUN_SERVE_FAUX_UPSTREAM";
/** The model the server's keys give a run that names none (hostModel at the run's launch, from every key the server
 *  holds), passed to its child as its effort is: behind a gateway the run holds the gateway's key alone, never the key
 *  that names its default (runs.ts). A model id, never a secret, so its name has no secret's segment: a harness's log keeps it (adapters.ts harnessLog). */
export const DEFAULT_MODEL_ENV = "AGENTRUN_SERVE_DEFAULT_MODEL";
export const MODEL_PROVIDER = "agent-model";
/** The thinking levels a revision or the host may name. Never off. */
export const THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const EFFORTS = THINKING_LEVELS;
export type Effort = ThinkingLevel;
export const TIERS = ["fast", "default", "strong"] as const;
export type Tier = (typeof TIERS)[number];
export const TIER_ENV: Record<Tier, string> = { fast: "AGENT_MODEL_FAST", default: "AGENT_MODEL", strong: "AGENT_MODEL_STRONG" };
/** The model `env` names for `tier` of its own (AGENT_MODEL_FAST, AGENT_MODEL_STRONG; AGENT_MODEL for the default), or
 *  undefined when it names none: a tier the host has no model of, whose request runs on the run's own model. */
export const tierModelOf = (env: NodeJS.ProcessEnv, tier: Tier): string | undefined => env[TIER_ENV[tier]] || undefined;
/** The default `env` names for `harness` of its own (HARNESS_MODEL_ENV), or undefined. */
export const harnessModelOf = (env: NodeJS.ProcessEnv, harness: string): string | undefined => (Object.hasOwn(HARNESS_MODEL_ENV, harness) ? env[HARNESS_MODEL_ENV[harness]!] : undefined) || undefined;
/** The model ids this host configures (each tier's and each harness's own), which go to a gateway as configured. */
export const configuredModels = (env: NodeJS.ProcessEnv): string[] => [...Object.values(TIER_ENV), ...Object.values(HARNESS_MODEL_ENV)].map((name) => env[name]).filter((id): id is string => Boolean(id));
/** The workflow node kinds that run on a model. */
export const MODEL_NODES = ["agent", "decide", "extract", "report"] as const;

/** The model providers whose key a person may save here (tool-keys.ts' `model` rows), in the order a default is taken
 *  from, each with the model a run gets on its key when neither its revision nor the host names one: the provider's
 *  capable everyday model, not its dearest (Claude Sonnet 5.5, $2 in and $10 out per million tokens, and GPT-6.1 Terra,
 *  $1 in and $5 out). `harnesses`: those that run on the key, pi on any model of it and the harnesses that talk to that
 *  provider's own API (OpenAI's: codex and opencode); OpenRouter's runs them all. `models`: a harness's own default on the
 *  key where it is not `model`. On OpenRouter:
 *  pi's is GPT-6.1 Terra on pi-ai's openrouter provider (/chat/completions, the key as a bearer token, as OpenRouter's docs
 *  name it; its Anthropic models go to /v1/messages with the key in x-api-key, which the docs do not), claude-agent's
 *  Claude Sonnet 5.5 and codex's and opencode's GPT-6.1 Terra, each through OpenRouter's own endpoint for the harness
 *  (adapters.ts). The row order is the order a default is taken in: a direct provider's key wins over OpenRouter's. */
export const MODEL_KEYS: readonly { id: string; label: string; field: string; model: string; harnesses: readonly string[]; byVendor?: Readonly<Record<string, string>> }[] = Object.freeze([
  { id: "anthropic", label: "Anthropic", field: "ANTHROPIC_API_KEY", model: "anthropic/claude-sonnet-5-5", harnesses: onVendor("anthropic") },
  { id: "openai", label: "OpenAI", field: "OPENAI_API_KEY", model: "openai/gpt-6.1-terra", harnesses: onVendor("openai") },
  // Particle's direct API is Chat Completions; the adapter harnesses need Messages or HTTP Responses.
  { id: "particle", label: "Particle", field: "PARTICLE_API_KEY", model: "particle/particle-1", harnesses: [DEFAULT_HARNESS] },
  // Google's Gemini API, xAI's Responses API and DeepSeek's Chat Completions: pi alone runs them on their own keys (no
  // adapter harness's wire is theirs).
  { id: "google", label: "Google Gemini", field: "GEMINI_API_KEY", model: "google/gemini-4-neon", harnesses: onVendor("google") },
  { id: "xai", label: "xAI", field: "XAI_API_KEY", model: "xai/grok-4.7", harnesses: onVendor("xai") },
  { id: "deepseek", label: "DeepSeek", field: "DEEPSEEK_API_KEY", model: "deepseek/deepseek-flash", harnesses: onVendor("deepseek") },
  // OpenRouter serves both wires: every harness runs on its key, an adapter harness on its wire's vendor's model there.
  { id: "openrouter", label: "OpenRouter", field: "OPENROUTER_API_KEY", model: "openrouter/openai/gpt-6.1-terra", harnesses: [DEFAULT_HARNESS, ...ADAPTER_FACTS.map((facts) => facts.id)], byVendor: { anthropic: "anthropic/claude-sonnet-5.5", openai: "openai/gpt-6.1-terra" } },
]);

/** pi, and the built-in adapter harnesses whose wire (their facts') runs `vendor`'s models: those that talk to its own API. */
function onVendor(vendor: string): readonly string[] {
  return [DEFAULT_HARNESS, ...ADAPTER_FACTS.filter((facts) => wireOf(facts.wire)?.vendor === vendor).map((facts) => facts.id)];
}

/** The harnesses `row`'s key runs on `env`'s server: its own (`harnesses`), then each harness this server lists beyond the
 *  built-in ones a row names (one its owner installs, Goose: harness-table.ts hidden, listed by harnessIds; one an owner's
 *  harness module adds) whose wire (its facts, factsOf) runs the row's vendor's models, or any, on OpenRouter's. One not
 *  installed here is never named, nor a module's harness that gives no facts, nor one billed to its own plan (Cursor: no
 *  model key of ours runs it). */
export function keyHarnesses(row: (typeof MODEL_KEYS)[number], env: NodeJS.ProcessEnv): readonly string[] {
  const added = harnessIds(env).filter((id) => {
    if (row.harnesses.includes(id)) return false;
    const builtin = builtinHarness(id);
    return builtin === undefined || builtin.hidden !== undefined;
  });
  return [...row.harnesses, ...added.filter((id) => {
    const facts = factsOf(env, id);
    return facts !== undefined && modelWire(facts.wire) && (row.id === "openrouter" || WIRES[facts.wire].vendor === row.id);
  })];
}

/** `row`'s default for `harness` on `env`: the one for its wire's vendor (`byVendor`, OpenRouter's), else the row's. */
const rowModel = (row: (typeof MODEL_KEYS)[number], harness: string, env: NodeJS.ProcessEnv): string => {
  const facts = factsOf(env, harness);
  const vendor = facts && wireOf(facts.wire)?.vendor;
  return (vendor ? row.byVendor?.[vendor] : undefined) ?? row.model;
};

/** What a person does when no model runs here: add a model provider's key in the console, or set one where AgentRun
 *  starts (MODEL_KEYS' fields), OpenRouter's named first, as its one key runs every harness. The order a default is
 *  taken in is MODEL_KEYS' own. */
export const ADD_A_KEY = `add a model key in Settings → Model keys, or set ${[...MODEL_KEYS].sort((a, b) => Number(b.id === "openrouter") - Number(a.id === "openrouter")).map((row) => row.field).join(", ").replace(/, ([^,]+)$/, " or $1")} where AgentRun starts.`;

/** Whether a ChatGPT sign-in here would give `harness` its model, where it wants a key now: `signed_out` (none yet) or
 *  `expired` (sign in again). None where it would not: a harness that needs a key whatever the plan (PLAN_HARNESSES), a
 *  server that cannot sign in (a runner, a faux model), one behind serve's gateway (its model is the gateway's), one
 *  signed in, or one whose first default the harness runs (its own, harnessModelOf, else AGENT_MODEL: settingsModel's
 *  order) is a key's model (hostModel keeps it signed in or not). */
export function planWouldRun(env: NodeJS.ProcessEnv, harness: string): "signed_out" | "expired" | undefined {
  const plan = planOf(env);
  if (!plan || env[FAUX_ENV] || env.AGENT_MODEL_BASE_URL || !PLAN_HARNESSES.includes(harness) || plan.state === "signed_in") return undefined;
  // The default the harness takes, in settingsModel's order: a ChatGPT model named first keeps the sign-in's offer.
  const first = [harnessModelOf(env, harness), env.AGENT_MODEL].find((named) => named && harnessRuns(env, named, harness));
  if (first && !first.startsWith(`${PLAN_PROVIDER}/`)) return undefined;
  return plan.state;
}

/** `reason`, `harness`'s want of a key for its default model, with what a ChatGPT sign-in here would do about it
 *  (planWouldRun), in words; as it was where the sign-in would not. */
export function withPlanWords(env: NodeJS.ProcessEnv, harness: string, reason: string): string {
  const state = planWouldRun(env, harness);
  if (!state) return reason;
  const words = state === "expired" ? "your ChatGPT sign-in expired: sign in again (Settings → Model keys)" : "or sign in with ChatGPT (Settings → Model keys) to run it on your ChatGPT plan";
  return `${reason.replace(/\.$/, "")}; ${words}.`;
}

/** What a person does for a model on the Ollama here, ahead of ADD_A_KEY where one would run `harness` (ollamaWouldRun). */
export const START_OLLAMA = "start Ollama and pull a model with tools, or ";
/** Whether a model of the Ollama here would give `harness` its model: this server asks one (asksOllama, at an OLLAMA_HOST
 *  it takes: its operator's, or the default address server.ts hands its own env and its runner's on one owner's own machine
 *  alone, ollamaHostOf), and `harness` runs its models (pi; an adapter runs its wire's vendor's alone). A shared server with
 *  no OLLAMA_HOST never asks the default, so an Ollama started there gives no run: its words name a key alone. */
export const ollamaWouldRun = (env: NodeJS.ProcessEnv, harness: string): boolean =>
  asksOllama(env) && Boolean(env.OLLAMA_HOST?.trim()) && !ollamaHostRefused(env) && harnessRuns(env, `${OLLAMA_PROVIDER}/any`, harness);

/** Whether `harness` runs the model `id` (its entry in the harness table: harness-table.ts): pi any; one on an adapter, its
 *  wire's vendor's model (or that vendor's on OpenRouter), or behind serve's gateway, on the wire it serves, any id. */
export const harnessRuns = (env: NodeJS.ProcessEnv, id: string, harness: string): boolean => harnessOf(env, harness)?.runs(env, id) ?? true;

/** Whether `harness` runs `id` only as the route's translation of another vendor's OpenRouter model onto Anthropic's
 *  Messages or OpenAI's Responses (wires.ts routedId): never a default the host shares with pi (AGENT_MODEL, a tier's),
 *  which would move a harness off its own vendor's default; a run names it, or the harness's own variable. */
const sharedDefaultOff = (env: NodeJS.ProcessEnv, id: string, harness: string): boolean => {
  // Behind serve's gateway no model is translated (provider.ts): its defaults are the gateway's, as before.
  if (env.AGENT_MODEL_BASE_URL || !id.startsWith("openrouter/")) return false;
  const wire = factsOf(env, harness)?.wire;
  return (wire === "anthropic-messages" || wire === "openai-responses") && routedId(wire, id);
};

/** The model a revision that names none runs on with `harness`, for `tier`: the tier's own variable, else the harness's
 *  own (harnessModelOf: AGENT_MODEL_CODEX, AGENT_MODEL_PI), else AGENT_MODEL,
 *  each only when `harness` runs it (harnessRuns; one it can't is skipped, never an error; the tier's and AGENT_MODEL
 *  never as another vendor's OpenRouter model the route translates: sharedDefaultOff), else that of the first of
 *  MODEL_KEYS whose key is here (a placeholder behind a base URL counts) and that `harness` runs on, else, in a run's
 *  process that holds none of those keys, the one the server's keys gave it (DEFAULT_MODEL_ENV), else, where `harness`
 *  runs it (pi, a harness on a wire the route translates it onto), the first model of the Ollama here that calls tools
 *  (localDefault). Undefined when none is: the harness has no default here. */
export function hostModel(env: NodeJS.ProcessEnv, tier: Tier = "default", harness?: string): string | undefined {
  return settingsModel(env, tier, harness) ?? localDefault(env, harness ?? DEFAULT_HARNESS);
}

/** hostModel's choice from this host's own settings (a tier variable, the harness's own, AGENT_MODEL, the plan, Claude Code's login, a key,
 *  the server's default): undefined where none names one, and only then is the Ollama here asked (localDefault). */
function settingsModel(env: NodeJS.ProcessEnv, tier: Tier, named: string | undefined): string | undefined {
  // No harness named is the host's own default (a workflow's nodes, the host's tiers, capabilities' models): it runs as
  // pi runs, but no harness's own variable applies to it, pi's included.
  const harness = named ?? DEFAULT_HARNESS;
  const own = named === undefined ? undefined : harnessModelOf(env, named);
  for (const id of [tier === "default" ? undefined : env[TIER_ENV[tier]], own, env.AGENT_MODEL]) if (id && harnessRuns(env, id, harness) && (id === own || !sharedDefaultOff(env, id, harness))) return id;
  // Signed in to a ChatGPT plan, codex and pi run on it by default: a key's model is then named (`openai/<id>`).
  if (PLAN_HARNESSES.includes(harness) && signedIn(env) && !env.AGENT_MODEL_BASE_URL) return `${PLAN_PROVIDER}/${planModel(env)}`;
  // On Claude Code's login on this machine, claude-agent runs Anthropic's model on it by default (provider.ts).
  if (onClaudeLogin(env, harness)) return LOGIN_DEFAULT_MODEL;
  const row = MODEL_KEYS.find((row) => env[row.field] && (row.harnesses.includes(harness) || keyHarnesses(row, env).includes(harness)));
  return row ? rowModel(row, harness, env) : env[DEFAULT_MODEL_ENV] || undefined;
}

/** The default with no key held: the first model of the Ollama here that calls tools (ollama-provider.ts
 *  ollamaToolsModel, from its last listing, which chooseModel asks for first), where `harness` runs it (harnessRuns, its
 *  entry's: pi any model, an adapter its wire's vendor's and the models the route translates onto its wire); none behind a gateway or under the faux model. A
 *  model that takes no tools is never a default: a run on it gets its tools as text, and text tools are unreliable on
 *  small models. */
function localDefault(env: NodeJS.ProcessEnv, harness: string): string | undefined {
  if (!asksOllama(env)) return undefined;
  const model = ollamaToolsModel(env);
  return model && harnessRuns(env, model, harness) ? model : undefined;
}
/** The plan's model a run that names none takes: GPT-6.1 Terra where the plan lists it, else the plan's first. */
const planModel = (env: NodeJS.ProcessEnv): string => {
  const models = planOf(env)?.models ?? [];
  return models.includes(PLAN_DEFAULT_MODEL) ? PLAN_DEFAULT_MODEL : (models[0] ?? PLAN_DEFAULT_MODEL);
};

/** A faux model id per tier: `faux-1`, or the id a tier's variable names. */
const fauxModel = (env: NodeJS.ProcessEnv, tier: Tier): string => (tier === "default" ? undefined : env[TIER_ENV[tier]]) || "faux-1";

/** `route_prefix`: the routing prefix this server puts before a gateway's model ids (MODEL_PROVIDER), which a reader takes off
 *  to show the gateway's own id; null with any other source. */
/** The values `models.source` takes here: a faux module, a gateway, each provider with its own key, or, with no key, a
 *  person's ChatGPT plan signed in here (chatgpt-plan.ts). */
export const MODEL_SOURCES = ["faux", "gateway", "providers", "chatgpt"] as const;
export type ModelSource = { source: (typeof MODEL_SOURCES)[number]; route_prefix: string | null } & Record<Tier, string | null>;

/** What capabilities say about models here: where they come from, and the model of each tier (`default` is also what a
 *  revision that names none runs on). */
export function modelSource(env: NodeJS.ProcessEnv): ModelSource {
  const each = (name: (tier: Tier) => string | null) => Object.fromEntries(TIERS.map((tier) => [tier, name(tier)])) as Record<Tier, string | null>;
  if (env[FAUX_ENV]) return { source: "faux", route_prefix: null, ...each((tier) => `${FAUX_PROVIDER}/${fauxModel(env, tier)}`) };
  if (env.AGENT_MODEL_BASE_URL) return { source: "gateway", route_prefix: MODEL_PROVIDER, ...each((tier) => (hostModel(env, tier) ? `${MODEL_PROVIDER}/${hostModel(env, tier)}` : null)) };
  if (signedIn(env) && !Object.values(PROVIDER_KEYS).flat().some((name) => env[name])) return { source: "chatgpt", route_prefix: null, ...each((tier) => hostModel(env, tier) ?? null) };
  return { source: "providers", route_prefix: null, ...each((tier) => hostModel(env, tier) ?? null) };
}

/** A workflow's nodes as the DSL's inspection lists them, each read from the document at its path: only what the
 *  workflow's structure makes a node, never data shaped like one (a node's `state` may hold an example node). */
export function workflowNodes(workflow: unknown, inspection: { nodes: readonly { path: string }[] }): Record<string, unknown>[] {
  const at = (path: string) => path.split("/").slice(1).reduce<unknown>((value, part) => (value as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")], workflow);
  return inspection.nodes.map(({ path }) => at(path) as Record<string, unknown>);
}

/** The tiers a workflow's model nodes name (`nodes` from workflowNodes); a node that names none is `default`. */
export function nodeTiers(nodes: readonly Record<string, unknown>[]): Tier[] {
  const tiers = new Set<Tier>();
  for (const node of nodes) {
    const model = (MODEL_NODES as readonly unknown[]).includes(node.node) || (node.node === "artifact" && ["markdown", "report"].includes(String(node.type)));
    if (model) tiers.add((TIERS as readonly unknown[]).includes(node.tier) ? (node.tier as Tier) : "default");
  }
  return TIERS.filter((tier) => tiers.has(tier));
}

/** A `{dot.path}` the DSL fills in from the state when the node runs. */
const TEMPLATE = /\{[a-zA-Z0-9_.$]+\}/;

/** `tiers` with those a workflow's `llm` calls name (`args.tier`, else default) added: an `llm` call completes on the
 *  model of its tier, as a model node does. A tier the state fills in when the call runs (`"{requestedTier}"`, or args
 *  filled in whole) may be any of the three, so it adds all three. */
export function llmTiers(nodes: readonly Record<string, unknown>[], tiers: readonly Tier[]): Tier[] {
  const all = new Set(tiers);
  for (const node of nodes) {
    if (node.node !== "call" || node.via !== "tool" || node.tool !== "llm") continue;
    const tier = typeof node.args === "string" ? node.args : (node.args as { tier?: unknown } | undefined)?.tier;
    if (typeof tier === "string" && TEMPLATE.test(tier)) TIERS.forEach((each) => all.add(each));
    else all.add((TIERS as readonly unknown[]).includes(tier) ? (tier as Tier) : "default");
  }
  return TIERS.filter((tier) => all.has(tier));
}

export type ModelRef = { provider: string; modelId: string };
/** What a run that cannot have its model here needs: a provider's key, or another model. */
export type ModelNeeds = "key" | "model";
/** A run's model as its start pinned it (`pinned`: what chooseModel chose then, runs-over-store StartDeps.modelOf), with
 *  the revision's own ref (`ref`, absent for the host's model): what the runner routes a claimed run on. */
export type PinnedModel = { readonly pinned: ModelRef; readonly ref?: string | undefined };
/** A model that can't run here, in the words of why: a key it needs, or another model (chooseModel). */
export class NoModelHere extends Error {}
type Choice = { model: ModelRef; namedProvider?: string } | { why: string; host: boolean; needs: ModelNeeds };

/**
 * The model a revision runs on here, or why it cannot: `ref` is an agentic revision's "provider/model-id", absent for
 * the host's model of `tier`. Through the gateway the ref goes whole, as a gateway such as OpenRouter names its models
 * `vendor/model` (with `AGENT_MODEL_GATEWAY_IDS=bare`, only the part after the provider), and `namedProvider` is that
 * provider, whose catalog entry prices the model. `host` says a setting of this host (a key, a default model) could
 * make it reachable; a model the revision names that pi-ai does not know is not. `needs`: what would: a provider's key
 * (none names a model, or the model's provider has no key here), or another model. `harness` picks the host's model
 * when `ref` is absent (hostModel). A PinnedModel is the pin itself, never chosen again (pinnedChoice).
 */
export async function chooseModel(env: NodeJS.ProcessEnv, ref: string | PinnedModel | undefined, tier: Tier = "default", harness?: string): Promise<Choice> {
  return choose(env, ref, tier, harness, false);
}

/** chooseModel, `relisted` once the Ollama here was listed again for the host's default (below): never a second time. */
async function choose(env: NodeJS.ProcessEnv, ref: string | PinnedModel | undefined, tier: Tier, asked: string | undefined, relisted: boolean): Promise<Choice> {
  if (typeof ref === "object") return pinnedChoice(env, ref, tier, asked);
  // `asked` undefined: the host's own default, which runs as pi runs (hostModel).
  const harness = asked ?? DEFAULT_HARNESS;
  if (env[FAUX_ENV]) return { model: { provider: FAUX_PROVIDER, modelId: fauxModel(env, tier) } };
  // A host whose own settings name no model reads its default from the Ollama here (hostModel's localDefault): its
  // listing first (ollamaModels: kept while fresh, asked now where none is, and a stale one asked again behind this
  // choice), so a tag it took is never the last listing's for good. A ref, a key, a default or a plan never waits on it.
  const local = ref === undefined && settingsModel(env, tier, asked) === undefined && asksOllama(env);
  if (local && !relisted) await ollamaModels(env);
  const named = ref ?? hostModel(env, tier, asked);
  // In a person's words (a first run from npx sees them): what to add and where. Operator detail is the README's.
  const none = tier === "default" ? "No model yet" : `No model yet for this workflow's ${tier} tier`;
  if (named?.startsWith(`${PLAN_PROVIDER}/`)) return planChoice(env, named.slice(PLAN_PROVIDER.length + 1));
  // On a person's OpenCode Go plan its models need no key: the run asks for the login's token at each request.
  if (goPlanOf(env) && named?.startsWith(`${GO_PROVIDER}/`) && goServes(named.slice(GO_PROVIDER.length + 1))) return { model: { provider: GO_PROVIDER, modelId: named.slice(GO_PROVIDER.length + 1) } };
  if (env.AGENT_MODEL_BASE_URL) {
    // A gateway its key may not go to (the one base rule, gatewayBase) runs no model, in its words: capabilities read it
    // not ready, a save warns, and a run is refused before its process starts, so the key is never handed to one.
    try {
      modelGatewayBase(env.AGENT_MODEL_BASE_URL);
    } catch (error) {
      return { why: (error as Error).message, host: true, needs: "key" };
    }
    if (!named) return { why: `${none}: name the gateway's model in AGENT_MODEL where AgentRun starts, or pick its models in Settings → Model keys → Use a model gateway.`, host: true, needs: "key" };
    // A revision's model, and a key's default (MODEL_KEYS: "provider/model"), go as the gateway takes its ids (bare: the
    // part after the provider), that provider pricing them; the host's own AGENT_MODEL, tier or harness id goes as configured.
    // A name equal to one of the host's configured ids (the picker lists them: model-form.ts pickerCandidates) is that
    // host id whoever names it, so a revision that picks it is sent what the host configured, never a cut of it.
    const configured = configuredModels(env).includes(named);
    const id = ref ?? (configured ? undefined : named);
    const slash = id?.indexOf("/") ?? -1;
    // The gateway's route prefix (`agent-model/<id>`, MODEL_PROVIDER, as capabilities and the picker name its models) is
    // AgentRun's, never part of the gateway's id: the id after it goes as the gateway names it, a namespaced one
    // (fireworks/kimi-k3) whole, whether the gateway takes ids bare or whole. Sent with the prefix, a gateway that takes
    // ids whole refuses every such model ("Invalid model name passed in model=agent-model/…").
    const routed = !configured && id !== undefined && id.startsWith(`${MODEL_PROVIDER}/`) && id.length > MODEL_PROVIDER.length + 1;
    const sent = routed ? id.slice(MODEL_PROVIDER.length + 1) : id && !configured && env.AGENT_MODEL_GATEWAY_IDS === "bare" ? id.slice(slash + 1) : named;
    // The route prefix names no vendor either: the model's wire and price are read from its id (gatewayWire,
    // catalogPrice), as AGENT_MODEL's, so a Claude model behind it goes on Messages.
    const vendor = id && slash > 0 ? id.slice(0, slash) : undefined;
    return { model: { provider: MODEL_PROVIDER, modelId: sent }, ...(vendor && vendor !== MODEL_PROVIDER ? { namedProvider: vendor } : {}) };
  }
  if (!named) return { why: withPlanWords(env, harness, `${none}: ${ollamaWouldRun(env, harness) ? START_OLLAMA : ""}${ADD_A_KEY}`), host: true, needs: "key" };
  const slash = named.indexOf("/");
  if (slash < 1) return { why: modelFormWhy(env, harness, named, ref === undefined), host: ref === undefined, needs: "model" };
  const [provider, modelId] = [named.slice(0, slash), named.slice(slash + 1)];
  const models = await providerModels(env, { ollama: provider === OLLAMA_PROVIDER ? [modelId] : [] });
  const model = models.getModel(provider, modelId);
  // The host's Ollama default no longer answers (removed, or that Ollama restarted without it) past its listing's TTL:
  // that listing is dropped and asked again now, and the default chosen once more from it (the next model that calls
  // tools, else the no-model words). Once: a tag the fresh listing still names and /api/show refuses is said as it is.
  if (!model && local && !relisted) {
    await ollamaRelisted(env);
    return choose(env, ref, tier, asked, true);
  }
  if (!model) return { why: modelFormWhy(env, harness, named, ref === undefined), host: ref === undefined, needs: "model" };
  // A gateway ANTHROPIC_BASE_URL names that a key may not go to (gatewayBase): no Anthropic model runs, by its words.
  const refused = provider === "anthropic" ? anthropicRefusal(models) : undefined;
  if (refused) return { why: refused, host: true, needs: "key" };
  if (!(await models.getAuth(model))) {
    const row = MODEL_KEYS.find((r) => r.id === provider);
    const field = row?.field ?? models.getProvider(provider)?.auth.apiKey?.name ?? "its API key";
    return { why: `No ${row?.label ?? provider} key here for ${named}: ${row ? `add one in Settings → Model keys, or set ${field}` : `set ${field}`} where AgentRun starts.`, host: true, needs: "key" };
  }
  return { model: { provider, modelId } };
}

/** A model of the ChatGPT plan (`chatgpt/<model-id>`): runs where the plan is signed in and lists it, else why not, in
 *  words. Its token is never read here: a run asks for it at each request. */
function planChoice(env: NodeJS.ProcessEnv, modelId: string): Choice {
  const plan = planOf(env);
  if (plan?.state === "expired") return { why: EXPIRED, host: true, needs: "key" };
  if (plan?.state !== "signed_in") return { why: SIGNED_OUT, host: true, needs: "key" };
  if (!plan.models.includes(modelId)) return { why: `The ChatGPT plan signed in here has no model ${modelId}: pick one of ${plan.models.map((id) => `${PLAN_PROVIDER}/${id}`).join(", ")}.`, host: false, needs: "model" };
  return { model: { provider: PLAN_PROVIDER, modelId } };
}

/** The choice of a run whose start pinned its model: the pin itself, never chosen again. A gateway's pin (MODEL_PROVIDER)
 *  is the id the gateway was sent then, which no ref chooses back (joined to its provider it names no gateway model, and
 *  bare ids would cut it again), so it goes exactly as pinned, priced as main prices it (its namedProvider) while the
 *  revision's ref still chooses that id here. Any other pin is its own provider/model-id. */
async function pinnedChoice(env: NodeJS.ProcessEnv, { pinned, ref }: PinnedModel, tier: Tier, harness: string | undefined): Promise<Choice> {
  if (pinned.provider !== MODEL_PROVIDER || env[FAUX_ENV]) return chooseModel(env, `${pinned.provider}/${pinned.modelId}`, tier, harness);
  if (!env.AGENT_MODEL_BASE_URL) return { why: "This run started on the model gateway, and AGENT_MODEL_BASE_URL names none here.", host: true, needs: "key" };
  // The one base rule (gatewayBase) holds for a pinned run as for any: its key never goes to a gateway it may not.
  try {
    modelGatewayBase(env.AGENT_MODEL_BASE_URL);
  } catch (error) {
    return { why: (error as Error).message, host: true, needs: "key" };
  }
  const now = await chooseModel(env, ref, tier, harness);
  return "model" in now && now.model.provider === MODEL_PROVIDER && now.model.modelId === pinned.modelId ? now : { model: pinned };
}

/**
 * The keys each of pi-ai's providers reads, by its id: pi-ai's own table (env-api-keys' findEnvKeys), and Amazon
 * Bedrock's AWS keys, which that table leaves out as ambient. Every one is on the launcher's list (secrets.ts'
 * SECRET_NAMES), so the server holds it and no environment does, and a run's process is handed a provider's keys over
 * its pipe only when a model it runs is that provider's (runs.ts' secretsFor), as its model's provider reads them from
 * the run's auth context. The custody test checks this against the pi-ai installed, so one that reads another key fails
 * there.
 */
export const PROVIDER_KEYS: Readonly<Record<string, readonly string[]>> = {
  "amazon-bedrock": ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"],
  "ant-ling": ["ANT_LING_API_KEY"],
  anthropic: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  azure: ["AZURE_OPENAI_API_KEY"],
  baseten: ["BASETEN_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  "cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY"],
  "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  google: ["GEMINI_API_KEY"],
  "google-vertex": ["GOOGLE_CLOUD_API_KEY"],
  groq: ["GROQ_API_KEY"],
  huggingface: ["HF_TOKEN"],
  "kimi-coding": ["KIMI_API_KEY"],
  meta: ["META_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  "minimax-cn": ["MINIMAX_CN_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  moonshotai: ["MOONSHOT_API_KEY"],
  "moonshotai-cn": ["MOONSHOT_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  "opencode-go": ["OPENCODE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  particle: ["PARTICLE_API_KEY"],
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  "qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-individual-cn": ["QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  radius: ["RADIUS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  typesafe: ["TYPESAFE_API_KEY"],
  "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
  xai: ["XAI_API_KEY"],
  xiaomi: ["XIAOMI_API_KEY"],
  "xiaomi-token-plan-ams": ["XIAOMI_TOKEN_PLAN_AMS_API_KEY"],
  "xiaomi-token-plan-cn": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
  "xiaomi-token-plan-sgp": ["XIAOMI_TOKEN_PLAN_SGP_API_KEY"],
  zai: ["ZAI_API_KEY"],
  "zai-coding-cn": ["ZAI_CODING_CN_API_KEY"],
};

/** The keys pi-ai reads at a request, from the request's `env` option (else the process's environment), past the auth
 *  context: Bedrock's, whose request builds its AWS credentials itself. */
const REQUEST_KEYS = PROVIDER_KEYS["amazon-bedrock"]!;

/** The gateway's key (AGENT_MODEL_BASE_URL's), which its every model is reached on. */
export const GATEWAY_KEY_ENV = "AGENT_MODEL_API_KEY";

/** The model keys a pi run takes, by the models chooseModel picks for it: the keys of each one's provider (PROVIDER_KEYS),
 *  the default tier's from `ref` (an agentic revision's own) else the host's default, each other tier's from `tierRefs`
 *  (a revision's model_tiers, as runModels takes them) else the host's model of that tier; through a gateway
 *  (`AGENT_MODEL_BASE_URL`), where every model is the gateway's, its key alone. Asked as chooseModel is, faux or not, so a
 *  run on the faux model is handed what a run on its model would be. */
export function modelKeys(env: NodeJS.ProcessEnv, ref: string | undefined, tiers: readonly Tier[] = ["default"], tierRefs: Readonly<Partial<Record<Tier, string>>> = {}, harness?: string): string[] {
  if (env.AGENT_MODEL_BASE_URL) return [GATEWAY_KEY_ENV];
  const named = tiers.map((tier) => (tier === "default" ? ref : tierRefs[tier]) ?? hostModel(env, tier, harness));
  const providers = named.flatMap((name) => (name && name.indexOf("/") > 0 ? [name.slice(0, name.indexOf("/"))] : []));
  return [...new Set(providers.flatMap((provider) => PROVIDER_KEYS[provider] ?? []))];
}

/** `value` as a thinking level (THINKING_LEVELS, exactly), else undefined: a revision's `thinking` or the host's
 *  `AGENT_THINKING` that names none is no level. A run's effort is its own, else these (runs-over-store.ts prepareLaunch). */
export function thinkingLevel(value: unknown): ThinkingLevel | undefined {
  return (THINKING_LEVELS as readonly unknown[]).includes(value) ? (value as ThinkingLevel) : undefined;
}

/** The helpers a faux module's reply gets, so it needs no import of its own. */
export type FauxHelpers = {
  /** Aborted when the turn is stopped: a slow reply resolves with `message("", { stopReason: "aborted" })`. */
  signal?: AbortSignal;
  /** The model the request names (`faux-1`, or the id a tier's variable names). */
  model?: string;
  message: typeof import("@earendil-works/pi-ai").fauxAssistantMessage;
  text: typeof import("@earendil-works/pi-ai").fauxText;
  thinking: typeof import("@earendil-works/pi-ai").fauxThinking;
  toolCall: typeof import("@earendil-works/pi-ai").fauxToolCall;
};

/** The models for a run, and its model of each tier it uses and of no other: an agentic revision's `ref` (or the
 *  default) is its `default` (a claimed run's: its pin, chooseModel), and a workflow's tiers are the ones its nodes name.
 *  The faux module's replies, the gateway in the environment, or pi-ai's providers. `unpriced`: the ids of its models
 *  serve has no price for (a gateway model the catalog does not list, with no price set; an OpenRouter router), which a
 *  cap cannot be kept on.
 *  `tierRefs`: a model named for another tier (a subagent's model_tiers), chosen for it in place of the host's. */
export async function runModels(env: NodeJS.ProcessEnv, ref: string | PinnedModel | undefined, tiers: readonly Tier[] = ["default"], harness?: string, tierRefs: Readonly<Partial<Record<Tier, string>>> = {}) {
  const ai = await import("@earendil-works/pi-ai");
  const { createModels, createProvider } = await import("@earendil-works/pi-ai/models");
  const faux = env[FAUX_ENV];
  const byTier = new Map<Tier, ModelRef>();
  const namedBy = new Map<Tier, string>();
  for (const tier of new Set(tiers)) {
    const chosen = await chooseModel(env, tier === "default" ? ref : tierRefs[tier], tier, harness);
    if ("why" in chosen) throw new NoModelHere(chosen.why);
    byTier.set(tier, chosen.model);
    if (chosen.namedProvider) namedBy.set(tier, chosen.namedProvider);
  }
  const model = byTier.get("default");
  if (!faux && !env.AGENT_MODEL_BASE_URL) {
    // Each provider's key from `env`, which holds this process's secrets, never from process.env (secrets.ts); Anthropic's
    // at ANTHROPIC_BASE_URL when set (providerModels). pi-ai's providers price their own models, but for OpenRouter's
    // routers, whose catalog zeros are no price (routersOf).
    return { models: withRequestKeys(await providerModels(env, { ollama: ollamaTagsOf(byTier.values()) }), env), model, byTier, unpriced: routersOf(byTier.values()) };
  }
  const ids = [...new Set([...byTier.values()].map((m) => m.modelId))];
  const models = createModels({ authContext: authContextOf(env) });
  const unpriced = new Set<string>();
  if (!ids.length) return { models, model, byTier, unpriced };
  if (faux) {
    type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
    const mod = (await import(pathToFileURL(faux).href)) as { default?: unknown; cost?: Tokens | "unknown"; contextWindow?: number; maxTokens?: number; tokenSize?: { min: number; max: number }; usage?: (context: unknown, usage: Tokens, options?: { maxTokens?: number }) => Tokens };
    const price = typeof mod.cost === "object" ? mod.cost : undefined;
    if (typeof mod.default !== "function") throw new Error(`the faux module ${faux} has no default export function`);
    // A faux model with no price ("unknown"), as a provider that does not price it: unpriced, so the runner's route books
    // its requests at no known price (null), never at the placeholder cost's $0 (model-route.ts routeOf).
    if (mod.cost === "unknown") for (const id of ids) unpriced.add(id);
    const reply = mod.default as (context: unknown, helpers: FauxHelpers) => unknown;
    const helpers: FauxHelpers = { message: ai.fauxAssistantMessage, text: ai.fauxText, thinking: ai.fauxThinking, toolCall: ai.fauxToolCall };
    // `contextWindow` sizes the faux model's window, so a test can make a run long enough to compact; `maxTokens` its
    // output ceiling, so a test can price a request's whole output allowance as a real model's (64,000 on Sonnet 4.5),
    // or run one whose ceiling bounds nothing (cap.ts noCeiling). `tokenSize` the tokens of each piece its replies stream in,
    // so a test can stream a reply of many megabytes in a few pieces.
    const core = ai.createFauxCore({ ...(mod.tokenSize ? { tokenSize: mod.tokenSize } : {}), models: ids.map((id) => ({ id, ...(price ? { cost: price } : {}), ...(typeof mod.contextWindow === "number" ? { contextWindow: mod.contextWindow } : {}), ...(typeof mod.maxTokens === "number" ? { maxTokens: mod.maxTokens } : {}) })) as [{ id: string }, ...{ id: string }[]] });
    const step = (async (context: unknown, options?: { signal?: AbortSignal }, _state?: unknown, model?: { id?: string }) => reply(context, { ...helpers, ...(options?.signal ? { signal: options.signal } : {}), ...(model?.id ? { model: model.id } : {}) })) as unknown as Parameters<typeof core.setResponses>[0][number];
    core.setResponses(Array.from({ length: 10_000 }, () => step));
    // `cost` (USD per million tokens) prices the faux model's usage, which the faux core leaves at $0, so a run's
    // estimate and its cap can be tested; "unknown" leaves its usage with no cost, as a provider that does not price it.
    const priced: typeof core.stream = (model, context, options) => {
      const inner = core.stream(model, context, options);
      if (!mod.cost) return inner;
      const outer = ai.createAssistantMessageEventStream();
      void (async () => {
        let last: Parameters<typeof outer.end>[0];
        for await (const event of inner) {
          const message = event.type === "done" ? event.message : event.type === "error" ? event.error : undefined;
          if (message) {
            // `usage` (a faux module's own) reports the reply's tokens as a provider would, a cache's reads and writes among
            // them, in place of the faux core's estimate, so a test can price a run that reads the cache; given the request's
            // stream options, so a reply can spend the whole output limit its request was sent with.
            if (typeof mod.usage === "function") {
              const tokens = mod.usage(context, message.usage, options);
              message.usage = { ...message.usage, ...tokens, totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite };
            }
            if (price) message.usage.cost = ai.calculateCost(model, message.usage);
            else delete (message.usage as { cost?: unknown }).cost;
            last = message;
          }
          outer.push(event);
        }
        outer.end(last ?? (await inner.result()));
      })();
      return outer;
    };
    models.setProvider(createProvider({
      id: core.provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream: priced, streamSimple: priced, fetchDeferred: core.fetchDeferred, cancelDeferred: core.cancelDeferred },
    }));
    if (env[FAUX_UPSTREAM_ENV]) {
      const send = ((await import(pathToFileURL(env[FAUX_UPSTREAM_ENV]).href)) as { default: typeof fetch }).default;
      const [{ anthropicProvider }, { openaiProvider }] = await Promise.all([import("@earendil-works/pi-ai/providers/anthropic"), import("@earendil-works/pi-ai/providers/openai")]);
      for (const provider of [anthropicProvider(), openaiProvider()] as Provider[]) {
        const via = <F extends (model: never, context: never, options?: { fetch?: typeof fetch }) => unknown>(stream: F) => ((model: never, context: never, options?: object) => stream(model, context, { ...options, fetch: send })) as F;
        models.setProvider(Object.assign(Object.create(provider) as Provider, { stream: via(provider.stream.bind(provider)), streamSimple: via(provider.streamSimple.bind(provider)) }));
      }
    }
    return { models, model, byTier, unpriced };
  }
  // One base rule for every harness (provider.ts' gatewayBase): one trailing /v1 off, then the API under <base>/v1, so
  // <gw>/api and <gw>/api/v1 both reach <gw>/api/v1/responses and <gw>/api/v1/messages, as OpenRouter serves them. pi-ai's
  // Responses client takes the base with its /v1, its Messages client adds /v1/messages itself.
  const base = modelGatewayBase(env.AGENT_MODEL_BASE_URL!);
  const baseUrl = `${base}/v1`;
  const [{ openAIResponsesApi }, { anthropicMessagesApi }] = await Promise.all([import("@earendil-works/pi-ai/api/openai-responses.lazy"), import("@earendil-works/pi-ai/api/anthropic-messages.lazy")]);
  const catalog = await catalogPrices();
  const namedOf = new Map([...byTier].map(([tier, model]) => [model.modelId, namedBy.get(tier)]));
  const wireOf = (id: string): Wire => gatewayWire(catalog, id, namedOf.get(id));
  const priced = await gatewayPrices(env, byTier, namedBy, catalog);
  const priceOf = (id: string): ModelCost => {
    const cost = priced.get(id);
    if (cost) return cost;
    // No price: a placeholder pi-ai's model needs, which nothing books as known (unpricedApi; adapters.ts priceOf).
    unpriced.add(id);
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  };
  // Whether the host's gateway bills an answer's uncached input as cache writes (GATEWAY_CACHE_WRITES_ENV): its Responses
  // models then say so, and each answer on them is priced as it bills it (gatewayBilledCost).
  const writesUncached = env[GATEWAY_CACHE_WRITES_ENV]?.trim() === "uncached";
  // `models` is priced first, which fills `unpriced`, and `api` is chosen by it. Each model on its wire (gatewayWire), and
  // the provider's client per wire, which pi-ai picks by the model's `api`.
  const gatewayModels = ids.map((id) => {
    const cost = priceOf(id);
    // The effort each thinking level asks for, as the catalog says of the model (catalogThinking): sol's off sends none,
    // and so does a model the catalog does not list.
    const thinking = catalogThinking(catalog, id, namedOf.get(id));
    // Its window (catalogWindow): pi sizes each request's output from it, so a stand-in smaller than the model's own leaves
    // a long input almost nothing to answer in. Particle and GPT-6.1 through GPT-6.3 take their catalog windows under their price
    // tier; 128k else.
    const window = catalogWindow(catalog, id, namedOf.get(id)) ?? GATEWAY_WINDOW;
    // Its output ceiling (gatewayOutputCeiling): what pi asks each request for and what the cap holds it at, at most.
    const shared = { id, name: id, provider: MODEL_PROVIDER, reasoning: true, input: ["text", "image"] as ("text" | "image")[], cost, contextWindow: window, maxTokens: gatewayOutputCeiling(catalog, id, namedOf.get(id)), ...(thinking ? { thinkingLevelMap: thinking } : {}), ...(gatewayToolsAs(id) === "text" ? { toolsAs: "text" as const } : {}) };
    return wireOf(id) === "anthropic-messages" ? { ...shared, api: "anthropic-messages", baseUrl: base, ...(catalogAdaptive(catalog, id) ? { compat: { forceAdaptiveThinking: true } } : {}) } : { ...shared, api: "openai-responses", baseUrl, compat: { supportsDeveloperRole: false }, ...(writesUncached ? { [WRITES_UNCACHED]: true } : {}) };
  });
  const each = <A extends ProviderStreams>(api: A): A => (unpriced.size ? unpricedApi(api, unpriced, ai) : api);
  models.setProvider(createProvider({
    id: MODEL_PROVIDER,
    baseUrl,
    auth: { apiKey: { name: GATEWAY_KEY_ENV, resolve: async () => ({ auth: { apiKey: env[GATEWAY_KEY_ENV] || "none" }, source: GATEWAY_KEY_ENV }) } },
    models: gatewayModels,
    api: { "openai-responses": each(gatewayBilledApi(openAIResponsesApi(), ai)), "anthropic-messages": each(anthropicMessagesApi()) },
  } as never));
  return { models, model, byTier, unpriced };
}

/**
 * The wire a gateway model (`id`, as the gateway is sent it; `named`, the provider a revision's ref named) goes on: a
 * Claude model on Anthropic's Messages API, any other on OpenAI's Responses API. The one fact is the model's vendor, read
 * from the id serve already has: the provider segment before the model's own id (`anthropic/claude-sonnet-5.5`, a ref's
 * named provider when ids go bare), else, where the id names none (`claude-opus-5-5`), Anthropic's provider in pi-ai's
 * catalog listing it in either version form (catalogPrices). Why: the Responses API has no cache_control, so through a
 * gateway's bridge from it to Anthropic a Claude model reads no prompt cache (the same 12.5k-token prompt sent twice read 0
 * cached tokens), where on Messages pi-ai marks the system prompt, the last tool and the last user block, and the second
 * read is cached. Every gateway serve ships for serves Messages beside Responses under the same base: LiteLLM's proxy, and
 * OpenRouter (`<base>/v1/messages`, as pi-ai's own OpenRouter entries for Claude send).
 */
export function gatewayWire(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): Wire {
  const segments = id.split("/");
  const own = segments.at(-1)!;
  const vendor = segments.length > 1 ? segments.at(-2) : named;
  if (vendor !== undefined) return vendor === "anthropic" ? "anthropic-messages" : "openai-responses";
  const anthropic = [own, ...flippedForms(own)].some((form) => (catalog.get(form) ?? []).some((entry) => entry.provider === "anthropic"));
  return anthropic ? "anthropic-messages" : "openai-responses";
}

/** The gateway's own model (AGENT_MODEL) where it is a Claude model the gateway takes on Anthropic's Messages API
 *  (gatewayWire): claude-agent's default behind serve's gateway when no key of its own names one (provider.ts modelOn),
 *  sent as configured and spent on the gateway's key (a run's own, where the server holds none: run-model-key.ts), as
 *  pi's and codex's are. Undefined with no gateway, a gateway its key may not go to (gatewayBase), the faux model, no
 *  AGENT_MODEL, or one that is not Claude's. */
export async function gatewayClaudeModel(env: NodeJS.ProcessEnv): Promise<ModelRef | undefined> {
  const id = env.AGENT_MODEL;
  if (!env.AGENT_MODEL_BASE_URL || !id || env[FAUX_ENV]) return undefined;
  try {
    modelGatewayBase(env.AGENT_MODEL_BASE_URL);
  } catch {
    return undefined;
  }
  return gatewayWire(await catalogPrices(), id, undefined) === "anthropic-messages" ? { provider: MODEL_PROVIDER, modelId: id } : undefined;
}

/** The price set for `id` as a harness's own model (`AGENT_MODEL_CODEX_PRICE` where AGENT_MODEL_CODEX is `id`, `AGENT_MODEL_PI_PRICE` where AGENT_MODEL_PI is), or undefined. */
const harnessPrice = (env: NodeJS.ProcessEnv, id: string): string | undefined => Object.values(HARNESS_MODEL_ENV).map((name) => (env[name] === id ? env[`${name}_PRICE`] : undefined)).find(Boolean);

/** Whether `configured` (a variable's value: AGENT_MODEL, AGENT_MODEL_FAST) names the gateway model `id`, the route prefix
 *  (`agent-model/`) off either. The model the variable names, and no other. */
const namesModel = (configured: string | undefined, id: string): boolean => {
  const bare = (name: string) => (name.startsWith(`${MODEL_PROVIDER}/`) ? name.slice(MODEL_PROVIDER.length + 1) : name);
  return configured !== undefined && configured !== "" && bare(configured) === bare(id);
};

/** The price of each gateway model of `byTier` (its tiers' models, `namedBy` the provider a ref named), in USD per million
 *  input, output, cache-read and cache-write tokens. A price the host sets for the model itself wins: a harness's own
 *  model's (`AGENT_MODEL_CODEX_PRICE`, HARNESS_MODEL_ENV), a tier's (`AGENT_MODEL_FAST_PRICE`, `AGENT_MODEL_STRONG_PRICE`)
 *  and the default's (`AGENT_MODEL_PRICE`), each for the model its variable names. Then the host's map of model id to
 *  price (`AGENT_MODEL_PRICES`, model-prices.ts hostPriceOf), the id as the run carries it and no other. Then those same
 *  single prices for any other model, as they always applied (a tier's own price goes with its model, else the default's;
 *  a model two tiers share takes the default's). With none set, pi-ai's catalog prices it (catalogPrice), from a metered
 *  entry alone: a $0 one (a plan's, a free tier's) never prices it (#2339). Without the map this is the order it always
 *  was. An id with no price is absent: its answers carry no total (unpricedApi) and a harness books it unknown (adapters.ts
 *  priceOf), so the run's cost reads unknown, never $0, and a cap refuses it (blockersOf refuses a capped run on it before
 *  it starts). A map that does not read throws, with its issue. `listed`: the catalog (catalogPrices') when the caller has
 *  read it already. */
async function gatewayPrices(env: NodeJS.ProcessEnv, byTier: ReadonlyMap<Tier, ModelRef>, namedBy: ReadonlyMap<Tier, string>, listed?: ReadonlyMap<string, readonly Listed[]>): Promise<Map<string, ModelCost>> {
  const hostPrices = hostPricesOrThrow(env);
  const prices = new Map<string, { given: string | undefined; own: boolean; mapped: ModelCost | undefined; named: string | undefined }>();
  for (const tier of ["default", "fast", "strong"] as const) {
    const id = byTier.get(tier)?.modelId;
    if (id === undefined || prices.has(id)) continue;
    const named = namedBy.get(tier);
    const harness = harnessPrice(env, id);
    const tierPrice = tier !== "default" ? env[`${TIER_ENV[tier]}_PRICE`] : undefined;
    // The first of the single prices set, as always; `own` when it is the price of the model its variable names.
    const chain: [string | undefined, boolean][] = [[harness, true], [tierPrice, namesModel(env[TIER_ENV[tier]], id)], [env.AGENT_MODEL_PRICE, namesModel(env.AGENT_MODEL, id)]];
    const [given, own] = chain.find(([value]) => Boolean(value)) ?? [undefined, false];
    prices.set(id, { given: given || undefined, own, mapped: hostPrices && hostPriceOf(hostPrices, id, named), named });
  }
  const needsCatalog = [...prices.values()].some((price) => price.given === undefined && price.mapped === undefined);
  const catalog = listed ?? (needsCatalog ? await catalogPrices() : new Map<string, Listed[]>());
  const out = new Map<string, ModelCost>();
  for (const [id, { given, own, mapped, named }] of prices) {
    if (mapped && !(given !== undefined && own)) {
      out.set(id, mapped);
      continue;
    }
    if (given === undefined) {
      const found = catalogPrice(catalog, id, named);
      if (found) out.set(id, found);
      continue;
    }
    const [input = 0, output = 0, cacheRead = 0, cacheWrite = input] = given.split(",").map(Number);
    out.set(id, { input, output, cacheRead, cacheWrite });
  }
  return out;
}

/** Resolve the harness's wire model and pricing catalog. Gateway models use runModels with the chosen model pinned.
 *  For OpenAI routed only through OpenRouter, use its OpenRouter entry when the catalog lists it. */
export async function wireModels(entry: HarnessEntry, env: NodeJS.ProcessEnv, ref: string | undefined) {
  const choice = await entry.model(env, ref, true);
  if (!choice) throw new Error(`${entry.id} does not run here.`);
  if ("why" in choice) throw new NoModelHere(choice.why);
  // The gateway's Claude model (claude-agent's default behind it: gatewayClaudeModel) is priced and keyed as runModels
  // prices the gateway's models, pinned to the id chosen here.
  if (choice.model.provider === MODEL_PROVIDER) return runModels(env, { pinned: choice.model as ModelRef }, ["default"], entry.id);
  const models = await providerModels(env, { ollama: ollamaTagsOf([choice.model as ModelRef]) });
  const model = paidModelOf(entry, env, choice.model as ModelRef, models);
  return { models, model: model as ModelRef | undefined, byTier: new Map([["default", model]]), unpriced: routersOf([model]) };
}

/** The model a run of `model` on `entry`'s wire is pinned as: on a server that reaches OpenAI's Responses API only
 *  through OpenRouter (provider.ts openRouterOnly), OpenAI's bare id is OpenRouter's own (`openrouter/openai/<id>`),
 *  which providerFor sends as the same request, so the run's usage names OpenRouter, which is paid for it (run-usage.ts
 *  upstreamOf), and its cap keys its rate and allowance on it. Only where the catalog lists OpenRouter's entry for it
 *  (it prices the run then); any other model is pinned as chosen. */
function paidModelOf(entry: HarnessEntry, env: NodeJS.ProcessEnv, model: ModelRef, models: { getModel(provider: string, id: string): unknown }): ModelRef {
  const wire = entry.facts?.wire;
  if (wire !== "openai-responses" || model.provider !== WIRES[wire].vendor || !openRouterOnly(wire, env)) return model;
  const viaOpenRouter = { provider: "openrouter", modelId: `${model.provider}/${model.modelId}` };
  return models.getModel(viaOpenRouter.provider, viaOpenRouter.modelId) ? viaOpenRouter : model;
}

/** The ids of `models` that are OpenRouter's routers (local-models.ts isRouter): pi-ai's catalog lists each at $0, the
 *  price of no model, so serve has none for them. */
function routersOf(models: Iterable<ModelRef | undefined>): Set<string> {
  return new Set([...models].flatMap((model) => (model && isRouter(model.provider, model.modelId) ? [model.modelId] : [])));
}

/** Resolve launch.model once at startup. Workflows use their nodes' tiers. Agentic runs use wireModels when the
 *  harness selects its own route and runModels otherwise. The result is undefined if no model was selected. */
export async function runModelRef(env: NodeJS.ProcessEnv, revision: Revision): Promise<ModelRef | undefined> {
  if (revision.kind !== "agentic") {
    const nodes = workflowNodes(revision.body.workflow, (await import("@parcha/agentrun-dsl")).inspectWorkflow(revision.body.workflow));
    return (await runModels(env, undefined, llmTiers(nodes, nodeTiers(nodes)))).model;
  }
  const entry = harnessOf(env, revision.body.harness);
  const chosen = entry?.onWire(env) ? await wireModels(entry, env, revision.body.model) : await runModels(env, revision.body.model, ["default"], revision.body.harness ?? DEFAULT_HARNESS);
  return chosen.model;
}

/** The models a run of `ref` (an agentic revision's own, else the host's) on `harness` would take, of `tiers`, that serve
 *  has no price for here: a gateway's (AGENT_MODEL_BASE_URL) id with no price set and none in the catalog in any form
 *  (gatewayPrices), and OpenRouter's routers anywhere (their $0 is no price: routersOf). None else: pi-ai's providers
 *  price their own models, a $0 entry included, and a harness on a wire the gateway does not serve
 *  (Anthropic's Messages: provider.ts WIRES) prices by its catalog entry unless its own base sends it to the gateway
 *  (ANTHROPIC_BASE_URL naming it: a hosted server's `agent-model/<id>`), and a ChatGPT plan's model costs no dollars. One a cap cannot be kept on: capabilities' `models.priced`, and blockersOf's refusal of a capped
 *  run. A model chooseModel cannot give is not this one's to say (its own blocker says why). */
export async function unpricedModels(env: NodeJS.ProcessEnv, ref: string | undefined, tiers: readonly Tier[] = ["default"], named?: string): Promise<string[]> {
  // `named` undefined: the host's own default (hostModel), on pi.
  const harness = named ?? DEFAULT_HARNESS;
  const facts = harnessOf(env, harness)?.facts;
  if (env[FAUX_ENV]) return [];
  const byTier = new Map<Tier, ModelRef>();
  const namedBy = new Map<Tier, string>();
  for (const tier of new Set(tiers)) {
    const chosen = await chooseModel(env, tier === "default" ? ref : undefined, tier, named);
    // A ChatGPT plan's model is billed to the plan: it costs a run no dollars, so a cap is kept on it (CapModel.plan).
    if ("why" in chosen || chosen.model.provider === PLAN_PROVIDER) continue;
    byTier.set(tier, chosen.model);
    if (chosen.namedProvider) namedBy.set(tier, chosen.namedProvider);
  }
  // OpenRouter's routers on any wire: their catalog zeros are no price (routersOf).
  const routers = [...routersOf(byTier.values())];
  if (!env.AGENT_MODEL_BASE_URL) return routers;
  // The models sent to the gateway, each priced as the gateway's (gatewayPrices): every one on a wire the gateway serves,
  // and on another wire one its harness's base sends there too (claude-agent's Messages where ANTHROPIC_BASE_URL names
  // the gateway: providerFor's priceModel is the gateway's), as the claimed run prices it (runModels).
  const sent = facts && !wireOf(facts.wire)?.gateway ? new Map([...byTier].filter(([, model]) => priceModelFor(facts.wire, env, model, harness).provider === MODEL_PROVIDER)) : byTier;
  if (!sent.size) return routers;
  const priced = await gatewayPrices(env, sent, namedBy);
  return [...new Set([...routers, ...[...sent.values()].map((model) => model.modelId).filter((id) => !priced.has(id))])];
}

/** The requests a Models object sends, each with its options third. */
const REQUESTS = new Set<PropertyKey>(["stream", "streamSimple", "complete", "completeSimple"]);

/** The variable whose key a gateway named by ANTHROPIC_BASE_URL takes, sent as `x-api-key`, as claude-agent's adapter
 *  sends it (provider.ts providerFor). Never ANTHROPIC_AUTH_TOKEN (a bearer), an OAuth token or OpenRouter's key. */
const ANTHROPIC_GATEWAY_KEY = "ANTHROPIC_API_KEY";

/** The key under which providerModels marks Anthropic's provider refused, with gatewayBase's words. */
const REFUSED = Symbol("refused");
/** Why `models` (providerModels') send no request on Anthropic's route: ANTHROPIC_BASE_URL is a base a key may not go to,
 *  in gatewayBase's words. Undefined where the route runs. */
export const anthropicRefusal = (models: { getProvider(id: string): object | undefined }): string | undefined => (models.getProvider("anthropic") as { [REFUSED]?: string } | undefined)?.[REFUSED];

/** pi-ai's providers, their keys read from `env` (authContextOf), with Anthropic's where ANTHROPIC_BASE_URL points when
 *  it is set: each Anthropic model sent to <base>/v1/messages, with ANTHROPIC_API_KEY alone, as `x-api-key`, as
 *  claude-agent's requests go. Every pi request on an Anthropic model takes it: a run's turns and compaction, its side
 *  requests (a hosted search, a learned node) and a grade, and the readiness chooseModel reports. A base gatewayBase
 *  refuses (one a key may not go to) refuses Anthropic's route alone: its provider keeps its models, with no key, so
 *  none of their requests is sent anywhere, and carries the refusal's words (anthropicRefusal), which chooseModel gives
 *  for an Anthropic model; every other provider runs as it does without the setting. Never throws.
 *  `ollama`: the Ollama tags a run names (ollamaTagsOf), each resolved alone (withOllamaModels), for a run that never waits
 *  on a whole listing; without it, the Ollama here's whole listing (a picker's, capabilities'). */
export async function providerModels(env: NodeJS.ProcessEnv, { ollama }: { ollama?: readonly string[] } = {}) {
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  // With the prices serve sets over pi-ai's catalog (local-models.ts): OpenRouter's particle-1 at its list price.
  const models = await withOllamaModels(await withPlanModels(withLocalModels(builtinModels({ authContext: authContextOf(env) })), env), env, ollama);
  if (!env.ANTHROPIC_BASE_URL) return models;
  const [{ createProvider }, { anthropicMessagesApi }] = await Promise.all([import("@earendil-works/pi-ai/models"), import("@earendil-works/pi-ai/api/anthropic-messages.lazy")]);
  const own = models.getProvider("anthropic")!;
  let base: string;
  try {
    base = gatewayBase("ANTHROPIC_BASE_URL", env.ANTHROPIC_BASE_URL);
  } catch (error) {
    const refused = createProvider({ id: own.id, name: own.name, auth: { apiKey: { name: ANTHROPIC_GATEWAY_KEY, resolve: async () => undefined } }, models: own.getModels(), api: anthropicMessagesApi() });
    models.setProvider(Object.assign(refused, { [REFUSED]: (error as Error).message }));
    return models;
  }
  models.setProvider(createProvider({
    id: own.id,
    name: own.name,
    baseUrl: base,
    auth: { apiKey: { name: ANTHROPIC_GATEWAY_KEY, resolve: async ({ ctx }) => {
      const key = await ctx.env(ANTHROPIC_GATEWAY_KEY);
      return key ? { auth: { apiKey: key }, source: ANTHROPIC_GATEWAY_KEY } : undefined;
    } } },
    models: own.getModels().map((model) => ({ ...model, baseUrl: base })),
    api: anthropicMessagesApi(),
  }));
  return models;
}


/** `models` with the ChatGPT plan's models where `env` is signed in to one: provider `chatgpt`, each OpenAI's catalog entry
 *  of its id on OpenAI's Responses API, the plan's token as its key, asked at each request. Booked at no price: the plan
 *  pays for them, never this server's cap. */
async function withPlanModels<M extends Awaited<ReturnType<typeof withLocalModels>>>(models: M, env: NodeJS.ProcessEnv): Promise<M> {
  const plan = planOf(env);
  if (plan?.state !== "signed_in") return models;
  const [ai, { createProvider }, { openAIResponsesApi }] = await Promise.all([import("@earendil-works/pi-ai"), import("@earendil-works/pi-ai/models"), import("@earendil-works/pi-ai/api/openai-responses.lazy")]);
  const baseUrl = `${PLAN_ORIGIN}/v1`;
  const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  // A model the catalog doesn't list yet is sent no effort at thinking off (`off: null`): a plan model may refuse "none".
  const listed = plan.models.map((id) => ({ ...(models.getModel("openai", id) ?? { name: id, api: "openai-responses", reasoning: true, thinkingLevelMap: { off: null }, input: ["text", "image"], contextWindow: 272_000, maxTokens: 128_000 }), id, provider: PLAN_PROVIDER, baseUrl, cost: none }));
  models.setProvider(createProvider({
    id: PLAN_PROVIDER,
    name: "ChatGPT plan",
    baseUrl,
    auth: { apiKey: { name: "ChatGPT sign-in", resolve: async () => ({ auth: { apiKey: await plan.token() }, source: PLAN_PROVIDER }) } },
    models: listed,
    api: unpricedApi(openAIResponsesApi(), new Set(plan.models), ai),
  } as never));
  return models;
}

/** `models` with the Ollama `env` names (OLLAMA_HOST, read from `env` itself, never through the auth context: it is no
 *  secret), its chat models listed live (ollama-provider.ts ollamaModels): provider `ollama`, keyless, at $0. None where
 *  it is down, hung or refused, and nothing thrown. None asked under the faux model or a gateway (asksOllama). `tags`:
 *  those models alone, each from the kept listing or its own /api/show (ollamaShown), never /api/tags; none, nothing asked. */
async function withOllamaModels<M extends Awaited<ReturnType<typeof withLocalModels>>>(models: M, env: NodeJS.ProcessEnv, tags?: readonly string[]): Promise<M> {
  if (!asksOllama(env)) return models;
  const listed = tags === undefined ? await ollamaModels(env) : (await Promise.all(tags.map((tag) => ollamaShown(env, tag)))).filter((model) => model !== undefined);
  if (listed.length) models.setProvider(ollamaProvider(ollamaBase(env), listed, env) as never);
  return models;
}

/** `models` with each request's `env` option carrying the REQUEST_KEYS that `env` holds (a run's process holds only
 *  those of its model's provider), so Bedrock's request finds its AWS keys there: in no environment, which would hand
 *  them to every program the run starts. A request's own `env` wins. With none held, `models` as it is. */
function withRequestKeys<M extends object>(models: M, env: NodeJS.ProcessEnv): M {
  const keys = Object.fromEntries(REQUEST_KEYS.flatMap((name) => (env[name] ? [[name, env[name]!]] : [])));
  if (!Object.keys(keys).length) return models;
  return new Proxy(models, {
    get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (!REQUESTS.has(key)) return value.bind(target);
      return (model: unknown, context: unknown, options?: { env?: Record<string, string> }) => value.call(target, model, context, { ...options, env: { ...keys, ...options?.env } });
    },
  });
}

/** `api`, with each answer of a model in `unpriced` written as an unpriced one: its usage's cost has no total, as
 *  harness-app writes a harness's, so the timeline, the run's cost and /v2 read it unknown rather than $0. Every pi request
 *  passes through it, a compaction's summary (`completeSimple`) included. */
function unpricedApi<A extends ProviderStreams>(api: A, unpriced: ReadonlySet<string>, ai: typeof import("@earendil-works/pi-ai")): A {
  const strip = (message: { usage?: { cost?: { total?: number } } } | undefined) => void (message?.usage?.cost && delete message.usage.cost.total);
  return answersOf(api, ai, (model) => (unpriced.has(model.id) ? strip : undefined));
}

/** A model as pi-ai prices it (calculateCost's). */
type PricedModel = Parameters<typeof import("@earendil-works/pi-ai").calculateCost>[0];
/** An answer's usage as pi-ai writes it, with its cost. */
type PricedUsage = Parameters<typeof import("@earendil-works/pi-ai").calculateCost>[1] & { cost: { totalFromProvider?: boolean } };

/** The host's word that its model gateway bills an answer's uncached input as cache writes: `uncached`. Any other value,
 *  or none, and an answer is priced as its usage reports it. A LiteLLM proxy whose deployments set
 *  `cache_creation_input_token_cost` bills so on OpenAI's Responses API while the usage it streams back says no token was
 *  written; another gateway (OpenRouter, a plain pass-through) may not, so it is the host's to say. */
export const GATEWAY_CACHE_WRITES_ENV = "AGENT_MODEL_GATEWAY_CACHE_WRITES";
/** The mark a gateway Responses model carries when GATEWAY_CACHE_WRITES_ENV is `uncached` (runModels). */
const WRITES_UNCACHED = "gatewayWritesUncached";

/** The rates the model gateway bills an answer at. On a gateway Responses model whose host says the gateway bills an
 *  answer's uncached input as cache writes (GATEWAY_CACHE_WRITES_ENV), an answer whose usage reports no cache writes has
 *  its uncached input at the cache-write rate where that rate is dearer than input (each tier alike). Everywhere else, and
 *  wherever no cache-write rate is dearer, `cost` itself. Why: such a gateway (LiteLLM) bills those tokens at its
 *  `cache_creation_input_token_cost` while the usage it streams back says none were written, so the plain input rate read
 *  about 18% under its bill on a cold request (azure/gpt-6-sol, 66,787 uncached, 61,700 cache-read and 206
 *  output tokens; $0.14797 at the input rate, $0.1813645 on the gateway's bill). A Messages answer reports its writes
 *  itself, an answer that reports writes is priced as reported, and a route off the gateway is billed as its usage says.
 *  A Gemini model is never moved: the gateway's Gemini deployments price no cache creation, and whether Vertex bills an
 *  implicit cache's writes (VERTEX_GEMINI_WRITES) is not yet known, so its answer is booked as it reports. */
export function gatewayBilledCost<C extends Rates & { readonly tiers?: readonly Rates[] }>(model: { provider: string; api?: string; id?: string }, cost: C, usage: { input: number; cacheWrite?: number }): C {
  if (model.provider !== MODEL_PROVIDER || model.api !== "openai-responses" || (model as { [WRITES_UNCACHED]?: unknown })[WRITES_UNCACHED] !== true) return cost;
  if (/^gemini-/i.test(model.id?.split("/").at(-1) ?? "")) return cost;
  if ((usage.cacheWrite ?? 0) > 0 || !(usage.input > 0)) return cost;
  const written = <R extends Rates>(rates: R): R => (typeof rates.cacheWrite === "number" && rates.cacheWrite > rates.input ? { ...rates, input: rates.cacheWrite } : rates);
  const own = written(cost);
  const tiers = cost.tiers?.map(written);
  if (own === cost && (tiers ?? []).every((tier, i) => tier === cost.tiers![i])) return cost;
  return { ...own, ...(tiers ? { tiers } : {}) };
}
type Rates = { readonly input: number; readonly cacheWrite?: number };

/** `api` (the gateway's Responses client), with each answer's cost as the gateway bills it (gatewayBilledCost). pi-ai
 *  prices the uncached input at the input rate; where the gateway bills it as written, that part of the cost is scaled to
 *  the cache-write rate of the same tier. The cost's other parts, any service-tier multiplier pi-ai applied to it, and a
 *  cost the provider stated itself stay as they are. */
function gatewayBilledApi<A extends ProviderStreams>(api: A, ai: typeof import("@earendil-works/pi-ai")): A {
  const bill = (model: PricedModel) => (message: { usage?: PricedUsage } | undefined) => {
    const usage = message?.usage;
    if (!usage?.cost || usage.cost.totalFromProvider === true || !(usage.cost.input > 0)) return;
    const billed = gatewayBilledCost(model, model.cost, usage);
    if (billed === model.cost) return;
    const blank = () => ({ ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
    const listed = ai.calculateCost(model, blank()).input;
    if (!(listed > 0)) return;
    usage.cost.input *= ai.calculateCost({ ...model, cost: billed }, blank()).input / listed;
    usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
  };
  return answersOf(api, ai, (model) => (gatewayBilledCost(model, model.cost, { input: 1 }) === model.cost ? undefined : bill(model)));
}

/** `api`, with `touch(model)` (none: the answer as it streams) given each final answer of a request on `model`: its
 *  `done` message, its `error` one, or the stream's result. A stream that fails ends in an error answer of no usage. */
function answersOf<A extends ProviderStreams>(api: A, ai: typeof import("@earendil-works/pi-ai"), touch: (model: PricedModel) => ((message: never) => void) | undefined): A {
  const touchedOf = <F extends ProviderStreams["stream"] | ProviderStreams["streamSimple"]>(stream: F): F => ((model: Parameters<F>[0], context: Parameters<F>[1], options?: Parameters<F>[2]) => {
    const inner = stream(model, context, options as never);
    const touched = touch(model as PricedModel) as ((message: unknown) => void) | undefined;
    if (!touched) return inner;
    const outer = ai.createAssistantMessageEventStream();
    void (async () => {
      let last: Parameters<typeof outer.end>[0] | undefined;
      for await (const event of inner) {
        const message = event.type === "done" ? event.message : event.type === "error" ? event.error : undefined;
        if (message) {
          touched(message);
          last = message;
        }
        outer.push(event);
      }
      const result = last ?? (await inner.result());
      if (result !== last) touched(result);
      outer.end(result);
    })().catch((error: unknown) => {
      const message = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "error", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, errorMessage: `the model request failed: ${String((error as Error)?.message ?? error).slice(0, 200)}` } as unknown as Parameters<typeof outer.end>[0];
      outer.push({ type: "error", reason: "error", error: message } as never);
      outer.end(message);
    });
    return outer;
  }) as F;
  return { ...api, stream: touchedOf(api.stream.bind(api)), streamSimple: touchedOf(api.streamSimple.bind(api)) };
}

export type Listed = { provider: string; cost: ModelCost; thinkingLevelMap?: ThinkingLevelMap; adaptiveThinking?: boolean; contextWindow?: number; maxTokens?: number };

/** pi-ai's catalog list prices by model id: every provider's entry for it, in the catalog's order, with the effort each
 *  thinking level asks for where the entry says. */
export async function catalogPrices(): Promise<Map<string, Listed[]>> {
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const out = new Map<string, Listed[]>();
  const models = builtinModels();
  // A gateway can fail over to OpenRouter. Its published ceiling applies there,
  // while the direct OpenRouter client keeps its own lower local override.
  const backup = models.getModel("openrouter", "particle-ai/particle-1");
  for (const model of withLocalModels(models).getModels()) {
    const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, tiers } = (model as { cost?: Partial<ModelCost> }).cost ?? {};
    const listed = out.get(model.id) ?? out.set(model.id, []).get(model.id)!;
    const window = (model as { contextWindow?: unknown }).contextWindow;
    const most = backup && model.provider === backup.provider && model.id === backup.id ? backup.maxTokens : (model as { maxTokens?: unknown }).maxTokens;
    const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
    listed.push({ provider: model.provider, cost: { input, output, cacheRead, cacheWrite, ...(tiers ? { tiers } : {}) }, ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}), ...((model.compat as { forceAdaptiveThinking?: boolean } | undefined)?.forceAdaptiveThinking ? { adaptiveThinking: true } : {}), ...(whole(window) ? { contextWindow: window } : {}), ...(whole(most) ? { maxTokens: most } : {}) });
  }
  return withGatewayPriceIds(out);
}

/** `catalog` with each GATEWAY_PRICE_IDS entry's provider entry (its `of`, PRICE_OVERRIDES applied) listed under its
 *  `id` too, and each GATEWAY_KEPT entry under its own, unless that provider already lists one there. */
export function withGatewayPriceIds<C extends Map<string, Listed[]>>(catalog: C): C {
  for (const { provider, id, of } of GATEWAY_PRICE_IDS) {
    const entry = catalog.get(of)?.find((listed) => listed.provider === provider);
    const under = catalog.get(id) ?? [];
    if (entry && !under.some((listed) => listed.provider === provider)) catalog.set(id, [...under, entry]);
  }
  for (const { id, ...entry } of GATEWAY_KEPT) {
    const under = catalog.get(id) ?? [];
    if (!under.some((listed) => listed.provider === entry.provider)) catalog.set(id, [...under, entry]);
  }
  return catalog;
}

/** The providers pi-ai's `catalog` (catalogPrices') lists `id` under (each tail of it, the whole id to its last segment,
 *  in either version form) when none of them is `harness`'s catalog vendor or one of its providers (HARNESS_CATALOG_VENDOR: openai, and
 *  openai-codex): a model the harness's own catalog has no metadata for. Empty for a harness with no catalog vendor, a
 *  model listed under its vendor, and an id the catalog does not list (a gateway's own alias, which may be anything). */
export function catalogMissOf(catalog: ReadonlyMap<string, readonly Listed[]>, harness: string, id: string): string[] {
  const vendor = Object.hasOwn(HARNESS_CATALOG_VENDOR, harness) ? HARNESS_CATALOG_VENDOR[harness]! : undefined;
  if (vendor === undefined) return [];
  // pi-ai keys some entries by a vendor-prefixed id (google/gemma-3-27b-it): each tail of the id is looked up, the whole
  // id, a gateway's longer one around it, and the last segment.
  const segments = id.split("/");
  const tails = segments.map((_, at) => segments.slice(at).join("/"));
  const providers = [...new Set(tails.flatMap((tail) => [tail, ...flippedForms(tail)]).flatMap((form) => catalog.get(form) ?? []).map((entry) => entry.provider))];
  return providers.some((provider) => provider === vendor || provider.startsWith(`${vendor}-`)) ? [] : providers;
}

/** A save's warning reason for a model a harness's own catalog has no metadata for (catalogMissWarning). */
export const FALLBACK_METADATA = "fallback_metadata";

/** A save's warning for an agentic revision on `harness` whose model (`ref`, else the one its run takes here: hostModel)
 *  the harness's own catalog has no metadata for (catalogMissOf). Its runs start, on the harness's fallback metadata, as
 *  codex itself says ("Defaulting to fallback metadata; this can degrade performance and cause issues"), so this warns and
 *  never refuses. Undefined for any other model, harness, or no model at all. */
export async function catalogMissWarning(env: NodeJS.ProcessEnv, harness: string, ref: string | undefined): Promise<InputIssue | undefined> {
  if (!Object.hasOwn(HARNESS_CATALOG_VENDOR, harness)) return undefined;
  const id = ref ?? hostModel(env, "default", harness);
  if (!id) return undefined;
  if (!catalogMissOf(await catalogPrices(), harness, id).length) return undefined;
  const label = harnessOf(env, harness)?.label ?? harness;
  const vendor = HARNESS_CATALOG_VENDOR[harness]!;
  const own = Object.hasOwn(HARNESS_MODEL_ENV, harness) ? HARNESS_MODEL_ENV[harness] : undefined;
  const fix = ref === undefined && own
    ? `Set ${own} where AgentRun starts to a model pi-ai lists under ${vendor}, or name one in definition.model.`
    : `Name a model pi-ai lists under ${vendor} in definition.model.`;
  return {
    field: ref === undefined ? "definition.harness" : "definition.model",
    reason: FALLBACK_METADATA,
    message: `${label}'s own model catalog has no metadata for ${id}, a model pi-ai lists under other vendors than ${vendor}: ${label} runs it on fallback metadata, which can degrade performance and cause issues.`,
    fix,
  };
}

/** The context window of a gateway model whose window is not raised (catalogWindow). */
const GATEWAY_WINDOW = 128_000;

/** The gateway models whose catalog window they take (catalogWindow), by vendor: OpenAI's gpt-6.1, gpt-6.2 and gpt-6.3
 *  models, Particle's own route, and Qwen4 Max on Fireworks, at the 262,144 tokens local-models.ts PRICE_OVERRIDES
 *  holds it to, billed at one price. Every other model keeps
 *  GATEWAY_WINDOW. Claude's 1M would let a conversation grow several times larger before pi compacts it, each request
 *  paying for all of it; a harness that summarises at a window of its own takes it (vendorWindow). Other OpenAI models'
 *  routes state no window. Raising any of those is a decision of its own. */
const RAISED_WINDOWS: ReadonlyMap<string, RegExp> = new Map([["openai", /^gpt-6[.-][1-3]-/], ["particle", /^particle-1$/], ["fireworks", /^qwen4-max$/]]);

/** Whether `vendor`'s model `own` (its id less any vendor segment) is one RAISED_WINDOWS names: it takes its catalog window,
 *  under its first price tier, on the gateway and on the route's own translation (model-route.ts translatedWindow). */
export function windowRaised(vendor: string | undefined, own: string): boolean {
  return vendor !== undefined && RAISED_WINDOWS.get(vendor)?.test(own) === true;
}

/** The provider and model whose own window the route uses, including gateway aliases. */
export function raisedWindowModel(id: string, named?: string): { vendor: string; own: string } | undefined {
  const segments = id.split("/");
  const own = segments.at(-1)!;
  const prefix = segments.at(-2) ?? named;
  const said = prefix === MODEL_PROVIDER && (segments.length === 1 || own === "particle-1") ? undefined : prefix;
  const vendor = said ?? [...RAISED_WINDOWS.keys()].find((key) => RAISED_WINDOWS.get(key)!.test(own));
  return vendor && windowRaised(vendor, own) ? { vendor, own } : undefined;
}

function raisedEntry(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): Listed | undefined {
  const raised = raisedWindowModel(id, named);
  if (!raised) return undefined;
  const { vendor, own } = raised;
  return [own, ...flippedForms(own)].flatMap((form) => catalog.get(form) ?? []).find((listed) => listed.provider === vendor && listed.contextWindow);
}

/** A gateway model's context window in `catalog` (catalogPrices'), by its own id (the last segment of `id`) in either
 *  version form, from its vendor's entry, for a model RAISED_WINDOWS names: its vendor the id's segment before it, else
 *  `named`, else the one there. Never past the input where the entry's price first rises: gpt-6.1-sol's 272k is that
 *  threshold (OpenAI bills 2x input and 1.5x output above it, and serves more), not the model's whole window. Undefined
 *  for any other model: GATEWAY_WINDOW. */
export function catalogWindow(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): number | undefined {
  return windowUnderTier(raisedEntry(catalog, id, named));
}

/** A listed model's window, never past the input where its price first rises. */
export function windowUnderTier(entry: { contextWindow?: number; cost?: { tiers?: ModelCost["tiers"] } } | undefined): number | undefined {
  if (!entry?.contextWindow) return undefined;
  const tiers = (entry.cost?.tiers ?? []).map((tier) => tier.inputTokensAbove).filter((above) => Number.isSafeInteger(above) && above > 0);
  return Math.min(entry.contextWindow, ...tiers);
}

/** The window of `vendor`'s own model that the gateway's `id` names, under its first price tier, for a harness that
 *  summarises at a window of its own (AdapterFacts.vendorWindow). Undefined for an id that names another vendor's route or
 *  none the catalog lists under `vendor`. */
export function vendorWindow(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, vendor: string): number | undefined {
  const segments = id.split("/");
  const own = segments.at(-1)!;
  if (segments.length > 1 && segments.at(-2) !== vendor) return undefined;
  return windowUnderTier([own, ...flippedForms(own)].flatMap((form) => catalog.get(form) ?? []).find((listed) => listed.provider === vendor && listed.contextWindow));
}

/** The output ceiling of a gateway model nothing lists an output max for (gatewayOutputCeiling). */
export const GATEWAY_OUTPUT = 32_000;

/** Default upper bound for gateway output (gatewayOutputCeiling). A
 *  gateway model's ceiling is what pi asks each request for and the worst case the cap holds each request at (kernel cap
 *  rule.ts, price.ts outputAsked), so a model whose catalog lists 128k is held at no more than this. */
export const GATEWAY_OUTPUT_MOST = 64_000;

/** A gateway model's most output tokens in `catalog` (catalogPrices'), by its own id (the last segment of `id`) in either
 *  version form: its vendor's entry (the id's segment before it, else `named`, never the gateway's own route prefix),
 *  else the least every entry that lists one says, so no provider listing the model sends less than it. Undefined when
 *  no entry lists one: a model the catalog does not know (a local model, a gateway's own alias). */
export function catalogOutput(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): number | undefined {
  const segments = id.split("/");
  const own = segments.at(-1)!;
  const vendor = segments.length > 1 ? segments.at(-2) : named === MODEL_PROVIDER ? undefined : named;
  const listed = [own, ...flippedForms(own)].flatMap((form) => catalog.get(form) ?? []).filter((entry) => entry.maxTokens !== undefined);
  const vendors = listed.filter((entry) => entry.provider === vendor);
  const said = (vendors.length ? vendors : listed).map((entry) => entry.maxTokens!);
  return said.length ? Math.min(...said) : undefined;
}

/** Particle serves its own route with a shared input/output window. Keep the existing
 *  hold bounds on every other route, including other providers of the same model. */
export function gatewayOutputCeiling(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): number {
  const entry = raisedEntry(catalog, id, named);
  if (entry?.provider === "particle" && entry.maxTokens && entry.contextWindow) {
    const backup = catalog.get("particle-ai/particle-1")?.find((item) => item.provider === "openrouter");
    return Math.min(entry.maxTokens, entry.contextWindow, backup?.maxTokens ?? GATEWAY_OUTPUT_MOST);
  }
  const own = id.split("/").at(-1)!;
  const listed = GATEWAY_OUTPUTS.find((row) => row.id.test(own))?.maxTokens ?? catalogOutput(catalog, id, named);
  return listed === undefined ? GATEWAY_OUTPUT : Math.min(listed, GATEWAY_OUTPUT_MOST);
}

/** The base ceiling (the kernel's CapModel.baseCeiling) of a model on `provider` whose cap ceiling is `ceiling`: for a
 *  gateway model (MODEL_PROVIDER) raised past GATEWAY_OUTPUT, GATEWAY_OUTPUT. A
 *  request on it that reports no usage is booked at its input and at most that many output tokens, as before the raise.
 *  Undefined for any other. */
export function gatewayBaseCeiling(provider: string, ceiling: number | null | undefined): number | undefined {
  return provider === MODEL_PROVIDER && typeof ceiling === "number" && ceiling > GATEWAY_OUTPUT ? GATEWAY_OUTPUT : undefined;
}

/** Match the longest provider/model suffix first. An alias can prefix a whole provider route, and the model
 *  itself can contain slashes (team/openrouter/particle-ai/particle-1). Only the lookup drops prefixes. */
export function gatewayEffortEntry<T>(id: string, lookup: (provider: string, key: string) => T | undefined): T | undefined {
  const parts = id.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const provider = parts[i]!;
    const key = parts.slice(i + 1).join("/");
    for (const form of [key, ...flippedForms(key)]) {
      const entry = lookup(provider, form);
      if (entry !== undefined) return entry;
    }
  }
  return undefined;
}

/** Whether Anthropic's own entry for a gateway's Claude model says it takes its effort by name (pi-ai's
 *  `forceAdaptiveThinking`), by the model's own id in either version form. */
function catalogAdaptive(catalog: ReadonlyMap<string, readonly Listed[]>, id: string): boolean {
  const own = id.split("/").at(-1)!;
  return [own, ...flippedForms(own)].some((form) => catalog.get(form)?.some((entry) => entry.provider === "anthropic" && entry.adaptiveThinking));
}

/** A gateway model's thinking levels in `catalog` (catalogPrices'), by provider route first, then by its own id in either
 *  version form: the vendor's entry (the id's segment before it, else `named`); else each level every entry that says
 *  agrees on (gpt-6.1-sol's entries differ on `minimal` alone: openai-codex's asks low), a level they differ on left to
 *  pi-ai's default. None: undefined, pi-ai's defaults. So pi through a gateway at thinking off asks gpt-6.1-sol for no
 *  effort, as its catalog entries say (off: null), not the "none" it refuses. A model the catalog does not list (a local
 *  model, a gateway's own alias) is never asked to stop reasoning either (off: null): pi then thinks at its lowest level,
 *  so a model that reasons anyway has its reasoning split out of the answer, never written into it. */
export function catalogThinking(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): ThinkingLevelMap | undefined {
  const segments = id.split("/");
  const own = segments.at(-1)!;
  if (segments.length > 2) {
    const match = gatewayEffortEntry(id, (provider, key) => catalog.get(key)?.find((entry) => entry.provider === provider));
    if (match) return match.thinkingLevelMap;
  }
  const vendor = segments.length > 1 ? segments.at(-2) : named;
  const listed = [own, ...flippedForms(own)].flatMap((form) => catalog.get(form) ?? []);
  if (!listed.length) return { off: null } as ThinkingLevelMap;
  const saying = listed.flatMap((entry) => (entry.thinkingLevelMap ? [{ provider: entry.provider, map: entry.thinkingLevelMap as Readonly<Record<string, string | null | undefined>> }] : []));
  const vendors = saying.find((entry) => entry.provider === vendor);
  if (vendors) return vendors.map as ThinkingLevelMap;
  const agreed: Record<string, string | null> = {};
  for (const level of new Set(saying.flatMap((entry) => Object.keys(entry.map)))) {
    const values = new Set(saying.map((entry) => entry.map[level]));
    const [value] = values;
    if (values.size === 1 && value !== undefined) agreed[level] = value;
  }
  return Object.keys(agreed).length ? (agreed as ThinkingLevelMap) : undefined;
}

/** A gateway model's price in `catalog` (catalogPrices'), by its id as the host or the revision names it: a ref that names
 *  its provider (`named`), priced as that provider's entry, whether the id went whole or bare; a host model set whole
 *  (`vendor/model`) the catalog does not list as it is, priced as its model, the vendor named; else the id as it is. Each
 *  read by catalogEntries, so a version's separators written the other way find the catalog's real id. A ref on the
 *  gateway's route prefix (`agent-model/<id>`, MODEL_PROVIDER) names no vendor: its id is priced as one that names none,
 *  so a gateway id with a namespace (`agent-model/fireworks/kimi-k3`) is priced as that vendor's model, as a bare one is.
 *  So is such an id with no `named`, as a run's pin carries it (pinnedChoice, where no ref chooses it back): the prefix is
 *  the gateway's route, never a vendor the catalog lists. */
export function catalogPrice(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): ModelCost | undefined {
  const routed = id.startsWith(`${MODEL_PROVIDER}/`);
  if (named === MODEL_PROVIDER || (named === undefined && routed)) return catalogPrice(catalog, routed ? id.slice(MODEL_PROVIDER.length + 1) : id, undefined);
  if (named !== undefined) return catalogEntries(catalog, id.startsWith(`${named}/`) ? id.slice(named.length + 1) : id, named);
  const slash = id.indexOf("/");
  if (catalog.has(id) || slash < 1) return catalogEntries(catalog, id, undefined);
  return catalogEntries(catalog, id.slice(slash + 1), id.slice(0, slash));
}

/** The forms of `id` with its version's separators written the other way: each digit-dash-digit as a dot (gpt-6-1-terra,
 *  gpt-6.1-terra; pair by pair, so llama-3-1-8b is llama-3.1-8b), and each digit-dot-digit as a dash (claude-haiku-5.5,
 *  claude-haiku-5-5). Not `id` itself. */
const flippedForms = (id: string): string[] => [...new Set([id.replace(/(\d)-(\d)/g, "$1.$2"), id.replace(/(\d)\.(\d)/g, "$1-$2")])].filter((form) => form !== id);

/** `id`'s price in `catalog` (listedPrice): its own entries' metered price when the catalog lists one; else its flipped
 *  forms' (flippedForms), only when every metered entry they hold has one base price (input, output, cacheRead,
 *  cacheWrite; a long-context `tiers` table is not part of the comparison), the entry that carries `tiers` when one does
 *  (a long prompt is priced at the higher tier, erring high; entries with different `tiers` tables stay unpriced), else the first; else the metered price a gateway lists
 *  under a vendor's id for it (`<vendor>/<id>`, the named vendor's first: pi-ai lists the bare id of some models only
 *  under subscription plans, at $0, and the gateways that meter them under the vendor's). A flip that finds different
 *  prices leaves the model unpriced, and so does an id with no metered entry anywhere (#2339: a plan's $0 never prices a
 *  metered model): the cap refuses it rather than keep a price picked by luck or a $0 nobody bills. */
function catalogEntries(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): ModelCost | undefined {
  const own = catalog.get(id);
  const listed = own ? listedPrice(own, named) : undefined;
  if (listed) return listed;
  const flipped = flippedForms(id).flatMap((form) => (catalog.get(form) ?? []).filter(({ cost }) => cost.input + cost.output > 0));
  if (flipped.length) {
    const base = ({ input, output, cacheRead, cacheWrite }: ModelCost) => JSON.stringify([input, output, cacheRead, cacheWrite]);
    const one = base(flipped[0]!.cost);
    if (!flipped.every((entry) => base(entry.cost) === one)) return undefined;
    const tiered = flipped.filter((entry) => entry.cost.tiers?.length);
    if (tiered.some((entry) => JSON.stringify(entry.cost.tiers) !== JSON.stringify(tiered[0]!.cost.tiers))) return undefined;
    return (tiered[0] ?? flipped[0]!).cost;
  }
  return vendorPrice(catalog, id, named);
}

/** The metered price gateways list for `id` under a vendor's id (`<vendor>/<id>`, or a flipped form of it): the named
 *  vendor's id when the catalog has one, else every vendor's; the highest paid entry, so an estimate errs high. */
function vendorPrice(catalog: ReadonlyMap<string, readonly Listed[]>, id: string, named: string | undefined): ModelCost | undefined {
  const forms = new Set([id, ...flippedForms(id)]);
  const keyed = (key: string) => {
    const slash = key.indexOf("/");
    return slash > 0 && forms.has(key.slice(slash + 1)) ? key.slice(0, slash) : undefined;
  };
  const vendors = [...catalog.keys()].filter((key) => keyed(key) !== undefined);
  const chosen = named !== undefined && vendors.some((key) => keyed(key) === named) ? vendors.filter((key) => keyed(key) === named) : vendors;
  return listedPrice(chosen.flatMap((key) => catalog.get(key) ?? []), undefined);
}

/** A gateway model's catalog price from `entries`: the metered (paid) entry of the provider its ref names, when the
 *  catalog lists one. Else, as the gateway does not say whose model answers (a named provider is a hint), the highest
 *  paid entry any provider lists, so the estimate and a cap on it err high: one entry's whole price, the one with the
 *  most input plus output (the first of equals). A $0 entry (a plan's, a free tier's) never prices it: with no paid
 *  entry the price is unknown (undefined), never $0. */
function listedPrice(entries: readonly Listed[], named: string | undefined): ModelCost | undefined {
  const paid = entries.filter(({ cost }) => cost.input + cost.output > 0);
  if (!paid.length) return undefined;
  const own = named === undefined ? undefined : paid.find((entry) => entry.provider === named);
  if (own) return own.cost;
  return paid.reduce((top, entry) => (entry.cost.input + entry.cost.output > top.cost.input + top.cost.output ? entry : top)).cost;
}
