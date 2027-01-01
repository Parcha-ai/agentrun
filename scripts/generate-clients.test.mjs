import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { commandOf, commandsOf, operationsOf, problemsOf, servedDocument } from './generate-clients.mjs';
import { clientText } from './clients/typescript.mjs';
import { offered } from './clients/offered.mjs';
import { SDK_PATHS } from '../packages/serve/dist/sdk/schema.js';

const map = { commands: {}, secretBody: [], omit: {}, multiSegment: {} };
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const command = schema => commandsOf(operationsOf({ paths: { '/things': { post: {
  operationId: 'createThing', tags: ['things'], requestBody: { required: true, content: { 'application/json': { schema } } }, responses: {},
} } } }), map)[0];

test('a message requires content or a dated answer and keeps every scalar flag', async () => {
  const ops = operationsOf(await servedDocument()).filter(op => op.operationId === 'sendMessage');
  const flags = commandsOf(ops, map)[0].bodyFlags;
  assert.deepEqual(flags.map(f => f.name), ['content', 'time_zone', 'max_cost_usd', 'max_turn_cost_usd', 'after_message_id', 'question_asked_at',
    'follow_up_after', 'expect_mode', 'said', 'learn', 'model_key', 'revision', 'effort', 'onepassword_token']);
  assert.ok(flags.every(f => !f.required));
  const [plain, answer] = ops[0].body.type.oneOf;
  assert.deepEqual(plain.required, ['content']);
  assert.equal(plain.properties.answers, undefined);
  assert.deepEqual(answer.required, ['answers', 'question_asked_at']);
  assert.equal(answer.properties.content, undefined);
  assert.equal(answer.properties.said, undefined);
  assert.equal(answer.properties.expect_mode.const, 'answer');
});

test('SDK start keeps the existing scalar flags and adds the start time, the title and the external platform label', () => {
  const operations = operationsOf({ paths: SDK_PATHS });
  const start = commandsOf(operations, map).find(row => row.operationId === 'startSdkRun');
  // `labels` is an object, so it is no flag: a caller passes it in the body.
  assert.deepEqual(start.bodyFlags.map(({ name, type, required }) => ({ name, type, required })), [
    { name: 'runtime', type: 'string', required: true },
    { name: 'input', type: 'string', required: true },
    { name: 'instructions', type: 'string', required: true },
    { name: 'model', type: 'string', required: false },
    { name: 'started_at', type: 'string', required: false },
    { name: 'title', type: 'string', required: false },
    { name: 'platform', type: 'string', required: false },
  ]);
  assert.deepEqual(start.bodyFlags.find(row => row.name === 'runtime').enum, ['claude-agent-sdk', 'codex-sdk', 'eve', 'external']);
  assert.equal(start.bodyFill, undefined, 'no variant discriminator is filled on behalf of the caller');
  assert.equal(operations.find(row => row.operationId === 'startSdkRun').body.type.oneOf.length, 2, 'client types retain their closed alternatives');
});

test('object alternatives expose only compatible flags, union literals, and require only common fields', () => {
  const result = command({ oneOf: [
    object({ kind: { enum: ['sdk', 'eve'] }, input: { type: 'string' }, mode: { enum: ['fast'] },
      value: { type: 'string' }, payload: { type: 'object' }, version: { const: 1 }, tries: { type: 'integer' } }),
    object({ kind: { const: 'external' }, input: { type: 'string' }, mode: { type: 'string' }, platform: { type: 'string' },
      value: { type: 'number' }, payload: { type: 'array' }, version: { const: 1 }, tries: { type: 'integer' } }, ['kind', 'input', 'platform', 'version']),
  ] });
  assert.deepEqual(result.bodyFlags.map(row => row.name), ['kind', 'input', 'mode', 'tries', 'platform']);
  assert.deepEqual(result.bodyFlags.find(row => row.name === 'kind').enum, ['sdk', 'eve', 'external']);
  assert.equal(result.bodyFlags.find(row => row.name === 'mode').enum, undefined, 'a free-text alternative must not inherit another branch’s enum restriction');
  assert.equal(result.bodyFlags.find(row => row.name === 'tries').required, false);
  assert.equal(result.bodyFlags.find(row => row.name === 'platform').required, false);
  assert.deepEqual(result.bodyFill, { version: 1 }, 'only a value fixed and required in every branch is filled');
});

