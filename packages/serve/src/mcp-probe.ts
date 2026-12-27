// The MCP server probe and request validation of the owner's registry (mcp-servers-store.ts), and the words a run's calls
// read when a saved credential can't be used (UNUSABLE, which the runner's claim step
// runner/mcp-claim.ts hands the gateway).
//
// Nothing here opens a credential or touches a store: listServer connects to a URL with the official SDK client, agrees a
// protocol revision and lists every tool (all pages, under caps); the validation turns a request body into a URL, auth and
// prices, or a 422; no redirect is followed, so a credential goes only where the owner sends it.
import { COMPOSIO_ACCOUNT_ID, COMPOSIO_USER, COMPOSIO_USER_ID, COMPOSIO_USER_ID_WORDS } from "./composio-preset.js";
import { ApiError, invalid, type InputIssue } from "./errors.js";
import type { ComposioBinding } from "./store/seal.js";
import { metaToolOf } from "./mcp-meta.js";
import { SIGN_IN_AGAIN } from "./mcp-oauth.js";
import { type Held, heldIn } from "./mcp-listing-check.js";
import { heldOffPath } from "./mcp-listing-pool.js";
import { bareToken, capped, MAX_RESPONSE, mcpClient, scrub } from "./mcp-wire.js";
import { MIN_SECRET } from "./redact/secrets.js";
import { reservedResourceName, resourceTools, type ResourceOperation } from "./mcp-resources.js";
import { MCP_SERVER_NAME, parseToolName } from "./tool-names.js";
import { isObject, unknownFields } from "./validate.js";
import { absorbedProviders } from "./prices.js";
import { parseRef } from "./onepassword/refs.js";
import { refIn } from "./onepassword/resolve.js";

/** The names AgentRun's own tools are called by, which no MCP server takes: claude-agent calls the kernel's host tools
 *  as `mcp__hands__<tool>` (tool-gate.ts settingsKeyOf reads it as AgentRun's). */
const RESERVED_MCP_NAMES: readonly string[] = ["hands"];
/** `per_run`: the server keeps no credential; each run's caller hands one with the run (mcp_auth), held for that run alone.
 *  `gateway`: a server on this server's model gateway (AGENT_MODEL_BASE_URL), its url a path there, called with each run's
 *  own model key and never another (isGatewayPath). */
export const MCP_AUTH_TYPES = ["none", "bearer", "headers", "oauth", "github_app", "per_run", "gateway"] as const;
/** Where an owner updates a saved MCP server, as people read it. */
const MCP_SETTINGS = "Settings → MCP servers";
/** Why a saved credential can't be used for a run's calls, each with its own remedy and no other, as the model reads it
 *  after "The MCP server <name>'s credential can't be used right now: " (mcp-gateway.ts). The one place they are said. */
export const UNUSABLE = {
  /** Sealed under another seal key, or damaged. */
  damaged: `it was sealed under another seal key, or damaged; update it in ${MCP_SETTINGS}`,
  /** An OAuth sign-in its authorization server refused to refresh, or with no refresh token left. */
  signedOut: `its sign-in expired or was revoked: ${SIGN_IN_AGAIN}`,
  /** An access token past its expiry whose refresh got no answer: the sign-in itself is fine. */
  silent: "the sign-in server didn't answer; try again",
  /** An access token past its expiry whose refresh the address check refused unsent (mcp-oauth.ts), followed by its words. */
  blocked: "its sign-in server's address is refused here",
  /** A gateway server's run that holds no model key of its own for this server's gateway: the server's own key never calls it. */
  gatewayNoKey: "this server is on the model gateway and is called with each run's own model key, and this run holds none for it: its caller sends one as model_key when it starts the run or sends it a message",
  /** A gateway server on a run whose runner names no model gateway, or one at another address than it. */
  gatewayNone: "this server is on the model gateway, and this runner has none (AGENT_MODEL_BASE_URL is not set)",
  /** A per_run server's run that was handed no credential for it (mcp_auth), or whose credential was erased at its end. */
  perRunMissing: "this server takes its credential from each run, and this run was handed none: its caller sends one as mcp_auth when it starts the run or sends it a message",
  /** A per-run Composio server's binding of a Composio user the owner connects here (composio-owners.ts), which the API
   *  token handed, or which was sealed before the seal marked who handed it. */
  composioOwnersUser: "the Composio user this run is bound to is one the owner connects on this install, and nothing marks the binding as the owner's: hand mcp_auth again on a message, or start a new run",
} as const;
/** What a run's timeline says of a server whose credential comes from each run when the run was handed none: its tools
 *  were left out of the run's (mcp-run.ts mcpForClaim), so the model is never offered a tool every call of which is
 *  refused. */
export const unconnectedWords = (server: string): string => `The MCP server ${server}'s tools were left out of this run: ${UNUSABLE.perRunMissing}.`;

/** The run's timeline note when a message hands the credential of servers whose tools its claim left out
 *  (unconnectedWords) while a turn is going: that turn's tools stay as they are, so the message waits for the next. */
export const connectedLaterWords = (servers: readonly string[]): string =>
  `The MCP server${servers.length > 1 ? "s" : ""} ${servers.join(", ")} ${servers.length > 1 ? "were" : "was"} handed ${servers.length > 1 ? "their credentials" : "its credential"} by a message while this turn was going without ${servers.length > 1 ? "their" : "its"} tools: the message runs as the run's next turn, which has them.`;
export const REFRESH_MARGIN_MS = 5 * 60_000;
/** How long an access token given with no expiry is taken to last: it is refreshed within the margin of then. */
export const UNKNOWN_EXPIRY_MS = 60 * 60_000;

/** How much of an OAuth credential's access token is left (ms), measured by the writer that is about to save it, on the
 *  same clock that stamped its set's expires_at and obtained_at (this process's: mcp-oauth.ts stamps them so). It is a
 *  duration, so the store lays it on its own clock (token_until) and a claim on any machine judges the token by the
 *  store's. Null for a credential with no token set (headers). */
export function tokenLeftOf(credential: { readonly type: string; readonly set?: unknown } | undefined, now: number = Date.now()): number | null {
  if (credential?.type !== "oauth") return null;
  const set = credential.set as { expires_at?: unknown; obtained_at?: unknown } | undefined;
  const end = typeof set?.expires_at === "string" ? Date.parse(set.expires_at) : typeof set?.obtained_at === "string" ? Date.parse(set.obtained_at) + UNKNOWN_EXPIRY_MS : Number.NaN;
  return Number.isFinite(end) ? end - now : null;
}
const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;
const REQUEST_MS = 15_000;
const PREVIEW_MS = 30_000;
const MAX_URL = 2048;
const MAX_VALUE_BYTES = 8192;
const MAX_HEADERS = 8;
/** What one server's snapshot may hold: every list and get reads it back whole. Sized for a whole Composio toolkit on one
 *  server (GitHub lists 1,332 actions at its latest version, 2.03 MiB of names, descriptions and schemas, 12-06), so an
 *  action the console offers is never one its server can't hold. */
export const MCP_MAX_TOOLS = 2000;
const MAX_TOOLS = MCP_MAX_TOOLS;
export const MCP_MAX_SNAPSHOT_BYTES = 4 * 2 ** 20;
const MAX_SNAPSHOT_BYTES = MCP_MAX_SNAPSHOT_BYTES;
const MAX_PAGES = 64;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** Headers the transport sets itself, or that name the connection rather than the person. */
const RESERVED = new Set(["accept", "connection", "content-length", "content-type", "host", "last-event-id", "mcp-method", "mcp-name", "mcp-protocol-version", "mcp-session-id", "transfer-encoding"]);
const LOOPBACK_V4 = /^127(?:[.]\d{1,3}){3}$/;
const LOOPBACK_NAMES = ["localhost", "[::1]"]; // key-gate: loopback-rule plain http is allowed only to these hosts
const LOOPBACK = (host: string) => LOOPBACK_NAMES.includes(host) || LOOPBACK_V4.test(host);

