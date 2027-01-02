// The tool plane: the capabilities a pack or a revision may grant, the providers a user may pick for the two that reach
// the web, and what each resolves to on a run. A capability resolves in one order: (1) the provider the user picked, the
// agent's own (`definition.tool_settings`) over the server's (`PUT /v2/settings/tools`), optional; (2) Firecrawl on its
// key where the server holds one (env or saved, which then bills it), else Parallel where the server holds its key; (3)
// the keyless fallback: Firecrawl's public keyless MCP endpoint (@parcha/agentrun-web providers/firecrawl-keyless.ts),
// with Exa's (packages/web/src/providers/exa-keyless.ts) behind it for web_search and the guarded direct fetch behind it for web_fetch.
// A keyed provider's web_fetch has the guarded direct fetch behind it. Both tools' `auto` order is one table,
// DEFAULT_WEB_ORDER. Through Firecrawl web_fetch sends each URL to a third party, and its
// `why` says so; a URL the public-host guard refuses never goes (web-fetch.ts). The native search, a harness's own
// (Claude's WebSearch, Codex's live search) or on pi one request to the run's own model provider with its hosted search
// (hosted-search.ts), runs only where it is picked, `native`: `auto` never resolves to it, on any harness.
// `off` turns web_search off. web_search's default, `auto`, is that order; a pick of `native` is native only,
// unavailable where there is none, never a keyless search. A grant names a capability, never a provider. A pick of firecrawl
// without FIRECRAWL_API_KEY, or of parallel without PARALLEL_API_KEY, resolves unavailable, never to something else. The server resolves a run's tools at its first
// launch, from its pinned revision and the settings then, keeps them for the run's life (runs.ts), and hands the run's
// process the outcome as a non-secret description (TOOL_PLANE_ENV): the run reads its tools' providers there, never from
// a request.
//
// Each tool also has a permission, the tool gate's (tool-gate.ts): allow, ask or deny, the agent's over the server's over
// the owner's default (a built-in kernel tool allow, a third-party catalog tool ask, told apart by its name), read by
// the gate's one rule, permissionOf. A capability set to deny resolves to no provider where it is shown; under ask, a
// harness's own search (inside its CLI, where no call can wait for a person) gives way to the kernel's. A run is never
// told a deny: its Plane resolves a denied capability as under ask, and the gate, which reads the permission at each
// call, is the one place that refuses it, so a deny lifted mid-run is lifted at the next call.
import { FAL_TOOL, falModelsIssues } from "./fal-gateway-models.js";
import { teamListIssues } from "./team-list.js";
import { META_TOOLS } from "./meta-tool-names.js";
import { blurbOf, isAskable, isTableTool, tableTools } from "./tool-list.js";
import { PROVIDERS as COMPUTER_PROVIDERS } from "@parcha/agentrun-computer";
import { decisionKeysOf, jevWebWhy, PARALLEL_KEY_ENV } from "./decisions.js";
import { pageGuardFrom, webJevOff } from "./env-switch.js";
import type { RunLaunch } from "./run-launch.js";
import { DEEPSEEK_SEARCH_KEY_ENV, FIRECRAWL_KEY_ENV, keyNeeded } from "./key-words.js";
import type { InputIssue } from "./errors.js";
import type { Settings } from "./store/index.js";
import { DEFAULT_HARNESS, HARNESSES, type HarnessId } from "./harness.js";
import type { AdapterFacts } from "@parcha/agentrun-kernel";
import type { FetchProvider, SearchProvider } from "@parcha/agentrun-web";
import { factsOf as tableFactsOf, harnessOf } from "./harness-table.js";
import { viaOpenRouter, wireOf } from "./provider.js";
import { routedId } from "./wires.js";
import { savedIn } from "./secrets.js";
import { hostModel } from "./model.js";
import { NEEDS_A_COMPUTER, NO_SHELL, type ShellPlace } from "@parcha/agentrun-kernel/kernel";
import { loadSavedBy, type SavedBy, savedByAfter, TOOL_SETTINGS_SAVED_BY_KEY } from "./tool-settings-saved-by.js";
import { canonicalPin, defaultPermission, isPinKeys, MAX_PIN_ARGS, MAX_PIN_CHOICES, type Permission, PERMISSIONS, permissionFrom, permissionOf, type Pin, SETTINGS_UNREAD, SHELL_FAMILY, type ToolEffect } from "./tool-gate.js";
import { BASH_POLICIES, type BashPolicy } from "./bash-read-only.js";
import { EMAIL_SCOPES, SCOPED_TOOLS, SCOPED_WORDS } from "./email/names.js";
import { isCatalogName, isMcpName, mcpNameOf, parseToolName } from "./tool-names.js";
import { type FileSetting, fileIssues } from "./filed-tool.js";

/** An email read tool's scope (email/names.ts). */
type EmailScope = (typeof EMAIL_SCOPES)[number];

/**
 * The capabilities a pack or a revision may grant, by name: the tools the kernel gives a run, bound from serve's closed
 * table (tools.ts) and named the same on every harness that runs them. `web_search` and `web_fetch` resolve to a
 * provider (PROVIDERS); the rest are the kernel's own. Not capabilities: the workflow call nodes' `pdf_pages` and `llm` (a workflow's call node names them, a grant
 * never does), and a catalog's tools (`mcp:<server>/<tool>`, `monid:<provider>/<endpoint>`: catalog tools, which their
 * catalog grants).
 */
export const CAPABILITIES = ["read", "write", "edit", "web_search", "web_fetch", "browser", "ask_person"] as const;
/** web_fetch's guarded direct fetch, by its id: "kernel", the kernel's own fetch, never the Kernel browser provider.
 *  Named once here, so the scan of vendor ids (scripts/check-vendor-ids.mjs) counts it once. */
const DIRECT_FETCH = "kernel" as const;
/** The providers a user may pick for each capability that has a choice, its default first, then Firecrawl's: `auto`,
 *  for both web tools Firecrawl on its key where the server holds one, else Parallel where the server holds its key,
 *  else keyless Firecrawl, on every harness (DEFAULT_WEB_ORDER; a native search is never `auto`, only `native`; a keyed
 *  web_fetch has the guarded direct fetch behind it); `firecrawl`, Firecrawl's search and scrape APIs on
 *  FIRECRAWL_API_KEY; `native`, the harness's own tool or its model provider's hosted one, and nothing else;
 *  `firecrawl-keyless`, Firecrawl's public MCP endpoint, no key, with keyless Exa behind it for
 *  web_search and the guarded direct fetch behind it for web_fetch; `exa-keyless`, Exa's public MCP endpoint alone, no
 *  key; `kernel`, the guarded direct fetch; `parallel`, Parallel's Search and Extract APIs on PARALLEL_API_KEY;
 *  `deepseek`, DeepSeek's search and fetch APIs on DEEPSEEK_SEARCH_API_KEY; `off`,
 *  web_search turned off: nothing is searched, and an
 *  agent naming it is refused until it is turned on again. The browser's: `auto`, the computer registry's first browser
 *  provider whose keys the server holds (Browserbase, else Kernel); a browser provider's id (`browserbase`, `kernel`:
 *  BROWSER_VENDOR_IDS), that one alone; `chrome`, a Chrome on the server's own host, which no server sets up yet
 *  (browserBy). */
export const PROVIDERS = Object.freeze({ web_search: ["auto", "firecrawl", "firecrawl-keyless", "deepseek", "parallel", "exa-keyless", "native", "off"] as const, web_fetch: ["auto", "firecrawl", "firecrawl-keyless", "deepseek", "parallel", DIRECT_FETCH] as const, browser: Object.freeze(["auto", ...browserProviderIds(), "chrome"]) });
export type Pickable = keyof typeof PROVIDERS;
export const PICKABLE = Object.keys(PROVIDERS) as Pickable[];
/** The permissions `name` may be set to: ask is offered for the tools whose approved call the kernel runs itself, outside
 *  the model's turn (tool-list.ts `askable`) and for catalog tools. Any other (browser, ask_person, the call-only ones) is
 *  allow or deny. */
export const permissionsOf = (name: string): readonly Permission[] => (Object.hasOwn(SHELL_FAMILY, name) && SHELL_FAMILY[name] !== name ? permissionsOf(SHELL_FAMILY[name]!) : isAskable(name) || isCatalogName(name) ? PERMISSIONS : ["allow", "deny"]);
/** A tool's permission as this server applies it to an agent that sets none, as capabilities and an MCP server's read
 *  give it: the one in force under the server's settings (`permission`), the owner's default (`default_permission`) and
 *  those it may be set to. An agent's read gives the same, the agent's own layer over it (agentTools). */
export const serverGate = (name: string, settings: ToolSettingsMap, effect?: ToolEffect) => {
  const permission = permissionOf(name, settings as never, {}, "ask", effect);
  // `allow_reads`: the allow is its server's "allow reads" (a read-only tool's ask lifted), not a setting or a default.
  const lifted = effect === "read" && permission === "allow" && permissionOf(name, settings as never) === "ask";
  // `fallback_allow_reads`: with no permission on the tool's own key, its server's "allow reads" would lift its ask, so
  // allow is what applies once that setting goes, whatever the setting says now (the console's "allow reads" fallback).
  const unset = effect === "read" ? withoutOwnPermission(name, settings) : undefined;
  const falls = unset !== undefined && permissionOf(name, unset as never, {}, "ask", effect) === "allow" && permissionOf(name, unset as never) === "ask";
  return { permission, ...(lifted ? { allow_reads: true as const } : {}), ...(falls ? { fallback_allow_reads: true as const } : {}), default_permission: defaultPermission(name), permissions: [...permissionsOf(name)] };
};
/** `settings` with no permission on `name`'s own key (its other fields kept), a copy that keeps the map's marks
 *  (SETTINGS_UNREAD, carried by the spread). */
const withoutOwnPermission = (name: string, settings: ToolSettingsMap): ToolSettingsMap => {
  const own = settings[name];
  if (own?.permission === undefined) return settings;
  const { permission: _gone, ...kept } = own;
  return { ...settings, [name]: kept };
};
/** The run's own tools beyond the table, each its own settings key, allowed by default like a table tool: the learned
 *  workflow a run's pin names runs as `learned_workflow` (learned-workflow.ts LEARNED_WORKFLOW_TOOL), and the host's
 *  `tools_search`, `tools_call` and `codemode` (runner/meta-tools.ts): set to deny, one is not offered to a run. */
export const SERVE_OWN_TOOLS: readonly string[] = ["learned_workflow", ...META_TOOLS];
/** A computer kind's tools, one settings key per kind, as `browser` holds the browser's family: every desktop tool is
 *  held to `desktop`, phone tools to `phone`, Wasm to `embedded` (the kernel registry's definitions name the key; tool-gate.ts
 *  settingsKeyOf reads it there). Allowed by default like a table tool; allow or deny. */
export const KIND_KEYS: readonly string[] = ["desktop", "phone", "embedded"];
/** A decision provider's settings key, its bare id (decisions.ts' providers: Jev, Parallel, OpenRouter's Decisions
 *  models): what an agent's learned workflow's decision nodes may ask (learned-workflow.ts, LS-07), and whose keys the
 *  runner hands its claim. Allowed by default; allow or deny. A workflow agent's own decisions read no setting of it. */
