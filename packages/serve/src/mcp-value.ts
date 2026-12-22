// An MCP tool's answer as a workflow's value, for a learned workflow's call node (learned-workflow.ts) and a workflow
// revision's (runner/workflow-mcp.ts) alike.

/** A call node's MCP result as the workflow's value: its text as JSON when it parses, else `{ text }`. */
export const mcpValue = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
};
