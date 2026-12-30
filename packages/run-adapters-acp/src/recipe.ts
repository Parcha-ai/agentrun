// What the adapter is told about one ACP agent (design TDD §3.3, door 1): how to start it, what it declares, where it
// keeps its sessions and who bills its model. The loader's own rules (keys, registry archives, owner installs) are S5's;
// these are the checks the adapter itself needs before it starts anything. Written for AgentRun.
import { isAbsolute, normalize, sep } from "node:path";
import { ENV_NAME, KEY_NAME, launchEnv, shellEnv } from "@parcha/agentrun-kernel";
import { type AcpAnnounces, ANNOUNCES_EXTRA, ANNOUNCES_PATH, ANNOUNCES_PREFIX, MCP_SERVER, NATIVE_EFFECT_KINDS } from "./calls.js";
import { type AcpHelper, helperProblems } from "./host/own-helpers.js";

/** Who pays for the agent's model requests. `plan`: the vendor bills the owner's plan (Cursor), no request reaches us, so
 *  the adapter itself stops the run at these limits. `proxy`: the agent's model goes through the host's proxy, which the
 *  adapter's `proxy` option starts for each agent process (Goose, S3). */
export type AcpBilling = { readonly kind: "plan"; readonly maxTurns: number; readonly maxToolCalls: number } | { readonly kind: "proxy" };

/** One of the agent's own refusals: the words it says (`says`, matched as they are), the code a host reads, and the
 *  words the host says instead. */
export type AcpRefusal = { readonly says: string; readonly code: string; readonly words: string };

/** A model id as an agent lists one (`gpt-5.4-nano[reasoning=medium]`): one line, no spaces, not an option. */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/=,[\]-]{0,199}$/;
/** A refusal's code: capitals, digits and `_`. */
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
/** A sign-in method's id as an agent lists one in authMethods (`gemini-api-key`): the one definition, a serve recipe's
 *  keyMethod included. */
export const AUTH_METHOD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The forms an allowFile is written in, by the agent that reads it: each makes the file's text from the names of the
 *  tools a start lists. A second agent with another format adds a form here. */
const ALLOW_FORMS = {
  /** Goose 1.59.2's permission file (PermissionConfig under `user`, every field present: none has a default, and a
   *  file that does not parse stops Goose at its start): each tool always allowed by the name Goose calls it,
   *  `<server>__<tool>` (`server`: our MCP server's name at this start, mcpServerName), nothing asked before or never
   *  allowed. Written as JSON, which YAML reads. Goose's own tools are not named, so they still ask. */
  "goose-permission": (tools: readonly string[], server: string) => `${JSON.stringify({ user: { always_allow: tools.map((tool) => `${server}__${tool}`), ask_before: [], never_allow: [] } })}\n`,
} satisfies Record<string, (tools: readonly string[], server: string) => string>;

/** The forms an allowFile may take, by name: a recipe loader's check (serve's) reads them from here. */
export const ALLOW_FILE_FORMS: readonly string[] = Object.freeze(Object.keys(ALLOW_FORMS));

/** The form of a recipe's allowFile. */
export type AcpAllowForm = keyof typeof ALLOW_FORMS;

/** A recipe's allowFile: where in HOME the agent reads which tools run unasked, and in what form. */
export type AcpAllowFile = { readonly path: string; readonly form: AcpAllowForm };

/** The text of an allowFile in `form` for a start whose MCP server, given to the agent as `server`, lists `tools`. */
export function allowFileText(form: AcpAllowForm, tools: readonly string[], server: string = MCP_SERVER): string {
  return ALLOW_FORMS[form](tools, server);
}

