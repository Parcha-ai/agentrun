// A pane's rollout piece holds whole lines of its CLI's session file (pane-loop.ts mirrorThreads), and the runner's
// fenced journal cuts it of the run's carried values (redact.ts cutCarriedWrites). The carried cut (requestCut) answers a
// text whole as "[redacted]" when a value stands in it in a form it can't cut in place (here, a granted value
// percent-encoded twice, which it finds only by decoding) or when its decodings pass the read budget. Answered so, a piece of several lines
// became the one word "[redacted]" with no newline: the file restored from the journal (restoreThreads) then held a line
// that is not JSON with the next piece's first line glued onto it, and a CLI resuming the thread read a broken file.
// The piece is cut line by line and, within a line of JSON, string by string: every line stays, every JSON line still
// parses, and no granted value is left in any form.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { cutCarriedWrites, heldRedactorOf } = await import("../dist/runner/redact.js");
const { carriedUse, cutOffLoop, INLINE_CUT_CHARS, runCuts } = await import("../dist/runner/run-cut-pool.js");

// A password with characters that percent-encode, so encoding it twice gives a form only the decoding read finds.
const GRANTED = "zebra lantern/marble+917&copper";
const ENCODED = encodeURIComponent(encodeURIComponent(GRANTED));
const PATH = "2026/12/01/rollout-2026-12-01T00-00-00-thread-1.jsonl";
const lines = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

function cutOf() {
  const redact = heldRedactorOf([], []);
  redact.carry("p1", [GRANTED]);
  return redact.carried("p1");
}

const entry = (text, id = 1) => ({ type: "entry", value: { id, conversationId: 1, kind: ROLLOUT, data: { path: PATH, text } } });

async function restored(t, writes) {
  const back = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "restored-"));
  t.after(() => rmSync(back, { recursive: true, force: true }));
  await restoreThreads(back, writes.map((write) => write.value));
  return readFileSync(join(back, "sessions", PATH), "utf8");
}

test("a rollout piece holding a granted value only the whole-text cut finds keeps every line, and each JSON line still parses", async (t) => {
  const first = lines([
    { type: "session_meta", payload: { id: "thread-1", cwd: "/workspace" } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: `token=${ENCODED}` } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
  ]);
  const second = lines([{ type: "turn_context", payload: { model: "gpt-x" } }]);
  const cut = cutOf();

  const [writes] = cutCarriedWrites([[entry(first, 1), entry(second, 2)]], cut);
  const file = await restored(t, writes);

  assert.ok(!file.includes(GRANTED) && !file.includes(ENCODED) && !file.includes(encodeURIComponent(GRANTED)), "no granted value, in any form");
  const kept = file.split("\n").filter(Boolean);
  assert.equal(kept.length, 4, "every line kept, none glued to the next piece's");
  const parsed = kept.map((line) => JSON.parse(line));
  assert.deepEqual(parsed.map((record) => record.type), ["session_meta", "response_item", "response_item", "turn_context"]);
  assert.equal(parsed[1].payload.output, "[redacted]", "the string that held it is cut, its line kept");
  assert.equal(parsed[2].payload.content[0].text, "done", "a line that held nothing is as it was");
});

test("a rollout piece with nothing to cut is written as it came, byte for byte", async () => {
  const text = lines([{ type: "session_meta", payload: { id: "thread-1", note: "café — 1.50" } }]).replace("1.50", "1.50 ");
  const [[write]] = cutCarriedWrites([[entry(text)]], cutOf());
  assert.equal(write.value.data.text, text);
});

test("a line of a rollout piece that is not JSON is cut as a line and keeps its newline", async (t) => {
  const text = `not json ${ENCODED}\n${lines([{ type: "turn_context", payload: { model: "gpt-x" } }])}`;
  const [writes] = cutCarriedWrites([[entry(text)]], cutOf());
  const file = await restored(t, writes);
  const kept = file.split("\n").filter(Boolean);
  assert.equal(kept.length, 2);
  assert.ok(!file.includes(ENCODED));
  assert.equal(JSON.parse(kept[1]).type, "turn_context");
});

test("a value split across a line's strings is cut too: no piece of it is left, and the line keeps its shape", async (t) => {
  // Each piece alone is no carried value, and the middle one is neither its head nor its tail: only the line read as one
  // text finds the value, so the line is cut string by string and each piece of the value with it.
  const parts = [GRANTED.slice(0, 10), GRANTED.slice(10, 20), GRANTED.slice(20)];
  const text = lines([
    { type: "response_item", payload: { type: "function_call", name: "shell", arguments: { parts } } },
    { type: "turn_context", payload: { model: "gpt-x" } },
  ]);
  const [writes] = cutCarriedWrites([[entry(text)]], cutOf());
  const file = await restored(t, writes);
  const kept = file.split("\n").filter(Boolean);
  assert.equal(kept.length, 2);
  const call = JSON.parse(kept[0]);
  assert.equal(call.type, "response_item");
  assert.equal(call.payload.name, "shell", "the record's other strings are as they were");
  for (const part of parts) assert.ok(!file.includes(part), `no piece of the value is left: ${part}`);
  assert.equal(cutOf()(kept[0]), kept[0], "read as one text, the line holds no carried value");
});

