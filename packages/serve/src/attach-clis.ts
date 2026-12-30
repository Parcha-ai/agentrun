// EXPERIMENTAL (agent-attach.ts, runner/pane-loop.ts): a pane, a run that is a person's own CLI session, its agent loop on
// the runner and its tools in a sandbox, attached from the person's machine; and the server's switch for the experiment.
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import type { Revision } from "./agent-rows.js";
import { type ComputerKind, computerOfPlace, type Definition, type PlaceView, settingOfDefinition } from "./computer-setting.js";
import type { InputIssue } from "./errors.js";
import type { AttachCli as AttachSlot } from "./store/store.js";

/** A CLI whose TUI a run takes. The store keeps a hand-over under one of its own names (attachSlot). */
export type AttachCli = AttachSlot | "grok" | "muse";

/** The server's switch for the experiment, read by the server (a run create's `pane` and the attach route) and the runner. */
export const CODEX_TUI_FLAG = "AGENTRUN_EXPERIMENTAL_CODEX_TUI";

/** Codex's attach CLI: its harness's id, read from its facts as the harness table's are (never its name as a literal). */
export const CODEX_CLI = codexFacts.id as AttachCli;

/** The wire Codex speaks to its model (its facts'): a Codex pane's model is chosen and sent on it, as a Codex run's is. */
export const CODEX_WIRE = codexFacts.wire;

/** pi's attach CLI: its harness's id (harness.ts HARNESSES). Its TUI is `agentrun pi`'s, built from pi's own components. */
export const PI_CLI: AttachCli = "pi";
/** Claude Code's attach CLI: `claude`, as the store's check takes it (0038_agent_panes). Its stock TUI is a client of a
 *  regular claude-agent run (RUN_ATTACH_CLIS), never a pane: its retired pane ran the CLI whole on the runner
 *  (runner/claude-attach.ts). */
export const CLAUDE_CLI: AttachCli = "claude";
/** The harness whose pinned Claude Code CLI a Claude Code pane runs: claude-agent's, read from its facts (its install,
 *  harness-install.ts, and its model policy). */
export const CLAUDE_HARNESS = claudeFacts.id;
/** agy's attach CLI (Antigravity's): its harness's id (harness-agy.ts AGY_ID). Like Claude Code, its terminal UI is the
 *  CLI: it runs whole on the runner under the pane's terminal host (runner/agy-attach.ts), and `agentrun agy` is a
 *  terminal of it. */
export const AGY_CLI: AttachCli = "agy";
/** Grok Build's attach CLI: its harness's id (harness-grok.ts GROK_ID). Its stock TUI is a client of a regular grok run. */
export const GROK_CLI = "grok" satisfies AttachCli;
/** Muse Code's attach CLI: its harness's id (harness-muse.ts MUSE_ID). Its stock TUI is a client of a regular muse run. */
export const MUSE_CLI = "muse" satisfies AttachCli;
/** Whether `cli`'s runs have no attach point of their own: their clients follow the run's record, as pi's frames
 *  (runner/adapters/record-attach.ts). */
export const followsRecord = (cli: AttachCli | undefined): cli is "grok" | "muse" => cli === GROK_CLI || cli === MUSE_CLI;
/** The name the store keeps `cli`'s hand-over under: its own, or pi's for one that speaks pi's frames (followsRecord). A
 *  run has one harness, so no run has two. */
export const attachSlot = (cli: AttachCli): AttachSlot => (followsRecord(cli) ? "pi" : cli);
/** The harness each pane CLI's process is: what this server must offer (harness-allow.ts) for a pane of it to start and to
 *  be claimed, whatever the agent's own harness is. agy's pane is the agy harness's pinned CLI, Claude Code's is
 *  claude-agent's, and Codex's and pi's are their harnesses'. */
export const PANE_HARNESS: Readonly<Record<AttachCli, string>> = { [CODEX_CLI]: codexFacts.id, [PI_CLI]: PI_CLI, [CLAUDE_CLI]: CLAUDE_HARNESS, [AGY_CLI]: AGY_CLI, [GROK_CLI]: GROK_CLI, [MUSE_CLI]: MUSE_CLI } as Record<AttachCli, string>;
/** The harness a pane of `cli` runs (PANE_HARNESS). */
export const paneHarnessOf = (cli: string): string => PANE_HARNESS[requireAttachCli(cli)];

/** The revision a pane's launch model is resolved on (model.ts runModelRef, once, at its start). A Codex pane on an agent
 *  of another harness whose revision names no model takes Codex's own default, as a codex agent's would (AGENT_MODEL_CODEX,
 *  else AGENT_MODEL): its session is Codex, and a host's codex-only default is set for Codex. A model the revision names
 *  is kept. */
