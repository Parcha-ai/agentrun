// `@parcha/agentrun-dsl/edit`'s calls for a property panel: a judged route's branch criteria, a workflow's schemas and
// the paths that name each, the names a node may read and the references it makes, an open `{placeholder` at a cursor,
// a fresh name, and the placeholders a new node's required fields take. The module is imported whole, so each call is
// checked on its own.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { NODE_FIELDS, validateWorkflow } from '@parcha/agentrun-dsl';
import { workflowGraph } from '@parcha/agentrun-dsl/graph';
import * as edit from '@parcha/agentrun-dsl/edit';

const here = (path) => new URL(path, import.meta.url);
const read = (url) => JSON.parse(readFileSync(url, 'utf8'));
function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); for (const inner of Object.values(value)) deepFreeze(inner); }
  return value;
}
const corpus = [
  ...readdirSync(here('../skills/author/examples/')).filter((f) => f.endsWith('.json') && !f.endsWith('.input.json')).map((f) => `../skills/author/examples/${f}`),
  ...readdirSync(here('./fixtures/graph/')).filter((f) => f.endsWith('.workflow.json')).map((f) => `./fixtures/graph/${f}`),
  './fixtures/issue-triage.workflow.json',
  ...readdirSync(here('./fixtures/edit/')).filter((f) => f.endsWith('.workflow.json')).map((f) => `./fixtures/edit/${f}`),
].map((file) => [file.replace(/^.*\//, ''), deepFreeze(read(here(file)))]);
const doc = (name) => corpus.find(([file]) => file === name)[1];
const allKinds = doc('all-kinds.workflow.json');
const keyed = doc('keyed.workflow.json');
const at = (value, pointer) => pointer === '' ? value : pointer.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~')).reduce((inner, key) => inner?.[key], value);
const json = (value) => JSON.stringify(value);
const validate = (value) => {
  const schema = value.schemas?.[value.input?.schemaId];
  return validateWorkflow(value, schema?.properties ? { inputKeys: Object.keys(schema.properties) } : undefined);
};
const refuses = (run, code, path) => assert.throws(run, (error) => {
  assert.ok(error instanceof edit.EditError, `an EditError, not ${error}`);
  assert.equal(error.code, code, error.message);
  if (path !== undefined) assert.equal(error.path, path);
  return true;
});
/** The result moved, added and removed nothing; each node keeps its own fields unless listed `changed`. */
const keepsNodes = (before, result, changed) => {
  assert.deepEqual([[...result.moved], result.added, result.removed], [[], [], []]);
  assert.deepEqual([...result.changed].sort(), [...changed].sort());
  const after = new Map(workflowGraph(result.doc).nodes.map((node) => [node.path, node.changeCheck]));
  for (const node of workflowGraph(before).nodes) if (!changed.includes(node.path)) assert.equal(after.get(node.path), node.changeCheck, node.path);
};
/** The scopes of a document: "" and each workflow node's path. */
const scopesOf = (value) => ['', ...workflowGraph(value).nodes.filter((node) => node.kind === 'workflow').map((node) => node.path)];
const schemasOf = (value, scope) => scope === '' ? value.schemas : at(value, scope).workflow.schemas;

// ---- branch criteria ----------------------------------------------------------------------------------------------------

test('setBranchCriteria writes or removes a judged route branch\'s criteria, and refuses a route by value or a missing branch', () => {
  const set = edit.setBranchCriteria(allKinds, '/root/steps/7', 'deep', 'It needs a person.');
  keepsNodes(allKinds, set, ['/root/steps/7']);
  assert.equal(at(set.doc, '/root/steps/7/branches/deep/criteria'), 'It needs a person.');
  assert.deepEqual(Object.keys(at(set.doc, '/root/steps/7/branches/deep')), ['criteria', 'body'], 'the field keeps its place');
  assert.equal(at(set.doc, '/root/steps/7/branches/deep/body'), allKinds.root.steps[7].branches.deep.body);
  assert.deepEqual(validate(set.doc).issues ?? [], []);
  const gone = edit.setBranchCriteria(allKinds, '/root/steps/7', 'quick', undefined);
  assert.deepEqual(at(gone.doc, '/root/steps/7/branches/quick'), { body: allKinds.root.steps[7].branches.quick.body });
  assert.deepEqual(validate(gone.doc).issues ?? [], []);
  assert.equal(json(edit.setBranchCriteria(gone.doc, '/root/steps/7', 'quick', 'It is plain.').doc), json({ ...allKinds, root: { ...allKinds.root, steps: allKinds.root.steps.map((step, i) => i !== 7 ? step : { ...step, branches: { deep: step.branches.deep, quick: { body: step.branches.quick.body, criteria: 'It is plain.' } } }) } }));
  refuses(() => edit.setBranchCriteria(allKinds, '/root/steps/8', 'known', 'x'), 'FIELD_INVALID', '/root/steps/8');
  refuses(() => edit.setBranchCriteria(allKinds, '/root/steps/7', 'nope', 'x'), 'BRANCH_NOT_FOUND', '/root/steps/7');
  refuses(() => edit.setBranchCriteria(allKinds, '/root/steps/9', 'deep', 'x'), 'SLOT_INVALID', '/root/steps/9');
  refuses(() => edit.setBranchCriteria(allKinds, '/root/steps/7', 'deep', 3), 'FIELD_INVALID', '/root/steps/7');
});

// ---- schemas --------------------------------------------------------------------------------------------------------------

test('schemaUsers lists the pointers that name a schema: input, output, out, verify.out and a $ref from another schema, per scope', () => {
  assert.deepEqual(edit.schemaUsers(keyed, 'In'), ['/input/schemaId']);
  assert.deepEqual(edit.schemaUsers(keyed, 'Notes'), ['/root/steps/0/out', '/root/steps/3/body/steps/0/out']);
  assert.deepEqual(edit.schemaUsers(keyed, 'Nothing'), []);
  assert.deepEqual(edit.schemaUsers(allKinds, 'Any'), ['/output/schemaId', '/root/steps/10/body/out'], 'a workflow node\'s out names its parent\'s schema');
  assert.deepEqual(edit.schemaUsers(allKinds, 'Any', '/root/steps/10/body'), ['/root/steps/10/body/workflow/output/schemaId']);
  assert.deepEqual(edit.schemaUsers(allKinds, 'ChildIn', '/root/steps/10/body'), ['/root/steps/10/body/workflow/input/schemaId']);
  assert.deepEqual(edit.schemaUsers(allKinds, 'ChildIn'), [], 'the child\'s schemas are its own');
  const verified = deepFreeze({ ...allKinds, root: { ...allKinds.root, steps: allKinds.root.steps.map((step, i) => i !== 1 ? step : { ...step, verify: { out: 'Verdict', state: { draft: '{notes.summary}' } } }) } });
  assert.ok(edit.schemaUsers(verified, 'Verdict').includes('/root/steps/1/verify/out'));
  assert.deepEqual(edit.schemaUsers(doc('evidence-gate.json'), 'Record'), ['/schemas/Input/properties/record/$ref', '/schemas/Result/properties/record/$ref']);
  refuses(() => edit.schemaUsers(allKinds, 'Any', '/root/steps/1'), 'SLOT_INVALID', '/root/steps/1');
  const tree = { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/definitions/Tree' } } } };
  const own = { type: 'object', definitions: { Tree: { type: 'string' } }, properties: { leaf: { $ref: '#/definitions/Tree' } } };
  const recursive = deepFreeze({ ...keyed, schemas: { ...keyed.schemas, Tree: tree, Own: own } });
  assert.deepEqual(edit.schemaUsers(recursive, 'Tree'), ['/schemas/Own/properties/leaf/$ref'], 'a schema\'s $ref to itself is no user; one under another schema\'s own definitions still is, since that schema may be reached by a $ref');
});

test('schemaUsers agrees with the validator: deleting a schema by hand leaves the document valid exactly when nothing names it', () => {
  let checked = 0;
  for (const [name, value] of corpus) for (const scope of scopesOf(value)) for (const id of Object.keys(schemasOf(value, scope))) {
    const pruned = structuredClone(value);
    delete schemasOf(pruned, scope)[id];
    const users = edit.schemaUsers(value, id, scope);
    const issues = validate(pruned).issues ?? [];
    assert.equal(issues.length === 0, users.length === 0, `${name} ${scope || 'document'} ${id}: users ${json(users)}, issues ${json(issues.map((issue) => issue.code))}`);
    checked += 1;
  }
  assert.ok(checked > 40, `${checked} schemas checked`);
});

test('setSchema adds, replaces and removes a schema of the document or of a child; it refuses removing one something names', () => {
  const added = edit.setSchema(keyed, 'Extra', { type: 'object', properties: { x: { type: 'string' } } });
  keepsNodes(keyed, added, []);
  assert.deepEqual(added.doc.schemas.Extra, { type: 'object', properties: { x: { type: 'string' } } });
  assert.equal(json({ ...added.doc, schemas: undefined }), json({ ...keyed, schemas: undefined }), 'only the schemas change');
  assert.equal(json(edit.setSchema(added.doc, 'Extra', undefined).doc), json(keyed));
  const replaced = edit.setSchema(keyed, 'Notes', { type: 'object', required: ['summary'], properties: { summary: { type: 'string' }, extra: { type: 'string' } } });
  assert.deepEqual(Object.keys(replaced.doc.schemas), Object.keys(keyed.schemas), 'a replaced schema keeps its place');
  assert.deepEqual(validate(replaced.doc).issues ?? [], []);
  const child = edit.setSchema(allKinds, 'Extra', { type: 'string' }, '/root/steps/10/body');
  keepsNodes(allKinds, child, ['/root/steps/10/body']);
  assert.deepEqual(at(child.doc, '/root/steps/10/body/workflow/schemas/Extra'), { type: 'string' });
  assert.equal(child.doc.schemas, allKinds.schemas);
  refuses(() => edit.setSchema(keyed, 'Notes', undefined), 'SCHEMA_IN_USE');
  assert.throws(() => edit.setSchema(keyed, 'Notes', undefined), (error) => json(error.related) === json(['/root/steps/0/out', '/root/steps/3/body/steps/0/out']));
  refuses(() => edit.setSchema(allKinds, 'ChildIn', undefined, '/root/steps/10/body'), 'SCHEMA_IN_USE', '/root/steps/10/body');
  refuses(() => edit.setSchema(keyed, 'Nothing', undefined), 'SCHEMA_NOT_FOUND');
  const { schemas: _, ...bare } = keyed;
  assert.deepEqual(edit.setSchema(bare, 'Extra', { type: 'string' }).doc.schemas, { Extra: { type: 'string' } }, 'a workflow with no schemas gets them');
  refuses(() => edit.setSchema(keyed, 'Extra', 'string'), 'SCHEMA_INVALID');
  refuses(() => edit.setSchema(keyed, 'Extra', ['x']), 'SCHEMA_INVALID');
  refuses(() => edit.setSchema(keyed, '', {}), 'NAME_INVALID');
  refuses(() => edit.setSchema(keyed, '__proto__', {}), 'NAME_INVALID');
  refuses(() => edit.setSchema(allKinds, 'Extra', {}, '/root/steps/1'), 'SLOT_INVALID', '/root/steps/1');
  refuses(() => edit.setSchema(allKinds, 'Extra', {}, '/root/steps/99'), 'PATH_NOT_FOUND', '/root/steps/99');
});

// ---- names and references ------------------------------------------------------------------------------------------------

const names = (list) => list.map(({ name, from }) => `${name} <- ${from}`);

test('namesInScope lists what a node may read: the input, the keys written before it in scope with their sidecars, and a map body\'s item', () => {
  assert.deepEqual(names(edit.namesInScope(keyed, '/root/steps/1')), ['topic <- input', 'items <- input', 'draft <- /root/steps/0']);
  const grade = names(edit.namesInScope(keyed, '/root/steps/3/body/steps/1'));
  for (const name of ['item <- engine', 'item_index <- engine', 'draft <- /root/steps/0', 'verdict <- /root/steps/1', 'verdict$answers <- /root/steps/1', 'n <- /root/steps/2', 'line <- /root/steps/3/body/steps/0']) assert.ok(grade.includes(name), `${name} in ${json(grade)}`);
  assert.ok(!grade.some((name) => name.startsWith('graded')), 'a node does not read its own key outside a loop');
  const map = names(edit.namesInScope(keyed, '/root/steps/3'));
  assert.ok(!map.some((name) => /^(item|line) /.test(name)), `the map's own fields see neither its item nor its body's keys: ${json(map)}`);
  const result = names(edit.namesInScope(keyed, '/root/steps/3', 'resultPath'));
  for (const name of ['line <- /root/steps/3/body/steps/0', 'graded <- /root/steps/3/body/steps/1', 'item <- engine']) assert.ok(result.includes(name), `resultPath reads ${name}`);
  assert.ok(names(edit.namesInScope(keyed, '/root/steps/4')).includes('outs <- /root/steps/3'));
  const after = names(edit.namesInScope(allKinds, '/root/steps/12'));
  for (const name of ['chosen <- /root/steps/5', 'chosen$answers <- /root/steps/5', 'kept <- /root/steps/6', 'verdict$answers <- /root/steps/4']) assert.ok(after.includes(name), `${name} in ${json(after)}`);
  assert.ok(!after.some((name) => /^(kept|notes|plan|facts)\$answers /.test(name)), 'a sift, an agent, a decide and an extract write no answers');
  const routedAs = deepFreeze({ ...allKinds, root: { ...allKinds.root, steps: allKinds.root.steps.map((step, i) => i !== 8 ? step : { ...step, as: 'switched' }) } });
  const byValue = names(edit.namesInScope(routedAs, '/root/steps/9'));
  assert.ok(byValue.includes('switched <- /root/steps/8') && !byValue.includes('switched$answers <- /root/steps/8'), 'a route by value writes its choice and no answers');
  assert.deepEqual(names(edit.namesInScope(allKinds, '/root/steps/5', 'describe')).filter((name) => name.endsWith('<- engine')), ['item <- engine', 'item_index <- engine'], 'a pick\'s describe reads its own candidate');
  assert.ok(!names(edit.namesInScope(allKinds, '/root/steps/5')).some((name) => name.endsWith('<- engine')));
  assert.ok(!names(edit.namesInScope(keyed, '/root/steps/4')).some((name) => name.startsWith('line ')), 'scope ends at the map');
});

test('namesInScope follows the scope rules rename carries: a route\'s choice in its branches, a verifier\'s own as, a loop\'s body in until, a child\'s own state', () => {
  const branch = names(edit.namesInScope(allKinds, '/root/steps/7/branches/deep/body'));
  for (const name of ['triaged <- /root/steps/7', 'triaged$answers <- /root/steps/7']) assert.ok(branch.includes(name), `${name} in ${json(branch)}`);
  assert.ok(!names(edit.namesInScope(allKinds, '/root/steps/7')).some((name) => name.startsWith('triaged')), 'the route\'s own fields run before its choice');
  const steps = allKinds.root.steps;
  const verified = deepFreeze({ ...allKinds, root: { ...allKinds.root, steps: steps.map((step, i) => i !== 1 ? step : { ...step, verify: { out: 'Verdict', state: { draft: '{notes.summary}' } } }) } });
  const verify = names(edit.namesInScope(verified, '/root/steps/1', 'verify'));
  for (const name of ['notes <- /root/steps/1', 'submission <- engine']) assert.ok(verify.includes(name), `${name} in ${json(verify)}`);
  assert.ok(!verify.includes('notes$verify <- /root/steps/1'), 'the verifier runs before its verdict is written');
  assert.ok(!names(edit.namesInScope(verified, '/root/steps/1')).includes('notes <- /root/steps/1'), 'only verify sees the submission');
  assert.ok(names(edit.namesInScope(verified, '/root/steps/2')).includes('notes$verify <- /root/steps/1'));
  const loop = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    { node: 'loop', label: 'again', maxIters: 3, until: { predicate: 'empty', path: 'draft.summary' }, body: { node: 'chain', steps: [
      { node: 'judge', label: 'look', state: { last: '{draft?}' }, out: 'Verdict', as: 'looked' },
      { node: 'agent', label: 'draft', instructions: 'Improve it.', state: { last: '{draft?}' }, out: 'Notes' },
    ] } },
  ] } });
  assert.ok(names(edit.namesInScope(loop, '/root/steps/0/body/steps/0')).includes('draft <- /root/steps/0/body/steps/1'), 'a later pass reads an earlier one');
  assert.ok(names(edit.namesInScope(loop, '/root/steps/0', 'until')).includes('draft <- /root/steps/0/body/steps/1'));
  assert.ok(!names(edit.namesInScope(loop, '/root/steps/0')).includes('draft <- /root/steps/0/body/steps/1'));
  assert.ok(names(edit.namesInScope(allKinds, '/root/steps/10/body')).includes('item <- engine'), 'a child workflow node in a map body reads the item in its input');
  assert.deepEqual(names(edit.namesInScope(allKinds, '/root/steps/10/body/workflow/root/steps/0')), ['id <- input'], 'a child reads only its own input');
  assert.deepEqual(names(edit.namesInScope(allKinds, '/root/steps/10/body', 'workflow')), ['id <- input', 'res <- /root/steps/10/body/workflow/root/steps/0']);
  refuses(() => edit.namesInScope(allKinds, '/root/steps/99'), 'PATH_NOT_FOUND');
});

