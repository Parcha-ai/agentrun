// The models a person is offered to pick for each harness, in the exact form that harness takes, and the words a refusal
// uses when a model is named in a form it does not take. One list, served in capabilities (`harnesses[].models`) and read
// by the console's Model picker, so the picker, the save's refusal and a run's refusal never name different forms.
// A leaf of model.ts, provider.ts and harness-table.ts (it reads their tables only when called, never as it loads).
import { factsOf } from "./harness-table.js";
import { FAUX_ENV, harnessModelOf, MODEL_KEYS } from "./model.js";
import { openRouterName } from "./provider.js";
import { routed, wireOf } from "./wires.js";
import { PLAN_PROVIDER, planOf, signedIn } from "./chatgpt-plan.js";
import { PLAN_HARNESSES } from "./harness.js";
// The default a harness billed to its own plan is named by (Cursor's, the one such harness: `cursor/default`). Already in
// any process that loads model.ts (whose harness table imports it), so no module is added to its graph.
import { CURSOR_DEFAULT_MODEL } from "./harness-cursor.js";

/** The models the picker shows first, by vendor, in this order, in the vendor's own ids (Anthropic's dashes; OpenRouter's
 *  dotted name for the same model is derived, provider.ts openRouterName). The first is the example a refusal gives, and a
 *  refusal's likely id is taken from these. The rest of each vendor's current models come from pi-ai's catalog after them
 *  (currentIds). A candidate a harness cannot run on this server (one the catalog does not list) is dropped before it is
 *  served (harness.ts harnessOffers). */