export const DECISION_PROVIDER_KEYS: readonly string[] = ["jev", "parallel", "openrouter"];

/** A settings key: a tool of the table, one of the run's own tools (SERVE_OWN_TOOLS), a computer kind's (KIND_KEYS), a
 *  decision provider's (DECISION_PROVIDER_KEYS), a
 *  catalog tool (`mcp:<server>/<tool>`, `monid:<provider>/<endpoint>`), or a group's wildcard (`mcp:<server>/*`,
 *  `monid:<provider>/*`), which sets each of its tools. A run's tool quota names its tools by these too (tool-quotas.ts). */
export const isSettingsKey = (name: string): boolean => parseToolName(name) !== undefined && (isTableTool(name) || SERVE_OWN_TOOLS.includes(name) || KIND_KEYS.includes(name) || DECISION_PROVIDER_KEYS.includes(name) || isCatalogName(name));
/** One tool's settings: its provider (a capability that has a choice), its permission, and an MCP tool's pin (the
 *  arguments its calls must carry, tool-gate.ts pinRefusal). */
export type ToolSetting = { provider?: string; permission?: Permission; pin?: Pin; /** On an MCP server's wildcard (`mcp:<server>/*`) in the server's settings only: the tools its server marks read-only run with no approval (tool-gate.ts readsLift). Kept only when true. */ allow_reads?: true; /** bash's policy, an agent's own only (bash-read-only.ts). */ policy?: BashPolicy; /** An email read tool's scope, an agent's own only (email/tools.ts): its email run's thread (the default), or the whole account. */ scope?: EmailScope; /** An MCP tool's file setting, an agent's own only, on the tool's own key (filed-tool.ts): its answers filed whole in the run's files, the model reading a summary. */ file?: FileSetting; /** Jev off for the agent's web tools, an agent's own only, on web_search or web_fetch: either turns it off for both (agentJevOff). */ jev?: "off"; /** Read as a stand-in for a value not offered (checkToolSettings); never shown or written. */ fallback?: true; /** The stand-in's value as written in the file, which a save that keeps the stand-in writes back (ToolSettings.put). Never shown. */ raw?: unknown; /** A pin in the file that does not read (readToolSettings): the gate refuses every call of the tool, and a save keeps it (ToolSettings.put) until the owner sets a valid pin or removes the tool's setting. Served as `pin_broken: true`. */ brokenPin?: true; /** The broken pin as written in the file, which a save that keeps it writes back. Never shown. */ rawPin?: unknown; /** fal's models, an agent's own only (fal-gateway-models.ts): the ids its fal tool may make a job on. The shape before, {id: price}, still reads for its ids; its prices are never used (a job's price is the operator's, or fal's own). */ models?: readonly string[] | Readonly<Record<string, number>>; /** fal held to its listed models, an agent's own only (fal-gateway.ts falToolOf): on the model gateway too, no catalog lookup of another model. Kept only when true. */ only_listed?: true; /** The agents a lead's runs may start, an agent's own only, on team (team-list.ts). */ agents?: readonly string[] };
/** The longest pinned string. */
export const MAX_PIN_TEXT = 1024;
/** A pinned argument's name: a top-level argument of the tool, as MCP tools name theirs. */
const PIN_ARG = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

/** The one check of a pin, every place that takes one calls it (the server's settings, an agent's, a template's mcp
 *  entry, the store's revision bodies at the cutover): `pin` under `at`, an object of 1 to MAX_PIN_ARGS of a tool's
 *  top-level arguments (PIN_ARG), each to a JSON scalar (a string of at most MAX_PIN_TEXT characters, a finite number,
 *  true or false, or null: left out) or a list of 1 to MAX_PIN_CHOICES of them, the argument one of the list, or
 *  `{keys: [...]}`, 1 to MAX_PIN_CHOICES key names (text of 1 to MAX_PIN_TEXT characters) an object argument may hold,
 *  nothing else in it (sortedPin is its one form). With
 *  `key`, the settings key it is set on, which is one MCP tool's own (`mcp:<server>/<tool>`), never a server's wildcard,
 *  whose tools take other arguments, nor any other tool's. */
export function pinIssues(pin: unknown, at: string, key?: string): InputIssue[] {
  if (key !== undefined && !mcpNameOf(key)) return [{ field: at, reason: "not_allowed", message: `A pin is set on one MCP tool's own key (mcp:<server>/<tool>), never on ${key}.` }];
  const entries = typeof pin === "object" && pin !== null && !Array.isArray(pin) ? Object.entries(pin) : undefined;
  if (!entries || !entries.length || entries.length > MAX_PIN_ARGS) return [{ field: at, reason: "wrong_type", message: `${at} is an object of 1 to ${MAX_PIN_ARGS} of the tool's top-level arguments, each to the value its calls must carry or a list of the values one of which they must` }];
  const scalar = (value: unknown) => value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.length <= MAX_PIN_TEXT);
  return entries.flatMap(([arg, value]): InputIssue[] => {
    if (!PIN_ARG.test(arg)) return [{ field: `${at}.${arg}`, reason: "bad_format", message: `${at} names a top-level argument of the tool (${PIN_ARG.source}); ${JSON.stringify(arg).slice(0, 60)} is none` }];
    const held = Array.isArray(value) ? value.length >= 1 && value.length <= MAX_PIN_CHOICES && value.every(scalar) : isPinKeys(value) ? keysRead(value) : scalar(value);
    return held ? [] : [{ field: `${at}.${arg}`, reason: "wrong_type", message: `${at}.${arg} is a JSON scalar (a string of at most ${MAX_PIN_TEXT} characters, a number, true or false, or null: the argument left out) or a list of 1 to ${MAX_PIN_CHOICES} of them, the argument one of the list; or {keys: [<key>, ...]}: 1 to ${MAX_PIN_CHOICES} names (each text of 1 to ${MAX_PIN_TEXT} characters) of the keys an object argument may hold, any values, nothing else beside keys` }];
  });
}

/** Whether a keys pin's object reads: `keys` alone, a list of 1 to MAX_PIN_CHOICES non-empty texts of at most MAX_PIN_TEXT. */
const keysRead = (value: object): boolean => {
  const { keys, ...rest } = value as { keys?: unknown };
  return !Object.keys(rest).length && Array.isArray(keys) && keys.length >= 1 && keys.length <= MAX_PIN_CHOICES && keys.every((key) => typeof key === "string" && key.length >= 1 && key.length <= MAX_PIN_TEXT);
};
/** `pin` in the one form a revision's body keeps (tool-gate.ts canonicalPin): its arguments sorted, each one-of list
 *  de-duplicated and sorted, null first, then by each value's JSON text. Equal meanings are one text, so one revision. */
export const sortedPin = (pin: Pin): Pin => canonicalPin(pin);
/** The tools' settings, the server's (`/v2/settings/tools`) and an agent's own (`definition.tool_settings`), one shape:
 *  by settings key. */
export type ToolSettingsMap = Partial<Record<string, ToolSetting>>;
/** What a capability resolves to on a run: the native tool, the kernel's own, Firecrawl on its key, keyless Firecrawl
 *  (keyless Exa behind it), keyless Exa, Parallel, or why not. */
export type Resolution = "native" | typeof DIRECT_FETCH | "firecrawl" | "firecrawl-keyless" | "exa-keyless" | "deepseek" | "parallel" | "browserbase" | `unavailable: ${string}`;
export const NO_PARALLEL_KEY: Resolution = "unavailable: parallel picked, no PARALLEL_API_KEY";
export const NO_FIRECRAWL_KEY: Resolution = "unavailable: firecrawl picked, no FIRECRAWL_API_KEY";
export const NO_DEEPSEEK_KEY: Resolution = `unavailable: deepseek picked, no ${DEEPSEEK_SEARCH_KEY_ENV}`;
/** web_search with `off` picked: no search leaves the server. */
export const SEARCH_OFF: Resolution = "unavailable: web_search is turned off in settings";
/** A capability set to deny: no provider is asked, and the gate refuses each call, so its run still starts. */
export const DENIED: Resolution = "unavailable: denied";
/** `native` picked for a capability set to ask on a harness whose own search runs inside its CLI. */
export const NATIVE_ASKS: Resolution = "unavailable: native search cannot wait for an approval";
/** The model providers whose hosted web search pi's web_search asks (hosted-search.ts), by pi-ai's provider id. */
export const HOSTED_SEARCH_PROVIDERS: readonly string[] = ["anthropic", "openai"];

/** A run's facts its capabilities resolve from. */
export type ResolveInput = {
  harness: string;
  /** The run's model as named, `provider/model-id`: the revision's, else the host's for its harness (hostModel: a tier
   *  variable or AGENT_MODEL it runs, else a model key's default). */
  model?: string;
  /** Its model requests go through a gateway (AGENT_MODEL_BASE_URL), not the provider's own API (pi's). */
  gateway: boolean;
  /** The agent's pick, then the server's; neither, the capability's default. */
  override?: string;
  pick?: string;
  /** The server holds PARALLEL_API_KEY; `parallelKeyFrom`, where from: its own environment, or saved on Tool keys. */
  parallelKey: boolean;
  parallelKeyFrom?: "server" | "saved";
  /** The server holds FIRECRAWL_API_KEY; `firecrawlKeyFrom`, where from, as for Parallel's. Absent, it holds none. */
  firecrawlKey?: boolean;
  firecrawlKeyFrom?: "server" | "saved";
  /** The server holds DEEPSEEK_SEARCH_API_KEY; `deepseekKeyFrom`, where from, as for Parallel's. Absent, it holds none. */
  deepseekKey?: boolean;
  deepseekKeyFrom?: "server" | "saved";
  /** Which of the browser's providers the server holds the keys of (BROWSER_KEYS); none given, neither. */
  browserKeys?: Record<BrowserVendor, boolean>;
  /** The run has a spend cap: Codex's own search sends a request with no input bound, which a cap cannot admit. */
  capped?: boolean;
  /** The harness's model requests go through OpenRouter (provider.ts' viaOpenRouter), where its own search does not run. */
  openRouter?: boolean;
  /** Its permission in force (tool-gate.ts); absent, allow. */
  permission?: Permission;
  /** The facts of the adapter the harness runs on (its own search, its wire), its owner's table entry's (harness-table.ts
   *  factsOf: a module's harness's too); undefined for one with none (pi). Always given: a caller names them. */
  facts: AdapterFacts | undefined;
  /** What the server's Jev means for web_search (decisions.ts jevWebWhy): said after the why of a search the run's own
   *  web_search runs. None: no Jev key, nothing to say. */
  jevWhy?: string;
  /** The same for web_fetch (jevWebWhy's "web_fetch"): what a fetch the run's own Web serves sends TypeSafe, said after
   *  its why. None: no Jev key, nothing to say. */
  jevFetchWhy?: string;
  jevBrowserWhy?: string;
};

/** Whether a harness's own search, `native` in its facts (the provider's search tool, through its proxy), has per-use fees
 *  a spend cap cannot reserve yet; `live` (the harness's own, booked per call) sends a request with no input bound.
 *  `capped`: the cap is all that keeps it off, so a pick of native searches on a priced provider instead (cappedSearch). */
