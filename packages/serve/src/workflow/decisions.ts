// A run's decision rows as pi-durable stores them, one row per typed question the run asked, in commit order: the KEYED
// family, one document of kind `agentrun.decisions` per row, written once. The row is a stored format (version 1); it
// does not change with the interpreter: a host maps `@parcha/agentrun-dsl`'s `DecisionReceipt` to a row, with the facts only
// the host has (the request's size and metering, whether the node acted on the answers), and this module stores and reads
// rows without looking inside them.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, type DocumentReader, type Harness, type JsonObject } from "@earendil-works/pi-durable";

/** The session document that holds a run's decision rows. */
export const DECISION_RECEIPTS_DOC = "agentrun.decisions";
/** The stored row's version. */
export const DECISION_ROW_VERSION = 1;

/** How the answers became the action, with every threshold applied. */
export type DecisionRowRule =
  /** judge: each question's decoded value (choice, noul at 0.5, rounded score). */
  | { kind: "judge" }
  /** pick: the chosen option names an item by its position, or none. */
  | { kind: "pick"; options: string[]; none: string | null }
  /** route: the chosen branch, or the unsure branch when the choice's confidence is below `gte`. */
  | { kind: "route"; unsure: { gte: number; branch: string } | null }
  /** sift: an item is kept when its `keep` measure meets `gte`; every item without a keep rule. */
  | { kind: "sift"; items: number; ids: string[]; keep: { id: string; measure: "confidence" | "value"; gte: number } | null }
  /** ask: the predicate holds when p_yes meets `gte`. */
  | { kind: "ask"; gte: number }
  /** verify: a noul question fails when p_yes is below its threshold (null: not judged, an empty field); a failed
   *  question the submission holds is doubted, a failed one it lacks is unmet. */
  | { kind: "verify"; thresholds: Record<string, number | null>; present: string[] };

/** One stored decision row. */
export type DecisionRow = {
  v: typeof DECISION_ROW_VERSION;
  at: string;
  node: string;
  kind: "judge" | "pick" | "sift" | "route" | "ask" | "verify";
  item: number | null;
  execution_path: string | null;
  request_sha256: string | null;
  request_bytes: number;
  model: string | null;
  questions: Record<string, unknown>;
  answers: Record<string, unknown>;
  rule: DecisionRowRule | null;
  /** What the run did with the answers; null when the node did not act on them. */
  action: unknown;
  usage: { input_tokens: number; output_tokens: number } | null;
  cost_usd: number | null;
  latency_ms: number;
  /** The request's error, as its receipt kept it: whole up to 64 KB, a longer one cut there with `error_truncated`. */
  error?: string;
  error_truncated?: boolean;
  /** How the request ended (`answered`, `failed` or `cancelled`); absent on a row written before it was kept. */
  status?: "answered" | "failed" | "cancelled";
  /** The provider that answered, when the host's judge names it or the node pins it. */
  provider?: string;
  /** The sources the provider grounded its answers in, as the receipt has them; absent when it gave none. */
  evidence?: Array<{ url: string; title: string | null; excerpts: string[]; scope: string }>;
  /** The questions whose answer came back as a refusal. */
  refused?: string[];
  /** For each choice and score answer, whether its confidence is the provider's own or was derived. */
  confidence_source?: Record<string, string>;
  /** The images the request carried, by digest (token, reference, SHA-256, type, size), never their bytes. */
  images?: Array<{ token: string; ref: string; sha256: string | null; mime: string | null; bytes: number | null }>;
  /** The state the judge saw, or past 64 KB of JSON the first 64 KB of its text, with `state_truncated` saying which. */
  state?: unknown;
  state_truncated?: boolean;
  /** The state values the provider cut to fit its model's context before sending (`state` holds them cut): where each
   *  sits (a JSON Pointer) and its UTF-8 bytes as asked and as sent. Absent when it sent the state as asked. */
  state_cut?: Array<{ path: string; bytes: number; sent_bytes: number }>;
  /** The request's spend is on its frozen driver's state, so a cost fold counts it there, not here. */
  driver_spend?: true;
  /** The receipt's id, its place among its node's requests, the digest of the state it was asked with, and the key of
   *  the workflow run that asked it. A row that carries all four is the whole receipt again, so that run, resumed, can be
   *  answered from it (`decisionRecovery`); another run in the same Session never is. */
  decision_id?: string;
  request?: { index: number; count: number; items?: number[] };
  state_sha256?: string;
  run_key?: string;
  /** The id its host admitted the request under before sending it, when the host admits its requests so that one the run
   *  stopped before it answered is still counted. The row settles that admission in the row's own commit: a cost fold
   *  counts an admission no row names, and never one a row names. */
  admission?: string;
  /** How the cost was reached (reported by the provider, estimated by the host, unknown), when the judge said. */
  cost_basis?: "reported" | "estimate" | "unknown";
};

