// An `llm` call whose model writes no text still answers (an empty write-up is an answer, not a failure), and says so: its
// answer carries a warning that names how the model stopped, which the run's drawer shows on the call. Faux models, no
// key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { completer, LLM_OUTPUT_SCHEMA } from "../dist/llm.js";

const answering = (content, stopReason) => completer({ getModel: (provider, id) => ({ provider, id }), completeSimple: async () => ({ content, stopReason }) }, () => ({ provider: "faux", modelId: "m" }), "medium");

test("a model that writes no text answers \"\" with a warning naming how it stopped; one that writes text has none", async () => {
  const signal = () => AbortSignal.timeout(1000);
  const empty = await answering([], "length")({ prompt: "x" }, signal());
  assert.equal(empty.text, "");
  assert.equal(empty.warning, "The model wrote no text (it stopped: length).");
  const blank = await answering([{ type: "text", text: "  \n" }, { type: "thinking", thinking: "…" }], "stop")({ prompt: "x" }, signal());
  assert.equal(blank.warning, "The model wrote no text (it stopped: stop).", "whitespace alone is no text");
  const said = await answering([{ type: "text", text: "A report." }], "stop")({ prompt: "x" }, signal());
  assert.equal(said.text, "A report.");
  assert.equal(Object.hasOwn(said, "warning"), false);
  assert.deepEqual(LLM_OUTPUT_SCHEMA.properties.warning, { type: "string", description: "Present only when the model wrote no text: says so, and how the model stopped." });
});
