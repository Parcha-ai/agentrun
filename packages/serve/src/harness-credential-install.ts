/** Native credentials bind to the supported adapter, recipe and immutable installed tree. */
import { createHash } from "node:crypto";
import { acpPackage } from "./acp-package.js";
import { CURSOR, cursorLimitsOf } from "./harness-cursor.js";
import { recipeDefinitionOf } from "./harness-table.js";
import { checkedOf, installHolds, loadRecipe, recipeInstall, resolveRecipe, type RecipeInstall } from "./harness-recipe.js";
import { canonical } from "./store/agent-body.js";
import { DATA_ENV } from "./server-fs.js";
import type { CredentialHarness, HarnessCredentialReason } from "./harness-credential.js";

export type NativeCredentialInstall = {
  readonly fingerprint: string;
  readonly checked: boolean;
  readonly recipe?: { readonly loaded: ReturnType<typeof loadRecipe>; readonly data: string; readonly install: RecipeInstall };
};
export type NativeCredentialInstallation = NativeCredentialInstall | { readonly reason: HarnessCredentialReason };
const digest = (value: unknown): string => createHash("sha256").update("agentrun.native-provider.install.v1\0").update(canonical(value)).digest("hex");

/** No downloads, provider calls or sign-in reads. A tenant key is never considered an installation check. */
export async function nativeCredentialInstallation(runtime: CredentialHarness, data: string, env: NodeJS.ProcessEnv): Promise<NativeCredentialInstallation> {
  const acp = acpPackage();
  if (!acp) return { reason: "installation_missing" };
  if (runtime === "cursor") {
    const platform = acp.acpPlatform(), release = acp.pinnedRelease(acp.CURSOR_PIN, platform, true);
    const found = await CURSOR.missing({ ...env, [DATA_ENV]: data });
    if (!release?.treeSha256 || "missing" in found) return { reason: "installation_missing" };
    const recipe = acp.cursorRecipe({ command: "/agentrun/verified-native-binary", limits: cursorLimitsOf(acp, env) });
    return { fingerprint: digest({ runtime, platform, release, recipe }), checked: true };
  }
  const entry = recipeDefinitionOf(env, runtime);
  if (!entry || entry.loaded.sha256 !== loadRecipe(resolveRecipe("antigravity").file).sha256) return { reason: "installation_missing" };
  const { recipe } = entry.loaded;
  if (recipe.model.billing !== "plan" || recipe.keys.length !== 1 || recipe.keys[0] !== "ANTIGRAVITY_GEMINI_API_KEY"
    || recipe.keyEnv.ANTIGRAVITY_GEMINI_API_KEY !== "GEMINI_API_KEY" || recipe.keyMethod !== "gemini-api-key") return { reason: "installation_missing" };
  const install = recipeInstall(entry.data, recipe, entry.loaded.file, env);
  if ("code" in install || await installHolds(install)) return { reason: "installation_missing" };
  const note = checkedOf(entry.data, runtime), checked = note?.recipe === entry.loaded.sha256 && note.tree === install.tree.sha256 && note.platform === install.platform;
  return { fingerprint: digest({ runtime, recipe: entry.loaded.sha256, platform: install.platform, tree: install.tree.sha256, release: install.release }), checked,
    recipe: { ...entry, install } };
}
