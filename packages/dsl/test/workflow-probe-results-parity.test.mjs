import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import test from 'node:test';
import { runWorkflow, validateWorkflow } from '../dist/index.js';
import { WorkflowInvalidError } from '../dist/workflow.js';

const input = { items: [1] };
const schemas = {
  In: { type: 'object', properties: { items: { type: 'array' } } },
  Any: { type: 'object' },
  Sample: { type: 'object', properties: { nested: { type: 'object', properties: { left: { type: 'boolean' } } } } },
  Result: { type: 'object', required: ['left', 'right', 'tail'], properties: {
    left: { type: 'boolean' }, right: { type: 'boolean' }, tail: { type: 'boolean' },
  } },
};
const code = (label, source) => ({ node: 'code', label, code: source });
const escalate = path => ({ node: 'escalate', label: 'check', when: { predicate: 'field_true', path }, kind: 'review', stage: 'check', summary: 'Review this result.' });
const doc = (steps, output = { schemaId: 'Any' }) => ({
  v: 2, name: 'Observation fixture', schemas, input: { schemaId: 'In' }, output, root: { node: 'chain', steps },
});
const variants = (first, second) => `s => 'tolerant' in s ? (${second}) : (${first})`;
const contract = { inputKeys: ['items'] };
const output = path => ({ schemaId: 'Result', path });
const examine = (first, second) => doc([code('observe', variants(first, second)), escalate('gate.nested.flag')]);
const assemble = (first, second) => doc([code('observe', variants(first, second))], output('bundle.result'));

function capture(name, ...fields) {
  const path = process.env.WORKFLOW_PROBE_RESULTS_CAPTURE;
  if (path) appendFileSync(path, JSON.stringify([name, ...fields]) + '\n');
}

function accepted(name, workflow, opts = contract) {
  const result = validateWorkflow(workflow, opts);
  assert.deepEqual(result, { ok: true }, name);
  capture(name, result);
}

function issues(name, workflow, expected, opts = contract) {
  const result = validateWorkflow(workflow, opts);
  assert.equal(result.ok, false, name);
  assert.deepEqual(result.issues.map(({ code, path }) => [code, path]), expected.map(([code, path]) => [code, path]), name);
  for (const [i, [, , message]] of expected.entries()) assert.match(result.issues[i].message, message, name);
  capture(name, result);
  return result;
}

const predicateIssue = pattern => [['STATE_PATH_EXCLUDED', '/root/steps/1', pattern]];
const outputIssue = pattern => [['STATE_PATH_EXCLUDED', '', pattern]];

test('predicate path accepts one hit and reports the last miss', () => {
  const first = '{ gate: { nested: { first: true } } }';
  const last = '{ gate: { nested: { second: true, later: true } } }';
  const hit = '{ gate: { nested: { flag: false } } }';
  issues('last predicate miss', examine(first, last), predicateIssue(/"gate\.nested\.flag".*\(its shape has: second, later\)/));
  accepted('later predicate hit', examine(first, hit));
  accepted('earlier predicate hit', examine(hit, last));
  issues('undefined is a concrete predicate miss', examine(first, '{ gate: { nested: undefined } }'),
    predicateIssue(/\(its shape has: undefined\)/));
});

test('predicate uncertainty stops the whole check', () => {
  const miss = '{ gate: { nested: { known: true } } }';
  for (const [name, uncertain] of [
    ['function', '{ gate: { nested: () => ({}) } }'],
    ['empty marker', '{ gate: { nested: { "": true } } }'],
    ['undefined marker', '{ gate: { nested: { "undefined": true } } }'],
  ]) {
    accepted(`${name} before a predicate miss`, examine(uncertain, miss));
    accepted(`${name} after a predicate miss`, examine(miss, uncertain));
  }
});

test('output uncertainty skips one observation', () => {
  const incomplete = '{ bundle: { result: { left: true } } }';
  for (const [name, uncertain] of [
    ['missing intermediate', '{ bundle: {} }'],
    ['non-record intermediate', '{ bundle: null }'],
    ['empty marker on the path', '{ bundle: { "": 1 } }'],
    ['undefined marker on the path', '{ bundle: { "undefined": 1 } }'],
    ['empty marker at the target', '{ bundle: { result: { "": 1 } } }'],
    ['undefined marker at the target', '{ bundle: { result: { "undefined": 1 } } }'],
  ]) {
    issues(name, assemble(uncertain, incomplete), outputIssue(/never emits required field\(s\) right, tail/));
    accepted(`${name} alone is indeterminate`, assemble(uncertain, uncertain));
  }
});

test('output retains the first shortest list and any complete shape wins', () => {
  const left = '{ bundle: { result: { left: true } } }';
  const right = '{ bundle: { result: { right: true } } }';
  const narrow = '{ bundle: { result: { right: true, tail: true } } }';
  const complete = '{ bundle: { result: { left: true, right: true, tail: true } } }';
  issues('first tied output list', assemble(left, right), outputIssue(/required field\(s\) right, tail/));
  issues('shorter output list', assemble(left, narrow), outputIssue(/required field\(s\) left of schema/));
  accepted('later complete output shape', assemble(left, complete));
});

