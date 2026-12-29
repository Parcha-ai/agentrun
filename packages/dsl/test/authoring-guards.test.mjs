import assert from 'node:assert/strict';
import test from 'node:test';
import { runWorkflow, validateWorkflow } from '../dist/index.js';

const Input = { type: 'object', additionalProperties: false, properties: { topic: { type: 'string' } } };
const Question = { type: 'object', properties: { fruit: { type: 'boolean', description: 'Is this fruit?' } }, required: ['fruit'], additionalProperties: false };
const flow = (...steps) => ({ v: 2, name: 'notes', schemas: { Input, Question, Answer: { type: 'object' } },
  input: { schemaId: 'Input' }, output: { schemaId: 'Answer' }, root: { node: 'chain', steps } });
const check = doc => validateWorkflow(doc, { executeCode: false });
const read = { node: 'agent', label: 'notes', state: { task: '{task}' }, instructions: 'Summarize.', out: 'Answer' };

test('only a closed input can rule out the old name after a rename', () => {
  const doc = flow(read);
  assert.equal(check(doc).issues[0].path, '/root/steps/0');
  for (const shape of [{ additionalProperties: true }, { patternProperties: { '^ta': {} } }]) {
    const result = check({ ...doc, schemas: { ...doc.schemas, Input: { ...Input, ...shape } } });
    assert.equal(result.ok, true);
    assert.match(result.warnings[0], /task/);
  }
  const loop = { node: 'loop', label: 'retry', body: read, until: { predicate: 'empty', path: 'topic' }, maxIters: 2 };
  const past = check(flow(loop, { ...read, label: 'later' }));
  assert.equal(past.ok, true);
  assert.equal(past.warnings.filter(w => w.includes('{task}')).length, 2);
});

test('a deleted output producer behind parallel patches is caught without running code', async () => {
  const code = (label, code) => ({ node: 'code', label, code });
  const branch = code('second', 's => ({ other: s.topic })');
  const doc = flow({ node: 'parallel', label: 'both', branches: [code('first', 's => ({ text: s.topic.toUpperCase() })'), branch] });
  doc.output.path = 'step';
  assert.equal(check(doc).issues[0].code, 'STATE_PATH_UNPRODUCED');
  for (const source of ['s => ({ [s.topic]: {} })', 's => ({ ...s })', 's => s', 's => { const make = () => ({ step: 1 }); return make(); }']) {
    branch.code = source;
    assert.equal(check(doc).ok, true);
    assert.match(check(doc).warnings[0], /step.*code/);
  }
  for (const source of [
    's => { const step = { text: s.topic }; return { step }; }',
    'function (s) { if (!s.topic) return s; return { step: { text: s.topic } }; }',
    's => ({ ...s, step: { text: s.topic } })',
  ]) {
    branch.code = source;
    assert.deepEqual(check(doc), { ok: true });
  }
  branch.code = 's => ({ "step": { text: s.topic } })';
  assert.deepEqual(check(doc), { ok: true });
  assert.deepEqual((await runWorkflow(doc, { topic: 'fruit' }, {})).output, { text: 'fruit' });
  branch.as = 'step';
  branch.code = 's => ({ answer: s.topic })';
  assert.deepEqual(check(doc), { ok: true });
});

test('sift warns on its own pointer only when every item is kept', () => {
  const sift = { node: 'sift', label: 'choose', itemsPath: 'topic', as: 'picked', out: 'Question' };
  assert.match(check(flow(sift)).warnings[0], /at \/root\/steps\/0: .*keeps every item/);
  assert.deepEqual(check(flow({ ...sift, keep: { path: 'fruit' } })), { ok: true });
});

test('a misspelled predicate lists the choices at that position', () => {
  const gate = { node: 'escalate', label: 'review', kind: 'review', stage: 'selection', summary: 'Check', when: { predicate: 'always' } };
  assert.match(check(flow(gate)).issues[0].message, /unknown predicate "always".*field_true.*quote_missing.*ask/);
});

test('a stored workflow can still receive its output from a host code runner', async () => {
  const doc = flow({ node: 'code', label: 'prepare', code: 's => ({ copy: s.topic })' });
  doc.output.path = 'reply';
  assert.equal(check(doc).ok, false);
  const run = await runWorkflow(doc, { topic: 'fruit' }, { runCode: async () => ({ reply: { text: 'fruit' } }) });
  assert.deepEqual(run.output, { text: 'fruit' });
});

