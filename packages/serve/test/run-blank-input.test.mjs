// A run a caller starts with an input that says nothing (its content empty, or spaces and line breaks alone, and no other
// field or file) is refused 422 at input.content before anything is held or launched: it has no message to work on. The
// Claude CLI sends the model "(no content)" for an empty one, a gateway that drops an empty message then sends its
// provider none ("messages: at least one message is required"), and a blank one makes no model call at all and ends with
// no answer. A trigger's target may keep an empty content, since its firing adds its own line, and so may a pane, a session
// a person types into (agent-workspace.test.mjs starts panes with one).
import assert from "node:assert/strict";
import { test } from "node:test";
import { blankInputIssue } from "../dist/validate.js";
import { agent, serve } from "./support.mjs";

test("an input whose content is blank and that gives no other field says nothing; any other input says something", () => {
  for (const input of [{ content: "" }, { content: "   " }, { content: "\n\t \n" }, {}, { content: "", other: undefined }]) {
    assert.deepEqual(blankInputIssue(input), { field: "input.content", reason: "missing", message: "input.content is empty: a run needs a message to work on", fix: "Send the run's message in input.content." }, JSON.stringify(input));
  }
  for (const input of [{ content: "hi" }, { content: " . " }, { content: "", company: "Stripe" }, { company: "Stripe" }, { content: "", limit: 0 }]) {
    assert.equal(blankInputIssue(input), undefined, JSON.stringify(input));
  }
});

test("POST /agents/{id}/runs refuses a blank input 422 at input.content and starts no run; a run with a message starts", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("alpha"))).status, 201);
  for (const content of ["", "  ", "\n"]) {
    const refused = await api("POST", "/agents/alpha/runs", { input: { content } });
    assert.equal(refused.status, 422, `${JSON.stringify(content)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error.code, "input_invalid");
    assert.deepEqual(refused.body.error.fields.map((f) => [f.field, f.reason]), [["input.content", "missing"]]);
  }
  assert.equal((await api("GET", "/runs?agent=alpha")).body.runs.length, 0, "no run was started");
  const started = await api("POST", "/agents/alpha/runs", { input: { content: "Say hi." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
});
