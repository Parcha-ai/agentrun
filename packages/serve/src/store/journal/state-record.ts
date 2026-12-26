// A journal read for a reader on the server, which shows and counts what a run did and never resumes it: the state a
// harness keeps to go on from (its own session files and its resume log) is left in the database. Each such record comes
// as a stub, its own id, conversation, kind and name, so what the reader counts, orders and pairs is the same, and its
// contents are neither sent to this process nor parsed. A harness keeps this state again as it grows, so it can be many
// times all else a run's journal holds.
//
// Left out, by kind and name (STATE_KINDS):
// - `kernel.start` of a process journal's batch (its effect's name is `journal`): the batch is in its input. Its
//   `kernel.end` holds a count alone and is read as it is. The start of any other effect (a tool call, a placed message,
//   a parked call, a date) is read whole.
// - `kernel.blob`: a piece of a batch's record too long to stand in it. Nothing else writes one.
// - `agentrun.pane.state` that holds a piece of a file: its hash stays, so a reader that needs the newest state
//   (store-reads/pane-transcript.ts) reads those pieces alone. A file's own record, which lists its pieces, is read whole.
//
// No reader on the server reads the contents of the first two: only a runner folds them (sessions.ts). A runner's reads
// never ask for this.

import { JOURNAL } from "@parcha/agentrun-kernel/process";

/** A record of a state kind is read whole up to this size, in bytes as stored: it costs less than telling it apart. */
export const STATE_WHOLE = 2048;
/** How much of a longer one is read, in characters: its ids, kind and name stand first, as the journal writes them. */
export const STATE_HEAD = 512;
/** Before the head of a record that was not read whole. No JSON text begins so. */
const MARK = "~";

/** The text each kind's record holds once its ids are past: a quote in a JSON string is escaped, so none of these is found
 *  inside one. A record that holds such an object of its own near its start is told apart by STUBS, and read whole. */
const STATE_KINDS = [
  `"kind":"kernel.start","data":{"key":"${JOURNAL}:`,
  `"kind":"kernel.blob","data":{"hash":"`,
  `"kind":"agentrun.pane.state","data":{"piece":"`,
] as const;

/** A record's text up to its data's own ids and name. Its writers put the record's ids first (a commit's) or after its
 *  data (a session's: runner/sessions.ts), so a stub takes them from their columns. */
const START = String.raw`^\{(?:"id":\d+,"conversationId":\d+,)?`;
const STUBS = [
  new RegExp(`${START}("kind":"kernel\\.start","data":\\{"key":"${JOURNAL}:\\d+","stepId":"[^"\\\\]*","name":"${JOURNAL}"),`),
  new RegExp(`${START}("kind":"kernel\\.blob","data":\\{"hash":"[^"\\\\]*"),`),
  new RegExp(`${START}("kind":"agentrun\\.pane\\.state","data":\\{"piece":"[^"\\\\]*"),`),
] as const;

/** The record column of a read that leaves state out: `whole` (the column as the reader would read it), or the marked
 *  head of a long record of a state kind. A record with a head of its own (the entry it moves the conversation to) is no
 *  state. */
export function withoutStateColumn(column: string, whole: string): string {
  const head = `substr(${column}, 1, ${STATE_HEAD})`;
  const state = STATE_KINDS.map((text) => `${head} LIKE '%${text}%'`).join(" OR ");
  return `CASE WHEN head IS NULL AND octet_length(${column}) > ${STATE_WHOLE} AND (${state}) THEN '${MARK}' || ${head} ELSE ${whole} END`;
}

/** Whether `record`, as withoutStateColumn read it, is a head alone. */
export const isStateHead = (record: unknown): record is string => typeof record === "string" && record.startsWith(MARK);

/** The stub of the state record `id` of conversation `conversationId` from its marked head: its JSON text, or undefined for
 *  a record of another shape, which its reader then reads whole. */
export function stateStub(marked: string, id: number, conversationId: number): string | undefined {
  const head = marked.slice(MARK.length);
  for (const stub of STUBS) {
    const found = stub.exec(head);
    if (found) return `{"id":${id},"conversationId":${conversationId},${found[1]}}}`;
  }
  return undefined;
}
