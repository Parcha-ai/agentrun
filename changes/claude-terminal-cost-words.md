---
packages: @parcha/agentrun
kind: fix
---
`/cost` in `agentrun claude` now answers locally with `agentrun: see the run's cost with \`agentrun runs get RUN_ID\`` instead of forwarding `get_session_cost` to the run.