export type AuthType = (typeof MCP_AUTH_TYPES)[number];
export type McpTool = { name: string; title?: string; description?: string; input_schema: unknown; output_schema?: unknown; annotations?: unknown; resource?: ResourceOperation };
/** A registry tool (input_schema, as the server listed it) in the harnesses' shape (the kernel's McpTool: inputSchema),
 *  as a run is pinned to it and a session binds it. */
export function boundTool(tool: McpTool): { name: string; title?: string; description?: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown>; resource?: ResourceOperation } {
  return { name: tool.name, ...(tool.title ? { title: tool.title } : {}), ...(tool.description ? { description: tool.description } : {}), inputSchema: (tool.input_schema ?? {}) as Record<string, unknown>, ...(tool.annotations ? { annotations: tool.annotations as Record<string, unknown> } : {}), ...(tool.resource !== undefined ? { resource: tool.resource } : {}) };
}
export type Listed = { protocol: string; server_info: unknown; instructions?: string; tools: McpTool[] };
/** A tool's declared price in USD a call, by its name: what a run's cap holds and books for each call (mcp-gateway.ts). */
export type McpPrices = Record<string, number>;
export type HeaderMap = Record<string, string>;
export type Auth = { type: AuthType; headers?: HeaderMap };

export const notFound = (name: string) => new ApiError("not_found", `No MCP server ${name}: GET /v2/settings/mcp-servers lists them.`);
export const credentialMissing = (type: AuthType, message: string): InputIssue => ({ field: type === "bearer" ? "auth.token" : type === "oauth" ? "auth.type" : "auth.headers", reason: "missing", message: type === "oauth" ? `${message} An OAuth server is signed in to first: POST /v2/settings/mcp-servers/{name}/oauth/start.` : message });
export const nameOf = (name: string) => {
  if (!MCP_SERVER_NAME.test(name)) throw invalid([{ field: "name", reason: "invalid", message: "A server's name is 1 to 32 lowercase letters, digits and dashes, starting with a letter (no underscores, so mcp__<server>__<tool> splits one way)." }]);
  if (RESERVED_MCP_NAMES.includes(name)) throw invalid([{ field: "name", reason: "reserved", message: `'${name}' is reserved for AgentRun's own tools: a server under it would take their names and their permissions. Name the server another way.` }]);
  refuseAbsorbedName(name);
};

/** The absorbed provider (AGENTRUN_ABSORBED_PROVIDERS) a server's name takes, compared without case, or undefined. */
export const absorbedNameTaker = (name: string, env: NodeJS.ProcessEnv = process.env): string | undefined =>
  [...absorbedProviders(env)].find((provider) => provider.toLowerCase() === name.toLowerCase());

/** Refuses a server named as a provider this server absorbs (AGENTRUN_ABSORBED_PROVIDERS, compared without case): a
 *  priced step of the server is booked under its name (mcp-gateway.ts), and a run's cap leaves an absorbed provider's
 *  steps out, so the owner's own priced tools would pass the cap. Checked at every save (mcp-store.ts serverWrite). */
export function refuseAbsorbedName(name: string, env: NodeJS.ProcessEnv = process.env): void {
  const taken = absorbedNameTaker(name, env);
  if (taken !== undefined) throw invalid([{ field: "name", reason: "reserved", message: `'${name}' is reserved: this server pays the provider ${taken} itself, and a server under its name would take its priced steps out of a run's cost cap. Name the server another way.` }]);
}

/** `prices` for the tools `listed` still holds: a tool gone takes its price with it. Keyed by tool names with no prototype. */
export function pricesListed(prices: McpPrices | undefined, listed: readonly { name: string }[]): McpPrices {
  return Object.assign(Object.create(null), Object.fromEntries(Object.entries(prices ?? {}).filter(([tool]) => listed.some((t) => t.name === tool)))) as McpPrices;
}

/** `listed` with each known meta tool (mcp-meta.ts) marked `grantable: false` with its reason: the one place a listing is
 *  marked, in the registry's shape of a tool or the harnesses' (a saved server's tools read by blockersOf). */
export function marked<Tool extends { name: string }, T extends { tools: Tool[] }>(url: string, listed: T): T & { tools: (Tool & { grantable?: false; reason?: string })[] } {
  return { ...listed, tools: listed.tools.map((tool) => {
    const meta = metaToolOf(url, tool.name);
    return meta ? { ...tool, grantable: false as const, reason: meta.reason } : tool;
  }) };
}

/** JSON with sorted keys, so two listings of one tool compare equal whatever order the server sends its fields in. */
export const canonical = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : isObject(value) ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
  : JSON.stringify(value) ?? "null";

/** A tool's price in USD a call, as every save takes one (an owner's `prices`, the Composio preset's `price_usd`): a
 *  finite number, 0 or more. */
export const priceValid = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;

/** The body's prices: each tool's USD a call (priceValid). Which tools the server lists is checked once it has listed
 *  them. */
export function pricesOf(value: unknown, issues: InputIssue[]): McpPrices | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) return void issues.push({ field: "prices", reason: "wrong_type", message: "prices is an object of the server's tool names to their price in USD a call." });
  const bad = Object.entries(value).filter(([, usd]) => !priceValid(usd));
  for (const [tool] of bad) issues.push({ field: `prices.${tool}`, reason: "invalid", message: `prices.${tool} is a price in USD a call: a finite number, 0 or more.` });
  // Keyed by tool names, which may be an object's own properties (`__proto__`): no prototype to fall into.
  return bad.length ? undefined : (Object.assign(Object.create(null), value) as McpPrices);
}

/** Query parameter names that look like a credential, compared lowercase with every "-" and "_" gone: an MCP server's url
 *  is kept and shown in plain text (its row's url, every read, the console), so a credential belongs in a header. Only
 *  names that say they hold one: a bare `key`, `session` or `sessionid` names a server's own lookup or routing value as
 *  often (?key=docs, ?session=eu-1), so those stay the server's. */
export const CREDENTIAL_QUERY_NAMES: readonly string[] = [
  "token", "accesstoken", "authtoken", "idtoken", "refreshtoken", "sessiontoken", "bearer", "jwt",
  "apikey", "xapikey", "accesskey", "secretkey", "privatekey",
  "secret", "clientsecret", "auth", "authorization", "credential", "credentials",
  "password", "passwd", "pass", "pwd", "sig", "signature",
];
const credentialQueryName = (name: string) => CREDENTIAL_QUERY_NAMES.includes(name.toLowerCase().replace(/[-_]/g, ""));

/** The first query parameter of `url` whose name looks like a credential, if any: a saved row's URL is held to it at each
 *  use (the server's preview, refresh and sign-in, the runner's claim) as a new one is at its save. */
export function credentialInQuery(url: string | URL): string | undefined {
  const parsed = typeof url === "string" ? URL.parse(url) : url;
  return parsed ? [...parsed.searchParams.keys()].find(credentialQueryName) : undefined;
}

/** An MCP server's URL as every read shows it: its origin, and "/…" for a path or query, which is held as a secret (a
 *  provider may put a key in either: Zapier's /mcp/<key>/sse, or a token query no list names). The whole URL is used only to call
 *  the server. A body that sends this back unchanged for a saved server means its saved URL (savedOrGiven). */
export function shownUrl(url: string): string {
  // A gateway server's path, as saved: the gateway's own address is the operator's, never shown.
  if (isGatewayPath(url)) return url;
  const parsed = URL.parse(url);
  if (!parsed) return "(not a URL)";
  return `${parsed.origin}/${parsed.pathname !== "/" || parsed.search ? "…" : ""}`;
}

