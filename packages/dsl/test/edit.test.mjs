// `@parcha/agentrun-dsl/edit`: pure operations on a workflow document, each from one document to the next. The invariants
// a visual editor stands on are checked on every node of a corpus (the authoring examples, the graph fixtures, and edit
// fixtures that between them hold all 17 node kinds): the input is never mutated, a node the operation did not touch
// keeps its graph path (or is reported moved) and its bytes, and the result breaks no rule of the document's structure
// and leaves only the validator issues that operation may (a reference left unproduced, a placeholder to fill in), or
// the operation refuses with one typed EditError.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { NODE_FIELDS, runWorkflow, validateWorkflow } from '@parcha/agentrun-dsl';
import { workflowGraph } from '@parcha/agentrun-dsl/graph';
import {
  EDIT_ERROR_CODES, EditError, addBranch, duplicate, editableFields, insert, locate, move, remove, removeBranch, rename,
  renameBranch, renameKey, requiredFields, setBranchCriteria, setField, unwrap, wrap,
} from '@parcha/agentrun-dsl/edit';

const here = (path) => new URL(path, import.meta.url);
const read = (url) => JSON.parse(readFileSync(url, 'utf8'));
const KINDS = Object.keys(NODE_FIELDS);
/** The validator's codes for a document whose structure is broken, as opposed to one whose fields or references are. */
const STRUCTURAL = new Set(['STRUCTURE_INVALID', 'SHAPE_INVALID', 'NODE_KIND_UNKNOWN', 'NODE_KEY_UNKNOWN', 'DOCUMENT_INVALID']);

const corpus = [
  ...readdirSync(here('../skills/author/examples/')).filter((f) => f.endsWith('.json') && !f.endsWith('.input.json')).map((f) => `../skills/author/examples/${f}`),
  ...readdirSync(here('./fixtures/graph/')).filter((f) => f.endsWith('.workflow.json')).map((f) => `./fixtures/graph/${f}`),
  './fixtures/issue-triage.workflow.json',
  ...readdirSync(here('./fixtures/edit/')).filter((f) => f.endsWith('.workflow.json')).map((f) => `./fixtures/edit/${f}`),
].map((file) => [file.replace(/^.*\//, ''), deepFreeze(read(here(file)))]);
const allKinds = corpus.find(([name]) => name === 'all-kinds.workflow.json')[1];

function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); for (const inner of Object.values(value)) deepFreeze(inner); }
  return value;
}
const at = (doc, path) => path === '' ? doc : path.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~')).reduce((value, key) => value?.[key], doc);
const json = (value) => JSON.stringify(value);
/** Where a node sits, as the module locates it, and whether its slot holds one node. */
const slotOf = (doc, path) => {
  const { parentPath, slot, index } = locate(doc, path);
  return { parent: parentPath, slot, index, single: slot !== 'steps' && slot !== 'branches' };
};
const code = (label, body = '({})') => ({ node: 'code', label, code: `s => (${body})` });

/** The invariants every result keeps. Each node of the input is removed (and listed in `removed`) or survives at its
 *  mapped path (`moved`, else its own) with its kind, and with its change check unless it is listed `changed`; each node
 *  of the result survived or is listed `added`; a surviving node with nothing added, removed, changed or reordered below
 *  it is byte-identical; the document's other fields are untouched. */
function checkResult(before, result, what, { outputMayChange = false } = {}) {
  const { doc: after, moved, added, removed, changed } = result;
  assert.ok(moved instanceof Map, `${what}: moved is a Map`);
  const g0 = workflowGraph(before), g1 = workflowGraph(after);
  const next = new Map(g1.nodes.map((node) => [node.path, node]));
  const gone = new Set(removed), fresh = new Set(added), rewritten = new Set(changed);
  const mapped = (path) => moved.get(path) ?? path;
  const kept = new Set();
  for (const node of g0.nodes) {
    if (gone.has(node.path)) { assert.ok(!moved.has(node.path), `${what}: ${node.path} is removed, not moved`); continue; }
    const now = next.get(mapped(node.path));
    assert.ok(now, `${what}: ${node.path} survives at ${mapped(node.path)}`);
    assert.equal(now.kind, node.kind, `${what}: ${node.path} keeps its kind`);
    kept.add(now.path);
    if (rewritten.has(now.path)) assert.notEqual(now.changeCheck, node.changeCheck, `${what}: ${now.path} is listed changed and did change`);
    else assert.equal(now.changeCheck, node.changeCheck, `${what}: ${node.path} -> ${now.path} keeps its own fields`);
  }
  for (const path of removed) assert.ok(g0.nodes.some((node) => node.path === path), `${what}: removed ${path} was a node`);
  for (const node of g1.nodes) assert.ok(kept.has(node.path) !== fresh.has(node.path), `${what}: ${node.path} is kept or added, never both or neither`);
  assert.equal(new Set(kept).size, g0.nodes.length - removed.length, `${what}: one survivor per kept node`);
  const under = (path, list) => list.some((other) => other === path || other.startsWith(`${path}/`));
  for (const node of g0.nodes) {
    if (gone.has(node.path)) continue;
    const now = mapped(node.path);
    if (under(node.path, removed) || under(now, added) || under(now, changed)) continue;
    const inside = g0.nodes.filter((other) => other.path.startsWith(`${node.path}/`));
    if (!inside.every((other) => mapped(other.path) === now + other.path.slice(node.path.length))) continue;
    assert.equal(json(at(after, now)), json(at(before, node.path)), `${what}: ${node.path} -> ${now} is byte-identical`);
  }
  const rest = (doc) => json({ ...doc, root: undefined, output: outputMayChange ? undefined : doc.output });
  assert.equal(rest(after), rest(before), `${what}: the document's other fields are untouched`);
}
/** The validator, told the input's keys when the input schema names them, so it also checks that each reference is
 *  produced upstream. */
const validate = (doc) => {
  const schema = doc.schemas?.[doc.input?.schemaId];
  return validateWorkflow(doc, schema?.properties ? { inputKeys: Object.keys(schema.properties) } : undefined);
};
const structural = (doc) => (validate(doc).issues ?? []).filter((issue) => STRUCTURAL.has(issue.code));
const refuses = (run, code, path) => assert.throws(run, (error) => {
  assert.ok(error instanceof EditError, `an EditError, not ${error}`);
  assert.equal(error.code, code, error.message);
  if (path !== undefined) assert.equal(error.path, path);
  return true;
});

// ---- the module ------------------------------------------------------------------------------------------------------

