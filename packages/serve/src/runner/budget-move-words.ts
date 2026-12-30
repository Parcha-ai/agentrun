// The words a runner refuses a move of a run's budgets in (adapter-loop.ts), which the API reads back as its reason
// (budget-moves.ts), and the server's words a paused run goes on with once one is taken.

export const MOVE_BELOW_USED = "The move would leave the allowance below what it has spent and holds";
export const MOVE_NO_ALLOWANCE = "The run has no allowance to move this from.";
/** A runner of a build before moves: its loop's words, and the runner's own, for a kind of command it does not know. */
export const MOVE_UNKNOWN_TO_RUNNER = /\bno move command$|^no command is of kind /;
/** The runner's words (runner.ts resumeFailed) for a row that woke a parked run whose every resume failed. */
export const MOVE_NOT_RESUMED = /^the run could not go on after /;
export const MOVE_FOLLOW_UP = "The run's budget has room again; continue the task.";