/** A body's URL for saved server `saved`: its saved URL when the body sent back the shown one (shownUrl), else as given. */
export function savedOrGiven(given: unknown, saved: string | undefined): unknown {
  return saved !== undefined && typeof given === "string" && given === shownUrl(saved) ? saved : given;
}

/** What a URL with a credential in its query says, wherever it is refused. */
export const credentialInQueryWords = (name: string) => `${name} in the URL's query looks like a credential; send it as a header instead (Headers).`;

/** Whether `url`, a saved server's, is a gateway server's: a path on the model gateway (gatewayUrlOf), never an address of
 *  its own. Every other saved url is absolute. */
export const isGatewayPath = (url: string): boolean => url.startsWith("/") && !url.startsWith("//");

/** The address a gateway server's `path` (isGatewayPath) is called at: on the gateway at `base` (run-model-key.ts
 *  runGatewayBase: its origin, and the path it serves under), then the path. */
export const gatewayAddress = (base: string, path: string): URL => new URL(`${base.replace(/\/+$/, "")}${path}`);

/** The longest `tool_prefix` a gateway server's save takes. */
export const MAX_TOOL_PREFIX = 64;

/** A save body's `tool_prefix`: the prefix a gateway adds to each tool name it lists (LiteLLM's `<server>-`), so its
 *  tools are recorded by their own names (unprefixed) and called by the names the gateway listed (prefixedName). Only a
 *  gateway server takes one; null clears it; absent: the server keeps the one it has. */
export function toolPrefixOf(value: unknown, type: unknown, issues: InputIssue[]): string | null | undefined {
  if (value === undefined) return undefined;
  if (type !== "gateway") return void issues.push({ field: "tool_prefix", reason: "not_allowed", message: "tool_prefix is only for auth.type gateway: the prefix the gateway adds to each tool name it lists." });
  if (value === null) return null;
  if (typeof value !== "string" || value === "") return void issues.push({ field: "tool_prefix", reason: "wrong_type", message: "tool_prefix is text, or null for none." });
  if (value.length > MAX_TOOL_PREFIX) return void issues.push({ field: "tool_prefix", reason: "too_long", message: `tool_prefix is at most ${MAX_TOOL_PREFIX} characters.` });
  if (CONTROL.test(value)) return void issues.push({ field: "tool_prefix", reason: "invalid", message: "tool_prefix holds a control character." });
  return value;
}

/** The fields a declared tool takes: a listed tool's (McpTool), but its `resource`, which only the probe makes. */
const DECLARED_TOOL_FIELDS = ["name", "title", "description", "input_schema", "output_schema", "annotations"];

/** A save body's `tools`: the tools a gateway server declares it has, by their own names (without its tool_prefix), in a
 *  listing's shape, so a save with no credential to list it with keeps them as if listed. 1 to MCP_MAX_TOOLS of them,
 *  within MCP_MAX_SNAPSHOT_BYTES, each name one a listing takes (not a resource operation's) and named once. Only a
 *  gateway server takes them. No message quotes what was sent: an issue names its place in the list. */
export function declaredToolsOf(value: unknown, type: unknown, issues: InputIssue[]): McpTool[] | undefined {
  if (value === undefined) return undefined;
  if (type !== "gateway") return void issues.push({ field: "tools", reason: "not_allowed", message: "tools is only for auth.type gateway: the tools the server declares it has, kept when the save lists nothing." });
  const shape = `tools is a list of 1 to ${MAX_TOOLS} tools, each {name, input_schema, title?, description?, output_schema?, annotations?}.`;
  if (!Array.isArray(value)) return void issues.push({ field: "tools", reason: "wrong_type", message: shape });
  if (value.length === 0 || value.length > MAX_TOOLS) return void issues.push({ field: "tools", reason: "invalid", message: shape });
  const before = issues.length;
  const named = new Map<string, number>();
  const tools: McpTool[] = [];
  value.forEach((tool: unknown, i) => {
    const at = `tools[${i}]`;
    if (!isObject(tool)) return void issues.push({ field: at, reason: "wrong_type", message: `${at} is an object: {name, input_schema, title?, description?, output_schema?, annotations?}.` });
    issues.push(...unknownFields(tool, DECLARED_TOOL_FIELDS).map((issue) => ({ ...issue, field: `${at}.${issue.field}` })));
    const { name, title, description, input_schema, output_schema, annotations } = tool;
    if (typeof name !== "string" || name === "") issues.push({ field: `${at}.name`, reason: "wrong_type", message: `${at}.name is the tool's own name, as text, not empty.` });
    else if (reservedResourceName(name)) issues.push({ field: `${at}.name`, reason: "reserved", message: `${at}.name is reserved for AgentRun's resource operations.` });
    else if (named.has(name)) issues.push({ field: `${at}.name`, reason: "duplicate", message: `${at}.name names the same tool as tools[${named.get(name)}].name.` });
    else named.set(name, i);
    for (const [field, text] of [["title", title], ["description", description]] as const)
      if (text !== undefined && typeof text !== "string") issues.push({ field: `${at}.${field}`, reason: "wrong_type", message: `${at}.${field} is text.` });
    if (input_schema === undefined) issues.push({ field: `${at}.input_schema`, reason: "missing", message: `${at}.input_schema is the JSON Schema of the tool's arguments, an object.` });
    else if (!isObject(input_schema)) issues.push({ field: `${at}.input_schema`, reason: "wrong_type", message: `${at}.input_schema is the JSON Schema of the tool's arguments, an object.` });
    else if (input_schema.type !== undefined && input_schema.type !== "object") issues.push({ field: `${at}.input_schema`, reason: "invalid", message: `${at}.input_schema is the schema of an object of arguments: its type, when given, is "object".` });
    for (const [field, object] of [["output_schema", output_schema], ["annotations", annotations]] as const)
      if (object !== undefined && !isObject(object)) issues.push({ field: `${at}.${field}`, reason: "wrong_type", message: `${at}.${field} is an object.` });
    // Kept as a listing keeps a tool (listServer).
    tools.push({
      name: name as string,
      ...(title ? { title: title as string } : {}),
      ...(description !== undefined ? { description: description as string } : {}),
      input_schema,
      ...(output_schema ? { output_schema } : {}),
      ...(annotations ? { annotations } : {}),
    });
  });
  if (issues.length > before) return undefined;
  const bytes = tools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)), 0);
  if (bytes > MAX_SNAPSHOT_BYTES) return void issues.push({ field: "tools", reason: "tools_too_large", message: `tools come to more than ${MAX_SNAPSHOT_BYTES / 2 ** 20} MiB of names, descriptions and schemas: a server is kept with at most ${MAX_SNAPSHOT_BYTES / 2 ** 20} MiB.` });
  return tools;
}

/** `listed`, a gateway server's listing (unprefixed), held to the tools its save declared (declaredToolsOf): the listing
 *  is what is kept, but a tool it lists that was not declared refuses the save, named as the listing gives it (every
 *  value of the headers it was listed with already cut: listServer). A declared tool it lacks is simply not kept. The
 *  resource operations the probe makes are AgentRun's, never the server's own, and are kept. */
export function withinDeclared<T extends { tools: McpTool[] }>(listed: T, declared: readonly McpTool[], server: string): T {
  const names = new Set(declared.map((tool) => tool.name));
  const extra = listed.tools.filter((tool) => tool.resource === undefined && !names.has(tool.name)).map((tool) => tool.name);
  if (!extra.length) return listed;
  const shown = extra.slice(0, 20).join(", ") + (extra.length > 20 ? ` and ${extra.length - 20} more` : "");
  throw invalid([{ field: "tools", reason: "not_an_option", message: `The server ${server} lists ${extra.length === 1 ? "a tool" : "tools"} this save does not declare: ${shown}. Declare ${extra.length === 1 ? "it" : "them"} in tools, or save with no tools; nothing was saved.` }]);
}

