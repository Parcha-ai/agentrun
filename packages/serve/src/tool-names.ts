// A tool's catalog name, read and written in one place: the grammar every place that takes one holds it to (an agent's
// grant, the tool settings, a learned workflow, a template's manifest and evals, the API's schemas). A catalog name is
//   <tool>                       a tool of this server (`read`, `web_fetch`, `decisions.jev`)
//   <source>:<group>/<action>    one tool of a source: `mcp:<server>/<tool>`, `monid:<provider>/<endpoint>`
//   <source>:<group>/*           every tool of a group (a settings key, and a grant read against its listing)
// An MCP server's name is lowercase letters, digits and `-`, starting with a letter, at most 32 (no `_`, so
// `mcp__<server>__<tool>` splits one way). An MCP tool's own name is letters, digits, `_` and `-`, at most 64: the
// characters the model APIs take in a tool's name, so there is one charset, and a name one place takes no other refuses.
// A monid provider's slug and an endpoint's path are monid's own (its listing, GET /v1/endpoints): a slug is lowercase
// letters, digits, `.` and `-` (`apollo`, `api.strale.io`); an endpoint is its path less the leading `/`, in letters,
// digits and `-._:{}/` (`people/match`, `people/{id}`). Its wire name is catalog.ts wireName's, hashed when long.
// It imports nothing (its test holds it to that): the console bundles it from source, as `@agentrun/tool-names`.

/** A wire name: at most 52 characters, not the adapter's 64. One CLI gives the model the name with a 12-character
 *  `mcp__hands__` prefix, and the model API's 64-character limit is on the name the model sees, so 52 is the budget that
 *  holds on every harness. The identity branch reads it: a plain 53-64 character name of valid characters must not skip
 *  the mapping and come out over budget. An MCP tool whose `mcp__<server>__<tool>` is past it (Composio's 58-character
 *  `mcp__slack__SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION`) is granted and called by its hashed name. */
export const WIRE_NAME = /^[A-Za-z0-9_-]{1,52}$/;

const SERVER = "[a-z][a-z0-9-]{0,31}";
const TOOL = "[A-Za-z0-9_-]{1,64}";
const PROVIDER = "[a-z0-9][a-z0-9.-]{0,63}";
const ENDPOINT = "[A-Za-z0-9_.:{}-][A-Za-z0-9_.:{}/-]{0,199}";
const PLAIN = `[a-z][a-z0-9_-]{0,63}(?:\\.${TOOL})?`;
const MCP_PREFIX = "mcp:";
const MONID_PREFIX = "monid:";
/** The provider a granted monid endpoint's call is charged by (runner/monid-run.ts), whatever provider monid lists it under:
 *  the name a run's allowance for monid takes (prices.ts budgetProviders). */
export const MONID_PROVIDER = "monid";
const ALL = "*";

/** An MCP server's name. */
export const MCP_SERVER_NAME = new RegExp(`^${SERVER}$`);
/** An MCP tool's own name, as its server lists it. */
export const MCP_TOOL_NAME = new RegExp(`^${TOOL}$`);
/** A catalog tool's name, as a JSON Schema pattern (openapi.ts): `mcp:<server>/<tool>`, `monid:<provider>/<endpoint>`,
 *  or either's wildcard. */
export const CATALOG_KEY_PATTERN = `^(?:mcp:${SERVER}/(?:\\*|${TOOL})|monid:${PROVIDER}/(?:\\*|${ENDPOINT}))$`;
/** One MCP tool's catalog key, without a server wildcard: the same server/tool grammar as mcpNameOf. */
export const MCP_TOOL_KEY_PATTERN = `^mcp:${SERVER}/${TOOL}$`;
const MCP_NAME = new RegExp(`^mcp:(${SERVER})/(\\*|${TOOL})$`);
const MONID_NAME = new RegExp(`^monid:(${PROVIDER})/(\\*|${ENDPOINT})$`);
const PLAIN_NAME = new RegExp(`^${PLAIN}$`);

