// A map or a parallel that stops on one failure while a sibling's effect is still in flight fails with an AggregateError
// of the failure and each sibling effect whose outcome is unknown (its `cause` the failure): recovery and reconcile read
// those. Its message leads with the failure's own words, then counts the uncertain sibling effects, so a run that failed
// on a provider's 401 says the 401 however many items ran beside it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DecisionProviderError, EffectOutcomeUnknownError, judgeFromProvider, runWorkflow } from '../dist/index.js';

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const SCHEMAS = {
  In: { type: 'object', required: ['documents'], properties: { documents: { type: 'array' } } },
  Any: { type: 'object' },
  Verdict: { type: 'object', required: ['valid'], properties: { valid: { type: 'boolean', description: 'Is the document a whole invoice?' } } },
};
const UNAUTHORIZED = 'Jev returned HTTP 401.';

/** A provider that answers each request with Jev's 401, as a key it does not take is answered. */
const unauthorized = {
  id: 'jev', needs: [], capabilities: { types: ['noul'], inputs: ['text', 'json'], evidence: 'none', probability: 'model', grounding: false, replay: 'never', maxQuestions: null, maxStateBytes: null },
  decide: async () => { throw new DecisionProviderError('auth', UNAUTHORIZED, { attempts: 1 }); },
};

test('a map of 4 whose decisions fail with a 401 while one sibling effect is in flight fails in the 401\'s words, its errors and cause kept', async () => {
  const workflow = {
    v: 2, name: 'invoices', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Any' },
    root: { node: 'map', label: 'each', itemsPath: 'documents', as: 'verdicts', resultPath: 'verdict', maxConcurrency: 4, body: { node: 'chain', steps: [
      { node: 'call', label: 'pages', via: 'tool', tool: 'pdf_pages', args: { path: '{item}' }, out: 'Any', as: 'pages', deadline_s: 120 },
      { node: 'judge', label: 'check', state: { text: '{pages.text}' }, out: 'Verdict', as: 'verdict' },
    ] } },
  };
  // The last document's pages are still being read when the others' decisions come back 401.
  const pending = deferred();
  const runEffect = async ({ input }) => (input.path === 'invoice-4.pdf' ? pending.promise : { text: `the text of ${input.path}` });
  let failure;
  await assert.rejects(
    runWorkflow(workflow, { documents: ['invoice-1.pdf', 'invoice-2.pdf', 'invoice-3.pdf', 'invoice-4.pdf'] }, { runJudge: judgeFromProvider(unauthorized), runEffect }),
    (error) => { failure = error; return true; },
  );
  assert.equal(failure.message, `${UNAUTHORIZED} (1 sibling effect is uncertain; reconcile each effect before retrying)`);
  // Its shape is as it was: the 401 first and as its cause, then the uncertain effect, whose settlement still arrives.
  assert.ok(failure instanceof AggregateError);
  assert.ok(failure.cause instanceof DecisionProviderError && failure.cause.code === 'auth', String(failure.cause));
  assert.equal(failure.errors[0], failure.cause);
  const unknown = failure.errors.slice(1);
  assert.equal(unknown.length, 1);
  assert.ok(unknown[0] instanceof EffectOutcomeUnknownError);
  assert.equal(unknown[0].interruption, 'cancelled');
  pending.resolve({ text: 'late' });
  assert.deepEqual(await unknown[0].settlement, { status: 'fulfilled', value: { text: 'late' } });
});

test('a parallel that fails while two sibling effects are in flight counts both after the failure\'s words', async () => {
  const call = (label) => ({ node: 'call', label, via: 'tool', tool: 'fetch', args: {}, out: 'Any', as: label, deadline_s: 120 });
  const workflow = {
    v: 2, name: 'fan-out', schemas: SCHEMAS, output: { schemaId: 'Any' },
    root: { node: 'parallel', label: 'all', branches: [call('first'), call('second'), call('third')] },
  };
  const pending = deferred(), both = deferred();
  let started = 0;
  const runEffect = async ({ node }) => {
    if (node.label === 'first') { await both.promise; throw new Error('the first branch failed'); }
    if (++started === 2) both.resolve();
    return pending.promise;
  };
  let failure;
  await assert.rejects(runWorkflow(workflow, {}, { runEffect }), (error) => { failure = error; return true; });
  assert.equal(failure.message, 'the first branch failed (2 sibling effects are uncertain; reconcile each effect before retrying)');
  assert.ok(failure instanceof AggregateError);
  assert.equal(failure.cause.message, 'the first branch failed');
  assert.equal(failure.errors.filter((error) => error instanceof EffectOutcomeUnknownError).length, 2);
  pending.resolve({});
});

test('a map failing so inside a parallel with an effect of its own in flight says the 401 once and counts both uncertain effects', async () => {
  const started = deferred(), mapPending = deferred(), ownPending = deferred();
  const workflow = {
    v: 2, name: 'nested', schemas: SCHEMAS, output: { schemaId: 'Any' },
    root: { node: 'parallel', label: 'all', branches: [
      { node: 'map', label: 'each', itemsPath: 'documents', as: 'verdicts', resultPath: 'verdict', maxConcurrency: 2, body: { node: 'chain', steps: [
        { node: 'call', label: 'pages', via: 'tool', tool: 'pdf_pages', args: { path: '{item}' }, out: 'Any', as: 'pages', deadline_s: 120 },
        { node: 'judge', label: 'check', state: { text: '{pages.text}' }, out: 'Verdict', as: 'verdict' },
      ] } },
      { node: 'call', label: 'notify', via: 'tool', tool: 'notify', args: {}, out: 'Any', as: 'notified', deadline_s: 120 },
    ] },
  };
  const runEffect = async ({ node, input }) => {
    if (node.label === 'notify') { started.resolve(); return ownPending.promise; }
    return input.path === 'invoice-2.pdf' ? mapPending.promise : { text: `the text of ${input.path}` };
  };
  // The decision comes back 401 once the parallel's own effect is in flight.
  const provider = { ...unauthorized, decide: async (request) => { await started.promise; return unauthorized.decide(request); } };
  let failure;
  await assert.rejects(runWorkflow(workflow, { documents: ['invoice-1.pdf', 'invoice-2.pdf'] }, { runJudge: judgeFromProvider(provider), runEffect }), (error) => { failure = error; return true; });
  assert.equal(failure.message, `${UNAUTHORIZED} (2 sibling effects are uncertain; reconcile each effect before retrying)`);
  // The map's AggregateError is the parallel's first error and cause, as it was; the parallel's own effect follows it.
  assert.ok(failure.cause instanceof AggregateError);
  assert.equal(failure.errors[0], failure.cause);
  assert.equal(failure.cause.cause.code, 'auth');
  assert.equal(failure.errors.filter((error) => error instanceof EffectOutcomeUnknownError).length, 1);
  mapPending.resolve({ text: 'late' }); ownPending.resolve({});
});