export const FEATURED: readonly { vendor: string; ids: readonly string[] }[] = Object.freeze([
  { vendor: "anthropic", ids: Object.freeze(["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"]) },
  { vendor: "openai", ids: Object.freeze(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-luna"]) },
  { vendor: "google", ids: Object.freeze(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon"]) },
  { vendor: "xai", ids: Object.freeze(["grok-4.7"]) },
  { vendor: "deepseek", ids: Object.freeze(["deepseek-flash", "deepseek-v4-pro"]) },
  { vendor: "particle", ids: Object.freeze(["particle-1"]) },
]);

/** An id pinned to a date (`claude-haiku-4-5-20251001`, `gpt-4o-2024-08-06`, `deep-research-preview-04-2026`, a `-0731`
 *  snapshot): its undated id is the one to pick. */
const DATED = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{4}|\d{4})$/;
/** An id a vendor marks as not yet stable. */
const PREVIEW = /(?:^|-)(?:preview|exp|experimental)(?:-|$)/;
/** A dash segment that is a version (`5`, `6.2`, `v4`). */
const VERSION = /^v?\d+(?:\.\d+)*$/;

/** `id`'s family (its segments that are no version: `claude-opus`, `gpt-sol`, `gemini-flash-lite`) and its version (the
 *  numbers of those that are, in order: [5, 5], [6, 2]). */
export function familyOf(id: string): { family: string; version: number[] } {
  const parts = id.split("-");
  return {
    family: parts.filter((part) => !VERSION.test(part)).join("-"),
    version: parts.filter((part) => VERSION.test(part)).flatMap((part) => part.replace(/^v/, "").split(".").map(Number)),
  };
}

/** Whether version `a` is later than `b`, number by number, a missing number read as 0 ([5, 5] after [5]). */
function later(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

/** The current chat models of `ids` (one vendor's, in the catalog's order): neither dated nor a preview, nor an earlier
 *  version of a family another id carries later (claude-opus-5 beside claude-opus-5-5, gemini-3.7-flash beside
 *  gemini-3.8-flash). The catalog marks no model deprecated; a later version in the same family is what retires one. */
export function currentIds(ids: readonly string[]): string[] {
  const kept = ids.filter((id) => !DATED.test(id) && !PREVIEW.test(id));
  const newest = new Map<string, number[]>();
  for (const id of kept) {
    const { family, version } = familyOf(id);
    const seen = newest.get(family);
    if (!seen || later(version, seen)) newest.set(family, version);
  }
  return kept.filter((id) => {
    const { family, version } = familyOf(id);
    return !later(newest.get(family)!, version);
  });
}

/** The models a person may pick from `vendor` on this server, in its own ids: its featured ones first, then the rest of
 *  the catalog's current ones (currentIds). A model serve prices ahead of its vendor's launch (local-models.ts
 *  isUnreleased) is never one, nor does it retire an earlier version of its family. */
async function pickableOf(vendor: string): Promise<string[]> {
  const featured = FEATURED.find((p) => p.vendor === vendor)?.ids ?? [];
  const [{ builtinModels }, { withLocalModels, isUnreleased }] = await Promise.all([import("@earendil-works/pi-ai/providers/all"), import("./local-models.js")]);
  const listed = withLocalModels(builtinModels()).getModels(vendor as never).filter((model) => (model.type ?? "chat") === "chat" && !isUnreleased(vendor, model.id)).map((model) => model.id);
  return [...new Set([...featured, ...currentIds(listed)])];
}

/** The vendors whose models `harness` runs on `env`: pi any; an adapter harness (its facts on the table, factsOf), its
 *  wire's vendor; one billed to its own plan, none of ours. */
const vendorsOf = (env: NodeJS.ProcessEnv, harness: string): readonly string[] => {
  const facts = factsOf(env, harness);
  if (!facts) return FEATURED.map((p) => p.vendor);
  const settings = wireOf(facts.wire);
  return settings ? [settings.vendor] : [];
};

/** A vendor's name in OpenRouter's ids where it is not the vendor's own. */
const OPENROUTER_VENDOR: Readonly<Record<string, string>> = Object.freeze({ particle: "particle-ai", xai: "x-ai" });
/** A model's id on OpenRouter where it is not the vendor's own (Anthropic's dotted names aside: openRouterName), by
 *  `vendor/id`: DeepSeek's API names its current Flash `deepseek-flash`, OpenRouter by its version. */
const OPENROUTER_ID: Readonly<Record<string, string>> = Object.freeze({ "deepseek/deepseek-flash": "deepseek-v4.1-flash" });

/** `vendor`'s model `id` in the form this server runs it: `vendor/id` on the vendor's own key, or through OpenRouter
 *  (`openrouter/vendor/id`, Anthropic's id in OpenRouter's dotted name) when OpenRouter's key is the only one here. */
export function formOf(env: NodeJS.ProcessEnv, vendor: string, id: string): string {
  const row = MODEL_KEYS.find((r) => r.id === vendor);
  if (row && !env[row.field] && env.OPENROUTER_API_KEY) return `openrouter/${OPENROUTER_VENDOR[vendor] ?? vendor}/${vendor === "anthropic" ? openRouterName(id) : OPENROUTER_ID[`${vendor}/${id}`] ?? id}`;
  return `${vendor}/${id}`;
}

/** The models offered for `harness` on this server, each in the form it takes, before the harness's own catalog is asked
 *  (harness.ts harnessOffers drops those it does not run). Behind serve's gateway every id is the gateway's own string, so
 *  the host's tier models, and the harness's own default (harnessModelOf), stand for what it runs; with the faux model none
 *  is offered. */
export async function pickerCandidates(env: NodeJS.ProcessEnv, harness: string): Promise<string[]> {
  // A harness billed to its own plan (Cursor) runs its vendor's models, listed by its vendor for its owner's key alone: its
  // entry's default is offered (harness.ts harnessOffers' default_model), and none of ours.
  const facts = factsOf(env, harness);
  if (env[FAUX_ENV] || (facts && !wireOf(facts.wire))) return [];
  // The gateway serves the harnesses whose wire goes through it (pi, and the OpenAI Responses wire: providerFor); the
  // Anthropic Messages wire never does, so Claude is offered Anthropic's models on its own key.
  if (env.AGENT_MODEL_BASE_URL && facts?.wire !== "anthropic-messages") return [...new Set([harnessModelOf(env, harness), env.AGENT_MODEL, env.AGENT_MODEL_FAST, env.AGENT_MODEL_STRONG].filter((id): id is string => Boolean(id)))];
  const vendors = vendorsOf(env, harness);
  // Signed in to a ChatGPT plan, its models first for a harness that runs on it (`chatgpt/<model-id>`).
  const plan = PLAN_HARNESSES.includes(harness) && signedIn(env) ? (planOf(env)?.models ?? []).map((id) => `${PLAN_PROVIDER}/${id}`) : [];
  const offered = await Promise.all(FEATURED.filter((p) => vendors.includes(p.vendor)).map(async (p) => (await pickableOf(p.vendor)).map((id) => formOf(env, p.vendor, id))));
  // A vendor's model in OpenRouter's form that OpenRouter does not serve yet (an `unreleased` openrouter row of
  // local-models.ts) is not offered, though its vendor's own key would be.
  const { isUnreleased } = await import("./local-models.js");
  return [...plan, ...offered.flat().filter((ref) => !(ref.startsWith("openrouter/") && isUnreleased("openrouter", ref.slice("openrouter/".length))))];
}

/** A model a person may pick that runs at $0 (local-models.ts isFree, the kernel's freeModel on its catalog price: all
 *  zeros, every tier's too), in the form it takes, with its context window in tokens. */
export type FreeModel = { id: string; context_window: number };

/** The free models offered for `harness` on this server, besides pickerCandidates' (harness.ts harnessOffers drops those
 *  it does not run): the models of the Ollama here (ollama-provider.ts, `ollama/<tag>`, each at $0 on this machine, in
 *  Ollama's order) on pi and on every harness whose wire the route translates them onto (wires.ts routed: Anthropic's
 *  Messages), then, on pi, with OpenRouter's key, OpenRouter's chat models whose catalog price is all zeros (pi-ai's own
 *  and serve's ADDED_MODELS), by id. None for a harness on any other wire (it runs its own wire's vendor), behind a gateway
 *  (its ids are its own) or with the faux model. */
export async function freeCandidates(env: NodeJS.ProcessEnv, harness: string): Promise<FreeModel[]> {
  const facts = factsOf(env, harness);
  if (env[FAUX_ENV] || env.AGENT_MODEL_BASE_URL) return [];
  const [{ builtinModels }, { withLocalModels, isFree }, { contextOf, OLLAMA_PROVIDER, ollamaModels }] = await Promise.all([import("@earendil-works/pi-ai/providers/all"), import("./local-models.js"), import("./ollama-provider.js")]);
  if (facts && !routed(facts.wire, { provider: OLLAMA_PROVIDER })) return [];
  const local = (await ollamaModels(env)).filter((model) => model.capabilities.includes("completion")).map((model) => ({ id: `${OLLAMA_PROVIDER}/${model.name}`, context_window: contextOf(model, env) }));
  if (facts || !env.OPENROUTER_API_KEY) return local;
  return [...local, ...withLocalModels(builtinModels()).getModels("openrouter").filter(isFree)
    .map((model) => ({ id: `openrouter/${model.id}`, context_window: model.contextWindow }))
    .sort((a, b) => a.id.localeCompare(b.id))];
}

/** A model id with its spelling taken out (case, spaces, dots, dashes), and the provider's segments off. */
const spelled = (given: string): string => (given.split("/").pop() ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Whether `a` becomes `b` by one edit: a letter added, dropped or changed, or two side by side swapped. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const rest = (skipA: number, skipB: number): boolean => a.slice(i + skipA) === b.slice(i + skipB);
  if (a.length !== b.length) return a.length > b.length ? rest(1, 0) : rest(0, 1);
  return rest(1, 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(2, 2));
}

/** The model `given` most likely means, in the form this harness takes, or undefined when none is obvious: the same id
 *  with a dot for a dash or the other way, a missing provider, or a name without its `claude-` ("Sonnet 5.5"); failing
 *  those, the one id a single typo away ("gpt-6.1-sool", "claude-opsu-5-5"), named only when no other id is as near. */
export function likelyModel(env: NodeJS.ProcessEnv, harness: string, given: string): string | undefined {
  const wanted = spelled(given);
  if (!wanted) return undefined;
  const vendors = vendorsOf(env, harness);
  for (const { vendor, ids } of FEATURED) {
    if (!vendors.includes(vendor)) continue;
    const id = ids.find((each) => spelled(each) === wanted || spelled(each).endsWith(`-${wanted}`));
    if (id) return formOf(env, vendor, id);
  }
  const near = FEATURED.filter(({ vendor }) => vendors.includes(vendor)).flatMap(({ vendor, ids }) =>
    ids.filter((each) => [spelled(each), spelled(each).replace(/^claude-/, "")].some((form) => oneEditApart(form, wanted))).map((id) => formOf(env, vendor, id)));
  return near.length === 1 ? near[0] : undefined;
}

/** What a refusal says of a model named in a form `harness` does not take: the form it takes, with examples this server
 *  can run, and the likely id when one is obvious. `host`: the name is the server's own default, not the revision's. No
 *  word of the catalog behind it: a person's words. */
export function modelFormWhy(env: NodeJS.ProcessEnv, harness: string, named: string, host: boolean): string {
  const likely = likelyModel(env, harness, named);
  const subject = host ? `The server's default model ${named} is not one` : `${named} is not a model`;
  return `${modelShape(env, harness)}: ${subject} ${harness} runs here.${likely && likely !== named ? ` Did you mean ${likely}?` : ""}`;
}

/** "On pi, a model is <provider>/<model id>, like A or B": the forms this server can run, each of the harness's first
 *  vendor's everyday model, the vendor's own and OpenRouter's. Only the forms a key here runs; with neither key both, since
 *  either key makes one run. A harness billed to its own plan (Cursor: its wire `plan`, so no vendor of ours) takes its
 *  own form, `<harness>/<model id>`, a model its vendor lists for its owner's key, like its own default. */
export function modelShape(env: NodeJS.ProcessEnv, harness: string): string {
  const facts = factsOf(env, harness);
  const first = FEATURED.find((p) => vendorsOf(env, harness).includes(p.vendor));
  const id = first?.ids[0];
  if (!first || !id) return `On ${harness}, a model is ${harness}/<model id> (one ${facts?.label ?? harness} lists for your key), like ${harness}/${CURSOR_DEFAULT_MODEL}`;
  const key = MODEL_KEYS.find((r) => r.id === first.vendor)?.field;
  const own = Boolean(key && env[key]);
  const router = Boolean(env.OPENROUTER_API_KEY);
  const shown = [...(own || !router ? [`${first.vendor}/${id}`] : []), ...(router || !own ? [`openrouter/${OPENROUTER_VENDOR[first.vendor] ?? first.vendor}/${first.vendor === "anthropic" ? openRouterName(id) : id}`] : [])];
  return `On ${harness}, a model is <provider>/<model id>, like ${shown.join(" or ")}`;
}