/** A catalog name, read: a plain tool's, one MCP tool's or one monid endpoint's, or a group's wildcard (an MCP server's
 *  tools, a monid provider's endpoints). */
export type ToolName =
  | { kind: "plain"; name: string }
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "mcp-server"; server: string }
  | { kind: "monid"; provider: string; endpoint: string }
  | { kind: "monid-provider"; provider: string };

/** Catalog name `name` read, or undefined for one outside the grammar. */
export function parseToolName(name: string): ToolName | undefined {
  if (isMonidName(name)) {
    const match = MONID_NAME.exec(name);
    if (!match) return undefined;
    return match[2] === ALL ? { kind: "monid-provider", provider: match[1]! } : { kind: "monid", provider: match[1]!, endpoint: match[2]! };
  }
  if (!isMcpName(name)) return PLAIN_NAME.test(name) ? { kind: "plain", name } : undefined;
  const match = MCP_NAME.exec(name);
  if (!match) return undefined;
  return match[2] === ALL ? { kind: "mcp-server", server: match[1]! } : { kind: "mcp", server: match[1]!, tool: match[2]! };
}

/** The catalog name of `name`: parseToolName's inverse. */
export function formatToolName(name: ToolName): string {
  if (name.kind === "plain") return name.name;
  if (name.kind === "monid" || name.kind === "monid-provider") return `${MONID_PREFIX}${name.provider}/${name.kind === "monid" ? name.endpoint : ALL}`;
  return `${MCP_PREFIX}${name.server}/${name.kind === "mcp" ? name.tool : ALL}`;
}

/** Whether `name` is in monid's namespace (`monid:`), well formed or not, as isMcpName is for MCP's. */
export const isMonidName = (name: string): boolean => name.startsWith(MONID_PREFIX);
/** Whether `name` is a third-party catalog's (MCP's or monid's), well formed or not: its default is ask. */
export const isCatalogName = (name: string): boolean => isMcpName(name) || isMonidName(name);
/** Why `name`, in monid's namespace, is refused as a grant by its name alone. */
export const MONID_NAME_WORDS = (name: string): string => `${name} is not a monid endpoint's name: monid:<provider>/<endpoint> or monid:<provider>/*, the provider's slug (lowercase letters, digits, . and -) and the endpoint's path without its first / (letters, digits and -._:{}/), as monid lists them.`;
/** One monid endpoint's catalog name read (`monid:<provider>/<endpoint>`), or undefined for any other name. */
export function monidNameOf(name: string): { provider: string; endpoint: string } | undefined {
  const parsed = parseToolName(name);
  return parsed?.kind === "monid" ? { provider: parsed.provider, endpoint: parsed.endpoint } : undefined;
}

/** A built-in web tool, and what a monid provider or endpoint that does its work does, in words. */
export type MonidWebRow = { readonly tool: "web_search" | "web_fetch"; readonly does: string };
/** One MONID_WEB row, frozen as the table is: the served OpenAPI document hands out the same objects. */
const webRow = (tool: MonidWebRow["tool"], does: string): MonidWebRow => Object.freeze({ tool, does });
/** The monid providers and endpoints that do what the built-in web_search and web_fetch do, each with the tool it does
 *  the work of. A run with that tool on is not offered them (runner/monid-run.ts besideBuiltInWeb), and a save granting
 *  one beside that tool is warned (builtInWebWords). A provider's row (`exa`) covers every endpoint monid lists for it,
 *  today's and later ones: the provider sells web search and page reads only. An endpoint's row (`<provider>/<endpoint>`)
 *  covers that endpoint and comes before its provider's row: a search provider's page reader (`exa/contents`,
 *  `parallel/extract`, `keenable/v1/fetch`, as monid lists them), or a web endpoint of a provider that sells other data
 *  too. An endpoint that searches but answers with data web_search does not return has no row: dataforseo's
 *  serp/google-organic gives Google's ranking for a location, which a run granted it for rank data keeps beside
 *  web_search. Monid's listing says what an endpoint does only in free text, so this table is the one place that says
 *  it: the served OpenAPI document carries it beside the `built_in_web` reason, for a host that grants monid endpoints
 *  by name. */
