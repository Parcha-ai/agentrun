// Shared by the tests of an agy pane's kept conversation: a SQLite store as agy writes one (its `steps` table, each step
// a protobuf, in WAL mode with the log not yet checkpointed), and the runner's copy of it, taken by the ACP state mirror.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { STATE_BASE, StateMirror } from "@parcha/agentrun-harness-acp";
import { AGY_STATE_PATHS, PANE_STATE } from "../dist/runner/pane-drivers.js";

export const T0 = Date.UTC(2026, 0, 1);
export const SECONDS0 = T0 / 1000;

// Protobuf's wire format, as agy's steps are written: a varint field (0), a length-delimited one (2).
export const varint = (value) => {
  const out = [];
  let v = BigInt(value);
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return Buffer.from(out);
};
export const field = (n, value) =>
  typeof value === "number" || typeof value === "bigint"
    ? Buffer.concat([varint((BigInt(n) << 3n) | 0n), varint(value)])
    : ((bytes) => Buffer.concat([varint((BigInt(n) << 3n) | 2n), varint(bytes.length), bytes]))(Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8"));
export const message = (...fields) => Buffer.concat(fields);
/** A step's payload: its type (1), its status (4), when it was made (5.1: seconds, nanos), and its own part. */
export const payload = (type, s, ...own) => message(field(1, type), field(4, 3), field(5, message(field(1, message(field(1, SECONDS0 + s), field(2, 250_000_000))))), ...own);
export const userInput = (s, text) => payload(14, s, field(19, message(field(2, text), field(3, message(field(1, text))))));
export const call = (id, name, args) => field(7, message(field(1, id), field(2, name), field(3, JSON.stringify(args))));
export const response = (s, { text, thinking, calls = [] }) => payload(15, s, field(20, message(...(text ? [field(1, text)] : []), ...(thinking ? [field(3, thinking)] : []), ...calls, field(8, text ?? ""))));
export const toolStep = (s, { output, error }) => payload(132, s, ...(error ? [field(31, message(field(2, error), field(3, error)))] : []), field(140, message(field(2, message(field(1, output ?? ""))))));
export const toolMeta = (id, name) => message(field(4, message(field(1, id), field(2, name), field(3, "{}"))));

export const CONVERSATION = ".gemini/antigravity-cli/conversations/0c5c1d2e-aaaa-bbbb-cccc-1234567890ab.db";

/** agy's home with one conversation store, open in WAL mode with its log not checkpointed (as a live agy keeps it). */
export function agyHome(t) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agy-home-"));
  mkdirSync(join(home, ".gemini/antigravity-cli/conversations"), { recursive: true });
  const db = new DatabaseSync(join(home, CONVERSATION));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  db.exec("CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))");
  db.exec("CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))");
  const put = db.prepare("INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)");
  let idx = 0;
  const step = (type, body, metadata = null) => put.run(idx++, type, metadata, body);
  db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)").run(message(field(1, message(field(19, "gemini-fixture-high")))));
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, db, step };
}

/** The mirror's records of `home` (a claim's: its base, then a take), as journal entries from `id`. */
export function mirrored(home, id, previous = []) {
  const records = [];
  const mirror = new StateMirror(home, AGY_STATE_PATHS, new Set(), previous);
  if (previous.length === 0) records.push(STATE_BASE);
  mirror.take({ append: (_stream, data) => records.push(data) });
  return records.map((data, i) => ({ id: id + i, conversationId: 1, kind: PANE_STATE, data }));
}

/** A conversation: a prompt, a call of the pane's MCP tool (the runner journals it), a call of a tool of agy's own that
 *  failed, and the answer, each response with its thinking. */
export function converse(step) {
  step(14, userInput(1, "Find the weather"));
  step(15, response(2, { thinking: "THINKING-ONE", calls: [call("call_1", "mcp_agentrun_web_fetch", { url: "https://example.com" })] }));
  step(132, toolStep(4, { output: "page" }), toolMeta("call_1", "mcp_agentrun_web_fetch"));
  step(15, response(7, { calls: [call("call_2", "read_file", { Path: "/workspace/notes.md" })] }));
  step(132, toolStep(8, { error: "file does not exist" }), toolMeta("call_2", "read_file"));
  // A command in the sandbox, through the session's own sandbox server (agentrun_files): named as pi's pane names it.
  step(15, response(8, { calls: [call("call_3", "mcp_agentrun_files_bash", { command: "echo hi" })] }));
  step(132, toolStep(9, { output: "hi" }), toolMeta("call_3", "mcp_agentrun_files_bash"));
  // A task's note: not a turn.
  step(17, payload(17, 9, field(24, message(field(1, "checkpoint")))));
  // A background task's tool step, answering no call of the conversation's: not a turn.
  step(132, toolStep(9, { output: "BACKGROUND-OUTPUT" }), toolMeta("task_call_9", "run_command"));
  step(15, response(10, { text: "It is sunny.", thinking: "THINKING-TWO" }));
}
