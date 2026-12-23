import { workflowMcpTools } from "@/workflow-ui/lib/mcpTool";
import { grantOf } from "./mcp";
import type { AgentTool, Permission, ToolPin, ToolSetting, ToolSettings } from "./v2";

/** The harnesses a capability resolves for, in the order the console shows them. */
export const HARNESS_ORDER = ["pi", "claude-agent", "codex", "opencode"] as const;

/** A capability with a provider choice (`capabilities.tools`, providers/1): the providers offered, the built-in default
 *  first; the server's pick (`provider`); the built-in default; what it resolves to on each harness under the server's
 *  settings; and whether it runs here at all, with the server's reason when not (a provider of `off`, say). */
export type ToolChoice = { name: string; providers: string[]; provider: string; default_provider: string; resolves: Record<string, string>; available: boolean; reason?: string };

/** The tools a workflow's call nodes call (`node: "call"` with a `tool`, wherever it sits), once, sorted. A call node runs the server's built-in call tools and a saved MCP server's, never a catalog one. */
export function callNodeTools(workflow: unknown): string[] {
  const found = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (o.node === "call" && typeof o.tool === "string") found.add(o.tool);
    Object.values(o).forEach(walk);
  };
  walk(workflow);
  return [...found].sort();
}

/** Every tool of a workflow whose permission decides whether a run may start, once, sorted: those its call nodes call, and
 *  the MCP tools its agent nodes are given. */
export const stepTools = (workflow: unknown): string[] => [...new Set([...callNodeTools(workflow), ...workflowMcpTools(workflow)])].sort();

/** The tools a 409 `agent_not_runnable` names as stopping a workflow's call nodes (approvals/1): `denied`, set to
 *  deny; `asks`, set to ask, which a call node can't wait for. Each is an array of settings keys, present only when not
 *  empty. */
export function toolBlockers(details: Record<string, unknown> | null | undefined): { denied: string[]; asks: string[] } {
  const names = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? [...new Set(v as string[])] : []);
  return { denied: names(details?.denied), asks: names(details?.asks) };
}

/** The capabilities that have a provider choice, in the server's order: `capabilities.tools` entries that carry one. */
export function toolChoices(raw: unknown): ToolChoice[] {
  return (Array.isArray(raw) ? raw : []).flatMap((t): ToolChoice[] => {
    const e = t as Partial<ToolChoice> | null;
    if (!e || typeof e.name !== "string" || !Array.isArray(e.providers) || !e.providers.length) return [];
    return [{
      name: e.name, providers: e.providers, provider: e.provider ?? e.providers[0], default_provider: e.default_provider ?? e.providers[0], resolves: e.resolves && typeof e.resolves === "object" ? e.resolves : {},
      available: e.available !== false, ...(typeof e.reason === "string" && e.reason ? { reason: e.reason } : {}),
    }];
  });
}

/** A tool's permission on this server (`capabilities.tools`, approvals/1): the one in force (its setting, else the owner's
 *  default), the owner's default, those it may be set to, and `ask_needs: "password"` where ask can't be answered here
 *  (accounts off: approving a call takes the owner's password sign-in). */
export type ToolGate = { name: string; permission: Permission; default_permission: Permission; permissions: Permission[]; ask_needs?: "password" };

/** Said wherever a tool the server's table denies shows: the server's deny is absolute (it holds over an agent's own
 *  allow or ask and over Never ask). */
export const SERVER_DENY = "Refused on this server for every agent, whatever the agent's own setting or Never ask.";
/** Said beside a tool whose permission is deny: what deny does not do (its words are tl-tools'). */
export const DENY_ONLY = "Deny stops this tool only. The agent can still reach the web with other tools it has, such as browser, bash or web_search: deny those too to keep it offline.";

/** An MCP tool as its server's read lists it (GET /v2/settings/mcp-servers/{name}): this server's permission in force for it. */
type McpListed = { name: string; tools: readonly { name: string; permission?: Permission }[] };

/** Whether this server denies `name` for every agent, from the newest word there is on it: the agent's read when it lists
 *  the tool (permission deny, from the server: read after capabilities, so a deny lifted since holds nothing); else, for an
 *  MCP tool, its server's read; else the server's table (capabilities' permission in force). */
