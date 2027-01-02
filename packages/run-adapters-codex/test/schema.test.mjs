// What Codex 0.164.0 does to a tool's schema (measured on the pinned binary, in test/fixtures/schema-column.json): it
// drops the keywords the adapter DESCRIBES in the tool's description, and drops or retypes the shapes the adapter REFUSES
// when the session is checked. Nothing else changes, so there is no silent difference.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { toolSchemaProblems } from '@parcha/agentrun-kernel';
import { hostToolDefs } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore, SCHEMA_CHECK_CASES } from '@parcha/agentrun-kernel/testing';
import { codexAdapter, codexSchemaProblems as codexSchemaProblemsOfPackage } from '@parcha/agentrun-harness-codex';
import { argumentsChecked } from '../dist/adapter.js';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { codexSchemaProblems, describeDropped, describedDescription, DESCRIBED_HEADING, stripDescribed } from '../dist/schema.js';
import * as schemaModule from '../dist/schema.js';
import { CLASSIC_MODEL, codeModeOffer, exec } from './offer.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const P = (inner) => ({ type: 'object', properties: { p: inner } });
/** Every JSON type: what a position with none is offered as. */
const ANY_TYPE = ['string', 'number', 'boolean', 'object', 'array', 'null'];

test('each structural shape Codex drops or retypes is refused, by tool, JSON pointer and keyword', () => {
  const refused = {
    'tuple items': [P({ type: 'array', items: [{ type: 'string' }, { type: 'number' }] }), '/properties/p/items', 'items (an array)'],
    prefixItems: [P({ type: 'array', prefixItems: [{ type: 'string' }] }), '/properties/p/prefixItems', 'prefixItems'],
    patternProperties: [P({ type: 'object', patternProperties: { '^a': { type: 'string' } } }), '/properties/p/patternProperties', 'patternProperties'],
    if: [P({ type: 'object', if: { properties: { a: { type: 'string' } } }, then: { required: ['b'] } }), '/properties/p/if', 'if/then/else'],
    then: [P({ type: 'object', then: { required: ['b'] } }), '/properties/p/then', 'if/then/else'],
    else: [P({ type: 'object', else: { required: ['b'] } }), '/properties/p/else', 'if/then/else'],
    'an object in enum': [P({ enum: ['a', { b: 1 }] }), '/properties/p/enum', 'enum with a non-scalar value'],
    'an array in enum': [P({ enum: [[1]] }), '/properties/p/enum', 'enum with a non-scalar value'],
    'an object const': [P({ const: { a: 1 } }), '/properties/p/const', 'enum with a non-scalar value'],
    'an enum of integers with no type': [P({ enum: [1, 2, 3] }), '/properties/p/enum', 'enum with non-string values and no type (Codex types it string)'],
    'a numeric const with no type': [P({ const: 5 }), '/properties/p/const', 'enum with non-string values and no type (Codex types it string)'],
    'items true': [P({ type: 'array', items: true }), '/properties/p/items', 'items (a boolean)'],
    'allOf with constraints in a member': [P({ allOf: [{ type: 'string' }, { minLength: 2 }] }), '/properties/p/allOf', 'allOf with constraints in its members'],
  };
  for (const [name, [schema, pointer, keyword]] of Object.entries(refused)) {
    assert.deepEqual(codexSchemaProblems('lookup', schema), [`lookup: ${pointer}: ${keyword} is not supported by Codex 0.164.0 (it drops or retypes it)`], name);
  }
});

/** An input shaped as monid's exa/answer pin (monid.ts inputSchema): `body.outputSchema`, the JSON Schema the caller
 *  hands Exa, is a record of any keys, `propertyNames` beside `additionalProperties` (the pointer staging refused). */
const EXA = { type: 'object', additionalProperties: false, properties: { body: { type: 'object', properties: { query: { type: 'string', minLength: 1 }, outputSchema: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} } }, required: ['query'] } }, required: ['body'] };

