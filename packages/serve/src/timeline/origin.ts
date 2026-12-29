import type { EntryLike } from "./timeline.js";
import { obj, str, type Obj } from "./util.js";

/** What fired a trigger: its definition's kind, never what its payload says. */
export const TRIGGER_SOURCES = ["schedule", "webhook", "slack", "github", "composio", "email", "feed", "device", "connection", "run"] as const;
export type TriggerSource = (typeof TRIGGER_SOURCES)[number];
/** How a trigger's Timeline row names its source: "<label> <trigger>: <its first line>". */
export const TRIGGER_LABELS: Readonly<Record<TriggerSource, string>> = { schedule: "Schedule", webhook: "Webhook", slack: "Slack", github: "GitHub", composio: "Composio", email: "Email", feed: "Feed", device: "Device", connection: "Connection", run: "Run" };

/** Who wrote a user-role message that the person did not type. The model reads the message as it reads any; only its
 *  attribution differs, so the Timeline never shows it as "You".
 *  - `server`, for a reason. `handed_back`: a learned workflow that ran first on the run handed the job back to its
 *    agent (runner/workflow-first.ts), the agent's first input saying what it found. `approval_declined`: a person's message that declined a call waiting for approval, which the
 *    server's resume carries as the deny note; `said` is their words, whole, which the Timeline shows as theirs beside
 *    the server's row. `output_retry`: the one turn a run is asked again when its answer's json misses its agent's output
 *    schema (answer-json.ts outputRetryWords). `continue`: the one turn a run is asked to go on when its model ended a
 *    turn with no answer (runner/loop-contract.ts CONTINUE_WORDS). `output_continue`: finish the preceding cut answer.
 *    `background_ended`: a background process of the run ended and the model has not read how (runner/loop/background-ended.ts).
 *  - `trigger`: a trigger's firing (its first input, or its message), `trigger_id` the trigger's. `owner` is decided by
 *    the trigger's definition when it fires, never by its payload: true for a schedule (its owner wrote the words when
 *    they set it up), false for a webhook, Slack or GitHub firing, whose words come from outside. */
export type MessageOrigin =
  | { kind: "server"; reason: ServerReason }
  | { kind: "server"; reason: "approval_declined"; said: string }
  | { kind: "trigger"; trigger_id: string; source: TriggerSource; owner: boolean };
/** Why the server writes a message of its own (above), but for a declined approval's, which holds the person's words. */
export const SERVER_REASONS = ["cap_raised", "approval", "handed_back", "output_retry", "continue", "output_continue", "background_ended"] as const;
type ServerReason = (typeof SERVER_REASONS)[number];
const REASONS: ReadonlySet<string> = new Set(SERVER_REASONS);
const SOURCES: ReadonlySet<string> = new Set(TRIGGER_SOURCES);

/** An entry kind that names the origin of the next user entry in its conversation whose text is exactly `text`: written
 *  just before the input it names (pi-durable writes a user entry with no data of its own), placed in the same queue.
 *  One with `withdrawn: true` takes back the last open marker of the same text and origin: its input was refused. */
export const MESSAGE_ORIGIN = "agentrun.message_origin";

/** `value` as an origin, or undefined when it is not one. */
export function originOf(value: unknown): MessageOrigin | undefined {
  const at = obj(value);
  if (at?.kind === "trigger") {
    const { trigger_id, source, owner } = at;
    return typeof trigger_id === "string" && trigger_id !== "" && typeof source === "string" && SOURCES.has(source) && typeof owner === "boolean" ? { kind: "trigger", trigger_id, source: source as TriggerSource, owner } : undefined;
  }
  if (!at || at.kind !== "server" || typeof at.reason !== "string") return undefined;
  if (at.reason === "approval_declined") return typeof at.said === "string" && at.said.trim() ? { kind: "server", reason: "approval_declined", said: at.said } : undefined;
  return REASONS.has(at.reason) ? { kind: "server", reason: at.reason as ServerReason } : undefined;
}

const textOf = (message: Obj | undefined): string => {
  const content = message?.content;
  const blocks = Array.isArray(content) ? content.map((block) => obj(block)).filter((block): block is Obj => block !== undefined) : typeof content === "string" ? [{ type: "text", text: content }] : [];
  return blocks.filter((block) => block.type === "text").map((block) => str(block.text) ?? "").join("\n").trim();
};

/** The run's model was told of its computer by the server: that this claim's stands in place of an earlier one, gone with
 *  what was on it; how far it reaches (`reach`); where the run's files are (`files`); that a person stopped a background
 *  command there (`stopped`, its key). `words`: what it was told after the
 *  label, as the wrap-up's. `placed`: the conversation holds it from there on (on pi this entry is that message). A row
 *  of its own, the server's, as the wrap-up's, never a person's message; no request, no cost. */
export const COMPUTER_NOTE = "agentrun.computer_note";

/** Whether `entry` is a user-role message the Timeline shows (a pi user entry, or a host's user entry), never the
 *  server's own note. */
