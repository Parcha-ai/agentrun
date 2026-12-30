// The agents this server holds, over the one store (store.agents); the body check is store/agent-body.ts. An agent is a
// row with revisions written once; a definition is one revision; an edit commits the next and makes it current. A
// revision's body is checked by store/agent-body.ts before anything is written; its skill texts ride on the revision's row.
// The API's writes to an agent go one at a time across the servers on a store (agent-turn.ts). A source checkpoint a runner
// publishes takes no turn: it commits only while the revision it was built on is current. Each write is one store transaction.
//
// The run counts an agent view shows (runs.count, runs.live) are E3's run reads, not this module's; agentView takes them.
import { subagentsSettingOf } from "./subagents-setting.js";
import { sourceSyncOf } from "./source-sync/types.js";
import { purgedAgent } from "./agents.js";
import { uuidv7 } from "./ids.js";
import { agentLink } from "./console-links.js";
import { approvalsOf } from "./approvals.js";
import { ApiError, invalid } from "./errors.js";
import { harnessOfBody } from "./harness.js";
import { type LearningSetting, learningSettingIssue } from "./learning-setting.js";
import { learningSettingForBody } from "./store/agent-body.js";
import type { MutationKey } from "./store/mutation-receipt.js";
import { isCatalogName } from "./tool-names.js";
import { storedHarness } from "./harness-table.js";
import {
  AgentBodyInvalid, type AgenticBody, RevisionMoved, type AgentRow, bodyOf, canonical, isObject, type NewRevision, type SettingsGuard, type RevisionBodyInput,
  type ModelTiers, type RevisionComputer, type RevisionPlace, type RevisionRow, type Store, StoreConstraint, type TemplatePackage, type ToolSettings, type WorkflowBody,
} from "./store/index.js";
import { canonicalToolSettings, settingsIssues, type ToolSettingsMap } from "./tool-plane.js";
import { settingOfDefinition } from "./computer-setting.js";
import { type DefinitionBody, type Json, skillIssues, skillNames } from "./validate.js";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The store slice this module needs (its agents accessor). */
export type AgentsStore = Pick<Store, "agents">;

/** The current revision's body, typed by its kind (store/agent-body.ts). */
type Body = AgenticBody | WorkflowBody;

/** One agent as the routes show it: its row, its current revision and that revision's number (the oldest is 1), how many
 *  revisions it has, and the byte size of each skill file by its SHA-256 (for the view). Run counts are E3's, added by the
 *  caller. */
export type AgentEntry = {
  agent: AgentRow;
  revision: RevisionRow | null;
  version: number;
  revisions: number;
  sizes: Map<string, number>;
  /** The template package its current revision came from (packageOf): as the apply that wrote that revision, or the
   *  nearest one before it in its line, kept it; absent or null for one made otherwise. */
  template?: TemplatePackage | null;
};

/** A store refusal as the request's answer: a duplicate name (agent exists) and a constraint map the right way. */
function storeError(error: unknown): never {
  if (error instanceof AgentBodyInvalid) throw invalid([{ field: "definition", reason: "invalid", message: error.message }]);
  if (error instanceof StoreConstraint) throw invalid([{ field: "definition", reason: "invalid", message: error.message }]);
  throw error;
}

/** Whether another system owns `agent`: an inline run with `external` made it (its `externalRef` set), so the system that
 *  sent it sends its deletes, the agent's whole (DELETE /agents/{id}) and, on an API-only server, a run's purge. */
export const ownedElsewhere = (agent: AgentRow): agent is AgentRow & { externalRef: string } => agent.externalRef !== null;

/** Refuses a write to an externally owned agent: one that mirrors an agent in another system (its `externalRef` set) is
 *  read-only here — its source is the truth, which writes a new version by running it. Edits, set-current and archive are
 *  refused (403 forbidden); reads work as for any agent. */
export function refuseExternal(agent: AgentRow): void {
  if (ownedElsewhere(agent)) throw new ApiError("forbidden", `The agent ${agent.id} is managed by its source and is read-only here; change it there and run it again.`);
}

/** An externally owned agent's reference in its source, as POST /runs names it: its source system, the kind of thing it
 *  is there, and its id there (with the version, the revision's own). */
export type ExternalRef = { source: string; kind: string; id: string };

/** The store's one key of an external reference, "<source>:<kind>:<id>": source and kind hold no colon (POST /runs checks
 *  them), so the id, which may, is all that follows the second. */
export const externalKey = ({ source, kind, id }: ExternalRef): string => `${source}:${kind}:${id}`;

/** The agent's reference in its source and the version its current revision maps there, or null for an agent of this
 *  server's own. */
export function externalOf(agent: AgentRow, revision: RevisionRow | null): (ExternalRef & { version: string | null }) | null {
  if (!ownedElsewhere(agent)) return null;
  const [source = "", kind = "", ...id] = agent.externalRef.split(":");
  return { source, kind, id: id.join(":"), version: revision?.externalVersion ?? null };
}

/** A definition's tool settings as a revision body keeps them, through the one copy: checked by tool-plane's settingsIssues
 *  (a refusal is an input error) and made canonical by canonicalToolSettings (sorted keys, empty tools dropped, a pin's
 *  arguments sorted). `{ toolSettings }` when any survive, `{}` when none. Whether an agent may set its own pin is the
 *  request layer's gate (validate.ts); here a pin that reaches this is kept canonical. */