export const MONID_WEB: Readonly<Record<string, MonidWebRow>> = Object.freeze({
  exa: webRow("web_search", "searches the web"),
  "exa/contents": webRow("web_fetch", "reads web pages"),
  keenable: webRow("web_search", "searches the web"),
  "keenable/v1/fetch": webRow("web_fetch", "reads web pages"),
  parallel: webRow("web_search", "searches the web"),
  "parallel/extract": webRow("web_fetch", "reads web pages"),
  serpapi: webRow("web_search", "returns search engine results"),
  "dataforseo/onpage/content-parsing": webRow("web_fetch", "reads web pages"),
});
/** MONID_WEB's own row `key`, never a property every object has (`constructor`). */
const webRowOf = (key: string): MonidWebRow | undefined => (Object.hasOwn(MONID_WEB, key) ? MONID_WEB[key] : undefined);
/** The MONID_WEB row of one monid endpoint: its own, else its provider's; undefined for an endpoint that does neither. */
export const monidWebOf = (provider: string, endpoint: string): MonidWebRow | undefined => webRowOf(`${provider}/${endpoint}`) ?? webRowOf(provider);
/** The built-in web tools a MONID_WEB row can name. */
const BUILT_IN_WEB = ["web_search", "web_fetch"] as const;
/** The reason of a save's warning for such an endpoint (builtInWebWords). */
export const BUILT_IN_WEB_REASON = "built_in_web";
const listed = (names: readonly string[]) => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** The warning for the monid grant `grant` among the agent's `tools`: an endpoint MONID_WEB covers, or a provider's
 *  wildcard holding any, granted beside the built-in tool that does its work. A warning, never a refusal: the grant
 *  saves, and a run with that tool on is not offered the endpoint. Undefined for any other grant, and for one whose
 *  built-in tool is not granted (beside web_fetch alone, a search is kept). */
export function builtInWebWords(grant: string, tools: readonly string[]): string | undefined {
  const parsed = parseToolName(grant);
  const builtIn = (named: readonly string[]) => {
    const on = BUILT_IN_WEB.filter((tool) => named.includes(tool) && tools.includes(tool));
    return `${on.join(" and ")} ${on.length === 1 ? "is" : "are"} built in`;
  };
  if (parsed?.kind === "monid") {
    const row = monidWebOf(parsed.provider, parsed.endpoint);
    return row && tools.includes(row.tool) ? `${grant} ${row.does}; ${builtIn([row.tool])}, so the agent doesn't need it.` : undefined;
  }
  if (parsed?.kind !== "monid-provider") return undefined;
  const whole = webRowOf(parsed.provider);
  const rows = Object.entries(MONID_WEB).filter(([key]) => key.startsWith(`${parsed.provider}/`));
  const held = rows.filter(([, row]) => tools.includes(row.tool));
  if (whole && tools.includes(whole.tool)) {
    const others = rows.filter(([, row]) => !tools.includes(row.tool)).map(([key]) => key);
    return `${grant} grants ${parsed.provider}'s endpoints${others.length ? ` other than ${listed(others)}` : ""}, which search the web or read its pages; ${builtIn([whole.tool, ...held.map(([, row]) => row.tool)])}, so the agent doesn't need them.`;
  }
  if (!held.length) return undefined;
  const which = held.length === 1 ? held[0]![1].does : "search the web or read its pages";
  return `${grant} grants ${listed(held.map(([key]) => key))}, which ${which}; ${builtIn(held.map(([, row]) => row.tool))}, so the agent doesn't need ${held.length === 1 ? "it" : "them"}.`;
}

