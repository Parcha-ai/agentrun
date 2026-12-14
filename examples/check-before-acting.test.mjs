import test from 'node:test';
import assert from 'node:assert/strict';
import { runWorkflow, validateWorkflow } from '../packages/dsl/dist/index.js';
import { workflow, checkInvoice } from './check-before-acting.mjs';
import { scenarios, createScriptedAdapters, invoiceText, faithful } from './check-before-acting-fixtures.mjs';

for (const [name, fixture] of Object.entries(scenarios)) {
  test(`${name}: ${fixture.expect.posted ? 'posts once' : 'stops for review with nothing posted'}`, async () => {
    assert.deepEqual(validateWorkflow(workflow, { input: fixture.input }), { ok: true });
    const { deps, calls, ledger } = createScriptedAdapters(name);
    const result = await runWorkflow(workflow, fixture.input, deps);
    assert.equal(result.status, fixture.expect.status);
    assert.deepEqual(calls.filter(call => call.kind === 'read').map(call => call.tier), fixture.expect.reads);
    if (fixture.expect.posted) {
      assert.equal(ledger.length, 1);
      assert.deepEqual(ledger[0].invoice, faithful, 'Only a reading that passed the check reaches the ledger.');
      assert.deepEqual(result.output, {
        ledger_entry_id: 'LE-1', invoice_number: 'INV-20431', total_cents: 282582,
        read_by: fixture.expect.reads.at(-1),
      });
    } else {
      assert.equal(calls.filter(call => call.kind === 'ledger').length, 0, 'The ledger is never called.');
      assert.equal(result.output, undefined);
      assert.equal(result.escalation.kind, 'invoice_review');
      assert.match(result.escalation.summary, /^Not posted\. /);
    }
  });
}

test('the second reading is told exactly what failed', async () => {
  const { deps, calls } = createScriptedAdapters('misread');
  await runWorkflow(workflow, scenarios.misread.input, deps);
  const reread = calls.find(call => call.tier === 'strong');
  assert.deepEqual(reread.input.problems, [
    'Line 1 (Ergonomic chair): 1 × 312.50 is 312.50, but the reading says 1250.00.',
  ]);
});

test('a second reading that makes the totals agree with invented figures is not posted', async () => {
  const { deps } = createScriptedAdapters('made-to-agree');
  const result = await runWorkflow(workflow, scenarios['made-to-agree'].input, deps);
  assert.equal(result.status, 'escalated');
  assert.match(result.escalation.summary, /subtotal 2228\.00 is not printed/);
  assert.match(result.escalation.summary, /total 2437\.32 is not printed/);
});

test('a ledger 503 is retried with the same idempotency key and posts once', async () => {
  const { deps, calls, ledger } = createScriptedAdapters('clean', { ledgerFailures: 1 });
  const result = await runWorkflow(workflow, scenarios.clean.input, deps);
  assert.equal(result.status, 'complete');
  const attempts = calls.filter(call => call.kind === 'ledger');
  assert.deepEqual(attempts.map(call => call.attempt), [1, 2]);
  assert.equal(attempts[0].idempotencyKey, attempts[1].idempotencyKey);
  assert.equal(ledger.length, 1);
});

test('a reading that breaks the Invoice schema stops before the check', async () => {
  const { deps, calls } = createScriptedAdapters('clean');
  const runNode = deps.runNode;
  deps.runNode = async params => ({ ...(await runNode(params)), total_cents: '2,825.82' });
  await assert.rejects(runWorkflow(workflow, scenarios.clean.input, deps), /submission does not satisfy schema "Invoice"/);
  assert.equal(calls.filter(call => call.kind === 'ledger').length, 0);
});

// The check on its own: plain JavaScript, no workflow, no model.
const input = { invoice_text: invoiceText, policy: { currency: 'USD', approval_limit_cents: 500000, posted_invoice_numbers: [] } };
const check = (invoice, extra = {}) => checkInvoice({ ...input, invoice, ...extra });

test('check: a faithful reading posts', () => {
  assert.deepEqual(check(faithful), {
    attempt: 1, next: 'post', problems: [], blockers: [], summary: 'The reading adds up and is within policy.',
  });
});

test('check: a figure found only inside another number does not count as printed', () => {
  // 4.75 appears on the page only as part of 64.75.
  const reading = { ...faithful, lines: [...faithful.lines.slice(0, 2), { ...faithful.lines[2], quantity: 1, unit_price_cents: 475, amount_cents: 475 }] };
  assert.ok(check(reading).problems.includes('Line 3 (Monitor arm): the amount 4.75 is not printed on the invoice.'));
});

test('check: a reading that does not add up gets one reread, then review', () => {
  const short = { ...faithful, lines: faithful.lines.slice(0, 2) };
  assert.equal(check(short).next, 'reread');
  assert.equal(check(short, { check: { attempt: 1 } }).next, 'review');
});

test('check: policy is judged only on a reading that adds up', () => {
  const overLimit = { policy: { ...input.policy, approval_limit_cents: 100 } };
  assert.equal(check(faithful, overLimit).next, 'review');
  const short = { ...faithful, lines: faithful.lines.slice(0, 2) };
  assert.deepEqual(check(short, overLimit).blockers, [], 'A misread total says nothing about the limit.');
  assert.equal(check(short, overLimit).next, 'reread');
});

test('check: another currency and a duplicate number are each a reason to review', () => {
  assert.deepEqual(check({ ...faithful, currency: 'EUR' }).blockers, ['The invoice is in EUR; this ledger takes USD.']);
  const seen = { policy: { ...input.policy, posted_invoice_numbers: ['INV-20431'] } };
  assert.deepEqual(check(faithful, seen).blockers, ['Invoice INV-20431 is already posted.']);
});
