import { commandState } from "./workspace/command-watch.js";
// The workers of a lead and how each stands, and the wake that brings the lead their news. The tool, the wake tool's
// reading of a sleeping run and the engine all ask here.
import { createHash } from "node:crypto";
import { originOf } from "./timeline/index.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { momentOverStore } from "./store-view.js";
import { AUTO_PAUSED, firingKey, LEAD_SETTLE_MS, OFF_BY_PERSON, offReason, WAKE_RESTS, wakeOf, wakeTarget } from "./run-wakes.js";
import { sleeps } from "./runner/wake-rows.js";
import { KINDS, type TurnRecordData, type EndData } from "./runner/journal-kinds.js";
import { piShaped, SERVED_JOURNAL } from "./store-reads/journal.js";
import type { EntryLike } from "./timeline/timeline.js";
import { moneyOf, type RunMoney } from "./host-cap.js";
import { readLaunchBody } from "./run-launch.js";
import { pausedRun } from "./host-pause.js";
import { isFinalRunState } from "./store/run-states.js";
import type { WaitsFor } from "./run-view.js";
import { endedReason, type FiringRow, type RunRow, type Store, StoreConstraint, StoreLaunchMissing, type TriggerRow } from "./store/index.js";
import { workerOf } from "./team-proof.js";
import { teamRows } from "./team-stop.js";
import { LEAD, PERSON_STOPPED, TEAM_STOPPED, TEAM_TOOL, teamOf, WORKER_LABEL } from "./team.js";
import { personStopOf } from "./team-person-stop.js";
import { isObject } from "./validate.js";
import { ANY_RUN, newsAttrs, NOT_DELIVERED, RUN, runNewsLine, runSource, STARTED_BY } from "./wake-run.js";

const iso = (ms: number) => new Date(ms).toISOString();
/** What is read to tell a lead's workers and how each stands. */
export type Workers = Partial<Pick<Store, "settings">> & Pick<Store, "runs" | "triggers" | "runOfOrigin" | "commands" | "readJournal">;

