// What ends a worker: its lead's `stop`, and a person's stop of its lead. Both come here, and so does the gate that holds
// a start which was on its way at that moment (runner.ts): its run ends before its first turn.
import { ApiError } from "./errors.js";
import { runTeams } from "./env-switch.js";
import { momentOverStore } from "./store-view.js";
import { NO_MESSAGE, stop } from "./runs-over-store.js";
import { AUTO_PAUSED, offReason, WAKE_RESTS, wakeOf } from "./run-wakes.js";
import { type Command, lastMessageId, type Store, type TriggerRow } from "./store/index.js";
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

/** A person's message, including a question answer or a message declining a call (runs-over-store.ts message).
 *  A standalone approval or raise keeps no writer on its command. */
function personWroteSince({ kind, body, createdAt, refused }: Command, pressedAt: number): boolean {
  if (createdAt <= pressedAt || refused !== null || !isObject(body) || typeof body.message_id !== "string") return false;
  if (body.origin !== undefined || body.feedback !== undefined || body.answers === false) return false;
  return kind === "steer" ? typeof body.text === "string" : kind === "deny" && body.by === "message";
}

/** Worker `name` of run `lead` ended: what was to start it or to reach it is called off, its turn stopped as a person's
 *  stop does it (a command row), and its wakes put to rest. */
export async function endWorker(store: Store, lead: string, name: string, now: number, sealKey: Buffer | undefined, rows?: readonly TriggerRow[], pressedAt?: number): Promise<void> {
  const detail = "Its lead stopped it, or was stopped.";
  const workers = async () => {
    const runs = [];
    for (const run of await store.runs.list({ labels: { [STARTED_BY]: lead, [WORKER_LABEL]: name } })) {
      if (await workerOf(store, run.id, run.labels)) runs.push(run);
    }
    return runs;
  };
  const stopTurn = async (id: string, held?: string): Promise<boolean> => {
    const moment = await momentOverStore(store, id, { origin: "", serverSecrets: () => [], sealKey });
    return moment !== undefined && !moment.terminal && (await stop(store, moment, { byTeam: true, lastMessageId: held })).stopped;
  };

  // Check every run under this name before stopping any. A newer message can be the team's or a wake's:
  // read again to tell whose it was, and hold the next write to that same read.
  const stoppedAt = new Map<string, string>();
  const stopAtPress = async (runs: readonly { id: string }[], press: number): Promise<boolean> => {
    let raced: ApiError | undefined;
    for (let tries = 0; ; tries++) {
      const pending = new Map<string, string>();
      for (const { id } of runs) {
        const commands = await store.commands(id, 0);
        if (commands.some((command) => personWroteSince(command, press))) return false;
        const held = lastMessageId(commands) ?? NO_MESSAGE;
        if (stoppedAt.get(id) !== held) pending.set(id, held);
      }
      // As in sendEnd, bound the number of tries. Even the last race may be a person's message.
      if (raced && tries >= 3) throw raced;
      try {
        for (const [id, held] of pending) {
          if (await stopTurn(id, held)) stoppedAt.set(id, held);
        }
        return true;
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== "precondition_failed" || error.extra.details?.reason !== "newer_message") throw error;
        raced = error;
      }
    }
  };
  if (pressedAt !== undefined && !(await stopAtPress(await workers(), pressedAt))) return;
  for (const row of rows ?? (await teamRows(store, lead))) {
    if (teamOf(row.target)!.name !== name) continue;
    // Keep the stop visible to the runner and to unarchive. A repeated stop carries the original reason forward.
    const off = !row.enabled && isObject(row.disabled) ? row.disabled : undefined;
    const before = off?.reason === TEAM_STOPPED ? off.before : off;
    const disabled = { at: new Date(now).toISOString(), reason: TEAM_STOPPED, detail, ...(before ? { before } : {}) };
    await store.triggers.update(row.id, { enabled: false, nextAt: null, disabled });
    for (const firing of await store.triggers.pending(row.id)) if (firing.status === "due") await store.triggers.settle(row.id, firing.key, { status: "skipped", reason: detail });
  }
  // Look again after disabling the start: it may have started a run on its way.
  const runs = await workers();
  for (const run of runs) {
    await restWakes(store, run.agentId, run.id, detail, now);
    const stopped = pressedAt === undefined && await stopTurn(run.id);
    // A turn that ended in between may have left a wake. Where the stop found no turn, a wake may have opened one.
    await restWakes(store, run.agentId, run.id, detail, now);
    if (pressedAt === undefined && !stopped) await stopTurn(run.id);
  }
  // A firing can reach a worker after a successful stop, before its message row or wake is off.
  if (pressedAt !== undefined) await stopAtPress(runs, pressedAt);
}

/** A stop of `lead` reaches workers requested by its first send (`setBy` on replay) and, at its computer,
 *  by the press. A worker a person has written to since the press goes on. */
export async function endTeam(store: Store, lead: string, now: number, sealKey: Buffer | undefined, setBy = Infinity, pressedAt?: number): Promise<void> {
  if (!WORKERS_STOP_WITH_LEAD) return;
  const cutoff = Math.min(setBy, pressedAt ?? Infinity);
  const rows = (await teamRows(store, lead)).filter((row) => row.createdAt <= cutoff);
  const names = new Set(rows.map((row) => teamOf(row.target)!.name));
  for (const name of names) await endWorker(store, lead, name, now, sealKey, rows, pressedAt);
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
