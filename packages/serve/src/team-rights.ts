// A worker never has more rights than its lead. One pure function: what a worker's revision grants beyond what the lead's
// run holds, in words. Anything it cannot compare counts as more, a field a later build adds among them, so nothing new
// slips through.
import { BY_DEFAULT } from "./default-tools.js";
import { EMAIL_READ, EMAIL_TOOLS, SCOPED_TOOLS } from "./email/names.js";
import { githubTargetOf } from "./github.js";
import type { RunLaunch } from "./run-launch.js";
import { SUBAGENT_TIERS } from "./runner/subagent.js";
import { harnessOfBody } from "./harness.js";
import { storedHarness } from "./harness-table.js";
import { settingOfDefinition } from "./computer-setting.js";
import { canonical, isObject } from "./store/agent-body.js";
import { type Permission, permissionOf, SHELL_FAMILY } from "./tool-gate.js";
import { CAPABILITIES } from "./tool-plane.js";
import { isCatalogName } from "./tool-names.js";

/** The fields of a revision's body this function knows: each is compared in moreThan, or listed in UNCOMPARED with why.
 *  Any other field, on either side, refuses the start. */
export const COMPARED = ["tools", "toolSettings", "approvals", "harness", "computer", "place", "model", "modelTiers", "checkout", "repo", "subagents", "sourceSync", "sdk", "native", "cli_learning", "workflow"] as const;
export const UNCOMPARED: Readonly<Record<string, string>> = {
  instructions: "words the model reads: what it may do is its tools' alone",
  skills: "files the model reads: the same",
  prompts: "words the model reads: the same",
  thinking: "how hard the model thinks",
  learning: "what the agent keeps of its own runs: a learned step runs under the revision's own tools",
  inputSchema: "the shape of its input",
  outputSchema: "the shape of its answer",
  maxCostUsd: "money: the start is held to the lead's cap (team-rows.ts)",
  maxRequests: "a limit of its own",
};
/** A tool setting's fields, each compared; any other refuses the start. `file` only says how an answer is filed,
 *  `agents` is team's list, which a worker's run never reads, and `scope` is compared by how the lead was started. */
const SETTING_FIELDS: ReadonlySet<string> = new Set(["permission", "pin", "policy", "scope", "jev", "provider", "allow_reads", "models", "only_listed", "file", "agents"]);
/** Every run of a team has these, its half of them: they grant no reach. */
const TEAMWORK: ReadonlySet<string> = new Set(["team", "wake"]);
const STRICTNESS: Record<Permission, number> = { allow: 0, ask: 1, deny: 2 };

export type Side = {
  readonly kind: string;
  /** The revision's body; the lead's as its run runs it (default-tools.ts runRevision): its default tools and the denies
   *  its start gave among them. */
  readonly body: unknown;
  readonly mcpPin?: unknown;
  readonly monidPin?: unknown;
};
export type Rights = {
  readonly lead: Side & { /** How the lead's run was started (its launch): a limit that hangs on it holds for its worker too. */ readonly launch?: Pick<RunLaunch, "repo" | "input" | "inputOrigin" | "trigger" | "github" | "subagents">; /** The default tools the lead's run was not given (its launch's toolsLeftOut). */ readonly leftOut?: readonly string[] };
  readonly worker: Side & { /** The providers the worker's agent has a sign-in saved for. */ readonly signIns: readonly string[]; /** Its MCP servers that are called with this server's GitHub App, or can't be told not to be. */ readonly githubServers?: readonly string[] };
  /** This server's tool settings, which both run under. */
  readonly settings: Readonly<Record<string, unknown>>;
};

type Setting = Record<string, unknown>;
type Body = Record<string, unknown> & { repo?: unknown; checkout?: unknown; harness?: string; tools?: string[]; toolSettings?: Record<string, Setting>; approvals?: string; computer?: unknown; place?: unknown; model?: string; modelTiers?: Record<string, string>; subagents?: { enabled?: boolean } };

const computerOf = (body: Body) => settingOfDefinition(body)?.computer;
const providersOf = (body: Body) => [body.model, ...Object.values(body.modelTiers ?? {})].flatMap((ref) => (ref ? [ref.split("/")[0]!] : []));
/** The values a pin lets an argument take, each as its text; a keys pin is told by its own form. */
const choices = (value: unknown): { form: string; set: string[] } =>
  Array.isArray(value) ? { form: "value", set: value.map(canonical) }
    : isObject(value) && Array.isArray(value.keys) ? { form: "keys", set: value.keys.map(canonical) }
      : { form: "value", set: [canonical(value)] };
/** Whether pin `worker` holds every argument `lead` holds, to no value the lead's does not. */
const pinnedAsTight = (lead: unknown, worker: unknown): boolean =>
  isObject(lead) && isObject(worker) && Object.entries(lead).every(([arg, value]) => {
    if (!Object.hasOwn(worker, arg)) return false;
    const [held, asked] = [choices(value), choices(worker[arg])];
    return held.form === asked.form && asked.set.every((one) => held.set.includes(one));
  });
