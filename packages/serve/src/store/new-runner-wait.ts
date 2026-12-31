// A run that waits for a runner of the server's build. While a runner of an earlier build is there, a run whose computer
// dials the server (dial-runners.ts) and that a start or a command makes claimable gets, in that same write, a backoff
// NEW_RUNNER_WAIT_MS ahead, and a settings row (NEW_RUNNER_PREFIX) that names that exact time. An earlier build's claim
// rule knows the backoff alone and leaves the run until it passes; this build's (store.ts claimableIn) reads the row too,
// and takes the run at once when it runs the same daemon. The time is written once: a second message keeps it, no process
// has to move it on, and it passes by itself when no new runner comes.
//
// A new run is `running` with no runner at epoch 0 while it waits, since a `queued` one has no backoff; its first claim
// reads it as from `queued` (store.ts #claimRuns). Only a run no claim holds waits, and never one whose claim ran out under
// its runner. The row counts only while the run still holds the time it names, so a retry's own backoff is never taken
// for it; that backoff, when it is ahead, is kept in the row (`after`) and still waited for. A claim removes the row; an
// earlier build's claim leaves it, and it is then of an epoch gone by. One wait is all a run gets before its next claim.
//
// A run already claimed waits the same way when its runner finds the server serves another daemon than its own
// (passOnToNewRunner, in that claim's release): its row names the daemon it can't use (`besides`), and a runner of any
// other takes the run at once, as any runner does once a stop or a cancel is there to end it. A runner passes a run on
// once for each daemon (PASSED_ON_PREFIX), so a run no other runner took in its wait ends in the words of its computer's
// refused start at the next claim.
import { DAEMON_VERSION } from "@parcha/agentrun-computer";
import type { Dialect } from "./dialect.js";
import type { StoreNow } from "./fence.js";
import { IDLE_PAUSED_WORDS } from "../idle-pause.js";
import type { SqliteValue, Tx } from "./sqlite/connection.js";
import { readableJson } from "./sqlite/run-launch.js";
import { RUNNER_STALE_MS } from "./store.js";

/** The settings row of a run that waits: `{ until, after, daemon, epoch }`, times on the deadlines' clock. */
export const NEW_RUNNER_PREFIX = "new_runner_wait:";
/** The longest a run waits for a runner of the server's build, from the first write that made it wait. */
export const NEW_RUNNER_WAIT_MS = 12 * 60_000;

/** The settings row of a run a claim passed on: the daemon versions it was passed on from, a JSON list. */
const PASSED_ON_PREFIX = "passed_on_from:";
export const passedOnKey = (runId: string): string => PASSED_ON_PREFIX + runId;
/** Whether a runner of this build passed run `runId` on already. */
export const wasPassedOn = async (settings: { get(key: string): Promise<unknown> }, runId: string): Promise<boolean> => {
  const from = await settings.get(passedOnKey(runId));
  return Array.isArray(from) && from.includes(DAEMON_VERSION);
};

/** `daemon`: the one daemon whose runners may take the run early; `besides`: the one whose may not. A row has one. */
type Mark = { until: number; after: number; daemon?: string; besides?: string; epoch: number; told?: true };
type Sql = { readonly sql: string; readonly params: readonly SqliteValue[] };

/** The run's `column` is the time its row names, a runner of this build may take it, and its own backoff has passed. */
export const newRunnerWait = (d: Dialect, n: StoreNow, column: "backoff_until" | "wake_at"): Sql => {
  const value = readableJson(d, "waits.value");
  return {
    sql: `EXISTS (SELECT 1 FROM settings waits WHERE waits.key = '${NEW_RUNNER_PREFIX}' || runs.id AND ${d.jsonNumber(value, ["until"])} = runs.${column}
      AND (${d.jsonText(value, ["daemon"])} = ? OR ${d.jsonText(value, ["besides"])} <> ? OR (${d.jsonText(value, ["besides"])} IS NOT NULL
        AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind IN ('stop', 'cancel')))) AND ${d.jsonNumber(value, ["after"])} <= ${n.sql})`,
    params: [DAEMON_VERSION, DAEMON_VERSION, ...n.params],
  };
};

/** The run waits for a runner of the server's build: its backoff is the time its row names. An earlier build's runner goes by
 *  that backoff alone, so a stop leaves it. */
export const waitsForNewRunner = (d: Dialect): string =>
  `EXISTS (SELECT 1 FROM settings waits WHERE waits.key = '${NEW_RUNNER_PREFIX}' || runs.id AND ${d.jsonNumber(readableJson(d, "waits.value"), ["until"])} = runs.backoff_until)`;

/** In the release `tx` that hands run `runId` back since the server serves another daemon than this build's: any runner of
 *  another daemon takes it at once, one of this daemon only once NEW_RUNNER_WAIT_MS passed. */
export async function passOnToNewRunner(tx: Tx, n: StoreNow, runId: string): Promise<void> {
  const run = await tx.get<{ epoch: number; at: number | string; passed: string | null }>(
    `SELECT epoch, ${n.sql} AS at, (SELECT value FROM settings WHERE key = ?) AS passed FROM runs WHERE id = ?`, ...n.params, passedOnKey(runId), runId);
  if (!run) return;
  const at = Number(run.at);
  const until = at + NEW_RUNNER_WAIT_MS;
  const from = new Set([...(run.passed === null ? [] : (JSON.parse(run.passed) as string[])), DAEMON_VERSION]);
  for (const [key, value] of [[NEW_RUNNER_PREFIX + runId, { until, after: 0, besides: DAEMON_VERSION, epoch: Number(run.epoch) } satisfies Mark], [passedOnKey(runId), [...from]]] as const) {
    await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", key, JSON.stringify(value), at);
  }
  await tx.run("UPDATE runs SET backoff_until = ? WHERE id = ?", until, runId);
}