function toolSettingsOf(given: unknown): { toolSettings?: ToolSettings } {
  if (!isObject(given)) return {};
  // Layer "agent": the one copy checks an agent's own tool settings (a broken agent pin is a 422, not served pin_broken).
  const issues = settingsIssues(given, "tool_settings", "agent");
  if (issues.length) throw invalid(issues);
  const canonical = canonicalToolSettings(given as ToolSettingsMap);
  return Object.keys(canonical).length ? { toolSettings: canonical as ToolSettings } : {};
}

/** The revision a checked definition makes, in the store's shape (store/agent-body.ts's input), ready for bodyOf. `files`
 *  are the skill files by path. */
function revisionInputOf(definition: Json, files: Record<string, string>): RevisionBodyInput {
  const issues = skillIssues(definition.skills, Object.keys(files));
  if (issues.length) throw invalid(issues);
  // The default harness is never stored: naming pi and naming none are one revision.
  const stored = typeof definition.harness === "string" ? storedHarness(definition.harness) : undefined;
  const harness = stored ? { harness: stored } : {};
  // The computer and its place are one setting (computer-setting.ts): naming either keeps both, and both given must agree.
  const setting = settingOfDefinition(definition);
  const place = setting ? { place: setting.place as RevisionPlace, computer: setting.computer as RevisionComputer } : {};
  // Tool settings go through the one copy (tool-plane.ts): settingsIssues checks them (providers, permissions, keys, and
  // an MCP tool's pin via pinIssues), then canonicalToolSettings makes the one form (sorted keys, empty tools dropped, a
  // pin's arguments sorted) so two revisions that say the same are one body. The store never reimplements it.
  const set = toolSettingsOf(definition.tool_settings);
  const common = { skills: files, tools: (definition.tools as string[] | undefined) ?? [], ...harness, ...place, ...set };
  const capped = { ...(typeof definition.max_cost_usd === "number" && definition.max_cost_usd > 0 ? { maxCostUsd: definition.max_cost_usd } : {}), ...(typeof definition.max_requests === "number" && definition.max_requests > 0 ? { maxRequests: definition.max_requests } : {}) };
  // A workflow keeps its approvals too ("never": it runs unattended), so its call nodes are checked with them (runnable.ts,
  // permissionOf with the revision's approvals): a call node on a tool set to ask runs under never, as on main.
  if (isObject(definition.workflow)) return { kind: "workflow", workflow: definition.workflow, ...(definition.approvals === "never" ? { approvals: "never" as const } : {}), ...common, ...capped };
  // true, false or the loop's numbers (learning-setting.ts), checked by validate.ts and again by the body.
  const learning = definition.learning !== undefined && learningSettingIssue(definition.learning, "learning") === undefined ? { learning: definition.learning as LearningSetting } : {};
  return {
    kind: "agentic",
    instructions: definition.instructions as string,
    ...(definition.cli_learning !== undefined ? {cli_learning: definition.cli_learning as import("./store/agent-body.js").CliLearningBinding} : {}),
    ...(definition.sdk !== undefined ? {sdk: definition.sdk as import("./store/agent-body.js").SdkBinding} : {}),
    ...(isObject(definition.native) ? { native: definition.native as unknown as import("./native/types.js").NativeBinding } : {}),
    ...(typeof definition.model === "string" ? { model: definition.model } : {}),
    ...(isObject(definition.model_tiers) ? { modelTiers: definition.model_tiers as ModelTiers } : {}),
    ...(typeof definition.thinking === "string" ? { thinking: definition.thinking } : {}),
    ...(definition.approvals === "ask" || definition.approvals === "never" ? { approvals: definition.approvals } : {}),
    ...(isObject(definition.input_schema) ? { inputSchema: definition.input_schema } : {}),
    ...(isObject(definition.output_schema) ? { outputSchema: definition.output_schema } : {}),
    ...(definition.checkout === "pull_request" || definition.checkout === "repository" ? { checkout: definition.checkout } : {}),
    ...(typeof definition.repo === "string" ? { repo: definition.repo } : {}),
    ...(subagentsSettingOf(definition.subagents) ? { subagents: subagentsSettingOf(definition.subagents)! } : {}),
    ...common,
    ...learning,
    ...capped,
  };
}

type Draft = Omit<NewRevision, "id">;

/** The same canonical contents for a save and a preview. Only a save allocates an id. */
function revisionFields(definition: Json, files: Record<string, string>): Draft {
  const input = revisionInputOf(definition, files);
  const { body, skills } = bodyOf(input);
  return { kind: input.kind, body, skills };
}

/** A syntactically valid name can still be a rename. The preview and the commit both refuse it. */
export function editNameIssues(agent: AgentRow, definition: Json) {
  return definition.name !== undefined && definition.name !== agent.name ? [{ field: "definition.name", reason: "not_allowed", message: "An agent keeps the name it was created with; an edit does not change it.", fix: "Remove definition.name." }] : [];
}

/** `definition.version`, when given, is the number of the revision the request leaves current. The refusal gives that
 *  number as its example, so the schema's generic one (1, the field's minimum) never tells an edit to send what it
 *  refused. */
