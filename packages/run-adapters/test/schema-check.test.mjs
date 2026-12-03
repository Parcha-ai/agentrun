// toolSchemaProblems: what every harness adapter refuses in a tool's input schema before a session starts, by tool
// name and JSON pointer. The cases are SCHEMA_CHECK_CASES, which each adapter's own check() test runs too.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolArgumentCheckProblem, toolArgumentProblems, toolSchemaProblems } from '@parcha/agentrun-kernel';
import { SCHEMA_CHECK_CASES } from '@parcha/agentrun-kernel/testing';

/** The JSON pointers a problem list names (`<tool>: <pointer>: <why>`). */
const pointers = (tool, problems) => problems.map((p) => {
  assert.ok(p.startsWith(`${tool}: `), `the problem names the tool: ${p}`);
  return p.slice(tool.length + 2).split(': ')[0];
});

for (const c of SCHEMA_CHECK_CASES) {
  test(`${c.name}: ${c.refusedAt.length ? `refused at ${c.refusedAt.join(', ')}` : 'used as given'}`, () => {
    assert.deepEqual(pointers('lookup', toolSchemaProblems('lookup', c.schema)), c.refusedAt);
  });
}

test('a remote $ref says which ref it was, and a refused root says what it found', () => {
  assert.match(toolSchemaProblems('t', { type: 'object', properties: { r: { $ref: 'other.json#/x' } } })[0], /other\.json#\/x/);
  assert.match(toolSchemaProblems('t', { type: 'array' })[0], /"array"/);
});

test('every place a schema is invalid is named, once each', () => {
  const problems = toolSchemaProblems('t', { type: 'object', properties: { a: { type: 'strng' }, n: { type: 'number', minimum: 'x' } }, required: 'a' });
  assert.deepEqual(pointers('t', problems).sort(), ['/properties/a/type', '/properties/n/minimum', '/required']);
});

test('a schema that is not JSON (a cycle in its objects, a BigInt) is refused at once, and the check returns', () => {
  const cyclic = { type: 'object', properties: {} };
  cyclic.properties.child = cyclic;
  const [problem, ...rest] = toolSchemaProblems('loop', cyclic);
  assert.match(problem, /^loop: \/: the schema is not JSON \(.*circular/i);
  assert.deepEqual(rest, []);
  assert.match(toolSchemaProblems('big', { type: 'object', properties: { n: { type: 'integer', maximum: 10n } } })[0], /^big: \/: the schema is not JSON/);
});

test("toolArgumentProblems: where a call's arguments break the tool's own schema, by pointer; none when they meet it", () => {
  const schema = { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { m: { type: "object", propertyNames: { pattern: "^a" } }, site: { type: "string", format: "uri" } }, required: ["m"] };
  assert.deepEqual(toolArgumentProblems(schema, { m: { ab: 1 }, site: "not a uri" }), [], "met; a format is a name, not checked; $schema read as 2020-12");
  assert.deepEqual(toolArgumentProblems(schema, { m: { zz: 1, ay: 2 } }), ['/m (the property name "zz"): must match pattern "^a"']);
  assert.deepEqual(toolArgumentProblems(schema, {}), ["/: must have required property 'm'"]);
  assert.equal(toolArgumentProblems(schema, { m: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`z${i}`, i])) }).length, 5, "at most five");
  const missing = { type: "object", properties: { a: { $ref: "#/$defs/Missing" } } };
  assert.match(toolArgumentCheckProblem(missing), /^the tool's schema could not be compiled to check its calls/);
  assert.match(toolArgumentProblems(missing, {})[0], /^\/: the tool's schema could not be compiled to check its calls/);
  assert.equal(toolArgumentCheckProblem(schema), undefined);
  // An $async schema can't be checked before the call runs: refused, never a Promise taken as met.
  const later = { $async: true, type: "object", propertyNames: { pattern: "^a" } };
  assert.match(toolArgumentCheckProblem(later), /\$async schema is checked only later/);
  assert.match(toolArgumentProblems(later, { bad: 1 })[0], /^\/: the tool's schema could not be compiled to check its calls \(an \$async schema/);
  // Two schemas with the same $id each compile (no shared instance holds the first).
  const a = { $id: "https://example.com/same", type: "object", properties: { x: { type: "string" } } };
  const b = { $id: "https://example.com/same", type: "object", properties: { x: { type: "number" } } };
  assert.deepEqual([toolArgumentProblems(a, { x: "s" }), toolArgumentProblems(b, { x: 1 })], [[], []]);
});