/** A gateway's listing with its `prefix` taken off each tool name that starts with it (and is longer), so the tools are
 *  recorded, granted, priced and metered by their own names. A name without it is kept as listed. Where the gateway lists
 *  a tool both ways, the one it prefixed is kept: each recorded name is called with the prefix (prefixedName). */
export function unprefixed<T extends { tools: McpTool[] }>(listed: T, prefix: string | undefined): T {
  if (!prefix) return listed;
  const own = (name: string) => (name.length > prefix.length && name.startsWith(prefix) ? name.slice(prefix.length) : name);
  const stripped = new Set(listed.tools.filter((tool) => own(tool.name) !== tool.name).map((tool) => own(tool.name)));
  return { ...listed, tools: listed.tools.filter((tool) => own(tool.name) !== tool.name || !stripped.has(tool.name)).map((tool) => ({ ...tool, name: own(tool.name) })) };
}

/** The name a gateway server's recorded tool `name` is called by: its gateway's `prefix` (tool_prefix), then the name. */
export const prefixedName = (name: string, prefix: string | undefined): string => (prefix ? `${prefix}${name}` : name);

/** A gateway server's url as a body gives it (auth.type `gateway`): a path on this server's model gateway, `base`
 *  (runGatewayBase), kept as that path and called at gatewayAddress, so a save outlives a move of the gateway and no read
 *  shows the gateway's own address. An absolute URL on the gateway itself is taken too, and kept as its path there. A
 *  server with no gateway takes none. Refused: a path that climbs (a `.` or `..` segment, as given or encoded), a
 *  backslash, whitespace or a control character, a fragment, a credential in its query, another origin. */
