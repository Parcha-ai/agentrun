// agy's pane (harness "agy", pane "agy", `agentrun agy`): Antigravity's CLI whole on the runner under the pane's terminal
// host. Its turns, model requests (its safety rater's too) and sandbox calls come from the session's events (pty.mjs),
// its screen is the fallback and the answer's text. It has none of its own tools: they are the session's files server's
// (agentrun_files, shown as McpAgentrunFilesBash and the like) and the agentrun server's (McpAgentrunWebFetch). The
// files server's calls are the CLI's own, in its own conversation, never the run's journal; the agentrun server's are
// journaled (agentrun.web_fetch). A person's `!` line runs in the sandbox through the bridge.
import { ptyKind } from "./pty.mjs";

export const agy = ptyKind({
  name: "agy",
  harness: "agy",
  pane: "agy",
  word: "agy",
  caps: {
    join: true, reattach: true, prompt: true, tools: true, userShell: true, stream: "no per-update events on a screen pane",
    bigOutput: true, abort: true, abortShell: "agy's ! line runs in one go: Esc leaves bash mode, it doesn't stop a sent line", webFetch: true, webSearch: true, toolList: true,
    mcpServers: "agy's servers are read from its tool list", sessions: "agy's /resume list is its own screen (screens only, graded)", tui: true, park: true, conversationOnJoin: true,
  },
  tools: { read: "mcp_agentrun_files_read", write: "mcp_agentrun_files_write", edit: "mcp_agentrun_files_edit", bash: "mcp_agentrun_files_bash", web_fetch: "mcp_agentrun_web_fetch", web_search: "mcp_agentrun_web_search" },
  journal: "a pane's sandbox calls are its CLI's own, in its own conversation: the run's journal holds the agentrun server's calls alone (pane-mcp.ts)",
  model: (o) => o["agy-model"],
  /** agy 1.5.14's screen, read off the pane: `>` its prompt and `? for shortcuts` its footer when idle; a braille spinner
   *  line (`⣯  Generating...`, `⡿  Working...`) and the footer `esc to cancel` while busy; `● Using McpAgentrunFilesBash
   *  (Executing <what>) (ctrl+o to expand)` a call running, then `● Used 2 tools (McpAgentrunFilesBash, McpAgentrunFilesRead)`; the
   *  answer as plain text indented two spaces; `⎿  Interrupted · What should Antigravity CLI do instead?` after an Esc
   *  (idle again within 1.5 s); `!` its bash mode (footer ` activated bash mode · esc to cancel`, so the busy footer is
   *  matched at the line's start), the line shown as `● ! <cmd>` and its output under `⎿`. */
  screen: {
    calibrated: true,
    answer: /^ {2}(?=[^\s⎿●▄▀▐▛▝])/,
    toolStart: /^\s*● (?:Using (\w+)|Used \d+ tools? \((\w+))/,
    toolDoneSelf: /^\s*● Used /,
    toolDone: /^\s*⎿/,
    toolError: /error|failed/i,
    busy: /^[\u2800-\u28ff] {2}\S|^esc to cancel/m,
    interrupted: /⎿\s+Interrupted/,
    ready: /^\? for shortcuts/m,
    shell: { prefix: "!" },
  },
  tui: { args: [], drawn: /Antigravity CLI|\? for shortcuts/, attached: /\? for shortcuts/, idle: /\? for shortcuts/, busy: /^[\u2800-\u28ff] {2}\S|^esc to cancel/m, interrupted: /⎿\s+Interrupted/, leaveKeys: ["C-]"], left: /agentrun agy: run \S+'s session goes on\. To attach again: agentrun agy --run \S+/ },
});
