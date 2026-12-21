// An agy pane's conversation, read from the copy of agy's own conversation stores the runner keeps in the run's journal
// (runner/pane-loop.ts: PANE_STATE records, the ACP state mirror's, of the files AGY_STATE_PATHS names). agy keeps each
// conversation in a SQLite store of its own, `.gemini/antigravity-cli/conversations/<id>.db`, one row of `steps` per
// step, its `step_payload` a protobuf: field 1 the step's type, field 5 its metadata (5.1 when it was made: seconds,
// nanos), and one field for each type's own part. A person's input (type 14) holds its words at 19.2; a model's
// response (type 15) its text at 20.1, its thinking at 20.3 (not shown, as no reader shows thinking) and each tool call
// at 20.7 (1 its id, 2 its name, 3 its arguments as JSON); a tool's step (type 132) names its call in the step's
// `metadata` (4.1 its id, 4.2 its name), its output at 140.2.1, a failure's words at 31.2. Every other step (a task's note, a
// checkpoint) is left out. Read from agy 1.5.14 to 1.5.25; a store of another shape shows nothing of itself.
//
// The store is read from its bytes in memory (node:sqlite's deserialize into a connection of no file), with SELECTs alone:
// nothing is opened or written on a disk, and the image is dropped when it is read (scripts/store-sql-guard.test.mjs
// IMAGES).
import type { Session, Turn } from "@parcha/agentrun-import";

/** What the timeline reads of a conversation: its turns, and the model its requests named. */
export type Conversation = Pick<Session, "turns" | "model">;

/** A conversation store's path in agy's home, as the mirror records it. */
export const AGY_CONVERSATION = /^\.gemini\/antigravity-cli\/conversations\/[A-Za-z0-9-]{1,100}\.db$/;

const USER_INPUT = 14;
const RESPONSE = 15;
const TOOL = 132;

/** A call of the session's own sandbox server as agy names it, `mcp_<server>_<tool>` of runner/pty-pane.ts SANDBOX_MCP
 *  (`agentrun_files`). Its tools are pi's own (runner/pane-mcp.ts: read, write, edit and bash, run in the sandbox), so the
 *  timeline names the call by its tool, as a pi run's calls are named, and draws it the same: bash as "Ran `…`", not "Using tool: mcp_…". */
const SANDBOX_CALL = /^mcp_agentrun_files_([a-z][a-z0-9_]*)$/;

/** A tool's name as the timeline says it: a sandbox call by its own tool's name, any other as agy named it. */
export const agyToolName = (name: string): string => SANDBOX_CALL.exec(name)?.[1] ?? name;

type Field = { readonly n: number; readonly v: bigint | Buffer };

/** The fields of a protobuf message, in order; undefined when `bytes` is not one (a field's bytes running past its end, a
 *  wire type protobuf retired). */
export function protoFields(bytes: Uint8Array): Field[] | undefined {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Field[] = [];
  let i = 0;
  const varint = (): bigint | undefined => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (i >= buf.length) return undefined;
      const byte = buf[i++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    return undefined;
  };
  while (i < buf.length) {
    const key = varint();
    if (key === undefined) return undefined;
    const n = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      const v = varint();
      if (v === undefined) return undefined;
      out.push({ n, v });
    } else if (wire === 2) {
      const length = varint();
      if (length === undefined || i + Number(length) > buf.length) return undefined;
      out.push({ n, v: buf.subarray(i, i + Number(length)) });
      i += Number(length);
    } else if (wire === 1 || wire === 5) {
      i += wire === 1 ? 8 : 4;
      if (i > buf.length) return undefined;
    } else return undefined;
  }
  return out;
}

/** The message at `path` (field numbers, each the first of its number) in `bytes`; undefined where there is none. */
function at(bytes: Uint8Array | undefined, ...path: number[]): Field["v"] | undefined {
  let here: Field["v"] | undefined = bytes === undefined ? undefined : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const n of path) {
    if (!Buffer.isBuffer(here)) return undefined;
    here = protoFields(here)?.find((field) => field.n === n)?.v;
  }
  return here;
}
const textAt = (bytes: Uint8Array | undefined, ...path: number[]): string | undefined => {
  const v = at(bytes, ...path);
  return Buffer.isBuffer(v) ? v.toString("utf8") : undefined;
};
const numberAt = (bytes: Uint8Array | undefined, ...path: number[]): number | undefined => {
  const v = at(bytes, ...path);
  return typeof v === "bigint" ? Number(v) : undefined;
};

/** When a step was made (ms): its metadata's 5.1, seconds and nanos. */
function madeAt(payload: Uint8Array): number | undefined {
  const seconds = numberAt(payload, 5, 1, 1);
  return seconds === undefined ? undefined : seconds * 1000 + Math.floor((numberAt(payload, 5, 1, 2) ?? 0) / 1e6);
}