test('propertyNames, contains (with minContains, maxContains), dependentRequired and not are only dropped by Codex: accepted, described in words, and the node keeps its type', () => {
  const rows = JSON.parse(readFileSync(new URL('./fixtures/schema-column.json', import.meta.url), 'utf8')).rows;
  for (const source of ['codex-probe: contains', 'codex-probe: dependentRequired', 'codex-probe: propertyNames', 'edge: not']) {
    const row = rows.find((r) => r.source === source);
    assert.deepEqual(codexSchemaProblems('t', row.schema), [], `${source}: accepted`);
    assert.deepEqual(row.forwarded, stripDescribed(row.schema), `${source}: Codex forwarded the original less exactly that keyword`);
    assert.equal(row.argsIntact, true, `${source}: the call's arguments came back intact`);
  }
  assert.deepEqual(codexSchemaProblems('monid_exa_answer', EXA), [], "monid's exa/answer input is no refusal");
  const shapes = {
    'a name rule': [P({ type: 'object', propertyNames: { pattern: '^a' } }), ['p: object, property names match {"pattern":"^a"}']],
    'names from a list': [P({ type: 'object', propertyNames: { enum: ['a', 'b'] }, additionalProperties: { type: 'number' } }), ['p: object, property names match {"enum":["a","b"]}']],
    'no properties': [P({ type: 'object', propertyNames: false }), ['p: object, no properties']],
    'a rule every name meets (a record of any keys) says nothing': [EXA, ['body.query: string, at least 1 characters']],
    'a rule that binds the keys (the exa/search shape) is named where it sits': [P({ type: 'object', properties: { body: { type: 'object', properties: { outputSchema: { type: 'object', propertyNames: { pattern: '^[a-z_]+$' }, additionalProperties: {} } } } } }), ['p.body.outputSchema: object, property names match {"pattern":"^[a-z_]+$"}']],
    'contains': [P({ type: 'array', items: { type: 'string' }, contains: { const: 'a' } }), ['p: array, at least 1 item matches {"const":"a"}']],
    'contains, counted': [P({ type: 'array', items: { type: 'number' }, contains: { type: 'number', const: 1 }, minContains: 2, maxContains: 3 }), ['p: array, at least 2 and at most 3 items match {"type":"number","const":1}']],
    'contains, at most': [P({ type: 'array', items: { type: 'string' }, contains: { const: 'a' }, minContains: 0, maxContains: 1 }), ['p: array, at most 1 item matches {"const":"a"}']],
    'contains, of none': [P({ type: 'array', items: { type: 'string' }, contains: { const: 'a' }, minContains: 0 }), []],
    'dependentRequired': [{ type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } }, dependentRequired: { a: ['b', 'c'], b: ['c'] } }, ['(the whole value): object, when a is given, b and c are required too; when b is given, c is required too']],
    'not beside a type on a nested field': [{ type: 'object', properties: { user: { type: 'object', properties: { name: { type: 'string', not: { const: 'root' } } }, required: ['name'] } }, required: ['user'] }, ['user.name: string, must not match {"const":"root"}']],
    'not with no type': [P({ not: { type: 'string' } }), ['p: must not match {"type":"string"}']],
    'not: false says nothing': [P({ type: 'string', not: false }), []],
  };
  for (const [name, [schema, lines]] of Object.entries(shapes)) {
    assert.deepEqual(codexSchemaProblems('t', schema), [], `${name}: accepted`);
    assert.deepEqual(describeDropped(schema), lines, name);
  }
  // Their schemas are dropped whole, so nothing inside one is refused or described on its own: an `if` or an untyped
  // number const in a contains or a not never reaches the model.
  assert.deepEqual(codexSchemaProblems('t', P({ type: 'array', items: { type: 'number' }, contains: { if: { const: 1 } } })), []);
  assert.deepEqual(codexSchemaProblems('t', P({ type: 'array', items: { type: 'number' }, contains: { const: 1 } })), []);
  assert.deepEqual(codexSchemaProblems('t', P({ type: 'string', not: { if: { const: 'a' } } })), []);
  assert.deepEqual(codexSchemaProblems('t', P({ type: 'number', not: { const: 1 } })), []);
  assert.deepEqual(describeDropped(P({ type: 'object', propertyNames: { pattern: '^a', maxLength: 3 } })), ['p: object, property names match {"pattern":"^a","maxLength":3}'], 'one line, at the parent');
  assert.deepEqual(describeDropped(P({ type: 'string', not: { pattern: '^a', maxLength: 3 } })), ['p: string, must not match {"pattern":"^a","maxLength":3}'], 'one line, at the parent');
  // The node keeps its type: typed, it is forwarded typed; untyped, it is offered every JSON type (codexOffered), which
  // Codex carries.
  assert.deepEqual(stripDescribed(P({ propertyNames: { pattern: '^a' } })), P({ type: ANY_TYPE, items: {}, properties: {} }));
  assert.deepEqual(stripDescribed(P({ not: { type: 'string' } })), P({ type: ANY_TYPE, items: {}, properties: {} }));
  assert.deepEqual(stripDescribed(P({ type: 'string', not: { const: 'root' } })), P({ type: 'string' }));
  assert.deepEqual(stripDescribed(EXA).properties.body.properties.outputSchema, { type: 'object', properties: {}, additionalProperties: {} });
  // Inside allOf, as any other constraint in its members.
  assert.match(codexSchemaProblems('t', P({ allOf: [{ type: 'object' }, { propertyNames: { pattern: '^a' } }] }))[0], /allOf with constraints in its members/);
  assert.match(codexSchemaProblems('t', P({ allOf: [{ type: 'string' }, { not: { const: 'root' } }] }))[0], /allOf with constraints in its members/);
});

