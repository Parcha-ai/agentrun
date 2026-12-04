// `agentrun claude` (EXPERIMENTAL; the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): Claude Code on a pane, a run of an
// agent whose computer is a sandbox, that is a Claude Code session (pane: "claude-agent"). The pinned Claude Code CLI
// runs whole on the run's runner, under its terminal host: every Bash command it runs, and every file it reads, writes or
// edits, runs in the agent's sandbox, on the agent's workspace; its web tools and MCP servers run on the server. What
// the command does is every terminal-UI pane's (pty-cli.mjs).
//
// As `claude` on this machine: each `agentrun claude` is a new conversation, `-c` goes on with the last one, and
// `agentrun claude resume [ID]` resumes one by its id or picks it from Claude Code's own list.
import { ptyCommand, ptyHello, ptyPane } from "./pty-cli.mjs";

const SPEC = {
  name: "claude",
  pane: "claude-agent",
  label: "Claude Code",
  agentEnv: "AGENTRUN_CLAUDE_AGENT",
  defaultAgent: "claude",
  resumeHelp: "resume the conversation ID, or pick one from Claude Code's list of the pane's, as `claude --resume` does",
};

/** The first attach's ask (pty-cli.mjs ptyHello). */
export const claudeHello = ptyHello;

/** The run `agentrun claude` attaches to, and its first attach's ask (pty-cli.mjs ptyPane). */
export const claudePane = (given) => ptyPane(SPEC, given);

export const CLAUDE = ptyCommand(SPEC);
