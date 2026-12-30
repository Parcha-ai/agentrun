import { GIVEN_END } from "../existing-computer-words.js";
import { MODEL_LOGIN_STOPS } from "../model-access.js";
import { PERSON_STOP } from "./run-life.js";

/** SQL projections of a person's stop. Each caller keeps its own joins and outer filters.
 *  Only cost repair gives a missing revision a kind. Only listing needs the inverse test
 *  to preserve SQL's unknown result for that revision. */
const { state, outcome, kind } = PERSON_STOP;
const stoppedTurn = `state = '${state}' AND outcome = '${outcome}'`;
const agenticRevision = `EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = '${kind}')`;

/** Learning proposals can have no child run yet. Keep NULL out of the exclusion set. */
export const NOT_A_LEARNING_RUN = "id NOT IN (SELECT learning_run_id FROM learning_proposals WHERE learning_run_id IS NOT NULL)";

/** Compare the shadow prefix exactly. SQLite's LIKE folds case. */
export const NOT_A_SHADOW_RUN = "substr(runs.id, 1, 6) <> 'audit.'";

// The active scope already excludes imports. The learning and shadow guards belong
// inside the stopped arm, so a queued shadow still appears in this scope.
export const activeRun = `(state IN ('queued', 'running', 'parked') OR (${stoppedTurn} AND ${NOT_A_LEARNING_RUN} AND ${NOT_A_SHADOW_RUN} AND ${agenticRevision}))`;

// Counts join revisions and exclude shadows and learning runs from both counts.
// An imported queued run still contributes to the live count.
export const liveRun = `runs.state IN ('queued', 'running', 'parked')
               OR (runs.state = '${state}' AND runs.outcome = '${outcome}' AND runs.imported_from IS NULL AND revisions.kind = '${kind}')`;

// Cost repair excludes imports in COST_UNKNOWN. Its NOT must keep legacy rows
// whose outcome is NULL, so make the equality false for those rows.
export const costAgentic = `COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), '${kind}') = '${kind}'`;
export const costPersonStop = `state = '${state}' AND COALESCE(outcome, '') = '${outcome}' AND ${costAgentic}`;

/** A person's stop of an agentic run that still stands (it reads input_required and idle): the row a cancel ends. A purged
 *  run keeps its state and outcome, and is no run to end. */
export const idleStoppedTurn = `${stoppedTurn} AND imported_from IS NULL AND purged_at IS NULL AND ${agenticRevision}`;

/** Reopening checks the launch harness, even before a proposal links the learning run.
 *  The caller supplies its dialect's JSON expression for the harness. `orFailed`: the failed ends a message opens too
 *  (machineFailed). */
export const reopenableRun = (harness: string, orFailed = ""): string => `(state = 'ended' OR (${stoppedTurn})${orFailed}) AND ${openableRun(harness)}`;

/** reopenableRun but for the run's state: for a read that asks before the end wrote it (run-patch.ts opensAfterStop). */
export const openableRun = (harness: string): string => `imported_from IS NULL AND purged_at IS NULL
  AND ${agenticRevision}
  AND NOT EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND ${harness} = 'learning')`;

/** A run that failed since the machine it was given could not be had or was lost: nothing is wrong with the run. */
export const machineFailed = `(state = 'failed' AND substr(summary, 1, ${GIVEN_END.length}) = '${GIVEN_END}')`;

/** A turn a follow-up may name (follow_up_after): one that completed, or one the run's model login stopped, whose end's
 *  summary starts with the login's code. Never a person's stop. */
export const followableTurn = `(state = 'ended' OR (${stoppedTurn} AND (${MODEL_LOGIN_STOPS.map((code) => `substr(summary, 1, ${code.length + 2}) = '${code}: '`).join(" OR ")})))`;

/** A missing outcome settles as cancelled. A missing revision alone leaves the
 *  status to the listing builder, like a local agentic turn stopped by a person. */
export const settledListStatus = `CASE
    WHEN state = 'ended' THEN 'completed'
    WHEN state = 'failed' THEN 'failed'
    WHEN state = '${state}' AND (outcome IS NULL OR outcome <> '${outcome}' OR imported_from IS NOT NULL
      OR (SELECT kind FROM revisions WHERE revisions.id = runs.revision_id) <> '${kind}') THEN 'cancelled'
    ELSE NULL END`;
