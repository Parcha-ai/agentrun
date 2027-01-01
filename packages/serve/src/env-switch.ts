// The server's on/off settings, and the API-only profile's MCP origins, which the CLI reads before the rest of the
// server loads (cli.ts): this module imports nothing.

/** The API-only profile (api-only.ts). */
export const API_ONLY_ENV = "AGENTRUN_API_ONLY";
/** Several servers on one Postgres store (shared-store.ts). */
export const SHARED_STORE_ENV = "AGENTRUN_SHARED_STORE";
/** The phone calls (phone-calls.ts), read by the CLI's start alone: 1 on; unset, empty or 0 off. */
export const PHONE_CALLS_ENV = "AGENTRUN_PHONE_CALLS";
/** The run-keys setting (run-keys.ts). */
export const RUN_KEYS_ENV = "AGENTRUN_RUN_KEYS";
/** The share host (share-host.ts), as --share-host. */
export const SHARE_HOST_ENV = "AGENTRUN_SHARE_HOST";
/** Jev's ranking and picking off for the web tools (web-run.ts jevWebOf), whatever key the server holds: never the
 *  safety check, but that under it an unset page guard is off (pageGuardFrom). */
export const WEB_JEV_OFF_ENV = "AGENTRUN_WEB_JEV_OFF";

const warned = new Set<string>();
function resultModeFrom(value: string | undefined, name: "AGENTRUN_RESULT_GUARD" | "AGENTRUN_WEB_RESULT_GUARD"): "off" | "shadow" | "gate" {
  const mode = value?.trim() || "shadow";
  if (mode === "off" || mode === "shadow" || mode === "gate") return mode;
  if (!warned.has(name)) {
    warned.add(name);
    process.stderr.write(`at=${new Date().toISOString()} event=result_guard_setting level=warn setting=${name} mode=shadow reason=invalid meaning="${MEANS[name]}"\n`);
  }
  return "shadow";
}

export const resultGuardFrom = (env: NodeJS.ProcessEnv) => resultModeFrom(env.AGENTRUN_RESULT_GUARD, "AGENTRUN_RESULT_GUARD");
export const webResultGuardFrom = (env: NodeJS.ProcessEnv) => resultModeFrom(env.AGENTRUN_WEB_RESULT_GUARD, "AGENTRUN_WEB_RESULT_GUARD");

/** Whether Jev is asked about MCP results under `env`: the one rule of the runner's check (mcp-run.ts resultGuardForClaim)
 *  and of what the server says of it (decisions.ts resultInjectionRoute). The page guard has no say. Under
 *  AGENTRUN_WEB_JEV_OFF, once the way to send TypeSafe nothing, only where AGENTRUN_RESULT_GUARD is set. */
export const asksJevOfResults = (env: NodeJS.ProcessEnv): boolean => !webJevOff(env) || Boolean(env.AGENTRUN_RESULT_GUARD?.trim());

/** Operator policy for fetched pages and browser reads, shared across all runs on this runner. */
export function pageGuardFrom(env: NodeJS.ProcessEnv) {
  // AGENTRUN_WEB_JEV_OFF was once the way to send TypeSafe nothing: under it an unset guard stays off, so an upgrade
  // never starts sending. A guard that is set wins.
  const mode = env.AGENTRUN_PAGE_GUARD?.trim() || (webJevOff(env) ? "off" : "shadow");
  if (mode !== "off" && mode !== "warn" && mode !== "shadow" && mode !== "gate") throw new TypeError("AGENTRUN_PAGE_GUARD must be off, warn, shadow or gate");
  const raw = env.AGENTRUN_PAGE_GUARD_THRESHOLD?.trim();
  const threshold = raw ? Number(raw) : undefined;
  if (threshold !== undefined && !(threshold >= 0 && threshold <= 1)) throw new TypeError("AGENTRUN_PAGE_GUARD_THRESHOLD must be a probability from 0 to 1");
  return { mode, ...(threshold === undefined ? {} : { threshold }) } as const;
}

/** No cost in a billing row's words (TimelineOptions.costWords): for a host in front that prices the runs itself. */
export const NO_COST_WORDS_ENV = "AGENTRUN_NO_COST_WORDS";
/** On an API-only server, a workspace's per_run MCP server saved at any public https origin, not only the operator's MCP
 *  origins (api-only.ts apiOnlyMcpSave; the serve README's API-only section). */
export const WORKSPACE_MCP_PUBLIC_HTTPS_ENV = "AGENTRUN_API_ONLY_WORKSPACE_MCP_PUBLIC_HTTPS";

