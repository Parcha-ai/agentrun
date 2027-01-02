// A run's `wake` (runwake/1): the next wake a completed run set on itself, so a reader tells a run that sleeps from one
// that is done; and its `wake_missed`: its newest wake's time came and no turn did, its wait for a pull request ended
// with no news, or its agent was archived while it slept; and `wake_held`: its turn was interrupted or broke off, and
// no wake of its own opens it until a person writes. All read from the triggers at each
// answer, never kept with the run's view or its listing: a wake is set, removed or spent with no change of the run.
import { originOf } from "./timeline/index.js";
import type { Json } from "./validate.js";
import type { RunCut } from "./run-cut.js";
import { redacted } from "./key-refusal.js";
import { AGENT_ARCHIVED, lastOf, OFF_BY_PERSON, offReason, REMOVED_BY_PERSON, RUN_STOPPED, WAKE_AGENT_ARCHIVED, WAKE_ARCHIVED, WAKE_CANCELLED, WAKE_KEPT_TOO_LONG, WAKE_MOVED, WAKE_REMOVED, WAKE_TURNED_OFF, WAKE_UNHEARD, WAKE_WORDS, wakeEndedAt, wakeOf, WAKES_SPENT_KEPT, wakeToldWith, WAKE_WAITS_OVER } from "./run-wakes.js";
import { hostKeptUntil, WAKE_UNDELIVERED, wakeEnds } from "./run-wakes-host.js";
import type { Store } from "./store/index.js";
import { type FiringRow, TOLD_AT_NEXT_OPENING, type TriggerRow } from "./store/store.js";
import { lostEnds, teamWakeId } from "./team-workers.js";
import { connectionOf } from "./wake-connection.js";
import { type WatchedPull, watchedPull } from "./wake-pull-request.js";

export type NextWake = { trigger_id: string; why: string; /** When it comes; null for one that waits on an event. */ at: string | null; /** Every pull request its live wakes wait for, the next one's or not. */ pull_requests?: WatchedPull[] };
/** `at`: when the wake was due, or, for one its agent's archive turned off that had no one time, that archive. `reason`: why it did not wake the run, as its firing keeps it: a sentence, or its host's code. */
export type MissedWake = { at: string; reason: string; /** The workers whose news no turn heard since the last message. */ workers?: string[] };
/** What a wake's reason reads as while this server can't read back what to cut from it. */
const WHY_WITHHELD = "Its reason is withheld: this server can't read now what has to be cut from it.";

/** What `wake_missed` says where the launch hook did not take the wake's message (trigger-launch-hook.ts HookFailed), in
 *  place of that failure, which the firing keeps: of a worker's end, of other news of the team, of a run's own wake. */
const UNTOLD_END = "A worker has finished, but this run could not be told. Open the worker to see its result, or send this run a message.";
const UNTOLD_NEWS = "A worker has news, but this run could not be told. Open the worker, or send this run a message.";
const UNTOLD_OWN = "This run was due to wake up, but it could not be started. Send it a message to go on.";
const HOOK_FAILED = "hook_failed (";

/** The reason of a wake of run `runId` as any read shows it: cut as everything served of that run is, or withheld while
 *  what to cut can't be read back. Never a refusal: one wake that can't be read hides no other. */
export async function shownReason(reason: string, runId: string, cut: ((runId: string) => Promise<RunCut>) | undefined): Promise<string> {
  const read = await cut?.(runId).catch(() => "unreadable" as const);
  return read === undefined || read === "unreadable" ? WHY_WITHHELD : redacted(reason, read.values);
}

