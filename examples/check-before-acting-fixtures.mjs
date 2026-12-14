import assert from 'node:assert/strict';

// Prewritten readings exercise the check and the control flow only. No model, network or ledger calls.
// The vendor, invoice and figures are fictional.
export const invoiceText = `NORTHWIND OFFICE SUPPLY
Invoice INV-20431                         Date: 2026-11-30
Bill to: Example Co.

Item                     Qty   Unit price      Amount
Ergonomic chair            4       312.50    1,250.00
Standing desk frame        2       489.00      978.00
Monitor arm                6        64.75      388.50

Subtotal                                    2,616.50
Tax (8%)                                      209.32
Total due (USD)                             2,825.82`;

const line = (description, quantity, unit_price_cents, amount_cents) => ({ description, quantity, unit_price_cents, amount_cents });
// What a careful reader writes down.
export const faithful = {
  vendor: 'Northwind Office Supply', invoice_number: 'INV-20431', currency: 'USD',
  lines: [
    line('Ergonomic chair', 4, 31250, 125000),
    line('Standing desk frame', 2, 48900, 97800),
    line('Monitor arm', 6, 6475, 38850),
  ],
  subtotal_cents: 261650, tax_cents: 20932, total_cents: 282582,
};
// A quick reader takes the chair's quantity as 1.
const misread = { ...faithful, lines: [line('Ergonomic chair', 1, 31250, 125000), ...faithful.lines.slice(1)] };
// A quick reader drops the monitor arm row; the lines no longer reach the subtotal.
const droppedRow = { ...faithful, lines: faithful.lines.slice(0, 2) };
// A second reader "fixes" the dropped row by changing the subtotal and total to agree. Neither figure is on the page.
const madeToAgree = { ...droppedRow, subtotal_cents: 222800, total_cents: 243732 };
// A second reader "fixes" the misread chair with a quantity and unit price that multiply to the printed amount.
// 5 × 250.00 is 1,250.00, but neither 5 nor 250.00 is on the chair's row.
const inventedLine = { ...faithful, lines: [line('Ergonomic chair', 5, 25000, 125000), ...faithful.lines.slice(1)] };
// A quick reader takes the invoice number as INV-20432, which is not on the page and not yet posted.
const wrongNumber = { ...faithful, invoice_number: 'INV-20432' };

const policy = (changes = {}) => ({ currency: 'USD', approval_limit_cents: 500000, posted_invoice_numbers: ['INV-20398'], ...changes });

export const scenarios = {
  clean: {
    input: { invoice_text: invoiceText, policy: policy() },
    readings: { fast: faithful },
    expect: { status: 'complete', reads: ['fast'], posted: true },
  },
  misread: {
    input: { invoice_text: invoiceText, policy: policy() },
    readings: { fast: misread, strong: faithful },
    expect: { status: 'complete', reads: ['fast', 'strong'], posted: true },
  },
  'made-to-agree': {
    input: { invoice_text: invoiceText, policy: policy() },
    readings: { fast: droppedRow, strong: madeToAgree },
    expect: { status: 'escalated', reads: ['fast', 'strong'], posted: false },
  },
  'over-limit': {
    input: { invoice_text: invoiceText, policy: policy({ approval_limit_cents: 200000 }) },
    readings: { fast: faithful },
    expect: { status: 'escalated', reads: ['fast'], posted: false },
  },
  duplicate: {
    input: { invoice_text: invoiceText, policy: policy({ posted_invoice_numbers: ['INV-20398', 'INV-20431'] }) },
    readings: { fast: faithful },
    expect: { status: 'escalated', reads: ['fast'], posted: false },
  },
  'invented-line': {
    input: { invoice_text: invoiceText, policy: policy() },
    readings: { fast: misread, strong: inventedLine },
    expect: { status: 'escalated', reads: ['fast', 'strong'], posted: false },
  },
  // A misread invoice number must not slip a duplicate past the policy: the check sends it back for a reread, and
  // the reread's correct number is then caught as already posted.
  'duplicate-misread-number': {
    input: { invoice_text: invoiceText, policy: policy({ posted_invoice_numbers: ['INV-20398', 'INV-20431'] }) },
    readings: { fast: wrongNumber, strong: faithful },
    expect: { status: 'escalated', reads: ['fast', 'strong'], posted: false },
  },
};

/** Scripted adapters: runNode returns the scenario's reading for the tier asked, runEffect is a fake ledger.
 *  `ledgerFailures` makes the ledger answer 503 that many times before it posts. */
export function createScriptedAdapters(name, { ledgerFailures = 0 } = {}) {
  const fixture = scenarios[name];
  if (!fixture) throw new Error(`No scripted scenario: ${name}`);
  const calls = [];
  const ledger = [];
  const events = [];
  let failuresLeft = ledgerFailures;
  const deps = {
    async runNode({ kind, label, tier, tools, user, schema }) {
      assert.equal(kind, 'extract');
      assert.deepEqual(tools, [], 'Reading the invoice needs no tools.');
      assert.ok(schema.required.includes('total_cents'));
      const state = JSON.parse(user);
      assert.equal(state.invoice_text, fixture.input.invoice_text);
      if (tier === 'strong') {
        assert.equal(label, 'reread-invoice');
        assert.ok(state.problems.length > 0, 'The second reading is told what failed.');
        assert.deepEqual(state.first_reading, fixture.readings.fast);
      } else assert.equal(label, 'read-invoice');
      calls.push({ kind: 'read', tier, label, input: state });
      const reading = fixture.readings[tier];
      if (!reading) throw new Error(`The fixture has no ${tier} reading: this scenario should not ask for one.`);
      return structuredClone(reading);
    },
    async runEffect({ node, input, attempt, idempotencyKey }) {
      assert.equal(node.via, 'tool');
      assert.equal(node.tool, 'ledger.post_invoice', 'The only side effect is posting to the ledger.');
      calls.push({ kind: 'ledger', label: node.label, attempt, idempotencyKey, input: structuredClone(input) });
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        const { EffectFailure } = await import('../packages/dsl/dist/index.js');
        throw new EffectFailure('ledger answered 503', 'http_5xx');
      }
      // A real ledger would refuse a second posting with the same idempotency key.
      if (ledger.some(entry => entry.idempotencyKey === idempotencyKey)) throw new Error('posted twice');
      ledger.push({ idempotencyKey, invoice: input.invoice });
      return { ledger_entry_id: `LE-${ledger.length}` };
    },
    onEvent: event => events.push(event),
  };
  return { deps, calls, ledger, events };
}
