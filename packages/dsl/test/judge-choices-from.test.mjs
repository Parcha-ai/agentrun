// A judge's `choicesFrom` takes its questions from workflow state at run time: one state path whose value maps each
// question id to {type, instructions, criteria}, a choice, a boolean or a score. The questions are bound into a schema
// for that one invocation, checked before the judge is asked, and answered and decoded exactly as a static judge's are.
import assert from 'node:assert/strict';
import test from 'node:test';
import { dryRunWorkflow, runWorkflow, validateWorkflow, judgeFromProviders, SystemOneError, WorkflowStateError } from '../dist/index.js';

const INVOICES = { inv_1042: 'March order, 3 chairs, paid by card', inv_1057: 'April order, 1 desk, paid by transfer' };
const LEVELS = ['not urgent', 'this week', 'today'];
const choiceQ = { type: 'choice', instructions: 'Which invoice does the customer want refunded?', criteria: INVOICES };
const boolQ = { type: 'boolean', instructions: 'Does the customer mention a damaged item?', criteria: { true: 'an item arrived damaged', false: 'nothing was damaged' } };
const scoreQ = { type: 'score', instructions: 'How urgent is the refund?', criteria: LEVELS };

const NOTE = 'Please refund the desk from April, it arrived cracked. I need the money back today.';
const SCHEMAS = {
  Any: { type: 'object' },
  Asked: { type: 'object' },
  Slots: { type: 'object', properties: { invoice: { type: 'string' }, damaged: { type: 'boolean', description: 'Is anything damaged?' } } },
  List: { type: 'array' },
  Static: {
    type: 'object', properties: {
      invoice: { type: 'string', enum: Object.keys(INVOICES), description: choiceQ.instructions, criteria: INVOICES },
      damaged: { type: 'boolean', description: boolQ.instructions, criteria: boolQ.criteria },
      urgency: { type: 'integer', description: scoreQ.instructions, criteria: LEVELS, minimum: 0, maximum: 2 },
    },
  },
};
const judge = (extra = {}) => ({ node: 'judge', label: 'pickRefund', state: { note: '{note}' }, out: 'Asked', as: 'picked', choicesFrom: '{plan.questions}', ...extra });
const flow = (root, schemas = {}) => ({ v: 2, name: 'refund-desk', schemas: { ...SCHEMAS, ...schemas }, output: { schemaId: 'Any', path: 'picked' }, root });
const input = (questions) => ({ note: NOTE, plan: { questions } });

const choiceAnswer = (choice, options = Object.keys(INVOICES)) => ({ type: 'choice', choice, probabilities: Object.fromEntries(options.map((o) => [o, o === choice ? 0.9 : 0.1 / (options.length - 1)])), confidence: 0.8 });
const ANSWERS = {
  invoice: choiceAnswer('inv_1057'),
  damaged: { type: 'noul', noul: 0.85 },
  urgency: { type: 'score', score: 1.8, legend: { 0: 'not urgent', 1: 'this week', 2: 'today' }, probabilities: { 0: 0, 1: 0.2, 2: 0.8 }, confidence: 0.7 },
};
/** A judge that records each request and answers the questions it was asked from `answers`. */
const judgeWith = (answers = ANSWERS) => {
  const asked = [];
  return { asked, runJudge: async (request) => { asked.push(request); return { answers: Object.fromEntries(Object.keys(request.questions).map((id) => [id, answers[id]])) }; } };
};
const codesOf = (checked) => (checked.ok ? [] : checked.issues.map((issue) => issue.code));

test('a choice, a boolean and a score from state are asked and decoded as the same questions declared statically are', async () => {
  const dynamic = judgeWith();
  const result = await runWorkflow(flow(judge()), input({ invoice: choiceQ, damaged: boolQ, urgency: scoreQ }), { runJudge: dynamic.runJudge });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.output, { invoice: 'inv_1057', damaged: true, urgency: 2 });
  assert.equal(dynamic.asked.length, 1);
  assert.deepEqual({ ...dynamic.asked[0].questions }, {
    invoice: { type: 'choice', instructions: choiceQ.instructions, criteria: INVOICES },
    damaged: { type: 'noul', instructions: boolQ.instructions, criteria: boolQ.criteria },
    urgency: { type: 'score', instructions: scoreQ.instructions, criteria: LEVELS },
  });
  assert.deepEqual(dynamic.asked[0].state, { note: NOTE });

  const fixed = judgeWith();
  const control = await runWorkflow(flow({ node: 'judge', label: 'pickRefund', state: { note: '{note}' }, out: 'Static', as: 'picked' }), { note: NOTE }, { runJudge: fixed.runJudge });
  assert.equal(control.status, 'complete');
  assert.deepEqual(JSON.parse(JSON.stringify(dynamic.asked[0].questions)), JSON.parse(JSON.stringify(fixed.asked[0].questions)), 'the runtime questions are the static ones');
  assert.deepEqual(result.output, control.output);
  assert.deepEqual(result.state['picked$answers'], control.state['picked$answers']);
});

