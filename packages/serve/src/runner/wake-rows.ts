// The rows behind the wake tool: what a run may set on itself, written by its runner. The run and its agent are the
// claim's own, never an argument, and a row of another run, or one a person made, is neither listed nor touched.
// A set's row is named by the run and the call that made it, so a call run again after a crash finds its own row. No
// server is told of the write: the trigger engine reads the store in time for the soonest wake there can be (triggers.ts LOOK_MS).
import { createHash, randomBytes } from "node:crypto";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { ApiError, type InputIssue } from "../errors.js";
import { saidByHost } from "../goal-says.js";
import { forModel } from "../result.js";
import { lastOf, OFF_BY_PERSON, offReason, REMOVED_BY_PERSON, WAKE_MIN_S, WAKE_REASON_MAX, WAKE_RESTS, wakeEndedAt, wakeOf, WAKES_MAX, WAKES_SPENT_KEPT, wakeTarget } from "../run-wakes.js";
import { originOf } from "../timeline/index.js";
import { AgentArchived, AgentDeleting, type RunRow, type Store, StoreConstraint, type TriggerRow } from "../store/index.js";
import type { Source } from "../trigger-adapter.js";
import { wakesOfRun } from "../run-wake-view.js";
import { goalRowId } from "../store/goal-row.js";
import { commandRequest } from "./loop.js";
import { schedule } from "../trigger-schedule.js";
import type { Json } from "../validate.js";
import { WAKE_TOOL } from "../wake-names.js";
import type { WakeAsk } from "../learning-judge.js";
import { branchCode, pullSource, samePull, type WatchedPull, watchedPull } from "../wake-pull-request.js";
import { CONNECTION_DAYS_MAX, connectionOf, connectionSource, instant, sameConnection, watchedConnection } from "../wake-connection.js";
import { GITHUB_FIELDS, GITHUB_SCOPE } from "../github.js";
import { anyOpen, teamWakeId, type Workers } from "../team-workers.js";
import { RUN } from "../wake-run.js";

/** The last instant a date-time of this server names. */
const DATE_LAST_MS = Date.parse("9999-12-31T23:59:59Z");
const TIMES = ["in_s", "at", "every_s", "cron"] as const;
const FIELDS: Readonly<Record<string, readonly string[]>> = { set: ["action", "reason", ...TIMES, "pull_request", "connection", "timezone", "until"], list: ["action"], remove: ["action", "id"] };

export type WakeRun = {
  readonly runId: string; readonly agentId: string; readonly labels?: Readonly<Record<string, string>>;
  /** Asks the launch hook's host whether the run may wait for a pull request, or for an event at a connection. */
  readonly ask?: WakeAsk;
};

const NOT_HEARD = "on this server a run can't wait for this pull request: set a time and look at it then.";
/** Why the host did not claim a pull request for the run, by the host's code; any other is NOT_HEARD. */
const NOT_CLAIMED: Readonly<Record<string, (code: string) => string>> = {
  branch_name: (code) => `its branch has to carry ${code} in its name, which says that it is yours. Open it from a branch named so, or set a time and look at it then.`,
  not_open: () => "it is not open.",
  not_ours: () => "you did not open it: a run waits for a pull request of its own.",
  fork: () => "it comes from a fork: only one from a branch of the same repository can wake you. Set a time and look at it then.",
  no_access: () => "this run has no access to that repository on GitHub.",
  taken: () => "another run waits for it already.",
  try_later: () => "GitHub could not be asked just now. Try once more, or set a time and look at it then.",
};
const NOT_OFFERED = "this server hears of no such event at a connection: set a time and look then.";
/** Why the host did not claim a connection's event for the run, by the host's code; any other is NOT_OFFERED. */
const CONNECTION_NOT_CLAIMED: Readonly<Record<string, string>> = {
  no_connection: "there is no such connection.",
  no_access: "that connection is not yours to use.",
  unknown_event: "that connection has no such event to wait for. Set a time and look then.",
  no_thread: "that thread is not one you began, or it can't be read. Set a time and look then.",
  try_later: "the connection could not be asked just now. Try once more, or set a time and look then.",
};
type Rows = Pick<Store, "triggers" | "runs" | "triggerSettings" | "commands" | "runOfOrigin">;

const refuse = (words: string): ToolExecutionResult => forModel(`${WAKE_TOOL}: ${words}`, { isError: true });
const iso = (ms: number) => new Date(ms).toISOString();

/** A wake as the run reads it. */
const viewOf = (row: TriggerRow) => {
  const { kind: _, start_at: _start, accept: _accept, ...source } = row.source as Json;
  const wake = wakeOf(row.target)!;
  return { id: row.id, reason: wake.reason, ...source, until: wake.until, next_at: row.nextAt === null || connectionOf(row.source) ? null : iso(row.nextAt) };
};