type WakesRead = Pick<Store, "triggers" | "commands" | "runs">;
type Shown = { readonly run_id?: unknown; readonly agent_id?: unknown; readonly status?: unknown; readonly archived_at?: unknown; readonly pending?: unknown };
/** Whether the turn `run` waits after was interrupted: it is not known to have broken off by itself, nor to want a model key or login, nor paused by its host. */
export function interrupted({ status, pending }: Pick<Shown, "status" | "pending">): boolean {
  const wait = pending as { kind?: unknown; reason?: unknown; broke_off?: unknown; pause?: unknown } | null | undefined;
  return status === "input_required" && wait?.kind === "stopped" && wait.reason === undefined && wait.broke_off === undefined && wait.pause === undefined;
}
/** Whether the turn `run` waits after broke off by itself, as its pending card says. */
const brokeOff = ({ status, pending }: Pick<Shown, "status" | "pending">): boolean =>
  status === "input_required" && (pending as { broke_off?: unknown } | null | undefined)?.broke_off === true;
/** Whether a wake of `run`'s own that doesn't open it is held back: its turn was interrupted, or broke off. */
export const holdsWakes = (run: Pick<Shown, "status" | "pending">): boolean => interrupted(run) || brokeOff(run);
/** Whether the wake `row` has a time or an event to come, or one that came and is not told yet (`due`). */
export const stands = (row: TriggerRow, due: boolean): boolean => row.disabled === null && (due || (row.enabled && lastOf(wakeOf(row.target)!) > Date.now()));
const runOf = (row: TriggerRow) => (row.target as { run_id: string }).run_id;
const over = new Set<unknown>(["completed", "failed", "input_required"]);
/** `wake` and `wake_missed` of each of `runs` that is completed and has them, by run id (`wake_missed` of one whose turn
 *  broke off too). Of an archived run, only the wake
 *  that its agent's archive turned off, and only where nobody archived the run itself. `wake` is said of a
 *  failed or broken-off end too, where that wake opens it; `wake_held` of an interrupted or broken-off one, where none does.
 *  `hooked`: this server asks a launch hook's host of a wake, so a run its host or its spent key stopped, and that is not
 *  held, has its own as a completed one. */
export async function runWakesOf(store: WakesRead, runs: readonly Json[], cut: (runId: string) => Promise<RunCut>, hooked = false): Promise<Map<string, WakesShown>> {
  const asleep = new Map((runs as readonly Shown[]).filter((run) => over.has(run.status)).map((run) => [String(run.run_id), String(run.agent_id)]));
  const shelved = new Set((runs as readonly Shown[]).filter((run) => run.archived_at).map((run) => String(run.run_id)));
  if (asleep.size === 0) return new Map();
  const agents = [...new Set(asleep.values())];
  const wakes = (agents.length === 1 ? await store.triggers.list(agents[0]!) : await store.triggers.ofAgents(agents))
    .filter((row) => wakeOf(row.target) && !wakeOf(row.target)!.goal && asleep.has(runOf(row)) && (!shelved.has(runOf(row)) || agentArchived(row)));
  // A run reads as archived with its agent: whether a person archived the run itself is on its row alone.
  const itself = new Set<string>();
  await Promise.all([...new Set(wakes.map(runOf))].filter((id) => shelved.has(id)).map(async (id) => {
    if ((await store.runs.get(id))?.archivedAt != null) itself.add(id);
  }));
  if (wakes.length === 0) return new Map();
  return shownWakes(store, wakes.filter((row) => !itself.has(runOf(row))), runs, await dueWakes(store), cut, hooked);
}

// Still to come too: one a launch hook's host took and has not brought to the run yet.
async function dueWakes(store: Pick<Store, "triggers">) {
  const [pending, atHost] = await Promise.all([store.triggers.pending(), store.triggers.wakesAtHost()]);
  return [...pending.filter((firing) => firing.status === "due"), ...atHost];
}

/** Group the wakes once across all batches of a needs_person page. Check each run independently so an
 *  unreadable firing or command history leaves the other runs readable. */