/** The built-in web tools whose work the monid grant `grant` does (MONID_WEB): an endpoint's row, or for a provider's
 *  wildcard its provider's row and every endpoint row under it. None for any other grant. */
export function monidWebToolsOf(grant: string): ("web_search" | "web_fetch")[] {
  const parsed = parseToolName(grant);
  if (parsed?.kind === "monid") {
    const row = monidWebOf(parsed.provider, parsed.endpoint);
    return row ? [row.tool] : [];
  }
  if (parsed?.kind !== "monid-provider") return [];
  const rows = [webRowOf(parsed.provider), ...Object.entries(MONID_WEB).filter(([key]) => key.startsWith(`${parsed.provider}/`)).map(([, row]) => row)];
  return BUILT_IN_WEB.filter((tool) => rows.some((row) => row?.tool === tool));
}

/** One MCP tool's catalog name, `mcp:<server>/<tool>`: what the gate, the pin and the timeline key its calls by. */
export const mcpToolName = (server: string, tool: string): string => formatToolName({ kind: "mcp", server, tool });

/** Whether `name` is in MCP's namespace (`mcp:`), well formed or not: a name MCP's checks answer for, so one that does
 *  not parse is refused in MCP's words, and the gate's default for it is MCP's (ask), never a built-in's. */
export const isMcpName = (name: string): boolean => name.startsWith(MCP_PREFIX);

/** One MCP tool's catalog name read (`mcp:<server>/<tool>`), or undefined for any other name, a server's wildcard too. */
export function mcpNameOf(name: string): { server: string; tool: string } | undefined {
  const parsed = parseToolName(name);
  return parsed?.kind === "mcp" ? { server: parsed.server, tool: parsed.tool } : undefined;
}

/** The MCP server `name` names, one of its tools or its wildcard; undefined for any other name. */
export function mcpServerOf(name: string): string | undefined {
  const parsed = parseToolName(name);
  return parsed?.kind === "mcp" || parsed?.kind === "mcp-server" ? parsed.server : undefined;
}

/** Why a grant of an MCP server's tool is refused by its name alone, said after the grant (`mcp:<server>/<tool> ...`): the
 *  one place the console's picker and the save's blockers (runnable.ts) both read it. `hands` is the harnesses' own tools'
 *  server. */
export const MCP_HANDS_WORDS = "names the MCP server hands, a name the harnesses keep for their own tools: save the server under another name.";
/** MCP_HANDS_WORDS when the grant names the server `hands`; undefined otherwise. A name's length refuses nothing: one whose
 *  `mcp__<server>__<tool>` is past the budget every harness's names share is called by its hashed wire name (catalog.ts
 *  wireName), and read back by lookup. */
export const mcpGrantNameProblem = (server: string, _tool: string): string | undefined => (server === "hands" ? MCP_HANDS_WORDS : undefined);
/** Why two granted catalog tools can't both be granted: the harnesses call both by one wire name (`wire`, catalog.ts
 *  wireName), so neither could be told apart. Said after the later grant. */
export const sameWireWords = (tool: string, other: string, wire: string): string => `${tool} and ${other} are called by one name on every harness (${wire}): grant one of them by name.`;
/** How many of one tool's dropped shapes a refusal names; the rest are counted. */
const DROPPED_SAID = 5;
/** Why `harness` drops or retypes the input of the catalog tool `tool` (its facts' schemaProblems, each said under the
 *  tool's wire name): the words a save's blocker and a saved MCP server's read both say. Every shape is named (up to
 *  DROPPED_SAID, the rest counted), so a schema with two is fixed in one save, not found one save at a time. */
export const droppedWords = (tool: string, harness: string, dropped: readonly string[]): string => {
  const said = dropped.slice(0, DROPPED_SAID).map((problem) => problem.replace(/^[A-Za-z0-9_-]+: /, ""));
  const more = dropped.length - said.length;
  return `The tool ${tool} cannot be offered on ${harness}: ${said.join("; ")}${more ? `; and ${more} more` : ""}.`;
};
