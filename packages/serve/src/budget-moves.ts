// A host's move of part of a run's unused allowance to its shared budget (PATCH /runs/{run_id} `move`), the run's cap
// unchanged. The request writes a command row; the run's runner judges it against what the allowance has spent and holds
// (adapter-loop.ts landMove), so the answer says how the row stands, and the same id sent again reads what became of it.
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { type BudgetMove, budgetMoveOf, limitsAfterRaisesOf } from "./run-limits.js";
import { raiseFollowUpId, type RunMoment } from "./run-view.js";
import { MOVE_BELOW_USED, MOVE_NO_ALLOWANCE, MOVE_NOT_RESUMED, MOVE_UNKNOWN_TO_RUNNER } from "./runner/budget-move-words.js";
import { sendCommand } from "./runner/commands.js";
import { refuseBudgetMovesWhileEarlierRunner, refuseTurnWhileEarlierRunner } from "./runner/presence.js";
import { type Command, CommandRaced, RunFinal, type Store } from "./store/store.js";
import { isObject, type Json } from "./validate.js";

/** The most moves a run takes, refused ones among them. */
export const MOVES_MAX = 200;
export const MOVE_ID_MAX = 200;
/** How many times a move is written when other commands of the run keep landing between its read and its write. */
const MOVE_TRIES = 3;

export type MoveState =
  | { readonly state: "pending" | "taken" }
  | { readonly state: "refused"; readonly reason: "below_used" | "no_allowance" | "run_ended" | "unsupported" | "not_resumed" };

function moveIssue(value: unknown): InputIssue | undefined {
  if (!isObject(value)) return { field: "move", reason: "wrong_type", message: "move is an object: { id, from, usd }" };
  const extra = Object.keys(value).find((name) => !["id", "from", "usd"].includes(name));
  if (extra !== undefined) return { field: `move.${extra}`, reason: "not_allowed", message: `A move keeps no field ${extra}: it goes from an allowance to other_usd.` };
  const { id, from, usd } = value as Json;
  if (typeof id !== "string" || id.trim() === "" || id.length > MOVE_ID_MAX) return { field: "move.id", reason: id === undefined ? "missing" : "invalid", message: `move.id is text of 1 to ${MOVE_ID_MAX} characters, one per move` };
  if (typeof from !== "string" || from === "") return { field: "move.from", reason: from === undefined ? "missing" : "invalid", message: "move.from names the provider whose allowance the amount leaves" };
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return { field: "move.usd", reason: usd === undefined ? "missing" : "invalid", message: "move.usd is a number of dollars above 0" };
  if (Number(usd.toFixed(6)) !== usd) return { field: "move.usd", reason: "invalid", message: "move.usd is a whole number of micro-dollars: at most 6 decimals" };
  return undefined;
}

/** How a move's row stands. A refusal in none of the runner's own words is the run's end's. */
function stateOf(row: Pick<Command, "takenAt" | "refused">): MoveState {
  if (row.refused === null) return { state: row.takenAt === null ? "pending" : "taken" };
  if (row.refused.startsWith(MOVE_BELOW_USED)) return { state: "refused", reason: "below_used" };
  if (row.refused === MOVE_NO_ALLOWANCE) return { state: "refused", reason: "no_allowance" };
  if (MOVE_UNKNOWN_TO_RUNNER.test(row.refused)) return { state: "refused", reason: "unsupported" };
  if (MOVE_NOT_RESUMED.test(row.refused)) return { state: "refused", reason: "not_resumed" };
  return { state: "refused", reason: "run_ended" };
}

/** Writes the move `body.move` once, or finds the row its id already has. `resumed`: the run stands paused at its cap and
 *  goes on if its runner takes the move, with the follow-up `messageId`, the one a raise of that pause names too. */
export async function moveBudget(store: Store, read: () => Promise<RunMoment>, body: Json): Promise<{ move: BudgetMove; stands: MoveState; resumed: boolean; messageId?: string }> {
  const beside = Object.keys(body).filter((name) => name !== "move");
  if (beside.length) throw invalid([{ field: "move", reason: "not_allowed", message: `A move is sent alone, without ${beside.join(", ")}.` }]);
  const issue = moveIssue(body.move);
  if (issue) throw invalid([issue]);
  const move = budgetMoveOf(body.move)!;
  for (let tries = 1; ; tries++) {
    const moment = await read();
    const commands = await store.commands(moment.id, 0);
    const answer = (row: Pick<Command, "takenAt" | "refused">) => {
      const stands = stateOf(row);
      const resumed = stands.state === "pending" && moment.paused;
      return { move, stands, resumed, ...(resumed && moment.pause !== undefined ? { messageId: raiseFollowUpId(moment.pause) } : {}) };
    };
    const moves = commands.filter((command) => command.kind === "move");
    const same = moves.find((command) => budgetMoveOf(command.body)?.id === move.id);
    if (same) {
      const was = budgetMoveOf(same.body)!;
      if (was.from !== move.from || was.usd !== move.usd) throw new ApiError("idempotency_mismatch", "This move id was sent before with another allowance or amount. Send a new move under a new id.");
      return answer(same);
    }
    const over = (): ApiError => new ApiError("not_continuable", "This run is over, or a stop of it is on its way: its budgets take no move.");
    const ending = commands.some((command) => (command.kind === "stop" || command.kind === "cancel") && command.takenAt === null && command.refused === null);
    if (moment.importedSource !== undefined || moment.cancelled || moment.terminal || ending) throw over();
    if (moment.kind !== "agentic" || moment.limits === undefined) {
      throw invalid([{ field: "move", reason: "not_allowed", message: "A move is taken by an agent's run started with budgets (limits)." }]);
    }
    if (moves.length >= MOVES_MAX) throw invalid([{ field: "move", reason: "not_allowed", message: `A run takes at most ${MOVES_MAX} moves.` }]);
    const has = limitsAfterRaisesOf(moment.limits, commands).allowances.find((one) => one.provider === move.from)?.usd;
    if (has === undefined) throw invalid([{ field: "move.from", reason: "not_an_option", message: `This run has no allowance for ${JSON.stringify(move.from)}.` }]);
    if (move.usd > has) throw invalid([{ field: "move.usd", reason: "invalid", message: `move.usd is more than the whole allowance of ${move.from}, $${has}.` }]);
    await refuseTurnWhileEarlierRunner(store.runners, moment);
    await refuseBudgetMovesWhileEarlierRunner(store.runners);
    const newest = (kind: string) => ({ kind, id: commands.findLast((command) => command.kind === kind)?.id ?? 0 });
    try {
      // Only while no other move and no stop landed since the read: one id has one row, and no move is written behind a stop.
      return answer(await sendCommand(store, moment.id, { kind: "move", body: { ...move } }, { after: [newest("move"), newest("stop"), newest("cancel")] }));
    } catch (error) {
      if (error instanceof RunFinal) throw over();
      if (!(error instanceof CommandRaced)) throw error;
      if (tries >= MOVE_TRIES) throw new ApiError("precondition_failed", "Other changes of this run kept landing while this move was written, so it was not: send it again.");
    }
  }
}