const cappedOwn = (id: string, label: string, mode: "native" | "live"): { id: string; why: string; capped: true } =>
  mode === "native"
    ? { id: `${id} under a spend cap: ${label}'s own search has per-use fees a spend cap cannot reserve yet`, why: `under a spend cap ${label}'s own search is not offered, since a cap cannot reserve its per-use fees yet`, capped: true }
    : { id: `${id} under a spend cap`, why: `under a spend cap ${label}'s own search is not offered, since its request has no input bound`, capped: true };

/** The providers a capped run's pick of native searches on instead (cappedSearch), in DEFAULT_WEB_ORDER's order: those
 *  on a key the server holds, each request at its list price, held and booked by the run's cap. Never a keyless one: a
 *  pick of native never sends a query to a free third party. Never under the server's native ceiling either: there, a
 *  capped run's web_search is unavailable (ceilingKeepsNative). */
const PRICED_SEARCH: readonly AutoWeb[] = ["firecrawl", "parallel"];

/** An agent's own pick of native search, under no ceiling, on a run whose cap is all that keeps the native one off
 *  (noNative's `capped`): the first priced provider the server holds a key for (PRICED_SEARCH), so a capped run keeps
 *  web_search; with none, unavailable, saying so in words the run's tools_left_out carries. */
function cappedSearch(input: ResolveInput, without: { id: string; why: string }): { resolves: Resolution; why: string } {
  const priced = PRICED_SEARCH.find((id) => keyedBy(id, input).held);
  if (priced === undefined) {
    const either = `${keyNeeded([FIRECRAWL_KEY_ENV])}; or ${keyNeeded([PARALLEL_KEY_ENV])}`;
    return { resolves: `unavailable: no native search for ${without.id}, and no priced search to use instead: it needs ${either}`, why: `${without.why}, and there is no priced search to use instead: it needs ${either}` };
  }
  const words = keyedBy(priced, input).words;
  return { resolves: priced, why: `native picked; ${without.why}, so it searches with ${priced === "firecrawl" ? `Firecrawl's search on ${words}` : `Parallel's search on ${words}`}, each request at its list price, held by the cap` };
}

/** A capped run under the server's native ceiling whose native search the cap keeps off: unavailable, never a search
 *  past the ceiling in its place, in words the run check's refusal and the run's tools_left_out carry. */
const ceilingKeepsNative = (without: { id: string; why: string }): { resolves: Resolution; why: string } => ({
  resolves: `unavailable: no native search for ${without.id}, and the server's setting, native, is a ceiling: no other search is used in its place`,
  why: `${without.why}, and the server's setting, native, is a ceiling: no other search is used in its place`,
});

/** `harness`'s facts on `env`'s owner table, as a ResolveInput carries them (a stand-in keeps the facts of the harness it
 *  stands in for, harness-table.ts); undefined for one that has none. */
const withFacts = (env: NodeJS.ProcessEnv, harness: string): { facts: AdapterFacts | undefined } => ({ facts: tableFactsOf(env, harness) });

/** Whether a run on `harness` sends through OpenRouter, where a harness's own search does not run: false for one with
 *  none (and for pi, whose hosted search is asked of the model's provider). */
export const ownSearchViaOpenRouter = (env: NodeJS.ProcessEnv, harness: string, model?: string): boolean => {
  const facts = harnessOf(env, harness)?.facts;
  return facts?.webSearch ? viaOpenRouter(facts.wire, env, model) : false;
};

/** Why a run of `input` has no native search, where it has none: `id`, as the unavailable text names it, and `why`, the
 *  same in a sentence (capabilities' `why`); `reason`, what a pick of native is also told, where `id` alone does not say
 *  it. */
function noNative(input: ResolveInput): { id: string; why: string; reason?: string; capped?: true } | undefined {
  // Native, where there is one: a harness's own (its facts' webSearch), else pi's, which asks Anthropic's or OpenAI's. A
  // harness's own search goes with its request on its wire, except on OpenRouter (which runs no harness's own search, nor
  // counts its searches), on a model the route translates onto its wire (wires.ts routed: the route asks that model, which
  // has no provider-hosted tool, so the harness's own search is never sent), behind serve's gateway on the wire it serves (no known hosted search), or under a spend cap
  // (cappedOwn: per-use fees the cap cannot reserve yet, its request's bound holding the pages' input tokens, not the
  // fees; or a request with no input bound). A harness with none (OpenCode, whose proxy policy refuses a
  // provider-hosted tool) has none at all. Where there is none, `native` is unavailable. `auto` goes to Parallel on the
  // server's key (its fee booked and held by a cap, paid-calls.ts), else to keyless Firecrawl, with a native search or
  // without.
  const vendor = input.model?.slice(0, Math.max(0, input.model.indexOf("/")));
  const { facts } = input;
  if (facts) {
    if (!facts.webSearch) return { id: `${input.harness}, whose model requests carry no provider-hosted tool`, why: `${facts.label}'s model requests carry no provider-hosted tool` };
    if (input.model && routedId(facts.wire, input.model)) return { id: `${input.harness} on a model the route translates`, why: `${facts.label}'s own search does not run on a model the route translates` };
    if (input.openRouter) return { id: `${input.harness} on OpenRouter`, why: `through OpenRouter ${facts.label}'s own search is not run, and its searches are not counted to price` };
    if (input.gateway && wireOf(facts.wire)?.gateway) return { id: `${input.harness} behind a gateway`, why: `behind a gateway ${facts.label} has no own search` };
    // A model the harness offers no search of its own on (its facts' webSearchOff: Codex's code mode offers none).
    const off = input.model ? facts.webSearchOff?.(input.model) : undefined;
    if (off) return { id: `${input.harness} on ${input.model}`, why: off, reason: off };
    return input.capped ? cappedOwn(input.harness, facts.label, facts.webSearch) : undefined;
  }
  if (input.gateway) return { id: `${input.harness} behind a gateway`, why: `behind a gateway ${input.harness} has no hosted search` };
  if (vendor && HOSTED_SEARCH_PROVIDERS.includes(vendor)) return undefined;
  return input.model ? { id: input.model, why: `${input.model} has no hosted search here` } : { id: "a model with none named", why: "no model is named, so there is no hosted search" };
}

/** The native search of a run that has one, by name: the harness's own, else its model provider's hosted one. */
const ownSearch = (input: ResolveInput): string => {
  const { facts } = input;
  return facts?.webSearch ? `${facts.label}'s own search` : `${input.model?.startsWith("openai/") ? "OpenAI" : "Anthropic"}'s hosted search`;
};
/** The native search of a run that has one, in a sentence. */
const nativeWhy = (input: ResolveInput): string => (input.facts?.webSearch ? ownSearch(input) : `${ownSearch(input)}, for ${input.model}`);

/** Keyless Firecrawl in a sentence, as web_search and web_fetch use it. web_fetch's says plainly that each URL leaves
 *  the server, and how to keep it here. */
/** Firecrawl on the server's key, as web_fetch's why says it: each URL goes to Firecrawl, billed to the key. */
const firecrawlKeyedFetch = (key: string) => `Firecrawl's scrape on ${key}, the guarded direct fetch behind it. web_fetch sends each URL to Firecrawl (never a private or local one); choose kernel to fetch directly`;
const FIRECRAWL_SEARCH = "Firecrawl's free keyless search, no key, keyless Exa behind it";
export const FIRECRAWL_FETCH = "Firecrawl's free keyless fetch, no key, the guarded direct fetch behind it. web_fetch sends each URL to Firecrawl's keyless service (never a private or local one); choose kernel to fetch directly";

/** The resolutions of web_search the run's own web_search runs (web-run.ts webOf), where Jev ranks the results: native
 *  only where it is the model provider's hosted search (pi's), never a harness's own search inside its CLI. */
const searchesOwn = (resolves: string, facts: AdapterFacts | undefined): boolean => WEB_RUNS.web_search.includes(resolves) && (resolves !== "native" || !facts?.webSearch);

/** The server's settings that are a ceiling an agent's pick cannot raise: web_fetch `kernel` keeps every URL on the
 *  server; web_search `native` sends every query to the harness's own search, and `off` sends none (Jev, where it is
 *  on, still sees a kernel fetch's page or a native pi search's results: web-run.ts jevWebOf). Under one, an
 *  agent's pick that would send anywhere but the ceiling's own resolves as the server's setting does: a keyless third
 *  party (Firecrawl, Exa), Parallel even when the agent names it, and under `off` a native search even when the agent
 *  names it (ceilingOver). An operator who wants Parallel sets it server-wide; that is no ceiling. A cap never routes a
 *  query past the native ceiling: where the cap keeps the native search off, web_search is unavailable under it
 *  (ceilingKeepsNative); only an agent's own pick of native, under no ceiling, searches on a priced provider instead
 *  (cappedSearch). */
const CEILINGS: Partial<Record<Pickable, readonly string[]>> = { web_fetch: [DIRECT_FETCH], web_search: ["native", "off"] };
/** The ceiling a claim holds each capability to where the server's tool settings could not be read: the strictest that
 *  leaves the run a tool (claimPlane). */
const UNREAD_CEILINGS: Partial<Record<Pickable, string>> = { web_fetch: DIRECT_FETCH, web_search: "native" };
/** A capability a claim held to UNREAD_CEILINGS: it runs nothing, and says why without the store's words. */
export const SETTINGS_NOT_READ: Resolution = "unavailable: the server's tool settings could not be read";
/** A capability a claim found past a ceiling where today's resolution (planeFor) gives none in its place, as where its
 *  tool is not granted in today's tooling: it runs nothing, never the value it was kept with (claimPlane). */
export const CEILING_LEAVES_NONE: Resolution = "unavailable: the server's tool setting keeps it from this run, with nothing it allows in its place";
const KEYLESS: readonly string[] = ["firecrawl-keyless", "exa-keyless"];
/** Whether `provider`, as picked or as resolved, goes past ceiling `pick`: a keyless third party, Firecrawl on its key,
 *  DeepSeek or Parallel, under any ceiling; a native search, under one that is not native search itself (`off`). */
const pastCeiling = (pick: string, provider: string | undefined): boolean =>
  provider !== undefined && (KEYLESS.includes(provider) || provider === "firecrawl" || provider === "deepseek" || provider === "parallel" || (provider === "native" && pick !== "native"));
/** The ceiling `pick` (the server's setting for `capability`) sets over a run's capability, where it goes past it; else
 *  undefined. Past it: the agent's `choice` named past it, whatever it resolves to (Parallel with no key, a native
 *  search the harness lacks), or `resolves`, what it resolves to (the agent's auto, or a kept run's from before the
 *  setting), past it. One that sends nothing (unavailable, denied, off) from a choice within it, the guarded direct
 *  fetch and the ceiling's own native search go past none. */
const ceilingOver = (capability: Pickable, pick: string | undefined, choice: string | undefined, resolves: string | undefined): string | undefined => {
  if (pick === undefined || !CEILINGS[capability]?.includes(pick)) return undefined;
  return pastCeiling(pick, choice) || pastCeiling(pick, resolves) ? pick : undefined;
};

/** What `capability` resolves to on a run of `input`, and why in a plain sentence (capabilities' `why`): one rule, so
 *  the two never disagree. A web_search the run's own tool runs, and a web_fetch its own Web serves (any resolution but
 *  a deny), say what Jev does with it and what it sends TypeSafe, where the server has a Jev key, or that Jev is off
 *  (`jevWhy`, `jevFetchWhy`). An agent's pick the server's setting is a ceiling over (CEILINGS) resolves as the server's
 *  setting does, and the why says so. */