export async function pageWakes(store: WakesRead, cut: (id: string) => Promise<RunCut>, hooked = false) {
  const byRun = new Map<string, TriggerRow[]>();
  for (const row of await store.triggers.all('"wake"')) {
    const wake = wakeOf(row.target);
    if (!wake || wake.goal) continue;
    const id = runOf(row);
    if (!byRun.has(id)) byRun.set(id, []);
    byRun.get(id)!.push(row);
  }
  const due = new Map<string, FiringRow[]>();
  if (byRun.size) for (const firing of await dueWakes(store)) {
    if (!due.has(firing.triggerId)) due.set(firing.triggerId, []);
    due.get(firing.triggerId)!.push(firing);
  }
  return async (run: Shown) => {
    const id = String(run.run_id);
    const rows = byRun.get(id);
    if (!rows || !over.has(run.status)) return;
    const waiting = rows.flatMap((row) => due.get(row.id) ?? []);
    return (await shownWakes(store, rows, [run], waiting, cut, hooked)).get(id);
  };
}

async function shownWakes(store: WakesRead, wakes: TriggerRow[], runs: readonly Shown[], due: FiringRow[], cut: (id: string) => Promise<RunCut>, hooked: boolean) {
  const completed = new Set(runs.filter((run) => run.status === "completed").map((run) => String(run.run_id)));
  const comes = toCome(due);
  const waits = hooked ? [...new Set(runs.filter((run) => run.status === "input_required").map((run) => String(run.run_id)))].filter((id) => wakes.some((row) => runOf(row) === id)) : [];
  // One held for its person is not its host's to say, whatever stop its host sent since.
  const hostStopped = new Set<string>();
  await Promise.all(waits.map(async (id) => void ((await store.triggers.hostSays(id)) && ((await store.triggers.heldBack(id)) ? hostStopped : completed).add(id))));
  const open = await Promise.all(wakes.map(async (row) => completed.has(runOf(row)) || (comes(row) && await store.triggers.opensEnd(row.id, runOf(row)))));
  const rows = wakes.filter((_, i) => open[i]);
  const cutShort = new Set(runs.filter(holdsWakes).map((run) => String(run.run_id)));
  const waiting = new Set(due.map((firing) => firing.triggerId));
  const held = new Set(wakes.filter((row, i) => !open[i] && cutShort.has(runOf(row)) && stands(row, waiting.has(row.id))).map(runOf));
  // A wake dropped while its run was held was missed too.
  const ran = new Set([...completed, ...hostStopped, ...runs.filter(brokeOff).map((run) => String(run.run_id))]);
  const [next, missed] = await Promise.all([nextWakes(rows.filter((row) => row.disabled === null), due, cut), missedWakes(store, wakes, due, cut, ran)]);
  return new Map([...new Set([...next.keys(), ...missed.keys(), ...held])].map((id) => [id, { ...(next.has(id) ? { wake: next.get(id)! } : {}), ...(missed.has(id) ? { wake_missed: missed.get(id)! } : {}), ...(held.has(id) ? { wake_held: true as const } : {}) }]));
}

export type WakesShown = { wake?: NextWake; wake_missed?: MissedWake; wake_held?: true };
/** What the ended run `run` shows of its wakes, no reason among it (runWakesOf). */
export const wakesOfRun = async (store: WakesRead, run: { readonly run_id: string; readonly agent_id: string; readonly status: string }): Promise<WakesShown | undefined> =>
  (await runWakesOf(store, [run], () => Promise.reject(new Error("no reason is read")))).get(run.run_id);

/** The next of the wakes `rows` of each run: the soonest by time, else one that waits on an event. One whose time has come
 *  and that has not reached the run yet counts, at that time, or at its next try's while that is ahead: its events are
 *  still gathered, or its host keeps it. The last day of a wake on a connection is no time it comes at. */
