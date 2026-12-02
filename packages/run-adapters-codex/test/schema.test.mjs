// What Codex 0.164.0 does to a tool's schema (measured on the pinned binary, in test/fixtures/schema-column.json): it
// drops the keywords the adapter DESCRIBES in the tool's description, and drops or retypes a few shapes. A shape whose
// drop only widens the model's copy is LOWERED: the adapter offers Codex a copy without it and says it in the description
// (what Codex forwards of each such copy is in test/fixtures/schema-column-lowered.json). A shape whose drop narrows or
// retypes the copy is REFUSED when the session is checked. Nothing else changes, so there is no silent difference.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { toolSchemaProblems } from '@parcha/agentrun-kernel';
import { memorySessionStore, SCHEMA_CHECK_CASES } from '@parcha/agentrun-kernel/testing';
import { codexAdapter, codexSchemaProblems as codexSchemaProblemsOfPackage } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { codexSchemaProblems, describeDropped, describedDescription, DESCRIBED_HEADING, lowerForCodex, stripDescribed } from '../dist/schema.js';
import { CLASSIC_MODEL, codeModeOffer, exec } from './offer.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const P = (inner) => ({ type: 'object', properties: { p: inner } });

test('each shape whose drop or retype would narrow or retype the model\'s copy is refused, by tool, JSON pointer and keyword', () => {
  const refused = {
    'tuple items': [P({ type: 'array', items: [{ type: 'string' }, { type: 'number' }] }), '/properties/p/items', 'items (an array)'],
    prefixItems: [P({ type: 'array', prefixItems: [{ type: 'string' }] }), '/properties/p/prefixItems', 'prefixItems'],
    'patternProperties beside additionalProperties false': [P({ type: 'object', patternProperties: { '^a': { type: 'string' } }, additionalProperties: false }), '/properties/p/patternProperties', 'patternProperties'],
    'patternProperties beside an additionalProperties schema': [P({ type: 'object', patternProperties: { '^a': { type: 'string' } }, additionalProperties: { type: 'number' } }), '/properties/p/patternProperties', 'patternProperties'],
    'an object in enum': [P({ enum: ['a', { b: 1 }] }), '/properties/p/enum', 'enum with a non-scalar value'],
    'an array in enum': [P({ enum: [[1]] }), '/properties/p/enum', 'enum with a non-scalar value'],
    'an object const': [P({ const: { a: 1 } }), '/properties/p/const', 'enum with a non-scalar value'],
    'an enum of a number and a string with no type': [P({ enum: [1, 'a'] }), '/properties/p/enum', 'enum with non-string values and no type (Codex types it string)'],
    'an enum of a number and a boolean with no type': [P({ enum: [1, true] }), '/properties/p/enum', 'enum with non-string values and no type (Codex types it string)'],
    'a null const with no type': [P({ const: null }), '/properties/p/const', 'enum with non-string values and no type (Codex types it string)'],
    'items true': [P({ type: 'array', items: true }), '/properties/p/items', 'items (a boolean)'],
    'items false': [P({ type: 'array', items: false }), '/properties/p/items', 'items (a boolean)'],
    'allOf with constraints in a member': [P({ allOf: [{ type: 'string' }, { minLength: 2 }] }), '/properties/p/allOf', 'allOf with constraints in its members'],
  };
  for (const [name, [schema, pointer, keyword]] of Object.entries(refused)) {
    assert.deepEqual(codexSchemaProblems('lookup', schema), [`lookup: ${pointer}: ${keyword} is not supported by Codex 0.164.0 (it drops or retypes it)`], name);
  }
});