/** Run `runId`'s money as it stands now, its raises counted; a purged run's launch is gone, and names no cap. */
export async function moneyNow(store: Pick<Store, "runs" | "commands">, runId: string): Promise<RunMoney> {
  const launch = await store.runs.launch(runId).catch((error: unknown) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  return moneyOf(readLaunchBody(launch?.body), await store.commands(runId, 0));
}

/** `incoming`: the messages written to it. */
export type Worker = { readonly name: string; row?: TriggerRow; run?: RunRow; incoming?: TriggerRow[] };

/** How the state of a worker whose start came to nothing begins; why follows. */
export const NO_START = "ended: did not start: ";

/** The workers of run `lead`, by name: those asked for and those that run. */
export async function workersOf(store: Workers, lead: string): Promise<Map<string, Worker>> {
  const workers = new Map<string, Worker>();
  const of = (name: string) => workers.get(name) ?? workers.set(name, { name }).get(name)!;
  for (const row of await teamRows(store, lead)) {
    const { name } = teamOf(row.target)!;
    // A message to the lead, no worker's.
    if (name === LEAD) continue;
    const worker = of(name);
    if ((row.target as { kind: string }).kind === "start_run") worker.row = row;
    else (worker.incoming ??= []).push(row);
  }
  // A run found by its label counts only with its row.
  for (const run of await store.runs.list({ labels: { [STARTED_BY]: lead } })) if ((await workerOf(store, run.id, run.labels))?.lead === lead) of(run.labels[WORKER_LABEL]!).run = run;
  return workers;
}

/** Whether row `row` is written, or turned on again, and not fired yet: the engine's next look fires it. */
export const yetToFire = (row: TriggerRow): boolean => row.disabled === null && row.enabled && row.nextAt !== null;

/** Whether one of the messages `rows` is still to be delivered. */
async function onItsWay(store: Workers, rows: readonly TriggerRow[], now: number): Promise<boolean> {
  for (const row of rows) {
    if (row.disabled !== null) continue;
    const firings = await store.triggers.firings(row.id);
    if (firings.length === 0 && yetToFire(row)) return true;
    for (const { status, state } of firings) if (status === "due" || (state.kind === "awaiting_host_delivery" && state.startBy >= now)) return true;
  }
  return false;
}

/** Where a worker stands, in one line, and whether it is still open. */
export async function standing(store: Workers, { row, run, incoming }: Worker, now: number): Promise<{ state: string; open: boolean }> {
  if (!run) {
    if (offReason(row?.disabled) === TEAM_STOPPED) return { state: "ended: stopped before it started", open: false };
    // A name tried again: its last try's end is not this one's.
    if (row && yetToFire(row)) return { state: "starting", open: true };
    const [firing] = row ? await store.triggers.firings(row.id) : [];
    if (!firing && row?.disabled) return { state: `ended: ${offReason(row.disabled) === OFF_BY_PERSON ? "a person turned it off" : "removed"} before it started`, open: false };
    if (firing && (firing.status === "failed" || firing.status === "skipped" || firing.status === "missed")) return { state: `${NO_START}${firing.error?.message ?? firing.reason ?? ""}`, open: false };
    // Its host took it and may no longer start it.
    if (firing?.state.kind === "awaiting_host_start" && firing.state.startBy < now) return { state: `${NO_START}its host took it and started no run in time`, open: false };
    return { state: "starting", open: true };
  }
  // Its person stopped it and has not written since: it waits for them, and takes nothing from its team.
  if (await stoppedByPerson(store, row, run.id)) return { state: "waits", open: !isFinalRunState(run.state) };
  if (isFinalRunState(run.state)) {
    // Its host paused it at its question: it asks, as while its turn is open.
    if (run.state === "stopped" && pausedRun(run, await store.commands(run.id, 0)) === "question") return { state: "asks", open: true };
    // Asleep on a wake of its own, one whose time came and is not told yet too, or on the server's: not ended.
    if (store.settings && await commandState(store.settings, run.id)) return { state: "working", open: true };
    if (await sleeps(store, run, now)) {
      const next = (await store.triggers.list(run.agentId)).filter((one) => one.enabled && wakeOf(one.target) && (one.target as { run_id?: unknown }).run_id === run.id && one.nextAt !== null).map((one) => one.nextAt!);
      return { state: next.length ? `sleeps until ${iso(Math.min(...next))}` : "sleeps", open: true };
    }
    // A message on its way opens it again: it counts as open until it is there.
    if (await onItsWay(store, incoming ?? [], now)) return { state: "working", open: true };
    // Its turn is over, and it waits for a sign-in, a key or a raise: only its person opens it.
    if (run.state === "stopped" && (await waitsForPerson(store, run.id))) return { state: "waits", open: false };
    return { state: `ended: ${run.outcome ?? (run.state === "ended" ? "completed" : run.state)}`, open: false };
  }
  if (run.state === "queued") return { state: "working", open: true };
  const moment = await momentOverStore(store as Store, run.id);
  if (moment?.awaitingAnswer) return { state: "asks", open: true };
  // At work with no runner on it too: an answered run its runner has still to take waits for nobody.
  // So does one asleep until a wake of its own (`wakeAt`) with a message written to it: a trigger's or its lead's wakes
  // no park, but it is read at that wake.
  const atWork = (run.state === "running" && run.runner !== null) || (moment?.working === true && !moment.waitsOnPerson)
    || (run.state === "parked" && run.wakeAt !== null && moment?.messageSent === true && !moment.waitsOnPerson);
  return { state: atWork ? "working" : "waits", open: true };
}

/** What run `id` waits for its person for now: one its model login stopped, or whose key is spent, too, whose turn is over.
 *  Undefined where it does not wait. */
export const waitOf = async (store: Workers, id: string): Promise<WaitsFor | undefined> => (await momentOverStore(store as Store, id))?.waitsFor;

/** Whether run `id` waits for its person now. One that can't be read now is not said to. */
const waitsForPerson = async (store: Workers, id: string): Promise<boolean> => (await waitOf(store, id).catch(() => undefined)) !== undefined;

/** Whether the person of worker run `runId` (start row `row`) stopped it, has not written since and still can. A worker its
 *  lead ended is its lead's to say. */
async function stoppedByPerson(store: Workers, row: TriggerRow | undefined, runId: string): Promise<boolean> {
  if (offReason(row?.disabled) === TEAM_STOPPED) return false;
  const stands = (await personStopOf(store, runId))?.stands;
  return stands !== undefined && !stands.cancelled;
}

/** A worker that waits for its person: its name, its run, and what for (RunMoment.waitsFor). */
export type Waiting = { readonly name: string; readonly run: string } & WaitsFor;

/** The workers of run `lead` that wait for their person now. One that can't be read is left out; `sure`: throws for it. */
export async function waitingWorkers(store: Workers, lead: string, sure = false): Promise<Waiting[]> {
  const waits = await Promise.all([...(await workersOf(store, lead)).values()].map(async ({ name, run }) => {
    const wait = run && (!isFinalRunState(run.state) || run.state === "stopped") ? await waitOf(store, run.id).catch((error: unknown) => (sure ? Promise.reject(error) : undefined)) : undefined;
    return run && wait ? [{ name, run: run.id, ...wait }] : [];
  }));
  return waits.flat();
}

/** The workers of run `lead` that wait for their person, once no other is at work, starting or asleep: none until then.
 *  `but`: the name of one that is being stopped. Throws where a worker can't be read: it may be at work. */
export async function onlyWaiting(store: Workers, lead: string, now: number, but?: string): Promise<Waiting[]> {
  const waiting: Waiting[] = [];
  for (const worker of (await workersOf(store, lead)).values()) {
    if (worker.name === but) continue;
    const { open, state } = await standing(store, worker, now);
    const { run } = worker;
    const wait = run && (!isFinalRunState(run.state) || run.state === "stopped") ? await waitOf(store, run.id) : undefined;
    // One its person stopped is not at work: its lead has heard that of it (tellPersonStopped, or its end).
    if (!wait && run && !isFinalRunState(run.state) && (await stoppedByPerson(store, worker.row, run.id))) continue;
    // One whose turn is over is open only as it sleeps, as a message is on its way to it, or as its host paused it at its
    // question: that one waits.
    if (open && (!wait || (isFinalRunState(run!.state) && state !== "asks"))) return [];
    if (wait) waiting.push({ name: worker.name, run: run!.id, ...wait });
  }
  return waiting;
}

/** Whether a worker of run `lead` is still open. `ended`: the run whose end is being told, which counts only for what is
 *  on its way to it. */
export async function anyOpen(store: Workers, lead: string, now: number, ended?: string): Promise<boolean> {
  for (const worker of (await workersOf(store, lead)).values()) {
    if (ended !== undefined && worker.run?.id === ended ? await onItsWay(store, worker.incoming ?? [], now) : (await standing(store, worker, now)).open) return true;
  }
  return false;
}

/** How many entries of a lead's journal endsShown reads at a time. */
const SHOWN_PAGE = 50;

/** An entry of a journal, as much of it as endsShown reads. */
type Said = { readonly id: number; readonly kind: string; readonly data?: unknown; readonly model?: readonly Message[]; readonly parentCall?: string };
type Message = { readonly role?: string; readonly content?: unknown; readonly toolCallId?: string; readonly isError?: boolean; readonly stopReason?: string; readonly timestamp?: number; readonly details?: { readonly agentrunResultCut?: unknown } };
type Part = { readonly type?: string; readonly text?: string; readonly id?: string; readonly name?: string; readonly arguments?: { readonly action?: unknown; readonly path?: unknown } };

/** When an entry was written, or its message was asked for: undefined where it says neither. */
const datedAt = (entry: Said): number | undefined => (entry.data as { at?: number } | null | undefined)?.at ?? entry.model?.[0]?.timestamp;

/** The end entry of the turn that holds the result at `at` of the root entries `root`, where that turn ended whole after
 *  the model answered it; else undefined. */
function endedWhole(root: readonly Said[], at: number): number | undefined {
  let answered = false;
  let lookingBack = false;
  for (const entry of root.slice(at + 1)) {
    if (entry.kind === KINDS.jobEnd) lookingBack = true;
    if (!lookingBack && ((entry.kind === "pi.assistant" && !["error", "aborted"].includes(entry.model?.[0]?.stopReason ?? "")) || (entry.kind === KINDS.message && (entry.data as { role?: unknown }).role === "model"))) answered = true;
    if (entry.kind === KINDS.turnEnd) {
      const turn = entry.data as TurnRecordData;
      if (turn.status !== "completed" || turn.stop || turn.cut) return undefined;
    }
    if (entry.kind === KINDS.end) {
      const end = entry.data as EndData;
      return answered && end.state === "ended" && !end.stop && !end.brokeOff ? entry.id : undefined;
    }
  }
  return undefined;
}

/** Which of the ends `ends` (a worker's run, and when it ended) the model of run `lead` was shown: a `list` or a `read` of
 *  the team tool, asked after that end, answered that the worker has ended, the model was handed the answer and replied, and
 *  its turn then ended whole under the claim that handed it over. In doubt none: its news is told. Of the lead's journal it
 *  reads the root's entries back to the oldest of those ends, a page at a time, and of each other conversation (a harness's
 *  session says there that it cut an answer) what was written since. `lists`: false for those a `read` showed alone. */
export async function endsShown(store: Pick<Store, "readJournal"> & Partial<Pick<Store, "runAttempts">>, lead: string, ends: ReadonlyMap<string, number>, lists = true): Promise<ReadonlySet<string>> {
  const shown = new Set<string>();
  const journal = store.readJournal(lead, SERVED_JOURNAL);
  const conversations: { readonly id: unknown }[] = [];
  for (let cursor: unknown; ; ) {
    const page = await journal.scanConversations({ order: "ascending" } as never, SHOWN_PAGE, cursor as never, BACKGROUND_CONTEXT);
    conversations.push(...page.items);
    if ((cursor = page.next) === undefined) break;
  }
  const [first, ...others] = conversations;
  if (!first || !ends.size) return shown;
  const since = Math.min(...ends.values());
  const newest: EntryRecord[] = [];
  for (let cursor: unknown; ; ) {
    const page = await journal.scanEntries({ conversationId: first.id as ConversationId, order: "descending" }, SHOWN_PAGE, cursor as never, BACKGROUND_CONTEXT);
    newest.push(...page.items);
    if (page.items.some((entry) => (datedAt(entry as unknown as Said) ?? since) < since) || (cursor = page.next) === undefined) break;
  }
  if (!newest.length) return shown;
  const root = newest.reverse() as unknown as Said[];
  const beside: EntryRecord[] = [];
  for (const { id } of others) {
    for (let cursor: unknown; ; ) {
      const page = await journal.scanEntries({ conversationId: id as ConversationId, order: "ascending", minEntryId: root[0]!.id as never }, SHOWN_PAGE, cursor as never, BACKGROUND_CONTEXT);
      beside.push(...page.items);
      if ((cursor = page.next) === undefined) break;
    }
  }
  const all = [...(root as unknown as EntryLike[]).filter((entry) => entry.kind !== KINDS.child), ...(beside as unknown as EntryLike[])].sort((a, b) => Number(a.id) - Number(b.id));
  const ofRoot = new Set(root.map((entry) => entry.id));
  const calls = new Map<string, number>();
  const answers: { readonly id: number; readonly asked: number; readonly text: string }[] = [];
  for (const entry of piShaped(all) as unknown as Said[]) {
    if (!ofRoot.has(entry.id)) continue;
    for (const message of entry.model ?? []) {
      if (message.role === "assistant" && Array.isArray(message.content) && !entry.parentCall) {
        for (const { type, id, name, arguments: args } of message.content as Part[]) {
          if (type !== "toolCall" || !id || id.includes("/") || name?.split("__").at(-1) !== TEAM_TOOL) continue;
          const asked = datedAt(entry);
          if (asked !== undefined && ((lists && args?.action === "list") || (args?.action === "read" && args.path == null))) calls.set(id, asked);
        }
      }
      const asked = calls.get(message.toolCallId ?? "");
      if (asked === undefined || (message.role !== "toolResult" && message.role !== "tool") || message.isError || message.details?.agentrunResultCut) continue;
      const text = typeof message.content === "string" ? message.content : Array.isArray(message.content) ? (message.content as Part[]).map((part) => part.text ?? "").join("") : "";
      answers.push({ id: entry.id, asked, text });
    }
  }
  const claims = answers.length ? ((await store.runAttempts?.forRun(lead)) ?? []).toSorted((a, b) => a.epoch - b.epoch) : [];
  const claimOf = (id: number) => claims.findLast((claim) => claim.journalFrom <= id)?.epoch;
  for (const { id, asked, text } of answers) {
    let answer: { readonly workers?: readonly unknown[] };
    try {
      answer = JSON.parse(text);
    } catch {
      continue;
    }
    const ended = ((answer?.workers ?? [answer]) as { run_id?: unknown; state?: unknown }[]).flatMap(({ run_id: run, state }) =>
      typeof run === "string" && asked > (ends.get(run) ?? Infinity) && typeof state === "string" && state.startsWith("ended: ") && !state.startsWith(NO_START) ? [run] : []);
    if (!ended.length) continue;
    const end = endedWhole(root, root.findIndex((entry) => entry.id === id));
    if (end !== undefined && claimOf(id) !== undefined && claimOf(id) === claimOf(end)) for (const run of ended) shown.add(run);
  }
  return shown;
}

/** The id of the one wake that brings run `lead` its workers' news. */
export const teamWakeId = (lead: string): string => `trg_${createHash("sha256").update(`team wake\n${lead}`).digest("hex").slice(0, 24)}`;

/** That wake, while it takes news: none once a person or a stop turned it off. Off with no reason it takes news still: the
 *  last open worker's news turns it off, so the lead no longer sleeps, and news that ends at the same time is not lost. */
export async function teamWake(store: Pick<Store, "triggers">, lead: string): Promise<TriggerRow | undefined> {
  const row = await store.triggers.get(teamWakeId(lead));
  return row && row.disabled === null && wakeOf(row.target) ? row : undefined;
}

/** Whether a person stopped run `runId`, or its lead did, and its person has not written to it since. A stop that found its
 *  turn over already counts (store/sqlite/store.ts stopKeyWait); its host's pause (host-pause.ts) does not,
 *  nor, unless `byHost`, its host's stop. */
export async function stoppedSince(store: Pick<Store, "commands">, runId: string, byHost = true): Promise<boolean> {
  let stopped = false;
  for (const row of await store.commands(runId, 0)) {
    const ends = row.kind === "stop" || row.kind === "cancel";
    if (row.refused !== null && !(ends && row.refused === endedReason("stopped"))) continue;
    // A message waiting before the team's stop can open the next turn (run-patch.ts refuseLeftovers).
    if (row.kind === "stop" && isObject(row.body) && row.body.by_team === true && row.body.went_on === true) continue;
    if (ends) stopped ||= !(isObject(row.body) && (row.body.pause !== undefined || (row.body.by_host === true && !byHost)));
    else if (row.kind === "steer" && originOf((row.body as { origin?: unknown } | null)?.origin) === undefined) stopped = false;
  }
  return stopped;
}

/** Of the runs run `lead` started, those whose end, as it stands, is one a firing of `lost` was to tell, oldest end
 *  first: that end's own firing, or the one it was fired again as (`all`: the wake's firings). A worker that went on since
 *  stands at no such end. */
export async function lostEnds(store: Pick<Store, "runs">, lead: string, all: readonly FiringRow[], lost: readonly FiringRow[]): Promise<RunRow[]> {
  const wake = teamWakeId(lead);
  const keys = new Set(all.map((firing) => firing.key));
  const unheard = new Set(lost.map((firing) => firing.key));
  const ends: RunRow[] = [];
  // A label alone proves no worker; a firing of this wake under the key of the run's end does, as this server wrote it.
  for (const run of await store.runs.list({ labels: { [STARTED_BY]: lead } })) {
    if (!isFinalRunState(run.state) || run.endedAt === null) continue;
    let key = firingKey(RUN, wake, `${run.id} ${iso(run.endedAt)}`);
    while (keys.has(firingKey("wake", wake, key))) key = firingKey("wake", wake, key);
    if (unheard.has(key)) ends.push(run);
  }
  return ends.sort((a, b) => a.endedAt! - b.endedAt!);
}

/** The lead's wake, written by its first start and turned on again by each later one. False where a person took it away, or
 *  stopped the lead and has not written since to one that failures turned off: it stays away. */
export async function ensureTeamWake(store: Store, run: { readonly runId: string; readonly agentId: string }): Promise<boolean> {
  const id = teamWakeId(run.runId);
  let row = await store.triggers.get(id);
  if (!row) {
    try {
      await store.triggers.create({ id, agentId: run.agentId, name: `wake ${id.slice(4, 16)}`, enabled: true, source: runSource(ANY_RUN), target: wakeTarget(run.runId, { by: "run", reason: "Your workers' news." }), nextAt: null, catchupWindowS: 3600 });
      return true;
    } catch (error) {
      row = await store.triggers.get(id);
      if (!row) throw error;
    }
  }
  if (offReason(row.disabled) === AUTO_PAUSED && (await stoppedSince(store, run.runId, false))) return false;
  return turnedOn(store, row);
}

/** The lead's wake `row`, as it was read, turned on where nobody took it away: whether it is on now. Written over that read
 *  alone: a person's off, or a stop (Triggers.restWakes), that lands in between stands. */
async function turnedOn(store: Pick<Store, "triggers">, row: TriggerRow): Promise<boolean> {
  const paused = offReason(row.disabled) === AUTO_PAUSED;
  if (row.disabled !== null && !paused && offReason(row.disabled) !== WAKE_RESTS) return false;
  if (row.enabled || (await store.triggers.update(row.id, { enabled: true, disabled: null, ...(paused ? { failuresInARow: 0 } : {}) }, undefined, { ifDisabled: row.disabled }))) return true;
  const now = await store.triggers.get(row.id);
  return now?.disabled === null && turnedOn(store, now);
}

/** The wake of run `lead` that rests (a stop, a refusal that lasts) or that failures turned off, taken up again: its person
 *  wrote to it, and what its workers do from now on is news. What was skipped meanwhile is not told; its list says it. With
 *  no worker open it takes news and stays off, as after the last one's (teamWake). One a person turned off stays away. */
export async function teamWakeGoesOn(store: Workers, lead: string, now: () => number): Promise<void> {
  const row = await store.triggers.get(teamWakeId(lead));
  if (!row || (offReason(row.disabled) !== WAKE_RESTS && offReason(row.disabled) !== AUTO_PAUSED)) return;
  // On before the workers are read, and read once more after it went off: one that ends or starts meanwhile is not missed.
  if (!(await turnedOn(store, row)) || (await anyOpen(store, lead, now()))) return;
  const off = await store.triggers.update(row.id, { enabled: false }, undefined, { ifDisabled: null });
  if (off && (await anyOpen(store, lead, now()))) await turnedOn(store, off);
}

/** `line` for the lead whose team's wake is `wake`, told once under `event` however often and by whomever this is asked:
 *  as the engine's receive writes it (triggers.ts). */
async function leadNews(store: Pick<Store, "triggers">, wake: TriggerRow, event: string, line: string, attrs: Record<string, string>, now: number): Promise<void> {
  const key = firingKey("run", wake.id, event);
  const made = await store.triggers.record(wake.id, [{ key, by: "run", nominalAt: Math.floor(now / 1000) * 1000, status: "due", payload: line, attrs }]);
  if (made?.created[0]) await store.triggers.settle(wake.id, key, { retryAt: now + LEAD_SETTLE_MS });
}

/** How the name of the row that tells a worker its message did not arrive begins: one of these that does not arrive is told
 *  to nobody, or two stopped workers would answer each other for ever. */
const NOTICE = "undelivered";

/** The team's message of firing `key` of row `trigger` did not reach a worker its person stopped: its sender hears why,
 *  once. The lead by its news; a worker by a message, while it is open, and the lead that one of its team's did not arrive. */
export async function tellNotDelivered(store: Workers, trigger: Pick<TriggerRow, "name" | "target">, key: string, now: number): Promise<void> {
  const team = teamOf(trigger.target);
  if (!team || trigger.name.startsWith(NOTICE)) return;
  const line = `A message to ${team.name} was not delivered. ${PERSON_STOPPED}`;
  const fromWorker = team.from !== undefined && team.from !== LEAD;
  const sender = fromWorker ? (await workersOf(store, team.lead)).get(team.from!) : undefined;
  if (sender?.run && (await standing(store, sender, now)).open) {
    const id = `trg_${createHash("sha256").update(`team notice\n${team.lead}\n${key}`).digest("hex").slice(0, 24)}`;
    const at = Math.ceil(now / 1000) * 1000;
    const target = { kind: "message_run", run_id: sender.run.id, input: { content: line }, team: { lead: team.lead, name: sender.name, from: team.name } };
    await store.triggers.create({ id, agentId: sender.run.agentId, name: `${NOTICE} ${id.slice(4, 16)}`, enabled: true, source: { kind: "schedule", at: iso(at) }, target: target as never, nextAt: at, catchupWindowS: 3600 })
      .catch(async (error: unknown) => { if (!(error instanceof StoreConstraint && (await store.triggers.get(id)))) throw error; });
  }
  const wake = await teamWake(store, team.lead);
  if (wake) await leadNews(store, wake, `not delivered ${key}`, fromWorker ? NOT_DELIVERED : line, { worker: team.name, ...newsAttrs({ team: "not_delivered" }) }, now);
}

/** What the news of worker run `runId`'s wait after the Esc `mark` is told under, at the Esc and at its end alike. */
export const escapeEvent = (runId: string, mark: string): string => `${runId} ${mark}`;

/** After a person's stop of worker run `runId`: the sender of each team message refused for it hears why. After an Esc,
 *  which ends no run, the lead hears that it waits, in the words of a stopped worker's end. Each once, however often this is
 *  asked, by the server or the runner. */
export async function tellPersonStopped(store: Workers, runId: string, now: number): Promise<void> {
  const run = await store.runs.get(runId);
  const me = run && (await workerOf(store, run.id, run.labels));
  if (!me) return;
  const stopped = await personStopOf(store, runId);
  for (const row of await store.commands(runId, 0)) {
    const body = row.body as { mid_turn?: unknown; message_id?: unknown; origin?: { trigger_id?: unknown } } | null;
    // Refused for it: by the runner or the loop in these words, the turn of an Esc perhaps not over yet, or by the end of
    // the stopped turn.
    const refused = row.refused === PERSON_STOPPED || (row.refused === endedReason("stopped") && stopped !== undefined && (stopped.stands !== undefined || row.createdAt <= stopped.at));
    if (body?.mid_turn !== true || !refused || typeof body.origin?.trigger_id !== "string" || typeof body.message_id !== "string") continue;
    const trigger = await store.triggers.get(body.origin.trigger_id);
    if (trigger) await tellNotDelivered(store, trigger, body.message_id, now);
  }
  const stands = stopped?.stands;
  const wake = stands?.escaped && !isFinalRunState(run.state) ? await teamWake(store, me.lead) : undefined;
  if (wake) await leadNews(store, wake, escapeEvent(runId, stands!.mark), runNewsLine(runId, run.state, "stopped"), { worker: me.name, ...newsAttrs({ run_id: runId, waits: "stopped" }) }, now);
}