test('the module bundles for a browser: it imports only the node-free graph, vocabulary and code reader, whose parser is the one package in it', async () => {
  const at = here('../dist/edit.js');
  const text = readFileSync(at, 'utf8');
  for (const line of text.match(/^\s*import\b.*$|^\s*export\b.*\bfrom\s*["'].*$/gm) ?? []) assert.match(line, /from "\.\/(graph|vocabulary|code-output)\.js";$/, line);
  assert.doesNotMatch(text, /\bimport\s*\(|\brequire\s*\(/);
  const result = await build({ entryPoints: [fileURLToPath(at)], bundle: true, platform: 'browser', format: 'esm', write: false, logLevel: 'silent', metafile: true });
  assert.deepEqual(Object.keys(result.metafile.inputs).map((input) => input.replace(/^.*\//, '')).sort(), ['acorn.mjs', 'code-output.js', 'edit.js', 'graph.js', 'vocabulary.js']);
  assert.doesNotMatch(result.outputFiles[0].text, /["']node:|\bBuffer\b|\beval\s*\(|new\s+Function\b/);
});

test('the error codes are one list, and an EditError carries its code and the path it is about', () => {
  assert.ok(Array.isArray(EDIT_ERROR_CODES) && EDIT_ERROR_CODES.length > 0);
  assert.equal(new Set(EDIT_ERROR_CODES).size, EDIT_ERROR_CODES.length);
  const error = new EditError('PATH_NOT_FOUND', '/root/steps/9', 'no node');
  assert.ok(error instanceof Error);
  assert.deepEqual([error.name, error.code, error.path, error.message], ['EditError', 'PATH_NOT_FOUND', '/root/steps/9', 'no node']);
  refuses(() => remove(allKinds, '/root/steps/99'), 'PATH_NOT_FOUND', '/root/steps/99');
  refuses(() => remove(null, '/root'), 'DOCUMENT_INVALID');
});

test('the fields of each node kind are the schema\'s: what setField takes, what it never removes, and the child slots it leaves to the tree operations', () => {
  const schema = read(here('../schema/workflow.schema.json'));
  const slots = { chain: ['steps'], parallel: ['branches'], map: ['body'], loop: ['body'], route: ['branches'], workflow: ['workflow'] };
  const variants = (schema.$defs ?? schema.definitions).WorkflowNode.anyOf;
  assert.equal(new Set(variants.map((variant) => variant.properties.node.const)).size, 17);
  for (const variant of variants) {
    const kind = variant.properties.node.const;
    const sample = { node: kind, ...(kind === 'route' && 'valuePath' in variant.properties ? { valuePath: 'x' } : {}) };
    const own = Object.keys(variant.properties).filter((key) => key !== 'node' && !(slots[kind] ?? []).includes(key)).sort();
    assert.deepEqual([...editableFields(sample)].sort(), own, `${kind}: setField's fields`);
    assert.deepEqual([...requiredFields(sample)].sort(), [...variant.required].sort(), `${kind}: required fields`);
  }
});

test('locate names where a node sits: its parent, the slot it is in and its index there', () => {
  const doc = { v: 2, name: 'where', schemas: {}, output: { schemaId: 'Any', path: 'x' }, root: { node: 'chain', steps: [
    { node: 'parallel', label: 'fan', branches: [{ node: 'map', label: 'each', itemsPath: 'items', as: 'outs', body: code('inner') }, code('side')] },
    { node: 'route', label: 'pick', valuePath: 'v', branches: { 0: { body: code('zero') }, 'a/b': { body: code('slash') } } },
    { node: 'workflow', label: 'sub', as: 'sub', out: 'Any', input: {}, workflow: { v: 2, name: 'c', schemas: {}, output: { schemaId: 'Any', path: 'x' }, root: code('deep') } },
  ] } };
  const want = {
    '/root': ['', 'root', 0],
    '/root/steps/0': ['/root', 'steps', 0],
    '/root/steps/0/branches/0': ['/root/steps/0', 'branches', 0],
    '/root/steps/0/branches/0/body': ['/root/steps/0/branches/0', 'body', 0],
    '/root/steps/0/branches/1': ['/root/steps/0', 'branches', 1],
    '/root/steps/1': ['/root', 'steps', 1],
    '/root/steps/1/branches/0/body': ['/root/steps/1', 'branches/0/body', 0],
    '/root/steps/1/branches/a~1b/body': ['/root/steps/1', 'branches/a~1b/body', 0],
    '/root/steps/2': ['/root', 'steps', 2],
    '/root/steps/2/workflow/root': ['/root/steps/2', 'workflow/root', 0],
  };
  assert.deepEqual(workflowGraph(doc).nodes.map((node) => node.path), Object.keys(want));
  for (const [path, [parentPath, slot, index]] of Object.entries(want)) assert.deepEqual(locate(doc, path), { parentPath, slot, index }, path);
  assert.equal(locate(allKinds, '/root/steps/99'), undefined);
  assert.equal(locate(allKinds, '/root/steps/0/label'), undefined);
});

// ---- insert, remove, move ----------------------------------------------------------------------------------------------

test('insert into a chain: the later steps are reported moved and keep their bytes, the input is untouched', () => {
  const before = json(allKinds);
  const result = insert(allKinds, '/root', 'steps', 1, code('added', '({ added: 1 })'));
  assert.equal(json(allKinds), before);
  checkResult(allKinds, result, 'insert');
  assert.deepEqual(result.added, ['/root/steps/1']);
  assert.deepEqual(result.removed, []);
  assert.equal(result.moved.get('/root/steps/1'), '/root/steps/2');
  assert.equal(result.moved.get('/root/steps/10/body/workflow/root/steps/0'), '/root/steps/11/body/workflow/root/steps/0');
  assert.equal(result.moved.has('/root/steps/0'), false, 'the step before stays where it was');
  assert.equal(result.doc.root.steps[0], allKinds.root.steps[0], 'an untouched subtree is shared, not copied');
  assert.deepEqual(validate(result.doc).ok, true);
});

test('insert into a slot that holds one node makes a chain of the two; an empty slot takes the node itself', () => {
  const into = insert(allKinds, '/root/steps/10', 'body', 1, code('after_sub', '({ x: 1 })'));
  checkResult(allKinds, into, 'insert body');
  assert.equal(at(into.doc, '/root/steps/10/body').node, 'chain');
  assert.equal(into.moved.get('/root/steps/10/body'), '/root/steps/10/body/steps/0');
  assert.equal(into.moved.get('/root/steps/10/body/workflow/root'), '/root/steps/10/body/steps/0/workflow/root');
  assert.deepEqual(into.added.sort(), ['/root/steps/10/body', '/root/steps/10/body/steps/1']);
  assert.equal(validate(into.doc).ok, true);
  const bare = { ...allKinds, root: undefined };
  const placed = insert(bare, '', 'root', 0, code('only', '({ report_markdown: "x" })'));
  assert.deepEqual(placed.doc.root, code('only', '({ report_markdown: "x" })'));
  assert.deepEqual(placed.added, ['/root']);
  refuses(() => insert(allKinds, '/root/steps/10', 'body', 2, code('x')), 'INDEX_OUT_OF_RANGE');
});

test('insert refuses a placement the schema forbids, an unknown kind, a missing parent, a wrong slot and an index out of range', () => {
  refuses(() => insert(allKinds, '/root/steps/9', 'branches', 0, { node: 'report', label: 'again', instructions: 'x' }), 'STRUCTURE_INVALID', '/root/steps/9');
  refuses(() => insert(allKinds, '/root/steps/10', 'body', 0, { node: 'artifact', label: 'file', type: 'markdown' }), 'STRUCTURE_INVALID');
  refuses(() => insert(allKinds, '/root', 'steps', 3, { node: 'report', label: 'early', instructions: 'x' }), 'STRUCTURE_INVALID', '/root');
  refuses(() => insert(allKinds, '/root', 'steps', 0, { node: 'nope', label: 'x' }), 'NODE_INVALID');
  refuses(() => insert(allKinds, '/root', 'steps', 0, 'code'), 'NODE_INVALID');
  refuses(() => insert(allKinds, '/root', 'steps', 0, { node: 'code', label: 'x' }), 'NODE_INVALID', '/root/steps/0');
  refuses(() => insert(allKinds, '/root', 'steps', 0, { node: 'code', label: 'x', code: 's => ({})', bogus: 1 }), 'NODE_INVALID', '/root/steps/0');
  refuses(() => insert(allKinds, '/root', 'steps', 0, { node: 'chain', steps: [] }), 'STRUCTURE_INVALID', '/root/steps/0');
  refuses(() => insert(allKinds, '/root/steps/42', 'steps', 0, code('x')), 'PATH_NOT_FOUND', '/root/steps/42');
  refuses(() => insert(allKinds, '/root', 'body', 0, code('x')), 'SLOT_INVALID');
  refuses(() => insert(allKinds, '/root/steps/7', 'branches/nope/body', 0, code('x')), 'SLOT_INVALID');
  refuses(() => insert(allKinds, '/root/steps/0', 'steps', 0, code('x')), 'SLOT_INVALID');
  refuses(() => insert(allKinds, '/root', 'steps', 15, code('x')), 'INDEX_OUT_OF_RANGE');
  refuses(() => insert(allKinds, '/root', 'steps', -1, code('x')), 'INDEX_OUT_OF_RANGE');
  refuses(() => insert(allKinds, '/root', 'steps', 1.5, code('x')), 'INDEX_OUT_OF_RANGE');
});

test('remove refuses to leave a chain without steps, a parallel or a route with one branch, or a body empty; removal never collapses a chain', () => {
  const lone = { ...allKinds, root: { node: 'chain', steps: [code('only', '({ report_markdown: "x" })')] } };
  refuses(() => remove(lone, '/root/steps/0'), 'STRUCTURE_INVALID', '/root');
  refuses(() => remove(allKinds, '/root/steps/9/branches/0'), 'STRUCTURE_INVALID', '/root/steps/9');
  refuses(() => remove(allKinds, '/root/steps/10/body'), 'STRUCTURE_INVALID', '/root/steps/10');
  refuses(() => remove(allKinds, '/root/steps/11/body'), 'STRUCTURE_INVALID', '/root/steps/11');
  refuses(() => remove(allKinds, '/root/steps/10/body/workflow/root'), 'STRUCTURE_INVALID', '/root/steps/10/body');
  refuses(() => remove(allKinds, '/root/steps/7/branches/deep/body'), 'STRUCTURE_INVALID', '/root/steps/7');
  const two = insert(allKinds, '/root/steps/11', 'body', 1, code('tock', '({ flag: true })')).doc;
  const one = remove(two, '/root/steps/11/body/steps/1');
  assert.equal(at(one.doc, '/root/steps/11/body').node, 'chain');
  assert.equal(at(one.doc, '/root/steps/11/body').steps.length, 1);
  const gone = remove(allKinds, '/root/steps/12');
  checkResult(allKinds, gone, 'remove');
  assert.deepEqual(gone.removed, ['/root/steps/12']);
  assert.equal(gone.moved.get('/root/steps/13'), '/root/steps/12');
});

test('insert then remove gives back the same bytes, in every array slot of the corpus', () => {
  for (const [name, doc] of corpus) {
    for (const node of workflowGraph(doc).nodes) {
      const { parent, slot, index, single } = slotOf(doc, node.path);
      if (single) continue;
      for (const at of [index, index + 1]) {
        let added;
        try { added = insert(doc, parent, slot, at, code('probe', '({ probe: 1 })')); } catch (error) {
          // Only a step after the root's terminal is refused here: the terminal stays last.
          assert.ok(error instanceof EditError && error.code === 'STRUCTURE_INVALID' && error.path === '/root', `${name}: ${parent}/${slot}/${at}: ${error}`);
          continue;
        }
        assert.equal(json(remove(added.doc, added.added[0]).doc), json(doc), `${name}: ${parent}/${slot}/${at}`);
      }
    }
  }
});

test('move within a chain counts the index in the document as given: the drop point between two steps', () => {
  const down = move(allKinds, '/root/steps/1', '/root', 'steps', 4);
  checkResult(allKinds, down, 'move down');
  assert.deepEqual(down.doc.root.steps.slice(0, 5).map((step) => step.label), ['seed', 'plan', 'facts', 'research', 'check']);
  assert.deepEqual([...down.moved], [['/root/steps/1', '/root/steps/3'], ['/root/steps/2', '/root/steps/1'], ['/root/steps/3', '/root/steps/2']]);
  const up = move(allKinds, '/root/steps/4', '/root', 'steps', 1);
  assert.deepEqual(up.doc.root.steps.slice(0, 5).map((step) => step.label), ['seed', 'check', 'research', 'plan', 'facts']);
  const still = move(allKinds, '/root/steps/4', '/root', 'steps', 5);
  assert.equal(json(still.doc), json(allKinds));
  assert.equal(still.moved.size, 0);
});

test('move across containers keeps the moved subtree\'s bytes and reports every path under it', () => {
  const across = move(allKinds, '/root/steps/9', '/root/steps/11', 'body', 1);
  checkResult(allKinds, across, 'move into loop');
  assert.equal(across.moved.get('/root/steps/9'), '/root/steps/10/body/steps/1');
  assert.equal(across.moved.get('/root/steps/9/branches/1'), '/root/steps/10/body/steps/1/branches/1');
  assert.equal(json(at(across.doc, '/root/steps/10/body/steps/1')), json(allKinds.root.steps[9]));
  refuses(() => move(allKinds, '/root/steps/10', '/root/steps/10', 'body', 0), 'MOVE_INTO_SELF', '/root/steps/10');
  refuses(() => move(allKinds, '/root/steps/9', '/root/steps/9/branches/0', 'body', 0), 'MOVE_INTO_SELF');
  refuses(() => move(allKinds, '/root/steps/13', '/root/steps/9', 'branches', 0), 'STRUCTURE_INVALID');
  refuses(() => move(allKinds, '/root/steps/10/body', '/root', 'steps', 0), 'STRUCTURE_INVALID', '/root/steps/10');
});

// ---- duplicate, wrap, unwrap -----------------------------------------------------------------------------------------

/** A document whose agents write under their labels (no `as`): the references a rename carries and a duplicate follows. */
const keyed = corpus.find(([name]) => name === 'keyed.workflow.json')[1];

test('the keyed fixture validates, so the operations below start from a valid document', () => {
  assert.deepEqual(validate(keyed).issues ?? [], []);
});

test('duplicate places a copy after the node with fresh labels and keys, its own references following its own keys', () => {
  const copy = duplicate(keyed, '/root/steps/3');
  checkResult(keyed, copy, 'duplicate');
  assert.deepEqual(copy.added.sort(), ['/root/steps/4', '/root/steps/4/body', '/root/steps/4/body/steps/0', '/root/steps/4/body/steps/1']);
  const map = at(copy.doc, '/root/steps/4');
  assert.deepEqual([map.label, map.as, map.resultPath], ['each_2', 'outs_2', 'line_2']);
  assert.deepEqual(map.body.steps.map((step) => step.label), ['line_2', 'grade_2']);
  assert.deepEqual(map.body.steps[0].state, { item: '{item}', about: '{draft.summary}' }, 'a key written outside the copy is read as it was');
  assert.deepEqual(map.body.steps[1].state, { text: '{line_2.summary}' });
  assert.equal(map.body.steps[1].as, 'graded_2');
  assert.deepEqual(validate(copy.doc).issues ?? [], []);
  const leaf = duplicate(keyed, '/root/steps/2');
  assert.deepEqual(at(leaf.doc, '/root/steps/3'), { node: 'code', label: 'tally_2', code: 's => ({ n: s.draft.summary.length })' });
  const single = duplicate(allKinds, '/root/steps/11/body');
  assert.deepEqual(at(single.doc, '/root/steps/11/body').steps.map((step) => step.label), ['tick', 'tick_2']);
  refuses(() => duplicate(allKinds, '/root/steps/13'), 'STRUCTURE_INVALID', '/root');
});

test('a duplicate follows its own keys where the writer itself reads them: a route\'s branches, a verifier\'s state', () => {
  const steps = allKinds.root.steps;
  const doc = deepFreeze({ ...allKinds, root: { ...allKinds.root, steps: [
    ...steps.slice(0, 1),
    { ...steps[1], verify: { out: 'Verdict', state: { draft: '{notes.summary}' } } },
    ...steps.slice(2, 7),
    { ...steps[7], branches: { ...steps[7].branches, deep: { ...steps[7].branches.deep, body: { node: 'judge', label: 'deep_check', state: { way: '{triaged}', why: '{triaged$answers}' }, out: 'Verdict', as: 'deep_verdict' } } } },
    ...steps.slice(8),
  ] } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  const route = duplicate(doc, '/root/steps/7');
  assert.equal(at(route.doc, '/root/steps/8').as, 'triaged_2');
  assert.deepEqual(at(route.doc, '/root/steps/8/branches/deep/body').state, { way: '{triaged_2}', why: '{triaged_2$answers}' });
  assert.deepEqual(validate(route.doc).issues ?? [], []);
  const verified = duplicate(doc, '/root/steps/1');
  const copy = at(verified.doc, '/root/steps/2');
  assert.deepEqual([copy.label, copy.as, copy.instructions], ['research_2', 'notes_2', 'Research {topic}.']);
  assert.deepEqual(copy.verify, { out: 'Verdict', state: { draft: '{notes_2.summary}' } }, 'the verifier reads the submission under the node\'s own as');
  assert.deepEqual(validate(verified.doc).issues ?? [], []);
});

test('a key with characters a pattern treats specially is renamed and duplicated like any other', () => {
  const doc = deepFreeze({ ...keyed, root: { ...keyed.root, steps: [{ ...keyed.root.steps[0], label: 'dr(a.ft' }, ...keyed.root.steps.slice(1)] } });
  assert.equal(at(rename(doc, '/root/steps/0', 'note').doc, '/root/steps/0').label, 'note');
  assert.equal(at(duplicate(doc, '/root/steps/0').doc, '/root/steps/1').label, 'dr(a.ft_2');
  assert.deepEqual(rename(keyed, '/root/steps/0', 'note').mentions, ['/root/steps/2'], 'a mention is a whole word');
  const dotted = { ...keyed, root: { ...keyed.root, steps: [{ ...keyed.root.steps[0], label: 'd.aft' }, { node: 'code', label: 'tally', code: 's => ({ n: s.draft.length })' }] } };
  assert.deepEqual(rename(dotted, '/root/steps/0', 'note').mentions, [], 'a "." in the key matches a "." only');
});

test('wrap puts consecutive steps in a new container whose placeholders the validator flags on that container', () => {
  for (const kind of ['map', 'loop', 'route', 'chain']) {
    const wrapped = wrap(allKinds, ['/root/steps/2', '/root/steps/3'], kind);
    checkResult(allKinds, wrapped, `wrap ${kind}`);
    const container = at(wrapped.doc, '/root/steps/2');
    assert.equal(container.node, kind);
    assert.deepEqual(structural(wrapped.doc), [], `wrap ${kind}: no structural issue`);
    assert.deepEqual(wrapped.added.filter((path) => !path.startsWith('/root/steps/2/')), ['/root/steps/2']);
    if (kind !== 'chain') assert.ok((validate(wrapped.doc).issues ?? []).some((issue) => issue.path === '/root/steps/2'), `wrap ${kind}: a placeholder is flagged on the container`);
  }
  const looped = at(wrap(allKinds, ['/root/steps/2'], 'loop').doc, '/root/steps/2');
  assert.deepEqual(looped, { node: 'loop', label: 'loop', body: allKinds.root.steps[2], until: { predicate: '' }, maxIters: 1 });
  const mapped = at(wrap(allKinds, ['/root/steps/2'], 'map').doc, '/root/steps/2');
  assert.deepEqual(mapped, { node: 'map', label: 'map', itemsPath: '', as: 'results', body: allKinds.root.steps[2] });
  const routed = at(wrap(allKinds, ['/root/steps/2'], 'route').doc, '/root/steps/2');
  assert.deepEqual(routed, { node: 'route', label: 'route', valuePath: '', branches: { match: { body: allKinds.root.steps[2] }, skip: { body: { node: 'code', label: 'skip', code: 's => ({})' } } }, otherwise: 'skip' });
  const fanned = wrap(allKinds, ['/root/steps/3', '/root/steps/2'], 'parallel');
  assert.deepEqual(at(fanned.doc, '/root/steps/2').branches.map((step) => step.label), ['plan', 'facts']);
  assert.equal(fanned.moved.get('/root/steps/3'), '/root/steps/2/branches/1');
  refuses(() => wrap(allKinds, ['/root/steps/2'], 'parallel'), 'WRAP_INVALID');
  refuses(() => wrap(allKinds, ['/root/steps/2', '/root/steps/4'], 'chain'), 'WRAP_INVALID');
  refuses(() => wrap(allKinds, ['/root/steps/2', '/root/steps/9/branches/0'], 'chain'), 'WRAP_INVALID');
  refuses(() => wrap(allKinds, [], 'map'), 'WRAP_INVALID');
  refuses(() => wrap(allKinds, ['/root/steps/2'], 'report'), 'WRAP_INVALID');
  refuses(() => wrap(allKinds, ['/root/steps/13'], 'map'), 'STRUCTURE_INVALID');
});

test('unwrap puts a container\'s children where it was, and refuses unless the result is well-formed', () => {
  const loop = unwrap(allKinds, '/root/steps/11');
  checkResult(allKinds, loop, 'unwrap loop');
  assert.equal(at(loop.doc, '/root/steps/11').label, 'tick');
  assert.deepEqual(loop.removed, ['/root/steps/11']);
  const fan = unwrap(allKinds, '/root/steps/9');
  assert.deepEqual(fan.doc.root.steps.slice(9, 11).map((step) => step.label), ['lookup', 'side']);
  assert.equal(fan.moved.get('/root/steps/12'), '/root/steps/13');
  const routed = unwrap(allKinds, '/root/steps/8', 'known');
  assert.equal(at(routed.doc, '/root/steps/8').label, 'known_path');
  assert.deepEqual(routed.removed.sort(), ['/root/steps/8', '/root/steps/8/branches/other/body']);
  assert.deepEqual(validate(routed.doc).issues ?? [], []);
  const chained = wrap(allKinds, ['/root/steps/11/body'], 'chain');
  assert.equal(json(unwrap(chained.doc, '/root/steps/11/body').doc), json(allKinds), 'a chain of one step gives its step back');
  const two = insert(allKinds, '/root/steps/11', 'body', 1, code('tock', '({ flag: true })')).doc;
  refuses(() => unwrap(two, '/root/steps/11/body'), 'UNWRAP_INVALID', '/root/steps/11/body');
  const reads = { ...allKinds, root: { ...allKinds.root, steps: allKinds.root.steps.map((step, i) => i !== 7 ? step : { ...step, branches: { ...step.branches, quick: { body: { node: 'judge', label: 'quick_check', state: { way: '{triaged}' }, out: 'Verdict', as: 'quick_verdict' } } } }) } };
  refuses(() => unwrap(reads, '/root/steps/7', 'quick'), 'UNWRAP_INVALID', '/root/steps/7');
  assert.equal(at(unwrap(reads, '/root/steps/7', 'deep').doc, '/root/steps/7').label, 'deep_path', 'a branch that does not read the route\'s choice comes out');
  refuses(() => unwrap(allKinds, '/root/steps/8'), 'UNWRAP_INVALID', '/root/steps/8');
  refuses(() => unwrap(allKinds, '/root/steps/8', 'nope'), 'BRANCH_NOT_FOUND', '/root/steps/8');
  refuses(() => unwrap(allKinds, '/root/steps/0'), 'UNWRAP_INVALID', '/root/steps/0');
  refuses(() => unwrap(allKinds, '/root/steps/10/body'), 'UNWRAP_INVALID');
  refuses(() => unwrap(allKinds, '/root'), 'UNWRAP_INVALID', '/root');
});

// ---- branches ----------------------------------------------------------------------------------------------------------

test('addBranch and removeBranch on a parallel and on a route; a branch otherwise or unsure names is kept', () => {
  const fan = addBranch(allKinds, '/root/steps/9', code('third', '({ third: 1 })'));
  checkResult(allKinds, fan, 'add parallel branch');
  assert.deepEqual(fan.added, ['/root/steps/9/branches/2']);
  assert.equal(json(removeBranch(fan.doc, '/root/steps/9', 2).doc), json(allKinds));
  refuses(() => removeBranch(allKinds, '/root/steps/9', 0), 'STRUCTURE_INVALID', '/root/steps/9');
  refuses(() => removeBranch(allKinds, '/root/steps/9', 5), 'BRANCH_NOT_FOUND');
  const routed = addBranch(allKinds, '/root/steps/7', code('later_path', '({ way: "later" })'), 'later');
  checkResult(allKinds, routed, 'add route branch');
  assert.deepEqual(Object.keys(at(routed.doc, '/root/steps/7').branches), ['deep', 'quick', 'later']);
  assert.deepEqual(validate(routed.doc).issues ?? [], []);
  assert.equal(json(removeBranch(routed.doc, '/root/steps/7', 'later').doc), json(allKinds));
  refuses(() => addBranch(allKinds, '/root/steps/7', code('x'), 'deep'), 'BRANCH_TAKEN');
  refuses(() => addBranch(allKinds, '/root/steps/7', code('x')), 'NAME_INVALID');
  refuses(() => addBranch(allKinds, '/root/steps/7', code('x'), ' '), 'NAME_INVALID');
  refuses(() => addBranch(allKinds, '/root/steps/0', code('x'), 'a'), 'SLOT_INVALID');
  refuses(() => removeBranch(allKinds, '/root/steps/7', 'deep'), 'STRUCTURE_INVALID');
  refuses(() => removeBranch(addBranch(allKinds, '/root/steps/8', code('x'), 'more').doc, '/root/steps/8', 'other'), 'BRANCH_IN_USE');
  const unsure = setField(addBranch(allKinds, '/root/steps/7', code('x'), 'more').doc, '/root/steps/7', 'unsure', { branch: 'deep', gte: 0.5 }).doc;
  refuses(() => removeBranch(unsure, '/root/steps/7', 'deep'), 'BRANCH_IN_USE');
  refuses(() => removeBranch(allKinds, '/root/steps/7', 'nope'), 'BRANCH_NOT_FOUND');
});

test('renameBranch keeps the branch order and its body\'s bytes, and carries otherwise and unsure', () => {
  const renamed = renameBranch(allKinds, '/root/steps/8', 'other', 'fallback');
  checkResult(allKinds, renamed, 'rename branch');
  const route = at(renamed.doc, '/root/steps/8');
  assert.deepEqual(Object.keys(route.branches), ['known', 'fallback']);
  assert.equal(route.otherwise, 'fallback');
  assert.equal(renamed.moved.get('/root/steps/8/branches/other/body'), '/root/steps/8/branches/fallback/body');
  assert.deepEqual(renamed.changed, ['/root/steps/8']);
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
  const unsure = setField(allKinds, '/root/steps/7', 'unsure', { branch: 'deep', gte: 0.5 }).doc;
  assert.deepEqual(at(renameBranch(unsure, '/root/steps/7', 'deep', 'a/b~c').doc, '/root/steps/7').unsure, { branch: 'a/b~c', gte: 0.5 });
  assert.equal(renameBranch(unsure, '/root/steps/7', 'deep', 'a/b~c').moved.get('/root/steps/7/branches/deep/body'), '/root/steps/7/branches/a~1b~0c/body');
  refuses(() => renameBranch(allKinds, '/root/steps/8', 'other', 'known'), 'BRANCH_TAKEN');
  refuses(() => renameBranch(allKinds, '/root/steps/8', 'nope', 'x'), 'BRANCH_NOT_FOUND');
  refuses(() => renameBranch(allKinds, '/root/steps/8', 'other', ''), 'NAME_INVALID');
  refuses(() => renameBranch(allKinds, '/root/steps/9', 'a', 'b'), 'SLOT_INVALID');
});

// ---- setField, rename ----------------------------------------------------------------------------------------------------

test('setField writes exactly that field, and refuses the kind, a child slot, a field the kind does not have and a required field\'s removal', () => {
  const set = setField(allKinds, '/root/steps/1', 'instructions', 'Research {topic} again.');
  checkResult(allKinds, set, 'setField');
  assert.deepEqual(set.changed, ['/root/steps/1']);
  assert.deepEqual(Object.keys(set.doc.root.steps[1]), Object.keys(allKinds.root.steps[1]), 'the field keeps its place');
  assert.deepEqual({ ...set.doc.root.steps[1], instructions: undefined }, { ...allKinds.root.steps[1], instructions: undefined });
  const added = setField(allKinds, '/root/steps/1', 'effort', 'low');
  assert.equal(at(added.doc, '/root/steps/1').effort, 'low');
  const dropped = setField(allKinds, '/root/steps/10', 'maxConcurrency', undefined);
  assert.equal('maxConcurrency' in at(dropped.doc, '/root/steps/10'), false);
  const value = { a: [1] };
  const meta = setField(allKinds, '/root', 'metadata', value);
  value.a.push(2);
  assert.deepEqual(meta.doc.root.metadata, { a: [1] }, 'the value is copied in');
  refuses(() => setField(allKinds, '/root/steps/1', 'node', 'decide'), 'FIELD_INVALID', '/root/steps/1');
  refuses(() => setField(allKinds, '/root', 'steps', []), 'FIELD_INVALID');
  refuses(() => setField(allKinds, '/root/steps/10', 'body', code('x')), 'FIELD_INVALID');
  refuses(() => setField(allKinds, '/root/steps/10/body', 'workflow', {}), 'FIELD_INVALID');
  refuses(() => setField(allKinds, '/root/steps/7', 'branches', {}), 'FIELD_INVALID');
  refuses(() => setField(allKinds, '/root/steps/0', 'bogus', 1), 'FIELD_INVALID');
  refuses(() => setField(allKinds, '/root/steps/7', 'valuePath', 'topic'), 'FIELD_INVALID');
  refuses(() => setField(allKinds, '/root/steps/8', 'instructions', 'x'), 'FIELD_INVALID');
  refuses(() => setField(allKinds, '/root/steps/1', 'instructions', undefined), 'FIELD_INVALID');
  const relabelled = setField(keyed, '/root/steps/0', 'label', 'note');
  assert.deepEqual(relabelled.changed, ['/root/steps/0'], 'a label set as a field carries no reference; rename does');
  assert.ok(validate(relabelled.doc).issues.some((issue) => issue.code === 'STATE_PATH_UNPRODUCED' && issue.path === '/root/steps/1'));
});

test('rename carries a key its label writes to every reference in scope, and reports the code that mentions it', () => {
  const renamed = rename(keyed, '/root/steps/0', 'note');
  checkResult(keyed, renamed, 'rename', { outputMayChange: true });
  const steps = renamed.doc.root.steps;
  assert.equal(steps[0].label, 'note');
  assert.deepEqual(steps[0].state, { topic: '{topic}' });
  assert.equal(steps[0].instructions, keyed.root.steps[0].instructions, 'instructions are literal');
  assert.deepEqual(steps[1].state, { text: '{note.summary}', whole: '{note}', quoted: 'About {state.note.summary}.' });
  assert.deepEqual(steps[1].requires, ['note.summary']);
  assert.equal(steps[2], keyed.root.steps[2], 'code is never rewritten');
  assert.deepEqual(steps[3].body.steps[0].state, { item: '{item}', about: '{note.summary}' });
  assert.deepEqual(steps[4].when, { predicate: 'empty', path: 'note.summary' });
  assert.equal(steps[4].summary, 'Nothing in {note.summary}.');
  assert.equal(renamed.doc.output.path, 'note');
  assert.deepEqual(renamed.mentions, ['/root/steps/2']);
  assert.deepEqual(renamed.changed.sort(), ['/root/steps/0', '/root/steps/1', '/root/steps/3/body/steps/0', '/root/steps/4']);
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
});

test('rename carries a key its label writes to a judge\'s choicesFrom', () => {
  const doc = {
    v: 2, name: 'refund-desk', schemas: { Any: { type: 'object' }, Asked: { type: 'object' } }, output: { schemaId: 'Any', path: 'picked' },
    root: { node: 'chain', steps: [
      { node: 'extract', label: 'plan', state: { note: '{note}' }, instructions: 'List the invoices the note could mean, as one choice question.', out: 'Any' },
      { node: 'judge', label: 'pickRefund', state: { note: '{note}' }, out: 'Asked', as: 'picked', choicesFrom: '{plan.questions}' },
    ] },
  };
  const renamed = rename(doc, '/root/steps/0', 'draft');
  assert.equal(at(renamed.doc, '/root/steps/1').choicesFrom, '{draft.questions}');
  assert.deepEqual(renamed.changed.sort(), ['/root/steps/0', '/root/steps/1']);
});

test('rename inside a map body stops at the map, which reads it as resultPath; a node with as changes only its label', () => {
  const inner = rename(keyed, '/root/steps/3/body/steps/0', 'row');
  assert.equal(at(inner.doc, '/root/steps/3').resultPath, 'row');
  assert.deepEqual(at(inner.doc, '/root/steps/3/body/steps/1').state, { text: '{row.summary}' });
  assert.deepEqual(inner.changed.sort(), ['/root/steps/3', '/root/steps/3/body/steps/0', '/root/steps/3/body/steps/1']);
  assert.deepEqual(validate(inner.doc).issues ?? [], []);
  const aliased = rename(keyed, '/root/steps/1', 'checked');
  assert.deepEqual(aliased.changed, ['/root/steps/1']);
  assert.equal(at(aliased.doc, '/root/steps/1').as, 'verdict');
  assert.deepEqual(aliased.mentions, []);
});

test('rename leaves a sibling branch alone: a parallel branch or a route branch does not see what its sibling writes', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    { node: 'parallel', label: 'fan', branches: [
      { node: 'chain', steps: [keyed.root.steps[0], { ...keyed.root.steps[1], requires: undefined }] },
      { node: 'judge', label: 'other', state: { text: '{draft}' }, out: 'Verdict', as: 'other' },
    ] },
    { node: 'judge', label: 'after', state: { text: '{draft}' }, out: 'Verdict', as: 'after' },
  ] } });
  const renamed = rename(doc, '/root/steps/0/branches/0/steps/0', 'note');
  assert.deepEqual(at(renamed.doc, '/root/steps/0/branches/0/steps/1').state.whole, '{note}');
  assert.equal(at(renamed.doc, '/root/steps/0/branches/1'), doc.root.steps[0].branches[1]);
  assert.deepEqual(at(renamed.doc, '/root/steps/1').state, { text: '{note}' });
});

test('rename inside a loop carries the reads of every pass: the body before the write, the writer itself and until', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    { node: 'loop', label: 'again', maxIters: 3, until: { predicate: 'empty', path: 'draft.summary' }, body: { node: 'chain', steps: [
      { node: 'judge', label: 'look', state: { last: '{draft?}' }, out: 'Verdict', as: 'looked' },
      { node: 'agent', label: 'draft', instructions: 'Improve it.', state: { last: '{draft?}' }, out: 'Notes' },
    ] } },
  ] } });
  const renamed = rename(doc, '/root/steps/0/body/steps/1', 'note');
  assert.deepEqual(at(renamed.doc, '/root/steps/0/body/steps/0').state, { last: '{note?}' });
  assert.deepEqual(at(renamed.doc, '/root/steps/0/body/steps/1').state, { last: '{note?}' });
  assert.deepEqual(at(renamed.doc, '/root/steps/0').until, { predicate: 'empty', path: 'note.summary' });
  assert.equal(renamed.doc.output.path, 'note');
  assert.deepEqual(renamed.changed.sort(), ['/root/steps/0', '/root/steps/0/body/steps/0', '/root/steps/0/body/steps/1']);
});

test('rename refuses a name that is taken, a key another node or the input also writes, and a name that is no key', () => {
  refuses(() => rename(keyed, '/root/steps/0', 'check'), 'NAME_TAKEN', '/root/steps/0');
  refuses(() => rename(keyed, '/root/steps/0', 'verdict'), 'NAME_TAKEN');
  refuses(() => rename(keyed, '/root/steps/0', 'topic'), 'NAME_TAKEN');
  refuses(() => rename(keyed, '/root/steps/0', 'n'), 'NAME_TAKEN', '/root/steps/0');
  refuses(() => rename(keyed, '/root/steps/0', 'item'), 'NAME_TAKEN');
  refuses(() => rename(keyed, '/root/steps/0', 'a.b'), 'NAME_INVALID');
  refuses(() => rename(keyed, '/root/steps/0', 'a$b'), 'NAME_INVALID');
  refuses(() => rename(keyed, '/root/steps/0', ''), 'NAME_INVALID');
  refuses(() => rename(keyed, '/root/steps/1', 'has$dollar'), 'NAME_INVALID');
  refuses(() => rename(keyed, '/root', 'x'), 'FIELD_INVALID', '/root');
  const twice = { ...keyed, root: { ...keyed.root, steps: [...keyed.root.steps, { node: 'agent', label: 'draft', instructions: 'Again.', out: 'Notes' }] } };
  refuses(() => rename(twice, '/root/steps/0', 'note'), 'NAME_SHARED', '/root/steps/0');
  const input = { ...keyed, root: { ...keyed.root, steps: [{ node: 'agent', label: 'topic', instructions: 'x', out: 'Notes' }, ...keyed.root.steps.slice(1)] } };
  refuses(() => rename(input, '/root/steps/0', 'note'), 'NAME_SHARED');
  assert.equal(json(rename(keyed, '/root/steps/0', 'draft').doc), json(keyed), 'its own name is no change');
});

test('a label is unique in its own workflow, not across child workflows: a child\'s node takes a label a sibling child holds, and takes its own back', () => {
  // Two children, each passed `topic` and answering with `last`. A child runs on state of its own, and a run names its
  // steps `<child>/<step>`, so a label in one child names nothing in the other.
  const child = (label, steps) => ({ node: 'workflow', label, input: { topic: '{topic}' }, out: 'Any', as: `${label}_out`,
    workflow: { v: 2, name: label, schemas: { In: { type: 'object', properties: { topic: { type: 'string' } } }, Any: { type: 'object' } },
      input: { schemaId: 'In' }, output: { schemaId: 'Any', path: 'last' }, root: { node: 'chain', steps } } });
  const step = (label) => ({ node: 'agent', label, instructions: 'Go on {topic}.', out: 'Any', as: 'last' });
  const doc = deepFreeze({ ...keyed, output: { schemaId: 'Any', path: 'one_out' }, root: { node: 'chain', steps: [
    child('one', [code('first'), step('named')]),
    child('two', [code('second'), step('titled')]),
  ] } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  const [first, named] = ['/root/steps/0/workflow/root/steps/0', '/root/steps/0/workflow/root/steps/1'];
  // A label that is the key the node writes, and one that is not, each to a sibling child's label and back.
  for (const [path, to, back] of [[first, 'second', 'first'], [named, 'titled', 'named'], [first, 'titled', 'first'], [first, 'two', 'first']]) {
    const there = rename(doc, path, to);
    assert.equal(at(there.doc, path).label, to, `${path} to ${to}`);
    assert.deepEqual(validate(there.doc).issues ?? [], [], `${path} to ${to}`);
    assert.equal(json(rename(there.doc, path, back).doc), json(doc), `${path} back to ${back}`);
  }
  assert.equal(renameKey(doc, named, 'second').doc.root.steps[0].workflow.output.path, 'second', 'a key may take a sibling child\'s label');
  // A copy of a child names its nodes afresh; each takes back the name it was copied from.
  const copied = duplicate(doc, '/root/steps/0').doc;
  assert.equal(at(copied, '/root/steps/1/workflow/root/steps/0').label, 'first_2');
  assert.equal(at(rename(copied, '/root/steps/1/workflow/root/steps/0', 'first').doc, '/root/steps/1/workflow/root/steps/0').label, 'first');
  // In its own workflow the names still clash: a label there, a key passed in, the key it answers with.
  refuses(() => rename(doc, first, 'named'), 'NAME_TAKEN', first);
  refuses(() => rename(doc, named, 'first'), 'NAME_TAKEN', named);
  refuses(() => rename(doc, first, 'topic'), 'NAME_TAKEN', first);
  refuses(() => rename(doc, first, 'last'), 'NAME_TAKEN', first);
  refuses(() => rename(doc, '/root/steps/0', 'two'), 'NAME_TAKEN', '/root/steps/0');
  refuses(() => renameKey(doc, named, 'first'), 'NAME_TAKEN', named);
});

test('renameKey renames a map\'s as and every read of it after the map; the label stays', () => {
  const doc = deepFreeze({ ...keyed, root: { ...keyed.root, steps: [...keyed.root.steps.slice(0, 4), { node: 'judge', label: 'count', state: { rows: '{outs}', first: 'First: {outs.0.summary}' }, out: 'Verdict', as: 'counted' }, keyed.root.steps[4]] } });
  const renamed = renameKey(doc, '/root/steps/3', 'rows');
  checkResult(doc, renamed, 'renameKey map');
  assert.deepEqual([at(renamed.doc, '/root/steps/3').label, at(renamed.doc, '/root/steps/3').as], ['each', 'rows']);
  assert.deepEqual(at(renamed.doc, '/root/steps/4').state, { rows: '{rows}', first: 'First: {rows.0.summary}' });
  assert.deepEqual(renamed.changed.sort(), ['/root/steps/3', '/root/steps/4']);
  assert.deepEqual(renamed.mentions, []);
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
});

/** A judge whose verdict is read after it: by a judge, inside a later map's body, and as a child workflow's input. */
const judged = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
  keyed.root.steps[0],
  { node: 'judge', label: 'check', state: { text: '{draft.summary}' }, out: 'Verdict', as: 'verdict' },
  { node: 'judge', label: 'again', state: { valid: '{verdict.valid}', answers: '{verdict$answers}' }, out: 'Verdict', as: 'again', requires: ['verdict.valid'] },
  { node: 'map', label: 'each', itemsPath: 'items', as: 'outs', body: { node: 'judge', label: 'per', state: { item: '{item}', valid: '{verdict.valid}' }, out: 'Verdict', as: 'per' } },
  { node: 'workflow', label: 'sub', as: 'sub', out: 'Any', input: { verdict: '{verdict}' }, workflow: {
    v: 2, name: 'child', schemas: { Any: { type: 'object' }, ChildIn: { type: 'object', required: ['verdict'], properties: { verdict: { type: 'object' } } }, Verdict: keyed.schemas.Verdict },
    input: { schemaId: 'ChildIn' }, output: { schemaId: 'Any', path: 'inner' },
    root: { node: 'judge', label: 'inner', state: { seen: '{verdict}' }, out: 'Verdict', as: 'inner' } } },
  { node: 'code', label: 'tally', code: 's => ({ n: s.verdict.valid ? 1 : 0 })' },
] } });