test('each shape whose drop only widens the model\'s copy is lowered: taken out of the copy offered, said in the description, never refused', () => {
  const lowered = {
    propertyNames: [P({ type: 'object', propertyNames: { pattern: '^a' } }), P({ type: 'object' }), ['p: object, property names must match {"pattern":"^a"}']],
    contains: [P({ type: 'array', items: { type: 'string' }, contains: { const: 'a' } }), P({ type: 'array', items: { type: 'string' } }), ['p: array, at least one item must match {"const":"a"}']],
    'contains with minContains and maxContains': [P({ type: 'array', contains: { const: 'a' }, minContains: 2, maxContains: 3 }), P({ type: 'array' }), ['p: array, at least 2 items must match {"const":"a"}, at most 3 items may match it']],
    dependentRequired: [{ type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, dependentRequired: { a: ['b'] } }, { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } }, ['(the whole value): object, with "a", "b" must be given too']],
    not: [P({ type: 'string', not: { const: 'root' } }), P({ type: 'string' }), ['p: string, must not match {"const":"root"}']],
    'not alone': [P({ not: { type: 'string' } }), P({}), ['p: must not match {"type":"string"}']],
    'if/then/else': [P({ type: 'object', if: { properties: { a: { const: 1 } } }, then: { required: ['b'] }, else: { required: ['c'] } }), P({ type: 'object' }), ['p: object, if it matches {"properties":{"a":{"const":1}}}, it must match {"required":["b"]}, if it does not match {"properties":{"a":{"const":1}}}, it must match {"required":["c"]}']],
    'then without if (it means nothing)': [P({ type: 'object', then: { required: ['b'] } }), P({ type: 'object' }), []],
    'patternProperties with no additionalProperties': [P({ type: 'object', patternProperties: { '^a': { type: 'string' } } }), P({ type: 'object' }), ['p: object, a property named like ^a must match {"type":"string"}']],
    'patternProperties beside additionalProperties true': [P({ type: 'object', patternProperties: { '^a': { type: 'string' } }, additionalProperties: true }), P({ type: 'object', additionalProperties: true }), ['p: object, a property named like ^a must match {"type":"string"}']],
    'an enum of integers with no type': [P({ enum: [1, 2, 3] }), P({ enum: [1, 2, 3], type: 'integer' }), []],
    'an enum of numbers with no type': [P({ enum: [1.5, 2] }), P({ enum: [1.5, 2], type: 'number' }), []],
    'an enum of booleans with no type': [P({ enum: [true, false] }), P({ enum: [true, false], type: 'boolean' }), []],
    'a numeric const with no type': [P({ const: 5 }), P({ const: 5, type: 'integer' }), []],
    'a boolean const with no type': [P({ const: true }), P({ const: true, type: 'boolean' }), []],
    // A subschema under a lowered keyword goes with it: its own keywords are neither walked nor said again.
    'a not holding a refused shape and a bound': [P({ type: 'array', not: { prefixItems: [{ minLength: 2 }] } }), P({ type: 'array' }), ['p: array, must not match {"prefixItems":[{"minLength":2}]}']],
  };
  for (const [name, [schema, copy, lines]] of Object.entries(lowered)) {
    const before = JSON.stringify(schema);
    assert.deepEqual(codexSchemaProblems('lookup', schema), [], `${name}: not refused`);
    const out = lowerForCodex(schema);
    assert.deepEqual(out.schema, copy, `${name}: the copy offered`);
    assert.deepEqual(out.lines, lines, `${name}: the lines`);
    assert.equal(JSON.stringify(schema), before, `${name}: the caller's schema is never changed`);
    for (const line of lines) assert.ok(describedDescription('d', schema).includes(`\n- ${line}`), `${name}: in the description`);
  }
});

