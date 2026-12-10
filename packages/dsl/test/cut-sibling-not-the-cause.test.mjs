// A map or a parallel that stops on a call's failure (a tool that answered with its failure, an EffectFailure) cuts the
// siblings still in flight. A sibling whose effect has not settled when it is cut ends with an EffectOutcomeUnknownError
// ("did not settle before cancelled"): the stop made it, so it is never the failure the structure reports. The tool's own
// words lead, and the cut effects are counted after them as uncertain.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EffectFailure, EffectOutcomeUnknownError, runWorkflow } from '../dist/index.js';

const MISSING = 'pdf_pages: no file inputs/no-such-file.pdf under the documents or the run\'s work directory';
const SCHEMAS = { In: { type: 'object', required: ['documents'], properties: { documents: { type: 'array' } } }, Any: {} };
const pages = (label, path) => ({ node: 'call', label, via: 'tool', tool: 'pdf_pages', args: { path }, out: 'Any', as: label, deadline_s: 120 });

/** An effect adapter: `failing`'s call answers with the tool's failure once every other call is in flight; the others
 *  let go only when the test says (settleCut), as a tool rendering pages in another process takes a while to: a timer
 *  here raced the engine's check for an unsettled effect when the event loop was busy. */
function adapter(isFailing, others) {
  let started = 0;
  let resolveAll;
  const allStarted = new Promise((resolve) => { resolveAll = resolve; });
  const cut = [];
  const runEffect = async (params) => {
    if (isFailing(params)) { await allStarted; throw new EffectFailure(MISSING, null, { code: null }); }
    if (++started === others) resolveAll();
    return new Promise((_, reject) => params.signal.addEventListener('abort', () => cut.push(() => reject(new Error('The operation was aborted'))), { once: true }));
  };
  return { runEffect, settleCut: () => cut.forEach((release) => release()) };
}

/** The structure's failure: the tool's failure first and as its cause, then `uncertain` cut effects. */
function assertToolFailure(failure, uncertain) {
  assert.equal(failure.message, `${MISSING} (${uncertain} sibling effects are uncertain; reconcile each effect before retrying)`);
  assert.ok(failure instanceof AggregateError, String(failure));
  assert.ok(failure.cause instanceof EffectFailure, String(failure.cause));
  assert.equal(failure.errors[0], failure.cause);
  const cut = failure.errors.slice(1);
  assert.equal(cut.length, uncertain);
  assert.ok(cut.every((error) => error instanceof EffectOutcomeUnknownError && error.interruption === 'cancelled'));
}

test('a map of 3 whose second item\'s pdf_pages finds no file while the other two are in flight fails in pdf_pages\' words', async () => {
  const workflow = {
    v: 2, name: 'pages', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Any' },
    root: { node: 'map', label: 'each', itemsPath: 'documents', as: 'results', maxConcurrency: 3, body: pages('call', '{item}') },
  };
  const { runEffect, settleCut } = adapter(({ input }) => input.path === 'inputs/no-such-file.pdf', 2);
  let failure;
  await assert.rejects(runWorkflow(workflow, { documents: ['inputs/a.pdf', 'inputs/no-such-file.pdf', 'inputs/b.pdf'] }, { runEffect }), (error) => { failure = error; return true; });
  settleCut();
  assertToolFailure(failure, 2);
});

test('a parallel whose first branch\'s pdf_pages finds no file while two branches are in flight fails in pdf_pages\' words', async () => {
  const workflow = {
    v: 2, name: 'fan-out', schemas: SCHEMAS, output: { schemaId: 'Any' },
    root: { node: 'parallel', label: 'all', branches: [pages('first', 'inputs/no-such-file.pdf'), pages('second', 'inputs/a.pdf'), pages('third', 'inputs/b.pdf')] },
  };
  const { runEffect, settleCut } = adapter(({ node }) => node.label === 'first', 2);
  let failure;
  await assert.rejects(runWorkflow(workflow, {}, { runEffect }), (error) => { failure = error; return true; });
  settleCut();
  assertToolFailure(failure, 2);
});

test('a parallel whose failing branch cuts a nested parallel of two calls in flight fails in pdf_pages\' words, both cut effects counted', async () => {
  const workflow = {
    v: 2, name: 'nested', schemas: SCHEMAS, output: { schemaId: 'Any' },
    root: { node: 'parallel', label: 'all', branches: [
      pages('first', 'inputs/no-such-file.pdf'),
      { node: 'parallel', label: 'rest', branches: [pages('second', 'inputs/a.pdf'), pages('third', 'inputs/b.pdf')] },
    ] },
  };
  const { runEffect, settleCut } = adapter(({ node }) => node.label === 'first', 2);
  let failure;
  await assert.rejects(runWorkflow(workflow, {}, { runEffect }), (error) => { failure = error; return true; });
  settleCut();
  assert.equal(failure.message, `${MISSING} (2 sibling effects are uncertain; reconcile each effect before retrying)`);
  assert.ok(failure.cause instanceof EffectFailure, String(failure.cause));
  assert.equal(failure.errors[0], failure.cause);
  const cut = failure.errors.slice(1);
  assert.equal(cut.length, 2);
  assert.ok(cut.every((error) => error instanceof EffectOutcomeUnknownError && error.interruption === 'cancelled'));
});