export function explainCapability(capability: Pickable, input: ResolveInput): { resolves: Resolution; why: string } {
  const said = ceilinged(capability, input);
  if (capability === "web_search" && input.jevWhy && searchesOwn(said.resolves, input.facts)) return { ...said, why: `${said.why}; ${input.jevWhy}` };
  if (capability === "browser" && input.jevBrowserWhy && isVendor(said.resolves)) return { ...said, why: `${said.why}; ${input.jevBrowserWhy}` };
  if (capability === "web_fetch" && input.jevFetchWhy && WEB_RUNS.web_fetch.includes(said.resolves)) return { ...said, why: `${said.why}; ${input.jevFetchWhy}` };
  return said;
}

function ceilinged(capability: Pickable, input: ResolveInput): { resolves: Resolution; why: string } {
  const said = explained(capability, input);
  const ceiling = input.override === undefined ? undefined : ceilingOver(capability, input.pick, input.override, said.resolves);
  if (ceiling === undefined) return said;
  const { override, ...server } = input;
  const kept = explained(capability, server);
  return { resolves: kept.resolves, why: `the server's setting, ${ceiling}, is a ceiling over this agent's pick of ${override}; ${kept.why}` };
}

function explained(capability: Pickable, input: ResolveInput): { resolves: Resolution; why: string } {
  const chosen = input.override ?? input.pick ?? PROVIDERS[capability][0];
  const picked = input.override !== undefined ? "picked for this agent" : "picked in settings";
  const key = `your Parallel key (${input.parallelKeyFrom ?? "server"})`;
  if (input.permission === "deny") return { resolves: DENIED, why: "set to deny: the gate refuses each call" };
  if (chosen === "off") return { resolves: SEARCH_OFF, why: "turned off in settings" };
  if (chosen === "firecrawl") {
    const firecrawlKey = `your Firecrawl key (${input.firecrawlKeyFrom ?? "server"})`;
    if (!input.firecrawlKey) return { resolves: NO_FIRECRAWL_KEY, why: `Firecrawl is picked, and it needs ${keyNeeded([FIRECRAWL_KEY_ENV])}` };
    return { resolves: "firecrawl", why: `Firecrawl, ${picked}: ${capability === "web_fetch" ? firecrawlKeyedFetch(firecrawlKey) : `Firecrawl's search on ${firecrawlKey}`}` };
  }
  if (chosen === "deepseek") {
    if (!input.deepseekKey) return { resolves: NO_DEEPSEEK_KEY, why: `DeepSeek is picked, and it needs ${keyNeeded([DEEPSEEK_SEARCH_KEY_ENV])}` };
    const deepseekKey = `your DeepSeek Search & Fetch key (${input.deepseekKeyFrom ?? "server"})`;
    return { resolves: "deepseek", why: `DeepSeek, ${picked}: ${capability === "web_fetch" ? `DeepSeek's fetch on ${deepseekKey}, the guarded direct fetch behind it. web_fetch sends each URL to DeepSeek (never a private or local one)` : `DeepSeek's search on ${deepseekKey}`}` };
  }
  if (chosen === "parallel") return input.parallelKey ? { resolves: "parallel", why: `Parallel, ${picked}: ${key}` } : { resolves: NO_PARALLEL_KEY, why: `Parallel is picked, and it needs ${keyNeeded([PARALLEL_KEY_ENV])}` };
  if (capability === "web_fetch") {
    if (chosen === DIRECT_FETCH) return { resolves: DIRECT_FETCH, why: `the guarded direct fetch, ${picked}` };
    if (chosen === "firecrawl-keyless") return { resolves: "firecrawl-keyless", why: `keyless Firecrawl, ${picked}: ${FIRECRAWL_FETCH}` };
    return autoWeb("web_fetch", input);
  }
  if (capability === "browser") return browserBy(chosen, picked, input.browserKeys);
  if (chosen === "exa-keyless") return { resolves: "exa-keyless", why: `keyless Exa, ${picked}: Exa's free search, no key` };
  if (chosen === "firecrawl-keyless") return { resolves: "firecrawl-keyless", why: `keyless Firecrawl, ${picked}: ${FIRECRAWL_SEARCH}` };
  // `native` picked: the native search only. Under ask, a harness's own search runs inside its CLI, where no call can
  // wait for a person, so it is unavailable; pi's is a tool of the run's, which the gate holds.
  const without = noNative(input);
  if (chosen === "native") {
    // Under a cap: the server's native, a ceiling (CEILINGS), sends no query anywhere else, so it is unavailable and
    // says why; an agent's own pick of native, under no ceiling, searches on a priced provider (cappedSearch).
    if (without?.capped) return input.pick === "native" ? ceilingKeepsNative(without) : cappedSearch(input, without);
    if (without !== undefined) return { resolves: `unavailable: no native search for ${without.id}`, why: `no native search for ${without.id}${without.reason ? `: ${without.reason}` : ""}` };
    return input.permission === "ask" && input.facts !== undefined ? { resolves: NATIVE_ASKS, why: "native search cannot wait for an approval: it runs inside the harness's CLI" } : { resolves: "native", why: nativeWhy(input) };
  }
  return autoWeb("web_search", input);
}

/** The order `auto` asks for each web tool: the first provider here the server can run is what auto resolves to
 *  (Firecrawl on its key and Parallel each only where the server holds that key; keyless Firecrawl always), keyless
 *  Firecrawl where none can. Capabilities' `why` and every run's plane read it (autoWeb). Firecrawl's key is first for
 *  both, then any other provider's key the server holds (Parallel's), then keyless Firecrawl: no key ever resolves to
 *  anything but Firecrawl. */
export const DEFAULT_WEB_ORDER: Readonly<Record<"web_search" | "web_fetch", readonly AutoWeb[]>> = Object.freeze({ web_search: Object.freeze(["firecrawl", "parallel", "firecrawl-keyless"] as const), web_fetch: Object.freeze(["firecrawl", "parallel", "firecrawl-keyless"] as const) });
/** What `auto` may resolve either web tool to: the ids DEFAULT_WEB_ORDER holds. */
type AutoWeb = "firecrawl" | "parallel" | "firecrawl-keyless";

/** The key a keyed provider of DEFAULT_WEB_ORDER runs on here, in our words (`your Firecrawl key (saved)`), and whether
 *  the server holds it. Keyless Firecrawl needs none. */
const keyedBy = (id: AutoWeb, input: ResolveInput): { held: boolean; words: string } =>
  id === "firecrawl" ? { held: input.firecrawlKey === true, words: `your Firecrawl key (${input.firecrawlKeyFrom ?? "server"})` }
  : id === "parallel" ? { held: input.parallelKey, words: `your Parallel key (${input.parallelKeyFrom ?? "server"})` }
  : { held: true, words: "" };

/** What `auto` resolves `capability` to on a run of `input`, and why, by DEFAULT_WEB_ORDER. `auto` never resolves
 *  native, on any harness: where a native search would run, web_search's why names it as the pick it is; where none
 *  runs (noNative), it says why not. */
export function autoWeb(capability: "web_search" | "web_fetch", input: ResolveInput): { resolves: Resolution; why: string } {
  const id = DEFAULT_WEB_ORDER[capability].find((one) => keyedBy(one, input).held) ?? "firecrawl-keyless";
  const key = keyedBy(id, input).words;
  if (capability === "web_fetch") {
    if (id === "firecrawl") return { resolves: "firecrawl", why: firecrawlKeyedFetch(key) };
    return id === "parallel" ? { resolves: "parallel", why: `Parallel's extract on ${key}, the guarded direct fetch behind it` } : { resolves: "firecrawl-keyless", why: FIRECRAWL_FETCH };
  }
  const said = id === "firecrawl-keyless" ? FIRECRAWL_SEARCH : id === "firecrawl" ? `Firecrawl's search on ${key}` : key;
  const without = noNative(input);
  if (without !== undefined) return { resolves: id, why: `${without.why}; ${said}` };
  return { resolves: id, why: id !== "firecrawl-keyless" ? said : `${said}; ${ownSearch(input)} is an explicit pick` };
}

/** What `capability` resolves to on a run of `input`. */
export const resolveCapability = (capability: Pickable, input: ResolveInput): Resolution => explainCapability(capability, input).resolves;

export const isUnavailable = (resolution: Resolution | undefined): resolution is `unavailable: ${string}` => resolution?.startsWith("unavailable: ") === true;
/** Why a resolution is unavailable: its words after "unavailable: " (any other resolution as it is). */
/** Why `resolution` is unavailable, in words. A vendor picked whose key this server does not hold (its value, kept in a
 *  run's meta and read back, names the variables) names where to save the key first, then the variable to set. */
export const whyUnavailable = (resolution: string): string => {
  if (resolution === NO_BROWSER_KEY) return `it needs ${BROWSER_VENDORS.map((vendor) => keyNeeded(vendor.keys)).join(", or ")}`;
  const why = resolution.replace(/^unavailable: /, "");
  const picked = /^(\S+) picked, no (.+)$/.exec(why);
  return picked ? `${picked[1]} is picked, and it needs ${keyNeeded(picked[2]!.split(" and "))}` : why;
};

/** The browser's vendors: the computer registry's providers of a browser (kinds.ts PROVIDERS), in its order, each with
 *  the keys it needs by name (its required keys: a tool key's fields, tool-keys.ts, set or saved) and its name in words.
 *  Its plane value is the provider's id: `kernel` on browser is Kernel's hosted browser, never the guarded fetch
 *  web_fetch calls so. A hosted browser provider added to the registry is a vendor here with no edit. A browser
 *  provider that needs no key (this machine's Chrome) is no hosted vendor: `auto` would always hold its keys, so it is
 *  left out, and an agent picks it as its computer instead. */
const BROWSER_VENDORS: readonly { readonly id: string; readonly label: string; readonly keys: readonly string[] }[] = Object.freeze(
  hostedBrowsers().map((entry) => Object.freeze({ id: entry.id, label: entry.label, keys: Object.freeze(entry.keys.filter((key) => key.required).map((key) => key.name)) })),
);
/** The registry's browser providers that need a key, in its order. */
function hostedBrowsers(): typeof COMPUTER_PROVIDERS {
  return COMPUTER_PROVIDERS.filter((entry) => entry.kinds.includes("browser") && entry.keys.some((key) => key.required));
}
/** The hosted browser providers' ids, in the registry's order (PROVIDERS.browser lists them between `auto` and `chrome`). */
function browserProviderIds(): string[] {
  return hostedBrowsers().map((entry) => entry.id);
}
export const BROWSER_VENDOR_IDS: readonly string[] = Object.freeze(browserProviderIds());
export const BROWSER_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze(Object.fromEntries(BROWSER_VENDORS.map((vendor) => [vendor.id, vendor.keys])));
/** The browser vendor where nothing names one (a run kept before its plane was, a page's key row, the capabilities'
 *  browser): the registry's first hosted browser, the one `auto` tries first (Browserbase). */
export const DEFAULT_BROWSER_VENDOR: Resolution = (() => {
  const first = BROWSER_VENDORS[0];
  if (!first) throw new Error("the computer registry declares no hosted browser provider");
  return first.id as Resolution;
})();
type BrowserVendor = string;
const LABELS: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(BROWSER_VENDORS.map((vendor) => [vendor.id, vendor.label])));
const isVendor = (name: unknown): name is BrowserVendor => typeof name === "string" && Object.hasOwn(BROWSER_KEYS, name);
const browserKeysOf = (env: NodeJS.ProcessEnv): Record<BrowserVendor, boolean> => Object.fromEntries(BROWSER_VENDORS.map((vendor) => [vendor.id, vendor.keys.every((name) => Boolean(env[name]))]));
/** A vendor picked whose keys the server does not hold: unavailable, never the other vendor. */
const noBrowserKey = (vendor: BrowserVendor): Resolution => `unavailable: ${vendor} picked, no ${BROWSER_KEYS[vendor]!.join(" and ")}`;
/** The keys a browser that resolves to `resolution` runs on: its vendor's (BROWSER_KEYS), none for no vendor. */
export const browserNeeds = (resolution: string | undefined): readonly string[] => (isVendor(resolution) ? BROWSER_KEYS[resolution]! : []);
/** `auto` where the server holds no vendor's keys. */
export const NO_BROWSER_KEY: Resolution = `unavailable: no browser key: set or save ${BROWSER_VENDORS.map((vendor) => `${vendor.label}'s (${vendor.keys.join(" and ")})`).join(" or ")}`;
/** `chrome` picked: a Chrome on the server's own host, refused by name until a server can set one up. */
export const NO_CHROME: Resolution = "unavailable: a local Chrome is not set up on this server";