/** The keyed form: one document per row, of the same kind, keyed by the row's place in the run's rows (`keyOf`), written once. The
 *  document's value is exactly the row. */
const DecisionRowDoc = defineDocFamily<JsonObject, null>({ kind: DECISION_RECEIPTS_DOC, version: 1, scope: "session", family: true, initial: () => ({}), checkpointWhen: () => false });
/** How many rows the keyed form holds: its next key. A few bytes, so rewriting it at every commit costs the same at every count. */
export const DECISION_COUNT_DOC = "agentrun.decisions.count";
const DecisionCountDoc = defineDoc<{ count: number }>({ kind: DECISION_COUNT_DOC, version: 1, scope: "session", initial: () => ({ count: 0 }), checkpointWhen: () => false });
/** A keyed row's key: its place, zero-padded so the keys sort in commit order. */
export const decisionKey = (place: number): string => String(place).padStart(8, "0");

/** Commit one row, appended after every row committed before it. */
export async function appendDecision(harness: Pick<Harness, "commit">, row: DecisionRow, context: Context = BACKGROUND_CONTEXT): Promise<void> {
  const stored = JSON.parse(JSON.stringify(row)) as JsonObject;
  await harness.commit(async (tx) => {
    const count = await tx.doc(DecisionCountDoc);
    const place = count.count;
    count.count = place + 1;
    Object.assign(await tx.doc(DecisionRowDoc, decisionKey(place), null), stored);
  }, context);
}

/** Every row the run's Session holds, in commit order. */
export async function readDecisions(read: DocumentReader, context: Context = BACKGROUND_CONTEXT): Promise<DecisionRow[]> {
  return (await readDecisionsFrom(read, 0, context)).rows;
}

/** The rows from place `from` on and the place after the last: only the new ones are read, so a reader that keeps `next`
 *  reads each row once. */
export async function readDecisionsFrom(read: Pick<DocumentReader, "snapshot">, from: number, context: Context = BACKGROUND_CONTEXT): Promise<{ rows: DecisionRow[]; next: number }> {
  const total = (await read.snapshot(DecisionCountDoc, context))?.count ?? 0;
  const rows: DecisionRow[] = [];
  for (let at = from; at < total; at += 64) {
    const batch = await Promise.all(Array.from({ length: Math.min(64, total - at) }, (_, i) => read.snapshot(DecisionRowDoc, decisionKey(at + i), context)));
    for (const doc of batch) if (doc !== undefined) rows.push(doc as unknown as DecisionRow);
  }
  return { rows, next: total };
}

/** The session documents that hold the rows of the decisions a learned workflow asked inside an agentic run (the
 *  `learned_workflow` tool): the same rows, keyed the same way, under kinds of their own. A run's workflow rows' readers
 *  (its timeline, trace, graph, a cap's meter, a decision Parallel charged) never read these: only a served usage read
 *  does, to name the model and provider of a decision's `tokens` line. */
export const LEARNED_DECISIONS_DOC = "agentrun.learned_decisions";
export const LEARNED_DECISIONS_COUNT_DOC = "agentrun.learned_decisions.count";
const LearnedRowDoc = defineDocFamily<JsonObject, null>({ kind: LEARNED_DECISIONS_DOC, version: 1, scope: "session", family: true, initial: () => ({}), checkpointWhen: () => false });
const LearnedCountDoc = defineDoc<{ count: number }>({ kind: LEARNED_DECISIONS_COUNT_DOC, version: 1, scope: "session", initial: () => ({ count: 0 }), checkpointWhen: () => false });

/** Commit one learned workflow's row, appended after every learned row committed before it. */
export async function appendLearnedDecision(harness: Pick<Harness, "commit">, row: DecisionRow, context: Context = BACKGROUND_CONTEXT): Promise<void> {
  const stored = JSON.parse(JSON.stringify(row)) as JsonObject;
  await harness.commit(async (tx) => {
    const count = await tx.doc(LearnedCountDoc);
    const place = count.count;
    count.count = place + 1;
    Object.assign(await tx.doc(LearnedRowDoc, decisionKey(place), null), stored);
  }, context);
}