test('an array with no items and a position with no type are offered to Codex in a form of the same meaning it carries (items {}, every JSON type), and the host\'s schema is left as it is', () => {
  const { codexOffered } = schemaModule;
  assert.equal(typeof codexOffered, 'function', 'the adapter offers Codex its own copy of a schema');
  const offered = {
    'an array with no items': [P({ type: 'array', description: 'd' }), P({ type: 'array', description: 'd', items: {} })],
    'one that may be null': [P({ type: ['array', 'null'] }), P({ type: ['array', 'null'], items: {} })],
    'an array with no items in an anyOf': [P({ anyOf: [{ type: 'array' }, { type: 'null' }] }), P({ anyOf: [{ type: 'array', items: {} }, { type: 'null' }] })],
    'in items': [P({ type: 'array', items: { type: 'array' } }), P({ type: 'array', items: { type: 'array', items: {} } })],
    'in additionalProperties': [P({ type: 'object', additionalProperties: { type: 'array' } }), P({ type: 'object', additionalProperties: { type: 'array', items: {} } })],
    'a description and no type': [P({ description: 'Any JSON value.' }), P({ description: 'Any JSON value.', type: ANY_TYPE, items: {} })],
    'a bound Codex would type number': [P({ maximum: 3 }), P({ maximum: 3, type: ANY_TYPE, items: {} })],
    'a format Codex would type string': [P({ format: 'email' }), P({ format: 'email', type: ANY_TYPE, items: {} })],
    'properties Codex would type object': [P({ properties: { a: { type: 'string' } } }), P({ properties: { a: { type: 'string' } }, type: ANY_TYPE, items: {} })],
    'items Codex would type array': [P({ items: { type: 'string' } }), P({ items: { type: 'string' }, type: ANY_TYPE })],
  };
  for (const [name, [schema, copy]] of Object.entries(offered)) {
    const before = structuredClone(schema);
    assert.deepEqual(codexOffered(schema), copy, name);
    assert.deepEqual(schema, before, `${name}: the host's schema is not changed`);
    assert.deepEqual(codexSchemaProblems('t', schema), [], `${name}: no refusal`);
  }
  const carried = {
    'an empty schema (any value)': P({}),
    'an array with items': P({ type: 'array', items: { type: 'number' } }),
    'an untyped anyOf': P({ anyOf: [{ type: 'string' }, { type: 'number' }], description: 'd' }),
    'an untyped oneOf': P({ oneOf: [{ type: 'string' }, { type: 'null' }] }),
    'an untyped enum of strings': P({ enum: ['a', 'b'] }),
    'an untyped const': P({ const: 'a' }),
    'a $ref': { type: 'object', $defs: { N: { type: 'string' } }, properties: { p: { $ref: '#/$defs/N' } } },
    'a typed scalar': P({ type: 'string', description: 'd' }),
    'a type list with no array': P({ type: ['string', 'null'] }),
  };
  for (const [name, schema] of Object.entries(carried)) assert.equal(codexOffered(schema), schema, `${name}: offered as it is, the host's own object`);
  const read = hostToolDefs({ shell: 'none', maxExecS: 60 }).find((def) => def.name === 'read');
  assert.strictEqual(codexOffered(read.parameters), read.parameters, 'the bridge identifies reads by schema identity to give the next line offset');
  // A schema object with its own toJSON (a function no clone copies) is offered as it serializes, not refused at open.
  const hooked = { type: 'object', properties: { list: { type: 'array' } }, toJSON() { return { type: this.type, properties: this.properties }; } };
  assert.deepEqual(codexOffered(hooked), { type: 'object', properties: { list: { type: 'array', items: {} } } }, 'a schema with a toJSON of its own is offered in its JSON form');
  assert.deepEqual(hooked.properties.list, { type: 'array' }, 'and the host object is left as it was');
  // The host's own object back means a caller that changes the answer changes the tool: stripDescribed copies it first.
  for (const [name, schema] of Object.entries(carried)) {
    const before = structuredClone(schema);
    stripDescribed(schema);
    assert.deepEqual(schema, before, `${name}: stripDescribed leaves it as it was`);
  }
  // What Codex forwards of the copy, as measured: a description kept, a described keyword gone, `properties: {}` where it
  // may be an object. Before, `{ minLength: 2 }` was modelled as a string and Codex forwarded `{}`.
  assert.deepEqual(stripDescribed(P({ minLength: 2 })), P({ type: ANY_TYPE, items: {}, properties: {} }));
  assert.deepEqual(stripDescribed(P({ maximum: 3, description: 'd' })), P({ type: ANY_TYPE, description: 'd', items: {}, properties: {} }));
  assert.deepEqual(stripDescribed(P({ type: 'array' })), P({ type: 'array', items: {} }));
});

test('a call to a tool whose schema Codex drops part of whole is checked against the original schema before it runs: one that breaks it is refused, unrun', async () => {
  const ran = [];
  const tool = (name, inputSchema) => ({ name, description: 'd', inputSchema, replay: 'safe', call: async (args) => { ran.push([name, args]); return { text: 'ran' }; } });
  const context = { callId: 'c', signal: new AbortController().signal };
  const named = argumentsChecked(tool('named', P({ type: 'object', propertyNames: { pattern: '^a' } })));
  assert.deepEqual(await named.call({ p: { ab: 1 } }, context), { text: 'ran' });
  const refused = await named.call({ p: { zz: 1 } }, context);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^named was not run: its arguments break its schema .*\/p \(the property name "zz"\): must match pattern "\^a"/);
  const counted = argumentsChecked(tool('counted', P({ type: 'array', items: { type: 'string' }, contains: { const: 'a' }, minContains: 2 })));
  assert.equal((await counted.call({ p: ['a', 'b'] }, context)).isError, true);
  assert.deepEqual(await counted.call({ p: ['a', 'a'] }, context), { text: 'ran' });
  const paired = argumentsChecked(tool('paired', { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, dependentRequired: { a: ['b'] } }));
  assert.match((await paired.call({ a: 'x' }, context)).text, /^paired was not run: .*: must have property b when property a is present/);
  assert.deepEqual(await paired.call({ a: 'x', b: 'y' }, context), { text: 'ran' });
  const negated = argumentsChecked(tool('negated', { type: 'object', properties: { user: { type: 'object', properties: { name: { type: 'string', not: { const: 'root' } } }, required: ['name'] } }, required: ['user'] }));
  const denied = await negated.call({ user: { name: 'root' } }, context);
  assert.equal(denied.isError, true);
  assert.match(denied.text, /^negated was not run: its arguments break its schema .*\/user\/name: must NOT be valid/);
  assert.deepEqual(await negated.call({ user: { name: 'alice' } }, context), { text: 'ran' });
  assert.deepEqual(ran.map(([name]) => name), ['named', 'counted', 'paired', 'negated'], 'only the calls that meet the original schema ran');
  // A tool whose schema Codex carries (or only strips a bound of), or whose dropped rule says nothing (monid's exa input:
  // an outputSchema of any keys), is handed on as it is: its server checks it, as on any harness.
  for (const schema of [P({ type: 'string', minLength: 2 }), EXA, P({ type: 'array', items: { type: 'string' }, contains: { const: 'a' }, minContains: 0 }), P({ type: 'string', not: false })]) {
    const plain = tool('plain', schema);
    assert.equal(argumentsChecked(plain), plain, JSON.stringify(schema).slice(0, 80));
  }
  // A schema the check cannot compile is refused when the session is checked, not at each call.
  assert.match(codexSchemaProblems('t', { type: 'object', properties: { a: { $ref: '#/$defs/Missing' }, m: { type: 'object', propertyNames: { pattern: '^a' } } } })[0], /^t: \/: the tool's schema could not be compiled to check its calls .*only that check holds$/);
  assert.deepEqual(codexSchemaProblems('t', { type: 'object', properties: { a: { $ref: '#/$defs/Missing' } } }), [], 'no dropped rule: no check, so nothing to compile');
});

