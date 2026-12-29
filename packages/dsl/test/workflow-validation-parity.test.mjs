import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import test from 'node:test';
import { runWorkflow, validateWorkflow } from '../dist/index.js';
import { WorkflowInvalidError } from '../dist/workflow.js';

const report = { node: 'report', label: 'write', instructions: 'Render the current record.' };
const agent = { node: 'agent', label: 'collect', instructions: 'Collect the record.', out: 'Any', as: 'answer' };
const prose = { node: 'artifact', label: 'write', type: 'markdown', instructions: report.instructions };
const artifact = { node: 'artifact', label: 'write', type: 'pdf', path: 'out/record.pdf' };
const rendering = 'The collected record includes one verified fictional result.';
const map = body => ({ node: 'map', label: 'each', itemsPath: 'items', as: 'results', body });
const route = body => ({ node: 'route', label: 'choose', valuePath: 'mode', branches: { 'yes/no~maybe': { body } } });
const child = workflow => ({
  node: 'workflow', label: 'child', workflow: { input: { schemaId: 'Any' }, ...workflow },
  input: { items: [] }, out: 'Any', as: 'childResult',
});
const doc = (steps, options = {}) => ({
  v: 2, name: 'Fictional rendering fixture',
  schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any' },
  root: { node: 'chain', steps }, ...options,
});

function capture(name, ...data) {
  const path = process.env.WORKFLOW_VALIDATION_CAPTURE;
  if (path) appendFileSync(path, JSON.stringify([name, ...data]) + '\n');
}

async function refused(name, workflow, check) {
  const result = validateWorkflow(workflow, { executeCode: false, reservedNames: 'warn' });
  assert.equal(result.ok, false);
  check(result);
  const calls = [];
  const fake = hook => () => { calls.push(hook); };
  await assert.rejects(runWorkflow(workflow, { items: [], mode: 'yes/no~maybe' }, {
    runNode: fake('llm'), runCode: fake('code'), runJudge: fake('judge'),
    runEffect: fake('effect'), onVisit: fake('visit'), onEvent: fake('event'),
    checkpoint: fake('checkpoint'),
  }), error => {
    assert.ok(error instanceof WorkflowInvalidError);
    assert.deepEqual(error.issues, result.issues);
    return true;
  });
  assert.deepEqual(calls, [], 'validation rejects before any work reaches the host');
  capture(name, result, calls);
}

for (const [name, terminal] of [['without terminal', undefined], ['root-last report', report], ['root-last prose artifact', prose]]) {
  test(name, async () => {
    const workflow = doc(terminal ? [agent, terminal] : [agent]);
    const admission = validateWorkflow(workflow);
    assert.deepEqual(admission, { ok: true });
    const calls = [];
    const result = await runWorkflow(workflow, {}, {
      async runNode({ kind, label }) {
        calls.push([kind, label]);
        return kind === 'report' ? { report_markdown: rendering } : { count: 1 };
      },
    });
    assert.equal(result.status, 'complete');
    assert.deepEqual(calls, terminal ? [['agent', 'collect'], ['report', 'write']] : [['agent', 'collect']]);
    assert.deepEqual(result.state.answer, { count: 1 });
    assert.equal(result.state.report_markdown, terminal ? rendering : undefined);
    capture(name, admission, calls, result.state.answer, result.state.report_markdown ?? null);
  });
}

test('a file artifact needs a shell producer even without an input schema', async () => {
  await refused('undeclared artifact', doc([agent, artifact]), result => {
    assert.equal(result.issues[0].code, 'STATE_PATH_UNPRODUCED');
    assert.equal(result.issues[0].path, '/root/steps/1');
    assert.ok(result.errors[0].includes(artifact.path));
  });
  const shell = { node: 'call', label: 'render', via: 'shell', command: 'render', as: 'render', produces: [artifact.path], deadline_s: 5 };
  const result = validateWorkflow(doc([shell, artifact]));
  assert.deepEqual(result, { ok: true });
  capture('root-last file artifact', result);
});

