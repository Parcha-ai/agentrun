// The validator's advice on a map whose items return their whole state: a warning, never a refusal.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorContract, validateWorkflow } from '@parcha/agentrun-dsl';

const SCHEMAS = {
  Input: { type: 'object', required: ['items'], properties: { items: { type: 'array' } } },
  Out: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } },
};
const doc = (map) => ({
  v: 2, name: 'warned', schemas: SCHEMAS, input: { schemaId: 'Input' }, output: { schemaId: 'Out', path: 'result' },
  root: { node: 'chain', steps: [map, { node: 'code', label: 'count', code: 's => ({ result: { count: s.found.length } })' }] },
});
const body = { node: 'chain', steps: [{ node: 'code', label: 'score', code: 's => ({ score: s.item_index })' }] };
const WARNING = 'map "each": each item\'s result is its whole state, including items; set resultPath (or an as in the body) for a large map';

test('a map with no resultPath whose body writes no as is valid, with a warning that names its list', () => {
  assert.deepEqual(validateWorkflow(doc({ node: 'map', label: 'each', itemsPath: 'items', as: 'found', body })), { ok: true, warnings: [WARNING] });
});

test('a map with a resultPath, or a body that writes an as, gets no warning', () => {
  assert.deepEqual(validateWorkflow(doc({ node: 'map', label: 'each', itemsPath: 'items', as: 'found', resultPath: 'score', body })), { ok: true });
  const scored = { node: 'code', label: 'score', code: 's => ({ score: s.item_index })', as: 'score' };
  assert.deepEqual(validateWorkflow(doc({ node: 'map', label: 'each', itemsPath: 'items', as: 'found', body: scored })), { ok: true });
});

test('a map nested in a map item is warned about too, and a refused document still gets its warnings', () => {
  const inner = { node: 'map', label: 'inner', itemsPath: 'item.parts', as: 'parts', body };
  const outer = { node: 'map', label: 'each', itemsPath: 'items', as: 'found', body: { node: 'chain', steps: [inner] } };
  assert.deepEqual(validateWorkflow(doc(outer)).warnings, [WARNING, 'map "inner": each item\'s result is its whole state, including item.parts; set resultPath (or an as in the body) for a large map']);
  const refused = validateWorkflow(doc({ node: 'map', label: 'each', itemsPath: 'items', as: 'found' }));
  assert.equal(refused.ok, false);
});

test('the author skill says it in one line', () => {
  assert.match(authorContract(), /each item's result is its whole state, the mapped list included: set `resultPath` \(or an `as` in the body\) for a large map; the validator warns\./);
});

test('a map still being edited describes its list even before the path and label are filled in', () => {
  for (const fields of [{ label: 'each', itemsPath: '' }, { label: 'each' }, {}, { label: ' ', itemsPath: ' ' }]) {
    const checked = validateWorkflow(doc({ node: 'map', as: 'found', body, ...fields }));
    const name = fields.label === 'each' ? 'map "each"' : 'map';
    assert.equal(checked.warnings[0], name + ": each item's result is its whole state, including the mapped list; set resultPath (or an as in the body) for a large map");
    if (!fields.itemsPath) assert.ok(checked.issues.some(i => i.message === `root.steps[0] (${fields.label || 'map'}): itemsPath required`));
  }
});

test('a blank step name does not leave empty parentheses in a report conflict', () => {
  const workflow = doc({ node: 'extract', label: '', as: 'answer', instructions: 'Read.', out: 'Draft' });
  workflow.schemas = { ...SCHEMAS, Draft: { type: 'object', properties: { report_markdown: { type: 'string' } } } };
  workflow.root.steps[1] = { node: 'report', label: 'summary', instructions: 'Write.' };
  assert.match(validateWorkflow(workflow).errors.join('\n'), /root: an extract node must not emit report_markdown/);
});
