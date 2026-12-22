// Muse Code on this server: installed by its owner (`<data>/harnesses/muse/muse`, by `agentrun harness install muse`),
// held to its pinned binary (harness-owned.ts). Its model is a Meta model of serve's model gateway alone, on the Responses
// API (provider.ts providerFor), one of those its package lists (MUSE_MODELS), the first by default.
import { acpPackage } from "./acp-package.js";
import { ownerInstalled } from "./harness-owned.js";
import { MODEL_PROVIDER } from "./model.js";
import type { ModelChoice } from "./provider.js";

export const MUSE_ID = "muse";

/** Muse as an owner-installed harness: its pin, its install line and its not-installed code are its package's. */
export const MUSE = ownerInstalled({ id: MUSE_ID, label: "Muse Code", pin: (acp) => acp.MUSE_PIN!, installLine: (acp) => acp.MUSE_INSTALL!, notInstalled: (acp) => acp.MUSE_NOT_INSTALLED! });

export const { hidden: museHidden, missing: museMissing, ownedLook: museOwnedLook } = MUSE;

/** The gateway's Meta models Muse runs (its package's MUSE_MODELS), the first its default; none without the package. */
export const museModels = (): readonly string[] => acpPackage()?.MUSE_MODELS ?? [];

/** Muse's model for `ref` (`agent-model/<id>`, or the id alone; none: the first of museModels), or why there is none: on
 *  serve's gateway (AGENT_MODEL_BASE_URL), and only one of museModels. */
export function museModel(env: NodeJS.ProcessEnv, ref: string | undefined): ModelChoice {
  const models = museModels();
  if (!env.AGENT_MODEL_BASE_URL) return { why: "Muse Code runs Meta models on AgentRun's model gateway (AGENT_MODEL_BASE_URL), which this host does not set.", host: true };
  const named = ref ?? models[0];
  const id = named === undefined ? "" : named.startsWith(`${MODEL_PROVIDER}/`) ? named.slice(MODEL_PROVIDER.length + 1) : named;
  if (!models.includes(id)) return { why: `Muse Code runs ${models.map((m) => `${MODEL_PROVIDER}/${m}`).join(", ")}; ${named ?? "no model"} is not one.`, host: false, needs: "model" };
  return { model: { provider: MODEL_PROVIDER, modelId: id } };
}