const early = /must be the LAST step of the root chain/;
const multiple = /at most ONE terminal node/;
function issueAt(path, message) {
  return result => assert.ok(result.issues.some(issue =>
    issue.code === 'STRUCTURE_INVALID' && issue.path === path && message.test(issue.message)), JSON.stringify(result));
}

const invalid = [
  ['early report', [report, agent], '/root', early],
  ['early prose artifact', [prose, agent], '/root', early],
  ['one report in two positions', [report, report], '/root', multiple],
  ['terminal in a map', [map(report)], '/root/steps/0', /cannot live inside a map body/],
  ['terminal in a parallel branch', [{ node: 'parallel', label: 'both', branches: [agent, report] }], '/root/steps/0', /cannot live inside a parallel branch/],
  ['terminal in a loop', [{ node: 'loop', label: 'again', maxIters: 2, until: { predicate: 'field_true', path: 'done' }, body: report }], '/root/steps/0', /cannot live inside a loop body/],
  ['terminal in a route branch', [route(report)], '/root/steps/0', /cannot live inside a route branch/],
  ['terminal in a child is refused in its own scope', [child(doc([report])), report], '/root/steps/0', /a child cannot render a report/],
];
for (const [name, steps, path, message] of invalid) {
  test(name, () => refused(name, doc(steps), result => {
    issueAt(path, message)(result);
    if (steps[0].node === 'workflow') assert.ok(!result.errors.some(error => multiple.test(error)));
  }));
}

const schemas = {
  Any: { type: 'object' },
  Facts: { type: 'object', properties: { report_markdown: { type: 'string' } } },
};
const extract = { node: 'extract', label: 'facts', instructions: 'Collect the facts.', out: 'Facts', as: 'facts' };
test('the same non-owner placed twice reports both escaped pointers', () => refused(
  'repeated non-owner', doc([extract, route(extract), report], { schemas }), result => {
    assert.deepEqual(result.issues.filter(issue => /must not emit report_markdown/.test(issue.message))
      .map(({ path, code }) => [path, code]), [
      ['/root/steps/0', 'STRUCTURE_INVALID'],
      ['/root/steps/1/branches/yes~1no~0maybe/body', 'STRUCTURE_INVALID'],
    ]);
  },
));

test('a parent report does not own a child extraction field', () => {
  const result = validateWorkflow(doc([child(doc([extract], { schemas })), report]));
  assert.deepEqual(result, { ok: true });
  capture('separate child ownership', result);
});

test('map advice in the parent and child precedes reachability and reserved names', () => {
  const code = { node: 'code', label: 'one', code: 's => ({})' };
  const nested = child(doc([{ ...map(code), label: 'inner' }]));
  const workflow = doc([{ ...agent, requires: ['missing'] }, map(code), nested, { ...code, label: 'toString' }], {
    schemas: { ...schemas, In: { type: 'object', properties: { items: { type: 'array' } } } },
    input: { schemaId: 'In' },
  });
  const warned = validateWorkflow(workflow, { reservedNames: 'warn' });
  assert.equal(warned.ok, true, JSON.stringify(warned));
  assert.deepEqual(warned.warnings.map(text => text.split(':')[0]), [
    'map "each"', 'map "inner"', 'STATE_PATH_UNPRODUCED at /root/steps/0', 'root.steps[3] (toString)',
  ]);
  assert.deepEqual(warned.reserved, [{ path: '/root/steps/3', field: 'label', name: 'toString' }]);
  const rejected = validateWorkflow(workflow);
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected.warnings, warned.warnings.slice(0, -1));
  assert.equal(Object.hasOwn(rejected, 'reserved'), false);
  capture('warning order', warned, rejected);
});

test('bad documents and malformed authored fields refuse before host work', async () => {
  const cyclic = doc([agent]);
  cyclic.root.steps.push(cyclic.root);
  await refused('cyclic document', cyclic, result => {
    assert.match(result.errors[0], /cycl/);
    assert.equal(Object.hasOwn(result, 'warnings'), false);
  });
  await refused('malformed instructions', doc([{ ...report, instructions: 42 }]), result => {
    assert.equal(Object.hasOwn(result, 'warnings'), false);
    assert.match(result.errors.join('\n'), /instructions/);
  });
});

