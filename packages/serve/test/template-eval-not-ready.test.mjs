// An eval grades a run on its words: one whose words can't be shown yet is read again while the server asks for it, and is
// then an error, never a run that gave no answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readWhole } from "../dist/template-eval.js";

const unshown = (poll) => ({ run_id: "r1", status: "completed", result: null, poll_after_ms: poll, text_not_ready: { retry_after_ms: 10, message: "The run finished. Its answer can't be shown yet." } });
const whole = { run_id: "r1", status: "completed", result: { final_answer: "Four." }, poll_after_ms: 0 };
const reads = (...answers) => {
  const asked = [];
  return { asked, api: async (method, path) => { asked.push(`${method} ${path}`); return { status: 200, body: answers[Math.min(asked.length, answers.length) - 1] }; } };
};

test("a run whose words come is graded on them", async () => {
  const { api, asked } = reads(unshown(5000), whole);
  assert.deepEqual(await readWhole(api, "r1", "reading run r1"), whole);
  assert.deepEqual(asked, ["GET /runs/r1", "GET /runs/r1"]);
});

test("a run whose words never come is an error once the server stops asking back", async () => {
  const { api, asked } = reads(unshown(5000), unshown(0));
  await assert.rejects(readWhole(api, "r1", "reading run r1"), /reading run r1: The run finished\. Its answer can't be shown yet\./);
  assert.equal(asked.length, 2);
});