test('the validator takes a judge with choicesFrom and an object out schema with no question properties', () => {
  const checked = validateWorkflow(flow(judge()), { inputKeys: ['note', 'plan'] });
  assert.equal(checked.ok, true, JSON.stringify(checked.errors ?? []));
});

test('without choicesFrom, the same out schema is still refused as a question schema', () => {
  const checked = validateWorkflow(flow({ node: 'judge', label: 'pickRefund', state: { note: '{note}' }, out: 'Asked', as: 'picked' }));
  assert.equal(checked.ok, false);
  assert.deepEqual(codesOf(checked), ['SCHEMA_INVALID']);
});

test('choicesFrom must be exactly one interpolation of a state path', () => {
  for (const bad of ['plan.questions', '', '{plan.questions} ', 'Pick {plan.questions}', '{plan.questions?}', '{plan}{questions}', '{plan questions}', '{}']) {
    const checked = validateWorkflow(flow(judge({ choicesFrom: bad })));
    assert.equal(checked.ok, false, `${JSON.stringify(bad)} is refused`);
    assert.deepEqual(codesOf(checked), ['NODE_FIELD_INVALID'], `${JSON.stringify(bad)}: ${JSON.stringify(checked.errors)}`);
    assert.match(checked.errors[0], /choicesFrom/);
  }
  assert.equal(validateWorkflow(flow(judge({ choicesFrom: 42 }))).ok, false, 'a number is refused');
});

test('choicesFrom reads a state path some input key or earlier node produces', () => {
  const checked = validateWorkflow(flow(judge({ choicesFrom: '{draft.questions}' })), { inputKeys: ['note', 'plan'] });
  assert.equal(checked.ok, false);
  assert.deepEqual(codesOf(checked), ['STATE_PATH_UNPRODUCED']);
});

test('with choicesFrom, out must name a declared object schema', () => {
  for (const out of ['Nowhere', 'List', undefined]) {
    const checked = validateWorkflow(flow(judge({ out })));
    assert.equal(checked.ok, false, `out ${out} is refused`);
    assert.ok(codesOf(checked).includes('SCHEMA_UNKNOWN'), `${out}: ${JSON.stringify(checked.issues)}`);
  }
});

test('a declared property that is a full question is still checked as one', () => {
  const broken = { type: 'object', properties: { invoice: { type: 'string' }, damaged: { type: 'boolean' } } };
  const checked = validateWorkflow(flow(judge({ out: 'Broken' }), { Broken: broken }));
  assert.equal(checked.ok, false);
  assert.deepEqual(codesOf(checked), ['SCHEMA_INVALID']);
  assert.match(checked.errors[0], /damaged/);
  assert.equal(validateWorkflow(flow(judge({ out: 'Slots' }))).ok, true);
});

/** Runs the judge on `questions` and expects the invalid_runtime_choice refusal before anything is asked or done. */
async function refused(questions, out = 'Asked', what = JSON.stringify(questions)) {
  const asked = judgeWith();
  let effects = 0;
  const root = { node: 'chain', steps: [judge({ out }), { node: 'call', label: 'refund', via: 'tool', tool: 'refunds.issue', args: { invoice: '{picked.invoice}' }, out: 'Any', as: 'refund', deadline_s: 5 }] };
  const failure = await runWorkflow(flow(root), input(questions), { runJudge: asked.runJudge, runEffect: async () => { effects += 1; return {}; } }).then(
    (result) => assert.fail(`${what}: expected a refusal, got ${result.status}`), (error) => error);
  assert.ok(failure instanceof WorkflowStateError, `${what}: ${failure}`);
  assert.equal(failure.reason, 'invalid_runtime_choice', `${what}: ${failure.message}`);
  assert.equal(failure.stage, 'pickRefund');
  assert.equal(asked.asked.length, 0, `${what}: the judge is never asked`);
  assert.equal(effects, 0, `${what}: no effect runs`);
}