/** The browser `chosen` (picked as `picked` says) resolves to with the vendors' `keys`: `auto` is the registry's first
 *  vendor whose keys are held (Browserbase, else Kernel), else unavailable; a vendor picked is that vendor or
 *  unavailable; `chrome` is unavailable by name. */
function browserBy(chosen: string, picked: string, keys: Record<BrowserVendor, boolean> = {}): { resolves: Resolution; why: string } {
  if (chosen === "chrome") return { resolves: NO_CHROME, why: whyUnavailable(NO_CHROME) };
  if (isVendor(chosen)) return keys[chosen] ? { resolves: chosen as Resolution, why: `${LABELS[chosen]}, ${picked}` } : { resolves: noBrowserKey(chosen), why: `${LABELS[chosen]} is picked, and it needs ${keyNeeded(BROWSER_KEYS[chosen]!)}` };
  const first = BROWSER_VENDORS.findIndex((vendor) => keys[vendor.id]);
  if (first >= 0) {
    const vendor = BROWSER_VENDORS[first]!;
    const passed = BROWSER_VENDORS.slice(0, first).map((one) => `${one.label}'s`);
    return { resolves: vendor.id as Resolution, why: `${vendor.label}: its key is set or saved${passed.length ? `, and ${passed.join(" and ")} is not` : ""}` };
  }
  return { resolves: NO_BROWSER_KEY, why: whyUnavailable(NO_BROWSER_KEY) };
}

/** The web tools an agent's own `jev` is set on (settingsIssues). */
export const JEV_TOOLS: readonly string[] = ["web_search", "web_fetch"];
/** Whether an agent's own tool settings turn Jev off for its web tools: `jev: "off"` on web_search or on web_fetch turns
 *  it off for both. */
export const agentJevOff = (overrides: ToolSettingsMap | undefined): boolean => JEV_TOOLS.some((name) => overrides?.[name]?.jev === "off");
/** The server's environment's part of every resolution: its gateway and Parallel's key, and where the key is from. */
const served = (env: NodeJS.ProcessEnv) => {
  const parallelKey = PARALLEL_KEY_ENV in decisionKeysOf(env);
  const firecrawlKey = Boolean(env[FIRECRAWL_KEY_ENV]?.trim());
  const deepseekKey = Boolean(env[DEEPSEEK_SEARCH_KEY_ENV]?.trim());
  const jevWhy = jevWebWhy(env, "web_search");
  const jevFetchWhy = jevWebWhy(env, "web_fetch");
  const jevBrowserWhy = jevWebWhy(env, "browser");
  return { gateway: Boolean(env.AGENT_MODEL_BASE_URL), parallelKey, browserKeys: browserKeysOf(env), ...(parallelKey ? { parallelKeyFrom: savedIn(env).has(PARALLEL_KEY_ENV) ? ("saved" as const) : ("server" as const) } : {}), ...(firecrawlKey ? { firecrawlKey, firecrawlKeyFrom: savedIn(env).has(FIRECRAWL_KEY_ENV) ? ("saved" as const) : ("server" as const) } : {}), ...(deepseekKey ? { deepseekKey, deepseekKeyFrom: savedIn(env).has(DEEPSEEK_SEARCH_KEY_ENV) ? ("saved" as const) : ("server" as const) } : {}), ...(jevWhy ? { jevWhy } : {}), ...(jevFetchWhy ? { jevFetchWhy } : {}), ...(jevBrowserWhy ? { jevBrowserWhy } : {}) };
};

/** Each pickable capability on each harness under the server's `settings` and an agent's `overrides`, on `model`
 *  (default each harness's host model, the one a run that names none runs on: hostModel): what it resolves to and why, as
 *  capabilities and the tool catalog show them. */
export function explainsView(env: NodeJS.ProcessEnv, settings: ToolSettingsMap, overrides: ToolSettingsMap = {}, model?: string): Record<Pickable, { resolves: Record<HarnessId, Resolution>; why: Record<HarnessId, string> }> {
  return Object.fromEntries(PICKABLE.map((name) => {
    const input = { ...served(env), ...picked(name, settings, overrides) };
    const each = HARNESSES.map((harness) => {
      const on = model ?? hostModel(env, "default", harness);
      return [harness, explainCapability(name, { ...input, ...(on ? { model: on } : {}), harness, ...withFacts(env, harness), openRouter: ownSearchViaOpenRouter(env, harness, on) })] as const;
    });
    return [name, { resolves: Object.fromEntries(each.map(([harness, said]) => [harness, said.resolves])), why: Object.fromEntries(each.map(([harness, said]) => [harness, said.why])) }];
  })) as Record<Pickable, { resolves: Record<HarnessId, Resolution>; why: Record<HarnessId, string> }>;
}

// The permission a provider resolves under is the one the gate holds the tool to: under approvals "never", an ask with no
// deny or unread setting behind it is an allow (permissionOf), so a harness's own search is not held to an ask it never
// meets.
const picked = (name: Pickable, settings: ToolSettingsMap, overrides: ToolSettingsMap = {}, approvals: "ask" | "never" = "ask") => ({
  ...(overrides[name]?.provider ? { override: overrides[name]!.provider } : {}),
  ...(settings[name]?.provider ? { pick: settings[name]!.provider } : {}),
  permission: permissionOf(name, settings, overrides, approvals),
});

/** What a run is told: each pickable capability its revision names, resolved; with web_search native on pi, the model
 *  its search asks (the one the resolution read); and `jev: "off"` where the server had Jev turned off for the web tools
 *  (AGENTRUN_WEB_JEV_OFF) when it created the run, or the agent's own tool settings do (agentJevOff), on a plane with a
 *  web tool, so the switch reaches a runner on another host; a runner's re-check (recheckPlane) keeps it. */
export type Plane = Partial<Record<Pickable, Resolution>> & { model?: string; jev?: "off" };
/** The facts of a pinned revision its run's tools resolve from. */
/** `approvals`: the revision's, kept only when "never" (the agent runs unattended: an ask is an allow, never over a deny). */
export type Tooling = { browserComputer?: true; harness?: string; tools: readonly string[]; model?: string; overrides?: ToolSettingsMap; workflow?: true; approvals?: "never" };

/** The run's process's description of its tools' providers: JSON of its Plane. */
export const TOOL_PLANE_ENV = "AGENTRUN_SERVE_TOOL_PLANE";

/** The Plane of a run of `tooling`, in the server's `env` (with its secrets) under its `settings`. `run`: the Plane a
 *  run's process is handed, where a capability set to deny resolves as under ask (the provider a held call would use),
 *  since the gate refuses its calls while it is denied; else the one shown and checked, where it resolves denied.
 *  `hostLogin`: a run on a model login its host supplies (model-access.ts), whose web tools never have Jev rank or pick. */
export function planeFor(env: NodeJS.ProcessEnv, tooling: Tooling, settings: ToolSettingsMap, { capped = false, run = false, hostLogin = false }: { capped?: boolean; run?: boolean; hostLogin?: boolean } = {}): Plane {
  const harness = tooling.harness ?? DEFAULT_HARNESS;
  // A workflow's model nodes may each run on another tier's model, and a native search asks one model's provider: a
  // workflow's search resolves with no model (keyless Firecrawl, or Parallel where picked), never on a model a node may not use.
  // A run that names no model runs on the host's for its harness (hostModel: a model key's default when no AGENT_MODEL
  // it runs is set), so its search resolves on that one.
  const model = tooling.workflow ? undefined : (tooling.model ?? hostModel(env, "default", harness));
  const plane: Plane = {};
  const granted = tooling.tools;
  for (const name of PICKABLE) {
    if (!granted.includes(name)) continue;
    const chosen = picked(name, settings, tooling.overrides, tooling.approvals ?? "ask");
    plane[name] = resolveCapability(name, { ...served(env), harness, ...withFacts(env, harness), capped, openRouter: ownSearchViaOpenRouter(env, harness, model), ...(model ? { model } : {}), ...chosen, ...(run && chosen.permission === "deny" ? { permission: "ask" as const } : {}) });
  }
  // The model a search through its provider's hosted search asks (hosted-search.ts): pi's own web_search, and on
  // another harness, whose agent searches with its own tool, a learned workflow's call node (learned-workflow.ts).
  if (plane.web_search === "native" && model) plane.model = model;
  // Browser computers supply reads even on a plane with no explicit browser tool.
  const off = hostLogin || agentJevOff(tooling.overrides) || webJevOff(env);
  return withJevSwitch(plane, env, off && (tooling.browserComputer === true || hasPageTools(plane)));
}

/** Why Jev ranks and picks nothing for the web tools of the run `launch` started, where it is the run's model login that
 *  says so (a run read's `web_ranking`); undefined for any other run, whose agent's `jev` or whose server says it. */
export const webRankingOf = (launch: Pick<RunLaunch, "modelAccess" | "plane"> | undefined): { enabled: false; reason: "host_login"; message: string } | undefined =>
  launch?.modelAccess && launch.plane && hasPageTools(launch.plane)
    ? { enabled: false, reason: "host_login", message: "This run is on a model login its host supplies, so no model on this server's key ranks its search results or picks passages of its pages, whatever its agent's tool settings say. The page safety check still runs where this server has it on." }
    : undefined;

const hasPageTools = (plane: Plane) => plane.web_search !== undefined || plane.web_fetch !== undefined || plane.browser !== undefined;

/** `plane` with Jev's switch: `jev: "off"` where `keptOff` (the plane was made with it off) or where `env` has the switch
 *  on (AGENTRUN_WEB_JEV_OFF) and the plane has a web tool; else no `jev` field. */
function withJevSwitch(plane: Plane, env: NodeJS.ProcessEnv, keptOff = false): Plane {
  const { jev: _was, ...rest } = plane;
  return keptOff || (webJevOff(env) && hasPageTools(rest)) ? { ...rest, jev: "off" } : rest;
}

