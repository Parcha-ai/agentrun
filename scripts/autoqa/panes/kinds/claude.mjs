// Claude Code's pane (`pane: "claude-agent"`, `agentrun claude`): Claude Code whole on the runner under the pane's
// terminal host; the harness reads its screen (pty.mjs). Its Bash runs in the sandbox through the pane's prefix and
// bridge; read/write/edit are the pane MCP's sandbox tools (mcp__sandbox__*); web tools the pane MCP's agentrun server.
import { ptyKind } from "./pty.mjs";

export const claude = ptyKind({
  name: "claude",
  pane: "claude-agent",
  word: "claude",
  caps: {
    join: true, reattach: true, prompt: true, tools: true, userShell: true, stream: "the screen shows a running command's output as Claude Code redraws it: no per-update events to time",
    bigOutput: true, abort: true, abortShell: "Claude Code's ! runs one Bash call: Esc stops it as a turn", webFetch: true, webSearch: true, toolList: true,
    mcpServers: "Claude Code lists its MCP servers in /mcp, a screen the harness doesn't drive yet: read from its tool list", sessions: "resume's picker is Claude Code's own screen (screens only, graded)", tui: true, park: true, conversationOnJoin: true,
  },
  tools: { read: "mcp__sandbox__read", write: "mcp__sandbox__write", edit: "mcp__sandbox__edit", bash: "Bash", web_fetch: "mcp__agentrun__web_fetch", web_search: "mcp__agentrun__web_search" },
  model: (o) => o["claude-model"],
  /** Claude Code's screen as of 2.x: ⏺ starts an answer or a tool call (`⏺ Bash(cmd)`, `⏺ agentrun - web_fetch (MCP)(…)`),
   *  ⎿ its result, "esc to interrupt" while a turn runs, "Interrupted" after an Esc, `!` its bash mode. */
  screen: {
    calibrated: false,
    answer: /^\s*⏺ (?![\w .:-]+\()/,
    toolStart: /^\s*⏺ ([\w .:-]+?)(?: \(MCP\))?\(/,
    toolDone: /^\s*⎿/,
    toolError: /Error|error:/,
    busy: /esc to interrupt/i,
    interrupted: /Interrupted/,
    ready: /for shortcuts|accept edits|bypass permissions|│ >/,
    shell: { prefix: "!" },
  },
  tui: { args: [], drawn: /Claude Code|for shortcuts|│ >|accept edits/, attached: /for shortcuts|accept edits|│ >/, idle: /for shortcuts|accept edits/, busy: /esc to interrupt/i, interrupted: /Interrupted/, leaveKeys: ["C-]"], left: /session goes on/ },
});