test('namesInScope lists the record keys a code node\'s source names, and its label only while the source could return something else', () => {
  const loopOf = (body) => deepFreeze({ v: 2, name: 'loop', schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any', path: 'settled' },
    root: { node: 'loop', label: 'again', maxIters: 2, until: { predicate: 'field_true', path: 'settled' }, body: { node: 'code', label: 'tick', ...body } } });
  const until = (body) => edit.namesInScope(loopOf(body), '/root', 'until').map(({ name }) => name);
  assert.deepEqual(until({ code: 's => ({ settled: true, total: s.a })' }), ['settled', 'total']);
  assert.deepEqual(until({ code: 's => { if (!s.a) return { settled: false }; return { settled: true, total: 1 }; }' }), ['settled', 'total', 'tick']);
  assert.deepEqual(until({ code: 's => s.a + 1' }), ['tick'], 'a value that is no record is written under the label');
  assert.deepEqual(until({ code: 's => (' }), ['tick'], 'source that does not parse names no key');
  assert.deepEqual(until({ code: 's => ({ settled: true })', as: 'kept' }), ['kept'], 'an `as` holds the whole record');
  assert.deepEqual(until({ code: 's => ({ "invoice.ready": true, settled: true })' }), ['settled'], 'a path splits at a dot, so no path reads a key that holds one');
  assert.deepEqual(names(edit.outputNames(loopOf({ code: 's => ({ "invoice.ready": true, settled: true })' }))), ['settled <- /root/body']);
  assert.deepEqual(names(edit.outputNames(loopOf({ code: 's => ({ settled: true })' }))), ['settled <- /root/body']);
});

