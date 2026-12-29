// Muse Code as an AgentRun harness: its recipe (recipes/muse.json), loaded and typed, and the adapter a host builds from
// it on a pinned binary. Written for AgentRun.
//
// What the recipe holds was measured on Muse 1.5.1 over ACP, behind a recording Responses origin:
//  - `muse acp --disable-shell --disable-write --trust-workspace` in a private HOME. Its settings.json (museSettings,
//    written once the proxy is up) points it at the proxy's URL with `auth: "bearer"`, which sends META_API_KEY, the
//    proxy's key, as is: no credential process. It names the run's model alone, its toolset our MCP server's tools alone
//    (`mcp__<server>__*`), and turns off its telemetry, web search and fetch, feedback, contributor mode and reminder
//    observers;
//  - it takes our MCP server only in a trusted workspace, and a trusted one reads AGENTS.md from every folder up to the
//    nearest `.git`: its folder is the session's own, emptied at each start (work "fresh"), with an empty `.git` of its
//    own (quirks.workMarker), both read-only and checked again before each session and prompt;
//  - in its default permission mode it asks over ACP before each tool call, naming the call by its toolCallId alone: a
//    call its tool_call named as one of ours is allowed once (quirks.permissionTie "toolCallId"), the bridge asking the
//    run's gate at the MCP call; any other is refused (ownTools "refused"). Its approval judge is off
//    (MUSE_DISABLE_APPROVAL_JUDGE), and the proxy refuses any side call that still comes;
//  - its sandbox probe pointed at a path that does not exist (TBH_LINUX_SANDBOX_EXE), so it starts no process of its
//    own, and every request it would send through HTTP(S)_PROXY to a dead loopback port, loopback exempt; its own update
//    off (MUSE_NO_AUTO_UPDATE);
//  - its sessions in `$XDG_DATA_HOME/muse/sessions`, mirrored so another runner's Muse loads them (session/load),
//    our MCP server under one name across a run's starts (mcpConfigs, server-name.ts): a resumed session's model may
//    call our tools as its history spells them, and any other name ends the run.
import type { AgentAdapter } from "@parcha/agentrun-kernel";
import { acpAdapter, type AcpAdapterOptions } from "./adapter.js";
import { MCP_SERVER } from "./calls.js";
import { recipeFile } from "./goose.js";
import { MUSE_CONTEXT_LIMIT, museProxy, type MuseProxyOptions } from "./host/muse-proxy.js";
import { STEP_ENDS } from "./host/failing-step.js";
import { MUSE_MODELS } from "./muse-facts.js";
import { MUSE_PIN, pinnedRelease, unpinned, verifyPinnedBinary, verifyPinnedBinaryAsync } from "./pinned-binary.js";
import { recipeProblems, type AcpRecipe } from "./recipe.js";

/** Where Muse reads its settings, in its private HOME (`$XDG_CONFIG_HOME/muse/settings.json`). */
export const MUSE_SETTINGS = ".config/muse/settings.json";

/** Muse 1.5.1's reminder observers, each turned off by name: an unknown name is taken and does nothing. */
const MUSE_REMINDERS = ["goal-reminder", "memory-reminder", "skill-reminder", "todo-reminder", "verify-reminder", "scope-reminder"];

/** The variables the proxy sets (META_API_KEY): the recipe file never names them. */
const SET_ELSEWHERE: ReadonlySet<string> = new Set(["META_API_KEY"]);

/** Muse's settings for one start: the proxy at `baseUrl` with its key as the bearer, the run's `model` the one its catalog
 *  lists, its toolset the tools of our MCP server (`server`, this start's name) alone, and its own extras off. */
export function museSettings(options: { model: string; baseUrl: string; server: string; contextLimit?: number }): string {
  const { model, baseUrl, server, contextLimit = MUSE_CONTEXT_LIMIT } = options;
  return `${JSON.stringify({
    schema_version: 1,
    provider: "meta",
    model,
    endpoint_transport: { base_url: baseUrl, auth: "bearer" },
    model_catalog: [{ provider_id: "meta", profile_id: "tbh", model_id: model, context_limit: contextLimit, is_default: true }],
    telemetry: { enabled: false },
    tui: { feedback_enabled: false },
    tools: { web_search: { mode: "off" }, web_fetch: { enabled: false } },
    contributor_mode_enabled: false,
    // Its bundled skills: a run has no tool that loads one, so its model is not told of them.
    skills: { activation: { default: "off" } },
    run: { toolset: [`mcp__${server}__*`], reminder_observers: Object.fromEntries(MUSE_REMINDERS.map((name) => [name, { enabled: false }])) },
  }, null, 2)}\n`;
}

