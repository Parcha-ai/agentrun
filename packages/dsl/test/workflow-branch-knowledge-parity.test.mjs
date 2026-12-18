import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import test from 'node:test';
import { runWorkflow, validateWorkflow } from '../dist/index.js';
import { WorkflowInvalidError } from '../dist/workflow.js';

const input = { choice: 'a', items: [1], done: true };
const closed = { type: 'object', properties: { known: { type: 'string' } }, additionalProperties: false };
const schemas = {
  In: { type: 'object', properties: { choice: { type: 'string' }, items: { type: 'array' }, done: { type: 'boolean' } } },
  Any: { type: 'object' }, Closed: closed, Twin: structuredClone(closed),
  Pair: { type: 'object', required: ['left', 'right'], properties: { left: { type: 'boolean' }, right: { type: 'boolean' } } },
};
const doc = (root, output = { schemaId: 'Any' }) => ({ v: 2, name: 'Branch fixture', schemas, input: { schemaId: 'In' }, output, root });
const chain = (...steps) => ({ node: 'chain', steps });
const parallel = (...branches) => ({ node: 'parallel', label: 'both', branches });
const route = (branches, extra) => ({
  node: 'route', label: 'choose', valuePath: 'choice',
  branches: Object.fromEntries(Object.entries(branches).map(([key, body]) => [key, { body }])), ...extra,
});
const agent = (label, as = label, out = 'Any') => ({ node: 'agent', label, instructions: 'Collect a fictional record.', out, as });
const read = (key, label = 'read') => ({ node: 'call', label, via: 'tool', tool: 'fixture.read', args: { value: `{${key}}` }, out: 'Any', as: label, deadline_s: 1 });
const code = (label, source) => ({ node: 'code', label, code: source });

function capture(name, ...fields) {
  const path = process.env.WORKFLOW_BRANCH_CAPTURE;
  if (path) appendFileSync(path, JSON.stringify([name, ...fields]) + '\n');
}

function checked(workflow, options) {
  return validateWorkflow(workflow, { executeCode: false, inputKeys: Object.keys(input), reservedNames: 'warn', ...options });
}

function passes(name, workflow, options) {
  const result = checked(workflow, options);
  assert.deepEqual(result, { ok: true }, name);
  capture(name, result);
}

function warns(name, workflow, pattern) {
  const result = checked(workflow);
  assert.equal(result.ok, true, name);
  assert.equal(result.warnings?.length, 1, name);
  assert.match(result.warnings[0], pattern, name);
  capture(name, result);
}

function refuses(name, workflow, code, path, pattern, options) {
  const result = checked(workflow, options);
  assert.equal(result.ok, false, name);
  assert.deepEqual(result.issues.map(issue => [issue.code, issue.path]), [[code, path]], name);
  assert.match(result.issues[0].message, pattern, name);
  capture(name, result);
  return result;
}

async function rejectedBeforeHost(name, workflow, validation) {
  const calls = [];
  const host = label => () => calls.push(label);
  let refusal;
  await assert.rejects(runWorkflow(workflow, input, {
    onVisit: host('visit'), runCode: host('code'), runNode: host('llm'), runEffect: host('effect'), runJudge: host('judge'),
  }), error => {
    assert.ok(error instanceof WorkflowInvalidError);
    assert.deepEqual(error.issues, validation.issues);
    refusal = [error.name, error.message];
    return true;
  });
  assert.deepEqual(calls, [], name);
  capture(name, refusal, calls);
}

test('siblings start from the same snapshot', async () => {
  for (const [name, workflow, path] of [
    ['parallel sibling', doc(parallel(agent('write', 'page'), read('page'))), '/root/branches/1'],
    ['route sibling', doc(route({ a: agent('write', 'page'), 'b/~': read('page') })), '/root/branches/b~1~0/body'],
  ]) {
    const result = refuses(name, workflow, 'STATE_PATH_UNPRODUCED', path, /no upstream node produces "page"/);
    await rejectedBeforeHost(name, workflow, result);
  }
});

test('parallel accumulates writes and routes require every branch', async () => {
  passes('a parallel producer is available', doc(chain(parallel(agent('first', 'page'), agent('other')), read('page'))));
  const one = doc(chain(route({ a: agent('first', 'page'), b: agent('other') }), read('page')));
  await rejectedBeforeHost('route needs all producers', one, refuses(
    'route needs all producers', one, 'STATE_PATH_UNPRODUCED', '/root/steps/1', /no upstream node produces "page"/,
  ));
  const nested = doc(parallel(route({ a: read('missingA'), 'b/~': read('missingB', 'otherRead') }), read('missingC', 'thirdRead')));
  const result = checked(nested);
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues.map(({ path, code }) => [path, code]), [
    ['/root/branches/0/branches/a/body', 'STATE_PATH_UNPRODUCED'],
    ['/root/branches/0/branches/b~1~0/body', 'STATE_PATH_UNPRODUCED'],
    ['/root/branches/1', 'STATE_PATH_UNPRODUCED'],
  ]);
  capture('nested diagnostics', result);

  const all = doc(chain(route({ a: agent('first', 'page'), b: agent('second', 'page') }), read('page')));
  passes('route shared producer', all);
  const calls = [];
  const accepted = await runWorkflow(all, input, {
    onVisit: node => calls.push(['visit', node.node, node.label ?? null]),
    async runNode({ label }) { calls.push(['llm', label]); return { text: 'ready' }; },
    async runEffect({ input }) { calls.push(['effect', input.value]); return { received: true }; },
  });
  assert.deepEqual(calls, [
    ['visit', 'chain', null], ['visit', 'route', 'choose'], ['visit', 'agent', 'first'], ['llm', 'first'],
    ['visit', 'call', 'read'], ['effect', { text: 'ready' }],
  ]);
  assert.deepEqual([accepted.status, accepted.state.read], ['complete', { received: true }]);
  capture('route call order', accepted.status, accepted.state.read, calls);
});

