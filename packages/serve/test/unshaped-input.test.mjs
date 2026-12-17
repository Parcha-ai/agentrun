// A catalog tool's shapeless fields (runner/unshaped-input.ts): which fields count, and the wrapped tool's call. The
// MCP path end to end is runner-mcp.test.mjs R1c; a monid endpoint's schema under both CLI adapters is host-tools.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

const { unshapedFields, withUnshapedInput } = await import("../dist/runner/unshaped-input.js");

test("a field is shapeless when it is an object with no properties or a list with no items; a declared, closed or combined one is not", () => {
  const schema = { type: "object", properties: {
    input: { type: "object", additionalProperties: {} },
    terms: { type: "array" },
    anything: { type: "array", items: {} },
    body: { type: "object", properties: { tags: { type: "array", items: true }, name: { type: "string" } } },
    closed: { type: "object", additionalProperties: false },
    keyed: { type: "object", patternProperties: { "^x": { type: "string" } } },
    listed: { type: "array", items: { type: "string" } },
    either: { anyOf: [{ type: "object" }, { type: "string" }] },
    ref: { $ref: "#/$defs/thing" },
  } };
  assert.deepEqual(unshapedFields(schema), [{ path: ["input"], kind: "object" }, { path: ["terms"], kind: "array" }, { path: ["anything"], kind: "array" }, { path: ["body", "tags"], kind: "array" }]);
});

const SCHEMA = { type: "object", properties: { model: { type: "string" }, body: { type: "object", properties: { terms: { type: "array", title: "Terms" } } } }, required: ["model"] };
/** A tool on SCHEMA that keeps each call's arguments and answers `answer`. */
const toolOf = (answer = { text: "ok" }) => {
  const calls = [];
  return { calls, tool: { name: "scrape", description: "Scrape.", inputSchema: SCHEMA, replay: "never", call: async (args) => (calls.push(args), answer) } };
};

test("a nested list given as JSON text reaches the tool as the list; the model's arguments are left as sent", async () => {
  const { calls, tool } = toolOf();
  const wrapped = withUnshapedInput(tool);
  assert.deepEqual(wrapped.inputSchema.properties.body.properties.terms.anyOf, [{ type: "array" }, { type: "string" }]);
  assert.equal(wrapped.inputSchema.properties.body.properties.terms.title, "Terms", "its title kept");
  assert.deepEqual(SCHEMA.properties.body.properties.terms, { type: "array", title: "Terms" }, "the tool's own schema unchanged");
  const sent = { model: "m", body: { terms: '["a","b"]' } };
  await wrapped.call(sent, {});
  assert.deepEqual(calls, [{ model: "m", body: { terms: ["a", "b"] } }]);
  assert.deepEqual(sent, { model: "m", body: { terms: '["a","b"]' } });
});

test("text that is not JSON of the field's kind is refused unsent, in words that say how to send it", async () => {
  for (const terms of ["a, b", '{"a":1}']) {
    const { calls, tool } = toolOf();
    const answer = await withUnshapedInput(tool).call({ model: "m", body: { terms } }, {});
    assert.deepEqual([answer.isError, calls.length], [true, 0], terms);
    assert.match(answer.text, /^body\.terms was given as text that is not JSON for a list, so this call was not sent\./);
  }
});

test("only a failed call with a shapeless field empty gets the note; a tool with no such field is returned as it is", async () => {
  const failed = toolOf({ text: "refused: no terms", isError: true });
  assert.match((await withUnshapedInput(failed.tool).call({ model: "m", body: { terms: [] } }, {})).text, /^refused: no terms\n\nNote: `body\.terms` arrived empty\./);
  assert.equal((await withUnshapedInput(failed.tool).call({ model: "m", body: { terms: ["a"] } }, {})).text, "refused: no terms", "not empty: no note");
  assert.equal((await withUnshapedInput(toolOf().tool).call({ model: "m", body: { terms: [] } }, {})).text, "ok", "answered: no note");
  const plain = { ...toolOf().tool, inputSchema: { type: "object", properties: { q: { type: "string" } } } };
  assert.equal(withUnshapedInput(plain), plain);
});
