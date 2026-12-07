// Why a run ended failed, as a class: kept on the failed end (EndData.cause), said on the runner's run_ended line
// (print.ts runLine `cause`) and served as the run's error's `details.reason` (store-view.ts errorOfRow). Each failure
// site names its class, or the class of the error it caught (failure-of.ts failureOf), never by reading the failure's words: the words
// go beside it (`said` on the line, the error's message), so a failed run's line tells which part failed without
// opening the run, and its words say how.

/** The classes, each a part of the run that failed:
 *  - `model_error`: the model's provider answered the run's request with an error (a refused key, a refusal, a 5xx);
 *  - `harness_error`: a CLI harness's turn ended on its own error (its words, as it gave them);
 *  - `harness_install`: the harness is not installed here, or is not the build it is pinned to;
 *  - `harness_signin`: the sign-in the run's harness needs was not there or would not read back;
 *  - `child_exit`: the run's own process exited (its code or signal) before its loop ended;
 *  - `refused`: the run was refused before or while it ran, in words that say why (a claim, an MCP pin, a host check);
 *  - `setup`: what the run needs before its harness starts failed (its launch, its computer, its spec);
 *  - `protocol`: the runner and the run's process could not go on talking (a record past the channel, a broken frame);
 *  - `platform`: the machine or the store, not the run (memory, a store that would not answer, a runner lost too often);
 *  - `limit`: the run passed a limit of its own (its cap, its output) and ended there;
 *  - `workflow_failed`: a workflow run failed at one of its own nodes (the reason its error already carried);
 *  - `internal`: any other failure: the words say what. */
export const FAILURE_CAUSES = ["model_error", "harness_error", "harness_install", "harness_signin", "child_exit", "refused", "setup", "protocol", "platform", "limit", "workflow_failed", "internal"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/** Whether `value` is one of the classes: a cause read back from a journal or across the channel is served or said only
 *  when it is. */
export const isFailureCause = (value: unknown): value is FailureCause => typeof value === "string" && (FAILURE_CAUSES as readonly string[]).includes(value);

/** The most of a failure's words a run_ended line says. */
export const SAID_MAX = 200;

/** The first line of a failed run's words, clipped to SAID_MAX characters, for its run_ended line; undefined when it has
 *  none. The caller cuts it of every secret it holds first. */
export function saidOf(words: string | null | undefined): string | undefined {
  const first = (words ?? "").split("\n").map((line) => line.trim()).find((line) => line.length > 0);
  if (!first) return undefined;
  return first.length > SAID_MAX ? `${first.slice(0, SAID_MAX - 1)}…` : first;
}

/** The loop codes of the loops that name no class of their own (LoopEnd's failed `error.code`), by the class they are. */
const LOOP_CODES: Readonly<Record<string, FailureCause>> = { "workflow-failed": "workflow_failed", pane_failed: "harness_error", pane_ended: "harness_error", sdk_failed: "harness_error" };

/** A failed loop end's class: the one it names, when it is one (a run's process may name any), else its code's. */
export function causeOfEnd(end: { readonly error: { readonly code: string; readonly cause?: unknown } }): FailureCause | undefined {
  return isFailureCause(end.error.cause) ? end.error.cause : LOOP_CODES[end.error.code];
}