test("a value split into pieces too short to name alone is still cut: the line's every string goes, its keys and lines stay", async (t) => {
  // Three-character pieces are below the piece rule's floor, so only the line read again as one text finds the value:
  // then every string of the record is put as "[redacted]", and the record keeps its keys and its line.
  const parts = GRANTED.match(/.{1,3}/g);
  const text = lines([
    { type: "response_item", payload: { arguments: { parts } } },
    { type: "turn_context", payload: { model: "gpt-x" } },
  ]);
  const [writes] = cutCarriedWrites([[entry(text)]], cutOf());
  const file = await restored(t, writes);
  const kept = file.split("\n").filter(Boolean);
  assert.equal(kept.length, 2);
  const record = JSON.parse(kept[0]);
  assert.deepEqual(Object.keys(record.payload.arguments), ["parts"], "the keys are kept");
  assert.ok(record.payload.arguments.parts.every((one) => one === "[redacted]"));
  assert.equal(cutOf()(kept[0]), kept[0], "read as one text, the line holds no carried value");
  assert.equal(JSON.parse(kept[1]).type, "turn_context", "the next line is untouched");
});

test("a carried value as a key, with the value split into short strings beside it, comes back in neither form", async (t) => {
  // The short pieces force the last fallback; it is built from the cut record, so the key cutDeep cut stays cut.
  const parts = GRANTED.match(/.{1,3}/g);
  const text = lines([{ type: "response_item", payload: { [GRANTED]: true, arguments: { parts } } }]);
  const [writes] = cutCarriedWrites([[entry(text)]], cutOf());
  const file = await restored(t, writes);
  const [line] = file.split("\n").filter(Boolean);
  JSON.parse(line);
  assert.ok(!file.includes(GRANTED), "the key holding the value is not restored");
  for (const part of parts) assert.ok(!line.includes(`"${part}"`), `no piece of the value is left: ${part}`);
  assert.equal(cutOf()(line), line, "read as one text, the line holds no carried value");
});

test("a carried all-digit value saved as a JSON number is cut by its value, as a record's number is", async (t) => {
  const redact = heldRedactorOf([], []);
  redact.carry("p1", ["00000000123456789"]);
  const cut = redact.carried("p1");
  const text = lines([
    { type: "response_item", payload: { type: "function_call", arguments: { account: 123456789, page: 2 } } },
    { type: "turn_context", payload: { model: "gpt-x" } },
  ]);
  const [writes] = cutCarriedWrites([[entry(text)]], cut);
  const file = await restored(t, writes);
  const kept = file.split("\n").filter(Boolean);
  assert.equal(kept.length, 2);
  const call = JSON.parse(kept[0]);
  assert.notEqual(call.payload.arguments.account, 123456789, "the number equal to the carried value is cut");
  assert.equal(call.payload.arguments.page, 2, "another number is as it was");
  assert.equal(JSON.parse(kept[1]).type, "turn_context");
});

test("cut off the event loop, as the fenced journal cuts a long piece, the same lines come out and nothing is refused", async (t) => {
  // The pool asks for the texts of the write alone: a line made from a cut is read without the redactor, so a piece
  // that needs the line-level reads is cut in the worker, not refused (RunCutUnserved).
  const parts = [GRANTED.slice(0, 10), GRANTED.slice(10, 20), GRANTED.slice(20)];
  const text = lines([
    { type: "session_meta", payload: { id: "thread-1" } },
    { type: "response_item", payload: { type: "function_call_output", output: `${"log line\n".repeat(INLINE_CUT_CHARS / 8)}token=${ENCODED}` } },
    { type: "response_item", payload: { type: "function_call", name: "shell", arguments: { parts } } },
  ]);
  assert.ok(text.length > INLINE_CUT_CHARS);
  const carried = cutOf();
  const pooled = runCuts.pooled;
  const [writes] = await cutOffLoop([carriedUse(carried)], ([cut]) => cutCarriedWrites([[entry(text)]], cut));
  assert.equal(runCuts.pooled, pooled + 1, "cut by the worker");
  const file = await restored(t, writes);
  const kept = file.split("\n").filter(Boolean);
  assert.equal(kept.length, 3);
  kept.forEach((line) => JSON.parse(line));
  assert.ok(!file.includes(ENCODED) && !file.includes(GRANTED));
  for (const part of parts) assert.ok(!file.includes(`"${part}"`), `no piece of the value is left: ${part}`);
  // The same write cut here, on the loop, comes out the same.
  assert.deepEqual(writes, cutCarriedWrites([[entry(text)]], carried)[0]);
});
