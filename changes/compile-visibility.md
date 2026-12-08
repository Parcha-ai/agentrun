---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run that learns says what became of the compile its end could ask: `GET /runs/{id}/learning` gains `compile`, one of `kept` (the revision: `workflow` and `digest`), `kept_nothing` (every draft failed its checks: how many, and the first error), `refused` (`learning_bound`, `secret_in_prompt`, `hook_withheld`; `no_budget` and `unknown_cost` on runs that ended while a run's cap still bounded its learning), `errored` (why) or `not_due` (`runs` of `compile_after`, `no_caller`, `run_failed`, `has_workflow`, `stopped`, `revise_asked`). A run whose `cost.learning_usd` is $0 now tells a compile never asked from one refused, one whose drafts failed and one that errored.
- A compile whose facts threw was swallowed and read as nothing due; it is now kept as `errored` with its words, and logged. The run's learning ends as it did.
- `learning_receipt.items` gains a `compile` item (its outcome, codes and counts, never an error's words). Its sentence is said only where no other item says it: "No workflow is written from this run: it names no caller.", "I did not write my workflow: what it would be told holds a secret.", "My workflow compile failed; the run's learning says why."
- No bill line, ledger row or money-rule figure changes. The compile spend a run triggered stays on its revision (or the bill's `unattributed_usd`), shown beside on the run read as `cost.compile_usd`.