test('renameKey renames a judge\'s as, read after it, in a later map\'s body and as a child\'s input, never inside the child', () => {
  assert.deepEqual(validate(judged).issues ?? [], []);
  const renamed = renameKey(judged, '/root/steps/1', 'checked');
  checkResult(judged, renamed, 'renameKey judge');
  const steps = renamed.doc.root.steps;
  assert.deepEqual([steps[1].label, steps[1].as], ['check', 'checked']);
  assert.deepEqual(steps[2].state, { valid: '{checked.valid}', answers: '{checked$answers}' });
  assert.deepEqual(steps[2].requires, ['checked.valid']);
  assert.deepEqual(steps[3].body.state, { item: '{item}', valid: '{checked.valid}' });
  assert.deepEqual(steps[4].input, { verdict: '{checked}' }, 'the child\'s input key is the child\'s own; its value reads the parent');
  assert.deepEqual(steps[4].workflow.root, judged.root.steps[4].workflow.root, 'the child reads its own verdict');
  assert.deepEqual(renamed.mentions, ['/root/steps/5']);
  assert.equal(steps[5], judged.root.steps[5], 'code is never rewritten');
  assert.deepEqual(renamed.changed.sort(), ['/root/steps/1', '/root/steps/2', '/root/steps/3/body', '/root/steps/4']);
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
});

