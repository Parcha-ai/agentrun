import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import { decodeRouteParam } from "../http-request.js";
import { agentPackage, type ExportInput } from "../agent-package.js";
import type { Revision } from "../agent-rows.js";
import { type AgentEntry, type AgentsStore, agentRevisions, agentView, definitionOf, etagOf, ownedElsewhere, revisionView } from "../agents-store.js";
import { ApiError, type InputIssue } from "../errors.js";
import type { McpPin } from "../mcp-gateway.js";
import type { McpTool } from "../mcp-probe.js";
import type { Store } from "../store/store.js";
import type { TemplateRegistry } from "../templates.js";
import { pinnedEffect, toolEffect } from "../tool-gate.js";
import { mcpNameOf as mcpToolOf } from "../tool-names.js";
import { agentTools, type ToolSettingsMap } from "../tool-plane.js";
import { toolingOf } from "../tools.js";
import type { Triggers } from "../triggers.js";
import { ID, isObject, type Json } from "../validate.js";
import type { ShellPlace } from "../workspace/index.js";
import { archivedParam, nextCursor, pageOf } from "../http-list-params.js";
import { paneMaxOf } from "../pane-names.js";
import { agentWorkspaceKey } from "../workspace/paths.js";

interface AgentReadDeps {
  readonly store: AgentsStore & {
    readonly triggers: Pick<Store["triggers"], "list">;
    readonly signIns: Pick<Store["signIns"], "list">;
    readonly runs: Pick<Store["runs"], "livePanes" | "launch">;
  };
  readonly triggers: Pick<Triggers, "list">;
  readonly registry: Pick<TemplateRegistry, "get">;
  readonly harnesses?: readonly string[];
  metaPackaged(): ExportInput["servers"];
  packageNow(): number;
  list(options: { archived: boolean }): Promise<AgentEntry[]>;
  readonly settings: { get(): ToolSettingsMap };
  getEnv(): NodeJS.ProcessEnv;
  getCaps(): { readonly tools: readonly { name: string }[] };
  needAgent(id: string): Promise<AgentEntry>;
  linkOrigin(req: IncomingMessage): string;
  agentExtra(entry: AgentEntry): Promise<Parameters<typeof agentView>[2]>;
  metaSeen(): ReadonlyMap<string, { readonly tools: readonly McpTool[] }>;
  shellOfRevision(revision: Revision): Promise<ShellPlace>;
  runBlockersOf(entry: AgentEntry): Promise<{ message: string; fields: InputIssue[] } | null>;
  /** How each agent's runs stand, as its `runs` says it (routes/run-list.ts standingOf). */
  standingOf(agentIds: readonly string[], origin: string): Promise<ReadonlyMap<string, object>>;
}