/** A run's kept Plane at a later launch: as it was (its Jev off kept, and added where `env` has the switch), but Parallel, or the browser's vendor, where the server no longer
 *  holds its key, which is unavailable, never another provider; and, given `now` (the Plane it would get today and each
 *  capability's permission today), a capability set to ask or deny, or kept denied, as it resolves today: a harness's
 *  own search cannot wait for a person, and a deny that was lifted is lifted. The browser keeps its vendor, whose
 *  sessions it has: only a deny it was kept with is lifted. `browserKeys` is which vendors' keys are held: `env`'s by
 *  default; a run's, which is handed none, passes its runner's (runner/plane-browser.ts PlaneBrowsers.held). */
export function recheckPlane(
  plane: Plane,
  env: NodeJS.ProcessEnv,
  now?: { fresh: Plane; permission: (name: Pickable) => Permission },
  browserKeys: Readonly<Record<string, boolean>> = browserKeysOf(env),
): Plane {
  const { parallelKey: keyed, firecrawlKey, deepseekKey } = served(env);
  const { jev: kept, ...resolved } = plane;
  // Jev off is read when the run is created (planeFor) and is never lifted here: `env`'s switch (a runner's own) can add
  // "off", never remove it.
  return withJevSwitch(Object.fromEntries(Object.entries(resolved).map(([name, value]) => {
    const fresh = name === "model" ? undefined : now?.fresh[name as Pickable];
    if (fresh !== undefined && (value === DENIED || (name !== "browser" && now!.permission(name as Pickable) !== "allow"))) return [name, fresh];
    return [name, name === "browser" && isVendor(value) && !browserKeys[value] ? noBrowserKey(value) : value === "parallel" && !keyed ? NO_PARALLEL_KEY : value === "firecrawl" && !firecrawlKey ? NO_FIRECRAWL_KEY : value === "deepseek" && !deepseekKey ? NO_DEEPSEEK_KEY : value];
  })) as Plane, env, kept === "off");
}

/** The Plane kept for a run made before its plane was kept, resolved at a later launch (runs.ts): its browser stays
 *  the default vendor (DEFAULT_BROWSER_VENDOR, the one vendor there was then), never today's pick, which could check its
 *  sessions at another vendor. It keeps the vendor, never a refusal: the plane each launch hands over is checked again
 *  (recheckPlane), so that vendor's keys missing make it unavailable for that launch alone, and restored keys make the
 *  next one run. */
export const keptFromBefore = (plane: Plane): Plane => (plane.browser === undefined ? plane : { ...plane, browser: DEFAULT_BROWSER_VENDOR });

/** A run's saved Plane as a launch reads it: a vendor's missing-key refusal an earlier server saved (noBrowserKey's exact
 *  words, Browserbase's or Kernel's) is that vendor again, which the launch checks again as usual (recheckPlane), so
 *  restored keys make it run. Every other saved value stays as it is: `auto` with no key at a run's first launch
 *  (NO_BROWSER_KEY) and `chrome` stay frozen. The same Plane where nothing changes. */
export function keptVendor(plane: Plane): Plane {
  const vendor = (Object.keys(BROWSER_KEYS) as BrowserVendor[]).find((name) => plane.browser === noBrowserKey(name));
  return vendor ? { ...plane, browser: vendor as Resolution } : plane;
}

/** The key row (tool-keys.ts) of the browser's vendor on `resolution` with `picked` the provider in force: the vendor it
 *  resolved to, else the one picked, else the default (DEFAULT_BROWSER_VENDOR), so a page links a missing key to the row
 *  it is saved on. */
export const browserKeyRow = (picked: string | undefined, resolution: string | undefined): string => (isVendor(resolution) ? resolution : isVendor(picked) ? picked : DEFAULT_BROWSER_VENDOR);

/** The key row (tool-keys.ts) of web_search's or web_fetch's provider on `resolution` with `picked` the provider in
 *  force: Parallel's where Parallel is resolved, or picked and missing its key; DeepSeek's
 *  where it is picked; else Firecrawl's, the key `auto` asks for first. So a missing key is linked to the row that fixes it, never to another provider's. */
export const webKeyRow = (picked: string | undefined, resolution: string | undefined): string => (resolution === "parallel" || resolution === NO_PARALLEL_KEY || picked === "parallel" ? "parallel" : picked === "deepseek" ? "deepseek-search" : "firecrawl");

/** The Plane a run's process is handed at a launch, under the server's `settings` now: its kept Plane (as keptVendor
 *  reads it) checked again (recheckPlane) against the one it would get today; with none kept, today's, its browser kept
 *  (keptFromBefore). At a launch after its first (a relaunch, a follow-up's, one after a restart) a capability set
 *  to deny is handed denied (planeFor without `run`), the tool's own refusal backing the gate's; at its `first`, as
 *  under ask, so a deny lifted while that process lives is lifted at the next call. */
export function relaunchPlane(kept: Plane | undefined, env: NodeJS.ProcessEnv, tooling: Tooling | undefined, settings: ToolSettingsMap, { capped = false, first = false }: { capped?: boolean; first?: boolean } = {}): Plane {
  const fresh = tooling ? planeFor(env, tooling, settings, { capped, run: first }) : {};
  if (kept) return recheckPlane(kept, env, { fresh, permission: (name) => permissionOf(name, settings, tooling?.overrides ?? {}, tooling?.approvals ?? "ask") });
  return tooling ? recheckPlane(keptFromBefore(fresh), env) : {};
}

/** The ceiling over capability `name` of `kept` (a launch's Plane) under the server's `settings` now, for a run of
 *  `tooling` (its agent's own picks): ceilingOver, or, where the settings could not be read (`unread`), the strictest
 *  (UNREAD_CEILINGS). */
const claimCeiling = (name: Pickable, kept: Plane, tooling: Tooling, settings: ToolSettingsMap, unread: boolean): string | undefined =>
  ceilingOver(name, unread ? UNREAD_CEILINGS[name] : settings[name]?.provider, tooling.overrides?.[name]?.provider, kept[name]);

/** Whether a capability of `kept` goes past a ceiling of the server's `settings` now (claimCeiling). */
export const overCeilings = (kept: Plane, tooling: Tooling, settings: ToolSettingsMap, { unread = false }: { unread?: boolean } = {}): boolean =>
  PICKABLE.some((name) => kept[name] !== undefined && claimCeiling(name, kept, tooling, settings, unread) !== undefined);

/** The Plane a claim hands its run (runner/harness-loops.ts, before anything binds): `kept`, the launch's (resolved at
 *  the run's start), under the server's `settings` now. A capability kept past a ceiling the server's setting now sets
 *  (claimCeiling) takes today's resolution (planeFor in `env` for `tooling`) on `model`, the run's pinned one (its
 *  launch's), so a resume, a follow-up or a reclaim sends nothing the setting keeps from it, and its native search asks
 *  the model the run sends. Where the settings could not be read (`unread`), one past the strictest ceiling runs nothing
 *  (SETTINGS_NOT_READ), and so does one today's resolution leaves without one (CEILING_LEAVES_NONE). Every other value
 *  stays as kept; the same Plane where nothing is past a ceiling. */
export function claimPlane(kept: Plane, env: NodeJS.ProcessEnv, tooling: Tooling, settings: ToolSettingsMap, { capped = false, model, unread = false }: { capped?: boolean; model?: string; unread?: boolean } = {}): Plane {
  const past = PICKABLE.filter((name) => kept[name] !== undefined && claimCeiling(name, kept, tooling, settings, unread) !== undefined);
  if (!past.length) return kept;
  const out: Plane = { ...kept };
  if (unread) {
    for (const name of past) out[name] = SETTINGS_NOT_READ;
    return out;
  }
  const fresh = planeFor(env, model ? { ...tooling, model } : tooling, settings, { capped, run: true });
  for (const name of past) out[name] = fresh[name] ?? CEILING_LEAVES_NONE;
  if (out.web_search === "native" && kept.web_search !== "native" && fresh.model) out.model = fresh.model;
  return out;
}

/** The Plane the server handed this run's process; empty when it handed none. */
export function planeOf(env: NodeJS.ProcessEnv): Plane {
  try {
    const plane = JSON.parse(env[TOOL_PLANE_ENV] ?? "{}") as unknown;
    return typeof plane === "object" && plane !== null && !Array.isArray(plane) ? (plane as Plane) : {};
  } catch {
    return {};
  }
}

/** Whether a run is handed Parallel's key: one of its capabilities resolves to Parallel. */
export const handsParallel = (plane: Plane): boolean => PICKABLE.some((name) => plane[name] === "parallel");
/** Whether a run is handed DeepSeek's search key: one of its capabilities resolves to DeepSeek. */
export const handsDeepSeek = (plane: Plane): boolean => PICKABLE.some((name) => plane[name] === "deepseek");

/** What each resolution of web_search its run's Web runs (web-run.ts webOf) asks, in turn: keyless Firecrawl has keyless
 *  Exa behind it. */
const SEARCH_CHAINS: Readonly<Record<string, readonly SearchProvider[]>> = { firecrawl: ["firecrawl"], deepseek: ["deepseek"], parallel: ["parallel"], native: ["native"], "firecrawl-keyless": ["firecrawl-keyless", "exa-keyless"], "exa-keyless": ["exa-keyless"] };
/** What each resolution of web_fetch its run's Web runs asks, in turn: the guarded direct fetch behind any provider,
 *  and alone for the direct fetch's own. */
const FETCH_CHAINS: Readonly<Record<string, readonly FetchProvider[]>> = { firecrawl: ["firecrawl", "direct"], deepseek: ["deepseek", "direct"], parallel: ["parallel", "direct"], "firecrawl-keyless": ["firecrawl-keyless", "direct"], [DIRECT_FETCH]: ["direct"] };
/** The search order a resolution of web_search names, under no --faux; none for one that runs no search. */
export const searchChainOf = (resolved: string | undefined): readonly SearchProvider[] => (resolved !== undefined && Object.hasOwn(SEARCH_CHAINS, resolved) ? SEARCH_CHAINS[resolved]! : []);
/** The fetch order a resolution of web_fetch names, under no --faux: the guarded direct fetch alone for any other. */
export const fetchChainOf = (resolved: string | undefined): readonly FetchProvider[] => (resolved !== undefined && Object.hasOwn(FETCH_CHAINS, resolved) ? FETCH_CHAINS[resolved]! : ["direct"]);
/** The resolutions of each web tool its run's Web runs, where Jev ranks a search's results: the chains' own. */
const WEB_RUNS: Readonly<Record<"web_search" | "web_fetch", readonly string[]>> = { web_search: Object.keys(SEARCH_CHAINS), web_fetch: Object.keys(FETCH_CHAINS) };
/** Whether a run on `harness` is handed TypeSafe's key for its web tools (decisions.ts DecisionNeeds.jevWeb): one of
 *  them is served by its own Web (web-run.ts webOf). A plane with Jev off is handed it too, for the page check: it
 *  ranks nothing (web-run.ts jevWebOf). With Jev off, by the plane or by AGENTRUN_WEB_JEV_OFF, it is handed only while the
 *  page guard runs.
 *  web_fetch always is where it runs; web_search is where it resolves to Parallel or a keyless provider, or to native
 *  where that is the model provider's hosted search (pi's), never a harness's own search inside its CLI (codex's,
 *  claude-agent's: its facts' webSearch), where no Jev call can happen. Browser tools and browser computers also
 *  use the run's Web when the page guard is enabled. */