test('renameKey on a label that is the key gives the document rename gives', () => {
  for (const [doc, path] of [[keyed, '/root/steps/0'], [keyed, '/root/steps/3/body/steps/0'], [judged, '/root/steps/5']]) {
    const [byLabel, byKey] = [rename(doc, path, 'note'), renameKey(doc, path, 'note')];
    assert.equal(json(byKey.doc), json(byLabel.doc), path);
    assert.deepEqual([byKey.mentions, byKey.changed, [...byKey.moved]], [byLabel.mentions, byLabel.changed, [...byLabel.moved]], path);
  }
});

test('renameKey refuses a node that writes no key of its own, a taken name, a shared key and a name that is no key', () => {
  refuses(() => renameKey(judged, '/root', 'x'), 'FIELD_INVALID', '/root');
  refuses(() => renameKey(allKinds, '/root/steps/9', 'x'), 'FIELD_INVALID', '/root/steps/9');
  refuses(() => renameKey(allKinds, '/root/steps/11', 'x'), 'FIELD_INVALID', '/root/steps/11');
  refuses(() => renameKey(allKinds, '/root/steps/12', 'x'), 'FIELD_INVALID');
  refuses(() => renameKey(judged, '/root/steps/1', 'again'), 'NAME_TAKEN', '/root/steps/1');
  refuses(() => renameKey(judged, '/root/steps/1', 'draft'), 'NAME_TAKEN');
  refuses(() => renameKey(judged, '/root/steps/1', 'topic'), 'NAME_TAKEN');
  refuses(() => renameKey(judged, '/root/steps/1', 'n'), 'NAME_TAKEN');
  refuses(() => renameKey(judged, '/root/steps/1', 'a.b'), 'NAME_INVALID');
  refuses(() => renameKey(judged, '/root/steps/1', 'a$b'), 'NAME_INVALID');
  refuses(() => renameKey(judged, '/root/steps/1', ''), 'NAME_INVALID');
  const twice = { ...judged, root: { ...judged.root, steps: [...judged.root.steps, { node: 'judge', label: 'last', state: { t: '{topic}' }, out: 'Verdict', as: 'verdict' }] } };
  refuses(() => renameKey(twice, '/root/steps/1', 'checked'), 'NAME_SHARED', '/root/steps/1');
  assert.equal(json(renameKey(judged, '/root/steps/1', 'verdict').doc), json(judged), 'its own key is no change');
});

