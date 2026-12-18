// The reachability checks go on inside and past a map or a loop, where they used to stop. A map's body sees the state
// before it with `item` and `item_index`; past the map the state holds the keys before it and its `as` (an array of the
// body's result) and `failedAs`, never the body's own writes. A loop's body sees its own writes (a later pass reads
// them). What these checks find there is a warning, in every mode: no save, run start or keys check refuses on it. A
// finding raised before any map or loop keeps its severity, and so do the checks that never stopped at one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePointerWarning, runWorkflow, validateWorkflow } from '@parcha/agentrun-dsl';

const SCHEMAS = {
  In: { type: 'object', required: ['docs'], properties: {
    docs: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, kind: { type: 'string' } }, additionalProperties: false } },
    mode: { type: 'string' },
  } },
  Verdict: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: false },
  Out: { type: 'array' },
};
const KEYS = ['docs', 'mode'];
const agent = (label, state, extra = {}) => ({ node: 'agent', label, instructions: 'Judge it.', out: 'Verdict', as: label, ...(state ? { state } : {}), ...extra });
const map = (body, extra = {}) => ({ node: 'map', label: 'each', itemsPath: 'docs', as: 'found', body, ...extra });
const loop = (body) => ({ node: 'loop', label: 'again', maxIters: 2, until: { predicate: 'field_true', path: 'draft.ok' }, body });
const doc = (steps, extra = {}) => ({ v: 2, name: 'reach', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'found' }, root: { node: 'chain', steps }, ...extra });
const judged = agent('verdict', { text: '{item.text}' });
const byKind = (branches) => ({ node: 'route', label: 'kind', valuePath: 'item.kind', branches });
/** Every agent answers yes. */
const deps = { runNode: async () => ({ ok: true }) };
const findings = (warnings = []) => warnings.map(parsePointerWarning).filter((w) => w && w.code.startsWith('STATE_PATH_')).map(({ code, pointer }) => [code, pointer]);

// Each mistake with the one finding it gets, then the same document written right.
const mistakes = [
  ['a resultPath typo', doc([map(judged, { resultPath: 'verdcit' })]), ['STATE_PATH_UNPRODUCED', '/root/steps/0'], /resultPath "verdcit"/,
    doc([map(judged, { resultPath: 'verdict' })])],
  ['a typo after a map', doc([map(judged), agent('sum', { all: '{fuond}' })]), ['STATE_PATH_UNPRODUCED', '/root/steps/1'], /\{fuond\}/,
    doc([map(judged), agent('sum', { all: '{found}' })])],
  ['an output path past a map', doc([map(judged)], { output: { schemaId: 'Out', path: 'fuond' } }), ['STATE_PATH_UNPRODUCED', ''], /output: path "fuond"/,
    doc([map(judged)])],
  ['a typo inside a map body', doc([map(agent('verdict', { text: '{itme.text}' }))]), ['STATE_PATH_UNPRODUCED', '/root/steps/0/body'], /\{itme\.text\}/,
    doc([map(judged)])],
  ['a typo inside a loop body', doc([map(judged), loop(agent('draft', { prior: '{drfat}' }))]), ['STATE_PATH_UNPRODUCED', '/root/steps/1/body'], /\{drfat\}/,
    doc([map(judged), loop(agent('draft', { prior: '{draft}' }))])],
  ['a read of a key only the map body wrote', doc([map(judged), agent('sum', { one: '{verdict}' })]), ['STATE_PATH_UNPRODUCED', '/root/steps/1'], /\{verdict\}/,
    doc([map(judged), agent('sum', { one: '{found.0}' })])],
  ['a typed path into a map\'s elements', doc([map(judged), agent('sum', { one: '{found.0.okay}' })]), ['STATE_PATH_EXCLUDED', '/root/steps/1'], /found\.0\.okay/,
    doc([map(judged), agent('sum', { one: '{found.0.ok}' })])],
  ['a typed path into a map\'s item', doc([map(agent('verdict', { text: '{item.txt}' }))]), ['STATE_PATH_EXCLUDED', '/root/steps/0/body'], /item\.txt/,
    doc([map(judged)])],
  ['a typo after a loop', doc([map(judged), loop(agent('draft')), agent('sum', { d: '{drfat}' })]), ['STATE_PATH_UNPRODUCED', '/root/steps/2'], /\{drfat\}/,
    doc([map(judged), loop(agent('draft')), agent('sum', { d: '{draft}' })])],
];