export const isUserEntry = (entry: EntryLike): boolean =>
  entry.kind !== COMPUTER_NOTE && obj(entry.model?.[0])?.role === "user" && (entry.kind === "pi.user" || !entry.kind.startsWith("pi."));

/** Reads entries in order and says, for each user entry, its origin: its own `data.origin` (a host that writes the entry),
 *  else the first marker (MESSAGE_ORIGIN) still open in its conversation whose text is exactly the entry's. Each marker
 *  names one entry. Undefined for a person's own message. */
export function originMatcher(): (entry: EntryLike) => MessageOrigin | undefined {
  const open = new Map<number, { text: string; origin: MessageOrigin }[]>();
  return (entry) => {
    const conv = entry.conversationId ?? 0;
    if (entry.kind === MESSAGE_ORIGIN) {
      const data = obj(entry.data);
      const origin = originOf(data?.origin);
      const text = str(data?.text);
      if (!origin || text === undefined) return undefined;
      const markers = open.get(conv) ?? [];
      if (data?.withdrawn === true) {
        const at = markers.findLastIndex((marker) => marker.text === text.trim() && JSON.stringify(marker.origin) === JSON.stringify(origin));
        if (at >= 0) markers.splice(at, 1);
      } else open.set(conv, [...markers, { text: text.trim(), origin }]);
      return undefined;
    }
    if (!isUserEntry(entry)) return undefined;
    const own = originOf(obj(entry.data)?.origin);
    if (own) return own;
    const markers = open.get(conv);
    if (!markers?.length) return undefined;
    const text = textOf(obj(entry.model?.[0]));
    const at = markers.findIndex((marker) => marker.text === text);
    if (at < 0) return undefined;
    const [{ origin }] = markers.splice(at, 1);
    return origin;
  };
}

/** Whether a Timeline row is a message its run took: a person's (`user_message`), the server's (`origin: "server"`), or a
 *  trigger's (`origin: "trigger"`); never the server's row beside the person's words (BESIDE_SUFFIX), a note it told the
 *  model (NOTE_SUFFIX), or a grade's words (FEEDBACK_SUFFIX: a feedback round asks no turn of the job's). A host that
 *  counts a run's messages (their arrival, where a stop stands, the turn an answer belongs to) counts these, never the
 *  kind alone. */
/** A row of a person's own `!command` in the run's computer (timeline.ts USER_SHELL: `source` user_shell, its call and its
 *  result): theirs, never a call of the run's model. Every reader of the model's calls, its trace, its graders' calls or
 *  its last row passes over it. */
export const isPersonShellRow = (row: { source?: unknown }): boolean => row.source === "user_shell";
export const isMessageRow = (row: { id?: string; kind: string; origin?: string }): boolean =>
  (row.kind === "user_message" && !isFeedbackRow(row)) || ((row.origin === "server" || row.origin === "trigger") && !row.id?.endsWith(BESIDE_SUFFIX) && !row.id?.endsWith(NOTE_SUFFIX));
/** The run's answer row of `rows`: the newest final answer no spawning call names (parent_tool_use_id) that `keep` keeps.
 *  A subagent's answer, however late it came, is never the run's: one only a subagent answered has none, undefined. */
export function rootAnswerRow<T extends { readonly kind: string; readonly parent_tool_use_id?: string | null }>(rows: readonly T[], keep: (row: T) => boolean = () => true): T | undefined {
  return rows.findLast((row) => row.kind === "final_answer" && !row.parent_tool_use_id && keep(row));
}
/** The id suffix of a grade's words' row (runner/feedback-round.ts: a FEEDBACK entry, shown as the reviewer's message,
 *  store-reads/journal.ts runTimeline): shown as a person's message is, and never a message any turn of the job's took. */
export const FEEDBACK_SUFFIX = ":feedback";
/** Whether a Timeline row is a grade's words (FEEDBACK_SUFFIX): where its feedback round begins (journal.ts
 *  withoutFeedbackRounds). */
export const isFeedbackRow = (row: { id?: string; kind: string }): boolean => row.kind === "user_message" && row.id?.endsWith(FEEDBACK_SUFFIX) === true;
/** The id suffix of a server's row shown beside a person's message that its turn took (a declined approval's resume):
 *  the server's, as its origin says, and never a second message of that turn. */
export const BESIDE_SUFFIX = ":server";
/** The id suffix of the server's row for a note it told the run's model (the spend cap's wrap-up, CAP_WRAPUP): the
 *  server's, as its origin says, and never a message any turn took. */
export const NOTE_SUFFIX = ":note";

/** The user entries of `entries` that the server wrote, with their origin (originMatcher, read in order). */
export function messageOrigins(entries: readonly EntryLike[]): Map<EntryLike, MessageOrigin> {
  const match = originMatcher();
  const found = new Map<EntryLike, MessageOrigin>();
  for (const entry of entries) {
    const origin = match(entry);
    if (origin) found.set(entry, origin);
  }
  return found;
}