test('rename carries a key into every state path a predicate reads: path, key, and each of quote_missing\'s pages, under not too', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    keyed.root.steps[0],
    { node: 'agent', label: 'topic_notes', instructions: 'Notes on the topic.', out: 'Notes' },
    { node: 'escalate', label: 'unquoted', when: { predicate: 'quote_missing', path: 'topic', pages: ['draft', 'topic_notes'] }, kind: 'review', stage: 'end', summary: 'A quote is not in {draft.summary}.' },
    { node: 'escalate', label: 'quoted', when: { predicate: 'not', of: { predicate: 'quote_missing', path: 'topic', pages: ['draft.summary'] } }, kind: 'review', stage: 'end', summary: 'Quoted.' },
    { node: 'loop', label: 'again', maxIters: 2, until: { predicate: 'no_new_items', key: 'draft.summary' }, body: { node: 'code', label: 'tick', code: 's => ({ ticked: true })' } },
  ] } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  const renamed = rename(doc, '/root/steps/0', 'sources');
  assert.deepEqual(at(renamed.doc, '/root/steps/2').when, { predicate: 'quote_missing', path: 'topic', pages: ['sources', 'topic_notes'] });
  assert.deepEqual(at(renamed.doc, '/root/steps/3').when, { predicate: 'not', of: { predicate: 'quote_missing', path: 'topic', pages: ['sources.summary'] } });
  assert.deepEqual(at(renamed.doc, '/root/steps/4').until, { predicate: 'no_new_items', key: 'sources.summary' });
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
});