export const handsJevWeb = (plane: Plane, env: NodeJS.ProcessEnv, harness: string | undefined, browserComputer = false): boolean =>
  ((plane.jev !== "off" && !webJevOff(env)) || pageGuardFrom(env).mode !== "off") && (searchesOwn(plane.web_search ?? "", tableFactsOf(env, harness)) || WEB_RUNS.web_fetch.includes(plane.web_fetch ?? "")
    || ((browserComputer || isVendor(plane.browser)) && pageGuardFrom(env).mode !== "off"));

/** The issues of `value` as a settings map, its fields under `at` (none: a body's own): each settings key (a tool of the
 *  table, a catalog tool, an MCP server's wildcard) to `{provider?, permission?}`, a provider only for a capability that
 *  has a choice and one offered for it, a permission one offered for the tool. */
export function settingsIssues(value: unknown, at = "", layer: "server" | "agent" = "server"): InputIssue[] {
  const field = (...names: string[]) => [at, ...names].filter(Boolean).join(".");
  const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isPlain(value)) return [{ field: at || "body", reason: "wrong_type", message: `${at || "the body"} is an object of tools to their settings` }];
  return Object.entries(value).flatMap(([name, setting]): InputIssue[] => {
    const pickable = Object.hasOwn(PROVIDERS, name);
    if (!isSettingsKey(name)) return [{ field: field(name), reason: "not_allowed", message: `Tool settings are kept for this server's tools (${[...tableTools(), ...SERVE_OWN_TOOLS, ...KIND_KEYS, ...DECISION_PROVIDER_KEYS].join(", ")}), catalog tools (mcp:<server>/<tool>, monid:<provider>/<endpoint>) and a group's tools (mcp:<server>/*, monid:<provider>/*); ${name} is none of them.` }];
    if (!isPlain(setting)) return [{ field: field(name), reason: "wrong_type", message: `${field(name)} is an object, {${pickable ? "provider, " : ""}permission${isMcpName(name) ? ", pin" : ""}${layer === "agent" && name === "bash" ? ", policy" : ""}${layer === "agent" && JEV_TOOLS.includes(name) ? ", jev" : ""}${layer === "agent" && name === FAL_TOOL ? ", models, only_listed" : ""}${layer === "agent" && name === "team" ? ", agents" : ""}}` }];
    return Object.entries(setting).flatMap(([key, given]): InputIssue[] => {
      if (key === "pin") return pinIssues(given, field(name, key), name);
      // bash's policy (bash-read-only.ts): an agent's own, on bash's key only, as what its commands may do is the agent's.
      if (key === "policy") {
        if (layer !== "agent" || name !== "bash") return [{ field: field(name, key), reason: "not_allowed", message: `A policy is set on bash in an agent's own tool settings (definition.tool_settings.bash.policy), never ${layer === "agent" ? `on ${name}` : "in the server's"}.` }];
        return (BASH_POLICIES as readonly unknown[]).includes(given) ? [] : [{ field: field(name, key), reason: "not_an_option", message: `${field(name, key)} is one of ${BASH_POLICIES.join(", ")}: read-only refuses, before it runs, any command that could write, run code or read outside the run's folder` }];
      }
      // An email tool's scope (email/tools.ts): an agent's own, on email_read, email_search and email_file only, set as bash's policy is.
      if (key === "scope") {
        if (layer !== "agent" || !SCOPED_TOOLS.includes(name)) return [{ field: field(name, key), reason: "not_allowed", message: `A scope is set on ${SCOPED_WORDS} in an agent's own tool settings (definition.tool_settings.email_read.scope), never ${layer === "agent" ? `on ${name}` : "in the server's"}.` }];
        return (EMAIL_SCOPES as readonly unknown[]).includes(given) ? [] : [{ field: field(name, key), reason: "not_an_option", message: `${field(name, key)} is one of ${EMAIL_SCOPES.join(", ")}: thread, an email's run reads its thread alone; mailbox, the whole account` }];
      }
      // Jev off for the agent's web tools (agentJevOff): an agent's own, on web_search or web_fetch only, set as bash's policy is.
      if (key === "jev") {
        if (layer !== "agent" || !JEV_TOOLS.includes(name)) return [{ field: field(name, key), reason: "not_allowed", message: `Jev is turned off on web_search or web_fetch in an agent's own tool settings (definition.tool_settings.web_search.jev), never ${layer === "agent" ? `on ${name}` : "in the server's"}.` }];
        return given === "off" ? [] : [{ field: field(name, key), reason: "not_an_option", message: `${field(name, key)} is off: Jev ranks neither of the agent's web tools' results; leave it out for Jev on` }];
      }
      // fal's models (fal-gateway-models.ts): an agent's own, on fal only, set as bash's policy is. Ids alone: the price of
      // a job is the operator's (AGENT_FAL_PRICES) or fal's own, never the agent's or the server's settings'.
      if (key === "models") {
        if (layer !== "agent" || name !== FAL_TOOL) return [{ field: field(name, key), reason: "not_allowed", message: `fal's models are set on fal in an agent's own tool settings (definition.tool_settings.fal.models), never ${layer === "agent" ? `on ${name}` : "in the server's"}.` }];
        return falModelsIssues(given, field(name, key));
      }
      // fal held to its listed models (fal-gateway.ts falToolOf): an agent's own, on fal only. true, or left out.
      if (key === "only_listed") {
        if (layer !== "agent" || name !== FAL_TOOL) return [{ field: field(name, key), reason: "not_allowed", message: `fal is held to its listed models on fal in an agent's own tool settings (definition.tool_settings.fal.only_listed), never ${layer === "agent" ? `on ${name}` : "in the server's"}.` }];
        return given === true ? [] : [{ field: field(name, key), reason: "not_an_option", message: `${field(name, key)} is true: the fal tool makes jobs on the listed models alone, on the model gateway too; leave it out for any model fal's catalog has that the server can price there` }];
      }
      // Who a lead may start (team-list.ts): an agent's own, on team only. Never a run's or the server's: it is the right
      // to lead.
      if (key === "agents") {
        if (layer !== "agent" || name !== "team") return [{ field: field(name, key), reason: "not_allowed", message: `The agents a lead may start are set on team in an agent's own tool settings (definition.tool_settings.team.agents), never ${layer === "agent" ? `on ${name}` : "in the server's"}.` }];
        return teamListIssues(given, field(name, key));
      }
      // An MCP tool's file setting (filed-tool.ts): an agent's own, on the tool's own key only, set as bash's policy is.
      if (key === "file") {
        if (layer !== "agent" || !mcpNameOf(name)) return [{ field: field(name, key), reason: "not_allowed", message: `A file setting is set on an MCP tool's own key (mcp:<server>/<tool>) in an agent's own tool settings (definition.tool_settings), never ${layer === "agent" ? `on ${name}` : "in the server's"}.` }];
        return fileIssues(given, field(name, key));
      }
      // The server's own mark of a pin in its file that does not read (withDefaults serves it), which a whole-map save
      // sends back: it keeps the broken pin, and nothing else. Never an agent's.
      if (key === "pin_broken") {
        if (layer === "agent" || !mcpNameOf(name)) return [{ field: field(name, key), reason: "not_allowed", message: `pin_broken is the server's mark of a pin in its tool settings that does not read, on an MCP tool's own key; ${field(name)} keeps no such field.` }];
        return given === true ? [] : [{ field: field(name, key), reason: "not_an_option", message: `${field(name, key)} is true, as the server serves it: it keeps the broken pin until a valid pin replaces it` }];
      }
      // "Allow reads" (tool-gate.ts readsLift): the server's, on an MCP server's wildcard only; false clears it.
      if (key === "allow_reads") {
        if (layer === "agent" || !/^mcp:[^/]+\/\*$/.test(name)) return [{ field: field(name, key), reason: "not_allowed", message: `allow_reads is set on an MCP server's wildcard (mcp:<server>/*) in this server's tool settings, never ${layer === "agent" ? "in an agent's own" : `on ${name}`}.` }];
        return typeof given === "boolean" ? [] : [{ field: field(name, key), reason: "wrong_type", message: `${field(name, key)} is true (its read-only tools run with no approval) or false` }];
      }
      if (key === "permission") {
        // A wildcard sets each tool of its server's: a catalog tool's permissions.
        const offered = permissionsOf(name);
        return offered.includes(given as Permission) ? [] : [{ field: field(name, key), reason: "not_an_option", message: `${field(name, key)} is one of ${offered.join(", ")}` }];
      }
      if (key !== "provider" || !pickable) return [{ field: field(name, key), reason: "not_allowed", message: `${field(name)} keeps no field ${key}.` }];
      const offered: readonly string[] = PROVIDERS[name as Pickable];
      return offered.includes(given as string) ? [] : [{ field: field(name, key), reason: "not_an_option", message: `${field(name, key)} is one of ${offered.join(", ")}` }];
    });
  });
}

/** `map` as a revision body keeps it: each tool's provider, permission, pin, policy, scope, jev, file setting and fal's models and only_listed and team's agents as written (never a stand-in's internal
 *  marks), tools, fields and a pin's arguments sorted, and a tool with none of them gone. The one form, so two
 *  revisions whose settings say the same (a pin's arguments in another order) are the same text, and so one revision
 *  where its id is the body's digest (the store keeps the body as given: store/sqlite/store.ts). */
export function canonicalToolSettings(map: ToolSettingsMap): ToolSettingsMap {
  const sorted = <T>(record: Readonly<Record<string, T>>): Record<string, T> => Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]!]));
  return sorted(Object.fromEntries(Object.entries(map).flatMap(([name, setting]) => {
    if (!setting) return [];
    const kept: ToolSetting = sorted({ ...(setting.permission ? { permission: setting.permission } : {}), ...(setting.allow_reads === true ? { allow_reads: true as const } : {}), ...(setting.pin ? { pin: sortedPin(setting.pin) } : {}), ...(setting.policy ? { policy: setting.policy } : {}), ...(setting.scope ? { scope: setting.scope } : {}), ...(setting.jev ? { jev: setting.jev } : {}), ...(setting.file ? { file: { folder: setting.file.folder, show: [...setting.file.show] } } : {}), ...(setting.models ? { models: Array.isArray(setting.models) ? [...(setting.models as readonly string[])].sort() : sorted(setting.models as Readonly<Record<string, number>>) } : {}), ...(setting.only_listed === true ? { only_listed: true as const } : {}), ...(setting.provider ? { provider: setting.provider } : {}), ...(setting.agents ? { agents: [...setting.agents].sort() } : {}) });
    return Object.keys(kept).length ? [[name, kept]] : [];
  })));
}

/** `map` with each capability's provider, its default where none is picked; a permission where one is set. */
export const withDefaults = (map: ToolSettingsMap): ToolSettingsMap & Record<Pickable, { provider: string; permission?: Permission }> => ({
  // As served: what is in force, never the internal mark of a stand-in.
  ...Object.fromEntries(Object.entries(map).map(([name, setting]) => [name, setting && { ...(setting.provider ? { provider: setting.provider } : {}), ...(setting.permission ? { permission: setting.permission } : {}), ...(setting.allow_reads === true ? { allow_reads: true as const } : {}), ...(setting.pin ? { pin: setting.pin } : {}), ...(setting.brokenPin ? { pin_broken: true as const } : {}) }])),
  ...(Object.fromEntries(PICKABLE.map((name) => [name, { provider: map[name]?.provider ?? PROVIDERS[name][0], ...(map[name]?.permission ? { permission: map[name]!.permission } : {}) }])) as Record<Pickable, { provider: string; permission?: Permission }>),
});