export interface AcpRecipe {
  /** The harness's id: the adapter's. */
  readonly id: string;
  /** Its name in a sentence. */
  readonly label?: string;
  /** The agent's binary (absolute) and the arguments that start it as an ACP agent over stdio. */
  readonly command: string;
  readonly args?: readonly string[];
  /** Variables the agent gets beyond the allowlist (PATH, LANG, TZ). */
  readonly env?: Readonly<Record<string, string>>;
  /** The keys the agent runs on (Cursor's CURSOR_API_KEY), by name: each is read from the host's environment at every
   *  start and handed to the agent under the same name, never written in the recipe. A start whose host lacks one of
   *  them is refused with ACP_CODES.keyMissing before anything starts. */
  readonly keys?: readonly string[];
  /** The variable a key reaches the agent as, by its name in `keys`, where it differs: a key saved for this harness alone
   *  (ANTIGRAVITY_GEMINI_API_KEY) handed under the name the agent reads (GEMINI_API_KEY). The value is always read by the
   *  key's own name, so a value the host holds under the handed name never reaches the agent. */
  readonly keyEnv?: Readonly<Record<string, string>>;
  /** The sign-in method the agent is told with ACP `authenticate` after initialize and before any session opens (its
   *  authMethods id: Antigravity's `gemini-api-key`; on its owner's sign-in, none, the agent reading its own). One its initialize does
   *  not list is refused with ACP_CODES.authUnlisted, one it refuses with ACP_CODES.authFailed. Absent: none is sent. */
  readonly authMethod?: string;
  /** `none`: nothing the agent prints on stderr is read or kept, nor the words of an error it answers; a failure says
   *  its exit status and the adapter's own code alone. For an agent on a person's sign-in, whose token no key cut knows.
   *  Default `tail`. */
  readonly stderr?: "tail" | "none";
  /** Files in HOME the agent derives from its keys (Cursor's `.config/cursor/auth.json`): never written, since each
   *  start makes every one an empty folder the agent cannot write a file at (an agent named here must run on the key in
   *  its env when its save fails, as Cursor 2026.11.13 does), so a hard kill leaves none on disk; never mirrored; and
   *  once a recipe names one, the agent's whole private HOME and tmp are also removed when its process ends (the
   *  drive's end, the session's close, a stop past the plan's limit). The next start makes them again from the
   *  session's records. */
  readonly credentials?: readonly string[];
  /** The agent's own refusals, by words it prints (on stderr, or in an error it answers): a start or a turn that fails
   *  saying `says` is said as `<code>: <words>`, so a host tells it apart without reading the agent's words. */
  readonly refusals?: readonly AcpRefusal[];
  /** Words the agent prints on stderr that never say why it failed (Cursor's warning that it could not save the
   *  credential the adapter keeps unwritable, and the error line under it): a stderr line holding one is left out of a
   *  failure's words, as are the terminal's escapes. Matched as they are. */
  readonly quiet?: readonly string[];
  /** The run's model, by the agent's id (`gpt-5.4-nano[reasoning=medium]`) or its name before the brackets
   *  (`gpt-5.4-nano`): chosen with session/set_model among those session/new lists, before the first prompt. One it
   *  does not list is refused with ACP_CODES.modelUnlisted. Absent: the agent's own default. */
  readonly model?: string;
  /** What the agent is told at each session's start about how the recipe runs it, which it cannot see for itself
   *  (Cursor: its own Write tool is refused, so a file is written with a shell command): after the session's own
   *  instructions, by the same route (the system prompt the agent advertises, else ahead of the first prompt). */
  readonly instructions?: string;
  /** Files written into its private HOME before it starts, by their path in HOME (`.config/goose/config.yaml`). */
  readonly files?: Readonly<Record<string, string>>;
  /** A file in HOME, written at each start from the tools that start's MCP server lists, that tells the agent to run
   *  them without asking permission (Goose's `.config/goose/permission.yaml`, form `goose-permission`): our tools'
   *  gate is the host's, at the MCP call. Nothing else is in it, so the agent's own tools still ask. */
  readonly allowFile?: AcpAllowFile;
  /** Where the agent's tool_call names which tool it calls (AcpAnnounces): Goose 1.59.2's
   *  `{ tool: "_meta.goose.toolCall.toolName" }`, Cursor 2026.11.13's
   *  `{ tool: "rawInput.toolName", server: "rawInput.providerIdentifier", args: "rawInput.args" }`. A call it names as
   *  another tool is the agent's own; one it names as ours is matched to the MCP call by that tool and its arguments.
   *  Absent: every call is matched by its arguments alone. A title is never read for this. */
  readonly announces?: AcpAnnounces;
  /** Where in HOME the agent keeps its own sessions: mirrored into the session's records, so another runner's agent
   *  loads them (session/load). Credential files under them are never mirrored. */
  readonly state?: readonly string[];
  /** Where under `state` the agent keeps what it makes again from the rest when it loads a session (an index, a view it
   *  writes whole at each step): never mirrored, so it costs the session's records nothing. */
  readonly rebuilt?: readonly string[];
  /** The MCP config files the agent reads, each JSON with an `mcpServers` object (one that is not JSON, Grok's TOML, has
   *  the name refused when its text holds it): `~/<path>` or `$HOME/<path>` in its
   *  private HOME, else a path in the work directory (Cursor 2026.11.13: `~/.cursor/mcp.json` and `.cursor/mcp.json`).
   *  Under a per-start server name and at least one of these, the run keeps one name across its starts; one of these
   *  that declares a server under it has it refused for that start (a fresh name, the run told which file), and the file
   *  is never edited. Without any, each start names the server afresh. */
  readonly mcpConfigs?: readonly string[];
  /** What the agent is expected to advertise at initialize: a mismatch refuses with ACP_CODES.capabilityMismatch.
   *  `load`: it resumes a session with session/load. `mcp`: the transport our tools go over. */
  readonly declares: { readonly load: boolean; readonly mcp: "http" | "stdio" };
  readonly billing: AcpBilling;
  readonly quirks?: {
    /** How an MCP call finds its id. `match` (default): the agent's own tool_call for it, by tool and arguments; `mint`:
     *  an id of the adapter's, for an agent that announces no tool_call for an MCP call. */
    readonly mcpCall?: "match" | "mint";
    /** `title`: a permission request whose title names one of our tools (ourTool), for a call the agent announced as
     *  that tool, is answered allow_once without the host's gate, which the bridge asks at the MCP call. For an agent
     *  that asks for every MCP call whatever its config says (Cursor 2026.11.13: its allowlist with allow: [], which keeps
     *  it from writing files unasked, asks for each). `toolCallId`: the same answer for a request that names its call by
     *  its toolCallId alone (Muse 1.5.1's: no title, no kind), when the recipe's announces field named that call as one
     *  of our tools and nothing since gave it a kind with effects, but the one tieKinds names for that tool. Absent: every
     *  permission request goes to the host's gate. */
    readonly permissionTie?: "title" | "toolCallId";
    /** With the toolCallId tie alone: for each of our tools the agent gives a kind with effects by its name alone, that
     *  one kind (Muse 1.5.1: `write` and `edit` "edit", `bash` "execute", `web_fetch` "fetch"). A call the announces field
     *  named as that tool, in our server of this start, whose kinds with effects (its request's and every update's since,
     *  each kept) are that kind alone is allowed once as any other of ours is; any other kind with effects on it is still
     *  refused. The run's gate is asked at the MCP call itself, as for every call of ours. Absent: any kind with effects
     *  refuses the call. */
    readonly tieKinds?: Readonly<Record<string, string>>;
    /** `unadvertised`: on MCP over http, the agent takes our server over http though its initialize does not advertise
     *  mcpCapabilities.http (Antigravity 1.5.14 advertises no mcpCapabilities, and connects to an http server session/new
     *  names). Our server is then never behind a process the agent starts, so under ownTools "refused" every process it
     *  starts is its own. Only with declares.mcp "http". Absent: an agent that does not advertise http is refused. */
    readonly mcpHttp?: "unadvertised";
    /** `.git`: an empty `.git` folder in the fresh work directory (work "fresh" alone), for an agent that reads project
     *  files from every folder up to the nearest `.git` (Muse 1.5.1's AGENTS.md, once its workspace is trusted): its walk
     *  stops at its own folder. The folder then holds that marker alone, both laid read-only (0555), and is checked again
     *  just before each session/new, session/load and session/prompt: anything else in it, or a mode or owner changed
     *  since, ends the start or the turn with ACP_CODES.workChanged, and the agent is never given the session or the
     *  prompt (Muse 1.5.1 reads a trusted workspace's .mcp.json at session/new and session/load, AGENTS.md at
     *  session/new, and its skills at both and again at each prompt). It is made the owner's again (0700) when the
     *  agent's drive ends. A process of the same user can still make it writable between a check and the agent's read. */
    readonly workMarker?: ".git";
  };
  /** `refused`: the agent's own tools never run. Every permission request it makes that is not for one of our tools
   *  (the title tie, quirks.permissionTie) is answered reject_once at once: never put to the host's gate, whatever the
   *  run's approvals say, and nothing is journaled for a resume to ask again. The run is told once a turn. A tripwire
   *  stands behind it: a call of the agent's own of a kind with effects (OWN_EFFECTS) that it reports completed, or a
   *  process it starts that is neither our MCP bridge nor one of its helpers (on Linux, read from /proc), ends the run
   *  with ACP_CODES.ownToolRan and ends the agent's process group. For an agent that runs its own tools on the host it
   *  runs on (Antigravity 1.5.14: its shell, file, workflow and subagent tools), whose settings cannot turn them off
   *  over ACP (its permissions.deny is not held there). Absent: the host's gate answers each request. */
  readonly ownTools?: "refused";
  /** The agent is started with a machine's stop signals (TERM, INT, HUP) blocked, so its turn,
   *  and a call of ours that runs on another machine, goes on while its host drains; a command its host runs beside it
   *  gets the signals itself. The host ends it with SIGKILL as ever. A field of the adapter's own recipes: a server's
   *  recipe file has none. For an agent measured to keep the
   *  block in its one process (Muse 1.5.1). Not for one that clears it (Antigravity 1.5.14), nor one whose helper does
   *  (Grok 2.0.25's agent host, a Node): it would run on beside a dead helper. */
  readonly holdStops?: boolean;
  /** Under ownTools "refused": the programs the agent itself starts to do its own work (a daemon, the shell that
   *  supervises it), each by what starts it, the real file it runs and its exact arguments (own-helpers.ts). The process
   *  watch takes a process that matches one as the agent's; anything else below it, a helper's child no entry names
   *  among them, still ends the run. A trip or a stop also ends every process group a process below the agent leads (a
   *  helper that calls setsid). For a recipe the adapter's own module builds on a pinned release, whose helpers and
   *  their scripts were measured; a host's own recipe file never names them. */
  readonly helpers?: readonly AcpHelper[];
  /** `fresh`: the work directory is the session's own (`<dir>/work`), never one the host lends, and each start empties
   *  it as it empties HOME and tmp, so the agent finds nothing there it was not given at this start (Antigravity 1.5.14
   *  starts, unasked, every MCP server a `.agents/mcp_config.json` in its work directory lists). The session's directory
   *  must then be this user's own, a real directory no one else can write. The agent works through our tools. Absent:
   *  the host's directory, kept across starts. */
  readonly work?: "fresh";
}

