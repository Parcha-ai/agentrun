import type { IncomingMessage, ServerResponse } from "node:http";
import type { Revision } from "../agent-rows.js";
import { type AgentEntry, type AgentsStore, type agentRevisions, agentView, etagOf, type revisionView } from "../agents-store.js";
import { ApiError, type InputIssue } from "../errors.js";
import type { McpPin } from "../mcp-gateway.js";
import type { McpTool } from "../mcp-probe.js";
import { pinnedEffect, toolEffect } from "../tool-gate.js";
import { mcpNameOf as mcpToolOf } from "../tool-names.js";
import { agentTools, type ToolSettingsMap } from "../tool-plane.js";
import { toolingOf } from "../tools.js";
import { ID } from "../validate.js";
import type { ShellPlace } from "../workspace/index.js";
import { cursorOf, limitOf, nextCursor } from "./pagination.js";
import { archivedParam } from "./run-read.js";

interface AgentReadDeps {
  readonly store: AgentsStore;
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

  return { listAgents, getAgent, listRevisions, getRevisionSkills };
}
