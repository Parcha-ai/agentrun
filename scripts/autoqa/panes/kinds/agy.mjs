// agy's pane (`pane: "agy"`, `agentrun agy`): Antigravity's CLI whole on the runner under the pane's terminal host; the
// harness reads its screen (pty.mjs). It runs a pane agent with none of its own tools: its tools are the pane MCP's
// sandbox server (mcp_sandbox_read/write/edit/bash) and agentrun server (mcp_agentrun_web_fetch, …).
import { ptyKind } from "./pty.mjs";

export const agy = ptyKind({
  name: "agy",
  pane: "agy",
  word: "agy",
  caps: {
    join: true, reattach: true, prompt: true, tools: true, userShell: "agy has no person's shell prefix", stream: "no per-update events on a screen pane",
    bigOutput: true, abort: true, abortShell: "no person's shell to stop", webFetch: true, webSearch: true, toolList: true,
    mcpServers: "agy's servers are read from its tool list", sessions: "agy's /resume list is its own screen (screens only, graded)", tui: true, park: true, conversationOnJoin: true,
  },
  tools: { read: "mcp_sandbox_read", write: "mcp_sandbox_write", edit: "mcp_sandbox_edit", bash: "mcp_sandbox_bash", web_fetch: "mcp_agentrun_web_fetch", web_search: "mcp_agentrun_web_search" },
  model: (o) => o["agy-model"],
  /** Not yet read off a live agy: the first live run's screens set these (screens/agy-*.txt). */
  screen: {
    calibrated: false,
    answer: /^\s*(?:✦|●|◆|>>?) (?!mcp_)/,
    toolStart: /^\s*(?:[✓✔✗✘⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●○]\s+)?(mcp_[a-z0-9_]+)\b/,
    toolDone: /^\s*(?:[✓✔✗✘]|⎿|└)/,
    toolError: /error|failed/i,
    busy: /esc to (?:cancel|interrupt)|Thinking|Generating|Working/i,
    interrupted: /cancel+ed|interrupted/i,
    ready: /Type your message|> /,
  },
  tui: { args: [], drawn: /agy|Antigravity|Type your message|> /, attached: /Type your message|> /, idle: /Type your message|> /, busy: /esc to (?:cancel|interrupt)/i, interrupted: /cancel+ed|interrupted/i, leaveKeys: ["C-]"], left: /session goes on/ },
});