test('open, nested and non-object alternatives keep the whole JSON body instead of guessing flags', () => {
  const closed = object({ kind: { const: 'a' }, input: { type: 'string' } });
  for (const other of [
    { ...closed, additionalProperties: true },
    { ...closed, additionalProperties: undefined },
    { type: 'string' },
    { oneOf: [closed, object({ other: { type: 'string' } })] },
    { allOf: [closed] },
  ]) assert.deepEqual(command({ oneOf: [closed, other] }).bodyFlags, []);
});

test('envelope unions and overlapping or optional discriminators keep body-only input', () => {
  const definition = object({ name: { type: 'string' }, instructions: { type: 'string' } });
  assert.deepEqual(command({ oneOf: [definition, object({ definition })] }).bodyFlags, []);
  for (const variants of [
    [object({ kind: { enum: ['a', 'b'] }, input: { type: 'string' } }), object({ kind: { const: 'b' }, input: { type: 'string' } })],
    [object({ kind: { const: 'a' }, input: { type: 'string' } }, ['input']), object({ kind: { const: 'b' }, input: { type: 'string' } })],
    [object({ kind: { type: 'string' }, input: { type: 'string' } }), object({ kind: { const: 'b' }, input: { type: 'string' } })],
  ]) assert.deepEqual(command({ oneOf: variants }).bodyFlags, []);
});