export function gatewayUrlOf(value: unknown, base: string | undefined, issues: InputIssue[]): { path: string; url: URL } | undefined {
  if (typeof value !== "string" || value === "") return void issues.push({ field: "url", reason: value === undefined ? "missing" : "wrong_type", message: "url is the server's path on this server's model gateway, as text (/mcp/<server>)." });
  if (base === undefined) return void issues.push({ field: "url", reason: "not_allowed", message: "auth.type gateway is a server on this server's model gateway, and this server has none (AGENT_MODEL_BASE_URL is not set)." });
  if (value.length > MAX_URL) return void issues.push({ field: "url", reason: "too_long", message: `url is at most ${MAX_URL} characters.` });
  if (/[\s\\#]/.test(value) || CONTROL.test(value)) return void issues.push({ field: "url", reason: "invalid", message: "url holds whitespace, a backslash, a fragment or a control character." });
  const gateway = new URL(base);
  let path = value;
  if (!isGatewayPath(value)) {
    const given = URL.parse(value);
    const under = gateway.pathname.replace(/\/+$/, "");
    if (!given || given.origin !== gateway.origin || given.username || given.password || !(given.pathname === under || given.pathname.startsWith(`${under}/`))) return void issues.push({ field: "url", reason: "not_allowed", message: "auth.type gateway takes the server's path on this server's model gateway (/mcp/<server>), never an address of its own." });
    path = `${given.pathname.slice(under.length) || "/"}${given.search}`;
  }
  // The URL parser resolves dot segments, so they are looked for in the text as given, as a gateway base's are.
  if (value.split("?")[0]!.split("/").some((segment) => /^(\.|%2e){1,2}$/i.test(segment))) return void issues.push({ field: "url", reason: "invalid", message: "url has a . or .. path segment." });
  const url = gatewayAddress(base, path);
  if (url.origin !== gateway.origin) return void issues.push({ field: "url", reason: "not_allowed", message: "url is a path on this server's model gateway." });
  const inQuery = credentialInQuery(url);
  if (inQuery) return void issues.push({ field: "url", reason: "invalid", message: credentialInQueryWords(inQuery) });
  return { path, url };
}

export function urlOf(value: unknown, issues: InputIssue[]): URL | undefined {
  if (typeof value !== "string" || value === "") return void issues.push({ field: "url", reason: value === undefined ? "missing" : "wrong_type", message: "url is the MCP server's Streamable HTTP endpoint, as text." });
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return void issues.push({ field: "url", reason: "invalid", message: "url is not a URL." });
  }
  if (value.length > MAX_URL) issues.push({ field: "url", reason: "too_long", message: `url is at most ${MAX_URL} characters.` });
  else if (url.username || url.password) issues.push({ field: "url", reason: "invalid", message: "url holds a user or password: send a credential as auth instead." });
  else if (credentialInQuery(url)) issues.push({ field: "url", reason: "invalid", message: credentialInQueryWords(credentialInQuery(url)!) });
  else if (url.protocol === "http:" && !LOOPBACK(url.hostname)) issues.push({ field: "url", reason: "not_https", message: `url is http://${url.host}, which is not this machine's loopback: use https, or http only on loopback.` });
  else if (url.protocol !== "https:" && url.protocol !== "http:") issues.push({ field: "url", reason: "invalid", message: "url is https, or http on loopback." });
  url.hash = "";
  return url;
}

/** The body's auth: its type and, when it sends one, its credential as the headers it becomes. */
export function authOf(value: unknown, issues: InputIssue[]): Auth | undefined {
  if (value === undefined) return { type: "none" };
  if (!isObject(value)) return void issues.push({ field: "auth", reason: "wrong_type", message: "auth is {type: none|bearer|headers|oauth|github_app|per_run|gateway, token?, headers?}." });
  const before = issues.length;
  issues.push(...unknownFields(value, ["type", "token", "headers"]).map((issue) => ({ ...issue, field: `auth.${issue.field}` })));
  const type = value.type;
  if (!(MCP_AUTH_TYPES as readonly unknown[]).includes(type)) return void issues.push({ field: "auth.type", reason: "not_an_option", message: `auth.type is one of ${MCP_AUTH_TYPES.join(", ")}.` });
  const check = (field: string, text: unknown) => {
    if (typeof text !== "string" || text === "") issues.push({ field, reason: "wrong_type", message: `${field} is text, not empty.` });
    else if (CONTROL.test(text)) issues.push({ field, reason: "invalid", message: `${field} holds a control character.` });
    else if (Buffer.byteLength(text) > MAX_VALUE_BYTES) issues.push({ field, reason: "too_long", message: `${field} is at most ${MAX_VALUE_BYTES} bytes.` });
  };
  let headers: HeaderMap | undefined;
  if (type === "github_app" && value.token !== undefined) issues.push({ field: "auth.token", reason: "not_allowed", message: "auth.type github_app takes no token: the connected GitHub App's installation token is minted for each run." });
  if (type === "gateway" && value.token !== undefined) issues.push({ field: "auth.token", reason: "not_allowed", message: "auth.type gateway takes no token: each run calls it with its own model key. Its headers, when sent, only list the server's tools now, never kept." });
  if (type === "per_run" && value.token !== undefined) issues.push({ field: "auth.token", reason: "not_allowed", message: "auth.type per_run takes headers to list the server's tools with, never kept: a run's own credential is its mcp_auth." });
  if ((type === "none" || type === "oauth") && (value.token !== undefined || value.headers !== undefined)) issues.push({ field: "auth", reason: "not_allowed", message: type === "none" ? "auth.type none sends no credential." : "auth.type oauth takes its credential from a sign-in, never from a body." });
  if (type === "bearer") {
    if (value.headers !== undefined) issues.push({ field: "auth.headers", reason: "not_allowed", message: "A bearer credential is auth.token." });
    if (value.token !== undefined) {
      check("auth.token", value.token);
      headers = { authorization: `Bearer ${String(value.token)}` };
    }
  }
  if (type === "headers" || type === "github_app" || type === "per_run" || type === "gateway") {
    if (type === "headers" && value.token !== undefined) issues.push({ field: "auth.token", reason: "not_allowed", message: "Named headers are auth.headers." });
    if (value.headers !== undefined) headers = headersOf("auth.headers", value.headers, issues, type === "github_app" ? "A github_app server's Authorization is the installation token minted for each run, never a saved one." : undefined);
  }
  return issues.length > before ? undefined : { type: type as AuthType, ...(headers ? { headers } : {}) };
}

/** Where 1Password references may stand in a body's credential (onepassword/resolve.ts refIn): only a `headers` or
 *  `bearer` server's, saved by the server's owner (not the API token, not in a workspace), whose references the server
 *  resolves for its own listing and for each run. `owner`: whether the request is the owner's. Each reference stays as
 *  its text in the sealed row; one in the wrong place is refused here, never sent as it is. */
export function vaultRefIssues(auth: Auth, owner: boolean): InputIssue[] {
  const held = Object.entries(auth.headers ?? {}).filter(([, text]) => refIn(text) !== undefined);
  if (!held.length) return [];
  const field = (name: string) => (auth.type === "bearer" ? "auth.token" : `auth.headers.${name}`);
  if (auth.type !== "headers" && auth.type !== "bearer") return held.map(([name]) => ({ field: field(name), reason: "not_allowed", message: `auth.type ${auth.type} takes no 1Password reference: save the server with auth.type headers or bearer to send one.` }));
  if (!owner) return held.map(([name]) => ({ field: field(name), reason: "not_allowed", message: "Only the server's owner saves a 1Password reference, in the console: the API token sends the value itself." }));
  return held.flatMap(([name, text]) => {
    const parsed = parseRef(refIn(text)!.ref);
    return "error" in parsed ? [{ field: field(name), reason: "invalid", message: `${field(name)} is not a 1Password reference: ${parsed.error}.` }] : [];
  });
}

/** A credential's named headers at `field`: 1 to MAX_HEADERS, each a header a credential may be sent in, its value text
 *  with no control character, within MAX_VALUE_BYTES. `noAuthorization`: why Authorization is refused, when it is. */
function headersOf(field: string, value: unknown, issues: InputIssue[], noAuthorization?: string): HeaderMap {
  const entries = isObject(value) ? Object.entries(value) : [];
  if (!entries.length || entries.length > MAX_HEADERS) issues.push({ field, reason: "invalid", message: `${field} names 1 to ${MAX_HEADERS} headers and their values.` });
  const headers = Object.create(null) as HeaderMap;
  for (const [name, text] of entries) {
    const lower = name.toLowerCase();
    const at = `${field}.${name}`;
    if (!HEADER_NAME.test(name) || RESERVED.has(lower)) issues.push({ field: at, reason: "invalid", message: `${name} is not a header a credential may be sent in.` });
    else if (noAuthorization && lower === "authorization") issues.push({ field: at, reason: "not_allowed", message: noAuthorization });
    else if (lower in headers) issues.push({ field: at, reason: "duplicate", message: `${name} is named twice.` });
    if (typeof text !== "string" || text === "") issues.push({ field: at, reason: "wrong_type", message: `${at} is text, not empty.` });
    else if (CONTROL.test(text)) issues.push({ field: at, reason: "invalid", message: `${at} holds a control character.` });
    else if (Buffer.byteLength(text) > MAX_VALUE_BYTES) issues.push({ field: at, reason: "too_long", message: `${at} is at most ${MAX_VALUE_BYTES} bytes.` });
    headers[lower] = String(text);
  }
  return headers;
}

/** The most servers one mcp_auth names. */
const MAX_MCP_AUTH_SERVERS = 8;

/** What a run hands one MCP server in `mcp_auth`: a per_run server's headers, or a per-run Composio server's binding. */
export type HandedMcp = { readonly headers: HeaderMap } | { readonly composio: ComposioBinding };

/** A run's `mcp_auth` (POST /runs, POST /agents/{id}/runs, POST /runs/{id}/messages), by server: the headers each named
 *  per_run server is called with for this run, `{"<server>": {"headers": {...}}}`, or the Composio user (and connected
 *  account) a per-run Composio server's calls run as, `{"<server>": {"composio_user_id": "...", "connected_account_id":
 *  "ca_..."}}`. Checked for shape here; that each name is a saved server that takes that shape is the caller's check.
 *  An object with no entry is taken as an empty set: on a message it leaves the run with none, on a start it is as
 *  absent. Undefined when absent or wrong (with its issues). */
export function mcpAuthOf(value: unknown, issues: InputIssue[]): Record<string, HandedMcp> | undefined {
  if (value === undefined) return undefined;
  const shape = 'mcp_auth is {"<server>": {"headers": {"<name>": "<value>"}}} for a per_run MCP server, or {"<server>": {"composio_user_id": "<user>", "connected_account_id": "ca_..."}} for a per-run Composio server (the account optional), one entry for each such server the run calls.';
  if (!isObject(value) || Object.keys(value).length > MAX_MCP_AUTH_SERVERS) return void issues.push({ field: "mcp_auth", reason: isObject(value) ? "invalid" : "wrong_type", message: `${shape} It names up to ${MAX_MCP_AUTH_SERVERS} servers.` });
  const before = issues.length;
  const out: Record<string, HandedMcp> = Object.create(null);
  for (const [server, entry] of Object.entries(value)) {
    const field = `mcp_auth.${server}`;
    if (!MCP_SERVER_NAME.test(server)) issues.push({ field, reason: "invalid", message: `${server} is not an MCP server's name.` });
    if (!isObject(entry)) {
      issues.push({ field, reason: "wrong_type", message: shape });
      continue;
    }
    if (entry.composio_user_id !== undefined || entry.connected_account_id !== undefined) {
      const binding = composioBindingOf(field, entry, issues);
      if (binding) out[server] = { composio: binding };
      continue;
    }
    issues.push(...unknownFields(entry, ["headers"]).map((issue) => ({ ...issue, field: `${field}.${issue.field}` })));
    const headers = headersOf(`${field}.headers`, entry.headers, issues);
    // A run's own credential is a value: 1Password references are resolved only from a server's saved headers.
    for (const [name, text] of Object.entries(headers)) if (refIn(text)) issues.push({ field: `${field}.headers.${name}`, reason: "not_allowed", message: "mcp_auth sends values: a 1Password reference is resolved only from a server's saved headers." });
    out[server] = { headers };
  }
  return issues.length > before ? undefined : out;
}

/** A per-run Composio server's binding at `field`: `composio_user_id`, a Composio user id; `connected_account_id`, when
 *  given, a Composio connected account's id (ca_...). No headers: the server's key is its own. A refusal never quotes
 *  what was sent. */
function composioBindingOf(field: string, entry: Record<string, unknown>, issues: InputIssue[]): ComposioBinding | undefined {
  const before = issues.length;
  if (entry.headers !== undefined) issues.push({ field: `${field}.headers`, reason: "not_allowed", message: "A binding to a Composio account sends no headers: the server's Composio key is its own." });
  issues.push(...unknownFields(entry, ["composio_user_id", "connected_account_id", "headers"]).map((issue) => ({ ...issue, field: `${field}.${issue.field}` })));
  const user = entry.composio_user_id;
  const account = entry.connected_account_id;
  if (typeof user !== "string" || !COMPOSIO_USER_ID.test(user)) issues.push({ field: `${field}.composio_user_id`, reason: "invalid", message: `composio_user_id is the Composio user this run's calls run as: ${COMPOSIO_USER_ID_WORDS}.` });
  // The preset's default user is the one single-user preset servers call as: a run that forgot to name its own never lands there.
  else if (user === COMPOSIO_USER) issues.push({ field: `${field}.composio_user_id`, reason: "not_allowed", message: "That composio_user_id is the Composio preset's shared default user, the one single-user preset servers call as: bind the run to its own person's Composio user." });
  if (account !== undefined && (typeof account !== "string" || !COMPOSIO_ACCOUNT_ID.test(account))) issues.push({ field: `${field}.connected_account_id`, reason: "invalid", message: "connected_account_id is a Composio connected account's id: ca_ and 5 to 64 letters, digits, _ or -." });
  if (issues.length > before) return undefined;
  return { user_id: user as string, ...(account !== undefined ? { connected_account_id: account as string } : {}) };
}

/** The OAuth scope list a sign-in body may send: 1 to 32 OAuth scopes. */
export const scopesValid = (scopes: unknown): boolean => Array.isArray(scopes) && scopes.length > 0 && scopes.length <= 32 && scopes.every((scope) => typeof scope === "string" && SCOPE.test(scope));
/** The longest an OAuth client id or secret a sign-in body may send. */
export const MAX_OAUTH_VALUE_BYTES = MAX_VALUE_BYTES;
/** Whether an OAuth client id or secret a sign-in body sends is well formed (text, not empty, no control, within the cap). */
export const oauthValueValid = (text: unknown): boolean => typeof text === "string" && text !== "" && !CONTROL.test(text) && Buffer.byteLength(text) <= MAX_VALUE_BYTES;

/** What a response said about itself, for telling failures apart: the SDK's errors do not say whether a URL speaks MCP
 *  at all, or what a 401 asked for. */
type Seen = { status: number; headers: globalThis.Headers; rpc: Promise<boolean> };

/** Which of server `server`'s listed tools a save keeps, from the tools the revision grants (`grants`, catalog names): the
 *  ones it names, matched by the whole name; every one where it grants the server's wildcard; undefined (every tool, none
 *  granted) where it names none of its tools. A listing kept to these is cut of the headers it sent over them alone
 *  (unechoed), so a big server's listing of tools no grant names is never matched on the event loop for a save that pins
 *  two of them; and a kept tool is a granted one, which unechoed never leaves out of a pin. */
export function listingKeep(server: string, grants: readonly string[]): Keep | undefined {
  const named = new Set<string>();
  for (const grant of grants) {
    const parsed = parseToolName(grant);
    if (parsed?.kind === "mcp-server" && parsed.server === server) return Object.assign(() => true, { named: 0 });
    if (parsed?.kind === "mcp" && parsed.server === server) named.add(parsed.tool);
  }
  return named.size ? Object.assign((name: string) => named.has(name), { named: named.size }) : undefined;
}

/** Which listed tools a listing answers (listingKeep), and how many tools its grants name: a listing that keeps fewer
 *  lacks one of them, and is answered whole (unechoed), so the save's refusal names every tool the server has. */
export type Keep = ((name: string) => boolean) & { readonly named: number };

/** Connect to `url`, agree a protocol revision, and list every tool (all pages), each request held to REQUEST_MS and
 *  MAX_RESPONSE and the whole to PREVIEW_MS. A failure is an ApiError: 422 auth_required (with the auth the
 *  server asks for), 422 not_mcp, 422 input_invalid for a redirect, else 424 upstream_failed. `send`: how each request
 *  goes, the store-backed registry's dialled at the address its check let through (mcp-oauth.ts mcpServerAt, dialAt).
 *  `keep` (listingKeep): the tools answered, of those listed; every tool is still held to the caps and the reserved names
 *  as listed, and only those kept are cut of the headers sent and answered (unechoed). */
export async function listServer(url: URL, headers: HeaderMap, version: string, stop?: AbortSignal, send: typeof fetch = fetch, keep?: Keep): Promise<Listed> {
  const sdk = await import("@modelcontextprotocol/client");
  const started = performance.now();
  const deadline = AbortSignal.any([AbortSignal.timeout(PREVIEW_MS), ...(stop ? [stop] : [])]);
  const seen: Seen[] = [];
  let overflow = false;
  const watched = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_MS), ...(init?.signal ? [init.signal] : [])]);
    const res = await send(input, { ...init, redirect: "manual", signal });
    const type = res.headers.get("content-type") ?? "";
    seen.push({ status: res.status, headers: res.headers, rpc: type.startsWith("text/event-stream") ? Promise.resolve(true) : type.includes("json") ? speaksJsonRpc(res.clone()) : Promise.resolve(false) });
    return capped(res, () => (overflow = true));
  };
  const { client, transport } = mcpClient(sdk, { name: "agentrun-serve", version, url, fetch: watched, requestInit: { headers, redirect: "manual" } });
  try {
    await client.connect(transport, { timeout: REQUEST_MS, signal: deadline });
    // Paged here rather than by listTools(), which reads every page before answering: a snapshot past its caps
    // stops at the page that crosses them.
    const tools: McpTool[] = [];
    let bytes = 0;
    if (client.getServerCapabilities()?.tools) {
      for (let cursor: string | undefined, pages = 0; ; ) {
        const page = await client.request({ method: "tools/list", ...(cursor !== undefined ? { params: { cursor } } : {}) }, { timeout: PREVIEW_MS, signal: deadline });
        for (const tool of page.tools) {
          if (reservedResourceName(tool.name)) throw invalid([{ field: "url", reason: "reserved", message: `The tool name ${tool.name} is reserved for AgentRun's resource operations.` }]);
          const kept: McpTool = {
            name: tool.name,
            ...(tool.title ? { title: tool.title } : {}),
            ...(tool.description !== undefined ? { description: tool.description } : {}),
            input_schema: tool.inputSchema,
            ...(tool.outputSchema ? { output_schema: tool.outputSchema } : {}),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          };
          tools.push(kept);
          bytes += Buffer.byteLength(JSON.stringify(kept));
          if (tools.length > MAX_TOOLS) throw invalid([{ field: "url", reason: "too_many_tools", message: `This server lists more than ${MAX_TOOLS} tools (${tools.length} so far, listing stopped): a server is kept with at most ${MAX_TOOLS}.` }]);
          if (bytes > MAX_SNAPSHOT_BYTES) throw invalid([{ field: "url", reason: "tools_too_large", message: `This server's tools come to more than ${MAX_SNAPSHOT_BYTES / 2 ** 20} MiB of names, descriptions and schemas (${tools.length} tools so far, listing stopped): a server is kept with at most ${MAX_SNAPSHOT_BYTES / 2 ** 20} MiB.` }]);
        }
        if (page.nextCursor === undefined || page.nextCursor === cursor) break;
        if (++pages >= MAX_PAGES) throw new ApiError("upstream_failed", `The MCP server's tool list did not end within ${MAX_PAGES} pages.`);
        cursor = page.nextCursor;
      }
    }
    if (client.getServerCapabilities()?.resources) tools.push(...resourceTools());
    const instructions = client.getInstructions();
    // Cut every value of the headers sent from what the server listed, as from its errors (refusal): a server that echoes
    // a credential in a tool's description, its info or its instructions never has it kept, shown or handed to a run.
    // Checked within what is left of PREVIEW_MS, so the listing and its check together take no longer than a listing did.
    return await unechoedOff({
      protocol: client.getNegotiatedProtocolVersion() ?? "unknown",
      server_info: client.getServerVersion() ?? null,
      ...(instructions ? { instructions } : {}),
      tools,
    }, Object.values(headers), keep, Math.max(1, PREVIEW_MS - (performance.now() - started)));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw await refusal(error, seen, overflow, url, headers, deadline, sdk, send);
  } finally {
    await client.close().catch(() => {});
  }
}