function versionIssue(definition: Json, version: number) {
  if (definition.version !== undefined && definition.version !== version) {
    return { field: "definition.version", reason: "not_an_option", message: `definition.version is ${version} here: the number of the revision this definition leaves current`, fix: `Send ${version}, or leave definition.version out.`, example: version };
  }
}

function checkVersion(definition: Json, version: number): void {
  const issue = versionIssue(definition, version);
  if (issue) throw invalid([issue]);
}

/** What a refused contract version is told to send: a version past `current`, the next one as the example. */
export const pastVersion = (current: number): { fix: string; example: number } => ({ fix: `Send a version past ${current}, such as ${current + 1}.`, example: current + 1 });

/** The contract's `definition.version` on an edit: past `current`, the number of the agent's current revision. */
function checkPast(definition: Json, current: number): void {
  if (typeof definition.version === "number" && definition.version <= current) {
    throw invalid([{ field: "definition.version", reason: "not_an_option", message: `definition.version is past ${current} here: the current revision's number`, ...pastVersion(current) }]);
  }
}

/** Whether a workflow body's definition names a catalog tool, in its tools or on a node: read from its text, as a preview
 *  only needs to know that a pin may differ. */
const namesCatalogTool = (body: unknown): boolean => {
  let found = false;
  JSON.stringify([(body as WorkflowBody).tools, (body as WorkflowBody).workflow], (key, value) => {
    if (typeof value === "string" && (key === "tool" || /^\d+$/.test(key)) && isCatalogName(value)) found = true;
    return found ? undefined : value;
  });
  return found;
};

/** Whether committing `next` would leave the agent's current revision unchanged: the same kind and body (skills are in the
 *  body as their SHA-256, so equal files are an equal body — and equal pins an equal body, keys sorted by the validator),
 *  and the same pins: a save after a server changed a granted tool (or monid an endpoint) is a new revision, pinned anew
 *  (that is how a person takes a server's changed tools). */
function compareRevision(current: RevisionRow, next: Draft, pins: "preview" | "checked") {
  if (current.kind !== next.kind || canonical(current.body) !== canonical(next.body)) return "changed";
  // A template's update that changes only the package is a new revision too.
  if (next.package !== undefined && canonical(current.package ?? null) !== canonical(next.package)) return "changed";
  // A preview cannot list granted tools. Only equal bodies can depend on the result.
  if (pins === "preview" && (next.kind === "agentic" ? (next.body as AgenticBody).tools?.some(isCatalogName) : namesCatalogTool(next.body))) return "unlisted";
  return canonical(current.mcpPin ?? null) === canonical(next.mcpPin ?? null) && canonical(current.monidPin ?? null) === canonical(next.monidPin ?? null)
    ? "current" : "changed";
}

/** A changed description alone makes a revision. Restoring an older revision changes the current number, not the count. */
function editVersion(now: AgentEntry, contract: boolean, description: unknown, next: Draft, pins: "preview" | "checked") {
  const described = description !== undefined && description !== now.agent.description;
  if (!contract && !described && now.revision) {
    const kind = compareRevision(now.revision, next, pins);
    if (kind !== "changed") return { kind, version: now.version, described };
  }
  if (contract) return { kind: "past", version: now.version, described };
  return { kind: "next", version: now.revisions + 1, described };
}

/** Explain a checked edit against the authorized read. The save decides again on its fresh read with actual pins. */
export function previewVersion(entry: AgentEntry, { definition, skills, note }: DefinitionBody, contract: boolean) {
  const draft = buildEdit(entry, definition, skills, note, false, revisionFields);
  const rule = editVersion(entry, contract, definition.description, draft, "preview");
  if (rule.kind === "unlisted") return undefined;
  if (rule.kind === "past") return pastVersion(rule.version);
  return { example: rule.version, issue: versionIssue(definition, rule.version) };
}

/** What a save's check stamps on the revision it let through: its MCP pin (the granted MCP tools as their servers listed
 *  them at this save) and its monid pin (monid.ts pinMonid), each when it grants any. */
export type SaveStamp = Pick<NewRevision, "mcpPin" | "monidPin">;
/** A save's check (server.ts saveable): it sees the revision before anything is written, may refuse it, and answers what
 *  to stamp on it. `on`: the revision this save is built on (an edit's: the agent's current one as this try read it, so a
 *  retry on a newer one sees that one; null for a new agent), whose pins carry what the save's grants did not change. */
export type SaveCheck = (revision: NewRevision, on: RevisionRow | null) => Promise<SaveStamp | void>;
/** Immutable assets prepared inside the delete turn; keep their I/O ownership until the revision CAS settles. */
export type SavePrepare = (revision: NewRevision, on: RevisionRow | null) => Promise<{ revision: NewRevision; settled(): Promise<void> }>;
/** `revision` with what its check stamped. */
const stamped = <T extends NewRevision>(revision: T, stamp: SaveStamp | void): T => ({ ...revision, ...(stamp?.mcpPin === undefined ? {} : { mcpPin: stamp.mcpPin }), ...(stamp?.monidPin === undefined ? {} : { monidPin: stamp.monidPin }) });

