// A schema `pattern` runs in JavaScript's backtracking engine, where some shapes take time exponential in the string's
// length: `^(a+)+$` on 28 a's and a "!" holds the thread for seconds, and each character more doubles it. Validation
// refuses such a pattern before it tests any string against it, the workflow's input included, so neither validating
// with an input nor running the workflow ever starts the match. Patterns that can't backtrack that way still validate
// and still hold strings to them.
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { dryRunWorkflow, patternRisk, runWorkflow, validateWorkflow, WorkflowInputInvalidError, WorkflowInvalidError } from "../dist/index.js";

/** A string `^(a+)+$` takes seconds to refuse (28 a's then a "!"; the time doubles with each a). */
const HOSTILE = `${"a".repeat(28)}!`;
const flow = (pattern, extra = {}) => ({
  v: 2,
  name: "screen",
  schemas: {
    In: { type: "object", properties: { s: { type: "string", pattern } }, required: ["s"] },
    Out: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    ...extra,
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "r" },
  root: { node: "chain", steps: [{ node: "extract", label: "r", instructions: "Answer.", out: "Out", as: "r" }] },
});
/** `fn`'s result and how long it held the thread (ms). */
function timed(fn) {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
}
const runNode = async () => ({ ok: true });

test("validation with an input refuses a backtracking pattern before testing the input against it", () => {
  const { value, ms } = timed(() => validateWorkflow(flow("^(a+)+$"), { input: { s: HOSTILE } }));
  assert.ok(ms < 1_000, `validation held the thread ${Math.round(ms)} ms`);
  assert.equal(value.ok, false);
  const issue = value.issues.find((one) => one.code === "SCHEMA_INVALID" && one.path === "/schemas/In");
  assert.ok(issue, JSON.stringify(value.issues));
  assert.match(issue.message, /pattern "\^\(a\+\)\+\$" is refused: .*exponential time/);
  assert.ok(!value.issues.some((one) => one.code === "INPUT_INVALID"), "the input was never tested");
});

test("running the workflow refuses it before testing the input", async () => {
  const start = performance.now();
  await assert.rejects(runWorkflow(flow("^(a+)+$"), { s: HOSTILE }, { runNode }), WorkflowInvalidError);
  assert.ok(performance.now() - start < 1_000);
});

test("a dry run on that input fails at validation, quickly", async () => {
  const start = performance.now();
  const result = await dryRunWorkflow(flow("(\\w+\\s?)*$"), { input: { s: `${"a".repeat(28)}!` } });
  assert.ok(performance.now() - start < 1_000);
  assert.equal(result.status, "failed");
  assert.match(result.problems.join("\n"), /is refused/);
});

test("every place a schema holds a pattern is screened: nested, a patternProperties key, a child workflow's schema", () => {
  const nested = flow("^x$", { Deep: { type: "object", properties: { list: { type: "array", items: { type: "string", pattern: "(a|ab)*c" } } } } });
  assert.match(validateWorkflow(nested).errors.join("\n"), /schema "Deep": pattern "\(a\|ab\)\*c" is refused/);
  const keyed = flow("^x$", { Keyed: { type: "object", patternProperties: { "^(\\d+)+$": { type: "string" } } } });
  assert.match(validateWorkflow(keyed).errors.join("\n"), /schema "Keyed": pattern .* is refused/);
  const parent = {
    ...flow("^x$"),
    root: { node: "chain", steps: [{ node: "workflow", label: "child", as: "c", out: "Out", input: { s: "{{s}}" }, workflow: flow("^(x+x+)+y$") }, { node: "extract", label: "r", instructions: "Answer.", out: "Out", as: "r" }] },
  };
  assert.match(validateWorkflow(parent).errors.join("\n"), /child: schema "In": pattern .* is refused/);
});

test("an optional part repeated splits a run as a quantifier does: refused before the input is tested", () => {
  // `^(a?a?)+$` on 30 a's and a "!" takes seconds: each pass takes one a, two or none.
  for (const pattern of ["^(a?a?)+$", "^(?:a?b?a?)*$", "(x?x)+y"]) assert.match(patternRisk(pattern) ?? "", /inside a repeat that can match the same text more than one way/, pattern);
  const { value, ms } = timed(() => validateWorkflow(flow("^(a?a?)+$"), { input: { s: `${"a".repeat(30)}!` } }));
  assert.ok(ms < 1_000, `validation held the thread ${Math.round(ms)} ms`);
  assert.equal(value.ok, false);
  assert.ok(!value.issues.some((one) => one.code === "INPUT_INVALID"), "the input was never tested");
  // An optional part each pass must pass beside something it can't match stays unambiguous.
  for (const pattern of ["^(ab?)+$", "^(\\d{3}-?)+$", "^(?:[a-z]+:)*$"]) assert.equal(patternRisk(pattern), undefined, pattern);
});