async function nextWakes(rows: readonly TriggerRow[], waiting: readonly FiringRow[], cut: (runId: string) => Promise<RunCut>): Promise<Map<string, NextWake>> {
  const next = new Map<string, NextWake>();
  const now = Date.now();
  const due = new Map<string, number>();
  for (const firing of waiting) {
    const at = firing.status === "due" && firing.retryAt !== null && firing.retryAt > now ? firing.retryAt : firing.nominalAt;
    due.set(firing.triggerId, Math.min(due.get(firing.triggerId) ?? Infinity, at));
  }
  const soonest = new Map<string, { id: string; why: string; at: number }>();
  const pulls = new Map<string, WatchedPull[]>();
  for (const row of rows) {
    if (!stands(row, due.has(row.id))) continue;
    const at = due.get(row.id) ?? (connectionOf(row.source) ? null : row.nextAt) ?? Infinity;
    const runId = (row.target as { run_id: string }).run_id;
    const pull = row.enabled ? watchedPull((row.source as { pull_request?: unknown }).pull_request) : undefined;
    if (pull) pulls.set(runId, [...(pulls.get(runId) ?? []), pull]);
    if (!soonest.has(runId) || at < soonest.get(runId)!.at) soonest.set(runId, { id: row.id, why: wakeOf(row.target)!.reason, at });
  }
  for (const [runId, { id, why, at }] of soonest) {
    next.set(runId, { trigger_id: id, why: await shownReason(why, runId, cut), at: at === Infinity ? null : new Date(at).toISOString(), ...(pulls.has(runId) ? { pull_requests: pulls.get(runId)! } : {}) });
  }
  return next;
}

/** What a person did to a wake: one ended so is not missed. */
const BY_PERSON: ReadonlySet<unknown> = new Set([WAKE_REMOVED, WAKE_TURNED_OFF, RUN_STOPPED, WAKE_CANCELLED, WAKE_ARCHIVED]);
const TOLD_WITH = wakeToldWith("").slice(0, -1);
export const endedByPerson = (row: TriggerRow): boolean => {
  const why = offReason(row.disabled);
  return why === REMOVED_BY_PERSON || why === OFF_BY_PERSON || BY_PERSON.has((row.disabled as { detail?: unknown } | null)?.detail);
};
/** Whether `firing` says nothing of its own: a person ended it, another firing told it or was fired in its place, it is told
 *  at the run's next opening, or it is no news any more. */
const elsewhere = ({ status, reason }: FiringRow): boolean =>
  status === "missed" || status === "ignored" || (status === "skipped" && (BY_PERSON.has(reason) || reason === WAKE_UNDELIVERED || reason === TOLD_AT_NEXT_OPENING || reason === WAKE_MOVED || reason === WAKE_WAITS_OVER || (reason?.startsWith(TOLD_WITH) ?? false)));

/** The ended wakes of a run whose firings are read for the one it missed, the newest to end: as many as
 *  a run keeps once it sets another. */
const ENDED_READ = WAKES_SPENT_KEPT;
/** Whether a wake is still to come, those that came due and are not told yet (`waiting`) among them. */
function toCome(waiting: readonly FiringRow[]): (row: TriggerRow) => boolean {
  const due = new Set(waiting.map((firing) => firing.triggerId));
  return (row) => row.disabled === null && (row.enabled || due.has(row.id));
}
/** Of the wakes `rows`, each one still to come and each run's newest ended ones: a run keeps every wake ever put to rest. */
function worthReading(rows: readonly TriggerRow[], waiting: readonly FiringRow[]): TriggerRow[] {
  const comes = toCome(waiting);
  const read = new Map<string, number>();
  return [...rows.filter(comes), ...rows.filter((row) => !comes(row)).sort((a, b) => wakeEndedAt(b) - wakeEndedAt(a)).filter((row) => {
    const runId = (row.target as { run_id: string }).run_id;
    read.set(runId, (read.get(runId) ?? 0) + 1);
    return read.get(runId)! <= ENDED_READ;
  })];
}

