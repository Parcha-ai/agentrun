// The names this server knows by itself: the models its price lists hold, and the providers, GPU types and kinds of
// computer it offers. A usage read whose run's cut is not made yet (not-ready.ts) serves a name only when the whole of it
// is one of these: never a part, never another spelling. Any other name could be a run's own word.
import { PROVIDERS, SETTING_KIND_NAMES } from "@parcha/agentrun-computer";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { JEV_CHARGERS } from "./absorbed.js";
import { PLAN_PROVIDER } from "./chatgpt-plan.js";
import { CLAUDE_LOGIN_PROVIDER } from "./claude-login.js";
import { withLocalModels } from "./local-models.js";
import { MODEL_PROVIDER } from "./model.js";
import { hostModelPrices } from "./model-prices.js";
import { budgetProviders, computePrices, WEB_ENGINES } from "./prices.js";

export type OwnNames = { readonly models: ReadonlySet<string>; readonly providers: ReadonlySet<string>; readonly gpus: ReadonlySet<string>; readonly kinds: ReadonlySet<string> };

/** Each model of the built-in catalog, by its id and by `provider/id`. Read once: the catalog is the build's. */
let catalog: readonly string[] | undefined;
const catalogNames = (): readonly string[] => (catalog ??= withLocalModels(builtinModels()).getModels().flatMap((model) => [model.id, `${model.provider}/${model.id}`]));

export function ownNames(env: NodeJS.ProcessEnv): OwnNames {
  const host = hostModelPrices(env);
  const models = [...catalogNames(), ...(host && "prices" in host ? host.prices.keys() : [])];
  return {
    models: new Set(models.flatMap((name) => [name, `${MODEL_PROVIDER}/${name}`])),
    providers: new Set([...budgetProviders(env), ...WEB_ENGINES, ...JEV_CHARGERS, PLAN_PROVIDER, CLAUDE_LOGIN_PROVIDER]),
    gpus: new Set([
      ...computePrices(env).flatMap((row) => (row.gpu_type === null ? [] : [row.gpu_type])),
      ...PROVIDERS.flatMap((entry) => entry.capabilities.flatMap((one) => one.gpu?.types ?? [])),
    ]),
    kinds: new Set(SETTING_KIND_NAMES),
  };
}
