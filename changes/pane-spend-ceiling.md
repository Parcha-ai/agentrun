---
packages: @parcha/agentrun-serve
kind: feature
---
Hosts can start a pane with a small `max_cost_usd` and an optional `ceiling_usd`, then raise the cap with
`PATCH /v2/runs/{run_id}` as more funds become available. Check `budgets.pane_ceiling` in `GET /v2/capabilities`
before sending the ceiling. Each new request must fit the current cap. A raise can lower the ceiling or omit it
to keep it. The server rejects a cap or ceiling above the pane's ceiling with 422. A pane started without a
ceiling keeps its existing behavior.
