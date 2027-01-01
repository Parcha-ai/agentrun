// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-process/src/records.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import type { EffectRecord, SessionState } from '../kernel/index.js';

/**
 * The shape of a process harness's records in the run's log, and the pure
 * readers for it. No Node imports: UIs (the demo's transcript, in a browser
 * tab) read sessions with this module.
 *
 * A process harness mirrors its native session state (Codex's rollout) into
 * the log as **journal batches**: record-only effects named `journal`, keyed
 * `journal:<n>`, each carrying the records appended since the last batch,
 * grouped by stream. The kernel's rules make the batches linear: the first
 * committed step per key wins, a stale driver's step is fenced (its writer is
 * refused once a newer drive opens the session), and a batch
 * counts only once its outcome is committed. Every reader, the writer
 * included, sees the same records in the same order.
 *
 * Next to its native streams, every process harness writes one normalized
 * stream, `transcript` (`TranscriptEntry`), so one view renders any of them.
 */

/** The effect name of every journal batch (`step//harness-world//journal` in dashboards). */
export const JOURNAL = 'journal';
/** The normalized transcript's stream name. */
export const TRANSCRIPT = 'transcript';
/** The memo key of batch `n`. */
export const journalKey = (n: number) => `${JOURNAL}:${n}`;

/**
 * One record as a batch stores it: its JSON value inline (`data`), or, when
 * it is large, the SHA-256 of its JSON text (`blob`), whose bytes are in the
 * session's blob stream (see `NativeJournal`).
 */
export interface StoredEntry {
  /** The harness's own id for the record, if it has one (dedupe). */
  id?: string;
  data?: unknown;
  blob?: string;
  /** Length of the offloaded JSON text. */
  bytes?: number;
}

/** A `journal` effect's input. */
export interface JournalBatch {
  v: 1;
  /** This batch's number: it is the `n`-th accepted batch of the session. */
  n: number;
  /** Records per stream, with the stream position of the first. */
  streams: Record<string, { from: number; entries: StoredEntry[] }>;
}

/** A record read back from the log. */
export interface JournalRecord<T = unknown> {
  stream: string;
  /** 0-based position in its stream. */
  seq: number;
  id?: string;
  /** The record. `undefined` for an offloaded one read here; `NativeJournal.read` resolves blobs. */
  data: T;
  blob?: string;
  /** The batch it arrived in. */
  batch: number;
  stepId: string;
  /** The batch's index in `SessionState.effectOrder` (to relate records to other effects). */
  at: number;
}

/** A tool call an assistant message made. Its effect is `tool:<id>` (see `toolBridge`). */
export interface TranscriptToolCall {
  id: string;
  name: string;
}

/**
 * The normalized transcript. User prompts are not here: they appear through
 * the submissions the harness placed (`placeSubmissions`). What is here:
 *
 * - `message` / `assistant`: the model's text, and the tool calls it made
 *   (their inputs and results are the tool effects themselves);
 * - `message` / `user` with `synthetic`: a message the harness sent itself,
 *   such as a recovery note;
 * - `turn`: a turn boundary. A turn is open from the first placement after
 *   the last `turn` entry until the next one. `stopped`: a person stopped it,
 *   and how many messages it held (`heldAtStop`); `inCall`: with a call that had
 *   no result yet (`lastStop`). `waiting`: the messages the program has and this
 *   turn did not take, by submission id: the turn open from this entry on holds
 *   them;
 * - `stopped`: a person stopped the open turn, which stays open for their next
 *   message to go on in (`stoppedOpen`).
 */
export type LastStop = { stopped?: number; inCall?: true };
export type TranscriptEntry =
  | { type: 'message'; role: 'assistant'; text: string; toolCalls?: TranscriptToolCall[] }
  | { type: 'message'; role: 'user'; text: string; synthetic: string }
  | ({ type: 'turn'; status: 'completed' | 'failed' | 'interrupted'; error?: string; waiting?: string[] } & LastStop)
  | { type: 'stopped' };

export interface BatchRef {
  batch: JournalBatch;
  record: EffectRecord;
  /** Index in `effectOrder`. */
  at: number;
}

/**
 * The accepted batches, in order: `journal:0`, `journal:1`, ... up to the
 * first that has no committed outcome. A batch whose intent landed but whose
 * outcome did not (its writer died between the two writes) does not count;
 * the next writer reuses its key.
 */