test('duplicate keeps a copied child\'s names off the keys its input gives it', () => {
  const child = { v: 2, name: 'child', schemas: { Notes: keyed.schemas.Notes, ChildIn: { type: 'object', required: ['draft_2'], properties: { draft_2: { type: 'string' } } } },
    input: { schemaId: 'ChildIn' }, output: { schemaId: 'Notes', path: 'draft' },
    root: { node: 'agent', label: 'draft', instructions: 'Redo it.', state: { prior: '{draft_2}' }, out: 'Notes' } };
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    { node: 'workflow', label: 'sub', as: 'sub', out: 'Notes', input: { draft_2: '{topic}' }, workflow: child },
  ] }, output: { schemaId: 'Any', path: 'sub' } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  const copy = at(duplicate(doc, '/root/steps/0').doc, '/root/steps/1');
  assert.deepEqual([copy.label, copy.as, copy.workflow.root.label], ['sub_2', 'sub_3', 'draft_3'], 'draft_2 is the child\'s input; the copied agent must not write it');
  assert.deepEqual(copy.workflow.root.state, { prior: '{draft_2}' });
  assert.equal(copy.workflow.output.path, 'draft_3', 'the child\'s output follows its renamed key');
});

test('unwrap reads a pick\'s or sift\'s describe as state, all but its own item', () => {
  const steps = allKinds.root.steps;
  const picked = { node: 'pick', label: 'quick_pick', itemsPath: 'items', describe: '{triaged}: {item.id}', instructions: 'Pick one.', as: 'quick_choice' };
  const route = deepFreeze({ ...allKinds, root: { ...allKinds.root, steps: steps.map((step, i) => i !== 7 ? step : { ...step, branches: { ...step.branches, quick: { body: picked } } }) } });
  refuses(() => unwrap(route, '/root/steps/7', 'quick'), 'UNWRAP_INVALID', '/root/steps/7');
  const sifted = { node: 'sift', label: 'per', itemsPath: 'items', describe: '{item.id} ({item_index})', out: 'Verdict', as: 'kept_each' };
  const map = deepFreeze({ ...allKinds, root: { ...allKinds.root, steps: [...steps.slice(0, 10), { ...steps[10], resultPath: undefined, body: sifted }, ...steps.slice(11)] } });
  assert.equal(at(unwrap(map, '/root/steps/10').doc, '/root/steps/10').label, 'per', 'a describe\'s {item} is the sift\'s own, not the map\'s');
});

test('unwrap leaves out a nested map\'s body when the map is the body itself', () => {
  const inner = (itemsPath) => ({ node: 'map', label: 'inner', itemsPath, as: 'inner_outs', body: { node: 'judge', label: 'per', state: { text: '{item}' }, out: 'Verdict', as: 'per' } });
  const doc = (itemsPath) => deepFreeze({ ...keyed, root: { node: 'chain', steps: [{ node: 'map', label: 'outer', itemsPath: 'items', as: 'outs', body: inner(itemsPath) }] }, output: { schemaId: 'Any', path: 'outs' } });
  const unwrapped = unwrap(doc('items'), '/root/steps/0');
  assert.equal(at(unwrapped.doc, '/root/steps/0').label, 'inner', 'only the inner map reads {item}, its own');
  refuses(() => unwrap(doc('item.children'), '/root/steps/0'), 'UNWRAP_INVALID', '/root/steps/0');
});

/** A code node whose code returns a number, which the run writes under the node's label, read by a guard after it. */
const counted = deepFreeze({ v: 2, name: 'counted',
  schemas: { Any: { type: 'object' }, In: { type: 'object', required: ['topic'], properties: { topic: { type: 'string' } } }, Verdict: keyed.schemas.Verdict },
  input: { schemaId: 'In' }, output: { schemaId: 'Any', path: 'res' }, root: { node: 'chain', steps: [
    { node: 'code', label: 'count', code: 's => s.topic.length' },
    { node: 'escalate', label: 'stop', when: { predicate: 'gte', path: 'count', n: 3 }, kind: 'review', stage: 'end', summary: 'A long topic.' },
    { node: 'code', label: 'done', code: 's => ({ res: { ok: true } })' },
  ] } });

