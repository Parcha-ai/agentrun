// `agentrun claude` (EXPERIMENTAL; the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): Claude Code on a pane, a run of an
// agent whose computer is a sandbox, that is a Claude Code session (pane: "claude"). The pinned Claude Code CLI
// runs whole on the run's runner, under its terminal host, on the run's model and cap: every Bash command it runs, and
// every file it reads, writes or edits, runs in the agent's sandbox, on the agent's workspace; its web tools and MCP
// servers run on the server. This terminal shows the CLI's own screen (pty-pane.mjs) and is a client alone: it holds no
// model key, runs no command and reads no file of this machine's.
//
// What the command does is every terminal-UI pane's (pty-cli.mjs). The terminal reaches the session through the
// server's GET /v2/runs/{run_id}/attach/claude, a WebSocket on this CLI's token. The session outlives the terminal: a closed laptop or Ctrl-] leaves it running (a turn it was in goes on),
// it parks once nothing has used it for a while, and `agentrun claude --run RUN_ID` attaches again (waking it) where it
// was left; a dropped connection is attached again by itself. `agentrun runs stop RUN_ID` ends it.
//
// Coming back is the conversation left: `agentrun claude` joining the agent's live pane, or `--run`, shows its last
// terminal, as `-c` does (the terminal still showing it, else the conversation resumed). A pane it starts opens a new
// conversation, as `claude` on this machine does; `--new` opens one beside the others, and `agentrun claude resume [ID]`
// resumes one by its id or picks it from Claude Code's own list. Each terminal of the pane is a conversation of its own,
// side by side.
//
// The agent is the project, as for `agentrun codex` and `agentrun pi` (pane.mjs repoAgent): in a checkout whose origin is
// on GitHub, the agent bound to that repo, made when there is none. The server answers a pane start of an agent with a
// live Claude Code pane with that pane (`existing: true`), so `agentrun claude` in the same checkout joins it.
import { ptyCommand, ptyHello, ptyPane } from "./pty-cli.mjs";

const SPEC = {
  name: "claude",
  /** The CLI a run's pane is a session of, as the server names it. */
  pane: "claude",
  label: "Claude Code",
  /** The harness an agent made for this pane runs on: Claude Code's. */
  harness: "claude-agent",
  agentEnv: "AGENTRUN_CLAUDE_AGENT",
  /** The agent `agentrun claude` starts a run of when it is given neither --agent nor --run, outside a GitHub checkout. */
  defaultAgent: "claude",
  resumeHelp: "resume the conversation ID, or pick one from Claude Code's list of the pane's, as `claude --resume` does",
};

/** The first attach's ask (pty-host.ts's hello), as every terminal-UI pane's (pty-cli.mjs ptyHello). */
export const claudeHello = ptyHello;

/** The run `agentrun claude` attaches to, and its first attach's ask (pty-cli.mjs ptyPane). Starts the agent's pane, or
 *  joins the one live. Flags are checked by the caller. */
export const claudePane = (given) => ptyPane(SPEC, given);

export const CLAUDE = ptyCommand(SPEC);
