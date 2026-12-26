// A terminal sequence can continue across two string literals a program joins. The join must let a
// terminal read the whole sequence, so a held value shown on either side of it is withheld.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redacted, redactedCall, withheldWhole } from "../dist/key-refusal.js";
import { CALL_RESULT_CHARS, scrubUrls, timelineOf } from "../dist/timeline/index.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

const HELD = "HEADREST";
const TEXT = String.raw`'HEAD' + '\x1b' + '[31m' + 'REST'`;
const OPTIONS = {
  redact: (part) => redacted(part, [HELD]),
  holds: (whole) => withheldWhole(whole, [HELD]),
  calls: { result: CALL_RESULT_CHARS, redact: (part) => redactedCall(part, [HELD], CALL_RESULT_CHARS, scrubUrls) },
};

test("an ESC at a literal's end and a CSI at the next literal's start read as one terminal sequence: the held value is withheld in an answer and a call result", () => {
  assert.equal(withheldWhole(TEXT, [HELD]), true);

  const answer = timelineOf([user("Run it."), assistant([{ type: "text", text: TEXT }])], OPTIONS);
  assert.equal(answer.find((row) => row.kind === "final_answer")?.text, "[redacted]");

  const callRows = timelineOf([user("Run it."), assistant([call("c1", "read", { path: "notes.txt" })]), result("c1", "read", TEXT)], OPTIONS);
  assert.equal(callRows.find((row) => row.kind === "tool_result")?.tool_result_text, "[redacted]");
});

test("the space reading main uses stays beside the NUL reading, so a joined held value it withheld is withheld still", () => {
  const texts = [
    String.raw`["HEADZ","\b\b","REST"]`,
    String.raw`{"a":"HEADZ","b":"\b\b","c":"REST"}`,
    String.raw`'HEADZ' + '\b\b' + 'REST'`,
    String.raw`'HEAD\x1b' + '[' + 'REST'`,
    String.raw`['HEADR\x1b',']','EST']`,
  ];
  for (const text of texts) {
    assert.equal(withheldWhole(text, [HELD]), true, text);
    assert.equal(redacted(text, [HELD]), "[redacted]", text);
  }
});
