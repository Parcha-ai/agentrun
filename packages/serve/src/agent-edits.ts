import { type AgentEntry, type AgentsStore, commitAgent, type SavePrepare, type SaveStamp } from "./agents-store.js";
import type { InputIssue } from "./errors.js";
import { NEW_AGENT_TOOLS, type NoExecAsker, type Place } from "./place.js";
import type { NewRevision, RevisionRow, TemplatePackage } from "./store/index.js";
import { checkDefinitionBody, isObject, type Json } from "./validate.js";

/** The tools an agentic definition that names none is given where it runs (`place`): in a box, the box's shell tools
 *  (NEW_AGENT_TOOLS); elsewhere none named, the runner's own. One rule for a new agent (createAgentOf) and for an apply
 *  with agent_id of a package that names none (applyWith), whose agent is where its fresh apply put it. */
export const defaultToolsAt = (place: unknown): readonly string[] | undefined => (isObject(place) && place.mode === "sandbox" ? NEW_AGENT_TOOLS : undefined);

/** Whether a package's `definition`, applied onto agent `entry`, turns its workflow revision into an agentic one. */
export const becameAgentic = (entry: AgentEntry, definition: Json): boolean => entry.revision?.kind === "workflow" && !isObject(definition.workflow);

/** Whether an edit's revision is checked as one naming no tools (saveRefusals' `toolsUnnamed`): a workflow edit whose
 *  body names none, or an agentic one its caller says is unnamed (an apply's update of a package that became agentic
 *  again naming no tools). reviseAgentOf's rule, and an apply's plan's for the update it plans. */
export const editToolsUnnamed = (body: Json, revision: NewRevision, agenticUnnamed: boolean): boolean =>
  (isObject(body.definition) && body.definition.tools === undefined && revision.kind === "workflow") || (agenticUnnamed && revision.kind === "agentic");

interface AgentEditDeps {
  store: AgentsStore;
  harnesses: readonly string[];
  fallbackPlace(kind: "agentic", tools: readonly unknown[]): Promise<Place>;
  saveable(revision: NewRevision, previous: RevisionRow | null, options: { workspace: string | null; asker: NoExecAsker; toolsUnnamed: boolean }): Promise<{ warnings: InputIssue[]; stamp: SaveStamp }>;
  prepareFor(id: string): SavePrepare;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  reconcileComputer(id: string): void;
}

export function agentEdits({ store, harnesses, fallbackPlace, saveable, prepareFor, agentWrite, reconcileComputer }: AgentEditDeps) {
  /** The definition an apply with agent_id writes onto agent `entry` from its package's `definition`: its id and name are
   *  the agent's own, kept from its creation, and its description is the agent's as it is now (an edit may have changed
   *  it; the package's never overwrites it); a package that names no tools gets those its agent's place
   *  gives one (defaultToolsAt: the shell tools in the box its fresh apply put it in), as a fresh apply would. An agent
   *  whose workflow package became agentic again (becameAgentic) has no box of its own (its workflow ran on the runner):
   *  it is placed as a fresh apply places a new agent (createAgentOf's fallbackPlace, createAgent's fresh), on the tools
   *  the package names or, naming none, the box's, so a package naming a shell tool goes in the box as one naming none
   *  does; where there is no box it keeps no place, and its save refuses it as the fresh apply's does (toolsUnnamed). */
  const updateDefinition = async (entry: AgentEntry, definition: Json): Promise<Json> => {
    const kept = Object.fromEntries(Object.entries(definition).filter(([key]) => key !== "name" && key !== "description"));
    const current = (entry.revision?.body ?? {}) as { place?: unknown };
    if (becameAgentic(entry, kept)) {
      if (kept.place !== undefined || kept.computer !== undefined || isObject(kept.sdk) || isObject(kept.cli_learning) || isObject(kept.native)) return kept;
      const place = await fallbackPlace("agentic", kept.tools === undefined ? NEW_AGENT_TOOLS : Array.isArray(kept.tools) ? kept.tools : []);
      const tools = defaultToolsAt(place);
      return place.mode === "sandbox" && tools ? { ...kept, place, ...(kept.tools === undefined ? { tools: [...tools] } : {}) } : kept;
    }
    const tools = kept.tools === undefined && kept.workflow === undefined && kept.computer === undefined ? defaultToolsAt(kept.place ?? current.place) : undefined;
    return tools ? { ...kept, tools: [...tools] } : kept;
  };

  /** A definition edit's body made into a new revision of agent `entry`, as PUT /agents/{id}/definition makes one
   *  (commitAgent: the definition's checks and what this host refuses of it, saveable), with what this host still lacks for
   *  it; then its computer reconciled. `template`: the package an apply with agent_id wrote it from; `fromPackage`: the
   *  body is that package's whole definition, so what it leaves out that the package owns is gone (commitAgent). Its MCP
   *  servers are the agent's workspace's, whoever edits it: the ones its runs call. */
  async function reviseAgentOf(entry: AgentEntry, body: Json, options: { contract?: boolean; ifCurrent?: string | null; template?: TemplatePackage; fromPackage?: boolean; toolsUnnamed?: boolean } = {}): Promise<{ entry: AgentEntry; warnings: InputIssue[] }> {
    let warnings: InputIssue[] = [];
    const workspace = (await store.agents.workspace(entry.agent.id)) ?? null;
    // A workflow edit that names no tools warns of none its call nodes use, as a create naming none does (saveRefusals).
    // An agentic edit's place is checked on the tools it gives, so it is never asked as unnamed, except an apply's update
    // of a package that became agentic again naming no tools (options.toolsUnnamed), whose place is checked as its fresh
    // apply's is (createAgentOf).
    const check = async (revision: NewRevision, on: RevisionRow | null) => {
      // The pins of the revision this try builds on (commitAgent's read, a retry's newer one) carry what it kept. An apply
      // with agent_id is refused in its package's words, as its fresh apply is (createAgentOf).
      const saved = await saveable(revision, on, { workspace, asker: options.template ? "package" : "definition", toolsUnnamed: editToolsUnnamed(body, revision, options.toolsUnnamed === true) });
      warnings = saved.warnings;
      return saved.stamp;
    };
    // Its last read and its commit in the agent's delete turn (agentWrite), the check outside it: an edit or a template
    // update whose commit comes once the agent is purged is 410, and one after a purge stopped part way is 409, nothing
    // written (the store refuses a purged agent's revision too, AgentPurged).
    const edited = await commitAgent(store, entry, checkDefinitionBody(body, { creating: false, harnesses }), { check, prepare: prepareFor(entry.agent.id), ...options, inTurn: (work) => agentWrite(entry.agent.id, work) });
    reconcileComputer(entry.agent.id);
    return { entry: edited, warnings };
  }

  return { updateDefinition, reviseAgentOf };
}