test('every schema position is walked: $defs, union branches, items, additionalProperties, and the submit tool', () => {
  const where = {
    '$defs': { type: 'object', properties: { a: { $ref: '#/$defs/X' } }, $defs: { X: { if: {} } } },
    definitions: { definitions: { X: { if: {} } } },
    'an anyOf branch': P({ anyOf: [{ type: 'null' }, { if: {} }] }),
    'a oneOf branch': P({ oneOf: [{ type: 'string' }, { type: 'array', prefixItems: [] }] }),
    'an items schema': P({ type: 'array', items: { type: 'object', patternProperties: {} } }),
    additionalProperties: P({ type: 'object', additionalProperties: { if: {} } }),
    'a nested property': { type: 'object', properties: { a: { type: 'object', properties: { b: { enum: [{}] } } } } },
  };
  for (const [name, schema] of Object.entries(where)) assert.equal(codexSchemaProblems('t', schema).length, 1, name);
  // The submit tool's schema is a tool's like any other: a DSL output schema arrives through it.
  const envelope = { type: 'object', properties: { value: { type: 'object', properties: { x: { if: {} } } } }, required: ['value'] };
  assert.match(codexSchemaProblems('submit', envelope)[0], /^submit: \/properties\/value\/properties\/x\/if: if\/then\/else is not supported by Codex 0\.164\.0/);
});

test('shapes Codex carries are accepted, and a property NAMED like a keyword is not one', () => {
  const accepted = [
    P({ anyOf: [{ type: 'string' }, { type: 'null' }] }),
    P({ oneOf: [{ type: 'string' }, { type: 'number' }] }),
    P({ enum: ['a', 'b'] }),
    P({ type: 'integer', enum: [1, 2] }),
    P({ const: 'web' }),
    P({ type: ['string', 'null'] }),
    P({ type: 'array', items: { type: 'string' }, minItems: 1 }),
    P({ type: 'array', items: { type: 'string' } }),
    { type: 'object', properties: { not: { type: 'string' }, if: { type: 'string' }, items: { type: 'string' }, patternProperties: { type: 'string' }, prefixItems: { type: 'string' }, enum: { type: 'string' }, allOf: { type: 'string' } } },
    { type: 'object', properties: { a: { $ref: '#/$defs/A' } }, $defs: { A: { type: 'object', properties: { a: { $ref: '#/$defs/A' } } } } },
    P({ allOf: [{ $ref: '#/$defs/A' }, { type: 'object' }] }),
    { type: 'object', additionalProperties: true },
  ];
  for (const schema of accepted) assert.deepEqual(codexSchemaProblems('t', schema), [], JSON.stringify(schema).slice(0, 80));
});

test("a stripped keyword is described in the tool's description, one line per pointer, sorted, under one fixed heading", () => {
  const schema = {
    type: 'object', title: 'Score card',
    properties: {
      value: { type: 'object', properties: { score: { type: 'integer', minimum: 0, maximum: 4 }, id: { type: 'string', pattern: '^[a-z]+$', minLength: 1, maxLength: 12 } } },
      tags: { type: 'array', items: { type: 'string', format: 'uri' }, minItems: 1, maxItems: 5, uniqueItems: true },
      ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.5, default: 0.5 },
      note: { type: 'string', nullable: true, deprecated: true },
      bag: { type: 'object', minProperties: 1, maxProperties: 2, properties: {} },
    },
  };
  assert.deepEqual(describeDropped(schema), [
    '(the whole value): object, titled "Score card"',
    'bag: object, at least 1 properties, at most 2 properties',
    'note: string, may be null, deprecated',
    'ratio: number, greater than 0, less than 1, a multiple of 0.5, default 0.5',
    'tags: array, at most 5 items, items are unique',
    'tags[]: string, format uri',
    'value.id: string, matches ^[a-z]+$, at least 1 characters, at most 12 characters',
    'value.score: integer, at least 0, at most 4',
  ]);
  const text = describedDescription('Look a thing up.', schema);
  assert.ok(text.startsWith(`Look a thing up.\n\n${DESCRIBED_HEADING}\n`), text);
  assert.ok(text.includes('\n- value.score: integer, at least 0, at most 4'));
  assert.equal(describedDescription('Plain.', P({ type: 'string' })), 'Plain.', 'nothing to describe: the description is the tool\'s own');
  assert.deepEqual(describedDescription('x', schema), describedDescription('x', JSON.parse(JSON.stringify(schema))), 'deterministic');
});

test('the adapter refuses a session whose tool Codex would mangle, before anything is paid, and still runs one it carries', async () => {
  const codex = codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
  const tool = (name, inputSchema) => ({ name, description: 'd', inputSchema, replay: 'safe', call: async () => ({ text: 'ok' }) });
  const spec = (tools) => ({ key: 'step:schema', label: 'x', system: [], tools, context: 'fresh' });
  assert.deepEqual(codex.check(spec([tool('good', P({ anyOf: [{ type: 'string' }, { type: 'null' }], minLength: 2 }))])), []);
  const problems = codex.check(spec([tool('bad', P({ if: {} })), tool('worse', P({ enum: [{}] }))]));
  assert.equal(problems.length, 2);
  assert.match(problems[0], /^bad: \/properties\/p\/if: if\/then\/else is not supported by Codex 0\.164\.0/);
  assert.match(problems[1], /^worse: \/properties\/p\/enum: enum with a non-scalar value/);
});

test('the package gives the shapes check() refuses for Codex (codexSchemaProblems), for a host to refuse a remote MCP tool sooner', () => {
  assert.equal(codexSchemaProblemsOfPackage, codexSchemaProblems);
  assert.match(codexSchemaProblemsOfPackage('greet', P({ if: {} }))[0], /^greet: \/properties\/p\/if: if\/then\/else is not supported by Codex 0\.164\.0/);
  assert.deepEqual(codexSchemaProblemsOfPackage('greet', P({ type: 'string', minLength: 2 })), [], 'a bound Codex only strips is no refusal');
});

