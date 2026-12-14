---
packages: repo
kind: docs
---
Add the check-before-acting cookbook and example: a model reads an invoice on the fast tier, a `code` node checks the arithmetic and that every figure is printed on the invoice, a failed reading gets one reread on the strong tier with the problems, and anything still wrong or outside policy escalates before the only side effect, posting to the ledger. `pnpm run demo:check` runs it offline with scripted readings.