test('a map that is not a non-empty object is refused before the judge is asked', async () => {
  for (const bad of [{}, [], [choiceQ], 'invoice', 7, null]) await refused(bad);
});

test('a question id that is not a plain name, or is __proto__, is refused', async () => {
  for (const id of ['not ok', '1st', 'a-b', '', 'café']) await refused({ [id]: choiceQ });
  const proto = JSON.parse(`{"__proto__": ${JSON.stringify(choiceQ)}}`);
  assert.ok(Object.hasOwn(proto, '__proto__'));
  await refused(proto, 'Asked', '__proto__');
});

test('a question that is not exactly {type, instructions, criteria} with a known type is refused', async () => {
  for (const bad of [
    null, 'Which invoice?', { ...choiceQ, extra: 1 }, { type: 'choice', criteria: INVOICES }, { ...choiceQ, instructions: '  ' }, { ...choiceQ, instructions: 3 },
    { ...choiceQ, type: 'noul' }, { ...choiceQ, type: 'bool' }, { ...choiceQ, type: 'text' }, { type: 'boolean', instructions: 'Damaged?' },
  ]) await refused({ invoice: bad });
});

test('a choice needs 2 to 240 non-blank options, each with a string description', async () => {
  const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`inv_${i}`, `invoice ${i}`]));
  for (const criteria of [{}, { inv_1042: 'March' }, many(241), { inv_1042: 'March', '  ': 'blank' }, { inv_1042: 'March', inv_1057: 4 }, { inv_1042: 'March', inv_1057: null }, ['inv_1042', 'inv_1057'], 'inv_1042']) {
    await refused({ invoice: { ...choiceQ, criteria } });
  }
  const asked = judgeWith({ invoice: choiceAnswer('inv_239', Object.keys(many(240))) });
  const result = await runWorkflow(flow(judge()), input({ invoice: { ...choiceQ, criteria: many(240) } }), { runJudge: asked.runJudge });
  assert.equal(result.status, 'complete', '240 options are taken');
  assert.equal(result.output.invoice, 'inv_239');
});

test('a boolean needs exactly true and false descriptions', async () => {
  for (const criteria of [undefined, {}, { true: 'yes' }, { true: 'yes', false: '  ' }, { true: 1, false: 'no' }, { true: 'yes', false: 'no', maybe: 'unsure' }, ['yes', 'no']]) {
    await refused({ damaged: { ...boolQ, criteria } });
  }
});

test('a score needs 2 to 10 non-blank level descriptions', async () => {
  for (const criteria of [[], ['today'], Array.from({ length: 11 }, (_, i) => `level ${i}`), ['today', 2], ['today', ' '], { 0: 'low', 1: 'high' }]) {
    await refused({ urgency: { ...scoreQ, criteria } });
  }
});

test('when out declares properties, the runtime ids must be exactly those', async () => {
  await refused({ invoice: choiceQ }, 'Slots', 'one missing');
  await refused({ invoice: choiceQ, damaged: boolQ, urgency: scoreQ }, 'Slots', 'one extra');
  await refused({ invoice2: choiceQ, damaged: boolQ }, 'Slots', 'one renamed');
  await refused({ invoice: boolQ, damaged: boolQ }, 'Slots', 'a string slot bound to a boolean');
});

test('a declared property that is a full question keeps its declared definition; a bare string property takes the runtime choice', async () => {
  const asked = judgeWith();
  const result = await runWorkflow(flow(judge({ out: 'Slots' })), input({ invoice: choiceQ, damaged: boolQ }), { runJudge: asked.runJudge });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.output, { invoice: 'inv_1057', damaged: true });
  assert.deepEqual({ ...asked.asked[0].questions.damaged }, { type: 'noul', instructions: 'Is anything damaged?' });
  assert.deepEqual({ ...asked.asked[0].questions.invoice }, { type: 'choice', instructions: choiceQ.instructions, criteria: INVOICES });
});