test('the recorded column: a schema the adapter does not refuse comes out of Codex as the original less exactly the described keywords', () => {
  const rows = JSON.parse(readFileSync(new URL('./fixtures/schema-column.json', import.meta.url), 'utf8')).rows;
  assert.ok(rows.length >= 29);
  const outcomes = { forwarded: 0, described: 0, refused: 0 };
  for (const row of rows) {
    const shared = toolSchemaProblems('probe', row.schema);
    const problems = [...shared, ...codexSchemaProblems('probe', row.schema)];
    if (problems.length) {
      outcomes.refused += 1;
      // A shape only Codex mangles is refused because Codex mangles it; one the shared check refuses is refused on every harness, whatever Codex does.
      if (shared.length) continue;
      assert.ok(row.forwarded === null || JSON.stringify(row.forwarded) !== JSON.stringify(stripDescribed(row.schema)), `${row.hash}: refused, yet Codex carried it`);
      continue;
    }
    assert.notEqual(row.forwarded, null, `${row.hash}: Codex dropped a tool the adapter does not refuse`);
    assert.deepEqual(row.forwarded, stripDescribed(row.schema), `${row.hash} (${row.source}): Codex changed something the adapter neither refuses nor describes`);
    outcomes[describeDropped(row.schema).length ? 'described' : 'forwarded'] += 1;
  }
  assert.deepEqual(Object.values(outcomes).reduce((a, b) => a + b, 0), rows.length);
});

const problem = (() => { const b = verifyCodexBinary(findCodex()); return b instanceof Error ? b.message : undefined; })();
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-schema-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** One turn of a session with `tools` on the pinned binary, its model answering `first` and then text; the requests sent. */
async function turn(model, key, tools, first = []) {
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    const items = seen.length === 1 && first.length ? first : [{ type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'done' }] }];
    const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
    const events = [{ type: 'response.created', response: { id: 'r' } }, ...items.map((item) => ({ type: 'response.output_item.done', item })), { type: 'response.completed', response: { id: 'r', usage } }];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: join(ROOT, `${key}-${model}`), fetch });
  const spec = { key: `step:${key}`, label: 'x', system: [], tools, context: 'fresh' };
  assert.deepEqual(codex.check(spec), [], 'the session passes the check');
  const session = await codex.open(spec, { writer: await memorySessionStore().open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: AbortSignal.timeout(50_000), onEvent: () => {} });
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  await session.close();
  return seen;
}

const RATE = { type: 'object', properties: { score: { type: 'integer', minimum: 0, maximum: 4, description: 'A score.' }, id: { type: 'string', pattern: '^[a-z]+$', minLength: 1 } }, required: ['score'] };
const RATE_LINES = ['- id: string, matches ^[a-z]+$, at least 1 characters', '- score: integer, at least 0, at most 4'];
const rateTool = () => ({ name: 'rate', description: 'Rate a thing.', inputSchema: RATE, replay: 'safe', call: async () => ({ text: 'ok' }) });

test("on the pinned binary, for a classic model, the constraints Codex strips reach the model in the tool's description, and the schema it forwards is the original less exactly those", { skip, timeout: 60_000 }, async () => {
  const seen = await turn(CLASSIC_MODEL, 'described', [rateTool()], [{ type: 'function_call', name: 'rate', arguments: '{"score":3}', call_id: 'call_rate' }]);
  const offered = seen[0].tools.find((t) => t.name === 'rate');
  assert.ok(offered.description.startsWith('Rate a thing.'), offered.description);
  for (const line of RATE_LINES) assert.ok(offered.description.includes(line), `${line} in ${JSON.stringify(offered.description)}`);
  assert.deepEqual(offered.parameters, stripDescribed(RATE), 'Codex forwarded the original less exactly the described keywords');
});

test("on the pinned binary, for a code-mode model (gpt-6-luna), the constraints Codex strips reach the model in the tool's section of exec, above a declaration that carries only the minimum and maximum, as a comment", { skip, timeout: 60_000 }, async () => {
  const seen = await turn('gpt-6-luna', 'described', [rateTool()], [exec('call_rate', 'text(await tools.rate({ score: 3 }));')]);
  const section = codeModeOffer(seen[0]).nested.get('rate');
  assert.ok(section?.startsWith('Rate a thing.'), String(section));
  for (const line of RATE_LINES) assert.ok(section.includes(line), `${line} in ${JSON.stringify(section)}`);
  const declaration = /```ts\n([\s\S]*?)```/.exec(section)?.[1] ?? '';
  assert.equal(declaration, 'declare const tools: { rate(args: {\n  id?: string;\n  // A score.\n  score: number /* minimum: 0, maximum: 4 */;\n}): Promise<unknown>; };\n', 'the arguments, less every described keyword but the minimum and maximum');
});