/** A run that completed sleeps and is woken: a message_run trigger opens it again, and its agent may set such a trigger on
 *  its own run (the serve README's section on wakes). On only when every server and every runner of the store is of a
 *  build that knows it, and off again before any of them goes back to an earlier one: an earlier server takes a wake for
 *  a plain message_run trigger. Off, a wake stays in the store as it is: none is fired, and none is lost. */
export const RUN_WAKES_ENV = "AGENTRUN_RUN_WAKES";

/** A run of an agent that lists agents starts and leads runs of them (team.ts). It needs AGENTRUN_RUN_WAKES, since a lead
 *  hears of its workers by its wake. */
export const RUN_TEAMS_ENV = "AGENTRUN_RUN_TEAMS";

/** How many workers one run may have open at once, and how many it may start in all (team.ts): the server's two numbers,
 *  which a run keeps as it started with them (RunLaunch.teamBounds). */
export const TEAM_OPEN_ENV = "AGENTRUN_TEAM_OPEN";
export const TEAM_STARTS_ENV = "AGENTRUN_TEAM_STARTS";
export type TeamBounds = { readonly open: number; readonly starts: number };
/** The numbers where the server sets none, and the most it may set. */
export const TEAM_USUAL: TeamBounds = { open: 5, starts: 20 };
export const TEAM_TOPS: TeamBounds = { open: 30, starts: 60 };

/** `value` as one of the two numbers: a whole number from 1 to `top`, else undefined. */
export const teamBound = (value: unknown, top: number): number | undefined => (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= top ? (value as number) : undefined);

function teamBoundFrom(value: string | undefined, name: string, usual: number, top: number): number {
  const given = value?.trim() ?? "";
  if (given === "") return usual;
  const bound = /^\d+$/.test(given) ? teamBound(Number(given), top) : undefined;
  if (bound !== undefined) return bound;
  // Once a value: the tool list reads the setting each time it is asked for.
  if (!warned.has(`${name}=${given}`)) {
    warned.add(`${name}=${given}`);
    process.stderr.write(`at=${new Date().toISOString()} event=team_setting level=warn setting=${name} min=1 max=${top} using=${usual} reason=invalid meaning="a whole number from 1 to ${top}"\n`);
  }
  return usual;
}

/** The two numbers as `env` sets them: unset or empty, the usual one; any other value, the usual one and one line that
 *  says so. */
export const teamBoundsFrom = (env: NodeJS.ProcessEnv): TeamBounds => ({
  open: teamBoundFrom(env[TEAM_OPEN_ENV], TEAM_OPEN_ENV, TEAM_USUAL.open, TEAM_TOPS.open),
  starts: teamBoundFrom(env[TEAM_STARTS_ENV], TEAM_STARTS_ENV, TEAM_USUAL.starts, TEAM_TOPS.starts),
});

/** A runner that stops hands a run's computer that dials this server to the run's next runner (dial-handover.ts). On only
 *  when every runner of the store is of a build that knows it; with an earlier one the run goes on on a new computer, as
 *  it does with this off. */
export const DIAL_HANDOVER_ENV = "AGENTRUN_DIAL_HANDOVER";

/** The token ids (AGENTRUN_TOKENS) that may start a run on a computer that exists already (existing-computer-start.ts). */
export const EXISTING_COMPUTER_TOKENS_ENV = "AGENTRUN_EXISTING_COMPUTER_TOKENS";

/** A person pairs their own computer, which then runs only what they start (workspace/owned-computers.ts). On only when every
 *  server and every runner of the store is of a build that knows it: an earlier one knows no such computer and refuses it. */
export const OWNED_COMPUTERS_ENV = "AGENTRUN_OWNED_COMPUTERS";

export const KEEP_UNSAVED_ENV = "AGENTRUN_KEEP_UNSAVED_FILES";
/** A run works on its agent's one folder (workspace/run-places.ts), read by the server at the run's start. */
export const ONE_FILE_SYSTEM_ENV = "AGENTRUN_ONE_FILE_SYSTEM";

/** Each sub-agent of a Codex or Claude Code run browses in a tab of its own (tools.ts browserTool), read on the runner. */
export const BROWSER_CHILD_TABS_ENV = "AGENTRUN_BROWSER_CHILD_TABS";

export const KEEP_ENV = "AGENTRUN_KEEP";