export function journalBatches(state: SessionState): BatchRef[] {
  const index = new Map<EffectRecord, number>();
  state.effectOrder.forEach((r, i) => index.set(r, i));
  const out: BatchRef[] = [];
  for (let n = 0; ; n++) {
    const record = state.effects.get(journalKey(n));
    if (!record || record.status !== 'completed' || record.name !== JOURNAL) break;
    out.push({ batch: record.input as JournalBatch, record, at: index.get(record) ?? -1 });
  }
  return out;
}

/** Every record of `stream` (or of every stream), in log order. Offloaded records have `data: undefined`. */
export function journalRecords<T = unknown>(state: SessionState, stream?: string): JournalRecord<T>[] {
  const out: JournalRecord<T>[] = [];
  const seqs = new Map<string, number>();
  for (const { batch, record, at } of journalBatches(state)) {
    for (const [name, part] of Object.entries(batch.streams ?? {})) {
      if (stream !== undefined && name !== stream) continue;
      for (const entry of part.entries) {
        const seq = seqs.get(name) ?? 0;
        seqs.set(name, seq + 1);
        out.push({
          stream: name,
          seq,
          ...(entry.id !== undefined ? { id: entry.id } : {}),
          data: entry.data as T,
          ...(entry.blob ? { blob: entry.blob } : {}),
          batch: batch.n,
          stepId: record.stepId,
          at,
        });
      }
    }
  }
  return out;
}

/** The normalized transcript, in log order. */
export function transcriptOf(state: SessionState): JournalRecord<TranscriptEntry>[] {
  return journalRecords<TranscriptEntry>(state, TRANSCRIPT);
}

/**
 * The `effectOrder` index of the last `unavailable` fact (harness-world's
 * `lastUnavailable`, spelled here so this module stays type-only on the
 * kernel), or -1.
 */
function lastUnavailable(state: SessionState): number {
  for (let i = state.effectOrder.length - 1; i >= 0; i--) if (state.effectOrder[i]!.name === 'unavailable') return i;
  return -1;
}

export interface OpenTurn {
  /** `effectOrder` index of the batch that ended the previous turn (-1: none ended yet). */
  since: number;
  /** Submissions placed in this turn. */
  placed: string[];
  /** Tool calls made in it. */
  calls: EffectRecord[];
  /** Transcript entries written in it (assistant text, earlier recovery notes). */
  entries: JournalRecord<TranscriptEntry>[];
}

/**
 * The counted transcript, kept per session state and extended as the state grows, so finding the open turn costs the
 * turn, not the session. It holds the batches `journalBatches` counts (journal:0 up to the first that is missing, not
 * completed or not a journal batch), the last `turn` entry of their transcript (`end`), and the transcript entries after
 * it (`tail`), each as `journalRecords` gives it.
 *
 * Extending it rather than rebuilding it gives the same answer because of how a state is folded (kernel/drive.ts): an
 * effect only joins `effectOrder` at its end, so a position never changes; and a completed effect stays completed with
 * the same name and input (a later intent for its key is skipped, an outcome or a release applies only to a running
 * one). So the counted batches only ever grow at the cut, the ones counted never change, and neither do their entries'
 * stream positions or `at`. If the state does not match what the index saw (its last counted batch or last indexed
 * effect is not where it was), the index is rebuilt from the start.
 */
interface TranscriptIndex {
  cut: number;
  last: EffectRecord | undefined;
  order: Map<EffectRecord, number>;
  indexed: number;
  seq: number;
  end: JournalRecord<TranscriptEntry> | undefined;
  tail: JournalRecord<TranscriptEntry>[];
}
const transcriptIndexes = new WeakMap<SessionState, TranscriptIndex>();