test("on the pinned binary, a tool with propertyNames, contains or dependentRequired is offered as the original less those keywords, the rules said in its description, and a call that breaks one is refused unrun, classic and code mode", { skip, timeout: 120_000 }, async () => {
  const LABELS = { type: 'object', properties: { labels: { type: 'object', propertyNames: { pattern: '^[a-z]+$' }, additionalProperties: { type: 'string' } }, tags: { type: 'array', items: { type: 'string' }, contains: { const: 'urgent' } } }, required: ['labels'], dependentRequired: { tags: ['labels'] } };
  const LINES = ['- (the whole value): object, when tags is given, labels is required too', '- labels: object, property names match {"pattern":"^[a-z]+$"}', '- tags: array, at least 1 item matches {"const":"urgent"}'];
  for (const [mode, model, call] of [
    ['classic', CLASSIC_MODEL, (id, args) => ({ type: 'function_call', name: 'label', arguments: JSON.stringify(args), call_id: id })],
    ['code mode', 'gpt-6-luna', (id, args) => exec(id, `text(await tools.label(${JSON.stringify(args)}));`)],
  ]) {
    const ran = [];
    const label = { name: 'label', description: 'Label a thing.', inputSchema: LABELS, replay: 'safe', call: async (args) => { ran.push(args); return { text: 'labelled' }; } };
    const exa = { name: 'monid_exa_answer', description: 'Answer with Exa.', inputSchema: EXA, replay: 'safe', call: async () => ({ text: 'answered' }) };
    // A call whose label name breaks propertyNames, then one that meets every rule.
    const broken = await turn(model, `dropped-${mode.length}-bad`, [label, exa], [call('call_bad', { labels: { 'Not-A-Name': 'x' } })]);
    const fine = await turn(model, `dropped-${mode.length}-ok`, [label, exa], [call('call_ok', { labels: { kind: 'bug' }, tags: ['urgent'] })]);
    assert.deepEqual(ran, [{ labels: { kind: 'bug' }, tags: ['urgent'] }], `${mode}: only the call that meets the original schema ran`);
    const answer = JSON.stringify(broken[1].input.filter((item) => /output/.test(item.type)));
    assert.match(answer, /label was not run: its arguments break its schema .*\/labels \(the property name \\"Not-A-Name\\"\): must match pattern/, `${mode}: the model is told why: ${answer.slice(0, 400)}`);
    assert.match(JSON.stringify(fine[1].input.filter((item) => /output/.test(item.type))), /labelled/, `${mode}: the good call's answer`);
    if (mode === 'classic') {
      const offered = (name) => broken[0].tools.find((t) => t.name === name);
      assert.deepEqual(offered('label').parameters, stripDescribed(LABELS), 'Codex forwarded the original less exactly the dropped keywords');
      assert.deepEqual(offered('monid_exa_answer').parameters, stripDescribed(EXA), "monid's exa input, less its propertyNames");
      for (const line of LINES) assert.ok(offered('label').description.includes(line), `${line} in ${JSON.stringify(offered('label').description)}`);
    } else {
      const section = codeModeOffer(broken[0]).nested.get('label');
      for (const line of LINES) assert.ok(section?.includes(line), `${line} in ${JSON.stringify(section)}`);
      assert.ok(codeModeOffer(broken[0]).nested.has('monid_exa_answer'), 'exa is offered in code mode');
    }
  }
});

test("on the pinned binary, a tool with not on a nested field is offered without not, its description names the rule, a forbidden call is refused unrun, and an allowed call runs, classic and code mode", { skip, timeout: 120_000 }, async () => {
  const GREET = { type: 'object', properties: { user: { type: 'object', properties: { name: { type: 'string', not: { const: 'root' } } }, required: ['name'] } }, required: ['user'] };
  const LINE = '- user.name: string, must not match {"const":"root"}';
  for (const [mode, model, call] of [
    ['classic', CLASSIC_MODEL, (id, args) => ({ type: 'function_call', name: 'greet', arguments: JSON.stringify(args), call_id: id })],
    ['code mode', 'gpt-6-luna', (id, args) => exec(id, `text(await tools.greet(${JSON.stringify(args)}));`)],
  ]) {
    const ran = [];
    const greet = { name: 'greet', description: 'Greet a user.', inputSchema: GREET, replay: 'safe', call: async (args) => { ran.push(args); return { text: `hello ${args.user.name}` }; } };
    const broken = await turn(model, `not-${mode.length}-bad`, [greet], [call('call_bad', { user: { name: 'root' } })]);
    const fine = await turn(model, `not-${mode.length}-ok`, [greet], [call('call_ok', { user: { name: 'alice' } })]);
    assert.deepEqual(ran, [{ user: { name: 'alice' } }], `${mode}: only the allowed call ran`);
    const answer = JSON.stringify(broken[1].input.filter((item) => /output/.test(item.type)));
    assert.match(answer, /greet was not run: its arguments break its schema .*\/user\/name: must NOT be valid/, `${mode}: the model is told why: ${answer.slice(0, 400)}`);
    assert.match(JSON.stringify(fine[1].input.filter((item) => /output/.test(item.type))), /hello alice/, `${mode}: the allowed call's answer`);
    if (mode === 'classic') {
      const offered = broken[0].tools.find((t) => t.name === 'greet');
      assert.deepEqual(offered.parameters, stripDescribed(GREET), 'Codex forwarded the original less not');
      assert.equal(offered.parameters.properties.user.properties.name.not, undefined, 'not is absent from the offered schema');
      assert.ok(offered.description.includes(LINE), `${LINE} in ${JSON.stringify(offered.description)}`);
    } else {
      const section = codeModeOffer(broken[0]).nested.get('greet');
      assert.ok(section?.includes(LINE), `${LINE} in ${JSON.stringify(section)}`);
    }
  }
});

