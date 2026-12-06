/** An MCP server's tool as a workflow's call node names it (`tool: "mcp:<server>/<tool>"`): its server and its tool, or
 *  null for any other tool. */
export function mcpCallTool(name: string): { server: string; tool: string } | null {
  const m = /^mcp:([^/]+)\/(.+)$/.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : null;
}
