// The rows behind the wake tool: what a run may set on itself, written by its runner. The run and its agent are the
// claim's own, never an argument, and a row of another run, or one a person made, is neither listed nor touched.
// A set's row is named by the run and the call that made it, so a call run again after a crash finds its own row. No
// server is told of the write: the trigger engine reads the store in time for the soonest wake there can be (triggers.ts LOOK_MS).
import { createHash, randomBytes } from "node:crypto";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { ApiError, type InputIssue } from "../errors.js";
import { forModel } from "../result.js";
import { OFF_BY_PERSON, offReason, REMOVED_BY_PERSON, WAKE_DAYS_MAX, WAKE_MIN_S, WAKE_REASON_MAX, WAKES_MAX, WAKES_SPENT_KEPT, wakeOf, wakeTarget } from "../run-wakes.js";
import { originOf } from "../timeline/index.js";
import { AgentArchived, AgentDeleting, type Store, StoreConstraint, type TriggerRow } from "../store/index.js";
import type { Source } from "../trigger-adapter.js";
import { schedule } from "../trigger-schedule.js";
import type { Json } from "../validate.js";
import { WAKE_TOOL } from "../wake-names.js";
import { pullSource, type WatchedPull, watchedPull } from "../wake-pull-request.js";
import { GITHUB_FIELDS, GITHUB_SCOPE } from "../github.js";

const DAY_MS = 86_400_000;
const TIMES = ["in_s", "at", "every_s", "cron"] as const;
const FIELDS: Readonly<Record<string, readonly string[]>> = { set: ["action", "reason", ...TIMES, "pull_request", "timezone", "until"], list: ["action"], remove: ["action", "id"] };

export type WakeRun = { readonly runId: string; readonly agentId: string; /** The run has a spend cap. */ readonly capped: boolean };
type Rows = { readonly triggers: Pick<Store["triggers"], "list" | "create" | "remove" | "pending" | "get">; readonly runs: Pick<Store["runs"], "workspace">; readonly triggerSettings: Pick<Store["triggerSettings"], "get">; readonly commands: Store["commands"] };

const refuse = (words: string): ToolExecutionResult => forModel(`${WAKE_TOOL}: ${words}`, { isError: true });
const iso = (ms: number) => new Date(ms).toISOString();
/** An RFC 3339 date-time with its offset, in ms. */
const instant = (value: unknown): number | undefined => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
};

/** A wake as the run reads it. */
const viewOf = (row: TriggerRow) => {
  const { kind: _, start_at: _start, accept: _accept, ...source } = row.source as Json;
  const wake = wakeOf(row.target)!;
  return { id: row.id, reason: wake.reason, ...source, until: wake.until, next_at: row.nextAt === null ? null : iso(row.nextAt) };
};