test('setWorkflowField writes the document\'s input or output in its place, keeps every other path\'s bytes, removes the input, and refuses anything else', () => {
  const output = edit.setWorkflowField(keyed, 'output', { schemaId: 'Notes', path: 'outs' });
  keepsNodes(keyed, output, []);
  assert.equal(json(output.doc), json({ ...keyed, output: { schemaId: 'Notes', path: 'outs' } }), 'only the output changes, in its place');
  for (const key of Object.keys(keyed).filter((key) => key !== 'output')) assert.equal(output.doc[key], keyed[key], `${key} is the input's own value`);
  assert.deepEqual(validate(output.doc).issues ?? [], []);
  const input = edit.setWorkflowField(keyed, 'input', { schemaId: 'In' });
  keepsNodes(keyed, input, []);
  assert.equal(json(input.doc), json(keyed));
  assert.deepEqual(validate(input.doc).issues ?? [], []);
  const other = edit.setWorkflowField(keyed, 'input', { schemaId: 'Notes' });
  assert.equal(json(other.doc), json({ ...keyed, input: { schemaId: 'Notes' } }));
  const { input: _, ...none } = keyed;
  const removed = edit.setWorkflowField(keyed, 'input', undefined);
  assert.equal(json(removed.doc), json(none));
  assert.equal(removed.doc.root, keyed.root);
  assert.deepEqual(Object.keys(edit.setWorkflowField(none, 'input', { schemaId: 'In' }).doc).at(-1), 'input', 'an input it adds comes last');
  const child = edit.setWorkflowField(allKinds, 'output', { schemaId: 'Any' });
  assert.equal(json(child.doc), json({ ...allKinds, output: { schemaId: 'Any' } }), 'a path left out reads the whole state');
  assert.equal(child.doc.root, allKinds.root, 'a child workflow\'s own output is its node\'s, untouched');
  refuses(() => edit.setWorkflowField(keyed, 'output', undefined), 'FIELD_INVALID', '/output');
  refuses(() => edit.setWorkflowField(keyed, 'output', { path: 'outs' }), 'FIELD_INVALID', '/output');
  refuses(() => edit.setWorkflowField(keyed, 'output', 'Notes'), 'FIELD_INVALID', '/output');
  refuses(() => edit.setWorkflowField(keyed, 'input', ['In']), 'FIELD_INVALID', '/input');
  refuses(() => edit.setWorkflowField(keyed, 'input', { schemaId: ' ' }), 'FIELD_INVALID', '/input');
  refuses(() => edit.setWorkflowField(keyed, 'output', { schemaId: 'Notes', path: 3 }), 'FIELD_INVALID', '/output');
  for (const field of ['name', 'schemas', 'root', 'v']) refuses(() => edit.setWorkflowField(keyed, field, { schemaId: 'Notes' }), 'FIELD_INVALID', '');
  refuses(() => edit.setWorkflowField(null, 'output', { schemaId: 'Notes' }), 'DOCUMENT_INVALID');
});