test("a pattern nested as deep as a document may go is screened", () => {
  // 100 nested array schemas, past any depth a walk with a cut-off would read, inside the 128 a document may hold.
  let deep = { type: "string", pattern: "^(a+)+$" };
  for (let i = 0; i < 100; i++) deep = { type: "array", items: deep };
  const nested = flow("^x$", { Deep: deep });
  const start = performance.now();
  const valid = validateWorkflow(nested);
  assert.ok(performance.now() - start < 1_000);
  assert.match(valid.errors.join("\n"), /schema "Deep": pattern "\^\(a\+\)\+\$" is refused/);
});

test("a value that only looks like a schema (a const, an enum, a default) is no pattern", () => {
  const data = flow("^x$", { Data: { type: "object", const: { pattern: "^(a+)+$" }, default: { pattern: "(a|a)*" } } });
  const valid = validateWorkflow(data);
  assert.equal(valid.ok, true, JSON.stringify(valid.issues));
});

test("patterns that can't backtrack exponentially still validate and still hold strings to them", async () => {
  for (const [pattern, good, bad] of [
    ["^[a-z0-9]+(?:[.-][a-z0-9]+)*$", "agent-run.v2", "-x"],
    ["^([A-Z0-9]+-)*[A-Z0-9]+$", "AB-12-C", "AB--C"],
    ["^(\\d{1,3}\\.){3}\\d{1,3}$", "10.0.0.1", "10.0.0"],
    ["^\\d{4}(-\\d{2}(-\\d{2})?)?$", "2026-12-02", "2026-1"],
    ["^(submission|learned|https?://\\S+)$", "https://example.com/a", "ftp://x"],
    ["^\\S+@\\S+\\.\\S+$", "a@b.co", "a@b"],
    ["^\\p{Lu}[\\p{L}\\s'-]*$", "Ana María", "ana"],
    ["^#?([a-f0-9]{6}|[a-f0-9]{3})$", "#a0b1c2", "#a0"],
    ["^(?!.*//)[^/\\\\][^\\\\]*$", "a/b", "a//b"],
  ]) {
    assert.equal(patternRisk(pattern), undefined, pattern);
    assert.equal(validateWorkflow(flow(pattern), { input: { s: good } }).ok, true, pattern);
    assert.equal(validateWorkflow(flow(pattern), { input: { s: bad } }).ok, false, `${pattern} refuses ${bad}`);
    assert.equal((await runWorkflow(flow(pattern), { s: good }, { runNode })).status, "complete", pattern);
    await assert.rejects(runWorkflow(flow(pattern), { s: bad }, { runNode }), WorkflowInputInvalidError, pattern);
  }
});

test("every string format the authoring layer writes as a pattern passes the screen", () => {
  const formats = [z.email(), z.uuid(), z.guid(), z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6(), z.base64(), z.base64url(), z.cuid(), z.cuid2(), z.ulid(), z.nanoid(), z.e164(), z.emoji(), z.hostname(), z.iso.datetime(), z.iso.date(), z.iso.time(), z.iso.duration(), z.hex(), z.mac(), z.ksuid(), z.xid(), z.hash("sha256")];
  for (const format of formats) {
    const { pattern } = z.toJSONSchema(format);
    assert.equal(typeof pattern, "string");
    assert.equal(patternRisk(pattern), undefined, pattern);
  }
});

test("the shapes refused, each with why", () => {
  for (const pattern of ["^(a+)+$", "(\\w+\\s?)*$", "^(.*,){20}x", "((ab)+)+$", "(a*b*)*c", "(?:a{1,5})+$", "(?=(a+)+$)"]) {
    assert.match(patternRisk(pattern) ?? "", /inside a repeat that can match the same text more than one way/, pattern);
  }
  for (const pattern of ["(a|ab)*c", "(\\w|\\d)+$", "^(a|a){17}$"]) assert.match(patternRisk(pattern) ?? "", /alternatives that can start with the same character/, pattern);
  for (const pattern of ["(a*)\\1", "(?<x>a+)\\k<x>"]) assert.match(patternRisk(pattern) ?? "", /backreference/, pattern);
  assert.match(patternRisk(`^${"a?".repeat(200)}$`) ?? "", /could not be read \(more than 128 quantifiers\)/);
  assert.match(patternRisk(`^${"a".repeat(5_000)}$`) ?? "", /longer than the 4096 characters/);
  // One the engine can't compile is the schema compile's to report.
  assert.equal(patternRisk("(a"), undefined);
});