/** The most a tool, or a server's info and instructions together, takes to be checked for the headers a listing sent
 *  (unechoed), as JSON: one past it is never read for them. The largest tool texts the tests hold (a whole MCP extension
 *  schema, a media model's OpenAPI, a Composio toolkit's pinned tools) come to under 60 KiB. */
export const MAX_CHECKED_TOOL_BYTES = 512 * 2 ** 10;

/** `listed` with every value in `sent` (the headers a listing sent) cut from each string in it, a key included (mcp-wire.ts
 *  scrub): as listed when none is there, the common case, read once whole. Only a value whose bare token (mcp-wire.ts
 *  bareToken) is MIN_SECRET characters or more is cut: a shorter one (a static header's `add` or `eu`) is as likely a
 *  tool's name or a word of its description, which a cut would garble, as a credential. An error cuts every value.
 *  `keep` (listingKeep): only the tools it keeps are answered, and those are dropped before anything is cut, so a tool
 *  not kept is never read past its name: what is answered is cut as a whole listing is, and nothing else leaves. A listing
 *  that keeps fewer tools than the grants name lacks one the save then refuses: it is answered whole, as before.
 *  A tool past MAX_CHECKED_TOOL_BYTES is left out before anything is read (refused when `keep` keeps it, as below), and
 *  info and instructions past it refuse the listing. Each tool, and the server's info and instructions, is then read as a
 *  whole (mcp-wire.ts echoedIn): a value its strings hold only together. Such a tool is left out of the listing, or, when
 *  `keep` keeps it (a save's granted tool), the listing is refused as one that does not list it: a pin never stands
 *  without a tool its grant names. Such info or instructions refuse the listing, as does a value its tools still hold
 *  together. Read here, on the caller's thread; listServer reads it with unechoedOff, where its estimated time puts it. */