/** The byte size of each of the revision's skill files, by the SHA-256 the body keeps (from the texts on its row). */
function sizesOf(revision: RevisionRow | null): Map<string, number> {
  const sizes = new Map<string, number>();
  if (!revision) return sizes;
  const body = revision.body as Body;
  const texts = (isObject(revision.skills) ? revision.skills : {}) as Record<string, string>;
  for (const [path, sha] of Object.entries(body.skills ?? {})) {
    const text = texts[path];
    if (typeof text === "string") sizes.set(sha, Buffer.byteLength(text, "utf8"));
  }
  return sizes;
}

/** The agent `id` as an entry, or null when there is no such agent: its row, its current revision (by the agent row's
 *  current_revision), that revision's number (newest is the count), and the skill sizes. */
export async function getAgent(store: AgentsStore, id: string): Promise<AgentEntry | null> {
  const agent = await store.agents.get(id);
  if (!agent) return null;
  const revisions = await store.agents.revisions(id); // oldest first (created_at, id)
  const at = agent.currentRevision === null ? -1 : revisions.findIndex((r) => r.id === agent.currentRevision);
  const revision = at < 0 ? null : revisions[at]!;
  return { agent, revision, version: at < 0 ? 0 : at + 1, revisions: revisions.length, sizes: sizesOf(revision), template: packageOf(revision, revisions) };
}

/** The package `revision` came from: its own, else that of the nearest revision before it in its line (each one's parent,
 *  the revision current when it was committed) that an apply wrote. An edit carries the package it was made on, and a
 *  restore of an older revision reads that revision's, never a later apply's. Null for a line no apply wrote. */
function packageOf(revision: RevisionRow | null, revisions: readonly RevisionRow[]): TemplatePackage | null {
  const byId = new Map(revisions.map((one) => [one.id, one]));
  // Bounded by the count: a line is never longer than the revisions there are.
  for (let at = revision, steps = 0; at && steps < revisions.length; at = at.parent === null ? null : byId.get(at.parent) ?? null, steps++) {
    if (at.package) return at.package;
  }
  return null;
}

/** Every agent here, newest first (its creation, then its id). Archived agents are left out by default (`any`: both); `workspace`
 *  keeps that workspace's alone. */
export async function listAgents(store: AgentsStore, options: { archived?: boolean | "any"; workspace?: string } = {}): Promise<AgentEntry[]> {
  const agents = await store.agents.list(options);
  const entries = await Promise.all(agents.map((agent) => getAgent(store, agent.id)));
  return (entries.filter((entry): entry is AgentEntry => entry !== null))
    .sort((a, b) => b.agent.createdAt - a.agent.createdAt || a.agent.id.localeCompare(b.agent.id));
}

/** A new agent and its first revision, current, in one store transaction (store.agents.create). A definition id already
 *  here is 409 agent_exists. `check` sees the revision before anything is written and may refuse it (a workflow's own
 *  check). `fresh`: the place and tools a new agent that names none is saved with (an agentic definition alone).
 *  `receipt`: the request's key, kept with the agent (Agents.create). */
export async function createAgent(
  store: AgentsStore,
  { definition, skills = {}, note }: DefinitionBody,
  options: { check?: SaveCheck; fresh?: { place: RevisionPlace; tools: readonly string[] }; template?: TemplatePackage; workspace?: string; receipt?: MutationKey } = {},
): Promise<AgentEntry> {
  const given = typeof definition.id === "string" ? definition.id : undefined;
  if (given !== undefined && !ID_PATTERN.test(given)) throw invalid([{ field: "definition.id", reason: "invalid", message: `definition.id does not match ${ID_PATTERN.source}` }]);
  if (given !== undefined && (await store.agents.get(given))) throw new ApiError("agent_exists", `an agent ${given} exists here`);
  // Stamped on the revision now, never resolved at run time: an agent saved with no place keeps running on the runner.
  const placed = options.fresh && definition.place === undefined && definition.computer === undefined && !isObject(definition.workflow) && !isObject(definition.sdk) && !isObject(definition.cli_learning)
    ? { place: options.fresh.place, ...(definition.tools === undefined ? { tools: [...options.fresh.tools] } : {}) }
    : {};
  // A template's agent keeps the package it was applied from on its first revision (store `revisions.package`).
  const made = makeRevision({ ...definition, ...placed }, skills, note);
  const packaged = options.template ? { ...made, package: options.template } : made;
  checkVersion(definition, 1);
  const revision = stamped(packaged, await options.check?.(packaged, null));
  const id = given ?? uuidv7();
  const name = definition.name as string;
  try {
    await store.agents.create({ id, name, ...(typeof definition.description === "string" ? { description: definition.description } : {}), ...(options.workspace !== undefined ? { workspace: options.workspace } : {}) }, revision, options.receipt);
  } catch (error) {
    if (error instanceof StoreConstraint && given !== undefined) throw new ApiError("agent_exists", `an agent ${given} exists here`);
    storeError(error);
  }
  return (await getAgent(store, id))!;
}

/** NewRevision from a definition and its skill files, with its note kept (note is not part of the body or its dedup). A
 *  body the validator refuses is mapped to an input refusal here (never thrown raw). Nothing is written: POST /runs makes
 *  an inline agent's revision with it, as POST /agents makes one. */
