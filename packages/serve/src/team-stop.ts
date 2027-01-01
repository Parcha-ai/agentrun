// What ends a worker: its lead's `stop`, and a person's stop of its lead. Both come here, and so does the gate that holds
// a start which was on its way at that moment (runner.ts): its run ends before its first turn.
import { stopCommands } from "./workspace/command-watch.js";
import { runTeams } from "./env-switch.js";
import { momentOverStore } from "./store-view.js";
import { stop } from "./runs-over-store.js";
import { AUTO_PAUSED, offReason, WAKE_RESTS, wakeOf } from "./run-wakes.js";
import type { Store, TriggerRow } from "./store/index.js";
import { type Labels, workerOf, type WorkerStore } from "./team-proof.js";
import { startRowId, TEAM_STOPPED, teamGrant, teamOf, WORKER_LABEL, WORKERS_STOP_WITH_LEAD } from "./team.js";
import { isObject } from "./validate.js";
import { STARTED_BY } from "./wake-run.js";

/** The wakes of run `runId` put to rest, as a person's stop does (triggers.ts restWakes), from either process. One a
 *  person turns off or removes meanwhile keeps that word. */
async function restWakes(store: Store, agentId: string, runId: string, detail: string, now: number): Promise<void> {
  for (const row of await store.triggers.list(agentId)) {
    // One that failures turned off rests too, so a later message doesn't turn it on over the stop.
    const paused = offReason(row.disabled) === AUTO_PAUSED;
    if (!wakeOf(row.target) || (row.target as { run_id?: unknown }).run_id !== runId || (row.disabled !== null && !paused)) continue;
    await store.triggers.update(row.id, { enabled: false, nextAt: null, ...(paused ? { failuresInARow: 0 } : {}), disabled: { at: new Date(now).toISOString(), reason: WAKE_RESTS, detail } }, undefined, { ifDisabled: row.disabled });
    for (const firing of await store.triggers.pending(row.id)) if (firing.status === "due") await store.triggers.settle(row.id, firing.key, { status: "skipped", reason: detail });
  }
}

/** The rows of the team run `lead` leads: its starts and the messages on their way. */
export const teamRows = async (store: Pick<Store, "triggers">, lead: string): Promise<TriggerRow[]> => (await store.triggers.all(lead)).filter((row) => teamOf(row.target)?.lead === lead);

/** Worker `name` of run `lead` ended: what was to start it or to reach it is called off, its turn stopped as a person's
 *  stop does it (a command row), and its wakes put to rest. */
export async function endWorker(store: Store, lead: string, name: string, now: number, sealKey: Buffer | undefined, rows?: readonly TriggerRow[]): Promise<void> {
  const detail = "Its lead stopped it, or was stopped.";
  for (const row of rows ?? (await teamRows(store, lead))) {
    if (teamOf(row.target)!.name !== name) continue;
    // Keep the stop visible to the runner and to unarchive. A repeated stop carries the original reason forward.
    const off = !row.enabled && isObject(row.disabled) ? row.disabled : undefined;
    const before = off?.reason === TEAM_STOPPED ? off.before : off;
    const disabled = { at: new Date(now).toISOString(), reason: TEAM_STOPPED, detail, ...(before ? { before } : {}) };
    await store.triggers.update(row.id, { enabled: false, nextAt: null, disabled });
    for (const firing of await store.triggers.pending(row.id)) if (firing.status === "due") await store.triggers.settle(row.id, firing.key, { status: "skipped", reason: detail });
  }
  for (const run of await store.runs.list({ labels: { [STARTED_BY]: lead, [WORKER_LABEL]: name } })) {
    if (!(await workerOf(store, run.id, run.labels))) continue;
    await stopCommands(store, run.id, "stop");
    const stopTurn = async (): Promise<boolean> => {
      const moment = await momentOverStore(store, run.id, { origin: "", serverSecrets: () => [], sealKey });
      return moment !== undefined && !moment.terminal && (await stop(store, moment, { byTeam: true })).stopped;
    };
    await restWakes(store, run.agentId, run.id, detail, now);
    const stopped = await stopTurn();
    // Rested again: a turn that ended in between may have left a wake. Where the stop found no turn, that wake may have
    // opened one by now, and this stop is for it too (run-commands.ts endWoken).
    await restWakes(store, run.agentId, run.id, detail, now);
    if (!stopped) await stopTurn();
  }
}

/** A person stopped run `lead`: its workers end with it, and nothing starts after. `setBy`: the stop is sent again, and
 *  ends only what was asked for by then. */
export async function endTeam(store: Store, lead: string, now: number, sealKey: Buffer | undefined, setBy = Infinity): Promise<void> {
  if (!WORKERS_STOP_WITH_LEAD) return;
  const rows = (await teamRows(store, lead)).filter((row) => row.createdAt <= setBy);
  const names = new Set(rows.map((row) => teamOf(row.target)!.name));
  for (const name of names) await endWorker(store, lead, name, now, sealKey, rows);
}

/** The tools run `run` is granted on this server, `team` among them or not (team.ts teamGrant). */
export async function grantedWithTeam(store: WorkerStore, env: NodeJS.ProcessEnv, run: { readonly id: string; readonly agentId: string; readonly labels?: Labels }, granted: readonly string[]): Promise<readonly string[]> {
  const worker = runTeams(env) && (await workerOf(store, run.id, run.labels)) !== undefined;
  return teamGrant(granted, env, worker);
}

/** Whether run `runId`, about to take its first turn, is a worker whose start was called off while it was on its way.
 *  `labels`: the run's, as its claim read them, so that no other run costs a read here. */
export async function stoppedOnItsWay(store: WorkerStore, runId: string, labels: Labels): Promise<boolean> {
  const worker = await workerOf(store, runId, labels);
  return worker !== undefined && offReason((await store.triggers.get(startRowId(worker.lead, worker.name)))?.disabled) === TEAM_STOPPED;
}
