// Antigravity's agy CLI as an AgentRun harness: its recipe (recipes/agy.json), loaded and typed, and the adapter a host
// builds from it on a pinned binary. Written for AgentRun.
//
// What the recipe holds was measured on agy 1.5.14 over ACP, behind a recording Gemini origin:
//  - `agy acp --disable-telemetry` in a private HOME, signed in with `gemini-api-key` on the proxy's key; it reads its
//    Gemini origin from GOOGLE_GEMINI_BASE_URL and its key from GEMINI_API_KEY, both the proxy's (geminiProxy), never
//    the recipe's;
//  - every tool of agy's own that has effects (run_command, write_file, edit_file, run_workflow, a subagent's or a
//    swarm's command, a read outside its folder) asks over ACP first, and its settings.json rules are not applied to an
//    ACP client's requests: the recipe refuses each at once (ownTools "refused"), and the proxy offers the model none of
//    them (gemini-proxy.ts);
//  - at its start it runs every server `<cwd>/.agents/mcp_config.json` lists, unasked: its folder is the session's own,
//    emptied at each start (work "fresh"), and HOME is wiped at each start as for every recipe;
//  - its sessions in `$HOME/.gemini/antigravity-cli/conversations`, mirrored so another runner's agy loads them, on
//    file storage (AGY_ACP_FORCE_FILE_STORAGE), its own update check off (AGY_CLI_DISABLE_AUTO_UPDATE=true: agy reads no other value), and every other
//    request it would send through HTTP(S)_PROXY to a dead loopback port, loopback exempt;
//  - session/load and MCP over http declared (agy takes it unadvertised: quirks.mcpHttp), so it starts no bridge; our MCP
//    calls tied to its permission asks by their title.
// The run's model is set with session/set_model as `<model>-high` (AGY_LEVEL); its requests name the model alone.
import type { AgentAdapter } from "@parcha/agentrun-kernel";
import { acpAdapter, type AcpAdapterOptions } from "./adapter.js";
import { AGY_LEVEL, AGY_MODELS } from "./agy-facts.js";
import { recipeFile } from "./goose.js";
import { geminiProxy, type GeminiProxyOptions } from "./host/gemini-proxy.js";
import { AGY_PIN, pinnedRelease, unpinned, verifyPinnedBinary, verifyPinnedBinaryAsync } from "./pinned-binary.js";
import { recipeProblems, type AcpRecipe } from "./recipe.js";

/** The variables the proxy sets (GOOGLE_GEMINI_BASE_URL, GEMINI_API_KEY): the recipe file never names them. */
const SET_ELSEWHERE: ReadonlySet<string> = new Set(["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"]);

export interface AgyRecipeOptions {
  /** The agy binary, absolute: one that met its pin (verifyPinnedBinary). */
  command: string;
  /** The run's model, as the gateway names it: one of AGY_MODELS. */
  model: string;
}

/** agy's recipe for one run: its file, with the binary and the run's model at agy's level. Refused when it could not
 *  run, a model outside AGY_MODELS among the reasons. */
export function agyRecipe(options: AgyRecipeOptions): AcpRecipe {
  if (!AGY_MODELS.includes(options.model)) throw new Error(`acp: agy runs ${AGY_MODELS.join(", ")}; ${JSON.stringify(String(options.model).slice(0, 80))} is not one`);
  const file = recipeFile("agy");
  const named = Object.keys(file.env ?? {}).filter((name) => SET_ELSEWHERE.has(name));
  if (named.length) throw new Error(`acp: the agy recipe file names ${named.join(", ")}, which the proxy sets`);
  if (file.ownTools !== "refused" || file.work !== "fresh") throw new Error('acp: the agy recipe file must refuse agy\'s own tools (ownTools "refused") and start it in a fresh folder (work "fresh")');
  const recipe: AcpRecipe = { ...file, command: options.command, model: `${options.model}-${AGY_LEVEL}` };
  const problems = recipeProblems(recipe);
  if (problems.length) throw new Error(`acp: the agy recipe cannot run: ${problems.join("; ")}`);
  return recipe;
}

export interface AgyAdapterOptions extends Omit<AcpAdapterOptions, "recipe" | "proxy" | "beforeStart">, Omit<GeminiProxyOptions, "log"> {
  /** The agy binary, absolute. Its sha256 is checked when the adapter is made and again before every start of an agy
   *  process (a restart included), and it is never run for the check. */
  binary: string;
  /** The sha256 it must have. Default: the pin's for this platform (AGY_PIN), refused with ACP_BINARY_UNPINNED where
   *  the pin has none. */
  sha256?: string;
}

/** agy as a harness adapter (id `agy`): its pinned binary checked, its recipe for the run's model, and a Gemini model
 *  proxy of its own for each agy process, on the session's booking. */
export function agyAdapter(options: AgyAdapterOptions): AgentAdapter {
  const { binary, sha256, model, provider, price, maxOutputTokens, fetch, ...rest } = options;
  const pinned = sha256 ?? pinnedRelease(AGY_PIN)?.binarySha256;
  if (!pinned) throw unpinned("agy", AGY_PIN.version);
  verifyPinnedBinary(binary, pinned);
  return acpAdapter({
    ...rest,
    recipe: agyRecipe({ command: binary, model }),
    // Checked again before each process starts: a binary replaced since the adapter was made never runs unchecked.
    beforeStart: (command) => verifyPinnedBinaryAsync(command, pinned),
    proxy: geminiProxy({ model, provider, ...(price ? { price } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}), ...(fetch ? { fetch } : {}), ...(rest.log ? { log: rest.log } : {}) }),
  });
}
