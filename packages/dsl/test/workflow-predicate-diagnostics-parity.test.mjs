import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import test from 'node:test';
import { runWorkflow, validateWorkflow } from '../dist/index.js';
import { WorkflowInvalidError } from '../dist/workflow.js';

const INPUT = { score: 3, items: [1], choice: 'yes', figure: 'figure.png', record: {} };
const SCHEMAS = {
  Any: { type: 'object' },
  Answer: { type: 'object', properties: { yes: { type: 'boolean', description: 'Is it the fictional record?' } } },
  Result: { type: 'object', properties: { quotes: { type: 'array', items: { type: 'string' } }, page: { type: 'string' }, failed: { type: 'boolean' } } },
};
const doc = root => ({ v: 2, name: 'Predicate fixture', schemas: SCHEMAS, output: { schemaId: 'Any' }, root });
const code = label => ({ node: 'code', label, code: '() => ({})' });
const gate = when => ({ node: 'escalate', label: 'gate', when, kind: 'review', stage: 'check', summary: 'Review the result.' });
const ask = options => ({ predicate: 'ask', instructions: 'Is it ready?', ...options });
const not = of => ({ predicate: 'not', of });
const poll = (until, fail_when) => ({
  node: 'call', label: 'poll', via: 'tool', tool: 'jobs.check', out: 'Result', as: 'result', deadline_s: 1,
  poll: { until, fail_when, interval_s: 0.1, deadline_s: 1 },
});
const byValue = {
  node: 'route', label: 'choose', valuePath: 'choice', as: 'selected',
  branches: { yes: { body: code('yes') }, no: { body: code('no') } },
};
const judged = {
  node: 'route', label: 'triage', state: { value: 'fixture' }, instructions: 'Which branch?',
  branches: { yes: { criteria: 'ready', body: code('yes') }, no: { criteria: 'waiting', body: code('no') } },
};
const judge = { node: 'judge', label: 'judge', state: { record: '{record}' }, out: 'Answer', as: 'review' };
const EFFECT = { quotes: ['A claim missing from the page.'], page: 'Unrelated text.', failed: false };

function capture(name, ...fields) {
  const path = process.env.WORKFLOW_PREDICATE_CAPTURE;
  if (path) appendFileSync(path, JSON.stringify([name, ...fields]) + '\n');
}

function host(calls) {
  return {
    runCode: async node => { calls.push(['code', node.label]); return { branch: node.label }; },
    runEffect: async ({ node, attempt }) => { calls.push(['effect', node.tool, attempt]); return EFFECT; },
    runJudge: async ({ kind, label, questions }) => {
      calls.push(['judge', kind, label, Object.keys(questions)]);
      return { answers: { holds: { type: 'noul', noul: 1 } } };
    },
    runNode: async ({ label }) => { calls.push(['llm', label]); return {}; },
  };
}

function checked(root) {
  return validateWorkflow(doc(root), { executeCode: false, inputKeys: Object.keys(INPUT), reservedNames: 'warn' });
}

function accepted(name, root) {
  const result = checked(root);
  assert.deepEqual(result, { ok: true }, name);
  capture(name, result);
  return result;
}

async function refused(name, root, code, patterns, path = '/root') {
  const result = checked(root);
  assert.equal(result.ok, false, name);
  assert.deepEqual(result.issues.map(issue => [issue.code, issue.path]), patterns.map(() => [code, path]), name);
  patterns.forEach((pattern, i) => assert.match(result.issues[i].message, pattern, name));
  const calls = [];
  let refusal;
  await assert.rejects(runWorkflow(doc(root), INPUT, { ...host(calls), onVisit: () => calls.push(['visit']) }), error => {
    assert.ok(error instanceof WorkflowInvalidError);
    assert.deepEqual(error.issues, result.issues);
    refusal = [error.name, error.message];
    return true;
  });
  assert.deepEqual(calls, [], name);
  capture(name, result, refusal, calls);
}