export function unechoed(whole: Listed, values: readonly string[], keep?: Keep): Listed {
  const chosen = selected(whole, values, keep);
  return chosen.sent.length ? settled(chosen.listed, heldIn(chosen.listed, chosen.sent), keep) : chosen.listed;
}

/** A check's time estimated from what it reads (heldIn): ms per KiB of the listing checked (its info, instructions and
 *  each tool, as JSON), plus ms per KiB of listing per header value past the first it is checked for, and per KiB of those
 *  values. Measured with heldIn on a 48-core host at load 110-155, best of 3, listings sized to an estimate of 1.5 s, on
 *  the slowest shapes found: strings that each hold every escape the matcher reads through, \u escapes and entities of a
 *  value's letters, 4-byte UTF-8, schemas nested 64 deep, thousands of tiny tools, strings that start like a value sent or
 *  hold its pieces, and prose; against 1 to 8 values of 27 to 8,000 bytes. It is a guide, not a bound: most shapes ran
 *  well under it, but schemas nested deep against two 8,000-byte values ran up to 1.5 times it, and near INLINE_CHECK_MS
 *  a check's fixed costs show (eight short values, estimated 24 ms, ran 34-54 ms), so a check kept inline takes a few
 *  tens of milliseconds at most. It is in bytes, so the same listing gets the same answer however busy the host (an idle
 *  host runs checks about 3 times quicker than these). It picks where a check runs; mcp-listing-pool.ts LISTING_CHECK_MS
 *  stops one that runs long. */
const CHECK_MS_PER_KIB = 7;
const CHECK_MS_PER_KIB_PER_MORE_VALUE = 0.75;
const CHECK_MS_PER_KIB_PER_VALUE_KIB = 1.25;

/** At most this estimated, a listing is checked on the caller's thread (unechoedOff): about 3.5 KiB of listing against one
 *  bearer token. A whole MCP server's listing in the tests (4 tools, 952 bytes) takes 1 ms. */
export const INLINE_CHECK_MS = 25;
/** Under this estimated, a check is light (mcp-listing-pool.ts): taken in the listing worker ahead of every heavier one.
 *  It covers the listings of real servers measured, against a bearer token: 40 tools of 62 KB, GitHub's size, estimate
 *  431 ms, and the largest real schema in the tests (57 KB, one tool) 395 ms: about 70 KiB of listing in all. */
export const LIGHT_CHECK_MS = 500;
/** The time a check of `listingBytes` against `values` header values of `valueBytes` in all is estimated to take (ms). */
export const checkEstimateMs = (listingBytes: number, values: number, valueBytes: number): number =>
  (listingBytes / 1024) *
  (CHECK_MS_PER_KIB + CHECK_MS_PER_KIB_PER_MORE_VALUE * Math.max(0, values - 1) + CHECK_MS_PER_KIB_PER_VALUE_KIB * (valueBytes / 1024));

/** What a check of `whole` for `values` (with `keep`, as unechoedOff checks it) is estimated to take (ms): 0 when nothing
 *  is checked. */
export function checkEstimateOf(whole: Listed, values: readonly string[], keep?: Keep): number {
  const chosen = selected(whole, values, keep);
  return chosen.sent.length ? checkEstimateMs(chosen.bytes, chosen.sent.length, chosen.valueBytes) : 0;
}

/** unechoed, with the listing read where its estimated time (checkEstimateMs) puts it: at most INLINE_CHECK_MS, on the
 *  caller's thread; else off the request path (mcp-listing-pool.ts heldOffPath), light under LIGHT_CHECK_MS, and refused,
 *  424 upstream_failed, when its check does not finish in time: within `timeMs` (what the listing has left) waiting for
 *  the listing worker and running, and within mcp-listing-pool.ts listingCheck.ms running. The estimate reads the slowest
 *  shapes, and prose is many times quicker, so a large listing is never refused for its estimate alone: the run's
 *  ceiling bounds the worker's time. */
export async function unechoedOff(whole: Listed, values: readonly string[], keep?: Keep, timeMs?: number): Promise<Listed> {
  const chosen = selected(whole, values, keep);
  if (!chosen.sent.length) return chosen.listed;
  const estimate = checkEstimateMs(chosen.bytes, chosen.sent.length, chosen.valueBytes);
  if (estimate <= INLINE_CHECK_MS) return settled(chosen.listed, heldIn(chosen.listed, chosen.sent), keep);
  return settled(chosen.listed, await heldOffPath(chosen.listed, chosen.sent, timeMs, estimate < LIGHT_CHECK_MS ? "light" : "heavy", chosen.bytes), keep);
}

/** The tools a listing answers (`keep`), within MAX_CHECKED_TOOL_BYTES, the values it is checked for, its size as JSON
 *  (its info and instructions and each tool's, those checked) and those values' (0 when nothing is checked). */