test('an answer outside the runtime options is refused the same way a static out-of-set answer is', async () => {
  const outside = { ...ANSWERS, invoice: { type: 'choice', choice: 'inv_9999', probabilities: { inv_1042: 0.5, inv_1057: 0.5 }, confidence: 0.1 } };
  const staticFailure = await runWorkflow(flow({ node: 'judge', label: 'pickRefund', state: { note: '{note}' }, out: 'Static', as: 'picked' }), { note: NOTE }, { runJudge: judgeWith(outside).runJudge }).then(() => null, (error) => error);
  assert.ok(staticFailure instanceof SystemOneError, String(staticFailure));
  assert.equal(staticFailure.responseReason, 'choice_option');
  const asked = judgeWith(outside);
  const failure = await runWorkflow(flow(judge()), input({ invoice: choiceQ, damaged: boolQ, urgency: scoreQ }), { runJudge: asked.runJudge }).then(() => null, (error) => error);
  assert.equal(asked.asked.length, 1);
  assert.ok(failure instanceof SystemOneError, String(failure));
  assert.equal(failure.responseReason, staticFailure.responseReason);
  assert.equal(failure.message, staticFailure.message);

  const otherKeys = { ...ANSWERS, invoice: choiceAnswer('inv_1057', ['inv_1057', 'inv_2000']) };
  const keyed = await runWorkflow(flow(judge()), input({ invoice: choiceQ, damaged: boolQ, urgency: scoreQ }), { runJudge: judgeWith(otherKeys).runJudge }).then(() => null, (error) => error);
  assert.ok(keyed instanceof SystemOneError, String(keyed));
  assert.equal(keyed.responseReason, 'probability_keys');
});

test('concurrent invocations with different option sets each see only their own, and the workflow is never changed', async () => {
  const doc = flow({ node: 'map', label: 'each', itemsPath: 'cases', maxConcurrency: 4, as: 'results', resultPath: 'picked',
    body: { node: 'judge', label: 'pickRefund', state: { note: '{item.note}' }, out: 'Asked', as: 'picked', choicesFrom: '{item.questions}' } });
  doc.output.path = 'results';
  doc.schemas.Any = { type: 'array' };
  const before = structuredClone(doc);
  const cases = [0, 1, 2, 3].map((i) => ({ note: `case ${i}`, questions: { invoice: { ...choiceQ, criteria: { [`inv_${i}a`]: 'first', [`inv_${i}b`]: 'second', [`inv_${i}c`]: 'third' } } } }));
  let waiting = [];
  const seen = [];
  const runJudge = async (request) => {
    const options = Object.keys(request.questions.invoice.criteria);
    seen.push({ note: request.state.note, options });
    // Every request is in flight before any is answered.
    await new Promise((resolve) => { waiting.push(resolve); if (waiting.length === cases.length) { waiting.forEach((r) => r()); waiting = []; } });
    return { answers: { invoice: choiceAnswer(options[2], options) } };
  };
  const result = await runWorkflow(doc, { cases }, { runJudge });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.output, cases.map((_, i) => ({ invoice: `inv_${i}c` })));
  assert.equal(seen.length, 4);
  for (const { note, options } of seen) {
    const i = Number(note.slice(-1));
    assert.deepEqual(options, [`inv_${i}a`, `inv_${i}b`, `inv_${i}c`], `case ${i} sees its own options`);
  }
  assert.deepEqual(doc, before, 'the workflow document is unchanged');

  // Two runs of one document at once.
  const single = flow(judge());
  const snapshot = structuredClone(single);
  const pending = [];
  const both = await Promise.all(['a', 'b'].map((tag) => runWorkflow(single, input({ invoice: { ...choiceQ, criteria: { [`${tag}_1`]: 'one', [`${tag}_2`]: 'two' } } }), {
    runJudge: async (request) => {
      const options = Object.keys(request.questions.invoice.criteria);
      await new Promise((resolve) => { pending.push(resolve); if (pending.length === 2) pending.forEach((r) => r()); });
      return { answers: { invoice: choiceAnswer(options[0], options) } };
    },
  })));
  assert.deepEqual(both.map((r) => r.output), [{ invoice: 'a_1' }, { invoice: 'b_1' }]);
  assert.deepEqual(single, snapshot);
});