export const serverDenies = (name: string, gates: readonly ToolGate[], read?: readonly AgentTool[], mcpServers?: readonly McpListed[]): boolean => {
  const own = read?.find((t) => t.name === name);
  if (own) return own.permission === "deny" && own.permission_from === "server";
  const grant = grantOf(name);
  const listed = grant ? mcpServers?.find((s) => s.name === grant.server)?.tools.find((t) => t.name === grant.tool) : undefined;
  if (listed) return listed.permission === "deny";
  return gates.some((g) => g.name === name && g.permission === "deny");
};

/** Each tool's permission, in the server's order: every `capabilities.tools` entry carries one, the owner's default and
 *  those offered. None until the capabilities read answers. */
export function toolGates(raw: unknown): ToolGate[] {
  return ((raw ?? []) as ToolGate[]).map(({ name, permission, default_permission, permissions, ask_needs }) => ({ name, permission, default_permission, permissions, ...(ask_needs === "password" ? { ask_needs } : {}) }));
}

const PROVIDER: Record<string, string> = { auto: "auto", firecrawl: "Firecrawl", native: "native", kernel: "kernel fetch", "firecrawl-keyless": "Firecrawl keyless", "exa-keyless": "Exa keyless", deepseek: "DeepSeek Search & Fetch", parallel: "Parallel" };
/** web_fetch's own help, where its ids mean another thing than search's (tool-plane.ts explainCapability): its auto is the
 *  built-in web_fetch, which reads through Firecrawl's key, else Parallel's, else keyless Firecrawl; Firecrawl, keyed or not, is sent each URL it reads.
 *  The browser's own names and help: its providers are another set from search's and fetch's, and two of its ids
 *  ("auto", "kernel") mean other things there. The ids and the auto rule are the server's: packages/serve/src/tool-plane.ts
 *  PROVIDERS.browser (auto, browserbase, kernel, chrome) and browserBy (auto is Browserbase where its keys are set or
 *  saved, else Kernel where its key is, else unavailable; chrome is not set up on any server yet); the keys are
 *  tool-keys.ts' browserbase and kernel rows. */
const BY_TOOL: Record<string, { label: Record<string, string>; help: Record<string, string> }> = {
  web_fetch: {
    label: {},
    help: {
      auto: "Built in (our web_fetch). Its engine: Firecrawl on its key where this server holds one; else Parallel's extract where it holds that key; else keyless Firecrawl. Firecrawl is sent each URL read. The guarded direct fetch is behind each.",
      firecrawl: "Firecrawl's scrape on the Firecrawl key: a third party, sent each URL read (never a private or local one). This server's own fetch is behind it.",
      deepseek: "DeepSeek's fetch on the DeepSeek Search & Fetch key: a third party, sent each URL read (never a private or local one). This server's own fetch is behind it.",
      "firecrawl-keyless": "Firecrawl's keyless fetch: no key, a third party, sent each URL read (never a private or local one). This server's own fetch is behind it.",
    },
  },
  browser: {
    label: { auto: "Auto (Browserbase where its key is saved, else Kernel)", browserbase: "Browserbase", kernel: "Kernel", chrome: "Local Chrome" },
    help: {
      auto: "Browserbase where its key is set or saved, else Kernel where its key is; unavailable with neither.",
      browserbase: "Browserbase's hosted browser: needs the Browserbase key and project id.",
      kernel: "Kernel's hosted browser: needs the Kernel key.",
      chrome: "A Chrome on this server's own host. No server sets one up yet, so it stays unavailable.",
    },
  },
};
/** A provider's name as a person reads it, for `tool` where that tool names its own (the browser); one the console does
 *  not know is shown as the server names it. */
export const providerLabel = (provider: string, tool?: string) => (tool && BY_TOOL[tool]?.label[provider]) ?? PROVIDER[provider] ?? provider;

