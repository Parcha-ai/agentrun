// EXPERIMENTAL (agent-attach.ts, runner/pane-loop.ts): a pane, a run that is a person's own CLI session, its agent loop on
// the runner and its tools in a sandbox, attached from the person's machine; and the server's switch for the experiment.
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import type { ComputerKind } from "./computer-setting.js";
import type { InputIssue } from "./errors.js";
import type { AttachCli } from "./store/store.js";

export type { AttachCli };

/** The server's switch for the experiment, read by the server (a run create's `pane` and the attach route) and the runner. */
export const CODEX_TUI_FLAG = "AGENTRUN_EXPERIMENTAL_CODEX_TUI";

/** EXPERIMENTAL: `archil` runs a Mode 2 pane's commands in the agent's own Archil sandbox (workspace/archil-sandbox.ts),
 *  never on the computer its definition names: read by the runner (runner/pane-loop.ts) and a pane start's check. */
export const PANE_SANDBOX_ENV = "AGENTRUN_PANE_SANDBOX";

/** Codex's attach CLI: its harness's id, read from its facts as the harness table's are (never its name as a literal). */
export const CODEX_CLI = codexFacts.id as AttachCli;

/** The wire Codex speaks to its model (its facts'): a Codex pane's model is chosen and sent on it, as a Codex run's is. */
export const CODEX_WIRE = codexFacts.wire;

/** pi's attach CLI: its harness's id (harness.ts HARNESSES). Its TUI is `agentrun pi`'s, built from pi's own components. */
export const PI_CLI: AttachCli = "pi";
/** Claude Code's attach CLI: its harness's id, read from its facts. It has no protocol a TUI of ours could draw: the CLI
 *  runs whole on the runner, under the pane's terminal host (runner/claude-attach.ts), and `agentrun claude` is a
 *  terminal of it. */
export const CLAUDE_CLI = claudeFacts.id as AttachCli;
/** agy's attach CLI (Antigravity's): its harness's id (harness-agy.ts AGY_ID). Like Claude Code, its terminal UI is the
 *  CLI: it runs whole on the runner under the pane's terminal host (runner/agy-attach.ts), and `agentrun agy` is a
 *  terminal of it. */
export const AGY_CLI: AttachCli = "agy";
/** The CLIs a pane runs. */
export const ATTACH_CLIS: readonly AttachCli[] = [CODEX_CLI, PI_CLI, CLAUDE_CLI, AGY_CLI];

/** Each CLI as a person says it, and the command on their machine that attaches to its pane. */
export const PANE_CLI_WORDS: Readonly<Record<AttachCli, { readonly name: string; readonly command: string; readonly where: string }>> = {
  [CODEX_CLI]: { name: "Codex", command: `agentrun ${CODEX_CLI}`, where: "in Codex" },
  [PI_CLI]: { name: "pi", command: `agentrun ${PI_CLI}`, where: "in its pi session" },
  [CLAUDE_CLI]: { name: "Claude Code", command: "agentrun claude", where: "in its Claude Code session" },
  [AGY_CLI]: { name: "agy", command: "agentrun agy", where: "in its agy session" },
} as Record<AttachCli, { name: string; command: string; where: string }>;
/** A CLI's words, Codex's for one no pane runs (as before there were others). */
const wordsOf = (cli: unknown) => (PANE_CLI_WORDS as Record<string, (typeof PANE_CLI_WORDS)[AttachCli] | undefined>)[String(cli)] ?? PANE_CLI_WORDS[CODEX_CLI];

/** Where a pane of `cli` takes its messages: the words a message sent another way is refused with. */
export const paneMessageRefusal = (cli: unknown): string => {
  const words = wordsOf(cli);
  return `A pane takes its messages ${words.where}: attach with \`${words.command} --run <run id>\`.`;
};

/** A pane start of `asked` on an agent whose live pane (run `runId`) is a session of `live`, another CLI: an agent has one
 *  pane, so the start is refused, in words that say which CLI joins the live one and how to stop it. */
export const paneCliRefusal = (live: unknown, runId: string, asked: unknown): string =>
  `This agent's live pane is a ${wordsOf(live).name} session (run ${runId}): \`${wordsOf(live).command}\` joins it. To start a ${wordsOf(asked).name} pane instead, stop it first: \`agentrun runs stop ${runId}\`.`;

/** A run create body's `pane`, each issue: the experiment on, a CLI a pane runs, and no hold (a pane's sandbox is made when
 *  its session first runs a command, never held). */
export function paneIssues(body: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): InputIssue[] {
  if (body.pane === undefined) return [];
  if (env[CODEX_TUI_FLAG] !== "1") return [{ field: "pane", reason: "not_allowed", message: "pane is an experiment this server has off" }];
  if (!ATTACH_CLIS.some((cli) => cli === body.pane)) return [{ field: "pane", reason: "not_an_option", message: `pane names the CLI the run is a session of: ${ATTACH_CLIS.join(", ")}` }];
  if (body.hold !== undefined) return [{ field: "pane", reason: "not_an_option", message: "a pane holds no computer: its sandbox is made when its session first runs a command", fix: "Remove hold." }];
  return [];
}

/** The pane a run create body asks for, for an agent whose computer is `kind`: its CLI, an issue when its computer is no
 *  sandbox (the session's every command runs in one), or undefined (none asked). Read after paneIssues. */
export function paneOf(body: Record<string, unknown>, kind: ComputerKind): AttachCli | InputIssue | undefined {
  const pane = ATTACH_CLIS.find((cli) => cli === body.pane);
  if (!pane) return undefined;
  if (kind !== "sandbox") return { field: "pane", reason: "not_an_option", message: `a pane's commands run in the run's sandbox, and this agent's computer is ${kind === "none" ? "none" : `a ${kind}`}` };
  return pane;
}