export function makeRevision(definition: Json, files: Record<string, string>, note: string | undefined): NewRevision & { note?: string } {
  let revision: NewRevision;
  try {
    const fields = revisionFields(definition, files);
    revision = { id: uuidv7(), ...fields };
  } catch (error) {
    storeError(error);
  }
  return note !== undefined ? { ...revision, note } : revision;
}

/** Runs a write's last read and its commit in the agent's delete turn (server.ts agentWrite). */
export type InTurn = <T>(work: () => Promise<T>) => Promise<T>;

/** How many times an edit with no If-Match is built again on a current revision that moved while it was checked. */
const EDIT_TRIES = 5;

/** An edit: a new revision of the agent, made current. Without `skills` the current revision's skill files carry over. An
 *  edit that is the current revision writes nothing, so a PUT sent twice makes one revision. The agent keeps its id and name
 *  from its creation (a changed one is input_invalid). Its description is a label: an edit that names a new one makes a
 *  revision (even with the body unchanged) and writes the description with it in the store's one commit, so a stale or
 *  refused edit changes neither; one that leaves it out keeps it. `ifCurrent` (from If-Match) is the current revision the
 *  caller read, null for none; it is checked against the agent's current revision when the edit is read, and the write is conditional on the revision
 *  the edit was built on still being current, compared in the store's own transaction (addRevision's ifCurrent), so it
 *  holds across every server on the store. `check` may refuse the revision before a write; it runs outside the write, so
 *  another request may move the current revision meanwhile: an edit with If-Match is then precondition_failed, and one
 *  without is built and checked again on the new current revision, so what it leaves out (skill files, harness, place, learning, cap) is never carried over from a
 *  revision it does not follow. `contract`: an edit that always makes a new revision, even one equal to the current.
 *  `template`: the package an apply with agent_id wrote it from, kept on the revision (getAgent's `template`).
 *  `fromPackage`: the definition is a whole package's (an apply with agent_id), so what it leaves out is not carried over
 *  (editOn). `inTurn`: where the agent is read again and the revision written (the server's agentWrite, which refuses a
 *  purged agent, or one whose purge stopped part way); the check runs outside it. */
export async function commitAgent(
  store: AgentsStore,
  read: AgentEntry,
  { definition, skills, note }: DefinitionBody,
  { ifCurrent, settingsGuards, check, prepare, contract = false, template, fromPackage = false, inTurn }: { ifCurrent?: string | null; settingsGuards?: readonly SettingsGuard[]; check?: SaveCheck; prepare?: SavePrepare; contract?: boolean; template?: TemplatePackage; fromPackage?: boolean; inTurn?: InTurn } = {},
): Promise<AgentEntry> {
  const stale = () => new ApiError("precondition_failed", "the agent's current revision moved since the If-Match it was read at: read the agent again");
  const held = (entry: AgentEntry): AgentEntry => {
    if (ifCurrent !== undefined && (entry.revision?.id ?? null) !== ifCurrent) throw stale();
    return entry;
  };
  let entry = (await getAgent(store, read.agent.id)) ?? read;
  // Purged since the request read it: 410 before anything is checked (the commit's turn and the store refuse it too).
  if (entry.agent.purgedAt !== null) throw purgedAgent(entry.agent);
  refuseExternal(entry.agent);
  held(entry);
  const { agent } = entry;
  const kept = [
    ...(definition.id !== undefined && definition.id !== agent.id ? [{ field: "definition.id", reason: "not_an_option", message: `definition.id is ${agent.id}, the agent's id` }] : []),
    ...editNameIssues(agent, definition),
  ];
  if (kept.length) throw invalid(kept);
  // The description is a label on the agent's row, not part of a revision: an edit that names one writes it with its
  // revision, in addRevision's one commit. The validator has checked it is a string.
  const description = typeof definition.description === "string" ? definition.description : undefined;
  for (let tries = 1; ; tries++) {
    if (tries > 1) entry = held((await getAgent(store, agent.id)) ?? entry);
    // A template applied onto the agent (apply with agent_id) keeps its package on the revision it writes, as a create does.
    const made = editOn(entry, definition, skills, note, fromPackage);
    const edit = template ? { ...made, package: template } : made;
    const revision = stamped(edit, await check?.(edit, entry.revision));
    const base = entry.revision?.id ?? null;
    // The agent read again and the revision written in `inTurn` (the server's agent delete turn): the check above, which
    // may wait on a server's listing, runs outside it, so edits of one agent are checked at once and a DELETE never waits
    // on a check.
    const landed = await (inTurn ?? ((work) => work()))(async (): Promise<AgentEntry | undefined> => {
      const now = held((await getAgent(store, agent.id)) ?? entry);
      if ((now.revision?.id ?? null) !== base) return undefined;
      const { kind, version, described } = editVersion(now, contract, description, revision, "checked");
      if (kind === "current") {
        checkVersion(definition, version);
        return now;
      }
      if (kind === "past") checkPast(definition, version);
      else checkVersion(definition, version);
      const prepared = await prepare?.(revision, now.revision);
      try {
        await store.agents.addRevision({ agentId: agent.id, ifCurrent: base, ...(settingsGuards ? { settingsGuards } : {}), ...(prepared?.revision ?? revision), ...(described ? { description } : {}) });
        return (await getAgent(store, agent.id))!;
      } catch (error) {
        if (!(error instanceof RevisionMoved)) storeError(error);
        return undefined;
      } finally { await prepared?.settled(); }
    });
    if (landed) return landed;
    // Moved while it was checked or written: with If-Match that is stale; without, built and checked again on it.
    if (ifCurrent !== undefined) throw stale();
    if (tries >= EDIT_TRIES) throw new ApiError("precondition_failed", "the agent's current revision kept moving while this edit was checked: read the agent again");
  }
}

