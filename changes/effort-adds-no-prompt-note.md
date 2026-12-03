---
packages: @parcha/agentrun-serve
kind: breaking
---
A run's effort is its model's thinking level and nothing more: it no longer adds a note on how to work after the agent's instructions. Since #1538, every run at `low`, `medium` or `high` (set on the run, or taken from its revision's `thinking`) got one on every harness, and the notes were research guidance (plan, search in parallel, cite, check claims against a second source, review the answer). An agent that set `thinking` for its model got that text after its own instructions, whatever its task: on 10 Terminal-Bench tasks, pi's turns with the note took 44.7 s against 27.8 s without it, for the same pass rate. An agent that wants a way of working says it in its instructions; the templates already carry their own sourcing rules.
