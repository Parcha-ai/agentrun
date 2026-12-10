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