test('outputNames lists what the output\'s path may read: the input keys and the keys written outside a map\'s body or a child workflow', () => {
  assert.deepEqual(names(edit.outputNames(keyed)), ['topic <- input', 'items <- input', 'draft <- /root/steps/0', 'verdict <- /root/steps/1', 'verdict$answers <- /root/steps/1', 'n <- /root/steps/2', 'outs <- /root/steps/3']);
  const all = names(edit.outputNames(allKinds));
  for (const name of ['notes <- /root/steps/1', 'triaged <- /root/steps/7', 'outs <- /root/steps/10', 'failed <- /root/steps/10']) assert.ok(all.includes(name), `${name} in ${json(all)}`);
  assert.ok(!all.some((name) => / <- \/root\/steps\/10\/body/.test(name)), `nothing a map's body or a child workflow writes: ${json(all)}`);
  // A terminal writes a fixed key: a report or a prose artifact its report_markdown, a file artifact its artifact.
  assert.ok(all.includes('report_markdown <- /root/steps/13'), `a report's report_markdown: ${json(all)}`);
  assert.deepEqual(names(edit.outputNames(doc('artifact.workflow.json'))), ['topic <- input', 'seed <- /root/steps/0', 'report_markdown <- /root/steps/1']);
  const filed = deepFreeze({ ...keyed, output: { schemaId: 'Any', path: 'artifact' }, root: { node: 'chain', steps: [
    { node: 'call', label: 'render', via: 'shell', command: 'render.sh', as: 'render', deadline_s: 5, produces: ['out/deck.pdf'] },
    { node: 'artifact', label: 'deck', type: 'pdf', path: 'out/deck.pdf' },
  ] } });
  assert.equal(validate(filed).ok, true, json(validate(filed).errors));
  assert.deepEqual(names(edit.outputNames(filed)), ['topic <- input', 'items <- input', 'render <- /root/steps/0', 'artifact <- /root/steps/1']);
});