/** The clock source `args` name, with its first time after `now`: or why there is none. */
function timed(args: Record<string, unknown>, now: number, until: number): { source: Source; next: number } | { refused: string } {
  const [soonest, latest] = [now + WAKE_MIN_S * 1000, now + WAKE_DAYS_MAX * DAY_MS];
  const given = TIMES.find((field) => args[field] !== undefined && args[field] !== null);
  const repeats = given === "every_s" || given === "cron";
  let body: Json;
  if (given === "in_s") {
    if (!Number.isSafeInteger(args.in_s) || (args.in_s as number) < WAKE_MIN_S) return { refused: `in_s is a whole number of seconds, ${WAKE_MIN_S} or more.` };
    if (now + (args.in_s as number) * 1000 > latest) return { refused: `a wake comes at most ${WAKE_DAYS_MAX} days from now.` };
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
  if (!repeats && next > latest) return { refused: `a wake comes at most ${WAKE_DAYS_MAX} days from now.` };
  if (next > until) return { refused: "it would never come before until." };
  return { source, next };
}

/** One call of the wake tool by `run`, answered in the model's words; `now` in ms. */
export async function wakeCall(store: Rows, run: WakeRun, args: Record<string, unknown>, callId: string | undefined, now: number): Promise<ToolExecutionResult> {
  const { action } = args;
  if (action !== "set" && action !== "list" && action !== "remove") return refuse('action is "set", "list" or "remove".');
  const odd = Object.keys(args).find((field) => args[field] !== undefined && args[field] !== null && !FIELDS[action]!.includes(field));
  if (odd !== undefined) return refuse(`${JSON.stringify(odd.slice(0, 40))} does not go with ${action}.`);
  const all = (await store.triggers.list(run.agentId)).filter((row) => wakeOf(row.target) && (row.target as { run_id?: unknown }).run_id === run.runId);
  const waiting = new Set((await store.triggers.pending()).filter((firing) => firing.status === "due").map((firing) => firing.triggerId));
  // Set, or its last time come and not told yet.
  const live = all.filter((row) => (row.enabled && Date.parse(wakeOf(row.target)!.until) > now) || (waiting.has(row.id) && row.disabled === null));
  if (action === "list") return forModel(JSON.stringify({ wakes: live.map(viewOf) }));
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
  if (!run.capped) return refuse("this run has no spend cap, so it can't wake itself: every turn it starts alone must have a limit a person set. Tell the person, and end your turn as usual.");
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";
  if (!reason || reason.length > WAKE_REASON_MAX) return refuse(`reason is your note to yourself, 1 to ${WAKE_REASON_MAX} characters.`);
  const given = TIMES.filter((field) => args[field] !== undefined && args[field] !== null);
  const pull = args.pull_request == null ? undefined : watchedPull(args.pull_request);
  if (args.pull_request != null && !pull) return refuse('pull_request is { repository: "owner/name", number }.');
  if (given.length + (pull ? 1 : 0) !== 1) return refuse("give exactly one of in_s, at, every_s, cron and pull_request.");
  if (args.timezone != null && given[0] !== "cron") return refuse("timezone goes with cron.");
  const repeats = pull !== undefined || given[0] === "every_s" || given[0] === "cron";
  if (args.until != null && !repeats) return refuse("until goes with every_s, cron or pull_request.");
  const latest = now + WAKE_DAYS_MAX * DAY_MS;
  const until = args.until == null ? latest : instant(args.until);
  if (until === undefined) return refuse("until is an ISO date-time with an offset.");
  if (until <= now + WAKE_MIN_S * 1000) return refuse(`until is more than ${WAKE_MIN_S} s from now.`);
  if (until > latest) return refuse(`until is at most ${WAKE_DAYS_MAX} days from now: ${iso(latest)}.`);
  let source: Source;
  let next: number | null = null;
  if (pull) {
    const same = (other: WatchedPull | undefined) => other?.number === pull.number && other.repository.toLowerCase() === pull.repository.toLowerCase();
    if (live.some((row) => same((row.source as { pull_request?: WatchedPull }).pull_request))) return refuse("you have a wake for this pull request already: list shows it.");
    // An event is matched to a pull request by its repository's name alone, so a run of one workspace among several would
    // hear of any repository the server's App is installed on.
    if ((await store.runs.workspace(run.runId)) != null) return refuse("on this server a run can't wait for a pull request: set a time and look at it then.");
    if (!(await store.triggerSettings.get("github", GITHUB_SCOPE)).some((row) => row.field === GITHUB_FIELDS.webhookSecret)) return refuse("this server has no GitHub App connected, so it hears of no pull request: set a time and look at it then.");
    source = pullSource(pull);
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
  // Its spent wakes past the newest few go: a run that wakes itself each hour leaves no thousand rows.
  const spent = all.filter((row) => !row.enabled && row.disabled === null && !waiting.has(row.id)).sort((a, b) => b.createdAt - a.createdAt);
  for (const row of spent.slice(WAKES_SPENT_KEPT)) await store.triggers.remove(row.id, { ifAgent: run.agentId });
  try {
    const row = await store.triggers.create({ id, agentId: run.agentId, name: `wake ${id.slice(4, 16)}`, enabled: true, source, target: wakeTarget(run.runId, { by: "run", reason, until: iso(until) }), nextAt: next, catchupWindowS: 3600 });
    return answer([...live, row]);
  } catch (error) {
    if (error instanceof AgentArchived || error instanceof AgentDeleting) return refuse("this agent is archived or being deleted: its runs set no wake.");
    if (error instanceof StoreConstraint && (await store.triggers.get(id))) return answer((await store.triggers.list(run.agentId)).filter((row) => row.id === id));
    if (error instanceof ApiError) return refuse(error.message);
    throw error;
  }
}
