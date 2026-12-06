// The precompiled 2020-12 meta-schema check (dist/metaschema-2020.js, generated at build time by
// scripts/build-metaschema.mjs) against a live Ajv's validateSchema, the check toolSchemaProblems ran before: on every
// schema the schema-check tests use, the same verdict and the same error objects. A validator built from another draft
// must fail the same comparison, so the comparison is shown able to tell two meta-schemas apart.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { COMPUTER_TOOL_SCHEMAS } from '@parcha/agentrun-kernel/kernel';
import { SCHEMA_CHECK_CASES } from '@parcha/agentrun-kernel/testing';
import precompiled from '../dist/metaschema-2020.js';

const require = createRequire(import.meta.url);
const { Ajv2020 } = require('ajv/dist/2020.js');
const { default: Ajv } = require('ajv');

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Every schema toolSchemaProblems is tested on, as it hands each to the meta-schema check: without `$schema`. */
const FIXTURES = [
  ...SCHEMA_CHECK_CASES.map((c) => [c.name, c.schema]),
  ...Object.entries(COMPUTER_TOOL_SCHEMAS).map(([name, schema]) => [`computer tool ${name}`, schema]),
  ['three bad places', { type: 'object', properties: { a: { type: 'strng' }, n: { type: 'number', minimum: 'x' } }, required: 'a' }],
  ['a remote $ref', { type: 'object', properties: { r: { $ref: 'other.json#/x' } } }],
  ['draft-07 with propertyNames and format', { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { m: { type: 'object', propertyNames: { pattern: '^a' } }, site: { type: 'string', format: 'uri' } }, required: ['m'] }],
  ['an $async schema', { $async: true, type: 'object', propertyNames: { pattern: '^a' } }],
  // Where 2020-12 and draft-07 part: items as a list, prefixItems, $defs against definitions, dependentRequired.
  ['items as a list (draft-07 tuples)', { type: 'object', properties: { t: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] } } }],
  ['prefixItems that is not a list', { type: 'object', properties: { t: { type: 'array', prefixItems: { type: 'string' } } } }],
  ['prefixItems and items', { type: 'object', properties: { t: { type: 'array', prefixItems: [{ type: 'string' }], items: false } } }],
  ['dependentRequired with a number', { type: 'object', dependentRequired: { a: [1] } }],
  ['$defs that is a list', { type: 'object', $defs: [{ type: 'string' }] }],
  ['unevaluatedProperties as a string', { type: 'object', unevaluatedProperties: 'no' }],
  ['$dynamicRef and $dynamicAnchor', { type: 'object', $dynamicAnchor: 'node', properties: { c: { $dynamicRef: '#node' } } }],
  ['$anchor with a bad name', { type: 'object', $anchor: '1bad' }],
  ['enum that is empty', { type: 'object', properties: { e: { enum: [] } } }],
  ['const and enum of objects', { type: 'object', properties: { e: { enum: [{ a: 1 }, { a: 1 }] }, k: { const: { b: [1, 2] } } } }],
  ['required with duplicates', { type: 'object', required: ['a', 'a'] }],
  ['type list with a bad name', { type: 'object', properties: { u: { type: ['string', 'nul'] } } }],
  ['a boolean subschema', { type: 'object', properties: { yes: true, no: false } }],
  ['a deep bad keyword', { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'array', items: { maxLength: -1 } } } } } }],
].filter(([, schema]) => isPlain(schema)).map(([name, { $schema: _dialect, ...body }]) => [name, body]);

/** What a check made of `body`: its verdict and error objects, or the kind of error it threw (a schema thousands of
 *  objects deep overflows the stack, and toolSchemaProblems refuses it at "/" for that). */
function outcome(check, errorsOf, body) {
  try {
    return { valid: check(body), errors: errorsOf() ?? null };
  } catch (error) {
    return { threw: error?.name };
  }
}

/** Where `validate` (a meta-schema check: true or false, its errors on `.errors`) disagrees with a live Ajv 2020-12
 *  validateSchema, built as toolSchemaProblems built it, on FIXTURES. */
function disagreements(validate) {
  const out = [];
  for (const [name, body] of FIXTURES) {
    const live = new Ajv2020({ strict: false, allErrors: true });
    const expected = outcome((b) => live.validateSchema(b), () => live.errors, body);
    const actual = outcome(validate, () => validate.errors, body);
    try {
      assert.deepStrictEqual(actual, expected);
    } catch {
      out.push(name);
    }
  }
  return out;
}

test('the fixtures hold valid and invalid schemas both, and every schema-check case', () => {
  const live = new Ajv2020({ strict: false, allErrors: true });
  const verdicts = FIXTURES.map(([, body]) => outcome((b) => live.validateSchema(b), () => live.errors, body));
  for (const kind of [{ valid: true }, { valid: false }, { threw: 'RangeError' }]) {
    assert.ok(verdicts.some((v) => Object.entries(kind).every(([k, x]) => v[k] === x)), `some fixture gives ${JSON.stringify(kind)}`);
  }
  assert.ok(FIXTURES.length >= SCHEMA_CHECK_CASES.filter((c) => isPlain(c.schema)).length + Object.keys(COMPUTER_TOOL_SCHEMAS).length);
});

test('the precompiled 2020-12 meta-schema check agrees with a live Ajv on every fixture: same verdict, same error objects', () => {
  assert.deepEqual(disagreements(precompiled), []);
});

test('a meta-schema check built from another draft (draft-07) fails the same comparison', () => {
  const draft07 = new Ajv({ strict: false, allErrors: true }).getSchema('http://json-schema.org/draft-07/schema');
  assert.ok(draft07, 'ajv has the draft-07 meta-schema');
  const found = disagreements(draft07);
  assert.ok(found.includes('items as a list (draft-07 tuples)'), `the comparison tells the drafts apart (it found: ${found.join('; ')})`);
});
