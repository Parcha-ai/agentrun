import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dryRunWorkflow, runWorkflow, validateWorkflow, withToolResults } from '../dist/index.js';

// A host may declare a tool's result schema once, as `{ name, outputSchema }` in its tools (MCP's field name). A `call`
// via that tool may then leave off `out`: validation, the dry run and the run use the declared schema as if the
// workflow had named it. Without a declaration, `out` stays required.

const ORDER = {
  type: 'object', additionalProperties: false, required: ['customer_id', 'total'],
  properties: { customer_id: { type: 'string' }, total: { type: 'number' } },
};
const TOOLS = [{ name: 'orders.get', outputSchema: ORDER }];
const schemas = {
  In: { type: 'object', additionalProperties: false, required: ['order_id'], properties: { order_id: { type: 'string' } } },
  Out: { type: 'object', additionalProperties: false, required: ['customer', 'total'], properties: { customer: { type: 'string' }, total: { type: 'number' } } },
};
const lookup = (extra = {}) => ({ node: 'call', label: 'look up order', via: 'tool', tool: 'orders.get', args: { id: '{order_id}' }, as: 'order', deadline_s: 5, ...extra });
const summarize = { node: 'code', label: 'summarize', code: 's => ({ result: { customer: s.order.customer_id, total: s.order.total } })' };
const doc = (steps, more = {}) => ({ v: 2, name: 'tool-results', schemas: { ...schemas, ...(more.schemas || {}) }, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'result' }, root: { node: 'chain', steps } });
const WORKFLOW = doc([lookup(), summarize]);
const INPUT = { order_id: 'o-1' };

test('without a declaration, a tool call still needs out, and the error says how else to give it', () => {
  for (const tools of [undefined, ['orders.get'], [{ name: 'orders.get' }]]) {
    const result = validateWorkflow(WORKFLOW, tools === undefined ? undefined : { tools });
    assert.equal(result.ok, false, JSON.stringify(tools));
    assert.deepEqual(result.issues.map((issue) => [issue.code, issue.path]), [['SCHEMA_UNKNOWN', '/root/steps/0']]);
    assert.match(result.issues[0].message, /out schema required for a tool call: name one, or declare tool "orders\.get" with an outputSchema in the host's tools/);
  }
});

test('with a declaration, the call validates without out, and names still check against the same list', () => {
  assert.deepEqual(validateWorkflow(WORKFLOW, { tools: TOOLS }), { ok: true });
  assert.deepEqual(validateWorkflow(WORKFLOW, { tools: ['orders.refund', ...TOOLS] }), { ok: true });
  const unknown = validateWorkflow(doc([lookup({ tool: 'orders.find' }), summarize]), { tools: TOOLS });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.issues.some((issue) => /tool "orders\.find" is not one of the host's tools/.test(issue.message)));
});

test('withToolResults fills out from the declaration under the id tool:<name>, leaving the input untouched', () => {
  const resolved = withToolResults(WORKFLOW, TOOLS);
  assert.equal(resolved.root.steps[0].out, 'tool:orders.get');
  assert.deepEqual(resolved.schemas['tool:orders.get'], ORDER);
  assert.equal(WORKFLOW.root.steps[0].out, undefined);
  assert.equal(WORKFLOW.schemas['tool:orders.get'], undefined);
  assert.equal(withToolResults(WORKFLOW, undefined), WORKFLOW);
  assert.equal(withToolResults(WORKFLOW, ['orders.get']), WORKFLOW);
});

test('a call that names its own out keeps it', () => {
  const loose = doc([lookup({ out: 'Loose' }), summarize], { schemas: { Loose: { type: 'object' } } });
  const resolved = withToolResults(loose, TOOLS);
  assert.equal(resolved.root.steps[0].out, 'Loose');
  assert.equal(resolved.schemas['tool:orders.get'], undefined);
});

test('the dry run synthesizes the declared result, so a code node reading its fields passes', async () => {
  let output;
  const passed = await dryRunWorkflow(WORKFLOW, { tools: TOOLS, onOutput: (value) => { output = value; } });
  assert.equal(passed.ok, true, JSON.stringify(passed));
  assert.equal(passed.status, 'passed');
  assert.equal(typeof output.customer, 'string');
  assert.equal(typeof output.total, 'number');
  const refused = await dryRunWorkflow(WORKFLOW);
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join(' '), /out schema required for a tool call/);
});

test('the run checks the effect against the declared result', async () => {
  const calls = [];
  const runEffect = (answer) => async (request) => { calls.push(request.node.tool); return answer; };
  const done = await runWorkflow(WORKFLOW, INPUT, { tools: TOOLS, runEffect: runEffect({ customer_id: 'c-9', total: 12.5 }) });
  assert.equal(done.status, 'complete');
  assert.deepEqual(done.output, { customer: 'c-9', total: 12.5 });
  await assert.rejects(runWorkflow(WORKFLOW, INPUT, { tools: TOOLS, runEffect: runEffect({ customer_id: 7 }) }), /look up order/);
  await assert.rejects(runWorkflow(WORKFLOW, INPUT, { runEffect: runEffect({ customer_id: 'c-9', total: 1 }) }), /out schema required for a tool call/);
  assert.deepEqual(calls, ['orders.get', 'orders.get']);
});

test('a child workflow\'s tool calls take the declaration too', () => {
  const child = { v: 2, name: 'inner', schemas, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'result' }, root: { node: 'chain', steps: [lookup(), summarize] } };
  const parent = { v: 2, name: 'outer', schemas, input: { schemaId: 'In' }, output: { schemaId: 'Out' }, root: { node: 'workflow', label: 'inner', workflow: child, input: { order_id: '{order_id}' }, out: 'Out', as: 'inner' } };
  assert.equal(validateWorkflow(parent).ok, false);
  assert.deepEqual(validateWorkflow(parent, { tools: TOOLS }), { ok: true });
  assert.equal(withToolResults(parent, TOOLS).root.workflow.root.steps[0].out, 'tool:orders.get');
});

test('a workflow schema already named tool:<name> is never replaced: the call keeps no out and the error says why', () => {
  const taken = doc([lookup(), summarize], { schemas: { 'tool:orders.get': { type: 'string' } } });
  assert.deepEqual(withToolResults(taken, TOOLS).schemas['tool:orders.get'], { type: 'string' });
  const result = validateWorkflow(taken, { tools: TOOLS });
  assert.equal(result.ok, false);
  assert.match(result.issues[0].message, /the workflow already has a schema "tool:orders\.get"/);
});

test('the shared Lean conformance case holds the resolved document: the declaration applied to a call with no out', () => {
  const shared = JSON.parse(readFileSync(new URL('../../../spec/lean/conformance/call-declared-tool-result.json', import.meta.url), 'utf8'));
  const declared = {
    type: 'object', additionalProperties: false, required: ['customer_id', 'total'],
    properties: { customer_id: { type: 'string' }, total: { type: 'number' } },
  };
  const written = {
    v: 2, name: 'declared-tool-result',
    schemas: { In: { type: 'object', required: ['order_id'], properties: { order_id: { type: 'string' } } } },
    input: { schemaId: 'In' }, output: { schemaId: 'tool:orders.get', path: 'order' },
    root: { node: 'call', label: 'lookup', via: 'tool', tool: 'orders.get', args: { id: '{order_id}' }, as: 'order', deadline_s: 5 },
  };
  assert.deepEqual(withToolResults(written, [{ name: 'orders.get', outputSchema: declared }]), shared.workflow);
  assert.deepEqual(validateWorkflow(written, { tools: [{ name: 'orders.get', outputSchema: declared }] }), { ok: true });
});
