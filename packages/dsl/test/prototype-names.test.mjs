// A label, an `as`, a `failedAs` or a route branch that is a name an object's prototype has (`constructor`, `toString`,
// `__proto__` and the rest of Object.prototype's own names) or `prototype` is a reserved name. The editor refuses to write
// one (edit.ts), and the validator refuses a document that has one, saying to rename it. A document stored before that
// still runs: runWorkflow validates with `reservedNames: "warn"`, and every read of a name the engine makes is of the
// state's, the branches' or the node's own keys, so `constructor` finds the user's node or branch and a read of one
// nothing wrote is unset, never Object's function.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getPath, placeholderValue, runWorkflow, validateWorkflow } from '@parcha/agentrun-dsl';
import { applyStateDelta, stateDelta } from '@parcha/agentrun-dsl/recovery';
import { isPrototypeName } from '../dist/vocabulary.js';

const schemas = {
  Any: { type: 'object' },
  Gate: { type: 'object', properties: { ok: { type: 'boolean', description: 'Does it hold?' } }, required: ['ok'] },
};
const flow = (root, output = { schemaId: 'Any' }) => ({ v: 2, name: 'names', schemas, output, root });
const chain = (...steps) => ({ node: 'chain', steps });
const code = (label) => ({ node: 'code', label, code: 's => ({})' });
/** The issues that name a reserved name, as [code, path, the name quoted in the message]. */
const named = (workflow, options) => (validateWorkflow(workflow, options).issues ?? []).filter((issue) => /is a reserved name/.test(issue.message))
  .map((issue) => [issue.code, issue.path, issue.message.match(/"([^"]+)" is a reserved name/)?.[1]]);

const NAMES = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty'];

test('the one predicate: Object.prototype\'s own names and "prototype", nothing that only resembles one', () => {
  for (const name of [...NAMES, 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__defineGetter__']) assert.equal(isPrototypeName(name), true, name);
  for (const name of ['Constructor', 'toStringify', 'my_constructor', 'proto', 'prototypes', 'length', 'name', '']) assert.equal(isPrototypeName(name), false, name);
});

test('a keyed agent labelled as a prototype name, which the output reads, is refused', () => {
  const workflow = flow(chain({ node: 'agent', label: 'toString', instructions: 'Write it.', out: 'Any' }), { schemaId: 'Any', path: 'toString' });
  const result = validateWorkflow(workflow);
  assert.equal(result.ok, false);
  assert.deepEqual(named(workflow), [['NODE_FIELD_INVALID', '/root/steps/0', 'toString']]);
});

test('a label, an as, a failedAs or a route branch that is a prototype name is refused, on the node that has it', () => {
  for (const name of NAMES) {
    const cases = {
      // A label that is only a name (the node writes under its as) is held to it too, as the editor holds it.
      'a judge\'s label': [chain({ node: 'judge', label: name, state: { x: 'y' }, out: 'Gate', as: 'gate' }), '/root/steps/0'],
      'an extract\'s as': [chain(code('first'), { node: 'extract', label: 'draft', instructions: 'Copy it.', out: 'Any', as: name }), '/root/steps/1'],
      'a collecting map\'s failedAs': [chain({ node: 'map', label: 'pages', itemsPath: 'rows', as: 'outs', onItemFailure: 'collect', failedAs: name, body: code('read') }), '/root/steps/0'],
      'a branch of a route by value': [chain({ node: 'route', label: 'kind', valuePath: 'k', otherwise: 'b', branches: { [name]: { body: code('a') }, b: { body: code('b') } } }), '/root/steps/0'],
      'a branch of a route Jev chooses': [chain({ node: 'route', label: 'kind', state: { x: 'y' }, instructions: 'Which kind?', branches: { [name]: { body: code('a') }, b: { body: code('b') } } }), '/root/steps/0'],
      'a node inside a map\'s body': [chain({ node: 'map', label: 'pages', itemsPath: 'rows', as: 'outs', body: code(name) }), '/root/steps/0/body'],
      'a node in a parallel\'s branch': [chain({ node: 'parallel', branches: [code('a'), code(name)] }), '/root/steps/0/branches/1'],
      'a node in a child workflow': [chain({ node: 'workflow', label: 'inner', as: 'inner', out: 'Any', input: {},
        workflow: { v: 2, name: 'kid', schemas, input: { schemaId: 'Any' }, output: { schemaId: 'Any' }, root: code(name) } }), '/root/steps/0/workflow/root'],
    };
    for (const [what, [root, path]] of Object.entries(cases)) {
      const workflow = flow(root);
      assert.equal(validateWorkflow(workflow).ok, false, `${what}: ${name}`);
      assert.deepEqual(named(workflow), [['NODE_FIELD_INVALID', path, name]], `${what}: ${name}`);
      assert.match(validateWorkflow(workflow).issues.find((issue) => /is a reserved name/.test(issue.message)).message, /; rename it$/, `${what}: ${name}`);
      // reservedNames: "warn" (a run's check of a stored document): no issue, one warning, and the name listed where it is.
      const warned = validateWorkflow(workflow, { reservedNames: 'warn' });
      assert.deepEqual(named(workflow, { reservedNames: 'warn' }), [], `${what}: ${name}`);
      const field = what.includes('label') || what.startsWith('a node') ? 'label' : what.includes('failedAs') ? 'failedAs' : what.includes('branch of') ? 'branch' : 'as';
      assert.deepEqual(warned.reserved, [{ path, field, name }], `${what}: ${name}`);
      assert.deepEqual((warned.warnings ?? []).filter((warning) => /is a reserved name/.test(warning)).length, 1, `${what}: ${name}`);
      assert.match((warned.warnings ?? []).find((warning) => /is a reserved name/.test(warning)), /rename it on your next save$/, `${what}: ${name}`);
    }
  }
});

test('reservedNames: "refuse" is the default; "warn" lists each name once, in document order', () => {
  const workflow = flow(chain(code('toString'), { node: 'route', label: 'kind', valuePath: 'toString', otherwise: 'b', as: 'valueOf', branches: { constructor: { body: code('a') }, b: { body: code('b') } } }));
  assert.deepEqual(named(workflow), named(workflow, { reservedNames: 'refuse' }));
  assert.deepEqual(named(workflow).map(([, path, name]) => [path, name]), [['/root/steps/0', 'toString'], ['/root/steps/1', 'valueOf'], ['/root/steps/1', 'constructor']]);
  const warned = validateWorkflow(workflow, { reservedNames: 'warn' });
  assert.equal(warned.ok, true, (warned.errors ?? []).join('; '));
  assert.deepEqual(warned.reserved, [{ path: '/root/steps/0', field: 'label', name: 'toString' }, { path: '/root/steps/1', field: 'as', name: 'valueOf' }, { path: '/root/steps/1', field: 'branch', name: 'constructor' }]);
  assert.equal(validateWorkflow(flow(chain(code('plain')))).reserved, undefined, 'a document with none lists none');
});

test('a name that only resembles a prototype name is a name', () => {
  const workflow = flow(chain(
    { node: 'judge', label: 'Constructor', state: { x: 'y' }, out: 'Gate', as: 'toStringify' },
    { node: 'route', label: 'kind', valuePath: 'toStringify.ok', otherwise: 'proto', branches: { proto: { body: code('my_constructor') }, prototypes: { body: code('valueOfIt') } } },
  ));
  assert.deepEqual(named(workflow), []);
  const result = validateWorkflow(workflow);
  assert.equal(result.ok, true, (result.errors ?? []).join('; '));
});

test('a state read by key or path reads the state\'s own keys: a prototype\'s name nothing wrote is unset', () => {
  for (const name of NAMES) {
    assert.equal(getPath({}, name), undefined, name);
    assert.equal(getPath({ a: {} }, `a.${name}`), undefined, name);
    assert.equal(placeholderValue({}, `state.${name}`), undefined, name);
    assert.equal(getPath(JSON.parse(`{"${name}": "own"}`), name), 'own', name);
    assert.equal(getPath({ a: JSON.parse(`{"${name}": {"b": 1}}`) }, `a.${name}.b`), 1, name);
  }
  assert.equal(getPath([1, 2], 'length'), undefined, 'an array is read by its positions alone, as before');
  assert.equal(getPath([1, 2], '1'), 2);
});

/** A document stored before saves refused reserved names: a node labelled toString writes the branch to take under its
 *  label, a route by value reads it and has a constructor branch, whose call reads {toString} and an unwritten
 *  {constructor?}; a second route by value reads the unwritten constructor and takes its otherwise. */
const stored = () => ({
  v: 2, name: 'stored', schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any', path: 'result' },
  root: chain(
    { node: 'code', label: 'toString', code: '(s) => s.pick' },
    { node: 'route', label: 'by-kind', valuePath: 'toString', as: 'went', branches: {
      constructor: { body: { node: 'call', label: 'act', via: 'tool', tool: 'act', args: { read: '{toString}', unwritten: '{constructor?}', words: 'took {toString}' }, out: 'Any', as: 'acted', deadline_s: 30 } },
      other: { body: { node: 'call', label: 'skip', via: 'tool', tool: 'skip', args: {}, out: 'Any', as: 'acted', deadline_s: 30 } },
    } },
    { node: 'route', label: 'unwritten', valuePath: 'constructor', otherwise: 'missing', as: 'unwritten', branches: {
      missing: { body: { node: 'code', label: 'none', code: '(s) => ({ gone: true })' } },
      present: { body: { node: 'code', label: 'some', code: '(s) => ({ gone: false })' } },
    } },
    { node: 'call', label: 'finish', via: 'tool', tool: 'finish', args: {}, out: 'Any', as: 'finished', deadline_s: 30 },
    { node: 'code', label: 'result', code: '(s) => ({ result: { went: s.went, acted: s.acted, unwritten: s.unwritten, gone: s.gone } })' },
  ),
});

test('a stored document with reserved names is refused by a save\'s check, and runs: started, stopped short, resumed', async () => {
  assert.equal(validateWorkflow(stored()).ok, false, 'a save refuses it');
  const store = new Map(), calls = [];
  let finishFails = true;
  const deps = {
    runEffect: async (request) => {
      calls.push(request.node.tool);
      if (request.node.tool === 'finish' && finishFails) { finishFails = false; throw new Error('the process stopped here'); }
      return request.node.tool === 'act' ? { input: request.input } : { done: true };
    },
    recovery: { supportsExecutionPaths: true, resume: async (_node, _state, _i, path) => store.get(path),
      commit: async (_node, state, _i, path) => { store.set(path, structuredClone(state)); }, pollStartedAt: () => 0, wait: async () => {} },
  };
  await assert.rejects(runWorkflow(stored(), { pick: 'constructor' }, deps), /the process stopped here/);
  const result = await runWorkflow(stored(), { pick: 'constructor' }, deps);
  assert.deepEqual(calls, ['act', 'finish', 'finish'], 'the resume goes on from the stored steps: act is not called again');
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.output.went, { value: 'constructor', taken: 'constructor', fallback: false }, 'the constructor branch is the user\'s, taken by the value toString wrote');
  assert.deepEqual(result.output.acted.input, { read: 'constructor', unwritten: null, words: 'took constructor' }, '{toString} reads the written value; {constructor?} nothing wrote is unset');
  assert.deepEqual(result.output.unwritten, { value: null, taken: 'missing', fallback: true }, 'a route reading constructor nothing wrote finds it missing');
  assert.equal(result.output.gone, true);
});

test('an unwritten {constructor} inside a longer string is unset: the step fails on it, as on any missing path', async () => {
  // A code node's patch (no `as`) leaves what the state holds after it unknown to the validator, so the read is the
  // engine's to judge as it runs.
  const workflow = { v: 2, name: 'inner', schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any', path: 'acted' },
    root: chain({ node: 'code', label: 'patch', code: '(s) => ({ other: 1 })' },
      { node: 'call', label: 'act', via: 'tool', tool: 'act', args: { words: 'made by {constructor}' }, out: 'Any', as: 'acted', deadline_s: 30 }) };
  await assert.rejects(runWorkflow(workflow, {}, { runEffect: async () => { throw new Error('must not run'); } }), (error) => error.reason === 'missing_interpolation' && error.path === 'constructor');
});

test('every reserved name, __proto__ among them, is the state key its node wrote: written, read back, and kept across a map item\'s rebuild', async () => {
  for (const name of NAMES) {
    const workflow = { v: 2, name: 'keys', schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any', path: 'result' },
      root: chain(
        { node: 'code', label: 'write', as: name, code: '(s) => ({ written: true })' },
        { node: 'call', label: 'read', via: 'tool', tool: 'read', args: { got: `{${name}}` }, out: 'Any', as: 'read', deadline_s: 30 },
        { node: 'map', label: 'each', itemsPath: 'rows', as: 'rows_out', resultPath: name, body: { node: 'code', label: 'item', as: name, code: '(s) => ({ item: s.item })' } },
        { node: 'code', label: 'result', code: '(s) => ({ result: { read: s.read, rows: s.rows_out } })' },
      ) };
    assert.equal(validateWorkflow(workflow).ok, false, `${name}: a save refuses it`);
    const result = await runWorkflow(workflow, { rows: [1, 2] }, { runEffect: async (request) => request.input });
    assert.deepEqual(result.output, { read: { got: { written: true } }, rows: [{ item: 1 }, { item: 2 }] }, name);
    assert.equal(Object.hasOwn(result.state, name), true, `${name} is the state's own key`);
    const base = { rows: [1] };
    const state = JSON.parse(`{"rows": [1], "${name}": {"item": 1}}`);
    const rebuilt = applyStateDelta(base, stateDelta(base, state, 'x'));
    assert.equal(Object.hasOwn(rebuilt, name), true, `${name} survives a map item's delta`);
    assert.deepEqual(Object.getOwnPropertyDescriptor(rebuilt, name).value, { item: 1 }, name);
    assert.equal(Object.getPrototypeOf(rebuilt), Object.prototype, `${name}: the rebuilt state is a plain object`);
  }
});

test('a map\'s resultPath and an escalate\'s path read own keys: toString or constructor that nothing wrote is missing', async () => {
  const mapped = { v: 2, name: 'mapped', schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any' },
    root: { node: 'map', label: 'each', itemsPath: 'rows', as: 'outs', resultPath: 'toString', body: { node: 'code', label: 'item', as: 'x', code: '(s) => 1' } } };
  await assert.rejects(runWorkflow(mapped, { rows: [1] }, {}), (error) => error.reason === 'missing_map_result' && error.path === 'toString');
  const events = [];
  const guarded = { v: 2, name: 'guarded', schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any' },
    root: chain({ node: 'code', label: 'patch', code: '(s) => ({ other: 1 })' },
      { node: 'escalate', label: 'guard', when: { predicate: 'field_equals', path: 'constructor', value: 'x' }, kind: 'needs_input', stage: 'check', summary: 'never' }) };
  const result = await runWorkflow(guarded, {}, { onEvent: (event) => events.push(event) });
  assert.equal(result.status, 'complete');
  assert.deepEqual(events.filter((event) => event.type === 'escalate.evaluated').map((event) => [event.detail.fired, event.detail.path_resolved]), [[false, false]]);
});

test('a document with cost advice, a derived input key\'s finding and a reserved name warns of all three, in that order', () => {
  const workflow = { v: 2, name: 'both', schemas: { Any: { type: 'object' }, In: { type: 'object', properties: { items: { type: 'array' } } } },
    input: { schemaId: 'In' }, output: { schemaId: 'Any' },
    root: chain(
      // First: a map or a code node with no `as` leaves the state after it unknown to the reachability checks.
      { node: 'agent', label: 'ask', instructions: 'Do it.', out: 'Any', as: 'asked', requires: ['nowhere'] },
      { node: 'map', label: 'each', itemsPath: 'items', as: 'outs', body: { node: 'code', label: 'one', code: 's => ({})' } },
      { node: 'code', label: 'toString', code: 's => 1' },
    ) };
  const order = [/^map "each": each item's result is its whole state/, /^STATE_PATH_UNPRODUCED at \/root\/steps\/0: /, /^root\.steps\[2\] \(toString\): label "toString" is a reserved name, one an object's prototype has; rename it on your next save$/];
  for (let i = 0; i < 2; i += 1) {
    const warned = validateWorkflow(workflow, { reservedNames: 'warn' });
    assert.equal(warned.ok, true, (warned.errors ?? []).join('; '));
    assert.equal(warned.warnings.length, order.length, JSON.stringify(warned.warnings));
    warned.warnings.forEach((warning, at) => assert.match(warning, order[at]));
    assert.deepEqual(warned.reserved, [{ path: '/root/steps/2', field: 'label', name: 'toString' }]);
  }
  // A save's check: the reserved name is its issue, and the advice and the derived finding stay warnings, in order.
  const refused = validateWorkflow(workflow);
  assert.deepEqual(refused.issues.map(({ code, path }) => [code, path]), [['NODE_FIELD_INVALID', '/root/steps/2']]);
  assert.equal(refused.warnings.length, 2, JSON.stringify(refused.warnings));
  refused.warnings.forEach((warning, at) => assert.match(warning, order[at]));
});