/** A tool name a recipe's quirks.tieKinds may name: one of our tools as the host names it. */
const TIE_TOOL = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** What is wrong with a recipe's quirks.tieKinds: anything but a map, for the toolCallId tie, of tool names to one kind
 *  with effects each (NATIVE_EFFECT_KINDS). */
function tieKindsProblems(tieKinds: unknown, permissionTie: unknown): string[] {
  if (tieKinds === undefined) return [];
  if (permissionTie !== "toolCallId") return [`the quirk tieKinds is for the toolCallId tie (quirks.permissionTie "toolCallId") alone`];
  if (typeof tieKinds !== "object" || tieKinds === null || Array.isArray(tieKinds) || Object.keys(tieKinds).length === 0) return [`the quirk tieKinds must map one or more of our tools to a kind with effects`];
  const problems: string[] = [];
  for (const [tool, kind] of Object.entries(tieKinds)) {
    if (!TIE_TOOL.test(tool)) problems.push(`the quirk tieKinds names ${JSON.stringify(tool.slice(0, 80))}, which is no tool name`);
    if (typeof kind !== "string" || !NATIVE_EFFECT_KINDS.has(kind)) problems.push(`the quirk tieKinds gives ${JSON.stringify(tool.slice(0, 80))} the kind ${String(JSON.stringify(kind)).slice(0, 80)}, none of ${[...NATIVE_EFFECT_KINDS].join(", ")}`);
  }
  return problems;
}

