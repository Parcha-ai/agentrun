// What wakes a run that waits for an event at a connection of its workspace (a calendar, a mailbox): a trigger source of
// its own, which the wake tool alone makes (runner/wake-rows.ts). This server hears of no such event. Its launch hook's
// host does: it is asked whether the run may wait for one, by the connection's name and the event's, and hands over each
// that comes (POST /runs/{run_id}/wake-events). Which connections and events there are is that host's to know, so only
// the shape of a name is checked here.
// What the run is told is a line of names, a time and an id, each of a checked shape: never a subject, a sender or any
// other words of whoever caused the event. The run reads the rest itself, with its own tools.
import type { InputIssue } from "./errors.js";
import { lastOf, wakeOf } from "./run-wakes.js";
import type { FiringRow, Store, TriggerRow } from "./store/store.js";
import { originOf } from "./timeline/index.js";
import { closedSchema, type Source, type TriggerAdapter } from "./trigger-adapter.js";
import { isObject, type Json, unknownFields } from "./validate.js";
import { HANDED_KEY_MAX } from "./wake-pull-request.js";

export const CONNECTION = "connection";
/** The one event this server knows by name: the connection is gone, the last thing its wake brings. */
export const CONNECTION_ENDED = "connection_ended";
/** The most days ahead such a wake may name as its last: how long somebody's calendar or mailbox may be listened to. */
export const CONNECTION_DAYS_MAX = 30;
/** How long after the first event a run is woken, told with what else comes by then. */
export const CONNECTION_GATHER_MS = 60_000;
/** And how long once CONNECTION_TURNS turns in a row were begun by such events alone. */
export const CONNECTION_GATHER_LONG_MS = 15 * 60_000;
export const CONNECTION_TURNS = 3;
/** This long with no event ends such a row of turns. */
export const CONNECTION_QUIET_MS = 60 * 60_000;

/** A connection's or an event's name, and what names one thing there (a thread, an event's own id). */
export const NAME_PATTERN = "^[a-z0-9][a-z0-9_-]{0,63}$";
export const REF_PATTERN = "^[A-Za-z0-9_.=@:+-]{1,256}$";
const NAME = new RegExp(NAME_PATTERN);
const REF = new RegExp(REF_PATTERN);
const matches = (shape: RegExp, value: unknown): value is string => typeof value === "string" && shape.test(value);

export type WatchedConnection = { readonly name: string; readonly event: string; /** One conversation there, when it waits for that one alone. */ readonly thread?: string };

export function watchedConnection(value: unknown): WatchedConnection | undefined {
  if (!isObject(value) || Object.keys(value).some((key) => key !== "name" && key !== "event" && key !== "thread")) return undefined;
  const { name, event, thread } = value;
  return matches(NAME, name) && matches(NAME, event) && (thread == null || matches(REF, thread)) ? { name, event, ...(thread == null ? {} : { thread }) } : undefined;
}
export const sameConnection = (one: WatchedConnection | undefined, other: WatchedConnection): boolean =>
  one !== undefined && one.name === other.name && one.event === other.event && one.thread === other.thread;
/** The connection a trigger's source waits on, or undefined for any other source. */
export const connectionOf = (source: unknown): WatchedConnection | undefined => (isObject(source) && source.kind === CONNECTION ? watchedConnection(source.connection) : undefined);
export const connectionSource = (connection: WatchedConnection): Source => ({ kind: CONNECTION, connection });

/** An RFC 3339 date-time with its offset, in ms. */
export const instant = (value: unknown): number | undefined => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
};

/** The source as the registry holds it. It has no shape a body may give (`schemas`), so no trigger of it is made through
 *  the API. Its one time is its wake's last day (triggers.ts nextFor), when the run is told that it ends. */
export const connection: TriggerAdapter = {
  id: CONNECTION,
  label: "connection wake",
  delivery: "push",
  owner: false,
  describe: "",
  fires: "",
  firedBy: "`connection`: an event at a connection a run waits for with its own wake, handed over by the launch hook's host, or that wake's last day.",
  schemas: [],
  sent: [closedSchema({
    kind: { const: CONNECTION },
    connection: { ...closedSchema({ name: { type: "string", pattern: NAME_PATTERN }, event: { type: "string", pattern: NAME_PATTERN } }, { thread: { type: "string", pattern: REF_PATTERN, description: "The one conversation it waits for." } }), description: "The connection and the event the run waits for. The server alone makes such a source, from the run's own `wake` tool." },
  })],
  parse: () => undefined,
  wellFormed: (source) => connectionOf(source) !== undefined,
  clock: () => ({ next: () => null, latest: (first) => first }),
};