/** A response's tool calls (20.7, each: 1 its id, 2 its name, 3 its arguments as JSON). */
function callsOf(response: Buffer): Extract<Turn, { role: "assistant" }>["calls"] {
  const calls: Extract<Turn, { role: "assistant" }>["calls"] = [];
  for (const field of protoFields(response) ?? []) {
    if (field.n !== 7 || !Buffer.isBuffer(field.v)) continue;
    const id = textAt(field.v, 1);
    const name = textAt(field.v, 2);
    if (!id || !name) continue;
    let args: unknown;
    try {
      args = JSON.parse(textAt(field.v, 3) ?? "{}");
    } catch {
      args = undefined;
    }
    calls.push({ type: "toolCall", id, name: agyToolName(name), arguments: args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {} });
  }
  return calls;
}

type Row = { readonly step_type: unknown; readonly step_payload: unknown; readonly metadata: unknown };
const bytesOf = (v: unknown): Uint8Array | undefined => (v instanceof Uint8Array ? v : undefined);

/** The turns of one conversation store's `steps`, in their order. A step that says no time takes the one before it. A
 *  tool's step answers a call of a response before it; one that answers none (a background task's, agy's own
 *  bookkeeping) is no turn of the conversation. */
export function agyTurns(rows: Iterable<Row>): Turn[] {
  const turns: Turn[] = [];
  const asked = new Set<string>();
  let last = 0;
  for (const row of rows) {
    const payload = bytesOf(row.step_payload);
    if (!payload) continue;
    const when = (last = madeAt(payload) ?? last);
    const type = Number(row.step_type);
    if (type === USER_INPUT) {
      const text = textAt(payload, 19, 2);
      if (text) turns.push({ role: "user", text, at: when });
    } else if (type === RESPONSE) {
      const response = at(payload, 20);
      if (!Buffer.isBuffer(response)) continue;
      const text = textAt(response, 1) ?? "";
      const calls = callsOf(response);
      for (const each of calls) asked.add(each.id);
      if (text || calls.length) turns.push({ role: "assistant", text, calls, at: when });
    } else if (type === TOOL) {
      const metadata = bytesOf(row.metadata);
      const callId = textAt(metadata, 4, 1);
      const name = textAt(metadata, 4, 2);
      if (!callId || !name || !asked.has(callId)) continue;
      const failed = at(payload, 31) !== undefined;
      const text = (failed ? textAt(payload, 31, 2) : undefined) ?? textAt(payload, 140, 2, 1) ?? "";
      turns.push({ role: "toolResult", callId, name: agyToolName(name), text, isError: failed, at: when });
    }
  }
  return turns;
}

/** The model agy named in its last request (gen_metadata's 1.19, as `google/<id>`); undefined when it named none. */
function modelOf(rows: Iterable<{ readonly data: unknown }>): string | undefined {
  let model: string | undefined;
  for (const row of rows) model = textAt(bytesOf(row.data), 1, 19) || model;
  return model ? `google/${model}` : undefined;
}

/** SQLite's file header says a WAL store in bytes 18 and 19 (2, 2): an image opened in memory has no log beside it, so it
 *  is read as the rollback store it is (1, 1), its pages as the mirror folded them. */
function asRollback(bytes: Buffer): Buffer {
  if (bytes.length < 100 || bytes[18] !== 2 || bytes[19] !== 2) return bytes;
  const copy = Buffer.from(bytes);
  copy[18] = 1;
  copy[19] = 1;
  return copy;
}

/** node:sqlite's open of a store's image in memory (Node 24's DatabaseSync.deserialize, which @types/node 22 does not
 *  name). */
type Deserializes = { deserialize(bytes: Uint8Array): void };

/** The conversation of one conversation store's image (`bytes`); null when it is no store agy wrote (or this Node opens
 *  no image in memory). */
export async function agyConversation(bytes: Buffer): Promise<Conversation | null> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:", { readOnly: true });
  try {
    (db as unknown as Deserializes).deserialize(asRollback(bytes));
    const turns = agyTurns(db.prepare("SELECT step_type, step_payload, metadata FROM steps ORDER BY idx").iterate() as Iterable<Row>);
    let model: string | undefined;
    try {
      model = modelOf(db.prepare("SELECT data FROM gen_metadata ORDER BY idx").iterate() as Iterable<{ data: unknown }>);
    } catch {
      model = undefined;
    }
    return { turns, ...(model ? { model } : {}) };
  } catch {
    return null;
  } finally {
    db.close();
  }
}