test('the host\'s decision providers are checked against the bound questions before the request is sent', async () => {
  const sent = [];
  const provider = (over) => ({ id: 'desk', needs: [], capabilities: { types: ['choice'], inputs: ['text', 'json'], evidence: 'none', probability: 'model', grounding: false, replay: 'never', maxQuestions: 8, maxStateBytes: null, ...over },
    decide: async (request) => { sent.push(request); return { answers: { invoice: choiceAnswer('inv_1042') }, model: null, usage: null, cost_usd: 0 }; } });
  const host = (p) => ({ runJudge: judgeFromProviders({ providers: { desk: p }, default: 'desk' }), decisionProviders: { providers: { desk: p }, default: 'desk' } });
  const typed = await runWorkflow(flow(judge()), input({ invoice: choiceQ, damaged: boolQ }), host(provider())).then(() => null, (error) => error);
  assert.match(String(typed?.message), /noul/, 'a boolean the provider does not answer is refused');
  const counted = await runWorkflow(flow(judge()), input({ invoice: choiceQ, other: { ...choiceQ } }), host(provider({ maxQuestions: 1 }))).then(() => null, (error) => error);
  assert.match(String(counted?.message), /2 questions/, 'more questions than one request may hold is refused');
  assert.equal(sent.length, 0);
  const ok = await runWorkflow(flow(judge()), input({ invoice: choiceQ }), host(provider()));
  assert.deepEqual(ok.output, { invoice: 'inv_1042' });
  assert.equal(sent.length, 1);
});

test('the host question limit holds for the bound questions', async () => {
  const asked = judgeWith();
  const failure = await runWorkflow(flow(judge()), input({ invoice: choiceQ, damaged: boolQ, urgency: scoreQ }), { runJudge: asked.runJudge, maxQuestionsPerRequest: 2 }).then(() => null, (error) => error);
  assert.match(String(failure?.message), /3 questions exceed maxQuestionsPerRequest \(2\)/);
  assert.equal(asked.asked.length, 0);
});

test('a dry run whose synthetic values hold no question map ends not run; one given a map passes', async () => {
  const doc = flow(judge());
  doc.input = { schemaId: 'In' };
  doc.schemas.In = { type: 'object', required: ['note', 'plan'], properties: { note: { type: 'string' }, plan: { type: 'object', required: ['questions'], properties: { questions: { type: 'object' } } } } };
  const synthetic = await dryRunWorkflow(doc);
  assert.equal(synthetic.ok, true, JSON.stringify(synthetic));
  assert.equal(synthetic.status, 'not_run');
  assert.match(synthetic.skipped.join(' '), /choicesFrom/);
  const given = await dryRunWorkflow(doc, { input: input({ invoice: choiceQ, damaged: boolQ, urgency: scoreQ }) });
  assert.deepEqual(given, { ok: true, status: 'passed' });
});

test('only a bare {"type": "string"} property, with at most a description, is a slot; a constrained string is refused as a question', () => {
  for (const spec of [{ type: 'string' }, { type: 'string', description: 'The invoice to refund' }]) {
    const checked = validateWorkflow(flow(judge({ out: 'One' }), { One: { type: 'object', properties: { invoice: spec } } }));
    assert.equal(checked.ok, true, `${JSON.stringify(spec)}: ${JSON.stringify(checked.errors ?? [])}`);
  }
  for (const spec of [{ type: 'string', pattern: '^inv_1042$' }, { type: 'string', minLength: 10 }, { type: 'string', const: 'inv_1042' }, { type: 'string', format: 'date' }]) {
    const checked = validateWorkflow(flow(judge({ out: 'One' }), { One: { type: 'object', properties: { invoice: spec } } }));
    assert.equal(checked.ok, false, `${JSON.stringify(spec)} is not a slot`);
    assert.deepEqual(codesOf(checked), ['SCHEMA_INVALID'], JSON.stringify(checked.errors));
    assert.match(checked.errors[0], /invoice/);
  }
});

test('an out schema rule binding cannot keep is refused at validation, never dropped', () => {
  const refusedOut = [
    { type: 'object', maxProperties: 1 },
    { type: 'object', allOf: [{ required: ['invoice'] }] },
    { type: 'object', propertyNames: { pattern: '^inv' } },
    { type: 'object', additionalProperties: { type: 'string' } },
    { type: 'object', additionalProperties: false },
    { type: 'object', required: ['invoice'] },
    { type: 'object', properties: { invoice: { type: 'string' } }, required: ['other'] },
  ];
  for (const out of refusedOut) {
    const checked = validateWorkflow(flow(judge({ out: 'Ruled' }), { Ruled: out }));
    assert.equal(checked.ok, false, `${JSON.stringify(out)} is refused`);
    assert.deepEqual(codesOf(checked), ['SCHEMA_INVALID'], JSON.stringify(checked.errors));
    assert.match(checked.errors[0], /choicesFrom/);
  }
  for (const out of [
    { type: 'object', title: 'Refund pick', description: 'What to refund', additionalProperties: true },
    { type: 'object', properties: { invoice: { type: 'string' } }, required: ['invoice'], additionalProperties: false },
  ]) {
    const checked = validateWorkflow(flow(judge({ out: 'Ruled' }), { Ruled: out }));
    assert.equal(checked.ok, true, `${JSON.stringify(out)}: ${JSON.stringify(checked.errors ?? [])}`);
  }
});

