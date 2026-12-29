import { invalid } from "./errors.js";
import { hostCapIssues, hostCapOf } from "./host-cap.js";
import { ceilingIssues, limitsAfterRaisesOf, limitsBody, raisedLimits, type KnownProviders, type RunLimits } from "./run-limits.js";
import type { RunMoment, State, Status } from "./run-view.js";
import { sendCommand } from "./runner/commands.js";
import { refuseLoginTurnWhileEarlierRunner } from "./runner/presence.js";
import type { MutationKey, MutationResult } from "./store/mutation-receipt.js";
import { CommandRaced, RunFinal, TurnConflict, type Store } from "./store/store.js";
import { UsageCutUnavailable } from "./store/usage-snapshots.js";
import { staleTurn, turnBudget, usageUnavailable, TURN_GUARD_MICROS } from "./turn-budget.js";
import { checkTurnAmount, splitCap } from "./turn-limits.js";
import type { Json } from "./validate.js";

const issue = (field: string, message: string) => invalid([{ field, reason: "invalid", message }]);

/** Only called for a fresh, keyed request. Compare the newest raise again in
 * the command transaction so that competing increases cannot lower a budget. */
export async function raiseTurn(store: Store, runId: string, body: Json, key: MutationKey,
  needRun: (id: string) => Promise<RunMoment>, known: KnownProviders,
  status: (id: string) => Promise<{ status: Status; state: State }>): Promise<MutationResult["answer"]> {
  const turn = body.expected_turn_id;
  if (typeof turn !== "string" || !turn.trim()) throw issue("expected_turn_id", "Name the current turn.");
  const micros = body.max_cost_micros;
  if (micros !== undefined && (body.max_cost_usd !== undefined || typeof micros !== "number" || !Number.isSafeInteger(micros) || micros <= 0)) {
    throw issue("max_cost_micros", "Send one amount in positive whole micros or in dollars.");
  }
  if (typeof micros === "number" && micros > TURN_GUARD_MICROS) throw issue("max_cost_micros", "The explicit cap cannot exceed 1000000000 micros.");
  const row = await store.runs.get(runId);
  if (!row) throw staleTurn();
  const commands = await store.commands(runId, 0);
  const last = commands.findLast(c => c.kind === "raise");
  const moment = await needRun(runId);
  if (moment.cancelled || moment.terminal || moment.importedSource) throw staleTurn();
  if (moment.maxCostUsd === undefined) throw issue("max_cost_micros", "This run has no explicit cap to raise.");
  const revision = await store.agents.revision(row.revisionId);
  if (!revision) throw usageUnavailable();
  const maximum = (revision.body as { maxCostUsd?: number }).maxCostUsd;
  const amount = typeof micros === "number" ? micros / 1e6 : body.max_cost_usd;
  if (amount !== undefined && typeof amount !== "number") throw issue("max_cost_usd", "Send a number.");
  checkTurnAmount(amount, "max_cost_usd", maximum);
  let capUsd = amount;
  let limits: RunLimits | undefined;
  if (moment.limits && body.limits !== undefined) {
    const raised = raisedLimits(limitsAfterRaisesOf(moment.limits, commands), { limits: body.limits, max_cost_usd: amount }, known);
    if ("issues" in raised) throw invalid(raised.issues);
    limits = raised.limits;
    capUsd = splitCap(limits);
    checkTurnAmount(capUsd, "limits", maximum);
  } else if (moment.limits || body.limits !== undefined) {
    throw issue("limits", "Raise the same kind of budget that the run started with.");
  }
  const previous = (last?.body as { capUsd?: number } | undefined)?.capUsd ?? moment.maxCostUsd;
  if (capUsd === undefined || !(capUsd > previous)) throw issue("max_cost_micros", "Name a higher explicit cap.");
  const errors = [...ceilingIssues(body, capUsd), ...hostCapIssues(body.host_cap, capUsd, moment.limits)];
  if (errors.length) throw invalid(errors);
  const ceilingUsd = typeof body.ceiling_usd === "number" ? body.ceiling_usd : undefined;
  checkTurnAmount(ceilingUsd, "ceiling_usd", maximum);
  const hostCap = hostCapOf(body.host_cap);
  await refuseLoginTurnWhileEarlierRunner(store.runners, moment.modelLogin);
  const view = moment.paused ? { status: "queued", state: "working" } : await status(runId);
  try {
    const result = await sendCommand(store, runId, { kind: "raise", body: { capUsd, ...(limits && { limits: limitsBody(limits) }), ceilingUsd, ...(hostCap && { host_cap: hostCap }) } }, {
      after: { kind: "raise", id: last?.id ?? 0 },
      turnRaise: {
        key, expectedTurnId: turn, epoch: row.epoch, state: row.state,
        acknowledge(cut) {
          return { status: 200, body: {
            run_id: runId, ...turnBudget(cut, capUsd, limits ?? moment.limits), resumed: moment.paused,
            ...view,
          } };
        },
      },
    });
    if (!result.acknowledgement) throw usageUnavailable();
    return result.acknowledgement;
  } catch (error) {
    if (error instanceof UsageCutUnavailable) throw usageUnavailable();
    if (error instanceof TurnConflict || error instanceof CommandRaced || error instanceof RunFinal) throw staleTurn();
    throw error;
  }
}