/** The kinds of an agent's own call that change something (ACP ToolKind): one of these the agent reports completed under
 *  ownTools "refused" ran though it was refused, or never asked. */
export const OWN_EFFECTS: ReadonlySet<string> = new Set(["execute", "edit", "delete", "move"]);

/** Where an mcpConfigs entry is: `home` (a `~/` or `$HOME/` path, as `files` spells one, made relative to HOME) or
 *  `work` (relative to the work directory); undefined when it leaves either or is no path. */
export function mcpConfigPath(path: unknown): { readonly in: "home" | "work"; readonly path: string } | undefined {
  if (typeof path !== "string") return undefined;
  const inHome = path.startsWith("~/") || path.startsWith("$HOME/");
  const clean = homePath(path.startsWith("~/") ? path.slice(2) : path);
  return clean ? { in: inHome ? "home" : "work", path: clean } : undefined;
}

/** `path` in HOME, normalized, or undefined when it leaves HOME (absolute, `..`, or a `$HOME/` prefix spelled out). */
export function homePath(path: string): string | undefined {
  const bare = path.startsWith("$HOME/") ? path.slice("$HOME/".length) : path;
  if (!bare || isAbsolute(bare)) return undefined;
  const clean = normalize(bare);
  if (clean === "." || clean === ".." || clean.startsWith(`..${sep}`)) return undefined;
  return clean;
}