test('quote paths are compared by segment', async () => {
  const quote = pages => gate({ predicate: 'quote_missing', path: 'record.quotes', pages });
  await refused('quote paths overlap', quote(['record.quotes.text', 'record', 'record.quotes']), 'PREDICATE_INVALID', [
    /pages names "record\.quotes\.text"/, /pages names "record"/, /pages names "record\.quotes"/,
  ]);
  accepted('sibling prefix', quote(['record.quotes2']));
});

test('mechanical and authoring boundaries', async () => {
  const rows = [
    [{ predicate: 'in', path: '', values: [{}] }, [/in needs a path/, /in needs a non-empty values list/]],
    [{ predicate: 'gte', path: '', n: '3' }, [/gte needs a path/, /gte needs a finite number n/]],
    [{ predicate: 'lt', path: 'score', n: '3' }, [/lt needs a finite number n/]],
    [{ predicate: 'field_type', path: 'score', type: 'decimal' }, [/field_type needs a type of/]],
    [{ field_true: { path: 'score' } }, [/names itself in its "predicate" field.*not \{"field_true":/]],
    [not(ask()), [/when\.of: not takes only a mechanical predicate, not "ask"/]],
  ];
  for (const [pred, patterns] of rows) await refused(pred.predicate ?? 'keyed predicate', gate(pred), 'PREDICATE_INVALID', patterns);
  await refused('malformed top-level path', gate({ predicate: 'gte', path: [], n: 1 }),
    'SHAPE_INVALID', [/when\.path must be a string/], '/root/when/path');
  await refused('poll never asks', poll(ask()), 'PREDICATE_INVALID', [/poll\.until: unknown predicate "ask".*never asks/]);
  await refused('malformed poll reads no path', poll({ predicate: 'gte', path: 'absent', n: '3' }),
    'PREDICATE_INVALID', [/poll\.until: gte needs a finite number n/]);
  for (const pred of [
    { predicate: 'in', path: 'score', values: [1, true, 'x'] },
    { predicate: 'gte', path: 'score', n: 1 },
    { predicate: 'lt', path: 'score', n: 4 },
    { predicate: 'field_type', path: 'score', type: 'number' },
  ]) accepted(`valid ${pred.predicate}`, gate(pred));

  Math.__predicateFactory = Math.__predicateProbe = 0;
  try {
    const transform = { ...code('instrumented'), code: '(() => { Math.__predicateFactory++; return () => { Math.__predicateProbe++; return { result: {} }; }; })()' };
    const result = accepted('nonexecuting validation', transform);
    assert.deepEqual([Math.__predicateFactory, Math.__predicateProbe], [0, 0]);
    const trusted = validateWorkflow(doc(transform), { inputKeys: [] });
    assert.deepEqual(trusted, { ok: true });
    assert.ok(Math.__predicateFactory > 0 && Math.__predicateProbe > 0);
    capture('validation probe counts', result, [0, 0], [Math.__predicateFactory, Math.__predicateProbe]);
  } finally {
    delete Math.__predicateFactory;
    delete Math.__predicateProbe;
  }
});

test('inner poll paths still name the call result', async () => {
  const quote = (path, pages) => not(not({ predicate: 'quote_missing', path, pages }));
  await refused('nested poll result paths', poll(quote('lost.quotes', ['lostPage', 'secondPage']), not(not({ predicate: 'field_true', path: 'unknown' }))),
    'STATE_PATH_EXCLUDED', [/poll\.until path "lost\.quotes"/, /poll\.until pages "lostPage"/, /poll\.until pages "secondPage"/, /poll\.fail_when path "unknown"/]);
  const root = poll(quote('quotes', ['page']), { predicate: 'field_true', path: 'failed' });
  accepted('declared poll result paths', root);
  const calls = [];
  const result = await runWorkflow(doc(root), INPUT, host(calls));
  assert.deepEqual([result.status, result.state.result, calls], ['complete', EFFECT, [['effect', 'jobs.check', 1]]]);
  capture('one poll check', result.status, result.state.result, calls);
});

test('the ask floor excludes one half', async () => {
  await refused('ask at one half', gate(ask({ gte: 0.5 })), 'PREDICATE_INVALID', [/ask\.gte must be in \(0\.5, 1\]/]);
  for (const gte of [0.5001, 1]) {
    const root = gate(ask({ gte }));
    accepted(`ask at ${gte}`, root);
    const calls = [];
    const result = await runWorkflow(doc(root), INPUT, host(calls));
    assert.deepEqual([result.status, result.escalation.kind, calls], ['escalated', 'review', [['judge', 'ask', 'gate', ['holds']]]]);
    capture(`ask call at ${gte}`, result.status, result.escalation.kind, calls);
  }
});

test('decision options retain caller and field order', async () => {
  const fields = { provider: 'BAD', model: '', timeoutMs: 120001, images: {} };
  const bad = [/provider must name/, /model must be/, /timeoutMs must be/, /images must be/];
  for (const root of [
    judge, { node: 'pick', label: 'pick', itemsPath: 'items', describe: 'pick {item}', instructions: 'Pick one.', as: 'picked' },
    { node: 'sift', label: 'sift', itemsPath: 'items', out: 'Answer', as: 'kept' }, judged,
  ]) await refused(root.label, { ...root, ...fields }, 'NODE_FIELD_INVALID', bad);
  await refused('ask options', gate(ask(fields)), 'PREDICATE_INVALID',
    bad.map(pattern => new RegExp(`when: ask\\.${pattern.source}`)));
  for (const timeoutMs of [1, 120000]) accepted(`timeout ${timeoutMs}`, { ...judge, timeoutMs, evidence: 'required' });
  for (const timeoutMs of [0, 1.5, 120001]) {
    await refused(`invalid timeout ${timeoutMs}`, { ...judge, timeoutMs }, 'NODE_FIELD_INVALID', [/timeoutMs.*1 to 120000/]);
  }
  await refused('evidence enum', { ...judge, evidence: 'always' }, 'SHAPE_INVALID',
    [/evidence: must be equal to one of the allowed values/], '/root/evidence');
  await refused('decision option on value route', { ...byValue, provider: 'fictional' }, 'NODE_KEY_UNKNOWN', [/provider belongs to a route Jev chooses/]);
  const calls = [];
  const admission = accepted('named provider', { ...judge, provider: 'fictional' });
  let refusal;
  await assert.rejects(runWorkflow(doc({ ...judge, provider: 'fictional' }), INPUT, { ...host(calls), onVisit: () => calls.push(['visit']) }), error => {
    assert.match(error.message, /names the decision provider fictional, and this host names no decision providers/);
    refusal = [error.name, error.message];
    return true;
  });
  assert.deepEqual(calls, []);
  capture('host capability refusal', admission, refusal, calls);

  const result = await runWorkflow(doc(byValue), INPUT, host(calls));
  assert.deepEqual([result.status, result.state.selected.taken, calls], ['complete', 'yes', [['code', 'yes']]]);
  capture('value route call', accepted('route by value', byValue), result.status, result.state.selected, calls);
});

test("image tokens follow the caller's text inputs", async () => {
  const images = { '<state>': '{figure}', '<question>': '{figure}', '<criterion>': '{figure}' };
  const explicit = { images, state: { card: '<state>' }, instructions: 'Check <question>.', criteria: { true: '<criterion>' } };
  accepted('implicit ask state', gate(ask({ images })));
  accepted('explicit ask texts', gate(ask(explicit)));
  await refused('unused images in authored order', gate(ask({ ...explicit, images: { ...images, '<extraB>': 'b.png', '<extraA>': 'a.png' } })),
    'PREDICATE_INVALID', [/ask\.images token "<extraB>"/, /ask\.images token "<extraA>"/]);
  accepted('image in route criteria', { ...judged, images: { '<figure>': '{figure}' }, branches: {
    ...judged.branches, yes: { ...judged.branches.yes, criteria: 'Check <figure>.' },
  } });
});
