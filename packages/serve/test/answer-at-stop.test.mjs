// The journal at a stop, on SQLite and Postgres. Compare the store's read to the whole root at each message's commit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { raw, schemaOf } from "./store-target.mjs";
import { SQLITE } from "../dist/store/dialect.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { answersToOpenQuestion } from "../dist/store/sqlite/answer-at-stop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { turnStandsAtAsk } from "../dist/store-reads/journal.js";
import "../dist/run-view.js";

const words = { kind: KINDS.message, data: { role: "person", text: "Start" } };
const user = { kind: "pi.user", model: [{ role: "user", content: "Start" }] };
const input = { question: "Which room?" };
const call = (callId) => [
  { kind: KINDS.callStart, data: { callId, tool: "ask_person", input, request: 1 } },
  { kind: KINDS.callEnd, data: { callId, status: "done", output: "ok" } },
];
const piAsk = [
  { kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "q", name: "ask_person", arguments: input }] }] },
  { kind: "pi.tool-result", model: [{ role: "tool", toolCallId: "q", content: "ok" }] },
];
const phase = { kind: KINDS.turnStart };

// Each entry has a commit of its own. A string places a waiting message just before the next commit.
async function check(t, steps, expected, reads) {
  const { file } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  const dialect = schemaOf(file) ? postgresDialect(schemaOf(file)) : SQLITE;
  const entries = [], messages = [];
  for (const step of steps) {
    if (typeof step === "string") {
      const at = entries.length + 1;
      messages.push({ id: messages.length + 1, body: JSON.stringify({ text: step, journal_at: at }), at });
    } else entries.push(step);
  }
  const stands = (record) => turnStandsAtAsk(record) !== undefined;
  const said = ({ kind, data }) => kind === "pi.user" || kind === KINDS.input || (kind === KINDS.message && data?.role !== "model");
  const whole = stands(entries) ? messages.filter(({ at }) => stands(entries.slice(0, at - 1)) && !entries.slice(at - 1).some(said)).map(({ id }) => id) : [];
  assert.deepEqual(whole, expected, "the whole record");

  const rows = [...entries, { kind: KINDS.end }].map((entry, i) => [i + 11, i + 1, JSON.stringify(entry)]);
  for (let i = 0; i < rows.length; i += 250) {
    const batch = rows.slice(i, i + 250);
    await db.run(`INSERT INTO pi_entries (run_id, conversation_id, id, commit_seq, record) VALUES ${batch.map(() => "('run', 1, ?, ?, ?)").join(", ")}`, ...batch.flat());
  }
  const batches = [];
  const tx = {
    async get(...args) {
      const result = await db.get(...args);
      if (result?.record !== undefined) batches.push(1);
      return result;
    },
    async all(...args) {
      const result = await db.all(...args);
      batches.push(result.length);
      return result;
    },
  };
  assert.deepEqual(await answersToOpenQuestion(tx, "run", messages, rows.at(-1)[0], dialect), whole);
  if (reads) assert.deepEqual(batches, reads, "entries returned per read");
}

for (const [name, start, ask] of [["CLI", words, call("q")], ["Pi", user, piAsk]]) {
  const turn = [phase, start];
  test(`${name} leaves a question open`, (t) => check(t, [...turn, ...ask, "North"], [1]));
  test(`${name} takes an answer`, (t) => check(t, [...turn, ...ask, start, "Next"], []));
  test(`${name} receives a message before the question`, (t) => check(t, [...turn, "Next", ...ask], []));
  test(`${name} receives two messages on opposite sides of the question`, (t) => check(t, [...turn, "Next", ...ask, "North"], [2]));
  test(`${name} asks no question`, (t) => check(t, [...turn, "Next"], []));
}
test("a CLI call before the last input identifies a nested question as the CLI's", (t) =>
  check(t, [...call("outer"), { ...user, kind: KINDS.input }, ...call("outer/ask"), "North"], [1]));
test("nested calls alone leave a Pi record in Pi's form", (t) =>
  check(t, [...call("outer/first"), user, ...call("outer/ask"), "Next"], []));
test("a model message does not move the start of the read", (t) =>
  check(t, [words, { kind: KINDS.message, data: { role: "model", text: "Checking" } }, ...call("q"), "North"], [1], [4]));
test("a question without earlier words starts the read at the first entry", (t) =>
  check(t, [...piAsk, "North"], [1], [2]));
test("5,000 entries before the last words leave three entries to read once for both answers", (t) =>
  check(t, [...Array(5000).fill(phase), words, ...call("q"), "North", "South"], [1, 2], [3]));
test("no message past the last words leaves no entries to read", (t) =>
  check(t, [words, ...call("q"), "Next", user, ...piAsk], [], []));
