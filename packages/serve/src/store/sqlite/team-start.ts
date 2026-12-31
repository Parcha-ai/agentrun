// Worker starts as both stores read them, including in the transaction that resumes a worker.
import { STARTED_BY, startRowId, TEAM_STOPPED, WORKER_LABEL } from "../../team-start.js";
import type { Dialect } from "../dialect.js";
import type { SqliteExecutor } from "./connection.js";
import { readableJson } from "./run-launch.js";

export function teamStarts(d: Dialect) {
  // A run with no workspace of its own is its agent's (Runs.workspace).
  const workspaceOf = (run: string) => `COALESCE(${run}.workspace, (SELECT agents.workspace FROM agents WHERE agents.id = ${run}.agent_id), '')`;
  // The runs (w) that a lead's (l) start rows (t) started in its workspace: what proves a worker (team-proof.ts workerOf).
  // Only parse team targets. A target holds what an agent wrote, and an unrelated one must fail no list.
  const inTeam = (path: string[]) => `CASE WHEN t.target LIKE '%"team"%' THEN ${d.jsonText(readableJson(d, "t.target"), path)} END`;
  const startLead = inTeam(["team", "lead"]);
  const startedRuns = `FROM triggers t JOIN trigger_firings f ON f.trigger_id = t.id JOIN run_origins o ON o.key = f.key JOIN runs w ON w.id = o.run_id JOIN runs l ON l.id = ${startLead}
    WHERE ${inTeam(["kind"])} = 'start_run' AND w.purged_at IS NULL AND ${workspaceOf("w")} = ${workspaceOf("l")}`;
  return { startLead, startName: inTeam(["team", "name"]), startedRuns };
}

/** Only a person's message that can open a turn. A firing, grading feedback and a steer confined to the current turn cannot. */
export function personSteer(kind: string, body: unknown): boolean {
  const message = body as { text?: unknown; origin?: unknown; feedback?: unknown; reopens?: unknown } | null;
  return kind === "steer" && typeof message?.text === "string" && message.origin === undefined && message.feedback === undefined && message.reopens !== false;
}

/** Undo only the team stop on the start that made this run. The start has fired, so it stays off and is never scheduled
 *  again. Compare the exact disabled value as triggers.update does with ifDisabled, preserving a later stop or edit. */
export async function restoreWorkerStart(tx: Pick<SqliteExecutor, "get" | "run">, d: Dialect, runId: string, now: number): Promise<void> {
  const labels = (await tx.get<{ labels: string | null }>("SELECT labels FROM runs WHERE id = ?", runId))?.labels;
  if (!labels) return;
  const { [STARTED_BY]: lead, [WORKER_LABEL]: name } = JSON.parse(labels) as Record<string, string>;
  if (lead === undefined || name === undefined) return;
  const id = startRowId(lead, name);
  const { startName, startedRuns } = teamStarts(d);
  const row = await tx.get<{ disabled: string }>(`SELECT t.disabled ${startedRuns}
    AND t.id = ? AND w.id = ? AND l.id = ? AND ${startName} = ? AND t.disabled IS NOT NULL`, id, runId, lead, name);
  if (!row) return;
  const disabled = JSON.parse(row.disabled);
  if (disabled.reason !== TEAM_STOPPED) return;
  await tx.run("UPDATE triggers SET disabled = ?, updated_at = ? WHERE id = ? AND disabled = ?", JSON.stringify(disabled.before) ?? null, now, id, row.disabled);
}