const HELP: Record<string, string> = {
  auto: "Built in (our web_search). Its engine: Firecrawl on its key where this server holds one; else Parallel where it holds that key; else keyless Firecrawl, with keyless Exa behind it.",
  firecrawl: "Firecrawl's search: needs the Firecrawl key.",
  native: "The harness's own search, or the model provider's hosted one, never a third party: unavailable where there is none.",
  "firecrawl-keyless": "Firecrawl's keyless search: no key, a third party, with keyless Exa behind it.",
  "exa-keyless": "Exa's keyless search: no key, a third party.",
  deepseek: "DeepSeek's search: needs the DeepSeek Search & Fetch key.",
  parallel: "Parallel: needs the Parallel key.",
  kernel: "This server's own fetch, guarded against private addresses.",
};
/** What choosing a provider means, in a line, for `tool` where that tool says its own; none for one the console does not
 *  know. */
export const providerHelp = (provider: string, tool?: string): string | undefined => (tool && BY_TOOL[tool]?.help[provider]) ?? HELP[provider];

/** What a capability resolves to, said plainly: a provider's name, or the server's "unavailable: <reason>". */
export function resolution(value: string | undefined, tool?: string): { text: string; unavailable: boolean } {
  if (!value) return { text: "not known", unavailable: false };
  return value.startsWith("unavailable") ? { text: value, unavailable: true } : { text: providerLabel(value, tool), unavailable: false };
}

/** `settings` with `tool`'s `field` set to `value`, the tool's other setting kept. One equal to `fallback` (what applies
 *  when this layer sets none), or undefined, is no setting; a tool left with none goes. Never changes `settings`. */
function withField<K extends "provider" | "permission">(settings: ToolSettings, tool: string, field: K, value: ToolSettings[string][K] | undefined, fallback: string): ToolSettings {
  const { [tool]: old, ...rest } = settings;
  const { [field]: _gone, ...kept } = old ?? {};
  const next = value === undefined || value === fallback ? kept : { ...kept, [field]: value };
  return Object.keys(next).length ? { ...rest, [tool]: next } : rest;
}

/** `settings` with `tool`'s provider set to `provider`, its permission kept. One equal to `fallback` (what applies when this
 *  layer sets none: the built-in default for the server's, the server's for an agent's), or undefined, is no setting: the
 *  row takes its default again. Never changes `settings`. */
export const withProvider = (settings: ToolSettings, tool: string, provider: ToolSetting["provider"], fallback: string): ToolSettings => withField(settings, tool, "provider", provider, fallback);

/** The web tools an agent's own Jev switch is on: `jev: "off"` on either turns Jev off for both. */
export const JEV_TOOLS = ["web_search", "web_fetch"] as const;
/** Whether an agent's own `settings` leave Jev on for its web tools: neither carries `jev: "off"`. */
export const jevOn = (settings: ToolSettings): boolean => !JEV_TOOLS.some((name) => settings[name]?.jev === "off");
/** `settings` with the agent's Jev switch `on`: off writes `jev: "off"` on web_search; on takes `jev` off both web tools, a
 *  tool left with no setting gone. Every other key and field is kept. Never changes `settings`. */
export function withJev(settings: ToolSettings, on: boolean): ToolSettings {
  if (!on) return { ...settings, web_search: { ...settings.web_search, jev: "off" } };
  return Object.fromEntries(Object.entries(settings).flatMap(([name, setting]): [string, ToolSetting][] => {
    if (!(JEV_TOOLS as readonly string[]).includes(name) || setting.jev === undefined) return [[name, setting]];
    const { jev: _off, ...kept } = setting;
    return Object.keys(kept).length ? [[name, kept]] : [];
  }));
}

/** `settings` with `tool`'s permission set to `permission`, its provider kept. One equal to `fallback` (the owner's default
 *  for the server's, the server's for an agent's), or undefined, is no setting. Never changes `settings`. */
export const withPermission = (settings: ToolSettings, tool: string, permission: Permission | undefined, fallback: Permission): ToolSettings => withField(settings, tool, "permission", permission, fallback);

/** The settings a layer sets, of `answer` (GET /v2/settings/tools gives every capability's provider, its default filled
 *  in, and each permission set): every key and every field as the server holds it, a key this page shows no row for (a
 *  catalog tool's, an MCP server's wildcard) and a field this console doesn't know included, but a capability's provider
 *  equal to its default, which is the default filled in. A PUT replaces the whole map, so a save made from these keeps
 *  what it does not change. */