/** The revision an edit makes on `entry`'s current one: what the edit leaves out keeps the current revision's, its skill
 *  files, harness, place, learning switch and default cap. Absent here is unchanged, not the default. An apply's plan
 *  builds an update's revision with it too (server.ts planTemplate), as the update's commit does. */
export function editOn(entry: AgentEntry, definition: Json, skills: Record<string, string> | undefined, note: string | undefined, fromPackage = false): NewRevision & { note?: string } {
  return buildEdit(entry, definition, skills, note, fromPackage, makeRevision);
}

function buildEdit<T extends Draft>(
  entry: AgentEntry, definition: Json, skills: Record<string, string> | undefined, note: string | undefined,
  fromPackage: boolean, make: (...args: Parameters<typeof makeRevision>) => T,
): T {
  const current = entry.revision;
  const currentBody = (current?.body ?? {}) as Partial<AgenticBody & WorkflowBody>;
  let files = skills;
  if (files === undefined) files = (isObject(current?.skills) ? (current!.skills as Record<string, string>) : {});
  // A template's update that changes the agent's kind (a package that became a workflow package, or an agentic one again)
  // carries nothing the other kind's revision held: an agentic revision's box, harness and references are no workflow's,
  // which runs on the runner (runnable.ts refuses it anywhere else), and a workflow revision's are no agentic one's. The
  // update gets what a fresh apply of the package would.
  const kindChanged = fromPackage && !!current && (current.kind === "workflow") !== isObject(definition.workflow);
  const carried = current && !kindChanged
    ? {
        ...((currentBody as AgenticBody).cli_learning && definition.cli_learning === undefined ? { cli_learning: (currentBody as AgenticBody).cli_learning } : {}),
        ...((currentBody as AgenticBody).sdk && definition.sdk === undefined ? { sdk: (currentBody as AgenticBody).sdk } : {}),
        ...((currentBody as AgenticBody).native && definition.native === undefined ? { native: (currentBody as AgenticBody).native } : {}),
        ...(definition.harness === undefined && currentBody.harness ? { harness: currentBody.harness } : {}),
        // Its sub-agents are the host's too ({} clears them to the server's default): an edit or a template's update that
        // leaves them out never turns an owner's choice back to the default. A package that names them sets them.
        ...(definition.subagents === undefined && current.kind === "agentic" && !isObject(definition.workflow) && (currentBody as AgenticBody).subagents !== undefined ? { subagents: (currentBody as AgenticBody).subagents } : {}),
        // The agent's own repository is the host's binding (the CLI's), never a package's: an edit or an update that leaves
        // it out keeps it; null clears it.
        ...(definition.repo === undefined && current.kind === "agentic" && !isObject(definition.workflow) && (currentBody as AgenticBody).repo !== undefined ? { repo: (currentBody as AgenticBody).repo } : {}),
        // The computer and its place go together: an edit naming neither keeps both (the computer, else the place).
        ...(definition.place === undefined && definition.computer === undefined ? (currentBody.computer ? { computer: currentBody.computer } : currentBody.place ? { place: currentBody.place } : {}) : {}),
      }
    : {};
  // A template's update (fromPackage) replaces what the package owns: the learning switch, the default cap, the input and
  // answer schemas and the checkout it leaves out are gone, never carried from the revision the package wrote before.
  // What the host owns (the sdk and native references, the harness, sub-agents, the computer and place) carries as an edit's does,
  // unless the update changes the agent's kind (kindChanged).
  const owned = current && !fromPackage
    ? {
        ...(definition.learning === undefined && current.kind === "agentic" && !isObject(definition.workflow) && learningSettingForBody(currentBody) !== undefined ? { learning: learningSettingForBody(currentBody) } : {}),
        // No approvals here: an edit that leaves them out asks (openapi.ts DefinitionInput.approvals),
        // so no edit makes an agent unattended by saying nothing. The console's edit sends back the approvals it read.
        ...(definition.max_cost_usd === undefined && currentBody.maxCostUsd !== undefined ? { max_cost_usd: currentBody.maxCostUsd } : {}),
        // So does its free-model request limit: see DefinitionInput.max_requests (openapi.ts).
        ...(definition.max_requests === undefined && currentBody.maxRequests !== undefined ? { max_requests: currentBody.maxRequests } : {}),
        // Its input's and its structured answer's schemas are the agent's contract with its callers: an edit that leaves
        // one out keeps it.
        ...(definition.input_schema === undefined && current.kind === "agentic" && !isObject(definition.workflow) && (currentBody as AgenticBody).inputSchema !== undefined ? { input_schema: (currentBody as AgenticBody).inputSchema } : {}),
        ...(definition.output_schema === undefined && current.kind === "agentic" && !isObject(definition.workflow) && (currentBody as AgenticBody).outputSchema !== undefined ? { output_schema: (currentBody as AgenticBody).outputSchema } : {}),
        // So is the checkout its runs start in (none clears it).
        ...(definition.checkout === undefined && current.kind === "agentic" && !isObject(definition.workflow) && (currentBody as AgenticBody).checkout !== undefined ? { checkout: (currentBody as AgenticBody).checkout } : {}),
      }
    : {};
  const made = make({ ...definition, ...carried, ...owned }, files, note);
  const sourceSync = sourceSyncOf(currentBody);
  if (sourceSync) {
    if (made.kind !== "agentic") throw new ApiError("input_invalid", "A synced agent keeps its agentic execution. Create a workflow separately.");
    const body = made.body as AgenticBody;
    if (body.native || body.sdk || body.cli_learning) throw new ApiError("input_invalid", "A moved agent keeps managed execution. Its source connection only syncs setup and captures source runs.");
    if (body.harness !== (currentBody as AgenticBody).harness) {
      const missing = ((currentBody as AgenticBody).tools ?? []).filter(tool => !body.tools?.includes(tool));
      if (missing.length) throw new ApiError("input_invalid", `Changing harness must preserve this agent's required tools: ${missing.join(", ")}. Choose a compatible harness.`);
    }
    return { ...made, body: { ...(made.body as AgenticBody), sourceSync } };
  }
  return made;
}