export function paneModelRevision<R extends Revision>(revision: R, pane: string | undefined): R {
  if (pane !== CODEX_CLI || revision.kind !== "agentic" || revision.body.model !== undefined || revision.body.harness === codexFacts.id) return revision;
  return { ...revision, body: { ...revision.body, harness: codexFacts.id } };
}

/** The CLIs a pane runs. */
export const ATTACH_CLIS: readonly AttachCli[] = [CODEX_CLI];

/** The CLIs whose TUI is a client of a regular run of its harness, through the run's front (runner/codex-run-front.ts):
 *  Codex's on a codex run, Claude Code's on a claude-agent run, Grok Build's on a grok run, Muse Code's on a muse run, pi's on a
 *  pi run whose computer is a sandbox (runAttachCliOf). None of them is a pane: a run's `pane` takes ATTACH_CLIS alone. */
export const RUN_ATTACH_CLIS: readonly AttachCli[] = [CODEX_CLI, CLAUDE_CLI, PI_CLI, GROK_CLI, MUSE_CLI];
/** The harness whose runs take `cli`'s TUI as a client (RUN_ATTACH_CLIS), or undefined. */
export const runAttachHarnessOf = (cli: string): string | undefined => (cli === CODEX_CLI ? codexFacts.id : cli === CLAUDE_CLI ? CLAUDE_HARNESS : cli === PI_CLI || cli === GROK_CLI || cli === MUSE_CLI ? cli : undefined);
/** The CLI whose TUI a run takes as a client, or undefined: the one rule every place that decides it reads (the run's
 *  create, which lets such a run start blank; its runner's listening socket and hand-over; its spec's front; the attach
 *  route). A run of `harness`, on its revision's `body`, with its launch's `place`: Codex's on a codex run, Claude Code's
 *  on a claude-agent run, and pi's only on a pi run whose computer is a sandbox, as its claim resolves that computer (the
 *  revision's computer, else its place, else the launch's place: workspace/computer-for-claim.ts settingOf). pi is the
 *  default harness: a pi run on no computer, or on any other kind, takes no terminal and never waits for one. Nor does a
 *  run on a machine somebody else made (`existing`, its launch's existingComputer), whose files are not here. */
export function runAttachCliOf(harness: string | undefined, body: unknown, place: unknown, existing: boolean): AttachCli | undefined {
  if (existing) return undefined;
  const cli = RUN_ATTACH_CLIS.find((one) => harness !== undefined && runAttachHarnessOf(one) === harness);
  if (cli !== PI_CLI) return cli;
  const said = typeof body === "object" && body !== null ? settingOfDefinition(body as Definition)?.computer : undefined;
  const computer = said ?? (typeof place === "object" && place !== null ? computerOfPlace(place as PlaceView) : undefined);
  return computer?.kind === "sandbox" ? cli : undefined;
}

/** An older run can still be viewed after its CLI is retired, but cannot be started again. */
export function requireAttachCli(cli: string): AttachCli {
  const supported = ATTACH_CLIS.find((name) => name === cli);
  if (!supported) throw new Error("This pane kind is no longer supported. Start a regular run instead.");
  return supported;
}

/** Each CLI as a person says it, and the command on their machine that attaches to its pane. */
export const PANE_CLI_WORDS = {
  [CODEX_CLI]: { name: "Codex", command: `agentrun ${CODEX_CLI}`, where: "in Codex" },
} as const;
const wordsOf = (cli: unknown) => cli === CODEX_CLI ? PANE_CLI_WORDS[CODEX_CLI] : undefined;

/** Where a pane of `cli` takes its messages: the words a message sent another way is refused with. */
export const paneMessageRefusal = (cli: unknown): string => {
  const words = wordsOf(cli);
  if (!words) return "This pane kind is no longer supported. Stop the run and use a regular run instead.";
  return `A pane takes its messages ${words.where}: attach with \`${words.command} --run <run id>\`.`;
};

/** A live pane left by an older server may have no attach command. It can still be stopped. */
export const paneCliRefusal = (live: unknown, runId: string, asked: unknown): string => {
  const words = wordsOf(live);
  const stop = `agentrun runs stop ${runId}`;
  if (!words) return `This agent's live pane (run ${runId}) is no longer supported. Stop it first: \`${stop}\`.`;
  return `This agent's live pane is a ${words.name} session (run ${runId}): \`${words.command}\` joins it. To start a ${wordsOf(asked)?.name ?? "different"} pane instead, stop it first: \`${stop}\`.`;
};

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