export interface MuseRecipeOptions {
  /** The Muse binary, absolute: one that met its pin (verifyPinnedBinary). */
  command: string;
  /** The run's model, as the gateway names it: one of MUSE_MODELS. */
  model: string;
}

/** Muse's recipe for one run: its file, with the binary. Refused when it could not run, a model outside MUSE_MODELS
 *  among the reasons. The model itself is in its settings (museSettings), never chosen over ACP. */
export function museRecipe(options: MuseRecipeOptions): AcpRecipe {
  if (!MUSE_MODELS.includes(options.model)) throw new Error(`acp: Muse runs ${MUSE_MODELS.join(", ")}; ${JSON.stringify(String(options.model).slice(0, 80))} is not one`);
  const file = recipeFile("muse");
  const named = Object.keys(file.env ?? {}).filter((name) => SET_ELSEWHERE.has(name));
  if (named.length) throw new Error(`acp: the Muse recipe file names ${named.join(", ")}, which the proxy sets`);
  if (file.ownTools !== "refused" || file.work !== "fresh" || file.quirks?.workMarker !== ".git") throw new Error('acp: the Muse recipe file must refuse Muse\'s own tools (ownTools "refused") and start it in a fresh folder that ends its walk up (work "fresh", quirks.workMarker ".git")');
  // The turn its proxy ends for a step that kept failing (failingStep) says so in our words alone, without Muse's around them.
  const recipe: AcpRecipe = { ...file, command: options.command, refusals: [...(file.refusals ?? []), ...[...STEP_ENDS].map(([words, code]) => ({ says: words, code, words }))] };
  const problems = recipeProblems(recipe);
  if (problems.length) throw new Error(`acp: the Muse recipe cannot run: ${problems.join("; ")}`);
  return recipe;
}

/** The most UTF-8 bytes of a tool's result handed to Muse 1.5.1: past its own limit it gives its model a preview and the
 *  name of a file no tool here reads, so our own note of the cut would never arrive. */
const RESULT_MAX_BYTES = 30_000;

export interface MuseAdapterOptions extends Omit<AcpAdapterOptions, "recipe" | "proxy" | "beforeStart" | "resultMaxBytes" | "turnShare">, Omit<MuseProxyOptions, "log"> {
  /** The Muse binary, absolute. Its sha256 is checked when the adapter is made and again before every start of a Muse
   *  process (a restart included), and it is never run for the check. */
  binary: string;
  /** The sha256 it must have. Default: the pin's for this platform (MUSE_PIN), refused with ACP_BINARY_UNPINNED where
   *  the pin has none. */
  sha256?: string;
}

/** Muse as a harness adapter (id `muse`): its pinned binary checked, its recipe, and a Responses model proxy of its own
 *  for each Muse process, on the session's booking, whose URL its settings name. */
export function museAdapter(options: MuseAdapterOptions): AgentAdapter {
  const { binary, sha256, model, provider, price, maxOutputTokens, contextLimit, stepFailingMs, fetch, ...rest } = options;
  const pinned = sha256 ?? pinnedRelease(MUSE_PIN)?.binarySha256;
  if (!pinned) throw unpinned("Muse Code", MUSE_PIN.version);
  verifyPinnedBinary(binary, pinned);
  const proxy = museProxy({ model, provider, ...(price ? { price } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}), ...(contextLimit ? { contextLimit } : {}), ...(stepFailingMs === undefined ? {} : { stepFailingMs }), ...(fetch ? { fetch } : {}), ...(rest.log ? { log: rest.log } : {}) });
  return acpAdapter({
    ...rest,
    resultMaxBytes: RESULT_MAX_BYTES,
    turnShare: false,
    recipe: museRecipe({ command: binary, model }),
    // Checked again before each process starts: a binary replaced since the adapter was made never runs unchecked.
    beforeStart: (command) => verifyPinnedBinaryAsync(command, pinned),
    proxy: async (session) => {
      const started = await proxy(session);
      return { env: started.env, close: started.close, failed: started.failed, nothing: started.nothing, begin: started.begin, admit: started.admit, files: { [MUSE_SETTINGS]: museSettings({ model, baseUrl: started.baseUrl, server: session.server ?? MCP_SERVER, ...(contextLimit ? { contextLimit } : {}) }) } };
    },
  });
}
