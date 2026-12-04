// A label, an `as`, a `failedAs` or a route branch that is a name an object's prototype has (`constructor`, `toString`,
// `__proto__` and the rest of Object.prototype's own names) or `prototype`: a read of one that nothing wrote finds the
// prototype's value. The editor refuses to write one (edit.ts); a document written by hand is refused by the validator.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateWorkflow } from '@parcha/agentrun-dsl';
import { isPrototypeName } from '../dist/vocabulary.js';

const schemas = {
  Any: { type: 'object' },
  Gate: { type: 'object', properties: { ok: { type: 'boolean', description: 'Does it hold?' } }, required: ['ok'] },
};
const flow = (root, output = { schemaId: 'Any' }) => ({ v: 2, name: 'names', schemas, output, root });
const chain = (...steps) => ({ node: 'chain', steps });
const code = (label) => ({ node: 'code', label, code: 's => ({})' });
/** The issues that name a prototype's name, as [code, path, the name quoted in the message]. */
const named = (workflow) => (validateWorkflow(workflow).issues ?? []).filter((issue) => /an object's prototype has/.test(issue.message))
  .map((issue) => [issue.code, issue.path, issue.message.match(/"([^"]+)" is a name/)?.[1]]);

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
    }
  }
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