export function agentReadRoutes({
  store, list, settings, getEnv, getCaps, needAgent,
  linkOrigin, agentExtra, metaSeen, shellOfRevision, runBlockersOf,
  triggers, registry, harnesses, metaPackaged, packageNow, standingOf,
}: AgentReadDeps) {
  /** `views` with how each agent's runs stand beside their counts. */
  async function standing<View extends ReturnType<typeof agentView>>(views: readonly View[], origin: string) {
    if (views.length === 0) return [];
    const stand = await standingOf(views.map((view) => view.agent_id), origin);
    return views.map((view) => ({ ...view, runs: { ...view.runs, ...stand.get(view.agent_id) } }));
  }

  async function listAgents(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { limit, offset } = pageOf(url);
    const archived = archivedParam(url);
    const all = await list({ archived });
    const views = await Promise.all(all.slice(offset, offset + limit).map(async (entry) => agentView(entry, linkOrigin(req), await agentExtra(entry))));
    return send(res, 200, { agents: await standing(views, linkOrigin(req)), next_cursor: nextCursor(offset + limit, all.length) });
  }

  async function getAgent(req: IncomingMessage, res: ServerResponse, id: string) {
    const entry = await needAgent(id);
    // The tools its current revision grants, as capabilities list them, each with its provider for this agent.
    // A tool of bash's family the agent's computer gives no shell for reads unavailable (runShellOf).
    const revision = entry.revision as unknown as Revision | undefined;
    const tooling = revision ? await toolingOf(revision) : undefined;
    // An MCP tool's effect, what "allow reads" reads: as the revision's pin marks it (pinnedEffect), the marks its runs
    // read. A revision saved before pins were made at save holds none until its first run, which pins its saved
    // server's listing then (pinFirst): so until then, that listing now (mcp-servers-store.ts).
    const pin = (revision as { mcpPin?: McpPin | null } | undefined)?.mcpPin ?? undefined;
    const listed = !pin && tooling?.tools.some((name) => mcpToolOf(name)) ? new Map([...metaSeen()].map(([name, meta]) => [name, meta.tools])) : undefined;
    const effectOf = (name: string) => {
      if (pin) return pinnedEffect(pin, name);
      const parsed = mcpToolOf(name);
      const tool = parsed && listed?.get(parsed.server)?.find((one) => one.name === parsed.tool);
      return tool ? toolEffect(tool.annotations) : undefined;
    };
    const tools = revision && tooling ? agentTools(getEnv(), settings.get(), tooling, getCaps().tools.map((tool) => tool.name), await shellOfRevision(revision), effectOf) : [];
    const [view] = await standing([agentView(entry, linkOrigin(req), await agentExtra(entry))], linkOrigin(req));
    return send(res, 200, { ...view, tools, run_blockers: await runBlockersOf(entry) }, { etag: etagOf(entry) });
  }

  async function listRevisions(res: ServerResponse, url: URL, id: string) {
    const entry = await needAgent(id);
    const { limit, offset } = pageOf(url);
    const all = await agentRevisions(store, id);
    // agentRevisions already carries each row's version and current flag; revisionView builds the v2 shape from it.
    const page = all.slice(offset, offset + limit).map((row) => revisionView(entry.agent, row));
    return send(res, 200, { revisions: page, next_cursor: nextCursor(offset + limit, all.length) });
  }

  async function getRevisionSkills(res: ServerResponse, id: string, second: string | undefined) {
    // Only the named revision is needed: the full agent view and numbered history load every skill bundle.
    if (!ID.test(id) || !await store.agents.get(id)) throw new ApiError("not_found", `no agent ${id}`);
    const selected = await store.agents.revision(decodeRouteParam(second!, "getRevisionSkills"));
    if (!selected || selected.agentId !== id) throw new ApiError("not_found", "no such revision for this agent");
    // The complete immutable file map is needed before replacing skills in a definition edit. Native discovery
    // metadata is separate: this read never follows a connection to its source machine or filesystem.
    return send(res, 200, { revision: selected.id, skills: selected.skills ?? {} });
  }

  async function getAgentPackage(res: ServerResponse, id: string) {
    const entry = await needAgent(id);
    const { agent, revision } = entry;
    // An agent whose source is somewhere else has no package here: its project or application holds it.
    const body = (revision?.body ?? {}) as Json;
    const elsewhere = ownedElsewhere(agent) ? "another system's agent, which that system defines" : body.native ? "a native agent, which its project on its own machine defines" : body.cli_learning ? "a CLI learning agent, which its CLI's sessions define" : body.sdk ? "an SDK agent, which its application's code defines" : undefined;
    if (elsewhere) throw new ApiError("not_exportable", `The agent ${id} is ${elsewhere}: export it from there.`);
    if (!revision || revision.kind !== "agentic") throw new ApiError("not_exportable", `The agent ${id} ${revision ? "is a workflow, and an export writes an agentic package only: a workflow template's agent is its template, applied again" : "has no revision to export"}.`);
    // Its triggers: those that start its runs and those that message one of them (each row names the agent it runs as).
    const own = new Set((await store.triggers.list(id)).map((row) => row.id));
    const views = (await triggers.list()).triggers.filter((view) => own.has(view.id)) as unknown as Json[];
    const answer = agentPackage({
      agent: { id, name: agent.name, description: agent.description ?? null },
      definition: definitionOf(agent, revision, entry.version),
      skills: (isObject(revision.skills) ? revision.skills : {}) as Record<string, string>,
      template: entry.template ? { id: entry.template.id, version: entry.template.version, ...(entry.template.secrets ? { secrets: entry.template.secrets } : {}) } : null,
      // The package of its template id in the agent's own workspace, whoever exports it.
      origin: entry.template ? registry.get(entry.template.id, (await store.agents.workspace(id)) ?? null) : undefined,
      servers: metaPackaged(),
      triggers: views,
      signIns: await store.signIns.list(id),
      now: packageNow(),
      ...(harnesses ? { harnesses } : {}),
    });
    return send(res, 200, answer);
  }

  /** EXPERIMENTAL (pane-names.ts): the agent's panes that have not ended, newest first, each with its name, run, CLI, state
   *  and the folder it mounts; and how many may be live at once (null: no maximum). */
  async function listAgentPanes(res: ServerResponse, id: string) {
    await needAgent(id);
    const env = getEnv();
    const max = paneMaxOf(env);
    const panes = await Promise.all((await store.runs.livePanes(id)).map(async (one) => {
      const cli = ((await store.runs.launch(one.runId).catch(() => undefined))?.body as { pane?: unknown } | undefined)?.pane;
      return {
        name: one.name,
        run_id: one.runId,
        cli: typeof cli === "string" ? cli : null,
        state: one.state,
        stopping: one.stopping,
        // Every pane of the agent mounts the agent's one workspace folder until panes get their own (NAMED_PANE_FOLDERS).
        folder: agentWorkspaceKey(id),
      };
    }));
    return send(res, 200, { panes, max_panes: Number.isFinite(max) ? max : null });
  }

  return { listAgents, getAgent, listRevisions, getRevisionSkills, getAgentPackage, listAgentPanes };
}