/** Makes `revisionId`, one of the agent's own, its current one (POST /agents/{id}/current). */
export async function setCurrentRevision(store: AgentsStore, entry: AgentEntry, revisionId: string): Promise<AgentEntry> {
  refuseExternal(entry.agent);
  await store.agents.setCurrent(entry.agent.id, revisionId).catch((error) => {
    if (error instanceof StoreConstraint) throw new ApiError("not_found", "that revision is not a revision of that agent");
    throw error;
  });
  return (await getAgent(store, entry.agent.id))!;
}

/** Archives or unarchives an agent. */
export async function setAgentArchived(store: AgentsStore, id: string, archived: boolean): Promise<void> {
  const agent = await store.agents.get(id);
  if (!agent) throw new ApiError("not_found", "there is no such agent");
  refuseExternal(agent);
  await store.agents.archive(id, archived);
}

/** The agent's revisions, newest first, each with its number (the oldest is 1). */
export async function agentRevisions(store: AgentsStore, agentId: string): Promise<Array<RevisionRow & { version: number; current: boolean }>> {
  const agent = await store.agents.get(agentId);
  const rows = await store.agents.revisions(agentId); // oldest first
  return rows.map((row, index) => ({ ...row, version: index + 1, current: row.id === agent?.currentRevision })).reverse();
}

/** Revision `revisionId` of `agentId` with its number, or null when it is not one of the agent's. */
export async function agentRevision(store: AgentsStore, agentId: string, revisionId: string): Promise<{ revision: RevisionRow; version: number; current: boolean } | null> {
  const row = (await agentRevisions(store, agentId)).find((r) => r.id === revisionId);
  return row ? { revision: row, version: row.version, current: row.current } : null;
}

/** The agent's ETag: its current revision, which only an edit or POST .../current moves. */
export const etagOf = (entry: AgentEntry) => `"${entry.revision?.id ?? "none"}"`;

/** A revision as a definition, as POST /agents takes one, numbered. */
export function definitionOf(agent: AgentRow, revision: RevisionRow, version: number): Json {
  const body = revision.body as Body;
  const common = { ...(body.maxCostUsd !== undefined ? { max_cost_usd: body.maxCostUsd } : {}), ...(body.maxRequests !== undefined ? { max_requests: body.maxRequests } : {}) };
  // A revision saved before the computer setting keeps its place alone; one that names neither has no computer here
  // (the host's default applies).
  const computer = settingOfDefinition(body)?.computer;
  const kindBody = revision.kind === "agentic"
    ? { instructions: (body as AgenticBody).instructions, ...((body as AgenticBody).model ? { model: (body as AgenticBody).model } : {}), ...((body as AgenticBody).modelTiers ? { model_tiers: (body as AgenticBody).modelTiers } : {}), ...((body as AgenticBody).thinking ? { thinking: (body as AgenticBody).thinking } : {}), ...(learningSettingForBody(body) !== undefined ? { learning: learningSettingForBody(body) } : {}), ...((body as AgenticBody).inputSchema !== undefined ? { input_schema: (body as AgenticBody).inputSchema } : {}), ...((body as AgenticBody).outputSchema !== undefined ? { output_schema: (body as AgenticBody).outputSchema } : {}), ...((body as AgenticBody).checkout !== undefined ? { checkout: (body as AgenticBody).checkout } : {}), ...((body as AgenticBody).repo !== undefined ? { repo: (body as AgenticBody).repo } : {}), ...((body as AgenticBody).subagents !== undefined ? { subagents: (body as AgenticBody).subagents } : {}), ...common }
    : { workflow: (body as WorkflowBody).workflow, ...common };
  return {
    id: agent.id,
    version,
    name: agent.name,
    ...(agent.description !== null && agent.description !== undefined ? { description: agent.description } : {}),
    ...kindBody,
    ...((body as AgenticBody).cli_learning ? { cli_learning: (body as AgenticBody).cli_learning } : {}),
    ...((body as AgenticBody).sdk ? { sdk: (body as AgenticBody).sdk } : {}),
    ...((body as AgenticBody).native ? { native: (body as AgenticBody).native } : {}),
    // Its approvals, of either kind: "ask" where none is set, as the definition read says it (definitionOf).
    approvals: approvalsOf((body as { approvals?: unknown }).approvals),
    harness: harnessOfBody(body),
    ...(body.place ? { place: body.place } : {}),
    ...(computer ? { computer } : {}),
    skills: skillNames(Object.keys(body.skills ?? {})),
    tools: body.tools,
    ...(body.toolSettings ? { tool_settings: body.toolSettings } : {}),
  };
}