test('spread and diagnostic severity stay at the callers', async () => {
  const builds = [code('spread', 's => ({ tainted: { ...s.record, left: true } })'), code('clean', '() => ({ clean: { left: true } })')];
  accepted('spread-tainted head stands down', doc(builds, output('tainted')));
  issues('unrelated head stays checked', doc(builds, output('clean')), outputIssue(/required field\(s\) right, tail/));

  const map = { node: 'map', label: 'each', itemsPath: 'items', as: 'mapped', body: {
    node: 'agent', label: 'item', instructions: 'Describe the item.', out: 'Any', as: 'description',
  } };
  const call = { node: 'call', label: 'sample', via: 'tool', tool: 'fixture.sample', as: 'sample', out: 'Sample', deadline_s: 1 };
  const gate = escalate('sample.nested.lost');
  const selection = output('sample.nested');
  const warningDoc = doc([map, call, gate], selection);
  const derived = validateWorkflow(warningDoc, { executeCode: false });
  assert.equal(derived.ok, true);
  assert.match(derived.warnings[0], /^STATE_PATH_EXCLUDED at \/root\/steps\/2:.*"sample\.nested\.lost"/);
  assert.match(derived.warnings[1], /^STATE_PATH_EXCLUDED: output:.*right, tail/);
  assert.equal(derived.warnings.length, 2);
  capture('derived schema observations warn', derived);

  const report = { node: 'report', label: 'write', instructions: 'Report the record.' };
  const bad = doc([map, call, gate, report, code('end', '() => ({})')], selection);
  const scriptFree = { ...contract, executeCode: false };
  const validation = issues('explicit observations refuse after a collection', bad, [
    ['STATE_PATH_EXCLUDED', '/root/steps/2', /predicate path "sample\.nested\.lost"/],
    ['STRUCTURE_INVALID', '/root', /must be the LAST step/],
    ['STATE_PATH_EXCLUDED', '', /required field\(s\) right, tail/],
  ], scriptFree);

  const calls = [];
  const host = {
    onVisit: node => calls.push(['visit', node.node, node.label ?? null]),
    async runCode(node) { calls.push(['code', node.label]); return {}; },
    async runEffect({ node }) { calls.push(['effect', node.tool]); return { nested: { left: false } }; },
    async runNode({ label }) { calls.push(['llm', label]); return {}; },
  };
  let refusal;
  const [predicateError, , outputError] = validation.issues;
  // Without the rendering refusal, the first admission pass warns and the explicit-key pass refuses.
  await assert.rejects(runWorkflow(warningDoc, input, host), error => {
    assert.ok(error instanceof WorkflowInvalidError);
    assert.deepEqual(error.issues, [predicateError, outputError]);
    refusal = [error.name, error.message];
    return true;
  });
  assert.deepEqual(calls, []);
  capture('schema-observed typed refusal', refusal, calls);
  const valid = doc([call, escalate('sample.nested.left'), code('end', '() => ({})')]);
  const result = await runWorkflow(valid, input, host);
  assert.equal(result.status, 'complete');
  assert.deepEqual(calls, [
    ['visit', 'chain', null], ['visit', 'call', 'sample'], ['effect', 'fixture.sample'],
    ['visit', 'escalate', 'check'], ['visit', 'code', 'end'], ['code', 'end'],
  ]);
  capture('schema-observed host order', result.status, calls);
});

test('property access order for both readers', () => {
  const trace = Math.__probeResultReads = [];
  const logRead = `(name, target) => new Proxy(target, {
    get(t, k) { Math.__probeResultReads.push([name, 'get', k]); return Reflect.get(t, k); },
    has(t, k) { Math.__probeResultReads.push([name, 'has', k]); return Reflect.has(t, k); },
    getOwnPropertyDescriptor(t, k) { Math.__probeResultReads.push([name, 'descriptor', k]); return Reflect.getOwnPropertyDescriptor(t, k); },
  })`;
  const source = `() => {
    const wrap = ${logRead};
    return {
      gate: wrap('gate', { nested: wrap('gate.nested', { flag: true }) }),
      bundle: wrap('bundle', { result: wrap('bundle.result', { left: true, right: true, tail: true }) }),
    };
  }`;
  const markers = name => [[name, 'descriptor', ''], [name, 'descriptor', 'undefined']];
  const hop = (name, key) => [...markers(name), [name, 'has', key], [name, 'get', key]];
  try {
    const result = validateWorkflow(doc([code('trace', source), escalate('gate.nested.flag')], output('bundle.result')), contract);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(trace, [
      ...hop('gate', 'nested'), ...hop('gate.nested', 'flag'),
      ...hop('bundle', 'result'), ...markers('bundle.result'),
      ['bundle.result', 'has', 'left'], ['bundle.result', 'has', 'right'], ['bundle.result', 'has', 'tail'],
    ]);
    capture('property access order', result, trace);
  } finally {
    delete Math.__probeResultReads;
  }
});
