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
/** What a tool falls back to with no setting of its own: the agent's for its whole server, else the server's in force, else
 *  ask, which an MCP tool is by default. */
const fallbackOf = (name: string, settings: ToolSettings, servers: Servers): Permission =>
  settings[`mcp:${grantOf(name)?.server}/*`]?.permission ?? listed(servers, name)?.permission ?? "ask";

/** The MCP tools a workflow's steps name, each as the access panel lists it: by its title, and whether it runs without
 *  asking under `settings` (the agent's, as the form has them) and `approvals`. The server's deny holds over both. */
export function appToolsOf(workflow: unknown, servers: Servers, settings: ToolSettings, approvals?: string): AppTool[] {
  return workflowMcpTools(workflow).map((name) => {
    const tool = listed(servers, name);
    const permission = tool?.permission === "deny" ? "deny" : settings[name]?.permission ?? fallbackOf(name, settings, servers);
    const refused = tool?.permission === "deny" ? SERVER_DENY : Array.isArray(servers) && !tool ? "No saved MCP server lists this tool: add it in Settings, MCP servers." : undefined;
    return {
      name, ...(tool?.title ? { title: tool.title } : {}), writes: !!tool?.effect && tool.effect !== "read",
      allowed: permission === "allow" || (permission === "ask" && approvals === "never"), ...(refused ? { refused } : {}),
    };
  });
}

/** `settings` with `name` let to run without asking, or made to ask again; one equal to what applies anyway is no setting.
 *  With `approvals` "never", a tool that would ask runs: one not allowed is refused, and one allowed goes back to that
 *  ask, so an agent that asks again asks for it too. */
export function allowAppTool(settings: ToolSettings, name: string, allowed: boolean, servers: Servers, approvals?: string): ToolSettings {
  const fallback = fallbackOf(name, settings, servers);
  const unasked = approvals === "never";
  return withPermission(settings, name, allowed ? (unasked && fallback === "ask" ? "ask" : "allow") : unasked ? "deny" : "ask", fallback);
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