const listed = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : isObject(value) ? Object.keys(value) : []);
const shellNamed = (tools: readonly string[] = []) => tools.some((name) => Object.hasOwn(SHELL_FAMILY, name));
/** The group a catalog tool belongs to: `mcp:<server>/`, `monid:<provider>/`. */
const groupOf = (name: string) => name.slice(0, name.indexOf("/") + 1);

/** What `worker` has that `lead` has not, each in words; empty, and only then, the worker may start. */
export function moreThan({ lead, worker, settings }: Rights): string[] {
  const more = new Set<string>();
  const [mine, theirs] = [(isObject(lead.body) ? lead.body : {}) as Body, (isObject(worker.body) ? worker.body : {}) as Body];
  if (!isObject(lead.body) || !isObject(worker.body)) more.add("a revision that does not read");
  const known = new Set<string>([...COMPARED, ...Object.keys(UNCOMPARED)]);
  for (const body of [mine, theirs]) for (const field of Object.keys(body)) if (!known.has(field)) more.add(`a field this server does not compare: ${field}`);

  if (worker.kind !== "agentic" || theirs.workflow !== undefined) more.add("a workflow, whose steps name tools of their own");
  // Another system runs it, keeps its runs or takes their work: a connection of the worker's own.
  for (const field of ["sourceSync", "sdk", "native", "cli_learning"]) if (theirs[field] !== undefined) more.add(`a connection of its own (${field})`);
  const harness = harnessOfBody(theirs);
  // The default, which a definition never stores, is the server's own: no sign-in and no tools beside the run's.
  if (storedHarness(harness) !== undefined && harness !== harnessOfBody(mine)) more.add(`another harness (${harness}), with tools and a sign-in of its own`);
  // A computer of another kind, provider, image, size or network: only the lead's own, or none at all.
  const [held, asked] = [computerOf(mine), computerOf(theirs)];
  if (asked?.kind !== "none" && canonical(held ?? null) !== canonical(asked ?? null)) more.add("another computer than yours");
  if ((asked as { persistent?: boolean } | undefined)?.persistent === true) more.add("a computer of its own, kept between its runs");
  for (const provider of providersOf(theirs)) if (!providersOf(mine).includes(provider)) more.add(`a model of another provider (${provider}), on another key`);
  if (theirs.approvals === "never" && mine.approvals !== "never") more.add("it runs unattended, and you ask");
  // Two repositories of the lead's run: the one that holds it (its start's, else its agent's), and the one its GitHub App
  // token is for (runner/github-app.ts): that one, else the one its first message names, which holds no shell.
  const { launch } = lead;
  const fromGitHub = launch?.inputOrigin?.kind === "trigger" && launch.inputOrigin.source === "github";
  const content = isObject(launch?.input) ? launch.input.content : launch?.input;
  const heldRepo = launch?.repo ?? mine.repo;
  const appRepo = heldRepo ?? githubTargetOf(content, { payload: fromGitHub })?.repo;
  if (theirs.checkout !== undefined && canonical(theirs.checkout) !== canonical(mine.checkout ?? null)) more.add("GitHub access you lack (checkout)");
  // With no repository, a shell that carries its person's connection (the launch's `github`) reaches every one it covers,
  // any worker's among them. Any other lead covers its one repository alone.
  const everyRepo = heldRepo === undefined && launch?.github === "operator" && ((held !== undefined && held.kind !== "none") || shellNamed(mine.tools));
  if (theirs.repo !== undefined && !everyRepo && canonical(theirs.repo) !== canonical(appRepo ?? null)) more.add("GitHub access you lack (repo)");
  const [myAgents, theirAgents] = [launch?.subagents?.enabled ?? mine.subagents?.enabled, theirs.subagents?.enabled];
  // Where the lead's start alone turned them off, the worker's start does too (team-rows.ts), so it has none either.
  const offAtStart = launch?.subagents?.enabled === false && mine.subagents?.enabled !== false;
  if ((myAgents === false && theirAgents !== false && !offAtStart) || (myAgents === undefined && theirAgents === true)) more.add("sub-agents of its own");
  for (const provider of worker.signIns) more.add(`a saved sign-in (${provider})`);
  // A model not named is the server's default, which may be another, on another key.
  if (mine.model !== undefined && theirs.model === undefined) more.add("it names no model, so it runs on this server's default, which can't be compared with yours");
  for (const tier of SUBAGENT_TIERS) if (mine.modelTiers?.[tier] !== undefined && theirs.modelTiers?.[tier] === undefined) more.add(`it names no ${tier} model, where you do`);
  // A worker's App token is for the repository of its revision: with none, it would be read from the lead's words.
  if (theirs.repo === undefined && (theirs.checkout !== undefined || worker.githubServers?.length)) more.add("its repository would be read from your words: give that agent a repo");

  // Tools: those it names, and each default one it may be given without naming it.
  const have = new Set(mine.tools ?? []);
  const reach = new Set((theirs.tools ?? []).filter((name) => !TEAMWORK.has(name)));
  for (const name of reach) if (!have.has(name)) more.add(`the tool ${name}`);
  // A `repo` holds a shell to that repository; a shell without one reaches every repository its person's connection covers.
  const shell = asked?.kind !== "none" || shellNamed(theirs.tools);
  if (heldRepo !== undefined && theirs.repo === undefined && shell) more.add("GitHub access you lack (a shell and no repo, so more repositories than yours)");
  const [mySettings, theirSettings] = [mine.toolSettings ?? {}, theirs.toolSettings ?? {}];
  // What left the lead without a default tool (a key, its place, its harness) holds for a worker on the same two alone.
  const same = harness === harnessOfBody(mine) && canonical(held ?? null) === canonical(asked ?? null) && mine.sourceSync === undefined;
  for (const name of BY_DEFAULT) {
    if (reach.has(name) || asked?.kind === name || permissionOf(name, settings as never, theirSettings as never) === "deny") continue;
    reach.add(name);
    if (!have.has(name) && !(same && lead.leftOut?.includes(name))) more.add(`the tool ${name}, which it gets by default`);
  }

  // No weaker a gate on anything: whatever the lead's settings hold back, the worker's hold back too.
  const groups = new Set([...reach].filter(isCatalogName).map(groupOf));
  for (const name of new Set([...reach, ...Object.keys(mySettings), ...Object.keys(theirSettings)])) {
    if (TEAMWORK.has(name)) continue;
    const [a, b] = [mySettings[name] ?? {}, theirSettings[name] ?? {}];
    for (const field of [...Object.keys(a), ...Object.keys(b)]) if (!SETTING_FIELDS.has(field)) more.add(`a setting this server does not compare: ${name}.${field}`);
    // A tool the worker cannot reach at all has nothing to hold back.
    if (!reach.has(name) && ((CAPABILITIES as readonly string[]).includes(name) || (isCatalogName(name) && !groups.has(groupOf(name))))) continue;
    // Both as a read and as a call of unknown effect: the server's "allow reads" lifts an ask only for the first.
    for (const effect of [undefined, "read"] as const) {
      const gate = (own: Record<string, Setting>, approvals: unknown) => STRICTNESS[permissionOf(name, settings as never, own as never, approvals === "never" ? "never" : "ask", effect)];
      if (gate(theirSettings, theirs.approvals) < gate(mySettings, mine.approvals)) more.add(`${name} asks or refuses less than yours`);
    }
    if (a.pin !== undefined && !pinnedAsTight(a.pin, b.pin)) more.add(`${name} lacks your pin`);
    if (b.allow_reads === true && a.allow_reads !== true) more.add(`${name} allows reads unasked`);
    if (a.policy !== undefined && b.policy !== a.policy) more.add(`${name} lacks your policy`);
    if (a.jev === "off" && b.jev !== "off" && theirSettings.web_search?.jev !== "off" && theirSettings.web_fetch?.jev !== "off") more.add(`${name} sends to Jev, which yours does not`);
    if (b.provider !== "off" && b.provider !== a.provider) more.add(`${name} goes through another provider than yours`);
  }
  // A run started by an email reads that email's thread alone, unless its agent says the mailbox; a worker, never started
  // by one, reads the whole mailbox whatever its setting says (email/tools.ts scopeOf).
  const origin = launch?.inputOrigin;
  if (origin?.kind === "trigger" && (origin.source === "email" || !launch!.trigger)) {
    for (const name of reach) if (EMAIL_TOOLS.includes(name) && mySettings[SCOPED_TOOLS.includes(name) ? name : EMAIL_READ]?.scope !== "mailbox") more.add(`${name}: an email started your run, so you read its thread alone, and a worker would read the whole mailbox`);
  }
  if (reach.has("fal")) {
    const [a, b] = [mySettings.fal ?? {}, theirSettings.fal ?? {}];
    if (a.only_listed === true && b.only_listed !== true) more.add("fal is not held to listed models, and yours is");
    for (const model of listed(b.models)) if (!listed(a.models).includes(model)) more.add(`the fal model ${model}`);
  }

  // A server's tools as each revision pinned them: the same server, each tool as the lead's run knows it.
  type Pins = Record<string, { url?: string; tools?: { name: string }[] }>;
  const [myPin, theirPin] = [(lead.mcpPin ?? {}) as Pins, (worker.mcpPin ?? {}) as Pins];
  for (const [server, pinned] of Object.entries(theirPin)) {
    const own = Object.hasOwn(myPin, server) ? myPin[server] : undefined;
    if (!own || own.url !== pinned.url) more.add(`the MCP server ${server}`);
    else for (const tool of pinned.tools ?? []) if (!own.tools?.some((one) => canonical(one) === canonical(tool))) more.add(`mcp:${server}/${tool.name}, not as yours was saved`);
  }
  type Monid = Record<string, { input?: unknown }>;
  const [myMonid, theirMonid] = [(lead.monidPin ?? {}) as Monid, (worker.monidPin ?? {}) as Monid];
  for (const [name, pinned] of Object.entries(theirMonid)) if (!Object.hasOwn(myMonid, name) || canonical(myMonid[name]!.input) !== canonical(pinned.input)) more.add(`monid's ${name}, not as yours was saved`);
  return [...more];
}
