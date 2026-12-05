// Claude Code's pane (harness "claude-agent", pane "claude", `agentrun claude`): Claude Code whole on the runner under
// the pane's terminal host. Its turns, model requests and sandbox calls come from the session's events (pty.mjs), its
// screen is the fallback and the answer's text. Its read/write/edit are the session's files server's (agentrun_files),
// its own Bash and a person's `!` line run in the sandbox through the bridge, and the web tools are the agentrun
// server's. The files server's and Bash's calls are the CLI's own, in its own conversation, never the run's journal; the
// agentrun server's are journaled (agentrun.web_fetch, agentrun.web_search).
import { ptyKind } from "./pty.mjs";

export const claude = ptyKind({
  name: "claude",
  harness: "claude-agent",
  pane: "claude",
  word: "claude",
  caps: {
    join: true, reattach: true, prompt: true, tools: true, userShell: true, stream: "the screen shows a running command's output as Claude Code redraws it: no per-update events to time",
    bigOutput: true, abort: true, abortShell: "Claude Code's ! runs one Bash call: Esc stops it as a turn", webFetch: true, webSearch: true, toolList: true,
    mcpServers: "Claude Code lists its MCP servers in /mcp, a screen the harness doesn't drive yet: read from its tool list", sessions: "resume's picker is Claude Code's own screen (screens only, graded)", tui: true, park: true, conversationOnJoin: true,
  },
  tools: { read: "mcp__agentrun_files__read", write: "mcp__agentrun_files__write", edit: "mcp__agentrun_files__edit", bash: "Bash", web_fetch: "mcp__agentrun__web_fetch", web_search: "mcp__agentrun__web_search" },
  journal: "a pane's sandbox calls are its CLI's own, in its own conversation: the run's journal holds the agentrun server's calls alone (pane-mcp.ts)",
  model: (o) => o["claude-model"],
  /** Claude Code 2.1.286's screen, read off the pane: `❯` its prompt and `⏵⏵ accept edits on … · ← for agents` its
   *  footer when idle; a spinner line (`✶ Deliberating…`) and `· esc to interrupt` in the footer while busy; a sandbox
   *  call collapsed to `Called sandbox, ran 1 shell command` (older: `⏺ Bash(cmd)` and `⎿` its result); `● <text>` an
   *  answer; `✻ Crunched for 2s · done <time>` a turn's end; `!` its shell mode (`! for shell mode`), the output under
   *  `⎿`. An Esc puts the prompt back in the input with no line of its own. */
  screen: {
    calibrated: true,
    answer: /^\s*[●⏺] (?![\w .:-]+\()(?!! )/,
    toolStart: /^\s*(?:[●⏺] ([\w .:-]+?)(?: \(MCP\))?\(|Called (\w+),)/,
    toolDoneSelf: /^\s*Called \w+,/,
    toolDone: /^\s*⎿/,
    toolError: /Error|error:/,
    busy: /esc to interrupt/i,
    interrupted: /Interrupted/,
    turnDone: /^\s*✻ \w+ for \d+s · done/,
    ready: /accept edits on|for shortcuts|^❯/m,
    shell: { prefix: "!" },
  },
  tui: { args: [], drawn: /Claude Code|accept edits on|for shortcuts/, attached: /accept edits on|for shortcuts|❯/, idle: /accept edits on \(shift\+tab to cycle\)(?! · esc to interrupt)|for shortcuts/, busy: /esc to interrupt/i, interrupted: /Interrupted/, leaveKeys: ["C-]"], left: /agentrun claude: run \S+'s session goes on\. To attach again: agentrun claude --run \S+/ },
});
