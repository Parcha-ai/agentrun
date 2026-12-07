// A run names a child workflow's steps `<child>/<step>`, so a label holding "/" can name two nodes: `sub/inner` beside a
// child `sub`'s step `inner`. The editor refuses to write such a label (edit.ts), and the validator refuses a document
// that has one, on the node, saying to rename it. A document stored before that still runs: runWorkflow validates with
// `reservedNames: "warn"`, so each such label is a warning there. A pair that does name one node twice is refused where a
// run needs each name once, as before (recovery's duplicate-label check, a save's DUPLICATE_LABEL).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWorkflow, validateWorkflow } from '@parcha/agentrun-dsl';
import * as edit from '@parcha/agentrun-dsl/edit';
import { memoryStore, openRecovery } from '@parcha/agentrun-dsl/recovery';

const record = { type: 'object' };
const flow = (...steps) => ({ v: 2, name: 'slashes', schemas: { Out: record }, output: { schemaId: 'Out', path: 'final' }, root: { node: 'chain', steps } });
const code = (label, body = '(s) => ({})') => ({ node: 'code', label, code: body });
const child = (root) => ({ v: 2, name: 'child', schemas: { In: record, Res: record }, input: { schemaId: 'In' }, output: { schemaId: 'Res', path: 'res' }, root });
const finish = code('finish', '(s) => ({ final: { done: true } })');
/** The issues that name a label holding "/", as [code, path, whether the message says to rename it]. */
const slashed = (workflow, options) => (validateWorkflow(workflow, options).issues ?? []).filter((issue) => /holds "\/"/.test(issue.message))
  .map((issue) => [issue.code, issue.path, /label "[^"]*" holds "\/", which a run names a child workflow's steps with \(<child>\/<step>\); rename it$/.test(issue.message)]);
/** "sub/inner" beside the child "sub"'s step "inner": one name for two nodes. */
const colliding = flow(code('sub/inner'), { node: 'workflow', label: 'sub', workflow: child(code('inner', '(s) => ({ res: { ok: true } })')), input: {}, out: 'Out', as: 'final' });

test('the collision: "sub/inner" beside the child "sub"\'s step "inner" is refused at the node, recovery still refuses the pair, and the host cannot tell the two apart', async () => {
  assert.deepEqual(slashed(colliding), [['NODE_FIELD_INVALID', '/root/steps/0', true]]);
  // What the rule is for: run as written, both nodes reach the host under one label.
  const seen = [];
  const ran = await runWorkflow(colliding, {}, { runCode: async (node, _state, ctx) => { seen.push([ctx.label, ctx.executionPath]); return node.label === 'sub/inner' && ctx.executionPath !== '/root/steps/0' ? { res: { ok: true } } : {}; } });
  assert.equal(ran.status, 'complete');
  assert.deepEqual(seen.map(([label]) => label), ['sub/inner', 'sub/inner']);
  assert.notEqual(seen[0][1], seen[1][1], 'two nodes');
  const driver = await openRecovery(memoryStore(), colliding, { key: 'slashes' });
  await driver.close();
  assert.equal(driver.preStepRefusal?.kind, 'duplicate_label');
  assert.equal(driver.preStepRefusal?.label, 'sub/inner');
});

test('a label holding "/" is refused on the node that has it, of any kind, a child\'s too; a label with no "/" is a name', () => {
  const workflow = flow(
    code('read/write'),
    { node: 'map', label: 'each/one', itemsPath: 'values', as: 'outs', body: code('item') },
    { node: 'workflow', label: 'sub', workflow: child(code('p/q', '(s) => ({ res: {} })')), input: {}, out: 'Out', as: 'sub_out' },
    finish,
  );
  assert.deepEqual(slashed(workflow), [
    ['NODE_FIELD_INVALID', '/root/steps/0', true],
    ['NODE_FIELD_INVALID', '/root/steps/1', true],
    ['NODE_FIELD_INVALID', '/root/steps/2/workflow/root', true],
  ]);
  assert.match(validateWorkflow(workflow).issues.find((issue) => issue.path === '/root/steps/2/workflow/root').message, /child: .*label "p\/q" holds "\/".*rename it$/);
  for (const label of ['a\\b', 'a-b', 'a.b', 'a|b', 'a b']) assert.deepEqual(slashed(flow(code(label), finish)), [], label);
});

test('reservedNames "warn": a stored document with "/" labels has no issue for them; each is a warning, listed with the reserved names in document order, and it runs', async () => {
  const workflow = flow(
    code('read/write', '(s) => ({ wrote: 1 })'),
    code('toString', '(s) => 2'),
    { node: 'workflow', label: 'sub', workflow: child(code('p/q', '(s) => ({ res: { ok: true } })')), input: {}, out: 'Out', as: 'sub_out' },
    code('finish', '(s) => ({ final: { wrote: s.wrote, two: s.toString, sub: s.sub_out } })'),
  );
  assert.equal(validateWorkflow(workflow).ok, false, 'a save refuses it');
  const warned = validateWorkflow(workflow, { reservedNames: 'warn' });
  assert.equal(warned.ok, true, JSON.stringify(warned));
  assert.deepEqual(warned.reserved, [
    { path: '/root/steps/0', field: 'label', name: 'read/write' },
    { path: '/root/steps/1', field: 'label', name: 'toString' },
    { path: '/root/steps/2/workflow/root', field: 'label', name: 'p/q' },
  ]);
  assert.deepEqual(warned.warnings.filter((w) => /holds "\/"/.test(w)).map((w) => /rename it on your next save$/.test(w)), [true, true]);
  const ran = await runWorkflow(workflow, {}, {});
  assert.equal(ran.status, 'complete', JSON.stringify(ran));
  assert.deepEqual(ran.output, { wrote: 1, two: 2, sub: { ok: true } });
});

test('the editor writes no label holding "/": rename, setField, insert and addBranch refuse one, and a stored one may be renamed away', () => {
  // A route's label and an aliased code node's are names, not keys, so "/" is the only thing these refuse.
  const doc = flow({ ...code('first'), as: 'firsts' }, { node: 'route', label: 'pick', valuePath: 'k', otherwise: 'a', branches: { a: { body: code('a_body') } } }, finish);
  const refuses = (run) => assert.throws(run, (error) => error instanceof edit.EditError && error.code === 'NAME_INVALID' && /holds no "\/"/.test(error.message));
  refuses(() => edit.rename(doc, '/root/steps/1', 'pick/one'));
  refuses(() => edit.rename(doc, '/root/steps/0', 'sub/inner'));
  refuses(() => edit.setField(doc, '/root/steps/1', 'label', 'pick/one'));
  refuses(() => edit.insert(doc, '/root', 'steps', 0, { ...code('x/y'), as: 'xy' }));
  refuses(() => edit.insert(doc, '/root', 'steps', 0, { node: 'map', label: 'each', itemsPath: 'values', as: 'outs', body: { ...code('x/y'), as: 'xy' } }));
  refuses(() => edit.addBranch(doc, '/root/steps/1', { ...code('x/y'), as: 'xy' }, 'b'));
  assert.equal(edit.rename(doc, '/root/steps/1', 'pick one').doc.root.steps[1].label, 'pick one');
  const stored = flow({ ...code('read/write'), as: 'rw' }, finish);
  assert.deepEqual(edit.setField(stored, '/root/steps/0', 'label', 'read/write').doc, stored, 'writing the label it holds is no change');
  assert.equal(edit.rename(stored, '/root/steps/0', 'read or write').doc.root.steps[0].label, 'read or write');
});

test('duplicate names a stored "/" label\'s copy, and each label copied inside it, with "_" for "/": a copy of an old node is one a save takes', () => {
  // A map's label is a name; its body's, an unaliased code node's, is the key it writes, carried to the copy's reads.
  const stored = flow({ node: 'map', label: 'read/write', itemsPath: 'values', as: 'outs', body: code('a/b') }, finish);
  const { doc } = edit.duplicate(stored, '/root/steps/0');
  const copy = doc.root.steps[1];
  assert.deepEqual([copy.label, copy.body.label], ['read_write_2', 'a_b_2']);
  assert.deepEqual(slashed(doc).map(([, path]) => path), ['/root/steps/0', '/root/steps/0/body'], 'only the stored originals hold "/"');
});
