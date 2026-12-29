// A read of a key nothing writes, checked when no input is given: the keys come from the input schema's properties
// ("derived" keys), and what that finds is a warning, never an error. An input schema that takes extra properties lets a
// real input carry a key it does not declare, so a save or a dry run must not refuse on a guess; a run's start, with the
// real input, refuses as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPointerWarning, parsePointerWarning, validateWorkflow } from '../dist/index.js';

const schemas = {
  A: { type: 'object' },
  In: { type: 'object', properties: { question: { type: 'string' }, doc: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false } } },
  R: { type: 'object', properties: { x: { type: 'string' } } },
  O: { type: 'object', required: ['y'], properties: { y: { type: 'string' } } },
  Plan: { type: 'object', properties: { years: { type: 'array', items: { type: 'number' } } } },
};
const KEYS = Object.keys(schemas.In.properties);
const flow = (steps, extra = {}) => ({ v: 2, name: 'derived', schemas, input: { schemaId: 'In' }, output: { schemaId: 'A' }, root: { node: 'chain', steps }, ...extra });
const agent = (label, extra = {}) => ({ node: 'agent', label, instructions: 'Do it.', out: 'A', as: label, ...extra });
const escalate = (when) => ({ node: 'escalate', label: 'e', when, kind: 'k', stage: 's', summary: 'x' });
const fetch = { node: 'call', label: 'fetch', via: 'tool', tool: 'lookup', args: {}, out: 'R', as: 'res', deadline_s: 30 };
/** How a finding from derived keys reads as a warning: its code, its JSON Pointer (none for the document), its words. */
const asWarning = ({ code, path, message }) => `${code}${path ? ` at ${path}` : ''}: ${message}`;

// One document per check that only runs once the input keys are known, each with that one break.
const breaks = [
  ['a state map reads a key an earlier step wrote under another name', flow([agent('one', { as: 'answer2', state: { q: '{question}' } }), agent('two', { state: { a: '{answer}' } })]), 'STATE_PATH_UNPRODUCED', '/root/steps/1'],
  ['requires', flow([agent('a', { requires: ['nowhere'] })]), 'STATE_PATH_UNPRODUCED', '/root/steps/0'],
  ['itemsPath', flow([{ node: 'extract', label: 'plan', instructions: 'Plan.', out: 'Plan' }, { node: 'map', label: 'each', itemsPath: 'years', as: 'rows', body: { node: 'extract', label: 'row', instructions: 'Row.', out: 'A', as: 'row', state: { item: '{item}' } } }]), 'STATE_PATH_UNPRODUCED', '/root/steps/1'],
  ['valuePath', flow([{ node: 'route', label: 'apply', valuePath: 'policy.action', as: 'applied', branches: { go: { body: agent('g') }, stop: { body: agent('s') } } }]), 'STATE_PATH_UNPRODUCED', '/root/steps/0'],
  ['when', flow([agent('a'), escalate({ predicate: 'field_true', path: 'nowhere.flag' })]), 'STATE_PATH_UNPRODUCED', '/root/steps/1'],
  ['a loop until', flow([{ node: 'loop', label: 'l', maxIters: 3, until: { predicate: 'field_true', path: 'nowhere.done' }, body: agent('b') }]), 'STATE_PATH_UNPRODUCED', '/root/steps/0'],
  ['quote_missing pages', flow([agent('a'), escalate({ predicate: 'quote_missing', path: 'a.evidence', field: 'quote', pages: ['nowhere'] })]), 'STATE_PATH_UNPRODUCED', '/root/steps/1'],
  ['a path a closed input property excludes', flow([agent('a', { requires: ['doc.b'] })]), 'STATE_PATH_EXCLUDED', '/root/steps/0'],
  ['a predicate path outside a typed producer\'s shape', flow([fetch, escalate({ predicate: 'field_true', path: 'res.missing' })]), 'STATE_PATH_EXCLUDED', '/root/steps/1'],
  ['output.path', flow([agent('a')], { output: { schemaId: 'A', path: 'nowhere' } }), 'STATE_PATH_UNPRODUCED', ''],
  ['an output path whose producer never emits a required field', flow([fetch], { output: { schemaId: 'O', path: 'res' } }), 'STATE_PATH_EXCLUDED', ''],
];

test('with the input keys given, each break is the one error it is today', () => {
  for (const [name, document, code, pointer] of breaks) {
    const checked = validateWorkflow(document, { inputKeys: KEYS });
    assert.equal(checked.ok, false, name);
    assert.deepEqual(checked.issues.map(({ code, path }) => [code, path]), [[code, pointer]], `${name}: ${JSON.stringify(checked.issues)}`);
    assert.deepEqual(validateWorkflow(document, { input: { question: 'q', doc: { a: 'x' } } }).issues, checked.issues, `${name}: a real input with the same keys`);
  }
});