/** Makes run `runId` wait for a runner of this build, in the write `tx` that starts it, sends it a command or wakes it
 *  (`wake`: its wake_at is written, now or the wait's end). Nothing for a run a claim holds, one whose claim ran out
 *  while it ran, a parked or reopened one whose kept computer is pinned to a runner still there (`pinned`: its computer is
 *  up there), a parked one the command does not answer (`answers` false; one paused idle takes any), and one whose computer
 *  does not dial.
 *  True when it waits. */
export async function waitForNewRunner(tx: Tx, n: StoreNow, runId: string, { wake = false, answers = true, pinned }: { wake?: boolean; answers?: boolean; pinned: Sql }): Promise<boolean> {
  const live = await tx.all<{ version: string | null }>(`SELECT version FROM runners WHERE seen_at >= ${n.sql} - ${tx.dialect.bigintParam}`, ...n.params, RUNNER_STALE_MS);
  if (live.length === 0) return false;
  const { runDials, runsDaemon } = await import("../dial-runners.js");
  if (live.every((row) => runsDaemon(row.version))) return false;
  const run = await tx.get<{ state: string; epoch: number; wake_at: number | string | null; backoff_until: number | string | null; at: number | string; free: number | boolean; stays: number | boolean; definition: string; launch: string | null; mark: string | null }>(
    `SELECT state, epoch, wake_at, backoff_until, ${n.sql} AS at, (runner IS NULL OR (state = 'parked' AND claimed_until < ${n.sql})) AS free, (${pinned.sql}${answers ? "" : " OR (state = 'parked' AND (summary IS NULL OR summary <> ?))"}) AS stays,
        (SELECT body FROM revisions WHERE revisions.id = runs.revision_id) AS definition, (SELECT body FROM run_launch WHERE run_launch.run_id = runs.id) AS launch,
        (SELECT value FROM settings WHERE key = '${NEW_RUNNER_PREFIX}' || runs.id) AS mark
      FROM runs WHERE id = ? AND state IN ('queued', 'running', 'parked') AND purged_at IS NULL`,
    ...n.params, ...n.params, ...pinned.params, ...(answers ? [] : [IDLE_PAUSED_WORDS]), runId,
  );
  if (!run || !run.free || run.stays || !runDials(JSON.parse(run.definition), run.launch === null ? null : JSON.parse(run.launch))) return false;
  const at = Number(run.at);
  const ahead = (value: number | string | null): number => (value !== null && Number(value) > at ? Number(value) : 0);
  const backoff = ahead(run.backoff_until);
  const mark = run.mark === null ? undefined : (JSON.parse(run.mark) as Mark);
  const marked = mark?.epoch === Number(run.epoch) ? mark : undefined;
  // Its wait is over and no runner took it yet: any may now, and what comes meanwhile does not make it wait again.
  if (marked && marked.until <= at) return false;
  if (marked && !wake && marked.until === backoff) return true;
  const until = marked ? marked.until : at + NEW_RUNNER_WAIT_MS;
  // A retry's own wait that lasts longer already keeps an earlier runner off, and is waited for whole.
  if (!wake && backoff > until) return false;
  if (!marked) {
    await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      NEW_RUNNER_PREFIX + runId, JSON.stringify({ until, after: wake ? 0 : backoff, daemon: DAEMON_VERSION, epoch: Number(run.epoch) } satisfies Mark), at);
  }
  await tx.run(wake ? "UPDATE runs SET wake_at = ? WHERE id = ?" : "UPDATE runs SET state = CASE WHEN state = 'queued' THEN 'running' ELSE state END, backoff_until = ? WHERE id = ?", until, runId);
  return true;
}

/** The runs whose whole wait passed with no runner of this build taking them, each answered once: any runner may take one
 *  since. The row of a run that ended, or that an earlier runner claimed since, goes. */
export async function newRunnerWaitsOver(tx: Tx, n: StoreNow): Promise<string[]> {
  const value = readableJson(tx.dialect, "waits.value");
  const rows = await tx.all<{ key: string; value: string; id: string | null; state: string | null; epoch: number | null }>(
    `SELECT waits.key AS key, waits.value AS value, runs.id AS id, runs.state AS state, runs.epoch AS epoch FROM settings waits LEFT JOIN runs ON waits.key = '${NEW_RUNNER_PREFIX}' || runs.id
      WHERE waits.key >= '${NEW_RUNNER_PREFIX}' AND waits.key < '${NEW_RUNNER_PREFIX.slice(0, -1)};' AND ${tx.dialect.jsonNumber(value, ["until"])} <= ${n.sql} ORDER BY waits.key`, ...n.params);
  const over: string[] = [];
  for (const row of rows) {
    const mark = JSON.parse(row.value) as Mark;
    const live = row.id !== null && (row.state === "running" || row.state === "parked");
    const kept = live && Number(row.epoch) === mark.epoch;
    if (kept && mark.told) continue;
    // Fenced on the value read, so two servers tell it once, and a wait begun meanwhile is left alone.
    const changed = kept
      ? await tx.runCounted("UPDATE settings SET value = ? WHERE key = ? AND value = ?", JSON.stringify({ ...mark, told: true }), row.key, row.value)
      : await tx.runCounted("DELETE FROM settings WHERE key = ? AND value = ?", row.key, row.value);
    if (changed > 0 && live && !mark.told) over.push(row.id!);
  }
  return over;
}
