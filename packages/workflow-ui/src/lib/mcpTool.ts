/** An MCP server's tool as a workflow's call node names it (`tool: "mcp:<server>/<tool>"`): its server and its tool, or
 *  null for any other tool. */
export function mcpCallTool(name: string): { server: string; tool: string } | null {
  const m = /^mcp:([^/]+)\/(.+)$/.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : null;
}

/** Every MCP tool a workflow's steps name, once, in the document's order: a call node's `tool` and each of an agent
 *  node's `tools`, wherever the node sits. */
export function workflowMcpTools(workflow: unknown): string[] {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== "object") return;
    const { node, tool, tools } = value as Record<string, unknown>;
    if (typeof node === "string") for (const name of [tool, ...(Array.isArray(tools) ? tools : [])]) if (typeof name === "string" && mcpCallTool(name)) found.add(name);
    Object.values(value).forEach(walk);
  };
  walk((workflow as { root?: unknown } | null | undefined)?.root);
  return [...found];
}