test('typed facts retain identity and deletions', () => {
  const first = agent('first', 'record', 'Closed');
  const typedRefusal = ['STATE_PATH_EXCLUDED', '/root/steps/1', /excluded by the upstream schema at "record"/];
  refuses('parallel retains changed fact', doc(chain(parallel(first, agent('other')), read('record.absent'))), ...typedRefusal);
  refuses('route retains the same schema', doc(chain(route({ a: first, b: agent('second', 'record', 'Closed') }), read('record.absent'))), ...typedRefusal);
  passes('route drops distinct schema identities', doc(chain(route({ a: first, b: agent('second', 'record', 'Twin') }), read('record.absent'))));
  const forget = route({ a: agent('branchA'), b: agent('branchB') }, { as: 'record' });
  passes('parallel retains a typed deletion', doc(chain(first, parallel(forget, agent('other')), read('record.taken'))));
});

test('probe observations keep their order', () => {
  const left = code('left', '() => ({ result: { left: true } })');
  const right = code('right', '() => ({ result: { right: true } })');
  const initial = code('initial', '() => ({ result: { left: true, right: true } })');
  const output = { schemaId: 'Pair', path: 'result' };
  const missing = ['STATE_PATH_EXCLUDED', '', /never emits required field\(s\) right of schema "Pair"/, { executeCode: true }];
  refuses('first tied route probe', doc(route({ a: left, b: right }), output), ...missing);
  passes('route requires a probe in every branch', doc(route({ a: left, b: agent('other') }), output), { executeCode: true });
  refuses('parallel keeps changed probe result', doc(chain(initial, parallel(left, agent('other'))), output), ...missing);
});

test('branches retain warning context and file evidence', () => {
  const map = { node: 'map', label: 'each', itemsPath: 'items', as: 'mapped', body: agent('item', 'itemResult') };
  warns('one branch was past a map', doc(chain(route({ a: map, b: agent('other') }), read('absent'))),
    /^STATE_PATH_UNPRODUCED at \/root\/steps\/1:.*"absent"/);
  passes('one branch is unknowable', doc(chain(route({ a: code('dynamic', '() => ({})'), b: agent('other') }), read('absent'))), { executeCode: true });
  const shell = { node: 'call', label: 'build', via: 'shell', command: 'echo fixture', as: 'built', deadline_s: 1, produces: ['report.pdf'] };
  const artifact = { node: 'artifact', label: 'file', type: 'pdf', path: 'report.pdf' };
  passes('file evidence from one route branch', doc(chain(route({ a: shell, b: agent('other') }), artifact)));
  const loop = { node: 'loop', label: 'loop', maxIters: 2, until: { predicate: 'field_true', path: 'done' },
    body: route({ a: read('later', 'earlier'), b: agent('write', 'later') }) };
  warns('loop prior exists only inside the loop', doc(chain(loop, read('later'))),
    /^STATE_PATH_UNPRODUCED at \/root\/steps\/1:.*"later"/);
});

test('probe and host boundary', async () => {
  const trace = Math.__branchTrace = [];
  const instrumented = code('instrumented', `(() => {
    Math.__branchTrace.push('factory');
    return s => {
      Math.__branchTrace.push(!('sentinel' in s) ? 'empty' : s.context.references.fixture === 'fixture' ? 'reference' : 'tolerant');
      return { result: {} };
    };
  })()`);
  const workflow = doc(instrumented);
  const reference = { probeContext: { references: { fixture: 'fixture' } } };
  try {
    for (const [name, opts, expected] of [
      ['derived', undefined, ['factory']],
      ['trusted explicit keys', { inputKeys: [] }, ['factory', 'factory', 'empty', 'tolerant']],
      ['trusted references', { inputKeys: [], ...reference }, ['factory', 'factory', 'empty', 'tolerant', 'reference']],
      ['syntax only', { executeCode: false, inputKeys: [], ...reference }, []],
    ]) {
      const result = validateWorkflow(workflow, opts);
      assert.deepEqual(result, { ok: true }, name);
      assert.deepEqual(trace, expected, name);
      capture(name, result, trace.splice(0));
    }
    const child = { node: 'workflow', label: 'child', workflow, input: {}, out: 'Any', as: 'childResult' };
    const validated = checked(doc(child));
    assert.deepEqual(validated, { ok: true });
    assert.deepEqual(trace, []);
    capture('syntax only through a child', validated, trace);
    const fatal = code('reference check', "(s) => { if (s.context?.references?.fixture === 'fixture') throw Error('fixture mismatch'); return {}; }");
    refuses('reference-only throw', doc(fatal), 'CODE_INVALID', '/root', /throws against the real reference data: fixture mismatch/,
      { executeCode: true, ...reference });
    const tolerant = code('conditional', "(s) => { if ('sentinel' in s) throw Error('fixture mismatch'); return {}; }");
    passes('tolerant throw stands down', doc(tolerant), { executeCode: true, ...reference });
    const result = await runWorkflow(workflow, input, {
      onVisit: node => trace.push(`visit:${node.label}`),
      async runCode(node) { trace.push(`host:${node.label}`); return { result: {} }; },
    });
    assert.deepEqual([result.status, trace], ['complete', ['visit:instrumented', 'host:instrumented']]);
    capture('host-isolated code', result.status, trace);
  } finally {
    delete Math.__branchTrace;
  }
});