test('the monid exa/answer shape (propertyNames under body.outputSchema) is lowered, not refused: its copy has no propertyNames and its description says it', () => {
  const exa = { type: 'object', properties: { body: { type: 'object', properties: { outputSchema: { type: 'object', propertyNames: { pattern: '^[a-z]+$' } } } } } };
  assert.deepEqual(codexSchemaProblems('monid__exa__answer', exa), []);
  const { schema, lines } = lowerForCodex(exa);
  assert.ok(!JSON.stringify(schema).includes('propertyNames'), JSON.stringify(schema));
  assert.deepEqual(schema, { type: 'object', properties: { body: { type: 'object', properties: { outputSchema: { type: 'object' } } } } });
  assert.deepEqual(lines, ['body.outputSchema: object, property names must match {"pattern":"^[a-z]+$"}']);
  assert.equal(describedDescription('Answer a question.', exa), `Answer a question.\n\n${DESCRIBED_HEADING}\n- body.outputSchema: object, property names must match {"pattern":"^[a-z]+$"}`);
  // A lowered keyword and a stripped one at one position are said in one line, the stripped words first.
  assert.deepEqual(lowerForCodex(P({ type: 'object', minProperties: 1, propertyNames: { maxLength: 3 } })).lines, ['p: object, at least 1 properties, property names must match {"maxLength":3}']);
  // A long value is cut in its line.
  const long = lowerForCodex(P({ type: 'string', not: { enum: Array.from({ length: 100 }, (_, i) => `value-${i}`) } })).lines[0];
  assert.match(long, /^p: string, must not match \{"enum":\["value-0",.*… \[\d+ more characters\]$/);
  assert.ok(long.length < 300, long);
});

test('every schema position is walked: $defs, union branches, items, additionalProperties, and the submit tool', () => {
  const where = {
    '$defs': { type: 'object', properties: { a: { $ref: '#/$defs/X' } }, $defs: { X: { prefixItems: [] } } },
    definitions: { definitions: { X: { items: true } } },
    'an anyOf branch': P({ anyOf: [{ type: 'null' }, { enum: [{}] }] }),
    'a oneOf branch': P({ oneOf: [{ type: 'string' }, { type: 'array', prefixItems: [] }] }),
    'an items schema': P({ type: 'array', items: { type: 'object', patternProperties: {}, additionalProperties: false } }),
    additionalProperties: P({ type: 'object', additionalProperties: { const: [1] } }),
    'a nested property': { type: 'object', properties: { a: { type: 'object', properties: { b: { enum: [{}] } } } } },
  };
  for (const [name, schema] of Object.entries(where)) assert.equal(codexSchemaProblems('t', schema).length, 1, name);
  // The submit tool's schema is a tool's like any other: a DSL output schema arrives through it.
  const envelope = { type: 'object', properties: { value: { type: 'object', properties: { x: { prefixItems: [] } } } }, required: ['value'] };
  assert.match(codexSchemaProblems('submit', envelope)[0], /^submit: \/properties\/value\/properties\/x\/prefixItems: prefixItems is not supported by Codex 0\.164\.0/);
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
    // Lowered, not refused.
    P({ not: { type: 'string' } }),
    P({ enum: [1, 2, 3] }),
    { type: 'object', properties: { a: { type: 'string' } }, dependentRequired: { a: ['b'] } },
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
  assert.deepEqual(codex.check(spec([tool('lowered', P({ type: 'object', propertyNames: { pattern: '^a' } }))])), [], 'a shape the adapter lowers is no refusal');
  const problems = codex.check(spec([tool('bad', P({ type: 'array', prefixItems: [{ type: 'string' }] })), tool('worse', P({ enum: [{}] }))]));
  assert.equal(problems.length, 2);
  assert.match(problems[0], /^bad: \/properties\/p\/prefixItems: prefixItems is not supported by Codex 0\.164\.0/);
  assert.match(problems[1], /^worse: \/properties\/p\/enum: enum with a non-scalar value/);
});

test('the package gives the shapes check() refuses for Codex (codexSchemaProblems), for a host to refuse a remote MCP tool sooner', () => {
  assert.equal(codexSchemaProblemsOfPackage, codexSchemaProblems);
  assert.match(codexSchemaProblemsOfPackage('greet', P({ enum: [{}] }))[0], /^greet: \/properties\/p\/enum: enum with a non-scalar value is not supported by Codex 0\.164\.0/);
  assert.deepEqual(codexSchemaProblemsOfPackage('greet', P({ not: {} })), [], 'a shape the adapter lowers is no refusal');
  assert.deepEqual(codexSchemaProblemsOfPackage('greet', P({ type: 'string', minLength: 2 })), [], 'a bound Codex only strips is no refusal');
});

test('the recorded column: a schema the adapter does not refuse is offered as itself or as a lowered copy, and comes out of Codex as that less exactly the described keywords', () => {
  const column = JSON.parse(readFileSync(new URL('./fixtures/schema-column.json', import.meta.url), 'utf8')).rows;
  const lowered = JSON.parse(readFileSync(new URL('./fixtures/schema-column-lowered.json', import.meta.url), 'utf8')).rows;
  assert.ok(column.length >= 29);
  assert.ok(lowered.length >= 12);
  // A schema the adapter lowers is offered as its copy: that copy is a row of the lowered column, measured as it is.
  for (const row of column) {
    const offered = lowerForCodex(row.schema).schema;
    if (JSON.stringify(offered) === JSON.stringify(row.schema) || toolSchemaProblems('probe', row.schema).length || codexSchemaProblems('probe', row.schema).length) continue;
    assert.ok(lowered.some((one) => JSON.stringify(one.schema) === JSON.stringify(offered)), `${row.hash} (${row.source}): its lowered copy was measured`);
  }
  for (const row of lowered) {
    assert.deepEqual(lowerForCodex(row.schema).schema, row.schema, `${row.source}: a lowered copy is lowered no further`);
    assert.equal(row.argsIntact, true, `${row.source}: the call's arguments reached the host tool unchanged`);
  }
  const rows = [...column.filter((row) => JSON.stringify(lowerForCodex(row.schema).schema) === JSON.stringify(row.schema)), ...lowered];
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

test("on the pinned binary, a tool with a shape the adapter lowers is offered as its lowered copy, which Codex forwards less exactly the described keywords, its lowered words in the description, and the model's call reaches the tool whole", { skip, timeout: 60_000 }, async () => {
  const shapes = {
    answer: { type: 'object', properties: { body: { type: 'object', properties: { outputSchema: { type: 'object', propertyNames: { pattern: '^[a-z]+$' } } } } } },
    pick: { type: 'object', properties: { n: { enum: [1, 2, 3] } }, required: ['n'] },
    greet: { type: 'object', properties: { name: { type: 'string', not: { const: 'root' } } }, required: ['name'] },
  };
  const got = {};
  const tools = Object.entries(shapes).map(([name, inputSchema]) => ({ name, description: `The ${name} tool.`, inputSchema, replay: 'safe', call: async (args) => { got[name] = args; return { text: 'ok' }; } }));
  const args = { answer: { body: { outputSchema: { abc: 1 } } }, pick: { n: 2 }, greet: { name: 'ada' } };
  const seen = await turn(CLASSIC_MODEL, 'lowered', tools, Object.entries(args).map(([name, value]) => ({ type: 'function_call', name, arguments: JSON.stringify(value), call_id: `call_${name}` })));
  for (const [name, schema] of Object.entries(shapes)) {
    const offered = seen[0].tools.find((t) => t.name === name);
    const { schema: copy, lines } = lowerForCodex(schema);
    assert.deepEqual(offered.parameters, stripDescribed(copy), `${name}: Codex forwarded the lowered copy less exactly the described keywords`);
    for (const line of lines) assert.ok(offered.description.includes(`- ${line}`), `${name}: ${line} in ${JSON.stringify(offered.description)}`);
  }
  assert.equal(seen[0].tools.find((t) => t.name === 'pick').parameters.properties.n.type, 'integer', 'the enum of integers is typed, not string');
  assert.deepEqual(got, args, 'each call reached its tool with its arguments unchanged');
});

test("on the pinned binary, for a code-mode model (gpt-6-luna), the constraints Codex strips reach the model in the tool's section of exec, above a declaration that carries none of them", { skip, timeout: 60_000 }, async () => {
  const seen = await turn('gpt-6-luna', 'described', [rateTool()], [exec('call_rate', 'text(await tools.rate({ score: 3 }));')]);
  const section = codeModeOffer(seen[0]).nested.get('rate');
  assert.ok(section?.startsWith('Rate a thing.'), String(section));
  for (const line of RATE_LINES) assert.ok(section.includes(line), `${line} in ${JSON.stringify(section)}`);
  const declaration = /```ts\n([\s\S]*?)```/.exec(section)?.[1] ?? '';
  assert.equal(declaration, 'declare const tools: { rate(args: {\n  id?: string;\n  // A score.\n  score: number;\n}): Promise<unknown>; };\n', 'the arguments, less every described keyword');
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
  // A remote $ref (shared) and a `prefixItems` (Codex's) in one tool: the shared one first.
  const both = codex.check(spec({ type: 'object', properties: { a: { type: 'array', prefixItems: [{ type: 'string' }] }, r: { $ref: 'https://example.com/x.json' } } }));
  assert.equal(both.length, 2, JSON.stringify(both));
  assert.match(both[0], /\/properties\/r\/\$ref: a remote \$ref/);
  assert.match(both[1], /\/properties\/a\/prefixItems: prefixItems is not supported by Codex/);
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
  assert.deepEqual(codexSchemaProblems('t', deep(100_000, { prefixItems: [] })).length, 1, 'a refusal at the bottom is found');
  assert.equal(lowerForCodex(deep(100_000, { type: 'string', not: { const: '' } })).lines.length, 1, 'a lowered keyword at the bottom is said');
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
    const cyclic = { type: 'object', properties: {}, prefixItems: [] }; cyclic.properties.self = cyclic;
    const codex = codexAdapter({ model: 'm', provider: { origin: 'https://p.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
    const problems = codex.check({ key: 's', label: 'x', system: [], tools: [{ name: 'cyc', description: 'd', inputSchema: cyclic, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' });
    process.stdout.write(JSON.stringify(problems));`;
  const run = spawnSync(process.execPath, ['--max-old-space-size=200', '--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, `the check ended: ${String(run.stderr).slice(0, 200)} (signal ${run.signal})`);
  const problems = JSON.parse(run.stdout);
  // Exactly one problem, the shared check's: the `prefixItems` that Codex's rules would add a second for is never reached.
  assert.equal(problems.length, 1, run.stdout);
  assert.match(problems[0], /^cyc: \/: /);
  assert.match(problems[0], /JSON/);
  assert.ok(!problems.some((p) => /not supported by Codex/.test(p)), 'Codex\'s walk did not run');
});

test("a schema the shared check refuses at the root is refused once, and Codex's rules do not run on it", () => {
  const codex = codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: '/nonexistent', standIn: { command: process.execPath, args: ['-e', ''] } });
  const spec = (inputSchema) => ({ key: 'step:root', label: 'x', system: [], tools: [{ name: 'root', description: 'd', inputSchema, replay: 'safe', call: async () => ({ text: 'ok' }) }], context: 'fresh' });
  // A root that is not an object, with a shape only Codex refuses inside it.
  const problems = codex.check(spec({ type: 'array', items: { type: 'string' }, prefixItems: [] }));
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0], /^root: \/: the root must be/);
  assert.ok(!problems.some((p) => /not supported by Codex/.test(p)));
  // The same shape under an object root is Codex's to refuse.
  assert.match(codex.check(spec({ type: 'object', properties: { p: { type: 'array', prefixItems: [{ type: 'string' }] } } })).join('\n'), /not supported by Codex/);
});

test('the walk itself ends on a cyclic object, without the shared check in front, for every caller', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = `
    const { codexSchemaProblems, describeDropped, describedDescription, lowerForCodex, stripDescribed } = await import('./dist/schema.js');
    const cyclic = { type: 'object', properties: { n: { type: 'integer', minimum: 1 } }, prefixItems: [] }; cyclic.properties.self = cyclic; cyclic.properties.n.back = cyclic;
    cyclic.properties.m = { type: 'string', not: { const: '' } };
    const copy = lowerForCodex(cyclic).schema;
    const out = {
      problems: codexSchemaProblems('t', cyclic),
      described: describeDropped(cyclic),
      description: describedDescription('d', cyclic).length > 0,
      stripped: typeof stripDescribed(cyclic),
      lowered: lowerForCodex(cyclic).lines,
      cycleKept: copy.properties.self === copy && copy !== cyclic,
    };
    process.stdout.write(JSON.stringify(out));`;
  const run = spawnSync(process.execPath, ['--max-old-space-size=200', '--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, `the walk ended: ${String(run.stderr).slice(0, 200)} (signal ${run.signal})`);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.problems, ['t: /prefixItems: prefixItems is not supported by Codex 0.164.0 (it drops or retypes it)']);
  assert.deepEqual(out.described, ['n: integer, at least 1']);
  assert.deepEqual(out.lowered, ['m: string, must not match {"const":""}', 'n: integer, at least 1']);
  assert.equal(out.cycleKept, true, 'the copy keeps the cycle, in its own objects');
  assert.equal(out.description, true);
  assert.equal(out.stripped, 'object');
});

test('a oneOf with a branch the model\'s copy widens is offered as anyOf, so a value only one branch took is still taken', async () => {
  const { toolArgumentsCheck } = await import('@parcha/agentrun-kernel');
  const takes = (schema, value) => toolArgumentsCheck(schema)(value).length === 0;
  const cases = {
    'a lowered not': [P({ oneOf: [{ type: 'string', not: { const: 'root' } }, { const: 'root' }] }), 'root'],
    'a bound Codex strips': [P({ oneOf: [{ type: 'string', maxLength: 3 }, { type: 'string', minLength: 4 }] }), 'abcd'],
    'a $ref that may reach a widened schema': [{ type: 'object', $defs: { short: { type: 'string', maxLength: 3 } }, properties: { p: { oneOf: [{ $ref: '#/$defs/short' }, { type: 'string', minLength: 4 }] } } }, 'abcd'],
  };
  for (const [name, [schema, value]] of Object.entries(cases)) {
    assert.ok(takes(schema, { p: value }), `${name}: the original takes it`);
    const { schema: offered, lines } = lowerForCodex(schema);
    assert.equal(offered.properties.p.oneOf, undefined, name);
    assert.equal(offered.properties.p.anyOf.length, 2, name);
    // What Codex forwards of the offered copy (it strips the bounds) still takes the value.
    assert.ok(takes(stripDescribed(offered), { p: value }), `${name}: the copy Codex forwards takes it`);
    assert.ok(lines.some((line) => line.startsWith('p: ') && line.includes('exactly one of the alternatives must match')), `${name}: ${lines.join(' | ')}`);
    assert.deepEqual(codexSchemaProblems('t', schema), [], name);
  }
  // Branches nothing widens are left a oneOf, as Codex forwards it (measured).
  const plain = P({ oneOf: [{ type: 'string' }, { type: 'number' }] });
  assert.deepEqual(lowerForCodex(plain).schema, plain);
  // A $ref into a moved branch follows it, so the copy names no place it no longer has.
  const reffed = { type: 'object', properties: { p: { oneOf: [{ type: 'string', maxLength: 3 }, { type: 'number' }] }, q: { $ref: '#/properties/p/oneOf/0' } } };
  const copy = lowerForCodex(reffed).schema;
  assert.equal(copy.properties.q.$ref, '#/properties/p/anyOf/0');
  assert.deepEqual(copy.properties.p.anyOf[0], { type: 'string', maxLength: 3 });
  assert.equal(reffed.properties.q.$ref, '#/properties/p/oneOf/0', 'the original is never changed');
  assert.ok(takes(copy, { p: 'abc', q: 'abc' }) && !takes(copy, { p: 'abc', q: 7 }), 'the moved $ref still resolves');
  // A `#/...` $ref is a pointer into its own resource (the nearest `$id` at or above it): a oneOf moved in another resource
  // leaves it alone, and one moved in its own is followed, relative to that resource.
  const resource = (branch) => ({ $id: 'https://example.com/r', type: 'object', oneOf: [branch, { required: ['n'] }], properties: { s: { type: 'string' }, n: { type: 'number' }, again: { $ref: '#/oneOf/0' } } });
  const nested = (branch) => ({ type: 'object', oneOf: [{ required: ['a'], properties: { a: { maxLength: 3 } } }, { required: ['b'] }], properties: { a: { type: 'string' }, b: { type: 'string' }, r: { $ref: '#/$defs/R' }, first: { $ref: '#/$defs/R/oneOf/0' } }, $defs: { R: resource(branch) } });
  const apart = lowerForCodex(nested({ required: ['s'] })).schema;
  assert.ok(apart.anyOf && apart.$defs.R.oneOf, 'the root moved; the resource\'s oneOf, which nothing widens, did not');
  assert.equal(apart.$defs.R.properties.again.$ref, '#/oneOf/0', 'the resource\'s own pointer is not the root\'s');
  assert.equal(apart.properties.first.$ref, '#/$defs/R/oneOf/0');
  const inside = lowerForCodex(nested({ required: ['s'], properties: { s: { maxLength: 3 } } })).schema;
  assert.ok(inside.anyOf && inside.$defs.R.anyOf && !inside.$defs.R.oneOf);
  assert.equal(inside.$defs.R.properties.again.$ref, '#/anyOf/0', 'followed, relative to its resource');
  assert.equal(inside.properties.first.$ref, '#/$defs/R/anyOf/0', 'followed from the root, through the resource');
  for (const [name, copied] of Object.entries({ apart, inside })) {
    assert.ok(takes(copied, { a: 'x', r: { s: 'abc', again: { s: 'abc' } } }), `${name}: every $ref still resolves`);
    assert.ok(!takes(copied, { a: 'x', r: { s: 'abc', again: { n: 1 } } }), `${name}: and still checks`);
  }
  // A resource inside a moved branch, whose own oneOf moves too: both moves are read from where things were before either.
  const inner = { $id: 'https://example.com/inner', type: 'object', oneOf: [{ required: ['s'], properties: { s: { maxLength: 3 } } }, { required: ['n'] }], properties: { s: { type: 'string' }, n: { type: 'number' }, again: { $ref: '#/oneOf/0' } } };
  const outer = { type: 'object', properties: { p: { oneOf: [inner, { type: 'number' }] }, deep: { $ref: '#/properties/p/oneOf/0/oneOf/1' } } };
  const both = lowerForCodex(outer).schema;
  assert.ok(both.properties.p.anyOf && both.properties.p.anyOf[0].anyOf, 'both oneOfs moved');
  assert.equal(both.properties.p.anyOf[0].properties.again.$ref, '#/anyOf/0', 'the inner resource\'s own pointer follows its own move');
  assert.equal(both.properties.deep.$ref, '#/properties/p/anyOf/0/anyOf/1', 'a root pointer follows both moves');
  assert.ok(takes(both, { p: { s: 'abc', again: { s: 'abc' } }, deep: { n: 1 } }), 'every $ref still resolves');
  assert.ok(!takes(both, { p: { s: 'abc', again: { n: 1 } } }), 'and still checks');
  // A oneOf beside an anyOf of its own is never moved under an allOf (a shape the adapter refuses): one only a bound
  // Codex strips widens is left as it is, and offered; one a lowered keyword widens is refused there.
  const bounded = P({ anyOf: [{ type: 'string' }, { type: 'number' }], oneOf: [{ type: 'string', maxLength: 3 }, { type: 'number' }] });
  assert.deepEqual(lowerForCodex(bounded).schema, bounded);
  assert.deepEqual(codexSchemaProblems('t', bounded), []);
  const lowering = P({ anyOf: [{ type: 'string' }, { type: 'number' }], oneOf: [{ type: 'string', not: { const: 'x' } }, { const: 'x' }] });
  assert.deepEqual(codexSchemaProblems('t', lowering), ['t: /properties/p/oneOf: oneOf beside anyOf, with a shape the adapter lowers in its branches is not supported by Codex 0.164.0 (it drops or retypes it)']);
});

test('a lowered keyword that marks what it matches as evaluated is refused beside a restrictive unevaluatedProperties or unevaluatedItems', () => {
  // The unevaluatedProperties sits above the patternProperties (a member of its allOf), whose matches it counts.
  const props = { type: 'object', allOf: [{ patternProperties: { '^x-': { type: 'string' } } }], properties: { a: { type: 'string' } }, unevaluatedProperties: false };
  assert.deepEqual(codexSchemaProblems('t', P(props)), ['t: /properties/p/allOf/0/patternProperties: patternProperties beside unevaluatedProperties or unevaluatedItems is not supported by Codex 0.164.0 (it drops or retypes it)']);
  const items = { type: 'array', contains: { type: 'string' }, unevaluatedItems: { type: 'number' } };
  assert.deepEqual(codexSchemaProblems('t', P(items)), ['t: /properties/p/contains: contains beside unevaluatedProperties or unevaluatedItems is not supported by Codex 0.164.0 (it drops or retypes it)']);
  const conditional = { type: 'object', unevaluatedProperties: false, properties: { kind: { type: 'string' } }, if: { properties: { kind: { const: 'a' } } }, then: { properties: { a: { type: 'string' } } } };
  assert.deepEqual(codexSchemaProblems('t', conditional), ['t: /if: if beside unevaluatedProperties or unevaluatedItems is not supported by Codex 0.164.0 (it drops or retypes it)']);
  // A keyword that marks nothing evaluated (propertyNames, not, dependentRequired) is still lowered beside one.
  assert.deepEqual(codexSchemaProblems('t', P({ type: 'object', propertyNames: { maxLength: 3 }, unevaluatedProperties: false })), []);
  // unevaluatedProperties true takes any property: nothing is refused.
  assert.deepEqual(codexSchemaProblems('t', P({ ...props, unevaluatedProperties: true })), []);
});

test('a $ref into a subschema a lowered keyword takes with it is refused there; one into a place the copy keeps is not', () => {
  const into = { type: 'object', properties: { p: { type: 'string', not: { const: 'x' } }, q: { $ref: '#/properties/p/not' } } };
  assert.deepEqual(codexSchemaProblems('t', into), ['t: /properties/q/$ref: $ref to a subschema the adapter lowers is not supported by Codex 0.164.0 (it drops or retypes it)']);
  const kept = { type: 'object', properties: { p: { type: 'string', not: { const: 'x' } }, q: { $ref: '#/properties/p' } } };
  assert.deepEqual(codexSchemaProblems('t', kept), []);
  // Within its own resource, with an escaped segment.
  const escaped = { type: 'object', $defs: { R: { $id: 'https://example.com/r', type: 'object', properties: { 'a/b': { type: 'string' }, c: { $ref: '#/properties/a~1b' } } } }, properties: { r: { $ref: '#/$defs/R' } } };
  assert.deepEqual(codexSchemaProblems('t', escaped), []);
});

test('a property named __proto__ stays a property of the copy', () => {
  const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"a":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}');
  const { schema: copy } = lowerForCodex(schema);
  assert.deepEqual(Object.keys(copy.properties), ['__proto__', 'a']);
  assert.equal(Object.getPrototypeOf(copy.properties), Object.prototype);
  assert.equal(JSON.stringify(copy), JSON.stringify(schema));
});