/** An agent view's `learning`, for an agentic agent that asks to learn: on this server, with how many learned items wait
 *  for its owner's OK where the count was read; or not, and why (server.ts learningOfAgent). */
export type AgentLearningView = { on: true; pending?: number } | { on: false; reason: "learning_off"; message: string };

/** The agent as the contract shows it, with its current revision, its saved sign-ins (never a ref) and its run counts
 *  (E3's, passed in). `origin`: where its console page is. */
export function agentView(
  entry: AgentEntry,
  origin: string,
  extra: { nativeStatus?: import("./native/types.js").NativeBinding; signIns?: readonly object[]; learning?: AgentLearningView; runs?: { count: number; live: number }; ownComputer?: Record<string, unknown> | null } = {},
) {
  const { agent, revision } = entry;
  const body = (revision?.body ?? {}) as Body;
  const external = externalOf(agent, revision);
  return {
    agent_id: agent.id,
    ...(extra.nativeStatus ? { native_status: extra.nativeStatus } : {}),
    // Only on an agent another system owns (POST /runs): read-only here.
    ...(external ? { external } : {}),
    definition: revision ? definitionOf(agent, revision, entry.version) : null,
    kind: revision?.kind ?? null,
    mcp_pin: pinView(revision?.mcpPin),
    revision: revision?.id ?? null,
    revisions: entry.revisions,
    source: null,
    ...(sourceSyncOf(body) ? { source_sync: { moved: true as const } } : {}),
    // The package its current revision came from (packageOf): the package's id, version and the commit an
    // imported one was read at (null for a bundled one). Null for an agent made otherwise.
    template: entry.template ? { id: entry.template.id, version: entry.template.version, sha: entry.template.sha ?? null } : null,
    skills: Object.entries(body.skills ?? {}).map(([path, sha]) => ({ path, sha256: sha, size_bytes: entry.sizes.get(sha) ?? null })),
    sign_ins: extra.signIns ?? [],
    runs: extra.runs ?? { count: 0, live: 0 },
    // Its own computer, kept between runs where its setting is persistent: the provider, the computer and its state.
    own_computer: extra.ownComputer ?? null,
    region: "local",
    home_etag: etagOf(entry),
    archived_at: agent.archivedAt == null ? null : new Date(agent.archivedAt).toISOString(),
    console_url: agentLink(origin, agent.id),
    ...(extra.learning ? { learning: extra.learning } : {}),
    created_at: new Date(agent.createdAt).toISOString(),
    updated_at: revision && revision.createdAt > agent.createdAt ? new Date(revision.createdAt).toISOString() : new Date(agent.createdAt).toISOString(),
  };
}

/** One revision as GET .../revisions lists it (the v2 shape: revision, version, parent, kind, current, note, created_at,
 *  definition). */
export function revisionView(agent: AgentRow, row: RevisionRow & { version: number; current: boolean }) {
  return {
    revision: row.id,
    version: row.version,
    parent: row.parent,
    kind: row.kind,
    current: row.current,
    note: row.note ?? null,
    created_at: new Date(row.createdAt).toISOString(),
    definition: definitionOf(agent, row, row.version),
    mcp_pin: pinView(row.mcpPin),
  };
}

/** A revision's MCP pin as the API shows it: per server, the granted tools as the server listed them when the revision was
 *  saved (name, title, description, input schema, annotations) and the prices its owner set for them; null when it grants
 *  no MCP tool. Never the server's URL, whose path or query may be a secret. */
export function pinView(pin: unknown): Record<string, { tools: Record<string, unknown>[]; prices?: Record<string, number> }> | null {
  if (!isObject(pin)) return null;
  const out: Record<string, { tools: Record<string, unknown>[]; prices?: Record<string, number> }> = {};
  for (const [server, pinned] of Object.entries(pin as Record<string, { tools?: { name: string; title?: string; description?: string; inputSchema?: unknown; annotations?: unknown; resource?: unknown }[]; prices?: Record<string, number> }>)) {
    out[server] = {
      tools: (pinned.tools ?? []).map((tool) => ({ name: tool.name, ...(tool.title ? { title: tool.title } : {}), ...(tool.description ? { description: tool.description } : {}), input_schema: tool.inputSchema ?? {}, ...(tool.annotations ? { annotations: tool.annotations } : {}), ...(tool.resource !== undefined ? { resource: tool.resource } : {}) })),
      ...(pinned.prices && Object.keys(pinned.prices).length ? { prices: { ...pinned.prices } } : {}),
    };
  }
  return out;
}
