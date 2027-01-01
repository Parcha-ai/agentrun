// Which of a run's waiting messages answer the question its turn stands at: what a person's stop withdraws with the turn
// (run-patch.ts withdrawBeforeTurn). A message's row and the journal are numbered apart, so the row keeps the journal's
// place as it is written, and the record up to there says whether a question was open: never a clock, and the same for
// every kind of question, however it is answered.
import type { EntryLike } from "../../timeline/index.js";
import { KINDS } from "../../runner/journal-kinds.js";
import type { Dialect } from "../dialect.js";
import { readableJson } from "./run-launch.js";
import { PI_TABLE } from "../schema.js";
import type { SqliteExecutor } from "./connection.js";

/** The field of a person's message (its row's body) that holds the journal's next commit as the message was written: what
 *  the journal held then is every commit before it. */
const JOURNAL_AT = "journal_at";

/** `body` as a command of `kind` is written to run `runId`: a person's message with its place in the journal, any other as it is. */
export async function withJournalPlace(tx: Pick<SqliteExecutor, "get">, runId: string, kind: string, body: unknown): Promise<unknown> {
  const message = body as { origin?: unknown; feedback?: unknown } | null;
  if (kind !== "steer" || !message || message.origin !== undefined || message.feedback !== undefined) return body;
  const journal = await tx.get<{ next_seq: number | string }>(`SELECT next_seq FROM ${PI_TABLE.metadata} WHERE run_id = ?`, runId);
  return journal ? { ...message, [JOURNAL_AT]: Number(journal.next_seq) } : body;
}

/** Of `messages` (a person's rows no turn took), the ids of those that answer the question the run's turn stands at: written
 *  while a question was open, with nobody's words taken since. None where the turn stands at none. A row with no place in
 *  the journal is a message like any other. `endEntry`: the end being written, which is no step of that turn. */
export async function answersToOpenQuestion(tx: Pick<SqliteExecutor, "get" | "all">, runId: string, messages: readonly { readonly id: number | string; readonly body: string }[], endEntry: number | undefined, dialect: Dialect): Promise<readonly number[]> {
  const placed = messages.flatMap(({ id, body }) => {
    const at = (JSON.parse(body) as Record<string, unknown> | null)?.[JOURNAL_AT];
    return typeof at === "number" ? [{ id: Number(id), at }] : [];
  });
  if (placed.length === 0) return [];
  // A message at the same commit as the last words was written before them. Only later messages can be answers.
  const record = readableJson(dialect, "record");
  const kind = dialect.jsonText(record, ["kind"]);
  const role = dialect.jsonText(record, ["data", "role"]);
  const root = `FROM ${PI_TABLE.entries} WHERE run_id = ? AND conversation_id = 1 AND id <> ?`;
  const last = await tx.get<{ id: number | string; seq: number | string }>(
    `SELECT id, commit_seq AS seq ${root} AND (${kind} IN (?, ?) OR (${kind} = ? AND COALESCE(${role}, '') <> 'model'))
      ORDER BY id DESC LIMIT 1`, runId, endEntry ?? -1, "pi.user", KINDS.input, KINDS.message,
  );
  const waiting = last ? placed.filter(({ at }) => at > Number(last.seq)) : placed;
  if (!waiting.length) return [];

  const rows = await tx.all<{ seq: number | string; record: string }>(
    `SELECT commit_seq AS seq, record ${root} AND id >= ? ORDER BY id`, runId, endEntry ?? -1, last?.id ?? 0,
  );
  const entries = rows.map(({ record }) => JSON.parse(record) as EntryLike);
  // Loaded here: both read the store's own modules. run-view.ts registers the tools whose call ends a turn on a question.
  const [{ isCliRecord, turnStandsAtAsk }] = await Promise.all([import("../../store-reads/journal.js"), import("../../run-view.js")]);

  // A CLI message or top-level call identifies the record from that point on. Only if a row shaped differently on
  // CLI and Pi comes first (e.g. a nested call) do we need the single bit of evidence from before the last words.
  const first = entries.find(({ kind }) => kind === KINDS.message || kind === KINDS.callStart || kind === KINDS.callEnd || kind === KINDS.child || kind === KINDS.endOfRunTurn);
  const cliBefore = !!last && !!first && !isCliRecord([first]) && !!(await tx.get(
    `SELECT 1 AS cli ${root} AND id < ? AND (${kind} = ? OR (${kind} IN (?, ?)
      AND COALESCE(${dialect.jsonText(record, ["data", "callId"])}, '') NOT LIKE '%/%')) LIMIT 1`,
    runId, endEntry ?? -1, last.id, KINDS.message, KINDS.callStart, KINDS.callEnd,
  ));
  if (!turnStandsAtAsk(entries, cliBefore)) return [];

  // Walk the root once in commit order. Messages between the same two commits see the same question.
  const answered = new Set<number>();
  let end = 0, open = false;
  for (const { id, at } of [...waiting].sort((a, b) => a.at - b.at)) {
    const start = end;
    while (end < rows.length && Number(rows[end]!.seq) < at) end++;
    if (end !== start) open = end === rows.length || turnStandsAtAsk(entries.slice(0, end), cliBefore) !== undefined;
    if (open) answered.add(id);
  }
  return waiting.filter(({ id }) => answered.has(id)).map(({ id }) => id);
}
