import test from 'node:test';
import assert from 'node:assert/strict';
import { dryRunWorkflow } from '../dist/index.js';

// A dry run makes up its input and every tool result from their schemas. A workflow that joins the two (find the
// order line the input names) then fails on made-up data even when it is right. The host can hand the dry run real
// answers for some calls (`effects`), and a failure says how much of what it ran on was made up.

const schemas = {
  In: { type: 'object', additionalProperties: false, required: ['order_id', 'item_id'], properties: { order_id: { type: 'string' }, item_id: { type: 'string', enum: ['i-1', 'i-2'] } } },
  Order: {
    type: 'object', additionalProperties: false, required: ['id', 'items'],
    properties: { id: { type: 'string' }, items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'price'], properties: { id: { type: 'string' }, price: { type: 'number' } } } } },
  },
  Out: { type: 'object', additionalProperties: false, required: ['price'], properties: { price: { type: 'number' } } },
};
const lookup = { node: 'call', label: 'look up order', via: 'tool', tool: 'orders.get', args: { id: '{order_id}' }, out: 'Order', as: 'order', deadline_s: 5 };
const price = { node: 'code', label: 'line price', code: 's => ({ result: { price: s.order.items.find((x) => x.id === s.item_id).price } })' };
const doc = (steps) => ({ v: 2, name: 'join', schemas, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'result' }, root: { node: 'chain', steps } });
const JOIN = doc([lookup, price]);
const INPUT = { order_id: 'o-1', item_id: 'i-2' };
const ORDER = { id: 'o-1', items: [{ id: 'i-1', price: 3 }, { id: 'i-2', price: 9.5 }] };

test('a join over made-up data fails, and the failure says the input and the call result were made up', async () => {
  const result = await dryRunWorkflow(JOIN);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'line price');
  assert.match(result.problems[0], /^deterministic path threw over schema-conforming inputs \(at "line price"\)/);
  assert.match(result.problems[0], /on made-up values: the input and 1 call result came from their schemas, so a lookup that joins them can miss; give the dry run input and effects to run it on real ones/);
});

test('with the input and the call answered by the host, the same workflow passes', async () => {
  const seen = [];
  let output;
  const result = await dryRunWorkflow(JOIN, { input: INPUT, effects: (request) => { seen.push([request.node.tool, request.input]); return ORDER; }, onOutput: (value) => { output = value; } });
  assert.deepEqual(result, { ok: true, status: 'passed' });
  assert.deepEqual(output, { price: 9.5 });
  assert.deepEqual(seen, [['orders.get', { id: 'o-1' }]]);
});

test('an effect the host leaves undefined is made up, and counted', async () => {
  const twice = doc([lookup, { ...lookup, label: 'look up again', as: 'again' }, price]);
  const result = await dryRunWorkflow(twice, { input: INPUT, effects: (request) => (request.node.label === 'look up again' ? ORDER : undefined) });
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /on made-up values: 1 call result came from its schema/);
});

test('an async host answer counts the same: one that resolves to undefined is made up, one that resolves to a result is used', async () => {
  const twice = doc([lookup, { ...lookup, label: 'look up again', as: 'again' }, price]);
  const effects = async (request) => { await new Promise((resolve) => setImmediate(resolve)); return request.node.label === 'look up again' ? ORDER : undefined; };
  const result = await dryRunWorkflow(twice, { input: INPUT, effects });
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /on made-up values: 1 call result came from its schema/);
  let output;
  const answered = await dryRunWorkflow(JOIN, { input: INPUT, effects: async () => ORDER, onOutput: (value) => { output = value; } });
  assert.deepEqual(answered, { ok: true, status: 'passed' });
  assert.deepEqual(output, { price: 9.5 });
});

test('when nothing was made up, a failure is reported as it always was', async () => {
  const broken = doc([lookup, { ...price, code: 's => ({ result: { price: s.order.items.missing.price } })' }]);
  const result = await dryRunWorkflow(broken, { input: INPUT, effects: () => ORDER });
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.problems[0], /made-up/);
  assert.match(result.problems[0], /^deterministic path threw over schema-conforming inputs \(at "line price"\): /);
});

test('a host answer is held to the call\'s out schema like any result', async () => {
  const result = await dryRunWorkflow(JOIN, { input: INPUT, effects: () => ({ id: 'o-1' }) });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => /items/.test(problem)), JSON.stringify(result.problems));
});