/** The clock source `args` name, with its first time after `now`: or why there is none. */
function timed(args: Record<string, unknown>, now: number, until: number): { source: Source; next: number } | { refused: string } {
  const soonest = now + WAKE_MIN_S * 1000;
  const given = TIMES.find((field) => args[field] !== undefined && args[field] !== null);
  const repeats = given === "every_s" || given === "cron";
  let body: Json;
  if (given === "in_s") {
    if (!Number.isSafeInteger(args.in_s) || (args.in_s as number) < WAKE_MIN_S) return { refused: `in_s is a whole number of seconds, ${WAKE_MIN_S} or more.` };
    if (now + (args.in_s as number) * 1000 > DATE_LAST_MS) return { refused: "in_s names a time past the year 9999." };
    // Up to the next whole second: never sooner than asked.
    body = { kind: "schedule", at: iso(Math.ceil((now + (args.in_s as number) * 1000) / 1000) * 1000) };
  } else if (given === "at") body = { kind: "schedule", at: args.at };
  // From the next whole second, as in_s: its first time is a whole interval away.
  else if (given === "every_s") body = { kind: "schedule", every_s: args.every_s, start_at: iso(Math.ceil(now / 1000) * 1000) };
  else body = { kind: "schedule", cron: args.cron, ...(args.timezone == null ? {} : { timezone: args.timezone }) };
  const issues: InputIssue[] = [];
  const source: Source | undefined = schedule.parse(body, now, (field, reason_, message) => void issues.push({ field, reason: reason_, message }), issues);
  if (!source || issues.length) return { refused: issues[0]?.message ?? "that is no time a wake can have." };
  // A repeating wake's first time is its first that is far enough from now: a time sooner than that is passed over.
  const next = schedule.clock!(source).next(repeats ? soonest - 1 : now);
  if (next === null) return { refused: "that time never comes." };
  if (!repeats && next < soonest) return { refused: `a wake comes ${WAKE_MIN_S} s from now or later.` };
  if (next > until) return { refused: "it would never come before until." };
  return { source, next };
}

/** The wakes `run` set on itself (never the server's own, Wake.goal), `all` of them and those still `live`: set, or their last time come and not told yet. */
async function wakesOf(store: Workers & { readonly triggers: Pick<Store["triggers"], "list" | "pending" | "wakesAtHost"> }, run: Pick<WakeRun, "runId" | "agentId">, now: number): Promise<{ all: TriggerRow[]; live: TriggerRow[]; waiting: Set<string> }> {
  const { triggers } = store;
  const all = (await triggers.list(run.agentId)).filter((row) => wakeOf(row.target) && !wakeOf(row.target)!.goal && (row.target as { run_id?: unknown }).run_id === run.runId);
  // Its time has come and it is not told yet: it waits here, or its host has it.
  const waiting = new Set([...(await triggers.pending()).filter((firing) => firing.status === "due"), ...(await triggers.wakesAtHost(run.runId))].map((firing) => firing.triggerId));
  // A lead's wake for its workers stands while one is open or its news is untold, on or off: nothing else would end it.
  const team = all.some((row) => row.id === teamWakeId(run.runId) && row.disabled === null) && (await anyOpen(store, run.runId, now));
  return { all, waiting, live: all.filter((row) => (row.id === teamWakeId(run.runId) ? team : row.enabled && lastOf(wakeOf(row.target)!) > now) || (waiting.has(row.id) && row.disabled === null)) };
}
/** Whether `run` has a wake standing: one the wake tool's list shows. */
export const wakeStands = async (store: Parameters<typeof wakesOf>[0], run: Pick<WakeRun, "runId" | "agentId">, now: number): Promise<boolean> => (await wakesOf(store, run, now)).live.length > 0;

/** Whether `run`, whose turn is over, goes on by itself: a wake of its own stands, or the server's, its goal still open
 *  (run-wake-view.ts). Of a failed or broken-off end, one that opens it. */
export async function sleeps(store: Pick<Store, "triggers" | "commands" | "runs" | "runOfOrigin">, run: Pick<RunRow, "id" | "agentId" | "state" | "outcome">, now: number): Promise<boolean> {
  if (run.state === "ended" && (await wakeStands(store, { runId: run.id, agentId: run.agentId }, now))) return true;
  const status = run.state === "ended" ? "completed" : run.state === "stopped" && run.outcome === "stopped" ? "input_required" : run.state;
  const shown = await wakesOfRun(store, { run_id: run.id, agent_id: run.agentId, status });
  return shown?.goes_on === true || (run.state !== "ended" && shown?.wake !== undefined);
}