/** Whether the archive of its agent turned the wake `row` off. */
const agentArchived = (row: TriggerRow): boolean => offReason(row.disabled) === AGENT_ARCHIVED;
/** When such a wake `row` was due: its one time, else the archive's. */
function archivedDue(row: TriggerRow): number {
  const once = (row.source as { at?: unknown }).at;
  return typeof once === "string" ? Date.parse(once) : wakeEndedAt(row);
}

/** Whether `row` waited for a pull request until its last time, on until then: no row says that it ended, and an archive
 *  after it ended nothing. */
function waitedOut(row: TriggerRow, now: number): boolean {
  const onUntil = agentArchived(row) ? wakeEndedAt(row) : row.enabled && row.disabled === null ? now : -Infinity;
  return watchedPull((row.source as { pull_request?: unknown }).pull_request) !== undefined && lastOf(wakeOf(row.target)!) <= onUntil;
}
/** Whether none of `firings` is news of the pull request. */
const unheard = (firings: readonly FiringRow[]): boolean => firings.every((one) => one.status === "skipped" && one.reason === WAKE_MOVED);

const noTurn = ({ status }: FiringRow): boolean => status === "skipped" || status === "failed";
/** Whether `firing`, news of a team's wake, ended with no turn and nothing else tells it. */
export const untold = (firing: FiringRow): boolean => noTurn(firing) && !elsewhere(firing);
/** When `firing`, news of a team's wake that no turn heard, was given up; as it was written, where its row doesn't say. */
export const overAt = ({ attrs, at }: FiringRow): number => { const over = (attrs as { over_at?: unknown } | null)?.over_at; return typeof over === "number" ? over : at; };
/** When the last message was written to run `runId`, a person's or a wake's; 0 for none. */
const lastSaid = (commands: Awaited<ReturnType<Store["commands"]>>): number =>
  commands.reduce((last, one) => (typeof (one.body as { message_id?: unknown } | null)?.message_id === "string" && one.refused === null ? Math.max(last, one.createdAt) : last), 0);
/** The last message from a wake of this run. When the run has removed the wake, its message still
 *  opens with the server's own words (routes/run-commands.ts endWoken). */
export async function lastWakeAt(store: Pick<Store, "commands" | "triggers">, runId: string, wakes: ReadonlyMap<string, unknown>): Promise<number> {
  let last = 0;
  for (const command of (await store.commands(runId, 0)).reverse()) {
    if (command.refused !== null || command.createdAt <= last) continue;
    const body = command.body as { message_id?: unknown; origin?: unknown; text?: unknown } | null;
    if (typeof body?.message_id !== "string") continue;
    const origin = originOf(body.origin);
    if (origin?.kind !== "trigger") continue;
    if (!wakes.has(origin.trigger_id)) {
      if (origin.owner || !["schedule", "github", "connection", "run"].includes(origin.source)) continue;
      if (typeof body.text !== "string" || !body.text.startsWith(WAKE_WORDS)) continue;
      if (await store.triggers.get(origin.trigger_id)) continue;
    }
    last = command.createdAt;
  }
  return last;
}
/** The workers whose news `firing` of a team's wake held as it ended with no turn, with all that ended with it (triggers.ts
 *  workersIn). Another wake's firings may keep what came from outside, so nobody is read from them. */
const workersOf = ({ attrs }: FiringRow): string[] => {
  const kept = (attrs as { workers?: unknown } | null)?.workers;
  return Array.isArray(kept) ? kept.filter((name) => typeof name === "string") : [];
};

type Came = { row: TriggerRow; at: number; firing?: FiringRow; /** When it ended, where that is not `at`. */ endedAt?: number; reason?: string };
/** Whether `one` came after `other`. An archived agent's wake came with the archive, whatever time it was set for; of
 *  two of those, the one set for later. */
function newer(one: Came, other: Came | undefined): boolean {
  if (!other) return true;
  const [came, before] = [one.endedAt ?? one.at, other.endedAt ?? other.at];
  return came === before ? one.at > other.at : came > before;
}