test('each mistake inside or past a map or a loop is one warning in every mode, and never a refusal', () => {
  for (const [name, workflow, finding, words] of mistakes) {
    for (const [mode, opts] of [['keys', { inputKeys: KEYS }], ['input', { input: { docs: [], mode: 'a' } }], ['derived', undefined]]) {
      const checked = validateWorkflow(workflow, opts);
      assert.equal(checked.ok, true, `${name} (${mode}): ${checked.errors?.join('\n')}`);
      assert.deepEqual(findings(checked.warnings), [finding], `${name} (${mode})`);
      assert.match(checked.warnings.find((w) => w.startsWith(finding[0])), words, `${name} (${mode})`);
    }
  }
});

test('each mistake written right warns about nothing', () => {
  for (const [name, , , , right] of mistakes) {
    for (const opts of [{ inputKeys: KEYS }, { input: { docs: [], mode: 'a' } }, undefined]) assert.deepEqual(validateWorkflow(right, opts), { ok: true }, name);
  }
});

test('a finding before any map or loop keeps its severity, and so do the checks that never stopped at a map', () => {
  const before = doc([agent('first', { x: '{nowhere}' }), map(judged)]);
  const keyed = validateWorkflow(before, { inputKeys: KEYS });
  assert.equal(keyed.ok, false);
  assert.deepEqual(keyed.issues.map(({ code, path }) => [code, path]), [['STATE_PATH_UNPRODUCED', '/root/steps/0']]);
  assert.deepEqual(findings(validateWorkflow(before).warnings), [['STATE_PATH_UNPRODUCED', '/root/steps/0']], 'derived keys warn, as before');
  // An artifact's file reads the files produced so far, past a map as before it.
  const artifact = doc([map(judged), { node: 'artifact', label: 'deck', type: 'pdf', path: 'out/deck.pdf' }]);
  assert.deepEqual(validateWorkflow(artifact, { inputKeys: KEYS }).issues.map(({ code, path }) => [code, path]), [['STATE_PATH_UNPRODUCED', '/root/steps/1']]);
});

test('a code node in a map body stops the check inside that body only; one in a loop body stops it as before', () => {
  const coded = map({ node: 'chain', steps: [{ node: 'code', label: 'shape', code: 's => ({ shaped: 1 })' }, agent('verdict', { x: '{anything}' })] }, { resultPath: 'verdict' });
  assert.deepEqual(findings(validateWorkflow(doc([coded]), { inputKeys: KEYS }).warnings), []);
  assert.deepEqual(findings(validateWorkflow(doc([coded, agent('sum', { x: '{fuond}' })]), { inputKeys: KEYS }).warnings), [['STATE_PATH_UNPRODUCED', '/root/steps/1']]);
  const looped = loop({ node: 'chain', steps: [{ node: 'code', label: 'shape', code: 's => ({ shaped: 1 })' }, agent('draft')] });
  assert.deepEqual(validateWorkflow(doc([map(judged), looped, agent('sum', { x: '{fuond}' })]), { inputKeys: KEYS }), { ok: true });
});

test('a collecting map with a broken resultPath or body read validates with a warning and completes, its items collected', async () => {
  const collect = { onItemFailure: 'collect', failedAs: 'failed' };
  for (const workflow of [doc([map(judged, { ...collect, resultPath: 'verdcit' })]), doc([map(agent('verdict', { text: '{itme.text}' }), collect)])]) {
    const checked = validateWorkflow(workflow, { input: { docs: [{ text: 'a' }] } });
    assert.equal(checked.ok, true);
    assert.equal(findings(checked.warnings).length, 1);
    const run = await runWorkflow(workflow, { docs: [{ text: 'a' }, { text: 'b' }] }, deps);
    assert.equal(run.status, 'complete');
    assert.deepEqual(run.output, [null, null]);
    assert.deepEqual(run.state.failed.map((row) => row.item_index), [0, 1]);
  }
});