test('readsOf marks a whole-string placeholder with "?" optional, as the engine fills it, and no other read', () => {
  const marked = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    { node: 'agent', label: 'draft', instructions: 'x', state: { plan: '{plan?}', notes: '{topic}', text: 'see {items}' }, out: 'Notes' },
  ] } });
  assert.deepEqual(edit.readsOf(marked, '/root/steps/0'), [
    { pointer: '/root/steps/0/state/plan', name: 'plan', optional: true },
    { pointer: '/root/steps/0/state/notes', name: 'topic' },
    { pointer: '/root/steps/0/state/text', name: 'items' },
  ]);
});

test('readsOf lists each placeholder and state path a node reads, with the pointer of the value it sits in and its head', () => {
  assert.deepEqual(edit.readsOf(keyed, '/root/steps/1'), [
    { pointer: '/root/steps/1/state/text', name: 'draft' }, { pointer: '/root/steps/1/state/whole', name: 'draft' },
    { pointer: '/root/steps/1/state/quoted', name: 'draft' }, { pointer: '/root/steps/1/requires/0', name: 'draft' },
  ]);
  assert.deepEqual(edit.readsOf(keyed, '/root/steps/2'), [], 'code is literal');
  const odd = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    { node: 'agent', label: 'draft', instructions: 'x', state: { 'a/b~c': '{topic}', list: ['{items.0}', 'and {draft$answers?}'] }, out: 'Notes' },
    { node: 'escalate', label: 'stop', when: { predicate: 'not', of: { predicate: 'quote_missing', path: 'topic', pages: ['draft', 'items'] } }, kind: 'k', stage: 's', summary: 'In {draft.summary}.' },
    { node: 'sift', label: 'per', itemsPath: 'items', describe: '{item} of {topic}', out: 'Verdict', as: 'kept' },
  ] } });
  assert.deepEqual(edit.readsOf(odd, '/root/steps/0'), [
    { pointer: '/root/steps/0/state/a~1b~0c', name: 'topic' }, { pointer: '/root/steps/0/state/list/0', name: 'items' },
  ], 'an inner placeholder with "?" is no placeholder');
  assert.deepEqual(edit.readsOf(odd, '/root/steps/1'), [
    { pointer: '/root/steps/1/summary', name: 'draft' }, { pointer: '/root/steps/1/when/of/path', name: 'topic' },
    { pointer: '/root/steps/1/when/of/pages/0', name: 'draft' }, { pointer: '/root/steps/1/when/of/pages/1', name: 'items' },
  ]);
  assert.deepEqual(edit.readsOf(odd, '/root/steps/2'), [{ pointer: '/root/steps/2/describe', name: 'topic' }, { pointer: '/root/steps/2/itemsPath', name: 'items' }], 'describe\'s own item is not state');
  assert.deepEqual(edit.readsOf(allKinds, '/root/steps/10/body'), [
    { pointer: '/root/steps/10/body/input/id', name: 'item' }, { pointer: '/root/steps/10/body/workflow/output/path', name: 'res' },
  ], 'a workflow node\'s input reads its parent; its child\'s output path reads the child');
  for (const [name, value] of corpus) for (const node of workflowGraph(value).nodes) for (const read of edit.readsOf(value, node.path)) {
    const text = at(value, read.pointer);
    assert.equal(typeof text, 'string', `${name} ${read.pointer}`);
    assert.ok(text.includes(read.name), `${name} ${read.pointer}: ${json(text)} names ${read.name}`);
  }
});

