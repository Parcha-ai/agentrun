// EXPERIMENTAL (agent-attach.ts, runner/pane-loop.ts): a pane, a run that is a person's own CLI session, its agent loop on
// the runner and its tools in a sandbox, attached from the person's machine; and the server's switch for the experiment.
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import type { Revision } from "./agent-rows.js";
import type { ComputerKind } from "./computer-setting.js";
import type { InputIssue } from "./errors.js";
import type { AttachCli } from "./store/store.js";

export type { AttachCli };

/** The server's switch for the experiment, read by the server (a run create's `pane` and the attach route) and the runner. */
export const CODEX_TUI_FLAG = "AGENTRUN_EXPERIMENTAL_CODEX_TUI";

/** Codex's attach CLI: its harness's id, read from its facts as the harness table's are (never its name as a literal). */
export const CODEX_CLI = codexFacts.id as AttachCli;

/** The wire Codex speaks to its model (its facts'): a Codex pane's model is chosen and sent on it, as a Codex run's is. */
export const CODEX_WIRE = codexFacts.wire;

/** pi's attach CLI: its harness's id (harness.ts HARNESSES). Its TUI is `agentrun pi`'s, built from pi's own components. */
export const PI_CLI: AttachCli = "pi";
/** Claude Code's attach CLI: `claude`, as the store's check takes it (0038_agent_panes). It has no protocol a TUI of ours
 *  could draw: the CLI runs whole on the runner, under the pane's terminal host (runner/claude-attach.ts), and `agentrun
 *  claude` is a terminal of it. */
export const CLAUDE_CLI: AttachCli = "claude";
/** The harness whose pinned Claude Code CLI a Claude Code pane runs: claude-agent's, read from its facts (its install,
 *  harness-install.ts, and its model policy). */
export const CLAUDE_HARNESS = claudeFacts.id;
/** agy's attach CLI (Antigravity's): its harness's id (harness-agy.ts AGY_ID). Like Claude Code, its terminal UI is the
 *  CLI: it runs whole on the runner under the pane's terminal host (runner/agy-attach.ts), and `agentrun agy` is a
 *  terminal of it. */
export const AGY_CLI: AttachCli = "agy";
/** The harness each pane CLI's process is: what this server must offer (harness-allow.ts) for a pane of it to start and to
 *  be claimed, whatever the agent's own harness is. agy's pane is the agy harness's pinned CLI, Claude Code's is
 *  claude-agent's, and Codex's and pi's are their harnesses'. */
export const PANE_HARNESS: Readonly<Record<AttachCli, string>> = { [CODEX_CLI]: codexFacts.id, [PI_CLI]: PI_CLI, [CLAUDE_CLI]: CLAUDE_HARNESS, [AGY_CLI]: AGY_CLI } as Record<AttachCli, string>;
/** The harness a pane of `cli` runs (PANE_HARNESS). */
export const paneHarnessOf = (cli: AttachCli): string => PANE_HARNESS[cli];

/** The revision a pane's launch model is resolved on (model.ts runModelRef, once, at its start). A Codex pane on an agent
 *  of another harness whose revision names no model takes Codex's own default, as a codex agent's would (AGENT_MODEL_CODEX,
 *  else AGENT_MODEL): its session is Codex, and a host's codex-only default is set for Codex. A model the revision names
 *  is kept, and every other pane keeps its agent's harness's default (a pi agent's in an agy pane). */
export function paneModelRevision<R extends Revision>(revision: R, pane: string | undefined): R {
  if (pane !== CODEX_CLI || revision.kind !== "agentic" || revision.body.model !== undefined || revision.body.harness === codexFacts.id) return revision;
  return { ...revision, body: { ...revision.body, harness: codexFacts.id } };
}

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

/** A run create body's `pane`, each issue: the experiment on, a CLI a pane runs, no hold (a pane's sandbox is made when
 *  its session first runs a command, never held), and nothing a pane never applies. Its session works in the agent's
 *  workspace, where uploads are never put (`file_ids`), and its one budget is its cap, every model request priced at its
 *  worst case (`limits`, `cap_pricing`). A ceiling bounds raises of that cap. The common run body check validates
 *  `ceiling_usd` beside `max_cost_usd` (run-limits.ts ceilingIssues). */
export function paneIssues(body: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): InputIssue[] {
  if (body.pane === undefined) return [];
  if (env[CODEX_TUI_FLAG] !== "1") return [{ field: "pane", reason: "not_allowed", message: "pane is an experiment this server has off" }];
  if (!ATTACH_CLIS.some((cli) => cli === body.pane)) return [{ field: "pane", reason: "not_an_option", message: `pane names the CLI the run is a session of: ${ATTACH_CLIS.join(", ")}` }];
  if (body.hold !== undefined) return [{ field: "pane", reason: "not_an_option", message: "a pane holds no computer: its sandbox is made when its session first runs a command", fix: "Remove hold." }];
  const issues: InputIssue[] = [];
  if (Array.isArray(body.file_ids) ? body.file_ids.length > 0 : body.file_ids !== undefined) {
    issues.push({ field: "file_ids", reason: "not_an_option", message: "a pane's session works in the agent's workspace, and a run's uploads are never put there", fix: "Remove file_ids, and put the files in the agent's workspace or its repository." });
  }
  if (body.limits !== undefined) issues.push({ field: "limits", reason: "not_an_option", message: "a pane's one budget is its cap: its model requests are judged by max_cost_usd alone, so allowances, rates and a split would be ignored", fix: "Remove limits, and send max_cost_usd." });
  if (body.cap_pricing !== undefined) issues.push({ field: "cap_pricing", reason: "not_an_option", message: "a pane prices every model request at its worst case", fix: "Remove cap_pricing." });
  // A pane runs its own loop (harness-loops.ts), which has no end-of-run step: it would never learn.
  if (body.learning !== undefined) issues.push({ field: "learning", reason: "not_an_option", message: "a pane's session runs no learning at its end", fix: "Remove learning." });
  return issues;
}

/** The pane a run create body asks for, for an agent whose computer is `kind`: its CLI, an issue when its computer is no
 *  sandbox (the session's every command runs in one), or undefined (none asked). Read after paneIssues. */
export function paneOf(body: Record<string, unknown>, kind: ComputerKind): AttachCli | InputIssue | undefined {
  const pane = ATTACH_CLIS.find((cli) => cli === body.pane);
  if (!pane) return undefined;
  if (kind !== "sandbox") return { field: "pane", reason: "not_an_option", message: `a pane's commands run in the run's sandbox, and this agent's computer is ${kind === "none" ? "none" : `a ${kind}`}` };
  return pane;
}