test("on the pinned binary, an array with no items and a position with no type reach the model as they mean, classic and code mode, and a call with any values runs with them", { skip, timeout: 120_000 }, async () => {
  const ANYS = { type: 'object', properties: { list: { type: 'array', description: 'Any values.' }, value: { description: 'Any JSON value.' }, top: { maximum: 3, description: 'At most three.' } }, required: ['list'] };
  const args = { list: [1, { a: 2 }, 'x', null], value: { k: [1] }, top: 'high' };
  for (const [mode, model, call] of [
    ['classic', CLASSIC_MODEL, { type: 'function_call', name: 'anys', arguments: JSON.stringify(args), call_id: 'call_anys' }],
    ['code mode', 'gpt-6-luna', exec('call_anys', `text(await tools.anys(${JSON.stringify(args)}));`)],
  ]) {
    const ran = [];
    const tool = { name: 'anys', description: 'Take anything.', inputSchema: ANYS, replay: 'safe', call: async (a) => { ran.push(a); return { text: 'took' }; } };
    const seen = await turn(model, `anys-${mode.length}`, [tool], [call]);
    assert.deepEqual(ran, [args], `${mode}: the call ran with its values as sent`);
    if (mode === 'classic') {
      const offered = seen[0].tools.find((t) => t.name === 'anys');
      assert.deepEqual(offered.parameters, stripDescribed(ANYS), 'Codex forwarded the offered copy less exactly the described keywords');
      assert.deepEqual(offered.parameters.properties.list.items, {}, 'an array of any values, not of strings');
      assert.deepEqual(offered.parameters.properties.value, { type: ANY_TYPE, description: 'Any JSON value.', items: {}, properties: {} }, 'any value, its description kept');
      assert.deepEqual(offered.parameters.properties.top.type, ANY_TYPE, 'a bound does not make it a number');
      assert.ok(offered.description.includes('- top: at most 3'), offered.description);
    } else {
      const declaration = /```ts\n([\s\S]*?)```/.exec(codeModeOffer(seen[0]).nested.get('anys') ?? '')?.[1] ?? '';
      const any = 'string | number | boolean | { [key: string]: unknown; } | Array<unknown> | null';
      assert.match(declaration, /\/\/ Any values\.\n  list: Array<unknown>;/, declaration);
      assert.ok(declaration.includes(`// Any JSON value.\n  value?: ${any};`), declaration);
      assert.ok(declaration.includes(`top?: ${any.replace('number', 'number /* maximum: 3 */')};`), declaration);
    }
  }
});