/** Reads the corpus makes that namesInScope does not list and the validator does not flag, because neither can know
 *  the key before the run: the input's schema lists no properties. */
const UNKNOWABLE = [
  'map-v3.workflow.json /root/steps/0/itemsPath items',
  'map-v4.workflow.json /root/steps/0/itemsPath items',
  'nested.workflow.json /root/steps/0/itemsPath items',
];

test('every name a corpus node reads is in its scope, or the validator flags it; the exceptions are listed', () => {
  const found = [];
  for (const [name, value] of corpus) {
    const issues = validate(value).issues ?? [];
    for (const node of workflowGraph(value).nodes) for (const read of edit.readsOf(value, node.path)) {
      const field = read.pointer.slice(node.path.length).split('/')[1];
      const scope = edit.namesInScope(value, node.path, field).map((entry) => entry.name);
      if (scope.includes(read.name) || issues.some((issue) => issue.path === node.path)) continue;
      found.push(`${name} ${read.pointer} ${read.name}`);
    }
  }
  assert.deepEqual(found.sort(), [...UNKNOWABLE].sort());
});

// ---- a cursor, a fresh name, a new node ------------------------------------------------------------------------------------

test('openPlaceholderAt finds the open {placeholder at a cursor, by the placeholder grammar', () => {
  const cases = [
    ['Write {', 7, { start: 6, prefix: '' }],
    ['Write {dra', 10, { start: 6, prefix: 'dra' }],
    ['Write {state.draft.su', 21, { start: 6, prefix: 'state.draft.su' }],
    ['{draft$ans', 10, { start: 0, prefix: 'draft$ans' }],
    ['Write {draft} now', 9, { start: 6, prefix: 'dr' }],
    ['Write {draft} now', 13, undefined],
    ['Write {draft?', 13, undefined],
    ['Write {dr aft', 13, undefined],
    ['Write draft', 11, undefined],
    ['{a', 3, undefined],
    ['{a', -1, undefined],
    ['{a', 1.5, undefined],
  ];
  for (const [text, offset, expected] of cases) assert.deepEqual(edit.openPlaceholderAt(text, offset), expected, `${json(text)} at ${offset}`);
});

