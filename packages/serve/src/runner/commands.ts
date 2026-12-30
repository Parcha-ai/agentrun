// Commands as rows (design: "Commands from the console are rows, not files or doors"). The server inserts one through
// sendCommand; a runner reads them with store.commands(run, after) and hands each to the run's loop. A command's
// taken_at is set once: by the loop's journal commit that applies it, or by the runner's refusal with a reason.
import { originOf } from "../timeline/index.js";
import { budgetMoveOf } from "../run-limits.js";
import type { Command } from "./loop-contract.js";
import type { CommandReceipt } from "../store/mutation-receipt.js";
import type { CommandWrite } from "../store/store.js";

/** stop and cancel both end the run, stopped: a cancel's end says it was cancelled, as main's cancel ends a run for good.
 *  browser_hand_back is a person's answer to the agent's browser hand-over (runner/hand-back.ts). computer_take_over and
 *  computer_hand_back are a person's turn with the run's desktop or phone (computer-commands.ts, runner/computer-journal.ts).
 *  computer_call is the computer call channel's: one protocol call on the run's computer (computer-channel.ts,
 *  runner/computer-channel.ts). computer_start and computer_release are the owner's, for a computer the run holds
 *  (computer-held.ts, runner/held-run.ts). pause and resume are a workflow run's (runs.ts pause). */
export const COMMAND_KINDS: ReadonlySet<string> = new Set(["stop", "cancel", "steer", "approve", "deny", "raise", "move", "browser_hand_back", "computer_take_over", "computer_hand_back", "computer_start", "computer_call", "computer_release", "pause", "resume"]);

export interface CommandInput {
  readonly kind: string;
  readonly body?: Record<string, unknown>;
}

/** The store's insert: refuses a run that is final (RunFinal) in the insert itself, so it never races the run's end. */
export interface CommandSink {
  command(runId: string, command: { kind: string; body: Record<string, unknown> }, options?: CommandWrite): Promise<Command & { readonly acknowledgement?: CommandReceipt["answer"] }>;
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
/** Whether `value` is the JSON text of an object (not an array, not null). */
const objectText = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
};

/** Why a command's body is wrong for its kind, or undefined when it is right. */
function bodyProblem(kind: string, body: Record<string, unknown>): string | undefined {
  switch (kind) {
    case "stop":
    case "cancel":
      // Sent under an Idempotency-Key, it carries that key's origin (`key`), so a retry finds it in the store.
      if (body.key !== undefined && !text(body.key)) return `a ${kind}'s key is text`;
      return body.reason === undefined || typeof body.reason === "string" ? undefined : `a ${kind}'s reason is text`;
    case "steer":
      if (!text(body.text)) return "a steer needs its text";
      // The person's own words beside a host's text (runs-over-store.ts message `said`): text when there.
      if (body.said !== undefined && !text(body.said)) return "a steer's said is text";
      // Learning keeps nothing of it (runs-over-store.ts message `learn`): false when there, and never beside said.
      if (body.learn !== undefined && (body.learn !== false || body.said !== undefined)) return "a steer's learn is false when there, never beside said";
      // A steer its host held no turn for never opens the run again at its end (runs-over-store.ts message `steerOnly`).
      if (body.reopens !== undefined && body.reopens !== false) return "a steer's reopens is false when there";
      // A trigger's message names who wrote it, as the Timeline shows it: never a person's.
      return body.origin === undefined || originOf(body.origin) !== undefined ? undefined : "a steer's origin is a message origin (a trigger's, or the server's)";
    case "approve":
    case "deny":
      if (!text(body.approval)) return `${kind === "approve" ? "an approve" : "a deny"} names its approval`;
      if (kind === "deny" && body.said !== undefined && !text(body.said)) return "a deny's said is text";
      if (kind === "deny" && body.learn !== undefined && (body.learn !== false || body.said !== undefined)) return "a deny's learn is false when there, never beside said";
      return body.note === undefined || typeof body.note === "string" ? undefined : `${kind === "approve" ? "an approve" : "a deny"}'s note is text`;
    case "raise":
      return typeof body.capUsd === "number" && Number.isFinite(body.capUsd) && body.capUsd > 0
        ? undefined
        : "a raise names its new cap in dollars (capUsd), above zero";
    case "move":
      return budgetMoveOf(body) ? undefined : "a move names its id, the allowance it leaves (from) and its dollars (usd), above zero";
    case "browser_hand_back":
      // The person's two answers: an expiry is the run's own, never a person's.
      if (!text(body.ask)) return "a browser hand-back names the hand-over it answers (ask)";
      return body.outcome === "done" || body.outcome === "cancelled" ? undefined : "a browser hand-back's outcome is done or cancelled";
    case "computer_take_over":
      return undefined;
    case "computer_hand_back":
      // The end of a take (its name), or the person's answer to the agent's ask (its id, and done or cancelled).
      if (text(body.take)) return undefined;
      if (!text(body.ask)) return "a computer hand-back names the take it ends (take) or the ask it answers (ask)";
      return body.outcome === "done" || body.outcome === "cancelled" ? undefined : "a computer hand-back's outcome is done or cancelled";
    case "computer_call":
      if (!text(body.method)) return "a computer call names its protocol method";
      // A call answers no park (answers: false), so a row written as its run parks never wakes it.
      if (body.answers !== false) return "a computer call answers no park (answers: false)";
      // Its params as one JSON text (computer-channel.ts callComputer), so a settle's jsonb never decodes what was typed.
      return body.params === undefined || objectText(body.params) ? undefined : "a computer call's params are a JSON object's text";
    case "computer_start":
    case "computer_release":
      // A held run's start or release (POST /runs/{id}/start, /computer/release): the run's runner takes it; it carries
      // nothing.
      return Object.keys(body).length === 0 ? undefined : `a ${kind} carries nothing`;
    case "pause":
    case "resume":
      // A workflow run's pause or resume (POST /runs/{id}/pause, /resume): the run's runner takes it by its kind alone. It
      // carries nothing but, sent under an Idempotency-Key, that key's origin (`key`), so a retry finds it in the store.
      return Object.keys(body).every((field) => field === "key") && (body.key === undefined || text(body.key)) ? undefined : `a ${kind} carries nothing but its request's key`;
    default:
      return undefined;
  }
}

/** Inserts a command row for a run, after checking its kind and body. Rejects RunFinal (from the store) when the run is
 *  final, and a TypeError for a kind or body no runner would take. */
export async function sendCommand(store: CommandSink, runId: string, input: CommandInput, options?: CommandWrite): Promise<Command & { readonly acknowledgement?: CommandReceipt["answer"] }> {
  if (!COMMAND_KINDS.has(input.kind)) {
    throw new TypeError(`a command's kind is one of ${[...COMMAND_KINDS].join(", ")}, not ${JSON.stringify(input.kind)}`);
  }
  const body = input.body ?? {};
  const problem = bodyProblem(input.kind, body);
  if (problem) throw new TypeError(problem);
  return store.command(runId, { kind: input.kind, body }, ...(options ? [options] : []));
}

/** The reason a command still untaken when its run ended is refused with: the store's own words (the write that makes a
 *  run final refuses such rows itself). */
export { endedReason, refusedByEnd } from "../store/store.js";
