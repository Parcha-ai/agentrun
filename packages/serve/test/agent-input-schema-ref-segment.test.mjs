// An input schema's own fields' propertyNames (its x-own-fields, or its propertyNames) may name its definitions by a
// JSON Pointer whose segments are percent-encoded (#/$defs/a%20b). A segment that does not decode (a stray %, a cut
// UTF-8 sequence) names nothing, as a missing one does: the definition is refused by field, in the words of any
// reference that names nothing, never a 500 that a client would take as worth sending again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inputIssues, inputSchemaIssues, inputSchemaOf } from "../dist/validate.js";
import { agent, serve } from "./support.mjs";

const UNDECODABLE = ["#/%ZZ", "#/%E0%A4%A"];
const COMPANY = { type: "object", properties: { company: { type: "string" } }, $defs: { "a b": { enum: ["company"] } } };
const ownNames = (ref) => ({ ...COMPANY, "x-own-fields": { propertyNames: { $ref: ref } } });

test("a reference with a segment that does not decode names nothing: the schema is refused by field, never a throw", () => {
  for (const ref of UNDECODABLE) {
    const issues = inputSchemaIssues(ownNames(ref));
    assert.deepEqual(issues.map((i) => [i.field, i.reason]), [["definition.input_schema.propertyNames", "bad_format"]], ref);
    assert.match(issues[0].message, new RegExp(`its \\$ref ${JSON.stringify(ref).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} names nothing there`), ref);
    assert.match(issues[0].fix ?? "", /\$defs/, ref);
  }
});

test("a reference whose segments decode still names its definition: #/$defs/a%20b is a b", () => {
  const schema = ownNames("#/$defs/a%20b");
  assert.deepEqual(inputSchemaIssues(schema), []);
  const inForce = inputSchemaOf(schema);
  assert.deepEqual(inputIssues({ company: "Acme" }, inForce), [], "an own field the definition names is taken");
  assert.notDeepEqual(inputIssues({ other: "Acme" }, inForce), [], "one it does not name is refused");
});

test("a definition saved with such a reference is answered 422 by field, not retryable; a decodable one is saved and runs", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  for (const ref of UNDECODABLE) {
    const answer = await api("POST", "/agents", agent(`ref-${UNDECODABLE.indexOf(ref)}`, { input_schema: ownNames(ref) }));
    assert.equal(answer.status, 422, JSON.stringify(answer.body));
    assert.equal(answer.body.error.code, "input_invalid", JSON.stringify(answer.body));
    assert.ok(answer.body.error.retryable !== true, `not retryable: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(answer.body.error.fields.map((f) => [f.field, f.reason]), [["definition.input_schema.propertyNames", "bad_format"]]);
  }
  const saved = await api("POST", "/agents", agent("ref-ok", { input_schema: ownNames("#/$defs/a%20b") }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const started = await api("POST", "/agents/ref-ok/runs", { input: { company: "Acme", content: "Go." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
});
