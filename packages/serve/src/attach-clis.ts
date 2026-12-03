// EXPERIMENTAL (agent-attach.ts, runner/pane-loop.ts): a pane, a run that is a person's own CLI session, its agent loop on
// the runner and its tools in a sandbox, attached from the person's machine; and the server's switch for the experiment.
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

/** The CLIs a pane runs. */
export const ATTACH_CLIS: readonly AttachCli[] = [CODEX_CLI];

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
