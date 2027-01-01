# Check the agent's work before it acts

A model reads an invoice. Plain code checks the reading. Only a reading that passes is posted to the ledger. A
reading that fails gets one more look on a stronger model, told exactly what failed. Anything still wrong, and
anything a second look can't fix, stops for a person with nothing posted.

The workflow is [check-before-acting.mjs](../../examples/check-before-acting.mjs). It runs offline with scripted
readings and a fake ledger:

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run demo:check
node --test examples/check-before-acting.test.mjs
```

| Scenario | Readings | Check | Ledger |
| --- | --- | --- | --- |
| `clean` | fast | adds up, within policy | posted |
| `misread` | fast, then strong | the chair's quantity read as 1: 1 × 312.50 isn't 1,250.00 | posted from the second reading |
| `made-to-agree` | fast, then strong | the second reading changes the subtotal and total so they agree, but neither figure is on the invoice | not posted, review |
| `over-limit` | fast | adds up, but 2,825.82 is over the 2,000.00 limit | not posted, review |
| `duplicate` | fast | adds up, but INV-20431 is already posted | not posted, review |
| `invented-line` | fast, then strong | the second reading makes the chair 5 × 250.00, which is 1,250.00, but neither 5 nor 250.00 is on the chair's row | not posted, review |
| `duplicate-misread-number` | fast, then strong | the first reading's INV-20432 isn't on the invoice; the second reads INV-20431, which is already posted | not posted, review |

`pnpm run demo:check misread` runs one. A scenario that stops for review exits 2.

## Why a check in code, not a judge

A model asked "is this reading right?" can be wrong in the same way as the reading. Arithmetic can't. When the
property you need is mechanical, compute it: the lines multiply out, they sum to the subtotal, subtotal plus tax is
the total, and every value is printed on the page, each item's on its own row. Keep judges for questions only judgment can answer.

## The shape

```text
extract (fast) → code: check → route by check.next
                                 ├─ reread: extract (strong, with the problems) → code: same check
                                 └─ otherwise: keep the reading
              → escalate unless check.next is "post"
              → call ledger.post_invoice (retried on 5xx, same idempotency key)
```

1. **Read on the cheap tier.** `read-invoice` is an `extract` node with `tier: "fast"`. Amounts are integer cents in
   the `Invoice` schema, so every comparison after it is exact, and a reading with `"2,825.82"` for a total fails the
   schema before it reaches the check.
2. **Check in code.** `check-invoice` is a `code` node. Its source is the exported `checkInvoice` function, so the
   test calls the same rule the workflow runs. It returns `next`:
   - `post`: everything adds up, every value is printed, and the invoice is within policy.
   - `reread`: the reading doesn't add up or reports a value the invoice doesn't print. Another reading can fix
     that. Printed means a whole word of the text: the invoice number, the currency, the subtotal, tax and total,
     and each item's quantity, unit price and amount on the row that names the item. So 4.75 isn't found inside
     64.75, and 2,825.82 isn't found in -2,825.82.
   - `review`: another reading won't help. It's the second reading, or the invoice is a duplicate, in another
     currency or over the approval limit.

   Policy is judged only on a reading that passes. A misread total says nothing about the limit, and a misread
   invoice number says nothing about duplicates.
3. **Retry once, on the stronger tier, with the reason.** The `reread` branch runs `reread-invoice` with
   `tier: "strong"` and gives it the first reading and the problems. Then the same check runs again. No model is
   asked to route: the code already decided, so the `route` reads `check.next` with `valuePath`.
4. **Fall back safely.** `hold-for-review` escalates unless `check.next` is exactly `post`. It's written as "not post"
   rather than "is review", so a value nobody planned for stops the run too.
5. **Act last.** `post-to-ledger` is the only side effect, and only a passing reading reaches it. Its `retry` covers
   timeouts, 5xx, 429 and dropped connections. The interpreter gives every attempt the same `idempotencyKey`, a
   hash of the step and its input, so a ledger that receives it can refuse a second posting. See below for what it
   does and doesn't cover.

## Don't let the retry grade its own homework

Telling a model "your totals don't add up" invites it to make them add up. The `made-to-agree` scenario is that: the
second reading drops the same row as the first, then changes the subtotal and total to match. The arithmetic passes.
The grounding check doesn't: neither figure is printed on the invoice, so the run stops for review.

`invented-line` is the same move inside a row. The first reading takes the chair's quantity as 1, and the second
answers with 5 × 250.00, which does make 1,250.00. Checking the amount alone would pass it. The check also wants
the quantity and the unit price on the chair's own row, and neither is there.

The reread instructions also say not to change a figure to make the totals agree. That helps, but the check is what
you rely on.

## Run it with your own models

Used as a library, your app supplies two adapters to `runWorkflow(workflow, input, deps)`:

- `runNode` gets each `extract` with its `tier`. Send `fast` to your cheap model and `strong` to your strong one,
  and return a record that satisfies `schema`.
- `runEffect` gets `ledger.post_invoice` with `input.invoice` and `idempotencyKey`. Pass the key to your ledger.
  Throw `EffectFailure` with a retry class (`'http_5xx'`, `'timeout'`) for a failure that's safe to retry.

Run this workflow as a library. The AgentRun server's `call` steps run only the server's own built-in tools, so
it can't run `ledger.post_invoice`.

The idempotency key covers the retries of one call. It doesn't stop a second run, or a second reading of the same
invoice, from posting again, because a different input gives a different key. So have the ledger refuse a vendor
and invoice number it already holds, in the same transaction that posts. The `posted_invoice_numbers` check in the
policy catches a duplicate early, but two runs at once can both pass it.

The check has limits worth knowing before you use it on real invoices:

- Figures are matched as `1,250.00` or `1250.00`. Other formats (`1.250,00`, `$1,250.00`) need their own pattern.
- An item's row is the first line that contains its description. A description that wraps onto two lines, or two
  items with the same description, need a rule of their own.
- Quantities are whole numbers. Hours or kilograms need a rounding rule agreed with whoever owns the ledger.
- A value printed on the page, even on the right row, proves the model didn't invent it, not that it read the
  right column.

## Use the pattern elsewhere

The invoice is one case of: a model produces something, a rule you can compute decides whether it's safe to act on,
and the action runs only after the rule passes. Swap the parts:

| Model output | Check in code | Action |
| --- | --- | --- |
| A refund amount | at most the charge, the charge exists, not refunded before | issue the refund |
| A maths answer | substitute it back into the equation | show it to the student |
| A config change | parses, keys exist, values in range | apply it |
| A SQL query | read-only, only allowed tables, has a `LIMIT` | run it |