export function ownSettings(answer: ToolSettings, choices: readonly ToolChoice[]): ToolSettings {
  const defaults = new Map(choices.map((c) => [c.name, c.default_provider]));
  return Object.fromEntries(Object.entries(answer).flatMap(([key, setting]) => {
    if (!setting || typeof setting !== "object") return [];
    const { provider, ...rest } = setting;
    const own = provider !== undefined && !(defaults.has(key) && provider === defaults.get(key)) ? { ...rest, provider } : rest;
    return Object.keys(own).length ? [[key, own]] : [];
  }));
}

/** A refused save's issues (`field` → message, as saveError keys them) for one tool under `prefix`
 *  (`definition.tool_settings` for an agent, none for the server's), and those for none of `shown`. */
export function issuesFor(fields: Record<string, string>, prefix: string, shown: readonly string[]): { byTool: Record<string, string[]>; rest: string[] } {
  const byTool: Record<string, string[]> = {};
  const rest: string[] = [];
  for (const [field, message] of Object.entries(fields)) {
    if (prefix && field !== prefix && !field.startsWith(`${prefix}.`) && !field.startsWith(`${prefix}/`)) continue;
    const tail = prefix ? field.slice(prefix.length + 1) : field;
    const tool = [...shown].sort((a, b) => b.length - a.length).find((c) => tail === c || tail.startsWith(`${c}.`) || tail.startsWith(`${c}/`));
    if (tool) (byTool[tool] ??= []).push(message);
    else rest.push(message);
  }
  return { byTool, rest };
}

type PinScalar = Exclude<ToolPin[string], object>;
/** A keys pin (tool-gate.ts PinKeys): the keys an object argument may hold, any values. */
type PinKeys = Exclude<ToolPin[string], PinScalar | unknown[]>;
const isKeys = (value: ToolPin[string]): value is PinKeys => typeof value === "object" && value !== null && !Array.isArray(value);
/** A one-of list in the gate's one form (tool-gate.ts canonicalChoices): each value once, null first, then by JSON text. */
const choicesOf = (value: Exclude<ToolPin[string], PinKeys>): PinScalar[] => {
  if (!Array.isArray(value)) return [value as PinScalar];
  const texts = [...new Set(value.filter((one) => one !== null).map((one) => JSON.stringify(one)))].sort();
  return [...(value.includes(null) ? [null] : []), ...texts.map((text) => JSON.parse(text) as PinScalar)];
};
/** A pinned value in words: text as it is, any other as JSON (tool-gate.ts scalarWords; null is said by pinLine). */
const valueWords = (one: PinScalar): string => (typeof one === "string" ? one : JSON.stringify(one));

/** A pin in words, in the gate's order (tool-gate.ts pinWords: arguments sorted, each list in its one form, a keys pin's
 *  keys sorted), so the screen and a refusal read alike: "event must be left out or COMMENT; method must be one of create,
 *  delete_pending"; "properties may hold only the key hs_lead_score (any value)". */
export function pinLine(pin: ToolPin): string {
  return Object.keys(pin).sort().map((arg) => {
    const value = pin[arg]!;
    if (isKeys(value)) {
      const keys = [...new Set(value.keys)].sort();
      return keys.length === 1 ? `${arg} may hold only the key ${keys[0]} (any value)` : `${arg} may hold only the keys ${keys.join(", ")} (any values)`;
    }
    const values = choicesOf(value);
    const nullable = values[0] === null;
    const rest = (nullable ? values.slice(1) : values).map((one) => valueWords(one));
    if (!rest.length) return `${arg} must be left out`;
    const of = rest.length === 1 ? rest[0] : `one of ${rest.join(", ")}`;
    return `${arg} must be ${nullable ? `left out or ${of}` : of}`;
  }).join("; ");
}
/** What every pin says after its words. */
export const PIN_HOLDS = "Calls outside it are refused before they run or ask.";
/** A pin that doesn't read (pin_broken): it fails closed. */
export const PIN_BROKEN = "This pin doesn't read, so every call to this tool is refused. Set the pin again, or remove the tool's setting.";
