import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import test from 'node:test';
import { runWorkflow, validateWorkflow } from '../dist/index.js';
import { WorkflowInvalidError } from '../dist/workflow.js';

const closed = properties => ({ type: 'object', properties, additionalProperties: false });
const value = { type: 'string' };
const row = closed({ value });
const schemas = {
  In: { type: 'object', properties: {
    mode: value, group: closed({ rows: { type: 'array', items: row } }),
    state: closed({ foo: row }), foo: closed({ old: value }),
  } },
  Any: { type: 'object' }, Verdict: closed({ detail: closed({ good: { type: 'boolean' } }) }),
  Question: { type: 'object', properties: { yes: { type: 'boolean', description: 'Is the fictional record ready?' } } },
};
const input = { mode: 'a', group: { rows: [{ value: 'row' }] }, foo: { old: 'alias' } };
const keyed = { executeCode: false, inputKeys: Object.keys(input), reservedNames: 'warn' };
const chain = (...steps) => ({ node: 'chain', steps });
const doc = (root, extra = {}) => ({ v: 2, name: 'State reader fixture', schemas, input: { schemaId: 'In' }, output: { schemaId: 'Any' }, root, ...extra });
const read = (text, label = 'read') => ({ node: 'call', label, via: 'tool', tool: 'fixture.read', args: { text }, out: 'Any', as: label, deadline_s: 1 });
const produce = (label, as = label, out = 'Any') => ({ node: 'agent', label, instructions: 'Describe the record.', out, as });
const gate = when => ({ node: 'escalate', label: 'gate', when, kind: 'review', stage: 'check', summary: 'Review the record.' });
const route = branches => ({ node: 'route', label: 'choose', valuePath: 'mode',
  branches: Object.fromEntries(Object.entries(branches).map(([key, body]) => [key, { body }])),
});

function capture(name, ...fields) {
  const path = process.env.WORKFLOW_STATE_READS_CAPTURE;
  if (path) appendFileSync(path, JSON.stringify([name, ...fields]) + '\n');
}

function admitted(name, workflow, opts = keyed) {
  const result = validateWorkflow(workflow, opts);
  assert.deepEqual(result, { ok: true }, name);
  capture(name, result);
}

function refused(name, workflow, expected, opts = keyed) {
  const result = validateWorkflow(workflow, opts);
  assert.equal(result.ok, false, name);
  assert.deepEqual(result.issues.map(({ code, path }) => [code, path]), expected.map(([code, path]) => [code, path]), name);
  for (const [i, [, , words]] of expected.entries()) assert.match(result.issues[i].message, words, name);
  capture(name, result);
  return result;
}

function warns(name, workflow, expected, opts = keyed) {
  const result = validateWorkflow(workflow, opts);
  assert.equal(result.ok, true, name);
  assert.equal(result.warnings?.length, expected.length, name);
  expected.forEach((words, i) => assert.match(result.warnings[i], words, name));
  capture(name, result);
}

const exclusion = (path, words) => [['STATE_PATH_EXCLUDED', path, words]];
const missing = (path, words) => [['STATE_PATH_UNPRODUCED', path, words]];

test('closed versus uncertain paths', () => {
  const workflow = (shape, path) => doc(chain(produce('source', 'record', 'Source'), read(`{${path}}`)), {
    schemas: { ...schemas, Source: shape },
  });
  for (const path of ['record.rows.0.absent', 'record.rows.0.toString', 'record.absent']) {
    refused(path, workflow(closed({ rows: { type: 'array', items: row } }), path),
      exclusion('/root/steps/1', /excluded by the upstream schema at "record"/));
  }
  admitted('homogeneous index with declared property', workflow(closed({ rows: { type: 'array', items: row } }), 'record.rows.0.value'));
  for (const [name, shape, path] of [
    ['open object', { type: 'object' }, 'record.value'],
    ['patterned object', { type: 'object', additionalProperties: false, patternProperties: { '^v': value } }, 'record.value'],
    ['union', { anyOf: [row, closed({ other: value })] }, 'record.absent'],
    ['tuple', closed({ rows: { type: 'array', prefixItems: [row], items: closed({ other: value }) } }), 'record.rows.0.value'],
  ]) admitted(name, workflow(shape, path));
});

test('map types feed downstream reads', () => {
  const judge = { ...produce('judge', 'verdict', 'Verdict'), state: { item: '{item.value}' } };
  const map = { node: 'map', label: 'each', itemsPath: 'group.rows', as: 'mapped', body: judge, resultPath: 'verdict.detail' };
  admitted('declared map item and result properties', doc(chain(map, read('{mapped.0.good}'))));
  warns('typed map result property', doc(chain(map, read('{mapped.0.absent}'))),
    [/^STATE_PATH_EXCLUDED at \/root\/steps\/1: .*mapped\.0\.absent/]);
  warns('typed map item property', doc({ ...map, body: { ...judge, state: { item: '{item.absent}' } } }),
    [/^STATE_PATH_EXCLUDED at \/root\/body: .*item\.absent/]);
  refused('absent intermediate items property', doc({ ...map, itemsPath: 'group.absent' }),
    exclusion('/root', /group\.absent.*excluded/));
});