/** What is wrong with a recipe's `announces` field, and with a title tie (quirks.permissionTie) without it, each in
 *  words; none when both may run. The one rule for both loaders: recipeProblems here, and serve's, which reads it from
 *  this package. */
export function announcesProblems(announces: unknown, permissionTie: unknown): string[] {
  const problems: string[] = [];
  if (announces !== undefined) {
    const said = typeof announces === "object" && announces !== null && !Array.isArray(announces) ? (announces as Record<string, unknown>) : undefined;
    const path = (value: unknown) => typeof value === "string" && ANNOUNCES_PATH.test(value);
    const shaped = said !== undefined && Object.keys(said).every((key) => ["tool", "server", "prefix", "args", "extras"].includes(key));
    const prefixed = said?.prefix === undefined || (said.server === undefined && typeof said.prefix === "string" && ANNOUNCES_PREFIX.test(said.prefix));
    const extras = said?.extras === undefined || (Array.isArray(said.extras) && said.extras.length > 0 && said.extras.every((name) => typeof name === "string" && ANNOUNCES_EXTRA.test(name)));
    if (!said || !shaped || !path(said.tool) || (said.server !== undefined && !path(said.server)) || (said.args !== undefined && !path(said.args)) || !prefixed || !extras) problems.push('announces is { "tool": a dotted path into the agent\'s tool_call (`_meta.goose.toolCall.toolName`) that does not start at its title, toolCallId, kind, status, rawOutput, content, locations or sessionUpdate, "server"?: one, "prefix"?: our server\'s name as the agent writes it before a tool\'s (`mcp_agentrun_`; the default `agentrun__`, never with "server"), "args"?: one, "extras"?: field names beside the arguments, left out before they are matched }');
  }
  if ((permissionTie === "title" || permissionTie === "toolCallId") && announces === undefined) problems.push(`the ${permissionTie} tie (quirks.permissionTie) needs announces: it answers only a request for a call that field named`);
  return problems;
}

