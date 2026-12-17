---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
Serve can send Jev decisions, ranking and guards through the model gateway on an operator account. Set `AGENTRUN_JEV_ROUTE=operator_gateway` and supply `AGENTRUN_JEV_OPERATOR_KEY`. Choose `run_gateway` to bill decisions and ranking to each run while keeping guards on the operator account.

`AGENTRUN_JEV_OPERATOR_RUN_USD` sets a separate operator spend safety ceiling of USD 0.50 per isolated run by default.
Set it to a non-negative decimal in USD.
`0` turns off operator Jev calls; with guards in gate mode, guarded pages are then withheld (fail closed); set the guard mode to off to skip guards instead.
An empty or malformed value prevents startup.
The ceiling covers operator checks on both routes and operator decisions and ranking even when absorbed. The customer cap
continues to apply to unabsorbed decisions and ranking. Guards cost the customer nothing. In a four-page fixture
with 10,000 input tokens per check, guards used USD 0.00168 of the operator ceiling.

If an operator decision loses its response or returns no price or token counts, its reservation still counts
against the operator ceiling. Run usage shows the unknown cost and any known subtotal. A billable decision
with unknown cost leaves the journal sample incomplete.
