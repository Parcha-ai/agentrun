// What ask_person's result says: a full stop follows the question only where it ends in no mark of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asked } from "../dist/tools.js";

test("a question that ends in a mark of its own gets no full stop after it; any other gets one", () => {
  for (const [question, text] of [
    ["Green or blue?", "Asked the person: Green or blue? Waiting for their answer."],
    ["Pick one.", "Asked the person: Pick one. Waiting for their answer."],
    ["Ship it!", "Asked the person: Ship it! Waiting for their answer."],
    ["Or wait…", "Asked the person: Or wait… Waiting for their answer."],
    ["どちらですか？", "Asked the person: どちらですか？ Waiting for their answer."],
    ["急いで！", "Asked the person: 急いで！ Waiting for their answer."],
    ["選んでください。", "Asked the person: 選んでください。 Waiting for their answer."],
    ["Name the region", "Asked the person: Name the region. Waiting for their answer."],
    ["Which of these:", "Asked the person: Which of these:. Waiting for their answer."],
  ]) assert.equal(asked(question), text);
});

test("the mark is looked for after the cut at 500", () => {
  const kept = "a".repeat(500);
  assert.equal(asked(`${kept} and the rest?`), `Asked the person: ${kept}. Waiting for their answer.`);
  const marked = `${"a".repeat(499)}?`;
  assert.equal(asked(`${marked} and the rest`), `Asked the person: ${marked} Waiting for their answer.`);
});