/** What is wrong with `recipe`, each in words; none when it may run. */
export function recipeProblems(recipe: AcpRecipe): string[] {
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(recipe.id ?? "")) problems.push(`the id ${JSON.stringify(recipe.id)} is not lowercase letters, digits and dashes`);
  if (typeof recipe.command !== "string" || !isAbsolute(recipe.command)) problems.push("the command must be an absolute path");
  if (!recipe.declares || typeof recipe.declares.load !== "boolean" || (recipe.declares.mcp !== "http" && recipe.declares.mcp !== "stdio")) problems.push('declares needs load (true or false) and mcp ("http" or "stdio")');
  const told: unknown = recipe.instructions;
  if (told !== undefined && (typeof told !== "string" || !told.trim())) problems.push("the instructions must be words, when there are any");
  const billing = recipe.billing as { kind?: unknown; maxTurns?: unknown; maxToolCalls?: unknown } | undefined;
  if (billing?.kind === "plan") {
    if (!Number.isInteger(billing.maxTurns) || (billing.maxTurns as number) < 1) problems.push("plan billing needs maxTurns, a whole number of turns of at least 1");
    if (!Number.isInteger(billing.maxToolCalls) || (billing.maxToolCalls as number) < 0) problems.push("plan billing needs maxToolCalls, a whole number of calls");
  } else if (billing?.kind !== "proxy") problems.push('billing is { kind: "plan", maxTurns, maxToolCalls } or { kind: "proxy" }');
  for (const path of Object.keys(recipe.files ?? {})) if (!homePath(path)) problems.push(`the file ${JSON.stringify(path)} must be inside the private HOME`);
  for (const path of recipe.state ?? []) if (!homePath(path)) problems.push(`the state path ${JSON.stringify(path)} must be inside the private HOME`);
  for (const path of recipe.rebuilt ?? []) if (!homePath(path)) problems.push(`the rebuilt path ${JSON.stringify(path)} must be inside the private HOME`);
  const configs: unknown = recipe.mcpConfigs;
  if (configs !== undefined && !Array.isArray(configs)) problems.push("mcpConfigs must be a list of paths");
  else for (const path of configs ?? []) if (!mcpConfigPath(path)) problems.push(`the mcpConfigs path ${JSON.stringify(path)} must be ~/<a path inside the private HOME> or a path inside the work directory`);
  if (recipe.allowFile !== undefined) {
    const allow = recipe.allowFile as { path?: unknown; form?: unknown } | null;
    const path = typeof allow?.path === "string" ? homePath(allow.path) : undefined;
    if (!path) problems.push(`the allowFile ${JSON.stringify(allow?.path ?? null)} must be a path inside the private HOME`);
    if (typeof allow?.form !== "string" || !Object.hasOwn(ALLOW_FORMS, allow.form)) problems.push(`the allowFile form ${JSON.stringify(allow?.form ?? null)} is none of ${Object.keys(ALLOW_FORMS).join(", ")}`);
    if (path && Object.keys(recipe.files ?? {}).some((file) => homePath(file) === path)) problems.push(`the allowFile ${JSON.stringify(allow!.path)} is also one of the recipe's files`);
  }
  const quirks = recipe.quirks as { mcpCall?: unknown; permissionTie?: unknown; mcpHttp?: unknown; workMarker?: unknown; tieKinds?: unknown } | undefined;
  if (quirks?.mcpHttp !== undefined && quirks.mcpHttp !== "unadvertised") problems.push(`the quirk mcpHttp ${JSON.stringify(quirks.mcpHttp)} is not "unadvertised"`);
  else if (quirks?.mcpHttp !== undefined && (recipe.declares as { mcp?: unknown } | undefined)?.mcp !== "http") problems.push(`the quirk mcpHttp is for a recipe on MCP over http (declares.mcp "http") alone`);
  problems.push(...announcesProblems(recipe.announces, quirks?.permissionTie));
  if (quirks?.permissionTie !== undefined && quirks.permissionTie !== "title" && quirks.permissionTie !== "toolCallId") problems.push(`the quirk permissionTie ${JSON.stringify(quirks.permissionTie)} is not "title" or "toolCallId"`);
  problems.push(...tieKindsProblems(quirks?.tieKinds, quirks?.permissionTie));
  const { ownTools, work } = recipe as { ownTools?: unknown; work?: unknown };
  if (quirks?.workMarker !== undefined && (quirks.workMarker !== ".git" || work !== "fresh")) problems.push(`the quirk workMarker is ".git", for a recipe whose work is "fresh" alone`);
  if (ownTools !== undefined && ownTools !== "refused") problems.push(`ownTools ${JSON.stringify(ownTools)} is not "refused"`);
  const { holdStops } = recipe as { holdStops?: unknown };
  if (holdStops !== undefined && typeof holdStops !== "boolean") problems.push(`holdStops ${JSON.stringify(holdStops)} is not true or false`);
  if (holdStops === true && String(recipe.command).includes("=")) problems.push("a command with \"=\" in its path cannot have holdStops: env would read it as a variable");
  if (work !== undefined && work !== "fresh") problems.push(`work ${JSON.stringify(work)} is not "fresh"`);
  problems.push(...helperProblems((recipe as { helpers?: unknown }).helpers, ownTools));
  const reserved = Object.keys(recipe.env ?? {}).filter((name) => RESERVED_ENV.has(name));
  if (reserved.length) problems.push(`the env names ${reserved.join(", ")}, which the adapter sets`);
  const unnamed = Object.keys(recipe.env ?? {}).filter((name) => !ENV_NAME.test(name));
  if (unnamed.length) problems.push(`the env names ${unnamed.map((name) => JSON.stringify(name)).join(", ")}, which are not variable names`);
  const dropped = Object.keys(recipe.env ?? {}).filter((name) => shellEnv(name));
  if (dropped.length) problems.push(`the env names ${dropped.join(", ")}, which the shell that starts the agent drops or rewrites`);
  const launching = Object.keys(recipe.env ?? {}).filter((name) => !RESERVED_ENV.has(name) && !shellEnv(name) && launchEnv(name));
  if (launching.length) problems.push(`the env names ${launching.join(", ")}, which change what the agent's process loads or runs`);
  for (const name of recipe.keys ?? []) {
    if (typeof name !== "string" || !KEY_NAME.test(name)) problems.push(`the key ${JSON.stringify(name)} is not a variable's name (capitals, digits and _)`);
    else if (RESERVED_ENV.has(name)) problems.push(`the key ${name} is a variable the adapter sets`);
    else if (Object.hasOwn(recipe.env ?? {}, name)) problems.push(`the key ${name} is also in env: a key is read from the host by name, never written in the recipe`);
  }
  for (const path of recipe.credentials ?? []) if (!homePath(path)) problems.push(`the credential ${JSON.stringify(path)} must be inside the private HOME`);
  for (const refusal of recipe.refusals ?? []) {
    const ok = typeof refusal?.says === "string" && refusal.says.trim() !== "" && typeof refusal.code === "string" && CODE.test(refusal.code) && typeof refusal.words === "string" && refusal.words.trim() !== "";
    if (!ok) problems.push(`the refusal ${JSON.stringify(refusal ?? null).slice(0, 120)} needs says, a code (capitals, digits and _) and words`);
  }
  if (recipe.quiet !== undefined && (!Array.isArray(recipe.quiet) || recipe.quiet.some((words) => typeof words !== "string" || words.trim() === ""))) problems.push("quiet is a list of words, none empty");
  if (recipe.model !== undefined && (typeof recipe.model !== "string" || !MODEL_ID.test(recipe.model))) problems.push(`the model ${JSON.stringify(String(recipe.model).slice(0, 80))} is not a model id`);
  const handed = new Set<string>();
  for (const name of recipe.keys ?? []) {
    const as = recipe.keyEnv?.[name] ?? name;
    if (typeof as !== "string" || !KEY_NAME.test(as)) problems.push(`the key ${name} is handed as ${JSON.stringify(as)}, which is not a variable's name`);
    else if (RESERVED_ENV.has(as)) problems.push(`the key ${name} is handed as ${as}, a variable the adapter sets`);
    else if (shellEnv(as)) problems.push(`the key ${name} is handed as ${as}, which the shell that starts the agent drops or rewrites`);
    else if (launchEnv(as)) problems.push(`the key ${name} is handed as ${as}, which changes what the agent's process loads or runs`);
    else if (as !== name && Object.hasOwn(recipe.env ?? {}, as)) problems.push(`the key ${name} is handed as ${as}, which is also in env`);
    if (handed.has(as)) problems.push(`two keys are handed as ${as}`);
    handed.add(as);
  }
  for (const name of Object.keys(recipe.keyEnv ?? {})) if (!(recipe.keys ?? []).includes(name)) problems.push(`keyEnv names ${name}, which is not one of the keys`);
  if (recipe.authMethod !== undefined && (typeof recipe.authMethod !== "string" || !AUTH_METHOD.test(recipe.authMethod))) problems.push(`the sign-in method ${JSON.stringify(String(recipe.authMethod).slice(0, 80))} is not a method's id`);
  if (recipe.stderr !== undefined && recipe.stderr !== "tail" && recipe.stderr !== "none") problems.push('stderr is "tail" or "none"');
  return problems;
}

/** The variables the adapter sets itself: a recipe never names them. */
export const RESERVED_ENV = new Set(["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "GIT_CEILING_DIRECTORIES"]);
