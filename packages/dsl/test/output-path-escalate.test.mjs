// A workflow's output.path names an input key or a key a node writes. An escalate node ends a run before the output is
// read, so a workflow that may escalate is not held to what every path writes: a route branch that escalates need not
// write the key its sibling does. Its output path must still name a key some node writes, or an input key; one that names
// neither is refused with the input given and warned of without, as when the workflow has no escalate node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runWorkflow, validateWorkflow } from '../dist/index.js';

const schemas = {
  Input: { type: 'object', required: ['task'], properties: { task: { type: 'string' }, choice: { type: 'string' }, items: { type: 'array' } } },
  Answer: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } },
  Check: { type: 'object', required: ['complete'], properties: { complete: { type: 'boolean', description: 'Is the fictional answer complete?' } } },
  Any: {},
};
const doc = (path, ...steps) => ({ v: 2, name: 'output-path-escalate', schemas, input: { schemaId: 'Input' }, output: { schemaId: 'Any', path }, root: { node: 'chain', steps } });
const agent = (label) => ({ node: 'agent', label, instructions: 'Answer the fictional task.', state: { task: '{task}' }, out: 'Answer', as: label });
const judge = (label) => ({ node: 'judge', label, state: { task: '{task}' }, out: 'Check', as: label });
const stop = (path) => ({ node: 'escalate', label: 'stop', when: { predicate: 'field_equals', path, value: 'stop' }, kind: 'needs_input', stage: 'triage', summary: 'A person decides.' });
const byChoice = (branches) => ({ node: 'route', label: 'pick-branch', valuePath: 'choice', branches: Object.fromEntries(Object.entries(branches).map(([name, body]) => [name, { body }])) });
const map = (body) => ({ node: 'map', label: 'each', itemsPath: 'items', as: 'rows', body });
const KEYS = { inputKeys: ['task', 'choice', 'items'] };
const unproduced = (path) => `output: path "${path}" has no input or upstream producer; select the final node's as key (or label when as is omitted)`;

/** The output finding: an error naming the document with the input keys given, the same words as a warning without. */
function refusedAndWarned(workflow, path, where) {
  assert.deepEqual(validateWorkflow(workflow, KEYS), { ok: false, errors: [unproduced(path)], issues: [{ path: '', code: 'STATE_PATH_UNPRODUCED', message: unproduced(path) }] }, where);
  assert.deepEqual(validateWorkflow(workflow), { ok: true, warnings: [`STATE_PATH_UNPRODUCED: ${unproduced(path)}`] }, `${where}, input keys from the schema`);
}

test('a workflow that may escalate is refused when its output path names a key no node writes', async () => {
  const workflow = doc('no_such_node', agent('step'), stop('step.answer'));
  refusedAndWarned(workflow, 'no_such_node', 'escalate after the step');
  refusedAndWarned(doc('no_such_node', byChoice({ answer: agent('reply'), stop: stop('task') })), 'no_such_node', 'escalate in a route branch');
  // A sidecar is a key of its own: a judge writes <as>$answers, never <as>$verify.
  refusedAndWarned(doc('check$verify.complete', byChoice({ judged: judge('check'), stop: stop('task') })), 'check$verify.complete', 'a sidecar no node writes');
  // The run is refused before the step it would have spent and found nothing to project.
  let calls = 0;
  await assert.rejects(runWorkflow(workflow, { task: 'fictional' }, { runNode: async () => { calls++; return { answer: 'done' }; } }),
    (error) => error.code === 'workflow_invalid' && error.message.includes(unproduced('no_such_node')));
  assert.equal(calls, 0);
});

test('an escalating route branch that skips the key its sibling writes is no fault', async () => {
  const workflow = doc('reply.answer', byChoice({ answer: agent('reply'), stop: stop('task') }));
  assert.deepEqual(validateWorkflow(workflow, KEYS), { ok: true });
  assert.deepEqual(validateWorkflow(workflow), { ok: true });
  assert.deepEqual(validateWorkflow(doc('check$answers', byChoice({ judged: judge('check'), stop: stop('task') })), KEYS), { ok: true }, 'a judge writes <as>$answers');
  const runNode = async () => ({ answer: 'done' });
  assert.equal((await runWorkflow(workflow, { task: 'fictional', choice: 'answer' }, { runNode })).output, 'done');
  assert.equal((await runWorkflow(workflow, { task: 'stop', choice: 'stop' }, { runNode })).status, 'escalated');
});

test('a workflow that may escalate may select an input key', () => {
  for (const path of ['task', 'choice']) {
    const workflow = doc(path, agent('step'), stop('step.answer'));
    assert.deepEqual(validateWorkflow(workflow, KEYS), { ok: true }, path);
    assert.deepEqual(validateWorkflow(workflow), { ok: true }, `${path}, input keys from the schema`);
  }
});

test('without an escalate node the output path is held to what every path writes, as before', () => {
  refusedAndWarned(doc('no_such_node', agent('step')), 'no_such_node', 'a chain');
  refusedAndWarned(doc('reply.answer', byChoice({ answer: agent('reply'), other: agent('note') })), 'reply.answer', 'a key one route branch skips');
  assert.deepEqual(validateWorkflow(doc('step.answer', agent('step')), KEYS), { ok: true });
});

test('the finding past a map is a warning, escalate node or not; the check stands down where writes are unknown', () => {
  for (const steps of [[map(agent('row'))], [map(agent('row')), stop('task')]]) {
    const result = validateWorkflow(doc('no_such_node', ...steps), KEYS);
    assert.deepEqual(result, { ok: true, warnings: [`STATE_PATH_UNPRODUCED: ${unproduced('no_such_node')}`] }, `${steps.length} steps`);
  }
  // A code node's keys are known only when it runs.
  assert.deepEqual(validateWorkflow(doc('no_such_node', agent('step'), { node: 'code', label: 'shape', code: 's => ({ shaped: true })' }, stop('task')), KEYS), { ok: true });
  // A workflow whose nodes write no key ends only by escalating: its output path is not checked.
  assert.deepEqual(validateWorkflow(doc('absent', stop('task')), KEYS), { ok: true });
});