test('the map emits operations by the audience the document gives each, keeps the listed machine operations, and refuses an operation it cannot place', () => {
  const op = (operationId, audience) => ({ operationId, tags: ['things'], responses: {}, ...(audience ? { 'x-agentrun-audience': audience } : {}) });
  const ops = operationsOf({ paths: {
    '/things': { get: op('listThings', 'customer'), post: op('createThing', 'owner') },
    '/things/poll': { post: op('pollThings', 'machine') },
    '/things/report': { post: op('reportThing', 'machine') },
    '/things/ops': { get: op('operateThings', 'operator') },
  } });
  const emits = { ...map, emit: ['customer', 'owner'], machineKept: ['reportThing'] };
  assert.deepEqual(ops.filter((o) => offered(o, emits)).map((o) => o.operationId), ['listThings', 'createThing', 'reportThing']);
  assert.deepEqual(commandsOf(ops, emits).map((row) => row.operationId).sort(), ['createThing', 'listThings', 'reportThing']);
  assert.deepEqual(ops.filter((o) => offered(o, map)).length, 5, 'a map with no emit offers every audience');
  assert.deepEqual(problemsOf(ops, emits), []);
  const unplaced = operationsOf({ paths: { '/x': { get: op('getX') } } });
  assert.match(problemsOf(unplaced, emits).join('\n'), /getX says no audience the generator knows/);
  assert.match(problemsOf(ops, { ...emits, machineKept: ['listThings'] }).join('\n'), /keeps listThings as a machine operation, which the document says is customer's/);
  assert.match(problemsOf(ops, { ...emits, emit: ['customer', 'admin'] }).join('\n'), /emits admin, which is no audience/);
  assert.match(problemsOf(ops, { ...emits, omit: { pollThings: 'why' } }).join('\n'), /omits pollThings, which its audience \(machine\) leaves out already/);
});

test("the map's summaries give a command the CLI's own help line, the contract's summary kept for every other one and for the clients", () => {
  const ops = operationsOf({ paths: {
    '/things/{id}/stop': { post: { operationId: 'stopThing', tags: ['things'], summary: 'End the current turn', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: {} } },
    '/things': { get: { operationId: 'listThings', tags: ['things'], summary: 'List things', responses: {} } },
  } });
  const summaries = { ...map, summaries: { stopThing: "End the current turn; a pane's run ends for good" } };
  const rows = Object.fromEntries(commandsOf(ops, summaries).map((row) => [row.operationId, row.summary]));
  assert.deepEqual(rows, { stopThing: "End the current turn; a pane's run ends for good", listThings: 'List things' });
  assert.equal(ops.find((op) => op.operationId === 'stopThing').summary, 'End the current turn', "the clients read the operation's own summary");
  assert.deepEqual(problemsOf(ops, summaries), []);
  assert.match(problemsOf(ops, { ...map, summaries: { goneThing: 'x' } }).join('\n'), /names goneThing, which the document has no operation for/);
});

test('a closed empty alternative keeps the control flags optional', () => {
  const control = object({ expected_turn_id: { type: 'string' }, stop_id: { type: 'string' } });
  for (const oneOf of [[object({}), control], [control, object({})]]) {
    const result = command({ oneOf });
    assert.deepEqual(result.bodyFlags.map(({ name, required }) => [name, required]), [
      ['expected_turn_id', false], ['stop_id', false],
    ]);
  }
});

test('flags for the nonempty alternative fill only its required constants', () => {
  const control = object({ version: { const: 1 }, label: { type: 'string' }, mode: { const: 'fast' } }, ['version', 'label']);
  for (const oneOf of [[object({}), control], [control, object({})]]) {
    const result = command({ oneOf });
    assert.deepEqual(result.bodyFill, { version: 1 });
    assert.deepEqual(result.bodyFlags.map(({ name, required }) => [name, required]), [['label', false]]);
  }
});

function optionalClient(schema, { extra = [], config = map, pathParam = 'id' } = {}) {
  const ops = operationsOf({ paths: { [`/things/{${pathParam}}`]: { post: {
    operationId: 'updateThing', tags: ['things'], 'x-agentrun-options-second': 'legacy',
    parameters: [{ name: pathParam, in: 'path', required: true, schema: { type: 'string' } },
      { name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } }],
    requestBody: { content: { 'application/json': { schema } } },
    responses: {},
  } } } });
  return clientText([...ops, ...extra], config, commandOf);
}

const labeled = object({ label: { type: 'string' } });

test('dispatch by field name refuses open optional bodies, including open alternatives', () => {
  assert.doesNotThrow(() => optionalClient(labeled));
  for (const additionalProperties of [true, undefined, { type: 'string' }]) {
    const open = { ...labeled, additionalProperties };
    for (const schema of [open, { oneOf: [object({}), open] }])
      assert.throws(() => optionalClient(schema), /updateThing.*closed/);
  }
});

function assertTypeChecks(code) {
  // Compile in place of the generated module so its imports resolve to the real transport types.
  const file = fileURLToPath(new URL('../packages/client/src/operations.generated.ts', import.meta.url));
  const options = { strict: true, noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = path => path === file ? code : read(path);
  const program = ts.createProgram([file], options, host);
  assert.equal(program.getSourceFile(file)?.text, code);
  assert.equal(ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), host), '');
}