/** One event the launch hook's host hands over (POST /runs/{run_id}/wake-events), for the wake it was claimed for. */
export type ConnectionEvent = { readonly key: string; readonly wake: string; readonly event: string; readonly at: number; readonly about?: string };

/** `body` read as a handed event, or what is wrong with it. Any other field (a subject, a sender) is refused, so none is
 *  ever kept. */
export function connectionEvent(body: Json): ConnectionEvent | { readonly issues: InputIssue[] } {
  const issues: InputIssue[] = [...unknownFields(body, ["key", "wake", "event", "at", "about"])];
  const bad = (field: string, message: string) => void issues.push({ field, reason: body[field] === undefined ? "missing" : "invalid", message });
  const { key, wake, event, about } = body;
  if (typeof key !== "string" || key.length > HANDED_KEY_MAX || !/^[\x21-\x7e]+$/.test(key)) bad("key", `key names the event, the same each time it is sent: 1 to ${HANDED_KEY_MAX} printable characters.`);
  if (typeof wake !== "string" || !/^trg_[0-9a-f]{24}$/.test(wake)) bad("wake", "wake is the id the ask for this wake carried.");
  if (!matches(NAME, event)) bad("event", "event is the event's name: lower-case letters, digits, _ and -, 64 at most.");
  const at = instant(body.at);
  if (at === undefined) bad("at", "at is when it happened, a date-time with an offset.");
  if (about !== undefined && !matches(REF, about)) bad("about", "about is the id of what the event is about, 1 to 256 letters, digits and _.=@:+-. Leave out one of another shape.");
  return issues.length ? { issues } : { key: key as string, wake: wake as string, event: event as string, at: at!, ...(about === undefined ? {} : { about: about as string }) };
}

/** What a wake's firing keeps of `event`: the line its run is told, and what the engine reads of it. */
export const connectionTold = ({ name }: WatchedConnection, { event, at, about }: ConnectionEvent): [text: string, attrs: Record<string, string>] =>
  [`${name}: ${event} at ${new Date(at).toISOString()}${about === undefined ? "" : `, id ${about}`}`, event === CONNECTION_ENDED ? { closed: "true" } : {}];

/** Whether `firing` is an event at a connection, not the last day of the wake it is of. */
export const heard = (firing: Pick<FiringRow, "by" | "payload">): boolean => firing.by === CONNECTION && firing.payload !== null;

/** How long events at connections are gathered before run `runId` is woken with them, `first` the time of the first that
 *  waits. Read from the messages the run was given, so that a restart and a new wake forget nothing: of the turns such
 *  events began, those in a row with no person's message between them and no quiet hour: none from the last event, however
 *  it was told, to the next that began a turn. Where the wake that heard it is gone, its message's time stands for it. A turn another wake began, or a
 *  last day, counts for nothing and ends no row. `rows`: the run's wakes, by id. */
export async function gatherMs(store: Pick<Store, "commands" | "triggers">, runId: string, rows: ReadonlyMap<string, Pick<TriggerRow, "source" | "target">>, first: number): Promise<number> {
  // Every event the run's wakes heard: a firing before its wake's last day. One that was told keeps no payload.
  const events = (await Promise.all([...rows].filter(([, row]) => connectionOf(row.source)).map(async ([id, row]) => (await store.triggers.firings(id)).map((firing) => firing.nominalAt).filter((at) => at < lastOf(wakeOf(row.target)!))))).flat();
  let next = first;
  let turns = 0;
  for (const command of (await store.commands(runId, 0)).toReversed()) {
    if (command.kind !== "steer" || command.refused !== null) continue;
    const { origin: from, message_id: key } = (isObject(command.body) ? command.body : {}) as { origin?: unknown; message_id?: unknown };
    const origin = originOf(from);
    if (origin === undefined) break;
    if (origin.kind !== "trigger" || origin.source !== CONNECTION) continue;
    const row = rows.get(origin.trigger_id);
    const firing = row && typeof key === "string" ? await store.triggers.firing(origin.trigger_id, key) : undefined;
    if (firing && firing.nominalAt >= lastOf(wakeOf(row!.target)!)) continue;
    const last = Math.max(firing ? -Infinity : command.createdAt, ...events.filter((at) => at < next));
    if (next - last > CONNECTION_QUIET_MS) break;
    if (++turns === CONNECTION_TURNS) return CONNECTION_GATHER_LONG_MS;
    next = firing?.nominalAt ?? command.createdAt;
  }
  return CONNECTION_GATHER_MS;
}