test('freshName gives a name no label, key, reference, input or code word of any scope holds, and none an object\'s prototype has', () => {
  assert.equal(edit.freshName(keyed, 'note'), 'note');
  assert.equal(edit.freshName(keyed, 'draft'), 'draft_2');
  assert.equal(edit.freshName(keyed, 'topic'), 'topic_2');
  assert.equal(edit.freshName(keyed, 'n'), 'n_2', 'a word of code');
  assert.equal(edit.freshName(keyed, 'item'), 'item_2', 'an engine key');
  assert.equal(edit.freshName(keyed, 'toString'), 'toString_2');
  assert.equal(edit.freshName(allKinds, 'shape'), 'shape_2', 'a label in a child');
  assert.equal(edit.freshName(allKinds, 'id'), 'id_2', 'a child\'s input');
  refuses(() => edit.freshName(keyed, 'a b'), 'NAME_INVALID');
  refuses(() => edit.freshName(keyed, ''), 'NAME_INVALID');
});

test('freshName counts a child workflow that holds no node yet: the keys passed in, its input\'s properties and its output path\'s head', () => {
  // A child's first node is inserted into its empty root: named after a key the child starts or ends with, it would
  // overwrite that key.
  const child = (workflow, input = {}) => ({ v: 2, name: 'parent', root: { node: 'workflow', label: 'sub', input, out: 'o', workflow: { v: 2, name: 'child', ...workflow } } });
  assert.equal(edit.freshName(child({}, { note: '{topic}' }), 'note'), 'note_2', 'a key passed in');
  assert.equal(edit.freshName(child({ input: { schemaId: 'In' }, schemas: { In: { type: 'object', properties: { note: {} } } } }), 'note'), 'note_2', 'an input property');
  assert.equal(edit.freshName(child({ output: { schemaId: 'Out', path: 'note$answers.0' } }), 'note'), 'note_2', 'the output path\'s head');
  assert.equal(edit.placeholderNode(child({}, { agent: '{topic}' }), 'agent').label, 'agent_2');
});