function transcriptIndex(state: SessionState): TranscriptIndex {
  let ix = transcriptIndexes.get(state);
  const order = state.effectOrder;
  const stale =
    !ix ||
    ix.indexed > order.length ||
    (ix.indexed > 0 && ix.order.get(order[ix.indexed - 1]!) !== ix.indexed - 1) ||
    (ix.cut > 0 && (state.effects.get(journalKey(ix.cut - 1)) !== ix.last || ix.last?.status !== 'completed' || ix.last?.name !== JOURNAL));
  if (stale) {
    ix = { cut: 0, last: undefined, order: new Map(), indexed: 0, seq: 0, end: undefined, tail: [] };
    transcriptIndexes.set(state, ix);
  }
  const index = ix!;
  for (; index.indexed < order.length; index.indexed++) index.order.set(order[index.indexed]!, index.indexed);
  for (;;) {
    const record = state.effects.get(journalKey(index.cut));
    if (!record || record.status !== 'completed' || record.name !== JOURNAL) break;
    const batch = record.input as JournalBatch;
    const at = index.order.get(record) ?? -1;
    const streams = batch.streams ?? {};
    // As journalRecords reads a batch: its own streams only (Object.entries), the transcript's entries in order.
    const part = Object.hasOwn(streams, TRANSCRIPT) ? streams[TRANSCRIPT] : undefined;
    for (const entry of part?.entries ?? []) {
      const r: JournalRecord<TranscriptEntry> = {
        stream: TRANSCRIPT,
        seq: index.seq++,
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        data: entry.data as TranscriptEntry,
        ...(entry.blob ? { blob: entry.blob } : {}),
        batch: batch.n,
        stepId: record.stepId,
        at,
      };
      if (r.data?.type === 'turn') {
        index.end = r;
        index.tail = [];
      } else index.tail.push(r);
    }
    index.last = record;
    index.cut++;
  }
  return index;
}

/**
 * The turn that has not ended: everything after the last `turn` entry of
 * the transcript. `undefined` when the last turn ended and nothing happened
 * since (nothing to recover; new submissions start a new turn as usual).
 *
 * It costs the open turn, not the session: the transcript's end and the
 * entries after it come from `transcriptIndex`, and the last `unavailable`
 * is looked for only above that end. Below it, its exact place matters only
 * to an entry after the end that sits at or below the end's position, which
 * a session written in order never has; then the whole log is searched.
 */
export function openTurn(state: SessionState): OpenTurn | undefined {
  const { end, tail } = transcriptIndex(state);
  const endAt = end?.at ?? -1;
  let failed = -1;
  for (let i = state.effectOrder.length - 1; i > endAt; i--) {
    if (state.effectOrder[i]!.name === 'unavailable') {
      failed = i;
      break;
    }
  }
  // Not found above the end: the last `unavailable` is at or below it, so `since` is the end's, and an entry above the
  // end is after it either way. Only an entry at or below the end needs its exact place.
  if (failed === -1 && tail.some((r) => r.at <= endAt)) failed = lastUnavailable(state);
  const since = Math.max(endAt, failed);
  const after = state.effectOrder.slice(since + 1);
  // A crash drill's own step places its chaos submission: that is not a turn.
  const placed = after.filter((e) => e.placed.length > 0 && !e.name.startsWith('tool.') && e.name !== 'chaos').flatMap((e) => e.placed);
  // What the last end names as still open is this turn's. A message taken back is not placed.
  const waiting = end?.data?.type === 'turn' && since === endAt ? (end.data.waiting ?? []) : [];
  if (waiting.length) placed.unshift(...waiting.filter((id) => state.placed.has(id) && !placed.includes(id)));
  const calls = after.filter((e) => e.name.startsWith('tool.'));
  const entries = tail.filter((r) => r.at > failed).map((r) => ({ ...r }));
  if (placed.length === 0 && calls.length === 0 && entries.length === 0) return undefined;
  return { since, placed, calls, entries };
}

/** What the last turn's end says of a person's stop; nothing when it ended any other way. */
export function lastStop(state: SessionState): LastStop {
  const end = transcriptIndex(state).end?.data;
  return end?.type === 'turn' && end.stopped ? { stopped: end.stopped, ...(end.inCall ? { inCall: true } : {}) } : {};
}

/** Where a person stopped the open turn, when nothing of it ran since: no process was lost, so no recovery note is due.
 *  Once the next message is placed in it, a turn found open is one a lost process left. What the harness wrote of a message
 *  it was about to place (`synthetic`) is no message placed. */
export function stoppedOpen(state: SessionState): number | undefined {
  const last = openTurn(state)?.entries.findLast(({ data }) => !(data?.type === 'message' && 'synthetic' in data));
  if (last?.data?.type !== 'stopped' || state.effectOrder.slice(last.at + 1).some((e) => e.placed.length > 0 || e.name.startsWith('tool.'))) return undefined;
  return last.at;
}
