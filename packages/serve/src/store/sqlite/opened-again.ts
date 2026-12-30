// Which of an agent's ended runs a message opened again after an end (Runs.openedAgain), from its claims and commands
// alone: never its journal, which holds everything the run did.
import type { Dialect } from "../dialect.js";
import type { SqliteExecutor } from "./connection.js";
import { readableJson } from "./run-launch.js";

/** A claim (`later`) of `runs.id` that took the run up again after the claim before it (`ended`) ended it. A reopen leaves
 *  the run running with no runner, and an end moves the epoch one past its claim's, so the two are two apart. A claim that
 *  handed the run back while it ran says why (`cut`), and one given back before its loop started wrote nothing to the
 *  journal. A park is taken from 'parked'. */
const TAKEN_UP_AGAIN = `run_attempts later JOIN run_attempts ended ON ended.run_id = later.run_id AND ended.epoch = later.epoch - 2
  WHERE later.run_id = runs.id AND later.from_state = 'running' AND ended.cut IS NULL AND later.journal_from > ended.journal_from`;

/** The ids of agent `agentId`'s ended runs that were taken up again more often than grades opened them (a grade's command
 *  carries `feedback`: runner/feedback-round.ts): a person's message, a trigger's or the run's own wake opened the rest.
 *  `where`: which of its runs. */
export async function readOpenedAgain(executor: Pick<SqliteExecutor, "all"> & { readonly dialect: Dialect }, agentId: string, where: string): Promise<string[]> {
  const feedback = executor.dialect.jsonText(readableJson(executor.dialect, "commands.body"), ["feedback"]);
  const rows = await executor.all<{ id: string }>(
    `SELECT id FROM runs WHERE agent_id = ? AND state = 'ended' AND ${where}
      AND EXISTS (SELECT 1 FROM ${TAKEN_UP_AGAIN})
      AND (SELECT count(*) FROM ${TAKEN_UP_AGAIN}) > (SELECT count(*) FROM commands WHERE commands.run_id = runs.id AND commands.kind = 'steer' AND ${feedback} IS NOT NULL)`,
    agentId,
  );
  return rows.map((row) => row.id);
}
