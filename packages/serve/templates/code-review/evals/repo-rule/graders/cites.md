---
type: llm
---
Pass only if a finding at `src/api/invoices.ts` on the `deleteInvoice` lines (9-12), `priority` `P0` or `P1`, says the handler deletes without `requireUser`, so any caller can delete any invoice by id. Fail if it is missing, ranked `P2`, or if any other finding is reported.