/** What run `runId`'s journal does not say of its goal (going-on.ts Aside). `stopped`: when a person last stopped it as it
 *  slept, as its goal's row keeps it (Triggers.stoppedAsleep), or by a stop its end took no more, one behind the host's own
 *  among them; ms, 0 for never. `host`: the requests its host's own messages came under. `input`: whether its first input is the
 *  host's own too. */
export type GoalAside = { readonly stopped: number; readonly host: readonly string[]; readonly input: boolean; /** No wake can open the run: it needs a model key brought, and its server has no host that brings one. */ readonly needsKey?: true };
export async function goalAside(store: Pick<Store, "commands"> & { readonly triggers: Pick<Store["triggers"], "get"> }, runId: string, input: boolean): Promise<GoalAside> {
  const commands = await store.commands(runId, 0);
  const late = commands.flatMap(({ kind, refused, createdAt, body }) => (kind === "stop" && refused !== null && !saidByHost(body) ? [createdAt] : []));
  const host = commands.flatMap(({ id, body }) => {
    const sent = saidByHost(body) ? (body as { message_id?: unknown }).message_id : undefined;
    return typeof sent === "string" ? [commandRequest(id), sent] : [];
  });
  return { stopped: Math.max(wakeOf((await store.triggers.get(goalRowId(runId)))?.target)?.stopped ?? 0, ...late), host, input };
}

