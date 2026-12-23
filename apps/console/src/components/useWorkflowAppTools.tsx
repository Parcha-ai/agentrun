import { useMemo, useRef } from "react";
import { FindMcpTool } from "@/components/FindMcpTool";
import type { McpServer } from "@/lib/mcp";
import type { ToolSettings } from "@/lib/v2";
import { allowAppTool, appToolsOf, type Replaced, validateWith, withAppTools } from "@/lib/workflowAppTools";
import type { ValidateWorkflow } from "@/workflow-ui/client";
import type { NodeFormOptions } from "@/workflow-ui/components/NodeForm";

/** What a workflow's editor needs of the saved MCP servers: the tools its steps use (for AppToolAccess), `allow`, the
 *  settings with one of them switched, the server's check asked under the agent's tool settings and approvals as the form
 *  has them, and the node form's choices with a way to find another tool. `servers` undefined: this server runs no MCP
 *  tools, and none is offered. */
export function useWorkflowAppTools({ workflow, servers, readServers, revision, settings, approvals, capabilities, validate }: {
  workflow: unknown; servers: McpServer[] | null | "failed" | undefined; readServers: () => void; revision?: string; settings: ToolSettings; approvals?: string;
  capabilities?: NodeFormOptions["capabilities"]; validate?: ValidateWorkflow;
}) {
  const read = useRef(readServers);
  read.current = readServers;
  const appTools = useMemo(() => appToolsOf(workflow, servers ?? null, settings, approvals), [workflow, servers, settings, approvals]);
  const check = useMemo(() => validate && validateWith(validate, settings, approvals), [validate, settings, approvals]);
  const nodeFormOptions = useMemo<NodeFormOptions>(() => ({
    ...(capabilities ? { capabilities: withAppTools(capabilities, workflow, servers ?? null) } : {}),
    ...(servers !== undefined ? { findTool: ({ named, onPick }) => <FindMcpTool servers={servers} named={named} onPick={onPick} onRetry={() => read.current()} /> } : {}),
  }), [capabilities, workflow, servers]);
  // What a switch replaced is of the revision on screen: another one, saved or loaded, starts afresh.
  const replaced = useMemo<Replaced>(() => new Map(), [revision]);
  const allow = (name: string, allowed: boolean) => allowAppTool(settings, name, allowed, servers ?? null, replaced, approvals);
  return { appTools, allow, validate: check, nodeFormOptions };
}