test('a code patch inside a loop leaves a missing output as a warning', () => {
  const body = { node: 'code', label: 'prepare', code: 's => ({ copy: s.topic })' };
  const doc = flow({ node: 'loop', label: 'retry', body, until: { predicate: 'empty', path: 'topic' }, maxIters: 2 });
  doc.output.path = 'reply';
  const result = check(doc);
  assert.equal(result.ok, true);
  assert.match(result.warnings[0], /reply/);
});

test('a child output is checked on save even though the parent supplies its input keys', async () => {
  const code = { node: 'code', label: 'prepare', code: 's => ({ copy: s.topic })' };
  const child = flow(code);
  child.output.path = 'reply';
  const doc = flow({ node: 'workflow', label: 'sub', workflow: child, input: { topic: '{topic}' }, out: 'Answer', as: 'result' });
  doc.output.path = 'result';
  const broken = check(doc);
  assert.equal(broken.ok, false);
  assert.equal(broken.issues[0].path, '/root/steps/0/workflow');
  assert.match(broken.issues[0].message, /reply/);
  const run = await runWorkflow(doc, { topic: 'fruit' }, { runCode: async () => ({ reply: { text: 'fruit' } }) });
  assert.deepEqual(run.output, { text: 'fruit' });
  code.code = 's => ({ ...s })';
  assert.match(check(doc).warnings[0], /at \/root\/steps\/0\/workflow: .*reply/);
  code.code = 's => ({ reply: { text: s.topic } })';
  assert.deepEqual(check(doc), { ok: true });
});

test('a child can escalate before reading its output after a code patch', async () => {
  const child = flow(
    { node: 'code', label: 'prepare', code: 's => ({ copy: s.topic })' },
    { node: 'escalate', label: 'review', kind: 'review', stage: 'check', summary: 'Review.',
      when: { predicate: 'field_equals', path: 'topic', value: 'stop' } },
  );
  child.output.path = 'reply';
  const doc = flow({ node: 'workflow', label: 'sub', workflow: child, input: { topic: 'stop' }, out: 'Answer', as: 'result' });
  doc.output.path = 'result';
  assert.equal((await runWorkflow(doc, { topic: 'fruit' }, {})).status, 'escalated');
  const result = check(doc);
  assert.equal(result.ok, true);
  assert.match(result.warnings[0], /at \/root\/steps\/0\/workflow: .*reply/);
});

test('a nested escalation skips the enclosing output check after a code patch', async () => {
  const invoke = (label, workflow) => ({ node: 'workflow', label, workflow, input: { topic: 'stop' }, out: 'Answer', as: 'result' });
  const gate = flow({ node: 'escalate', label: 'review', kind: 'review', stage: 'check', summary: 'Review.',
    when: { predicate: 'field_equals', path: 'topic', value: 'stop' } });
  const child = flow(
    { node: 'code', label: 'prepare', code: 's => ({ copy: s.topic })' },
    invoke('gate', gate),
  );
  child.output.path = 'reply';
  const doc = flow(invoke('sub', child));
  doc.output.path = 'result';
  assert.equal((await runWorkflow(doc, { topic: 'fruit' }, {})).status, 'escalated');
  const result = check(doc);
  assert.equal(result.ok, true);
  assert.match(result.warnings[0], /at \/root\/steps\/0\/workflow: .*reply.*escalates/);

  // A sibling that can escalate cannot excuse a missing output in this child.
  child.root.steps[1] = invoke('ordinary', flow({ node: 'code', label: 'copy', code: 's => ({ copy: s.topic })' }));
  doc.root.steps.unshift({ ...invoke('other', gate), as: 'otherResult' });
  const broken = check(doc);
  assert.equal(broken.ok, false);
  assert.equal(broken.issues[0].path, '/root/steps/1/workflow');
  assert.match(broken.issues[0].message, /reply/);
});

test('a code block that assigns to the state it receives can still be saved', async () => {
  const doc = flow({ node: 'code', label: 'prepare', code: 's => { s.reply = { text: s.topic }; return { copy: s.topic }; }' });
  doc.output.path = 'reply';
  assert.deepEqual((await runWorkflow(doc, { topic: 'fruit' }, {})).output, { text: 'fruit' });
  const result = check(doc);
  assert.equal(result.ok, true);
  assert.match(result.warnings[0], /reply/);
});