test('nonexecuting validation invokes neither factory nor probe, including a child', () => {
  Math.__validationFactory = 0;
  Math.__validationProbe = 0;
  const code = '(() => { Math.__validationFactory++; return s => { Math.__validationProbe++; return {result:{value:1}}; }; })()';
  const workflow = doc([child(doc([{ node: 'code', label: 'build', code }], {
    output: { schemaId: 'Any', path: 'result' },
  }))]);
  try {
    const quiet = validateWorkflow(workflow, { executeCode: false, input: { items: [] } });
    assert.deepEqual(quiet, { ok: true });
    assert.deepEqual([Math.__validationFactory, Math.__validationProbe], [0, 0]);
    const trusted = validateWorkflow(workflow, { inputKeys: ['items'] });
    assert.deepEqual(trusted, { ok: true });
    assert.ok(Math.__validationFactory > 0, 'trusted validation evaluates the factory');
    assert.ok(Math.__validationProbe > 0, 'trusted validation probes the transform');
    capture('nonexecuting gate', quiet, [0, 0], trusted, Math.__validationFactory, Math.__validationProbe);
  } finally {
    delete Math.__validationFactory;
    delete Math.__validationProbe;
  }
});

test('a placeholder in a file artifact\'s path is refused, even when a produces entry spells the same template', async () => {
  const templated = 'out/{name}.pdf';
  const shell = { node: 'call', label: 'render', via: 'shell', command: 'render', as: 'render', produces: [templated], deadline_s: 5 };
  for (const path of [templated, '{file}', '{file?}']) {
    await refused(`templated artifact ${path}`, doc([shell, { ...artifact, path }]), result => {
      assert.equal(result.issues[0].code, 'NODE_FIELD_INVALID');
      assert.equal(result.issues[0].path, '/root/steps/1');
      assert.ok(result.errors[0].includes(`"${path}"`) && result.errors[0].includes('placeholder'), result.errors[0]);
    });
  }
  // A templated produces entry stays a shell call's own: the artifact names a fixed file that another entry declares.
  const fixed = { ...shell, produces: [templated, artifact.path] };
  const deps = { runNode: async () => ({}), runEffect: async () => ({ code: 0, stdout: '', stderr: '' }) };
  assert.deepEqual(validateWorkflow(doc([fixed, artifact])), { ok: true });
  assert.equal((await runWorkflow(doc([fixed, artifact]), { name: 'acme' }, deps)).state.artifact.path, artifact.path);
});

test('a path on a prose artifact warns at the original step without changing its output', async () => {
  for (const type of ['markdown', 'report']) {
    const workflow = doc([agent, { ...prose, type, path: 'result.md' }], { output: { schemaId: 'Any', path: 'answer' } });
    const checked = validateWorkflow(workflow);
    assert.equal(checked.ok, true);
    assert.match(checked.warnings?.[0] ?? '', /^ARTIFACT_PROSE_PATH at \/root\/steps\/1: .*file/);
    const result = await runWorkflow(workflow, {}, { runNode: async ({ kind }) => kind === 'report' ? { report_markdown: rendering } : { count: 1 } });
    assert.deepEqual(result.output, { count: 1 });
    assert.equal(result.state.report_markdown, rendering);
  }
});

test('a file promised on another route is missing on this run', async () => {
  const shell = { node: 'call', label: 'render', via: 'shell', command: 'render', as: 'render', produces: [artifact.path], deadline_s: 5 };
  const choose = { node: 'route', label: 'choose', valuePath: 'mode', branches: { make: { body: shell }, skip: { body: agent } } };
  const workflow = doc([choose, artifact]);
  const deps = { runNode: async () => ({}), runEffect: async () => ({ code: 0, stdout: '', stderr: '' }) };
  assert.equal((await runWorkflow(workflow, { mode: 'make' }, deps)).state.artifact.path, artifact.path);
  await assert.rejects(runWorkflow(workflow, { mode: 'skip' }, deps), /out\/record.pdf/);
});
