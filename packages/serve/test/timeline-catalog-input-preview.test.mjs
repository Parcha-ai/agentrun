// An MCP or catalog call's `tool_use` row previews its arguments even when none of the keys a preview reads first
// (description, command, query, ...) is there: a compact JSON view of them, `{}` for none. It shows them as the rest of
// the row does, through the read's cut (store-reads/journal.ts rowCutsOnce, as the served Timeline and the run's view
// take it): a held value in a string, in a property name or as a number reads [redacted], arguments a held value is
// split across are withheld whole, and the preview keeps its bound (CAPS.preview). A built-in tool's row is unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { rowCutsOnce, servedSince } from "../dist/store-reads/journal.js";
import { CAPS, timelineOf } from "../dist/timeline/index.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

// Held values made at runtime (no credential-shaped literal for the source export): one of 32 characters in no secret's
// shape, one all digits (a numeric key, which a call can carry as a number), and one split across two arguments.
const HELD = ["Wc3M", "hT8q", "Lz5N", "rB1v", "Xe6K", "pJ4d", "Ys9G", "fA2u"].join("");
const DIGITS = ["4815", "1623", "4204"].join("");
const [HEAD, REST] = [["Zq8V", "bN3x", "LmT6", "pR2w"].join(""), ["Yk9H", "sD4f", "Gj7A", "c5Ue"].join("")];
const VALUES = [HELD, DIGITS, `${HEAD}${REST}`];
const forms = (value) => [value, Buffer.from(value).toString("base64"), encodeURIComponent(value)];
const LEAKS = [...forms(HELD), DIGITS, HEAD, REST];

// A store as rowCutsOnce keys it: its origin alone.
const store = {};
store.origin = store;
let runs = 0;

/** The `tool_use` row of one call of `name` with `args`, read as the served Timeline reads it: under the run's cut. */
const useOf = (name, args) => {
  const options = rowCutsOnce(store, `run-${++runs}`, { values: VALUES }, servedSince(store));
  const rows = timelineOf([user("Make it."), assistant([call("c1", name, args)]), result("c1", name, "ok")], options);
  const use = rows.find((row) => row.kind === "tool_use");
  assert.ok(use, JSON.stringify(rows.map((row) => row.kind)));
  return use;
};
const leaked = (row) => LEAKS.filter((form) => JSON.stringify(row).includes(form));

test("an MCP call whose arguments hold none of the preview's keys previews them as JSON, a held value in a string read [redacted]", () => {
  const use = useOf("mcp__fal__run_model", { endpoint_id: "fal-ai/flux/dev", input: { prompt: `a red fox, key ${HELD}` }, submission_key: "s-1" });
  assert.equal(use.tool_input_preview, JSON.stringify({ endpoint_id: "fal-ai/flux/dev", input: { prompt: "a red fox, key [redacted]" }, submission_key: "s-1" }));
  assert.deepEqual(leaked(use), []);
});

test("a held value as a property name, and a held numeric key sent as a number, read [redacted] in the preview", () => {
  const use = useOf("mcp:fal/run_model", { endpoint_id: "fal-ai/flux/dev", input: { [HELD]: "x", seed: Number(DIGITS) } });
  assert.ok(use.tool_input_preview, "previewed");
  assert.deepEqual(leaked(use), [], use.tool_input_preview);
  assert.equal(use.tool_input_preview, JSON.stringify({ endpoint_id: "fal-ai/flux/dev", input: { "[redacted]": "x", seed: "[redacted]" } }));
});

test("arguments a held value is split across are withheld whole: the preview reads [redacted]", () => {
  const use = useOf("mcp__fal__run_model", { endpoint_id: "fal-ai/flux/dev", input: { prompt: `see ${HEAD}`, negative_prompt: `${REST} more` } });
  assert.equal(use.tool_input_preview, "[redacted]");
  assert.deepEqual(leaked(use), []);
});

test("empty arguments preview as {}, and an empty input inside them as {}", () => {
  assert.equal(useOf("mcp__fal__run_model", {}).tool_input_preview, "{}");
  assert.equal(useOf("mcp__fal__run_model", { endpoint_id: "fal-ai/flux/dev", input: {} }).tool_input_preview, JSON.stringify({ endpoint_id: "fal-ai/flux/dev", input: {} }));
});

test("the preview keeps its bound however long the arguments, a held value past the bound never shown", () => {
  const use = useOf("mcp__fal__run_model", { endpoint_id: "fal-ai/flux/dev", input: { prompt: `${"long ".repeat(2000)}${HELD}`, more: Array.from({ length: 500 }, (_, i) => i) } });
  assert.ok(use.tool_input_preview.length <= CAPS.preview, String(use.tool_input_preview.length));
  assert.ok(use.tool_input_preview.startsWith('{"endpoint_id":"fal-ai/flux/dev","input":{"prompt":"long long'), use.tool_input_preview.slice(0, 80));
  assert.deepEqual(leaked(use), []);
});

test("a monid endpoint's call, by its catalog name or its wire name, previews its arguments the same way", () => {
  for (const name of ["monid:apify/twitter-scraper", "monid__apify__twitter-scraper"]) {
    const use = useOf(name, { handles: ["a", "b"], since_days: 7, token: HELD });
    assert.equal(use.tool_input_preview, JSON.stringify({ handles: ["a", "b"], since_days: 7, token: "[redacted]" }), name);
  }
});

test("a catalog call with a key the preview reads first keeps that preview: its value alone", () => {
  assert.equal(useOf("mcp__search__find", { query: `widgets ${HELD}`, limit: 3 }).tool_input_preview, "widgets [redacted]");
});

test("a built-in tool, and a harness's own tool (mcp__hands__), with none of the preview's keys keep no preview: what a computer types is never shown", () => {
  for (const name of ["computer", "mcp__hands__type"]) assert.equal(useOf(name, { action: "type", text: "what was typed" }).tool_input_preview, null, name);
});