test('freshName gives a numbered name itself when it is free, and its stem\'s next free number when it is taken', () => {
  assert.equal(edit.freshName(keyed, 'note_7'), 'note_7');
  assert.equal(edit.freshName(keyed, 'draft_2'), 'draft_2', 'its stem is taken, the name is not');
  const numbered = { v: 2, name: 'numbered', root: { node: 'chain', steps: ['note', 'note_7'].map((label) => ({ node: 'agent', label, prompt: 'go' })) } };
  assert.equal(edit.freshName(numbered, 'note_7'), 'note_2');
  assert.equal(edit.freshName(numbered, 'note_3'), 'note_3');
});

test('namesInScope answers for a long chain in time a completion can wait for', () => {
  // Each step reads the one before it. The names a step sees are every earlier step's key: before, each writer scanned
  // every later step's subtree across the whole document, so one call took time cubic in the chain's length.
  const steps = Array.from({ length: 600 }, (_, i) => ({ node: 'agent', label: `s${i}`, as: `k${i}`, prompt: i ? `use {k${i - 1}}` : 'start' }));
  const long = { v: 2, name: 'long', root: { node: 'chain', steps } };
  const started = performance.now();
  const names = edit.namesInScope(long, '/root/steps/599');
  const took = performance.now() - started;
  assert.equal(names.length, 599);
  assert.deepEqual(names.at(-1), { name: 'k598', from: '/root/steps/598' });
  assert.ok(took < 2000, `600 steps took ${Math.round(took)} ms`);
});

test('placeholderNode gives a node of a kind that insert accepts, with a fresh name and a placeholder the validator flags in each required field', () => {
  const containers = ['chain', 'parallel', 'map', 'loop', 'route', 'workflow'];
  assert.ok(Object.isFrozen(edit.FIELD_PLACEHOLDERS) && Object.isFrozen(edit.FIELD_PLACEHOLDERS.state));
  for (const graphKind of Object.keys(NODE_FIELDS)) {
    if (containers.includes(graphKind)) { refuses(() => edit.placeholderNode(keyed, graphKind), 'NODE_INVALID'); continue; }
    const node = edit.placeholderNode(keyed, graphKind);
    assert.deepEqual(Object.keys(node), edit.requiredFields({ node: graphKind }), graphKind);
    assert.equal(node.label, edit.freshName(keyed, graphKind));
    if ('as' in node) assert.equal(node.as, node.label);
    const terminal = graphKind === 'report' || graphKind === 'artifact';
    const placed = edit.insert(keyed, '/root', 'steps', terminal ? keyed.root.steps.length : 1, node);
    const path = `/root/steps/${terminal ? keyed.root.steps.length : 1}`;
    const issues = validate(placed.doc).issues ?? [];
    assert.ok(issues.length > 0, `${graphKind}: the validator flags the placeholders`);
    for (const issue of issues) assert.equal(issue.path, path, `${graphKind}: ${issue.code} ${issue.message}`);
  }
  refuses(() => edit.placeholderNode(keyed, 'nope'), 'NODE_INVALID');
});