test('a map over an empty list with a broken resultPath or body read validates with a warning and completes', async () => {
  for (const workflow of [doc([map(judged, { resultPath: 'verdcit' })]), doc([map(agent('verdict', { text: '{itme.text}' }))])]) {
    assert.equal(findings(validateWorkflow(workflow, { input: { docs: [] } }).warnings).length, 1);
    const run = await runWorkflow(workflow, { docs: [] }, deps);
    assert.equal(run.status, 'complete');
    assert.deepEqual(run.output, []);
  }
});

test('a key only some route branches write, read inside or past a map or a loop, is a warning and the run completes', async () => {
  const inBody = doc([map({ node: 'chain', steps: [byKind({ a: { body: agent('extra') }, b: { body: agent('other') } }), agent('verdict', { e: '{extra}' })] })]);
  const byMode = { node: 'route', label: 'mode', valuePath: 'mode', branches: { a: { body: agent('extra') }, b: { body: agent('other') } } };
  const pastMap = doc([byMode, map(judged), agent('sum', { e: '{extra}' })]);
  const inLoop = doc([byMode, map(judged), loop(agent('draft', { e: '{extra}' }))]);
  // A key only one branch in a loop's body writes is read inside the body (an earlier pass may have written it), never
  // known past the loop, nor as a map's resultPath past a loop in its body.
  const looped = loop({ node: 'chain', steps: [{ ...byMode, label: 'pick' }, agent('draft', { e: '{extra}' })] });
  const pastLoop = doc([map(judged), looped, agent('sum', { e: '{extra}' })]);
  const asResult = doc([map({ node: 'chain', steps: [looped] }, { resultPath: 'extra' })]);
  for (const [workflow, at] of [[inBody, '/root/steps/0/body/steps/1'], [pastMap, '/root/steps/2'], [inLoop, '/root/steps/2/body'], [pastLoop, '/root/steps/2'], [asResult, '/root/steps/0']]) {
    const input = { docs: [{ text: 'a', kind: 'a' }], mode: 'a' };
    assert.deepEqual(findings(validateWorkflow(workflow, { input }).warnings), [['STATE_PATH_UNPRODUCED', at]]);
    assert.deepEqual(findings(validateWorkflow(workflow).warnings), [['STATE_PATH_UNPRODUCED', at]]);
    assert.equal((await runWorkflow(workflow, input, deps)).status, 'complete');
  }
});

test('a child workflow\'s finding past a map warns at the parent too, at its place in the parent, and never refuses the parent\'s save or run', async () => {
  const child = { v: 2, name: 'child', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'found' }, root: { node: 'chain', steps: [map(judged, { resultPath: 'verdcit' })] } };
  const parent = doc([{ node: 'workflow', label: 'inner', workflow: child, input: { docs: '{docs}' }, out: 'Out', as: 'found' }]);
  const at = '/root/steps/0/workflow/root/steps/0';
  for (const checked of [validateWorkflow(parent), validateWorkflow(parent, { input: { docs: [] } })]) {
    assert.equal(checked.ok, true);
    assert.deepEqual(findings(checked.warnings), [['STATE_PATH_UNPRODUCED', at]]);
    assert.match(parsePointerWarning(checked.warnings.find((w) => parsePointerWarning(w)?.pointer === at)).message, /\(inner\) child: /, 'the message names the child it is in');
  }
  // A grandchild's finding reaches the top, each level's place prefixed once.
  const grand = doc([{ node: 'workflow', label: 'outer', workflow: { ...parent, name: 'middle' }, input: { docs: '{docs}' }, out: 'Out', as: 'found' }]);
  assert.deepEqual(findings(validateWorkflow(grand).warnings), [['STATE_PATH_UNPRODUCED', `/root/steps/0/workflow${at}`]]);
  // A child with no finding adds none: a clean child leaves the parent as it was.
  const clean = doc([{ node: 'workflow', label: 'inner', workflow: { ...child, root: { node: 'chain', steps: [map(judged, { resultPath: 'verdict' })] } }, input: { docs: '{docs}' }, out: 'Out', as: 'found' }]);
  assert.deepEqual(findings(validateWorkflow(clean).warnings), []);
  assert.deepEqual(findings(validateWorkflow(child).warnings), [['STATE_PATH_UNPRODUCED', '/root/steps/0']]);
  const run = await runWorkflow(parent, { docs: [] }, deps);
  assert.equal(run.status, 'complete');
  assert.deepEqual(run.output, []);
});