/** What each setting means on, and off where off needs saying: the words a refused value answers. */
const SWITCHES = {
  [KEEP_ENV]: ["let a run keep its second computer between commands"],
  AGENTRUN_TOOL_ADMISSION_V1: ["allow tool admission when ready"],
  AGENTRUN_LIVE_USAGE_V1: ["allow live usage when ready"],
  AGENTRUN_TURN_BUDGET_V1: ["allow turn budgets when ready"],
  [API_ONLY_ENV]: ["serve the run API only", "the whole server"],
  [SHARED_STORE_ENV]: ["serve beside the other servers of its Postgres store that set it", "the one server of its store"],
  [RUN_KEYS_ENV]: ["each run brings the tool keys this server does not hold"],
  [SHARE_HOST_ENV]: ["serve shares under /r/ alone", "the whole server"],
  [WEB_JEV_OFF_ENV]: ["Jev ranks and picks nothing for the web tools", "Jev ranks web_search's results where the server holds a TypeSafe key"],
  [NO_COST_WORDS_ENV]: ["timeline rows say no cost in words, their usage alone carries it", "the usage and charge rows say their cost"],
  [RUN_WAKES_ENV]: ["a run that completed is woken by its triggers and may set its own wakes; only when every server and runner of the store is new", "wakes stay in the store, none fired and none lost; set it before going back to an earlier build"],
  [RUN_TEAMS_ENV]: ["a run of an agent that lists agents starts and leads runs of them; needs AGENTRUN_RUN_WAKES"],
  [DIAL_HANDOVER_ENV]: ["a run's next runner takes over its computer that dials this server when its runner stops", "the run goes on on a new computer"],
  [OWNED_COMPUTERS_ENV]: ["a person pairs a computer of their own, for what they start alone; only when every server and runner of the store is new", "none is paired, dials in or runs anything; those paired stay in the store until their backend removes them"],
  [ONE_FILE_SYSTEM_ENV]: ["a new run starts in its agent's folder, with a folder of its own in it", "a new run starts in its own folder"],
  [KEEP_UNSAVED_ENV]: ["a run whose folder's last save failed keeps its sandbox until its files are saved, ten minutes at most", "that sandbox goes with the run's end"],
  [BROWSER_CHILD_TABS_ENV]: ["each sub-agent of a Codex or Claude Code run browses in a tab of its own", "they share the run's one tab"],
  [WORKSPACE_MCP_PUBLIC_HTTPS_ENV]: ["a workspace saves a per_run MCP server at any public https origin", "at the operator's MCP origins alone"],
} as const satisfies Record<string, readonly [string, string?]>;

const MEANS = {
  ...SWITCHES,
  AGENTRUN_RESULT_GUARD: "MCP result moderation",
  AGENTRUN_WEB_RESULT_GUARD: "host result moderation for web fetches and browser reads, independent of page checks",
} as const;

/** Whether `env` turns setting `name` on: `1` or `true` on; unset, empty, `0` or `false` off. Any other value is refused
 *  in words that say what each means (a TypeError), so a typo never leaves the console open on a server meant to be
 *  API-only. */
export function switchFrom(name: keyof typeof SWITCHES, env: NodeJS.ProcessEnv = process.env): boolean {
  const given = env[name]?.trim().toLowerCase() ?? "";
  if (given === "1" || given === "true") return true;
  if (given === "" || given === "0" || given === "false") return false;
  const [on, off] = MEANS[name] as readonly [string, string?];
  throw new TypeError(`${name} is 1 (${on}) or 0${off === undefined ? "" : ` (${off})`}, not ${JSON.stringify(env[name])}`);
}

/** Where a server says it is reached at a public URL: AGENTRUN_PUBLIC_URL, else Render's RENDER_EXTERNAL_URL (cli.ts). */
export const PUBLIC_URL_ENVS = ["AGENTRUN_PUBLIC_URL", "RENDER_EXTERNAL_URL"] as const;

/** Why `env` says its server serves others, in words that name the variable: API-only (AGENTRUN_API_ONLY on), or
 *  reached at a public URL (PUBLIC_URL_ENVS); undefined when it says neither. Read where the person's own machine is
 *  reached as the server's user (a local native run at its claim, a local source's capture), to word the refusal the
 *  shared rule decides (serves-others-refusal.ts). An API-only value that is neither on nor off reads as on. */
export function servesOthersWhy(env: NodeJS.ProcessEnv): string | undefined {
  try {
    if (switchFrom(API_ONLY_ENV, env)) return `${API_ONLY_ENV} is on`;
  } catch {
    return `${API_ONLY_ENV} is set to a value that is neither on nor off`;
  }
  const named = PUBLIC_URL_ENVS.find((name) => (env[name]?.trim() ?? "") !== "");
  return named ? `${named} is set` : undefined;
}

/** Whether Jev's ranking and picking are off under `env`: AGENTRUN_WEB_JEV_OFF on. The CLI refuses any other value at start;
 *  one met later (a runner's claim) reads as off, so a typo never turns Jev on. */