test('with no input keys, each break is a warning with its code and pointer, and the document is valid', () => {
  for (const [name, document] of breaks) {
    const expected = validateWorkflow(document, { inputKeys: KEYS }).issues.map(asWarning);
    for (const options of [undefined, {}, { executeCode: false }]) {
      const checked = validateWorkflow(document, options);
      assert.equal(checked.ok, true, `${name} (${JSON.stringify(options)}): ${JSON.stringify(checked)}`);
      assert.equal(checked.errors, undefined, name);
      assert.deepEqual(checked.warnings, expected, `${name} (${JSON.stringify(options)})`);
    }
  }
});

test('the probe: step 1 writes answer2, step 2 reads {answer}, no keys given: one STATE_PATH_UNPRODUCED warning at /root/steps/1', () => {
  const [, document] = breaks[0];
  const checked = validateWorkflow(document, { executeCode: false });
  assert.equal(checked.ok, true);
  assert.equal(checked.warnings.length, 1, JSON.stringify(checked.warnings));
  assert.match(checked.warnings[0], /^STATE_PATH_UNPRODUCED at \/root\/steps\/1: root\.steps\[1\] \(two\): interpolates \{answer\} but no upstream node produces "answer"$/);
});

test('an input schema that takes extra properties: a read of an undeclared key warns, and never refuses', () => {
  const open = { ...schemas, In: { type: 'object', properties: { question: { type: 'string' } } } };
  const document = { ...flow([agent('a', { state: { q: '{question}', t: '{topic}' } })]), schemas: open };
  const derived = validateWorkflow(document, { executeCode: false });
  assert.equal(derived.ok, true, JSON.stringify(derived));
  assert.deepEqual(derived.warnings, ['STATE_PATH_UNPRODUCED at /root/steps/0: root.steps[0] (a): interpolates {topic} but no upstream node produces "topic"']);
  assert.equal(validateWorkflow(document).ok, true, 'default (trusted) options too');
  // The real input decides, as it does today: one that carries topic runs, one that does not is refused.
  assert.deepEqual(validateWorkflow(document, { executeCode: false, input: { question: 'q', topic: 't' } }), { ok: true });
  const missing = validateWorkflow(document, { executeCode: false, input: { question: 'q' } });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.issues.map(({ code, path }) => [code, path]), [['STATE_PATH_UNPRODUCED', '/root/steps/0']]);
});

test('without an input schema with properties, nothing is derived: no finding, as today', () => {
  const [, document] = breaks[0];
  for (const shape of [{ type: 'object' }, { type: 'object', anyOf: [{ properties: { question: { type: 'string' } } }] }]) {
    assert.deepEqual(validateWorkflow({ ...document, schemas: { ...schemas, In: shape } }, { executeCode: false }), { ok: true }, JSON.stringify(shape));
  }
  const { input: _none, ...noInput } = document;
  assert.deepEqual(validateWorkflow(noInput, { executeCode: false }), { ok: true });
});

test('an empty inputKeys list is given keys, not derived ones: the break is an error', () => {
  const checked = validateWorkflow(flow([agent('a', { requires: ['nowhere'] })]), { inputKeys: [] });
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.issues.map(({ code }) => code), ['STATE_PATH_UNPRODUCED']);
  assert.equal(checked.warnings, undefined);
});

test('derived keys run no authored code: a code node is not probed, so what only a probe finds is not reported', () => {
  const document = flow([{ node: 'code', label: 'gate', code: 's => ({ gate: { open: true } })' }, escalate({ predicate: 'field_true', path: 'gate.closed' })]);
  const probed = validateWorkflow(document, { inputKeys: KEYS });
  assert.equal(probed.ok, false, 'given keys, the trusted check probes the code node and finds the path it never writes');
  assert.deepEqual(probed.issues.map(({ code, path }) => [code, path]), [['STATE_PATH_EXCLUDED', '/root/steps/1']]);
  assert.deepEqual(validateWorkflow(document), { ok: true }, 'derived keys: no probe, no finding, no warning');
});

test('derived warnings come after the validator\'s own, and a refused document keeps them', () => {
  const big = { node: 'map', label: 'each', itemsPath: 'early', as: 'rows', body: { node: 'extract', label: 'row', instructions: 'Row.', out: 'A' } };
  const document = flow([agent('early', { requires: ['nowhere'] }), big]);
  const { input: _none, ...noInput } = document;
  const own = validateWorkflow(noInput);
  assert.equal(own.ok, true);
  assert.equal(own.warnings.length, 1, JSON.stringify(own.warnings));
  assert.deepEqual(validateWorkflow(document).warnings, [...own.warnings, 'STATE_PATH_UNPRODUCED at /root/steps/0: root.steps[0] (early): requires "nowhere" but no upstream node produces it; state here has only: question, doc']);
  const refused = validateWorkflow(flow([agent('a', { requires: ['nowhere'], instructions: '' })]));
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.issues.map(({ code }) => code), ['NODE_FIELD_INVALID']);
  assert.deepEqual(refused.warnings, ['STATE_PATH_UNPRODUCED at /root/steps/0: root.steps[0] (a): requires "nowhere" but no upstream node produces it; state here has only: question, doc']);
});