test('the optional body overload rejects path parameters that collide with its bindings', () => {
  for (const pathParam of ['first', 'args', 'second', 'third', 'defined', 'FIRST']) {
    assert.throws(() => optionalClient(labeled, { pathParam }), new RegExp(`updateThing.*path parameter ${pathParam}.*collides`));
  }
  const extra = operationsOf({ paths: { '/things/{first}/{args}': { get: {
    operationId: 'getThing', tags: ['things'], responses: {},
    parameters: ['first', 'args'].map(name => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
  } } } });
  assertTypeChecks(optionalClient(labeled, { extra, pathParam: 'first_id' }));
});

test('the generated optional body overload type-checks both legacy calls and explicit bodies', () => {
  const code = optionalClient({ oneOf: [object({}), labeled] }) + `
    declare const client: Resources;
    const params = { 'Idempotency-Key': 'once' }, options = { timeoutMs: 200 };
    client.things.updateThing('a', options);
    client.things.updateThing('a', params, options);
    client.things.updateThing('a', {}, params, undefined);
    client.things.updateThing('a', { label: 'blue' }, undefined, undefined);
    // @ts-expect-error A body requires both following positions.
    client.things.updateThing('a', { label: 'blue' });
    client.things.updateThing('a', {}, params, options);
    client.things.updateThing('a', { label: 'blue' }, params, options);
  `;
  assertTypeChecks(code);
});

test('an optional body preserves both previous call forms and explicit empty bodies', async () => {
  const source = stripTypeScriptTypes(optionalClient({ oneOf: [object({}), labeled] }));
  const { resources } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  const { updateThing } = resources((operation, path, ...args) => args).things;
  const params = { 'Idempotency-Key': 'once' }, options = { timeoutMs: 200 };
  assert.deepEqual(updateThing('a', options), [undefined, undefined, options]);
  assert.deepEqual(updateThing('a', params, options), [undefined, params, options]);
  assert.deepEqual(updateThing('a', {}, params, undefined), [{}, params, undefined]);
  assert.deepEqual(updateThing('a', {}, params, options), [{}, params, options]);
  const trailing = { ...params, ...options };
  assert.deepEqual(updateThing('a', undefined, trailing), [undefined, undefined, trailing]);
  const extended = { label: 'blue', ...options };
  assert.deepEqual(updateThing('a', extended), [undefined, undefined, extended]);
});

test('a body needs all three positions even with an undefined option property', async () => {
  const code = optionalClient({ oneOf: [object({}), object({ stop_id: { type: 'string' } })] });
  const { resources } = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(code))}`);
  const { updateThing } = resources((operation, path, ...args) => args).things;
  const body = { stop_id: 'stop', signal: undefined };
  const params = new class { get ['Idempotency-Key']() { return 'once'; } }();
  assert.deepEqual(updateThing('a', body, undefined, undefined), [body, undefined, undefined]);
  assert.equal(updateThing('a', {}, params, undefined)[1]['Idempotency-Key'], 'once');
  assert.throws(() => updateThing('a', body), { name: 'TypeError', message: /first of three arguments/ });
  assert.throws(() => updateThing('a', body, params), TypeError);
});

test('adding a body overload leaves the existing template delete method and argument helper unchanged', async () => {
  const ops = operationsOf({ paths: { '/templates/{template}': { delete: {
    operationId: 'deleteTemplate', tags: ['templates'], 'x-agentrun-options-second': 'legacy',
    parameters: [{ name: 'template', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'sha', in: 'query', schema: { type: 'string' } }], responses: {},
  } } } });
  const config = { ...map, commands: { deleteTemplate: ['template', 'delete'] } };
  const legacy = clientText(ops, config, commandOf);
  const combined = optionalClient(labeled, { extra: ops, config });
  for (const part of [/function paramsOrOptions[^]*?\n}/, /.*call\("deleteTemplate".*/]) {
    assert.match(legacy, part);
    assert.equal(combined.match(part)?.[0], legacy.match(part)[0]);
  }
  const { resources } = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(combined))}`);
  const options = new class { timeoutMs = 200; get sha() { return 'inherited'; } }();
  assert.deepEqual(resources((operation, path, ...args) => args).template.delete('a', options), [undefined, undefined, options]);
});

test('the body diagnostic ignores Object.prototype names', async () => {
  const code = optionalClient(object({ constructor: { type: 'string' } }));
  const { resources } = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(code))}`);
  const { updateThing } = resources((operation, path, ...args) => args).things;
  assert.deepEqual(updateThing('a', {}), [undefined, undefined, {}]);
  assert.throws(() => updateThing('a', { constructor: 'value' }), TypeError);
});