export function webJevOff(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(WEB_JEV_OFF_ENV, env);
  } catch {
    return true;
  }
}

/** Whether runs are woken here (AGENTRUN_RUN_WAKES on). The CLI refuses any other value at start; one met later reads as off. */
export function runWakes(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(RUN_WAKES_ENV, env);
  } catch {
    return false;
  }
}

/** Whether agents lead teams here: AGENTRUN_RUN_TEAMS on, and runs woken (a lead would hear nothing otherwise). */
export function runTeams(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(RUN_TEAMS_ENV, env) && runWakes(env);
  } catch {
    return false;
  }
}

/** Whether a stopping runner hands its dialing computers on (AGENTRUN_DIAL_HANDOVER on). The CLI refuses any other value at
 *  start; one met later reads as off. */
export function dialHandover(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(DIAL_HANDOVER_ENV, env);
  } catch {
    return false;
  }
}

/** Whether a run started here works on its agent's one folder (AGENTRUN_ONE_FILE_SYSTEM on; workspace/run-places.ts). The
 *  run keeps the answer for its life. The CLI refuses any other value at start; one met later reads as off. */
export function oneFileSystemOn(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(ONE_FILE_SYSTEM_ENV, env);
  } catch {
    return false;
  }
}

/** Whether a run's sandbox is kept for files its last save left (AGENTRUN_KEEP_UNSAVED_FILES on). The CLI refuses any other
 *  value at start; one met later reads as off. */
export function keepsUnsaved(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(KEEP_UNSAVED_ENV, env);
  } catch {
    return false;
  }
}

/** Whether a sub-agent of a Codex or Claude Code run browses in a tab of its own (AGENTRUN_BROWSER_CHILD_TABS on). The CLI
 *  refuses any other value at start; one met later reads as off. */
export function browserChildTabs(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(BROWSER_CHILD_TABS_ENV, env);
  } catch {
    return false;
  }
}

/** Whether a person's own computers are served here (AGENTRUN_OWNED_COMPUTERS on). The CLI refuses any other value at start;
 *  one met later reads as off. */
export function ownedComputersOn(env: NodeJS.ProcessEnv): boolean {
  try {
    return switchFrom(OWNED_COMPUTERS_ENV, env);
  } catch {
    return false;
  }
}

/** The MCP origins an API-only server's token may save a per_run MCP server at: the serve README's API-only section. */
export const API_ONLY_MCP_ORIGINS_ENV = "AGENTRUN_API_ONLY_MCP_ORIGINS";

/** A URL hostname on this machine: localhost, ::1 (bracketed, as URL writes it) or 127.0.0.0/8. Defined here, since this
 *  module imports nothing; mcp-oauth.ts LOOPBACK is this one. */
export const LOOPBACK_HOST = /^(?:localhost|\[::1\]|127(?:[.]\d{1,3}){3})$/; // key-gate: loopback-rule the one loopback rule, for the API-only MCP origins and MCP sign-in

/** The origins `value` (API_ONLY_MCP_ORIGINS_ENV) names, each once, in its order: none when unset or blank. An entry
 *  that is not an http or https origin alone (a path, query, fragment, user or password, or no URL at all) is refused
 *  (a TypeError naming the entry by its place, never its text, which could hold a password), and so is a wildcard
 *  (`https://*.example.com`), which would otherwise be taken as a literal host and match nothing, and so is plain http
 *  to any host but a loopback one (LOOPBACK_HOST), whose traffic would cross the network in the clear. Empty entries
 *  are skipped. */
export function apiOnlyMcpOriginsFrom(value: string | undefined): string[] {
  const origins: string[] = [];
  (value ?? "").split(",").map((entry) => entry.trim()).forEach((entry, at) => {
    if (entry === "") return;
    if (entry.includes("*")) throw new TypeError(`${API_ONLY_MCP_ORIGINS_ENV} names each origin whole: entry ${at + 1} is a wildcard, and wildcards are not supported`);
    let url: URL | undefined;
    try {
      url = new URL(entry);
    } catch {
      url = undefined;
    }
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.href !== `${url.origin}/`) {
      throw new TypeError(`${API_ONLY_MCP_ORIGINS_ENV} is a comma-separated list of MCP origins (http or https, scheme://host[:port], no path): entry ${at + 1} is not one`);
    }
    if (url.protocol === "http:" && !LOOPBACK_HOST.test(url.hostname)) {
      throw new TypeError(`${API_ONLY_MCP_ORIGINS_ENV} takes plain http only for this machine (127.0.0.0/8, ::1, localhost): entry ${at + 1} is plain http to a host off this machine; list it as https`);
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  });
  return origins;
}