test("Codex's check() runs the shared cases: every place the shared check refuses is refused, first, and nothing it allows is refused for a shared reason", () => {
  const codex = codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
  const spec = (schema) => ({ key: 'step:cases', label: 'x', system: [], tools: [{ name: 't', description: 'd', inputSchema: schema, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' });
  // What Codex refuses on top of the shared check, in the cases the shared table allows that Codex does not carry.
  const codexOnly = {
    'a generated schema (titles, defaults, formats, bounds, a nullable union, prefixItems)': ['/properties/pair/prefixItems', '/properties/pair/items'],
    // A const or enum holding an object is a value to the shared check and a non-scalar one to Codex, which refuses it.
    'a "$ref" inside a const (a value)': ['/properties/c/const'],
    'a "$ref" inside an enum (values)': ['/properties/e/enum'],
  };
  for (const { name, schema, refusedAt } of SCHEMA_CHECK_CASES) {
    const problems = codex.check(spec(schema));
    const where = (list) => list.map((p) => /^[^:]*: (\S+):/.exec(p)?.[1]);
    const shared = toolSchemaProblems('t', schema);
    assert.deepEqual([...new Set(where(shared))].sort(), [...refusedAt].sort(), `${name}: the shared check`);
    assert.deepEqual(problems.slice(0, shared.length), shared, `${name}: the shared problems come first, as they are`);
    const extra = where(problems.slice(shared.length));
    assert.deepEqual(extra.sort(), (codexOnly[name] ?? []).sort(), `${name}: what Codex adds`);
  }
});

test('on the pinned binary, a tool with a bad root, a schema that is not valid 2020-12, or a remote $ref is refused at check() and nothing reaches Codex or the provider', { skip, timeout: 60_000 }, async () => {
  const bad = {
    'a root with no type': [{ properties: { a: { type: 'string' } } }, /^bad: \/: the root must be \{"type": "object"\}/],
    'a type of strng': [{ type: 'object', properties: { a: { type: 'strng' } } }, /^bad: \/properties\/a\/type: /],
    'a remote $ref': [{ type: 'object', properties: { r: { $ref: 'https://example.com/schema.json' } } }, /^bad: \/properties\/r\/\$ref: a remote \$ref/],
  };
  for (const [name, [schema, message]] of Object.entries(bad)) {
    const requests = [];
    const codex = codexAdapter({ model: 'gpt-6-luna', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: join(ROOT, `bad-${name.length}`), fetch: async (url) => { requests.push(url); throw new Error('no request should leave'); } });
    const spec = { key: `step:bad-${name.length}`, label: 'x', system: [], tools: [{ name: 'bad', description: 'd', inputSchema: schema, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' };
    const problems = codex.check(spec);
    assert.ok(problems.length >= 1 && message.test(problems[0]), `${name}: ${JSON.stringify(problems)}`);
    await assert.rejects(codex.open(spec, { writer: await memorySessionStore().open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} }), new RegExp(message.source.replace(/^\^/, '')), name);
    assert.deepEqual(requests, [], `${name}: nothing reached the provider`);
  }
});

test("the shared problems come before Codex's own, and a place both refuse is refused once", () => {
  const codex = codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
  const spec = (schema) => ({ key: 'step:order', label: 'x', system: [], tools: [{ name: 't', description: 'd', inputSchema: schema, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' });
  // A remote $ref (shared) and an `if` (Codex's) in one tool: the shared one first.
  const both = codex.check(spec({ type: 'object', properties: { a: { if: {} }, r: { $ref: 'https://example.com/x.json' } } }));
  assert.equal(both.length, 2, JSON.stringify(both));
  assert.match(both[0], /\/properties\/r\/\$ref: a remote \$ref/);
  assert.match(both[1], /\/properties\/a\/if: if\/then\/else is not supported by Codex/);
  // Tuple items: the metaschema refuses the place, and Codex's own row for it is not repeated.
  const tuple = codex.check(spec({ type: 'object', properties: { t: { type: 'array', items: [{ type: 'string' }] } } }));
  assert.equal(tuple.length, 1, JSON.stringify(tuple));
  assert.match(tuple[0], /not valid JSON Schema 2020-12/);
});

test('Codex drops `$schema` whatever it names, so a dialect marker the harnesses take is not a difference: it is forwarded without it and accepted', { skip, timeout: 60_000 }, async () => {
  const schema = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { a: { type: 'string', minLength: 2 } } };
  assert.deepEqual(stripDescribed(schema), { type: 'object', properties: { a: { type: 'string' } } });
  assert.deepEqual(describeDropped(schema), ['a: string, at least 2 characters'], '$schema is dropped without a word');
  const tool = { name: 'draft', description: 'A draft-07 schema.', inputSchema: schema, replay: 'safe', call: async () => ({ text: 'ok' }) };
  const classic = await turn(CLASSIC_MODEL, 'draft', [tool]);
  assert.equal(classic[0].tools.find((t) => t.name === 'draft').parameters.$schema, undefined, 'Codex forwarded it without $schema');
  const luna = codeModeOffer((await turn('gpt-6-luna', 'draft', [tool]))[0]).nested.get('draft');
  assert.ok(luna?.startsWith('A draft-07 schema.'), String(luna));
  assert.ok(!/\$schema|draft-07\/schema/.test(luna), `a code-mode model is not shown it either: ${JSON.stringify(luna)}`);
});

test('a schema of any depth is walked without a stack overflow: described and refused like any other, and check() never throws', () => {
  const deep = (depth, leaf) => { let node = leaf; for (let i = 0; i < depth; i += 1) node = { type: 'object', properties: { n: node } }; return node; };
  // 100,000 deep with a constraint at the bottom: described, in the same line a shallow one would give.
  const schema = deep(100_000, { type: 'integer', minimum: 1 });
  const lines = describeDropped(schema);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /: integer, at least 1$/);
  assert.ok(describedDescription('Deep.', schema).endsWith('at least 1'), 'describedDescription on a deep schema does not throw');
  assert.deepEqual(codexSchemaProblems('t', deep(100_000, { if: {} })).length, 1, 'a refusal at the bottom is found');
  // Through check(): the shared check's problem at "/", not a throw.
  const codex = codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
  const spec = (inputSchema) => ({ key: 'step:deep', label: 'x', system: [], tools: [{ name: 'deep', description: 'd', inputSchema, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' });
  const problems = codex.check(spec(deep(5_000, { type: 'string' })));
  assert.ok(problems.length >= 1 && problems.every((p) => p.startsWith('deep: /')), JSON.stringify(problems).slice(0, 200));
  // An exception inside the check is a problem at "/", naming the tool.
  const hostile = { type: 'object', get properties() { throw new Error('boom'); } };
  assert.deepEqual(codex.check(spec(hostile)).filter((p) => p.startsWith('deep: /')).length >= 1, true);
  assert.match(codex.check(spec(hostile)).join('\n'), /deep: \/: .*(boom|could not be checked)/);
});

test('a cyclic schema (an object that contains itself, which only code can build) is refused by the shared check first, and Codex\'s own walk never sees it', async () => {
  // Run in a child with a small heap and a time limit: a walk that reaches the cycle never ends and runs out of memory.
  const { spawnSync } = await import('node:child_process');
  const script = `
    process.env.AGENTRUN_CODEX_STANDIN = '1';
    const { codexAdapter } = await import('@parcha/agentrun-harness-codex');
    const cyclic = { type: 'object', properties: {}, if: {} }; cyclic.properties.self = cyclic;
    const codex = codexAdapter({ model: 'm', provider: { origin: 'https://p.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
    const problems = codex.check({ key: 's', label: 'x', system: [], tools: [{ name: 'cyc', description: 'd', inputSchema: cyclic, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' });
    process.stdout.write(JSON.stringify(problems));`;
  const run = spawnSync(process.execPath, ['--max-old-space-size=200', '--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, `the check ended: ${String(run.stderr).slice(0, 200)} (signal ${run.signal})`);
  const problems = JSON.parse(run.stdout);
  // Exactly one problem, the shared check's: the `if` that Codex's rules would add a second for is never reached.
  assert.equal(problems.length, 1, run.stdout);
  assert.match(problems[0], /^cyc: \/: /);
  assert.match(problems[0], /JSON/);
  assert.ok(!problems.some((p) => /not supported by Codex/.test(p)), 'Codex\'s walk did not run');
});

test("a schema the shared check refuses at the root is refused once, and Codex's rules do not run on it", () => {
  const codex = codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
  const spec = (inputSchema) => ({ key: 'step:root', label: 'x', system: [], tools: [{ name: 'root', description: 'd', inputSchema, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' });
  // A root that is not an object, with a shape only Codex refuses inside it.
  const problems = codex.check(spec({ type: 'array', items: { type: 'string' }, if: {} }));
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0], /^root: \/: the root must be/);
  assert.ok(!problems.some((p) => /not supported by Codex/.test(p)));
  // The same shape under an object root is Codex's to refuse.
  assert.match(codex.check(spec({ type: 'object', properties: { p: { if: {} } } })).join('\n'), /not supported by Codex/);
});

test('the walk itself ends on a cyclic object, without the shared check in front, for every caller', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = `
    const { codexSchemaProblems, describeDropped, describedDescription, stripDescribed } = await import('./dist/schema.js');
    const cyclic = { type: 'object', properties: { n: { type: 'integer', minimum: 1 } }, if: {} }; cyclic.properties.self = cyclic; cyclic.properties.n.back = cyclic;
    const out = {
      problems: codexSchemaProblems('t', cyclic),
      described: describeDropped(cyclic),
      description: describedDescription('d', cyclic).length > 0,
      stripped: typeof stripDescribed(cyclic),
    };
    process.stdout.write(JSON.stringify(out));`;
  const run = spawnSync(process.execPath, ['--max-old-space-size=200', '--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, `the walk ended: ${String(run.stderr).slice(0, 200)} (signal ${run.signal})`);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.problems, ['t: /if: if/then/else is not supported by Codex 0.164.0 (it drops or retypes it)']);
  assert.deepEqual(out.described, ['n: integer, at least 1']);
  assert.equal(out.description, true);
  assert.equal(out.stripped, 'object');
});
