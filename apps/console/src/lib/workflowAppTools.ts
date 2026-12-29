import type { ValidateWorkflow } from "@/workflow-ui/client";
import type { AppTool } from "@/workflow-ui/components/AppToolAccess";
import type { NodeFormOptions } from "@/workflow-ui/components/NodeForm";
import { workflowMcpTools } from "@/workflow-ui/lib/mcpTool";
import { grantOf, type McpServer, type McpTool } from "./mcp";
import { SERVER_DENY, withPermission } from "./toolSettings";
import type { Permission, ToolSettings } from "./v2";

/** The saved MCP servers as useMcpServers gives them: null while they are read, "failed" when they could not be. */
type Servers = readonly McpServer[] | null | "failed";
const listed = (servers: Servers, name: string): McpTool | undefined => {
  const grant = Array.isArray(servers) ? grantOf(name) : null;
  return grant ? (servers as readonly McpServer[]).find((s) => s.name === grant.server)?.tools.find((t) => t.name === grant.tool) : undefined;
};
/** The agent's own permission for every tool of `name`'s server. */
const wholeServer = (name: string, settings: ToolSettings): Permission | undefined => settings[`mcp:${grantOf(name)?.server}/*`]?.permission;
/** What a tool falls back to with no setting of its own: the agent's for its whole server, else the server's in force, else
 *  ask, which an MCP tool is by default. */
const fallbackOf = (name: string, settings: ToolSettings, servers: Servers): Permission =>
  wholeServer(name, settings) ?? listed(servers, name)?.permission ?? "ask";

/** Whether `name` runs without asking under `settings`, for an agent of these `approvals`: allowed, or left to ask by an
 *  agent that never does. A refusal of its whole server behind that ask holds, as the server's gate has it. */
function runs(name: string, settings: ToolSettings, servers: Servers, approvals?: string): boolean {
  const permission = settings[name]?.permission ?? fallbackOf(name, settings, servers);
  return permission === "allow" || (permission === "ask" && approvals === "never" && wholeServer(name, settings) !== "deny");
}

/** The MCP tools a workflow's steps name, each as the access panel lists it: by its title, and whether it runs without
 *  asking under `settings` (the agent's, as the form has them) and `approvals`. The server's deny holds over both. */
export function appToolsOf(workflow: unknown, servers: Servers, settings: ToolSettings, approvals?: string): AppTool[] {
  return workflowMcpTools(workflow).map((name) => {
    const tool = listed(servers, name);
    const refused = tool?.permission === "deny" ? SERVER_DENY : Array.isArray(servers) && !tool ? "No saved MCP server lists this tool: add it in Settings, MCP servers." : undefined;
    return {
      name, ...(tool?.title ? { title: tool.title } : {}), writes: !!tool?.effect && tool.effect !== "read",
      allowed: tool?.permission !== "deny" && runs(name, settings, servers, approvals), ...(refused ? { refused } : {}),
    };
  });
}

/** Each tool's own permission as it was when its switch last changed it, by name: undefined for a tool that had none. */
export type Replaced = Map<string, Permission | undefined>;

/** `settings` with `name` let to run without asking, or made to ask again; one equal to what applies anyway is no setting.
 *  With `approvals` "never", a tool that would ask runs, so one not allowed is refused. Switched back, it takes the
 *  permission `replaced` holds for it again, saved or not: off and on is no change. The rest of its setting, a pin of its
 *  arguments, is never touched. */
export function allowAppTool(settings: ToolSettings, name: string, allowed: boolean, servers: Servers, replaced: Replaced, approvals?: string): ToolSettings {
  const was = replaced.get(name);
  const back = was ? { ...settings, [name]: { ...settings[name], permission: was } } : withPermission(settings, name, undefined, "ask");
  const kept = replaced.has(name) && runs(name, back, servers, approvals) === allowed;
  replaced.set(name, settings[name]?.permission);
  return kept ? back : withPermission(settings, name, allowed ? "allow" : approvals === "never" ? "deny" : "ask", fallbackOf(name, settings, servers));
}

/** The server's check of a workflow, asked with the agent's own tool settings and approvals, so it warns only of a tool
 *  this agent does not allow. */
export const validateWith = (validate: ValidateWorkflow, settings: ToolSettings, approvals?: string): ValidateWorkflow => (body, signal) =>
  validate({ ...body, ...(Object.keys(settings).length ? { tool_settings: settings } : {}), ...(approvals ? { approvals } : {}) }, signal);

/** The capabilities the node form offers its choices from, with the MCP tools the workflow's steps already name: each reads
 *  by its title and gives a call its arguments' fields. The rest of a server's tools are found (FindMcpTool), as a server
 *  may list hundreds. */
export function withAppTools(capabilities: NonNullable<NodeFormOptions["capabilities"]>, workflow: unknown, servers: Servers): NonNullable<NodeFormOptions["capabilities"]> {
  const named = workflowMcpTools(workflow).flatMap((name) => {
    const tool = listed(servers, name);
    return tool ? [{ name, title: tool.title ?? tool.name, blurb: grantOf(name)!.server, available: true, calls: true, ...(tool.input_schema ? { input_schema: tool.input_schema as Record<string, unknown> } : {}) }] : [];
  });
  if (!named.length) return capabilities;
  return {
    ...capabilities, tools: [...(capabilities.tools ?? []), ...named],
    workflows: { ...capabilities.workflows, node_tools: [...(capabilities.workflows?.node_tools ?? []), ...named.map((tool) => tool.name)] },
  };
}