test('a later node may read a runtime id of a judge whose out declares none; with declared properties those ids are its shape', () => {
  const gate = (path) => ({ node: 'escalate', label: 'damagedGate', when: { predicate: 'field_true', path }, kind: 'damaged_item', stage: 'refund', summary: 'The item arrived damaged.' });
  const open = validateWorkflow(flow({ node: 'chain', steps: [judge(), gate('picked.damaged')] }), { inputKeys: ['note', 'plan'] });
  assert.equal(open.ok, true, JSON.stringify(open.errors ?? []));
  const declared = validateWorkflow(flow({ node: 'chain', steps: [judge({ out: 'Slots' }), gate('picked.damaged')] }), { inputKeys: ['note', 'plan'] });
  assert.equal(declared.ok, true, JSON.stringify(declared.errors ?? []));
  const excluded = validateWorkflow(flow({ node: 'chain', steps: [judge({ out: 'Slots' }), gate('picked.urgency')] }, { Slots: { ...SCHEMAS.Slots, additionalProperties: false } }), { inputKeys: ['note', 'plan'] });
  assert.equal(excluded.ok, false, 'an id out does not declare is still refused');
});

test('an image token in a runtime question\'s instructions is checked when the questions are bound', async () => {
  const images = { '<receipt>': '{photo}' };
  const pictured = { ...choiceQ, instructions: 'Which invoice matches the receipt in <receipt>?' };
  const doc = flow(judge({ images }));
  const checked = validateWorkflow(doc, { inputKeys: ['note', 'plan', 'photo'] });
  assert.equal(checked.ok, true, JSON.stringify(checked.errors ?? []));
  const asked = judgeWith();
  const result = await runWorkflow(doc, { ...input({ invoice: pictured }), photo: 'receipts/march.png' }, { runJudge: asked.runJudge });
  assert.equal(result.status, 'complete');
  assert.deepEqual(asked.asked[0].images, { '<receipt>': 'receipts/march.png' });

  const unused = judgeWith();
  const failure = await runWorkflow(doc, { ...input({ invoice: choiceQ }), photo: 'receipts/march.png' }, { runJudge: unused.runJudge }).then(() => null, (error) => error);
  assert.ok(failure instanceof WorkflowStateError, String(failure));
  assert.equal(failure.reason, 'invalid_runtime_choice');
  assert.match(failure.message, /images token "<receipt>" appears in neither the node's state nor its questions/);
  assert.equal(unused.asked.length, 0);
});

test('a dry run given input whose question map is bad fails as the run would', async () => {
  const doc = flow(judge());
  const given = await dryRunWorkflow(doc, { input: input({ invoice: { ...choiceQ, criteria: { inv_1042: 'March' } } }) });
  assert.equal(given.ok, false, JSON.stringify(given));
  assert.equal(given.status, 'failed');
  assert.match(given.problems.join(' '), /a choice takes 2 to 240 options/);
  const pictured = await dryRunWorkflow(flow(judge({ images: { '<receipt>': '{photo}' } })), { input: { ...input({ invoice: choiceQ }), photo: 'receipts/march.png' } });
  assert.equal(pictured.status, 'failed', JSON.stringify(pictured));
  assert.match(pictured.problems.join(' '), /images token "<receipt>"/);
});

test('a dry run whose input map is replaced by a synthetic one before the judge ends not run, not failed', async () => {
  const doc = flow({ node: 'chain', steps: [
    { node: 'extract', label: 'refresh', state: { note: '{note}' }, instructions: 'List the invoices the note could mean, as one choice question.', out: 'Plan', as: 'plan' },
    judge(),
  ] }, { Plan: { type: 'object', required: ['questions'], properties: { questions: { type: 'object' } } } });
  const result = await dryRunWorkflow(doc, { input: input({ invoice: choiceQ }) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'not_run');
  assert.match(result.skipped.join(' '), /choicesFrom/);
});