test('each derived warning is formatPointerWarning of the error it would be, and parsePointerWarning gives that error back', () => {
  for (const [name, document] of breaks) {
    const issues = validateWorkflow(document, { inputKeys: KEYS }).issues;
    const { warnings } = validateWorkflow(document);
    assert.deepEqual(warnings, issues.map(({ code, path, message }) => formatPointerWarning(code, path, message)), name);
    assert.deepEqual(warnings.map(parsePointerWarning), issues.map(({ code, path, message }) => ({ code, pointer: path, message })), name);
  }
});

test('a break in a route branch whose name holds ": " or "%" parses back to the node\'s own pointer', () => {
  for (const branch of ['a: b', 'x:y', '50%', '%3A']) {
    const route = { node: 'route', label: 'r', valuePath: 'question', branches: { [branch]: { body: agent('x', { state: { q: '{nowhere}' } }) }, other: { body: agent('y') } } };
    const document = flow([agent('one'), route]);
    const [issue] = validateWorkflow(document, { inputKeys: KEYS }).issues;
    assert.equal(issue.path, `/root/steps/1/branches/${branch}/body`, branch);
    const [warning] = validateWorkflow(document).warnings;
    assert.deepEqual(parsePointerWarning(warning), { code: issue.code, pointer: issue.path, message: issue.message }, `${branch}: ${warning}`);
  }
});

test('parsePointerWarning answers null for any other text, the validator\'s own advice among them, and never throws', () => {
  const big = { node: 'map', label: 'each', itemsPath: 'question', as: 'rows', body: { node: 'extract', label: 'row', instructions: 'Row.', out: 'A' } };
  const { input: _none, ...noInput } = flow([big]);
  const [advice] = validateWorkflow(noInput).warnings;
  assert.match(advice, /^map "each": /);
  for (const text of [advice, '', 'warning', 'state_path_unproduced at /root: x', 'STATE_PATH_UNPRODUCED at /root', 'STATE_PATH_UNPRODUCED /root: x', undefined, null, 7, {}]) {
    assert.equal(parsePointerWarning(text), null, JSON.stringify(text));
  }
});

// The text itself: `CODE at <pointer>: <message>`, or `CODE: <message>` for the document. formatPointerWarning writes it
// and parsePointerWarning reads it back, so a reader never splits it with a pattern of its own.
test('the text reads as before for a pointer with no ":" or "%" in it, and "CODE: message" for the document', () => {
  assert.equal(formatPointerWarning('STATE_PATH_UNPRODUCED', '/root/steps/1', 'root.steps[1] (two): interpolates {answer}'), 'STATE_PATH_UNPRODUCED at /root/steps/1: root.steps[1] (two): interpolates {answer}');
  assert.equal(formatPointerWarning('STATE_PATH_EXCLUDED', '', 'output: never emits y'), 'STATE_PATH_EXCLUDED: output: never emits y');
  assert.equal(formatPointerWarning('STATE_PATH_UNPRODUCED', '/root/branches/a~1b/body', 'm'), 'STATE_PATH_UNPRODUCED at /root/branches/a~1b/body: m');
});

test('every code, pointer and message round-trips, a pointer holding ": ", "%", " at " or a line break among them', () => {
  const pointers = ['', '/root', '/root/steps/0', '/root/branches/a: b/body', '/root/branches/x:y/body', '/50%', '/%3A', '/%253A', '/ at /', '/a\n: b', '/~0~1', '/:'];
  const messages = ['', 'x', 'root.steps[1].branches.a: b (x): interpolates {nowhere}', 'a: b: c', 'line\nbreak', ' at /root: y'];
  for (const code of ['STATE_PATH_UNPRODUCED', 'STATE_PATH_EXCLUDED', 'X', 'A1_B']) for (const pointer of pointers) for (const message of messages) {
    const text = formatPointerWarning(code, pointer, message);
    assert.deepEqual(parsePointerWarning(text), { code, pointer, message }, JSON.stringify(text));
  }
});

test('an input can never supply a file artifact, even when its schema allows extra keys', () => {
  const document = flow([agent('a'), { node: 'artifact', label: 'deck', type: 'pdf', path: 'out/deck.pdf' }]);
  for (const options of [undefined, { inputKeys: KEYS }, { input: { artifact: { path: 'out/deck.pdf' } } }]) {
    const checked = validateWorkflow(document, options);
    assert.equal(checked.ok, false);
    assert.equal(checked.issues[0].path, '/root/steps/1');
    assert.match(checked.errors[0], /out\/deck.pdf.*produces/);
  }
});
