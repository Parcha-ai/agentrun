---
packages: @parcha/agentrun-serve
kind: fix
---
On a pane with `turn_budget_v1`, a person's attach to the parked pane now starts a new turn, so each later interaction gets its own turn guard. The run's cap still counts the whole run. A pane that is working, or attached, stays on its turn. The turn does not change when the pane's usage is not settled: a call still held, a computer still open, or usage that could not be read in time. Panes without turn budgets, and runs that are not panes, are unchanged.