test('rename and renameKey carry the key a code node with no as writes under its label, so the run takes the same path', async () => {
  assert.deepEqual(validate(counted).issues ?? [], []);
  const status = async (doc) => (await runWorkflow(doc, { topic: 'abcdef' }, {})).status;
  assert.equal(await status(counted), 'escalated');
  for (const [op, renamed] of [['rename', rename(counted, '/root/steps/0', 'total')], ['renameKey', renameKey(counted, '/root/steps/0', 'total')]]) {
    checkResult(counted, renamed, op);
    assert.equal(at(renamed.doc, '/root/steps/0').label, 'total', op);
    assert.deepEqual(at(renamed.doc, '/root/steps/1').when, { predicate: 'gte', path: 'total', n: 3 }, op);
    assert.deepEqual(renamed.changed.sort(), ['/root/steps/0', '/root/steps/1'], op);
    assert.deepEqual(renamed.mentions, [], op);
    assert.deepEqual(validate(renamed.doc).issues ?? [], [], op);
    assert.equal(await status(renamed.doc), 'escalated', `${op}: the guard still fires`);
  }
  const pair = deepFreeze({ ...counted, root: { node: 'chain', steps: [{ node: 'chain', steps: counted.root.steps.slice(0, 2) }, counted.root.steps[2]] } });
  const copied = duplicate(pair, '/root/steps/0');
  const copy = at(copied.doc, '/root/steps/1');
  assert.deepEqual([copy.steps[0].label, copy.steps[1].when.path], ['count_2', 'count_2']);
  assert.deepEqual(copied.mentions, [], 'no code of the copy names count');
  assert.equal(await status({ ...pair, root: { node: 'chain', steps: [copy, counted.root.steps[2]] } }), 'escalated', 'the copy\'s guard reads the copy\'s count');
});

test('rename of a code node with no as lists its own code when that names the old label, and refuses a label another node also writes', () => {
  const recorded = deepFreeze({ ...counted, root: { ...counted.root, steps: [{ node: 'code', label: 'count', code: 's => ({ count: s.topic.length })' }, ...counted.root.steps.slice(1)] } });
  const renamed = rename(recorded, '/root/steps/0', 'total');
  assert.deepEqual(at(renamed.doc, '/root/steps/1').when, { predicate: 'gte', path: 'total', n: 3 });
  assert.deepEqual(renamed.mentions, ['/root/steps/0'], 'its record still writes count, which the caller must change');
  const pair = deepFreeze({ ...recorded, root: { node: 'chain', steps: [{ node: 'chain', steps: recorded.root.steps.slice(0, 2) }, recorded.root.steps[2]] } });
  const copied = duplicate(pair, '/root/steps/0');
  const copy = at(copied.doc, '/root/steps/1');
  assert.deepEqual([copy.steps[0].code, copy.steps[1].when.path], [recorded.root.steps[0].code, 'count_2'], 'the copy\'s record still writes count: the stated limit of duplicate');
  assert.deepEqual(copied.mentions, ['/root/steps/1/steps/0'], 'so duplicate lists the copied code that names count');
  const shared = deepFreeze({ ...counted, root: { ...counted.root, steps: [
    counted.root.steps[0], { node: 'judge', label: 'recount', state: { text: '{topic}' }, out: 'Verdict', as: 'count' }, ...counted.root.steps.slice(1),
  ] } });
  refuses(() => rename(shared, '/root/steps/0', 'total'), 'NAME_SHARED', '/root/steps/0');
  refuses(() => renameKey(shared, '/root/steps/0', 'total'), 'NAME_SHARED', '/root/steps/0');
  refuses(() => renameKey(shared, '/root/steps/1', 'total'), 'NAME_SHARED', '/root/steps/1');
  refuses(() => rename(counted, '/root/steps/0', 'a b'), 'NAME_INVALID', '/root/steps/0');
});

test('rename carries a key into the files a shell call declares in produces', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    keyed.root.steps[0],
    { node: 'call', label: 'render', via: 'shell', command: 'render.sh', as: 'render', deadline_s: 5, produces: ['notes/{draft.summary}.md', 'fixed.txt'] },
  ] } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  const renamed = rename(doc, '/root/steps/0', 'note');
  assert.deepEqual(at(renamed.doc, '/root/steps/1').produces, ['notes/{note.summary}.md', 'fixed.txt']);
  assert.deepEqual(renamed.changed.sort(), ['/root/steps/0', '/root/steps/1']);
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
});

test('renameKey renames a map\'s failedAs when asked, and the reads of it follow', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    keyed.root.steps[0],
    { ...keyed.root.steps[3], onItemFailure: 'collect', failedAs: 'fails' },
    { node: 'escalate', label: 'failing', when: { predicate: 'count_gte', path: 'fails', n: 1 }, kind: 'review', stage: 'end', summary: 'Failed: {fails}' },
  ] } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  const renamed = renameKey(doc, '/root/steps/1', 'failed', { field: 'failedAs' });
  checkResult(doc, renamed, 'renameKey failedAs');
  assert.deepEqual([at(renamed.doc, '/root/steps/1').as, at(renamed.doc, '/root/steps/1').failedAs], ['outs', 'failed']);
  assert.deepEqual(at(renamed.doc, '/root/steps/2').when, { predicate: 'count_gte', path: 'failed', n: 1 });
  assert.equal(at(renamed.doc, '/root/steps/2').summary, 'Failed: {failed}');
  assert.deepEqual(renamed.changed.sort(), ['/root/steps/1', '/root/steps/2']);
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
  const byAs = renameKey(doc, '/root/steps/1', 'rows');
  assert.deepEqual([at(byAs.doc, '/root/steps/1').as, at(byAs.doc, '/root/steps/1').failedAs], ['rows', 'fails']);
  assert.equal(at(byAs.doc, '/root/steps/2'), doc.root.steps[2], 'as is the default; failedAs and its readers stay');
  refuses(() => renameKey(doc, '/root/steps/1', 'outs', { field: 'failedAs' }), 'NAME_TAKEN', '/root/steps/1');
  refuses(() => renameKey(keyed, '/root/steps/3', 'failed', { field: 'failedAs' }), 'FIELD_INVALID', '/root/steps/3');
  refuses(() => renameKey(keyed, '/root/steps/0', 'failed', { field: 'failedAs' }), 'FIELD_INVALID', '/root/steps/0');
  refuses(() => renameKey(doc, '/root/steps/1', 'failed', { field: 'label' }), 'FIELD_INVALID', '/root/steps/1');
});

test('mentions lists code that names one of a key\'s engine-owned <key>$... keys', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    { node: 'pick', label: 'choose', itemsPath: 'items', describe: '{item}', instructions: 'Pick one.', as: 'chosen' },
    { node: 'code', label: 'answers', code: 's => ({ res: s.chosen$answers })' },
    { node: 'code', label: 'other', code: 's => ({ res2: s.chosenx })' },
  ] }, output: { schemaId: 'Any', path: 'chosen' } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  assert.deepEqual(renameKey(doc, '/root/steps/0', 'picked').mentions, ['/root/steps/1']);
  const unread = deepFreeze({ ...doc, root: { node: 'chain', steps: [keyed.root.steps[0], doc.root.steps[1]] }, output: { schemaId: 'Any', path: 'draft' } });
  refuses(() => rename(unread, '/root/steps/0', 'chosen'), 'NAME_TAKEN', '/root/steps/0');
});

test('renameKey may give a node\'s key the node\'s own label', () => {
  const renamed = renameKey(judged, '/root/steps/1', 'check');
  checkResult(judged, renamed, 'renameKey to its own label');
  const steps = renamed.doc.root.steps;
  assert.deepEqual([steps[1].label, steps[1].as], ['check', 'check']);
  assert.deepEqual(steps[2].state, { valid: '{check.valid}', answers: '{check$answers}' });
  assert.deepEqual(validate(renamed.doc).issues ?? [], []);
  refuses(() => renameKey(judged, '/root/steps/1', 'again'), 'NAME_TAKEN', '/root/steps/1');
});

test('no edit gives a label, key or branch a name an object\'s prototype has; renaming a node to its own name is still no change', () => {
  const branch = Object.keys(allKinds.root.steps[8].branches)[0];
  for (const name of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']) {
    refuses(() => rename(keyed, '/root/steps/0', name), 'NAME_INVALID', '/root/steps/0');
    refuses(() => rename(keyed, '/root/steps/1', name), 'NAME_INVALID', '/root/steps/1');
    refuses(() => renameKey(judged, '/root/steps/1', name), 'NAME_INVALID', '/root/steps/1');
    refuses(() => renameBranch(allKinds, '/root/steps/8', branch, name), 'NAME_INVALID', '/root/steps/8');
    refuses(() => addBranch(allKinds, '/root/steps/8', code('x'), name), 'NAME_INVALID', '/root/steps/8');
    refuses(() => addBranch(allKinds, '/root/steps/9', code(name)), 'NAME_INVALID', '/root/steps/9');
    refuses(() => setField(keyed, '/root/steps/1', 'label', name), 'NAME_INVALID', '/root/steps/1');
    refuses(() => setField(keyed, '/root/steps/1', 'as', name), 'NAME_INVALID', '/root/steps/1');
    refuses(() => insert(keyed, '/root', 'steps', 1, { node: 'agent', label: name, instructions: 'x', out: 'Notes' }), 'NAME_INVALID');
    refuses(() => insert(keyed, '/root', 'steps', 1, { node: 'chain', steps: [{ node: 'judge', label: 'j', state: {}, out: 'Verdict', as: name }] }), 'NAME_INVALID');
    refuses(() => insert(keyed, '/root', 'steps', 1, { ...keyed.root.steps[3], label: 'again', as: 'again', onItemFailure: 'collect', failedAs: name }), 'NAME_INVALID');
    refuses(() => insert(allKinds, '/root', 'steps', 1, { node: 'route', label: 'way', valuePath: 'topic', branches: { [name]: { body: code('a') }, other: { body: code('b') } }, otherwise: 'other' }), 'NAME_INVALID');
    refuses(() => setField(allKinds, '/root/steps/10', 'failedAs', name), 'NAME_INVALID', '/root/steps/10');
  }
  const named = deepFreeze({ ...keyed, root: { ...keyed.root, steps: keyed.root.steps.map((step, i) => i === 1 ? { ...step, label: 'constructor', as: 'toString' } : step) } });
  assert.equal(json(rename(named, '/root/steps/1', 'constructor').doc), json(named));
  assert.equal(json(renameKey(named, '/root/steps/1', 'toString').doc), json(named));
  assert.equal(json(setField(named, '/root/steps/1', 'label', 'constructor').doc), json(named));
  const branched = deepFreeze({ ...allKinds, root: { ...allKinds.root, steps: allKinds.root.steps.map((step, i) => i !== 8 ? step
    : { ...step, branches: Object.fromEntries(Object.entries(step.branches).map(([key, value]) => [key === 'known' ? 'constructor' : key, value])) }) } });
  assert.equal(json(renameBranch(branched, '/root/steps/8', 'constructor', 'constructor').doc), json(branched));
});