test('interpolation uses the current state lookup rules', async () => {
  const cases = [
    ['literal state wins', { ...input, state: { foo: { value: 'literal' } } }, '{state.foo.value}', 'literal'],
    ['alias without literal state', input, '{state.foo.old}', 'alias'],
    ['optional absent path', input, '{missing?}', null],
  ];
  for (const [name, seeded, source, expected] of cases) {
    const workflow = doc(read(source));
    admitted(name, workflow, { executeCode: false, input: seeded });
    const calls = [];
    const result = await runWorkflow(workflow, seeded, {
      onVisit: node => calls.push(['visit', node.label]),
      async runEffect({ input: args }) { calls.push(['effect', args.text]); return { value: args.text }; },
    });
    assert.deepEqual([result.status, result.state.read, calls], ['complete', { value: expected }, [['visit', 'read'], ['effect', expected]]]);
    capture(`run ${name}`, result.status, result.state.read, calls);
  }
  const absent = doc(read('{missing}'));
  refused('absent explicit key', absent, missing('/root', /interpolates \{missing\}/));
  warns('absent derived key', absent, [/^STATE_PATH_UNPRODUCED at \/root: .*interpolates \{missing\}/], { executeCode: false });
});

test('predicate reads respect loop and quote scope', () => {
  const until = { predicate: 'field_true', path: 'draft.detail.good' };
  admitted('loop until sees a body producer', doc({ node: 'loop', label: 'again', maxIters: 2, until, body: produce('draft', 'draft', 'Verdict') }));
  const quote = { predicate: 'quote_missing', path: 'quotes.text', pages: ['pageA.text', 'pageB'] };
  refused('missing quote pages before the quote path', doc(gate({ predicate: 'not', of: { predicate: 'not', of: quote } })), [
    ['STATE_PATH_UNPRODUCED', '/root', /when\.pages reads "pageA\.text"/],
    ['STATE_PATH_UNPRODUCED', '/root', /when\.pages reads "pageB"/],
    ['STATE_PATH_UNPRODUCED', '/root', /when reads "quotes\.text"/],
  ]);
  refused('no_new_items uses key', doc(gate({ predicate: 'no_new_items', key: 'queue' })), missing('/root', /when reads "queue"/));
});

test('readers see branch updates and preserve warning severity', async () => {
  const writer = produce('produce', 'page');
  const flow = doc(route({ a: chain(writer, read('{page}', 'readA')), 'b/~': read('{page}', 'readB') }));
  const result = refused('two reads across a route restore', flow, missing('/root/branches/b~1~0/body', /\(readB\): interpolates \{page\}/));
  const calls = [];
  const visit = label => () => calls.push(label);
  let refusal;
  await assert.rejects(runWorkflow(flow, input, { onVisit: visit('visit'), runNode: visit('llm'), runEffect: visit('effect') }), error => {
    assert.ok(error instanceof WorkflowInvalidError);
    assert.deepEqual(error.issues, result.issues);
    refusal = [error.name, error.message];
    return true;
  });
  assert.deepEqual(calls, []);
  capture('route restore refuses before host visits', refusal, calls);
  admitted('read after parallel merge', doc(chain({ node: 'parallel', label: 'both', branches: [writer, produce('other')] }, read('{page}'))));
  const map = { node: 'map', label: 'each', itemsPath: 'group.rows', as: 'mapped', body: produce('one') };
  warns('absent key past a map is a warning', doc(chain(map, read('{missing}'))),
    [/^STATE_PATH_UNPRODUCED at \/root\/steps\/1: .*interpolates \{missing\}/]);
  const workflow = doc({ ...produce('requires'), requires: [''] });
  delete workflow.input;
  refused('blank requires with reachability disabled', workflow, [['NODE_FIELD_INVALID', '/root', /requires must be non-empty state paths/]], { executeCode: false });
});

test('state references before unused image questions', () => {
  const judge = { node: 'judge', label: 'judge', state: { topic: '{mode}' }, out: 'Question', as: 'answer',
    images: { '<unused>': '{missing.file}' },
  };
  refused('image reference before unused token', doc(judge), [
    ['STATE_PATH_UNPRODUCED', '/root', /interpolates \{missing\.file\}/],
    ['NODE_FIELD_INVALID', '/root', /images token "<unused>" appears in neither/],
  ]);
  admitted('image token in route criteria', doc({
    node: 'route', label: 'judge', instructions: 'Choose a branch.', state: { topic: '{mode}' }, images: { '<figure>': 'figure.png' },
    branches: { a: { criteria: 'Look at <figure>.', body: produce('first') }, b: { criteria: 'Else.', body: produce('second') } },
  }));
});
