// `agentrun agy` (EXPERIMENTAL; the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): Antigravity's agy CLI on a pane, a run
// of an agent whose computer is a sandbox, that is an agy session (pane: "agy"). The pinned agy runs whole on the run's
// runner, under its terminal host, with none of its own tools: every command it runs and every file it reads or writes is
// in the agent's sandbox, through the session's MCP server, and its web tools run on the server. What the command does is
// every terminal-UI pane's (pty-cli.mjs).
//
// Coming back is the conversation left: `agentrun agy` joining the agent's live pane, or `--run`, shows its last
// terminal, as `-c` does. A pane it starts opens a new conversation, `--new` opens one beside the others, and
// `agentrun agy resume ID` resumes one by its id. agy has no flag for its own list: `resume` alone opens a new
// conversation, where agy's /resume lists the pane's.
import { ptyCommand, ptyHello, ptyPane } from "./pty-cli.mjs";

const SPEC = {
  name: "agy",
  pane: "agy",
  label: "agy",
  agentEnv: "AGENTRUN_AGY_AGENT",
  defaultAgent: "agy",
  resumeHelp: "resume the conversation ID; resume alone opens a new conversation, where agy's /resume lists the pane's",
};

/** The first attach's ask (pty-cli.mjs ptyHello). */
export const agyHello = ptyHello;

/** The run `agentrun agy` attaches to, and its first attach's ask (pty-cli.mjs ptyPane). */
export const agyPane = (given) => ptyPane(SPEC, given);

export const AGY = ptyCommand(SPEC);
