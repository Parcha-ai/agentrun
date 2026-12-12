import type { IncomingMessage, ServerResponse } from "node:http";
import { agentPackage, type ExportInput } from "../agent-package.js";
import type { Revision } from "../agent-rows.js";
import { type AgentEntry, type AgentsStore, type agentRevisions, agentView, type definitionOf, etagOf, ownedElsewhere, type revisionView } from "../agents-store.js";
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
import { cursorOf, limitOf, nextCursor } from "./pagination.js";
import { archivedParam } from "./run-read.js";

interface AgentReadDeps {
  readonly store: AgentsStore & {
    readonly triggers: Pick<Store["triggers"], "list">;
    readonly signIns: Pick<Store["signIns"], "list">;
  };
  readonly triggers: Pick<Triggers, "list">;
  readonly registry: Pick<TemplateRegistry, "get">;
  readonly definitionOf: typeof definitionOf;
  metaPackaged(): ExportInput["servers"];
  packageNow(): number;
  list(options: { archived: boolean }): Promise<AgentEntry[]>;
  readonly agentRevisions: typeof agentRevisions;
  readonly revisionView: typeof revisionView;
  readonly settings: { get(): ToolSettingsMap };
  getEnv(): NodeJS.ProcessEnv;
  getCaps(): { readonly tools: readonly { name: string }[] };
  needAgent(id: string): Promise<AgentEntry>;
  linkOrigin(req: IncomingMessage): string;
  agentExtra(entry: AgentEntry): Promise<Parameters<typeof agentView>[2]>;
  metaSeen(): ReadonlyMap<string, { readonly tools: readonly McpTool[] }>;
  shellOfRevision(revision: Revision): Promise<ShellPlace>;
  runBlockersOf(entry: AgentEntry): Promise<{ message: string; fields: InputIssue[] } | null>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

function pageOf(url: URL) {
  const limit = limitOf(url.searchParams.get("limit"));
  const offset = cursorOf(url.searchParams.get("cursor"));
  return { limit, offset };
}

export function agentReadRoutes({
  store, list, agentRevisions, revisionView, settings, getEnv, getCaps, needAgent,
  linkOrigin, agentExtra, metaSeen, shellOfRevision, runBlockersOf, send,
  triggers, registry, definitionOf, metaPackaged, packageNow,
}: AgentReadDeps) {
  async function listAgents(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { limit, offset } = pageOf(url);
    const archived = archivedParam(url);
    const all = await list({ archived });
    return send(res, 200, { agents: await Promise.all(all.slice(offset, offset + limit).map(async (entry) => agentView(entry, linkOrigin(req), await agentExtra(entry)))), next_cursor: nextCursor(offset + limit, all.length) });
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
    return send(res, 200, { ...agentView(entry, linkOrigin(req), await agentExtra(entry)), tools, run_blockers: await runBlockersOf(entry) }, { etag: etagOf(entry) });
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
    const selected = await store.agents.revision(decodeURIComponent(second!));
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
    });
    return send(res, 200, answer);
  }

  return { listAgents, getAgent, listRevisions, getRevisionSkills, getAgentPackage };
}
