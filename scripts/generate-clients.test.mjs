import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { commandOf, commandsOf, operationsOf, problemsOf } from './generate-clients.mjs';
import { clientText } from './clients/typescript.mjs';
import { offered } from './clients/offered.mjs';
import { SDK_PATHS } from '../packages/serve/dist/sdk/schema.js';

const map = { commands: {}, secretBody: [], omit: {}, multiSegment: {} };
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const command = schema => commandsOf(operationsOf({ paths: { '/things': { post: {
  operationId: 'createThing', tags: ['things'], requestBody: { required: true, content: { 'application/json': { schema } } }, responses: {},
} } } }), map)[0];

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

test('an optional body preserves both previous call forms and explicit empty bodies', async () => {
  const ops = operationsOf({ paths: { '/things/{id}': { post: {
    operationId: 'updateThing', tags: ['things'], 'x-agentrun-options-second': 'legacy',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } }],
    requestBody: { content: { 'application/json': { schema: { oneOf: [object({}), object({ label: { type: 'string' } })] } } } },
    responses: {},
  } } } });
  const source = stripTypeScriptTypes(clientText(ops, map, commandOf));
  const { resources } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  const { updateThing } = resources((operation, path, ...args) => args).things;
  const params = { 'Idempotency-Key': 'once' }, options = { timeoutMs: 200 };
  assert.deepEqual(updateThing('a', options), [undefined, undefined, options]);
  assert.deepEqual(updateThing('a', params, options), [undefined, params, options]);
  assert.deepEqual(updateThing('a', {}, params), [{}, params, undefined]);
  assert.deepEqual(updateThing('a', {}, params, options), [{}, params, options]);
  assert.deepEqual(updateThing('a', { label: 'blue' }), [{ label: 'blue' }, undefined, undefined]);
});