test('a rename never takes a key a reference reads as <key>$..., in a placeholder or the output path', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    keyed.root.steps[0],
    { node: 'judge', label: 'check', state: { text: '{draft.summary}' }, out: 'Verdict', as: 'verdict' },
    { node: 'agent', label: 'again', instructions: 'Again.', state: { prior: '{other$answers?}', t: '{topic}' }, out: 'Notes' },
  ] } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  refuses(() => renameKey(doc, '/root/steps/1', 'other'), 'NAME_TAKEN', '/root/steps/1');
  refuses(() => rename(doc, '/root/steps/0', 'other'), 'NAME_TAKEN', '/root/steps/0');
  const output = deepFreeze({ ...doc, root: { node: 'chain', steps: doc.root.steps.slice(0, 2) }, output: { schemaId: 'Any', path: 'other$verify' } });
  refuses(() => renameKey(output, '/root/steps/1', 'other'), 'NAME_TAKEN', '/root/steps/1');
});

test('wrap in a route names its no-op branch\'s code off every name in use, since that label is a key', () => {
  const doc = deepFreeze({ ...keyed, root: { node: 'chain', steps: [
    keyed.root.steps[0],
    { node: 'judge', label: 'check', state: { text: '{draft.summary}' }, out: 'Verdict', as: 'skip' },
    { node: 'escalate', label: 'stop', when: { predicate: 'field_true', path: 'skip.valid' }, kind: 'review', stage: 'end', summary: 'Skipped.' },
  ] } });
  assert.deepEqual(validate(doc).issues ?? [], []);
  const wrapped = wrap(doc, ['/root/steps/0'], 'route');
  assert.equal(at(wrapped.doc, '/root/steps/0/branches/skip/body').label, 'skip_2');
  assert.equal(at(renameKey(wrapped.doc, '/root/steps/1', 'verdict').doc, '/root/steps/2').when.path, 'verdict.valid');
});

// ---- the corpus sweep --------------------------------------------------------------------------------------------------

/** Every operation the sweep runs at one node, each a thunk. */
function operations(doc, node, siblings) {
  const { parent, slot, index, single } = slotOf(doc, node.path);
  const target = at(doc, node.path);
  const ops = [
    ['remove', () => remove(doc, node.path)],
    ['duplicate', () => duplicate(doc, node.path)],
    ['setField', () => setField(doc, node.path, 'metadata', { edited: true })],
    ['insert', () => insert(doc, parent, slot, single ? 1 : index, code('probe', '({ probe: 1 })'))],
    ['move to first', () => doc.root.node === 'chain' ? move(doc, node.path, '/root', 'steps', 0) : move(doc, node.path, '', 'root', 0)],
    ['move into a body', () => {
      const body = workflowGraph(doc).nodes.find((other) => /\/body$/.test(other.path) && !other.path.startsWith(node.path));
      return body && move(doc, node.path, slotOf(doc, body.path).parent, slotOf(doc, body.path).slot, 1);
    }],
    ...['map', 'loop', 'route', 'chain'].map((kind) => [`wrap ${kind}`, () => wrap(doc, [node.path], kind)]),
    ['wrap parallel', () => wrap(doc, single ? [node.path] : [node.path, `${parent}/${slot}/${index + 1}`], 'parallel')],
    ['unwrap', () => unwrap(doc, node.path, target.node === 'route' ? Object.keys(target.branches)[0] : undefined)],
  ];
  if (target.node !== 'chain') ops.push(['rename', () => rename(doc, node.path, `renamed_${siblings}`)]);
  if (typeof target.as === 'string' || (['agent', 'decide', 'extract', 'code'].includes(target.node) && target.as === undefined)) ops.push(['renameKey', () => renameKey(doc, node.path, `rekeyed_${siblings}`)]);
  if (typeof target.failedAs === 'string') ops.push(['renameKey failedAs', () => renameKey(doc, node.path, `failed_${siblings}`, { field: 'failedAs' })]);
  if (target.node === 'parallel') ops.push(['addBranch', () => addBranch(doc, node.path, code('probe', '({ probe: 1 })'))], ['removeBranch', () => removeBranch(doc, node.path, 0)]);
  if (target.node === 'route') {
    const first = Object.keys(target.branches)[0];
    ops.push(['addBranch', () => addBranch(doc, node.path, code('probe', '({ probe: 1 })'), 'probe')], ['removeBranch', () => removeBranch(doc, node.path, first)], ['renameBranch', () => renameBranch(doc, node.path, first, 'renamed')],
      ['setBranchCriteria', () => setBranchCriteria(doc, node.path, first, 'It fits.')]);
  }
  return ops;
}
/** The only validator issues an operation may leave on a valid document; every other operation leaves none. A node
 *  taken out, moved or put beside its reader can leave a reference unproduced; wrap's placeholders are flagged on the
 *  container it makes. */
const MAY_FLAG = {
  remove: ['STATE_PATH_UNPRODUCED'], 'move to first': ['STATE_PATH_UNPRODUCED'], 'move into a body': ['STATE_PATH_UNPRODUCED'],
  'wrap parallel': ['STATE_PATH_UNPRODUCED'], unwrap: ['STATE_PATH_UNPRODUCED'], removeBranch: ['STATE_PATH_UNPRODUCED'],
  'wrap map': ['NODE_FIELD_INVALID'], 'wrap route': ['NODE_FIELD_INVALID'], 'wrap loop': ['PREDICATE_INVALID'],
};
/** What each operation may add and take out: a node it only edits or moves is kept, never removed and added again. A
 *  move or an unwrap into a slot that holds one node may add the chain that holds them. */
const MAY = {
  remove: { add: 'none', remove: true }, duplicate: { add: 'any', remove: false }, setField: { add: 'none', remove: false },
  insert: { add: 'any', remove: false }, 'move to first': { add: 'chain', remove: false }, 'move into a body': { add: 'chain', remove: false },
  'wrap map': { add: 'any', remove: false }, 'wrap loop': { add: 'any', remove: false }, 'wrap route': { add: 'any', remove: false },
  'wrap chain': { add: 'any', remove: false }, 'wrap parallel': { add: 'any', remove: false }, unwrap: { add: 'chain', remove: true },
  rename: { add: 'none', remove: false }, renameKey: { add: 'none', remove: false }, 'renameKey failedAs': { add: 'none', remove: false }, addBranch: { add: 'any', remove: false }, removeBranch: { add: 'none', remove: true }, renameBranch: { add: 'none', remove: false }, setBranchCriteria: { add: 'none', remove: false },
};

test('every operation on every node of the corpus keeps the structure, the untouched paths and bytes, and leaves only its own issues, or refuses with an EditError', () => {
  const kinds = new Set();
  const tally = new Map();
  const count = (key) => tally.set(key, (tally.get(key) ?? 0) + 1);
  for (const [name, doc] of corpus) {
    assert.deepEqual(validate(doc).issues ?? [], [], `${name} is valid to start with`);
    workflowGraph(doc).nodes.forEach((node, n) => {
      kinds.add(node.kind);
      for (const [op, run] of operations(doc, node, n)) {
        const what = `${name}: ${op} ${node.path}`;
        let result;
        try { result = run(); if (result === undefined) continue; } catch (error) {
          assert.ok(error instanceof EditError, `${what} threw ${error?.stack ?? error}`);
          assert.ok(EDIT_ERROR_CODES.includes(error.code), `${what}: ${error.code} is a listed code`);
          assert.equal(typeof error.path, 'string');
          count(`${op}:refused`);
          continue;
        }
        checkResult(doc, result, what, { outputMayChange: ['rename', 'renameKey', 'renameKey failedAs'].includes(op) });
        if (!MAY[op].remove) assert.deepEqual(result.removed, [], `${what}: removes nothing`);
        if (op === 'duplicate') for (const path of result.mentions) assert.ok(result.added.includes(path), `${what}: mentions ${path}, a node of the copy`);
        if (MAY[op].add === 'none') assert.deepEqual(result.added, [], `${what}: adds nothing`);
        if (MAY[op].add === 'chain') for (const path of result.added) assert.equal(at(result.doc, path).node, 'chain', `${what}: adds only a chain (${path})`);
        for (const issue of validate(result.doc).issues ?? []) {
          assert.ok((MAY_FLAG[op] ?? []).includes(issue.code), `${what}: leaves ${issue.code} at ${issue.path}: ${issue.message}`);
          if (op.startsWith('wrap ') && issue.code !== 'STATE_PATH_UNPRODUCED') assert.equal(issue.path, result.added[0], `${what}: the placeholder is flagged on the new container`);
        }
        count(`${op}:done`);
      }
    });
  }
  assert.deepEqual([...kinds].sort(), [...KINDS].sort(), 'the corpus holds every node kind');
  for (const op of ['remove', 'duplicate', 'setField', 'insert', 'move to first', 'move into a body', 'wrap map', 'wrap loop', 'wrap route', 'wrap chain', 'wrap parallel', 'unwrap', 'rename', 'renameKey', 'renameKey failedAs', 'addBranch', 'removeBranch', 'renameBranch', 'setBranchCriteria']) {
    assert.ok((tally.get(`${op}:done`) ?? 0) > 0, `${op} succeeds somewhere: ${JSON.stringify(Object.fromEntries(tally))}`);
  }
});