/** Each run's newest wake, of `rows`, whose time came and that ended with no turn, while nothing has gone on since: no
 *  message, a person's or another wake's, is newer than its end. Whichever wake it is, it names every worker whose news
 *  was given up since the last message, whichever firing of the team's wake held it. One that waited for a pull request
 *  and heard nothing has no firing: its time, and its end, are its last time. One its agent's archive turned off ended with that
 *  archive, unless its wait was over by then. */
async function missedWakes(store: WakesRead, rows: readonly TriggerRow[], waiting: readonly FiringRow[], cut: (runId: string) => Promise<RunCut>, ran: ReadonlySet<string>): Promise<Map<string, MissedWake>> {
  const newest = new Map<string, Came>();
  /** The firings of each run's team wake. */
  const teams = new Map<string, readonly FiringRow[]>();
  const now = Date.now();
  await Promise.all(worthReading(rows.filter((row) => !endedByPerson(row)), waiting).map(async (row) => {
    const runId = (row.target as { run_id: string }).run_id;
    const firings = await store.triggers.firings(row.id);
    const out = waitedOut(row, now);
    if (row.id === teamWakeId(runId)) teams.set(runId, firings);
    const came: Came[] = out && unheard(firings) ? [{ row, at: lastOf(wakeOf(row.target)!), reason: WAKE_UNHEARD }]
      : agentArchived(row) && !out ? [{ row, at: archivedDue(row), endedAt: wakeEndedAt(row), reason: WAKE_AGENT_ARCHIVED }]
      : firings.filter((firing) => !elsewhere(firing)).map((firing) => ({ row, at: firing.nominalAt, firing }));
    for (const one of came) if (newer(one, newest.get(runId))) newest.set(runId, one);
  }));
  const missed = new Map<string, MissedWake>();
  await Promise.all([...newest].map(async ([runId, { row, at, firing, endedAt = at, reason = "" }]) => {
    // At a pause show only a wake the run accepted and then refused.
    const paused = !ran.has(runId);
    if (paused && firing?.status !== "skipped") return;
    if (firing && !noTurn(firing)) return;
    const commands = await store.commands(runId, 0);
    if (firing) {
      if (paused && !commands.some(one =>
        one.refused !== null && one.refused === firing.reason && one.takenAt === overAt(firing))) return;
      // News of a team keeps when it was given up. Of any other, its trigger says when it was put to rest, its own bound when
      // it was given up. An agent's archive put none of these to rest.
      const restedAt = agentArchived(row) ? NaN : Date.parse(String((row.disabled as { at?: unknown } | null)?.at));
      const kept = hostKeptUntil(wakeOf(row.target)!, firing.nominalAt);
      const keptUntil = firing.reason === WAKE_KEPT_TOO_LONG ? Math.min((await wakeEnds([kept], Date.now(), async () => commands))(kept), Date.now()) : NaN;
      endedAt = Math.max(overAt(firing), ...[restedAt, keptUntil].filter(Number.isFinite));
      reason = firing.reason ?? firing.error?.message ?? "";
    }
    const said = lastSaid(commands);
    if (said > endedAt) return;
    const firings = teams.get(runId) ?? [];
    const unheard = firings.filter((one) => untold(one) && (one === firing || overAt(one) > said));
    const workers = [...new Set(unheard.sort((a, b) => a.nominalAt - b.nominalAt || a.at - b.at).flatMap(workersOf))];
    if (firing && reason.startsWith(HOOK_FAILED)) reason = row.id !== teamWakeId(runId) ? UNTOLD_OWN : (await lostEnds(store, runId, firings, unheard)).length ? UNTOLD_END : UNTOLD_NEWS;
    missed.set(runId, { at: new Date(at).toISOString(), reason: await shownReason(reason, runId, cut), ...(workers.length ? { workers } : {}) });
  }));
  return missed;
}