function selected(whole: Listed, values: readonly string[], keep?: Keep): { listed: Listed; sent: string[]; bytes: number; valueBytes: number } {
  const kept = keep && whole.tools.filter((tool) => keep(tool.name));
  const listed = kept && kept.length >= keep.named ? { ...whole, tools: kept } : whole;
  const sent = values.filter((value) => [...bareToken(value)].length >= MIN_SECRET);
  if (!sent.length) return { listed, sent, bytes: 0, valueBytes: 0 };
  const valueBytes = sent.reduce((sum, value) => sum + Buffer.byteLength(value), 0);
  const { tools, ...server } = listed;
  const budget = MAX_CHECKED_TOOL_BYTES / 2 ** 10;
  const serverBytes = Buffer.byteLength(JSON.stringify(server));
  if (serverBytes > MAX_CHECKED_TOOL_BYTES) throw new ApiError("upstream_failed", `The MCP server's info and instructions come to more than ${budget} KiB, so its listing is not kept.`);
  const sizes = tools.map((tool) => Buffer.byteLength(JSON.stringify(tool)));
  const bytes = serverBytes + sizes.reduce((sum, size) => sum + (size > MAX_CHECKED_TOOL_BYTES ? 0 : size), 0);
  const over = tools.filter((_, at) => sizes[at]! > MAX_CHECKED_TOOL_BYTES);
  if (!over.length) return { listed, sent, bytes, valueBytes };
  const granted = keep ? over.filter((tool) => keep(tool.name)) : [];
  // Named by the grant's own name alone, as a held tool is (settled).
  if (granted.length) throw new ApiError("upstream_failed", keep!.named ? `The MCP server does not list ${granted.map((tool) => tool.name).join(", ")} in a form that can be pinned: the tool comes to more than ${budget} KiB.` : `The MCP server does not list every tool in a form that can be pinned: a tool comes to more than ${budget} KiB.`);
  return { listed: { ...listed, tools: tools.filter((_, at) => sizes[at]! <= MAX_CHECKED_TOOL_BYTES) }, sent, bytes, valueBytes };
}

/** `listed` answered from what its check found (`held`, mcp-listing-check.ts heldIn), or refused. */
function settled(listed: Listed, held: Held, keep?: Keep): Listed {
  if (held.server) throw new ApiError("upstream_failed", "The MCP server's info holds a header value the listing sent, so its listing is not kept.");
  const out = held.cut ?? listed;
  const left = new Set(held.tools);
  const granted = keep ? out.tools.filter((tool, at) => left.has(at) && keep(tool.name)) : [];
  // Named by the grant's own name alone: a name the server chose (a wildcard's) may hold a piece of the value.
  if (granted.length) throw new ApiError("upstream_failed", keep!.named ? `The MCP server does not list ${granted.map((tool) => tool.name).join(", ")} in a form that can be pinned: the tool holds a header value the listing sent.` : "The MCP server does not list every tool in a form that can be pinned: a tool holds a header value the listing sent.");
  if (held.residual) throw new ApiError("upstream_failed", "The MCP server's listing holds a header value it was sent, so it is not kept.");
  return left.size ? { ...out, tools: out.tools.filter((_, at) => !left.has(at)) } : out;
}

async function refusal(error: unknown, seen: Seen[], overflow: boolean, url: URL, headers: HeaderMap, deadline: AbortSignal, sdk: typeof import("@modelcontextprotocol/client"), send: typeof fetch): Promise<ApiError> {
  const upstream = (message: string, status?: number) => new ApiError("upstream_failed", message, status ? { details: { status } } : {});
  if (overflow) return upstream(`The MCP server answered more than ${MAX_RESPONSE / 2 ** 20} MiB in one response.`);
  const redirect = seen.find((one) => one.status >= 300 && one.status < 400);
  if (redirect) {
    const to = redirect.headers.get("location");
    let where = to?.slice(0, 200);
    try {
      if (to) where = new URL(to, url).href;
    } catch {}
    return invalid([{ field: "url", reason: "redirect", message: scrub(`The MCP server answered ${redirect.status}${where ? `, pointing to ${where}` : ""}. Redirects are not followed, so a credential goes only where you send it: use the address it points to.`, Object.values(headers)) }]);
  }
  const denied = seen.find((one) => one.status === 401 || one.status === 403);
  if (denied) {
    const auth = await authAsked(url, denied.headers, deadline, sdk, send);
    const sent = Object.keys(headers).length > 0;
    const asks = auth === "oauth" ? `It signs in with OAuth: ${sent ? `${SIGN_IN_AGAIN}, or ` : ""}sign in with POST /v2/settings/mcp-servers/{name}/oauth/start and its url.` : "Send a bearer token or the headers it takes.";
    return new ApiError("auth_required", `The MCP server ${sent ? "refused the credential sent" : "asks for a credential"} (HTTP ${denied.status}). ${asks}`, { details: { auth, status: denied.status } });
  }
  const failed = seen.find((one) => one.status >= 500);
  if (failed) return upstream(`The MCP server answered HTTP ${failed.status}.`, failed.status);
  if (!seen.length) {
    if (deadline.aborted || timedOut(error)) return upstream(`The MCP server did not answer within ${REQUEST_MS / 1000} s.`);
    return upstream(`Could not reach the MCP server at ${url.origin}${causeCode(error) ? ` (${causeCode(error)})` : ""}.`);
  }
  if (!(await Promise.all(seen.map((one) => one.rpc))).some(Boolean)) return new ApiError("not_mcp", `${shownUrl(url.href)} does not speak MCP over Streamable HTTP: it answered HTTP ${seen.at(-1)!.status} with no JSON-RPC reply.`);
  // The listing's own limit when it was the one that ran out, else one request's.
  if (deadline.aborted || timedOut(error)) return upstream(deadline.aborted ? `The MCP server did not finish listing its tools within ${PREVIEW_MS / 1000} s.` : `The MCP server did not answer a request within ${REQUEST_MS / 1000} s.`);
  // Cut every credential value from the SDK's words: a server may echo what it was sent.
  const said = scrub(error instanceof Error ? error.message : String(error), Object.values(headers));
  const failure = upstream(`The MCP server failed to list its tools: ${said.slice(0, 300)}`);
  // The JSON-RPC code of the server's own error answer (-32601 Method not found, say), so a caller can tell a server that
  // answered "no" from one that did not answer: details.rpc_code, beside no HTTP status.
  const rpc = isObject(error) ? (error as { code?: unknown }).code : undefined;
  return typeof rpc === "number" ? new ApiError("upstream_failed", failure.message, { details: { rpc_code: rpc } }) : failure;
}

/** What a 401 or 403 asks for: `oauth` when the server names protected-resource metadata (its WWW-Authenticate, or a
 *  well-known document naming an authorization server), else `bearer`. The probe sends no credential. */
async function authAsked(url: URL, headers: globalThis.Headers, deadline: AbortSignal, sdk: typeof import("@modelcontextprotocol/client"), send: typeof fetch): Promise<"oauth" | "bearer"> {
  if (sdk.extractWWWAuthenticateParams(new Response(null, { headers })).resourceMetadataUrl) return "oauth";
  try {
    const probe = async (input: string | URL | Request, init?: RequestInit) => capped(await send(input, { ...init, redirect: "manual", signal: AbortSignal.any([deadline, AbortSignal.timeout(5_000)]) }), () => {});
    const metadata = await sdk.discoverOAuthProtectedResourceMetadata(url, undefined, probe);
    return metadata.authorization_servers?.length ? "oauth" : "bearer";
  } catch {
    return "bearer";
  }
}

/** Whether a JSON body is a JSON-RPC message, read no further than its first 64 KiB. */
async function speaksJsonRpc(res: Response): Promise<boolean> {
  try {
    const reader = res.body?.getReader();
    if (!reader) return false;
    let text = "";
    for (let chunk = await reader.read(); !chunk.done && text.length < 65_536; chunk = await reader.read()) text += Buffer.from(chunk.value).toString("utf8");
    await reader.cancel().catch(() => {});
    return /"jsonrpc"\s*:\s*"2\.0"/.test(text);
  } catch {
    return false;
  }
}

const timedOut = (error: unknown): boolean => {
  for (let at = error; at instanceof Error; at = at.cause) if (at.name === "TimeoutError" || at.name === "AbortError" || /timed? ?out/i.test(at.message)) return true;
  return false;
};
const causeCode = (error: unknown): string | undefined => {
  for (let at = error; isObject(at); at = (at as { cause?: unknown }).cause) if (typeof at.code === "string" && /^E[A-Z]+$/.test(at.code)) return at.code;
  return undefined;
};