/** One call of the wake tool by `run`, answered in the model's words; `now` in ms. */
export async function wakeCall(store: Rows, run: WakeRun, args: Record<string, unknown>, callId: string | undefined, now: number): Promise<ToolExecutionResult> {
  const { action } = args;
  if (action !== "set" && action !== "list" && action !== "remove") return refuse('action is "set", "list" or "remove".');
  const odd = Object.keys(args).find((field) => args[field] !== undefined && args[field] !== null && !FIELDS[action]!.includes(field));
  if (odd !== undefined) return refuse(`${JSON.stringify(odd.slice(0, 40))} does not go with ${action}.`);
  const { all, live, waiting } = await wakesOf(store, run, now);
  // A host in front of the server hears of its workspaces' pull requests, and knows a run's own by its branch's name.
  const workspace = await store.runs.workspace(run.runId);
  if (action === "list") return forModel(JSON.stringify({ wakes: live.map(viewOf), ...(workspace != null ? { branch_code: branchCode(run.runId) } : {}) }));
  if (action === "remove") {
    const row = live.find(({ id }) => id === args.id);
    if (!row) return refuse("you have no wake with that id: list shows yours.");
    await store.triggers.remove(row.id, { ifAgent: run.agentId });
    return forModel(JSON.stringify({ removed: row.id, wakes: live.filter((one) => one !== row).map(viewOf) }));
  }
  const id = `trg_${callId === undefined ? randomBytes(12).toString("hex") : createHash("sha256").update(`wake\n${run.runId}\n${callId}`).digest("hex").slice(0, 24)}`;
  const answer = (rows: readonly TriggerRow[]) => forModel(JSON.stringify({ set: id, wakes: rows.map(viewOf) }));
  // The same call again: its wake, as it stands now.
  const made = all.find((row) => row.id === id);
  if (made) return offReason(made.disabled) === REMOVED_BY_PERSON ? refuse("a person removed this wake.") : answer(live);
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";
  if (!reason || reason.length > WAKE_REASON_MAX) return refuse(`reason is your note to yourself, 1 to ${WAKE_REASON_MAX} characters.`);
  const given = TIMES.filter((field) => args[field] !== undefined && args[field] !== null);
  const pull = args.pull_request == null ? undefined : watchedPull(args.pull_request);
  if (args.pull_request != null && !pull) return refuse('pull_request is { repository: "owner/name", number }.');
  const place = args.connection == null ? undefined : watchedConnection(args.connection);
  if (args.connection != null && !place) return refuse("connection is { name, event, thread? }: the connection's and the event's short names in lower case, and the thread's id.");
  if (given.length + (pull ? 1 : 0) + (place ? 1 : 0) !== 1) return refuse("give exactly one of in_s, at, every_s, cron, pull_request and connection.");
  if (args.timezone != null && given[0] !== "cron") return refuse("timezone goes with cron.");
  const repeats = pull !== undefined || place !== undefined || given[0] === "every_s" || given[0] === "cron";
  if (args.until != null && !repeats) return refuse("until goes with every_s, cron, pull_request or connection.");
  const until = args.until == null ? Infinity : instant(args.until);
  if (until === undefined) return refuse("until is an ISO date-time with an offset.");
  if (until <= now + WAKE_MIN_S * 1000) return refuse(`until is more than ${WAKE_MIN_S} s from now.`);
  if (place && until > now + CONNECTION_DAYS_MAX * 86_400_000) return refuse(`a wake on a connection needs until, its last day, ${CONNECTION_DAYS_MAX} days from now at most: you are told when it comes.`);
  let source: Source;
  let next: number | null = null;
  if (pull) {
    if (live.some((row) => samePull((row.source as { pull_request?: WatchedPull }).pull_request, pull))) return refuse("you have a wake for this pull request already: list shows it.");
    // This server's own App hears for a run of no workspace alone: it matches an event by its repository's name, whoever's
    // that is.
    if (workspace == null && !(await store.triggerSettings.get("github", GITHUB_SCOPE)).some((row) => row.field === GITHUB_FIELDS.webhookSecret)) return refuse("this server has no GitHub App connected, so it hears of no pull request: set a time and look at it then.");
    source = pullSource(pull);
  } else if (place) {
    if (live.some((row) => sameConnection(connectionOf(row.source), place))) return refuse("you have a wake for this already: list shows it.");
    if (workspace == null) return refuse(NOT_OFFERED);
    source = connectionSource(place);
    next = until;
  } else {
    const when = timed(args, now, until);
    if ("refused" in when) return refuse(when.refused);
    ({ source, next } = when);
  }
  if (live.length >= WAKES_MAX) return refuse(`you have ${WAKES_MAX} wakes set, the most there can be: remove one first.`);
  // What a person took away stays away until that person writes to the run again.
  const taken = Math.max(-1, ...all.filter((row) => (offReason(row.disabled) === REMOVED_BY_PERSON || offReason(row.disabled) === OFF_BY_PERSON) && (row.source as Source).kind === source.kind).map((row) => Date.parse((row.disabled as { at: string }).at)));
  if (taken >= 0) {
    const spoke = (await store.commands(run.runId, 0)).some((row) => row.kind === "steer" && row.createdAt > taken && originOf((row.body as { origin?: unknown } | null)?.origin) === undefined);
    if (!spoke) return refuse("a person took a wake of yours away, so you set none like it until they write to you again. End your turn as usual.");
  }
  // Asked last, so a call refused for any other reason claims nothing.
  if (pull && workspace != null) {
    const code = branchCode(run.runId);
    const said = await run.ask?.({ kind: "pull_request", agent_id: run.agentId, run_id: run.runId, labels: { ...run.labels }, workspace, repository: pull.repository, number: pull.number, branch_code: code });
    if (!said?.claimed) return refuse((said?.code !== undefined && Object.hasOwn(NOT_CLAIMED, said.code) ? NOT_CLAIMED[said.code]!(code) : undefined) ?? NOT_HEARD);
  }
  if (place) {
    const said = await run.ask?.({ kind: "connection", agent_id: run.agentId, run_id: run.runId, labels: { ...run.labels }, workspace: workspace!, wake: id, ...place, until: iso(until) });
    if (!said?.claimed) return refuse(said?.code !== undefined && Object.hasOwn(CONNECTION_NOT_CLAIMED, said.code) ? CONNECTION_NOT_CLAIMED[said.code]! : NOT_OFFERED);
  }
  // Its ended wakes past the last few to end go, but those a person ended: a run that wakes itself each hour leaves no
  // thousand rows.
  const ended = all.filter((row) => !row.enabled && (row.disabled === null || offReason(row.disabled) === WAKE_RESTS) && !waiting.has(row.id)).sort((a, b) => wakeEndedAt(b) - wakeEndedAt(a) || b.createdAt - a.createdAt);
  for (const row of ended.slice(WAKES_SPENT_KEPT)) await store.triggers.remove(row.id, { ifAgent: run.agentId });
  try {
    const row = await store.triggers.create({ id, agentId: run.agentId, name: `wake ${id.slice(4, 16)}`, enabled: true, source, target: wakeTarget(run.runId, { by: "run", reason, ...(until === Infinity ? {} : { until: iso(until) }) }), nextAt: next, catchupWindowS: 3600 });
    return answer([...live, row]);
  } catch (error) {
    if (error instanceof AgentArchived || error instanceof AgentDeleting) return refuse("this agent is archived or being deleted: its runs set no wake.");
    if (error instanceof StoreConstraint && (await store.triggers.get(id))) return answer((await store.triggers.list(run.agentId)).filter((row) => row.id === id));
    if (error instanceof ApiError) return refuse(error.message);
    throw error;
  }
}