/** The server's tool settings as read (checkToolSettings, loadToolSettings): the map, a line for each problem, and whether
 *  the stored value as a whole does not read. */
export type ToolSettingsRead = { settings: ToolSettingsMap; problems: string[]; unreadable?: true };

/** An empty settings map marked as standing for settings that do not read (SETTINGS_UNREAD, tool-gate.ts): every reader
 *  inherits the mark, so none lifts an ask over settings whose deny it cannot see. */
const unreadMap = (): ToolSettingsMap => Object.assign({}, { [SETTINGS_UNREAD]: true }) as ToolSettingsMap;

/** A parsed tool-settings object (from the file, or the store), checked and failed closed: each entry that reads is kept;
 *  one that does not is dropped, but a known tool keeps what of it reads, and its permission, when not one offered, reads
 *  ask (deny where ask is not offered), never its allow default. `where` names the source in each problem line (the file's
 *  path, or the setting's key in the store). `unreadable`: the value as a whole is not an object. */
export function checkToolSettings(read: unknown, where: string): { settings: ToolSettingsMap; problems: string[]; unreadable?: true } {
  const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isPlain(read)) return { settings: unreadMap(), problems: [`${where} is not an object of tools to their settings`], unreadable: true };
  const settings: ToolSettingsMap = {};
  const problems: string[] = [];
  for (const [name, setting] of Object.entries(read)) {
    const issues = settingsIssues({ [name]: setting });
    if (!issues.length) {
      settings[name] = setting as ToolSetting;
      continue;
    }
    problems.push(`${where}: ${issues.map((issue) => `${issue.field} ${issue.reason}`).join(", ")}`);
    if (!isSettingsKey(name) || !isPlain(setting)) continue;
    const kept: ToolSetting = {};
    if (typeof setting.provider === "string" && !settingsIssues({ [name]: { provider: setting.provider } }).length) kept.provider = setting.provider;
    // A pin that does not read is never dropped to nothing, which would let every call through: the gate refuses the
    // tool's calls until a save sets it again.
    if (setting.pin !== undefined) {
      if (pinIssues(setting.pin, "pin", name).length) Object.assign(kept, { brokenPin: true, rawPin: setting.pin });
      else kept.pin = setting.pin as Pin;
    }
    if (setting.permission !== undefined) {
      const offered = permissionsOf(name);
      if (offered.includes(setting.permission as Permission)) kept.permission = setting.permission as Permission;
      else {
        // Its fail-closed stand-in, marked so: an ask nobody set lets nothing run unasked (tool-gate.ts SHELL_WATCHERS).
        kept.permission = offered.includes("ask") ? "ask" : "deny";
        kept.fallback = true;
        kept.raw = setting.permission;
      }
    }
    if (Object.keys(kept).length) settings[name] = kept;
  }
  return { settings, problems };
}

/** The key the server's tool settings live under in the one store (store.settings). */
export const TOOL_SETTINGS_KEY = "tool-settings";

/** The server's tool settings read from the one store (store.settings), failing closed (checkToolSettings): no row is
 *  every default. */
export async function loadToolSettings(store: { settings: Pick<Settings, "get"> }): Promise<ToolSettingsRead> {
  const read = await store.settings.get(TOOL_SETTINGS_KEY);
  if (read === undefined) return { settings: {}, problems: [] };
  const checked = checkToolSettings(read, "the stored tool settings");
  // A stored row that does not read carries SETTINGS_UNREAD (tool-gate.ts): wherever these settings go (the plane's providers, an agent's tools, a save's blockers) approvals "never" lifts no ask over a
  // deny the row may hold. A save over it (saveToolSettings) writes a row that reads.
  if (checked.unreadable) (checked.settings as { [SETTINGS_UNREAD]?: true })[SETTINGS_UNREAD] = true;
  return checked;
}

/** A save of the server's tool settings: `map` (a tool it leaves out takes its defaults) over the settings read before it
 *  (`current`), as kept (the marks within) and as written (the raw values, which a read turns back into those marks).
 *  The rule saveToolSettings keeps:
 *  - a pin is kept as given, as a pin is a gate fence (tool-gate.ts pinRefusal);
 *  - a broken pin (one that did not read) is kept by every save that keeps the tool's key and sets no pin of its own (a
 *    console's whole map sends the key back, marked pin_broken): only a valid pin, or the key left out, clears it, so an
 *    unrelated save never leaves an allowed tool with no argument limits;
 *  - a stand-in sent back as served (a client saves the whole map) is no choice: it stays a stand-in, and the written
 *    form keeps the value as written, so neither this save nor a restart turns it into a permission set (tool-gate.ts
 *    SHELL_WATCHERS). A different permission is a choice, written as given. */
export function keptSettings(map: ToolSettingsMap, current: ToolSettingsMap): { kept: ToolSettingsMap; written: Record<string, Record<string, unknown>> } {
  const kept: ToolSettingsMap = Object.fromEntries(Object.entries(map).flatMap(([name, setting]) => {
    const set: ToolSetting = { ...(setting?.provider ? { provider: setting.provider } : {}), ...(setting?.permission ? { permission: setting.permission } : {}), ...(setting?.allow_reads === true ? { allow_reads: true as const } : {}), ...(setting?.pin ? { pin: setting.pin } : {}) };
    const before = current[name];
    if (before?.fallback && set.permission === before.permission) Object.assign(set, { fallback: true, raw: before.raw });
    if (before?.brokenPin && !set.pin) Object.assign(set, { brokenPin: true, rawPin: before.rawPin });
    return Object.keys(set).length ? [[name, set]] : [];
  }));
  const written = Object.fromEntries(Object.entries(kept).map(([name, setting]) => [name, { ...(setting!.provider ? { provider: setting!.provider } : {}), ...(setting!.fallback ? { permission: setting!.raw } : setting!.permission ? { permission: setting!.permission } : {}), ...(setting!.allow_reads ? { allow_reads: true } : {}), ...(setting!.pin ? { pin: setting!.pin } : setting!.brokenPin ? { pin: setting!.rawPin } : {}) }]));
  return { kept, written };
}

/** Replaces the server's tool settings in the one store, by keptSettings's rule: a tool `map` leaves out takes its
 *  defaults, a pin is kept, a broken pin is kept until a valid one or the key left out clears it, and a stand-in sent
 *  back unchanged stays a stand-in. Answers the settings as served (the marks within). `by`: whose save it is, kept with
 *  each value it changes (tool-settings-saved-by.ts), a program's where the caller names no one. */
export async function saveToolSettings(store: { settings: Pick<Settings, "get" | "put"> }, map: ToolSettingsMap, by: SavedBy = "program"): Promise<ToolSettingsMap> {
  const { settings: current } = await loadToolSettings(store);
  const { kept, written } = keptSettings(map, current);
  // Before the settings: cut between the two, a mark names a value no setting has, and counts for nothing.
  await store.settings.put(TOOL_SETTINGS_SAVED_BY_KEY, savedByAfter(await loadSavedBy(store), current, kept, by));
  await store.settings.put(TOOL_SETTINGS_KEY, written);
  return structuredClone(kept);
}

/** Why a tool of bash's family (SHELL_FAMILY: bash and the background tools) is not there for a run whose shell is
 *  `shell` (workspace/resolve-computer.ts runShellOf, the claim's own rule read off the agent's computer setting), in the
 *  kernel registry's words for a call of it there: with no computer that mounts the run's folder the background tools
 *  are refused (NEEDS_A_COMPUTER), and bash too where the run has no shell at all (NO_SHELL, Mode 1); in Mode 2 bash runs
 *  on Archil's exec. Undefined for any other tool, and where it is there. */
export function shellUnavailable(name: string, shell: ShellPlace): Resolution | undefined {
  if (!Object.hasOwn(SHELL_FAMILY, name) || shell === "computer") return undefined;
  if (name === SHELL_FAMILY[name]) return shell === "none" ? `unavailable: ${NO_SHELL}` : undefined;
  return `unavailable: ${NEEDS_A_COMPUTER}`;
}

/** GET /v2/agents/{id}'s `tools`: each tool its current revision grants, in `order` (capabilities.tools'), with its
 *  permission in force and where it came from (the agent's own settings, the server's, or the default), the one that
 *  applies when the agent sets none (the server's, else the default) and those it may be set to; and for one with a
 *  provider choice the provider in force and where it came from, the one that applies when the agent sets none, and what
 *  it resolves to on the agent's harness and model. `shell`: where a run of the agent has its shell (runShellOf on its
 *  computer setting); a tool of bash's family that leaves out resolves unavailable, saying why (shellUnavailable). */
export function agentTools(env: NodeJS.ProcessEnv, settings: ToolSettingsMap, agent: Tooling, order: readonly string[], shell: ShellPlace = "computer", effectOf: (name: string) => ToolEffect | undefined = () => undefined) {
  const plane = planeFor(env, agent, settings);
  const rank = (name: string) => order.indexOf(name);
  return [...new Set(agent.tools)].sort((a, b) => rank(a) - rank(b)).map((name) => {
    // An MCP tool's effect as its saved server lists it now (what a run started now pins): "allow reads" reads it.
    const effect = effectOf(name);
    const { permission, from } = permissionFrom(name, settings as never, (agent.overrides ?? {}) as never, agent.approvals ?? "ask", {}, effect);
    const gate = { permission, permission_from: from, default_permission: permissionOf(name, settings as never, {}, "ask", effect), permissions: [...permissionsOf(name)] };
    // One short line for people (tool-list.ts), as capabilities serves it.
    const blurb = blurbOf(name);
    const shown = { name, ...(blurb ? { blurb } : {}) };
    // A tool of bash's family the agent's computer gives no shell for: unavailable, in the words its run's call gets.
    const noShell = shellUnavailable(name, shell);
    if (noShell) return { ...shown, ...gate, resolved: noShell };
    if (!Object.hasOwn(PROVIDERS, name)) return { ...shown, ...gate };
    const pick = name as Pickable;
    const own = agent.overrides?.[pick]?.provider;
    const server = settings[pick]?.provider;
    // The server's setting a ceiling over the agent's own pick (ceilingOver): the pick named past it, or what the pick
    // would resolve to with no server setting past it. `resolved` is then the server's, and `ceiling` says why. A tool
    // the server denies says no ceiling: the deny is why nothing runs, not the setting under it.
    const resolved = plane[pick]!;
    const ceiling = own === undefined || resolved === DENIED ? undefined : ceilingOver(pick, server, own, planeFor(env, agent, { ...settings, [pick]: { ...settings[pick], provider: undefined } })[pick]);
    return { ...shown, ...gate, provider: own ?? server ?? PROVIDERS[pick][0], provider_from: own ? "agent" : server ? "server" : "default", default_provider: server ?? PROVIDERS[pick][0], resolved, ...(ceiling ? { ceiling } : {}) };
  });
}
