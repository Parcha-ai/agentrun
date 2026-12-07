// Antigravity's agy on this server: installed by its owner (`<data>/harnesses/agy/antigravity`, by `agentrun harness
// install agy`), held to its pinned binary (harness-owned.ts). Its model is a Gemini model of serve's model gateway
// alone (provider.ts providerFor), one of those its package lists (AGY_MODELS), the first by default.
import { acpPackage } from "./acp-package.js";
import { ownerInstalled } from "./harness-owned.js";
import { MODEL_PROVIDER } from "./model.js";
import type { ModelChoice } from "./provider.js";

export const AGY_ID = "agy";

/** agy as an owner-installed harness: its pin, its install line and its not-installed code are its package's. */
export const AGY = ownerInstalled({ id: AGY_ID, label: "Antigravity", pin: (acp) => acp.AGY_PIN!, installLine: (acp) => acp.AGY_INSTALL!, notInstalled: (acp) => acp.AGY_NOT_INSTALLED! });

export const { hidden: agyHidden, missing: agyMissing, ownedLook: agyOwnedLook } = AGY;

/** The gateway's Gemini models agy runs (its package's AGY_MODELS), the first its default; none without the package. */
export const agyModels = (): readonly string[] => acpPackage()?.AGY_MODELS ?? [];

/** The provider prefix of a Gemini model OpenRouter serves, as a revision names it: `openrouter/google/<id>`. */
export const AGY_OPENROUTER = "openrouter/google/";

/** agy's model for `ref` (`agent-model/<id>`, or the id alone; none: the first of agyModels), or why there is none: on
 *  serve's gateway (AGENT_MODEL_BASE_URL), and only one of agyModels. `route`: the caller's proxy forwards with the
 *  route's fetch (a pane's), so with no gateway the model may be one of agyModels as OpenRouter serves it
 *  (`openrouter/google/<id>`, the first by default), through the route's translation onto Gemini's API on the server's
 *  OpenRouter key (provider.ts providerFor). agy's pane and its own harness (its ACP adapter, whose proxy forwards with
 *  the fetch its launch hands it: its facts' forwardsRoute) both ask for the route. */
export function agyModel(env: NodeJS.ProcessEnv, ref: string | undefined, ask: { readonly route?: boolean } = {}): ModelChoice {
  const models = agyModels();
  if (!env.AGENT_MODEL_BASE_URL && ask.route === true) {
    if (!env.OPENROUTER_API_KEY) return { why: "Antigravity runs Gemini models on AgentRun's model gateway (AGENT_MODEL_BASE_URL) or through OpenRouter (OPENROUTER_API_KEY), and this host sets neither.", host: true };
    const named = ref ?? `${AGY_OPENROUTER}${models[0] ?? ""}`;
    const id = named.startsWith(AGY_OPENROUTER) ? named.slice(AGY_OPENROUTER.length) : "";
    if (!models.includes(id)) return { why: `Antigravity runs ${models.map((m) => `${AGY_OPENROUTER}${m}`).join(", ")} on this host; ${named || "no model"} is not one.`, host: false, needs: "model" };
    return { model: { provider: "openrouter", modelId: `google/${id}` } };
  }
  if (!env.AGENT_MODEL_BASE_URL) return { why: "Antigravity runs Gemini models on AgentRun's model gateway (AGENT_MODEL_BASE_URL), which this host does not set.", host: true };
  const named = ref ?? models[0];
  const id = named === undefined ? "" : named.startsWith(`${MODEL_PROVIDER}/`) ? named.slice(MODEL_PROVIDER.length + 1) : named;
  if (!models.includes(id)) return { why: `Antigravity runs ${models.map((m) => `${MODEL_PROVIDER}/${m}`).join(", ")}; ${named ?? "no model"} is not one.`, host: false, needs: "model" };
  return { model: { provider: MODEL_PROVIDER, modelId: id } };
}
